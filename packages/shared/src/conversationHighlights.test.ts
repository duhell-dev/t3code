import { describe, expect, it } from "vite-plus/test";

import {
  embeddedMedia,
  type HighlightCandidate,
  type HighlightRunState,
  pendingConversationHighlights,
  selectConversationHighlights,
} from "./conversationHighlights.ts";

// "own1@a" is a message the reader typed, read in run a; a trailing * marks media.
function parse(source: string): HighlightCandidate[] {
  return source.split(" ").map((token) => {
    const [, kind, number, runId, media] = /^([a-z]+)(\d+)@([a-z]+|-)(\*?)$/.exec(token)!;
    return {
      id: `${kind}${number}`,
      kind: kind as HighlightCandidate["kind"],
      runId: runId === "-" ? null : runId!,
      media: media === "*",
    };
  });
}

const states =
  (named: Record<string, HighlightRunState> = {}) =>
  (runId: string) =>
    named[runId] ?? "ended";

const pick = (source: string, named?: Record<string, HighlightRunState>) =>
  [...parse(source)]
    .filter(({ id }) => selectConversationHighlights(parse(source), states(named)).has(id))
    .map(({ id }) => `${id}:${selectConversationHighlights(parse(source), states(named)).get(id)}`);

describe("selectConversationHighlights", () => {
  const cases: Array<{
    name: string;
    source: string;
    states?: Record<string, HighlightRunState>;
    expected: string[];
  }> = [
    {
      name: "answers with the last text of the run, not the text on the way",
      source: "own1@a reply1@a reply2@a other1@b reply3@b other2@c reply4@c",
      expected: ["own1:own", "reply2:answer", "reply4:latest"],
    },
    {
      name: "shows a shared answer once, after the last message",
      source: "own1@a own2@a reply1@a own3@a reply2@a",
      expected: ["own1:own", "own2:own", "own3:own", "reply2:answer"],
    },
    {
      name: "answers a message sent into another sender's running turn",
      source: "other1@a reply1@a own1@a reply2@a",
      expected: ["own1:own", "reply2:answer"],
    },
    {
      name: "takes the next run's answer after a stop",
      source: "own1@a reply1@a other1@b reply2@b reply3@b other2@c reply4@c",
      states: { a: "stopped" },
      expected: ["own1:own", "reply3:answer", "reply4:latest"],
    },
    {
      name: "takes the next run's answer when the run said nothing after the message",
      source: "other1@a reply1@a own1@a other2@b reply2@b",
      expected: ["own1:own", "reply2:answer"],
    },
    {
      name: "falls back to what a stopped run last said when nothing follows",
      source: "other1@z reply1@z own1@a reply2@a reply3@a",
      states: { a: "stopped" },
      expected: ["reply1:latest", "own1:own", "reply3:answer"],
    },
    {
      name: "shows a running turn's text so far, and still the newest final reply",
      source: "other1@a reply1@a own1@b reply2@b reply3@b",
      states: { b: "active" },
      expected: ["reply1:latest", "own1:own", "reply3:answer"],
    },
    {
      name: "keeps texts and pages shown in the reader's own turn",
      source: "own1@a sent1@a page1@a reply1@a other1@b sent2@b reply2@b",
      expected: ["own1:own", "sent1:shown", "page1:shown", "reply1:answer", "reply2:latest"],
    },
    {
      name: "keeps texts shown in the reader's own turn when a later run answers",
      source: "own1@a sent1@a other1@b reply1@b",
      states: { a: "stopped" },
      expected: ["own1:own", "sent1:shown", "reply1:answer"],
    },
    {
      name: "keeps final replies with media from anyone's turn, but not media on the way",
      source:
        "other1@a reply1@a* reply2@a other2@b reply3@b* other3@c page1@c reply4@c other4@d reply5@d",
      expected: ["reply3:media", "page1:shown", "reply4:media", "reply5:latest"],
    },
    {
      name: "keeps a page whose turn ended without text",
      source: "other1@a page1@a other2@b reply1@b",
      expected: ["page1:shown", "reply1:latest"],
    },
    {
      name: "splits imported history without runs at each user message",
      source: "own1@- reply1@- reply2@- own2@- reply3@-",
      expected: ["own1:own", "reply2:answer", "own2:own", "reply3:answer"],
    },
  ];
  it.each(cases)("$name", ({ source, states: named, expected }) => {
    expect(pick(source, named)).toEqual(expected);
  });

  it("picks the same from a server's pick as from the whole conversation", () => {
    const history = parse(
      "own1@a reply1@a other1@b reply2@b* own2@c reply3@c other2@d reply4@d other3@e page1@e sent1@e own3@e reply5@e",
    );
    const running = states({ a: "stopped", e: "active" });
    const sent = new Set([
      ...selectConversationHighlights(history, running).keys(),
      ...pendingConversationHighlights(history, running),
    ]);
    const held = history.filter(({ id }) => sent.has(id));
    expect(held.length).toBeLessThan(history.length);
    for (const later of [
      { rows: "", ended: running },
      { rows: "reply6@e other4@f reply7@f", ended: states({ a: "stopped" }) },
      { rows: "own4@f reply7@f", ended: states({ a: "stopped", e: "stopped", f: "active" }) },
    ]) {
      const live = later.rows === "" ? [] : parse(later.rows);
      expect([...selectConversationHighlights([...held, ...live], later.ended)].sort()).toEqual(
        [...selectConversationHighlights([...history, ...live], later.ended)].sort(),
      );
    }
  });
});

it("finds embedded images and videos outside code", () => {
  const embeds = "![a [b]](/tmp/a(1).png) and ![clip](</tmp/my clip.mp4>) <img src='x.png'>";
  expect(embeddedMedia(embeds)).toEqual([
    "![a [b]](/tmp/a(1).png)",
    "![clip](</tmp/my clip.mp4>)",
    "<img src='x.png'>",
  ]);
  expect(embeddedMedia("Use `![alt](x.png)`\n```md\n![alt](x.png)\n```\nor [a](b.png)!")).toEqual(
    [],
  );
});
