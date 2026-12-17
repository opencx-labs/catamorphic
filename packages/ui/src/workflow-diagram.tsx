"use client";

import {
  executionStateAtom,
  selectedNodeIdAtom,
  useWorkflowGraph,
  type WorkflowGraph,
} from "@catamorphic/react";
import type { WorkflowNode } from "@catamorphic/react/types";
import { useAtomValue, useSetAtom } from "jotai";
import { useEffect, useRef } from "react";
import { WorkflowCanvas } from "./canvas.js";
import { WorkflowEditorScope } from "./workflow-editor-scope.js";

export interface WorkflowDiagramProps {
  graph: Pick<WorkflowGraph, "nodes" | "edges">;
  executionState?: Record<string, string>;
  onSelect?: (node: WorkflowNode | null) => void;
}

function DiagramCanvas({
  graph,
  executionState,
  onSelect,
}: WorkflowDiagramProps) {
  const setExecution = useSetAtom(executionStateAtom);
  const selected = useAtomValue(selectedNodeIdAtom);
  const reported = useRef<string | null | undefined>(undefined);
  useWorkflowGraph({ diagram: graph });

  useEffect(() => {
    setExecution(executionState ?? {});
  }, [executionState, setExecution]);

  useEffect(() => {
    if (!onSelect || reported.current === selected) return;
    reported.current = selected;
    onSelect(graph.nodes.find((node) => node.id === selected) ?? null);
  }, [graph.nodes, onSelect, selected]);

  return <WorkflowCanvas />;
}

/** Read-only view of an authorized graph. Give the host a height and import @catamorphic/ui/styles.css. */
export function WorkflowDiagram(props: WorkflowDiagramProps) {
  // Revisions can reuse node IDs. Drop the old selection and any leaving
  // nodes immediately on replacement, keeping the viewport for status updates.
  const { nodes, edges } = props.graph;
  return (
    <div className="catamorphic-workflow-diagram">
      <WorkflowEditorScope isolate key={JSON.stringify([nodes, edges])}>
        <DiagramCanvas {...props} />
      </WorkflowEditorScope>
    </div>
  );
}
