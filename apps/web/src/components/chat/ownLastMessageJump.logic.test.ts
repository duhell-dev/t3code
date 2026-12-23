import { MessageId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { ownLastMessageRow, shouldOfferOwnLastMessageJump } from "./ownLastMessageJump.logic";

const at = "2026-01-01T00:00:00.000Z";

function messageRow(id: string, message: Record<string, unknown>): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt: at,
    message: {
      id: MessageId.make(id),
      role: "user",
      text: id,
      streaming: false,
      createdAt: at,
      updatedAt: at,
      ...message,
    },
  } as MessagesTimelineRow;
}

describe("ownLastMessageRow", () => {
  it("skips messages that agents, tasks and guests posted after the reader's own", () => {
    const rows = [
      messageRow("typed", { createdBy: "user", creationSource: "web" }),
      messageRow("reply", { role: "assistant" }),
      messageRow("agent-sent", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("sender"),
      }),
      messageRow("server-sent", { createdBy: "agent", creationSource: "server" }),
      messageRow("task", { scheduledTaskId: ScheduledTaskId.make("task") }),
      messageRow("guest", { context: { guest: { name: "Guest", text: "hi" } } }),
      messageRow("later-reply", { role: "assistant" }),
    ];
    expect(ownLastMessageRow(rows)).toEqual({ index: 0, rowId: "typed" });
  });

  it("finds nothing in a thread the reader never wrote in", () => {
    const rows = [
      messageRow("agent-sent", { createdBy: "agent", creationSource: "mcp" }),
      messageRow("reply", { role: "assistant" }),
    ];
    expect(ownLastMessageRow(rows)).toBeNull();
  });
});

describe("shouldOfferOwnLastMessageJump", () => {
  const visible = { top: 100, bottom: 700 };

  it("offers the jump while the message is out of view or cut off", () => {
    expect(shouldOfferOwnLastMessageJump({ hasOwnMessage: true, message: null, visible })).toBe(
      true,
    );
    expect(
      shouldOfferOwnLastMessageJump({
        hasOwnMessage: true,
        message: { top: 60, bottom: 160 },
        visible,
      }),
    ).toBe(true);
    expect(
      shouldOfferOwnLastMessageJump({
        hasOwnMessage: true,
        message: { top: 650, bottom: 760 },
        visible,
      }),
    ).toBe(true);
  });

  it("hides the jump when the message is fully visible or missing", () => {
    expect(
      shouldOfferOwnLastMessageJump({
        hasOwnMessage: true,
        message: { top: 99.5, bottom: 700.5 },
        visible,
      }),
    ).toBe(false);
    expect(shouldOfferOwnLastMessageJump({ hasOwnMessage: false, message: null, visible })).toBe(
      false,
    );
  });
});
