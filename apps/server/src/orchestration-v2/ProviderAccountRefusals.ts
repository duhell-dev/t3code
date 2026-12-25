/**
 * duHell fork: which accounts refused a run, and until when. Kept in memory so a thread that
 * already moved on still tells the others; the failover worker fills it, and reads the failed
 * runs back after a restart. Shared with the tool that sets a thread's backup.
 */
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import {
  isRefusalLifted,
  usageFreeAtMs,
  usageReadAtMs,
  type RunExhaustion,
} from "./ProviderFailover.ts";

const make = () => {
  const refusals = new Map<string, ReadonlyArray<RunExhaustion>>();
  return {
    note: (refusal: RunExhaustion, nowMs: number) => {
      if (refusal.untilMs <= nowMs) return;
      const others = (refusals.get(refusal.instanceId) ?? []).filter(
        (known) => known.untilMs > nowMs && known.runId !== refusal.runId,
      );
      refusals.set(refusal.instanceId, [...others, refusal]);
    },
    /** The longest refusal that still stands for `model`; a newer reading can lift one. */
    standing: (
      providers: ReadonlyArray<ServerProvider>,
      nowMs: number,
      instanceId: string,
      model: string,
    ): RunExhaustion | undefined => {
      const known = refusals.get(instanceId);
      if (known === undefined) return undefined;
      const provider = providers.find((candidate) => candidate.instanceId === instanceId);
      const reading = {
        readAtMs: usageReadAtMs(provider),
        freeAtMs: usageFreeAtMs(provider, model),
      };
      return known
        .filter((refusal) => refusal.untilMs > nowMs && !isRefusalLifted(refusal, reading))
        .toSorted((left, right) => right.untilMs - left.untilMs)[0];
    },
  };
};

export class ProviderAccountRefusals extends Context.Service<
  ProviderAccountRefusals,
  ReturnType<typeof make>
>()("t3/orchestration-v2/ProviderAccountRefusals") {}

export const layer = Layer.sync(ProviderAccountRefusals, make);
