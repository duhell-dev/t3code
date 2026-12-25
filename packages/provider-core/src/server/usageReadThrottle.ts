import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

const USAGE_READ_INTERVAL_MS = 150_000;
const USAGE_READ_RETRY_MS = 5 * 60_000;
const USAGE_READ_MAX_RETRY_MS = 20 * 60_000;

/** A good read stands for 2.5 minutes; failed reads back off 5, 10, then 20 minutes. */
function usageReadDelayMs(failures: number): number {
  return failures === 0
    ? USAGE_READ_INTERVAL_MS
    : Math.min(USAGE_READ_RETRY_MS * 2 ** (failures - 1), USAGE_READ_MAX_RETRY_MS);
}

export interface UsageReadThrottle<A> {
  /**
   * Runs `read` unless the last one is recent, and answers with the last good reading when it
   * skips or `read` yields nothing. Concurrent callers wait for the read in flight.
   */
  readonly read: <E, R>(
    read: Effect.Effect<A | undefined, E, R>,
  ) => Effect.Effect<A | undefined, E, R>;
  /** Lets the next read through, e.g. to confirm a redeemed reset. */
  readonly allowNextRead: Effect.Effect<void>;
  /** Forgets the last reading and lets the next read through, e.g. after the account changed. */
  readonly reset: Effect.Effect<void>;
}

/**
 * Limits endpoints rate-limit per account, while every client, widget and failed turn asks for a
 * refresh. One read per interval serves them all, and a refused read keeps the last good one.
 */
export const makeUsageReadThrottle = Effect.fn("makeUsageReadThrottle")(function* <
  A,
>(): Effect.fn.Return<UsageReadThrottle<A>> {
  const lock = yield* Semaphore.make(1);
  const state = yield* Ref.make<{
    readonly lastGood: A | undefined;
    readonly failures: number;
    readonly nextReadAt: number;
    readonly forced: boolean;
  }>({ lastGood: undefined, failures: 0, nextReadAt: 0, forced: false });
  const settle = (reading: A | undefined) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.modify(state, (current) => {
        const failures = reading === undefined ? current.failures + 1 : 0;
        const lastGood = reading ?? current.lastGood;
        return [
          lastGood,
          { ...current, lastGood, failures, nextReadAt: now + usageReadDelayMs(failures) },
        ] as const;
      }),
    );
  return {
    read: <E, R>(read: Effect.Effect<A | undefined, E, R>) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const due = yield* Ref.modify(state, (current) =>
            current.forced || now >= current.nextReadAt
              ? ([true, { ...current, forced: false }] as const)
              : ([false, current] as const),
          );
          if (!due) return (yield* Ref.get(state)).lastGood;
          return yield* read.pipe(
            Effect.tapCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.void : settle(undefined),
            ),
            Effect.flatMap(settle),
          );
        }),
      ),
    allowNextRead: Ref.update(state, (current) => ({ ...current, forced: true })),
    reset: Ref.set(state, { lastGood: undefined, failures: 0, nextReadAt: 0, forced: true }),
  };
});
