/**
 * duHell fork: which accounts refused a run, and until when. Kept in memory so a thread that
 * already moved on still tells the others; the failover worker fills it, and reads the failed
 * runs back after a restart. Shared with the tool that sets a thread's backup.
 */
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";

import {
  isRefusalDisproved,
  isRefusalLifted,
  usageFreeAtMs,
  usageReadAtMs,
  type RunExhaustion,
} from "./ProviderFailover.ts";

const make = () => {
  const refusals = new Map<string, ReadonlyArray<RunExhaustion>>();
  /**
   * Per account and model, when the latest run that completed there started. Kept beside the
   * refusals, not taken off them: a look at the refused thread notes its refusal again.
   */
  const worked = new Map<string, ReadonlyMap<string, number>>();
  const isDisproved = (refusal: RunExhaustion) =>
    [...(worked.get(refusal.instanceId) ?? [])].some(([model, startedAtMs]) =>
      isRefusalDisproved(refusal, { model, startedAtMs }),
    );
  return {
    note: (refusal: RunExhaustion, nowMs: number) => {
      if (refusal.untilMs <= nowMs) return;
      const others = (refusals.get(refusal.instanceId) ?? []).filter(
        (known) => known.untilMs > nowMs && known.runId !== refusal.runId,
      );
      refusals.set(refusal.instanceId, [...others, refusal]);
    },
    /** Notes a completed run; true when it disproves a refusal that stood until now. */
    completed: (
      run: Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection" | "startedAt">,
      nowMs: number,
    ): boolean => {
      if (run.startedAt === null) return false;
      const startedAtMs = DateTime.toEpochMillis(run.startedAt);
      const { model } = run.modelSelection;
      const known = worked.get(run.providerInstanceId);
      if ((known?.get(model) ?? 0) >= startedAtMs) return false;
      const stood = (refusals.get(run.providerInstanceId) ?? []).filter(
        (refusal) => refusal.untilMs > nowMs && !isDisproved(refusal),
      );
      worked.set(run.providerInstanceId, new Map(known).set(model, startedAtMs));
      return stood.some(isDisproved);
    },
    /**
     * The longest refusal that still stands for `model`; a newer reading or a run that completed
     * since can lift one.
     */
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
        .filter(
          (refusal) =>
            refusal.untilMs > nowMs && !isRefusalLifted(refusal, reading) && !isDisproved(refusal),
        )
        .toSorted((left, right) => right.untilMs - left.untilMs)[0];
    },
  };
};

export class ProviderAccountRefusals extends Context.Service<
  ProviderAccountRefusals,
  ReturnType<typeof make>
>()("t3/orchestration-v2/ProviderAccountRefusals") {}

export const layer = Layer.sync(ProviderAccountRefusals, make);
