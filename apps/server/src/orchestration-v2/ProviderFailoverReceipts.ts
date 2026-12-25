/**
 * duHell fork: whether a failover already switched a thread for a failed run. The switch, its
 * notice and the continuation are separate writes; after a restart in between, the accepted
 * command is the only trace that failover, not a person, moved the thread.
 */
import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const switchCommandPrefix = (signal: string, runId: RunId) => `${signal}-switch:${runId}`;

export const makeSwitchReceipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("ProviderFailoverReceipts.switched")(function* (
    signals: ReadonlyArray<string>,
    runId: RunId,
  ) {
    for (const signal of signals) {
      const prefix = switchCommandPrefix(signal, runId);
      // ";" follows ":", so the range covers every attempt of this run on the primary key.
      const rows = yield* sql`
        SELECT 1 FROM orchestration_command_receipts
        WHERE command_id >= ${`${prefix}:`} AND command_id < ${`${prefix};`} AND status = 'accepted'
        LIMIT 1
      `;
      if (rows.length > 0) return true;
    }
    return false;
  });
});
