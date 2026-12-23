import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  compactionDueAt,
  deriveCompactionDeferralNotice,
  formatCompactionCountdown,
} from "./compactionDeferral.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const claude = ProviderDriverKind.make("claudeAgent");
const base = {
  driver: claude,
  deferral: null,
  usedTokens: 360_000,
  autoCompactThreshold: 400_000,
  latestCompactionAtMs: null,
  compacting: false,
  nowMs: NOW_MS,
};

describe("deriveCompactionDeferralNotice", () => {
  it("offers deferring within one working turn of the compaction point", () => {
    expect(compactionDueAt(400_000)).toBe(350_000);
    // Small compaction points keep three quarters of their size before the notice.
    expect(compactionDueAt(100_000)).toBe(75_000);
    expect(deriveCompactionDeferralNotice(base)).toEqual({ type: "due", threshold: 400_000 });
    expect(deriveCompactionDeferralNotice({ ...base, usedTokens: 349_999 })).toBeNull();
    expect(deriveCompactionDeferralNotice({ ...base, usedTokens: 420_000 })?.type).toBe("due");
    expect(deriveCompactionDeferralNotice({ ...base, autoCompactThreshold: null })).toBeNull();
  });

  it("shows nothing for other providers or while compacting", () => {
    expect(
      deriveCompactionDeferralNotice({ ...base, driver: ProviderDriverKind.make("codex") }),
    ).toBeNull();
    expect(deriveCompactionDeferralNotice({ ...base, compacting: true })).toBeNull();
  });

  it("says when Claude Code compacted despite the deferral", () => {
    const deferral = { deferredAt: "2026-10-19T12:00:00.000Z", compactAt: null };
    expect(deriveCompactionDeferralNotice({ ...base, deferral, usedTokens: 10 })).toEqual({
      type: "deferred",
      compactedAnyway: false,
    });
    expect(
      deriveCompactionDeferralNotice({ ...base, deferral, latestCompactionAtMs: NOW_MS - 1 }),
    ).toEqual({ type: "deferred", compactedAnyway: false });
    expect(
      deriveCompactionDeferralNotice({ ...base, deferral, latestCompactionAtMs: NOW_MS + 5_000 }),
    ).toEqual({ type: "deferred", compactedAnyway: true });
  });

  it("counts down the grace period", () => {
    const deferral = {
      deferredAt: "2026-10-19T11:59:00.000Z",
      compactAt: "2026-10-19T12:01:35.000Z",
    };
    expect(deriveCompactionDeferralNotice({ ...base, deferral })).toEqual({
      type: "grace",
      remainingMs: 95_000,
    });
    expect(formatCompactionCountdown(95_000)).toBe("1:35");
    expect(formatCompactionCountdown(120_000)).toBe("2:00");
    expect(formatCompactionCountdown(400)).toBe("0:01");
    expect(formatCompactionCountdown(-5)).toBe("0:00");
  });
});
