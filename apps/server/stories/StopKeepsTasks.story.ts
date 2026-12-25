import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

// duhell: Stop ends the parent's own turn only. Its delegated tasks keep running and report back,
// unless Stop is asked to take them down too.
describe("Spec: Stop Keeps Delegated Tasks", () => {
  const story = Story.make({
    name: "stop-keeps-tasks",
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
    continueThreadsAfterServerUpdate: true,
  });

  // Two tasks run; the first one's result wakes the parent, and that wake is then stopped.
  const wakeOfFirstTask = (parent: ThreadId, first: ThreadId, second: ThreadId) => [
    Story.runningTurn(parent, "start two renders"),
    Story.when(Thread.delegate(parent, "render one", { as: first, completionWake: "always" })),
    Story.turnStarts(first, /render one/),
    Story.when(Thread.delegate(parent, "render two", { as: second, completionWake: "always" })),
    Story.turnStarts(second, /render two/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.emit(Provider.assistantMessage(first, "ONE_DONE")),
    Story.emit(Provider.turnCompleted(first)),
    Story.turnStarts(parent, /ONE_DONE/),
  ];

  it.effect("Stop of a completion wake keeps the other task's result coming", () => {
    const parent = Thread.ref("stop-keeps-parent");
    const first = Thread.ref("stop-keeps-first");
    const second = Thread.ref("stop-keeps-second");
    return story(
      ...wakeOfFirstTask(parent, first, second),
      Story.when(Thread.stop(parent)),
      Story.turnInterrupts(parent),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.status, "running");
        assert.notEqual(p.subagents[1]?.completionDelivery?.state, "disposed");
      }),

      Story.emit(Provider.assistantMessage(second, "TWO_DONE")),
      Story.emit(Provider.turnCompleted(second)),
      Story.turnStarts(parent, /TWO_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "interrupted", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("Stop with its tasks stops the other task and drops its result", () => {
    const parent = Thread.ref("stop-tasks-parent");
    const first = Thread.ref("stop-tasks-first");
    const second = Thread.ref("stop-tasks-second");
    return story(
      ...wakeOfFirstTask(parent, first, second),
      Story.when(Thread.stop(parent, { stopDelegatedTasks: true })),
      Story.turnInterrupts(parent),
      Story.turnInterrupts(second),
      Story.runs(parent, ["completed", "interrupted"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
      }),
    );
  });

  // Both tasks report while the parent is in the turn that started them.
  const twoTasksInRunningTurn = (parent: ThreadId, first: ThreadId, second: ThreadId) => [
    Story.runningTurn(parent, "start two renders"),
    Story.when(Thread.delegate(parent, "render one", { as: first, completionWake: "always" })),
    Story.turnStarts(first, /render one/),
    Story.when(Thread.delegate(parent, "render two", { as: second, completionWake: "always" })),
    Story.turnStarts(second, /render two/),
  ];

  for (const accepted of [true, false]) {
    it.effect(
      `Stop delivers a result steered into the stopped turn that was ${accepted ? "accepted but not read" : "not accepted yet"}`,
      () => {
        const parent = Thread.ref(`stop-unread-parent-${accepted}`);
        const first = Thread.ref(`stop-unread-first-${accepted}`);
        const second = Thread.ref(`stop-unread-second-${accepted}`);
        return story(
          ...twoTasksInRunningTurn(parent, first, second),
          Story.emit(Provider.assistantMessage(first, "ONE_DONE")),
          Story.emit(Provider.turnCompleted(first)),
          Story.call(Provider.steerTurn, { threadId: parent }),
          ...(accepted
            ? [
                Story.emit(Provider.steerUpdated(parent, { status: "pending" })),
                Story.succeed(Provider.steerTurn),
              ]
            : []),
          Story.when(Thread.stop(parent)),
          Story.call(Provider.interruptTurn, { threadId: parent }),
          Story.succeed(Provider.interruptTurn),
          ...(accepted
            ? [
                Story.emit(Provider.steerUpdated(parent, { status: "cancelled" })),
                Story.emit(Provider.turnInterrupted(parent)),
              ]
            : [
                Story.emit(Provider.turnInterrupted(parent)),
                Story.fail(Provider.steerTurn, Provider.steerError("turn already ended")),
                Story.advance("1 second"),
              ]),
          Story.turnStarts(parent, /ONE_DONE/),
          Story.emit(Provider.turnCompleted(parent)),

          Story.emit(Provider.assistantMessage(second, "TWO_DONE")),
          Story.emit(Provider.turnCompleted(second)),
          Story.turnStarts(parent, /TWO_DONE/),
          Story.emit(Provider.turnCompleted(parent)),
          Story.runs(parent, ["interrupted", "completed", "completed"]),
        );
      },
    );
  }

  it.effect("a restart continues the tasks a Stop left running", () => {
    const parent = Thread.ref("stop-restart-parent");
    const first = Thread.ref("stop-restart-first");
    const second = Thread.ref("stop-restart-second");
    return story(
      ...twoTasksInRunningTurn(parent, first, second),
      Story.when(Thread.stop(parent)),
      Story.turnInterrupts(parent),
      Story.reconcile("startup"),
      Story.runs(first, ["cancelled", "running"]),
      Story.call(Provider.startTurn, { threadId: first }),
      Story.succeed(Provider.startTurn),
      Story.call(Provider.startTurn, { threadId: second }),
      Story.succeed(Provider.startTurn),
    );
  });

  it.effect(
    "Stop after a restart starts the result the restart held, not the user's message",
    () => {
      const parent = Thread.ref("stop-held-parent");
      const child = Thread.ref("stop-held-child");
      return story(
        Story.runningTurn(parent, "start one render"),
        Story.when(Thread.delegate(parent, "render one", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /render one/),
        Story.emit(Provider.assistantMessage(child, "ONE_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.queue(parent, "from the user")),
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.when(Thread.stop(parent)),
        Story.turnInterrupts(parent),
        Story.turnStarts(parent, /ONE_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["cancelled", "queued:held", "interrupted", "completed"]),
      );
    },
  );
});
