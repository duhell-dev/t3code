/**
 * Unread messages to show on a row that is not open. The server counts against its own visit
 * mark; a newer local mark, or one past the thread's last change, means they were read since.
 */
export function sidebarUnreadCount(thread: {
  readonly unreadMessageCount?: number | undefined;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null | undefined;
  readonly serverLastVisitedAt?: string | null | undefined;
}): number {
  const count = thread.unreadMessageCount ?? 0;
  if (count === 0 || !thread.lastVisitedAt) return 0;
  const visitedAt = Date.parse(thread.lastVisitedAt);
  if (visitedAt >= Date.parse(thread.updatedAt)) return 0;
  const serverVisitedAt = thread.serverLastVisitedAt ? Date.parse(thread.serverLastVisitedAt) : NaN;
  return Number.isNaN(serverVisitedAt) || visitedAt <= serverVisitedAt ? count : 0;
}

/** Unread messages of the threads a folded shelf hides, so the fold still shows that news came in. */
export function foldedUnreadCount(
  threads: ReadonlyArray<Parameters<typeof sidebarUnreadCount>[0] & { readonly id: string }>,
  shown: ReadonlyArray<{ readonly id: string }>,
): number {
  const shownIds = new Set(shown.map((thread) => thread.id));
  let total = 0;
  for (const thread of threads) {
    if (!shownIds.has(thread.id)) total += sidebarUnreadCount(thread);
  }
  return total;
}
