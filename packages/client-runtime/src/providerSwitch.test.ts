import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  foldProviderSwitchItems,
  parseProviderSwitchNotice,
  providerFailureSummary,
  providerSwitchDetail,
} from "./providerSwitch.ts";

const item = (fields: Record<string, unknown>) => ({
  item: { status: "completed", title: null, ...fields } as unknown as OrchestrationV2TurnItem,
});
const notice = (runId: string, signal: string) =>
  item({
    id: `turn-item:run:${runId}:signal:${signal}`,
    runId,
    type: "system_notice",
    message: "Back on Main plan",
  });
const handoff = (id: string, runId: string, title: string) =>
  item({ id, runId, type: "handoff", title });
const creditFailure: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "Credit balance is too low",
  code: "billing_error",
  retryable: false,
};
const subscriptionPastDue =
  "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
const ids = (rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
  rows.map(({ item }) => item.id);

describe("foldProviderSwitchItems", () => {
  it("folds a return's handoff rows into its notice", () => {
    const rows = [
      item({ id: "answer", runId: "r1", type: "assistant_message" }),
      notice("r1", "provider-failover-return"),
      handoff("recovered", "r2", "Recovered context"),
      handoff("switch", "r2", "Provider handoff"),
      item({ id: "next", runId: "r2", type: "user_message", messageId: "m2" }),
    ];
    const folded = foldProviderSwitchItems(rows);
    expect(ids(folded)).toEqual([
      "answer",
      "turn-item:run:r1:signal:provider-failover-return",
      "next",
    ]);
    expect(providerSwitchDetail(folded[1]!.item)).toMatchObject({
      signal: "provider-failover-return",
      failure: null,
      continuation: null,
    });
    expect(providerSwitchDetail(folded[1]!.item)?.handoffs.map(({ id }) => id)).toEqual([
      "recovered",
      "switch",
    ]);
  });

  it("folds a switch's failure and continuation, and leaves later runs alone", () => {
    const rows = [
      item({ id: "error", runId: "r1", type: "error", status: "failed", failure: creditFailure }),
      notice("r1", "provider-failover"),
      handoff("switch", "r2", "Provider handoff"),
      item({
        id: "continue",
        runId: "r2",
        type: "user_message",
        messageId: "failover-continue:t:r1",
        text: "The previous provider instance stopped working.",
      }),
      item({ id: "work", runId: "r2", type: "assistant_message" }),
      handoff("later", "r3", "Provider handoff"),
    ];
    const folded = foldProviderSwitchItems(rows);
    expect(ids(folded)).toEqual(["turn-item:run:r1:signal:provider-failover", "work", "later"]);
    expect(providerSwitchDetail(folded[0]!.item)).toMatchObject({
      failure: creditFailure,
      continuation: "The previous provider instance stopped working.",
    });
  });

  it("keeps the notice row while later text streams, and replaces it when a handoff arrives", () => {
    const failed = [
      item({ id: "error", runId: "r1", type: "error", status: "failed", failure: creditFailure }),
      notice("r1", "provider-failover"),
      handoff("switch", "r2", "Provider handoff"),
    ];
    const streaming = (text: string) =>
      foldProviderSwitchItems([
        ...failed,
        item({ id: "work", runId: "r2", type: "assistant_message", text }),
      ])[0]!;
    // The timeline caches rows by identity, so a new object here rebuilds everything after it.
    const row = streaming("Work");
    expect(streaming("Working")).toBe(row);

    const late = foldProviderSwitchItems([
      ...failed,
      handoff("late", "r2", "Provider handoff"),
    ])[0]!;
    expect(late.item).not.toBe(row.item);
    expect(providerSwitchDetail(late.item)?.handoffs.map(({ id }) => id)).toEqual([
      "switch",
      "late",
    ]);
    expect(providerSwitchDetail(row.item)?.handoffs.map(({ id }) => id)).toEqual(["switch"]);
  });

  it("drops a recovery handoff beside a switch handoff without any failover", () => {
    const rows = [
      handoff("recovered", "r2", "Recovered context"),
      handoff("switch", "r2", "Provider handoff"),
      handoff("alone", "r3", "Recovered context"),
    ];
    expect(ids(foldProviderSwitchItems(rows))).toEqual(["switch", "alone"]);
    const untouched = [handoff("switch", "r2", "Provider handoff")];
    expect(foldProviderSwitchItems(untouched)).toBe(untouched);
  });
});

describe("parseProviderSwitchNotice", () => {
  const names: Record<string, string> = { claudeAgent: "Main plan", claudeBackup: "Backup plan" };
  const read = (message: string) =>
    parseProviderSwitchNotice(message, (id: ProviderInstanceId) => names[id] ?? id);
  const reason = { cause: "usage limit reached", from: "Main: plan on call" };

  it.each([
    [
      "Switched to Backup plan: usage limit reached on Main: plan on call",
      { type: "switch", to: "Backup plan", paid: false, reason },
    ],
    [
      "Switched to Key (paid API account): asked for by the agent",
      { type: "switch", to: "Key", paid: true, reason: null },
    ],
    [
      "Waiting: usage limit reached on Main: plan on call, and there is no backup account",
      { type: "wait", reason, backup: null },
    ],
    [
      "Waiting: usage limit reached on Main: plan on call, and the backup Spare is not usable either",
      { type: "wait", reason, backup: "Spare" },
    ],
    ["Back on Main plan: usable again", { type: "back", to: "Main plan", usableAgain: true }],
    ["Switch to Spare failed: no room", { type: "failed", to: "Spare", detail: "no room" }],
    [
      "Switched back from claudeBackup to claudeAgent because claudeAgent is usable again. The next run starts there.",
      { type: "back", to: "Main plan", usableAgain: false },
    ],
    [
      "Switched from claudeAgent to claudeBackup because claudeAgent failed: its usage limit is reached. Continuing there.",
      {
        type: "switch",
        to: "Backup plan",
        paid: false,
        reason: { cause: "usage limit reached", from: "Main plan" },
      },
    ],
    ["Something new", null],
  ])("reads %s", (message, notice) => {
    expect(read(message)).toEqual(notice);
  });
});

describe("providerFailureSummary", () => {
  const failure = (
    fields: Partial<OrchestrationV2ProviderFailure>,
  ): OrchestrationV2ProviderFailure => ({
    class: "provider_error",
    message: "Something failed",
    code: null,
    retryable: null,
    ...fields,
  });

  it.each([
    [failure({ code: "billing_error", message: "Credit balance is too low" }), "Out of API credit"],
    [failure({ message: "API Error: 400 Credit balance is too low" }), "Out of API credit"],
    [
      failure({ code: "billing_error", message: subscriptionPastDue }),
      "Subscription payment past due",
    ],
    [
      failure({ code: "api_error_403", message: subscriptionPastDue }),
      "Subscription payment past due",
    ],
    [
      failure({
        code: "api_error_403",
        message:
          "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access",
      }),
      null,
    ],
    [
      failure({
        class: "usage_limit",
        code: "api_spend_limit",
        message: "You have reached your specified API usage limits.",
      }),
      "API spend limit reached",
    ],
    [failure({ class: "usage_limit", message: "5-hour limit reached" }), "Usage limit reached"],
    [
      failure({ code: "authentication_failed", message: "Not logged in" }),
      "Signed out of the provider",
    ],
    [
      failure({
        message: 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
      }),
      "Signed out of the provider",
    ],
    [failure({ message: "API Error: 529 Overloaded" }), "The provider is overloaded"],
    [failure({}), null],
  ])("%#", (input, summary) => {
    expect(providerFailureSummary(input)).toBe(summary);
  });
});
