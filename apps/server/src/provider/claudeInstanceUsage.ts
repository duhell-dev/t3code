/**
 * How one Claude instance reads its plan limits: through its account's shared throttle, from
 * response headers for a setup token, and from the last good reading when a read is refused.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";

import type { ClaudeModelCatalog } from "./ClaudeModelCatalog.ts";
import type { ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";
import {
  claudeSetupTokenIdentity,
  fillClaudeUsageFromHeaders,
  readClaudeUsageHeaders,
  smallestClaudeModel,
  type ClaudeHeaderReading,
} from "./claudeHeaderUsage.ts";
import * as ClaudeUsageAccounts from "./claudeUsageAccounts.ts";

const claudeUsageReading = (
  capabilities: ClaudeCapabilitiesProbe,
  workspaceId: string | undefined,
): ClaudeUsageAccounts.ClaudeUsageReading | undefined => {
  const { usage } = capabilities;
  if (!usage || (usage.rate_limits_available && !usage.rate_limits)) return undefined;
  return {
    usage,
    usageCheckedAt: capabilities.usageCheckedAt,
    email: capabilities.email?.toLowerCase(),
    workspaceId,
  };
};

export const makeClaudeInstanceUsage = Effect.fn("makeClaudeInstanceUsage")(function* <
  E,
  R,
  OrganizationR,
>(input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly configDir: string;
  readonly modelCatalog: Effect.Effect<ClaudeModelCatalog>;
  readonly readOrganizationId: (
    capabilities: Pick<ClaudeCapabilitiesProbe, "tokenSource">,
  ) => Effect.Effect<string | undefined, never, OrganizationR>;
  readonly probe: (
    includeStatus: true | "usageOnly" | "withoutUsage",
  ) => Effect.Effect<ClaudeCapabilitiesProbe, E, R>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const accounts = yield* ClaudeUsageAccounts.ClaudeUsageAccounts;
  // A setup token may also sit in the Claude home's settings.json, which Claude Code applies.
  const usageEnv = ClaudeUsageAccounts.withClaudeSettingsToken(
    input.environment,
    yield* fileSystem
      .readFileString(path.join(input.configDir, "settings.json"))
      .pipe(Effect.orElseSucceed(() => undefined)),
  );
  const accountKey = ClaudeUsageAccounts.claudeUsageAccountKey(usageEnv, input.configDir);
  // A setup token lacks the scope `get_usage` needs, so its limits come from response headers.
  const setupToken =
    !usageEnv.ANTHROPIC_API_KEY?.trim() && !usageEnv.ANTHROPIC_BASE_URL?.trim()
      ? usageEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined
      : undefined;
  const readUsageHeaders = setupToken
    ? input.modelCatalog.pipe(
        Effect.map(smallestClaudeModel),
        Effect.flatMap((model) =>
          model === undefined
            ? Effect.logWarning("Claude limits read found no small model.").pipe(
                Effect.as(undefined),
              )
            : readClaudeUsageHeaders({ token: setupToken, model }),
        ),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      )
    : undefined;
  const withHeaderUsage = (capabilities: ClaudeCapabilitiesProbe) =>
    accounts.signedInAs(accountKey, capabilities.email).pipe(
      Effect.andThen(
        fillClaudeUsageFromHeaders(capabilities, {
          setupToken: setupToken !== undefined,
          headerReading: accounts.headerReading(accountKey, readUsageHeaders),
        }),
      ),
    );
  // A setup token names its subscription by the organization its limits read reported, never by
  // a saved login that may sit in the same Claude home.
  const setupTokenIdentity = setupToken
    ? accounts
        .headerReading(accountKey, undefined)
        .pipe(Effect.map((reading) => claudeSetupTokenIdentity(reading?.organizationId)))
    : Effect.undefined;
  const publishedWorkspaceId = (capabilities: ClaudeCapabilitiesProbe) =>
    setupToken
      ? setupTokenIdentity.pipe(Effect.map((identity) => identity?.workspaceId))
      : input.readOrganizationId(capabilities);
  const withAccountIdentity = (capabilities: ClaudeCapabilitiesProbe) =>
    setupToken
      ? setupTokenIdentity.pipe(
          Effect.map((identity): ClaudeCapabilitiesProbe =>
            identity === undefined ? capabilities : { ...capabilities, ...identity },
          ),
        )
      : input
          .readOrganizationId(capabilities)
          .pipe(
            Effect.map((workspaceId): ClaudeCapabilitiesProbe =>
              workspaceId === undefined ? capabilities : { ...capabilities, workspaceId },
            ),
          );
  // Anthropic's usage endpoint answers 429 when asked too often, so every probe of every
  // instance on this account shares one throttled read; `fresh` is undefined when it was skipped.
  const reads = yield* accounts.usageReads(accountKey);
  const probeWithUsage = Effect.fn("ClaudeInstanceUsage.probeWithUsage")(function* (
    includeStatus: true | "usageOnly",
  ) {
    const fresh = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const reading = yield* reads.read(
      input.probe(includeStatus).pipe(
        Effect.tap((capabilities) => Ref.set(fresh, capabilities)),
        Effect.flatMap((capabilities) =>
          input
            .readOrganizationId(capabilities)
            .pipe(Effect.map((workspaceId) => claudeUsageReading(capabilities, workspaceId))),
        ),
      ),
    );
    const probed = yield* Ref.get(fresh);
    if (probed === undefined) return { fresh: undefined, reading };
    // A refused read (a 429 or a timeout) shows the account's last good reading with its own
    // checkedAt, then the limits its turns reported.
    const kept =
      !probed.usage?.rate_limits &&
      probed.usage?.rate_limits_available !== false &&
      reading?.usage.rate_limits &&
      reading.email === probed.email?.toLowerCase()
        ? {
            ...probed,
            usage: reading.usage,
            ...(reading.usageCheckedAt ? { usageCheckedAt: reading.usageCheckedAt } : {}),
          }
        : probed;
    return { fresh: yield* withHeaderUsage(kept), reading };
  });
  // Between reads a status probe skips get_usage and lends the same account's last reading,
  // which keeps its own checkedAt.
  const probeStatus = Effect.gen(function* () {
    const { fresh, reading } = yield* probeWithUsage(true);
    if (fresh) return fresh;
    const capabilities = yield* input.probe("withoutUsage");
    if (reading === undefined) return yield* withHeaderUsage(capabilities);
    if (
      reading.email !== capabilities.email?.toLowerCase() ||
      reading.workspaceId !== (yield* input.readOrganizationId(capabilities))
    ) {
      yield* reads.reset;
      return (yield* probeWithUsage(true)).fresh ?? (yield* withHeaderUsage(capabilities));
    }
    return yield* withHeaderUsage({
      ...capabilities,
      usage: reading.usage,
      ...(reading.usageCheckedAt ? { usageCheckedAt: reading.usageCheckedAt } : {}),
    } satisfies ClaudeCapabilitiesProbe);
  });
  return {
    reads,
    /** Whether a token signs this instance in, which wins over a saved login. */
    hasToken: Boolean(usageEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim()),
    /** Limits a turn reported, for every instance of the account. */
    recordTurnLimits: (update: ClaudeHeaderReading) => accounts.recordHeaders(accountKey, update),
    setupTokenIdentity,
    publishedWorkspaceId,
    probeWithUsage,
    probeStatus: probeStatus.pipe(Effect.flatMap(withAccountIdentity)),
  };
});
