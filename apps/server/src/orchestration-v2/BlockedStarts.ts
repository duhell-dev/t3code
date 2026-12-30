/**
 * duHell fork: a delegate's or schedule's start waits in DelegateLaunches while its account is
 * full. It has not failed there, so the failover worker, which acts on failed runs, never saw it
 * and the run waited for the reset with a free backup beside it. This says when such a start
 * should end as refused by its account; the worker then moves it like any other.
 */
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAccountRefusals from "./ProviderAccountRefusals.ts";
import {
  accountProblem,
  backupProblem,
  pickBackup,
  standingBackup,
  type AccountsInput,
} from "./ThreadBackup.ts";

/** Longer than a start waits only for its turn, so an account that still takes work keeps it. */
const LOOK_EVERY = Duration.seconds(15);

export class BlockedStarts extends Context.Service<
  BlockedStarts,
  {
    /**
     * Ends once the waiting run's account is full until a reset while the thread's backup works,
     * with that reset. Never fails: a look that cannot read leaves the run waiting.
     */
    readonly refused: (threadId: ThreadId, runId: RunId) => Effect.Effect<{ resetAt: string }>;
  }
>()("t3/orchestration-v2/BlockedStarts") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const refusals = yield* ProviderAccountRefusals.ProviderAccountRefusals;

  const look = Effect.fn("BlockedStarts.look")(function* (threadId: ThreadId, runId: RunId) {
    const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runIds: [runId],
    });
    // The worker leaves these threads alone, so a refusal would only end the run.
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.settledOverride === "settled" ||
      isProviderNativeSubagentThread(thread) ||
      runs[0]?.providerInstanceId !== thread.providerInstanceId
    ) {
      return null;
    }
    const providers = yield* providerRegistry.getProviders;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const input: AccountsInput = {
      providers,
      settings: yield* settings.getSettings,
      exhaustion: (instanceId, model) => refusals.standing(providers, nowMs, instanceId, model),
      nowMs,
    };
    const problem = accountProblem(input, thread, thread.providerInstanceId);
    if (problem?.passes !== true || problem.untilMs === undefined) return null;
    const backup = standingBackup(input, thread) ?? pickBackup(input, thread);
    if (backup === null || backupProblem(input, thread, backup) !== null) return null;
    return { resetAt: DateTime.formatIso(DateTime.makeUnsafe(problem.untilMs)) };
  });

  return BlockedStarts.of({
    refused: Effect.fnUntraced(function* (threadId, runId) {
      while (true) {
        yield* Effect.sleep(LOOK_EVERY);
        const refusal = yield* look(threadId, runId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.blocked-start.look-failed", {
              threadId,
              runId,
              cause,
            }).pipe(Effect.as(null)),
          ),
        );
        if (refusal !== null) return refusal;
      }
    }),
  });
});

export const layer = Layer.effect(BlockedStarts, make);
