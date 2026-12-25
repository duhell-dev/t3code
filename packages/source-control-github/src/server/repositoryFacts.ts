import type { SourceControlRepositoryFacts } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GitHubRest from "./GitHubRest.ts";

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
