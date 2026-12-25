import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeIsRepositoryStarred, makeStarRepository } from "./driver.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import { makeRepositoryFacts } from "./repositoryFacts.ts";

describe("starred", () => {
  it.effect("checks and stars only a valid repository, true only on 204", () => {
    const paths: Array<string> = [];
    const starred = new Set(["user/starred/pingdotgg/t3code"]);
    const api = Layer.mock(GitHubRest.GitHubRest)({
      rest: (input) => {
        paths.push(`${input.method ?? "GET"} ${input.path}`);
        return starred.has(input.path)
          ? Effect.succeed({
              status: 204,
              headers: {},
              body: "",
              truncated: false,
              invalidUtf8: false,
            })
          : Effect.fail(
              new GitHubRequestPolicy.GitHubApiNotFoundError({
                host: input.host,
                operation: input.operation,
              }),
            );
      },
    });
    return Effect.gen(function* () {
      const isStarred = yield* makeIsRepositoryStarred;
      const star = yield* makeStarRepository;
      assert.isTrue(yield* isStarred("github.com", "pingdotgg/t3code"));
      assert.isFalse(yield* isStarred("github.com", "pingdotgg/uploadthing"));
      assert.isFalse(yield* isStarred("github.com", "pingdotgg/t3code/../../user"));
      assert.isFalse(yield* isStarred("github.com", "../repos"));
      assert.isTrue(yield* star("github.com", "pingdotgg/t3code"));
      assert.isFalse(yield* star("github.com", "pingdotgg/uploadthing"));
      assert.isFalse(yield* star("github.com", "pingdotgg/t3code/../../user"));
      assert.isFalse(yield* star("github.com", "../repos"));
      assert.deepStrictEqual(paths, [
        "GET user/starred/pingdotgg/t3code",
        "GET user/starred/pingdotgg/uploadthing",
        "PUT user/starred/pingdotgg/t3code",
        "PUT user/starred/pingdotgg/uploadthing",
      ]);
    }).pipe(Effect.provide(api));
  });
});

describe("repositoryFacts", () => {
  const ok = (body: unknown) =>
    Effect.succeed({
      status: 200,
      headers: {},
      body: JSON.stringify(body),
      truncated: false,
      invalidUtf8: false,
    });
  const notFound = (input: GitHubRest.GitHubRestInput) =>
    Effect.fail(
      new GitHubRequestPolicy.GitHubApiNotFoundError({
        host: input.host,
        operation: input.operation,
      }),
    );

  it.effect("reads visibility and owner, and owns only the viewer's own repositories", () => {
    const repositories: Record<string, unknown> = {
      "repos/octocat/widgets": {
        private: true,
        visibility: "private",
        owner: { login: "Octocat", type: "User" },
      },
      "repos/acme/widgets": { private: false, owner: { login: "acme", type: "User" } },
      "repos/octo-org/app": {
        private: true,
        visibility: "internal",
        owner: { login: "octo-org", type: "Organization" },
      },
    };
    const api = Layer.mock(GitHubRest.GitHubRest)({
      rest: (input) =>
        input.path === "user"
          ? ok({ login: "octocat" })
          : input.path in repositories
            ? ok(repositories[input.path])
            : notFound(input),
    });
    return Effect.gen(function* () {
      const facts = yield* makeRepositoryFacts;
      assert.deepStrictEqual(yield* facts("github.com", "octocat/widgets"), {
        visibility: "private",
        ownerKind: "user",
        ownedByViewer: true,
      });
      assert.deepStrictEqual(yield* facts("github.com", "acme/widgets"), {
        visibility: "public",
        ownerKind: "user",
        ownedByViewer: false,
      });
      assert.deepStrictEqual(yield* facts("github.com", "octo-org/app"), {
        visibility: "internal",
        ownerKind: "organization",
        ownedByViewer: false,
      });
      assert.isNull(yield* facts("github.com", "acme/missing"));
      assert.isNull(yield* facts("github.com", "acme/widgets/../../user"));
    }).pipe(Effect.provide(api));
  });

  it.effect("still answers when the account has no user, as with an app token", () => {
    const api = Layer.mock(GitHubRest.GitHubRest)({
      rest: (input) =>
        input.path === "user"
          ? notFound(input)
          : ok({ private: false, visibility: "public", owner: { login: "acme", type: "User" } }),
    });
    return Effect.gen(function* () {
      const facts = yield* makeRepositoryFacts;
      assert.deepStrictEqual(yield* facts("github.com", "acme/widgets"), {
        visibility: "public",
        ownerKind: "user",
        ownedByViewer: false,
      });
    }).pipe(Effect.provide(api));
  });
});
