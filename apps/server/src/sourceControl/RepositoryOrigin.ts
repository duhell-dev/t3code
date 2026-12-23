import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  SourceControlProviderKind,
  type SourceControlRepositoryFacts,
  type SourceControlRepositoryOrigin,
} from "@t3tools/contracts/sourceControl";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

// Visibility and owners rarely change; a panel showing them must never ask the host on a timer.
const FACTS_TTL = Duration.hours(6);
// Retried sooner, so a sign-in made after a miss shows within minutes.
const MISSING_FACTS_TTL = Duration.minutes(10);
const FACTS_TIMEOUT = Duration.seconds(15);

/** Which repository a checkout's remote names, and what its host says about it. */
export class RepositoryOrigin extends Context.Service<
  RepositoryOrigin,
  {
    readonly origin: (cwd: string) => Effect.Effect<SourceControlRepositoryOrigin | null>;
  }
>()("t3/sourceControl/RepositoryOrigin") {}

/** The web host of a remote, which an SSH alias in the remote URL may hide. */
function repositoryHost(identity: RepositoryIdentity): string | undefined {
  if (identity.webUrl !== undefined) {
    try {
      return new URL(identity.webUrl).host.toLowerCase();
    } catch {
      // Fall back to the remote URL.
    }
  }
  return parseGitRemoteHost(identity.locator.remoteUrl)?.hostname ?? undefined;
}

interface Remote {
  readonly provider: SourceControlProviderKind;
  readonly host: string | undefined;
  readonly owner: string | undefined;
  readonly name: string | undefined;
  readonly webUrl: string | undefined;
}

/**
 * The repository the checkout's own remote names. A fork's identity is its upstream, so pull
 * requests land there, but the checkout itself lives in `origin`, its own copy.
 */
function ownRemote(identity: RepositoryIdentity): Remote {
  const own = identity.origin;
  if (own?.remoteUrl !== undefined) {
    const segments = (own.displayName ?? "").split("/").filter((segment) => segment.length > 0);
    return {
      provider: SourceControlProviderKind.make(
        sourceControlDefinitions.recognizeRemote(own.remoteUrl)?.kind ?? "unknown",
      ),
      host: parseGitRemoteHost(own.remoteUrl)?.hostname ?? undefined,
      owner: segments.length >= 2 ? segments[0] : undefined,
      name: segments.length >= 2 ? segments.at(-1) : undefined,
      webUrl: undefined,
    };
  }
  return {
    provider: identity.provider ?? SourceControlProviderKind.make("unknown"),
    host: repositoryHost(identity),
    owner: identity.owner,
    name: identity.name,
    webUrl: identity.webUrl,
  };
}

export const make = Effect.gen(function* () {
  const identities = yield* RepositoryIdentityResolver;
  const drivers = yield* SourceControlDrivers;

  const facts = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const [provider = "", host = "", repository = ""] = key.split("\n");
        const driver = yield* drivers.get(SourceControlProviderKind.make(provider));
        if (driver?.repositoryFacts === undefined) return null;
        return yield* driver
          .repositoryFacts(host, repository)
          .pipe(Effect.timeoutOption(FACTS_TIMEOUT), Effect.map(Option.getOrNull));
      }).pipe(Effect.orElseSucceed((): SourceControlRepositoryFacts | null => null)),
    {
      capacity: 256,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? FACTS_TTL : MISSING_FACTS_TTL,
    },
  );

  return RepositoryOrigin.of({
    origin: Effect.fn("RepositoryOrigin.origin")(function* (cwd) {
      const identity = yield* identities.resolve(cwd).pipe(Effect.orElseSucceed(() => null));
      if (identity === null) return null;
      const { provider, host, owner, name, webUrl } = ownRemote(identity);
      const known =
        provider !== "unknown" && host !== undefined && owner !== undefined && name !== undefined;
      return {
        provider,
        ...(host === undefined ? {} : { host }),
        ...(owner === undefined ? {} : { owner }),
        ...(name === undefined ? {} : { name }),
        ...(webUrl === undefined ? {} : { webUrl }),
        facts: known
          ? yield* Cache.get(facts, [provider, host, `${owner}/${name}`].join("\n"))
          : null,
      } satisfies SourceControlRepositoryOrigin;
    }),
  });
});

export const layer = Layer.effect(RepositoryOrigin, make);
