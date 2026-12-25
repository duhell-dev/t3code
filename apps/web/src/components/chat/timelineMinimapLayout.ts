/** One strip on the rail. It stands for the items `start` to `end`. */
export interface TimelineMinimapMark {
  readonly start: number;
  readonly end: number;
  readonly own: boolean;
}

// Strips are 2px tall; centers 4px apart or closer merge into one bar once layout
// rounds their positions.
const MIN_MARK_SPACING = 5;
// How far off a strip of the reader's own a pointer may be and still mean it.
const OWN_REACH = 5;

function marksPerItem(own: ReadonlyArray<boolean>): TimelineMinimapMark[] {
  return own.map((isOwn, index) => ({ start: index, end: index, own: isOwn }));
}

/** More of the reader's messages than fit: the ones around `focus`, each on its own strip. */
function ownWindow(
  ownIndexes: ReadonlyArray<number>,
  itemCount: number,
  capacity: number,
  focus: number,
): TimelineMinimapMark[] {
  const at = ownIndexes.findLastIndex((index) => index <= focus);
  const from = Math.max(
    0,
    Math.min(ownIndexes.length - capacity, Math.max(0, at) - Math.floor(capacity / 2)),
  );
  return ownIndexes.slice(from, from + capacity).map((index, offset) => ({
    start: index,
    end: (ownIndexes[from + offset + 1] ?? itemCount) - 1,
    own: true,
  }));
}

/**
 * Strips for a rail of this height. Each message of the reader's keeps a strip of its own;
 * what others sent shares the rest, neighbours together, in proportion to how many there are.
 */
export function layoutTimelineMinimap(
  own: ReadonlyArray<boolean>,
  railHeight: number,
  focus: number,
): TimelineMinimapMark[] {
  const capacity = Math.max(2, Math.floor(railHeight / MIN_MARK_SPACING) + 1);
  if (railHeight <= 0 || own.length <= capacity) return marksPerItem(own);
  const ownIndexes = own.flatMap((isOwn, index) => (isOwn ? [index] : []));
  if (ownIndexes.length >= capacity)
    return ownWindow(ownIndexes, own.length, capacity, Math.max(0, focus));

  const runs: Array<{ start: number; count: number; strips: number }> = [];
  own.forEach((isOwn, index) => {
    if (isOwn) return;
    const last = runs.at(-1);
    if (last && last.start + last.count === index) last.count += 1;
    else runs.push({ start: index, count: 1, strips: 0 });
  });
  let free = capacity - ownIndexes.length;
  const others = own.length - ownIndexes.length;
  const share = free / others;
  const longestFirst = runs.toSorted((left, right) => right.count - left.count);
  for (const run of longestFirst) {
    run.strips = Math.min(free, run.count, Math.max(1, Math.floor(run.count * share)));
    free -= run.strips;
  }
  const marks: TimelineMinimapMark[] = [];
  let nextRun = 0;
  for (let index = 0; index < own.length;) {
    const run = runs[nextRun];
    if (run?.start !== index) {
      marks.push({ start: index, end: index, own: true });
      index += 1;
      continue;
    }
    nextRun += 1;
    index += run.count;
    const previous = marks.at(-1);
    // No strip left for it: it stays reachable from the one above.
    if (run.strips === 0 && previous) {
      marks[marks.length - 1] = { ...previous, end: index - 1 };
      continue;
    }
    const strips = Math.max(1, run.strips);
    for (let strip = 0; strip < strips; strip += 1) {
      marks.push({
        start: run.start + Math.floor((strip * run.count) / strips),
        end: run.start + Math.floor(((strip + 1) * run.count) / strips) - 1,
        own: false,
      });
    }
  }
  return marks;
}

/** The strip that shows an item, or the nearest one when the rail shows only part of them. */
export function timelineMinimapMarkAt(
  marks: ReadonlyArray<TimelineMinimapMark>,
  item: number,
): number {
  return Math.max(
    0,
    marks.findLastIndex((mark) => mark.start <= item),
  );
}

/** The item a pointer at this height means. Near one of the reader's strips it means that one. */
export function timelineMinimapItemAt(
  marks: ReadonlyArray<TimelineMinimapMark>,
  offset: number,
  railHeight: number,
): number | null {
  if (marks.length === 0 || railHeight <= 0) return null;
  const spacing = marks.length === 1 ? railHeight : railHeight / (marks.length - 1);
  const position = Math.max(0, Math.min(marks.length - 1, offset / spacing));
  const nearest = Math.round(position);
  const reachable = [nearest, nearest - 1, nearest + 1]
    .filter(
      (index) => marks[index]?.own === true && Math.abs(index - position) * spacing <= OWN_REACH,
    )
    .sort((left, right) => Math.abs(left - position) - Math.abs(right - position))[0];
  const mark = marks[reachable ?? nearest]!;
  if (mark.own) return mark.start;
  const count = mark.end - mark.start + 1;
  const within = Math.floor((position - nearest + 0.5) * count);
  return mark.start + Math.max(0, Math.min(count - 1, within));
}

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
