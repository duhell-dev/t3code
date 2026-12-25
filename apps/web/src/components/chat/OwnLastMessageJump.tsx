import type { LegendListRef } from "@legendapp/list/react";
import { CHAT_LIST_ANCHOR_OFFSET } from "@t3tools/shared/chatList";
import { T } from "gt-react";
import { ArrowUpIcon } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { Button } from "../ui/button";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { ownLastMessageRow, shouldOfferOwnLastMessageJump } from "./ownLastMessageJump.logic";
import type { TimelineViewport } from "./timelineViewport";
import { measuredEndOffset, rowTargetOffset, settleListScroll } from "./useTimelinePositionRestore";

const listRows = (list: LegendListRef) =>
  list.getState().data as ReadonlyArray<MessagesTimelineRow>;

/**
 * Where Scroll to end sits while the timeline is at its end: a jump that puts the reader's own
 * last message at the top. `enabled` is false while Scroll to end (or find) owns the spot;
 * `bottomInset` is the composer's share of the timeline, which hides what is under it.
 */
export function useOwnLastMessageJump(input: {
  readonly legendListRef: RefObject<LegendListRef | null>;
  readonly enabled: boolean;
  readonly bottomInset: number;
  readonly attachTimelineViewport: (viewport: TimelineViewport) => () => void;
}) {
  const { legendListRef, enabled, bottomInset } = input;
  const [viewport, setViewport] = useState<TimelineViewport | null>(null);
  const [offered, setOffered] = useState(false);

  const attachViewport = useStableCallback((attached: TimelineViewport) => {
    const detach = input.attachTimelineViewport(attached);
    setViewport(attached);
    return () => {
      detach();
      setViewport((current) => (current === attached ? null : current));
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the list's scroll position and row layout, which React does not own
  useEffect(() => {
    if (!enabled || !viewport) return;
    const scrollNode = viewport.scrollNode;
    const view = scrollNode.ownerDocument.defaultView ?? window;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const list = legendListRef.current;
      const target = list ? ownLastMessageRow(listRows(list)) : null;
      const row = target
        ? scrollNode.querySelector<HTMLElement>(
            `[data-timeline-row-id="${CSS.escape(target.rowId)}"]`,
          )
        : null;
      // The row carries the gap below it; its content is the message.
      const message = (row?.firstElementChild ?? row)?.getBoundingClientRect() ?? null;
      const visible = scrollNode.getBoundingClientRect();
      setOffered(
        shouldOfferOwnLastMessageJump({
          hasOwnMessage: target !== null,
          message,
          visible: { top: visible.top, bottom: visible.bottom - bottomInset },
        }),
      );
    };
    const schedule = () => {
      if (frame === null) frame = view.requestAnimationFrame(measure);
    };
    measure();
    scrollNode.addEventListener("scroll", schedule, { passive: true });
    const content = scrollNode.firstElementChild;
    const stopObserving = observeResize(content ? [scrollNode, content] : [scrollNode], schedule);
    return () => {
      scrollNode.removeEventListener("scroll", schedule);
      stopObserving();
      if (frame !== null) view.cancelAnimationFrame(frame);
    };
  }, [enabled, viewport, bottomInset, legendListRef]);

  const jump = () => {
    const list = legendListRef.current;
    if (!list || !viewport) return;
    const target = ownLastMessageRow(listRows(list));
    if (!target) return;
    // Reading back releases follow, so a streaming reply does not pull the view to the end.
    viewport.navigate({ releasesFollow: true });
    let cancelled = false;
    const releaseScrollHold = viewport.holdProgrammaticScroll();
    const unsubscribe = viewport.subscribe(() => {
      cancelled = true;
    });
    const rowTarget = { rowId: target.rowId, offsetWithinRow: -CHAT_LIST_ANCHOR_OFFSET };
    void list
      .scrollToIndex({
        index: target.index,
        animated: false,
        viewPosition: 0,
        viewOffset: CHAT_LIST_ANCHOR_OFFSET,
      })
      .then(() =>
        settleListScroll(
          list,
          (element) => {
            const offset = rowTargetOffset(list, element, rowTarget);
            return offset === undefined ? undefined : Math.min(offset, measuredEndOffset(element));
          },
          () => cancelled || legendListRef.current !== list,
        ),
      )
      .finally(() => {
        unsubscribe();
        releaseScrollHold();
      });
  };

  return { shown: enabled && offered, jump, attachViewport };
}

/** Same spot and look as Scroll to end, which takes over once the reader leaves the end. */
export function ScrollToOwnLastMessageButton(props: {
  readonly bottom: number;
  readonly onJump: () => void;
}) {
  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      <Button
        data-scroll-to-end="true"
        onPointerDown={(event) => event.preventDefault()}
        onClick={props.onJump}
        className="pointer-events-auto"
        size="xs"
        variant="glass"
      >
        <ArrowUpIcon className="size-3.5" />
        <T>Scroll to my last message</T>
      </Button>
    </div>
  );
}
