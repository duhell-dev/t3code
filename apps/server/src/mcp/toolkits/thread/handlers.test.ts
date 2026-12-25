import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { OrchestratorDispatchError } from "../../../orchestration-v2/Orchestrator.ts";
import { BACKGROUND_WORK_REFUSALS } from "../../../orchestration-v2/UserFacingErrors.ts";
import { applySelectionWhenIdle, normalizeAnswerKeys, queueEntry } from "./handlers.ts";

const selection = (instanceId: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: "model",
});

/** A busy thread on "first"; `turnEnds` frees it and `refuses` keeps its background work going. */
const makeBusyThread = Effect.gen(function* () {
  const turnEnds = yield* Deferred.make<void>();
  const state = { selection: selection("first"), refuses: false, attempts: 0 };
  type Threads = Parameters<typeof applySelectionWhenIdle>[0];
  const threads = {
    waitForThread: () => Deferred.await(turnEnds),
    getProjectThreadRecords: () =>
      Effect.sync(() => ({
        thread: { modelSelection: state.selection, providerInstanceId: state.selection.instanceId },
        runs: [],
      })),
    dispatch: (command: { commandId: never; type: never; modelSelection: ModelSelection }) =>
      Effect.suspend(() => {
        state.attempts += 1;
        if (state.refuses) {
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: BACKGROUND_WORK_REFUSALS.sessionChange,
            }),
          );
        }
        state.selection = command.modelSelection;
        return Effect.void;
      }),
  } as unknown as Threads;
  const target = { projectId: ProjectId.make("project"), threadId: ThreadId.make("thread") };
  const ask = (next: string) =>
    applySelectionWhenIdle(threads, target, selection("first"), selection(next)).pipe(
      Effect.provide(NodeCrypto.layer),
      Effect.forkChild({ startImmediately: true }),
    );
  return { state, turnEnds, ask };
});

it.effect("a busy thread takes the newest of several selections, also one that undoes them", () =>
  Effect.gen(function* () {
    for (const [asked, expected] of [
      [["second", "third"], "third"],
      [["second", "first"], "first"],
    ] as const) {
      const { state, turnEnds, ask } = yield* makeBusyThread;
      const fibers = yield* Effect.forEach(asked, ask);
      yield* Deferred.succeed(turnEnds, undefined);
      yield* Effect.forEach(fibers, Fiber.join);
      expect(state.selection.instanceId).toBe(expected);
    }
  }),
);

it.effect("a selection waits for background work that outlives the turn", () =>
  Effect.gen(function* () {
    const { state, turnEnds, ask } = yield* makeBusyThread;
    state.refuses = true;
    const fiber = yield* ask("second");
    yield* Deferred.succeed(turnEnds, undefined);
    yield* TestClock.adjust("1 minute");
    expect(state.attempts).toBeGreaterThan(1);
    expect(state.selection.instanceId).toBe("first");
    state.refuses = false;
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(fiber);
    expect(state.selection.instanceId).toBe("second");
  }),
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
