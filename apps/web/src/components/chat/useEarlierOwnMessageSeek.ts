import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";
import type { TimelineMinimapItem } from "./timelineMinimapItems";
import type { TimelineViewport } from "./timelineViewport";

/** Pages one press may load; the next press goes on from there. */
const MAX_PAGES = 20;

interface Seek {
  readonly threadKey: string;
  readonly beforeId: string;
  /** The oldest loaded row when the last page was asked for; it changes once that page is here. */
  readonly askedAt: string | null;
  readonly pages: number;
}

/**
 * Steps to the reader's message above everything loaded: goes to the top, loads page after page
 * like scrolling up does, and jumps once one arrives. Anything the reader does in between ends it.
 */
export function useEarlierOwnMessageSeek(input: {
  readonly threadKey: string;
  readonly items: ReadonlyArray<TimelineMinimapItem>;
  readonly oldestRowId: string | null;
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
  readonly viewport: () => TimelineViewport | null;
  readonly scrollToTop: () => void;
  readonly onFound: (item: TimelineMinimapItem) => void;
}): ((from: TimelineMinimapItem) => void) | null {
  const { threadKey, items, oldestRowId, historyControls } = input;
  const [seek, setSeek] = useState<Seek | null>(null);
  const continueSeek = useStableCallback(() => {
    if (seek === null) return;
    const before = items.findIndex((item) => item.id === seek.beforeId);
    const found = items.findLast((item, index) => index < before && item.own);
    if (
      found !== undefined ||
      before < 0 ||
      seek.threadKey !== threadKey ||
      seek.pages >= MAX_PAGES ||
      historyControls?.hasMoreHistory !== true ||
      historyControls.error !== null
    ) {
      setSeek(null);
      if (found !== undefined && seek.threadKey === threadKey) input.onFound(found);
      return;
    }
    if (historyControls.loading || seek.askedAt === oldestRowId) return;
    setSeek({ ...seek, askedAt: oldestRowId, pages: seek.pages + 1 });
    historyControls.onLoadEarlier();
  });
  const loading = historyControls?.loading ?? false;
  const error = historyControls?.error ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- goes on when a history page the seek asked for arrives
  useEffect(continueSeek, [continueSeek, seek, oldestRowId, loading, error, threadKey]);
  const seeking = seek !== null;
  const currentViewport = useStableCallback(input.viewport);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the reader scrolling away while a seek runs
  useEffect(
    () => (seeking ? currentViewport()?.subscribe(() => setSeek(null)) : undefined),
    [currentViewport, seeking],
  );
  if (historyControls?.hasMoreHistory !== true) return null;
  return (from) => {
    input.scrollToTop();
    setSeek({ threadKey, beforeId: from.id, askedAt: null, pages: 0 });
  };
}
