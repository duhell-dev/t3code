import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  finishThreadMessageJump,
  pendingThreadMessageJumpRequest,
  subscribeThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { useEffect, useState, useSyncExternalStore } from "react";

import type { AssistantCitationRequest } from "./AssistantCitationSource";

/** The jump to a message a link or the rail asked this thread for, for as long as it is shown. */
export function useThreadMessageJumpRequest(
  thread: ScopedThreadRef | null,
): AssistantCitationRequest | null {
  const threadKey = thread === null ? null : scopedThreadKey(thread);
  const pending = useSyncExternalStore(subscribeThreadMessageJump, () =>
    threadKey === null ? null : pendingThreadMessageJumpRequest(threadKey),
  );
  const [taken, setTaken] = useState(pending);
  let jump = taken;
  if (pending !== null && pending !== taken) {
    jump = pending;
    setTaken(pending);
  } else if (taken !== null && taken.threadKey !== threadKey) {
    // Coming back to the thread later is a plain open.
    jump = null;
    setTaken(null);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the request out of the module store, or reopening the thread would jump again
  useEffect(() => {
    if (pending !== null) finishThreadMessageJump(pending.threadKey);
  }, [pending]);
  if (thread === null || jump === null) return null;
  return {
    key: `message-jump:${jump.at}:${jump.messageId}`,
    wholeMessage: true,
    citation: {
      version: 1,
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      messageId: jump.messageId,
      text: "",
      start: 0,
      end: 0,
      prefix: "",
      suffix: "",
    },
  };
}
