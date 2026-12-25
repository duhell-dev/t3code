/**
 * Claude instances signed in to one account share its limit reads. Anthropic answers 429 when one
 * account's usage is asked for too often, and every instance, client and failed turn asks.
 */
import {
  makeUsageReadThrottle,
  type UsageReadThrottle,
} from "@t3tools/provider-core/server/usageReadThrottle";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import type { ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";
import type { ClaudeHeaderReading } from "./claudeHeaderUsage.ts";

/** A header reading younger than this is fresh; older ones are read again at most this often. */
const CLAUDE_HEADER_READ_INTERVAL = Duration.minutes(15);

/** A usage answer with the account it belongs to; an unread rate limit (e.g. a 429) is none. */
export interface ClaudeUsageReading {
  readonly usage: NonNullable<ClaudeCapabilitiesProbe["usage"]>;
  readonly usageCheckedAt: string | undefined;
  readonly email: string | undefined;
  readonly workspaceId: string | undefined;
}

const PLAN_WINDOW_IDS: ReadonlySet<string> = new Set(["five_hour", "seven_day"]);

interface StoredWindow {
  readonly window: ServerProviderUsageWindow;
  readonly checkedAt: string;
}

interface AccountState {
  readonly usageReads: UsageReadThrottle<ClaudeUsageReading>;
  readonly headerWindows: Ref.Ref<ReadonlyMap<string, StoredWindow>>;
  /** The token's organization from the last limits read that named it; a turn never does. */
  readonly organizationId: Ref.Ref<string | undefined>;
  readonly headerReadLock: Semaphore.Semaphore;
  readonly lastHeaderReadAt: Ref.Ref<number | undefined>;
  /** The e-mail last seen signed in under this key; a Claude home can change its login. */
  readonly email: Ref.Ref<string | undefined>;
}

/**
 * The account behind an instance: its token when one is set (it wins over a saved login),
 * otherwise its Claude home. The key stays in memory and is never logged.
 */
export function claudeUsageAccountKey(
  environment: Readonly<Record<string, string | undefined>>,
  configDir: string,
): string {
  const apiKey = environment.ANTHROPIC_API_KEY?.trim();
  const token = environment.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  const baseUrl = environment.ANTHROPIC_BASE_URL?.trim();
  return [
    apiKey ? `key:${apiKey}` : undefined,
    token ? `token:${token}` : `home:${configDir}`,
    baseUrl ? `endpoint:${baseUrl}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join("\0");
}

/**
 * Claude Code applies the `env` block of `<Claude home>/settings.json` to itself, so a setup token
 * kept there signs the instance in although the instance environment has none. The usage read
 * needs that token too; the instance environment still wins.
 */
export function withClaudeSettingsToken(
  environment: Readonly<Record<string, string | undefined>>,
  settingsText: string | undefined,
): Readonly<Record<string, string | undefined>> {
  if (environment.CLAUDE_CODE_OAUTH_TOKEN?.trim() || settingsText === undefined) return environment;
  let token: unknown;
  try {
    const settings: unknown = JSON.parse(settingsText);
    const env =
      typeof settings === "object" && settings !== null
        ? (settings as { readonly env?: unknown }).env
        : undefined;
    token =
      typeof env === "object" && env !== null
        ? (env as { readonly CLAUDE_CODE_OAUTH_TOKEN?: unknown }).CLAUDE_CODE_OAUTH_TOKEN
        : undefined;
  } catch {
    return environment;
  }
  return typeof token === "string" && token.trim()
    ? { ...environment, CLAUDE_CODE_OAUTH_TOKEN: token.trim() }
    : environment;
}

/** The oldest window dates the reading, so a stream that updates one window keeps others aging. */
function headerReadingOf(
  windows: ReadonlyMap<string, StoredWindow>,
  organizationId: string | undefined,
): ClaudeHeaderReading | undefined {
  const stored = [...windows.values()];
  if (stored.length === 0) return undefined;
  const oldest = stored.reduce((left, right) =>
    Date.parse(right.checkedAt) < Date.parse(left.checkedAt) ? right : left,
  );
  return {
    windows: stored.map((entry) => entry.window),
    checkedAt: oldest.checkedAt,
    ...(organizationId ? { organizationId } : {}),
  };
}

const readingOf = (state: AccountState) =>
  Effect.all([Ref.get(state.headerWindows), Ref.get(state.organizationId)]).pipe(
    Effect.map(([windows, organizationId]) => headerReadingOf(windows, organizationId)),
  );

export class ClaudeUsageAccounts extends Context.Service<
  ClaudeUsageAccounts,
  {
    /**
     * Notes who a probe found signed in. Another login in the same Claude home starts without
     * the limits the previous one's turns reported.
     */
    readonly signedInAs: (accountKey: string, email: string | undefined) => Effect.Effect<void>;
    /** One `get_usage` throttle per account, shared by every instance signed in to it. */
    readonly usageReads: (
      accountKey: string,
    ) => Effect.Effect<UsageReadThrottle<ClaudeUsageReading>>;
    /**
     * Records limits from rate-limit headers. A complete reading (a limits read) replaces the
     * account's windows; a turn's event updates only the windows it names.
     */
    readonly recordHeaders: (
      accountKey: string,
      reading: ClaudeHeaderReading,
      options?: { readonly complete?: boolean },
    ) => Effect.Effect<void>;
    /**
     * The account's latest header reading. When it is not fresh and `read` is given, reads again,
     * at most once per interval for the account; a failed read leaves the last reading.
     */
    readonly headerReading: <R = never>(
      accountKey: string,
      read: Effect.Effect<ClaudeHeaderReading | undefined, never, R> | undefined,
    ) => Effect.Effect<ClaudeHeaderReading | undefined, never, R>;
  }
>()("t3/provider/claudeUsageAccounts") {}

/** @public */
export const make = Effect.gen(function* () {
  const statesRef = yield* Ref.make<ReadonlyMap<string, AccountState>>(new Map());
  const intervalMs = Duration.toMillis(CLAUDE_HEADER_READ_INTERVAL);

  // Create account state atomically so concurrent first reads cannot use separate throttles.
  const stateFor = Effect.fn("ClaudeUsageAccounts.stateFor")(function* (accountKey: string) {
    const existing = (yield* Ref.get(statesRef)).get(accountKey);
    if (existing) return existing;
    const candidate: AccountState = {
      usageReads: yield* makeUsageReadThrottle<ClaudeUsageReading>(),
      headerWindows: yield* Ref.make<ReadonlyMap<string, StoredWindow>>(new Map()),
      organizationId: yield* Ref.make<string | undefined>(undefined),
      headerReadLock: yield* Semaphore.make(1),
      lastHeaderReadAt: yield* Ref.make<number | undefined>(undefined),
      email: yield* Ref.make<string | undefined>(undefined),
    };
    return yield* Ref.modify(statesRef, (states) => {
      const current = states.get(accountKey);
      if (current) return [current, states] as const;
      const next = new Map(states);
      next.set(accountKey, candidate);
      return [candidate, next] as const;
    });
  });

  const signedInAs: ClaudeUsageAccounts["Service"]["signedInAs"] = Effect.fn(
    "ClaudeUsageAccounts.signedInAs",
  )(function* (accountKey, email) {
    const next = email?.trim().toLowerCase();
    if (!next) return;
    const state = yield* stateFor(accountKey);
    const previous = yield* Ref.getAndSet(state.email, next);
    if (previous === undefined || previous === next) return;
    yield* Ref.set(state.headerWindows, new Map());
    yield* Ref.set(state.organizationId, undefined);
    yield* Ref.set(state.lastHeaderReadAt, undefined);
  });

  const recordHeaders: ClaudeUsageAccounts["Service"]["recordHeaders"] = Effect.fn(
    "ClaudeUsageAccounts.recordHeaders",
  )(function* (accountKey, reading, options) {
    // Only the plan windows; a model-scoped one is named by the usage read, which never comes.
    const windows = reading.windows.filter((window) => PLAN_WINDOW_IDS.has(window.id));
    if (windows.length === 0) return;
    const state = yield* stateFor(accountKey);
    if (reading.organizationId) yield* Ref.set(state.organizationId, reading.organizationId);
    yield* Ref.update(state.headerWindows, (current) => {
      const next = new Map(options?.complete ? [] : current);
      for (const window of windows) {
        const existing = next.get(window.id);
        // A late event must not overwrite a newer reading of the same window.
        if (existing && Date.parse(existing.checkedAt) > Date.parse(reading.checkedAt)) continue;
        next.set(window.id, {
          window:
            window.resetsAt === undefined && existing?.window.resetsAt !== undefined
              ? { ...window, resetsAt: existing.window.resetsAt }
              : window,
          checkedAt: reading.checkedAt,
        });
      }
      return next;
    });
  });

  const isFresh = (reading: ClaudeHeaderReading | undefined, now: number) =>
    reading !== undefined && now - Date.parse(reading.checkedAt) < intervalMs;

  const headerReading: ClaudeUsageAccounts["Service"]["headerReading"] = Effect.fn(
    "ClaudeUsageAccounts.headerReading",
  )(function* <R = never>(
    accountKey: string,
    read: Effect.Effect<ClaudeHeaderReading | undefined, never, R> | undefined,
  ): Effect.fn.Return<ClaudeHeaderReading | undefined, never, R> {
    const state = yield* stateFor(accountKey);
    const current = yield* readingOf(state);
    if (read === undefined || isFresh(current, yield* Clock.currentTimeMillis)) return current;
    return yield* state.headerReadLock.withPermits(1)(
      Effect.gen(function* () {
        // Another instance may have read while this one waited.
        const now = yield* Clock.currentTimeMillis;
        const latest = yield* readingOf(state);
        const lastReadAt = yield* Ref.get(state.lastHeaderReadAt);
        if (isFresh(latest, now) || (lastReadAt !== undefined && now - lastReadAt < intervalMs)) {
          return latest;
        }
        yield* Ref.set(state.lastHeaderReadAt, now);
        const fresh = yield* read;
        if (fresh !== undefined) yield* recordHeaders(accountKey, fresh, { complete: true });
        return yield* readingOf(state);
      }),
    );
  });

  return {
    usageReads: (accountKey) => stateFor(accountKey).pipe(Effect.map((state) => state.usageReads)),
    signedInAs,
    recordHeaders,
    headerReading,
  } satisfies ClaudeUsageAccounts["Service"];
});

export const layer = Layer.effect(ClaudeUsageAccounts, make);
