import { describe, expect, it } from "vite-plus/test";

import {
  layoutTimelineMinimap,
  neighbouringMinimapItem,
  timelineMinimapItemAt,
} from "./timelineMinimapLayout";

const HEIGHT = 900;
const own = (count: number, every: number, offset = 0) =>
  Array.from({ length: count }, (_, index) => index % every === offset);

describe("timeline minimap", () => {
  it("gives each of the reader's messages its own strip among thousands from others", () => {
    const items = own(3_200, 87, 11);
    const marks = layoutTimelineMinimap(items, HEIGHT, 3_199);
    const ownItems = items.flatMap((isOwn, index) => (isOwn ? [index] : []));
    expect(ownItems.length).toBe(37);
    expect(marks.filter((mark) => mark.own).map((mark) => mark.start)).toEqual(ownItems);
    // Strips stay far enough apart to tell them from one another, and cover every message.
    expect(HEIGHT / (marks.length - 1)).toBeGreaterThanOrEqual(5);
    expect(marks[0]!.start).toBe(0);
    expect(marks.at(-1)!.end).toBe(3_199);
    marks.forEach((mark, index) => {
      if (index > 0) expect(mark.start).toBe(marks[index - 1]!.end + 1);
    });
    // Pointing at a strip, or a few pixels off it, reaches that message.
    const spacing = HEIGHT / (marks.length - 1);
    marks.forEach((mark, index) => {
      if (!mark.own) return;
      for (const off of [-4, 0, 4])
        expect(timelineMinimapItemAt(marks, index * spacing + off, HEIGHT)).toBe(mark.start);
    });
  });

  it("shows the reader's messages around the current one when even those do not fit", () => {
    const items = own(4_000, 4);
    for (const focus of [0, 2_000, 3_999]) {
      const marks = layoutTimelineMinimap(items, HEIGHT, focus);
      expect(marks.every((mark) => mark.own)).toBe(true);
      expect(HEIGHT / (marks.length - 1)).toBeGreaterThanOrEqual(5);
      expect(marks.some((mark) => mark.start <= focus && focus <= mark.end)).toBe(true);
    }
  });

  it("steps through the reader's messages, back to the current one first once it scrolled off", () => {
    const items = [false, true, false, false, true, false];
    expect(neighbouringMinimapItem(items, 3, false, "previous")).toBe(1);
    expect(neighbouringMinimapItem(items, 3, false, "next")).toBe(4);
    expect(neighbouringMinimapItem(items, 4, true, "previous")).toBe(4);
    expect(neighbouringMinimapItem(items, 4, false, "previous")).toBe(1);
    expect(neighbouringMinimapItem([false, false], 1, false, "previous")).toBe(0);
  });
});
