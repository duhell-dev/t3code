import { describe, expect, it } from "vite-plus/test";

import { newerServedBuild } from "./servedBuild.logic";

describe("newerServedBuild", () => {
  it("names the server's build when it is newer than the page", () => {
    expect(
      newerServedBuild("0.1.10-nightly.20261112.1000021", "0.1.10-nightly.20261116.1000025"),
    ).toBe("0.1.10-nightly.20261116.1000025");
  });

  it("stays put when the page is on the server's build or newer, or the version is unknown", () => {
    const page = "0.1.10-nightly.20261116.1000025";
    expect(newerServedBuild(page, page)).toBeNull();
    expect(newerServedBuild(page, "0.1.10-nightly.20261112.1000021")).toBeNull();
    expect(newerServedBuild(page, null)).toBeNull();
    expect(newerServedBuild(page, " ")).toBeNull();
  });
});
