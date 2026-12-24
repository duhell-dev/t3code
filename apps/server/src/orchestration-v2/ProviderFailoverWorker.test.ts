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
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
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
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderAccountRefusals from "./ProviderAccountRefusals.ts";
import * as ProviderFailoverWorker from "./ProviderFailoverWorker.ts";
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
      capabilities: ClaudeProviderCapabilities,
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
  return { base, cwd, accounts, turns };
});

const start = Effect.fn("startFailoverWorker")(function* (
  wrapDispatch: (dispatch: Dispatch) => Dispatch = (dispatch) => dispatch,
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
          failure: {
            class: "usage_limit",
            message: "You've hit your weekly limit",
            code: "api_error_429",
            retryable: true,
          },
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
  });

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

  it.effect("goes on where it is when its own account works again", () =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness();
      yield* Effect.gen(function* () {
        yield* seedLimitedThread(cwd);
        yield* TestClock.adjust("1 minute");
        accounts.set(planA, { usageLimits: window(0, DateTime.formatIso(yield* DateTime.now)) });
        yield* yield* start();
        const { account, backup, continuations } = yield* readThread;
        assert.deepEqual([account, backup, continuations.length], ["planA", "planB", 1]);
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

  it.effect("gives a new thread a backup: a plan, never a paid account or a custom endpoint", () =>
    Effect.gen(function* () {
      const { base, cwd, accounts } = yield* harness(planB);
      yield* Effect.gen(function* () {
        accounts.set(planC, { auth: { status: "authenticated", type: "customEndpoint" } });
        yield* seedLimitedThread(cwd, null);
        const pass = yield* start();
        yield* pass;
        const alone = yield* readThread;
        assert.deepEqual([alone.account, alone.backup ?? null], ["planA", null]);
        // Plan B is turned off in this project, so plan C is what helps.
        accounts.delete(planC);
        const going = yield* continued;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerFailoverAllowPaid: false,
        });
        yield* Fiber.join(going);
        assert.equal((yield* readThread).account, "planC");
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
        const { turn, events } = turns[0]!;
        const ended = yield* orchestrator.streamReactorEvents("lifecycle").pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
        const now = yield* DateTime.now;
        for (const event of [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: providerTurnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: null,
              ordinal: turn.providerTurnOrdinal,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId,
            runOrdinal: turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapterEvent>) {
          yield* Queue.offer(events, event);
        }
        yield* Fiber.join(ended);
        yield* worker.drain();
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
          yield* switchTo(yield* dispatcher, planB);
          const { account, backup, request } = yield* readThread;
          assert.deepEqual([account, backup, request], ["planB", "planA", null]);
          // The orchestrator itself never stores a thread's own account as its backup.
          yield* Effect.flip(setBackup(yield* dispatcher, planB));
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
