import { describe, expect, it } from "vitest";
import {
  type BoundaryExecutionDescriptor,
  checkProject,
  parseProject,
  parseWorkflow,
  type WorkflowGraph,
} from "../index.js";

/** ADR 0382: policies held in constants read as if inline. */

const IMPORTS = `import { type BoundaryContext, defineWorkflow } from "@catamorphic/workflow";`;

function boundary(
  graph: WorkflowGraph,
  index = 0,
): BoundaryExecutionDescriptor {
  const step = graph.execution.steps[index];
  if (step?.type !== "boundary") throw new Error("expected a boundary");
  return step;
}

function flowWithRetry(args: { preamble: string; retry: string }): string {
  return `${IMPORTS}
${args.preamble}
export const flow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      retry: ${args.retry},
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`;
}

const RETRY_AS_CONST = `const RETRY = {
  maxAttempts: 4,
  backoff: { initial: "10s", maximum: "2m", multiplier: 3 },
} as const;`;

const RESOLVED_RETRY = {
  maxAttemptsExpression: "4",
  backoff: {
    initialExpression: '"10s"',
    maximumExpression: '"2m"',
    multiplierExpression: "3",
  },
};

describe("policy constants", () => {
  it("reads a retry policy held in an `as const` constant", () => {
    const graph = parseWorkflow(
      flowWithRetry({ preamble: RETRY_AS_CONST, retry: "RETRY" }),
    );

    expect(boundary(graph).retry).toEqual(RESOLVED_RETRY);
    expect(
      graph.nodes.find((node) => node.type === "durable-boundary")?.metadata,
    ).toMatchObject({
      "retry:maxAttempts": "4",
      "retry:backoff.initial": '"10s"',
    });
    expect(graph.canSuspend).toBe(true);
  });

  it("reads a retry policy imported from another project file", () => {
    const parsed = parseProject({
      ".work/workflows/src/policies.ts": `export ${RETRY_AS_CONST}`,
      ".work/workflows/src/flow.ts": flowWithRetry({
        preamble: `import { RETRY } from "./policies.js";`,
        retry: "RETRY",
      }),
    });

    expect(parsed.errors).toEqual([]);
    const graph = parsed.workflows[0]?.graph;
    if (!graph) throw new Error("expected the workflow");
    expect(boundary(graph).retry).toEqual(RESOLVED_RETRY);
  });

  it.each([
    {
      name: "satisfies and nested constants",
      preamble: `const ATTEMPTS = 4;
const BACKOFF = { initial: "10s", maximum: "2m", multiplier: 3 } as const;
const RETRY = { maxAttempts: ATTEMPTS, backoff: BACKOFF } satisfies { maxAttempts: number };`,
      retry: "RETRY",
    },
    {
      name: "property access on a constant",
      preamble: `const POLICIES = { patient: ${RETRY_AS_CONST.slice("const RETRY = ".length, -1)} };`,
      retry: "POLICIES.patient",
    },
    {
      name: "a spread of a constant",
      preamble: `const BASE = { maxAttempts: 2, backoff: { initial: "10s", maximum: "2m", multiplier: 3 } } as const;`,
      retry: "{ ...BASE, maxAttempts: 4 }",
    },
  ])("resolves $name", ({ preamble, retry }) => {
    const graph = parseWorkflow(flowWithRetry({ preamble, retry }));
    expect(boundary(graph).retry).toEqual(RESOLVED_RETRY);
  });

  it("resolves shorthand and spread policy properties on the boundary config", () => {
    const graph = parseWorkflow(`${IMPORTS}
${RETRY_AS_CONST}
const retry = RETRY;
const LIMITED = {
  rateLimits: [{ globalKey: "whatsapp", capacity: 80, refillRatePerSecond: 20 }],
} as const;
export const flow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      retry,
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
    defineBoundary({
      ...LIMITED,
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`);

    expect(boundary(graph, 0).retry).toEqual(RESOLVED_RETRY);
    expect(boundary(graph, 1).rateLimits).toEqual([
      {
        globalKeyExpression: '"whatsapp"',
        capacityExpression: "80",
        refillRatePerSecondExpression: "20",
      },
    ]);
  });

  it("reads rate limits, cancellation and batch failure policies held in constants", () => {
    const graph = parseWorkflow(`${IMPORTS}
const WHATSAPP = { globalKey: "whatsapp", partitionKey: "sender-1", capacity: 80, refillRatePerSecond: 20, cost: 2 } as const;
const CONTROLS = { cancel: true } as const;
const FAIL_FAST = { mode: "fail_fast", maxFailures: 3 } as const;
export const flow = defineWorkflow(({ defineBoundary, defineBatch }) => ({
  controls: CONTROLS,
  steps: [
    defineBoundary({
      rateLimits: [WHATSAPP],
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
    defineBatch({
      failurePolicy: FAIL_FAST,
      source: ({ input }) => input.source,
      process: async ({ item }) => item,
    }),
  ],
}));
`);

    expect(boundary(graph).rateLimits).toEqual([
      {
        globalKeyExpression: '"whatsapp"',
        partitionKeyExpression: '"sender-1"',
        capacityExpression: "80",
        refillRatePerSecondExpression: "20",
        costExpression: "2",
      },
    ]);
    expect(graph.capabilities.cancellation).toBe(true);
    expect(graph.execution.steps[1]).toMatchObject({
      failurePolicy: { mode: "fail_fast", maxFailures: 3 },
    });
  });

  it("reads a physical batch step's policy held in a constant", () => {
    const graph = parseWorkflow(`
const CLASSIFY_BATCH = { maxItems: 10, maxWaitMs: 250 } as const;
export const classify = defineBatchStep({
  batch: CLASSIFY_BATCH,
  run: async ({ items }) => items,
});
export const flow = defineWorkflow(({ defineBatch }) => ({
  steps: [
    defineBatch({
      source: ({ input }) => input.source,
      process: async ({ item }) => classify({ item }),
    }),
  ],
}));
`);

    expect(graph.execution.steps[0]).toMatchObject({
      process: {
        physicalSteps: [
          {
            functionName: "classify",
            policy: { maxItemsExpression: "10", maxWaitMsExpression: "250" },
          },
        ],
      },
    });
  });

  it.each([
    {
      name: "a call",
      preamble: "declare function makeRetry(): { maxAttempts: number };",
      retry: "makeRetry()",
      message:
        "Workflow 'flow' boundary 1 'retry' must be a literal or a const bound to one, so it is known before the workflow runs: 'makeRetry()' is computed",
    },
    {
      name: "a computed property",
      preamble: "const BASE = 2;",
      retry: "{ maxAttempts: BASE * 2 }",
      message:
        "Workflow 'flow' boundary 1 'retry.maxAttempts' must be a literal or a const bound to one, so it is known before the workflow runs: 'BASE * 2' is computed",
    },
    {
      name: "a let binding",
      preamble: "let RETRY = { maxAttempts: 4 };",
      retry: "RETRY",
      message: "'RETRY' is not declared with const",
    },
    {
      name: "a spread that cannot be read",
      preamble: "declare const shared: { maxAttempts: number };",
      retry: "{ ...shared }",
      message: "Workflow 'flow' boundary 1 'retry'",
    },
    {
      name: "a non-integer attempt count",
      preamble: "",
      retry: "{ maxAttempts: 2.5 }",
      message:
        "Workflow 'flow' boundary 1 'retry.maxAttempts' must be a positive integer",
    },
  ])("fails the check when retry is $name", ({ preamble, retry, message }) => {
    const source = flowWithRetry({ preamble, retry });
    expect(() => parseWorkflow(source)).toThrow(message);

    const result = checkProject({ ".work/workflows/src/flow.ts": source });
    expect(result.ok).toBe(false);
    expect(result.findings).toContainEqual({
      level: "error",
      file: ".work/workflows/src/flow.ts",
      message: expect.stringContaining(message),
    });
  });

  it("fails when a boundary config spreads something that may carry a policy", () => {
    expect(() =>
      parseWorkflow(`${IMPORTS}
declare function options(): { retry: { maxAttempts: number } };
export const flow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      ...options(),
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`),
    ).toThrow(
      "Workflow 'flow' boundary 1 'retry' must be a literal or a const bound to one, so it is known before the workflow runs: it may come from the spread '...options()'",
    );
  });

  it("names the called workflow when its policy cannot be read", () => {
    const parsed = parseProject({
      ".work/workflows/src/flow.ts": `${IMPORTS}
declare function attempts(): number;
export const child = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      retry: { maxAttempts: attempts() },
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
export const parent = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, callWorkflow }: BoundaryContext<{ id: string }>) =>
        callWorkflow(child, { input }),
    }),
  ],
}));
`,
    });

    expect(parsed.errors.map((error) => error.message)).toEqual([
      expect.stringContaining(
        "Workflow 'child' boundary 1 'retry.maxAttempts'",
      ),
      expect.stringContaining(
        "Workflow 'child' boundary 1 'retry.maxAttempts'",
      ),
    ]);
  });
});
