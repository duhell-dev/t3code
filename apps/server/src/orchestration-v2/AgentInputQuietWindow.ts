import { MAX_AGENT_INPUT_QUIET_SECONDS } from "@t3tools/contracts/settings";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** However often siblings keep it open, a held input starts its run by then. */
export const AGENT_INPUT_MAX_HOLD_MS = MAX_AGENT_INPUT_QUIET_SECONDS * 1_000;

/**
 * When an idle thread's collected agent input starts its run, or null to start it now.
 * Each new input moves the start a quiet period on; running siblings of a delegated
 * completion keep it waiting, both only up to the cap after the first input arrived.
 */
export function agentInputHoldUntil(input: {
  readonly quietMs: number;
  readonly nowMs: number;
  readonly firstHeldAtMs: number | undefined;
  readonly threadIdle: boolean;
  readonly siblingsRunning: boolean;
}): number | null {
  if (input.quietMs <= 0 || !input.threadIdle) return null;
  const capAtMs = (input.firstHeldAtMs ?? input.nowMs) + AGENT_INPUT_MAX_HOLD_MS;
  const dueAtMs = input.siblingsRunning ? capAtMs : Math.min(input.nowMs + input.quietMs, capAtMs);
  return dueAtMs > input.nowMs ? dueAtMs : null;
}

/**
 * Holds a delegated completion to an idle thread until its quiet window ends, so siblings
 * finishing meanwhile join the same delivery and one run answers them all. Any new run on
 * the thread, like a person's message, releases it at once.
 */
export const makeAgentInputQuietWindow = (services: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly requests: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
}) => {
  const { threads, requests } = services;
  // Completions an idle thread is collecting, per delivery; `token` names the latest timer.
  const quietHolds = new Map<
    string,
    { readonly firstHeldAtMs: number; readonly token: number; readonly released: boolean }
  >();
  return {
    holds: Effect.fn("AgentInputQuietWindow.holds")(function* (
      key: string,
      request: ProviderContinuationRequests.ProviderContinuationRequest,
      taskIds: ReadonlyArray<string>,
    ) {
      const parentRunId = request.delegatedCompletion?.parentRunId;
      if (parentRunId === undefined) return false;
      const existing = quietHolds.get(key);
      if (existing?.released === true) {
        quietHolds.delete(key);
        return false;
      }
      const quietSeconds = yield* services.serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.agentInputQuietSeconds),
        Effect.orElseSucceed(() => 0),
      );
      if (quietSeconds <= 0) return false;
      const projection = yield* threads.getThreadRecords(request.threadId, ["runs", "subagents"], {
        subagentRunIds: [parentRunId],
      });
      const nowMs = yield* Clock.currentTimeMillis;
      const dueAtMs = agentInputHoldUntil({
        quietMs: quietSeconds * 1_000,
        nowMs,
        firstHeldAtMs: existing?.firstHeldAtMs,
        threadIdle: !projection.runs.some(
          (run) => run.status === "queued" || ThreadManagementService.isActiveRun(run),
        ),
        siblingsRunning: projection.subagents.some(
          (task) =>
            task.runId === parentRunId &&
            !taskIds.includes(task.id) &&
            (task.status === "pending" || task.status === "running"),
        ),
      });
      if (dueAtMs === null) {
        quietHolds.delete(key);
        return false;
      }
      const token = (existing?.token ?? 0) + 1;
      quietHolds.set(key, {
        firstHeldAtMs: existing?.firstHeldAtMs ?? nowMs,
        token,
        released: false,
      });
      const runStarted = threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "run.created" && event.threadId === request.threadId,
        ),
        Stream.runHead,
        Effect.ignore,
      );
      yield* runStarted.pipe(
        Effect.timeoutOrElse({
          duration: `${dueAtMs - nowMs} millis`,
          orElse: () => Effect.void,
        }),
        Effect.andThen(
          Effect.suspend(() => {
            const current = quietHolds.get(key);
            if (current?.token !== token) return Effect.void;
            quietHolds.set(key, { ...current, released: true });
            return requests.offer(request);
          }),
        ),
        Effect.forkScoped,
      );
      return true;
    }),
  };
};
