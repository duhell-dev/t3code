/**
 * duHell fork: one provider.switch attempt of the failover worker. The orchestrator refuses a
 * switch while the session still runs background agents or commands; that refusal is temporary,
 * so the thread shows a wait line and tries again under a fresh command id (a rejected id stays
 * rejected). Any other refusal is final and shows as an error line.
 */
import { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { failoverNoticeText } from "./ProviderFailover.ts";

/** The orchestrator's wording for every change it refuses because detaching would end work. */
const BACKGROUND_WORK_REJECTION = /still running background agents or commands/;

/** Back-off between attempts while background work runs; the last value repeats. */
const SWITCH_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000];

export const SWITCH_WAIT_SIGNAL = "provider-failover-wait";
export const SWITCH_FAILED_SIGNAL = "provider-failover-failed";

export type SwitchAttempt =
  | { readonly type: "switched" }
  | { readonly type: "waiting"; readonly retryAtMs: number }
  | { readonly type: "failed"; readonly reason: string };

export interface SwitchNotice {
  readonly signal: string;
  readonly title: string;
  readonly message: string;
  readonly level?: "error";
}

const rejectionText = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return String(error);
  const fields = error as { readonly cause?: unknown; readonly detail?: unknown };
  for (const value of [fields.cause, fields.detail]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return error instanceof Error ? error.message : String(error);
};

/** Whether a selection change was refused only because background work still runs. */
export const isBackgroundWorkRefusal = (error: unknown): boolean =>
  BACKGROUND_WORK_REJECTION.test(rejectionText(error));

export const makeSwitchAttempts = () => {
  // Key (signal and failed run) -> the waiting switch. In memory: after a restart the next
  // attempt starts a new wait under a new command id.
  const waiting = new Map<
    string,
    { readonly threadId: string; readonly attempts: number; readonly retryAtMs: number }
  >();
  const nudged = new Set<string>();

  const settle = (
    input: { readonly key: string; readonly threadId: string; readonly nowMs: number },
    attempts: number,
    result: Result.Result<unknown, unknown>,
  ): SwitchAttempt => {
    if (Result.isSuccess(result)) {
      waiting.delete(input.key);
      return { type: "switched" };
    }
    const reason = rejectionText(result.failure);
    if (!isBackgroundWorkRefusal(result.failure)) {
      waiting.delete(input.key);
      return { type: "failed", reason };
    }
    const delay = SWITCH_RETRY_DELAYS_MS[Math.min(attempts, SWITCH_RETRY_DELAYS_MS.length) - 1]!;
    const retryAtMs = input.nowMs + delay;
    waiting.set(input.key, { threadId: input.threadId, attempts, retryAtMs });
    return { type: "waiting", retryAtMs };
  };

  /**
   * Dispatches the switch under a fresh command id unless a wait is not due yet. Writes the wait
   * line once per wait (`waitNoticed`: the thread already shows it) and the error line on a final
   * refusal.
   */
  const attempt = Effect.fn("ProviderFailoverSwitch.attempt")(function* <E1, E2>(input: {
    readonly key: string;
    readonly threadId: string;
    readonly commandPrefix: string;
    readonly nowMs: number;
    readonly from: string;
    readonly to: string;
    readonly waitNoticed: boolean;
    readonly dispatch: (commandId: CommandId) => Effect.Effect<unknown, E1>;
    readonly notice: (notice: SwitchNotice) => Effect.Effect<unknown, E2>;
  }) {
    const current = waiting.get(input.key);
    if (current !== undefined && current.retryAtMs > input.nowMs && !nudged.has(input.threadId)) {
      const notDue: SwitchAttempt = { type: "waiting", retryAtMs: current.retryAtMs };
      return notDue;
    }
    nudged.delete(input.threadId);
    const attempts = (current?.attempts ?? 0) + 1;
    const result = yield* Effect.result(
      input.dispatch(CommandId.make(`${input.commandPrefix}:${input.nowMs}:${attempts}`)),
    );
    const outcome = settle(input, attempts, result);
    if (outcome.type === "failed") {
      yield* Effect.logWarning("orchestration-v2.provider-failover.switch-refused", {
        threadId: input.threadId,
        to: input.to,
        reason: outcome.reason,
      });
      yield* input.notice({
        signal: SWITCH_FAILED_SIGNAL,
        title: "Provider failover failed",
        level: "error",
        message: failoverNoticeText({ type: "failed", to: input.to, reason: outcome.reason }),
      });
    } else if (outcome.type === "waiting" && attempts === 1) {
      yield* Effect.logInfo("orchestration-v2.provider-failover.switch-waits", {
        threadId: input.threadId,
        to: input.to,
      });
      if (!input.waitNoticed) {
        yield* input.notice({
          signal: SWITCH_WAIT_SIGNAL,
          title: "Provider failover waiting",
          message: failoverNoticeText({ type: "wait", from: input.from, to: input.to }),
        });
      }
    }
    return outcome;
  });

  return {
    attempt,
    /** True while a switch on this thread waits; it then retries on the next sweep. */
    nudge: (threadId: string) => {
      for (const entry of waiting.values()) {
        if (entry.threadId !== threadId) continue;
        nudged.add(threadId);
        return true;
      }
      return false;
    },
    /** Drops waits whose decision went away (a manual switch, a new message, an archive). */
    keepOnly: (keys: ReadonlySet<string>) => {
      for (const [key, entry] of waiting) {
        if (keys.has(key)) continue;
        waiting.delete(key);
        nudged.delete(entry.threadId);
      }
    },
  };
};
