import { toServerClock } from "@t3tools/client-runtime/clock";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { deriveCompactionDeferralNotice } from "@t3tools/client-runtime/state/compaction-deferral";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadCompactionDeferral } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { useLocale, useMessages } from "gt-react";

import { useNowAfter } from "../../hooks/useDeadline";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { compactionDeferralBannerItem } from "./CompactionDeferralBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const NO_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];

/** The composer's notice about the thread's next automatic compaction, if there is one. */
export function useCompactionDeferralBannerItems(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly enabled: boolean;
  readonly driver: ProviderDriverKind | undefined;
  readonly deferral: ThreadCompactionDeferral | null;
  readonly contextWindow:
    | {
        readonly usedTokens?: number | null | undefined;
        readonly autoCompactThreshold?: number | null | undefined;
      }
    | null
    | undefined;
  readonly compactionRows: ReadonlyArray<Pick<ThreadStructureVisibleTurnItem, "item">>;
  readonly compacting: boolean;
}): ReadonlyArray<ComposerBannerStackItem> {
  const { environmentId, threadId, deferral } = input;
  const messages = useMessages();
  const locale = useLocale();
  const setCompactionDeferral = useOrchestrationCommand(threadEnvironment.setCompactionDeferral, {
    reportFailure: false,
  });
  const nowMs = useNowAfter(deferral?.compactAt ? Date.parse(deferral.compactAt) : null);
  if (!input.enabled || threadId === null) return NO_ITEMS;
  const notice = deriveCompactionDeferralNotice({
    driver: input.driver,
    deferral,
    usedTokens: input.contextWindow?.usedTokens,
    autoCompactThreshold: input.contextWindow?.autoCompactThreshold,
    latestCompactionAtMs: input.compactionRows.reduce<number | null>(
      (latest, { item }) =>
        item.type === "compaction" && item.status === "completed" && item.startedAt !== null
          ? Math.max(latest ?? 0, DateTime.toEpochMillis(item.startedAt))
          : latest,
      null,
    ),
    compacting: input.compacting,
    nowMs: toServerClock(environmentId, nowMs),
  });
  if (notice === null) return NO_ITEMS;
  return [
    compactionDeferralBannerItem(
      {
        notice,
        environmentId,
        compactAt: deferral?.compactAt ?? null,
        locale,
        onChange: async (deferred) => {
          const result = await setCompactionDeferral({
            environmentId,
            input: { threadId, deferred },
          });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        },
      },
      messages,
    ),
  ];
}
