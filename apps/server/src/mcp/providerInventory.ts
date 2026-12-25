import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestratorMcpInventoryAuthKind,
  OrchestratorMcpInventoryEnvironment,
  OrchestratorMcpInventoryProvider,
  OrchestratorMcpInventoryResult,
} from "@t3tools/contracts/orchestratorMcpProviders";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

const CLOUD_AUTH_TYPES = new Set(["bedrock", "amazonbedrock", "gcp", "vertex", "vertexai"]);

/** The kind of sign-in a provider check reports; its account and secrets stay out. */
export const inventoryAuthKind = (
  auth: ServerProvider["auth"],
): OrchestratorMcpInventoryAuthKind | null => {
  const type = auth.type?.toLowerCase().replace(/[\s_-]+/g, "");
  const label = auth.label?.toLowerCase() ?? "";
  if (type === undefined && label === "") return null;
  if (type === "apikey" || label.includes("api key")) return "apiKey";
  if (type === "customendpoint") return "customEndpoint";
  if (
    (type !== undefined && CLOUD_AUTH_TYPES.has(type)) ||
    label.includes("bedrock") ||
    label.includes("vertex")
  )
    return "cloud";
  if (type === "chatgpt" || label.includes("subscription")) return "subscription";
  return "other";
};

export const inventoryProvider = (
  provider: ServerProvider,
  constraints: ReadonlyArray<string>,
): OrchestratorMcpInventoryProvider => {
  // A disabled instance is never checked, so its auth fields are placeholders.
  const checked = provider.enabled && provider.auth.status !== "unknown";
  return {
    providerInstanceId: provider.instanceId,
    displayName: provider.displayName ?? null,
    driverKind: provider.driver,
    enabled: provider.enabled,
    authenticated: checked ? provider.auth.status === "authenticated" : null,
    authKind: provider.enabled ? inventoryAuthKind(provider.auth) : null,
    authLabel: provider.enabled ? (provider.auth.label ?? null) : null,
    status: provider.status,
    constraints: [...constraints],
  };
};

const normalizedName = (name: string) => name.trim().toLowerCase();

const describeInstance = (provider: Pick<ServerProvider, "instanceId" | "displayName">) =>
  provider.displayName === undefined || provider.displayName === provider.instanceId
    ? provider.instanceId
    : `"${provider.displayName}" (${provider.instanceId})`;

const matchingInstances = <Provider extends Pick<ServerProvider, "instanceId" | "displayName">>(
  providers: ReadonlyArray<Provider>,
  ref: string,
): ReadonlyArray<Provider> => {
  const exact = providers.find((provider) => provider.instanceId === ref);
  if (exact !== undefined) return [exact];
  const wanted = normalizedName(ref);
  return providers.filter(
    (provider) =>
      normalizedName(provider.instanceId) === wanted ||
      (provider.displayName !== undefined && normalizedName(provider.displayName) === wanted),
  );
};

/** The one instance `ref` names by id or display name, if exactly one fits. */
export const findProviderInstanceRef = (
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "displayName">>,
  ref: string,
): ProviderInstanceId | undefined => {
  const matches = matchingInstances(providers, ref);
  return matches.length === 1 ? matches[0]!.instanceId : undefined;
};

const isProviderInstanceId = Schema.is(ProviderInstanceId);

/**
 * The instance to check again when a delegation target does not resolve: the one it names, or the
 * parent's when it names nothing. A name only resolves once its instance is registered, so an
 * unknown one is checked again only when it can be an id.
 */
export const recheckedProviderInstanceId = (
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "displayName">>,
  target:
    | { readonly providerInstanceId?: string | undefined; readonly driverKind?: string | undefined }
    | undefined,
  parentInstanceId: ProviderInstanceId,
): ProviderInstanceId | undefined => {
  const ref = target?.providerInstanceId;
  if (ref === undefined) return target?.driverKind === undefined ? parentInstanceId : undefined;
  const known = findProviderInstanceRef(providers, ref);
  if (known !== undefined) return known;
  return isProviderInstanceId(ref) ? ref : undefined;
};

/**
 * The provider instance an agent names, by id or by display name in any case. An exact id wins,
 * so an id never turns ambiguous; a name that fits several instances or none is refused with the
 * instances there are.
 */
export const resolveProviderInstanceRef = (
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "displayName">>,
  ref: string,
  /** Where the instances are, as the message names it. */
  where = "here",
): Effect.Effect<ProviderInstanceId, OrchestratorMcpFailure> => {
  const matches = matchingInstances(providers, ref);
  if (matches.length === 1) return Effect.succeed(matches[0]!.instanceId);
  const known = providers.map(describeInstance).join(", ");
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message:
        matches.length === 0
          ? `No provider instance ${where} is named "${ref}". Instances ${where}: ${known || "none"}. Pass one of these ids or names; t3_inventory lists every environment's.`
          : `"${ref}" names several provider instances ${where}: ${matches.map(describeInstance).join(", ")}. Pass the providerInstanceId.`,
    }),
  );
};

/**
 * Every provider instance here and on each linked environment. A linked environment that does
 * not answer is listed with its error rather than failing the whole answer.
 */
export const providerInventory = Effect.fn("providerInventory")(function* (input: {
  readonly scope: McpInvocationScope;
  readonly label: string;
  readonly includeLinked: boolean;
  readonly here: Effect.Effect<
    ReadonlyArray<OrchestratorMcpInventoryProvider>,
    OrchestratorMcpFailure
  >;
  readonly linked: Effect.Effect<
    ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      /** Whether the link answered when it was just listed. */
      readonly status: "reachable" | "unreachable" | "expired";
    }>,
    OrchestratorMcpFailure
  >;
  readonly inventoryThere: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<OrchestratorMcpInventoryResult, OrchestratorMcpFailure>;
}) {
  const here: OrchestratorMcpInventoryEnvironment = {
    environmentId: input.scope.environmentId,
    label: input.label,
    current: true,
    reachable: true,
    error: null,
    providers: yield* input.here,
  };
  if (!input.includeLinked)
    return { environments: [here] } satisfies OrchestratorMcpInventoryResult;
  const links = yield* input.linked;
  const there = yield* Effect.forEach(
    links,
    (link) =>
      input.inventoryThere(link.environmentId).pipe(
        Effect.map((result): OrchestratorMcpInventoryEnvironment => {
          // It answers for itself only; anything else it sent is not this link's.
          const own = result.environments.find((entry) => entry.current);
          return {
            environmentId: link.environmentId,
            label: link.label,
            current: false,
            reachable: true,
            error: own === undefined ? "It listed no providers of its own." : null,
            providers: own?.providers ?? [],
          };
        }),
        Effect.catch((failure) =>
          Effect.succeed<OrchestratorMcpInventoryEnvironment>({
            environmentId: link.environmentId,
            label: link.label,
            current: false,
            // A refusal, such as from a version without this tool, still means it answered.
            reachable: link.status === "reachable",
            error: failure.message,
            providers: [],
          }),
        ),
      ),
    { concurrency: 4 },
  );
  return { environments: [here, ...there] } satisfies OrchestratorMcpInventoryResult;
});
