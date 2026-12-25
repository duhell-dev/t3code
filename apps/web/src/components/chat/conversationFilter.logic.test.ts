import type { ConversationHighlights } from "@t3tools/client-runtime/state/conversation-highlights";
import { MessageId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { filterTimelineRows, firstProseLine, rowKeepingPlace } from "./conversationFilter.logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

const message = (id: string, role: "user" | "assistant" = "assistant") =>
  ({
    kind: "message",
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    message: { id: MessageId.make(id), role, text: id },
    projectedItem: { item: { ordinal: 1 } },
  }) as unknown as MessagesTimelineRow;
const event = (id: string, item: Partial<OrchestrationV2TurnItem>) =>
  ({
    kind: "event",
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    projectedItem: { item: { ordinal: 1, ...item } },
  }) as unknown as MessagesTimelineRow;
const interval = (messages: number, steps = false) => ({ messages, steps, unloaded: [] });

const latestRunId = RunId.make("run-latest");
const highlights: ConversationHighlights = {
  rows: [],
  reasons: new Map([
    ["own", "own"],
    ["answer", "answer"],
    ["picture", "media"],
  ]),
  before: new Map([
    ["own", interval(0)],
    ["answer", interval(2, true)],
    ["picture", interval(40)],
  ]),
  afterLast: interval(1),
  outdated: false,
};
const rows = [
  message("own", "user"),
  message("note-1"),
  message("note-2"),
  message("answer"),
  message("report", "user"),
  message("picture"),
  event("question", { type: "user_input_request", status: "waiting" }),
  event("failure", { type: "error", status: "failed", runId: latestRunId }),
  event("old-failure", { type: "error", status: "failed", runId: RunId.make("run-old") }),
  message("tail", "user"),
];
const summary = (opened: ReadonlyArray<string> = []) =>
  filterTimelineRows({ rows, highlights, opened: new Set(opened), latestRunId }).rows.map((row) =>
    row.kind === "between" ? `${row.id}=${row.messages}` : row.id,
  );

describe("filterTimelineRows", () => {
  it("folds what lies between highlights and keeps what waits for the reader", () => {
    expect(summary()).toEqual([
      "own",
      "between:own=2",
      "answer",
      "between:answer=40",
      "picture",
      "question",
      "failure",
      "between:picture=1",
    ]);
  });

  it("keeps the notice that no account is left, and folds a switch that went through", () => {
    const notice = (signal: string) =>
      event(signal, {
        id: TurnItemId.make(`item:signal:${signal}`),
        type: "system_notice",
        runId: latestRunId,
      });
    const noticeRows = [message("own", "user"), notice("provider-failover-stop")];
    const shown = (list: ReadonlyArray<MessagesTimelineRow>) =>
      filterTimelineRows({ rows: list, highlights, opened: new Set(), latestRunId }).rows.map(
        (row) => row.id,
      );
    expect(shown(noticeRows)).toContain("provider-failover-stop");
    expect(shown([message("own", "user"), notice("provider-failover")])).not.toContain(
      "provider-failover",
    );
  });

  it("opens one place in place", () => {
    expect(summary(["between:own"]).slice(0, 5)).toEqual([
      "own",
      "between:own=2",
      "note-1",
      "note-2",
      "answer",
    ]);
  });

  it("keeps the reader's place at the next row that stays", () => {
    const filtered = filterTimelineRows({ rows, highlights, opened: new Set(), latestRunId }).rows;
    expect(rowKeepingPlace(rows, filtered, "note-1", true)).toBe("answer");
    expect(rowKeepingPlace(rows, filtered, "tail", true)).toBe("failure");
    expect(rowKeepingPlace(filtered, rows, "between:own", false)).toBe("answer");
  });
});

it("shortens a reply to its first words", () => {
  expect(firstProseLine("![a](/x.png)\n\n---\n## **Done** at last\nMore", ["![a](/x.png)"])).toBe(
    "Done at last",
  );
});
