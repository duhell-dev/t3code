import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import type { ClaudeHeaderReading } from "./claudeHeaderUsage.ts";
import * as ClaudeUsageAccounts from "./claudeUsageAccounts.ts";

const window = (id: string, usedPercent: number): ServerProviderUsageWindow => ({
  id,
  kind: id === "five_hour" ? "session" : "weekly",
  label: id,
  usedPercent,
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const readingNow = (windows: ReadonlyArray<ServerProviderUsageWindow>) =>
  Effect.map(nowIso, (checkedAt): ClaudeHeaderReading => ({ windows, checkedAt }));

describe("claudeUsageAccountKey", () => {
  it("names the account by its token, otherwise by its Claude home", () => {
    const home = ClaudeUsageAccounts.claudeUsageAccountKey({}, "/home/a/.claude");
    expect(home).toBe(ClaudeUsageAccounts.claudeUsageAccountKey({}, "/home/a/.claude"));
    expect(home).not.toBe(ClaudeUsageAccounts.claudeUsageAccountKey({}, "/home/b/.claude"));
    const token = (configDir: string) =>
      ClaudeUsageAccounts.claudeUsageAccountKey({ CLAUDE_CODE_OAUTH_TOKEN: " tok " }, configDir);
    expect(token("/home/a/.claude")).toBe(token("/home/b/.claude"));
    expect(
      ClaudeUsageAccounts.claudeUsageAccountKey(
        { CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key" },
        "/home/a/.claude",
      ),
    ).not.toBe(token("/home/a/.claude"));
  });
});

describe("withClaudeSettingsToken", () => {
  it("takes a setup token from the Claude home's settings, the instance environment wins", () => {
    const settings = JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: " from-settings " } });
    expect(ClaudeUsageAccounts.withClaudeSettingsToken({}, settings).CLAUDE_CODE_OAUTH_TOKEN).toBe(
      "from-settings",
    );
    expect(
      ClaudeUsageAccounts.withClaudeSettingsToken({ CLAUDE_CODE_OAUTH_TOKEN: "own" }, settings)
        .CLAUDE_CODE_OAUTH_TOKEN,
    ).toBe("own");
    const none = {};
    expect(ClaudeUsageAccounts.withClaudeSettingsToken(none, undefined)).toBe(none);
    expect(ClaudeUsageAccounts.withClaudeSettingsToken(none, "{broken")).toBe(none);
    expect(ClaudeUsageAccounts.withClaudeSettingsToken(none, JSON.stringify({ env: {} }))).toBe(
      none,
    );
  });
});

describe("ClaudeUsageAccounts", () => {
  it.effect("shares one usage throttle per account", () =>
    Effect.gen(function* () {
      const accounts = yield* ClaudeUsageAccounts.make;
      const first = yield* accounts.usageReads("a");
      expect(yield* accounts.usageReads("a")).toBe(first);
      expect(yield* accounts.usageReads("b")).not.toBe(first);
    }),
  );

  it.effect("reads headers at most once per interval for all instances of an account", () =>
    Effect.gen(function* () {
      const accounts = yield* ClaudeUsageAccounts.make;
      const reads = yield* Ref.make(0);
      const percent = yield* Ref.make(40);
      const read = Effect.gen(function* () {
        yield* Ref.update(reads, (count) => count + 1);
        return yield* readingNow([window("seven_day", yield* Ref.get(percent))]);
      });

      const results = yield* Effect.all(
        [accounts.headerReading("a", read), accounts.headerReading("a", read)],
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result?.windows[0]?.usedPercent)).toEqual([40, 40]);
      expect(yield* Ref.get(reads)).toBe(1);

      yield* Ref.set(percent, 55);
      yield* TestClock.adjust("14 minutes");
      expect((yield* accounts.headerReading("a", read))?.windows[0]?.usedPercent).toBe(40);
      expect(yield* Ref.get(reads)).toBe(1);

      yield* TestClock.adjust("1 minute");
      expect((yield* accounts.headerReading("a", read))?.windows[0]?.usedPercent).toBe(55);
      expect(yield* Ref.get(reads)).toBe(2);
    }),
  );

  it.effect("keeps the last reading after a failed read and waits out the interval", () =>
    Effect.gen(function* () {
      const accounts = yield* ClaudeUsageAccounts.make;
      yield* accounts.recordHeaders("a", yield* readingNow([window("seven_day", 30)]));
      yield* TestClock.adjust("20 minutes");
      const reads = yield* Ref.make(0);
      const failing = Ref.update(reads, (count) => count + 1).pipe(Effect.as(undefined));
      const kept = yield* accounts.headerReading("a", failing);
      expect(kept?.windows[0]?.usedPercent).toBe(30);
      expect(kept?.checkedAt).toBe("1970-01-01T00:00:00.000Z");
      yield* accounts.headerReading("a", failing);
      expect(yield* Ref.get(reads)).toBe(1);
      // Without a way to read, the last reading is all there is.
      expect((yield* accounts.headerReading("a", undefined))?.windows).toHaveLength(1);
      expect(yield* accounts.headerReading("b", undefined)).toBeUndefined();
    }),
  );

  it.effect("forgets the previous login's limits when a Claude home signs in to another", () =>
    Effect.gen(function* () {
      const accounts = yield* ClaudeUsageAccounts.make;
      yield* accounts.signedInAs("home", "first@example.com");
      yield* accounts.recordHeaders("home", yield* readingNow([window("five_hour", 100)]));
      yield* accounts.signedInAs("home", " First@example.com");
      yield* accounts.signedInAs("home", undefined);
      expect((yield* accounts.headerReading("home", undefined))?.windows).toHaveLength(1);
      yield* accounts.signedInAs("home", "second@example.com");
      expect(yield* accounts.headerReading("home", undefined)).toBeUndefined();
    }),
  );

  it.effect("a turn's reading skips the read until its oldest window ages", () =>
    Effect.gen(function* () {
      const accounts = yield* ClaudeUsageAccounts.make;
      const reads = yield* Ref.make(0);
      const read = Ref.update(reads, (count) => count + 1).pipe(
        Effect.andThen(readingNow([window("seven_day", 70)])),
      );
      yield* accounts.recordHeaders(
        "a",
        yield* readingNow([window("five_hour", 10), window("seven_day", 20)]),
      );
      yield* TestClock.adjust("10 minutes");
      // A turn reports only the session window; the weekly one keeps its age.
      yield* accounts.recordHeaders("a", yield* readingNow([window("five_hour", 12)]));
      const merged = yield* accounts.headerReading("a", read);
      expect(merged?.windows.map((entry) => [entry.id, entry.usedPercent])).toEqual([
        ["five_hour", 12],
        ["seven_day", 20],
      ]);
      expect(merged?.checkedAt).toBe("1970-01-01T00:00:00.000Z");
      expect(yield* Ref.get(reads)).toBe(0);

      yield* TestClock.adjust("5 minutes");
      // A full read replaces every window.
      const replaced = yield* accounts.headerReading("a", read);
      expect(replaced?.windows.map((entry) => [entry.id, entry.usedPercent])).toEqual([
        ["seven_day", 70],
      ]);
      expect(yield* Ref.get(reads)).toBe(1);
    }),
  );

  it.effect("keeps the organization of the last read that named it", () =>
    Effect.gen(function* () {
      const accounts = yield* ClaudeUsageAccounts.make;
      const read = Effect.map(readingNow([window("seven_day", 30)]), (reading) => ({
        ...reading,
        organizationId: "org-a",
      }));
      expect((yield* accounts.headerReading("a", read))?.organizationId).toBe("org-a");
      // A turn's event names no organization and leaves it.
      yield* accounts.recordHeaders("a", yield* readingNow([window("five_hour", 5)]));
      expect((yield* accounts.headerReading("a", undefined))?.organizationId).toBe("org-a");
      expect((yield* accounts.headerReading("b", undefined))?.organizationId).toBeUndefined();
    }),
  );

  it.effect("ignores late events and windows the usage read would name", () =>
    Effect.gen(function* () {
      const accounts = yield* ClaudeUsageAccounts.make;
      yield* TestClock.adjust("1 minute");
      yield* accounts.recordHeaders("a", yield* readingNow([window("seven_day", 50)]));
      yield* accounts.recordHeaders("a", {
        windows: [window("seven_day", 10), window("seven_day_fable", 90)],
        checkedAt: "1970-01-01T00:00:00.000Z",
      });
      const current = yield* accounts.headerReading("a", undefined);
      expect(current?.windows).toEqual([window("seven_day", 50)]);
    }),
  );
});
