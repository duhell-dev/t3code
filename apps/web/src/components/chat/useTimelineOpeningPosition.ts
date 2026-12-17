import { useEffect, useEffectEvent, useState } from "react";

import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import type { RememberedTimelinePosition } from "./timelineScrollAnchoring";
import type { TimelineViewport } from "./timelineViewport";
import { leaveTimeline, showTimeline, storedTimelineHistoryEntry } from "./timelinePositionStore";

// A page that never reports back must not hold the opening forever.
const TIMELINE_OPENING_PAGE_TIMEOUT_MS = 8_000;

type OpeningPaging =
  | {
      readonly threadKey: string;
      readonly phase: "loading";
      readonly sawLoading: boolean;
      readonly oldestAtRequest: string | null;
    }
  | { readonly threadKey: string; readonly phase: "lost" }
  | {
      readonly threadKey: string;
      readonly phase: "stopped";
      readonly position: RememberedTimelinePosition;
    };

export interface TimelineOpeningPosition {
  /** The remembered row is being loaded; the list restores once it is there. */
  readonly waiting: boolean;
  readonly position: RememberedTimelinePosition | undefined;
  /** The remembered row is gone: the thread opens at its end instead. */
  readonly toEnd: boolean;
}

/**
 * Brings back a remembered reading position whose row is not loaded, as after a reload: loads
 * earlier history through that row's entry and no further, then lets the list restore. Without
 * the row the thread opens at its end, and the reader's own scroll stops it where they are.
 */
export function useTimelineOpeningPosition({
  threadKey,
  position,
  restoring,
  rows,
  entries,
  historyControls,
  viewport,
}: {
  readonly threadKey: string;
  readonly position: RememberedTimelinePosition | undefined;
  readonly restoring: boolean;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
  readonly viewport: TimelineViewport | null;
}): TimelineOpeningPosition {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the position store which rows the thread shows, for the throttled write outside React
  useEffect(() => showTimeline(threadKey, { rows, entries }), [threadKey, rows, entries]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the position to storage when the list leaves the thread
  useEffect(() => () => leaveTimeline(threadKey), [threadKey]);

  const [paging, setPaging] = useState<OpeningPaging | null>(null);
  // Each opening of a thread starts over.
  if (paging !== null && (paging.threadKey !== threadKey || !restoring)) setPaging(null);
  const current = paging?.threadKey === threadKey && restoring ? paging : null;
  const anchorMissing =
    restoring &&
    position?.atEnd === false &&
    rows.length > 0 &&
    !rows.some((row) => row.id === position.rowId);
  const target = anchorMissing ? storedTimelineHistoryEntry(threadKey) : null;
  const targetEntryId = target?.entryId ?? null;
  const targetRunId = target?.runId ?? null;
  const oldestEntryId = entries[0]?.id ?? null;
  const historyLoading = historyControls?.loading === true;
  const loadable =
    historyControls !== undefined &&
    targetEntryId !== null &&
    historyControls.error === null &&
    (historyControls.hasMoreHistory || (historyControls.gaps?.length ?? 0) > 0);
  const pageArrived =
    current?.phase === "loading" &&
    !historyLoading &&
    (current.sawLoading || oldestEntryId !== current.oldestAtRequest);
  if (current?.phase === "loading" && historyLoading && !current.sawLoading) {
    setPaging({ ...current, sawLoading: true });
  }
  // Once stopped or given up, the opening stays so, also when the page arrives after all.
  const lost =
    current?.phase === "lost" ||
    (anchorMissing && (pageArrived || (current === null && !loadable)));
  const waiting = anchorMissing && !lost && current?.phase !== "stopped";

  if (waiting && current === null && !historyLoading) {
    setPaging({ threadKey, phase: "loading", sawLoading: false, oldestAtRequest: oldestEntryId });
  }
  const loadPage = useEffectEvent(() => {
    if (targetEntryId !== null) historyControls?.onLoadEarlier(targetEntryId, targetRunId);
  });
  const requestKey =
    waiting && current?.phase === "loading" ? `${threadKey}\n${current.oldestAtRequest}` : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for the history page that holds the remembered row, once per opening
  useEffect(() => {
    if (requestKey !== null) loadPage();
  }, [requestKey]);

  const pagePending = waiting && current?.phase === "loading";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives up on a history page that never arrives, so the thread still opens
  useEffect(() => {
    if (!pagePending) return;
    const timer = setTimeout(
      () => setPaging({ threadKey, phase: "lost" }),
      TIMELINE_OPENING_PAGE_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [pagePending, threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the reader's own scrolling on the viewport, which stops the opening where they are
  useEffect(() => {
    if (!waiting || viewport === null || position === undefined) return;
    return viewport.subscribe((navigation) => {
      if (navigation.source === "command") return;
      if (navigation.source === "pointer" && !navigation.onScrollbar) return;
      setPaging({
        threadKey,
        phase: "stopped",
        position: { ...position, scrollOffset: viewport.scrollNode.scrollTop },
      });
    });
  }, [waiting, viewport, position, threadKey]);

  if (current?.phase === "stopped") {
    return { waiting: false, position: current.position, toEnd: false };
  }
  if (lost) return { waiting: false, position: undefined, toEnd: true };
  return { waiting, position, toEnd: false };
}
