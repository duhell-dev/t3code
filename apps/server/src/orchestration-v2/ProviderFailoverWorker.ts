/**
 * duHell fork: with `providerFailoverChain` set, moves a thread whose run failed for an account
 * cause to the next usable chain instance and continues it; between runs it goes back to a
 * cheaper instance that works again. Decisions live in ProviderFailover.ts.
 */
import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  exhaustionFromRun,
  isLimitLifted,
  failoverCause,
  failoverContinuationMessageId,
  failoverContinuationText,
  failoverNoticeText,
  isPaidProvider,
  latestExecuted,
  failoverResumeText,
  normalizeFailoverChain,
  providerFailoverDecision,
  usageExhaustedUntilMs,
  usageFreeAtMs,
  type FailoverDecision,
  type FailoverRun,
  type InstanceHealth,
  type RunExhaustion,
} from "./ProviderFailover.ts";
import { makeSwitchReceipts, switchCommandPrefix } from "./ProviderFailoverReceipts.ts";
import {
  makeSwitchAttempts,
  SWITCH_FAILED_SIGNAL,
  SWITCH_WAIT_SIGNAL,
} from "./ProviderFailoverSwitch.ts";

/** Failures older than this neither move threads nor mark instances exhausted. */
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** Notices written after a switch or resume went through; the continuation follows them. */
const MOVE_SIGNALS = ["provider-failover", "provider-failover-resume"];
const NOTICE_SIGNALS = [
  ...MOVE_SIGNALS,
  "provider-failover-stop",
  "provider-failover-return",
  SWITCH_FAILED_SIGNAL,
];

/** Tries at sending a continuation that a restart or a failure left out; then the thread stays. */
const CONTINUE_ATTEMPTS = 5;
const CONTINUE_RETRY_MS = 10_000;

const affectsFailover = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

function readUsageFreeAt(
  providers: Iterable<ServerProvider>,
  model?: string,
): ReadonlyMap<string, number> {
  const usageFreeAt = new Map<string, number>();
  for (const provider of providers) {
    const freeAtMs = usageFreeAtMs(provider, model);
    if (freeAtMs !== null) usageFreeAt.set(provider.instanceId, freeAtMs);
  }
  return usageFreeAt;
}

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const due = DueHint.make();
  // Instance id -> its longest-lasting failure. Kept across sweeps so a thread that already moved on still tells
  // the others; rebuilt from failed runs after a restart.
  const exhaustions = new Map<string, RunExhaustion>();
  // Models of the threads the last sweep looked at: a limit on one model family leaves room for them.
  let models: ReadonlySet<string | undefined> = new Set();
  const switches = makeSwitchAttempts();
  const switched = yield* makeSwitchReceipts;
  const continues = new Map<string, { readonly attempts: number; readonly retryAtMs: number }>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsFailover(event) ||
      // Background work ending shows on the provider thread; a waiting switch retries then.
      (event.type === "provider-thread.updated" && switches.nudge(event.threadId))
        ? due.invalidate
        : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  // A plan that reopened early shows only in a new usage reading, never as a thread event.
  yield* forkParked(
    Stream.runForEach(providerRegistry.streamChanges, (providers) => {
      const lifted = [undefined, ...models].some((model) => {
        const usageFreeAt = readUsageFreeAt(providers, model);
        return [...exhaustions.values()].some((entry) => isLimitLifted(entry, usageFreeAt));
      });
      return lifted ? due.invalidate : Effect.void;
    }),
  );

  const writeNotice = Effect.fn("ProviderFailoverWorker.writeNotice")(function* (input: {
    readonly threadId: ThreadId;
    readonly run: OrchestrationV2Run;
    readonly signal: string;
    readonly title: string;
    readonly message: string;
    readonly level?: "error";
  }) {
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`${input.signal}:${input.run.id}`);
    const item: OrchestrationV2TurnItem = {
      id: ids.derive.runSignalTurnItem({ runId: input.run.id, signal: input.signal }),
      threadId: input.threadId,
      runId: input.run.id,
      nodeId: input.run.rootNodeId,
      providerThreadId: input.run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      // EventSink allocates the real position, after the run's existing items.
      ordinal: 0,
      status: "completed",
      title: input.title,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "system_notice",
      message: input.message,
      ...(input.level === undefined ? {} : { level: input.level }),
    };
    yield* eventSink.write({
      commandId,
      events: [
        {
          id: yield* ids.allocate.event({ threadId: input.threadId, commandId }),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.run.id,
          ...(input.run.rootNodeId === null ? {} : { nodeId: input.run.rootNodeId }),
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: now,
          payload: item,
        },
      ],
    });
  });

  /** Switches the thread through the waiting attempts; null means switched. */
  const switchThread = Effect.fn("ProviderFailoverWorker.switchThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly run: OrchestrationV2Run;
    readonly signal: string;
    readonly from: string;
    readonly to: string;
    readonly modelSelection: OrchestrationV2Run["modelSelection"];
    readonly waitNoticed: boolean;
    readonly nowMs: number;
    readonly displayName: (instanceId: string) => string;
  }) {
    const { threadId, run } = input;
    const outcome = yield* switches.attempt({
      key: `${input.signal}:${run.id}`,
      threadId,
      commandPrefix: switchCommandPrefix(input.signal, run.id),
      nowMs: input.nowMs,
      from: input.displayName(input.from),
      to: input.displayName(input.to),
      waitNoticed: input.waitNoticed,
      dispatch: (commandId) =>
        threads.dispatch({
          type: "provider.switch",
          commandId,
          threadId,
          modelSelection: input.modelSelection,
        }),
      notice: (notice) => writeNotice({ threadId, run, ...notice }),
    });
    return outcome.type === "switched" ? null : outcome;
  });

  /** `retry` sends under a fresh command id, because a refused id stays refused. */
  const sendContinuation = (
    threadId: ThreadId,
    failedRunId: RunId,
    text: string,
    retry?: string,
  ) => {
    const messageId = failoverContinuationMessageId(threadId, failedRunId);
    return threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(retry === undefined ? messageId : `${messageId}:${retry}`),
      messageId: MessageId.make(messageId),
      threadId,
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
  };

  const carryOut = Effect.fn("ProviderFailoverWorker.carryOut")(function* (input: {
    readonly threadId: ThreadId;
    readonly decision: FailoverDecision;
    readonly runs: ReadonlyMap<string, OrchestrationV2Run>;
    readonly modelSelection: OrchestrationV2Run["modelSelection"];
    readonly moveNoticedRunIds: ReadonlySet<string>;
    readonly waitNoticedRunIds: ReadonlySet<string>;
    readonly nowMs: number;
    readonly displayName: (instanceId: string) => string;
    readonly isPaid: (instanceId: string) => boolean;
  }) {
    const { decision, threadId, displayName } = input;
    const writeSwitchNotice = (
      run: OrchestrationV2Run,
      moved: Extract<FailoverDecision, { readonly type: "switch" | "continue" }>,
    ) =>
      writeNotice({
        threadId,
        run,
        signal: "provider-failover",
        title: "Provider failover",
        message: failoverNoticeText({
          type: "switch",
          from: displayName(moved.from),
          to: displayName(moved.to),
          cause: moved.cause,
          paid: input.isPaid(moved.to),
        }),
      });
    if (decision.type === "stop") {
      const run = input.runs.get(decision.failedRunId)!;
      const message = failoverNoticeText({
        type: "stop",
        from: displayName(decision.from),
        cause: decision.cause,
      });
      yield* Effect.logWarning("orchestration-v2.provider-failover.stopped", {
        threadId,
        runId: decision.failedRunId,
        from: decision.from,
        cause: decision.cause,
        tried: decision.tried,
      });
      yield* writeNotice({
        threadId,
        run,
        signal: "provider-failover-stop",
        title: "Provider failover stopped",
        message,
      });
      return null;
    }
    if (decision.type === "continue") {
      const run = input.runs.get(decision.failedRunId)!;
      yield* Effect.logWarning("orchestration-v2.provider-failover.continue", {
        threadId,
        runId: decision.failedRunId,
        from: decision.from,
        to: decision.to,
        cause: decision.cause,
      });
      if (!input.moveNoticedRunIds.has(run.id)) {
        yield* writeSwitchNotice(run, decision);
      }
      yield* sendContinuation(
        threadId,
        decision.failedRunId,
        failoverContinuationText(decision.from, decision.to, decision.cause),
        `${input.nowMs}`,
      );
      return null;
    }
    const target = ProviderInstanceId.make(decision.to);
    // Model and options stay; only the instance changes (same path as t3_thread_configure).
    const modelSelection = { ...input.modelSelection, instanceId: target };
    if (decision.type === "resume") {
      const run = input.runs.get(decision.failedRunId)!;
      yield* Effect.logWarning("orchestration-v2.provider-failover.resume", {
        threadId,
        runId: decision.failedRunId,
        from: decision.from,
        to: decision.to,
        cause: decision.cause,
      });
      if (decision.to !== decision.from) {
        const blocked = yield* switchThread({
          threadId,
          run,
          signal: "provider-failover-resume",
          from: decision.from,
          to: decision.to,
          modelSelection,
          waitNoticed: input.waitNoticedRunIds.has(run.id),
          nowMs: input.nowMs,
          displayName,
        });
        if (blocked !== null) return blocked;
      }
      yield* writeNotice({
        threadId,
        run,
        signal: "provider-failover-resume",
        title: "Provider failover: resumed",
        message: failoverNoticeText({ type: "resume", to: displayName(decision.to) }),
      });
      yield* sendContinuation(
        threadId,
        decision.failedRunId,
        failoverResumeText(decision.from, decision.to, decision.cause),
      );
      return null;
    }
    if (decision.type === "switch") {
      const run = input.runs.get(decision.failedRunId)!;
      yield* Effect.logWarning("orchestration-v2.provider-failover.switch", {
        threadId,
        runId: decision.failedRunId,
        from: decision.from,
        to: decision.to,
        cause: decision.cause,
      });
      const blocked = yield* switchThread({
        threadId,
        run,
        signal: "provider-failover",
        from: decision.from,
        to: decision.to,
        modelSelection,
        waitNoticed: input.waitNoticedRunIds.has(run.id),
        nowMs: input.nowMs,
        displayName,
      });
      if (blocked !== null) return blocked;
      yield* writeSwitchNotice(run, decision);
      yield* sendContinuation(
        threadId,
        decision.failedRunId,
        failoverContinuationText(decision.from, decision.to, decision.cause),
      );
      return null;
    }
    const run = input.runs.get(decision.lastRunId)!;
    yield* Effect.logInfo("orchestration-v2.provider-failover.return", {
      threadId,
      from: decision.from,
      to: decision.to,
    });
    // Going back is optional and the thread works where it is: wait for background work quietly.
    const blocked = yield* switchThread({
      threadId,
      run,
      signal: "provider-failover-return",
      from: decision.from,
      to: decision.to,
      modelSelection,
      waitNoticed: true,
      nowMs: input.nowMs,
      displayName,
    });
    if (blocked !== null) return blocked;
    yield* writeNotice({
      threadId,
      run,
      signal: "provider-failover-return",
      title: "Provider failover: back",
      message: failoverNoticeText({ type: "return", to: displayName(decision.to) }),
    });
    return null;
  });

  return Effect.fn("ProviderFailoverWorker.sweep")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const chain = normalizeFailoverChain(preferences.providerFailoverChain);
    if (chain.length < 2) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    const health = new Map<string, InstanceHealth>();
    // The usage reading the status already holds (no probe here); judged per thread's model.
    const providers = new Map<string, ServerProvider>();
    for (const provider of yield* providerRegistry.getProviders) {
      providers.set(provider.instanceId, provider);
      health.set(provider.instanceId, {
        usable:
          provider.enabled &&
          provider.installed &&
          provider.status !== "disabled" &&
          provider.auth.status !== "unauthenticated",
        paid: isPaidProvider(provider),
      });
    }
    const usageFreeAt = readUsageFreeAt(providers.values());
    for (const [instanceId, exhaustion] of exhaustions) {
      if (isLimitLifted(exhaustion, usageFreeAt)) exhaustions.delete(instanceId);
    }
    const threadIds = yield* projections.getProviderFailoverThreadIds(
      DateTime.makeUnsafe(nowMs - LOOKBACK_MS),
    );
    // Read every candidate first so all failures count before any thread picks a target.
    const states: Array<{
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly blocked: boolean;
      readonly threadInstanceId: ProviderInstanceId;
      readonly modelSelection: OrchestrationV2Run["modelSelection"];
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly failoverRuns: ReadonlyArray<FailoverRun>;
      readonly noticedRunIds: ReadonlySet<string>;
      readonly stoppedRunIds: ReadonlySet<string>;
      readonly moveNoticedRunIds: ReadonlySet<string>;
      readonly movedRunIds: ReadonlySet<string>;
      readonly waitNoticedRunIds: ReadonlySet<string>;
    }> = [];
    for (const threadId of threadIds) {
      const records = yield* projections
        .getThreadRecords(threadId, ["runs", "turnItems", "runtimeRequests"], {
          turnItemTypes: ["error", "system_notice"],
        })
        .pipe(Effect.option);
      if (records._tag === "None") continue;
      const { thread, runs, turnItems, runtimeRequests } = records.value;
      const noticeIds = new Map(
        runs.flatMap((run) =>
          [...NOTICE_SIGNALS, SWITCH_WAIT_SIGNAL].map(
            (signal) =>
              [
                ids.derive.runSignalTurnItem({ runId: run.id, signal }) as string,
                { runId: run.id as string, signal },
              ] as const,
          ),
        ),
      );
      const noticeSignals = new Map<string, Set<string>>();
      const waitNoticedRunIds = new Set<string>();
      for (const item of turnItems) {
        const notice = noticeIds.get(item.id);
        if (notice === undefined) continue;
        if (notice.signal === SWITCH_WAIT_SIGNAL) {
          waitNoticedRunIds.add(notice.runId);
          continue;
        }
        const signals = noticeSignals.get(notice.runId) ?? new Set<string>();
        signals.add(notice.signal);
        noticeSignals.set(notice.runId, signals);
      }
      const noticedRunIds = new Set(noticeSignals.keys());
      const stoppedRunIds = new Set(
        [...noticeSignals]
          .filter(([, signals]) => signals.size === 1 && signals.has("provider-failover-stop"))
          .map(([runId]) => runId),
      );
      const failoverRuns = runs.map((run) => ({
        ...run,
        failure: latestRootProviderFailure(run, turnItems),
      }));
      const moveNoticedRunIds = new Set(
        [...noticeSignals]
          .filter(([, signals]) => MOVE_SIGNALS.some((signal) => signals.has(signal)))
          .map(([runId]) => runId),
      );
      const movedRunIds = new Set(moveNoticedRunIds);
      const latest = latestExecuted(failoverRuns);
      if (
        latest !== null &&
        latest.providerInstanceId !== thread.providerInstanceId &&
        !movedRunIds.has(latest.id) &&
        failoverCause(latest.failure) !== null &&
        (yield* switched(MOVE_SIGNALS, latest.id))
      ) {
        movedRunIds.add(latest.id);
      }
      for (const run of failoverRuns) {
        const exhausted = exhaustionFromRun(run);
        if (exhausted === null || nowMs - exhausted.untilMs > LOOKBACK_MS) continue;
        if (isLimitLifted(exhausted, usageFreeAt)) continue;
        if ((exhaustions.get(exhausted.instanceId)?.untilMs ?? 0) < exhausted.untilMs) {
          exhaustions.set(exhausted.instanceId, exhausted);
        }
      }
      states.push({
        threadId,
        projectId: thread.projectId,
        blocked:
          thread.archivedAt !== null ||
          thread.deletedAt != null ||
          thread.settledOverride === "settled" ||
          isProviderNativeSubagentThread(thread) ||
          runtimeRequests.some((request) => request.status === "pending"),
        threadInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        runs,
        failoverRuns,
        noticedRunIds,
        stoppedRunIds,
        moveNoticedRunIds,
        movedRunIds,
        waitNoticedRunIds,
      });
    }
    models = new Set(states.map((state) => state.modelSelection.model));
    let acted = false;
    let wakeAt = Infinity;
    const switchKeys = new Set<string>();
    const unfinished = new Set<string>();
    for (const state of states) {
      const usageExhaustedUntil = new Map<string, number>();
      for (const id of chain) {
        const until = usageExhaustedUntilMs(providers.get(id), nowMs, state.modelSelection.model);
        if (until === null) continue;
        usageExhaustedUntil.set(id, until);
        if (until > nowMs && until < wakeAt) wakeAt = until;
      }
      const usageFreeAtForModel = readUsageFreeAt(providers.values(), state.modelSelection.model);
      const exhaustedUntil = new Map(
        [...exhaustions].flatMap(([instanceId, exhaustion]) =>
          isLimitLifted(exhaustion, usageFreeAtForModel)
            ? []
            : [[instanceId, exhaustion.untilMs] as const],
        ),
      );
      const decision = providerFailoverDecision({
        chain,
        threadId: state.threadId,
        threadInstanceId: state.threadInstanceId,
        runs: state.failoverRuns,
        blocked: state.blocked,
        noticedRunIds: state.noticedRunIds,
        stoppedRunIds: state.stoppedRunIds,
        movedRunIds: state.movedRunIds,
        // A project can turn an account off; a run there is refused, so it is no target.
        health: new Map(
          [...health].map(([instanceId, entry]) => [
            instanceId,
            {
              ...entry,
              usable:
                entry.usable &&
                resolveProjectProviderInstanceEnabled(
                  preferences,
                  state.projectId,
                  ProviderInstanceId.make(instanceId),
                ),
            },
          ]),
        ),
        exhaustedUntil,
        usageFreeAt: usageFreeAtForModel,
        usageExhaustedUntil,
        nowMs,
        allowPaid: preferences.providerFailoverAllowPaid,
      });
      if (decision === null) continue;
      if (decision.type === "continue") {
        unfinished.add(decision.failedRunId);
        const last = continues.get(decision.failedRunId);
        if (last !== undefined && last.retryAtMs > nowMs) {
          wakeAt = Math.min(wakeAt, last.retryAtMs);
          continue;
        }
        const attempts = (last?.attempts ?? 0) + 1;
        if (attempts > CONTINUE_ATTEMPTS) continue;
        const retryAtMs = nowMs + CONTINUE_RETRY_MS * attempts;
        continues.set(decision.failedRunId, { attempts, retryAtMs });
      }
      switchKeys.add(
        decision.type === "return"
          ? `provider-failover-return:${decision.lastRunId}`
          : `${decision.type === "resume" ? "provider-failover-resume" : "provider-failover"}:${decision.failedRunId}`,
      );
      const outcome = yield* carryOut({
        threadId: state.threadId,
        decision,
        runs: new Map(state.runs.map((run) => [run.id as string, run])),
        modelSelection: state.modelSelection,
        moveNoticedRunIds: state.moveNoticedRunIds,
        waitNoticedRunIds: state.waitNoticedRunIds,
        nowMs,
        displayName: (instanceId) => providers.get(instanceId)?.displayName ?? instanceId,
        isPaid: (instanceId) => health.get(instanceId)?.paid === true,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.provider-failover.failed", {
            threadId: state.threadId,
            decision: decision.type,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      // A waiting switch is not progress: sleep until its retry instead of every tick.
      if (outcome?.type === "waiting") {
        if (outcome.retryAtMs < wakeAt) wakeAt = outcome.retryAtMs;
        continue;
      }
      acted = true;
    }
    switches.keepOnly(switchKeys);
    for (const runId of continues.keys()) if (!unfinished.has(runId)) continues.delete(runId);
    if (acted) return;
    // Wake when the next exhausted instance may be usable again, for the way back.
    for (const { untilMs: until } of exhaustions.values()) {
      if (until > nowMs && until < wakeAt) wakeAt = until;
    }
    yield* due.record(readVersion, wakeAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("provider-failover", sweep());
  }),
);
