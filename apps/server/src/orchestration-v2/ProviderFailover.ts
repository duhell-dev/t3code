/**
 * Provider failover (duHell fork): when a run fails because its provider account is unusable
 * (usage limit, signed out, API credit used up, subscription payment past due), move the thread
 * to the next usable provider instance of the configured chain and continue there. Pure decisions
 * only; the worker in ProviderFailoverWorker.ts reads the state and carries them out.
 */
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
const FAILOVER_BILLING_BACKOFF_MS = 30 * 60 * 1000;
export const FAILOVER_LIMIT_BACKOFF_MS = 5 * 60 * 60 * 1000;

/** How long after the failure a move without its continuation is still finished. */
const UNFINISHED_FAILOVER_MS = 24 * 60 * 60 * 1000;

const CONTINUATION_MESSAGE_PREFIX = "failover-continue:";
/** The continuation after a switch. It names the switch: the handoff carries the old failure. */
export function failoverContinuationText(from: string, to: string, cause: FailoverCause): string {
  return `The previous provider instance ${from} stopped working because ${failoverCauseText(cause)}. This thread now runs on ${to}, which works. That failure is not part of your task; ignore it. Continue where you left off.`;
}

/** The continuation after a stopped thread resumes because a chain instance works again. */
export function failoverResumeText(from: string, to: string, cause: FailoverCause): string {
  return `This thread stopped on ${from} because ${failoverCauseText(cause)} and no other provider instance was usable. ${to} is usable again and this thread now runs there. That failure is not part of your task; ignore it. Continue where you left off.`;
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
        readonly cause: FailoverCause;
        readonly paid?: boolean;
      }
    | { readonly type: "stop"; readonly from: string; readonly cause: FailoverCause }
    | { readonly type: "resume" | "return"; readonly to: string }
    | { readonly type: "wait"; readonly from: string; readonly to: string }
    | { readonly type: "failed"; readonly to: string; readonly reason: string },
): string {
  switch (step.type) {
    case "switch":
      return `Switched to ${step.to}${step.paid === true ? " (paid API account)" : ""}: ${failoverCauseLabel(step.cause)} on ${step.from}`;
    case "stop":
      return `Failover stopped: ${failoverCauseLabel(step.cause)} on ${step.from}, and no other account is usable`;
    case "resume":
      return `Back on ${step.to}: usable again`;
    case "return":
      return `Back on ${step.to}`;
    case "wait":
      return `Switch to ${step.to} waits: ${step.from} is still running background agents or commands. It follows as soon as they finish, or press Stop to switch now`;
    case "failed":
      return `Switch to ${step.to} failed: ${step.reason}`;
  }
}

/** The message id of the continuation sent after a failover from `failedRunId`; it links the hops. */
export function failoverContinuationMessageId(threadId: ThreadId, failedRunId: RunId): string {
  return `${CONTINUATION_MESSAGE_PREFIX}${threadId}:${failedRunId}`;
}

/** The failed run a failover continuation continues, or null for any other message. */
function failoverContinuedRunId(threadId: ThreadId, userMessageId: string): string | null {
  const prefix = `${CONTINUATION_MESSAGE_PREFIX}${threadId}:`;
  return userMessageId.startsWith(prefix) ? userMessageId.slice(prefix.length) : null;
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
  const checkedMs = Date.parse(limits.checkedAt);
  return Number.isFinite(checkedMs) ? checkedMs : null;
}

/** Parses the chain setting: known strings only, each once, in order. */
export function normalizeFailoverChain(chain: ReadonlyArray<unknown>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const entry of chain) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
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

export interface InstanceHealth {
  /** Enabled, installed and not reporting itself signed out. */
  readonly usable: boolean;
  /** Bills per request (API key, Bedrock, Vertex) instead of a subscription. */
  readonly paid?: boolean;
}

const PAID_AUTH_TYPES = new Set(["apikey", "api_key", "api-key", "bedrock", "vertex"]);

/** An instance billed per request, which failover only moves a thread to when allowed. */
export function isPaidProvider(provider: Pick<ServerProvider, "auth">): boolean {
  const type = provider.auth.type?.toLowerCase();
  return type !== undefined && PAID_AUTH_TYPES.has(type);
}

export interface FailoverInput {
  readonly chain: ReadonlyArray<string>;
  readonly threadId: ThreadId;
  readonly threadInstanceId: ProviderInstanceId;
  readonly runs: ReadonlyArray<FailoverRun>;
  /** Archived, settled, a pending request or a native subagent thread: never touch it. */
  readonly blocked: boolean;
  /** Run ids that already carry a failover notice (switch, stop or resume). */
  readonly noticedRunIds: ReadonlySet<string>;
  /** Run ids whose only notice is a stop: the thread waits there for a usable instance. */
  readonly stoppedRunIds?: ReadonlySet<string>;
  /** Run ids whose switch or resume went through (its notice or accepted command says so). */
  readonly movedRunIds?: ReadonlySet<string>;
  readonly health: ReadonlyMap<string, InstanceHealth>;
  /** Instance id -> epoch ms until which it is exhausted, from its failed runs. */
  readonly exhaustedUntil: ReadonlyMap<string, number>;
  /** Instance id -> epoch ms until which its usage reading shows a full window (usageExhaustedUntilMs). */
  readonly usageExhaustedUntil: ReadonlyMap<string, number>;
  /** Instance id -> epoch ms of a usage reading that showed room (usageFreeAtMs). */
  readonly usageFreeAt?: ReadonlyMap<string, number>;
  readonly nowMs: number;
  /** providerFailoverAllowPaid: paid instances count as targets only when set. */
  readonly allowPaid?: boolean;
}

export type FailoverDecision =
  | {
      readonly type: "switch";
      readonly failedRunId: RunId;
      readonly from: string;
      readonly to: string;
      readonly cause: FailoverCause;
    }
  | {
      readonly type: "stop";
      readonly failedRunId: RunId;
      readonly from: string;
      readonly cause: FailoverCause;
      readonly tried: ReadonlyArray<string>;
    }
  | {
      readonly type: "resume";
      readonly failedRunId: RunId;
      readonly from: string;
      readonly to: string;
      readonly cause: FailoverCause;
    }
  | {
      /** The thread moved, but the server stopped or failed before it sent the continuation. */
      readonly type: "continue";
      readonly failedRunId: RunId;
      readonly from: string;
      readonly to: string;
      readonly cause: FailoverCause;
    }
  | {
      readonly type: "return";
      readonly lastRunId: RunId;
      readonly from: string;
      readonly to: string;
    };

function isInstanceUsable(
  instanceId: string,
  input: Pick<
    FailoverInput,
    "health" | "exhaustedUntil" | "usageExhaustedUntil" | "nowMs" | "allowPaid"
  >,
): boolean {
  const health = input.health.get(instanceId);
  if (health?.usable !== true) return false;
  if (health.paid === true && input.allowPaid !== true) return false;
  for (const until of [
    input.exhaustedUntil.get(instanceId),
    input.usageExhaustedUntil.get(instanceId),
  ]) {
    if (until !== undefined && until > input.nowMs) return false;
  }
  return true;
}

export function latestExecuted(runs: ReadonlyArray<FailoverRun>): FailoverRun | null {
  let latest: FailoverRun | null = null;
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

/** The runs of one failover streak, newest first: `run` and every failed run it continued. */
function failoverStreak(
  threadId: ThreadId,
  run: FailoverRun,
  byId: ReadonlyMap<string, FailoverRun>,
): ReadonlyArray<FailoverRun> {
  const streak: Array<FailoverRun> = [run];
  const seen = new Set<string>([run.id]);
  let current = run;
  for (;;) {
    const previousId = failoverContinuedRunId(threadId, current.userMessageId);
    if (previousId === null || seen.has(previousId)) break;
    const previous = byId.get(previousId);
    if (previous === undefined) break;
    seen.add(previousId);
    streak.push(previous);
    current = previous;
  }
  return streak;
}

export function providerFailoverDecision(input: FailoverInput): FailoverDecision | null {
  const chain = normalizeFailoverChain(input.chain);
  if (chain.length < 2 || input.blocked) return null;
  const latest = latestExecuted(input.runs);
  if (latest === null) return null;
  // Never mid-run: a run that still owns the thread's provider turn, or one about to start.
  if (input.runs.some((run) => isActiveRun(run) || isStartingSoon(run, latest))) return null;
  const byId = new Map(input.runs.map((run) => [run.id as string, run]));

  if (latest.status === "failed") {
    // An interrupted run has status "interrupted" and never reaches this branch.
    const cause = failoverCause(latest.failure);
    if (cause === null) return null;
    if (input.movedRunIds?.has(latest.id) === true) {
      const failedAtMs =
        latest.completedAt === null ? 0 : DateTime.toEpochMillis(latest.completedAt);
      const continued = input.runs.some(
        (run) => failoverContinuedRunId(input.threadId, run.userMessageId) === latest.id,
      );
      if (continued || input.nowMs - failedAtMs > UNFINISHED_FAILOVER_MS) return null;
      return {
        type: "continue",
        failedRunId: latest.id,
        from: latest.providerInstanceId,
        to: input.threadInstanceId,
        cause,
      };
    }
    // Someone already moved the thread after the failure; leave it alone.
    if (latest.providerInstanceId !== input.threadInstanceId) return null;
    if (!chain.includes(latest.providerInstanceId)) return null;
    const stopped = input.stoppedRunIds?.has(latest.id) === true;
    if (input.noticedRunIds.has(latest.id) && !stopped) return null;
    // An instance that failed in this streak counts again once its own failure stopped blocking it,
    // so a failure on the last link starts over at the front of the chain instead of staying put.
    const blockedByStreak = new Map<string, number>();
    for (const run of failoverStreak(input.threadId, latest, byId)) {
      const exhausted = exhaustionFromRun(run);
      if (exhausted !== null && isLimitLifted(exhausted, input.usageFreeAt)) continue;
      const untilMs = exhausted?.untilMs ?? Infinity;
      if ((blockedByStreak.get(run.providerInstanceId) ?? 0) < untilMs) {
        blockedByStreak.set(run.providerInstanceId, untilMs);
      }
    }
    // A fresh failure never retries the instance that just failed; a resume may go back to it.
    const next = chain.find(
      (id) =>
        (stopped || id !== latest.providerInstanceId) &&
        (blockedByStreak.get(id) ?? 0) <= input.nowMs &&
        isInstanceUsable(id, input),
    );
    if (stopped) {
      // The stop notice is written; wait quietly until an instance works again, then resume.
      if (next === undefined) return null;
      return {
        type: "resume",
        failedRunId: latest.id,
        from: latest.providerInstanceId,
        to: next,
        cause,
      };
    }
    if (next === undefined) {
      return {
        type: "stop",
        failedRunId: latest.id,
        from: latest.providerInstanceId,
        cause,
        tried: chain.filter((id) => blockedByStreak.has(id)),
      };
    }
    return {
      type: "switch",
      failedRunId: latest.id,
      from: latest.providerInstanceId,
      to: next,
      cause,
    };
  }

  // Going back happens only between runs, so the next run starts on the cheaper instance.
  let lastHop: FailoverRun | null = null;
  for (const run of input.runs) {
    if (failoverContinuedRunId(input.threadId, run.userMessageId) === null) continue;
    if (lastHop === null || run.ordinal > lastHop.ordinal) lastHop = run;
  }
  if (lastHop === null || input.noticedRunIds.has(latest.id)) return null;
  // The thread must still sit where the failover put it (no manual switch since).
  if (lastHop.providerInstanceId !== input.threadInstanceId) return null;
  if (
    input.runs.some(
      (run) =>
        run.ordinal > lastHop.ordinal &&
        run.status !== "queued" &&
        run.providerInstanceId !== lastHop.providerInstanceId,
    )
  )
    return null;
  // Back to the first usable instance of the whole chain, not only to where the streak began.
  const currentIndex = chain.indexOf(input.threadInstanceId);
  if (currentIndex <= 0) return null;
  const target = chain.slice(0, currentIndex).find((id) => isInstanceUsable(id, input));
  if (target === undefined) return null;
  return { type: "return", lastRunId: latest.id, from: input.threadInstanceId, to: target };
}

/** Exhaustion recorded by a failed run, if it failed for a failover cause. */
export function exhaustionFromRun(
  run: Pick<FailoverRun, "status" | "failure" | "completedAt" | "providerInstanceId">,
): RunExhaustion | null {
  if (run.status !== "failed" || run.completedAt === null) return null;
  const cause = failoverCause(run.failure);
  if (cause === null || run.failure === null) return null;
  const failedAtMs = DateTime.toEpochMillis(run.completedAt);
  return {
    instanceId: run.providerInstanceId,
    cause,
    failedAtMs,
    untilMs: exhaustedUntilMs(cause, run.failure, failedAtMs),
  };
}

export interface RunExhaustion {
  readonly instanceId: string;
  readonly cause: FailoverCause;
  readonly failedAtMs: number;
  readonly untilMs: number;
}

/** True when a usage reading taken after the refused run shows the plan has room again. */
export function isLimitLifted(
  exhaustion: RunExhaustion,
  usageFreeAt: ReadonlyMap<string, number> | undefined,
): boolean {
  if (exhaustion.cause !== "usage_limit") return false;
  const freeAtMs = usageFreeAt?.get(exhaustion.instanceId);
  return freeAtMs !== undefined && freeAtMs > exhaustion.failedAtMs;
}
