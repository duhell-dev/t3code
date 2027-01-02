import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";

import { hasClaudeSkillMention } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import { canJoinPrompt } from "./restartSteerPrompt.ts";

/** Whether messages that waited together start as one turn. Stories of one-by-one delivery turn it off. */
export const QueuedMessagesShareTurn = Context.Reference<boolean>(
  "t3/orchestration-v2/QueuedMessagesShareTurn",
  { defaultValue: () => true },
);

/** An ordinary message whose run nothing else tracks, so it can share another message's turn. */
const canShareTurn = (run: OrchestrationV2Run, message: OrchestrationV2ConversationMessage) =>
  canJoinPrompt(message) &&
  message.scheduledTaskId === undefined &&
  message.askingProviderThreadId === undefined &&
  message.workflowScript !== true &&
  run.queueHeld !== true &&
  run.freshContext !== true &&
  run.outputSchema === undefined &&
  run.delegatedTaskId === undefined &&
  run.sourcePlanRef === undefined &&
  run.workspacePreparation === undefined &&
  run.restartContinuationOfRunId === undefined &&
  run.manualContinuationOfRunId === undefined &&
  run.usageLimitContinuationOfRunId === undefined;

/**
 * The queued runs right behind `first` whose messages join its turn, so the agent reads everything
 * that waited at once. It stops at the first one that needs its own turn, which keeps send order.
 */
export function queuedRunsSharingTurn(input: {
  readonly first: OrchestrationV2Run;
  /** Every queued run in delivery order. */
  readonly queue: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly modelSelectionOf: (run: OrchestrationV2Run) => OrchestrationV2Run["modelSelection"];
  readonly driver: ProviderAdapterSessionRuntime["driver"];
}): ReadonlyArray<OrchestrationV2Run> {
  const messages = new Map(input.messages.map((message) => [message.id, message]));
  const shares = (run: OrchestrationV2Run) => {
    const message = messages.get(run.userMessageId);
    return (
      message !== undefined &&
      canShareTurn(run, message) &&
      modelSelectionsEqual(input.modelSelectionOf(run), input.first.modelSelection) &&
      // Claude expands one skill per message, so each of these keeps its own turn.
      !(input.driver === "claudeAgent" && hasClaudeSkillMention(message.text))
    );
  };
  const start = input.queue.findIndex((run) => run.id === input.first.id);
  if (start < 0 || !shares(input.first)) return [];
  const behind = input.queue.slice(start + 1);
  const end = behind.findIndex((run) => !shares(run));
  return end < 0 ? behind : behind.slice(0, end);
}
