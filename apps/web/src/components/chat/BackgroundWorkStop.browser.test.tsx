import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import "~/index.css";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { backgroundWorkNowItems } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("offers one Stop all for the thread, and none while the composer has its own Stop", async () => {
  const view = (runIsLive: boolean) => {
    const { userAction, background } = backgroundWorkNowItems({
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
      locale: undefined,
      stopDisabled: false,
      stopping: false,
      onStop: async () => undefined,
      onOpenThread: () => undefined,
    });
    return <ThreadNow attention={userAction} goal={null} work={background} />;
  };
  await using screen = await render(view(false));
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop all" })).toBeVisible();
  expect(page.getByRole("button", { name: "Stop all" }).elements()).toHaveLength(1);
  await screen.rerender(view(true));
  await expect.element(page.getByRole("button", { name: "Stop all" })).not.toBeInTheDocument();
});
