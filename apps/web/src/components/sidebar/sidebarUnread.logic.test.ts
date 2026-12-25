import { describe, expect, it } from "vite-plus/test";

import { foldedUnreadCount, sidebarUnreadCount } from "./sidebarUnread.logic";

describe("sidebarUnreadCount", () => {
  const thread = {
    unreadMessageCount: 4,
    updatedAt: "2026-01-01T12:00:00.000Z",
    lastVisitedAt: "2026-01-01T10:00:00.000Z",
    serverLastVisitedAt: "2026-01-01T10:00:00.000Z",
  };
  it.each([
    { name: "counts the server's answers", input: thread, count: 4 },
    { name: "hides without a visit mark", input: { ...thread, lastVisitedAt: null }, count: 0 },
    {
      name: "hides once a visit reaches the last change",
      input: { ...thread, lastVisitedAt: thread.updatedAt },
      count: 0,
    },
    {
      name: "hides when a newer local visit read them",
      input: { ...thread, lastVisitedAt: "2026-01-01T11:00:00.000Z" },
      count: 0,
    },
    {
      name: "older servers send no count",
      input: { ...thread, unreadMessageCount: undefined },
      count: 0,
    },
  ])("$name", ({ input, count }) => {
    expect(sidebarUnreadCount(input)).toBe(count);
  });
});

describe("foldedUnreadCount", () => {
  const thread = (id: string, unreadMessageCount: number) => ({
    id,
    unreadMessageCount,
    updatedAt: "2026-01-01T12:00:00.000Z",
    lastVisitedAt: "2026-01-01T10:00:00.000Z",
  });
  it("adds up the unread messages of the threads a folded shelf hides", () => {
    const working = [thread("a", 3), thread("b", 2), thread("open", 5)];
    expect(foldedUnreadCount(working, [working[2]!])).toBe(5);
    expect(foldedUnreadCount(working, working)).toBe(0);
  });
});
