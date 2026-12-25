import { describe, expect, it } from "vite-plus/test";

import { neighbouringMinimapItem } from "./timelineMinimapSteps";

describe("timeline minimap", () => {
  it("steps through the reader's messages, back to the current one first once it scrolled off", () => {
    const items = [false, true, false, false, true, false];
    expect(neighbouringMinimapItem(items, 3, false, "previous")).toBe(1);
    expect(neighbouringMinimapItem(items, 3, false, "next")).toBe(4);
    expect(neighbouringMinimapItem(items, 4, true, "previous")).toBe(4);
    expect(neighbouringMinimapItem(items, 4, false, "previous")).toBe(1);
    expect(neighbouringMinimapItem([false, false], 1, false, "previous")).toBe(0);
  });
});
