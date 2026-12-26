/**
 * duHell fork: the orchestrator's handlers for a thread's backup account and for the move to it.
 * They run under the thread's lock and compare what the sender saw with what is stored by then: a
 * person's switch, a new message or another backup in between wins, and the command is refused.
 */
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AccountSwitch,
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DomainEvent,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

import type * as ProjectionStore from "./ProjectionStore.ts";
import { failoverContinuationMessageId, latestExecuted } from "./ProviderFailover.ts";

type CommandOf<Type extends OrchestrationV2ServerCommand["type"]> = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: Type }
>;
type Events = Ref.Ref<Array<OrchestrationV2DomainEvent>>;

/** Work whose loss the agent has to hear about; the rest of a long list is only counted. */
const LISTED_WORK = 20;
const LISTED_WORK_CHARS = 200;

/** The work a move ends with the provider session, as the agent reads it. */
function endedWorkText(tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>): string {
  if (tasks.length === 0) return "";
  const lines = tasks.slice(0, LISTED_WORK).map((task) => {
    const what = (task.description ?? task.taskId).replace(/\s+/g, " ").slice(0, LISTED_WORK_CHARS);
    return `- ${task.kind.replace("_", " ")}: ${what}`;
  });
  if (tasks.length > LISTED_WORK) lines.push(`- and ${tasks.length - LISTED_WORK} more`);
  return `\n\nThe move ended this background work. Start again what you still need:\n${lines.join("\n")}`;
}

/** The message a failover sends; the caller takes the locks a message needs from it too. */
export const failoverMessage = (
  command: CommandOf<"thread.failover">,
  endedWork = "",
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> => ({
  type: "message.dispatch",
  commandId: command.commandId,
  threadId: command.threadId,
  messageId: MessageId.make(failoverContinuationMessageId(command.threadId, command.runId)),
  text: `${command.text}${endedWork}`,
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "agent",
  creationSource: "server",
});

/** Whether the caller of a delegated task already got `runId` as the task's result. */
export const resultWasSent = (
  threadId: OrchestrationV2AppThread["id"],
  runId: string,
  transfers: ReadonlyArray<OrchestrationV2ContextTransfer>,
): boolean =>
  transfers.some(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === threadId &&
      transfer.sourcePoint.runId === runId,
  );

export const makeThreadFailoverCommands = <Refusal, EmitError, ReadError>(deps: {
  readonly projectionStore: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThread" | "getThreadRecords"
  >;
  readonly ids: Pick<IdAllocator.IdAllocatorV2["Service"], "derive">;
  readonly refuse: (command: OrchestrationV2ServerCommand, cause: string) => Refusal;
  readonly mapError: (
    command: OrchestrationV2ServerCommand,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, Refusal, R>;
  readonly emit: (
    events: Events,
    command: OrchestrationV2ServerCommand,
  ) => (event: Omit<OrchestrationV2DomainEvent, "id">) => Effect.Effect<unknown, EmitError>;
  /** The thread as this command has left it so far. */
  readonly pendingThread: (
    threadId: OrchestrationV2AppThread["id"],
    events: Events,
  ) => Effect.Effect<OrchestrationV2AppThread, ReadError>;
}) => {
  const { emit, ids, mapError, projectionStore, refuse } = deps;

  const writeThread = (
    command: OrchestrationV2ServerCommand,
    events: Events,
    thread: OrchestrationV2AppThread,
  ) =>
    Effect.flatMap(DateTime.now, (now) =>
      emit(
        events,
        command,
      )({
        // An existing event type, so clients without this feature still apply the thread.
        type: "thread.metadata-updated",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      }),
    );

  const setBackup = Effect.fn("orchestrationV2.dispatch.threadBackupSet")(function* (
    command: CommandOf<"thread.backup.set">,
    events: Events,
  ) {
    const thread = yield* projectionStore.getThread(command.threadId).pipe(mapError(command));
    if (thread.deletedAt !== null)
      return yield* Effect.fail(refuse(command, "The thread is deleted."));
    if (command.providerInstanceId === thread.providerInstanceId) {
      return yield* Effect.fail(
        refuse(command, "A thread's backup cannot be the account it already runs on."),
      );
    }
    const current = thread.backupProviderInstanceId ?? null;
    if (command.replaces !== undefined && command.replaces !== current) {
      return yield* Effect.fail(refuse(command, "The thread's backup changed in the meantime."));
    }
    yield* writeThread(command, events, {
      ...thread,
      backupProviderInstanceId: command.providerInstanceId,
      backupChosen: command.chosen,
    });
  });

  const requestSwitch = Effect.fn("orchestrationV2.dispatch.threadBackupRequestSwitch")(function* (
    command: CommandOf<"thread.backup.request-switch">,
    events: Events,
  ) {
    const { thread, runs } = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
      .pipe(mapError(command));
    const run = runs[0];
    if (run?.status !== "running" || run.providerInstanceId !== thread.providerInstanceId) {
      return yield* Effect.fail(
        refuse(command, "Only the running turn on the thread's own account can ask to move."),
      );
    }
    if (thread.backupProviderInstanceId == null) {
      return yield* Effect.fail(refuse(command, "The thread has no backup account."));
    }
    yield* writeThread(command, events, { ...thread, backupSwitchRunId: command.runId });
  });

  const moveQueuedRuns = Effect.fnUntraced(function* (
    command: CommandOf<"thread.failover">,
    events: Events,
  ) {
    const { runs } = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], { runStatuses: ["queued"] })
      .pipe(mapError(command));
    const now = yield* DateTime.now;
    for (const run of runs) {
      // A message pinned to the old account would wait for its reset, then pull the thread back.
      const moves = run.providerInstanceId === command.from && command.to !== command.from;
      const releases = command.releaseQueue && run.queueHeld === true;
      if (!moves && !releases) continue;
      const moved = {
        ...run,
        ...(moves
          ? {
              providerInstanceId: command.to,
              modelSelection: { ...run.modelSelection, instanceId: command.to },
            }
          : {}),
        ...(releases ? { queueHeld: false } : {}),
      };
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: moved.providerInstanceId,
        occurredAt: now,
        payload: moved,
      });
    }
  });

  const writeNotice = Effect.fnUntraced(function* (
    command: CommandOf<"thread.failover">,
    events: Events,
    run: {
      readonly rootNodeId: OrchestrationV2TurnItem["nodeId"];
      readonly providerThreadId: OrchestrationV2TurnItem["providerThreadId"];
    },
  ) {
    if (command.notice === null) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: command.runId,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: command.from,
      occurredAt: now,
      payload: failoverNoticeItem(ids, {
        threadId: command.threadId,
        run: { id: command.runId, ...run },
        now,
        ...command.notice,
      }),
    });
  });

  /**
   * Continues the thread after `command.runId`. `switchAccount` is the orchestrator's own provider
   * switch, `send` its message dispatch; both add to `events`, so everything commits together.
   */
  const failover = Effect.fn("orchestrationV2.dispatch.threadFailover")(function* <
    E1,
    E2,
    A,
    R1,
    R2,
  >(
    command: CommandOf<"thread.failover">,
    events: Events,
    carryOut: {
      readonly switchAccount: (
        selection: OrchestrationV2AppThread["modelSelection"],
      ) => Effect.Effect<unknown, E1, R1>;
      readonly send: (message: ReturnType<typeof failoverMessage>) => Effect.Effect<A, E2, R2>;
    },
  ) {
    const { thread, runs, providerThreads, turnItems, contextTransfers } = yield* projectionStore
      .getThreadRecords(
        command.threadId,
        ["runs", "providerThreads", "turnItems", "contextTransfers"],
        {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      )
      .pipe(mapError(command));
    const latest = latestExecuted(runs.map((run) => ({ ...run, failure: null })));
    const moves = command.to !== command.from;
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.providerInstanceId !== command.from ||
      (moves && thread.backupProviderInstanceId !== command.to) ||
      (command.requested && thread.backupSwitchRunId == null) ||
      latest?.id !== command.runId ||
      latest.status !== (command.requested ? "completed" : "failed")
    ) {
      return yield* Effect.fail(
        refuse(command, "The thread moved on before its account could be switched."),
      );
    }
    // Its caller already heard that this run failed, or cancelled the task: going on now would do
    // the work a second time beside whatever the caller started instead.
    const cancelled =
      thread.lineage.relationshipToParent === "subagent" && thread.lineage.parentThreadId !== null
        ? (yield* projectionStore
            .getThreadRecords(thread.lineage.parentThreadId, ["subagents"], {
              subagentChildThreadIds: [thread.id],
            })
            .pipe(mapError(command))).subagents.some((task) => task.cancelledRunId === latest.id)
        : false;
    if (cancelled || resultWasSent(thread.id, latest.id, contextTransfers)) {
      return yield* Effect.fail(refuse(command, "The task this thread worked on is over."));
    }
    const endedWork = moves
      ? derivePendingBackgroundWork({
          latestRun: latest,
          providerThreads,
          // Delegated tasks run in threads of their own and survive.
          turnItems: turnItems.filter(
            (item) => item.type !== "subagent" || item.origin !== "app_owned",
          ),
          activeProviderThreadId: thread.activeProviderThreadId,
          runs,
        })
      : [];
    yield* moveQueuedRuns(command, events);
    if (moves) {
      yield* carryOut.switchAccount({ ...thread.modelSelection, instanceId: command.to });
    }
    const switched = yield* deps.pendingThread(command.threadId, events).pipe(mapError(command));
    if (moves || command.requested) {
      yield* writeThread(command, events, {
        ...switched,
        backupSwitchRunId: null,
        ...(moves ? { backupProviderInstanceId: command.nextBackup, backupChosen: false } : {}),
      });
    }
    yield* writeNotice(command, events, latest);
    return yield* carryOut.send(failoverMessage(command, endedWorkText(endedWork)));
  });

  return { setBackup, requestSwitch, failover };
};

/** The one timeline line of a failover step, on the run it followed. */
export const failoverNoticeItem = (
  ids: Pick<IdAllocator.IdAllocatorV2["Service"], "derive">,
  input: {
    readonly threadId: OrchestrationV2TurnItem["threadId"];
    readonly run: {
      readonly id: NonNullable<OrchestrationV2TurnItem["runId"]>;
      readonly rootNodeId: OrchestrationV2TurnItem["nodeId"];
      readonly providerThreadId: OrchestrationV2TurnItem["providerThreadId"];
    };
    readonly now: DateTime.Utc;
    readonly signal: string;
    readonly title: string;
    readonly message: string;
    readonly accountSwitch: OrchestrationV2AccountSwitch;
    readonly level?: "error";
  },
): OrchestrationV2TurnItem => ({
  id: ids.derive.runSignalTurnItem({ runId: input.run.id, signal: input.signal }),
  threadId: input.threadId,
  runId: input.run.id,
  nodeId: input.run.rootNodeId,
  providerThreadId: input.run.providerThreadId ?? null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  // EventSink allocates the real position, after the run's existing items.
  ordinal: 0,
  status: "completed",
  title: input.title,
  startedAt: input.now,
  completedAt: input.now,
  updatedAt: input.now,
  type: "system_notice",
  message: input.message,
  accountSwitch: input.accountSwitch,
  ...(input.level === undefined ? {} : { level: input.level }),
});
