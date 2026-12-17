import { selectedNodeIdAtom } from "@catamorphic/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useAtomValue } from "jotai";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  WorkflowDiagram,
  type WorkflowDiagramProps,
} from "./workflow-diagram.js";
import { WorkflowEditorScope } from "./workflow-editor-scope.js";

const sourceRange = {
  start: 0,
  end: 10,
  startLine: 1,
  endLine: 1,
  startColumn: 1,
  endColumn: 11,
};
const graph: WorkflowDiagramProps["graph"] = {
  nodes: [
    {
      id: "entry",
      type: "input",
      label: "Run a check",
      sourceRange,
      metadata: {},
      triggerBindings: [
        { kind: "schedule", config: { cron: "*/5 * * * *", timezone: "UTC" } },
      ],
    },
    {
      id: "read",
      type: "durable-boundary",
      label: "Read evidence",
      metadata: {},
      sourceRange,
    },
    {
      id: "check",
      parentId: "read",
      type: "step",
      label: "Read service samples",
      metadata: {},
      sourceRange,
    },
  ],
  edges: [
    {
      id: "entry-to-read",
      source: "entry",
      target: "read",
      type: "sequential",
    },
  ],
};

function OuterSelection() {
  return (
    <output>{useAtomValue(selectedNodeIdAtom) ?? "No editor selection"}</output>
  );
}

describe("WorkflowDiagram", () => {
  it("reserves a second line for a step's opt-in subtitle and keeps the whole step selectable", async () => {
    const select = vi.fn();
    const label = "Compare delivery times across all regions in the last hour";
    const subtitle = "Agent · <private> & regional checks";
    const step = {
      id: "check",
      parentId: "read",
      type: "step",
      sourceRange,
      label,
      metadata: { subtitle },
    } as const;
    const nodes = graph.nodes.map((node) =>
      node.id === step.id ? step : node,
    );
    render(<WorkflowDiagram graph={{ ...graph, nodes }} onSelect={select} />);
    const heading = await screen.findByText(label);
    const node = heading.closest(".react-flow__node");
    expect(node).toHaveStyle({ width: "240px", height: "56px" });
    const detail = screen.getByText(subtitle);
    expect(detail.children).toHaveLength(0);
    fireEvent.mouseOver(detail);
    expect(heading.closest("[title]")).toHaveAttribute(
      "title",
      `${label}\n${subtitle}`,
    );
    fireEvent.click(detail);
    expect(select).toHaveBeenLastCalledWith(step);
    expect(node).toHaveClass("selected");
    expect(detail).toBeInTheDocument();
  });

  it("preserves plain and batch sizes, combining a batch's own details with an optional subtitle", async () => {
    const batch = {
      batchStep: "true",
      "batch:maxItems": "25",
      "batch:maxWaitMs": "300",
    };
    const nodes: WorkflowDiagramProps["graph"]["nodes"] = [
      {
        id: "plain",
        type: "step",
        label: "Read files",
        sourceRange,
        metadata: {},
      },
      {
        id: "empty",
        type: "step",
        label: "Read folders",
        sourceRange,
        metadata: { subtitle: "  " },
      },
      {
        id: "batch",
        type: "step",
        label: "Batch files",
        sourceRange,
        metadata: batch,
      },
      {
        id: "named",
        type: "step",
        label: "Batch folders",
        sourceRange,
        metadata: { ...batch, subtitle: "Code · Indexer" },
      },
    ];
    render(<WorkflowDiagram graph={{ nodes, edges: [] }} />);
    for (const label of ["Read files", "Read folders"]) {
      const heading = await screen.findByText(label);
      expect(heading.closest(".react-flow__node")).toHaveStyle({
        height: "44px",
      });
      expect(heading.closest("[title]")).toBeNull();
    }
    for (const detail of [
      "Batch · 25 items · 300ms",
      "Code · Indexer · Batch · 25 items · 300ms",
    ]) {
      expect(screen.getByText(detail).closest(".react-flow__node")).toHaveStyle(
        { height: "56px" },
      );
    }
  });

  it("renders the host's schedule and selects existing nodes without exposing editor actions or changing the enclosing editor", async () => {
    const select = vi.fn();
    const { container } = render(
      <WorkflowEditorScope>
        <OuterSelection />
        <WorkflowDiagram graph={graph} onSelect={select} />
      </WorkflowEditorScope>,
    );
    expect(await screen.findByText("schedule")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Read evidence"));
    expect(select).toHaveBeenLastCalledWith(graph.nodes[1]);
    expect(screen.getByText("No editor selection")).toBeInTheDocument();
    expect(screen.getByLabelText("Collapse Read evidence")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^(Run|Runs|Start Run|Edit)$/ }),
    ).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    const pane = container.querySelector(".react-flow__pane");
    if (!pane) throw new Error("Missing workflow canvas");
    fireEvent.click(pane);
    expect(select).toHaveBeenLastCalledWith(null);
  });

  it("clears the native highlight from the host and lets the same step reopen without remounting", async () => {
    const select = vi.fn();
    const diagram = createRef<{ clearSelection(): void }>();
    const { container } = render(
      <>
        <button type="button" onClick={() => diagram.current?.clearSelection()}>
          Back to overview
        </button>
        <WorkflowDiagram ref={diagram} graph={graph} onSelect={select} />
      </>,
    );
    const step = await screen.findByText("Read service samples");
    const node = step.closest(".react-flow__node");
    const viewport = container.querySelector(".react-flow__viewport");
    expect(viewport).toBeInTheDocument();
    fireEvent.click(step);
    expect(select).toHaveBeenLastCalledWith(graph.nodes[2]);
    expect(node).toHaveClass("selected");
    fireEvent.click(screen.getByRole("button", { name: "Back to overview" }));
    expect(select).toHaveBeenLastCalledWith(null);
    expect(node).not.toHaveClass("selected");
    expect(container.querySelector(".react-flow__viewport")).toBe(viewport);
    fireEvent.click(step);
    expect(select).toHaveBeenLastCalledWith(graph.nodes[2]);
    expect(node).toHaveClass("selected");
  });

  it("preserves selection through run status updates and clears the indicator when state is omitted", async () => {
    const select = vi.fn();
    const view = (state?: string) => (
      <WorkflowDiagram
        graph={graph}
        onSelect={select}
        executionState={state ? { read: state } : undefined}
      />
    );
    const { rerender } = render(view("running"));
    const boundary = await screen.findByTestId("boundary");
    expect(boundary).toHaveAttribute("data-execution-status", "running");
    fireEvent.click(screen.getByText("Read evidence"));
    rerender(view("completed"));
    expect(boundary).toHaveAttribute("data-execution-status", "completed");
    expect(screen.getByLabelText("Read evidence: completed")).toHaveAttribute(
      "data-status",
      "completed",
    );
    expect(select).toHaveBeenLastCalledWith(graph.nodes[1]);
    rerender(view());
    expect(boundary).not.toHaveAttribute("data-execution-status");
    expect(select).toHaveBeenLastCalledWith(graph.nodes[1]);
  });

  it("drops the previous member's nodes and selection immediately when a graph reuses a parser ID", async () => {
    const select = vi.fn();
    const { rerender } = render(
      <WorkflowDiagram
        graph={graph}
        onSelect={select}
        executionState={{ read: "failed" }}
      />,
    );
    fireEvent.click(await screen.findByText("Read evidence"));
    expect(select).toHaveBeenLastCalledWith(graph.nodes[1]);
    const replacement: WorkflowDiagramProps["graph"] = {
      nodes: [
        {
          id: "read",
          label: "New revision",
          type: "durable-boundary",
          sourceRange,
          metadata: {},
        },
      ],
      edges: [],
    };
    rerender(<WorkflowDiagram graph={replacement} onSelect={select} />);
    expect(select).toHaveBeenLastCalledWith(null);
    expect(screen.queryByText("Read evidence")).toBeNull();
    expect(screen.queryByText("Read service samples")).toBeNull();
    expect(screen.getByTestId("boundary")).not.toHaveAttribute(
      "data-execution-status",
    );
    fireEvent.click(screen.getByText("New revision"));
    expect(select).toHaveBeenLastCalledWith(replacement.nodes[0]);
  });

  it("clears the inspector when a selected child is collapsed and reopens the actual steps on expansion", async () => {
    const select = vi.fn();
    const { container } = render(
      <WorkflowDiagram graph={graph} onSelect={select} />,
    );
    // The canvas keeps a departing copy of the child until the last frame.
    const settled = (collapsed: boolean) =>
      waitFor(
        () => {
          expect(screen.getByTestId("boundary")).toHaveAttribute(
            "data-collapsed",
            String(collapsed),
          );
          expect(
            container.querySelector("[data-graph-transitioning]"),
          ).toHaveAttribute("data-graph-transitioning", "false");
        },
        { timeout: 3000 },
      );
    fireEvent.click(await screen.findByText("Read service samples"));
    expect(select).toHaveBeenLastCalledWith(graph.nodes[2]);
    fireEvent.click(screen.getByLabelText("Collapse Read evidence"));
    expect(select).toHaveBeenLastCalledWith(null);
    await settled(true);
    expect(screen.queryByText("Read service samples")).toBeNull();
    fireEvent.click(screen.getByLabelText("Expand Read evidence"));
    await settled(false);
    expect(await screen.findByText("Read service samples")).toBeInTheDocument();
    expect(select).toHaveBeenLastCalledWith(null);
  });
});
