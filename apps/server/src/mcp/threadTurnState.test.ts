import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { threadTurnState, type ThreadTurnStateInput } from "./threadTurnState.ts";

const NOW = Date.UTC(2026, 0, 1, 12, 0);
const minutesAgo = (minutes: number) => DateTime.makeUnsafe(NOW - minutes * 60_000);
const run = RunId.make("run:active");

const activeRun = (startedMinutesAgo: number): ThreadTurnStateInput["runs"][number] => ({
  id: run,
  ordinal: 3,
  status: "running",
  startedAt: minutesAgo(startedMinutesAgo),
  requestedAt: minutesAgo(startedMinutesAgo),
});

const pending = (
  id: string,
  ordinal: number,
  inputIntent = "steer",
): ThreadTurnStateInput["pendingMessages"][number] => ({
  type: "user_message",
  status: "pending",
  runId: run,
  ordinal,
  startedAt: null,
  updatedAt: minutesAgo(1),
  inputIntent,
  messageId: MessageId.make(id),
});

const item = (
  type: ThreadTurnStateInput["recentItems"][number]["type"],
  status: ThreadTurnStateInput["recentItems"][number]["status"],
  ordinal: number,
  startedMinutesAgo: number,
): ThreadTurnStateInput["recentItems"][number] => ({
  type,
  status,
  runId: run,
  ordinal,
  startedAt: minutesAgo(startedMinutesAgo),
  updatedAt: minutesAgo(startedMinutesAgo),
});

describe("threadTurnState", () => {
  it("counts only unread messages sent before the caller's", () => {
    const state = threadTurnState({
      runs: [activeRun(40)],
      pendingMessages: [
        pending("m1", 10),
        pending("m2", 11, "queued_turn"),
        pending("mine", 13),
        pending("later", 14),
      ],
      recentItems: [
        item("assistant_message", "completed", 12, 1),
        item("command_execution", "completed", 9, 2),
      ],
      nowMs: NOW,
      sentMessageId: MessageId.make("mine"),
    });
    expect(state).toEqual({
      state: "working",
      turnMinutes: 40,
      waitingMessages: 2,
      lastToolCallMinutes: 2,
      toolCallRunning: false,
      summary: "Working for 40 min, 2 messages ahead of yours, last tool call 2 min ago.",
    });
  });

  it("says messages wait for a tool call that is still running", () => {
    const state = threadTurnState({
      runs: [activeRun(362)],
      pendingMessages: [pending("m1", 20), pending("m2", 21)],
      recentItems: [item("command_execution", "running", 19, 358)],
      nowMs: NOW,
    });
    expect(state.toolCallRunning).toBe(true);
    expect(state.summary).toBe(
      "Working for 6 h 2 min, 2 messages waiting, a tool call has been running for 5 h 58 min; messages are read once it ends.",
    );
  });

  it("treats a call followed by later items as returned", () => {
    const state = threadTurnState({
      runs: [activeRun(5)],
      pendingMessages: [],
      recentItems: [item("reasoning", "running", 8, 0), item("command_execution", "running", 7, 3)],
      nowMs: NOW,
    });
    expect(state.toolCallRunning).toBe(false);
    expect(state.summary).toBe("Working for 5 min, last tool call 3 min ago.");
  });

  it("reports an idle thread, and nothing ahead of a message that started its turn", () => {
    expect(
      threadTurnState({
        runs: [],
        pendingMessages: [pending("queued", 4, "queued_turn")],
        recentItems: [],
        nowMs: NOW,
        sentMessageId: MessageId.make("mine"),
      }),
    ).toEqual({ state: "idle", waitingMessages: 0, summary: "Idle." });
  });
});
