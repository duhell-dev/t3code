/**
 * duHell fork: what the failover worker and the orchestrator tell each other, in memory. A run
 * that failed because its account refuses work, or ended because its agent asked to move, is no
 * result yet while the worker can still go on from it. A restart forgets this and holds such runs again until the worker has looked at them.
 */
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { FAILOVER_LOOKBACK_MS, failoverCause } from "./ProviderFailover.ts";

/** Less than what the worker reads back after a restart, so no run is held that it never sees. */
const HELD_MS = FAILOVER_LOOKBACK_MS - 60 * 60 * 1000;

interface EndedRun {
  readonly id: RunId;
  readonly status: string;
  readonly completedAt: DateTime.Utc | null;
}

type Decision = "moving" | "continued" | "given-up";

const make = () => {
  const decisions = new Map<RunId, Decision>();
  const waiters = new Map<RunId, Deferred.Deferred<void>>();
  let plans: ReadonlySet<string> = new Set();

  const decide = (runId: RunId, decision: "continued" | "given-up") =>
    Effect.suspend(() => {
      decisions.set(runId, decision);
      const waiter = waiters.get(runId);
      waiters.delete(runId);
      return waiter === undefined
        ? Effect.void
        : Effect.asVoid(Deferred.succeed(waiter, undefined));
    });

  return {
    /** Whether `run` ended but the worker may still go on from it, as far as nothing is decided. */
    holds: (
      run: EndedRun,
      why: { readonly failure: OrchestrationV2ProviderFailure | null; readonly asked: boolean },
      nowMs: number,
    ) =>
      run.completedAt !== null &&
      DateTime.toEpochMillis(run.completedAt) > nowMs - HELD_MS &&
      ((run.status === "failed" && failoverCause(why.failure) !== null) ||
        (run.status === "completed" && why.asked)),
    /**
     * What the worker decided about a run. Read it after the thread: the move takes back what the
     * thread asked for, and a reader that still has the run as the latest must see one or the other.
     */
    decision: (runId: RunId) => decisions.get(runId),
    /** Set before the command that goes on from the run, and taken back when it is refused. */
    moving: (runId: RunId) => Effect.sync(() => decisions.set(runId, "moving")),
    refused: (runId: RunId) => Effect.sync(() => decisions.delete(runId)),
    continued: (runId: RunId) => decide(runId, "continued"),
    giveUp: (runId: RunId) => decide(runId, "given-up"),
    awaitDecision: (runId: RunId) =>
      Effect.suspend(() => {
        const decision = decisions.get(runId);
        if (decision !== undefined && decision !== "moving") return Effect.void;
        const waiter = waiters.get(runId) ?? Deferred.makeUnsafe<void>();
        waiters.set(runId, waiter);
        return Deferred.await(waiter);
      }),
    /** The accounts known to be plans; anything else may cost money. */
    setPlans: (ids: ReadonlySet<string>) => {
      plans = ids;
    },
    isPlan: (instanceId: string) => plans.has(instanceId),
  };
};

export class FailoverSignals extends Context.Service<FailoverSignals, ReturnType<typeof make>>()(
  "t3/orchestration-v2/FailoverSignals",
) {}

export const layer = Layer.sync(FailoverSignals, make);
