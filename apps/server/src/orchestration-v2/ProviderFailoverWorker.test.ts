import { assert, describe, it } from "@effect/vitest";
import { NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { failoverContinuationMessageId } from "./ProviderFailover.ts";
import * as ProviderFailoverWorker from "./ProviderFailoverWorker.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const planA = ProviderInstanceId.make("planA");
const planB = ProviderInstanceId.make("planB");
const model = "claude-test";
const failedThreadId = ThreadId.make("thread:failover-worker");
const threadId = failedThreadId;
const projectId = makeThread(threadId, DateTime.makeUnsafe(0)).projectId;
const failedRunId = RunId.make(`run:${failedThreadId}`);

/** Read long after every failure here: only Fable's own weekly window is full. */
const fableFull: NonNullable<ServerProvider["usageLimits"]> = {
  checkedAt: "2026-10-25T00:00:00.000Z",
  windows: [
    { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 40 },
    { id: "seven_day_fable", kind: "weekly", label: "Weekly · Fable", usedPercent: 100 },
  ],
};

const provider = (instanceId: ProviderInstanceId): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-25T00:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...(instanceId === planB ? { usageLimits: fableFull } : {}),
});

type Dispatch = ThreadManagement.ThreadManagementServiceShape["dispatch"];

/** The worker over a real orchestrator and database; `start` runs it as a freshly started server. */
const harness = Effect.fn("failoverHarness")(function* (disabledInProject?: ProviderInstanceId) {
  const cwd = yield* checkpointWorkspace("failover-worker");
  const adapters = [planA, planB].map((instanceId) =>
    McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns: [],
    }),
  );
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
      providerFailoverChain: [planA, planB],
      providerInstances: {
        [planA]: { driver, enabled: true, config: {} },
        [planB]: { driver, enabled: true, config: {} },
      },
    },
    providerRegistry: Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (real) => ({
        ...real,
        getProviders: Effect.succeed([provider(planA), provider(planB)]),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  });
  return { base, cwd };
});

const start = Effect.fn("startFailoverWorker")(function* (
  wrapDispatch: (dispatch: Dispatch) => Dispatch = (dispatch) => dispatch,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  let sweep: Effect.Effect<void> = Effect.void;
  yield* Layer.build(
    Layer.fresh(ProviderFailoverWorker.layer).pipe(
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

const seedLimitedThread = Effect.fn("seedLimitedThread")(function* (
  cwd: string,
  threadId = failedThreadId,
  modelSelection = { instanceId: planA, model },
) {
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

describe("ProviderFailoverWorker", () => {
  it.effect.each([{ lost: "message.dispatch" }, { lost: "notice" }] as const)(
    "finishes a switch that a restart cut off before its $lost",
    ({ lost }) =>
      Effect.gen(function* () {
        const { base, cwd } = yield* harness();
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* seedLimitedThread(cwd);

          // The server goes down right after the switch (or after its notice).
          const cutOff = yield* start((dispatch) => (command) => {
            if (command.type === "message.dispatch") return Effect.interrupt;
            return lost === "notice" && command.type === "provider.switch"
              ? dispatch(command).pipe(Effect.andThen(Effect.interrupt))
              : dispatch(command);
          });
          yield* Effect.exit(cutOff);
          const stranded = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(stranded.thread.providerInstanceId, planB);
          assert.lengthOf(stranded.runs, 1);

          const restarted = yield* start();
          yield* restarted;
          const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            runs.map((run) => [run.userMessageId as string, run.providerInstanceId as string]),
            [
              [`message:${failedRunId}`, "planA"],
              [failoverContinuationMessageId(threadId, failedRunId), "planB"],
            ],
          );
          assert.lengthOf(
            turnItems.filter((item) => item.type === "system_notice"),
            1,
          );
          // The continuation is there now, so nothing is sent twice.
          yield* restarted;
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
        }).pipe(Effect.provide(base));
      }).pipe(Effect.scoped),
  );

  it.effect("never moves a thread to an account its project has turned off", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness(planB);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* seedLimitedThread(cwd);
        const sweep = yield* start();
        yield* sweep;
        const { thread, turnItems } = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(thread.providerInstanceId, planA);
        assert.deepEqual(
          turnItems.flatMap((item) => (item.type === "system_notice" ? [item.title] : [])),
          ["Provider failover stopped"],
        );
      }).pipe(Effect.provide(base));
    }).pipe(Effect.scoped),
  );

  it.effect("a limit on one model family leaves the account open for the others", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* harness();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* seedLimitedThread(cwd, ThreadId.make("thread:failover-fable"), {
          instanceId: planB,
          model: "claude-fable-5-2",
        });
        yield* seedLimitedThread(cwd, threadId, { instanceId: planA, model: "claude-opus-5-6" });
        const sweep = yield* start();
        yield* sweep;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(thread.providerInstanceId, planB);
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
