import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import {
  applyUsageLimitsUpdate,
  makeUsageReadThrottle,
  resolveUsageLimitsAfterProbe,
} from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("leaves an unsupported account and an empty update alone", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(
      applyUsageLimitsUpdate({ previous: unsupported, checkedAt, update: { windows: [session] } }),
    ).toBe(unsupported);
    expect(
      applyUsageLimitsUpdate({ previous: published, checkedAt, update: { windows: [] } }),
    ).toBe(published);
  });

  it("marks a first sparse update as unavailable", () => {
    expect(
      applyUsageLimitsUpdate({ previous: undefined, checkedAt, update: { windows: [weekly] } }),
    ).toEqual({ checkedAt, windows: [weekly], unavailable: { reason: "probeFailed" } });
  });

  it("preserves reset credits and a $0 cap when a streamed window update changes usage", () => {
    const resetCredits = { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" };
    const next = applyUsageLimitsUpdate({
      previous: { ...published, resetCredits, zeroSpendCap: true },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });

    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
      resetCredits,
      zeroSpendCap: true,
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});

describe("makeUsageReadThrottle", () => {
  const makeCountingRead = Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const answers = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    return {
      reads: Ref.get(reads),
      answer: (next: ReadonlyArray<string | undefined>) => Ref.set(answers, next),
      read: Ref.updateAndGet(reads, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          Ref.get(answers).pipe(
            Effect.map((next) => (next.length > 0 ? next[0] : `reading ${count}`)),
          ),
        ),
        Effect.tap(() => Ref.update(answers, (next) => next.slice(1))),
      ),
    };
  });

  effectIt.effect("reuses a recent reading however often it is asked", () =>
    Effect.gen(function* () {
      const throttle = yield* makeUsageReadThrottle<string>();
      const source = yield* makeCountingRead;
      expect(yield* throttle.read(source.read)).toBe("reading 1");
      yield* TestClock.adjust("149 seconds");
      expect(yield* throttle.read(source.read)).toBe("reading 1");
      expect(yield* throttle.read(source.read)).toBe("reading 1");
      expect(yield* source.reads).toBe(1);
      yield* TestClock.adjust("1 second");
      expect(yield* throttle.read(source.read)).toBe("reading 2");
    }),
  );

  effectIt.effect("keeps the last good reading and backs off 5, 10, then 20 minutes", () =>
    Effect.gen(function* () {
      const throttle = yield* makeUsageReadThrottle<string>();
      const source = yield* makeCountingRead;
      yield* throttle.read(source.read);
      yield* source.answer([undefined, undefined, undefined, undefined, undefined]);
      const expectReadAfter = (minutes: number, expected: string) =>
        Effect.gen(function* () {
          const before = yield* source.reads;
          yield* TestClock.adjust(`${minutes * 60 - 1} seconds`);
          expect(yield* throttle.read(source.read)).toBe("reading 1");
          expect(yield* source.reads).toBe(before);
          yield* TestClock.adjust("1 second");
          expect(yield* throttle.read(source.read)).toBe(expected);
          expect(yield* source.reads).toBe(before + 1);
        });
      yield* expectReadAfter(2.5, "reading 1");
      yield* expectReadAfter(5, "reading 1");
      yield* expectReadAfter(10, "reading 1");
      yield* expectReadAfter(20, "reading 1");
      yield* expectReadAfter(20, "reading 1");
      // A good read ends the backoff.
      yield* expectReadAfter(20, "reading 7");
      yield* TestClock.adjust("150 seconds");
      expect(yield* throttle.read(source.read)).toBe("reading 8");
    }),
  );

  effectIt.effect("counts a failed read as refused and passes its error on", () =>
    Effect.gen(function* () {
      const throttle = yield* makeUsageReadThrottle<string>();
      const failed = yield* throttle.read(Effect.fail("boom")).pipe(Effect.flip);
      expect(failed).toBe("boom");
      yield* TestClock.adjust("4 minutes");
      expect(yield* throttle.read(Effect.succeed("late"))).toBeUndefined();
      yield* TestClock.adjust("1 minute");
      expect(yield* throttle.read(Effect.succeed("late"))).toBe("late");
    }),
  );

  effectIt.effect("lets one read through on request and forgets the reading on reset", () =>
    Effect.gen(function* () {
      const throttle = yield* makeUsageReadThrottle<string>();
      const source = yield* makeCountingRead;
      yield* throttle.read(source.read);
      yield* throttle.allowNextRead;
      expect(yield* throttle.read(source.read)).toBe("reading 2");
      expect(yield* throttle.read(source.read)).toBe("reading 2");
      yield* throttle.reset;
      yield* source.answer([undefined]);
      expect(yield* throttle.read(source.read)).toBeUndefined();
      expect(yield* source.reads).toBe(3);
    }),
  );

  effectIt.effect("makes concurrent callers wait for the read in flight", () =>
    Effect.gen(function* () {
      const throttle = yield* makeUsageReadThrottle<string>();
      const source = yield* makeCountingRead;
      const gate = yield* Deferred.make<void>();
      const first = yield* throttle
        .read(Deferred.await(gate).pipe(Effect.andThen(source.read)))
        .pipe(Effect.forkChild);
      const second = yield* throttle.read(source.read).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(first)).toBe("reading 1");
      expect(yield* Fiber.join(second)).toBe("reading 1");
      expect(yield* source.reads).toBe(1);
    }),
  );
});
