import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it } from "vite-plus/test";

import type { ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "./ClaudeModelCatalog.ts";
import {
  claudeHeaderReadingToUsage,
  claudeRateLimitHeadersToWindows,
  claudeSetupTokenIdentity,
  fillClaudeUsageFromHeaders,
  readClaudeUsageHeaders,
  smallestClaudeModel,
  type ClaudeHeaderReading,
} from "./claudeHeaderUsage.ts";
import { claudeUsageResponseToLimits } from "./claudeUsageLimits.ts";

// 2026-12-08T12:00:00Z and 2026-12-05T15:00:00Z
const WEEK_RESET = 1_796_731_200;
const SESSION_RESET = 1_796_482_800;

const limitHeaders = {
  "anthropic-ratelimit-unified-status": "allowed",
  "anthropic-ratelimit-unified-representative-claim": "seven_day",
  "anthropic-ratelimit-unified-7d-utilization": "0.51",
  "anthropic-ratelimit-unified-7d-reset": String(WEEK_RESET),
  "anthropic-ratelimit-unified-5h-utilization": "0.2",
  "anthropic-ratelimit-unified-5h-reset": String(SESSION_RESET),
};

describe("claudeRateLimitHeadersToWindows", () => {
  it("reads the session and weekly windows as percentages", () => {
    expect(claudeRateLimitHeadersToWindows(limitHeaders)).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        windowDurationMins: 300,
        usedPercent: 20,
        resetsAt: "2026-12-05T15:00:00.000Z",
      },
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        windowDurationMins: 10_080,
        usedPercent: 51,
        resetsAt: "2026-12-08T12:00:00.000Z",
      },
    ]);
  });

  it("leaves out windows the answer does not report or garbles", () => {
    expect(
      claudeRateLimitHeadersToWindows({
        "anthropic-ratelimit-unified-7d-utilization": "0.9",
        "anthropic-ratelimit-unified-5h-utilization": "soon",
      }),
    ).toEqual([
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        windowDurationMins: 10_080,
        usedPercent: 90,
      },
    ]);
    expect(claudeRateLimitHeadersToWindows({ "content-type": "application/json" })).toEqual([]);
  });
});

describe("claudeHeaderReadingToUsage", () => {
  it("takes the same path to limits as a usage read", () => {
    const windows = claudeRateLimitHeadersToWindows(limitHeaders);
    const { limits } = claudeUsageResponseToLimits({
      checkedAt: "2026-12-05T10:00:00.000Z",
      response: claudeHeaderReadingToUsage(windows),
    });
    expect(limits).toEqual({ checkedAt: "2026-12-05T10:00:00.000Z", windows });
  });
});

describe("smallestClaudeModel", () => {
  it("picks the newest Haiku from the catalog", () => {
    expect(smallestClaudeModel(BUNDLED_CLAUDE_MODEL_CATALOG)).toBe("claude-haiku-5-5");
    expect(smallestClaudeModel({ models: [] })).toBeUndefined();
  });
});

const answer = (status: number, headers: Record<string, string>) =>
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({ type: "message" }, { status, headers })),
    ),
  );

effectIt.effect("asks for one token of the small model with the setup token", () =>
  Effect.gen(function* () {
    const client = HttpClient.make((request) => {
      expect(request.method).toBe("POST");
      expect(request.url).toBe("https://api.anthropic.com/v1/messages");
      expect(request.headers.authorization).toBe("Bearer setup-token");
      expect(request.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
      expect(request.headers["anthropic-version"]).toBe("2023-06-01");
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : {};
      expect(body).toMatchObject({
        model: "claude-haiku-5-5",
        max_tokens: 1,
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
      });
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({}, { headers: limitHeaders })),
      );
    });
    const reading = yield* readClaudeUsageHeaders({
      token: "setup-token",
      model: "claude-haiku-5-5",
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    expect(reading?.windows.map((window) => [window.id, window.usedPercent])).toEqual([
      ["five_hour", 20],
      ["seven_day", 51],
    ]);
  }),
);

effectIt.effect("keeps the answer's organization as the subscription's identity", () =>
  Effect.gen(function* () {
    const read = (headers: Record<string, string>) =>
      readClaudeUsageHeaders({ token: "t", model: "m" }).pipe(
        Effect.provideService(HttpClient.HttpClient, answer(200, headers)),
      );
    const reading = yield* read({ ...limitHeaders, "anthropic-organization-id": " org-a " });
    expect(reading?.organizationId).toBe("org-a");
    expect(claudeSetupTokenIdentity(reading?.organizationId)).toEqual({
      workspaceId: "org-a",
      credentialFingerprint: "organization:org-a",
    });
    const unnamed = yield* read(limitHeaders);
    expect(unnamed).not.toHaveProperty("organizationId");
    expect(claudeSetupTokenIdentity(unnamed?.organizationId)).toBeUndefined();
  }),
);

effectIt.effect("reads a refused answer's headers and nothing from a failed request", () =>
  Effect.gen(function* () {
    const read = (client: HttpClient.HttpClient) =>
      readClaudeUsageHeaders({ token: "t", model: "m" }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
    const atLimit = yield* read(
      answer(429, {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-7d-utilization": "1",
      }),
    );
    expect(atLimit?.windows).toMatchObject([{ id: "seven_day", usedPercent: 100 }]);
    expect(yield* read(answer(500, {}))).toBeUndefined();
    expect(yield* read(HttpClient.make(() => Effect.die("offline")))).toBeUndefined();
  }),
);

const subscriptionProbe = (
  usage: ClaudeCapabilitiesProbe["usage"],
  extra: Partial<ClaudeCapabilitiesProbe> = {},
): ClaudeCapabilitiesProbe => ({
  email: undefined,
  subscriptionType: undefined,
  tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
  apiKeySource: undefined,
  apiProvider: "firstParty",
  slashCommands: [],
  ...(usage ? { usage, usageCheckedAt: "2026-12-05T10:05:00.000Z" } : {}),
  ...extra,
});

const reading: ClaudeHeaderReading = {
  windows: claudeRateLimitHeadersToWindows(limitHeaders),
  checkedAt: "2026-12-05T10:00:00.000Z",
};

effectIt.effect("fills a setup token's missing limits from the header reading", () =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const headerReading = (value: ClaudeHeaderReading | undefined) =>
      Ref.update(reads, (count) => count + 1).pipe(Effect.as(value));
    const noScope = { rate_limits_available: false, rate_limits: null } as const;

    const filled = yield* fillClaudeUsageFromHeaders(subscriptionProbe(noScope), {
      setupToken: true,
      headerReading: headerReading(reading),
    });
    expect(filled.usage).toEqual(claudeHeaderReadingToUsage(reading.windows));
    expect(filled.usageCheckedAt).toBe(reading.checkedAt);

    // Without a reading the account reads as a failed read, not as one without limits.
    const unread = yield* fillClaudeUsageFromHeaders(subscriptionProbe(noScope), {
      setupToken: true,
      headerReading: headerReading(undefined),
    });
    expect(unread.usage).toBeUndefined();
    expect(unread.usageCheckedAt).toBeUndefined();
    expect(yield* Ref.get(reads)).toBe(2);
  }),
);

effectIt.effect("fills a refused usage read from the limits turns reported", () =>
  Effect.gen(function* () {
    const failedRead = yield* fillClaudeUsageFromHeaders(subscriptionProbe(undefined), {
      setupToken: false,
      headerReading: Effect.succeed(reading),
    });
    expect(failedRead.usage).toEqual(claudeHeaderReadingToUsage(reading.windows));
    const rateLimited = yield* fillClaudeUsageFromHeaders(
      subscriptionProbe({ rate_limits_available: true, rate_limits: null }),
      { setupToken: false, headerReading: Effect.succeed(reading) },
    );
    expect(rateLimited.usageCheckedAt).toBe(reading.checkedAt);
    // Nothing reported either: the failed read stands.
    const nothing = subscriptionProbe(undefined);
    expect(
      yield* fillClaudeUsageFromHeaders(nothing, {
        setupToken: false,
        headerReading: Effect.undefined,
      }),
    ).toBe(nothing);
  }),
);

effectIt.effect("keeps read limits and accounts without plan limits as they are", () =>
  Effect.gen(function* () {
    const refuse = Effect.die("must not read headers");
    const read = subscriptionProbe({
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 4, resets_at: null } },
    });
    expect(
      yield* fillClaudeUsageFromHeaders(read, { setupToken: true, headerReading: refuse }),
    ).toBe(read);
    const apiKey = subscriptionProbe(
      { rate_limits_available: false, rate_limits: null },
      { apiKeySource: "ANTHROPIC_API_KEY", tokenSource: undefined },
    );
    expect(
      yield* fillClaudeUsageFromHeaders(apiKey, { setupToken: true, headerReading: refuse }),
    ).toBe(apiKey);
    const bedrock = subscriptionProbe(undefined, { apiProvider: "bedrock" });
    expect(
      yield* fillClaudeUsageFromHeaders(bedrock, { setupToken: true, headerReading: refuse }),
    ).toBe(bedrock);
    // A saved login without plan limits says so itself.
    const noLimits = subscriptionProbe({ rate_limits_available: false, rate_limits: null });
    expect(
      yield* fillClaudeUsageFromHeaders(noLimits, { setupToken: false, headerReading: refuse }),
    ).toBe(noLimits);
  }),
);
