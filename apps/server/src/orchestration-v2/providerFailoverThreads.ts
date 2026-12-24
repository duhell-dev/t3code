import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** Threads that failed for an account cause, or that a failover moved, since `since`. */
export const makeProviderFailoverThreadIds = (sql: SqlClient.SqlClient) =>
  Effect.fn("ProjectionStore.getProviderFailoverThreadIds")(function* (since: DateTime.Utc) {
    const sinceIso = DateTime.formatIso(since);
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND json_extract(t.payload_json, '$.archivedAt') IS NULL
        AND t.thread_id IN (
          SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
            INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
          WHERE failure.type = 'error' AND failure.status = 'failed'
            AND julianday(failure.updated_at) >= julianday(${sinceIso})
            AND (
              json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
              OR json_extract(failure.payload_json, '$.failure.code') IN ('authentication_failed', 'billing_error')
            )
          UNION
          SELECT hop.thread_id FROM orchestration_v2_projection_messages hop
          WHERE hop.message_id >= 'failover-continue:' AND hop.message_id < 'failover-continue;'
            AND julianday(hop.created_at) >= julianday(${sinceIso})
        )
      ORDER BY t.thread_id
    `;
    return rows.map((row) => ThreadId.make(row.thread_id));
  });
