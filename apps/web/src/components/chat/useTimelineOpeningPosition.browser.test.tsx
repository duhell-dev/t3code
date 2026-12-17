import { EnvironmentId, MessageId } from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, useRef, useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { MessagesTimeline, type MessagesTimelineHistoryControls } from "./MessagesTimeline";
import { useTimelineFollow } from "./useTimelineFollow";
import {
  resetTimelinePositionStoreForTests,
  TIMELINE_POSITIONS_STORAGE_KEY,
} from "./timelinePositionStore";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

function baseProps(): Omit<TimelineProps, "timelineEntries" | "routeThreadKey"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function message(text: string, id: string, role: "user" | "assistant"): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  };
}

const conversation = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, offset) => {
    const index = from + offset;
    return [
      message(`Question ${index}`, `q-${index}`, "user"),
      message(`Answer ${index}. `.repeat(30), `a-${index}`, "assistant"),
    ];
  }).flat();

function Timeline({
  threadKey,
  entries,
  historyControls,
}: {
  readonly threadKey: string;
  readonly entries: Entry[];
  readonly historyControls?: MessagesTimelineHistoryControls;
}) {
  const [staticProps] = useState(baseProps);
  const listRef = useRef<LegendListRef | null>(null);
  const [, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey, messageId: null });
  const follow = useTimelineFollow({
    legendListRef: listRef,
    composerTimelineInset: 0,
    routeThreadKey: threadKey,
    activeThreadKey: threadKey,
    isServerThread: false,
    serverProjection: null,
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: entries,
    timelineAnchorMessageId: null,
    setTimelineAnchor,
  });
  return (
    <div className="relative flex h-80 w-[640px] flex-col">
      <MessagesTimeline
        {...staticProps}
        listRef={listRef}
        routeThreadKey={threadKey}
        displayThreadKey={threadKey}
        timelineEntries={entries}
        liveFollowEnabled={follow.timelineLiveFollowEnabled}
        onIsAtEndChange={follow.onIsAtEndChangeStable}
        onViewportAttach={follow.attachTimelineViewport}
        {...(historyControls === undefined ? {} : { historyControls })}
      />
    </div>
  );
}

async function renderTimeline(props: ComponentProps<typeof Timeline>) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  const screen = await render(<Timeline {...props} />, { container });
  const viewport = () => container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  return Object.assign(screen, {
    viewport,
    rowTop: (rowId: string) => {
      const row = container.querySelector(`[data-timeline-row-id="${rowId}"]`);
      return row ? row.getBoundingClientRect().top - viewport().getBoundingClientRect().top : null;
    },
    distanceFromEnd: () => viewport().scrollHeight - viewport().scrollTop - viewport().clientHeight,
  });
}

const newThreadKey = () => `environment-local:thread-${Math.random().toString(36).slice(2)}`;

// A reload starts with the stored positions only.
function storePosition(threadKey: string, position: Record<string, unknown>) {
  const stored = JSON.parse(localStorage.getItem(TIMELINE_POSITIONS_STORAGE_KEY) ?? "{}");
  localStorage.setItem(
    TIMELINE_POSITIONS_STORAGE_KEY,
    JSON.stringify({ ...stored, [threadKey]: { savedAt: 1, ...position } }),
  );
  resetTimelinePositionStoreForTests();
}

const readStored = (threadKey: string) =>
  JSON.parse(localStorage.getItem(TIMELINE_POSITIONS_STORAGE_KEY) ?? "{}")[threadKey];

function historyControls(
  overrides: Partial<MessagesTimelineHistoryControls> = {},
): MessagesTimelineHistoryControls {
  return {
    hasMoreHistory: true,
    loading: false,
    error: null,
    onLoadEarlier: () => {},
    ...overrides,
  };
}

// Each test starts on a device that has read nothing yet.
function freshDevice(): Disposable {
  const clear = () => {
    localStorage.removeItem(TIMELINE_POSITIONS_STORAGE_KEY);
    resetTimelinePositionStoreForTests();
  };
  clear();
  return { [Symbol.dispose]: clear };
}

it("opens a thread after a reload at the row and height it was left at", async () => {
  using _device = freshDevice();
  const threadKey = newThreadKey();
  storePosition(threadKey, { rowId: "entry-a-6", offsetWithinRow: 37, atEnd: false });
  await using screen = await renderTimeline({ threadKey, entries: conversation(0, 16) });

  await vi.waitFor(() => {
    expect(Math.abs((screen.rowTop("entry-a-6") ?? Infinity) + 37)).toBeLessThanOrEqual(2);
  });
});

it("stores where the reader scrolled, and a reload opens there again", async () => {
  using _device = freshDevice();
  const threadKey = newThreadKey();
  const entries = conversation(0, 16);
  let rowTop: number | null = null;
  {
    await using screen = await renderTimeline({ threadKey, entries });
    await vi.waitFor(() => expect(screen.distanceFromEnd()).toBeLessThanOrEqual(2));
    const viewport = screen.viewport();
    await act(() => viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));
    await act(() => {
      viewport.scrollTop = Math.round(viewport.scrollHeight / 3);
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => expect(screen.rowTop("entry-a-5")).not.toBeNull());
    rowTop = screen.rowTop("entry-a-5");
  }
  const stored = readStored(threadKey);
  expect(stored).toMatchObject({ atEnd: false });
  expect(stored.entryId).toBe(stored.rowId);

  // Another key carries the stored record alone, without the list's in-memory copy.
  const reloadedKey = newThreadKey();
  storePosition(reloadedKey, stored);
  await using reloaded = await renderTimeline({ threadKey: reloadedKey, entries });
  await vi.waitFor(() => {
    const anchor = reloaded.rowTop(stored.rowId);
    expect(anchor).not.toBeNull();
    expect(Math.abs(anchor! + stored.offsetWithinRow)).toBeLessThanOrEqual(2);
  });
  expect(Math.abs((reloaded.rowTop("entry-a-5") ?? Infinity) - rowTop!)).toBeLessThanOrEqual(2);
});

it("opens a thread left at its end at its end, and follows what arrives", async () => {
  using _device = freshDevice();
  const threadKey = newThreadKey();
  storePosition(threadKey, { rowId: "entry-a-3", offsetWithinRow: 0, atEnd: true });
  const entries = conversation(0, 16);
  await using screen = await renderTimeline({ threadKey, entries });
  await vi.waitFor(() => expect(screen.distanceFromEnd()).toBeLessThanOrEqual(2));

  await screen.rerender(
    <Timeline
      threadKey={threadKey}
      entries={[...entries, message("A new answer. ".repeat(40), "a-new", "assistant")]}
    />,
  );
  await vi.waitFor(() => {
    expect(screen.rowTop("entry-a-new")).not.toBeNull();
    expect(screen.distanceFromEnd()).toBeLessThanOrEqual(2);
  });
});

it("loads history through the stored row, and no further, then lands on it", async () => {
  using _device = freshDevice();
  const threadKey = newThreadKey();
  storePosition(threadKey, {
    rowId: "entry-a-4",
    offsetWithinRow: 20,
    atEnd: false,
    entryId: "entry-a-4",
  });
  const onLoadEarlier = vi.fn();
  const tail = conversation(10, 16);
  await using screen = await renderTimeline({
    threadKey,
    entries: tail,
    historyControls: historyControls({ onLoadEarlier }),
  });
  await vi.waitFor(() => expect(onLoadEarlier).toHaveBeenCalledWith("entry-a-4", null));

  await screen.rerender(
    <Timeline
      threadKey={threadKey}
      entries={tail}
      historyControls={historyControls({ onLoadEarlier, loading: true })}
    />,
  );
  // The page around the row arrives, with a gap above the newest page.
  await screen.rerender(
    <Timeline
      threadKey={threadKey}
      entries={[...conversation(3, 6), ...tail]}
      historyControls={historyControls({ onLoadEarlier })}
    />,
  );
  await vi.waitFor(() => {
    expect(Math.abs((screen.rowTop("entry-a-4") ?? Infinity) + 20)).toBeLessThanOrEqual(2);
  });
  expect(onLoadEarlier).toHaveBeenCalledTimes(1);
});

it("opens at the end when the stored row cannot be loaded", async () => {
  using _device = freshDevice();
  const threadKey = newThreadKey();
  storePosition(threadKey, {
    rowId: "entry-gone",
    offsetWithinRow: 0,
    atEnd: false,
    entryId: "entry-gone",
  });
  const onLoadEarlier = vi.fn();
  await using screen = await renderTimeline({
    threadKey,
    entries: conversation(0, 16),
    historyControls: historyControls({ onLoadEarlier, hasMoreHistory: false }),
  });

  await vi.waitFor(() => {
    expect(screen.rowTop("entry-a-15")).not.toBeNull();
    expect(screen.distanceFromEnd()).toBeLessThanOrEqual(2);
  });
  expect(onLoadEarlier).not.toHaveBeenCalled();
});

it("stops where the reader scrolls during the load, and does not move when the page arrives", async () => {
  using _device = freshDevice();
  const threadKey = newThreadKey();
  storePosition(threadKey, {
    rowId: "entry-a-2",
    offsetWithinRow: 0,
    atEnd: false,
    entryId: "entry-a-2",
  });
  const onLoadEarlier = vi.fn();
  const tail = conversation(8, 16);
  await using screen = await renderTimeline({
    threadKey,
    entries: tail,
    historyControls: historyControls({ onLoadEarlier }),
  });
  await vi.waitFor(() => expect(onLoadEarlier).toHaveBeenCalledTimes(1));
  await screen.rerender(
    <Timeline
      threadKey={threadKey}
      entries={tail}
      historyControls={historyControls({ onLoadEarlier, loading: true })}
    />,
  );

  // The wheel goes up from the middle, where the list can move.
  const viewport = screen.viewport();
  await act(() => {
    viewport.scrollTop = Math.round(viewport.scrollHeight / 2);
    viewport.dispatchEvent(new Event("scroll"));
  });
  await act(() => viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 })));
  await vi.waitFor(() => expect(screen.rowTop("entry-a-12")).not.toBeNull());
  const readerRowTop = screen.rowTop("entry-a-12")!;
  // The page takes at least a round trip; the list has settled where the reader is by then.
  await vi.waitFor(() => {
    const next = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next turn"]',
    );
    expect(next?.disabled).toBe(false);
  });

  await screen.rerender(
    <Timeline
      threadKey={threadKey}
      entries={[...conversation(0, 8), ...tail]}
      historyControls={historyControls({ onLoadEarlier })}
    />,
  );
  await vi.waitFor(() => {
    expect(Math.abs((screen.rowTop("entry-a-12") ?? Infinity) - readerRowTop)).toBeLessThanOrEqual(
      2,
    );
  });
  expect(screen.rowTop("entry-a-2")).toBeNull();
});

it("does not jump to the stored row when its page lands right after the reader's scroll", async () => {
  using _device = freshDevice();
  const threadKey = newThreadKey();
  storePosition(threadKey, {
    rowId: "entry-a-2",
    offsetWithinRow: 0,
    atEnd: false,
    entryId: "entry-a-2",
  });
  const onLoadEarlier = vi.fn();
  const tail = conversation(8, 16);
  await using screen = await renderTimeline({
    threadKey,
    entries: tail,
    historyControls: historyControls({ onLoadEarlier }),
  });
  await vi.waitFor(() => expect(onLoadEarlier).toHaveBeenCalledTimes(1));
  await screen.rerender(
    <Timeline
      threadKey={threadKey}
      entries={tail}
      historyControls={historyControls({ onLoadEarlier, loading: true })}
    />,
  );
  const viewport = screen.viewport();
  await act(() => {
    viewport.scrollTop = Math.round(viewport.scrollHeight / 2);
    viewport.dispatchEvent(new Event("scroll"));
  });
  await act(() => viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 })));
  await screen.rerender(
    <Timeline
      threadKey={threadKey}
      entries={[...conversation(0, 8), ...tail]}
      historyControls={historyControls({ onLoadEarlier })}
    />,
  );

  await vi.waitFor(() => {
    const next = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next turn"]',
    );
    expect(next?.disabled).toBe(false);
  });
  expect(Math.abs(screen.rowTop("entry-a-2") ?? Infinity)).toBeGreaterThan(2);
});
