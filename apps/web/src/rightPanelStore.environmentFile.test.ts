import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { selectActiveRightPanelSurface, useRightPanelStore } from "./rightPanelStore";

const ref = scopeThreadRef("env-thread" as EnvironmentId, ThreadId.make("thread-A"));

beforeEach(() => {
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
});

describe("file tabs on another environment", () => {
  it("keeps the environment on the tab and apart from the same path here", () => {
    const store = useRightPanelStore.getState();
    store.openFile(
      ref,
      "/tmp/x.png",
      undefined,
      undefined,
      undefined,
      "env-workstation" as EnvironmentId,
    );
    const other = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref);
    expect(other).toMatchObject({
      kind: "file",
      relativePath: "/tmp/x.png",
      environmentId: "env-workstation",
    });

    store.openFile(ref, "/tmp/x.png");
    const here = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref);
    expect(here?.id).not.toBe(other?.id);
    expect(here).not.toHaveProperty("environmentId");
  });

  it("treats the thread's own environment as no environment", () => {
    useRightPanelStore
      .getState()
      .openFile(ref, "/tmp/x.png", 3, undefined, undefined, "env-thread" as EnvironmentId);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref),
    ).toMatchObject({ id: "file:/tmp/x.png", revealLine: 3 });
  });
});
