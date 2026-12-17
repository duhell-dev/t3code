import { RunId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { readLocalStorageValue, removeLocalStorageItem } from "../../hooks/useLocalStorage";
import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  leaveTimeline,
  readStoredTimelinePosition,
  resetTimelinePositionStoreForTests,
  showTimeline,
  storedTimelineHistoryEntry,
  storeTimelinePosition,
  TIMELINE_POSITION_WRITE_DELAY_MS,
  TIMELINE_POSITIONS_STORAGE_KEY,
} from "./timelinePositionStore";

const THREAD = "environment-local:thread-reading";
const RUN = RunId.make("run-1");

const written = () =>
  readLocalStorageValue(
    TIMELINE_POSITIONS_STORAGE_KEY,
    {} as Record<string, unknown>,
    Schema.Record(Schema.String, Schema.Unknown),
  );

// The answer's meta row has no entry of its own; history loads through the answer above it.
function showAnswerThread() {
  showTimeline(THREAD, {
    rows: [
      { id: "entry-question" },
      { id: "entry-answer" },
      { id: "assistant-meta:answer" },
    ] as never as MessagesTimelineRow[],
    entries: [
      { id: "entry-question", kind: "message", message: { runId: RUN } },
      { id: "entry-answer", kind: "message", message: { runId: RUN } },
    ] as never as TimelineEntry[],
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 17) });
  removeLocalStorageItem(TIMELINE_POSITIONS_STORAGE_KEY);
  resetTimelinePositionStoreForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

it("writes a scrolled-up position once scrolling rests, with the entry history loads through", () => {
  showAnswerThread();
  storeTimelinePosition(THREAD, {
    rowId: "assistant-meta:answer",
    offsetWithinRow: 40,
    scrollOffset: 900,
    atEnd: false,
    disclosures: {
      runs: new Set([RUN]),
      workGroups: new Set(),
      attempts: new Set(),
      workGroupState: { scrollPositions: new Map(), expandedEntries: new Set() },
    },
  });
  storeTimelinePosition(THREAD, {
    rowId: "assistant-meta:answer",
    offsetWithinRow: 52,
    scrollOffset: 912,
    atEnd: false,
  });
  expect(written()).toEqual({});

  vi.advanceTimersByTime(TIMELINE_POSITION_WRITE_DELAY_MS);
  expect(written()[THREAD]).toMatchObject({
    rowId: "assistant-meta:answer",
    offsetWithinRow: 52,
    atEnd: false,
    entryId: "entry-answer",
    runId: RUN,
  });

  // A reload starts with nothing in memory.
  resetTimelinePositionStoreForTests();
  expect(readStoredTimelinePosition(THREAD)).toMatchObject({
    rowId: "assistant-meta:answer",
    offsetWithinRow: 52,
    atEnd: false,
  });
  expect(readStoredTimelinePosition(THREAD)).toBe(readStoredTimelinePosition(THREAD));
  expect(storedTimelineHistoryEntry(THREAD)).toEqual({ entryId: "entry-answer", runId: RUN });
});

it("keeps a thread left at its end at its end, with nothing to load", () => {
  showAnswerThread();
  storeTimelinePosition(THREAD, {
    rowId: "entry-answer",
    offsetWithinRow: 10,
    scrollOffset: 400,
    atEnd: true,
  });
  vi.advanceTimersByTime(TIMELINE_POSITION_WRITE_DELAY_MS);
  resetTimelinePositionStoreForTests();

  expect(readStoredTimelinePosition(THREAD)?.atEnd).toBe(true);
  expect(storedTimelineHistoryEntry(THREAD)).toBeNull();
});

it("writes at once when the list leaves the thread", () => {
  showAnswerThread();
  storeTimelinePosition(THREAD, {
    rowId: "entry-question",
    offsetWithinRow: 0,
    scrollOffset: 0,
    atEnd: false,
  });
  leaveTimeline(THREAD);

  expect(written()[THREAD]).toMatchObject({ rowId: "entry-question", entryId: "entry-question" });
});

it("keeps the entry of a row that is no longer loaded when the position is written again", () => {
  showAnswerThread();
  storeTimelinePosition(THREAD, {
    rowId: "entry-answer",
    offsetWithinRow: 5,
    scrollOffset: 0,
    atEnd: false,
  });
  leaveTimeline(THREAD);
  showTimeline(THREAD, { rows: [], entries: [] });
  storeTimelinePosition(THREAD, {
    rowId: "entry-answer",
    offsetWithinRow: 8,
    scrollOffset: 0,
    atEnd: false,
  });
  leaveTimeline(THREAD);

  expect(written()[THREAD]).toMatchObject({ offsetWithinRow: 8, entryId: "entry-answer" });
});

it("forgets the threads read longest ago once it holds 300", () => {
  for (let index = 0; index <= 300; index += 1) {
    storeTimelinePosition(`environment-local:thread-${index}`, {
      rowId: "row",
      offsetWithinRow: 0,
      scrollOffset: 0,
      atEnd: true,
    });
    vi.advanceTimersByTime(1);
  }
  leaveTimeline("environment-local:thread-300");

  const threads = Object.keys(written());
  expect(threads).toHaveLength(300);
  expect(threads).not.toContain("environment-local:thread-0");
  expect(threads).toContain("environment-local:thread-300");
});
