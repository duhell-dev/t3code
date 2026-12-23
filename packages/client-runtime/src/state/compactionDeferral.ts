import type { ThreadCompactionDeferral } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

/**
 * How close to Claude Code's compaction point the next turn counts as likely to cross it. One
 * working turn with a few file reads and tool outputs adds roughly 20k to 50k tokens, so 50k
 * catches most turns that would compact without showing the notice for most of a conversation.
 * Small compaction points get a quarter of their size instead.
 */
const COMPACTION_DUE_MARGIN_TOKENS = 50_000;

export type CompactionDeferralNotice =
  | { readonly type: "due"; readonly threshold: number }
  | { readonly type: "deferred"; readonly compactedAnyway: boolean }
  | { readonly type: "grace"; readonly remainingMs: number };

export function compactionDueAt(threshold: number): number {
  return threshold - Math.min(COMPACTION_DUE_MARGIN_TOKENS, Math.round(threshold / 4));
}

/**
 * What the composer says about the thread's next automatic compaction, or null for nothing.
 * Only Claude Code lets T3 Code hold off its automatic compaction.
 */
export function deriveCompactionDeferralNotice(input: {
  readonly driver: ProviderDriverKind | null | undefined;
  readonly deferral: ThreadCompactionDeferral | null | undefined;
  readonly usedTokens: number | null | undefined;
  readonly autoCompactThreshold: number | null | undefined;
  /** When the latest finished compaction started, to tell one Claude Code ran despite a deferral. */
  readonly latestCompactionAtMs: number | null | undefined;
  readonly compacting: boolean;
  /** The server's clock, which set `compactAt`. */
  readonly nowMs: number;
}): CompactionDeferralNotice | null {
  if (input.driver !== "claudeAgent" || input.compacting) return null;
  const { deferral } = input;
  if (deferral != null) {
    if (deferral.compactAt != null) {
      return {
        type: "grace",
        remainingMs: Math.max(0, Date.parse(deferral.compactAt) - input.nowMs),
      };
    }
    return {
      type: "deferred",
      compactedAnyway:
        input.latestCompactionAtMs != null &&
        input.latestCompactionAtMs >= Date.parse(deferral.deferredAt),
    };
  }
  const threshold = input.autoCompactThreshold;
  if (threshold == null || threshold <= 0 || input.usedTokens == null) return null;
  return input.usedTokens >= compactionDueAt(threshold) ? { type: "due", threshold } : null;
}

/** Minutes and seconds left, such as `1:05`. */
export function formatCompactionCountdown(remainingMs: number): string {
  const seconds = Math.ceil(Math.max(0, remainingMs) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
