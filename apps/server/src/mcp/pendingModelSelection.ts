import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { dispatchFailure, newCommandId } from "./threadAccess.ts";

type Threads = Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "waitForThread" | "getProjectThreadRecords" | "dispatch"
>;

const BACKGROUND_WORK_REJECTION = /still running background agents or commands/;

/** A refusal carries its text as `cause`; one replayed from a command receipt as `detail`. */
const rejectionText = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return String(error);
  const fields = error as { readonly cause?: unknown; readonly detail?: unknown };
  for (const value of [fields.cause, fields.detail]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return error instanceof Error ? error.message : String(error);
};

/** Whether a selection change was refused only because background work still runs. */
const isBackgroundWorkRefusal = (error: unknown): boolean =>
  BACKGROUND_WORK_REJECTION.test(rejectionText(error));

const PENDING_SELECTION_WAIT_MS = 60_000;
const PENDING_SELECTION_GIVE_UP = Duration.hours(24);
const PENDING_SELECTION_RETRY = Duration.seconds(10);
/** The latest selection scheduled per thread; an earlier one that still waits gives way to it. */
const pendingSelections = new Map<ThreadId, ModelSelection>();

/**
 * Applies a provider selection a busy thread could not take yet, once its turn and background work
 * have ended. It never interrupts them. It gives up when the selection changed meanwhile, which
 * includes a queued message that already carried it, or when a later request replaced it.
 */
const applySelectionWhenIdle = Effect.fn("mcp.applySelectionWhenIdle")(function* (
  threads: Threads,
  target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
  previous: ModelSelection,
  next: ModelSelection,
) {
  while (pendingSelections.get(target.threadId) === next) {
    yield* threads
      .waitForThread({ ...target, timeoutMs: PENDING_SELECTION_WAIT_MS })
      .pipe(Effect.ignore);
    const projection = yield* threads.getProjectThreadRecords(target, ["runs"], {
      turnItemTypes: [],
    });
    if (pendingSelections.get(target.threadId) !== next) return;
    if (!modelSelectionsEqual(projection.thread.modelSelection, previous)) return;
    // Asking for the current selection again only took back what was scheduled before.
    if (modelSelectionsEqual(previous, next)) return;
    if (projection.runs.some(ThreadManagement.isActiveRun)) {
      yield* Effect.sleep(Duration.seconds(2));
      continue;
    }
    const refusal = yield* threads
      .dispatch({
        type: modelSelectionCommandType(projection.thread.providerInstanceId, next),
        threadId: target.threadId,
        commandId: yield* newCommandId(),
        modelSelection: next,
      })
      .pipe(
        Effect.as(null),
        Effect.catchIf(isBackgroundWorkRefusal, (error) => Effect.succeed(error)),
      );
    if (refusal === null) return;
    // The turn is over but its background work is not, and a switch now would end that work.
    yield* Effect.sleep(PENDING_SELECTION_RETRY);
  }
});

/**
 * Schedules a selection a busy thread cannot take yet and tells the caller so. Undefined when the
 * thread is idle: the caller applies the selection itself.
 */
export const scheduleSelectionWhenBusy = Effect.fn("mcp.scheduleSelectionWhenBusy")(function* (
  threads: Threads,
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  modelSelection: ModelSelection,
) {
  const { thread } = projection;
  const queued = queuedRunsInDeliveryOrder(projection);
  if (!projection.runs.some(ThreadManagement.isActiveRun) && queued.length === 0) {
    pendingSelections.delete(thread.id);
    return undefined;
  }
  // Queued messages start their turns on the selection they carry, so they take it now.
  let queuedMessagesUpdated = 0;
  for (const run of queued) {
    const message = projection.messages.find((entry) => entry.id === run.userMessageId);
    // Completion deliveries and guest messages cannot be edited; they follow the thread.
    if (
      message === undefined ||
      message.delegatedCompletion !== undefined ||
      message.notification !== undefined ||
      message.context?.guest !== undefined
    ) {
      continue;
    }
    yield* threads
      .dispatch({
        type: "queued-run.edit",
        threadId: thread.id,
        commandId: yield* newCommandId(),
        runId: run.id,
        text: message.text,
        modelSelection,
      })
      .pipe(Effect.mapError(dispatchFailure));
    queuedMessagesUpdated += 1;
  }
  pendingSelections.set(thread.id, modelSelection);
  yield* applySelectionWhenIdle(
    threads,
    { projectId: thread.projectId, threadId: thread.id },
    thread.modelSelection,
    modelSelection,
  ).pipe(
    Effect.timeout(PENDING_SELECTION_GIVE_UP),
    Effect.catchCause((cause) =>
      Effect.logWarning("pending provider selection was not applied", { cause }),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        if (pendingSelections.get(thread.id) === modelSelection) {
          pendingSelections.delete(thread.id);
        }
      }),
    ),
    Effect.forkDetach,
  );
  return {
    deferred: true as const,
    queuedMessagesUpdated,
    message:
      "The thread is busy, so the change is scheduled: it applies from the next turn, queued messages included. The running turn and background work keep going on the current provider.",
  };
});
