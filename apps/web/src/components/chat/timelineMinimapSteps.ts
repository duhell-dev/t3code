/** The reader's message before or after the one being read; any message where none is theirs. */
export function neighbouringMinimapItem(
  own: ReadonlyArray<boolean>,
  current: number | null,
  /** The current message has scrolled off the top, so the way back starts with itself. */
  currentAbove: boolean,
  direction: "previous" | "next",
): number | null {
  const anyOwn = own.includes(true);
  const step = direction === "previous" ? -1 : 1;
  const from = (current ?? -1) + (direction === "previous" && currentAbove ? 0 : step);
  for (let index = from; index >= 0 && index < own.length; index += step)
    if (own[index] || !anyOwn) return index;
  return null;
}
