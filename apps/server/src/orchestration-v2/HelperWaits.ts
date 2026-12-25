/**
 * duHell fork: tells the caller of a delegated task once that every account of the task is full
 * and when it goes on, so the caller can plan around it. A caller that blocks in its tool call
 * hears it as that call's answer, any other one as a message. The result comes later all the same.
 * Rules and orders: threadBackup/HelperWaits.tla.
 */
import { CommandId, MessageId, type NodeId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as FailoverSignals from "./FailoverSignals.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { failoverCause, failoverContinuedRunId, type FailoverRun } from "./ProviderFailover.ts";

/** A continuation that failed this soon did no work, so the task still waits as before. */
const SAME_WAIT_MS = 5 * 60 * 1000;

/** The failed runs of one wait, latest first: a reset that proved wrong does not start a new one. */
export function runsOfWait(
  threadId: ThreadId,
  run: FailoverRun,
  runs: ReadonlyArray<FailoverRun>,
): ReadonlyArray<FailoverRun> {
  const wait = [run];
  for (;;) {
    const last = wait.at(-1)!;
    if (
      last.startedAt === null ||
      last.completedAt === null ||
      DateTime.toEpochMillis(last.completedAt) - DateTime.toEpochMillis(last.startedAt) >=
        SAME_WAIT_MS
    ) {
      return wait;
    }
    const continuedId = failoverContinuedRunId(threadId, last.userMessageId);
    const continued = runs.find((other) => other.id === continuedId);
    if (
      continued === undefined ||
      continued.status !== "failed" ||
      failoverCause(continued.failure) === null
    ) {
      return wait;
    }
    wait.push(continued);
  }
}

/** The task a thread works on for another one here, if any. */
export const callerOf = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "forkedFrom">,
  run: { readonly delegatedTaskId?: NodeId | undefined },
): FailoverSignals.WaitCaller | null => {
  const threadId = thread.lineage.parentThreadId;
  const taskId =
    run.delegatedTaskId ??
    (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
  return thread.lineage.relationshipToParent !== "subagent" ||
    threadId === null ||
    taskId === undefined
    ? null
    : { threadId, taskId };
};

const MESSAGE_PREFIX = "message:helper-waits:";
const messagePrefix = (childThreadId: ThreadId) => `${MESSAGE_PREFIX}${childThreadId}:`;

/** The orchestrator drops one, unread or on its way, once the task no longer stands on a failure. */
export const isWaitMessage = (messageId: MessageId) => messageId.startsWith(MESSAGE_PREFIX);

const waitMessage = (
  childThreadId: ThreadId,
  wait: FailoverSignals.HelperWait,
  task: OrchestrationV2Subagent,
  callerThreadId: ThreadId,
): OrchestrationV2ServerCommand => {
  const until = DateTime.formatIso(DateTime.makeUnsafe(wait.untilMs));
  const label = reportLabel(task.title?.trim() || task.prompt);
  const remote = task.remoteChild;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`server:helper-waits:${childThreadId}:${wait.key}`),
    threadId: callerThreadId,
    messageId: MessageId.make(`${messagePrefix(childThreadId)}${wait.key}`),
    text: `Delegated task ${task.id} waits until ${until} for a free account: every account it may use is full. It then goes on by itself, and its result still reaches you once. This is no failure and needs no answer. If you cannot wait, cancel the task with task_cancel before you do its work another way.`,
    notification: {
      source: {
        kind: "delegated_task",
        taskIds: [task.id],
        ...(task.childThreadId === null ? {} : { childThreadId: task.childThreadId }),
      },
      outcome: "updated",
      summary: `Delegated task${label === undefined ? "" : ` "${label}"`} waits until ${until.slice(0, 16).replace("T", " ")} UTC for a free account`,
      ...(remote === undefined
        ? {}
        : {
            threads: [
              {
                environmentId: remote.environmentId,
                threadId: remote.threadId,
                ...(remote.title === undefined ? {} : { title: remote.title }),
              },
            ],
          }),
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  };
};

export const makeHelperWaits = <DispatchError, ReadError>(deps: {
  readonly signals: FailoverSignals.FailoverSignals["Service"];
  readonly getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<"subagents" | "runs">,
    filter: ProjectionStore.ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionStore.ProjectionRecords<"subagents" | "runs">, ReadError>;
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<unknown, DispatchError>;
}) => {
  const { signals } = deps;

  /**
   * Tells the caller of `childThreadId` about its wait, unless it knows. `answers` allows the
   * answer of a blocking call; nothing stored remembers that one, so the thread shows it first.
   */
  const tell = Effect.fn("HelperWaits.tell")(function* (
    childThreadId: ThreadId,
    options: {
      readonly answers: boolean;
      /** Whether the caller could act on it: one without a free account cannot either. */
      readonly callerWorks: (caller: OrchestrationV2AppThread) => boolean;
    },
  ) {
    const wait = signals.wait(childThreadId);
    if (wait === undefined || wait.told || wait.caller === null) return;
    const { threadId, taskId } = wait.caller;
    const { thread, subagents, runs } = yield* deps.getThreadRecords(
      threadId,
      ["subagents", "runs"],
      {
        subagentIds: [taskId],
        runStatuses: ["preparing", "starting", "running", "waiting"],
      },
    );
    const task = subagents.find((candidate) => candidate.origin === "app_owned");
    if (
      task === undefined ||
      task.result !== null ||
      task.completionDelivery?.state === "disposed" ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null
    ) {
      signals.claimWait(wait);
      return;
    }
    if (task.completionWake === "settled_only" && runs.some((run) => run.id === task.runId)) {
      if (options.answers) yield* signals.offerWait(wait);
      return;
    }
    // The call may have answered while this read ran.
    if (!options.callerWorks(thread) || !signals.claimWait(wait)) return;
    yield* deps
      .dispatch(waitMessage(childThreadId, wait, task, threadId))
      .pipe(Effect.onError(() => Effect.sync(() => signals.unclaimWait(wait))));
  });

  /** The wait is over: what the caller did not read yet about it is no news any more. */
  const over = Effect.fn("HelperWaits.over")(function* (
    childThreadId: ThreadId,
    callerThreadId: ThreadId,
  ) {
    signals.endWait(childThreadId);
    const { runs } = yield* deps.getThreadRecords(callerThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const run of runs) {
      if (!run.userMessageId.startsWith(messagePrefix(childThreadId))) continue;
      yield* deps.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`server:helper-waits-over:${run.id}`),
        threadId: callerThreadId,
        runId: run.id,
      });
    }
  });

  return { tell, over };
};
