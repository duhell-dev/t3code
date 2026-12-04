import { describe, expect, it } from "vite-plus/test";

import {
  hostDirectoryOf,
  normalizeEnvironmentName,
  parseEnvironmentQualifiedHref,
  qualifyMarkdownHostPaths,
} from "./environmentFileLinks.ts";

const environments = [
  { environmentId: "env-workstation", labels: ["Build Box", "workstation"] },
  { environmentId: "env-c", labels: ["C"] },
];

describe("parseEnvironmentQualifiedHref", () => {
  it("matches a known environment by label, ignoring case, spaces and hyphens", () => {
    expect(parseEnvironmentQualifiedHref("workstation:/tmp/x.png", environments)).toEqual({
      environmentName: "workstation",
      environmentId: "env-workstation",
      path: "/tmp/x.png",
    });
    expect(parseEnvironmentQualifiedHref("build-box:/tmp/x.png", environments)?.environmentId).toBe(
      "env-workstation",
    );
    expect(parseEnvironmentQualifiedHref("<Build Box:/tmp/a b.md>", environments)?.path).toBe(
      "/tmp/a b.md",
    );
    expect(
      parseEnvironmentQualifiedHref("BUILD%20BOX:/tmp/x.md", environments)?.environmentId,
    ).toBe("env-workstation");
    expect(normalizeEnvironmentName(" Build  Box ")).toBe(normalizeEnvironmentName("build-box"));
  });

  it("matches the environment id and home paths, keeping a line suffix", () => {
    expect(parseEnvironmentQualifiedHref("env-workstation:~/notes/a.md:12", environments)).toEqual({
      environmentName: "env-workstation",
      environmentId: "env-workstation",
      path: "~/notes/a.md:12",
    });
  });

  it("never reads a URL scheme or a Windows drive as an environment", () => {
    for (const href of [
      "https://example.com/a",
      "http:/example",
      "file:/tmp/x",
      "file:///tmp/x",
      "mailto:/x",
      "t3-thread:/x",
      "sandbox:/tmp/x",
      "javascript:/x/",
      "D:/work/x.ts",
      "/tmp/x.png",
      "docs/a.md",
      "workstation://tmp/x",
    ]) {
      expect(parseEnvironmentQualifiedHref(href, environments), href).toBeNull();
    }
  });

  it("reads a drive letter as an environment only when one is called that", () => {
    expect(parseEnvironmentQualifiedHref("C:/x.txt", environments)?.environmentId).toBe("env-c");
  });

  it("keeps an unknown machine name so the client can say where the file is", () => {
    expect(parseEnvironmentQualifiedHref("laptop:/tmp/x.png", environments)).toEqual({
      environmentName: "laptop",
      environmentId: null,
      path: "/tmp/x.png",
    });
  });
});

describe("qualifyMarkdownHostPaths", () => {
  it("prefixes bare absolute link and image destinations only", () => {
    const markdown = [
      "See [report](/tmp/report.md) and ![shot](/tmp/x.png).",
      "Home [notes](~/notes/a.md:3), web [site](https://example.com/a), relative [r](docs/a.md).",
      "Already [q](other:/tmp/y.md). Plain /tmp/text.md stays.",
      "Code `[c](/tmp/code.md)` stays.",
      "",
      "```",
      "[block](/tmp/block.md)",
      "```",
    ].join("\n");
    expect(qualifyMarkdownHostPaths(markdown, "Build Box")).toBe(
      [
        "See [report](Build-Box:/tmp/report.md) and ![shot](Build-Box:/tmp/x.png).",
        "Home [notes](Build-Box:~/notes/a.md:3), web [site](https://example.com/a), relative [r](docs/a.md).",
        "Already [q](other:/tmp/y.md). Plain /tmp/text.md stays.",
        "Code `[c](/tmp/code.md)` stays.",
        "",
        "```",
        "[block](/tmp/block.md)",
        "```",
      ].join("\n"),
    );
  });

  it("handles angle destinations and leaves text without links untouched", () => {
    expect(qualifyMarkdownHostPaths("[a](</tmp/a b.md>)", "workstation")).toBe(
      "[a](<workstation:/tmp/a b.md>)",
    );
    const plain = "no links here /tmp/x";
    expect(qualifyMarkdownHostPaths(plain, "workstation")).toBe(plain);
  });

  it("round-trips through the parser", () => {
    const qualified = qualifyMarkdownHostPaths("[a](/tmp/x.png)", "Build Box");
    const href = /\]\(([^)]+)\)/.exec(qualified)?.[1];
    expect(parseEnvironmentQualifiedHref(href, environments)).toEqual({
      environmentName: "Build-Box",
      environmentId: "env-workstation",
      path: "/tmp/x.png",
    });
  });
});

describe("hostDirectoryOf", () => {
  it("returns the folder of an absolute path", () => {
    expect(hostDirectoryOf("/tmp/x.png")).toBe("/tmp");
    expect(hostDirectoryOf("/x.png")).toBe("/");
    expect(hostDirectoryOf("~/a.md")).toBe("/");
  });
});
