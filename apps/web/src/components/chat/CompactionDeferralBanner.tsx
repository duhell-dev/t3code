import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import {
  formatCompactionCountdown,
  type CompactionDeferralNotice,
} from "@t3tools/client-runtime/state/compaction-deferral";
import { mSource, msg, useGT, useMessages } from "gt-react";
import { ArchiveRestoreIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Only the countdown re-renders each second, not the chat around it. */
function GraceCountdown({
  environmentId,
  compactAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly compactAtMs: number;
}) {
  const gt = useGT();
  const now = useSyncExternalStore(
    secondTick.subscribe,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const time = formatCompactionCountdown(compactAtMs - toServerClock(environmentId, now));
  return <>{gt`Compacts in ${{ time }}`}</>;
}

function DeferralAction({
  deferred,
  label,
  onChange,
}: {
  readonly deferred: boolean;
  readonly label: string;
  readonly onChange: (deferred: boolean) => Promise<void>;
}) {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const change = async () => {
    setPending(true);
    try {
      await onChange(deferred);
    } catch {
      toastManager.add({
        type: "error",
        title: m(msg("Could not change the compaction")),
        description: m(msg("Try again in a moment.")),
      });
    }
    setPending(false);
  };
  return (
    <span className="flex items-center px-1">
      <InlineButton touchTarget="padded" disabled={pending} onClick={() => void change()}>
        {label}
      </InlineButton>
    </span>
  );
}

/** The composer notice for a coming, deferred or waiting automatic compaction. */
export function compactionDeferralBannerItem(
  input: {
    readonly notice: CompactionDeferralNotice;
    readonly environmentId: EnvironmentId;
    readonly compactAt: string | null;
    readonly locale: string;
    readonly onChange: (deferred: boolean) => Promise<void>;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { notice, onChange } = input;
  const base = {
    id: "compaction-deferral",
    variant: "info",
    icon: <ArchiveRestoreIcon />,
  } as const;
  switch (notice.type) {
    case "due":
      return {
        ...base,
        title: resolve(msg("Compaction is coming up")),
        description: resolve(
          msg`Claude Code compacts the context at about ${{ tokens: notice.threshold.toLocaleString(input.locale) }} tokens. Defer it to finish this work first.`,
        ),
        actions: (
          <DeferralAction
            deferred
            label={resolve(msg({ context: "postpone automatic compaction" })`Defer`)}
            onChange={onChange}
          />
        ),
      };
    case "deferred":
      return {
        ...base,
        title: resolve(msg("Deferred until after the next reply")),
        description: notice.compactedAnyway
          ? resolve(msg("The context window was full, so Claude Code compacted anyway."))
          : resolve(msg("Claude Code compacts once that reply is done.")),
        actions: (
          <DeferralAction
            deferred={false}
            label={resolve(msg({ context: "undo deferring compaction" })`Undo`)}
            onChange={onChange}
          />
        ),
      };
    case "grace":
      return {
        ...base,
        title:
          input.compactAt === null ? (
            resolve(msg("Compacting shortly"))
          ) : (
            <GraceCountdown
              environmentId={input.environmentId}
              compactAtMs={Date.parse(input.compactAt)}
            />
          ),
        description: resolve(
          msg(
            "T3 Code compacts while the cache is still warm. A message you send now compacts first.",
          ),
        ),
        actions: (
          <DeferralAction deferred label={resolve(msg("Defer again"))} onChange={onChange} />
        ),
      };
  }
}
