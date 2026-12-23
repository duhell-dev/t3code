/**
 * Plan limits from the rate-limit headers on Claude's API answers. A `claude setup-token` token
 * lacks the profile scope `get_usage` needs, but every Messages answer carries these headers.
 */
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";
import type { ClaudeModelCatalog } from "./ClaudeModelCatalog.ts";
import { makeClaudeUsageWindow } from "./claudeUsageLimits.ts";

const API_BASE = "https://api.anthropic.com";
const HEADER_PREFIX = "anthropic-ratelimit-unified-";
const CLAUDE_CODE_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

/** Header abbreviation for each window `get_usage` names. */
const HEADER_WINDOWS = { five_hour: "5h", seven_day: "7d" } as const;

export interface ClaudeHeaderReading {
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly checkedAt: string;
  /** The organization the token belongs to, from `anthropic-organization-id`. Never logged. */
  readonly organizationId?: string | undefined;
}

const ORGANIZATION_HEADER = "anthropic-organization-id";

/**
 * How a setup-token instance names its subscription: the organization from the limits read. The
 * token itself has no profile scope, so this is the only stable identity it reports, and it lets
 * every instance and environment on the same subscription share one limits row.
 */
export function claudeSetupTokenIdentity(organizationId: string | undefined) {
  const id = organizationId?.trim();
  return id ? { workspaceId: id, credentialFingerprint: `organization:${id}` } : undefined;
}

const headerNumber = (headers: Readonly<Record<string, string | undefined>>, name: string) => {
  const raw = headers[`${HEADER_PREFIX}${name}`]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

/** Header utilization is 0-1 and resets are epoch seconds; absent windows are left out. */
export function claudeRateLimitHeadersToWindows(
  headers: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<ServerProviderUsageWindow> {
  const windows: ServerProviderUsageWindow[] = [];
  for (const [id, abbreviation] of Object.entries(HEADER_WINDOWS)) {
    const utilization = headerNumber(headers, `${abbreviation}-utilization`);
    if (utilization === undefined || utilization < 0) continue;
    const reset = headerNumber(headers, `${abbreviation}-reset`);
    const resetsAt =
      reset !== undefined && reset > 0
        ? Option.map(DateTime.make(reset * 1000), DateTime.formatIso).pipe(Option.getOrUndefined)
        : undefined;
    windows.push(makeClaudeUsageWindow(id, utilization * 100, resetsAt));
  }
  return windows;
}

/** A header reading in `get_usage`'s shape, so it takes the same path as a usage read. */
export function claudeHeaderReadingToUsage(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): NonNullable<ClaudeCapabilitiesProbe["usage"]> {
  const rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]> = {};
  for (const window of windows) {
    if (window.id !== "five_hour" && window.id !== "seven_day") continue;
    rateLimits[window.id] = { utilization: window.usedPercent, resets_at: window.resetsAt ?? null };
  }
  return { rate_limits_available: true, rate_limits: rateLimits };
}

/** Claude's smallest current model, which the limits read asks for one token. */
export function smallestClaudeModel(catalog: ClaudeModelCatalog): string | undefined {
  // The catalog lists each family newest first.
  const entry = catalog.models.find((candidate) => candidate.model.slug.includes("haiku"));
  return entry ? (entry.apiModel ?? entry.model.slug) : undefined;
}

/**
 * Asks for one output token and reads the plan's limits from the answer's headers. A refused
 * answer (such as a 429 at the limit) carries the same headers.
 */
export const readClaudeUsageHeaders = Effect.fn("readClaudeUsageHeaders")(
  function* (input: { readonly token: string; readonly model: string }) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(`${API_BASE}/v1/messages`).pipe(
        HttpClientRequest.setHeaders({
          authorization: `Bearer ${input.token}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "oauth-2025-04-20",
        }),
        HttpClientRequest.bodyJsonUnsafe({
          model: input.model,
          max_tokens: 1,
          // Without Claude Code's system prompt the API refuses a subscription token with a bare 429
          // that carries no rate-limit headers.
          system: CLAUDE_CODE_SYSTEM_PROMPT,
          messages: [{ role: "user", content: "." }],
        }),
      ),
    );
    const windows = claudeRateLimitHeadersToWindows(response.headers);
    if (windows.length === 0) {
      yield* Effect.logWarning("Claude limits read found no rate-limit headers.", {
        status: response.status,
      });
      return undefined;
    }
    const organizationId = response.headers[ORGANIZATION_HEADER]?.trim();
    return {
      windows,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      ...(organizationId ? { organizationId } : {}),
    } satisfies ClaudeHeaderReading;
  },
  Effect.timeout("15 seconds"),
  Effect.catchCause((cause) =>
    Effect.logWarning("Claude limits read failed.", { cause }).pipe(Effect.as(undefined)),
  ),
);

const hasUsageWindows = (usage: ClaudeCapabilitiesProbe["usage"]) =>
  usage?.rate_limits_available === true && usage.rate_limits != null;

/**
 * Fills a probe that read no limits from the account's header reading. Accounts without plan
 * limits (API keys, Bedrock, Vertex, custom endpoints) keep their answer; a setup token is a
 * subscription whose limits only `get_usage` cannot read. A setup token without a reading reads
 * as a failed read, so limits streamed by its turns can still fill in.
 */
export const fillClaudeUsageFromHeaders = Effect.fn("fillClaudeUsageFromHeaders")(function* <R>(
  capabilities: ClaudeCapabilitiesProbe,
  options: {
    readonly setupToken: boolean;
    readonly headerReading: Effect.Effect<ClaudeHeaderReading | undefined, never, R>;
  },
): Effect.fn.Return<ClaudeCapabilitiesProbe, never, R> {
  if (hasUsageWindows(capabilities.usage)) return capabilities;
  if (
    capabilities.apiKeySource ||
    (capabilities.apiProvider !== undefined && capabilities.apiProvider !== "firstParty")
  ) {
    return capabilities;
  }
  if (capabilities.usage?.rate_limits_available === false && !options.setupToken) {
    return capabilities;
  }
  const reading = yield* options.headerReading;
  if (reading === undefined || reading.windows.length === 0) {
    if (!options.setupToken) return capabilities;
    const { usage: _usage, usageCheckedAt: _checkedAt, ...unread } = capabilities;
    return unread;
  }
  return {
    ...capabilities,
    usage: claudeHeaderReadingToUsage(reading.windows),
    usageCheckedAt: reading.checkedAt,
  } satisfies ClaudeCapabilitiesProbe;
});
