import { describe, expect, it } from "vitest";
import type { PaneTree } from "./pane-tree.js";
import { resolveWorkspaceLayout } from "./workspace-layout.js";

const tabKeys = ["chat:a", "browser:b", "editor:c"];
const split: PaneTree = {
  direction: "row",
  ratio: 0.5,
  first: { key: "chat:a" },
  second: { key: "browser:b" },
};

describe("workspace visibility", () => {
  it.each(["chat:a", "browser:b"])(
    "keeps both split panes visible when %s has focus",
    (activeTabKey) => {
      expect(
        resolveWorkspaceLayout({ tabKeys, activeTabKey, split }).viewSlots,
      ).toEqual({ "chat:a": "pane", "browser:b": "pane" });
    },
  );

  it("keeps a background full-tab chat hidden when a link opens here", () => {
    expect(
      resolveWorkspaceLayout({
        tabKeys,
        activeTabKey: "browser:b",
        split: null,
      }).viewSlots,
    ).toEqual({ "browser:b": "full" });
  });

  it.each([
    { tabKeys: ["browser:b"], activeTabKey: "browser:b", split },
    { tabKeys, activeTabKey: "editor:c", split },
    {
      tabKeys,
      activeTabKey: "browser:b",
      split: { ...split, first: { key: "browser:b" } },
    },
  ])(
    "ignores splits invalidated by navigation or a chat mode change",
    (state) => {
      const layout = resolveWorkspaceLayout(state);
      expect(layout.split).toBeNull();
      expect(layout.viewSlots).toEqual({ [state.activeTabKey]: "full" });
    },
  );

  it("does not render closed tabs or stale floating references", () => {
    expect(
      resolveWorkspaceLayout({
        tabKeys,
        activeTabKey: "chat:closed",
        floatingKey: "browser:closed",
        split: null,
      }).viewSlots,
    ).toEqual({});
  });

  it("keeps the full chat beneath a distinct floating preview", () => {
    expect(
      resolveWorkspaceLayout({
        tabKeys,
        activeTabKey: "chat:a",
        floatingKey: "browser:b",
        split: null,
      }).viewSlots,
    ).toEqual({ "chat:a": "full", "browser:b": "floating" });
  });

  it("tiles any number of panes, each with its own area", () => {
    const tree: PaneTree = {
      direction: "row",
      ratio: 0.5,
      first: { key: "chat:a" },
      second: {
        direction: "column",
        ratio: 0.5,
        first: { key: "browser:b" },
        second: { key: "editor:c" },
      },
    };
    const layout = resolveWorkspaceLayout({
      tabKeys,
      activeTabKey: "editor:c",
      split: tree,
    });
    expect(layout.viewSlots).toEqual({
      "chat:a": "pane",
      "browser:b": "pane",
      "editor:c": "pane",
    });
    expect(layout.rects["editor:c"]).toEqual({
      left: 0.5,
      top: 0.5,
      width: 0.5,
      height: 0.5,
    });
    // A pane whose tab closed leaves; the rest stay tiled.
    expect(
      resolveWorkspaceLayout({
        tabKeys: ["chat:a", "editor:c"],
        activeTabKey: "editor:c",
        split: tree,
      }).rects,
    ).toEqual({
      "chat:a": { left: 0, top: 0, width: 0.5, height: 1 },
      "editor:c": { left: 0.5, top: 0, width: 0.5, height: 1 },
    });
  });

  it("never gives the same surface both a pane and a floating slot", () => {
    expect(
      resolveWorkspaceLayout({
        tabKeys,
        activeTabKey: "browser:b",
        floatingKey: "chat:a",
        split,
      }).viewSlots,
    ).toEqual({ "chat:a": "pane", "browser:b": "pane" });
  });
});
