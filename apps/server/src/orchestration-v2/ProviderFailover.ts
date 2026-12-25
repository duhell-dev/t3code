/**
 * Provider failover (duHell fork): when a run fails because its provider account is unusable
 * (usage limit, signed out, API credit used up, subscription payment past due), move the thread
 * to its backup account and continue there. Pure decisions only; ProviderFailoverWorker.ts reads
 * the state and ThreadFailoverCommands.ts carries them out.
 */
import { RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

/** Failure code the Claude adapter sets when the CLI reports authentication_failed ("Not logged in"). */
export const PROVIDER_FAILURE_CODE_AUTHENTICATION = "authentication_failed";
/** Failure code the Claude adapter sets when the CLI reports billing_error ("Credit balance is too low"). */
export const PROVIDER_FAILURE_CODE_BILLING = "billing_error";
/**
 * Failure code the Claude adapter sets when the API refuses with 400 "You have reached your
 * specified API usage limits. You will regain access on <date>": the key's spend cap is reached.
 */
export const PROVIDER_FAILURE_CODE_SPEND_LIMIT = "api_spend_limit";
/**
 * Claude Code's text for a 403 oauth_not_allowed_for_organization on a Pro or Max login. The
 * adapter reports it as a billing failure; other refusals under that 403 are no account state.
 */
export const CLAUDE_SUBSCRIPTION_PAST_DUE =
  /can.t use your Claude subscription, usually because a payment is past due/i;

/** How long an instance counts as exhausted when the failure carries no reset time. */
export const FAILOVER_AUTH_BACKOFF_MS = 30 * 60 * 1000;
/** How far back a restarted server looks for threads that still wait. */
export const FAILOVER_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const FAILOVER_BILLING_BACKOFF_MS = 30 * 60 * 1000;
export const FAILOVER_LIMIT_BACKOFF_MS = 5 * 60 * 60 * 1000;

/** Links a continuation to the run it continues; clients fold the message into the switch line. */
const CONTINUATION_MESSAGE_PREFIX = "failover-continue:";

/** What the agent reads after a move, so it can restart what the move ended and check its backup. */
export function failoverContinuationText(input: {
  readonly from: string;
  readonly to: string;
  readonly backup: string | null;
  /** Null when the agent asked for the move itself. */
  readonly cause: FailoverCause | null;
}): string {
  const why =
    input.cause === null
      ? `You asked to move to your backup. This thread now runs on ${input.to} instead of ${input.from}.`
      : `The previous provider instance ${input.from} stopped working because ${failoverCauseText(input.cause)}. This thread now runs on ${input.to}, its backup. That failure is not part of your task; ignore it.`;
  const next =
    input.backup === null
      ? "No other plan is free, so you have no backup now; t3_thread_configure with `backup` sets one."
      : `Your next backup is ${input.backup}. Check that it fits; t3_thread_configure with \`backup\` changes it.`;
  return `${why} ${next} Continue where you left off.`;
}

/** The continuation when the thread's own account works again before its backup was needed. */
export function failoverResumeText(account: string, cause: FailoverCause): string {
  return `This thread stopped on ${account} because ${failoverCauseText(cause)}. ${account} works again. That failure is not part of your task; ignore it. Continue where you left off.`;
}

/** The answer to a request to move when the backup filled up before the turn ended. */
export function failoverDeclinedText(account: string, backup: string, reason: string): string {
  return `The move you asked for did not happen: your backup ${backup} ${reason}. This thread stays on ${account}. Set another backup with t3_thread_configure if you still want to move, then continue where you left off.`;
}

export type FailoverCause =
  | "usage_limit"
  | "authentication"
  | "billing"
  | "subscription_past_due"
  | "spend_limit";

export function failoverCause(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code" | "message"> | null,
): FailoverCause | null {
  if (failure === null) return null;
  if (failure.code === PROVIDER_FAILURE_CODE_SPEND_LIMIT) return "spend_limit";
  if (failure.class === "usage_limit") return "usage_limit";
  if (failure.code === PROVIDER_FAILURE_CODE_AUTHENTICATION) return "authentication";
  if (failure.code === PROVIDER_FAILURE_CODE_BILLING) {
    return CLAUDE_SUBSCRIPTION_PAST_DUE.test(failure.message) ? "subscription_past_due" : "billing";
  }
  return null;
}

function failoverCauseText(cause: FailoverCause): string {
  switch (cause) {
    case "usage_limit":
      return "its usage limit is reached";
    case "authentication":
      return "it is not logged in";
    case "billing":
      return "its API credit is used up";
    case "subscription_past_due":
      return "its subscription payment is past due";
    case "spend_limit":
      return "its API spend limit is reached";
  }
}

/** The reason a switch line names, short enough for one timeline row. */
function failoverCauseLabel(cause: FailoverCause): string {
  switch (cause) {
    case "usage_limit":
      return "usage limit reached";
    case "authentication":
      return "signed out";
    case "billing":
      return "out of API credit";
    case "subscription_past_due":
      return "subscription payment past due";
    case "spend_limit":
      return "API spend limit reached";
  }
}

/**
 * The one line a user reads for a failover step, with display names instead of instance ids.
 * Clients that do not know failover show it as is, so it has to stand alone.
 */
export function failoverNoticeText(
  step:
    | {
        readonly type: "switch";
        readonly from: string;
        readonly to: string;
        /** Null when the agent asked for the move itself. */
        readonly cause: FailoverCause | null;
        readonly paid?: boolean;
      }
    | {
        readonly type: "stop";
        readonly from: string;
        readonly backup: string | null;
        readonly cause: FailoverCause;
      }
    | { readonly type: "resume"; readonly to: string }
    | { readonly type: "failed"; readonly to: string; readonly reason: string },
): string {
  switch (step.type) {
    case "switch":
      return `Switched to ${step.to}${step.paid === true ? " (paid API account)" : ""}: ${step.cause === null ? "asked for by the agent" : `${failoverCauseLabel(step.cause)} on ${step.from}`}`;
    case "stop":
      return `Waiting: ${failoverCauseLabel(step.cause)} on ${step.from}, and ${step.backup === null ? "there is no backup account" : `the backup ${step.backup} is not usable either`}`;
    case "resume":
      return `Back on ${step.to}: usable again`;
    case "failed":
      return `Switch to ${step.to} failed: ${step.reason}`;
  }
}

/** The message id of the continuation sent after a failover from `failedRunId`; it links the hops. */
export function failoverContinuationMessageId(threadId: ThreadId, failedRunId: RunId): string {
  return `${CONTINUATION_MESSAGE_PREFIX}${threadId}:${failedRunId}`;
}

/** The failed run a failover continuation continues, or null for any other message. */
export function failoverContinuedRunId(threadId: ThreadId, userMessageId: string): RunId | null {
  const prefix = `${CONTINUATION_MESSAGE_PREFIX}${threadId}:`;
  return userMessageId.startsWith(prefix) ? RunId.make(userMessageId.slice(prefix.length)) : null;
}

/** Until when a failure makes its instance unusable, in epoch ms. */
export function exhaustedUntilMs(
  cause: FailoverCause,
  failure: Pick<OrchestrationV2ProviderFailure, "resetAt">,
  failedAtMs: number,
): number {
  if (cause === "usage_limit" || cause === "spend_limit") {
    const resetMs = failure.resetAt == null ? Number.NaN : Date.parse(failure.resetAt);
    return Number.isFinite(resetMs) && resetMs > failedAtMs
      ? resetMs
      : failedAtMs +
          (cause === "spend_limit" ? FAILOVER_BILLING_BACKOFF_MS : FAILOVER_LIMIT_BACKOFF_MS);
  }
  return (
    failedAtMs +
    (cause === "billing" || cause === "subscription_past_due"
      ? FAILOVER_BILLING_BACKOFF_MS
      : FAILOVER_AUTH_BACKOFF_MS)
  );
}

/** Claude's model-scoped weekly windows ("Weekly · Fable") have ids like `seven_day_fable`. */
const CLAUDE_SCOPED_WINDOW = /^seven_day_(.+)$/;
const CLAUDE_FAMILY_WINDOW = /^seven_day_(fable|opus|sonnet|haiku)(_|$)/;

/** The windows that count for `model`: all of them, less Claude's for another model family. */
function windowsForModel(
  provider: Pick<ServerProvider, "driver" | "usageLimits">,
  model: string | undefined,
) {
  const windows = provider.usageLimits?.windows ?? [];
  if (provider.driver !== "claudeAgent" || model === undefined) return windows;
  return windows.filter((window) => {
    const scope = window.id.match(CLAUDE_SCOPED_WINDOW)?.[1];
    // The family is the scope's first word ("opus_4" -> opus), so a new version still counts.
    return scope === undefined || model.toLowerCase().includes(scope.split("_")[0]!);
  });
}

/**
 * Until when the instance's own usage reading makes it unusable, in epoch ms, or null. A window at
 * 100 % that has not reset blocks it until its reset time (no reset time: the limit back-off).
 * Unreadable limits (unsupported, probe failed) say nothing, so the instance stays a candidate.
 * A Claude window scoped to one model family blocks only threads on that family.
 */
export function usageExhaustedUntilMs(
  provider: Pick<ServerProvider, "driver" | "usageLimits"> | undefined,
  nowMs: number,
  model?: string,
): number | null {
  const limits = provider?.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return null;
  const windows = windowsForModel(provider!, model);
  const window = exhaustedUsageWindow(
    { ...provider, usageLimits: { ...limits, windows } } as ServerProvider,
    nowMs,
    model,
  );
  if (window === undefined) return null;
  const resetMs = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  return Number.isFinite(resetMs) && resetMs > nowMs ? resetMs : nowMs + FAILOVER_LIMIT_BACKOFF_MS;
}

/** A rounded reading just below 100 % can still be refused, so only a clear margin counts as free. */
const FREE_USAGE_PERCENT = 95;

/** When the instance's usage was last read, in epoch ms, or null. A signed out account has none. */
export function usageReadAtMs(
  provider: Pick<ServerProvider, "usageLimits"> | undefined,
): number | null {
  const limits = provider?.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return null;
  const checkedMs = Date.parse(limits.checkedAt);
  return limits.windows.length > 0 && Number.isFinite(checkedMs) ? checkedMs : null;
}

/**
 * When the instance's own usage reading last showed room in every window that counts for `model`,
 * in epoch ms, or null.
 * A plan can reopen before the reset time a refused run reported (a reset granted early), so a
 * usage limit hit before this reading no longer blocks the instance.
 */
export function usageFreeAtMs(
  provider: Pick<ServerProvider, "driver" | "usageLimits"> | undefined,
  model?: string,
): number | null {
  const limits = provider?.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return null;
  // A scope that names no known family may cover this model too, so a full one is no room.
  const counted = new Set(windowsForModel(provider!, model));
  const windows = limits.windows.filter(
    (window) => counted.has(window) || !CLAUDE_FAMILY_WINDOW.test(window.id),
  );
  if (windows.length === 0) return null;
  if (windows.some((window) => (window.usedPercent ?? 100) >= FREE_USAGE_PERCENT)) {
    return null;
  }
  return usageReadAtMs(provider);
}

export type FailoverRun = Pick<
  OrchestrationV2Run,
  | "id"
  | "ordinal"
  | "status"
  | "queueHeld"
  | "providerInstanceId"
  | "userMessageId"
  | "startedAt"
  | "completedAt"
> & {
  /** The run's latest root failure (latestRootProviderFailure). */
  readonly failure: OrchestrationV2ProviderFailure | null;
};

export interface FailoverInput {
  readonly threadId: ThreadId;
  readonly accountId: string;
  readonly backupId: string | null;
  /** thread.backupSwitchRunId: the agent of this run asked to move. */
  readonly requestedByRunId: string | null;
  readonly runs: ReadonlyArray<FailoverRun>;
  /** Archived, settled, a pending request or a native subagent thread: never touch it. */
  readonly blocked: boolean;
  /** Whether the thread can work on this instance now (accountProblem, backupProblem). */
  readonly usable: (instanceId: string) => boolean;
}

export type FailoverDecision =
  /** The account refuses work and the backup does not. */
  | {
      readonly type: "switch";
      readonly run: FailoverRun;
      readonly to: string;
      readonly cause: FailoverCause;
    }
  /** The account works again before the thread had to move. */
  | { readonly type: "resume"; readonly run: FailoverRun; readonly cause: FailoverCause }
  /** Neither works: stay until a reset, a sign-in or another backup. */
  | { readonly type: "wait"; readonly run: FailoverRun; readonly cause: FailoverCause }
  /** The agent asked to move and its turn is over; `to` is null when the backup stopped working. */
  | { readonly type: "requested"; readonly run: FailoverRun; readonly to: string | null };

export function latestExecuted<Run extends FailoverRun>(runs: ReadonlyArray<Run>): Run | null {
  let latest: Run | null = null;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (latest === null || runRanAfter(run, latest)) latest = run;
  }
  return latest;
}

const isActiveRun = (run: FailoverRun): boolean =>
  run.status === "preparing" ||
  run.status === "starting" ||
  run.status === "running" ||
  run.status === "waiting";

/**
 * A queued run the orchestrator will start or hold on its own. A held one waits for the user, and
 * one behind a usage limit waits for the reset, so neither may keep a failover from happening.
 */
const isStartingSoon = (run: FailoverRun, latest: FailoverRun): boolean =>
  run.status === "queued" &&
  run.queueHeld !== true &&
  !(latest.status === "failed" && latest.failure?.class === "usage_limit");

/**
 * The next step of a thread, or null when there is none. The command checks the same facts again
 * under the thread's lock, so a decision that is late by then is refused, never carried out.
 */
export function providerFailoverDecision(input: FailoverInput): FailoverDecision | null {
  if (input.blocked) return null;
  const run = latestExecuted(input.runs);
  if (run === null) return null;
  // Never mid-run: a run that still owns the thread's provider turn, or one about to start.
  if (input.runs.some((other) => isActiveRun(other) || isStartingSoon(other, run))) return null;
  if (run.status === "failed") {
    const cause = failoverCause(run.failure);
    // An account changed since the failure was somebody's pick; leave the thread alone.
    if (cause === null || run.providerInstanceId !== input.accountId) return null;
    if (input.usable(input.accountId)) return { type: "resume", run, cause };
    return input.backupId !== null && input.usable(input.backupId)
      ? { type: "switch", run, to: input.backupId, cause }
      : { type: "wait", run, cause };
  }
  // Stop during the asking run also withdraws what its agent asked for.
  const askedIn = input.runs.find((other) => other.id === input.requestedByRunId);
  if (run.status !== "completed" || askedIn?.status !== "completed") return null;
  return {
    type: "requested",
    run,
    to: input.backupId !== null && input.usable(input.backupId) ? input.backupId : null,
  };
}

/** True when `run` continued a run of the same account that had failed the same way. */
export function failedAgainOnResume(
  threadId: ThreadId,
  run: FailoverRun,
  runs: ReadonlyArray<FailoverRun>,
): boolean {
  const continuedId = failoverContinuedRunId(threadId, run.userMessageId);
  const continued = runs.find((other) => other.id === continuedId);
  return (
    continued !== undefined &&
    continued.providerInstanceId === run.providerInstanceId &&
    failoverCause(continued.failure) === failoverCause(run.failure)
  );
}

/** Exhaustion recorded by a failed run, if it failed for a failover cause. */
export function exhaustionFromRun(
  run: Pick<FailoverRun, "id" | "status" | "failure" | "completedAt" | "providerInstanceId">,
): RunExhaustion | null {
  if (run.status !== "failed" || run.completedAt === null) return null;
  const cause = failoverCause(run.failure);
  if (cause === null || run.failure === null) return null;
  const failedAtMs = DateTime.toEpochMillis(run.completedAt);
  return {
    runId: run.id,
    instanceId: run.providerInstanceId,
    cause,
    failedAtMs,
    untilMs: exhaustedUntilMs(cause, run.failure, failedAtMs),
  };
}

export interface RunExhaustion {
  readonly runId: RunId;
  readonly instanceId: string;
  readonly cause: FailoverCause;
  readonly failedAtMs: number;
  readonly untilMs: number;
  /** The account refused again right after a reading had shown room, so readings do not count. */
  readonly ignoresReadings?: boolean;
}

/**
 * True when a usage reading taken after the refused run shows the account works again: any reading
 * for one that was signed out, one with room for a full plan.
 */
export function isRefusalLifted(
  exhaustion: RunExhaustion,
  reading: { readonly readAtMs: number | null; readonly freeAtMs: number | null },
): boolean {
  if (exhaustion.ignoresReadings === true) return false;
  const liftedAtMs =
    exhaustion.cause === "authentication"
      ? reading.readAtMs
      : exhaustion.cause === "usage_limit"
        ? reading.freeAtMs
        : null;
  return liftedAtMs !== null && liftedAtMs > exhaustion.failedAtMs;
}
