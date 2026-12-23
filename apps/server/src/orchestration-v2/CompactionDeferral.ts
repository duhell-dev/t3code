import {
  COMPACTION_DEFERRAL_GRACE_MS,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2Run,
  type ThreadCompactionDeferral,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/** Deferring starts a new wait from now, also during a grace period; undoing drops it. */
export function setCompactionDeferral<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  deferred: boolean,
  now: DateTime.Utc,
): Thread {
  if (deferred) {
    return {
      ...thread,
      compactionDeferral: { deferredAt: DateTime.formatIso(now), compactAt: null },
    };
  }
  return thread.compactionDeferral == null ? thread : { ...thread, compactionDeferral: null };
}

/** Applies a server step only to the deferral it was made for; deferring again starts anew. */
export function advanceCompactionDeferral<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  deferredAt: string,
  compactAt: string | null,
): Thread {
  if (thread.compactionDeferral?.deferredAt !== deferredAt) return thread;
  return {
    ...thread,
    compactionDeferral: compactAt === null ? null : { deferredAt, compactAt },
  };
}

export const TURN_END_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);
export const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

export type CompactionDeferralStep =
  | { readonly type: "keep" }
  | { readonly type: "clear" }
  | { readonly type: "grace"; readonly compactAt: string };

/**
 * What a deferral becomes when a run ends. The first turn to end after the click ends it: a
 * thread past Claude Code's compaction point gets a grace period, unless another run is already
 * waiting, before which Claude Code compacts on its own.
 */
export function compactionDeferralAfterRun(input: {
  readonly deferral: ThreadCompactionDeferral | null | undefined;
  readonly run: Pick<OrchestrationV2Run, "status" | "startedAt" | "completedAt">;
  readonly otherRunActive: boolean;
  readonly usage:
    | Pick<OrchestrationV2ProviderTurnTokenUsage, "usedTokens" | "autoCompactThreshold">
    | undefined;
  readonly nowMs: number;
}): CompactionDeferralStep {
  const { deferral, run, usage } = input;
  if (deferral == null || deferral.compactAt != null) return { type: "keep" };
  if (!TURN_END_STATUSES.has(run.status) || run.startedAt === null || run.completedAt === null)
    return { type: "keep" };
  if (DateTime.toEpochMillis(run.completedAt) < Date.parse(deferral.deferredAt))
    return { type: "keep" };
  if (input.otherRunActive) return { type: "clear" };
  if (usage?.autoCompactThreshold === undefined || usage.usedTokens < usage.autoCompactThreshold)
    return { type: "clear" };
  return {
    type: "grace",
    compactAt: DateTime.formatIso(DateTime.makeUnsafe(input.nowMs + COMPACTION_DEFERRAL_GRACE_MS)),
  };
}

/** A run that starts during the grace period gets Claude Code's own compaction instead. */
export function compactionDeferralEndsOnRunStart(
  deferral: ThreadCompactionDeferral | null | undefined,
  run: Pick<OrchestrationV2Run, "status">,
): boolean {
  return deferral?.compactAt != null && (run.status === "starting" || run.status === "running");
}
