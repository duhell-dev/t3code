import {
  SourceControlSignInError,
  type SourceControlProviderKind,
  type SourceControlRepositoryFacts,
} from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  defineSourceControlDriver,
  withOwnServices,
  type SourceControlSignIn,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import { definition } from "../shared/definition.ts";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubMediaFetch from "./gitHubMediaFetch.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubHttpClient from "./GitHubHttpClient.ts";
import * as GitHubIssueTracker from "./GitHubIssueTracker.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

// `GitHubRest.layerWithDependencies` carries the quota reserve every GitHub reader shares, so it
// must be built once; the driver is.
const services = GitHubPullRequestApi.layer.pipe(
  Layer.provideMerge(GitHubAppAccess.layer),
  Layer.provideMerge(GitHubRest.layerWithDependencies),
  Layer.provideMerge(GitHubHttpClient.layer),
);

const makeSignIn = Effect.gen(function* () {
  const appSignIn = yield* GitHubAppSignIn.GitHubAppSignIn;
  const appAccess = yield* GitHubAppAccess.GitHubAppAccess;
  const kind: SourceControlProviderKind = definition.kind;
  return {
    start: appSignIn.start,
    wait: (host) =>
      appSignIn.wait(host).pipe(
        Effect.andThen(
          appAccess.viewer(host).pipe(
            Effect.mapError(
              (cause) =>
                new SourceControlSignInError({
                  provider: kind,
                  host,
                  reason: "failed",
                  detail: "Signed in, but GitHub would not say which account it belongs to.",
                  cause,
                }),
            ),
          ),
        ),
        Effect.map((account) => ({ account })),
      ),
    cancel: appSignIn.cancel,
    access: appAccess.reach,
  } satisfies SourceControlSignIn;
});

const starredPath = (repository: string) => {
  const segments = repository.split("/");
  // "." and ".." survive encoding and would normalize the URL out of user/starred.
  return segments.length === 2 && segments.every((segment) => !["", ".", ".."].includes(segment))
    ? `user/starred/${segments.map(encodeURIComponent).join("/")}`
    : undefined;
};

// Only 204 means starred. Tokens without star access, a missing login, and 404 all read as false.
export const makeIsRepositoryStarred = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  return Effect.fn("GitHubDriver.isRepositoryStarred")(
    function* (host: string, repository: string) {
      const path = starredPath(repository);
      if (path === undefined) return false;
      const response = yield* api.rest({
        host,
        operation: "isRepositoryStarred",
        path,
        allowReserve: false,
      });
      return response.status === 204;
    },
    Effect.orElseSucceed(() => false),
  );
});

// False on any failure, such as a token or app sign-in without permission to star.
export const makeStarRepository = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  return Effect.fn("GitHubDriver.starRepository")(
    function* (host: string, repository: string) {
      const path = starredPath(repository);
      if (path === undefined) return false;
      const response = yield* api.rest({ host, operation: "starRepository", method: "PUT", path });
      return response.status === 204;
    },
    Effect.orElseSucceed(() => false),
  );
});

const decodeRepositoryFacts = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      private: Schema.Boolean,
      // Absent on older GitHub Enterprise servers, which know only public and private.
      visibility: Schema.optional(Schema.String),
      owner: Schema.Struct({ login: Schema.String, type: Schema.String }),
    }),
  ),
);
const decodeViewer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ login: Schema.String })),
);

// Null on any failure: a missing sign-in, a repository the account cannot see, or an app token
// that has no user. Only the account's own login makes a repository the viewer's.
export const makeRepositoryFacts = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  return Effect.fn("GitHubDriver.repositoryFacts")(
    function* (host: string, repository: string) {
      const segments = repository.split("/");
      if (segments.length !== 2 || segments.some((segment) => ["", ".", ".."].includes(segment))) {
        return null;
      }
      const response = yield* api.rest({
        host,
        operation: "getRepositoryFacts",
        path: `repos/${segments.map(encodeURIComponent).join("/")}`,
        allowReserve: false,
      });
      const decoded = decodeRepositoryFacts(response.body);
      if (response.status !== 200 || Option.isNone(decoded)) return null;
      const { owner, visibility } = decoded.value;
      const viewer = yield* api.rest({ host, operation: "getViewer", path: "user" }).pipe(
        Effect.map((answer) =>
          answer.status === 200 ? Option.getOrNull(decodeViewer(answer.body)) : null,
        ),
        Effect.orElseSucceed(() => null),
      );
      const ownerKind = owner.type === "Organization" ? "organization" : "user";
      return {
        visibility:
          visibility === "internal" || visibility === "public" || visibility === "private"
            ? visibility
            : decoded.value.private
              ? "private"
              : "public",
        ownerKind,
        ownedByViewer:
          ownerKind === "user" &&
          viewer !== null &&
          viewer.login.toLowerCase() === owner.login.toLowerCase(),
      } satisfies SourceControlRepositoryFacts;
    },
    Effect.orElseSucceed(() => null),
  );
});

const makeInstance = Effect.gen(function* () {
  const mediaHttpClient = yield* HttpClient.HttpClient;
  return yield* withOwnServices(
    Effect.all({
      sourceControl: GitHubSourceControlProvider.make,
      discovery: GitHubSourceControlProvider.makeDiscovery,
      pullRequests: GitHubPullRequestProvider.make,
      issues: GitHubIssueTracker.make,
      fetchMedia: GitHubMediaFetch.make.pipe(
        Effect.provideService(HttpClient.HttpClient, mediaHttpClient),
      ),
      signIn: makeSignIn,
      isRepositoryStarred: makeIsRepositoryStarred,
      starRepository: makeStarRepository,
      repositoryFacts: makeRepositoryFacts,
      agentEnvironment: GitHubAgentEnvironment.make,
    }),
    services,
  );
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: makeInstance,
});
