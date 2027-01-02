/**
 * duHell fork: gives every thread a backup account and moves a thread to it when a run failed
 * because its own account refuses work. It follows events and keeps the few threads that wait in
 * memory; only a start reads the database for them. Rules: ProviderFailover.ts, ThreadBackup.ts.
 */
import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AccountSwitch,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { isPaidProvider } from "@t3tools/shared/paidProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as FailoverSignals from "./FailoverSignals.ts";
import { failoverNoticeText } from "./failoverNoticeText.ts";
import { callerOf, makeHelperWaits, runsOfWait } from "./HelperWaits.ts";
import * as ProviderAccountRefusals from "./ProviderAccountRefusals.ts";
import {
  FAILOVER_LOOKBACK_MS,
  accountSwitchReason,
  exhaustionFromRun,
  failedAgainOnResume,
  failoverCause,
  failoverContinuationText,
  failoverDeclinedText,
  failoverResumeText,
  latestExecuted,
  providerFailoverDecision,
  type FailoverDecision,
} from "./ProviderFailover.ts";
import {
  accountProblem,
  backupProblem,
  goesOnByItself,
  opensAtMs,
  listedPlans,
  pickBackup,
  standingBackup,
  type AccountsInput,
  type BackupThread,
} from "./ThreadBackup.ts";
import { failoverNoticeItem, resultWasSent } from "./ThreadFailoverCommands.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Tries for a move the orchestrator refuses while nothing about the thread changes. */
const MOVE_ATTEMPTS = 3;
const MOVE_RETRY_MS = 10_000;

const STOP_SIGNAL = "provider-failover-stop";
const FAILED_SIGNAL = "provider-failover-failed";

const isOver = (status: OrchestrationV2Run["status"]) =>
  ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);

const isThreadEvent = (
  event: OrchestrationV2DomainEvent,
): event is OrchestrationV2DomainEvent & {
  readonly type: "thread.created" | "thread.metadata-updated" | "thread.provider-switched";
  readonly payload: OrchestrationV2AppThread;
} =>
  event.type === "thread.created" ||
  event.type === "thread.metadata-updated" ||
  event.type === "thread.provider-switched";

/** A step as text in the server's language and as data for clients with one of their own. */
const said = (input: AccountsInput, accountSwitch: OrchestrationV2AccountSwitch) => ({
  message: failoverNoticeText(accountSwitch, input.settings.noticeLanguage),
  accountSwitch,
});

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const refusals = yield* ProviderAccountRefusals.ProviderAccountRefusals;
  const signals = yield* FailoverSignals.FailoverSignals;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  /** Threads to look at in the next pass. */
  const dirty = new Set<ThreadId>();
  /**
   * Threads whose latest run failed for an account cause and that did not go on yet. From `fromMs`
   * a pass looks again once an account works; before that, and at Infinity, only an event helps.
   */
  const waiting = new Map<ThreadId, { readonly thread: BackupThread; readonly fromMs: number }>();
  /** Waiting threads whose callers were told that nothing goes on by itself. */
  const givenUp = new Set<ThreadId>();
  /** Threads whose agent asked to move; their completed runs are looked at. */
  const requested = new Set<ThreadId>();
  /**
   * Threads known to have a backup, threads to give one to, and those no account is left for.
   * `covered` holds the backup the server gave, or null for one somebody chose.
   */
  const covered = new Map<ThreadId, ProviderInstanceId | null>();
  const uncovered = new Set<ThreadId>();
  const unlucky = new Set<ThreadId>();
  /** Threads whose caller got a result or cancelled while they waited. */
  const callerDone = new Set<ThreadId>();
  const helperWaits = makeHelperWaits({
    signals,
    getThreadRecords: projections.getThreadRecords,
    dispatch: threads.dispatch,
  });
  const refusedMoves = new Map<RunId, number>();
  let started = false;

  const accounts = Effect.gen(function* () {
    const providers = yield* providerRegistry.getProviders;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const current = yield* settings.getSettings;
    signals.setListedPlans(new Set(listedPlans({ providers, settings: current })));
    return {
      providers,
      settings: current,
      exhaustion: (instanceId, model) => refusals.standing(providers, nowMs, instanceId, model),
      nowMs,
    } satisfies AccountsInput;
  });

  /** Remembers what `event` makes worth a look; true when a pass has something to do now. */
  const follow = (event: OrchestrationV2DomainEvent): boolean => {
    const threadId = event.threadId;
    if (isThreadEvent(event)) {
      const thread = event.payload;
      if (thread.backupSwitchRunId == null) requested.delete(threadId);
      else requested.add(threadId);
      // Landing on a new account can leave a full one as the backup, so it is judged again.
      if (thread.backupProviderInstanceId == null || event.type === "thread.provider-switched") {
        covered.delete(threadId);
        uncovered.add(threadId);
      } else {
        covered.set(
          threadId,
          thread.backupChosen === true ? null : thread.backupProviderInstanceId,
        );
        uncovered.delete(threadId);
      }
    }
    if (event.type === "run.created" && !covered.has(threadId) && !unlucky.has(threadId)) {
      uncovered.add(threadId);
    }
    const failed =
      (event.type === "run.updated" && event.payload.status === "failed") ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "error" &&
        event.payload.status === "failed");
    if (failed || (requested.has(threadId) && event.type === "run.updated")) dirty.add(threadId);
    if (
      event.type === "subagent.updated" &&
      event.payload.childThreadId !== null &&
      event.payload.result !== null &&
      signals.wait(event.payload.childThreadId) !== undefined
    ) {
      callerDone.add(event.payload.childThreadId);
    }
    // Anything that happens to a waiting thread can be what it waits for.
    if (
      waiting.has(threadId) &&
      (event.type.startsWith("thread.") ||
        event.type.startsWith("run.") ||
        event.type === "runtime-request.updated" ||
        (event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request"))
    ) {
      dirty.add(threadId);
    }
    return dirty.has(threadId) || uncovered.has(threadId) || callerDone.size > 0;
  };

  /** Looks again at every backup the server gave that is no plan on the list. */
  const judgeGiven = (input: AccountsInput) => {
    const plans = new Set(listedPlans(input));
    for (const [threadId, backup] of covered) {
      if (backup !== null && !plans.has(backup)) uncovered.add(threadId);
    }
  };

  const cover = Effect.fn("ProviderFailoverWorker.cover")(function* (
    input: AccountsInput,
    threadId: ThreadId,
  ) {
    const thread = yield* projections.getThread(threadId);
    const current = thread.backupProviderInstanceId ?? null;
    const standing = standingBackup(input, thread);
    const given = thread.backupChosen === true ? null : current;
    uncovered.delete(threadId);
    unlucky.delete(threadId);
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      isProviderNativeSubagentThread(thread) ||
      (standing !== null &&
        // One somebody chose stays, even while it is unusable.
        (thread.backupChosen === true || backupProblem(input, thread, standing) === null))
    ) {
      if (standing !== null) covered.set(threadId, given);
      return;
    }
    const picked = pickBackup(input, thread);
    // The old backup stays when nothing better is free, if the server may name it at all.
    if (picked === null && standing !== null) {
      covered.set(threadId, given);
      return;
    }
    if (picked === null) unlucky.add(threadId);
    if (picked === current) return;
    yield* threads.dispatch({
      type: "thread.backup.set",
      commandId: CommandId.make(`thread-backup:${threadId}:${input.nowMs}`),
      threadId,
      providerInstanceId: picked,
      chosen: false,
      replaces: current,
    });
    if (picked !== null) covered.set(threadId, picked);
  });

  const read = Effect.fn("ProviderFailoverWorker.read")(function* (threadId: ThreadId) {
    const { thread, runs, turnItems, runtimeRequests, contextTransfers } =
      yield* projections.getThreadRecords(
        threadId,
        ["runs", "turnItems", "runtimeRequests", "contextTransfers"],
        {
          turnItemTypes: ["error", "system_notice", "run_interrupt_request"],
          runtimeRequestStatuses: ["pending"],
        },
      );
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const failoverRuns = runs.map((run) => ({
      ...run,
      failure: latestRootProviderFailure(run, turnItems),
    }));
    for (const run of failoverRuns) {
      const refusal = exhaustionFromRun(run);
      if (refusal === null || refusal.failedAtMs < nowMs - FAILOVER_LOOKBACK_MS) continue;
      refusals.note(
        failedAgainOnResume(threadId, run, failoverRuns)
          ? { ...refusal, ignoresReadings: true }
          : refusal,
        nowMs,
      );
    }
    const latest = latestExecuted(failoverRuns);
    const over =
      latest !== null &&
      latest.status === "failed" &&
      (resultWasSent(threadId, latest.id, contextTransfers) ||
        turnItems.some(
          (item) => item.type === "run_interrupt_request" && item.runId === latest.id,
        ));
    return {
      thread,
      asksUser: runtimeRequests.length > 0,
      runs: failoverRuns,
      noticeIds: new Set(turnItems.map((item) => item.id as string)),
      blocked:
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.settledOverride === "settled" ||
        isProviderNativeSubagentThread(thread) ||
        runtimeRequests.length > 0 ||
        over,
    };
  });

  const writeNotice = Effect.fn("ProviderFailoverWorker.writeNotice")(function* (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run;
    readonly signal: string;
    readonly title: string;
    readonly message: string;
    readonly accountSwitch: OrchestrationV2AccountSwitch;
    readonly level?: "error";
  }) {
    const { thread, run, ...notice } = input;
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`${notice.signal}:${run.id}`);
    yield* eventSink.write({
      commandId,
      events: [
        {
          id: yield* ids.allocate.event({ threadId: thread.id, commandId }),
          type: "turn-item.updated",
          threadId: thread.id,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: failoverNoticeItem(ids, { threadId: thread.id, run, now, ...notice }),
        },
      ],
    });
  });

  /**
   * Nothing goes on by itself any more, so whoever waits for the run hears that it failed. Awaited
   * before any other look at the thread: a move while the caller is being told would start the
   * work again beside the caller's replacement.
   */
  const giveUp = Effect.fn("ProviderFailoverWorker.giveUp")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    givenUp.add(threadId);
    yield* signals.giveUp(runId);
    yield* threads.recoverDelegatedTask(threadId).pipe(Effect.retry({ times: 3 }));
  });

  const guarded = <E>(threadId: ThreadId, step: string, effect: Effect.Effect<void, E>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.provider-failover.failed", { threadId, step, cause }),
      ),
    );

  const stopNoticeId = (runId: RunId) =>
    ids.derive.runSignalTurnItem({ runId, signal: STOP_SIGNAL });

  const waitOver = (thread: OrchestrationV2AppThread) =>
    thread.lineage.relationshipToParent !== "subagent" || thread.lineage.parentThreadId === null
      ? Effect.sync(() => signals.endWait(thread.id))
      : guarded(thread.id, "wait-over", helperWaits.over(thread.id, thread.lineage.parentThreadId));

  const tellCaller = (input: AccountsInput, threadId: ThreadId, answers: boolean) =>
    guarded(
      threadId,
      "tell",
      helperWaits.tell(threadId, {
        answers,
        callerWorks: (caller) =>
          accountProblem(input, caller, caller.providerInstanceId) === null ||
          (caller.backupProviderInstanceId != null &&
            backupProblem(input, caller, caller.backupProviderInstanceId) === null),
      }),
    );

  const move = Effect.fn("ProviderFailoverWorker.move")(function* (
    input: AccountsInput,
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    decision: Exclude<FailoverDecision, { readonly type: "wait" }>,
  ) {
    const name = (id: string) =>
      input.providers.find((provider) => provider.instanceId === id)?.displayName ?? id;
    const from = thread.providerInstanceId;
    const to =
      decision.type === "resume" || decision.to === null
        ? from
        : ProviderInstanceId.make(decision.to);
    const cause = decision.type === "requested" ? null : decision.cause;
    const backup = thread.backupProviderInstanceId ?? null;
    const nextBackup =
      pickBackup(input, { ...thread, providerInstanceId: to }) ??
      (to !== from && listedPlans(input).includes(from) ? from : null);
    const paid = input.providers.some(
      (provider) => provider.instanceId === to && isPaidProvider(provider),
    );
    const attempts = (refusedMoves.get(run.id) ?? 0) + 1;
    waiting.set(thread.id, {
      thread,
      fromMs: attempts < MOVE_ATTEMPTS ? input.nowMs + MOVE_RETRY_MS * attempts : Infinity,
    });
    if (attempts > MOVE_ATTEMPTS) return;
    yield* Effect.logWarning("orchestration-v2.provider-failover.move", {
      threadId: thread.id,
      runId: run.id,
      decision: decision.type,
      from,
      to,
      cause,
    });
    const text =
      to !== from
        ? failoverContinuationText({ from, to, backup: nextBackup, cause })
        : cause !== null
          ? failoverResumeText(from, cause)
          : failoverDeclinedText(
              from,
              backup ?? "account",
              (backup === null
                ? null
                : backupProblem(input, thread, ProviderInstanceId.make(backup))) ??
                "is not usable any more",
            );
    yield* signals.moving(run.id);
    const result = yield* Effect.result(
      threads.dispatch({
        type: "thread.failover",
        // A refused id stays refused, so every attempt has its own.
        commandId: CommandId.make(`thread-failover:${run.id}:${input.nowMs}:${attempts}`),
        threadId: thread.id,
        runId: run.id,
        from,
        to,
        nextBackup,
        requested: decision.type === "requested",
        // A usage limit does not hold the queue; every other failure of the account did.
        releaseQueue: cause !== null && cause !== "usage_limit",
        notice:
          to !== from
            ? {
                signal: "provider-failover",
                title: "Provider failover",
                ...said(input, {
                  type: "switch",
                  to: name(to),
                  paid,
                  reason: cause === null ? null : accountSwitchReason(cause, name(from)),
                }),
              }
            : cause !== null
              ? {
                  signal: "provider-failover-resume",
                  title: "Provider failover: resumed",
                  ...said(input, { type: "back", to: name(to), usableAgain: true }),
                }
              : null,
        text,
      }),
    );
    if (Result.isSuccess(result)) {
      refusedMoves.delete(run.id);
      waiting.delete(thread.id);
      givenUp.delete(thread.id);
      yield* signals.continued(run.id);
      return yield* waitOver(thread);
    }
    yield* signals.refused(run.id);
    refusedMoves.set(run.id, attempts);
    yield* Effect.logWarning("orchestration-v2.provider-failover.refused", {
      threadId: thread.id,
      to,
      cause: result.failure,
    });
    // The thread may only have moved on; the next look at it decides.
    if (attempts < MOVE_ATTEMPTS) return;
    yield* writeNotice({
      thread,
      run,
      signal: FAILED_SIGNAL,
      title: "Provider failover failed",
      level: "error",
      ...said(input, { type: "failed", to: name(to), detail: result.failure.message }),
    });
    yield* giveUp(thread.id, run.id);
  });

  const look = Effect.fn("ProviderFailoverWorker.look")(function* (threadId: ThreadId) {
    const { thread, runs, noticeIds, blocked, asksUser } = yield* read(threadId);
    // Read after this thread's own refusal was noted, so it counts.
    const input = yield* accounts;
    const stored = thread.backupProviderInstanceId ?? null;
    const backup = standingBackup(input, thread) ?? pickBackup(input, thread);
    if (backup !== stored) uncovered.add(threadId);
    const decision = providerFailoverDecision({
      threadId,
      accountId: thread.providerInstanceId,
      backupId: backup,
      requestedByRunId: thread.backupSwitchRunId ?? null,
      runs,
      blocked,
      usable: (instanceId) => {
        const id = ProviderInstanceId.make(instanceId);
        return id === thread.providerInstanceId
          ? accountProblem(input, thread, id) === null
          : backupProblem(input, thread, id) === null;
      },
    });
    if (decision === null) {
      // Only a thread that waited shows the line, so the others cost no read.
      if (runs.some((run) => noticeIds.has(stopNoticeId(run.id)))) yield* waitOver(thread);
      // Archived, settled, asking the user or about to start a queued message: an event ends that.
      const latest = latestExecuted(runs);
      const asked = latest?.status === "completed" && thread.backupSwitchRunId != null;
      if (latest === null || (failoverCause(latest.failure) === null && !asked)) {
        waiting.delete(threadId);
        givenUp.delete(threadId);
        return;
      }
      waiting.set(threadId, { thread, fromMs: Infinity });
      const goesOn =
        asksUser ||
        runs.some((run) => run.id !== latest.id && !isOver(run.status) && run.queueHeld !== true);
      if (!goesOn) yield* giveUp(threadId, latest.id);
      return;
    }
    const run = runs.find((candidate) => candidate.id === decision.run.id)!;
    if (decision.type !== "wait") {
      // A run can fail before the thread got its backup, or with one that does not count; the move
      // needs the right one stored. Waiting, so a refusal here is looked at again.
      if (backup !== stored) {
        waiting.set(threadId, { thread, fromMs: 0 });
        yield* cover(input, threadId);
      }
      return yield* move(input, { ...thread, backupProviderInstanceId: backup }, run, decision);
    }
    const standing = { ...thread, backupProviderInstanceId: backup };
    waiting.set(threadId, { thread: standing, fromMs: 0 });
    const goesOn = goesOnByItself(input, standing);
    const untilMs = goesOn ? opensAtMs(input, standing) : null;
    if (untilMs === null) {
      yield* waitOver(thread);
    } else {
      const failedRuns = runsOfWait(threadId, run, runs);
      signals.startWait(threadId, {
        key: failedRuns.at(-1)!.id,
        untilMs,
        caller: callerOf(thread, run),
        told: failedRuns.some((failed) => noticeIds.has(stopNoticeId(failed.id))),
      });
      yield* tellCaller(input, threadId, false);
    }
    if (noticeIds.has(stopNoticeId(run.id))) {
      if (!goesOn) yield* giveUp(threadId, run.id);
      return;
    }
    const name = (id: string) =>
      input.providers.find((provider) => provider.instanceId === id)?.displayName ?? id;
    yield* writeNotice({
      thread,
      run,
      signal: STOP_SIGNAL,
      title: "Provider failover stopped",
      ...said(input, {
        type: "wait",
        reason: accountSwitchReason(decision.cause, name(thread.providerInstanceId)),
        backup: backup === null ? null : name(backup),
      }),
    });
    yield* tellCaller(input, threadId, true);
    if (!goesOn) yield* giveUp(threadId, run.id);
  });

  const pass = Effect.fn("ProviderFailoverWorker.pass")(function* () {
    if (!started) {
      const since = DateTime.subtract(yield* DateTime.now, { milliseconds: FAILOVER_LOOKBACK_MS });
      const start = yield* projections.getProviderFailoverStart(since);
      // Every refusal counts before any thread picks an account.
      yield* Effect.forEach(
        start.failed,
        (threadId) => guarded(threadId, "read", read(threadId).pipe(Effect.asVoid)),
        { discard: true },
      );
      for (const threadId of [...start.failed, ...start.requested]) dirty.add(threadId);
      for (const threadId of start.requested) requested.add(threadId);
      for (const threadId of start.withoutBackup) uncovered.add(threadId);
      for (const { threadId, backup } of start.given) covered.set(threadId, backup);
      started = true;
      judgeGiven(yield* accounts);
    }
    for (const threadId of Array.from(callerDone)) {
      callerDone.delete(threadId);
      yield* guarded(
        threadId,
        "caller-done",
        projections.getThread(threadId).pipe(Effect.flatMap(waitOver)),
      );
    }
    if (dirty.size === 0 && waiting.size === 0 && uncovered.size === 0) return;
    const input = yield* accounts;
    for (const [threadId, { thread, fromMs }] of waiting) {
      if (fromMs > input.nowMs) continue;
      const backup = thread.backupProviderInstanceId;
      if (
        (!givenUp.has(threadId) && !goesOnByItself(input, thread)) ||
        accountProblem(input, thread, thread.providerInstanceId) === null ||
        (backup != null && backupProblem(input, thread, backup) === null)
      ) {
        dirty.add(threadId);
      }
    }
    for (const threadId of Array.from(dirty)) {
      dirty.delete(threadId);
      yield* guarded(threadId, "look", look(threadId));
    }
    // Told late when its blocking call was cut off or the caller had no account either.
    for (const threadId of waiting.keys()) {
      if (signals.wait(threadId)?.told === false) yield* tellCaller(input, threadId, true);
    }
    for (const threadId of Array.from(uncovered)) {
      yield* guarded(threadId, "cover", cover(input, threadId));
    }
  });
  const permit = yield* Semaphore.make(1);
  const run = permit.withPermits(1)(pass());

  const passNow = run.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.provider-failover.pass-failed", { cause }),
    ),
  );
  const accountsChanged = Effect.gen(function* () {
    for (const threadId of unlucky) uncovered.add(threadId);
    unlucky.clear();
    judgeGiven(yield* accounts);
    yield* passNow;
  });
  // The stream subscribes some time after its fork. Read from here on, it still brings what
  // happened between the first pass's look at the database and that moment.
  const sequence = yield* eventSink.latestSequence();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems", sequence), (event) => {
      const due = follow(event);
      if (event.type === "run.updated" && event.payload.status === "completed") {
        const run = event.payload;
        return Effect.flatMap(DateTime.now, (now) =>
          // An account that works after all is news like a reset.
          refusals.completed(run, DateTime.toEpochMillis(now))
            ? accountsChanged
            : due
              ? passNow
              : Effect.void,
        );
      }
      return due ? passNow : Effect.void;
    }),
  );
  // Subscribed before the fork: a change to the list until then would otherwise be lost for good.
  const settingsChanges = yield* settings.subscribeChanges;
  yield* forkParked(Stream.runForEach(settingsChanges, () => accountsChanged));
  // A reset, a sign-in or a new account shows here first.
  yield* forkParked(Stream.runForEach(providerRegistry.streamChanges, () => accountsChanged));
  return run;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const run = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    // A reset time that passes raises no event; a tick without waiting threads is free.
    yield* scheduler.register("provider-failover", run);
  }),
);
