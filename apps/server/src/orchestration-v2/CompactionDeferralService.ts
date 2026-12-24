import {
  CommandId,
  MessageId,
  ThreadId,
  type ProviderThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2Run,
  type ThreadCompactionDeferral,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import {
  ACTIVE_RUN_STATUSES,
  TURN_END_STATUSES,
  compactionDeferralAfterRun,
  compactionDeferralEndsOnRunStart,
} from "./CompactionDeferral.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export interface CompactionDeferralPorts {
  readonly dispatch: Orchestrator.OrchestratorV2Shape["dispatch"];
  readonly domainEvents: ReturnType<Orchestrator.OrchestratorV2Shape["streamReactorEvents"]>;
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2Shape,
    "getThread" | "findThread" | "getThreadRecords"
  >;
  /** Threads whose grace period was running when the server stopped. */
  readonly waitingThreadIds: Effect.Effect<ReadonlyArray<ThreadId>>;
}

/**
 * Ends a deferral when its turn ends and, after the grace period, sends `/compact` while the
 * prompt cache is still warm.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sql = yield* SqlClient.SqlClient;
  return makeWith({
    dispatch: orchestrator.dispatch,
    domainEvents: orchestrator.streamReactorEvents("lifecycle"),
    projections: yield* ProjectionStore.ProjectionStoreV2,
    waitingThreadIds: sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
        AND json_extract(payload_json, '$.compactionDeferral.compactAt') IS NOT NULL
    `.pipe(
      Effect.map((rows) => rows.map((row) => ThreadId.make(row.threadId))),
      Effect.orElseSucceed(() => []),
    ),
  });
});

export function makeWith({
  dispatch,
  domainEvents,
  projections,
  waitingThreadIds,
}: CompactionDeferralPorts) {
  const advance = (threadId: ThreadId, deferredAt: string, compactAt: string | null) =>
    dispatch({
      type: "thread.compaction-deferral.advance",
      commandId: CommandId.make(
        `server:compaction-deferral:${threadId}:${Date.parse(deferredAt)}:${compactAt === null ? "clear" : "grace"}`,
      ),
      threadId,
      deferredAt,
      compactAt,
    });

  const readRecords = (threadId: ThreadId, activeProviderThreadId: ProviderThreadId | null) => {
    const providerThreadIds = activeProviderThreadId === null ? [] : [activeProviderThreadId];
    return projections.getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"], {
      runStatuses: [...ACTIVE_RUN_STATUSES],
      includeLatestRun: true,
      providerThreadIds,
      providerTurnThreadIds: providerThreadIds,
      latestProviderTurnUsageOnly: true,
    });
  };

  const compactWhenGraceEnds = Effect.fn("CompactionDeferralService.compactWhenGraceEnds")(
    function* (threadId: ThreadId, deferral: ThreadCompactionDeferral & { compactAt: string }) {
      const waitMs = Date.parse(deferral.compactAt) - DateTime.toEpochMillis(yield* DateTime.now);
      if (waitMs > 0) yield* Effect.sleep(Duration.millis(waitMs));
      const thread = yield* projections.getThread(threadId);
      if (
        thread.compactionDeferral?.deferredAt !== deferral.deferredAt ||
        thread.compactionDeferral.compactAt !== deferral.compactAt
      )
        return;
      const records = yield* readRecords(threadId, thread.activeProviderThreadId);
      const busy = records.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status));
      const claude =
        records.providerThreads.find((candidate) => candidate.id === thread.activeProviderThreadId)
          ?.driver === "claudeAgent";
      if (!busy && claude && thread.archivedAt === null && thread.deletedAt === null) {
        yield* dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(
            `server:deferred-compact:${threadId}:${Date.parse(deferral.deferredAt)}`,
          ),
          messageId: MessageId.make(
            `deferred-compact:${threadId}:${Date.parse(deferral.deferredAt)}`,
          ),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        }).pipe(
          // The grace period still ends, so the composer never waits on a compaction that failed.
          Effect.catch((cause) =>
            Effect.logWarning("deferred compaction not sent", { threadId, cause }),
          ),
        );
      }
      yield* advance(threadId, deferral.deferredAt, null);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("deferred compaction skipped", { threadId, cause }),
        ),
      ),
  );

  const onRunUpdated = Effect.fn("CompactionDeferralService.onRunUpdated")(
    function* (
      threadId: ThreadId,
      run: OrchestrationV2Run,
      schedule: (deferral: ThreadCompactionDeferral & { compactAt: string }) => Effect.Effect<void>,
    ) {
      if (
        !TURN_END_STATUSES.has(run.status) &&
        run.status !== "starting" &&
        run.status !== "running"
      )
        return;
      const thread = yield* projections.getThread(threadId);
      const deferral = thread.compactionDeferral;
      if (deferral == null) return;
      if (compactionDeferralEndsOnRunStart(deferral, run)) {
        yield* advance(threadId, deferral.deferredAt, null);
        return;
      }
      if (!TURN_END_STATUSES.has(run.status)) return;
      const records = yield* readRecords(threadId, thread.activeProviderThreadId);
      const usage = records.providerTurns
        .filter((turn) => turn.tokenUsage !== undefined)
        .map((turn) => turn.tokenUsage!)
        .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
      const step = compactionDeferralAfterRun({
        deferral,
        run,
        otherRunActive: records.runs.some(
          (candidate) => candidate.id !== run.id && ACTIVE_RUN_STATUSES.has(candidate.status),
        ),
        usage,
        nowMs: DateTime.toEpochMillis(yield* DateTime.now),
      });
      if (step.type === "keep") return;
      yield* advance(threadId, deferral.deferredAt, step.type === "grace" ? step.compactAt : null);
      if (step.type === "grace")
        yield* schedule({ deferredAt: deferral.deferredAt, compactAt: step.compactAt });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("compaction deferral not advanced", { threadId, cause }),
        ),
      ),
  );

  const start = Effect.fn("CompactionDeferralService.start")(function* () {
    const timers = yield* FiberMap.make<ThreadId>();
    const schedule =
      (threadId: ThreadId) => (deferral: ThreadCompactionDeferral & { compactAt: string }) =>
        FiberMap.run(timers, threadId, compactWhenGraceEnds(threadId, deferral)).pipe(
          Effect.asVoid,
        );
    yield* forkParked(
      Effect.gen(function* () {
        for (const threadId of yield* waitingThreadIds) {
          const deferral = (yield* projections
            .findThread(threadId)
            .pipe(Effect.orElseSucceed(() => null)))?.compactionDeferral;
          if (deferral?.compactAt != null)
            yield* schedule(threadId)({
              deferredAt: deferral.deferredAt,
              compactAt: deferral.compactAt,
            });
        }
        yield* Stream.runForEach(domainEvents, (event) =>
          event.type === "run.updated"
            ? onRunUpdated(event.threadId, event.payload, schedule(event.threadId))
            : Effect.void,
        );
      }),
    );
  });
  return { start };
}
