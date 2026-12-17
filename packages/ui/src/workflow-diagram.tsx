"use client";

import {
  executionStateAtom,
  selectedNodeIdAtom,
  useWorkflowGraph,
  type WorkflowGraph,
} from "@catamorphic/react";
import type { WorkflowNode } from "@catamorphic/react/types";
import { useAtom, useSetAtom } from "jotai";
import {
  forwardRef,
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import { WorkflowCanvas } from "./canvas.js";
import { WorkflowEditorScope } from "./workflow-editor-scope.js";

export interface WorkflowDiagramProps {
  graph: Pick<WorkflowGraph, "nodes" | "edges">;
  executionState?: Record<string, string>;
  onSelect?: (node: WorkflowNode | null) => void;
}

interface WorkflowDiagramHandle {
  /** Deselect the current node without resetting the viewport. */
  clearSelection(): void;
}

function DiagramCanvas({
  graph,
  executionState,
  onSelect,
  diagramRef,
}: WorkflowDiagramProps & { diagramRef: Ref<WorkflowDiagramHandle> }) {
  const setExecution = useSetAtom(executionStateAtom);
  const [selected, select] = useAtom(selectedNodeIdAtom);
  const reported = useRef<string | null | undefined>(undefined);
  useWorkflowGraph({ diagram: graph });

  useImperativeHandle(
    diagramRef,
    () => ({ clearSelection: () => select(null) }),
    [select],
  );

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

/**
 * Read-only view of an authorized graph. Give the host a height and import
 * @catamorphic/ui/styles.css. When closing a host inspector, call
 * `ref.current?.clearSelection()` to clear the highlight and notify `onSelect`.
 */
export const WorkflowDiagram = forwardRef<
  WorkflowDiagramHandle,
  WorkflowDiagramProps
>(function WorkflowDiagram(props, ref) {
  // Revisions can reuse node IDs. Drop the old selection and any leaving
  // nodes immediately on replacement, keeping the viewport for status updates.
  const { nodes, edges } = props.graph;
  return (
    <div className="catamorphic-workflow-diagram">
      <WorkflowEditorScope isolate key={JSON.stringify([nodes, edges])}>
        <DiagramCanvas {...props} diagramRef={ref} />
      </WorkflowEditorScope>
    </div>
  );
});
