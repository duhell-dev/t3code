/**
 * duHell fork: every thread names one backup account, the provider instance it moves to when its
 * own refuses work. Pure rules for which instance may be one; ProviderFailover.ts decides when a
 * thread moves, threadBackup/ThreadBackup.tla models both.
 */
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { isPaidProvider } from "@t3tools/shared/paidProvider";
import * as DateTime from "effect/DateTime";

import { usageExhaustedUntilMs, type RunExhaustion } from "./ProviderFailover.ts";

/** What makes an instance unusable for a thread right now. */
export interface Unusable {
  readonly reason: string;
  /** It ends at a reset, without anybody doing something. */
  readonly passes: boolean;
  /** When it ends, for one that passes. */
  readonly untilMs?: number;
}

export interface AccountsInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  /** The refusal still standing for an instance and model, from its failed runs. */
  readonly exhaustion: (instanceId: string, model: string) => RunExhaustion | undefined;
  readonly nowMs: number;
}

export type BackupThread = Pick<
  OrchestrationV2AppThread,
  "projectId" | "providerInstanceId" | "modelSelection" | "backupProviderInstanceId"
>;

const offersModel = (provider: ServerProvider, model: string) =>
  provider.models.some((candidate) => candidate.slug === model);

const until = (untilMs: number) => DateTime.formatIso(DateTime.makeUnsafe(untilMs));

/** Why this thread cannot work on `instanceId` now, or null. */
export function accountProblem(
  input: AccountsInput,
  thread: BackupThread,
  instanceId: ProviderInstanceId,
): Unusable | null {
  const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) return { reason: "does not exist here", passes: false };
  if (
    !provider.enabled ||
    !provider.installed ||
    provider.status === "disabled" ||
    !resolveProjectProviderInstanceEnabled(input.settings, thread.projectId, instanceId)
  ) {
    return { reason: "is turned off here", passes: false };
  }
  if (provider.auth.status === "unauthenticated") return { reason: "is signed out", passes: false };
  const model = thread.modelSelection.model;
  const refused = input.exhaustion(instanceId, model);
  const untilMs = Math.max(
    refused?.untilMs ?? 0,
    usageExhaustedUntilMs(provider, input.nowMs, model) ?? 0,
  );
  if (untilMs > input.nowMs) {
    return refused?.cause === "authentication"
      ? { reason: "is signed out", passes: false }
      : {
          reason: `is full until ${until(untilMs)}`,
          // A payment comes from a person, however often the server looks.
          passes: refused?.cause !== "billing" && refused?.cause !== "subscription_past_due",
          untilMs,
        };
  }
  return null;
}

/** Why `instanceId` cannot be this thread's backup, or null when it can. */
export function backupProblem(
  input: AccountsInput,
  thread: BackupThread,
  instanceId: ProviderInstanceId,
): string | null {
  if (instanceId === thread.providerInstanceId) {
    return "is the account this thread already runs on";
  }
  const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
  const own = input.providers.find(
    (candidate) => candidate.instanceId === thread.providerInstanceId,
  );
  if (provider !== undefined && own !== undefined) {
    if (provider.driver !== own.driver) return "runs another agent than this thread";
    const model = thread.modelSelection.model;
    // A model its own account does not list either is a custom one; nothing says who has it.
    if (offersModel(own, model) && !offersModel(provider, model)) return `does not offer ${model}`;
  }
  if (
    provider !== undefined &&
    isPaidProvider(provider) &&
    !input.settings.providerFailoverAllowPaid
  ) {
    return "bills per request, and paid accounts are not allowed as a backup here";
  }
  return accountProblem(input, thread, instanceId)?.reason ?? null;
}

/** Only a person spends money, so an account that is not known to be a plan is never picked. */
export const isPlan = (input: Pick<AccountsInput, "providers">, instanceId: string): boolean =>
  input.providers.some(
    (provider) => provider.instanceId === instanceId && !isPaidProvider(provider),
  );

/**
 * The backup a thread gets when nobody chose one: a usable plan. An instance with its own
 * endpoint can run another model behind the same name, so it has to be set.
 */
export function pickBackup(input: AccountsInput, thread: BackupThread): ProviderInstanceId | null {
  return (
    input.providers.find(
      (provider) =>
        !isPaidProvider(provider) &&
        provider.auth.type !== "customEndpoint" &&
        backupProblem(input, thread, provider.instanceId) === null,
    )?.instanceId ?? null
  );
}

/** When the first of the thread's accounts opens again by itself, or null when none does. */
export function opensAtMs(input: AccountsInput, thread: BackupThread): number | null {
  const opens = [thread.providerInstanceId, thread.backupProviderInstanceId].flatMap(
    (instanceId) => {
      const problem = instanceId == null ? null : accountProblem(input, thread, instanceId);
      return problem?.passes === true && problem.untilMs !== undefined ? [problem.untilMs] : [];
    },
  );
  return opens.length === 0 ? null : Math.min(...opens);
}

/** Whether the thread's account or its backup works, or will after a reset. */
export const goesOnByItself = (input: AccountsInput, thread: BackupThread): boolean =>
  [thread.providerInstanceId, thread.backupProviderInstanceId].some((instanceId) => {
    if (instanceId == null) return false;
    const problem = accountProblem(input, thread, instanceId);
    if (problem !== null) return problem.passes;
    return (
      instanceId === thread.providerInstanceId || backupProblem(input, thread, instanceId) === null
    );
  });

/**
 * The thread after its account changed outside a failover (a person's pick, a queued message with
 * its own model). Landing on the backup makes the account it left the backup, unless that one
 * may cost money. A request to move is over: it was made on the account the thread has left.
 */
export function withAccountChange<Thread extends OrchestrationV2AppThread>(
  before: Pick<OrchestrationV2AppThread, "providerInstanceId">,
  after: Thread,
  isPlan: (instanceId: string) => boolean,
): Thread {
  if (after.providerInstanceId === before.providerInstanceId) return after;
  return {
    ...after,
    ...(after.backupSwitchRunId == null ? {} : { backupSwitchRunId: null }),
    ...(after.backupProviderInstanceId === after.providerInstanceId
      ? {
          backupProviderInstanceId: isPlan(before.providerInstanceId)
            ? before.providerInstanceId
            : null,
        }
      : {}),
  };
}
