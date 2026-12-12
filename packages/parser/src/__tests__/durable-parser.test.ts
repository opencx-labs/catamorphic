import { describe, expect, it } from "vitest";
import { layoutGraph, parseProject, parseWorkflow } from "../index.js";

const DURABLE_SOURCE = `
interface OrderInput {
  orderId: string;
  requestedBy?: string;
}

interface PreparedOrder {
  orderId: string;
  requestId: string;
}

/**
 * @displayname Approve Order
 * @description Request approval before finishing an order
 * @param orderId - @displayname Order ID | @description Order to approve
 */
export const approveOrder = defineWorkflow(({ defineBoundary }) => ({
  controls: { cancel: true },
  steps: [
    /**
     * @displayname Request Approval
     * @description Create and wait for approval
     * @icon badge-check
     * @param orderId - @displayname Order ID | @description Order to approve
     * @param requestedBy - @displayname Requested By | @description Requesting user
     */
    defineBoundary({
      retry: {
        maxAttempts: 3,
        backoff: { initial: "1s", maximum: "30s", multiplier: 2 },
      },
      run: async ({ input, pause }: BoundaryContext<OrderInput>) => {
        const prepared = await prepareOrder({ orderId: input.orderId });
        return pause<{ approved: boolean }, PreparedOrder>({
          timeout: "24h",
          state: prepared,
        });
      },
    }),
    defineBoundary({
      run: ({ input, callWorkflow }: BoundaryContext<{
        reason: "resumed";
        value: { approved: boolean };
        state: PreparedOrder;
      }>) => callWorkflow(finishOrder, { input: input.state }),
    }),
  ],
}));

/** @displayname Finish Order */
export const finishOrder = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input }: BoundaryContext<PreparedOrder>) => ({
        orderId: input.orderId,
        completed: true,
      }),
    }),
  ],
}));

/** @displayname Prepare Order @icon shield */
async function prepareOrder({ orderId }: { orderId: string }) {
  "use step";
  return { orderId, requestId: "request-1" };
}
`;

describe("durable workflow parsing", () => {
  it("discovers exported defined workflows", () => {
    const result = parseProject({ "src/approve-order.ts": DURABLE_SOURCE });

    expect(result.errors).toEqual([]);
    expect(result.workflows).toHaveLength(2);
    expect(
      result.workflows.find(
        (workflow) => workflow.functionName === "approveOrder",
      ),
    ).toMatchObject({
      functionName: "approveOrder",
      capabilities: {
        batchProcessing: false,
        cancellation: true,
      },
      graph: {
        displayName: "Approve Order",
        description: "Request approval before finishing an order",
        controls: { cancel: true },
      },
    });
  });

  it("renders boundaries, ordinary steps, pause, and child workflow calls", () => {
    const graph = parseWorkflow(DURABLE_SOURCE);
    const trigger = graph.nodes.find((node) => node.type === "input");
    const boundaries = graph.nodes.filter(
      (node) => node.type === "durable-boundary" && !node.parentId,
    );
    const step = graph.nodes.find(
      (node) => node.functionName === "prepareOrder",
    );
    const pause = graph.nodes.find((node) => node.type === "pause");
    const call = graph.nodes.find((node) => node.type === "call-workflow");
    const childBoundary = graph.nodes.find(
      (node) => node.type === "durable-boundary" && node.parentId === call?.id,
    );

    expect(graph.capabilities).toEqual({
      batchProcessing: false,
      cancellation: true,
    });
    expect(graph.input.parameters).toMatchObject([
      {
        name: "orderId",
        type: "string",
        optional: false,
        displayName: "Order ID",
      },
      { name: "requestedBy", type: "string | undefined", optional: true },
    ]);
    expect(boundaries).toHaveLength(2);
    expect(boundaries.map((boundary) => boundary.label)).toEqual([
      "Request Approval",
      "",
    ]);
    expect(boundaries[0]).toMatchObject({
      description: "Create and wait for approval",
      metadata: { icon: "badge-check" },
      parameters: [
        {
          name: "orderId",
          displayName: "Order ID",
          description: "Order to approve",
        },
        {
          name: "requestedBy",
          displayName: "Requested By",
          description: "Requesting user",
        },
      ],
    });
    expect(boundaries[0]?.metadata).toMatchObject({
      "retry:maxAttempts": "3",
      "retry:backoff.initial": '"1s"',
      "retry:backoff.maximum": '"30s"',
      "retry:backoff.multiplier": "2",
    });
    expect(step).toMatchObject({
      type: "step",
      label: "Prepare Order",
      parentId: boundaries[0]?.id,
    });
    expect(pause).toMatchObject({
      label: "Pause with timeout",
      duration: '"24h"',
      stateExpression: "prepared",
      parentId: boundaries[0]?.id,
    });
    expect(call).toMatchObject({
      label: "Call Finish Order",
      workflowName: "finishOrder",
      workflowInputExpression: "input.state",
      parentId: boundaries[1]?.id,
    });
    expect(childBoundary).toBeDefined();
    expect(
      graph.nodes.find(
        (node) =>
          node.functionName === undefined &&
          node.type === "durable-boundary" &&
          node.parentId === call?.id,
      ),
    ).toBeDefined();

    expect(graph.nodes.some((node) => node.type === "return")).toBe(false);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: trigger?.id,
          target: boundaries[0]?.id,
        }),
        expect.objectContaining({
          source: boundaries[0]?.id,
          target: boundaries[1]?.id,
        }),
        expect.objectContaining({ source: step?.id, target: pause?.id }),
      ]),
    );
    expect(graph.edges.some((edge) => edge.source === pause?.id)).toBe(false);
  });

  it("lowers conditional transition returns into branches", () => {
    const graph = parseWorkflow(`
export const decide = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, pause, callWorkflow }: BoundaryContext<{
        approved: boolean;
      }>) => input.approved
        ? callWorkflow(approvedFlow, { input })
        : pause({ timeout: "1h" }),
    }),
  ],
}));
`);

    expect(graph.nodes.filter((node) => node.type === "branch")).toHaveLength(
      2,
    );
    expect(graph.nodes.some((node) => node.type === "pause")).toBe(true);
    expect(graph.nodes.some((node) => node.type === "call-workflow")).toBe(
      true,
    );
  });

  it("resolves exported defined child workflow metadata and execution", () => {
    const result = parseProject({
      "src/parent.ts": `
export const parent = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, callWorkflow }) => callWorkflow(child, { input }),
    }),
  ],
}));
`,
      "src/child.ts": `
/** @displayname Defined Child */
export const child = defineWorkflow(({ defineBoundary, defineBatch }) => ({
  steps: [
    defineBoundary({ run: async ({ input }) => prepare({ input }) }),
    defineBatch({
      failurePolicy: { mode: "fail_fast", maxFailures: 4 },
      source: ({ input }) => input.source,
      process: async ({ item }) => processItem({ item }),
    }),
  ],
}));
`,
    });
    expect(result.errors).toEqual([]);
    const parent = result.workflows.find(
      (workflow) => workflow.functionName === "parent",
    )?.graph;
    const call = parent?.nodes.find((node) => node.type === "call-workflow");

    expect(call).toMatchObject({
      label: "Call Defined Child",
      metadata: {
        childModulePath: "src/child.ts",
        childExportName: "child",
      },
      workflowTarget: {
        exportTarget: { modulePath: "src/child.ts", exportName: "child" },
        capabilities: {
          batchProcessing: true,
          cancellation: false,
        },
        execution: {
          exportTarget: { modulePath: "src/child.ts", exportName: "child" },
          steps: [
            expect.objectContaining({ type: "boundary", topLevelIndex: 0 }),
            expect.objectContaining({
              type: "batch",
              topLevelIndex: 1,
              failurePolicy: { mode: "fail_fast", maxFailures: 4 },
            }),
          ],
        },
      },
    });
    expect(call).not.toHaveProperty("kind");
  });

  it("does not resolve non-exported child workflows", () => {
    const result = parseProject({
      "src/parent.ts": `
export const parent = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, callWorkflow }) => callWorkflow(privateChild, { input }),
    }),
  ],
}));
`,
      "src/private-child.ts": `
const privateChild = defineWorkflow(({ defineBoundary }) => ({
  steps: [defineBoundary({ run: ({ input }) => input })],
}));
export {};
`,
    });
    const call = result.workflows[0]?.graph.nodes.find(
      (node) => node.type === "call-workflow",
    );

    expect(result.errors).toEqual([]);
    expect(call?.workflowTarget).toBeUndefined();
    expect(call?.metadata.childModulePath).toBeUndefined();
  });

  it("lays out nameless boundaries as vertical containers", () => {
    const graph = parseWorkflow(DURABLE_SOURCE);
    const layout = layoutGraph({ nodes: graph.nodes, edges: graph.edges });
    const boundaries = layout.nodes.filter(
      (node) => node.type === "durable-boundary" && !node.parentId,
    );
    const pause = layout.nodes.find((node) => node.type === "pause");

    expect(boundaries).toHaveLength(2);
    expect(boundaries[0]?.height).toBeGreaterThan(100);
    expect(boundaries[1]?.position.y).toBeGreaterThan(
      boundaries[0]?.position.y ?? 0,
    );
    expect(pause?.position.y).toBeGreaterThan(0);
  });

  it("lays out collapsed scopes as compact cards", () => {
    const graph = parseWorkflow(DURABLE_SOURCE);
    const call = graph.nodes.find((node) => node.type === "call-workflow");
    if (!call) throw new Error("Expected child workflow call");
    const collapsedNodes = graph.nodes
      .filter((node) => node.id === call.id || node.parentId !== call.id)
      .map((node) =>
        node.id === call.id
          ? { ...node, metadata: { ...node.metadata, collapsed: "true" } }
          : node,
      );
    const layout = layoutGraph({ nodes: collapsedNodes, edges: graph.edges });
    const collapsed = layout.nodes.find((node) => node.id === call.id);

    expect(collapsed).toMatchObject({ width: 240, height: 52 });
  });

  it("extracts boundary rate limits into the execution descriptor", () => {
    const graph = parseWorkflow(`
export const sendCampaign = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      rateLimits: [
        { globalKey: "whatsapp", partitionKey: "sender-1", capacity: 80, refillRatePerSecond: 20, cost: 2 },
      ],
      run: async ({ input }: BoundaryContext<{ to: string }>) => sendMessage({ to: input.to }),
    }),
  ],
}));
`);

    const step = graph.execution.steps[0];
    expect(step?.type).toBe("boundary");
    expect(step?.type === "boundary" && step.rateLimits).toEqual([
      {
        globalKeyExpression: '"whatsapp"',
        partitionKeyExpression: '"sender-1"',
        capacityExpression: "80",
        refillRatePerSecondExpression: "20",
        costExpression: "2",
      },
    ]);
  });

  it("renders a named signal pause as an addressable wait", () => {
    const graph = parseWorkflow(`
export const nurture = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: async ({ pause }: BoundaryContext<{ contactId: string }>) =>
        pause<{ clicked: boolean }>({ timeout: "72h", signal: "reply" }),
    }),
  ],
}));
`);

    const pause = graph.nodes.find((node) => node.type === "pause");
    expect(pause?.label).toBe("Wait for 'reply'");
    expect(pause?.metadata.signal).toBe("reply");
  });

  it("rejects rate limits that cannot be read statically", () => {
    expect(() =>
      parseWorkflow(`
export const flow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      rateLimits: sharedLimits,
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`),
    ).toThrow(
      "Workflow 'flow' boundary 1 'rateLimits' must be a literal or a const bound to one",
    );
  });

  it.each([
    {
      source: "export const flow = defineWorkflow(builder);",
      message: "inline builder function",
    },
    {
      source: `export const flow = defineWorkflow(({ defineBoundary }) => ({ steps }));`,
      message: "'steps' as an inline array",
    },
    {
      source: `export const flow = defineWorkflow(({ defineBoundary }) => ({ steps: [boundary] }));`,
      message: "direct defineBoundary or defineBatch call",
    },
  ])("reports malformed durable definitions", ({ source, message }) => {
    const result = parseProject({ "src/invalid.ts": source });

    expect(result.workflows).toEqual([]);
    expect(result.errors[0]?.message).toContain(message);
    expect(() => parseWorkflow(source)).toThrow(message);
  });
});

it("projects step descriptions and identifies the first boundary input correctly", () => {
  const graph = parseWorkflow(
    DURABLE_SOURCE.replace(
      "/** @displayname Prepare Order @icon shield */",
      "/** @displayname Prepare Order\n * @description Validate the order before asking for approval\n */",
    ),
  );
  const step = graph.nodes.find((node) => node.functionName === "prepareOrder");
  expect(step?.description).toBe(
    "Validate the order before asking for approval",
  );
  const input = graph.nodes.find((node) => node.type === "input");
  expect(step?.arguments?.[0]?.source).toMatchObject({
    stepNodeId: input?.id,
    stepLabel: "Starting information",
  });
});

describe("host call labels", () => {
  it("names chat and connection calls in words, never code", () => {
    const graph = parseWorkflow(`
export const triage = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, connections }: BoundaryContext<{ q: string }>) =>
        connections.gmail.searchThreads({ query: input.q }),
    }),
    defineBoundary({
      run: ({ input, host }: BoundaryContext<{ id: string }>) =>
        host["catamorphic.sessions"].deliver({ key: input.id, content: "Triage" }),
    }),
  ],
}));
`);
    const labels = graph.nodes
      .filter((node) => node.type === "step")
      .map((node) => node.label);
    expect(labels).toEqual(["Gmail: search threads", "Message a chat"]);
  });

  it("reads a result's check: the event it binds and the refusal it calls (ADR 0359)", () => {
    const graph = parseWorkflow(`
import { type BoundaryContext, defineWorkflow, trigger } from "@catamorphic/workflow";

export const checkVotes = defineWorkflow(({ defineBoundary }) => ({
  triggers: [
    trigger("session.result-check", {
      names: ["vote"],
      where: { payload: { session: { key: { $prefix: "pr-" } } } },
    }),
  ],
  steps: [
    defineBoundary({
      run: ({ input, host }: BoundaryContext<{ payload: { detail: { commit: string | null } } }>) =>
        host["catamorphic.sessions"].refuseResult({
          reason: "A vote names " + input.payload.detail.commit,
        }),
    }),
  ],
}));
`);
    expect(graph.triggers).toEqual([
      expect.objectContaining({
        kind: "session.result-check",
        config: { names: ["vote"] },
        where: { payload: { session: { key: { $prefix: "pr-" } } } },
      }),
    ]);
    expect(
      graph.nodes
        .filter((node) => node.type === "step")
        .map((node) => node.label),
    ).toEqual(["Refuse a result"]);
  });

  it("names calls that carry state the same way (ADR 0260)", () => {
    const graph = parseWorkflow(`
export const triage = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, connections }: BoundaryContext<{ q: string }>) =>
        connections.gmail.searchThreads({ query: input.q }, { state: input }),
    }),
    defineBoundary({
      run: ({ input, host }: BoundaryContext<Carried<unknown, { q: string }>>) =>
        host["catamorphic.sessions"].deliver({ key: input.state.q, content: "Triage" }, { state: input.state }),
    }),
  ],
}));
`);
    const labels = graph.nodes
      .filter((node) => node.type === "step")
      .map((node) => node.label);
    expect(labels).toEqual(["Gmail: search threads", "Message a chat"]);
  });
});

describe("descriptions", () => {
  it("reads wrapped JSDoc as prose and keeps paragraphs", () => {
    const graph = parseWorkflow(`
/**
 * Triage an inbound request in a chat the whole
 * project can see.
 *
 * The form posts to the support webhook.
 * @displayname Triage
 */
export const triage = defineWorkflow(({ defineBoundary }) => ({
  steps: [defineBoundary({ run: ({ input }: BoundaryContext<{ a: string }>) => input })],
}));
`);
    expect(graph.description).toBe(
      "Triage an inbound request in a chat the whole project can see.\n\nThe form posts to the support webhook.",
    );
  });
});

describe("declared permissions (ADR 0158)", () => {
  const withPermissions = (value: string) => `
export const review = defineWorkflow(({ defineBoundary }) => ({
  permissions: ${value},
  steps: [defineBoundary({ run: () => ({}) })],
}));
`;

  it("reads a constant list, sorted and unique", () => {
    expect(
      parseWorkflow(
        withPermissions('["sessions:write", "runs:read", "sessions:write"]'),
      ).permissions,
    ).toEqual(["runs:read", "sessions:write"]);
    expect(parseWorkflow(withPermissions("[]")).permissions).toEqual([]);
  });

  it("declares nothing when the property is absent", () => {
    expect(
      parseWorkflow(`
export const plain = defineWorkflow(({ defineBoundary }) => ({
  steps: [defineBoundary({ run: () => ({}) })],
}));
`).permissions,
    ).toEqual([]);
  });

  it("rejects wildcards, bad names and computed lists", () => {
    expect(() => parseWorkflow(withPermissions('["sessions:*"]'))).toThrow(
      "must name one permission",
    );
    expect(() => parseWorkflow(withPermissions('["*"]'))).toThrow(
      "must name one permission",
    );
    expect(() => parseWorkflow(withPermissions('["sessions"]'))).toThrow(
      "must name one permission",
    );
    expect(() => parseWorkflow(withPermissions("PERMS"))).toThrow();
  });
});

describe("declared documents (ADR 0335)", () => {
  const withDocuments = (value: string, before = "") => `
${before}
export const poll = defineWorkflow(({ defineBoundary }) => ({
  documents: ${value},
  steps: [defineBoundary({ run: () => ({}) })],
}));
`;
  const documentsOf = (value: string, before?: string) =>
    parseWorkflow(withDocuments(value, before)).documents;

  it("reads folders and documents written in place, sorted, write winning", () => {
    expect(
      documentsOf(`[
    { path: "store/polling/", access: "write" },
    { path: "store/config.json", access: "read" },
    { path: "store/polling/", access: "read" },
    { "path": 'store/b.json', "access": \`read\` },
  ]`),
    ).toEqual([
      { path: "store/b.json", access: "read" },
      { path: "store/config.json", access: "read" },
      { path: "store/polling/", access: "write" },
    ]);
    expect(documentsOf("[]")).toEqual([]);
    expect(documentsOf('[{ path: "store/", access: "read" }]')).toEqual([
      { path: "store/", access: "read" },
    ]);
  });

  it("declares nothing when the property is absent", () => {
    expect(
      parseWorkflow(`
export const plain = defineWorkflow(({ defineBoundary }) => ({
  steps: [defineBoundary({ run: () => ({}) })],
}));
`).documents,
    ).toEqual([]);
  });

  it("refuses paths outside the store and paths that are not plain", () => {
    const refused = (path: string, message: string) =>
      expect(() =>
        documentsOf(`[{ path: ${JSON.stringify(path)}, access: "read" }]`),
      ).toThrow(`Workflow document '${path}' ${message}`);
    refused(
      "docs/handbook.md",
      "must be in the project store: start it with store/",
    );
    refused(".work/project.json", "must be in the project store");
    refused("storefront/a.json", "must be in the project store");
    refused("/store/a.json", "must be relative");
    refused("store/../secrets.json", "may not contain '..'");
    refused("store/a/./b.json", "may not contain '.'");
    refused("store//a.json", "has an empty folder name (//)");
    refused("store/a//", "has an empty folder name (//)");
    refused("store/a\\b.json", "must use / between folders");
    refused(
      "store/a/**",
      "must name a document or a folder, not a pattern: end a folder with /",
    );
    refused("store/*.json", "must name a document or a folder, not a pattern");
    refused(" store/a.json", "has spaces at its start or end");
    refused("store", "names the store itself: write store/ for all of it");
    refused("", "is empty");
    // The store names a path in one Unicode form (NFC), never two.
    refused(
      "store/cafe\u0301/",
      "must be written in Unicode NFC form, as the store names it",
    );
  });

  it("refuses an access other than read or write", () => {
    expect(() =>
      documentsOf('[{ path: "store/a.json", access: "delete" }]'),
    ).toThrow(
      `Workflow document 'store/a.json' needs access: "read" or "write"`,
    );
    expect(() => documentsOf('[{ path: "store/a.json" }]')).toThrow(
      `Workflow document 'store/a.json' needs access: "read" or "write"`,
    );
    expect(() => documentsOf('[{ access: "read" }]')).toThrow(
      "Workflow document entries need a path",
    );
    expect(() =>
      documentsOf('[{ path: "store/a.json", access: "read", why: "x" }]'),
    ).toThrow("Workflow document entries take only path and access, not why");
  });

  it("refuses computed lists, entries and paths: the source is what is consented to", () => {
    const computed = "the paths turned on are the paths in the source";
    expect(() =>
      documentsOf(
        "DOCUMENTS",
        'const DOCUMENTS = [{ path: "store/a/", access: "read" }];',
      ),
    ).toThrow("Workflow 'documents' must be an array written in place");
    expect(() =>
      documentsOf(
        "[ENTRY]",
        'const ENTRY = { path: "store/a/", access: "read" };',
      ),
    ).toThrow("Workflow 'documents' entries must be written in place");
    expect(() =>
      documentsOf(
        '[{ path: FOLDER, access: "read" }]',
        'const FOLDER = "store/a/";',
      ),
    ).toThrow(computed);
    expect(() =>
      documentsOf(
        `[{ path: \`store/\${REPO}/\`, access: "read" }]`,
        'const REPO = "web";',
      ),
    ).toThrow(computed);
    expect(() =>
      documentsOf('[{ path: "store/" + "a/", access: "read" }]'),
    ).toThrow(computed);
    expect(() =>
      documentsOf('[{ path, access: "read" }]', 'const path = "store/a/";'),
    ).toThrow(computed);
    expect(() =>
      documentsOf('[...[{ path: "store/a/", access: "read" }]]'),
    ).toThrow("entries must be written in place");
  });
});

describe("declared concurrency (ADR 0325)", () => {
  const withConcurrency = (value: string) => `
export const publish = defineWorkflow(({ defineBoundary }) => ({
  concurrency: ${value},
  steps: [defineBoundary({ run: () => ({}) })],
}));
`;

  it("records the key path and policy", () => {
    expect(
      parseWorkflow(
        withConcurrency('{ key: "payload.session.key", onConflict: "queue" }'),
      ).concurrency,
    ).toEqual({ key: "payload.session.key", onConflict: "queue" });
    expect(
      parseWorkflow(withConcurrency('{ key: "id", onConflict: "restart" }'))
        .concurrency,
    ).toEqual({ key: "id", onConflict: "restart" });
  });

  it("declares nothing when the property is absent", () => {
    expect(
      parseWorkflow(`
export const plain = defineWorkflow(({ defineBoundary }) => ({
  steps: [defineBoundary({ run: () => ({}) })],
}));
`).concurrency,
    ).toBeUndefined();
  });

  it("rejects computed values, unknown policies and paths", () => {
    expect(() => parseWorkflow(withConcurrency("CONCURRENCY"))).toThrow();
    expect(() =>
      parseWorkflow(withConcurrency('{ key: "id", onConflict: "wait" }')),
    ).toThrow("must be queue, ignore, restart or error");
    expect(() =>
      parseWorkflow(withConcurrency('{ key: "a..b", onConflict: "queue" }')),
    ).toThrow("must be a dot path");
    expect(() =>
      parseWorkflow(withConcurrency('{ key: KEY, onConflict: "queue" }')),
    ).toThrow();
    expect(() =>
      parseWorkflow(
        withConcurrency('{ key: "id", onConflict: "queue", limit: "2" }'),
      ),
    ).toThrow("takes only key, onConflict and coalesce");
  });

  it("records what makes queued runs alike, which join (ADR 0337)", () => {
    expect(
      parseWorkflow(
        withConcurrency(
          '{ key: "payload.session.key", onConflict: "queue", coalesce: ["kind", "payload.detail.turnId"] }',
        ),
      ).concurrency,
    ).toEqual({
      key: "payload.session.key",
      onConflict: "queue",
      coalesce: ["kind", "payload.detail.turnId"],
    });
    for (const value of [
      '{ key: "id", onConflict: "ignore", coalesce: ["kind"] }',
      '{ key: "id", onConflict: "queue", coalesce: [] }',
      '{ key: "id", onConflict: "queue", coalesce: "kind" }',
      '{ key: "id", onConflict: "queue", coalesce: ["a..b"] }',
      '{ key: "id", onConflict: "queue", coalesce: ["a", "b", "c", "d", "e"] }',
    ])
      expect(() => parseWorkflow(withConcurrency(value)), value).toThrow(
        "'coalesce' takes one to four dot paths",
      );
  });
});

describe("conditional boundary bodies", () => {
  const nodesOf = (source: string) => {
    const graph = parseWorkflow(source);
    const block = graph.nodes.find((node) => node.type === "if-block");
    const branches = graph.nodes.filter((node) => node.parentId === block?.id);
    return {
      branches,
      inside: (branchId: string | undefined) =>
        graph.nodes.filter((node) => node.parentId === branchId),
    };
  };

  it("draws a host call in its arm and no box for a value-only else", () => {
    const { branches, inside } = nodesOf(`
export const nudge = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, host }: BoundaryContext<{ sessionId?: string }>) =>
        input.sessionId
          ? host["catamorphic.sessions"].deliver({ sessionId: input.sessionId, content: "Hi" })
          : { skipped: true },
    }),
  ],
}));
`);
    expect(branches.map((branch) => branch.label)).toEqual(["input.sessionId"]);
    expect(inside(branches[0]?.id).map((node) => node.label)).toEqual([
      "Message a chat",
    ]);
  });

  it("draws step calls in both arms", () => {
    const { branches, inside } = nodesOf(`
/** @displayname Notify */
async function notify({ to }: { to: string }) { "use step"; return to; }
/** @displayname Archive */
async function archive({ id }: { id: string }) { "use step"; return id; }

export const route = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input }: BoundaryContext<{ urgent: boolean; id: string }>) =>
        input.urgent ? notify({ to: input.id }) : archive({ id: input.id }),
    }),
  ],
}));
`);
    expect(branches.map((branch) => branch.label)).toEqual([
      "input.urgent",
      "Otherwise",
    ]);
    expect(inside(branches[0]?.id).map((node) => node.label)).toEqual([
      "Notify",
    ]);
    expect(inside(branches[1]?.id).map((node) => node.label)).toEqual([
      "Archive",
    ]);
  });
});

describe("transitions read from the boundary context", () => {
  it("draws context.pause and context.callWorkflow like their destructured forms", () => {
    const graph = parseWorkflow(`
export const approve = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: (context: BoundaryContext<{ id: string }>) =>
        context.pause({ signal: "approval", timeout: "1 day" }),
    }),
    defineBoundary({
      run: (context: BoundaryContext<{ approved: boolean }>) =>
        context.callWorkflow(finish, { input: context.input }),
    }),
  ],
}));

export const finish = defineWorkflow(({ defineBoundary }) => ({
  steps: [defineBoundary({ run: () => ({ done: true }) })],
}));
`);
    expect(graph.nodes.find((node) => node.type === "pause")?.label).toBe(
      "Wait for 'approval'",
    );
    expect(graph.nodes.some((node) => node.type === "call-workflow")).toBe(
      true,
    );
    // A pause on some other object is an ordinary call, never a transition.
    expect(graph.nodes.some((node) => node.label === "context.pause")).toBe(
      false,
    );
  });
});
