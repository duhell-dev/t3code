import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";

/** Placeholder results (empty, a dash) carry nothing worth a parent turn. */
function isEmptyDelegatedResult(result: string | null): boolean {
  const text = result?.trim() ?? "";
  return text === "" || /^[-\u2013\u2014]+$/.test(text);
}

/**
 * A follow-up the parent did not send wakes it only when it completed with a result or did not
 * complete, and never under `parent_only`.
 */
export function followUpSkipsWake(
  task: Pick<OrchestrationV2Subagent, "followUpSender" | "followUpWake" | "status" | "result">,
): boolean {
  if (task.followUpSender !== "other") return false;
  return (
    task.followUpWake === "parent_only" ||
    (task.status === "completed" && isEmptyDelegatedResult(task.result))
  );
}
