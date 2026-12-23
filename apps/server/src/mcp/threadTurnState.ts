import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadTurnState } from "@t3tools/contracts/orchestratorMcpTurnState";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

const WORKING_RUN_STATUSES = ["preparing", "starting", "running", "waiting"] as const;
const TOOL_CALL_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);
const UNREAD_INTENTS: ReadonlySet<string> = new Set([
  "steer",
  "promoted_queued_to_steer",
  "queued_turn",
]);
// The newest items of the turn; its current tool call is among them.
const RECENT_ITEM_LIMIT = 30;

type TurnStateRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "status" | "startedAt" | "requestedAt"
>;
type TurnStateItem = Pick<
  OrchestrationV2TurnItem,
  "type" | "status" | "runId" | "ordinal" | "startedAt" | "updatedAt"
> & { readonly inputIntent?: string; readonly messageId?: MessageId };

export interface ThreadTurnStateInput {
  readonly runs: ReadonlyArray<TurnStateRun>;
  /** Pending user messages of the thread, in any order. */
  readonly pendingMessages: ReadonlyArray<TurnStateItem>;
  /** Turn items, newest first. */
  readonly recentItems: ReadonlyArray<TurnStateItem>;
  readonly nowMs: number;
  /** The message just sent: only unread messages before it count. */
  readonly sentMessageId?: MessageId;
}

const minutesSince = (nowMs: number, at: DateTime.Utc) =>
  Math.max(0, Math.floor((nowMs - DateTime.toEpochMillis(at)) / 60_000));

const duration = (minutes: number) =>
  minutes < 1
    ? "under a minute"
    : minutes < 60
      ? `${minutes} min`
      : `${Math.floor(minutes / 60)} h${minutes % 60 === 0 ? "" : ` ${minutes % 60} min`}`;

const unreadMessage = (item: TurnStateItem) =>
  item.type === "user_message" &&
  item.status === "pending" &&
  item.inputIntent !== undefined &&
  UNREAD_INTENTS.has(item.inputIntent);

function waitingMessages(
  pending: ReadonlyArray<TurnStateItem>,
  sentMessageId: MessageId | undefined,
): number {
  const unread = pending.filter(unreadMessage);
  if (sentMessageId === undefined) return unread.length;
  const sent = unread.find((item) => item.messageId === sentMessageId);
  // A sent message no longer pending has started its turn or been read.
  return sent === undefined ? 0 : unread.filter((item) => item.ordinal < sent.ordinal).length;
}

export function threadTurnState(input: ThreadTurnStateInput): OrchestratorMcpThreadTurnState {
  const ahead = input.sentMessageId !== undefined;
  const waiting = waitingMessages(input.pendingMessages, input.sentMessageId);
  const messages =
    waiting === 0
      ? ""
      : `, ${waiting} message${waiting === 1 ? "" : "s"} ${ahead ? "ahead of yours" : "waiting"}`;
  const active = input.runs
    .filter((run) => (WORKING_RUN_STATUSES as ReadonlyArray<string>).includes(run.status))
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
  if (active === undefined) {
    return {
      state: "idle",
      waitingMessages: waiting,
      summary: `Idle${messages}.`,
    };
  }
  const turnMinutes = minutesSince(input.nowMs, active.startedAt ?? active.requestedAt);
  const turnItems = input.recentItems.filter(
    (item) => item.runId === active.id && item.type !== "user_message",
  );
  const toolIndex = turnItems.findIndex((item) => TOOL_CALL_TYPES.has(item.type));
  const tool = toolIndex === -1 ? undefined : turnItems[toolIndex];
  if (tool === undefined) {
    return {
      state: "working",
      turnMinutes,
      waitingMessages: waiting,
      summary: `Working for ${duration(turnMinutes)}${messages}, no tool call yet.`,
    };
  }
  const lastToolCallMinutes = minutesSince(input.nowMs, tool.startedAt ?? tool.updatedAt);
  // A call followed by later items has returned, even if its command keeps running in the background.
  const toolCallRunning =
    toolIndex === 0 && (tool.status === "running" || tool.status === "pending");
  const step = toolCallRunning
    ? `, a tool call has been running for ${duration(lastToolCallMinutes)}; messages are read once it ends`
    : `, last tool call ${duration(lastToolCallMinutes)} ago`;
  return {
    state: "working",
    turnMinutes,
    waitingMessages: waiting,
    lastToolCallMinutes,
    toolCallRunning,
    summary: `Working for ${duration(turnMinutes)}${messages}${step}.`,
  };
}

type TurnStateReader = Pick<ThreadManagementServiceShape, "getThreadRecords" | "getTimelinePage">;

/** Reads what the orchestrator already stores. A failed read leaves the state out. */
export const loadThreadTurnState = Effect.fn("loadThreadTurnState")(
  function* (
    threadManagement: TurnStateReader,
    threadId: ThreadId,
    nowMs: number,
    options: {
      readonly sentMessageId?: MessageId;
      /** The newest activity page, when the caller already read it. */
      readonly recentRows?: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    } = {},
  ) {
    const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"], {
      runStatuses: [...WORKING_RUN_STATUSES, "queued"],
    });
    const { turnItems } = yield* threadManagement.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
    });
    const working = runs.some((run) =>
      (WORKING_RUN_STATUSES as ReadonlyArray<string>).includes(run.status),
    );
    const recentRows = !working
      ? []
      : (options.recentRows ??
        (yield* threadManagement.getTimelinePage(threadId, {
          beforePosition: Number.POSITIVE_INFINITY,
          limit: RECENT_ITEM_LIMIT,
          view: "activity",
        })).items);
    return threadTurnState({
      runs,
      pendingMessages: turnItems,
      recentItems: recentRows
        .filter((row) => row.sourceThreadId === threadId)
        .map((row) => row.item)
        .toSorted((left, right) => right.ordinal - left.ordinal),
      nowMs,
      ...(options.sentMessageId === undefined ? {} : { sentMessageId: options.sentMessageId }),
    });
  },
  (effect, _threadManagement, threadId) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("orchestrator-mcp.thread-turn-state-failed", { threadId, cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
);
