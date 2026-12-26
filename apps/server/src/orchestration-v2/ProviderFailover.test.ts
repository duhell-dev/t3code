import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { isPaidProvider } from "@t3tools/shared/paidProvider";
import {
  exhaustedUntilMs,
  exhaustionFromRun,
  failedAgainOnResume,
  FAILOVER_AUTH_BACKOFF_MS,
  FAILOVER_LIMIT_BACKOFF_MS,
  failoverCause,
  failoverContinuationMessageId,
  isRefusalDisproved,
  isRefusalLifted,
  providerFailoverDecision,
  usageExhaustedUntilMs,
  usageFreeAtMs,
  type FailoverInput,
  type FailoverRun,
} from "./ProviderFailover.ts";
import { failoverNoticeText } from "./failoverNoticeText.ts";

const threadId = ThreadId.make("thread-1");
const nowMs = Date.parse("2026-11-12T22:00:00.000Z");
const at = (minutesBeforeNow: number) => DateTime.makeUnsafe(nowMs - minutesBeforeNow * 60_000);

const limit: OrchestrationV2ProviderFailure = {
  class: "usage_limit",
  message: "You've hit your weekly limit · resets Nov 14, 2am (Europe/Berlin)",
  code: "api_error_429",
  retryable: true,
  resetAt: "2026-11-14T01:00:00.000Z",
};
const signedOut: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "Claude could not authenticate.",
  code: "authentication_failed",
  retryable: null,
};
const noCredit: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "Credit balance is too low",
  code: "billing_error",
  retryable: null,
};
// Claude Code's text for a Pro/Max login blocked with 403 oauth_not_allowed_for_organization.
const pastDue: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message:
    "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead",
  code: "billing_error",
  retryable: null,
};
const spendCap: OrchestrationV2ProviderFailure = {
  class: "usage_limit",
  message:
    "API Error: 400 You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.",
  code: "api_spend_limit",
  retryable: false,
  resetAt: "2026-12-01T00:00:00.000Z",
};
const otherError: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "Claude API is overloaded (529). Try again shortly.",
  code: "api_error_529",
  retryable: true,
};

function run(
  ordinal: number,
  instance: string,
  status: FailoverRun["status"],
  options: { failure?: OrchestrationV2ProviderFailure; continues?: number } = {},
): FailoverRun {
  return {
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    status,
    providerInstanceId: ProviderInstanceId.make(instance),
    modelSelection: { instanceId: ProviderInstanceId.make(instance), model: "opus" },
    userMessageId: MessageId.make(
      options.continues === undefined
        ? `message-${ordinal}`
        : failoverContinuationMessageId(threadId, RunId.make(`run-${options.continues}`)),
    ),
    startedAt: at(100 - ordinal),
    completedAt: status === "running" || status === "queued" ? null : at(99 - ordinal),
    failure: options.failure ?? null,
  };
}

function input(overrides: Partial<FailoverInput>): FailoverInput {
  return {
    threadId,
    accountId: "main",
    backupId: "second",
    requestedByRunId: null,
    runs: [],
    blocked: false,
    usable: () => true,
    ...overrides,
  };
}

describe("failoverCause", () => {
  it("classifies the five account failures and nothing else", () => {
    assert.equal(failoverCause(limit), "usage_limit");
    assert.equal(failoverCause(spendCap), "spend_limit");
    assert.equal(failoverCause(signedOut), "authentication");
    assert.equal(failoverCause(noCredit), "billing");
    assert.equal(failoverCause(pastDue), "subscription_past_due");
    assert.equal(failoverCause(otherError), null);
    assert.equal(failoverCause(null), null);
  });

  it("does not count a 403 the adapter left without the billing code", () => {
    assert.equal(failoverCause({ ...pastDue, code: "api_error_403" }), null);
  });
});

describe("failoverNoticeText", () => {
  const full = { cause: "usage limit reached", from: "Main plan" } as const;
  it.each([
    // Older clients of this fork read the English lines, so they keep their form.
    [
      "en",
      { type: "switch", to: "Spare", paid: false, reason: full },
      "Switched to Spare: usage limit reached on Main plan",
    ],
    [
      "en",
      { type: "switch", to: "Key", paid: true, reason: null },
      "Switched to Key (paid API account): asked for by the agent",
    ],
    [
      "en",
      { type: "wait", reason: full, backup: "Spare" },
      "Waiting: usage limit reached on Main plan, and the backup Spare is not usable either",
    ],
    ["en", { type: "back", to: "Main plan", usableAgain: true }, "Back on Main plan: usable again"],
    [
      "de",
      { type: "switch", to: "Spare", paid: false, reason: full },
      "Gewechselt zu Spare: Main plan ist voll",
    ],
    [
      "de-AT",
      { type: "wait", reason: { ...full, cause: "signed out" }, backup: "Spare" },
      "Wartet: Main plan ist abgemeldet, Ersatzkonto Spare auch nicht nutzbar",
    ],
    [
      "pt",
      { type: "back", to: "{reason}", usableAgain: true },
      "De volta a {reason}: disponível novamente",
    ],
    [
      "xx",
      { type: "wait", reason: full, backup: null },
      "Waiting: usage limit reached on Main plan, and there is no backup account",
    ],
  ] as const)("says in %s %o", (language, step, text) => {
    assert.equal(failoverNoticeText(step, language), text);
  });
});

describe("exhaustedUntilMs", () => {
  it("uses the limit's reset time, else a fixed back-off", () => {
    assert.equal(exhaustedUntilMs("usage_limit", limit, nowMs), Date.parse(limit.resetAt!));
    assert.equal(
      exhaustedUntilMs("usage_limit", { resetAt: null }, nowMs),
      nowMs + FAILOVER_LIMIT_BACKOFF_MS,
    );
    assert.equal(exhaustedUntilMs("spend_limit", spendCap, nowMs), Date.parse(spendCap.resetAt!));
    assert.equal(
      exhaustedUntilMs("authentication", { resetAt: null }, nowMs),
      nowMs + FAILOVER_AUTH_BACKOFF_MS,
    );
    assert.equal(
      exhaustedUntilMs("subscription_past_due", { resetAt: null }, nowMs),
      nowMs + FAILOVER_AUTH_BACKOFF_MS,
    );
  });

  it("is recorded only for failed runs with an account failure", () => {
    assert.deepStrictEqual(
      exhaustionFromRun(run(1, "claudeSubB", "failed", { failure: noCredit })),
      {
        runId: RunId.make("run-1"),
        instanceId: "claudeSubB",
        cause: "billing",
        failedAtMs: DateTime.toEpochMillis(at(98)),
        untilMs: DateTime.toEpochMillis(at(98)) + FAILOVER_AUTH_BACKOFF_MS,
      },
    );
    assert.equal(exhaustionFromRun(run(1, "claudeSubB", "failed", { failure: otherError })), null);
    assert.equal(exhaustionFromRun(run(1, "claudeSubB", "completed")), null);
  });
});

const weeklyReset = "2026-11-14T01:00:00.000Z";
function claudeUsage(
  windows: ServerProviderUsageLimits["windows"],
  unavailable?: ServerProviderUsageLimits["unavailable"],
): Pick<ServerProvider, "driver" | "usageLimits"> {
  return {
    driver: "claudeAgent" as ServerProvider["driver"],
    usageLimits: {
      checkedAt: "2026-11-12T21:59:00.000Z",
      windows,
      ...(unavailable === undefined ? {} : { unavailable }),
    },
  };
}
const fullWeekly = {
  id: "seven_day",
  kind: "weekly" as const,
  label: "Weekly",
  usedPercent: 100,
  resetsAt: weeklyReset,
};

describe("usageExhaustedUntilMs", () => {
  it("blocks a full window until its reset, else for the limit back-off", () => {
    assert.equal(
      usageExhaustedUntilMs(claudeUsage([fullWeekly]), nowMs, "claude-opus-5-5"),
      Date.parse(weeklyReset),
    );
    const { resetsAt: _, ...noReset } = fullWeekly;
    assert.equal(
      usageExhaustedUntilMs(claudeUsage([noReset]), nowMs),
      nowMs + FAILOVER_LIMIT_BACKOFF_MS,
    );
  });

  it("does not block a full window whose reset has passed, or one below 100 %", () => {
    const past = { ...fullWeekly, resetsAt: "2026-11-12T21:00:00.000Z" };
    assert.equal(usageExhaustedUntilMs(claudeUsage([past]), nowMs), null);
    assert.equal(
      usageExhaustedUntilMs(claudeUsage([{ ...fullWeekly, usedPercent: 99 }]), nowMs),
      null,
    );
  });

  it("does not block on unreadable limits, even with a retained full window", () => {
    assert.equal(usageExhaustedUntilMs(undefined, nowMs), null);
    assert.equal(
      usageExhaustedUntilMs(claudeUsage([fullWeekly], { reason: "probeFailed" }), nowMs),
      null,
    );
    assert.equal(usageExhaustedUntilMs(claudeUsage([], { reason: "unsupported" }), nowMs), null);
  });

  it("lets a model-scoped Claude window block only its own model family", () => {
    const fable = { ...fullWeekly, id: "seven_day_fable", label: "Weekly · Fable" };
    assert.equal(usageExhaustedUntilMs(claudeUsage([fable]), nowMs, "claude-opus-5-5"), null);
    assert.equal(
      usageExhaustedUntilMs(claudeUsage([fable]), nowMs, "claude-fable-5-2"),
      Date.parse(weeklyReset),
    );
  });
});

describe("providerFailoverDecision", () => {
  const usable =
    (...ids: ReadonlyArray<string>) =>
    (id: string) =>
      ids.includes(id);
  const failed = run(1, "main", "failed", { failure: limit });

  it("moves to the backup for each of the five causes, and to nothing else", () => {
    for (const failure of [limit, spendCap, signedOut, noCredit, pastDue]) {
      const decision = providerFailoverDecision(
        input({ runs: [run(1, "main", "failed", { failure })], usable: usable("second", "third") }),
      );
      assert.strictEqual(decision?.type === "switch" ? decision.to : null, "second");
    }
    // The backup is the only other account the server ever picks for a failed thread.
    assert.strictEqual(
      providerFailoverDecision(input({ runs: [failed], usable: usable("third") }))?.type,
      "wait",
    );
  });

  it("goes on where it is once its own account works again", () => {
    assert.strictEqual(
      providerFailoverDecision(input({ runs: [failed], usable: usable("main", "second") }))?.type,
      "resume",
    );
  });

  it("never acts mid-run, on a blocked thread, or after somebody changed the account", () => {
    const states: ReadonlyArray<Partial<FailoverInput>> = [
      { runs: [failed, run(2, "main", "running")] },
      { runs: [run(1, "main", "failed", { failure: signedOut }), run(2, "main", "queued")] },
      { runs: [failed], blocked: true },
      { runs: [failed], accountId: "third" },
      { runs: [run(1, "main", "interrupted")] },
      { runs: [run(1, "main", "failed", { failure: otherError })] },
    ];
    for (const state of states) {
      assert.isNull(providerFailoverDecision(input({ usable: usable("second"), ...state })));
    }
    // A usage limit keeps messages queued until its reset, so those do not hold the move.
    assert.strictEqual(
      providerFailoverDecision(
        input({ runs: [failed, run(2, "main", "queued")], usable: usable("second") }),
      )?.type,
      "switch",
    );
  });

  it("answers a request to move once its turn is over, unless the user stopped that turn", () => {
    const asked = (status: FailoverRun["status"], ...accounts: ReadonlyArray<string>) =>
      providerFailoverDecision(
        input({
          runs: [run(1, "main", status)],
          requestedByRunId: "run-1",
          usable: usable(...accounts),
        }),
      );
    assert.isNull(asked("running", "main", "second"));
    assert.isNull(asked("interrupted", "main", "second"));
    const moved = asked("completed", "main", "second");
    assert.strictEqual(moved?.type === "requested" ? moved.to : undefined, "second");
    const declined = asked("completed", "main");
    assert.strictEqual(declined?.type === "requested" ? declined.to : undefined, null);
  });
});

describe("isPaidProvider", () => {
  it("recognises API key, Bedrock and Vertex accounts as paid", () => {
    const withAuth = (type: string | undefined) =>
      ({ auth: { status: "authenticated", ...(type === undefined ? {} : { type }) } }) as Pick<
        ServerProvider,
        "auth"
      >;
    assert.deepStrictEqual(
      ["apiKey", "api_key", "bedrock", "vertex", "max", "chatgpt", undefined].map((type) =>
        isPaidProvider(withAuth(type)),
      ),
      [true, true, true, true, false, false, false],
    );
  });
});

describe("a plan that reopens before its reported reset", () => {
  const reading = (usedPercent: number, minutesBeforeNow: number) => ({
    driver: "claudeAgent" as ServerProvider["driver"],
    usageLimits: {
      checkedAt: DateTime.formatIso(at(minutesBeforeNow)),
      windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent }],
    } as ServerProviderUsageLimits,
  });

  it("counts only a confirmed reading with a clear margin as free", () => {
    assert.strictEqual(usageFreeAtMs(reading(0, 1)), nowMs - 60_000);
    // Shown rounded, a window at 99 % can still be refused.
    assert.isNull(usageFreeAtMs(reading(99, 1)));
    assert.isNull(usageFreeAtMs(undefined));
  });

  it("counts a plan as free for one model while another model's own window is full", () => {
    const withWindow = (id: string) => {
      const base = reading(40, 1);
      return {
        ...base,
        usageLimits: {
          ...base.usageLimits,
          windows: [
            ...base.usageLimits.windows,
            { id, kind: "weekly", label: "Weekly", usedPercent: 100 },
          ],
        } as ServerProviderUsageLimits,
      };
    };
    const fableFull = withWindow("seven_day_fable");
    assert.strictEqual(usageFreeAtMs(fableFull, "claude-opus-5-5"), nowMs - 60_000);
    assert.isNull(usageFreeAtMs(fableFull, "claude-fable-5-2"));
    assert.isNull(usageFreeAtMs(fableFull));
    // An unknown scope may cover this model as well.
    assert.isNull(usageFreeAtMs(withWindow("seven_day_other"), "claude-opus-5-5"));
  });

  it("lifts a refusal only by a reading taken after the refusal, and not once that proved wrong", () => {
    const read = (readAtMs: number, freeAtMs: number | null) => ({ readAtMs, freeAtMs });
    const refusal = exhaustionFromRun(run(1, "main", "failed", { failure: limit }))!;
    assert.isTrue(isRefusalLifted(refusal, read(nowMs, nowMs)));
    assert.isFalse(isRefusalLifted(refusal, read(nowMs, refusal.failedAtMs - 1)));
    assert.isFalse(isRefusalLifted(refusal, read(nowMs, null)));
    // A signed out account answers no reading at all, so a full one is proof enough.
    const auth = exhaustionFromRun(run(1, "main", "failed", { failure: signedOut }))!;
    assert.isTrue(isRefusalLifted(auth, read(nowMs, null)));
    assert.isFalse(isRefusalLifted(auth, read(auth.failedAtMs - 1, null)));
    const resumed = run(2, "main", "failed", { failure: limit, continues: 1 });
    assert.isTrue(
      failedAgainOnResume(threadId, resumed, [
        run(1, "main", "failed", { failure: limit }),
        resumed,
      ]),
    );
    assert.isFalse(isRefusalLifted({ ...refusal, ignoresReadings: true }, read(nowMs, nowMs)));
  });

  it("a guessed end falls with a later run of the same model, a named reset does not", () => {
    const guessed = exhaustionFromRun(
      run(1, "main", "failed", { failure: { ...limit, resetAt: null } }),
    )!;
    const named = exhaustionFromRun(run(1, "main", "failed", { failure: limit }))!;
    const after = guessed.failedAtMs + 1;
    assert.isTrue(isRefusalDisproved(guessed, { model: "opus", startedAtMs: after }));
    assert.isFalse(isRefusalDisproved(guessed, { model: "haiku", startedAtMs: after }));
    assert.isFalse(isRefusalDisproved(guessed, { model: "opus", startedAtMs: after - 2 }));
    assert.isFalse(isRefusalDisproved(named, { model: "opus", startedAtMs: after }));
  });
});
