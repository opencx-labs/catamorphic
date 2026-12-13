import { describe, expect, it } from "vitest";
import {
  cyclePane,
  equalizePanes,
  neighborPane,
  normalizePaneTree,
  type PaneTree,
  paneAnchor,
  paneDividers,
  paneKeys,
  paneRects,
  removePane,
  replacePaneKey,
  resizePane,
  setPaneRatio,
  tilePane,
} from "./pane-tree.js";

/** a | (b over c) */
const tree = (): PaneTree =>
  tilePane(tilePane(null, "a", "b", "right"), "b", "c", "down") as PaneTree;

describe("pane tree", () => {
  it("splits any pane again, right or down, without limit", () => {
    let layout: PaneTree | null = null;
    layout = tilePane(layout, "a", "b", "right");
    layout = tilePane(layout, "b", "c", "down");
    layout = tilePane(layout, "c", "d", "right");
    layout = tilePane(layout, "a", "e", "down");
    expect(paneKeys(layout)).toEqual(["a", "e", "b", "c", "d"]);
    const rects = paneRects(layout);
    expect(rects.a).toEqual({ left: 0, top: 0, width: 0.5, height: 0.5 });
    expect(rects.e).toEqual({ left: 0, top: 0.5, width: 0.5, height: 0.5 });
    expect(rects.b).toEqual({ left: 0.5, top: 0, width: 0.5, height: 0.5 });
    expect(rects.c).toEqual({ left: 0.5, top: 0.5, width: 0.25, height: 0.5 });
    expect(rects.d).toEqual({ left: 0.75, top: 0.5, width: 0.25, height: 0.5 });
  });

  it("puts a new pane before its anchor for left and up", () => {
    const layout = tilePane(tilePane(null, "a", "b", "left"), "a", "c", "up");
    expect(paneKeys(layout)).toEqual(["b", "c", "a"]);
  });

  it("moves a pane that is already tiled", () => {
    const layout = tilePane(tree(), "a", "c", "down");
    expect(paneKeys(layout)).toEqual(["a", "c", "b"]);
  });

  it("collapses a branch when a pane leaves, and ends at one pane", () => {
    const layout = removePane(tree(), "b");
    expect(paneKeys(layout)).toEqual(["a", "c"]);
    expect(layout && "direction" in layout && layout.direction).toBe("row");
    expect(removePane(layout, "c")).toBeNull();
  });

  it("renames a pane", () => {
    expect(paneKeys(replacePaneKey(tree(), "c", "z"))).toEqual(["a", "b", "z"]);
  });

  it("finds the pane beside another in each direction", () => {
    const layout = tree();
    expect(neighborPane(layout, "a", "right")).toBe("b");
    expect(neighborPane(layout, "b", "down")).toBe("c");
    expect(neighborPane(layout, "c", "up")).toBe("b");
    expect(neighborPane(layout, "c", "left")).toBe("a");
    expect(neighborPane(layout, "a", "left")).toBeUndefined();
    expect(neighborPane(layout, "a", "up")).toBeUndefined();
  });

  it("cycles panes in reading order", () => {
    expect(cyclePane(tree(), "c", 1)).toBe("a");
    expect(cyclePane(tree(), "a", -1)).toBe("c");
  });

  it("resizes through the nearest branch along the axis", () => {
    const grown = resizePane(tree(), "c", "right");
    // c sits in a column, so the outer row moves its divider left.
    expect(paneRects(grown).a?.width).toBeCloseTo(0.55);
    const taller = resizePane(tree(), "b", "down");
    expect(paneRects(taller).b?.height).toBeCloseTo(0.55);
    const capped = resizePane(tree(), "a", "right", 2);
    expect(paneRects(capped).a?.width).toBeCloseTo(0.9);
  });

  it("equalizes panes along each axis", () => {
    let layout = tilePane(tilePane(null, "a", "b", "right"), "b", "c", "right");
    expect(paneRects(layout).a?.width).toBe(0.5);
    layout = equalizePanes(layout);
    for (const key of ["a", "b", "c"])
      expect(paneRects(layout)[key]?.width).toBeCloseTo(1 / 3);
  });

  it("lists a divider for each branch and sets its ratio", () => {
    const dividers = paneDividers(tree());
    expect(dividers.map((divider) => divider.direction)).toEqual([
      "row",
      "column",
    ]);
    expect(dividers[1]?.path).toEqual(["second"]);
    const moved = setPaneRatio(tree(), ["second"], 0.25);
    expect(paneRects(moved).b?.height).toBeCloseTo(0.25);
  });

  it("remembers where a pane went to re-tile it", () => {
    expect(paneAnchor(tree(), "c")).toEqual({ partner: "b", side: "down" });
    expect(paneAnchor(tree(), "a")).toEqual({ partner: "b", side: "left" });
  });

  it("reads the former two-pane split and drops malformed trees", () => {
    expect(
      normalizePaneTree({ leftKey: "a", rightKey: "b", ratio: 0.3 }),
    ).toEqual({
      direction: "row",
      ratio: 0.3,
      first: { key: "a" },
      second: { key: "b" },
    });
    expect(normalizePaneTree({ key: "a" })).toBeNull();
    expect(normalizePaneTree({ leftKey: "a", rightKey: "a" })).toBeNull();
    expect(
      normalizePaneTree({
        direction: "column",
        ratio: 4,
        first: { key: "a" },
        second: { direction: "row", first: { key: "b" }, second: 7 },
      }),
    ).toEqual({
      direction: "column",
      ratio: 0.9,
      first: { key: "a" },
      second: { key: "b" },
    });
  });
});
