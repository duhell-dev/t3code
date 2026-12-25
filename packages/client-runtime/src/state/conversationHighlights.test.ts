import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHighlights,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveConversationHighlights } from "./conversationHighlights.ts";

const threadId = ThreadId.make("thread");
const at = DateTime.makeUnsafe(0);

function row(
  id: string,
  ordinal: number,
  from: "user" | "agent" | "reply",
  text = id,
): OrchestrationV2ProjectedTurnItem {
  const base = {
    id: TurnItemId.make(`item-${id}`),
    threadId,
    runId: RunId.make(`run-${Math.floor(ordinal / 100)}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    messageId: MessageId.make(id),
    text,
  };
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: base.id,
    item:
      from === "reply"
        ? { ...base, type: "assistant_message", streaming: false }
        : {
            ...base,
            type: "user_message",
            inputIntent: "turn_start",
            attachments: [],
            createdBy: from,
            creationSource: from === "user" ? "web" : "mcp",
          },
  };
}

// Forty reports lie between the reader's first message with its answer and the loaded window.
const server: OrchestrationV2ThreadHighlights = {
  messageCount: 84,
  throughOrdinal: 902,
  own: [],
  rows: [
    { row: row("own", 101, "user"), runStatus: "completed", messagesThrough: 1 },
    { row: row("answer", 105, "reply"), runStatus: "completed", messagesThrough: 4 },
    { row: row("newest", 902, "reply"), runStatus: "completed", messagesThrough: 84 },
  ],
};
const window = [row("report", 901, "agent"), row("newest", 902, "reply")];
const unloadedTop = { hasMoreHistory: true, gaps: [] };

describe("deriveConversationHighlights", () => {
  it("shows the whole history's highlights over a loaded window, with what lies between", () => {
    const found = deriveConversationHighlights({
      threadId,
      loaded: window,
      runs: [],
      server,
      history: unloadedTop,
    });
    expect([...found.reasons.keys()]).toEqual(["own", "answer", "newest"]);
    expect(found.before.get("answer")).toEqual({
      messages: 2,
      steps: true,
      unloaded: [{ afterOrdinal: 101, load: { throughEntryId: "own" } }],
    });
    expect(found.before.get("newest")).toEqual({
      messages: 79,
      steps: false,
      unloaded: [{ afterOrdinal: 105, load: { throughEntryId: "answer" } }],
    });
    expect(found.afterLast).toEqual({ messages: 0, steps: false, unloaded: [] });
    expect(found.outdated).toBe(false);
  });

  it("carries the server's answer forward with rows that arrive later", () => {
    const found = deriveConversationHighlights({
      threadId,
      loaded: [
        ...window,
        row("own-2", 1001, "user"),
        row("note", 1002, "reply"),
        row("answer-2", 1003, "reply"),
        row("report-2", 1101, "agent"),
        row("newest-2", 1102, "reply"),
      ],
      runs: [],
      server,
      history: unloadedTop,
    });
    // The server's newest reply is no longer the newest, so it folds.
    expect([...found.reasons.keys()]).toEqual(["own", "answer", "own-2", "answer-2", "newest-2"]);
    expect(found.before.get("own-2")?.messages).toBe(80);
    expect(found.before.get("answer-2")?.messages).toBe(1);
    expect(found.before.get("newest-2")?.messages).toBe(1);
  });

  it("loads the rest of an opened place from its lower end once the page above it ran out", () => {
    const found = deriveConversationHighlights({
      threadId,
      loaded: [
        row("own", 101, "user"),
        row("answer", 105, "reply"),
        row("r1", 201, "agent"),
        ...window,
      ],
      runs: [],
      server,
      history: {
        hasMoreHistory: false,
        gaps: [{ seamItemId: "item-report", ordinal: 901, afterOrdinal: 201, cursor: "cursor" }],
      },
    });
    expect(found.before.get("newest")).toEqual({
      messages: 79,
      steps: false,
      unloaded: [{ afterOrdinal: 201, load: { gapSeamItemId: "item-report" } }],
    });
  });

  it("drops a rolled back run the server still listed", () => {
    const found = deriveConversationHighlights({
      threadId,
      loaded: window,
      runs: [{ id: "run-1", status: "rolled_back" }],
      server,
      history: unloadedTop,
    });
    expect([...found.reasons.keys()]).toEqual(["newest"]);
  });

  it("reports an answer the reconnected window has moved past", () => {
    const loaded = [row("later", 2001, "agent"), row("later-reply", 2002, "reply")];
    const input = { threadId, loaded, runs: [], server, history: unloadedTop };
    expect(deriveConversationHighlights(input).outdated).toBe(true);
  });
});
