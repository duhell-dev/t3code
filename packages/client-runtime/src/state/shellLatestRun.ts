import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestUnheldRun,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";

import type { ThreadStructure } from "./models.ts";

/**
 * Runs of T3 Code's own idle compaction that did not fail. Thread shells leave these out, so
 * thread lists, notifications and the relay keep presenting the user's last turn.
 */
function silentIdleCompactionRunIds(
  thread: Pick<ThreadStructure, "runs" | "messages" | "turnItems">,
): ReadonlySet<string> {
  const compactionMessageIds = new Set<string>();
  for (const message of thread.messages) {
    if (idleCompactionOf(message) !== undefined) compactionMessageIds.add(message.id);
  }
  const silent = new Set<string>();
  if (compactionMessageIds.size === 0) return silent;
  for (const run of thread.runs) {
    if (run.status !== "failed" && compactionMessageIds.has(run.userMessageId)) silent.add(run.id);
  }
  for (const item of thread.turnItems) {
    if (item.type === "compaction" && item.status === "failed" && item.runId !== null)
      silent.delete(item.runId);
  }
  return silent;
}

/**
 * The latest run as the server's thread shell presents it, without T3 Code's own idle
 * compactions, so a detail compares with its shell (see isDetailBehindShell).
 */
export function deriveShellLatestRun(
  projection: ThreadStructure,
): { readonly runId: RunId; readonly status: OrchestrationV2RunStatus } | null {
  const silentRunIds = silentIdleCompactionRunIds(projection);
  const runs = projection.runs.filter((run) => !silentRunIds.has(run.id));
  const providerSession = projection.providerSessions.findLast(
    (session) => session.providerInstanceId === projection.thread.providerInstanceId,
  );
  const run =
    usageLimitRunPresentedAsLatest(
      runs,
      projection.turnItems,
      providerSession?.lastError ?? null,
    ) ?? latestUnheldRun(runs);
  return run === null ? null : { runId: run.id, status: run.status };
}
