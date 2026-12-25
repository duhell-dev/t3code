import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";

import { setConversationFiltered, useConversationFiltered } from "../../conversationFilterStore";
import { useEnvironmentSupportsThreadHighlights } from "../../state/entities";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

/** Everything, or only what the reader wrote, the replies to it, and pictures. */
export function ConversationFilterToggle({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const supported = useEnvironmentSupportsThreadHighlights(threadRef.environmentId);
  const filtered = useConversationFiltered(threadRef);
  if (!supported) return null;
  return (
    <ToggleGroup
      aria-label={gt`Messages shown`}
      className="shrink-0 max-sm:hidden [-webkit-app-region:no-drag]"
      value={[filtered ? "mine" : "all"]}
      onValueChange={(value) => {
        const next = value[0];
        if (next === "all" || next === "mine") setConversationFiltered(threadRef, next === "mine");
      }}
    >
      <Toggle value="all">
        <T context="conversation filter: every message">All</T>
      </Toggle>
      <Toggle value="mine">
        <T context="conversation filter: the reader's messages with their replies, and replies with images">
          Mine and images
        </T>
      </Toggle>
    </ToggleGroup>
  );
}
