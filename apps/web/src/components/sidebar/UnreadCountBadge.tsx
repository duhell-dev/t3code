import { part, plural, useGT } from "gt-react";

import { Badge } from "../ui/badge";

/** The solid red count of new messages on a thread row or a folded shelf; nothing for none. */
export function UnreadCountBadge({ count }: { readonly count: number }) {
  const gt = useGT();
  if (count <= 0) return null;
  return (
    <Badge
      variant="count"
      size="sm"
      data-unread-count=""
      aria-label={gt`${plural(
        { count },
        {
          one: part`${{ count }} new message`,
          other: part`${{ count }} new messages`,
        },
      )}`}
    >
      {count > 99 ? "99+" : count}
    </Badge>
  );
}
