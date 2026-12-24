import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import { OrchestratorMcpThreadStatus } from "./orchestratorMcp.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const OrchestratorMcpProviderActivityInput = Schema.Struct({
  providerInstanceId: Schema.optional(ProviderInstanceId),
});
export type OrchestratorMcpProviderActivityInput = typeof OrchestratorMcpProviderActivityInput.Type;

export const OrchestratorMcpProviderActivityThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  status: OrchestratorMcpThreadStatus,
  model: Schema.String,
});
export type OrchestratorMcpProviderActivityThread =
  typeof OrchestratorMcpProviderActivityThread.Type;

export const OrchestratorMcpProviderActivityEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  /** null for this environment. */
  label: Schema.NullOr(Schema.String),
  reachable: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  providers: Schema.Array(
    Schema.Struct({
      providerInstanceId: ProviderInstanceId,
      threads: Schema.Array(OrchestratorMcpProviderActivityThread),
    }),
  ),
  /** More live threads than one listing holds; the rest are left out. */
  truncated: Schema.Boolean,
});
export type OrchestratorMcpProviderActivityEnvironment =
  typeof OrchestratorMcpProviderActivityEnvironment.Type;

export const OrchestratorMcpProviderActivityResult = Schema.Struct({
  environments: Schema.Array(OrchestratorMcpProviderActivityEnvironment),
});
export type OrchestratorMcpProviderActivityResult =
  typeof OrchestratorMcpProviderActivityResult.Type;

export const OrchestratorMcpInventoryInput = Schema.Struct({
  linked: Schema.optional(
    Schema.Boolean.annotate({
      description: "false: only this environment. Default: this one and every linked one.",
    }),
  ),
});
export type OrchestratorMcpInventoryInput = typeof OrchestratorMcpInventoryInput.Type;

export const OrchestratorMcpInventoryAuthKind = Schema.Literals([
  "subscription",
  "apiKey",
  "cloud",
  "customEndpoint",
  "other",
]);
export type OrchestratorMcpInventoryAuthKind = typeof OrchestratorMcpInventoryAuthKind.Type;

export const OrchestratorMcpInventoryProvider = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  displayName: Schema.NullOr(Schema.String),
  driverKind: ProviderDriverKind,
  enabled: Schema.Boolean,
  /** From the provider's last check; null when it is disabled or the check could not tell. */
  authenticated: Schema.NullOr(Schema.Boolean),
  /** How it signs in, when the check reports it. Never an account or a secret. */
  authKind: Schema.NullOr(OrchestratorMcpInventoryAuthKind),
  /** The provider's own name for that sign-in, such as a plan or "API Key". */
  authLabel: Schema.NullOr(Schema.String),
  status: Schema.Literals(["ready", "warning", "error", "disabled"]),
  /** What keeps it from running work, as orchestrator_capabilities reports it. */
  constraints: Schema.Array(Schema.String),
});
export type OrchestratorMcpInventoryProvider = typeof OrchestratorMcpInventoryProvider.Type;

export const OrchestratorMcpInventoryEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** True for this environment. */
  current: Schema.Boolean,
  reachable: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  providers: Schema.Array(OrchestratorMcpInventoryProvider),
});
export type OrchestratorMcpInventoryEnvironment = typeof OrchestratorMcpInventoryEnvironment.Type;

export const OrchestratorMcpInventoryResult = Schema.Struct({
  environments: Schema.Array(OrchestratorMcpInventoryEnvironment),
});
export type OrchestratorMcpInventoryResult = typeof OrchestratorMcpInventoryResult.Type;
