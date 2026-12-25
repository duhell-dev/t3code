import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHighlights,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  embeddedMedia,
  type HighlightCandidate,
  type HighlightReason,
  highlightRunState,
  selectConversationHighlights,
} from "@t3tools/shared/conversationHighlights";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";

import { isOwnUserMessage } from "../ownUserMessage.ts";
import type { ThreadHistoryMeta } from "./threadHistoryMerge.ts";

type Row = OrchestrationV2ProjectedTurnItem;
type HighlightFacts = Pick<HighlightCandidate, "kind" | "media">;

/** Fills a stretch of history the timeline does not hold. */
export type HighlightStretchLoad =
  | { readonly throughEntryId: string }
  | { readonly gapSeamItemId: string }
  | { readonly earlier: true };

export interface HighlightStretch {
  /** The unloaded rows follow this ordinal, or start the thread. */
  readonly afterOrdinal: number | null;
  readonly load: HighlightStretchLoad;
}

/** What the timeline leaves out between two highlights. */
export interface HighlightInterval {
  readonly messages: number;
  /** Both ends belong to one turn that did something in between. */
  readonly steps: boolean;
  readonly unloaded: ReadonlyArray<HighlightStretch>;
}

export interface ConversationHighlights {
  /** The loaded rows and the server's, in timeline order. */
  readonly rows: ReadonlyArray<Row>;
  /** By the id their timeline entry has: a message's id, or a tool call's. */
  readonly reasons: ReadonlyMap<string, HighlightReason>;
  /** What lies before each highlight. */
  readonly before: ReadonlyMap<string, HighlightInterval>;
  readonly afterLast: HighlightInterval;
  /** The loaded window has moved past the server's answer, so rows between them are missing. */
  readonly outdated: boolean;
}

const factsByItem = new WeakMap<OrchestrationV2TurnItem, HighlightFacts | null>();

function readFacts(item: OrchestrationV2TurnItem): HighlightFacts | null {
  if (item.type === "user_message") {
    const own = isOwnUserMessage({ ...item, id: item.messageId, role: "user" });
    return { kind: own ? "own" : "other" };
  }
  if (item.type === "assistant_message") {
    if (item.delivery === "async") return null;
    if (!item.streaming && item.textOmitted !== true && !/\S/.test(item.text)) return null;
    return {
      kind: "reply",
      media:
        embeddedMedia(item.text).length > 0 ||
        (item.attachments ?? []).some(({ mimeType }) => /^(?:image|video)\//.test(mimeType)),
    };
  }
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  if (htmlRenderFromToolItem(item) !== undefined) return { kind: "page" };
  return sentMessageFromToolItem(item) === undefined ? null : { kind: "sent" };
}

function factsOf(item: OrchestrationV2TurnItem): HighlightFacts | null {
  let facts = factsByItem.get(item);
  if (facts === undefined) {
    facts = readFacts(item);
    factsByItem.set(item, facts);
  }
  return facts;
}

const isMessage = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" || item.type === "assistant_message";
const entryIdOf = ({ item }: Row): string =>
  item.type === "user_message" || item.type === "assistant_message" ? item.messageId : item.id;
const keyOf = (row: Row) => `${row.sourceThreadId}:${row.sourceItemId}`;

/** Threads in the order a fork shows them, its own last. Ordinals only compare within one. */
function sourceRanks(threadId: ThreadId, lists: ReadonlyArray<ReadonlyArray<Row>>) {
  const ranks = new Map<string, number>();
  for (const rows of lists)
    for (const { sourceThreadId } of rows)
      if (sourceThreadId !== threadId && !ranks.has(sourceThreadId))
        ranks.set(sourceThreadId, ranks.size);
  ranks.set(threadId, ranks.size);
  return ranks;
}

function mergeRows(
  loaded: ReadonlyArray<Row>,
  added: ReadonlyArray<Row>,
  ranks: ReadonlyMap<string, number>,
): Row[] {
  if (added.length === 0) return [...loaded];
  const precedes = (left: Row, right: Row) => {
    const ranked = ranks.get(left.sourceThreadId)! - ranks.get(right.sourceThreadId)!;
    return ranked === 0 ? left.item.ordinal < right.item.ordinal : ranked < 0;
  };
  const merged: Row[] = [];
  let next = 0;
  for (const row of loaded) {
    while (next < added.length && precedes(added[next]!, row)) merged.push(added[next++]!);
    merged.push(row);
  }
  merged.push(...added.slice(next));
  return merged;
}

/**
 * The highlights of a thread as its timeline shows them now. The server's answer covers the
 * whole history once; what happened since comes from the loaded rows by the same rule. Without
 * an answer yet, only the loaded rows count.
 */
export function deriveConversationHighlights(input: {
  readonly threadId: ThreadId;
  readonly loaded: ReadonlyArray<Row>;
  readonly runs: ReadonlyArray<{ readonly id: string; readonly status: string }>;
  readonly server: OrchestrationV2ThreadHighlights | null;
  readonly history: Pick<ThreadHistoryMeta, "hasMoreHistory" | "gaps">;
}): ConversationHighlights {
  const { threadId, loaded, server, history } = input;
  const statuses = new Map<string, string>();
  for (const { row, runStatus } of server?.rows ?? [])
    if (row.item.runId !== null && runStatus !== null) statuses.set(row.item.runId, runStatus);
  for (const run of input.runs) statuses.set(run.id, run.status);

  const loadedKeys = new Set(loaded.map(keyOf));
  const serverRows = (server?.rows ?? []).filter(
    ({ row }) => row.item.runId === null || statuses.get(row.item.runId) !== "rolled_back",
  );
  const ranks = sourceRanks(threadId, [serverRows.map(({ row }) => row), loaded]);
  const rows = mergeRows(
    loaded,
    serverRows.flatMap(({ row }) => (loadedKeys.has(keyOf(row)) ? [] : [row])),
    ranks,
  );

  const picked = selectConversationHighlights(
    rows.flatMap((row, index) => {
      const facts = factsOf(row.item);
      return facts === null ? [] : [{ ...facts, id: String(index), runId: row.item.runId }];
    }),
    (runId) => highlightRunState(statuses.get(runId)),
  );

  // Messages up to each row. The server counted those it answered for; around them, the loaded
  // rows after its answer are complete, so counting from there places everything newer.
  const through = server?.throughOrdinal ?? -1;
  const isNewer = (row: Row) => row.sourceThreadId === threadId && row.item.ordinal > through;
  const counted = new Map(
    serverRows.map(({ row, messagesThrough }) => [keyOf(row), messagesThrough]),
  );
  const loadedThrough: number[] = [];
  let seen = 0;
  let newer = 0;
  for (const row of rows) {
    if (isMessage(row.item) && loadedKeys.has(keyOf(row))) {
      seen += 1;
      if (isNewer(row)) newer += 1;
    }
    loadedThrough.push(seen);
  }
  const total = server === null ? seen : server.messageCount + newer;
  const messagesThrough = (index: number) =>
    counted.get(keyOf(rows[index]!)) ?? total - (seen - loadedThrough[index]!);

  // Unloaded stretches, as open intervals between two merged rows.
  const loadedIndexes = rows.flatMap((row, index) => (loadedKeys.has(keyOf(row)) ? [index] : []));
  const stretches: Array<{ above: number; below: number; load: HighlightStretchLoad }> = [];
  if (history.hasMoreHistory)
    stretches.push({
      above: -1,
      below: loadedIndexes[0] ?? rows.length,
      load: { earlier: true },
    });
  for (const gap of history.gaps ?? []) {
    const at = loadedIndexes.findIndex((index) => rows[index]!.sourceItemId === gap.seamItemId);
    if (at < 0) continue;
    stretches.push({
      above: loadedIndexes[at - 1] ?? -1,
      below: loadedIndexes[at]!,
      load: { gapSeamItemId: gap.seamItemId },
    });
  }

  const interval = (from: number, to: number): HighlightInterval => {
    const start = rows[from];
    const end = rows[to];
    const reached = start === undefined ? 0 : messagesThrough(from);
    const until = end === undefined ? total : messagesThrough(to) - (isMessage(end.item) ? 1 : 0);
    return {
      messages: Math.max(0, until - reached),
      steps:
        start !== undefined &&
        end !== undefined &&
        start.item.runId !== null &&
        start.item.runId === end.item.runId &&
        end.item.ordinal - start.item.ordinal > 1,
      unloaded: stretches.flatMap(({ above, below, load }): HighlightStretch[] => {
        const after = Math.max(above, from);
        if (after >= Math.min(below, to)) return [];
        const row = rows[after];
        return [
          {
            afterOrdinal: row?.item.ordinal ?? null,
            // A page runs on from its target, so it starts at the highlight above. A stretch
            // that outlasts this interval gets its end loaded first, or it would fill elsewhere.
            load:
              after > above && row !== undefined
                ? { throughEntryId: entryIdOf(row) }
                : below > to && end !== undefined
                  ? { throughEntryId: entryIdOf(end) }
                  : load,
          },
        ];
      }),
    };
  };

  const reasons = new Map<string, HighlightReason>();
  const before = new Map<string, HighlightInterval>();
  let last = -1;
  rows.forEach((row, index) => {
    const reason = picked.get(String(index));
    if (reason === undefined) return;
    const id = entryIdOf(row);
    reasons.set(id, reason);
    before.set(id, interval(last, index));
    last = index;
  });
  const lastGap = stretches.at(-1);
  const tail = lastGap === undefined ? loadedIndexes[0] : lastGap.below;
  const tailRow = tail === undefined ? undefined : rows[tail];
  return {
    rows,
    reasons,
    before,
    afterLast: interval(last, rows.length),
    outdated: server !== null && tailRow !== undefined && isNewer(tailRow),
  };
}
