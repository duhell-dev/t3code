import { RunAttemptId, RunId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import type { RememberedTimelinePosition } from "./timelineScrollAnchoring";

// Keeps each thread's reading position across reloads and app restarts on this device. The
// in-memory map in timelineScrollAnchoring stays the first source; this is what it falls back to.
// localStorage, because the list reads the position synchronously while it renders.

export const TIMELINE_POSITIONS_STORAGE_KEY = "t3code:timeline-positions:v1";
const MAX_THREADS = 300;
export const TIMELINE_POSITION_WRITE_DELAY_MS = 500;

const StoredTimelinePosition = Schema.Struct({
  rowId: Schema.String,
  offsetWithinRow: Schema.Number,
  atEnd: Schema.Boolean,
  /** The history entry that holds the row, so earlier history can load exactly up to it. */
  entryId: Schema.optional(Schema.String),
  runId: Schema.optional(RunId),
  runs: Schema.optional(Schema.Array(RunId)),
  workGroups: Schema.optional(Schema.Array(Schema.String)),
  attempts: Schema.optional(Schema.Array(RunAttemptId)),
  savedAt: Schema.Number,
});
type StoredTimelinePosition = typeof StoredTimelinePosition.Type;

const StoredTimelinePositions = Schema.Record(Schema.String, StoredTimelinePosition);
type StoredTimelinePositions = typeof StoredTimelinePositions.Type;

interface ShownTimeline {
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly entries: ReadonlyArray<TimelineEntry>;
}

const shownTimelines = new Map<string, ShownTimeline>();
const pending = new Map<
  string,
  { readonly position: RememberedTimelinePosition; readonly savedAt: number }
>();
const decoded = new Map<string, RememberedTimelinePosition>();
let stored: StoredTimelinePositions | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let listening = false;

const readStored = (): StoredTimelinePositions => {
  stored ??= readLocalStorageValue(TIMELINE_POSITIONS_STORAGE_KEY, {}, StoredTimelinePositions);
  return stored;
};

function entryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") return entry.message.runId ?? null;
  if (entry.kind === "work") return entry.entry.runId ?? null;
  if (entry.kind === "event") return entry.projectedItem.item.runId ?? null;
  return "runId" in entry ? entry.runId : null;
}

/** The entry history loads through to bring the row back: its own, else the nearest above it. */
function timelineRowHistoryEntry(
  timeline: ShownTimeline,
  rowId: string,
): { readonly entryId: string; readonly runId: RunId | null } | null {
  const entriesById = new Map(timeline.entries.map((entry) => [entry.id, entry]));
  const rowIndex = timeline.rows.findIndex((row) => row.id === rowId);
  for (let index = rowIndex; index >= 0; index -= 1) {
    const entry = entriesById.get(timeline.rows[index]!.id);
    if (entry) return { entryId: entry.id, runId: entryRunId(entry) };
  }
  return null;
}

/** The rows a thread shows right now, so a stored position can name the entry under its row. */
export function showTimeline(threadKey: string, timeline: ShownTimeline): void {
  shownTimelines.set(threadKey, timeline);
}

/** The thread left the list: its position is written now, while its rows are still known. */
export function leaveTimeline(threadKey: string): void {
  flushTimelinePositions();
  shownTimelines.delete(threadKey);
}

function toStored(
  threadKey: string,
  {
    position,
    savedAt,
  }: { readonly position: RememberedTimelinePosition; readonly savedAt: number },
  previous: StoredTimelinePosition | undefined,
): StoredTimelinePosition {
  const shown = shownTimelines.get(threadKey);
  const historyEntry = position.atEnd
    ? null
    : ((shown ? timelineRowHistoryEntry(shown, position.rowId) : null) ??
      (previous?.rowId === position.rowId && previous.entryId !== undefined
        ? { entryId: previous.entryId, runId: previous.runId ?? null }
        : null));
  return {
    rowId: position.rowId,
    offsetWithinRow: position.offsetWithinRow,
    atEnd: position.atEnd,
    savedAt,
    ...(historyEntry === null ? {} : { entryId: historyEntry.entryId }),
    ...(historyEntry?.runId == null ? {} : { runId: historyEntry.runId }),
    ...(position.disclosures === undefined
      ? {}
      : {
          runs: [...position.disclosures.runs],
          workGroups: [...position.disclosures.workGroups],
          attempts: [...position.disclosures.attempts],
        }),
  };
}

function flushTimelinePositions(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  if (pending.size === 0) return;
  const writes = [...pending];
  pending.clear();
  writeLocalStorageValue(
    TIMELINE_POSITIONS_STORAGE_KEY,
    (current) => {
      const next: Record<string, StoredTimelinePosition> = { ...current };
      for (const [threadKey, write] of writes) {
        next[threadKey] = toStored(threadKey, write, current[threadKey]);
      }
      const keys = Object.keys(next);
      if (keys.length > MAX_THREADS) {
        keys.sort((left, right) => next[left]!.savedAt - next[right]!.savedAt);
        for (const key of keys.slice(0, keys.length - MAX_THREADS)) delete next[key];
      }
      stored = next;
      return next;
    },
    {},
    StoredTimelinePositions,
  );
}

function listenForLeaving() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("pagehide", flushTimelinePositions);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushTimelinePositions();
  });
}

/** Called on every remembered scroll; the write waits for the scroll to rest. */
export function storeTimelinePosition(threadKey: string, position: RememberedTimelinePosition) {
  pending.set(threadKey, { position, savedAt: Date.now() });
  decoded.delete(threadKey);
  listenForLeaving();
  flushTimer ??= setTimeout(flushTimelinePositions, TIMELINE_POSITION_WRITE_DELAY_MS);
}

function toRemembered(position: StoredTimelinePosition): RememberedTimelinePosition {
  return {
    rowId: position.rowId,
    offsetWithinRow: position.offsetWithinRow,
    scrollOffset: 0,
    atEnd: position.atEnd,
    disclosures: {
      runs: new Set(position.runs),
      workGroups: new Set(position.workGroups),
      attempts: new Set(position.attempts),
      workGroupState: { scrollPositions: new Map(), expandedEntries: new Set() },
    },
  };
}

/** The same object for a thread until it is stored again, so the list's restore runs once. */
export function readStoredTimelinePosition(
  threadKey: string,
): RememberedTimelinePosition | undefined {
  const waiting = pending.get(threadKey);
  if (waiting) return waiting.position;
  const cached = decoded.get(threadKey);
  if (cached) return cached;
  const position = readStored()[threadKey];
  if (!position) return undefined;
  const remembered = toRemembered(position);
  decoded.set(threadKey, remembered);
  return remembered;
}

/** Where history loads through to bring back a stored row that is not loaded. */
export function storedTimelineHistoryEntry(
  threadKey: string,
): { readonly entryId: string; readonly runId: RunId | null } | null {
  const previous = readStored()[threadKey];
  const waiting = pending.get(threadKey);
  const position = waiting ? toStored(threadKey, waiting, previous) : previous;
  return position?.entryId === undefined
    ? null
    : { entryId: position.entryId, runId: position.runId ?? null };
}

/** Tests start from an empty store, as after a fresh install. */
export function resetTimelinePositionStoreForTests() {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  pending.clear();
  decoded.clear();
  shownTimelines.clear();
  stored = null;
}
