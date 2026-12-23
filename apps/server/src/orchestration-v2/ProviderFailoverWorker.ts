/**
 * duHell fork: with `providerFailoverChain` set, moves a thread whose run failed for an account
 * cause to the next usable chain instance and continues it; between runs it goes back to a
 * cheaper instance that works again. Decisions live in ProviderFailover.ts.
 */
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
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
  failoverContinuationMessageId,
  failoverContinuationText,
  failoverNoticeText,
  isPaidProvider,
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
import {
  makeSwitchAttempts,
  SWITCH_FAILED_SIGNAL,
  SWITCH_WAIT_SIGNAL,
} from "./ProviderFailoverSwitch.ts";

/** Failures older than this neither move threads nor mark instances exhausted. */
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const NOTICE_SIGNALS = [
  "provider-failover",
  "provider-failover-stop",
  "provider-failover-resume",
  "provider-failover-return",
  SWITCH_FAILED_SIGNAL,
];

const affectsFailover = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

function readUsageFreeAt(providers: Iterable<ServerProvider>): ReadonlyMap<string, number> {
  const usageFreeAt = new Map<string, number>();
  for (const provider of providers) {
    const freeAtMs = usageFreeAtMs(provider);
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
  const switches = makeSwitchAttempts();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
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
      const usageFreeAt = readUsageFreeAt(providers);
      return [...exhaustions.values()].some((entry) => isLimitLifted(entry, usageFreeAt))
        ? due.invalidate
        : Effect.void;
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
      commandPrefix: `${input.signal}-switch:${run.id}`,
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

  const carryOut = Effect.fn("ProviderFailoverWorker.carryOut")(function* (input: {
    readonly threadId: ThreadId;
    readonly decision: FailoverDecision;
    readonly runs: ReadonlyMap<string, OrchestrationV2Run>;
    readonly modelSelection: OrchestrationV2Run["modelSelection"];
    readonly waitNoticedRunIds: ReadonlySet<string>;
    readonly nowMs: number;
    readonly displayName: (instanceId: string) => string;
    readonly isPaid: (instanceId: string) => boolean;
  }) {
    const { decision, threadId, displayName } = input;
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
      const messageId = failoverContinuationMessageId(threadId, decision.failedRunId);
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(messageId),
        messageId: MessageId.make(messageId),
        threadId,
        text: failoverResumeText(decision.from, decision.to, decision.cause),
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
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
      yield* writeNotice({
        threadId,
        run,
        signal: "provider-failover",
        title: "Provider failover",
        message: failoverNoticeText({
          type: "switch",
          from: displayName(decision.from),
          to: displayName(decision.to),
          cause: decision.cause,
          paid: input.isPaid(decision.to),
        }),
      });
      const messageId = failoverContinuationMessageId(threadId, decision.failedRunId);
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(messageId),
        messageId: MessageId.make(messageId),
        threadId,
        text: failoverContinuationText(decision.from, decision.to, decision.cause),
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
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
      readonly blocked: boolean;
      readonly threadInstanceId: ProviderInstanceId;
      readonly modelSelection: OrchestrationV2Run["modelSelection"];
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly failoverRuns: ReadonlyArray<FailoverRun>;
      readonly noticedRunIds: ReadonlySet<string>;
      readonly stoppedRunIds: ReadonlySet<string>;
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
        waitNoticedRunIds,
      });
    }
    const exhaustedUntil = new Map(
      [...exhaustions].map(([instanceId, { untilMs }]) => [instanceId, untilMs] as const),
    );
    let acted = false;
    let wakeAt = Infinity;
    const switchKeys = new Set<string>();
    for (const state of states) {
      const usageExhaustedUntil = new Map<string, number>();
      for (const id of chain) {
        const until = usageExhaustedUntilMs(providers.get(id), nowMs, state.modelSelection.model);
        if (until === null) continue;
        usageExhaustedUntil.set(id, until);
        if (until > nowMs && until < wakeAt) wakeAt = until;
      }
      const decision = providerFailoverDecision({
        chain,
        threadId: state.threadId,
        threadInstanceId: state.threadInstanceId,
        runs: state.failoverRuns,
        blocked: state.blocked,
        noticedRunIds: state.noticedRunIds,
        stoppedRunIds: state.stoppedRunIds,
        health,
        exhaustedUntil,
        usageFreeAt,
        usageExhaustedUntil,
        nowMs,
        allowPaid: preferences.providerFailoverAllowPaid,
      });
      if (decision === null) continue;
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
