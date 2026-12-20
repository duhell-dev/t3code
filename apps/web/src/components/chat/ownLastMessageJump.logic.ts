import { lastUserMessageRowIndex } from "./useTimelinePositionRestore";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

interface VerticalSpan {
  readonly top: number;
  readonly bottom: number;
}

// Subpixel layout can leave a row a fraction outside a viewport it fills.
const VISIBLE_TOLERANCE_PX = 1;

/** The row of the last message the reader typed, skipping what agents, tasks and guests posted. */
export function ownLastMessageRow(
  rows: ReadonlyArray<MessagesTimelineRow>,
): { readonly index: number; readonly rowId: string } | null {
  const index = lastUserMessageRowIndex(rows);
  const row = rows[index];
  return row ? { index, rowId: row.id } : null;
}

/**
 * Whether the jump to the reader's last message has somewhere to go: a typed message exists and
 * is not already fully inside the visible part of the timeline. `message` is null when the list
 * has not mounted the row, which means it is out of view.
 */
export function shouldOfferOwnLastMessageJump(input: {
  readonly hasOwnMessage: boolean;
  readonly message: VerticalSpan | null;
  readonly visible: VerticalSpan;
}): boolean {
  if (!input.hasOwnMessage) return false;
  if (input.message === null) return true;
  return (
    input.message.top < input.visible.top - VISIBLE_TOLERANCE_PX ||
    input.message.bottom > input.visible.bottom + VISIBLE_TOLERANCE_PX
  );
}
