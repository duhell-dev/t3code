import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  COMPACTION_DEFERRAL_GRACE_MS,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  compactionDeferralBlocks,
  isCompactionBlockedByHook,
  preCompactDecision,
} from "./Adapters/ClaudeCompactionDeferrals.ts";
import {
  advanceCompactionDeferral,
  compactionDeferralAfterRun,
  compactionDeferralEndsOnRunStart,
  setCompactionDeferral,
} from "./CompactionDeferral.ts";
import * as CompactionDeferralService from "./CompactionDeferralService.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const iso = (offset = 0) => DateTime.formatIso(at(offset));
const threadId = ThreadId.make("deferring-thread");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };
const nodeId = NodeId.make("root-node");
const THRESHOLD = 400_000;

const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId: ProjectId.make("project"),
  title: "Long thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: providerThreadId,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: at(-MINUTE_MS),
  updatedAt: at(),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: at(),
  deletedAt: null,
};

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  completedOffset: number | null = null,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`message-${ordinal}`),
    rootNodeId: nodeId,
    activeAttemptId: null,
    status,
    requestedAt: at(),
    startedAt: status === "queued" ? null : at(),
    completedAt: completedOffset === null ? null : at(completedOffset),
    checkpointId: null,
    contextHandoffId: null,
  };
}

describe("compaction deferral state", () => {
  it("blocks only automatic compactions while the deferral waits for its turn", () => {
    const deferred = setCompactionDeferral(thread, true, at());
    expect(compactionDeferralBlocks(deferred)).toBe(true);
    expect(preCompactDecision({ trigger: "auto" }, true)).toMatchObject({ decision: "block" });
    expect(preCompactDecision({ trigger: "manual" }, true)).toEqual({});
    expect(preCompactDecision({ trigger: "auto" }, false)).toEqual({});
    const grace = advanceCompactionDeferral(deferred, iso(), iso(2 * MINUTE_MS));
    expect(compactionDeferralBlocks(grace)).toBe(false);
    expect(compactionDeferralBlocks(setCompactionDeferral(deferred, false, at()))).toBe(false);
    expect(compactionDeferralBlocks(null)).toBe(false);
  });

  it("treats Claude Code's blocked attempt as no failure", () => {
    expect(
      isCompactionBlockedByHook(
        "skipped: Compaction blocked by PreCompact hook: [callback]: deferred",
      ),
    ).toBe(true);
    expect(isCompactionBlockedByHook("Not enough messages to compact.")).toBe(false);
    expect(isCompactionBlockedByHook(undefined)).toBe(false);
  });

  it("ignores a server step for a deferral the user renewed", () => {
    const first = setCompactionDeferral(thread, true, at());
    const renewed = setCompactionDeferral(first, true, at(MINUTE_MS));
    expect(advanceCompactionDeferral(renewed, iso(), null)).toBe(renewed);
    expect(advanceCompactionDeferral(renewed, iso(MINUTE_MS), null).compactionDeferral).toBeNull();
  });

  it("ends a deferral with the first turn to end after the click", () => {
    const deferral = { deferredAt: iso(), compactAt: null };
    const over = { usedTokens: THRESHOLD + 1, autoCompactThreshold: THRESHOLD };
    const input = { deferral, otherRunActive: false, usage: over, nowMs: NOW_MS + MINUTE_MS };
    expect(compactionDeferralAfterRun({ ...input, run: run(1, "completed", MINUTE_MS) })).toEqual({
      type: "grace",
      compactAt: iso(MINUTE_MS + COMPACTION_DEFERRAL_GRACE_MS),
    });
    // Interrupted and failed turns end it too.
    expect(compactionDeferralAfterRun({ ...input, run: run(1, "failed", MINUTE_MS) }).type).toBe(
      "grace",
    );
    // Below the compaction point nothing needs compacting.
    expect(
      compactionDeferralAfterRun({
        ...input,
        usage: { usedTokens: THRESHOLD - 1, autoCompactThreshold: THRESHOLD },
        run: run(1, "completed", MINUTE_MS),
      }),
    ).toEqual({ type: "clear" });
    // A waiting message gets Claude Code's own compaction before it.
    expect(
      compactionDeferralAfterRun({
        ...input,
        otherRunActive: true,
        run: run(1, "completed", MINUTE_MS),
      }),
    ).toEqual({ type: "clear" });
    // A turn that ended before the click, a queued run removed unstarted, and a running turn keep it.
    expect(compactionDeferralAfterRun({ ...input, run: run(1, "completed", -1) }).type).toBe(
      "keep",
    );
    expect(
      compactionDeferralAfterRun({
        ...input,
        run: { ...run(1, "cancelled", MINUTE_MS), startedAt: null },
      }).type,
    ).toBe("keep");
    expect(compactionDeferralAfterRun({ ...input, run: run(1, "running") }).type).toBe("keep");
  });

  it("lets a turn that starts during the grace period compact on its own", () => {
    const grace = { deferredAt: iso(), compactAt: iso(2 * MINUTE_MS) };
    expect(compactionDeferralEndsOnRunStart(grace, run(2, "running"))).toBe(true);
    expect(compactionDeferralEndsOnRunStart(grace, run(2, "queued"))).toBe(false);
    expect(
      compactionDeferralEndsOnRunStart({ deferredAt: iso(), compactAt: null }, run(2, "running")),
    ).toBe(false);
  });
});

const makeHarness = Effect.gen(function* () {
  const threadRef = yield* Ref.make(setCompactionDeferral(thread, true, at()));
  const runsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([]);
  const events = yield* Queue.unbounded<{
    readonly id: EventId;
    readonly type: "run.updated";
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly occurredAt: DateTime.Utc;
    readonly payload: OrchestrationV2Run;
  }>();
  const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
  const commands: Array<OrchestrationV2ServerCommand> = [];
  const projection = (current: OrchestrationV2AppThread): OrchestrationV2ThreadProjection => ({
    thread: current,
    runs: [],
    messages: [],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(),
        completedAt: at(),
        tokenUsage: {
          usedTokens: THRESHOLD + 10_000,
          autoCompactThreshold: THRESHOLD,
          updatedAt: iso(),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    plans: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    visibleTurnItems: [],
    updatedAt: at(),
  });
  const service = CompactionDeferralService.makeWith({
    domainEvents: Stream.fromQueue(events),
    dispatch: (command) =>
      Effect.gen(function* () {
        if (command.type === "thread.compaction-deferral.advance") {
          yield* Ref.update(threadRef, (current) =>
            advanceCompactionDeferral(current, command.deferredAt, command.compactAt),
          );
        }
        commands.push(command);
        yield* Queue.offer(dispatched, command);
        return { sequence: 1, storedEvents: [] };
      }),
    projections: {
      getThread: () => Ref.get(threadRef),
      findThread: () => Ref.get(threadRef),
      getThreadRecords: () =>
        Effect.gen(function* () {
          return { ...projection(yield* Ref.get(threadRef)), runs: yield* Ref.get(runsRef) };
        }),
    },
    waitingThreadIds: Effect.succeed([]),
  });
  /** A turn moves to a status at an offset from the start. */
  const runUpdate = (next: OrchestrationV2Run) =>
    Effect.gen(function* () {
      yield* Ref.update(runsRef, (runs) => [
        ...runs.filter((candidate) => candidate.id !== next.id),
        next,
      ]);
      yield* Queue.offer(events, {
        id: EventId.make(`event-${next.id}-${next.status}`),
        type: "run.updated",
        threadId,
        runId: next.id,
        occurredAt: at(),
        payload: next,
      });
    });
  const userDefers = Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* Ref.update(threadRef, (current) => setCompactionDeferral(current, true, now));
  });
  const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
    discard: true,
  });
  const messages = () => commands.filter((command) => command.type === "message.dispatch");
  return {
    service,
    threadRef,
    dispatched,
    runUpdate,
    userDefers,
    settle,
    messages,
  };
});

describe("CompactionDeferralService", () => {
  it.effect("compacts once the grace period after the deferred turn ends", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        yield* harness.service.start();
        yield* harness.runUpdate(run(1, "running"));
        yield* harness.settle;
        expect(compactionDeferralBlocks(yield* Ref.get(harness.threadRef))).toBe(true);

        yield* TestClock.adjust(MINUTE_MS);
        yield* harness.runUpdate(run(1, "completed", MINUTE_MS));
        const grace = yield* Queue.take(harness.dispatched);
        expect(grace).toMatchObject({
          type: "thread.compaction-deferral.advance",
          compactAt: iso(MINUTE_MS + COMPACTION_DEFERRAL_GRACE_MS),
        });

        yield* TestClock.adjust(COMPACTION_DEFERRAL_GRACE_MS - 1_000);
        yield* harness.settle;
        expect(harness.messages()).toEqual([]);

        yield* TestClock.adjust(1_000);
        expect(yield* Queue.take(harness.dispatched)).toMatchObject({
          type: "message.dispatch",
          text: "/compact",
          idleCompaction: "beforeCacheExpires",
        });
        expect(yield* Queue.take(harness.dispatched)).toMatchObject({
          type: "thread.compaction-deferral.advance",
          compactAt: null,
        });
        expect((yield* Ref.get(harness.threadRef)).compactionDeferral).toBeNull();
      }).pipe(Effect.scoped);
    }),
  );

  it.effect("waits for the next turn again when deferred during the grace period", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        yield* harness.service.start();
        yield* harness.runUpdate(run(1, "completed", 0));
        yield* Queue.take(harness.dispatched);

        yield* TestClock.adjust(MINUTE_MS);
        yield* harness.userDefers;
        expect(compactionDeferralBlocks(yield* Ref.get(harness.threadRef))).toBe(true);
        yield* TestClock.adjust(COMPACTION_DEFERRAL_GRACE_MS);
        yield* harness.settle;
        expect(harness.messages()).toEqual([]);

        yield* harness.runUpdate(run(2, "running"));
        yield* harness.settle;
        expect(compactionDeferralBlocks(yield* Ref.get(harness.threadRef))).toBe(true);
        yield* harness.runUpdate(run(2, "completed", 3 * MINUTE_MS));
        expect(yield* Queue.take(harness.dispatched)).toMatchObject({
          type: "thread.compaction-deferral.advance",
          compactAt: iso(3 * MINUTE_MS + COMPACTION_DEFERRAL_GRACE_MS),
        });
        yield* TestClock.adjust(COMPACTION_DEFERRAL_GRACE_MS);
        expect(yield* Queue.take(harness.dispatched)).toMatchObject({
          type: "message.dispatch",
        });
        expect(harness.messages()).toHaveLength(1);
      }).pipe(Effect.scoped);
    }),
  );

  it.effect("leaves compaction to Claude Code when a message starts during the grace period", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        yield* harness.service.start();
        yield* harness.runUpdate(run(1, "completed", 0));
        yield* Queue.take(harness.dispatched);

        yield* TestClock.adjust(30_000);
        yield* harness.runUpdate(run(2, "running"));
        expect(yield* Queue.take(harness.dispatched)).toMatchObject({
          type: "thread.compaction-deferral.advance",
          compactAt: null,
        });
        // The hook no longer blocks, so Claude Code compacts before that message.
        expect(compactionDeferralBlocks(yield* Ref.get(harness.threadRef))).toBe(false);

        yield* TestClock.adjust(COMPACTION_DEFERRAL_GRACE_MS);
        yield* harness.settle;
        expect(harness.messages()).toEqual([]);
      }).pipe(Effect.scoped);
    }),
  );
});
