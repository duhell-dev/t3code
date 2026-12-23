import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

// duhell: a message sent to a finished subagent opens a follow-up task under its parent. Whether
// its answer wakes the parent depends on who sent it, whether it says anything, and followUpWake.
describe("Spec: Follow-up Wake", () => {
  const story = Story.make({ name: "follow-up-wake" });

  const finishedChild = (
    parent: ThreadId,
    child: ThreadId,
    followUpWake?: "all" | "parent_only",
  ) => [
    Story.runningTurn(parent, "delegate a render"),
    Story.when(
      Thread.delegate(parent, "render the clip", {
        as: child,
        completionWake: "always",
        ...(followUpWake === undefined ? {} : { followUpWake }),
      }),
    ),
    Story.turnStarts(child, /render the clip/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.emit(Provider.assistantMessage(child, "FIRST_RENDER")),
    Story.emit(Provider.turnCompleted(child)),
    Story.turnStarts(parent, /FIRST_RENDER/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.runs(parent, ["completed", "completed"]),
  ];

  const followUp = (parent: ThreadId, child: ThreadId, fromParent: boolean, answer: string) => [
    Story.when(
      Thread.queue(child, "The render finished.", {
        createdBy: "agent",
        creationSource: "mcp",
        ...(fromParent ? { senderThreadId: parent } : {}),
      }),
    ),
    // The child sees who sent the message ahead of its text.
    Story.turnStarts(child, /The render finished\./),
    Story.emit(Provider.assistantMessage(child, answer)),
    Story.emit(Provider.turnCompleted(child)),
  ];

  it.effect("does not wake the parent for an empty follow-up it did not send", () => {
    const parent = Thread.ref("empty-outside-parent");
    const child = Thread.ref("empty-outside-child");
    return story(
      ...finishedChild(parent, child),
      ...followUp(parent, child, false, "—"),
      Story.runs(parent, ["completed", "completed"]),
      Story.projection(parent, (p) => {
        const task = p.subagents[1];
        assert.equal(task?.status, "completed");
        assert.equal(task?.followUpSender, "other");
        assert.equal(task?.completionDelivery?.state, "disposed");
      }),
    );
  });

  it.effect("wakes the parent for an empty follow-up it sent itself", () => {
    const parent = Thread.ref("empty-own-parent");
    const child = Thread.ref("empty-own-child");
    return story(
      ...finishedChild(parent, child),
      ...followUp(parent, child, true, "—"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.followUpSender, "parent");
        assert.equal(p.subagents[1]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("wakes the parent for a follow-up from outside that has a result", () => {
    const parent = Thread.ref("result-outside-parent");
    const child = Thread.ref("result-outside-child");
    return story(
      ...finishedChild(parent, child),
      ...followUp(parent, child, false, "RENDER_UPLOADED"),
      Story.turnStarts(parent, /RENDER_UPLOADED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.followUpSender, "other");
        assert.equal(p.subagents[1]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("parent_only keeps a follow-up from outside from waking the parent", () => {
    const parent = Thread.ref("parent-only-outside-parent");
    const child = Thread.ref("parent-only-outside-child");
    return story(
      ...finishedChild(parent, child, "parent_only"),
      ...followUp(parent, child, false, "RENDER_UPLOADED"),
      Story.runs(parent, ["completed", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.followUpWake, "parent_only");
        assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
      }),
    );
  });

  it.effect("parent_only still wakes the parent for its own follow-up", () => {
    const parent = Thread.ref("parent-only-own-parent");
    const child = Thread.ref("parent-only-own-child");
    return story(
      ...finishedChild(parent, child, "parent_only"),
      ...followUp(parent, child, true, "RENDER_UPLOADED"),
      Story.turnStarts(parent, /RENDER_UPLOADED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.followUpWake, "parent_only");
        assert.equal(p.subagents[1]?.completionDelivery?.state, "delivered");
      }),
    );
  });
});
