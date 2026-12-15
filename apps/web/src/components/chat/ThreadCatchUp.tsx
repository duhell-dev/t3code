import { part, plural, useGT } from "gt-react";
import { ArrowUpIcon, CheckIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { observeResize } from "~/lib/observeResize";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * A slim strip above the timeline, in the flow, while unread messages are left: the count and the
 * two actions. It takes its own row, so it never covers "Load earlier turns" or a message.
 */
export function ThreadCatchUpBar(props: {
  readonly unreadCount: number;
  readonly since: string;
  /** Unread messages start in history not loaded yet; the count shows only what is loaded. */
  readonly beforeLoaded: boolean;
  /** The jump is loading earlier history on its way to the New line. */
  readonly jumping: boolean;
  readonly onJump: () => void;
  readonly onStopJump: () => void;
  readonly onMarkRead: () => void;
  /**
   * The bar takes its height from the timeline below it, so every row moves as it comes, goes or
   * rewraps. Gets the change in height, the last one while the bar is still in the document.
   */
  readonly onHeightChange: (delta: number) => void;
}) {
  const gt = useGT();
  const barRef = useRef<HTMLDivElement>(null);
  const { onHeightChange } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the bar's own layout to the scroll node under it, before paint
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    let height = bar.offsetHeight;
    onHeightChange(height);
    const stopObserving = observeResize(bar, () => {
      const next = bar.offsetHeight;
      if (next === height) return;
      onHeightChange(next - height);
      height = next;
    });
    return () => {
      stopObserving();
      onHeightChange(-height);
    };
  }, [onHeightChange]);
  const summary = props.beforeLoaded
    ? gt`${plural(
        { count: props.unreadCount },
        {
          one: part`More than ${{ count: props.unreadCount }} new message since ${{ time: clockTime(props.since) }}`,
          other: part`More than ${{ count: props.unreadCount }} new messages since ${{ time: clockTime(props.since) }}`,
        },
      )}`
    : gt`${plural(
        { count: props.unreadCount },
        {
          one: part`${{ count: props.unreadCount }} new message since ${{ time: clockTime(props.since) }}`,
          other: part`${{ count: props.unreadCount }} new messages since ${{ time: clockTime(props.since) }}`,
        },
      )}`;
  return (
    <div
      ref={barRef}
      className="flex shrink-0 justify-center ps-(--chat-lane-inset-start) pe-(--chat-lane-inset-end)"
      data-thread-catch-up-bar="true"
    >
      <div className="chat-content-lane flex items-center justify-center gap-1.5 px-3 py-1">
        <span role="status" className="flex min-w-0 items-center gap-1.5 text-xs">
          <span className="sr-only">{summary}</span>
          <span
            aria-hidden="true"
            className="shrink-0 rounded-full bg-destructive px-1.5 font-semibold text-white tabular-nums leading-4"
          >
            {props.beforeLoaded ? `${props.unreadCount}+` : props.unreadCount}
          </span>
          <span aria-hidden="true" className="hidden truncate text-muted-foreground sm:inline">
            {gt`${plural(
              { count: props.unreadCount },
              {
                one: part`new message`,
                other: part`new messages`,
              },
            )}`}
          </span>
        </span>
        {props.jumping ? (
          <Button size="xs" variant="outline" aria-busy="true" onClick={props.onStopJump}>
            <Spinner size="xs" aria-hidden="true" />
            {gt`Stop loading`}
          </Button>
        ) : (
          <Button size="xs" variant="outline" onClick={props.onJump}>
            <ArrowUpIcon aria-hidden="true" />
            {gt`Jump to new`}
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={props.onMarkRead}>
          <CheckIcon aria-hidden="true" />
          {gt`Mark as read`}
        </Button>
      </div>
    </div>
  );
}

/** Above the first message the reader has not seen. */
export function ThreadCatchUpLine(props: { readonly since: string }) {
  const gt = useGT();
  return (
    <div
      className="flex items-center gap-2 py-2 text-2xs font-bold text-destructive"
      data-thread-catch-up-line="true"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-destructive" />
      <span className="shrink-0">{gt`New · since ${{ time: clockTime(props.since) }}`}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-destructive" />
    </div>
  );
}
