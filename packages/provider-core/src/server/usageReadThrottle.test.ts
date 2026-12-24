import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import { makeUsageReadThrottle } from "./usageReadThrottle.ts";

describe("makeUsageReadThrottle", () => {
  const makeCountingRead = Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const answers = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    return {
      reads: Ref.get(reads),
      answer: (next: ReadonlyArray<string | undefined>) => Ref.set(answers, next),
      read: Ref.updateAndGet(reads, (count) => count + 1).pipe(
        Effect.zipWith(Ref.get(answers), (count, next) =>
          next.length > 0 ? next[0] : `reading ${count}`,
        ),
        Effect.tap(() => Ref.update(answers, (next) => next.slice(1))),
      ),
    };
  });

  it.effect("reuses a recent reading however often it is asked", () =>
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

  it.effect("keeps the last good reading and backs off 5, 10, then 20 minutes", () =>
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

  it.effect("counts a failed read as refused and passes its error on", () =>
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

  it.effect("lets one read through on request and forgets the reading on reset", () =>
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

  it.effect("makes concurrent callers wait for the read in flight", () =>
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
