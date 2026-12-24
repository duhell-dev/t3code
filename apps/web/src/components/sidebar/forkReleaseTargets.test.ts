import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { releaseUpdateTarget } from "~/state/forkReleases.logic";
import { collectServerUpdateTargets, type UpdateEverythingMachine } from "./updateEverything.logic";

const machine = (id: string, serverVersion: string): UpdateEverythingMachine => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  serverConfig: {
    environment: {
      environmentId: EnvironmentId.make(id),
      label: id,
      platform: { os: "linux", arch: "x64" },
      serverVersion,
      capabilities: { repositoryIdentity: true, serverSelfUpdate: "boot-service" },
    },
    settings: { continueThreadsAfterServerUpdate: false },
  },
  connected: true,
  hostedByThisApp: false,
  canMaintain: true,
  updateState: { status: "idle" },
});

// duhell: a browser targets the newest fork release it read, not only its own build.
describe("collectServerUpdateTargets with the browser's release target", () => {
  const page = "0.1.10-nightly.20261112.1000021";
  const fleet = [
    machine("serving", page),
    machine("behind", "0.1.10-nightly.20261112.1000020"),
    machine("stable", "0.1.9"),
  ];
  const targetsFor = (releases: Parameters<typeof releaseUpdateTarget>[1]) =>
    collectServerUpdateTargets(fleet, releaseUpdateTarget(page, releases)).targets.map((target) => [
      target.serverLabel,
      target.targetVersion,
    ]);

  it("offers a newer release to every server on the page's channel, the serving one too", () => {
    expect(
      targetsFor([
        { tag_name: "v0.1.10-nightly.20261116.1000025" },
        { tag_name: "v0.1.10-nightly.20261112.1000021" },
      ]),
    ).toEqual([
      ["serving", "0.1.10-nightly.20261116.1000025"],
      ["behind", "0.1.10-nightly.20261116.1000025"],
    ]);
  });

  it("offers only the page's build when that is the newest release", () => {
    expect(targetsFor([{ tag_name: `v${page}` }])).toEqual([["behind", page]]);
  });

  it("ignores a newer release on another channel", () => {
    expect(targetsFor([{ tag_name: "v0.2.0" }, { tag_name: `v${page}` }])).toEqual([
      ["behind", page],
    ]);
  });

  it("falls back to the page's build when the releases could not be read", () => {
    expect(targetsFor(null)).toEqual([["behind", page]]);
  });
});
