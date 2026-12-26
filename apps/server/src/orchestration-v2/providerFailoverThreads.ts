import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export interface ProviderFailoverStart {
  /** Threads with a run that failed for an account cause since `since`. */
  readonly failed: ReadonlyArray<ThreadId>;
  /** Threads whose agent asked to move to the backup and that have not moved yet. */
  readonly requested: ReadonlyArray<ThreadId>;
  /** Open threads that have no backup account yet. */
  readonly withoutBackup: ReadonlyArray<ThreadId>;
  /** Open threads whose backup nobody chose. */
  readonly given: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly backup: ProviderInstanceId;
  }>;
}

/**
 * What the failover worker reads once when it starts; after that it follows events. The failed
 * items come from their partial index, which holds `updated_at`, so only recent payloads are read.
 */
export const makeProviderFailoverStart = (sql: SqlClient.SqlClient) =>
  Effect.fn("ProjectionStore.getProviderFailoverStart")(function* (since: DateTime.Utc) {
    const failed = yield* sql<{ readonly thread_id: string }>`
      WITH recent AS MATERIALIZED (
        SELECT thread_id, turn_item_id
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
        WHERE type = 'error' AND status = 'failed'
          AND updated_at >= ${DateTime.formatIso(since)}
      )
      SELECT DISTINCT recent.thread_id
      FROM recent
      CROSS JOIN orchestration_v2_projection_turn_items item
        ON item.turn_item_id = recent.turn_item_id
      WHERE json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
        OR json_extract(item.payload_json, '$.failure.code')
          IN ('authentication_failed', 'billing_error', 'api_spend_limit')
      ORDER BY recent.thread_id
    `;
    const threads = yield* sql<{
      readonly thread_id: string;
      readonly requested: number;
      readonly backup: string | null;
    }>`
      SELECT thread_id, json_extract(payload_json, '$.backupSwitchRunId') IS NOT NULL AS requested,
        json_extract(payload_json, '$.backupProviderInstanceId') AS backup
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
        AND json_extract(payload_json, '$.archivedAt') IS NULL
        AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
        AND (
          json_extract(payload_json, '$.backupSwitchRunId') IS NOT NULL
          OR json_extract(payload_json, '$.backupProviderInstanceId') IS NULL
          OR json_extract(payload_json, '$.backupChosen') IS NOT 1
        )
      ORDER BY thread_id
    `;
    const ids = (rows: ReadonlyArray<{ readonly thread_id: string }>) =>
      rows.map((row) => ThreadId.make(row.thread_id));
    return {
      failed: ids(failed),
      requested: ids(threads.filter((row) => row.requested === 1)),
      withoutBackup: ids(threads.filter((row) => row.backup === null)),
      given: threads.flatMap((row) =>
        row.backup === null
          ? []
          : [
              {
                threadId: ThreadId.make(row.thread_id),
                backup: ProviderInstanceId.make(row.backup),
              },
            ],
      ),
    } satisfies ProviderFailoverStart;
  });
