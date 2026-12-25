import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { scheduleSelectionWhenBusy } from "../../pendingModelSelection.ts";
import { normalizeAnswerKeys, queueEntry } from "./handlers.ts";

const selection = (instanceId: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: "model",
});

it.effect("asking a busy thread for its current provider again takes a scheduled change back", () =>
  Effect.gen(function* () {
    const turnEnds = yield* Deferred.make<void>();
    const switches: Array<string> = [];
    let status = "running";
    const projection = () =>
      ({
        thread: {
          id: ThreadId.make("thread"),
          projectId: ProjectId.make("project"),
          providerInstanceId: "first",
          modelSelection: selection("first"),
        },
        runs: [{ id: RunId.make("run"), status, ordinal: 1 }],
        messages: [],
      }) as unknown as OrchestrationV2ThreadProjection;
    const threads = {
      waitForThread: () => Deferred.await(turnEnds),
      getProjectThreadRecords: () => Effect.sync(projection),
      dispatch: (command: { readonly modelSelection: ModelSelection }) =>
        Effect.sync(() => switches.push(command.modelSelection.instanceId)),
    } as unknown as Parameters<typeof scheduleSelectionWhenBusy>[0];
    for (const asked of ["second", "first"]) {
      expect(
        yield* scheduleSelectionWhenBusy(threads, projection(), selection(asked)),
      ).toMatchObject({ deferred: true });
    }
    status = "completed";
    yield* Deferred.succeed(turnEnds, undefined);
    yield* TestClock.adjust("1 minute");
    expect(switches).toEqual([]);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});
