import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const altModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const story = Story.make({ name: "shared-queue-turn", queueSharesTurn: true });

/** Every message the user or an agent sent is in the conversation once, in this order. */
const conversation = (threadId: ThreadId, expected: ReadonlyArray<string>) =>
  Story.projection(threadId, (p) => {
    assert.deepEqual(
      p.turnItems
        .filter((item) => item.type === "user_message")
        .toSorted((a, b) => a.ordinal - b.ordinal)
        .map((item) => item.text),
      [...expected],
    );
  });

describe("Spec: Messages That Waited Together", () => {
  it.effect("start as one turn, in order and with their senders", () => {
    const t1 = Thread.ref("shared-order");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "build it blue")),
      Story.when(
        Thread.queue(t1, "the tests are red", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("reviewer"),
          explicitQueue: true,
        }),
      ),
      Story.when(Thread.queue(t1, "no, green")),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(
        t1,
        /^build it blue\n\n\[T3 Code: the agent in T3 thread "thread:reviewer" [^\]]+\]\n\nthe tests are red\n\nUser message:\nno, green$/,
      ),
      Story.projection(t1, (p) => {
        const [, started] = p.runs;
        // A caller waiting on a later message finds the turn that answers it.
        assert.deepEqual(
          p.messages.filter((m) => m.role === "user").map((m) => m.runId),
          [p.runs[0]!.id, started!.id, started!.id, started!.id],
        );
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "cancelled", "cancelled"]),
      conversation(t1, ["first", "build it blue", "the tests are red", "no, green"]),
    );
  });

  it.effect("stop at a command and at another model, which keep their own turns", () => {
    const t1 = Thread.ref("shared-own-turns");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.when(Thread.queue(t1, "/help")),
      Story.when(Thread.queue(t1, "three")),
      Story.when(Thread.queue(t1, "four", { modelSelection: altModel })),
      Story.when(Thread.queue(t1, "five", { modelSelection: altModel })),

      ...[/^one\n\ntwo$/, /^\/help$/, /^three$/, /^four\n\nfive$/].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, text),
      ]),
      Story.emit(Provider.turnCompleted(t1)),
      conversation(t1, ["first", "one", "two", "/help", "three", "four", "five"]),
    );
  });

  it.effect("stay behind when the user sends one of them now", () => {
    const t1 = Thread.ref("shared-send-one");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.when(Thread.queue(t1, "three")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      Story.when(Thread.startQueued(t1, 1)),
      Story.turnStarts(t1, /^two$/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /^one\n\nthree$/),
      Story.emit(Provider.turnCompleted(t1)),
      conversation(t1, ["first", "two", "one", "three"]),
    );
  });

  it.effect("keep the ones behind a failed start in the queue", () => {
    const t1 = Thread.ref("shared-start-fails");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.when(Thread.queue(t1, "three")),

      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.startTurn, { threadId: t1, text: /^one\n\ntwo\n\nthree$/ }),
      Story.fail(Provider.startTurn, Provider.startError("transient start failure")),
      Story.runs(t1, ["completed", "failed", "queued:held", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, /two\n\nthree$/),
      Story.emit(Provider.turnCompleted(t1)),
      conversation(t1, ["first", "one", "two", "three"]),
    );
  });

  it.effect("are neither lost nor sent twice when Stop meets their start", () => {
    const t1 = Thread.ref("shared-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /^one\n\ntwo$/),
      Story.when(Thread.queue(t1, "three")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.runs(t1, ["completed", "interrupted", "cancelled", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, /^three$/),
      Story.emit(Provider.turnCompleted(t1)),
      conversation(t1, ["first", "one", "two", "three"]),
    );
  });

  it.effect("reach the agent as edited when one changes while their turn starts", () => {
    const t1 = Thread.ref("shared-edit");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),

      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.startTurn, { threadId: t1, text: /^one\n\ntwo$/ }),
      Story.advance("1 second"),
      Story.when(Thread.editQueued(t1, 0, { text: "two, but blue" })),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "two, but blue" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "cancelled"]),
      conversation(t1, ["first", "one", "two, but blue"]),
    );
  });

  it.effect("are neither lost nor sent twice when the server restarts in their turn", () => {
    const t1 = Thread.ref("shared-restart");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /^one\n\ntwo$/),
      Story.when(Thread.queue(t1, "three")),

      Story.reconcile("startup"),
      Story.turnStarts(t1),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, /^three$/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        const texts = p.messages.filter((m) => m.role === "user").map((m) => m.text);
        for (const text of ["one", "two", "three"]) {
          assert.equal(texts.filter((sent) => sent === text).length, 1);
        }
      }),
    );
  });
});
