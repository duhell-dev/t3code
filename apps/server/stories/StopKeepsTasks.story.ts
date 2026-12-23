import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

// duhell: Stop ends the parent's own turn only. Its delegated tasks keep running and report back,
// unless Stop is asked to take them down too.
describe("Spec: Stop Keeps Delegated Tasks", () => {
  const story = Story.make({ name: "stop-keeps-tasks" });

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
});
