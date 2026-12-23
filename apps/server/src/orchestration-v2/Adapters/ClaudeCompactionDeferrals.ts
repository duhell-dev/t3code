import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { PreCompactHookInput } from "@anthropic-ai/claude-agent-sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Claude Code reports a blocked compaction as failed with this text in its error. */
const BLOCKED_BY_HOOK = "blocked by PreCompact hook";

const COMPACTION_DEFERRED_REASON = "The user deferred compaction until this turn ends.";

/** While a deferral waits for its turn to end; its grace period no longer blocks. */
export function compactionDeferralBlocks(
  thread: Pick<OrchestrationV2AppThread, "compactionDeferral"> | null,
): boolean {
  return thread?.compactionDeferral != null && thread.compactionDeferral.compactAt == null;
}

/** Only automatic compactions wait; a /compact someone sent always runs. */
export function preCompactDecision(
  input: Pick<PreCompactHookInput, "trigger">,
  deferred: boolean,
): { readonly decision: "block"; readonly reason: string } | Record<string, never> {
  return input.trigger === "auto" && deferred
    ? { decision: "block", reason: COMPACTION_DEFERRED_REASON }
    : {};
}

export function isCompactionBlockedByHook(error: string | undefined): boolean {
  return error?.includes(BLOCKED_BY_HOOK) ?? false;
}

/** Reads whether a thread's automatic compaction is deferred. The default never defers. */
export class ClaudeCompactionDeferrals extends Context.Reference<{
  readonly blocksAutoCompaction: (threadId: ThreadId) => Effect.Effect<boolean>;
}>("t3/orchestration-v2/Adapters/ClaudeCompactionDeferrals", {
  defaultValue: () => ({ blocksAutoCompaction: () => Effect.succeed(false) }),
}) {}
