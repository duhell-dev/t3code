import { expect, it } from "vite-plus/test";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import { CHAT_MARKDOWN_REHYPE_PLUGINS, CHAT_MARKDOWN_REMARK_PLUGINS } from "./markdownPipeline.ts";

type Node = { tagName?: string; properties?: Record<string, unknown>; children?: Node[] };

const elements = (node: Node, tagName: string): Node[] =>
  node.tagName === tagName
    ? [node]
    : (node.children ?? []).flatMap((child) => elements(child, tagName));

it("keeps environment file links aside from the sanitizer, which drops their href", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(
    processor.parse(
      "[report](workstation:/tmp/report.md) [spaced](<Build Box:/tmp/a b.md>) " +
        "![shot](workstation:/tmp/x.png) [web](https://example.com/a) [drive](C:/x.ts)",
    ),
  ) as Node;
  expect(elements(tree, "a").map((link) => link.properties?.dataEnvironmentHref)).toEqual([
    "workstation:/tmp/report.md",
    "Build%20Box:/tmp/a%20b.md",
    undefined,
    undefined,
  ]);
  expect(elements(tree, "img")[0]?.properties?.dataEnvironmentSrc).toBe("workstation:/tmp/x.png");
});
