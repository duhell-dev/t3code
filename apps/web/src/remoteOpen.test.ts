import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { buildRemoteOpenUrl } from "@t3tools/contracts/editor";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  environmentMachineNames,
  remoteFallbackEditors,
  resolveRemoteOpenState,
} from "./remoteOpen";

const environmentId = EnvironmentId.make("environment-1");

const primaryTarget = (httpBaseUrl: string) =>
  new PrimaryConnectionTarget({
    environmentId,
    label: "sol",
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace("http", "ws"),
  });

const sshRoute = (target: { readonly alias: string; readonly username: string | null }) => ({
  target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
  profile: Option.some(
    new SshConnectionProfile({
      connectionId: "ssh-1",
      environmentId,
      label: "sol",
      target: { ...target, hostname: "sol.tail1234.ts.net", port: null },
    }),
  ),
});

const TAILSCALE_TARGETS = [
  { kind: "tailscale", host: "sol.tail1234.ts.net" },
  { kind: "mdns", host: "sol.local" },
] as const;

describe("resolveRemoteOpenState", () => {
  it("keeps exec behavior for a loopback primary target", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("http://127.0.0.1:8000"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("uses deep links for a primary target reached over the network", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("https://sol.tail1234.ts.net"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "sol.tail1234.ts.net" },
    });
  });

  it("leaves a bare desktop SSH alias for the editor to resolve through SSH config", () => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
      routes: [sshRoute({ alias: "sol", username: null })],
      isDesktopRenderer: true,
      remoteOpenTargets: [
        { kind: "tailscale", host: "sol.tail1234.ts.net", username: "server-user" },
      ],
      hostEnvironmentId: null,
    });
    expect(state).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } });
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+sol/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/sol/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject",
    );
  });

  it.each([
    { alias: "server", username: "admin-user" },
    { alias: "admin-user@server", username: null },
  ])("keeps one login username in editor links for $alias (username: '$username')", (sshTarget) => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "server", connectionId: "ssh-1" }),
      routes: [sshRoute(sshTarget)],
      isDesktopRenderer: true,
      remoteOpenTargets: TAILSCALE_TARGETS,
      hostEnvironmentId: null,
    });
    expect(state.mode).toBe("remote-links");
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+admin-user%40server/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/admin-user@server/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=server&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject&u=admin-user",
    );
  });

  it("reports unavailable when a remote environment advertises no hosts", () => {
    for (const remoteOpenTargets of [[], undefined] as const) {
      expect(
        resolveRemoteOpenState({
          target: new RelayConnectionTarget({ environmentId, label: "sol" }),
          routes: [],
          isDesktopRenderer: false,
          remoteOpenTargets,
          hostEnvironmentId: null,
        }),
      ).toEqual({ mode: "remote-unavailable" });
    }
  });
});

describe("resolveRemoteOpenState on the server's own machine", () => {
  const relayTarget = new RelayConnectionTarget({ environmentId, label: "sol" });
  const ALIASES = [
    { alias: "10.0.0.5", hostname: "10.0.0.5" },
    { alias: "work", hostname: "build.example.com" },
    { alias: "sol", hostname: "192.168.1.20" },
  ];

  it("execs locally when the server saw the browser connect from its own machine", () => {
    // A browser on this machine opening the tailnet Serve URL is not loopback by hostname.
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("https://sol.tail1234.ts.net"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
        clientOnHost: true,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("keeps deep links when the server saw another machine", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("https://sol.tail1234.ts.net"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
        clientOnHost: false,
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "sol.tail1234.ts.net" },
    });
  });

  it("prefers the browser machine's SSH alias for the host over its tailnet name", () => {
    const state = resolveRemoteOpenState({
      target: relayTarget,
      routes: [],
      isDesktopRenderer: false,
      remoteOpenTargets: [
        { kind: "tailscale", host: "sol.tail1234.ts.net", username: "server-user" },
      ],
      hostEnvironmentId: null,
      localSshAliases: ALIASES,
      machineNames: environmentMachineNames({ hostname: "sol" }),
    });
    expect(state).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } });
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+sol/work/project?windowId=_blank");
  });

  it("matches an alias by the HostName of one of the host's addresses", () => {
    expect(
      resolveRemoteOpenState({
        target: relayTarget,
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
        localSshAliases: [{ alias: "lab", hostname: "10.0.0.7" }],
        machineNames: environmentMachineNames({
          hostname: "sol.example.lan",
          directEndpoints: [{ kind: "lan", httpBaseUrl: "http://10.0.0.7:3773" }],
        }),
      }),
    ).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "lab" } });
  });

  it("prefers an alias for the host's address over one sharing only its name", () => {
    expect(
      resolveRemoteOpenState({
        target: relayTarget,
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
        localSshAliases: [
          { alias: "sol", hostname: "10.9.9.9" },
          { alias: "lab", hostname: "10.0.0.7" },
        ],
        machineNames: environmentMachineNames({
          hostname: "sol",
          directEndpoints: [{ kind: "lan", httpBaseUrl: "http://10.0.0.7:3773" }],
        }),
      }),
    ).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "lab" } });
  });

  it("never matches an alias through a loopback name", () => {
    expect(
      environmentMachineNames({
        hostname: "localhost",
        directEndpoints: [
          { kind: "lan", httpBaseUrl: "http://127.0.0.1:3773" },
          { kind: "lan", httpBaseUrl: "http://[::1]:3773" },
        ],
      }),
    ).toEqual([]);
  });

  it("keeps the saved SSH route ahead of a matching alias", () => {
    expect(
      resolveRemoteOpenState({
        target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
        routes: [sshRoute({ alias: "sol-saved", username: null })],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
        localSshAliases: ALIASES,
        machineNames: ["sol"],
      }),
    ).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "sol-saved" } });
  });

  it("falls back to the advertised tailnet name when no alias names the host", () => {
    expect(
      resolveRemoteOpenState({
        target: relayTarget,
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
        localSshAliases: ALIASES,
        machineNames: ["other"],
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "sol.tail1234.ts.net" },
    });
  });

  it("reports unavailable without an alias or advertised route", () => {
    expect(
      resolveRemoteOpenState({
        target: relayTarget,
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: [],
        hostEnvironmentId: null,
        localSshAliases: ALIASES,
        machineNames: ["other"],
      }),
    ).toEqual({ mode: "remote-unavailable" });
  });
});

describe("remoteFallbackEditors", () => {
  it("keeps the VS Code fallback for remote links on a Mac", () => {
    expect(
      remoteFallbackEditors({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toEqual(["vscode"]);
  });
});

describe("buildRemoteOpenUrl", () => {
  it("adds a file position only for confirmed VS Code-family file targets", () => {
    const targets = [
      ["vscode", true, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["cursor", true, "cursor://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["vscode", false, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank"],
      [
        "vscode",
        undefined,
        "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank",
      ],
      ["zed", true, "zed://ssh/sol/tmp/my%20file.md"],
      [
        "pycharm",
        true,
        "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=PY&projectHint=%2Ftmp%2Fmy+file.md",
      ],
    ] as const;

    for (const [editor, isFile, expected] of targets) {
      expect(
        buildRemoteOpenUrl({
          editor,
          host: "sol",
          absolutePath: "/tmp/my file.md",
          ...(isFile === undefined ? {} : { isFile }),
        }),
        `${editor}, isFile=${isFile}`,
      ).toBe(expected);
    }
  });
});
