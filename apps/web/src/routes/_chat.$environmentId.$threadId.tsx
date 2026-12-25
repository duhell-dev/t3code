import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute, redirect } from "@tanstack/react-router";

import { resolveThreadRouteRef } from "../threadRoutes";

// _chat owns ChatView; omitting component avoids fetching an empty code-split chunk on entry.
export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  // `?message=<id>` opens the thread at that message. The jump happens once, so the address
  // drops it: coming back to the thread, or reloading it later, is a plain open.
  validateSearch: (search: Record<string, unknown>): { readonly message?: string } =>
    typeof search.message === "string" || typeof search.message === "number"
      ? { ...search, message: String(search.message) }
      : search,
  beforeLoad: ({ params, search, preload }) => {
    if (search.message === undefined || preload) return;
    const { message, ...rest } = search;
    const thread = resolveThreadRouteRef(params);
    if (thread && message) requestThreadMessageJump(scopedThreadKey(thread), message as MessageId);
    throw redirect({
      to: "/$environmentId/$threadId",
      params,
      search: rest,
      replace: true,
    });
  },
});
