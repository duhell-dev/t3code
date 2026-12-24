import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSettings from "../serverSettings.ts";

/** Turns of a project that strips agent credits on merge give the agent none to add either. */
export const withAgentAttribution =
  (serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>) =>
  (
    runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
  ): ProviderAdapter.ProviderAdapterSessionRuntime => {
    if (Option.isNone(serverSettings)) return runtime;
    const hidesCredits = <
      Input extends Pick<ProviderAdapter.ProviderAdapterTurnInput, "appThread">,
    >(
      input: Input,
    ) =>
      serverSettings.value.getSettings.pipe(
        Effect.map((settings) =>
          resolveProjectSettings(settings, input.appThread.projectId).settings
            .removeAgentCreditsOnMerge
            ? { ...input, hideAgentAttribution: true }
            : input,
        ),
        Effect.orElseSucceed(() => input),
      );
    const { startTurn, resumeTurn, compactThread } = runtime;
    return {
      ...runtime,
      startTurn: (input) => Effect.flatMap(hidesCredits(input), startTurn),
      ...(resumeTurn === undefined
        ? {}
        : { resumeTurn: (input) => Effect.flatMap(hidesCredits(input), resumeTurn) }),
      ...(compactThread === undefined
        ? {}
        : { compactThread: (input) => Effect.flatMap(hidesCredits(input), compactThread) }),
    };
  };
