import type { WorkflowNode } from "@catamorphic/parser";
import { Handle, type NodeProps, Position } from "@xyflow/react";
import { ContainerToggle } from "./container-toggle.js";
import { NodeIcon } from "./node-icon.js";

export function BoundaryNode({ data }: NodeProps) {
  const node = data as unknown as WorkflowNode & {
    depth?: number;
    collapsed?: boolean;
    hasChildren?: boolean;
  };
  const nestLevel = Math.min(node.depth ?? 0, 3);
  const collapsed = node.collapsed ?? false;
  const label = node.label || "Retry scope";
  const executionStatus =
    typeof data.executionStatus === "string" ? data.executionStatus : undefined;

  return (
    <div
      className={`catamorphic-boundary-node${collapsed ? " catamorphic-container-collapsed" : ""}`}
      style={{
        width: "100%",
        height: "100%",
      }}
      data-depth={nestLevel}
      data-testid="boundary"
      data-collapsed={collapsed}
      data-execution-status={executionStatus}
    >
      <Handle type="target" position={Position.Top} />
      {executionStatus && (
        <span
          className="catamorphic-node-exec-indicator"
          data-status={executionStatus}
          role="img"
          aria-label={`${label}: ${executionStatus}`}
        />
      )}
      {(node.label || collapsed) && (
        <div className="catamorphic-boundary-header">
          <span className="catamorphic-boundary-icon">
            <NodeIcon name={node.metadata.icon ?? "layers"} />
          </span>
          <span className="catamorphic-boundary-label">{label}</span>
        </div>
      )}
      {node.hasChildren && (
        <ContainerToggle nodeId={node.id} collapsed={collapsed} label={label} />
      )}
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}
