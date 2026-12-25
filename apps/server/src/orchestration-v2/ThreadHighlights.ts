import { MessageId, RunId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2ThreadHighlights,
  OrchestrationV2ThreadHighlightsInput,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  embeddedMedia,
  type HighlightCandidate,
  highlightRunState,
  pendingConversationHighlights,
  selectConversationHighlights,
} from "@t3tools/shared/conversationHighlights";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { JAVASCRIPT_TRIM_WHITESPACE } from "./deferredCommandMessage.ts";

/** A visible timeline row, without its payload. */
export interface HighlightSourceRow {
  readonly rowid: number;
  readonly sourceThreadId: ThreadId;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly type: "user_message" | "assistant_message" | "dynamic_tool";
  readonly ordinal: number;
  readonly runId: string | null;
}

const PREVIEW_LENGTH = 600;
const encodeIds = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.Number, Schema.String]))),
);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isMediaAttachment = Schema.is(
  Schema.Struct({ mimeType: Schema.String.check(Schema.isPattern(/^(?:image|video)\//)) }),
);

/**
 * Finds a thread's highlights without reading its history: message rows come from a covering
 * index, and of the replies only each run's last one is opened.
 */
export const makeThreadHighlights = Effect.fn("makeThreadHighlights")(function* <E, F>(input: {
  /** In timeline order. Tool rows are the ones that showed something, `inline_work_output = 1`. */
  readonly readRows: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<HighlightSourceRow>, E>;
  readonly loadItem: (
    rowids: ReadonlyArray<number>,
  ) => Effect.Effect<ReadonlyMap<number, OrchestrationV2TurnItem>, F>;
}) {
  const sql = yield* SqlClient.SqlClient;

  // Matches `isOwnUserMessage`, which clients ask about a loaded message.
  const readOwn = (threadId: ThreadId) => sql<{
    readonly rowid: number;
    readonly messageId: string;
    readonly itemId: string;
    readonly preview: string;
  }>`
    SELECT rowid, turn_item_id AS itemId, json_extract(payload_json, '$.messageId') AS messageId,
      substr(json_extract(payload_json, '$.text'), 1, ${PREVIEW_LENGTH}) AS preview
    FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
    WHERE thread_id = ${threadId} AND type = 'user_message'
      AND json_extract(payload_json, '$.createdBy') IS NOT 'agent'
      AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(payload_json, '$.context.guest') IS NULL
      AND NOT (
        json_extract(payload_json, '$.messageId') GLOB 'scheduled-task-message:*'
        AND json_extract(payload_json, '$.text') GLOB '[[]Triggered by schedule task: *'
      )
  `;

  const readShown = Effect.fn("ThreadHighlights.readShown")(function* (threadId: ThreadId) {
    const rows = yield* sql<{
      readonly rowid: number;
      readonly toolName: string | null;
      readonly output: string | null;
    }>`
      SELECT rowid, json_extract(payload_json, '$.toolName') AS toolName,
        payload_json -> '$.output' AS output
      FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
      WHERE thread_id = ${threadId} AND type = 'dynamic_tool' AND status = 'completed'
        AND inline_work_output = 1
    `;
    return rows.flatMap((row): Array<readonly [number, "page" | "sent"]> => {
      const item = {
        toolName: row.toolName,
        output: Option.getOrUndefined(decodeJson(row.output)),
      };
      if (htmlRenderFromToolItem(item)) return [[row.rowid, "page"]];
      return sentMessageFromToolItem(item) === undefined ? [] : [[row.rowid, "sent"]];
    });
  });

  /** Which replies carry the run's answer, and whether they show media. */
  const readReplies = Effect.fn("ThreadHighlights.readReplies")(function* (
    rowids: ReadonlyArray<number>,
  ) {
    const replies = new Map<number, boolean>();
    if (rowids.length === 0) return replies;
    const rows = yield* sql<{
      readonly rowid: number;
      readonly markup: string | null;
      readonly attachments: string | null;
    }>`
      SELECT item.rowid AS rowid,
        CASE WHEN instr(json_extract(item.payload_json, '$.text'), '![') > 0
          OR json_extract(item.payload_json, '$.text') LIKE '%<img%'
          OR json_extract(item.payload_json, '$.text') LIKE '%<video%'
          THEN json_extract(item.payload_json, '$.text') END AS markup,
        json_extract(item.payload_json, '$.attachments') AS attachments
      FROM json_each(${encodeIds(rowids)}) AS wanted
      CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.rowid = wanted.value
      WHERE json_extract(item.payload_json, '$.delivery') IS NOT 'async'
        AND trim(json_extract(item.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE}) <> ''
    `;
    for (const row of rows) {
      const attachments = Option.getOrUndefined(decodeJson(row.attachments));
      replies.set(
        row.rowid,
        (row.markup !== null && embeddedMedia(row.markup).length > 0) ||
          (Array.isArray(attachments) && attachments.some(isMediaAttachment)),
      );
    }
    return replies;
  });

  return Effect.fn("ThreadHighlights.getThreadHighlights")(function* ({
    threadId,
    view,
  }: OrchestrationV2ThreadHighlightsInput) {
    const rows = yield* input.readRows(threadId);
    const messageCount = rows.filter((row) => row.type !== "dynamic_tool").length;
    const [last] = yield* sql<{ readonly ordinal: number | null }>`
      SELECT MAX(ordinal) AS ordinal FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}`;
    const throughOrdinal = last?.ordinal ?? 0;
    const sources = [...new Set([threadId, ...rows.map((row) => row.sourceThreadId)])];
    const own = new Map(
      (yield* Effect.forEach(sources, readOwn)).flat().map((row) => [row.rowid, row]),
    );
    if (view === "own") {
      return {
        messageCount,
        throughOrdinal,
        own: rows.flatMap((row) => {
          const found = own.get(row.rowid);
          return found === undefined
            ? []
            : [
                {
                  messageId: MessageId.make(found.messageId),
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: TurnItemId.make(found.itemId),
                  ordinal: row.ordinal,
                  preview: found.preview,
                },
              ];
        }),
        rows: [],
      } satisfies OrchestrationV2ThreadHighlights;
    }

    const shown = new Map((yield* Effect.forEach(sources, readShown)).flat());
    const statuses = new Map(
      (yield* sql<{ readonly runId: string; readonly status: OrchestrationV2Run["status"] }>`
        SELECT run_id AS runId, status FROM orchestration_v2_projection_runs
        WHERE thread_id IN ${sql.in(sources)} AND status <> 'completed'
      `).map((run) => [run.runId, run.status]),
    );

    // A run without a run id is imported history, where any reply can end a turn.
    const repliesByRun = new Map<string, number[]>();
    const unkeyed: number[] = [];
    for (const row of rows) {
      if (row.type !== "assistant_message") continue;
      if (row.runId === null) unkeyed.push(row.rowid);
      else {
        const held = repliesByRun.get(row.runId);
        if (held === undefined) repliesByRun.set(row.runId, [row.rowid]);
        else held.push(row.rowid);
      }
    }
    const replies = yield* readReplies([
      ...unkeyed,
      ...[...repliesByRun.values()].map((held) => held.at(-1)!),
    ]);
    // A blank or asynchronous last message is not the answer; look further back in those runs.
    const earlier = yield* readReplies(
      [...repliesByRun.values()].flatMap((held) =>
        held.length > 1 && !replies.has(held.at(-1)!) ? held.slice(0, -1) : [],
      ),
    );
    for (const [rowid, media] of earlier) replies.set(rowid, media);

    const candidates: HighlightCandidate[] = [];
    const place = new Map<string, { row: HighlightSourceRow; messagesThrough: number }>();
    let messagesThrough = 0;
    for (const row of rows) {
      if (row.type !== "dynamic_tool") messagesThrough += 1;
      const id = String(row.rowid);
      const kind =
        row.type === "user_message"
          ? own.has(row.rowid)
            ? "own"
            : "other"
          : row.type === "dynamic_tool"
            ? shown.get(row.rowid)
            : replies.has(row.rowid)
              ? "reply"
              : undefined;
      if (kind === undefined) continue;
      place.set(id, { row, messagesThrough });
      candidates.push({ id, kind, runId: row.runId, media: replies.get(row.rowid) === true });
    }
    const stateOf = (runId: string) => highlightRunState(statuses.get(runId));
    const picked = new Set([
      ...selectConversationHighlights(candidates, stateOf).keys(),
      ...pendingConversationHighlights(candidates, stateOf),
    ]);
    const wanted = candidates.flatMap(({ id }) => (picked.has(id) ? [place.get(id)!] : []));
    const items = yield* input.loadItem(wanted.map(({ row }) => row.rowid));
    return {
      messageCount,
      throughOrdinal,
      own: [],
      rows: wanted.flatMap(({ row, messagesThrough }, position) => {
        const item = items.get(row.rowid);
        return item === undefined
          ? []
          : [
              {
                row: {
                  position,
                  visibility: row.visibility,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: item.id,
                  item,
                },
                runStatus:
                  row.runId === null
                    ? null
                    : (statuses.get(RunId.make(row.runId)) ?? ("completed" as const)),
                messagesThrough,
              },
            ];
      }),
    } satisfies OrchestrationV2ThreadHighlights;
  });
});
