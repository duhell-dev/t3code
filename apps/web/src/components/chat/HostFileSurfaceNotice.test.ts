import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { hostFileSurfaceTarget } from "./HostFileSurfaceNotice";

const threadEnvironmentId = "env-thread" as EnvironmentId;
const fileSurface = (relativePath: string, environmentId?: string) => ({
  id: `file:${relativePath}` as const,
  kind: "file" as const,
  relativePath,
  ...(environmentId === undefined ? {} : { environmentId }),
  revealLine: null,
  revealRequestId: 0,
});

describe("hostFileSurfaceTarget", () => {
  it("opens a file on another environment from that host, with its folder as the cwd", () => {
    expect(
      hostFileSurfaceTarget({
        surface: fileSurface("/tmp/x.png", "env-workstation"),
        threadEnvironmentId,
        hasWorkspace: true,
      }),
    ).toEqual({ environmentId: "env-workstation", path: "/tmp/x.png", cwd: "/tmp" });
  });

  it("opens an absolute path outside any project, such as a symlink's target in /tmp", () => {
    expect(
      hostFileSurfaceTarget({
        surface: fileSurface("/tmp/links/outside.md"),
        threadEnvironmentId,
        hasWorkspace: false,
      }),
    ).toEqual({
      environmentId: threadEnvironmentId,
      path: "/tmp/links/outside.md",
      cwd: "/tmp/links",
    });
    expect(
      hostFileSurfaceTarget({
        surface: fileSurface("~/notes/a.md"),
        threadEnvironmentId,
        hasWorkspace: false,
      }),
    ).toEqual({ environmentId: threadEnvironmentId, path: "~/notes/a.md", cwd: "/" });
  });

  it("leaves workspace files and relative paths to the workspace panel", () => {
    expect(
      hostFileSurfaceTarget({
        surface: fileSurface("/tmp/x.md"),
        threadEnvironmentId,
        hasWorkspace: true,
      }),
    ).toBeNull();
    expect(
      hostFileSurfaceTarget({
        surface: fileSurface("src/a.ts"),
        threadEnvironmentId,
        hasWorkspace: false,
      }),
    ).toBeNull();
  });
});
