import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as CompactionDeferralService from "./CompactionDeferralService.ts";
import * as BlockedStarts from "./BlockedStarts.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as FailoverSignals from "./FailoverSignals.ts";
import * as ProviderAccountRefusals from "./ProviderAccountRefusals.ts";
import * as ProviderFailoverWorker from "./ProviderFailoverWorker.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const planA = ProviderInstanceId.make("planA");
const planB = ProviderInstanceId.make("planB");
const planC = ProviderInstanceId.make("planC");
const keyD = ProviderInstanceId.make("keyD");
const instances = [planA, planB, planC, keyD];
const model = "claude-test";
const failedThreadId = ThreadId.make("thread:failover-worker");
const threadId = failedThreadId;
const projectId = makeThread(threadId, DateTime.makeUnsafe(0)).projectId;
const failedRunId = RunId.make(`run:${failedThreadId}`);

const window = (usedPercent: number, checkedAt = "2026-10-25T00:00:00.000Z") =>
  ({
    checkedAt,
    windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent }],
  }) satisfies NonNullable<ServerProvider["usageLimits"]>;

/** What each account reports; a test changes it to fill or empty one. */
type Accounts = Map<ProviderInstanceId, Partial<ServerProvider>>;

const provider = (instanceId: ProviderInstanceId, state: Partial<ServerProvider> = {}) =>
  ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", ...(instanceId === keyD ? { type: "apiKey" } : {}) },
    checkedAt: "2026-10-25T00:00:00.000Z",
    models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...state,
  }) satisfies ServerProvider;

type Dispatch = ThreadManagement.ThreadManagementServiceShape["dispatch"];

/** The worker over a real orchestrator and database; `start` runs it as a freshly started server. */
const harness = Effect.fn("failoverHarness")(function* (
  disabledInProject?: ProviderInstanceId,
  /** Work the provider session still runs, which holds every other change of account. */
  background = false,
) {
  const accounts: Accounts = new Map();
  const turns: Parameters<typeof McpToolkitSupport.makeScriptedProviderAdapter>[0]["turns"] = [];
  const cwd = yield* checkpointWorkspace("failover-worker");
  const adapters = instances.map((instanceId) => {
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model,
      cwd,
      // One that takes nothing into a running turn, so a message for it waits in the queue.
      capabilities:
        instanceId === keyD
          ? {
              ...ClaudeProviderCapabilities,
              turns: { ...ClaudeProviderCapabilities.turns, supportsActiveSteering: false },
            }
          : ClaudeProviderCapabilities,
      turns,
    });
    return background
      ? {
          ...adapter,
          openSession: (input: Parameters<typeof adapter.openSession>[0]) =>
            Effect.map(adapter.openSession(input), (session) => ({
              ...session,
              backgroundTasksEndWithProcess: true as const,
              hasPendingBackgroundWork: Effect.succeed(true),
              hasPendingBackgroundWorkForThread: () => Effect.succeed(true),
            })),
        }
      : adapter;
  });
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-failover-worker-",
    name: "failover-worker",
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(adapters),
    settings: {
      providerFailoverChain: [planA, planB, planC],
      ...(disabledInProject === undefined
        ? {}
        : {
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [disabledInProject]: { enabled: false } } },
            },
          }),
      providerInstances: Object.fromEntries(
        instances.map((instanceId) => [instanceId, { driver, enabled: true, config: {} }]),
      ),
    },
    providerRegistry: Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (real) => ({
        ...real,
        getProviders: Effect.sync(() =>
          instances.map((instanceId) => provider(instanceId, accounts.get(instanceId))),
        ),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  });
  return {
    base: base.pipe(Layer.provideMerge(FailoverSignals.layer)),
    cwd,
    accounts,
    turns,
  };
});

const start = Effect.fn("startFailoverWorker")(function* (
  wrapDispatch: (dispatch: Dispatch) => Dispatch = (dispatch) => dispatch,
  /** Gets the threads whose callers the worker itself told, not only released to look again. */
  told: Array<ThreadId> = [],
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  let sweep: Effect.Effect<void> = Effect.void;
  yield* Layer.build(
    Layer.fresh(ProviderFailoverWorker.layer).pipe(
      Layer.provide(Layer.fresh(ProviderAccountRefusals.layer)),
      Layer.provide(
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          ...threads,
          dispatch: wrapDispatch(threads.dispatch),
          recoverDelegatedTask: (id) =>
            Effect.tap(threads.recoverDelegatedTask(id), () => Effect.sync(() => told.push(id))),
        }),
      ),
      Layer.provide(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
            }),
        }),
      ),
    ),
  );
  return Effect.suspend(() => sweep);
});

/** A thread on plan A whose only run failed on its limit, with plan B as its backup. */
const seedLimitedThread = Effect.fn("seedLimitedThread")(function* (
  cwd: string,
  backup: ProviderInstanceId | null = planB,
  failure: OrchestrationV2ProviderFailure = limitReached,
) {
  const modelSelection = { instanceId: planA, model };
  const failedRunId = RunId.make(`run:${threadId}`);
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const rootNodeId = NodeId.make(`node:${threadId}`);
  yield* sink.write({
    events: [
      threadCreatedEvent(
        `event:${threadId}:created`,
        makeThread(threadId, now, {
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          backupProviderInstanceId: backup,
          worktreePath: cwd,
        }),
        now,
      ),
      runEvent(
        `event:${threadId}:run`,
        "run.created",
        makeRun(threadId, failedRunId, now, {
          status: "failed",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          rootNodeId,
          completedAt: now,
        }),
        now,
      ),
      turnItemUpdatedEvent(
        `event:${threadId}:error`,
        {
          id: TurnItemId.make(`item:${threadId}:error`),
          threadId,
          runId: failedRunId,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: "Error",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure,
        },
        now,
      ),
    ],
  });
});

/** Lets a test act between the worker's look and its command, as another client could. */
const inBetween =
  (act: (dispatch: Dispatch) => Effect.Effect<unknown, Effect.Error<ReturnType<Dispatch>>>) =>
  (dispatch: Dispatch): Dispatch => {
    let acted = false;
    return (command) =>
      Effect.suspend(() => {
        if (acted || command.type !== "thread.failover") return dispatch(command);
        acted = true;
        return act(dispatch).pipe(Effect.orDie, Effect.andThen(dispatch(command)));
      });
  };

const switchTo = (dispatch: Dispatch, instanceId: ProviderInstanceId) =>
  dispatch({
    type: "provider.switch",
    commandId: CommandId.make(`command:person-switches:${instanceId}`),
    threadId,
    modelSelection: { instanceId, model },
  });

const setBackup = (dispatch: Dispatch, providerInstanceId: ProviderInstanceId) =>
  dispatch({
    type: "thread.backup.set",
    commandId: CommandId.make(`command:manager-sets:${providerInstanceId}`),
    threadId,
    providerInstanceId,
    chosen: true,
  });

const useList = (...providerFailoverChain: ReadonlyArray<ProviderInstanceId>) =>
  Effect.flatMap(
    ServerSettings.ServerSettingsService,
    (settings) => settings.updateSettings({ providerFailoverChain }),
    // The worker hears of it through a stream.
  ).pipe(Effect.andThen(TestClock.adjust("1 second")));

const readThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { thread, runs, turnItems, messages } = yield* orchestrator.getThreadProjection(threadId);
  return {
    account: thread.providerInstanceId as string,
    backup: thread.backupProviderInstanceId as string | null | undefined,
    request: thread.backupSwitchRunId ?? null,
    runs,
    continuations: messages.filter((message) => message.id.startsWith("failover-continue:")),
    notices: turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
    switches: turnItems.flatMap((item) =>
      item.type === "system_notice" ? [item.accountSwitch] : [],
    ),
  };
});

/** Forked before what should set the thread going again; joined, its run has started. */
const continued = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.streamReactorEvents("lifecycle").pipe(
    Stream.filter((event) => event.type === "run.created"),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
});

const dispatcher = Effect.map(
  ThreadManagement.ThreadManagementService,
  (threads) => threads.dispatch,
);

const limitReached = {
  class: "usage_limit",
  message: "You've hit your weekly limit",
  code: "api_error_429",
  retryable: true,
} as const;

const signedOut = {
  class: "provider_error",
  message: "Not logged in",
  code: "authentication_failed",
  retryable: false,
} as const;

/** The provider ends a turn, and everything the server does about it is over when this returns. */
const endTurn = Effect.fn("endTurn")(function* (
  { turn, events }: McpToolkitSupport.ScriptedStartedTurn,
  failure: OrchestrationV2ProviderFailure | null,
  stopped = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const status = stopped ? "interrupted" : failure === null ? "completed" : "failed";
  const ended = yield* orchestrator.streamReactorEvents("lifecycle").pipe(
    Stream.filter(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === turn.threadId &&
        event.payload.status === status,
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
  const now = yield* DateTime.now;
  yield* Queue.offer(events, {
    type: "provider_turn.updated",
    driver,
    providerTurn: {
      id: providerTurnId,
      providerThreadId: turn.providerThread.id,
      nodeId: turn.rootNodeId,
      runAttemptId: turn.attemptId,
      nativeTurnRef: null,
      ordinal: turn.providerTurnOrdinal,
      status,
      startedAt: now,
      completedAt: now,
    },
  });
  const terminal = {
    type: "turn.terminal",
    driver,
    providerThreadId: turn.providerThread.id,
    providerTurnId,
    runOrdinal: turn.runOrdinal,
    threadDisposition: "reusable",
  } as const;
  yield* Queue.offer(
    events,
    failure === null
      ? { ...terminal, status: stopped ? "interrupted" : "completed", failure }
      : {
          ...terminal,
          status: "failed",
          failure,
          failureItemOrdinal: turn.runOrdinal * 100 + 99,
        },
  );
  yield* Fiber.join(ended);
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
});

/** A working thread that delegated a task, whose own turn runs on plan A. */
const delegated = Effect.fn("delegated")(function* (
  cwd: string,
  outputSchema?: OrchestrationV2Run["outputSchema"],
  callerOn = planA,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const effects = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      threadCreatedEvent(
        "event:caller:created",
        makeThread(threadId, now, {
          providerInstanceId: callerOn,
          modelSelection: { instanceId: callerOn, model },
          backupProviderInstanceId: planB,
          worktreePath: cwd,
        }),
        now,
      ),
    ],
  });
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:caller"),
    messageId: MessageId.make("message:caller"),
    threadId,
    text: "work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* effects.drain();
  const caller = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
  yield* threads.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("command:delegate"),
    parentThreadId: threadId,
    parentRunId: caller.id,
    parentNodeId: caller.rootNodeId!,
    task: "Check the imports",
    modelSelection: { instanceId: planA, model },
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
  const childId = task.childThreadId!;
  if (outputSchema !== undefined) {
    const asked = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [runEvent("event:format", "run.updated", { ...asked, outputSchema }, now)],
    });
  }
  yield* effects.drain();
  /** What the caller got told about the task waiting: when, and what became of the message. */
  const told = Effect.gen(function* () {
    const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
    return messages
      .filter((message) => message.notification?.summary.includes("waits until"))
      .map((message) => [
        message.text.match(/waits until (\S+)/)?.[1],
        runs.find((run) => run.userMessageId === message.id)?.status,
      ]);
  });
  /** What the caller has heard, once the server has looked again whether there is a result. */
  const heard = Effect.gen(function* () {
    yield* effects.drain();
    yield* threads.recoverDelegatedTask(childId);
    const { subagents } = yield* orchestrator.getThreadProjection(threadId);
    const child = yield* orchestrator.getThreadProjection(childId);
    return {
      tasks: subagents.map(({ status, result }) => [status, result !== null] as const),
      runs: child.runs.map((run) => [run.providerInstanceId as string, run.status] as const),
      results: child.contextTransfers.filter((transfer) => transfer.type === "subagent_result")
        .length,
    };
  });
  return { childId, taskId: task.id, projectId, heard, told };
});

describe("ProviderFailoverWorker", () => {
  it.effect("moves at once, names the next backup and takes queued messages along", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness();
      yield* Effect.gen(function* () {
        yield* seedLimitedThread(cwd);
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            runEvent(
              "event:waiting",
              "run.created",
              makeRun(threadId, RunId.make("run:waiting"), now, {
                ordinal: 2,
                status: "queued",
                providerInstanceId: planA,
                modelSelection: { instanceId: planA, model },
              }),
              now,
            ),
            turnItemUpdatedEvent(
              "event:background",
              {
                id: TurnItemId.make("item:background"),
                threadId,
                runId: failedRunId,
                nodeId: NodeId.make(`node:${threadId}`),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "running",
                title: "npm run watch",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "command_execution",
                input: "npm run watch",
              },
              now,
            ),
          ],
        });
        yield* yield* start();
        const { account, backup, continuations, notices, runs } = yield* readThread;
        assert.deepEqual([account, backup], ["planB", "planC"]);
        assert.deepEqual(notices, ["Switched to planB: usage limit reached on planA"]);
        assert.lengthOf(continuations, 1);
        assert.include(continuations[0]!.text, "- command: npm run watch");
        assert.include(continuations[0]!.text, "Your next backup is planC");
        // Pinned to the old account it would wait for the reset and then pull the thread back.
        assert.isTrue(runs.filter((run) => run.id !== failedRunId).length === 2);
        for (const run of runs) {
          if (run.id === failedRunId) continue;
          assert.equal(run.providerInstanceId, "planB");
          assert.equal(run.modelSelection.instanceId, "planB");
        }
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      who: "a person's switch",
      act: (dispatch: Dispatch) => switchTo(dispatch, planC),
      ends: ["planC", "planB", 0],
    },
    {
      who: "another backup",
      act: (dispatch: Dispatch) => setBackup(dispatch, planC),
      ends: ["planC", "planB", 1],
    },
  ] as const)("a late move gives way to $who", ({ act, ends }) =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness();
      yield* Effect.gen(function* () {
        yield* seedLimitedThread(cwd);
        const pass = yield* start(inBetween(act));
        yield* pass;
        yield* TestClock.adjust("20 seconds");
        yield* pass;
        const { account, backup, continuations } = yield* readThread;
        assert.deepEqual([account, backup, continuations.length], [...ends]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("still owes the result format the limited run was asked for", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness();
      yield* Effect.gen(function* () {
        yield* seedLimitedThread(cwd);
        const outputSchema = { type: "object", properties: { ok: { type: "boolean" } } };
        const failed = (yield* readThread).runs[0]!;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            runEvent(
              "event:format",
              "run.updated",
              { ...failed, outputSchema },
              yield* DateTime.now,
            ),
          ],
        });
        yield* yield* start();
        const { runs } = yield* readThread;
        assert.deepEqual(
          runs.map((run) => [run.providerInstanceId as string, run.outputSchema]),
          [
            ["planA", outputSchema],
            ["planB", outputSchema],
          ],
        );
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { was: "full", failure: limitReached, used: 0 },
    // Nearly full is no room for a plan that was full, but only a signed in account says so.
    { was: "signed out", failure: signedOut, used: 97 },
  ])("goes on where it is once a new reading shows its $was account works again", (test) =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness();
      yield* Effect.gen(function* () {
        yield* seedLimitedThread(cwd, planB, test.failure);
        yield* TestClock.adjust("1 minute");
        accounts.set(planA, {
          usageLimits: window(test.used, DateTime.formatIso(yield* DateTime.now)),
        });
        yield* yield* start();
        const { account, backup, continuations } = yield* readThread;
        assert.deepEqual([account, backup, continuations.length], ["planA", "planB", 1]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("writes the notice in the server's language, with the step as data beside it", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness();
      yield* Effect.gen(function* () {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          noticeLanguage: "de",
        });
        yield* seedLimitedThread(cwd);
        yield* yield* start();
        const { notices, switches } = yield* readThread;
        assert.deepEqual(notices, ["Gewechselt zu planB: planA ist voll"]);
        assert.deepEqual(switches, [
          {
            type: "switch",
            to: "planB",
            paid: false,
            reason: { cause: "usage limit reached", from: "planA" },
          },
        ]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      by: "another backup",
      wake: (dispatch: Dispatch) => setBackup(dispatch, planC),
      ends: "planC",
    },
    {
      // Away and back again swaps in a backup that works, without anybody naming one.
      by: "a person's switches",
      wake: (dispatch: Dispatch) =>
        switchTo(dispatch, planB).pipe(
          Effect.andThen(switchTo(dispatch, planC)),
          Effect.andThen(switchTo(dispatch, planA)),
        ),
      ends: "planC",
    },
    { by: "the first reset", wake: () => TestClock.adjust("6 hours"), ends: "planA" },
  ])("waits without picking another account while both are full, until $by", ({ wake, ends }) =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness();
      yield* Effect.gen(function* () {
        accounts.set(planB, { usageLimits: window(100) });
        yield* seedLimitedThread(cwd);
        const pass = yield* start();
        yield* pass;
        yield* pass;
        const waiting = yield* readThread;
        assert.deepEqual([waiting.account, waiting.backup], ["planA", "planB"]);
        assert.deepEqual(waiting.notices, [
          "Waiting: usage limit reached on planA, and the backup planB is not usable either",
        ]);
        const going = yield* continued;
        yield* wake(yield* dispatcher);
        yield* pass;
        yield* Fiber.join(going);
        const moved = yield* readThread;
        assert.deepEqual([moved.account, moved.continuations.length], [ends, 1]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { ran: "the same model, started after the refusal", minutes: 1, on: model, goesOn: true },
    { ran: "the same model, started before it", minutes: -1, on: model, goesOn: false },
    { ran: "another model", minutes: 1, on: "claude-other", goesOn: false },
  ])("a limit without a reset time ends with a completed run of $ran: $goesOn", (test) =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness();
      yield* Effect.gen(function* () {
        for (const id of [planB, planC]) accounts.set(id, { usageLimits: window(100) });
        yield* TestClock.adjust("1 hour");
        yield* seedLimitedThread(cwd);
        const pass = yield* start();
        yield* pass;
        const startedAt = DateTime.add(yield* DateTime.now, { minutes: test.minutes });
        yield* TestClock.adjust("2 minutes");
        const now = yield* DateTime.now;
        const other = ThreadId.make("thread:other");
        const modelSelection = { instanceId: planA, model: test.on };
        const run = makeRun(other, RunId.make("run:other"), startedAt, {
          status: "running",
          providerInstanceId: planA,
          modelSelection,
          startedAt,
        });
        const going = yield* continued;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            threadCreatedEvent(
              "event:other:created",
              makeThread(other, startedAt, {
                providerInstanceId: planA,
                modelSelection,
                worktreePath: cwd,
              }),
              startedAt,
            ),
            runEvent(
              "event:other:done",
              "run.updated",
              { ...run, status: "completed", completedAt: now },
              now,
            ),
          ],
        });
        yield* TestClock.adjust("1 second");
        // A look at the refused thread reads its refusal again, which must not bring it back.
        yield* pass;
        if (test.goesOn) yield* Fiber.join(going);
        const { account, continuations } = yield* readThread;
        assert.deepEqual([account, continuations.length], ["planA", test.goesOn ? 1 : 0]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([{ cut: "before" }, { cut: "after" }] as const)(
    "a restart right $cut the move leaves it whole",
    ({ cut }) =>
      Effect.gen(function* () {
        const { base, cwd } = yield* harness();
        yield* Effect.gen(function* () {
          yield* seedLimitedThread(cwd);
          const cutOff = yield* start(
            (dispatch) => (command) =>
              cut === "before"
                ? Effect.interrupt
                : dispatch(command).pipe(Effect.andThen(Effect.interrupt)),
          );
          yield* Effect.exit(cutOff);
          const stopped = yield* readThread;
          assert.deepEqual(
            [stopped.account, stopped.continuations.length, stopped.notices.length],
            cut === "before" ? ["planA", 0, 0] : ["planB", 1, 1],
          );
          const restarted = yield* start();
          yield* restarted;
          yield* restarted;
          const { account, continuations, notices } = yield* readThread;
          assert.deepEqual([account, continuations.length, notices.length], ["planB", 1, 1]);
        }).pipe(Effect.provide(base));
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { step: "a move", asks: false, back: false, ends: "planB" },
    { step: "a move its agent asked for", asks: true, back: false, ends: "planB" },
    { step: "going on where it was", asks: false, back: true, ends: "planA" },
  ])("a restart before the provider took the message after $step sends it again, once", (test) =>
    Effect.gen(function* () {
      const { base, cwd, accounts, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const outputSchema = { type: "object", properties: { ok: { type: "boolean" } } };
        const { childId, heard } = yield* delegated(cwd, outputSchema);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const signals = yield* FailoverSignals.FailoverSignals;
        const ended = turns[1]!.turn.runId;
        if (test.asks) {
          yield* (yield* dispatcher)({
            type: "thread.backup.request-switch",
            commandId: CommandId.make("command:task-asks"),
            threadId: childId,
            runId: ended,
          });
        }
        yield* endTurn(turns[1]!, test.asks ? null : limitReached);
        if (test.back) {
          yield* TestClock.adjust("1 minute");
          accounts.set(planA, { usageLimits: window(0, DateTime.formatIso(yield* DateTime.now)) });
        }
        yield* yield* start();
        for (const _ of [1, 2]) {
          yield* TestClock.adjust("1 second");
          yield* recovery.reconcile("startup");
          // A new process knows nothing the old one decided.
          yield* signals.refused(ended);
          yield* yield* start();
        }
        const effects = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* effects.drain();
        const { tasks, runs } = yield* heard;
        assert.deepEqual(tasks, [["running", false]]);
        assert.deepEqual(runs.at(-1), [test.ends, "running"]);
        // The caller's own turn goes on after a restart as well.
        assert.lengthOf(
          turns.filter(({ turn }) => turn.threadId === childId),
          2,
        );
        const { messages, runs: kept } =
          yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(childId);
        // The result format the task was given holds, and the provider is told again.
        assert.deepEqual(kept.at(-1)?.outputSchema, outputSchema);
        assert.include(turns.at(-1)!.turn.message.text, JSON.stringify(outputSchema));
        assert.lengthOf(
          messages.filter((message) => message.id.startsWith("failover-continue:")),
          1,
        );
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("gives a new thread a backup from the list, and nothing outside it", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness(planB);
      yield* Effect.gen(function* () {
        yield* useList(planA, planB);
        yield* seedLimitedThread(cwd, null);
        const pass = yield* start();
        yield* pass;
        const alone = yield* readThread;
        assert.deepEqual([alone.account, alone.backup ?? null], ["planA", null]);
        // Plan B is turned off in this project, so plan C is what helps.
        const going = yield* continued;
        yield* useList(planA, planB, planC);
        yield* Fiber.join(going);
        assert.equal((yield* readThread).account, "planC");
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("names the first usable account in the order of the list", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness();
      yield* Effect.gen(function* () {
        yield* useList(planC, planB);
        yield* seedLimitedThread(cwd, null);
        yield* yield* start();
        const { account, backup } = yield* readThread;
        assert.deepEqual([account, backup], ["planC", "planB"]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { list: [planC], chosen: false, ends: ["planC", null] },
    { list: [], chosen: false, ends: ["planA", null] },
    { list: [planC], chosen: true, ends: ["planB", "planC"] },
    { list: [], chosen: true, ends: ["planB", null] },
  ])(
    "a start with a waiting thread, backup B chosen: $chosen, list $list, ends on $ends",
    ({ list, chosen, ends }) =>
      Effect.gen(function* () {
        const { base, cwd } = yield* harness();
        yield* Effect.gen(function* () {
          yield* useList(...list);
          yield* seedLimitedThread(cwd, planB);
          if (chosen) yield* setBackup(yield* dispatcher, planB);
          yield* yield* start();
          const { account, backup } = yield* readThread;
          assert.deepEqual([account, backup ?? null], ends);
        }).pipe(Effect.provide(base));
      }).pipe(Effect.scoped),
  );

  it.effect("taking an account off the list takes it from the threads the server gave it to", () =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness();
      yield* Effect.gen(function* () {
        for (const id of [planB, planC]) accounts.set(id, { usageLimits: window(100) });
        yield* seedLimitedThread(cwd, planB);
        const pass = yield* start();
        yield* pass;
        assert.equal((yield* readThread).backup, "planB");
        yield* useList(planC);
        yield* pass;
        assert.equal((yield* readThread).backup ?? null, null);
        // Room on the account that was taken off moves nobody.
        accounts.delete(planB);
        yield* pass;
        assert.equal((yield* readThread).account, "planA");
        // One somebody chooses is used all the same. The worker hears of it through a stream.
        const going = yield* continued;
        yield* setBackup(yield* dispatcher, planB);
        yield* Fiber.join(going);
        assert.equal((yield* readThread).account, "planB");
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a paid account on the list is the backup only while no listed plan is usable", () =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness();
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        accounts.set(planB, { usageLimits: window(100) });
        yield* useList(keyD, planB);
        yield* seedLimitedThread(cwd, null);
        const pass = yield* start();
        yield* pass;
        // Listed, but paid accounts are not allowed.
        assert.deepEqual((yield* readThread).account, "planA");
        yield* switchTo(yield* dispatcher, planC);
        yield* settings.updateSettings({ providerFailoverAllowPaid: true });
        yield* TestClock.adjust("1 second");
        yield* pass;
        assert.equal((yield* readThread).backup, "keyD");
        accounts.delete(planB);
        // Any change of an account or a setting is a reason to look.
        yield* useList(keyD, planB, planC);
        yield* pass;
        assert.equal((yield* readThread).backup, "planB");
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("moves the agent when its turn ends, past background work, and lists what ended", () =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness(undefined, true);
      yield* Effect.gen(function* () {
        const dispatch = yield* dispatcher;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            threadCreatedEvent(
              "event:agent:created",
              makeThread(threadId, yield* DateTime.now, {
                providerInstanceId: planA,
                modelSelection: { instanceId: planA, model },
                backupProviderInstanceId: planB,
                worktreePath: cwd,
              }),
              yield* DateTime.now,
            ),
          ],
        });
        yield* dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:work"),
          messageId: MessageId.make("message:work"),
          threadId,
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        assert.equal(run.status, "running");
        yield* dispatch({
          type: "thread.backup.request-switch",
          commandId: CommandId.make("command:ask"),
          threadId,
          runId: run.id,
        });
        yield* endTurn(turns[0]!, null);
        // A person who wants the same change now is told about the background work.
        const refused = yield* Effect.flip(switchTo(dispatch, planC));
        assert.include(String((refused as { readonly cause?: unknown }).cause), "background");
        yield* yield* start();
        const { account, backup, request, continuations } = yield* readThread;
        assert.deepEqual([account, backup, request], ["planB", "planA", null]);
        assert.include(continuations[0]!.text, "You asked to move to your backup");
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a person's switch withdraws the agent's request and keeps the backup another account",
    () =>
      Effect.gen(function* () {
        const { base, cwd } = yield* harness();
        yield* Effect.gen(function* () {
          yield* seedLimitedThread(cwd);
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          yield* sink.write({
            events: [
              {
                ...threadCreatedEvent("event:asked", thread, yield* DateTime.now),
                type: "thread.metadata-updated",
                payload: { ...thread, backupSwitchRunId: failedRunId },
              },
            ],
          });
          (yield* FailoverSignals.FailoverSignals).setListedPlans(new Set([planA, planB]));
          yield* switchTo(yield* dispatcher, planB);
          const { account, backup, request } = yield* readThread;
          assert.deepEqual([account, backup, request], ["planB", "planA", null]);
          // The orchestrator itself never stores a thread's own account as its backup.
          yield* Effect.flip(setBackup(yield* dispatcher, planB));
        }).pipe(Effect.provide(base));
      }).pipe(Effect.scoped),
  );

  it.effect("whoever delegated hears the real result once, after two moves", () =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { childId, heard } = yield* delegated(cwd);
        const pass = yield* start();
        yield* pass;
        // A linked environment follows the task by its first run.
        const followed = yield* threads
          .waitForThread({
            projectId,
            threadId: childId,
            runId: turns[1]!.turn.runId,
            timeoutMs: 60_000,
            untilDelegatedWorkSettled: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* endTurn(turns[1]!, limitReached);
        yield* pass;
        assert.deepEqual(yield* heard, {
          tasks: [["running", false]],
          runs: [
            ["planA", "failed"],
            ["planB", "running"],
          ],
          results: 0,
        });
        yield* endTurn(turns[2]!, limitReached);
        yield* pass;
        assert.deepEqual((yield* heard).tasks, [["running", false]]);
        yield* endTurn(turns[3]!, null);
        const { tasks, runs, results } = yield* heard;
        assert.deepEqual([tasks, results], [[["completed", true]], 1]);
        assert.deepEqual(runs.at(-1), ["planC", "completed"]);
        const { run, timedOut } = yield* Fiber.join(followed);
        assert.deepEqual([run?.status, timedOut], ["completed", false]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a result a restart held moves along and starts once the move went on", () =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness();
      yield* Effect.gen(function* () {
        yield* delegated(cwd);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* dispatcher)({
          type: "message.dispatch",
          commandId: CommandId.make("command:result"),
          messageId: MessageId.make("message:result"),
          threadId,
          text: "The task is done",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const queued = (yield* readThread).runs.find((run) => run.status === "queued")!;
        const heldRunId = queued.id;
        // A restart holds what is queued.
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            runEvent(
              "event:held",
              "run.updated",
              { ...queued, queueHeld: true },
              yield* DateTime.now,
            ),
          ],
        });
        yield* endTurn(turns[0]!, limitReached);
        yield* orchestrator.recoverDelegatedTasks;
        const pass = yield* start();
        yield* pass;
        const effects = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* effects.drain();
        // The caller, its task, and the caller again on the backup.
        assert.lengthOf(turns, 3);
        const next = yield* orchestrator.streamReactorEvents("lifecycle").pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === heldRunId &&
              event.payload.status === "starting",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* endTurn(turns[2]!, null);
        yield* Fiber.join(next);
        yield* effects.drain();
        const { account, runs } = yield* readThread;
        assert.equal(account, "planB");
        assert.deepEqual(
          runs.map((run) => [run.providerInstanceId as string, run.status]).toSorted(),
          [
            ["planA", "failed"],
            ["planB", "completed"],
            ["planB", "running"],
          ],
        );
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a task a Stop left running still reports once after it moved", () =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { heard } = yield* delegated(cwd);
        const pass = yield* start();
        yield* pass;
        yield* (yield* dispatcher)({
          type: "thread.stop",
          commandId: CommandId.make("command:stop-caller"),
          threadId,
        });
        yield* endTurn(turns[0]!, null, true);
        yield* endTurn(turns[1]!, limitReached);
        yield* pass;
        yield* orchestrator.recoverDelegatedTasks;
        const moved = yield* heard;
        assert.deepEqual(moved.tasks, [["running", false]]);
        assert.deepEqual(moved.runs.at(-1), ["planB", "running"]);
        yield* endTurn(turns[2]!, null);
        const { tasks, results } = yield* heard;
        assert.deepEqual([tasks, results], [[["completed", true]], 1]);
        const { subagents } = yield* orchestrator.getThreadProjection(threadId);
        assert.notEqual(subagents[0]!.completionDelivery?.state, "disposed");
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a limited follow-up task goes on as the same task", () =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const { childId, heard } = yield* delegated(cwd);
        const pass = yield* start();
        yield* pass;
        yield* endTurn(turns[1]!, null);
        yield* heard;
        yield* (yield* dispatcher)({
          type: "message.dispatch",
          commandId: CommandId.make("command:follow-up"),
          messageId: MessageId.make("message:follow-up"),
          threadId: childId,
          text: "And the exports",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          senderThreadId: threadId,
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* heard;
        yield* endTurn(turns[2]!, limitReached);
        yield* pass;
        assert.deepEqual((yield* heard).tasks, [
          ["completed", true],
          ["running", false],
        ]);
        yield* endTurn(turns[3]!, null);
        assert.deepEqual((yield* heard).tasks, [
          ["completed", true],
          ["completed", true],
        ]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { until: "the reset", ends: [["running", false]], went: 2 },
    { until: "a cancel", ends: [["failed", true]], went: 1 },
  ] as const)(
    "a task whose accounts are all full stays open past a restart, until $until",
    ({ until, ends, went }) =>
      Effect.gen(function* () {
        const { base, cwd, accounts, turns } = yield* harness();
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          // The caller has an account of its own, so it can plan around the wait.
          const { childId, taskId, heard, told } = yield* delegated(cwd, undefined, keyD);
          yield* yield* start();
          for (const id of [planB, planC]) accounts.set(id, { usageLimits: window(100) });
          yield* endTurn(turns[1]!, limitReached);
          const restarted = yield* start();
          yield* orchestrator.recoverDelegatedTasks;
          yield* restarted;
          assert.deepEqual((yield* heard).tasks, [["running", false]]);
          const [[opens, queued] = []] = yield* told;
          assert.equal(queued, "queued");
          assert.equal(
            Date.parse(opens!),
            DateTime.toEpochMillis(yield* DateTime.now) + 18_000_000,
          );
          assert.lengthOf(yield* told, 1);
          if (until === "a cancel") {
            yield* orchestrator.cancelDelegatedTask({
              parentThreadId: threadId,
              taskId,
              command: {
                type: "thread.stop",
                commandId: CommandId.make("command:cancel"),
                threadId: childId,
              },
              stopDescendants: () => Effect.void,
            });
          }
          yield* TestClock.adjust("6 hours");
          yield* restarted;
          // Unread it is no news any more: the task goes on, or the caller ended it.
          assert.deepEqual(
            (yield* told).map(([, status]) => status),
            ["cancelled"],
          );
          const { tasks, runs } = yield* heard;
          assert.deepEqual([tasks, runs.length], [[...ends], went]);
        }).pipe(Effect.provide(base));
      }).pipe(Effect.scoped),
  );

  it.effect("a task that asked to move reports what it did after the move", () =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const { childId, heard } = yield* delegated(cwd);
        const signals = yield* FailoverSignals.FailoverSignals;
        // Someone who read the thread before the move must not take the run for the result.
        const marks: Array<string | undefined> = [];
        const pass = yield* start(
          inBetween(() => Effect.sync(() => marks.push(signals.decision(turns[1]!.turn.runId)))),
        );
        yield* pass;
        yield* (yield* dispatcher)({
          type: "thread.backup.request-switch",
          commandId: CommandId.make("command:task-asks"),
          threadId: childId,
          runId: turns[1]!.turn.runId,
        });
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        // The new run waits its turn until the server is done with the one that asked.
        const going = yield* orchestrator.streamReactorEvents("lifecycle").pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "starting",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* endTurn(turns[1]!, null);
        yield* pass;
        yield* Fiber.join(going);
        assert.deepEqual(marks, ["moving"]);
        const moved = yield* heard;
        assert.deepEqual(moved.tasks, [["running", false]]);
        assert.deepEqual(moved.runs.at(-1), ["planB", "running"]);
        yield* endTurn(turns[2]!, null);
        const { tasks, results } = yield* heard;
        assert.deepEqual([tasks, results], [[["completed", true]], 1]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { ended: "asked to move", failure: null },
    { ended: "hit its limit", failure: limitReached },
  ])("a task that $ended is no result before the worker looks, unless cancelled", ({ failure }) =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const { childId, taskId, heard } = yield* delegated(cwd);
        if (failure === null) {
          yield* (yield* dispatcher)({
            type: "thread.backup.request-switch",
            commandId: CommandId.make("command:task-asks"),
            threadId: childId,
            runId: turns[1]!.turn.runId,
          });
        }
        yield* endTurn(turns[1]!, failure);
        assert.deepEqual((yield* heard).tasks, [["running", false]]);
        yield* (yield* Orchestrator.OrchestratorV2).cancelDelegatedTask({
          parentThreadId: threadId,
          taskId,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:cancel"),
            threadId: childId,
          },
          stopDescendants: () => Effect.void,
        });
        assert.notEqual((yield* heard).tasks[0]![0], "running");
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a cancel right before the move wins over it", () =>
    Effect.gen(function* () {
      const { base, cwd, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { childId, taskId, heard } = yield* delegated(cwd);
        const pass = yield* start(
          inBetween(() =>
            orchestrator.cancelDelegatedTask({
              parentThreadId: threadId,
              taskId,
              command: {
                type: "thread.stop",
                commandId: CommandId.make("command:cancel"),
                threadId: childId,
              },
              stopDescendants: () => Effect.void,
            }),
          ),
        );
        yield* endTurn(turns[1]!, limitReached);
        yield* pass;
        yield* TestClock.adjust("20 seconds");
        yield* pass;
        const { tasks, runs } = yield* heard;
        assert.deepEqual([tasks, runs.length], [[["failed", true]], 1]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a task nothing goes on from is reported as failed and not taken up again", () =>
    Effect.gen(function* () {
      const { base, cwd, accounts, turns } = yield* harness();
      yield* Effect.gen(function* () {
        const { childId, heard } = yield* delegated(cwd);
        const told: Array<ThreadId> = [];
        const pass = yield* start(undefined, told);
        yield* pass;
        for (const id of [planB, planC, keyD]) {
          accounts.set(id, { auth: { status: "unauthenticated" } });
        }
        yield* endTurn(turns[1]!, signedOut);
        yield* pass;
        const { subagents } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        );
        assert.equal(subagents[0]!.status, "failed");
        assert.include(told, childId);
        assert.deepEqual((yield* heard).tasks, [["failed", true]]);
        // Its caller may have started a replacement by now.
        accounts.clear();
        yield* pass;
        yield* yield* start();
        assert.lengthOf((yield* heard).runs, 1);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a start that waits for its full account moves once the backup is free", () =>
    Effect.gen(function* () {
      const { base, cwd, accounts, turns } = yield* harness();
      // Turn start takes the service while the layer is built; the real one reads what it built.
      const real = yield* Deferred.make<BlockedStarts.BlockedStarts["Service"]>();
      const late = Layer.succeed(BlockedStarts.BlockedStarts, {
        refused: (thread, run) =>
          Effect.flatMap(Deferred.await(real), (service) => service.refused(thread, run)),
      });
      yield* Effect.gen(function* () {
        const effects = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* Deferred.succeed(
          real,
          yield* BlockedStarts.BlockedStarts.pipe(
            Effect.provide(
              Layer.fresh(BlockedStarts.layer).pipe(Layer.provide(ProviderAccountRefusals.layer)),
            ),
          ),
        );
        const { childId } = yield* delegated(cwd);
        const pass = yield* start();
        yield* endTurn(turns[1]!, null);
        const now = yield* DateTime.now;
        accounts.set(planA, { usageLimits: window(100) });
        accounts.set(planB, { usageLimits: window(100) });
        accounts.set(planC, { usageLimits: window(100) });
        yield* (yield* DelegateLaunches.DelegateLaunches).observe(planA, {
          id: TurnItemId.make("item:limit"),
          providerThreadId: null,
          startedAt: now,
          updatedAt: now,
          status: "failed",
          failure: {
            ...limitReached,
            resetAt: DateTime.formatIso(DateTime.add(now, { hours: 40 })),
          },
        });
        yield* (yield* dispatcher)({
          type: "message.dispatch",
          commandId: CommandId.make("command:follow-up"),
          messageId: MessageId.make("message:follow-up"),
          threadId: childId,
          text: "look again",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const slot = { capacity: 4, release: Effect.void };
        const starting = yield* effects
          .runOnce({ launchSlot: slot })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const latest = Effect.map(orchestrator.getThreadProjection(childId), ({ runs }) =>
          runs.slice(1).map((run) => [run.providerInstanceId as string, run.status]),
        );
        // Every account is full: it waits, as it would for its own reset.
        yield* TestClock.adjust("2 minutes");
        yield* pass;
        assert.deepEqual(yield* latest, [["planA", "starting"]]);
        accounts.delete(planB);
        yield* TestClock.adjust("16 seconds");
        yield* Fiber.join(starting);
        yield* pass;
        yield* effects.drain();
        assert.deepEqual(yield* latest, [
          ["planA", "failed"],
          ["planB", "running"],
        ]);
      }).pipe(Effect.provide(base.pipe(Layer.provideMerge(late))));
    }).pipe(Effect.scoped),
  );

  it.effect("a paid account outside the list becomes the backup only by a person", () =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness();
      yield* Effect.gen(function* () {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerFailoverAllowPaid: true,
        });
        for (const id of [planB, planC]) accounts.set(id, { usageLimits: window(100) });
        yield* seedLimitedThread(cwd, null);
        const pass = yield* start();
        yield* pass;
        const alone = yield* readThread;
        assert.deepEqual([alone.account, alone.backup ?? null], ["planA", null]);
        // Leaving a paid account for the backup does not make the paid one the backup.
        const dispatch = yield* dispatcher;
        yield* switchTo(dispatch, keyD);
        yield* setBackup(dispatch, planB);
        yield* switchTo(dispatch, planB);
        assert.equal((yield* readThread).backup ?? null, null);
        // What a person set stays, and the thread uses it.
        yield* switchTo(dispatch, planA);
        yield* setBackup(dispatch, keyD);
        yield* pass;
        assert.equal((yield* readThread).account, "keyD");
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  // The full stream carries every streamed text piece to each reader that only looks at runs.
  it.effect("the fork's background readers skip streaming progress", () =>
    Effect.gen(function* () {
      const { base } = yield* harness();
      yield* Effect.gen(function* () {
        const real = yield* Orchestrator.OrchestratorV2;
        const reads: Array<string> = [];
        const observed = Orchestrator.OrchestratorV2.of({
          ...real,
          streamReactorEvents: (reactor, afterSequence) => {
            reads.push(reactor);
            return real.streamReactorEvents(reactor, afterSequence);
          },
        });
        const sweep = yield* start().pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, observed),
        );
        yield* sweep;
        yield* CompactionDeferralService.make.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, observed),
        );
        assert.deepEqual(reads, ["withTurnItems", "lifecycle"]);
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );
});
