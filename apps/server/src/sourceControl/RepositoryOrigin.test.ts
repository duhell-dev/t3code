import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  SourceControlProviderKind,
  type SourceControlRepositoryFacts,
} from "@t3tools/contracts/sourceControl";
import { assert, describe, it } from "@effect/vitest";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";
import * as RepositoryOrigin from "./RepositoryOrigin.ts";

const github = SourceControlProviderKind.make("github");

const identities: Record<string, RepositoryIdentity> = {
  "/work/widgets": {
    canonicalKey: "github.com/acme/widgets",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "git@gh-alias:acme/widgets" },
    webUrl: "https://github.com/acme/widgets",
    provider: github,
    owner: "acme",
    name: "widgets",
  },
  "/work/app": {
    canonicalKey: "github.com/octo-org/app",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/octo-org/app.git",
    },
    provider: github,
    owner: "octo-org",
    name: "app",
  },
  "/work/fork": {
    canonicalKey: "github.com/upstream-org/widgets",
    locator: {
      source: "git-remote",
      remoteName: "upstream",
      remoteUrl: "https://github.com/upstream-org/widgets.git",
    },
    webUrl: "https://github.com/upstream-org/widgets",
    provider: github,
    owner: "upstream-org",
    name: "widgets",
    origin: {
      canonicalKey: "github.com/acme/widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
      displayName: "acme/widgets",
    },
  },
  "/work/elsewhere": {
    canonicalKey: "git.example.test/team/tool",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://git.example.test/team/tool.git",
    },
  },
};

const PRIVATE_USER: SourceControlRepositoryFacts = {
  visibility: "private",
  ownerKind: "user",
  ownedByViewer: true,
};

const makeLayer = (
  answer: (host: string, repository: string) => SourceControlRepositoryFacts | null,
  calls: Ref.Ref<ReadonlyArray<string>>,
) => {
  const instance = {
    repositoryFacts: (host: string, repository: string) =>
      Ref.update(calls, (all) => [...all, `${host} ${repository}`]).pipe(
        Effect.as(answer(host, repository)),
      ),
  } as unknown as SourceControlDriverInstance;
  return Layer.effect(RepositoryOrigin.RepositoryOrigin, RepositoryOrigin.make).pipe(
    Layer.provide(
      Layer.succeed(RepositoryIdentityResolver, {
        resolve: (cwd) => Effect.succeed(identities[cwd] ?? null),
      }),
    ),
    Layer.provide(
      Layer.succeed(SourceControlDrivers, {
        kinds: [github],
        get: (kind) => Effect.succeed(kind === github ? instance : null),
        loaded: () => [instance],
      }),
    ),
  );
};

describe("RepositoryOrigin", () => {
  it.effect("names the repository and asks its host once per few hours", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const origins = yield* RepositoryOrigin.RepositoryOrigin;
        const first = yield* origins.origin("/work/widgets");
        assert.deepStrictEqual(first, {
          provider: github,
          host: "github.com",
          owner: "acme",
          name: "widgets",
          webUrl: "https://github.com/acme/widgets",
          facts: PRIVATE_USER,
        });
        yield* origins.origin("/work/widgets");
        yield* TestClock.adjust("5 hours");
        yield* origins.origin("/work/widgets");
        assert.deepStrictEqual(yield* Ref.get(calls), ["github.com acme/widgets"]);

        yield* TestClock.adjust("2 hours");
        yield* origins.origin("/work/widgets");
        assert.strictEqual((yield* Ref.get(calls)).length, 2);
      }).pipe(Effect.provide(makeLayer(() => PRIVATE_USER, calls)));
    }),
  );

  it.effect("shows only the remote when the host cannot say, and asks again later", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const origins = yield* RepositoryOrigin.RepositoryOrigin;
        const missing = yield* origins.origin("/work/app");
        assert.strictEqual(missing?.host, "github.com");
        assert.strictEqual(missing?.owner, "octo-org");
        assert.isNull(missing?.facts);
        yield* origins.origin("/work/app");
        assert.strictEqual((yield* Ref.get(calls)).length, 1);
        yield* TestClock.adjust("11 minutes");
        yield* origins.origin("/work/app");
        assert.strictEqual((yield* Ref.get(calls)).length, 2);
      }).pipe(Effect.provide(makeLayer(() => null, calls)));
    }),
  );

  it.effect("names a fork by its own remote, not the upstream its identity follows", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const origins = yield* RepositoryOrigin.RepositoryOrigin;
        assert.deepStrictEqual(yield* origins.origin("/work/fork"), {
          provider: github,
          host: "github.com",
          owner: "acme",
          name: "widgets",
          facts: PRIVATE_USER,
        });
        assert.deepStrictEqual(yield* Ref.get(calls), ["github.com acme/widgets"]);
      }).pipe(Effect.provide(makeLayer(() => PRIVATE_USER, calls)));
    }),
  );

  it.effect("asks no host for an unknown forge or a folder without a remote", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const origins = yield* RepositoryOrigin.RepositoryOrigin;
        assert.deepStrictEqual(yield* origins.origin("/work/elsewhere"), {
          provider: SourceControlProviderKind.make("unknown"),
          host: "git.example.test",
          facts: null,
        });
        assert.isNull(yield* origins.origin("/work/plain"));
        assert.deepStrictEqual(yield* Ref.get(calls), []);
      }).pipe(Effect.provide(makeLayer(() => PRIVATE_USER, calls)));
    }),
  );
});
