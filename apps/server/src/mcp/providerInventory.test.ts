import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { OrchestratorMcpInventoryProvider } from "@t3tools/contracts/orchestratorMcpProviders";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  findProviderInstanceRef,
  inventoryAuthKind,
  inventoryProvider,
  providerInventory,
  resolveProviderInstanceRef,
} from "./providerInventory.ts";

const here = EnvironmentId.make("environment:here");
const laptop = EnvironmentId.make("environment:laptop");
const old = EnvironmentId.make("environment:old");
const offline = EnvironmentId.make("environment:offline");
const scope = { environmentId: here } as McpInvocationScope;

const provider = (overrides: Partial<ServerProvider>): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make("claude"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as ServerProvider;

const entry = (providerInstanceId: string): OrchestratorMcpInventoryProvider => ({
  providerInstanceId: ProviderInstanceId.make(providerInstanceId),
  displayName: null,
  driverKind: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  authenticated: true,
  authKind: "subscription",
  authLabel: null,
  status: "ready",
  constraints: [],
});

it("names the kind of sign-in without the account", () => {
  assert.strictEqual(inventoryAuthKind({ status: "unknown" }), null);
  assert.strictEqual(
    inventoryAuthKind({ status: "authenticated", type: "apiKey", label: "Claude API Key" }),
    "apiKey",
  );
  assert.strictEqual(
    inventoryAuthKind({ status: "authenticated", type: "max", label: "Claude Max Subscription" }),
    "subscription",
  );
  assert.strictEqual(
    inventoryAuthKind({ status: "authenticated", type: "chatgpt", label: "ChatGPT" }),
    "subscription",
  );
  assert.strictEqual(
    inventoryAuthKind({ status: "authenticated", label: "OpenAI API Key" }),
    "apiKey",
  );
  assert.strictEqual(
    inventoryAuthKind({ status: "authenticated", type: "bedrock", label: "Amazon Bedrock" }),
    "cloud",
  );
  assert.strictEqual(
    inventoryAuthKind({ status: "authenticated", type: "customEndpoint" }),
    "customEndpoint",
  );
  assert.strictEqual(
    inventoryAuthKind({ status: "authenticated", type: "oauth-personal" }),
    "other",
  );
});

it("lists an instance's sign-in state and leaves its account and secrets out", () => {
  const listed = inventoryProvider(
    provider({
      displayName: "Main Claude",
      auth: {
        status: "authenticated",
        type: "max",
        label: "Claude Max Subscription",
        email: "someone@example.com",
        profileId: "profile-1",
        workspaceId: "workspace-1",
      },
    }),
    [],
  );
  assert.deepStrictEqual(listed, {
    providerInstanceId: ProviderInstanceId.make("claude"),
    displayName: "Main Claude",
    driverKind: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    authenticated: true,
    authKind: "subscription",
    authLabel: "Claude Max Subscription",
    status: "ready",
    constraints: [],
  });
  assert.notInclude(JSON.stringify(listed), "someone@example.com");
  assert.notInclude(JSON.stringify(listed), "profile-1");

  assert.strictEqual(
    inventoryProvider(provider({ auth: { status: "unauthenticated" }, status: "error" }), [
      "Provider is not authenticated.",
    ]).authenticated,
    false,
  );
  assert.strictEqual(
    inventoryProvider(provider({ auth: { status: "unknown" } }), []).authenticated,
    null,
  );
  // A disabled instance is never checked, so its placeholders say nothing.
  const disabled = inventoryProvider(
    provider({ enabled: false, status: "disabled", auth: { status: "unauthenticated" } }),
    ["Provider instance is disabled."],
  );
  assert.deepStrictEqual(
    [disabled.enabled, disabled.authenticated, disabled.authKind, disabled.authLabel],
    [false, null, null, null],
  );
});

const instances = [
  { instanceId: ProviderInstanceId.make("claude"), displayName: "Work Plan" },
  { instanceId: ProviderInstanceId.make("claude-team"), displayName: "Team Plan" },
  { instanceId: ProviderInstanceId.make("codex") },
  { instanceId: ProviderInstanceId.make("spare-a"), displayName: "Spare" },
  { instanceId: ProviderInstanceId.make("spare-b"), displayName: "SPARE" },
];

it.effect("resolves an instance by id or by display name in any case", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* resolveProviderInstanceRef(instances, "claude-team"), "claude-team");
    assert.strictEqual(yield* resolveProviderInstanceRef(instances, "team plan"), "claude-team");
    assert.strictEqual(yield* resolveProviderInstanceRef(instances, "  WORK PLAN "), "claude");
    assert.strictEqual(yield* resolveProviderInstanceRef(instances, "Codex"), "codex");
    assert.strictEqual(findProviderInstanceRef(instances, "Team Plan"), "claude-team");
    assert.strictEqual(findProviderInstanceRef(instances, "spare"), undefined);
  }),
);

it.effect("an exact id wins over a display name that matches it", () =>
  Effect.gen(function* () {
    const shadowed = [
      { instanceId: ProviderInstanceId.make("claude"), displayName: "Work" },
      { instanceId: ProviderInstanceId.make("other"), displayName: "claude" },
    ];
    assert.strictEqual(yield* resolveProviderInstanceRef(shadowed, "claude"), "claude");
  }),
);

it.effect("refuses an unknown or ambiguous name with the instances there are", () =>
  Effect.gen(function* () {
    const missing = yield* Effect.flip(resolveProviderInstanceRef(instances, "Guest Plan"));
    assert.strictEqual(missing.code, "provider_unavailable");
    assert.strictEqual(
      missing.message,
      'No provider instance here is named "Guest Plan". Instances here: "Work Plan" (claude), "Team Plan" (claude-team), codex, "Spare" (spare-a), "SPARE" (spare-b). Pass one of these ids or names; t3_inventory lists every environment\'s.',
    );
    const ambiguous = yield* Effect.flip(resolveProviderInstanceRef(instances, "spare", "there"));
    assert.strictEqual(
      ambiguous.message,
      '"spare" names several provider instances there: "Spare" (spare-a), "SPARE" (spare-b). Pass the providerInstanceId.',
    );
    const none = yield* Effect.flip(resolveProviderInstanceRef([], "claude"));
    assert.include(none.message, "Instances here: none.");
  }),
);

it.effect("lists this environment and every linked one, each answering for itself", () =>
  Effect.gen(function* () {
    const asked: Array<EnvironmentId> = [];
    const result = yield* providerInventory({
      scope,
      label: "Desk",
      includeLinked: true,
      here: Effect.succeed([entry("claude")]),
      linked: Effect.succeed([
        { environmentId: laptop, label: "Laptop", status: "reachable" as const },
        { environmentId: old, label: "Old", status: "reachable" as const },
        { environmentId: offline, label: "Offline", status: "unreachable" as const },
      ]),
      inventoryThere: (environmentId) => {
        asked.push(environmentId);
        if (environmentId === laptop)
          return Effect.succeed({
            environments: [
              {
                environmentId: laptop,
                label: "laptop's own name",
                current: true,
                reachable: true,
                error: null,
                providers: [entry("claude-laptop")],
              },
            ],
          });
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: environmentId === old ? "invalid_request" : "orchestration_error",
            message: environmentId === old ? "Tool 't3_inventory' not found" : "no answer",
          }),
        );
      },
    });

    assert.deepStrictEqual(asked, [laptop, old, offline]);
    assert.deepStrictEqual(
      result.environments.map((environment) => [
        environment.environmentId,
        environment.label,
        environment.current,
        environment.reachable,
        environment.error,
        environment.providers.map((listed) => String(listed.providerInstanceId)),
      ]),
      [
        [here, "Desk", true, true, null, ["claude"]],
        [laptop, "Laptop", false, true, null, ["claude-laptop"]],
        [old, "Old", false, true, "Tool 't3_inventory' not found", []],
        [offline, "Offline", false, false, "no answer", []],
      ],
    );
  }),
);

it.effect("asks no linked environment when only this one is wanted", () =>
  Effect.gen(function* () {
    const result = yield* providerInventory({
      scope,
      label: "Desk",
      includeLinked: false,
      here: Effect.succeed([entry("claude")]),
      linked: Effect.die("links must not be listed"),
      inventoryThere: () => Effect.die("no linked environment may be asked"),
    });
    assert.deepStrictEqual(
      result.environments.map((environment) => environment.environmentId),
      [here],
    );
  }),
);
