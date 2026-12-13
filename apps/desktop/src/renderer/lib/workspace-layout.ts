import {
  isLeaf,
  type PaneRect,
  type PaneTree,
  paneKeys,
  paneRects,
  prunePanes,
} from "./pane-tree.js";

/**
 * Tabs tiled as Ghostty's splits, as a tree any pane of which splits right
 * or down again; activeTabKey is the focused pane. See pane-tree.ts.
 */
export type SplitView = PaneTree;

type ViewSlot = "full" | "pane" | "floating";

/** Resolve actual visibility independently of tab-strip grouping/collapse. */
export function resolveWorkspaceLayout({
  tabKeys,
  activeTabKey,
  floatingKey,
  split: requestedSplit,
}: {
  /** All materialized tab keys, including tabs inside collapsed groups. */
  tabKeys: readonly string[];
  activeTabKey?: string;
  floatingKey?: string;
  split: SplitView | null;
}) {
  const keys = new Set(tabKeys);
  // Panes whose tab closed leave the tree; it shows while its focus is in it.
  const pruned = prunePanes(requestedSplit, (key) => keys.has(key));
  const shown = paneKeys(pruned);
  const split =
    pruned &&
    !isLeaf(pruned) &&
    new Set(shown).size === shown.length &&
    activeTabKey !== undefined &&
    shown.includes(activeTabKey)
      ? pruned
      : null;
  const rects: Record<string, PaneRect> = split ? paneRects(split) : {};
  const viewSlots: Record<string, ViewSlot> = split
    ? Object.fromEntries(paneKeys(split).map((key) => [key, "pane" as const]))
    : activeTabKey && keys.has(activeTabKey)
      ? { [activeTabKey]: "full" }
      : {};
  if (floatingKey && keys.has(floatingKey) && !viewSlots[floatingKey]) {
    viewSlots[floatingKey] = "floating";
  }
  return { split, viewSlots, rects };
}
