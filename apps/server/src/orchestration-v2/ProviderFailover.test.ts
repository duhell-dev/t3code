import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { OrchestratorDispatchError } from "./Orchestrator.ts";

import {
  exhaustedUntilMs,
  exhaustionFromRun,
  FAILOVER_AUTH_BACKOFF_MS,
  FAILOVER_LIMIT_BACKOFF_MS,
  failoverCause,
  failoverContinuationMessageId,
  failoverNoticeText,
  isPaidProvider,
  normalizeFailoverChain,
  providerFailoverDecision,
  usageExhaustedUntilMs,
  usageFreeAtMs,
  type FailoverInput,
  type FailoverRun,
} from "./ProviderFailover.ts";
import {
  makeSwitchAttempts,
  SWITCH_FAILED_SIGNAL,
  SWITCH_WAIT_SIGNAL,
  type SwitchNotice,
} from "./ProviderFailoverSwitch.ts";

const threadId = ThreadId.make("thread-1");
const chain = ["claudeAgent", "claudeSubB", "claudeApiA", "claudeApiB"];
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

const allUsable = new Map(chain.map((id) => [id, { usable: true }]));

function input(overrides: Partial<FailoverInput>): FailoverInput {
  return {
    chain,
    threadId,
    threadInstanceId: ProviderInstanceId.make("claudeAgent"),
    runs: [],
    blocked: false,
    noticedRunIds: new Set(),
    health: allUsable,
    exhaustedUntil: new Map(),
    usageExhaustedUntil: new Map(),
    nowMs,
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
  it("names the switch with display names and a short reason", () => {
    assert.equal(
      failoverNoticeText({
        type: "switch",
        from: "Main plan",
        to: "API key",
        cause: "usage_limit",
      }),
      "Switched to API key: usage limit reached on Main plan",
    );
    assert.equal(
      failoverNoticeText({ type: "stop", from: "API key", cause: "billing" }),
      "Failover stopped: out of API credit on API key, and no other account is usable",
    );
    assert.equal(
      failoverNoticeText({
        type: "switch",
        from: "Main plan",
        to: "Backup plan",
        cause: "subscription_past_due",
      }),
      "Switched to Backup plan: subscription payment past due on Main plan",
    );
    assert.equal(failoverNoticeText({ type: "return", to: "Main plan" }), "Back on Main plan");
    assert.equal(
      failoverNoticeText({ type: "resume", to: "Main plan" }),
      "Back on Main plan: usable again",
    );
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

describe("normalizeFailoverChain", () => {
  it("keeps strings once, in order", () => {
    assert.deepStrictEqual(normalizeFailoverChain(["a", " b ", 3, "a", "", null, "c"]), [
      "a",
      "b",
      "c",
    ]);
  });
});

describe("providerFailoverDecision", () => {
  it("does nothing without a chain of two", () => {
    const runs = [run(1, "claudeAgent", "failed", { failure: limit })];
    assert.equal(providerFailoverDecision(input({ runs, chain: [] })), null);
    assert.equal(providerFailoverDecision(input({ runs, chain: ["claudeAgent"] })), null);
  });

  it("moves to the next chain instance for each of the five causes", () => {
    for (const failure of [limit, spendCap, signedOut, noCredit, pastDue]) {
      const decision = providerFailoverDecision(
        input({ runs: [run(1, "claudeAgent", "failed", { failure })] }),
      );
      assert.deepStrictEqual(decision, {
        type: "switch",
        failedRunId: RunId.make("run-1"),
        from: "claudeAgent",
        to: "claudeSubB",
        cause: failoverCause(failure)!,
      });
    }
  });

  it("prefers the cheapest usable instance in chain order", () => {
    const decision = providerFailoverDecision(
      input({
        threadInstanceId: ProviderInstanceId.make("claudeApiA"),
        runs: [run(1, "claudeApiA", "failed", { failure: noCredit })],
      }),
    );
    assert.equal(decision?.type === "switch" ? decision.to : null, "claudeAgent");
  });

  it("skips exhausted instances, and uses them again once the time has passed", () => {
    const runs = [run(1, "claudeAgent", "failed", { failure: limit })];
    const exhausted = providerFailoverDecision(
      input({ runs, exhaustedUntil: new Map([["claudeSubB", nowMs + 1]]) }),
    );
    assert.equal(exhausted?.type === "switch" ? exhausted.to : null, "claudeApiA");
    const expired = providerFailoverDecision(
      input({ runs, exhaustedUntil: new Map([["claudeSubB", nowMs]]) }),
    );
    assert.equal(expired?.type === "switch" ? expired.to : null, "claudeSubB");
  });

  it("skips an instance whose usage shows a full window, until that window resets", () => {
    const runs = [run(1, "claudeAgent", "failed", { failure: limit })];
    const full = providerFailoverDecision(
      input({ runs, usageExhaustedUntil: new Map([["claudeSubB", Date.parse(weeklyReset)]]) }),
    );
    assert.equal(full?.type === "switch" ? full.to : null, "claudeApiA");
    const reset = providerFailoverDecision(
      input({ runs, usageExhaustedUntil: new Map([["claudeSubB", nowMs]]) }),
    );
    assert.equal(reset?.type === "switch" ? reset.to : null, "claudeSubB");
  });

  it("skips unauthenticated, disabled and unknown instances", () => {
    const decision = providerFailoverDecision(
      input({
        runs: [run(1, "claudeAgent", "failed", { failure: signedOut })],
        health: new Map([
          ["claudeAgent", { usable: true }],
          ["claudeSubB", { usable: false }],
          ["claudeApiB", { usable: true }],
        ]),
      }),
    );
    assert.equal(decision?.type === "switch" ? decision.to : null, "claudeApiB");
  });

  it("moves one step per failed run and never back to a streak instance its failure still blocks", () => {
    const runs = [
      run(1, "claudeAgent", "failed", { failure: limit }),
      run(2, "claudeSubB", "failed", { failure: limit, continues: 1 }),
    ];
    const decision = providerFailoverDecision(
      input({ runs, threadInstanceId: ProviderInstanceId.make("claudeSubB") }),
    );
    assert.deepStrictEqual(decision, {
      type: "switch",
      failedRunId: RunId.make("run-2"),
      from: "claudeSubB",
      to: "claudeApiA",
      cause: "usage_limit",
    });
  });

  it("stops once every chain instance failed in the streak", () => {
    const runs = [
      run(1, "claudeAgent", "failed", { failure: limit }),
      run(2, "claudeSubB", "failed", { failure: limit, continues: 1 }),
      run(3, "claudeApiA", "failed", { failure: spendCap, continues: 2 }),
      run(4, "claudeApiB", "failed", { failure: spendCap, continues: 3 }),
    ];
    const state = input({
      runs,
      threadInstanceId: ProviderInstanceId.make("claudeApiB"),
    });
    assert.deepStrictEqual(providerFailoverDecision(state), {
      type: "stop",
      failedRunId: RunId.make("run-4"),
      from: "claudeApiB",
      cause: "spend_limit",
      tried: chain,
    });
    // After a switch notice nothing more happens; after a stop it waits for a usable instance.
    assert.equal(providerFailoverDecision({ ...state, noticedRunIds: new Set(["run-4"]) }), null);
    const stopped = {
      ...state,
      noticedRunIds: new Set(["run-4"]),
      stoppedRunIds: new Set(["run-4"]),
    };
    assert.equal(providerFailoverDecision(stopped), null);
    assert.deepStrictEqual(
      providerFailoverDecision({ ...stopped, nowMs: Date.parse(weeklyReset) }),
      {
        type: "resume",
        failedRunId: RunId.make("run-4"),
        from: "claudeApiB",
        to: "claudeAgent",
        cause: "spend_limit",
      },
    );
  });

  it("starts over at the front once a streak instance's failure stopped blocking it", () => {
    const runs = [
      run(1, "claudeAgent", "failed", { failure: limit }),
      run(2, "claudeSubB", "failed", { failure: limit, continues: 1 }),
      run(3, "claudeApiA", "failed", { failure: noCredit, continues: 2 }),
      run(4, "claudeApiB", "failed", { failure: spendCap, continues: 3 }),
    ];
    // Run 3's credit back-off (30 min) has passed; the weekly limits have not reset.
    const decision = providerFailoverDecision(
      input({ runs, threadInstanceId: ProviderInstanceId.make("claudeApiB") }),
    );
    assert.equal(decision?.type === "switch" ? decision.to : null, "claudeApiA");
  });

  it("starts a fresh walk after a message from the user", () => {
    const runs = [
      run(1, "claudeAgent", "failed", { failure: limit }),
      run(2, "claudeSubB", "failed", { failure: limit, continues: 1 }),
      run(3, "claudeSubB", "failed", { failure: limit }),
    ];
    const decision = providerFailoverDecision(
      input({ runs, threadInstanceId: ProviderInstanceId.make("claudeSubB") }),
    );
    assert.equal(decision?.type === "switch" ? decision.to : null, "claudeAgent");
  });

  it("never acts on an interrupted, active or unrelated run", () => {
    assert.equal(
      providerFailoverDecision(input({ runs: [run(1, "claudeAgent", "interrupted")] })),
      null,
    );
    assert.equal(
      providerFailoverDecision(
        input({
          runs: [
            run(1, "claudeAgent", "failed", { failure: limit }),
            run(2, "claudeAgent", "running"),
          ],
        }),
      ),
      null,
    );
    assert.equal(
      providerFailoverDecision(
        input({ runs: [run(1, "claudeAgent", "failed", { failure: otherError })] }),
      ),
      null,
    );
  });

  it("switches past messages that wait because of the failure itself", () => {
    // A usage limit keeps later messages queued without a hold; nothing starts them.
    for (const failure of [limit, spendCap]) {
      const decision = providerFailoverDecision(
        input({
          runs: [run(1, "claudeAgent", "failed", { failure }), run(2, "claudeAgent", "queued")],
        }),
      );
      assert.equal(decision?.type === "switch" ? decision.to : null, "claudeSubB");
    }
    // Signed out or out of credit: the orchestrator holds the queue until someone resumes it.
    for (const failure of [signedOut, noCredit, pastDue]) {
      const decision = providerFailoverDecision(
        input({
          runs: [
            run(1, "claudeAgent", "failed", { failure }),
            { ...run(2, "claudeAgent", "queued"), queueHeld: true },
          ],
        }),
      );
      assert.equal(decision?.type === "switch" ? decision.to : null, "claudeSubB");
    }
    // Not held yet: the queue is about to start or hold it.
    assert.equal(
      providerFailoverDecision(
        input({
          runs: [
            run(1, "claudeAgent", "failed", { failure: signedOut }),
            run(2, "claudeAgent", "queued"),
          ],
        }),
      ),
      null,
    );
  });

  it("leaves blocked threads, foreign instances and threads already moved alone", () => {
    const runs = [run(1, "claudeAgent", "failed", { failure: limit })];
    assert.equal(providerFailoverDecision(input({ runs, blocked: true })), null);
    assert.equal(
      providerFailoverDecision(
        input({
          runs: [run(1, "codex", "failed", { failure: limit })],
          threadInstanceId: ProviderInstanceId.make("codex"),
        }),
      ),
      null,
    );
    assert.equal(
      providerFailoverDecision(
        input({ runs, threadInstanceId: ProviderInstanceId.make("claudeSubB") }),
      ),
      null,
    );
  });

  describe("going back", () => {
    const moved = [
      run(1, "claudeAgent", "failed", { failure: limit }),
      run(2, "claudeSubB", "failed", { failure: signedOut, continues: 1 }),
      run(3, "claudeApiA", "completed", { continues: 2 }),
    ];
    const movedState = input({
      runs: moved,
      threadInstanceId: ProviderInstanceId.make("claudeApiA"),
      exhaustedUntil: new Map([
        ["claudeAgent", nowMs + 60_000],
        ["claudeSubB", nowMs + 60_000],
      ]),
    });

    it("stays while the earlier instances are exhausted", () => {
      assert.equal(providerFailoverDecision(movedState), null);
    });

    it("returns to the first earlier instance that works again, between runs", () => {
      const decision = providerFailoverDecision({
        ...movedState,
        exhaustedUntil: new Map([["claudeSubB", nowMs + 60_000]]),
      });
      assert.deepStrictEqual(decision, {
        type: "return",
        lastRunId: RunId.make("run-3"),
        from: "claudeApiA",
        to: "claudeAgent",
      });
    });

    it("never goes back to an instance whose usage shows a full window", () => {
      const free = { ...movedState, exhaustedUntil: new Map() };
      const decision = providerFailoverDecision({
        ...free,
        usageExhaustedUntil: new Map([["claudeAgent", Date.parse(weeklyReset)]]),
      });
      assert.equal(decision?.type === "return" ? decision.to : null, "claudeSubB");
      assert.equal(
        providerFailoverDecision({
          ...free,
          usageExhaustedUntil: new Map([
            ["claudeAgent", Date.parse(weeklyReset)],
            ["claudeSubB", nowMs + 60_000],
          ]),
        }),
        null,
      );
    });

    it("never goes back mid-run or after a manual switch", () => {
      const free = { ...movedState, exhaustedUntil: new Map<string, number>() };
      assert.equal(
        providerFailoverDecision({
          ...free,
          runs: [...moved, run(4, "claudeApiA", "running")],
        }),
        null,
      );
      assert.equal(
        providerFailoverDecision({
          ...free,
          threadInstanceId: ProviderInstanceId.make("claudeApiB"),
        }),
        null,
      );
      assert.equal(
        providerFailoverDecision({
          ...free,
          runs: [...moved, run(4, "claudeApiB", "completed")],
        }),
        null,
      );
    });

    it("returns to the first usable instance of the whole chain, before where the thread started", () => {
      const startedOnSecond = [
        run(1, "claudeSubB", "failed", { failure: limit }),
        run(2, "claudeApiA", "completed", { continues: 1 }),
      ];
      const decision = providerFailoverDecision(
        input({
          runs: startedOnSecond,
          threadInstanceId: ProviderInstanceId.make("claudeApiA"),
        }),
      );
      assert.equal(decision?.type === "return" ? decision.to : null, "claudeAgent");
    });
  });
});

describe("paid API accounts in the chain", () => {
  const paidApis = new Map([
    ["claudeAgent", { usable: true }],
    ["claudeSubB", { usable: true }],
    ["claudeApiA", { usable: true, paid: true }],
    ["claudeApiB", { usable: true, paid: true }],
  ]);
  const failedOnSecondPlan = {
    threadInstanceId: ProviderInstanceId.make("claudeSubB"),
    runs: [
      run(1, "claudeAgent", "failed", { failure: limit }),
      run(2, "claudeSubB", "failed", { failure: limit, continues: 1 }),
    ],
    health: paidApis,
  };

  it("stops instead of moving to a paid account without the setting", () => {
    assert.deepStrictEqual(providerFailoverDecision(input(failedOnSecondPlan)), {
      type: "stop",
      failedRunId: RunId.make("run-2"),
      from: "claudeSubB",
      cause: "usage_limit",
      tried: ["claudeAgent", "claudeSubB"],
    });
  });

  it("moves to a paid account only when allowed, and says so in the notice", () => {
    assert.deepStrictEqual(
      providerFailoverDecision(input({ ...failedOnSecondPlan, allowPaid: true })),
      {
        type: "switch",
        failedRunId: RunId.make("run-2"),
        from: "claudeSubB",
        to: "claudeApiA",
        cause: "usage_limit",
      },
    );
    assert.equal(
      failoverNoticeText({
        type: "switch",
        from: "Second plan",
        to: "API key",
        cause: "usage_limit",
        paid: true,
      }),
      "Switched to API key (paid API account): usage limit reached on Second plan",
    );
  });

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

describe("failover switch while background work runs", () => {
  // The orchestrator's refusal of provider.switch while the session still runs background work.
  const backgroundRefusal =
    "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.";

  const sweeps = (refuse: () => string | null) => {
    const switches = makeSwitchAttempts();
    const commandIds: Array<CommandId> = [];
    const notices: Array<SwitchNotice> = [];
    const attempt = (atMs: number) =>
      switches.attempt({
        key: "provider-failover:run-1",
        threadId,
        commandPrefix: "provider-failover-switch:run-1",
        nowMs: atMs,
        from: "Plan A",
        to: "Plan B",
        waitNoticed: notices.some((notice) => notice.signal === SWITCH_WAIT_SIGNAL),
        dispatch: (commandId) =>
          Effect.suspend(() => {
            commandIds.push(commandId);
            const refusal = refuse();
            return refusal === null
              ? Effect.void
              : Effect.fail(
                  new OrchestratorDispatchError({
                    commandId,
                    commandType: "provider.switch",
                    cause: refusal,
                  }),
                );
          }),
        notice: (notice) => Effect.sync(() => notices.push(notice)),
      });
    return { switches, attempt, commandIds, notices };
  };

  it.effect("waits at the limit while background work runs and switches once it ends", () =>
    Effect.gen(function* () {
      let backgroundWork = true;
      const failover = sweeps(() => (backgroundWork ? backgroundRefusal : null));

      assert.deepStrictEqual(yield* failover.attempt(nowMs), {
        type: "waiting",
        retryAtMs: nowMs + 5_000,
      });
      assert.deepStrictEqual(failover.notices, [
        {
          signal: SWITCH_WAIT_SIGNAL,
          title: "Provider failover waiting",
          message:
            "Switch to Plan B waits: Plan A is still running background agents or commands. It follows as soon as they finish, or press Stop to switch now",
        },
      ]);

      // Not due: no dispatch, so no tight loop of refusals.
      yield* failover.attempt(nowMs + 1_000);
      assert.lengthOf(failover.commandIds, 1);

      // Due while the work still runs: another refusal under a new id, no second wait line.
      assert.deepStrictEqual(yield* failover.attempt(nowMs + 5_000), {
        type: "waiting",
        retryAtMs: nowMs + 15_000,
      });
      assert.lengthOf(failover.notices, 1);

      // The work ends; the provider thread update nudges the switch before its back-off.
      backgroundWork = false;
      assert.isTrue(failover.switches.nudge(threadId));
      assert.deepStrictEqual(yield* failover.attempt(nowMs + 6_000), { type: "switched" });
      assert.lengthOf(failover.commandIds, 3);
      assert.strictEqual(new Set(failover.commandIds).size, 3);
      assert.isFalse(failover.switches.nudge(threadId));
    }),
  );

  it.effect("reports any other refusal as an error line at once", () =>
    Effect.gen(function* () {
      const failover = sweeps(() => "The target provider instance is unavailable.");
      assert.deepStrictEqual(yield* failover.attempt(nowMs), {
        type: "failed",
        reason: "The target provider instance is unavailable.",
      });
      assert.deepStrictEqual(failover.notices, [
        {
          signal: SWITCH_FAILED_SIGNAL,
          title: "Provider failover failed",
          level: "error",
          message: "Switch to Plan B failed: The target provider instance is unavailable.",
        },
      ]);
    }),
  );

  it.effect("forgets a wait whose decision went away", () =>
    Effect.gen(function* () {
      const failover = sweeps(() => backgroundRefusal);
      yield* failover.attempt(nowMs);
      failover.switches.keepOnly(new Set());
      assert.isFalse(failover.switches.nudge(threadId));
    }),
  );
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

  it("resumes a stopped thread on the instance whose newer reading shows room", () => {
    const first = run(1, "claudeAgent", "failed", { failure: limit });
    const stopped = {
      runs: [first],
      noticedRunIds: new Set(["run-1"]),
      stoppedRunIds: new Set(["run-1"]),
    };
    const full = new Map(chain.map((id) => [id, nowMs + 60_000]));
    const otherFull = new Map([...full].filter(([id]) => id !== "claudeAgent"));
    assert.isNull(providerFailoverDecision(input({ ...stopped, exhaustedUntil: full })));
    // A reading from before the refusal says nothing.
    const before = new Map([["claudeAgent", DateTime.toEpochMillis(first.completedAt!) - 1]]);
    assert.isNull(
      providerFailoverDecision(
        input({ ...stopped, exhaustedUntil: otherFull, usageFreeAt: before }),
      ),
    );
    const after = new Map([["claudeAgent", nowMs]]);
    const decision = providerFailoverDecision(
      input({ ...stopped, exhaustedUntil: otherFull, usageFreeAt: after }),
    );
    assert.strictEqual(decision?.type, "resume");
    assert.strictEqual(decision?.type === "resume" ? decision.to : null, "claudeAgent");
  });
});
