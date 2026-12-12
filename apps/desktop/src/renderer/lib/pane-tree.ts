/**
 * Work's tiling, as Ghostty's splits: a binary tree whose leaves are tabs.
 * A branch splits its area in a `row` (side by side) or a `column` (one
 * above the other) at `ratio`, its first child's share. Branches nest
 * without limit, so any pane splits right or down again.
 */
export type PaneDirection = "row" | "column";

export interface PaneLeaf {
  key: string;
}

export interface PaneSplit {
  direction: PaneDirection;
  /** The first child's share of the branch, 0 through 1. */
  ratio: number;
  first: PaneTree;
  second: PaneTree;
}

export type PaneTree = PaneLeaf | PaneSplit;

/** Where a pane goes from another: the four ways focus moves and panes split. */
export type PaneSide = "left" | "right" | "up" | "down";

/** A pane's place in the tiled area, as fractions of it. */
export interface PaneRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A branch's divider: where it lies and the area it divides. */
export interface PaneDivider {
  /** Child steps from the root ("first" or "second") to the branch. */
  path: ("first" | "second")[];
  direction: PaneDirection;
  ratio: number;
  /** The branch's own area. */
  area: PaneRect;
}

export const MIN_RATIO = 0.1;
const FULL: PaneRect = { left: 0, top: 0, width: 1, height: 1 };

export function isLeaf(tree: PaneTree): tree is PaneLeaf {
  return "key" in tree;
}

function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, ratio));
}

/** Every pane's tab key, left to right and top to bottom. */
export function paneKeys(tree: PaneTree | null): string[] {
  if (!tree) return [];
  return isLeaf(tree)
    ? [tree.key]
    : [...paneKeys(tree.first), ...paneKeys(tree.second)];
}

export function hasPane(tree: PaneTree | null, key: string): boolean {
  return paneKeys(tree).includes(key);
}

/**
 * A stored split as a tree, or null. Reads the former two-pane shape
 * (`leftKey`, `rightKey`, `ratio`) as one side-by-side branch, and drops
 * anything malformed or holding a tab twice.
 */
export function normalizePaneTree(raw: unknown): PaneTree | null {
  const seen = new Set<string>();
  const read = (value: unknown, depth: number): PaneTree | null => {
    if (!value || typeof value !== "object" || depth > 64) return null;
    const record = value as Record<string, unknown>;
    if (
      typeof record.leftKey === "string" &&
      typeof record.rightKey === "string"
    )
      return read(
        {
          direction: "row",
          ratio: record.ratio,
          first: { key: record.leftKey },
          second: { key: record.rightKey },
        },
        depth,
      );
    if (typeof record.key === "string") {
      if (!record.key || seen.has(record.key)) return null;
      seen.add(record.key);
      return { key: record.key };
    }
    if (record.direction !== "row" && record.direction !== "column")
      return null;
    const first = read(record.first, depth + 1);
    const second = read(record.second, depth + 1);
    if (!first || !second) return first ?? second;
    return {
      direction: record.direction,
      ratio: clampRatio(typeof record.ratio === "number" ? record.ratio : 0.5),
      first,
      second,
    };
  };
  const tree = read(raw, 0);
  return tree && !isLeaf(tree) ? tree : null;
}

/** The tree without the panes `keep` refuses; a branch left with one child becomes that child. */
export function prunePanes(
  tree: PaneTree | null,
  keep: (key: string) => boolean,
): PaneTree | null {
  if (!tree) return null;
  if (isLeaf(tree)) return keep(tree.key) ? tree : null;
  const first = prunePanes(tree.first, keep);
  const second = prunePanes(tree.second, keep);
  if (!first || !second) return first ?? second;
  return first === tree.first && second === tree.second
    ? tree
    : { ...tree, first, second };
}

/** The tree without one pane; null once a single pane is left. */
export function removePane(
  tree: PaneTree | null,
  key: string,
): PaneTree | null {
  const pruned = prunePanes(tree, (candidate) => candidate !== key);
  return pruned && !isLeaf(pruned) ? pruned : null;
}

/** The tree with one tab key renamed (a New Tab becoming a page). */
export function replacePaneKey(
  tree: PaneTree | null,
  from: string,
  to: string,
): PaneTree | null {
  if (!tree) return null;
  if (isLeaf(tree)) return tree.key === from ? { key: to } : tree;
  const first = replacePaneKey(tree.first, from, to) as PaneTree;
  const second = replacePaneKey(tree.second, from, to) as PaneTree;
  return first === tree.first && second === tree.second
    ? tree
    : { ...tree, first, second };
}

/**
 * Split `anchor`'s pane and put `key` on `side` of it, as Ghostty's new
 * split does. Without a tree, or with `anchor` outside it, the two start a
 * new one. A `key` already tiled moves here.
 */
export function tilePane(
  tree: PaneTree | null,
  anchor: string,
  key: string,
  side: PaneSide = "right",
): PaneTree | null {
  if (anchor === key) return tree;
  const direction: PaneDirection =
    side === "left" || side === "right" ? "row" : "column";
  const after = side === "right" || side === "down";
  const branch = (anchorTree: PaneTree): PaneSplit => ({
    direction,
    ratio: 0.5,
    first: after ? anchorTree : { key },
    second: after ? { key } : anchorTree,
  });
  const base = prunePanes(tree, (candidate) => candidate !== key);
  if (!base || !hasPane(base, anchor)) return branch({ key: anchor });
  const place = (node: PaneTree): PaneTree => {
    if (isLeaf(node)) return node.key === anchor ? branch(node) : node;
    return { ...node, first: place(node.first), second: place(node.second) };
  };
  return place(base);
}

/** Every pane's area. */
export function paneRects(tree: PaneTree | null): Record<string, PaneRect> {
  const rects: Record<string, PaneRect> = {};
  const walk = (node: PaneTree, area: PaneRect) => {
    if (isLeaf(node)) {
      rects[node.key] = area;
      return;
    }
    const [first, second] = splitArea(area, node.direction, node.ratio);
    walk(node.first, first);
    walk(node.second, second);
  };
  if (tree) walk(tree, FULL);
  return rects;
}

function splitArea(
  area: PaneRect,
  direction: PaneDirection,
  ratio: number,
): [PaneRect, PaneRect] {
  if (direction === "row") {
    const width = area.width * ratio;
    return [
      { ...area, width },
      { ...area, left: area.left + width, width: area.width - width },
    ];
  }
  const height = area.height * ratio;
  return [
    { ...area, height },
    { ...area, top: area.top + height, height: area.height - height },
  ];
}

/** Every branch's divider, outermost first. */
export function paneDividers(tree: PaneTree | null): PaneDivider[] {
  const dividers: PaneDivider[] = [];
  const walk = (
    node: PaneTree,
    area: PaneRect,
    path: ("first" | "second")[],
  ) => {
    if (isLeaf(node)) return;
    dividers.push({ path, direction: node.direction, ratio: node.ratio, area });
    const [first, second] = splitArea(area, node.direction, node.ratio);
    walk(node.first, first, [...path, "first"]);
    walk(node.second, second, [...path, "second"]);
  };
  if (tree) walk(tree, FULL, []);
  return dividers;
}

/** The tree with the branch at `path` set to `ratio`. */
export function setPaneRatio(
  tree: PaneTree | null,
  path: readonly ("first" | "second")[],
  ratio: number,
): PaneTree | null {
  if (!tree || isLeaf(tree)) return tree;
  const [step, ...rest] = path;
  if (!step) return { ...tree, ratio: clampRatio(ratio) };
  return {
    ...tree,
    [step]: setPaneRatio(tree[step], rest, ratio) as PaneTree,
  };
}

/**
 * The pane next to `key` on `side`: of the panes touching that edge and
 * overlapping it across, the one nearest its middle.
 */
export function neighborPane(
  tree: PaneTree | null,
  key: string,
  side: PaneSide,
): string | undefined {
  const rects = paneRects(tree);
  const from = rects[key];
  if (!from) return undefined;
  const epsilon = 1e-6;
  const horizontal = side === "left" || side === "right";
  const edge =
    side === "left"
      ? from.left
      : side === "right"
        ? from.left + from.width
        : side === "up"
          ? from.top
          : from.top + from.height;
  const middle = horizontal
    ? from.top + from.height / 2
    : from.left + from.width / 2;
  let best: { key: string; distance: number } | undefined;
  for (const [candidate, rect] of Object.entries(rects)) {
    if (candidate === key) continue;
    const touching =
      side === "left"
        ? Math.abs(rect.left + rect.width - edge) < epsilon
        : side === "right"
          ? Math.abs(rect.left - edge) < epsilon
          : side === "up"
            ? Math.abs(rect.top + rect.height - edge) < epsilon
            : Math.abs(rect.top - edge) < epsilon;
    if (!touching) continue;
    const [start, end] = horizontal
      ? [rect.top, rect.top + rect.height]
      : [rect.left, rect.left + rect.width];
    const [fromStart, fromEnd] = horizontal
      ? [from.top, from.top + from.height]
      : [from.left, from.left + from.width];
    if (end <= fromStart + epsilon || start >= fromEnd - epsilon) continue;
    const distance = Math.abs((start + end) / 2 - middle);
    if (!best || distance < best.distance) best = { key: candidate, distance };
  }
  return best?.key;
}

/** The pane before or after `key` in reading order, wrapping around. */
export function cyclePane(
  tree: PaneTree | null,
  key: string,
  step: -1 | 1,
): string | undefined {
  const keys = paneKeys(tree);
  const index = keys.indexOf(key);
  if (index < 0 || keys.length < 2) return undefined;
  return keys[(index + step + keys.length) % keys.length];
}

/**
 * Move `key`'s edge on `side` by `step` of the whole area, as Ghostty's
 * resize_split does: the nearest enclosing branch across that axis gives
 * or takes the room.
 */
export function resizePane(
  tree: PaneTree | null,
  key: string,
  side: PaneSide,
  step = 0.05,
): PaneTree | null {
  if (!tree) return tree;
  const direction: PaneDirection =
    side === "left" || side === "right" ? "row" : "column";
  const grow = side === "right" || side === "down";
  // The branches from the root down to the pane, with their areas.
  const trail: {
    path: ("first" | "second")[];
    node: PaneSplit;
    area: PaneRect;
  }[] = [];
  const find = (
    node: PaneTree,
    area: PaneRect,
    path: ("first" | "second")[],
  ): boolean => {
    if (isLeaf(node)) return node.key === key;
    const [first, second] = splitArea(area, node.direction, node.ratio);
    trail.push({ path, node, area });
    if (find(node.first, first, [...path, "first"])) return true;
    if (find(node.second, second, [...path, "second"])) return true;
    trail.pop();
    return false;
  };
  if (!find(tree, FULL, [])) return tree;
  for (let index = trail.length - 1; index >= 0; index--) {
    const entry = trail[index];
    if (!entry || entry.node.direction !== direction) continue;
    const span = direction === "row" ? entry.area.width : entry.area.height;
    const delta = (grow ? step : -step) / span;
    return setPaneRatio(tree, entry.path, entry.node.ratio + delta);
  }
  return tree;
}

/** Every branch at the ratio that gives each pane along its axis the same room. */
export function equalizePanes(tree: PaneTree | null): PaneTree | null {
  if (!tree || isLeaf(tree)) return tree;
  const weight = (node: PaneTree, direction: PaneDirection): number =>
    isLeaf(node) || node.direction !== direction
      ? 1
      : weight(node.first, direction) + weight(node.second, direction);
  const first = equalizePanes(tree.first) as PaneTree;
  const second = equalizePanes(tree.second) as PaneTree;
  const a = weight(first, tree.direction);
  const b = weight(second, tree.direction);
  return { ...tree, ratio: a / (a + b), first, second };
}

/**
 * Where a pane that leaves would go back, to re-tile it on reopening: a pane
 * beside it that stays, and its side of that pane.
 */
export function paneAnchor(
  tree: PaneTree | null,
  key: string,
): { partner: string; side: PaneSide } | undefined {
  const walk = (
    node: PaneTree,
  ): { partner: string; side: PaneSide } | undefined => {
    if (isLeaf(node)) return undefined;
    for (const [mine, other, after] of [
      [node.first, node.second, false],
      [node.second, node.first, true],
    ] as const) {
      if (isLeaf(mine) && mine.key === key) {
        const partner = paneKeys(other)[0];
        if (!partner) return undefined;
        const side: PaneSide =
          node.direction === "row"
            ? after
              ? "right"
              : "left"
            : after
              ? "down"
              : "up";
        return { partner, side };
      }
    }
    return walk(node.first) ?? walk(node.second);
  };
  return tree ? walk(tree) : undefined;
}

/** The pane focus lands on when `key` closes: the nearest one in its own branch. */
export function paneAfterClose(
  tree: PaneTree | null,
  key: string,
): string | undefined {
  return paneAnchor(tree, key)?.partner;
}

/** A pane's area as CSS insets in its tiled region. */
export function paneInsets(rect: PaneRect): {
  left: string;
  top: string;
  right: string;
  bottom: string;
} {
  const percent = (value: number) => `${Math.max(0, value) * 100}%`;
  return {
    left: percent(rect.left),
    top: percent(rect.top),
    right: percent(1 - rect.left - rect.width),
    bottom: percent(1 - rect.top - rect.height),
  };
}

/**
 * The edges of the tiled area a pane reaches ("left top bottom"): its
 * corners there may round with the content frame, the inner ones stay
 * square.
 */
export function paneOuterEdges(rect: PaneRect): string {
  const near = (value: number) => Math.abs(value) < 0.001;
  return [
    near(rect.left) && "left",
    near(rect.top) && "top",
    near(1 - rect.left - rect.width) && "right",
    near(1 - rect.top - rect.height) && "bottom",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The hairlines a pane draws between itself and the panes right and below. */
export function paneInnerBorders(rect: PaneRect): string {
  const edges = paneOuterEdges(rect).split(" ");
  return [
    !edges.includes("right") && "border-r",
    !edges.includes("bottom") && "border-b",
  ]
    .filter(Boolean)
    .join(" ");
}
