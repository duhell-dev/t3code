import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: () => <div>Command output stream</div>,
}));

import { render } from "../../../test/render";
import { backgroundWorkNowItems } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("expands to the full command for short labels and keeps pending tasks current", async () => {
  const command = "python3 audit.py -j 6\n> scratch/audit.log 2>&1";
  const commandItem = (status: "running" | "completed") => ({
    id: TurnItemId.make("bash-1"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    type: "command_execution" as const,
    input: command,
    output: "Command running in background with ID: native-task",
  });
  const view = (
    description?: string,
    status: "running" | "completed" = "completed",
    explicitItem = true,
  ) => (
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          tasks: [
            {
              taskId: "native-task",
              itemId: explicitItem ? TurnItemId.make("bash-1") : undefined,
              kind: "command",
              description,
              command,
              awaited: true,
            },
          ],
          turnItems: [
            commandItem(status),
            {
              ...commandItem("running"),
              id: TurnItemId.make("native-match"),
              nativeItemRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: "native-task",
                strength: "strong",
              },
              ordinal: 2,
            },
          ],
          runIsLive: false,
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />
  );
  await using screen = await render(view("Audit"));
  const list = page.getByRole("list", { name: "Background work" });
  await expect.element(list).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Waiting · Audit" }).click();
  await vi.waitFor(() => expect(list.element().textContent).toContain("> scratch/audit.log"));
  await expect.element(page.getByText("Command output stream")).not.toBeInTheDocument();

  // A label that is the command's first line still shows the rest of it.
  await screen.rerender(view(command));
  await vi.waitFor(() => expect(list.element().textContent).toContain("> scratch/audit.log"));
  await screen.rerender(view());
  await vi.waitFor(() => expect(list.element().textContent).toContain("> scratch/audit.log"));

  await screen.rerender(view("Check remaining modules", "running"));
  await expect.element(list.getByText("Check remaining modules")).toBeVisible();
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await screen.rerender(view("Native fallback", "completed", false));
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await screen.getByRole("button", { name: "Waiting · Native fallback" }).click();
  await expect.element(list).not.toBeInTheDocument();
});

it("gives a subagent the same status as the background work line", async () => {
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          tasks: [
            {
              taskId: "subagent-task",
              kind: "subagent",
              description: "Review refactor diffs",
              childThreadId: ThreadId.make("child"),
            },
          ],
          turnItems: [],
          runIsLive: false,
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />,
  );
  // duhell: the line's title expands into the list instead of a Details dialog, and the list
  // names the task under the line's own status.
  await screen.getByRole("button", { name: "Waiting · Review refactor diffs" }).click();
  await expect
    .element(page.getByRole("list", { name: "Background work" }).getByText("Review refactor diffs"))
    .toBeVisible();
});

it("offers to open a subagent running in a linked environment", async () => {
  const remoteItemId = TurnItemId.make("subagent-item-1");
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("mac"),
          threadId: ThreadId.make("parent"),
          tasks: [
            {
              taskId: "remote-task",
              itemId: remoteItemId,
              kind: "subagent",
              description: "Implement Anzen",
            },
          ],
          turnItems: [
            {
              id: remoteItemId,
              threadId: ThreadId.make("parent"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: "Implement Anzen",
              startedAt: null,
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "subagent",
              subagentId: NodeId.make("subagent-1"),
              origin: "app_owned",
              driver: ProviderDriverKind.make("remote"),
              providerInstanceId: ProviderInstanceId.make("remote"),
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("boat"),
                threadId: ThreadId.make("remote-child"),
                label: "Boat",
              },
              prompt: "",
              result: null,
            },
          ],
          runIsLive: false,
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />,
  );
  // duhell: the row in the expanded list offers Open instead of a button in a Details dialog.
  await screen.getByRole("button", { name: "Waiting · Implement Anzen" }).click();
  const list = page.getByRole("list", { name: "Background work" });
  await expect.element(list.getByText("on Boat")).toBeVisible();
  await expect.element(list.getByRole("button", { name: "Open", exact: true })).toBeVisible();
});

it("keeps work only the user can finish on its own line, with one Stop", async () => {
  const items = (runIsLive: boolean) =>
    backgroundWorkNowItems({
      environmentId: EnvironmentId.make("test"),
      threadId: ThreadId.make("thread"),
      tasks: [
        {
          taskId: "login-task",
          kind: "command",
          description: "Sign in to the registry",
          command: "npm login",
          awaited: true,
          needsUserAction: true,
        },
        {
          taskId: "dev-task",
          kind: "command",
          description: "Dev server",
          command: "pnpm dev",
        },
      ],
      turnItems: [],
      runIsLive,
      stopDisabled: false,
      stopping: false,
      onStop: async () => undefined,
      onOpenThread: () => undefined,
    });
  const view = (runIsLive: boolean) => {
    const { userAction, background } = items(runIsLive);
    return <ThreadNow attention={userAction} goal={null} work={background} />;
  };
  await using screen = await render(view(false));
  // The line that needs the user names its task and announces itself apart from the rest.
  await expect
    .element(
      page
        .getByRole("alert")
        .getByRole("button", { name: "Waiting on you Sign in to the registry" }),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Running · Dev server" })).toBeVisible();
  // One Stop ends the whole thread, so only the background line offers it.
  await expect.element(page.getByRole("button", { name: "Stop all" })).toBeVisible();
  expect(page.getByRole("button", { name: "Stop all" }).elements()).toHaveLength(1);
  // While the run is live the composer's Stop covers it.
  await screen.rerender(view(true));
  await expect.element(page.getByRole("button", { name: "Stop all" })).not.toBeInTheDocument();
});
