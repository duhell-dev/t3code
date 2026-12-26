/**
 * duHell fork: the `backup` part of t3_thread_configure. Anyone who may change a thread's account
 * may set its backup, whatever the thread is doing and without waking it; only a thread itself can
 * ask to move to it.
 */
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderAccountRefusals from "../orchestration-v2/ProviderAccountRefusals.ts";
import {
  backupProblem,
  isPlan,
  listedAccounts,
  standingBackup,
} from "../orchestration-v2/ThreadBackup.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveProviderInstanceRef } from "./providerInventory.ts";
import { dispatchFailure, newCommandId, readThread } from "./threadAccess.ts";

const refused = (message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));

export const configureBackup = Effect.fn("mcp.configureBackup")(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly providerInstance?: string | undefined;
  readonly switchNow?: boolean | undefined;
}) {
  const { threads, caller, projection } = yield* readThread(input.threadId, ["runs"], {
    runStatuses: ["running"],
  });
  const { thread, runs } = projection;
  if (input.switchNow === true && caller?.id !== thread.id) {
    return yield* refused(
      "Only a thread itself can ask to move to its backup. To move another thread, set its account with `modelSelection`.",
    );
  }
  if (input.providerInstance === undefined && input.switchNow !== true) {
    return yield* refused("`backup` needs `providerInstance`, `switchNow: true` or both.");
  }
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const settings = yield* Effect.flatMap(
    ServerSettings.ServerSettingsService,
    (service) => service.getSettings,
  ).pipe(Effect.orDie);
  const refusals = yield* Effect.serviceOption(ProviderAccountRefusals.ProviderAccountRefusals);
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const accounts = {
    providers,
    settings,
    exhaustion: (instanceId: string, model: string) =>
      Option.getOrUndefined(refusals)?.standing(providers, nowMs, instanceId, model),
    nowMs,
  };
  const backup =
    input.providerInstance === undefined
      ? standingBackup(accounts, thread)
      : yield* resolveProviderInstanceRef(providers, input.providerInstance);
  if (backup === null) return yield* refused("This thread has no backup yet. Set one first.");
  const listed = listedAccounts(accounts);
  // Money is a person's decision; on the list or already the backup, it was theirs.
  if (
    backup !== standingBackup(accounts, thread) &&
    !listed.includes(backup) &&
    !isPlan(accounts, backup)
  ) {
    return yield* refused(
      `${backup} may bill per request, and only a person makes such an account a backup. Pick a plan.`,
    );
  }
  const problem = backupProblem(accounts, thread, backup);
  if (problem !== null) {
    const plans = providers
      .map((provider) => provider.instanceId)
      .filter((instanceId) => isPlan(accounts, instanceId));
    const usable = (listed.length > 0 ? listed : plans).filter(
      (instanceId) => backupProblem(accounts, thread, instanceId) === null,
    );
    return yield* refused(
      `${backup} ${problem}, so it cannot be the backup. Usable now: ${usable.join(", ") || "none"}.`,
    );
  }
  // Naming the one the server gave makes it a choice too.
  if (
    backup !== thread.backupProviderInstanceId ||
    (input.providerInstance !== undefined && thread.backupChosen !== true)
  ) {
    yield* threads
      .dispatch({
        type: "thread.backup.set",
        commandId: yield* newCommandId(),
        threadId: thread.id,
        providerInstanceId: backup,
        chosen: true,
      })
      .pipe(Effect.mapError(dispatchFailure));
  }
  const configured = {
    threadId: thread.id,
    providerInstanceId: thread.providerInstanceId,
    backupProviderInstanceId: backup,
  };
  if (input.switchNow !== true) return configured;
  const run = runs.at(-1);
  if (run === undefined) return yield* refused("Only a running turn can ask to move.");
  yield* threads
    .dispatch({
      type: "thread.backup.request-switch",
      commandId: yield* newCommandId(),
      threadId: thread.id,
      runId: run.id,
    })
    .pipe(Effect.mapError(dispatchFailure));
  return {
    ...configured,
    message: `End your turn now. This thread then moves to ${backup} and you continue there. Background commands and native subagents of this session end; the next message lists them.`,
  };
});
