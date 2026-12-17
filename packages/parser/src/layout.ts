import dagre from "dagre";
import type { WorkflowEdge, WorkflowNode } from "./types.js";

const NODE_WIDTH = 240;
const BASE_HEIGHT = 44;
const DESCRIBED_NODE_HEIGHT = 56;
/** The start node lists its triggers as badges under the label. */
const TRIGGER_NODE_HEIGHT = 64;
const TRIGGER_ROW_HEIGHT = 22;
/** Room for badges beside the start node's icon, and a badge's estimated size. */
const TRIGGER_ROW_WIDTH = 176;
const TRIGGER_BADGE_BASE = 30;
const TRIGGER_BADGE_CHAR = 6;
const TRIGGER_BADGE_GAP = 4;
const RANK_SEP = 32;
const NODE_SEP = 36;
const BRANCH_GAP = 28;
const GROUP_PAD_X = 24;
const GROUP_PAD_TOP = 40;
const BOUNDARY_PAD_TOP = 24;
const GROUP_PAD_BOTTOM = 24;
const CHILD_GAP = 36;

export interface LayoutedNode extends WorkflowNode {
  position: { x: number; y: number };
  width: number;
  height: number;
}

export interface LayoutedGraph {
  nodes: LayoutedNode[];
  edges: WorkflowEdge[];
}

export const COLLAPSED_CONTAINER_WIDTH = 240;
export const COLLAPSED_CONTAINER_HEIGHT = 52;

interface SizeInfo {
  width: number;
  height: number;
}

function estimateNodeHeight(node: WorkflowNode): number {
  const triggers = node.type === "input" ? (node.triggerBindings ?? []) : [];
  if (triggers.length > 0) {
    // Badges wrap like words; estimate their rows from their label lengths.
    let rows = 1;
    let used = 0;
    for (const trigger of triggers) {
      const label = trigger.display?.label ?? trigger.kind;
      const width = Math.min(
        TRIGGER_ROW_WIDTH,
        TRIGGER_BADGE_BASE + label.length * TRIGGER_BADGE_CHAR,
      );
      if (used > 0 && used + TRIGGER_BADGE_GAP + width > TRIGGER_ROW_WIDTH) {
        rows += 1;
        used = width;
      } else used += (used > 0 ? TRIGGER_BADGE_GAP : 0) + width;
    }
    return TRIGGER_NODE_HEIGHT + (rows - 1) * TRIGGER_ROW_HEIGHT;
  }
  if (
    node.type === "source" ||
    node.type === "sink" ||
    (node.type === "step" && node.metadata.subtitle?.trim()) ||
    node.metadata.batchStep === "true"
  ) {
    return DESCRIBED_NODE_HEIGHT;
  }
  return BASE_HEIGHT;
}

function buildMaps(nodes: WorkflowNode[]) {
  const nodeMap = new Map<string, WorkflowNode>();
  const childrenOf = new Map<string, WorkflowNode[]>();

  for (const node of nodes) {
    nodeMap.set(node.id, node);
  }

  for (const node of nodes) {
    if (node.parentId) {
      const siblings = childrenOf.get(node.parentId) ?? [];
      siblings.push(node);
      childrenOf.set(node.parentId, siblings);
    }
  }

  return { nodeMap, childrenOf };
}

function calculateSize(
  nodeId: string,
  nodeMap: Map<string, WorkflowNode>,
  childrenOf: Map<string, WorkflowNode[]>,
  cache: Map<string, SizeInfo>,
): SizeInfo {
  const cached = cache.get(nodeId);
  if (cached) return cached;

  const node = nodeMap.get(nodeId);
  if (!node) {
    const fallback = { width: NODE_WIDTH, height: BASE_HEIGHT };
    cache.set(nodeId, fallback);
    return fallback;
  }

  const children = childrenOf.get(nodeId) ?? [];

  let size: SizeInfo;

  if (
    node.metadata.collapsed === "true" &&
    (node.type === "durable-boundary" ||
      node.type === "batch" ||
      node.type === "call-workflow")
  ) {
    size = {
      width: COLLAPSED_CONTAINER_WIDTH,
      height: COLLAPSED_CONTAINER_HEIGHT,
    };
  } else if (node.type === "if-block") {
    if (children.length === 0) {
      size = { width: NODE_WIDTH, height: BASE_HEIGHT };
    } else {
      const childSizes = children.map((c) =>
        calculateSize(c.id, nodeMap, childrenOf, cache),
      );
      const totalWidth =
        childSizes.reduce((s, c) => s + c.width, 0) +
        (children.length - 1) * BRANCH_GAP;
      const maxHeight = Math.max(...childSizes.map((c) => c.height));
      size = { width: totalWidth, height: maxHeight };
    }
  } else if (node.type === "parallel-block") {
    if (children.length === 0) {
      size = { width: NODE_WIDTH, height: BASE_HEIGHT };
    } else {
      const childSizes = children.map((c) =>
        calculateSize(c.id, nodeMap, childrenOf, cache),
      );
      const totalWidth =
        childSizes.reduce((s, c) => s + c.width, 0) +
        (children.length - 1) * BRANCH_GAP;
      const maxHeight = Math.max(...childSizes.map((c) => c.height));
      size = {
        width: Math.max(totalWidth, NODE_WIDTH) + GROUP_PAD_X * 2,
        height: GROUP_PAD_TOP + maxHeight + GROUP_PAD_BOTTOM,
      };
    }
  } else if (
    node.type === "branch" ||
    node.type === "loop-block" ||
    node.type === "scope-block" ||
    node.type === "durable-boundary" ||
    node.type === "batch" ||
    node.type === "call-workflow"
  ) {
    const padTop =
      node.type === "durable-boundary" && !node.label
        ? BOUNDARY_PAD_TOP
        : GROUP_PAD_TOP;
    if (children.length === 0) {
      size = {
        width: NODE_WIDTH + GROUP_PAD_X * 2,
        height: padTop + GROUP_PAD_BOTTOM,
      };
    } else {
      const childSizes = children.map((c) =>
        calculateSize(c.id, nodeMap, childrenOf, cache),
      );
      const maxChildWidth = Math.max(...childSizes.map((c) => c.width));
      const totalChildHeight =
        childSizes.reduce((s, c) => s + c.height, 0) +
        (children.length - 1) * CHILD_GAP;
      size = {
        width: maxChildWidth + GROUP_PAD_X * 2,
        height: padTop + totalChildHeight + GROUP_PAD_BOTTOM,
      };
    }
  } else {
    size = { width: NODE_WIDTH, height: estimateNodeHeight(node) };
  }

  cache.set(nodeId, size);
  return size;
}

function getRootAncestor(
  nodeId: string,
  nodeMap: Map<string, WorkflowNode>,
): string {
  let current = nodeId;
  let node = nodeMap.get(current);
  while (node?.parentId) {
    current = node.parentId;
    node = nodeMap.get(current);
  }
  return current;
}

function positionChildrenRecursive(
  parentId: string,
  nodeMap: Map<string, WorkflowNode>,
  childrenOf: Map<string, WorkflowNode[]>,
  sizeCache: Map<string, SizeInfo>,
  positions: Map<string, { x: number; y: number }>,
): void {
  const parent = nodeMap.get(parentId);
  if (!parent) return;

  const children = childrenOf.get(parentId) ?? [];
  const parentSize = sizeCache.get(parentId);
  if (!parentSize) return;

  if (parent.type === "if-block") {
    let x = 0;
    for (const child of children) {
      const childSize = sizeCache.get(child.id);
      if (!childSize) continue;
      positions.set(child.id, { x, y: 0 });
      x += childSize.width + BRANCH_GAP;

      if (childrenOf.has(child.id)) {
        positionChildrenRecursive(
          child.id,
          nodeMap,
          childrenOf,
          sizeCache,
          positions,
        );
      }
    }
  } else if (parent.type === "parallel-block") {
    let x = GROUP_PAD_X;
    for (const child of children) {
      const childSize = sizeCache.get(child.id);
      if (!childSize) continue;
      positions.set(child.id, { x, y: GROUP_PAD_TOP });
      x += childSize.width + BRANCH_GAP;

      if (childrenOf.has(child.id)) {
        positionChildrenRecursive(
          child.id,
          nodeMap,
          childrenOf,
          sizeCache,
          positions,
        );
      }
    }
  } else if (
    parent.type === "branch" ||
    parent.type === "loop-block" ||
    parent.type === "scope-block" ||
    parent.type === "durable-boundary" ||
    parent.type === "batch" ||
    parent.type === "call-workflow"
  ) {
    let y =
      parent.type === "durable-boundary" && !parent.label
        ? BOUNDARY_PAD_TOP
        : GROUP_PAD_TOP;
    for (const child of children) {
      const childSize = sizeCache.get(child.id);
      if (!childSize) continue;
      const x = (parentSize.width - childSize.width) / 2;
      positions.set(child.id, { x, y });
      y += childSize.height + CHILD_GAP;

      if (childrenOf.has(child.id)) {
        positionChildrenRecursive(
          child.id,
          nodeMap,
          childrenOf,
          sizeCache,
          positions,
        );
      }
    }
  }
}

function centerAlignSpine(
  rootNodes: WorkflowNode[],
  remappedEdges: Map<string, { source: string; target: string }>,
  positions: Map<string, { x: number; y: number }>,
  sizeCache: Map<string, SizeInfo>,
): void {
  const outEdges = new Map<string, string[]>();
  const inEdges = new Map<string, string[]>();
  for (const node of rootNodes) {
    outEdges.set(node.id, []);
    inEdges.set(node.id, []);
  }
  for (const edge of remappedEdges.values()) {
    outEdges.get(edge.source)?.push(edge.target);
    inEdges.get(edge.target)?.push(edge.source);
  }

  const aligned = new Set<string>();

  for (const node of rootNodes) {
    if (aligned.has(node.id)) continue;
    if ((inEdges.get(node.id)?.length ?? 0) !== 0) continue;

    const spine: string[] = [];
    let current: string = node.id;
    for (;;) {
      spine.push(current);
      aligned.add(current);
      const outs: string[] = outEdges.get(current) ?? [];
      if (outs.length !== 1) break;
      const next: string = outs[0]!;
      const nextIns: string[] = inEdges.get(next) ?? [];
      if (nextIns.length !== 1 || aligned.has(next)) break;
      current = next;
    }

    if (spine.length < 2) continue;

    const firstPos = positions.get(spine[0]!);
    const firstSize = sizeCache.get(spine[0]!);
    if (!firstPos || !firstSize) continue;
    const spineCenterX = firstPos.x + firstSize.width / 2;

    for (let i = 1; i < spine.length; i++) {
      const id = spine[i]!;
      const pos = positions.get(id);
      const size = sizeCache.get(id);
      if (!pos || !size) continue;
      pos.x = spineCenterX - size.width / 2;
    }
  }
}

export function layoutGraph({
  nodes,
  edges,
}: {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}): LayoutedGraph {
  if (nodes.length === 0) return { nodes: [], edges };

  const { nodeMap, childrenOf } = buildMaps(nodes);

  const sizeCache = new Map<string, SizeInfo>();
  for (const node of nodes) {
    calculateSize(node.id, nodeMap, childrenOf, sizeCache);
  }

  const rootNodes = nodes.filter((n) => !n.parentId);

  const remappedEdges = new Map<string, { source: string; target: string }>();
  for (const edge of edges) {
    const rootSource = getRootAncestor(edge.source, nodeMap);
    const rootTarget = getRootAncestor(edge.target, nodeMap);
    if (rootSource !== rootTarget) {
      const key = `${rootSource}->${rootTarget}`;
      if (!remappedEdges.has(key)) {
        remappedEdges.set(key, { source: rootSource, target: rootTarget });
      }
    }
  }

  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({ rankdir: "TB", ranksep: RANK_SEP, nodesep: NODE_SEP });

  for (const node of rootNodes) {
    const size = sizeCache.get(node.id) ?? {
      width: NODE_WIDTH,
      height: BASE_HEIGHT,
    };
    g.setNode(node.id, { width: size.width, height: size.height });
  }

  for (const edge of remappedEdges.values()) {
    g.setEdge(edge.source, edge.target);
  }

  dagre.layout(g);

  const positions = new Map<string, { x: number; y: number }>();
  for (const node of rootNodes) {
    const graphNode = g.node(node.id);
    const size = sizeCache.get(node.id) ?? {
      width: NODE_WIDTH,
      height: BASE_HEIGHT,
    };
    positions.set(node.id, {
      x: graphNode.x - size.width / 2,
      y: graphNode.y - size.height / 2,
    });
  }

  centerAlignSpine(rootNodes, remappedEdges, positions, sizeCache);

  for (const node of rootNodes) {
    if (childrenOf.has(node.id)) {
      positionChildrenRecursive(
        node.id,
        nodeMap,
        childrenOf,
        sizeCache,
        positions,
      );
    }
  }

  const layoutedNodes: LayoutedNode[] = nodes.map((node) => {
    const size = sizeCache.get(node.id) ?? {
      width: NODE_WIDTH,
      height: BASE_HEIGHT,
    };
    const position = positions.get(node.id) ?? { x: 0, y: 0 };

    return {
      ...node,
      position,
      width: size.width,
      height: size.height,
    };
  });

  return { nodes: layoutedNodes, edges };
}
