import {
  CommandId,
  MessageId,
  type RunId,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const isListed = (shell: OrchestrationV2ThreadShell | null) =>
  shell !== null && shell.deletedAt === null && shell.archivedAt === null;

/** The stored parent of a `scheduled_tasks` row, as the column `parent_thread_id`. */
export const parentThreadIdColumn = (sql: SqlClient.SqlClient) => sql`(
          SELECT parent_thread_id FROM scheduled_task_parent_threads parent
          WHERE parent.task_id = scheduled_tasks.task_id
        ) AS parent_thread_id`;

/** The thread a scheduled task's new threads show under, and what it hears of their failures. */
export const makeScheduledTaskParents = Effect.fn("ScheduledTaskParents.make")(function* (
  sql: SqlClient.SqlClient,
  threadManagement: ThreadManagementService.ThreadManagementService["Service"],
) {
  // Kept out of the migrator: migration ids belong to upstream, and a fork that took one
  // would make databases skip upstream's next migration of the same id.
  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_parent_threads (
      task_id TEXT PRIMARY KEY REFERENCES scheduled_tasks (task_id) ON DELETE CASCADE,
      parent_thread_id TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  // Tasks whose parent heard of a failure since their last completed run. A restart forgets
  // them, so a task still failing then reports once more.
  const reportedFailures = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
  const forgetFailure = (id: ScheduledTaskId) =>
    Ref.update(reportedFailures, (reported) => {
      if (!reported.has(id)) return reported;
      const next = new Set(reported);
      next.delete(id);
      return next;
    });

  return {
    forgetFailure,
    /** Saves a task together with its parent. */
    savedWith:
      (task: {
        readonly id: ScheduledTaskId;
        readonly parentThreadId?: ThreadId | null | undefined;
      }) =>
      <R>(saveTask: Effect.Effect<void, ScheduledTaskError, R>) =>
        saveTask.pipe(
          Effect.andThen(
            task.parentThreadId == null
              ? sql`DELETE FROM scheduled_task_parent_threads WHERE task_id = ${task.id}`
              : sql`
                  INSERT INTO scheduled_task_parent_threads (task_id, parent_thread_id)
                  VALUES (${task.id}, ${task.parentThreadId})
                  ON CONFLICT (task_id) DO UPDATE SET parent_thread_id = excluded.parent_thread_id
                `,
          ),
          Effect.asVoid,
          sql.withTransaction,
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : new ScheduledTaskError({
                  message: "Could not save schedule task.",
                  taskId: task.id,
                  cause,
                }),
          ),
        ),
    /** An archived or deleted parent would hide the thread, so it gets its own row instead. */
    forNewThread: (parentThreadId: ThreadId | null | undefined) =>
      parentThreadId == null
        ? Effect.succeed({})
        : threadManagement.getThreadShell(parentThreadId).pipe(
            Effect.map((shell) => (isListed(shell) ? { parentThreadId } : {})),
            Effect.orElseSucceed(() => ({})),
          ),
    /**
     * A thread shown under its parent has no row of its own to show a failure, so its parent
     * hears of it as of a failed delegated task: once, until a run of the task completes.
     */
    reportFailure: Effect.fn("ScheduledTaskParents.reportFailure")(function* (input: {
      readonly child: OrchestrationV2ThreadShell;
      readonly taskId: ScheduledTaskId;
      readonly runId: RunId;
      readonly error: string;
    }) {
      const { lineage } = input.child;
      const parentId = lineage.relationshipToParent === "subagent" ? lineage.parentThreadId : null;
      if (parentId === null || !isListed(yield* threadManagement.getThreadShell(parentId))) return;
      const claimed = yield* Ref.modify(reportedFailures, (reported) =>
        reported.has(input.taskId)
          ? [false, reported]
          : [true, new Set(reported).add(input.taskId)],
      );
      if (!claimed) return;
      const key = `${input.taskId}:${input.runId}`;
      yield* Effect.gen(function* () {
        const [row] = yield* sql<{ readonly title: string }>`
          SELECT title FROM scheduled_tasks WHERE task_id = ${input.taskId}
        `;
        const label = row === undefined ? undefined : reportLabel(row.title);
        yield* threadManagement.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:scheduled-task-failure:${key}`),
          threadId: parentId,
          messageId: MessageId.make(`message:scheduled-task-failure:${key}`),
          text: `Scheduled task ${input.taskId} failed its run in thread ${input.child.id}, which shows under this thread: ${input.error} Read that thread with t3_thread_read for details. Further failures stay quiet until a run succeeds.`,
          notification: {
            source: { kind: "subagent", childThreadId: input.child.id },
            outcome: "failed",
            summary: `Scheduled task${label === undefined ? "" : ` "${label}"`} failed`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }).pipe(Effect.tapCause(() => forgetFailure(input.taskId)));
    }),
  };
});
