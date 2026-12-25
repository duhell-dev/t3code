import type {
  ConversationHighlights,
  HighlightInterval,
  HighlightStretchLoad,
} from "@t3tools/client-runtime/state/conversation-highlights";
import { failoverNoticeSignal } from "@t3tools/client-runtime/providerSwitch";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import { markdownPlainText } from "./timelineMinimapItems";
import { type MessagesTimelineRow, timelineRowHistoryEndOrdinal } from "./MessagesTimeline.logic";

type BetweenRow = Extract<MessagesTimelineRow, { kind: "between" }>;

export interface FilteredTimeline {
  readonly rows: MessagesTimelineRow[];
  /** The row to open for each one left out or shortened. */
  readonly hiddenIn: ReadonlyMap<string, string>;
  /** Unloaded stretches of opened between rows, by the row they come before; null is the end. */
  readonly stretches: ReadonlyMap<string | null, ReadonlyArray<HighlightStretchLoad>>;
  /** What opening a between row has to load first. */
  readonly loadOnOpen: ReadonlyMap<string, HighlightStretchLoad>;
}

const OPEN_REQUEST_STATUSES = new Set(["pending", "running", "waiting"]);
/** The thread stands still after these, until an account works again or a person steps in. */
const STANDSTILL_SIGNALS = new Set(["provider-failover-stop", "provider-failover-failed"]);
const NO_INTERVAL: HighlightInterval = { messages: 0, steps: false, unloaded: [] };

export const highlightStretchKey = (load: HighlightStretchLoad): string =>
  "throughEntryId" in load
    ? `through:${load.throughEntryId}`
    : "gapSeamItemId" in load
      ? `gap:${load.gapSeamItemId}`
      : "earlier";

function needsReader(item: OrchestrationV2TurnItem | undefined, latestRunId: RunId | null) {
  if (item === undefined) return false;
  if (item.type === "error" || STANDSTILL_SIGNALS.has(failoverNoticeSignal(item) ?? ""))
    return item.runId !== null && item.runId === latestRunId;
  return item.type.endsWith("_request") && item.type !== "run_interrupt_request"
    ? OPEN_REQUEST_STATUSES.has(item.status)
    : false;
}

/** Rows every filter shows: live activity, what waits for the reader, and a message just sent. */
function staysVisible(row: MessagesTimelineRow, latestRunId: RunId | null): boolean {
  switch (row.kind) {
    case "working":
    case "thinking":
    case "worktree-setup":
      return true;
    case "message":
      return row.message.role === "user" && row.projectedItem === undefined;
    case "event":
      return needsReader(row.projectedItem.item, latestRunId);
    case "work":
    case "work-live":
      return row.groupedEntries.some((entry) =>
        needsReader(entry.projectedItem?.item, latestRunId),
      );
    case "proposed-plan":
      return row.proposedPlan.runId !== null && row.proposedPlan.runId === latestRunId;
    default:
      return false;
  }
}

const highlightIdOf = (row: MessagesTimelineRow) =>
  row.kind === "message" || row.kind === "html-render" || row.kind === "sent-message"
    ? row.id
    : null;

/** Leaves the highlights and folds everything between two of them into one row. */
export function filterTimelineRows(input: {
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly highlights: ConversationHighlights;
  /** Between rows and shortened replies the reader opened. */
  readonly opened: ReadonlySet<string>;
  readonly latestRunId: RunId | null;
}): FilteredTimeline {
  const { highlights, opened, latestRunId } = input;
  const rows: MessagesTimelineRow[] = [];
  const hiddenIn = new Map<string, string>();
  const stretches = new Map<string | null, HighlightStretchLoad[]>();
  const loadOnOpen = new Map<string, HighlightStretchLoad>();
  const shortened = new Set<string>();
  let hidden: MessagesTimelineRow[] = [];
  let previousId = "start";
  let parts = 0;
  let countedMessages = 0;

  const flush = (next: MessagesTimelineRow | null, interval: HighlightInterval | null) => {
    const held = hidden.filter((row) => row.kind === "message").length;
    // Only the stretch up to a highlight has a count of what is not loaded.
    const messages = interval === null ? held : Math.max(held, interval.messages - countedMessages);
    const steps =
      hidden.some((row) => row.kind !== "assistant-meta") ||
      (interval?.steps === true && parts === 0);
    if (messages > 0 || steps) {
      const id = `between:${previousId}${parts === 0 ? "" : `:${parts}`}`;
      const expanded = opened.has(id);
      const between: BetweenRow = {
        kind: "between",
        id,
        createdAt: hidden[0]?.createdAt ?? next?.createdAt ?? "",
        messages,
        expanded,
      };
      rows.push(between);
      const unloaded = interval?.unloaded ?? [];
      if (unloaded[0]) loadOnOpen.set(id, unloaded[0].load);
      for (const row of hidden) {
        if (expanded) rows.push(row);
        else hiddenIn.set(row.id, id);
      }
      if (expanded) {
        for (const { afterOrdinal, load } of unloaded) {
          const below = hidden.find(
            (row) =>
              afterOrdinal === null ||
              (timelineRowHistoryEndOrdinal(row) ?? -Infinity) > afterOrdinal,
          );
          const key = below?.id ?? next?.id ?? null;
          stretches.set(key, [...(stretches.get(key) ?? []), load]);
        }
      }
    }
    countedMessages += held;
    parts += 1;
    hidden = [];
  };

  for (const row of input.rows) {
    const id = highlightIdOf(row);
    const reason = id === null ? undefined : highlights.reasons.get(id);
    if (id !== null && reason !== undefined) {
      flush(row, highlights.before.get(id) ?? NO_INTERVAL);
      previousId = id;
      parts = 0;
      countedMessages = 0;
      if (reason === "media" && row.kind === "message") {
        shortened.add(row.message.id);
        const open = opened.has(row.id);
        if (!open) hiddenIn.set(row.id, row.id);
        rows.push({ ...row, shortened: open ? "open" : "closed" });
      } else rows.push(row);
    } else if (staysVisible(row, latestRunId)) {
      if (hidden.length > 0) flush(row, null);
      rows.push(row);
    } else if (
      row.kind === "assistant-meta" &&
      highlights.reasons.has(row.message.id) &&
      (!shortened.has(row.message.id) || opened.has(row.message.id))
    ) {
      rows.push(row);
    } else hidden.push(row);
  }
  flush(null, highlights.afterLast);
  return { rows, hiddenIn, stretches, loadOnOpen };
}

/**
 * The row that keeps the reader's place once the filter changed: the one at the top, or the
 * next one that stays. `after` can lack it when only the filter had loaded that far back.
 */
export function rowKeepingPlace(
  before: ReadonlyArray<MessagesTimelineRow>,
  after: ReadonlyArray<MessagesTimelineRow>,
  topRowId: string,
  filtering: boolean,
): string | null {
  const from = before.findIndex((row) => row.id === topRowId);
  if (from < 0) return null;
  if (!filtering) return before.slice(from).find((row) => row.kind !== "between")?.id ?? null;
  const shown = new Set(after.map((row) => row.id));
  const stays = (row: MessagesTimelineRow) => shown.has(row.id);
  return before.slice(from).find(stays)?.id ?? before.slice(0, from).findLast(stays)?.id ?? null;
}

/** The first line of a reply that says something once its images are taken out. */
export function firstProseLine(markdown: string, media: ReadonlyArray<string>): string {
  // Only the start can hold it; a long reply is not worth parsing whole.
  let prose = markdown.slice(0, 4_000);
  for (const embed of media) prose = prose.replace(embed, "");
  for (const line of prose.split("\n")) {
    const plain = /^\s*(?:`{3}|~{3}|[-*_|:\s]+$)/.test(line) ? "" : markdownPlainText(line);
    if (plain) return plain;
  }
  return "";
}
