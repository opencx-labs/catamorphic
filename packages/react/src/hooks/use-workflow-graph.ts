import type { WorkflowEdge, WorkflowNode } from "@catamorphic/parser";
import {
  COLLAPSED_CONTAINER_HEIGHT,
  COLLAPSED_CONTAINER_WIDTH,
  layoutGraph,
} from "@catamorphic/parser/layout";
import type { Edge, Node } from "@xyflow/react";
import { useAtom, useAtomValue, useStore } from "jotai";
import { useCallback, useEffect, useRef } from "react";
import {
  codeAtom,
  collapsedNodeIdsAtom,
  executionStateAtom,
  graphAtom,
  graphParseStateAtom,
  reactFlowEdgesAtom,
  reactFlowNodesAtom,
  selectedNodeIdAtom,
} from "../atoms.js";
import type { WorkflowGraph } from "../lib/api-types.js";

import { matchWorkflowNodes } from "../lib/match-workflow-nodes.js";

export interface ParseResult {
  graph: WorkflowGraph;
  layoutedNodes: Array<
    WorkflowNode & {
      position: { x: number; y: number };
      width: number;
      height: number;
    }
  >;
  layoutedEdges: WorkflowEdge[];
}

export type OnParseCallback = (source: string) => Promise<ParseResult | null>;

function getDepth(nodeId: string, nodeMap: Map<string, WorkflowNode>): number {
  let depth = 0;
  let current = nodeMap.get(nodeId);
  while (current?.parentId) {
    depth++;
    current = nodeMap.get(current.parentId);
  }
  return depth;
}

type Diagram = Pick<WorkflowGraph, "nodes" | "edges">;

export function useWorkflowGraph({
  onParse,
  diagram,
}: {
  onParse?: OnParseCallback;
  /** A pre-parsed diagram only needs the public nodes and edges. */
  diagram?: Diagram;
}) {
  const store = useStore();
  const [code] = useAtom(codeAtom);
  const [graph, setGraph] = useAtom(graphAtom);
  const [, setNodes] = useAtom(reactFlowNodesAtom);
  const [, setEdges] = useAtom(reactFlowEdgesAtom);
  const executionState = useAtomValue(executionStateAtom);
  const collapsedNodeIds = useAtomValue(collapsedNodeIdsAtom);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestRef = useRef(0);
  const [, setParseState] = useAtom(graphParseStateAtom);

  const applyGraph = useCallback(
    (currentGraph: Diagram) => {
      const nodeMap = new Map(
        currentGraph.nodes.map((node) => [node.id, node]),
      );
      const hiddenNodeIds = new Set<string>();
      for (const node of currentGraph.nodes) {
        let parentId = node.parentId;
        while (parentId) {
          if (collapsedNodeIds.has(parentId)) {
            hiddenNodeIds.add(node.id);
            break;
          }
          parentId = nodeMap.get(parentId)?.parentId;
        }
      }
      const visibleNodes = currentGraph.nodes
        .filter((node) => !hiddenNodeIds.has(node.id))
        .map((node) =>
          collapsedNodeIds.has(node.id)
            ? {
                ...node,
                metadata: { ...node.metadata, collapsed: "true" },
              }
            : node,
        );
      const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
      const selected = store.get(selectedNodeIdAtom);
      if (diagram && selected && !visibleNodeIds.has(selected))
        store.set(selectedNodeIdAtom, null);
      const visibleEdges = currentGraph.edges.filter(
        (edge) =>
          visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target),
      );
      const layouted = layoutGraph({
        nodes: visibleNodes,
        edges: visibleEdges,
      });
      const childCounts = new Map<string, number>();
      for (const node of currentGraph.nodes) {
        if (node.parentId) {
          childCounts.set(
            node.parentId,
            (childCounts.get(node.parentId) ?? 0) + 1,
          );
        }
      }

      const rfNodes: Node[] = layouted.nodes.map((node) => {
        const depth = getDepth(node.id, nodeMap);
        const collapsed = collapsedNodeIds.has(node.id);
        return {
          id: node.id,
          selected: node.id === store.get(selectedNodeIdAtom),
          type: node.type,
          position: node.position,
          draggable: false,
          connectable: false,
          deletable: false,
          data: {
            ...node,
            executionStatus: executionState[node.id],
            depth,
            collapsed,
            hasChildren: (childCounts.get(node.id) ?? 0) > 0,
          },
          style: {
            width: collapsed ? COLLAPSED_CONTAINER_WIDTH : node.width,
            height: collapsed ? COLLAPSED_CONTAINER_HEIGHT : node.height,
          },
          ...(node.parentId ? { parentId: node.parentId } : {}),
        };
      });

      // Edges are calm, solid token lines; only a decision's outcome is
      // tinted. Themes restyle them through `.react-flow__edge-path`.
      const rfEdges: Edge[] = layouted.edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.label,
        type: "default",
        ...(edge.type === "branch-true"
          ? { style: { stroke: "var(--color-success, #4ade80)" } }
          : edge.type === "branch-false"
            ? { style: { stroke: "var(--color-danger, #f87171)" } }
            : {}),
      }));

      setNodes(rfNodes);
      setEdges(rfEdges);
    },
    [collapsedNodeIds, diagram, executionState, setEdges, setNodes, store],
  );

  const buildGraph = useCallback(
    async (source: string) => {
      const request = ++requestRef.current;
      if (!source.trim()) {
        setParseState({
          status: "error",
          error: "Add a workflow definition to show its preview.",
        });
        return;
      }

      if (!onParse) return;

      setParseState({ status: "updating" });
      try {
        const result = await onParse(source);
        if (request !== requestRef.current) return;
        if (!result) {
          setParseState({
            status: "error",
            error:
              "The workflow could not be previewed. Check the code and try again.",
          });
          return;
        }

        const previousGraph = store.get(graphAtom);
        if (previousGraph) {
          const matches = matchWorkflowNodes({
            previous: previousGraph.nodes,
            next: result.graph.nodes,
          });
          const selected = store.get(selectedNodeIdAtom);
          store.set(
            selectedNodeIdAtom,
            [...matches].find(([, previous]) => previous === selected)?.[0] ??
              null,
          );
          const collapsed = store.get(collapsedNodeIdsAtom);
          const nextCollapsed = new Set(
            [...matches]
              .filter(([, previous]) => collapsed.has(previous))
              .map(([next]) => next),
          );
          if (collapsed.size > 0)
            store.set(collapsedNodeIdsAtom, nextCollapsed);
        }
        setGraph(result.graph);
        setParseState({ status: "ready" });
      } catch (error) {
        if (request !== requestRef.current) return;
        setParseState({
          status: "error",
          error:
            error instanceof Error
              ? error.message
              : "The workflow could not be previewed.",
        });
      }
    },
    [onParse, setGraph, setParseState, store],
  );

  const displayed = diagram ?? graph;
  useEffect(() => {
    if (displayed) applyGraph(displayed);
  }, [displayed, applyGraph]);

  useEffect(() => {
    if (!onParse) return;
    ++requestRef.current;
    setParseState({ status: "updating" });
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      buildGraph(code);
    }, 300);
    return () => {
      ++requestRef.current;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [code, buildGraph, onParse, setParseState]);

  return { buildGraph };
}
