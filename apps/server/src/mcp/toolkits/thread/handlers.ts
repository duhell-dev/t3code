import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import {
  type CommandId,
  type RuntimeRequestId,
  type RunId,
  ThreadId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import { resolveProviderInstanceRef } from "../../providerInventory.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { dispatchErrorCode } from "../../../orchestration-v2/UserFacingErrors.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";

function cutQueuedText(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  return { queuedRunId: run.id, ...cutQueuedText(message.text, limit) };
}
const PENDING_SELECTION_WAIT_MS = 60_000;
const PENDING_SELECTION_GIVE_UP = Duration.hours(24);
const BACKGROUND_WORK_RETRY = Duration.seconds(15);
// The newest selection asked for per thread. An older one still waiting must not apply after it.
const newestSelections = new Map<ThreadId, ModelSelection>();

/**
 * Applies a provider selection a busy thread could not take yet, once its turn and background work
 * have ended. It never interrupts them. It gives up when the selection changed meanwhile, which
 * includes a queued message that already carried it, or when another one was asked for since.
 */
export const applySelectionWhenIdle = Effect.fn("mcp.applySelectionWhenIdle")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "waitForThread" | "getProjectThreadRecords" | "dispatch"
  >,
  target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
  previous: ModelSelection,
  next: ModelSelection,
) {
  newestSelections.set(target.threadId, next);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (newestSelections.get(target.threadId) === next) newestSelections.delete(target.threadId);
    }),
  );
  while (true) {
    yield* threads
      .waitForThread({ ...target, timeoutMs: PENDING_SELECTION_WAIT_MS })
      .pipe(Effect.ignore);
    if (newestSelections.get(target.threadId) !== next) return;
    const projection = yield* threads.getProjectThreadRecords(target, ["runs"], {
      turnItemTypes: [],
    });
    if (!modelSelectionsEqual(projection.thread.modelSelection, previous)) return;
    if (modelSelectionsEqual(previous, next)) return;
    if (projection.runs.some(ThreadManagement.isActiveRun)) {
      yield* Effect.sleep(Duration.seconds(2));
      continue;
    }
    const applied = yield* threads
      .dispatch({
        type: modelSelectionCommandType(projection.thread.providerInstanceId, next),
        threadId: target.threadId,
        commandId: yield* newCommandId(),
        modelSelection: next,
      })
      .pipe(
        Effect.as(true),
        Effect.catchIf(isBackgroundWorkRefusal, () => Effect.succeed(false)),
      );
    if (applied) return;
    // The turn ended but its background work did not, and nothing here reports when it does.
    yield* Effect.sleep(BACKGROUND_WORK_RETRY);
  }
}, Effect.scoped);

const isBackgroundWorkRefusal = (error: { readonly cause?: unknown }) =>
  typeof error.cause === "string" && dispatchErrorCode(error.cause) !== undefined;

const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"]);
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requested = yield* required(input.modelSelection, "modelSelection");
        const { threads, projection } = yield* readThread(input.threadId, ["runs", "messages"]);
        const { thread } = projection;
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        const modelSelection: ModelSelection = {
          ...requested,
          instanceId: yield* resolveProviderInstanceRef(providers, requested.instanceId),
        };
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const queued = queuedRunsInDeliveryOrder(projection);
        const busy = projection.runs.some(ThreadManagement.isActiveRun) || queued.length > 0;
        if (!busy) {
          newestSelections.delete(thread.id);
          const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
          const result = yield* threads
            .dispatch({
              type,
              threadId: thread.id,
              commandId: yield* newCommandId(),
              modelSelection,
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence };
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
          Effect.forkDetach,
        );
        return {
          deferred: true as const,
          queuedMessagesUpdated,
          message:
            "The thread is busy, so the change is scheduled: it applies from the next turn, queued messages included. The running turn and background work keep going on the current provider.",
        };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
          return {
            requestIds: projection.runtimeRequests
              .filter((request) => request.kind === "user_input" && request.status === "pending")
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const answeredBy = McpInvocationContext.callerThread(
          yield* McpInvocationContext.McpInvocationContext,
        );
        const { threads, projection, item } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const questionIds = new Set(item.questions.map((question) => question.id));
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers: normalizeAnswerKeys(answers, questionIds),
            createdBy: "agent",
            creationSource: "mcp",
            ...(answeredBy === undefined ? {} : { answeredBy }),
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const byOwnAgent = caller?.id === projection.thread.id;
      if (input.action === "settle" || (input.action === "archive" && byOwnAgent)) {
        return yield* threads
          .closeThread({ ...common, action: input.action, byOwnAgent })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          command = {
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const icon =
        input.group?.icon ?? (current?.id === input.group?.id ? current?.icon : undefined);
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? {
                ...common,
                type: "thread.group.set",
                group: { ...input.group, ...(icon ? { icon } : {}) },
                expectedGroup: current,
              }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
