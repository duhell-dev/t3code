import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHighlights,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ConversationHighlights,
  deriveConversationHighlights,
} from "@t3tools/client-runtime/state/conversation-highlights";
import { useEffect, useRef, useState } from "react";

import { useConversationFiltered } from "../../conversationFilterStore";
import {
  useEnvironmentSupportsThreadHighlights,
  useThreadHistory,
  useThreadOutline,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

export interface ConversationFilterView {
  /** Set while the thread shows only the reader's part. */
  readonly highlights: ConversationHighlights | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly retry: () => void;
  /** The reader's messages across the whole history; empty when all of it is loaded. */
  readonly ownMessages: OrchestrationV2ThreadHighlights["own"];
}

const NO_OWN_MESSAGES: OrchestrationV2ThreadHighlights["own"] = [];

export function useConversationHighlights(
  thread: ScopedThreadRef | null,
  loaded: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ConversationFilterView {
  const supported = useEnvironmentSupportsThreadHighlights(thread?.environmentId ?? null);
  const filtered = useConversationFiltered(thread) && supported;
  const history = useThreadHistory(thread);
  const partial = history.hasMoreHistory || (history.gaps?.length ?? 0) > 0;
  const queryView = (view: "own" | "rows") =>
    thread === null
      ? null
      : orchestrationEnvironment.threadHighlights({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId, view },
        });
  const answer = useEnvironmentQuery(filtered && loaded.length > 0 ? queryView("rows") : null);
  // Switching the filter on waits for the answer, so the rows around the reader change once.
  const threadKey = thread === null ? null : scopedThreadKey(thread);
  const [painted, setPainted] = useState({ threadKey, filtered });
  let shown = painted.threadKey === threadKey ? painted.filtered : filtered;
  if (!filtered || answer.data !== null || answer.error !== null) shown = filtered;
  if (painted.threadKey !== threadKey || painted.filtered !== shown) {
    setPainted({ threadKey, filtered: shown });
  }
  const own = useEnvironmentQuery(
    supported && !shown && partial && loaded.length > 0 ? queryView("own") : null,
  );
  const runs = useThreadOutline(shown ? thread : null)?.projection.runs;
  const highlights =
    shown && thread !== null
      ? deriveConversationHighlights({
          threadId: thread.threadId,
          loaded,
          runs: runs ?? [],
          server: answer.data,
          history,
        })
      : null;
  // The loaded rows carry an answer forward, except where the thread reconnected past it.
  const refreshedFor = useRef(0);
  const outdatedSince = highlights?.outdated === true ? answer.dataUpdatedAt : 0;
  const { refresh } = answer;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server again once the loaded window has moved past its answer
  useEffect(() => {
    if (outdatedSince === 0 || refreshedFor.current === outdatedSince) return;
    refreshedFor.current = outdatedSince;
    refresh();
  }, [outdatedSince, refresh]);
  return {
    highlights,
    loading: answer.isPending,
    error: answer.error,
    retry: refresh,
    ownMessages: own.data?.own ?? NO_OWN_MESSAGES,
  };
}
