import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
/**
 * duHell fork: one timeline row per provider switch. A failover writes a notice on the failed
 * run, the next run carries upstream's context handoff rows, and a forward switch also sends a
 * continuation message for the model. The notice becomes the row; the rest folds into it.
 */

const FAILOVER_SIGNALS = [
  "provider-failover",
  "provider-failover-stop",
  "provider-failover-failed",
  "provider-failover-resume",
  "provider-failover-return",
] as const;
export type FailoverSignal = (typeof FAILOVER_SIGNALS)[number];

const CONTINUATION_MESSAGE_PREFIX = "failover-continue:";
// ProviderTurnStartService titles the handoff of a native resume that fell back.
const RECOVERED_CONTEXT_TITLE = "Recovered context";

type HandoffItem = Extract<OrchestrationV2TurnItem, { type: "handoff" }>;

export interface ProviderSwitchDetail {
  readonly signal: FailoverSignal;
  /** The account failure that caused the switch; its error row is folded away. */
  readonly failure: OrchestrationV2ProviderFailure | null;
  /** The handoff rows of the run that started on the new account. */
  readonly handoffs: ReadonlyArray<HandoffItem>;
  /** The text the model got after the switch. */
  readonly continuation: string | null;
}

/** The failover step a turn item records, from the worker's per-run signal item id. */
export function failoverNoticeSignal(item: OrchestrationV2TurnItem): FailoverSignal | null {
  if (item.type !== "system_notice") return null;
  return FAILOVER_SIGNALS.find((signal) => item.id.endsWith(`:signal:${signal}`)) ?? null;
}

const details = new WeakMap<OrchestrationV2TurnItem, ProviderSwitchDetail>();

/** The row each notice folded into last, by its source row. */
const foldedRows = new WeakMap<object, { readonly item: OrchestrationV2TurnItem }>();

const sameDetail = (left: ProviderSwitchDetail, right: ProviderSwitchDetail) =>
  left.failure === right.failure &&
  left.continuation === right.continuation &&
  left.handoffs.length === right.handoffs.length &&
  left.handoffs.every((handoff, index) => handoff === right.handoffs[index]);

/** What foldProviderSwitchItems folded into this notice, or undefined for any other item. */
export function providerSwitchDetail(
  item: OrchestrationV2TurnItem,
): ProviderSwitchDetail | undefined {
  return details.get(item);
}

/**
 * Folds each failover step's error, continuation and handoff rows into its notice, and drops a
 * recovery handoff that sits beside a switch handoff of the same run. Returns `rows` itself when
 * there is nothing to fold.
 */
export function foldProviderSwitchItems<Row extends { readonly item: OrchestrationV2TurnItem }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
  const hidden = new Set<OrchestrationV2TurnItem>();
  // A native resume that falls back adds a "Recovered context" handoff from the run's own
  // instance ahead of the switch's handoff; beside that one it only repeats the target.
  const switchHandoffRuns = new Set(
    rows.flatMap(({ item }) =>
      item.type === "handoff" && item.runId !== null && item.title !== RECOVERED_CONTEXT_TITLE
        ? [item.runId]
        : [],
    ),
  );
  for (const { item } of rows) {
    if (
      item.type === "handoff" &&
      item.title === RECOVERED_CONTEXT_TITLE &&
      item.runId !== null &&
      switchHandoffRuns.has(item.runId)
    ) {
      hidden.add(item);
    }
  }
  const notices = new Map<OrchestrationV2TurnItem, Row>();
  rows.forEach(({ item }, index) => {
    const signal = failoverNoticeSignal(item);
    if (signal === null || item.runId === null) return;
    let failure: OrchestrationV2ProviderFailure | null = null;
    if (signal === "provider-failover") {
      for (const { item: candidate } of rows) {
        if (
          candidate.runId === item.runId &&
          candidate.type === "error" &&
          candidate.status === "failed"
        ) {
          failure = candidate.failure;
          hidden.add(candidate);
        }
      }
    }
    const nextRunId = rows
      .slice(index + 1)
      .find((row) => row.item.runId !== null && row.item.runId !== item.runId)?.item.runId;
    const handoffs: Array<HandoffItem> = [];
    let continuation: string | null = null;
    for (const { item: candidate } of nextRunId === undefined ? [] : rows.slice(index + 1)) {
      if (candidate.runId !== nextRunId) continue;
      if (candidate.type === "handoff") {
        handoffs.push(candidate);
        hidden.add(candidate);
      }
      if (
        candidate.type === "user_message" &&
        candidate.messageId.startsWith(CONTINUATION_MESSAGE_PREFIX)
      ) {
        continuation = candidate.text;
        hidden.add(candidate);
      }
    }
    const source = rows[index]!;
    const detail: ProviderSwitchDetail = { signal, failure, handoffs, continuation };
    // The timeline reuses its work by row identity, so an unchanged notice keeps its row. A new
    // one, when handoffs arrive later, makes the row that renders it draw again.
    let folded = foldedRows.get(source) as Row | undefined;
    if (folded === undefined || !sameDetail(details.get(folded.item)!, detail)) {
      const notice = { ...item };
      details.set(notice, detail);
      folded = { ...source, item: notice };
      foldedRows.set(source, folded);
    }
    notices.set(item, folded);
  });
  if (hidden.size === 0 && notices.size === 0) return rows;
  return rows.flatMap((row) => (hidden.has(row.item) ? [] : [notices.get(row.item) ?? row]));
}

/** Why an account refused work, in the server's words. */
const SWITCH_CAUSES = [
  "usage limit reached",
  "signed out",
  "out of API credit",
  "subscription payment past due",
  "API spend limit reached",
] as const;
export type ProviderSwitchCause = (typeof SWITCH_CAUSES)[number];

/** What a failover notice says, so a client can say it in the reader's language. */
export type ProviderSwitchNotice =
  | {
      readonly type: "switch";
      readonly to: string;
      readonly paid: boolean;
      /** Null when the agent asked for the move itself. */
      readonly reason: { readonly cause: ProviderSwitchCause; readonly from: string } | null;
    }
  | {
      readonly type: "wait";
      readonly reason: { readonly cause: ProviderSwitchCause; readonly from: string };
      readonly backup: string | null;
    }
  | { readonly type: "back"; readonly to: string; readonly usableAgain: boolean }
  | { readonly type: "failed"; readonly to: string; readonly detail: string };

const CAUSE = `(${SWITCH_CAUSES.join("|")})`;
const SWITCHED = new RegExp(
  `^Switched to (.+?)( \\(paid API account\\))?: (?:${CAUSE} on (.+)|asked for by the agent)$`,
);
const WAITING = new RegExp(
  `^Waiting: ${CAUSE} on (.+), and (?:there is no backup account|the backup (.+) is not usable either)$`,
);
const LEGACY_CAUSES: ReadonlyArray<readonly [RegExp, ProviderSwitchCause]> = [
  [/spend limit/, "API spend limit reached"],
  [/usage limit/, "usage limit reached"],
  [/not logged in/, "signed out"],
  [/API credit/, "out of API credit"],
];
const legacyCause = (text: string) => LEGACY_CAUSES.find(([pattern]) => pattern.test(text))?.[1];

/**
 * Reads the server's English notice line, or null when it is none of the known ones. Servers
 * before the short lines wrote prose with instance ids, which `displayName` turns into names.
 */
export function parseProviderSwitchNotice(
  message: string,
  displayName: (instanceId: ProviderInstanceId) => string,
): ProviderSwitchNotice | null {
  const name = (id: string | undefined) => displayName((id ?? "") as ProviderInstanceId);
  let match = SWITCHED.exec(message);
  if (match) {
    const cause = match[3] as ProviderSwitchCause | undefined;
    return {
      type: "switch",
      to: match[1]!,
      paid: match[2] !== undefined,
      reason: cause === undefined ? null : { cause, from: match[4]! },
    };
  }
  match = WAITING.exec(message);
  if (match) {
    return {
      type: "wait",
      reason: { cause: match[1] as ProviderSwitchCause, from: match[2]! },
      backup: match[3] ?? null,
    };
  }
  match = /^Back on (.+?)(: usable again)?$/.exec(message);
  if (match) return { type: "back", to: match[1]!, usableAgain: match[2] !== undefined };
  match = /^Switch to (.+?) failed: ([\s\S]+)$/.exec(message);
  if (match) return { type: "failed", to: match[1]!, detail: match[2]! };
  match = /^Switched from (\S+) to (\S+) because \S+ failed: (.+?)\. Continuing there\.$/.exec(
    message,
  );
  const cause = match ? legacyCause(match[3]!) : undefined;
  if (match && cause !== undefined) {
    return {
      type: "switch",
      to: name(match[2]),
      paid: false,
      reason: { cause, from: name(match[1]) },
    };
  }
  match = /^Switched back from \S+ to (\S+) because /.exec(message);
  if (match) return { type: "back", to: name(match[1]), usableAgain: false };
  match = /^Resumed on (\S+): it is usable again/.exec(message);
  if (match) return { type: "back", to: name(match[1]), usableAgain: true };
  return null;
}

const FAILURE_SUMMARIES: ReadonlyArray<
  readonly [(failure: OrchestrationV2ProviderFailure) => boolean, string]
> = [
  [
    (failure) =>
      failure.code === "api_spend_limit" ||
      /reached your specified API usage limits/i.test(failure.message),
    "API spend limit reached",
  ],
  [(failure) => failure.class === "usage_limit", "Usage limit reached"],
  // Servers before the billing code reported it as api_error_403; the text names it either way.
  [
    (failure) =>
      /can.t use your Claude subscription, usually because a payment is past due/i.test(
        failure.message,
      ),
    "Subscription payment past due",
  ],
  [
    (failure) =>
      failure.code === "billing_error" || /credit balance is too low/i.test(failure.message),
    "Out of API credit",
  ],
  [
    (failure) =>
      failure.code === "authentication_failed" ||
      /not logged in|please run \/login|invalid api key|authentication_error|oauth token has expired|\b401\b/i.test(
        failure.message,
      ),
    "Signed out of the provider",
  ],
  [(failure) => /overloaded|\b529\b/i.test(failure.message), "The provider is overloaded"],
  [(failure) => /rate.?limit|\b429\b/i.test(failure.message), "Rate limited by the provider"],
  [(failure) => failure.class === "transport_error", "Lost the connection to the provider"],
];

/** A short reading of a provider failure, or null when its own title says enough. */
export function providerFailureSummary(failure: OrchestrationV2ProviderFailure): string | null {
  return FAILURE_SUMMARIES.find(([matches]) => matches(failure))?.[1] ?? null;
}
