import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

// duhell: an image a tool read keeps its path and size; its bytes stay out of events and projections.
describe("Spec: Tool Image Bytes", () => {
  const story = Story.make({ name: "tool-image-bytes" });
  // 200,000 bytes of 0x07, base64-encoded.
  const imageBase64 = `${"BwcH".repeat(66_666)}Bwc=`;

  it.effect("stores no bytes of an image file a tool read, in its event or projection", () => {
    const t1 = Thread.ref("tool-image-bytes");
    return story(
      Story.runningTurn(t1, "look at the frame"),
      Story.emit(
        Provider.turnItem(t1, {
          id: "read-file",
          type: "dynamic_tool",
          status: "completed",
          toolName: "Read",
          viewedImagePath: "/work/frame.png",
          input: { file_path: "/work/frame.png" },
          output: {
            content: [
              {
                type: "image",
                source: { type: "base64", data: imageBase64, media_type: "image/png" },
              },
            ],
          },
        }),
      ),
      Story.events(t1, (events) => {
        const stored = events.filter((event) => event.type === "turn-item.updated");
        assert.isAbove(stored.length, 0);
        assert.isFalse(JSON.stringify(stored).includes(imageBase64));
      }),
      Story.projection(t1, (p) => {
        const read = p.turnItems.find((item) => item.id === "read-file");
        assert.isDefined(read);
        assert.isBelow(JSON.stringify(read).length, 2_000);
        assert.deepEqual(
          read?.type === "dynamic_tool"
            ? { path: read.viewedImagePath, output: read.output }
            : null,
          {
            path: "/work/frame.png",
            output: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", sizeBytes: 200_000 },
                },
              ],
            },
          },
        );
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });
});
