import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const layerTest = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (threadId: ThreadId, projectId: ProjectId): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const threadId = ThreadId.make("thread:highlights");
const projectId = ProjectId.make("project:highlights");

const run = (
  ordinal: number,
  status: OrchestrationV2Run["status"] = "completed",
  owner = threadId,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`run:${owner}:${ordinal}:${status}`),
  threadId: owner,
  occurredAt: at(1),
  type: "run.created",
  payload: {
    id: RunId.make(`${owner}:${ordinal}`),
    threadId: owner,
    ordinal,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-6" },
    providerThreadId: null,
    userMessageId: MessageId.make("prompt"),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: at(1),
    startedAt: at(1),
    completedAt: status === "running" ? null : at(2),
    checkpointId: null,
    contextHandoffId: null,
  },
});

const item = (
  id: string,
  runOrdinal: number,
  ordinal: number,
  body:
    | { readonly from: "user" | "agent"; readonly text: string }
    | { readonly reply: string }
    | { readonly tool: string; readonly output: unknown },
  owner = threadId,
): OrchestrationV2TurnItem => {
  const base = {
    id: TurnItemId.make(id),
    threadId: owner,
    runId: RunId.make(`${owner}:${runOrdinal}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: runOrdinal * 100 + ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(1),
    completedAt: at(1),
    updatedAt: at(1),
  };
  if ("from" in body)
    return {
      ...base,
      type: "user_message",
      messageId: MessageId.make(id),
      text: body.text,
      inputIntent: "turn_start",
      attachments: [],
      createdBy: body.from,
      creationSource: body.from === "user" ? "web" : "mcp",
    };
  if ("reply" in body)
    return {
      ...base,
      type: "assistant_message",
      messageId: MessageId.make(id),
      text: body.reply,
      streaming: false,
    };
  return {
    ...base,
    type: "dynamic_tool",
    toolName: body.tool,
    input: { html: "<p>source</p>" },
    output: body.output,
  };
};

const commit = Effect.fn("ThreadHighlightsTest.commit")(function* (
  events: readonly OrchestrationV2DomainEvent[],
) {
  const store = yield* EventStore.EventStoreV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.append({ events });
  yield* Effect.forEach(events, projection.apply, { discard: true });
});
const putItems = (items: readonly OrchestrationV2TurnItem[]) =>
  commit(
    items.map((payload) => ({
      id: EventId.make(`item:${payload.id}`),
      threadId: payload.threadId,
      occurredAt: at(1),
      type: "turn-item.updated" as const,
      payload,
    })),
  );
const htmlRender = {
  htmlRender: { attachmentId: "thread-highlights-page", title: "Page", height: 200 },
};

describe("thread highlights", () => {
  it.effect("returns the reader's part of the whole history with counts for the rest", () =>
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      yield* createProject(projectId);
      yield* commit([
        thread(threadId, projectId),
        run(1),
        run(2),
        run(3, "rolled_back"),
        run(4),
        run(5, "running"),
      ]);
      yield* putItems([
        item("own", 1, 1, { from: "user", text: "Show me" }),
        item("step", 1, 2, { reply: "Looking" }),
        item("sent", 1, 3, {
          tool: "mcp__t3-code__send_to_user",
          output: { sentMessage: "Shown on the way" },
        }),
        item("answer", 1, 4, { reply: "Here it is" }),
        item("blank", 1, 5, { reply: " \n" }),
        item("report", 2, 1, { from: "agent", text: "Report" }),
        item("report-reply", 2, 2, { reply: "Noted" }),
        item("undone", 3, 1, { from: "user", text: "Rolled back" }),
        item("picture-report", 4, 1, { from: "agent", text: "Report" }),
        item("page", 4, 2, { tool: "mcp__t3-code__html_render", output: htmlRender }),
        item("picture-reply", 4, 3, { reply: "Look: ![shot](/tmp/shot.png)" }),
        item("running-report", 5, 1, { from: "agent", text: "Report" }),
        item("running-reply", 5, 2, { reply: "So far" }),
      ]);

      const found = yield* projection.getThreadHighlights({ threadId, view: "rows" });
      assert.deepEqual(
        found.rows.map(({ row, messagesThrough }) => [row.sourceItemId, messagesThrough]),
        [
          ["own", 1],
          ["sent", 2],
          ["answer", 3],
          ["page", 7],
          ["picture-reply", 8],
          ["running-reply", 10],
        ],
      );
      assert.equal(found.messageCount, 10);
      assert.equal(found.throughOrdinal, 502);
      assert.equal(found.rows.at(-1)?.runStatus, "running");

      const own = yield* projection.getThreadHighlights({ threadId, view: "own" });
      assert.deepEqual(
        own.own.map(({ messageId, preview }) => [messageId, preview]),
        [["own", "Show me"]],
      );
      assert.deepEqual(own.rows, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("puts the history a fork shows before its own rows", () =>
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const source = ThreadId.make("thread:highlights-source");
      yield* createProject(projectId);
      yield* commit([thread(source, projectId), run(1, "completed", source)]);
      yield* putItems([
        item("source-own", 1, 1, { from: "user", text: "Earlier" }, source),
        item("source-answer", 1, 2, { reply: "Earlier answer" }, source),
      ]);
      const fork = thread(threadId, projectId);
      if (fork.type !== "thread.created") return;
      yield* commit([
        {
          ...fork,
          payload: {
            ...fork.payload,
            forkedFrom: {
              type: "run",
              threadId: source,
              runId: RunId.make(`${source}:1`),
            },
          },
        },
        run(1),
      ]);
      yield* putItems([
        item("fork-own", 1, 1, { from: "user", text: "Later" }),
        item("fork-answer", 1, 2, { reply: "Later answer" }),
      ]);
      const found = yield* projection.getThreadHighlights({ threadId, view: "rows" });
      assert.deepEqual(
        found.rows.map(({ row }) => [row.sourceItemId, row.visibility]),
        [
          ["source-own", "inherited"],
          ["source-answer", "inherited"],
          ["fork-own", "local"],
          ["fork-answer", "local"],
        ],
      );
    }).pipe(Effect.provide(layerTest)),
  );
});
