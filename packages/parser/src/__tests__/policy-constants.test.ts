import { describe, expect, it } from "vitest";
import {
  type BoundaryExecutionDescriptor,
  checkProject,
  parseProject,
  parseWorkflow,
  prepareWorkflowExecution,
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

describe("policy constants: keys, budgets and workflow config", () => {
  it.each([
    { name: "a string computed key", retry: `{ ["maxAttempts"]: 4 }` },
    {
      name: "a const computed key",
      retry: "{ [ATTEMPTS_KEY]: 4 }",
    },
    {
      name: "a computed key inside a spread",
      retry: "{ ...KEYED }",
    },
  ])("resolves $name", ({ retry }) => {
    const graph = parseWorkflow(
      flowWithRetry({
        preamble: `const ATTEMPTS_KEY = "maxAttempts";
const KEYED = { [ATTEMPTS_KEY]: 4 } as const;`,
        retry,
      }),
    );
    expect(boundary(graph).retry).toEqual({ maxAttemptsExpression: "4" });
  });

  it("resolves a computed policy key on the boundary config", () => {
    const graph = parseWorkflow(`${IMPORTS}
const KEY = "retry";
const BASE = { [KEY]: { maxAttempts: 4 } } as const;
export const flow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      ...BASE,
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`);
    expect(boundary(graph).retry).toEqual({ maxAttemptsExpression: "4" });
  });

  it("fails when a computed key that cannot be read may set a policy", () => {
    expect(() =>
      parseWorkflow(`${IMPORTS}
declare function policyKey(): string;
export const flow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      [policyKey()]: { maxAttempts: 4 },
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`),
    ).toThrow(
      "Workflow 'flow' boundary 1 'retry' must be a literal or a const bound to one, so it is known before the workflow runs: a computed key may set it",
    );
  });

  it("reads constants shared many times over without exponential work", () => {
    const levels = Array.from(
      { length: 40 },
      (_, index) =>
        `const L${index + 1} = { left: L${index}, right: L${index} } as const;`,
    ).join("\n");
    const started = Date.now();
    const graph = parseWorkflow(
      flowWithRetry({
        preamble: `const L0 = { leaf: true } as const;\n${levels}\nconst RETRY = { maxAttempts: 4, shared: L40 } as const;`,
        retry: "RETRY",
      }),
    );
    expect(boundary(graph).retry).toEqual({ maxAttemptsExpression: "4" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it.each([
    {
      name: "a '__proto__' key",
      preamble: "",
      retry: `{ ["__proto__"]: { maxAttempts: 9 }, maxAttempts: 4 }`,
      message: "'__proto__' is not a policy property",
    },
    {
      name: "a destructured const",
      preamble:
        "const POLICIES = { RETRY: { maxAttempts: 4 } };\nconst { RETRY } = POLICIES;",
      retry: "RETRY",
      message:
        "'RETRY' is destructured from another value; declare it as its own const, or import it by name",
    },
  ])("explains $name", ({ preamble, retry, message }) => {
    expect(() => parseWorkflow(flowWithRetry({ preamble, retry }))).toThrow(
      message,
    );
  });

  it("explains a module namespace", () => {
    const parsed = parseProject({
      ".work/workflows/src/policies.ts": `export ${RETRY_AS_CONST}`,
      ".work/workflows/src/flow.ts": flowWithRetry({
        preamble: `import * as policies from "./policies.js";`,
        retry: "policies.RETRY",
      }),
    });
    expect(parsed.errors[0]?.message).toContain(
      "'policies' is a module namespace; import the const by name instead",
    );
  });

  it("names a physical batch step whose policy cannot be read", () => {
    expect(() =>
      parseWorkflow(`
declare function makeBatch(): { maxItems: number; maxWaitMs: number };
export const classify = defineBatchStep({
  batch: makeBatch(),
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
`),
    ).toThrow(
      "Batch step 'classify' 'batch' must be a literal or a const bound to one, so it is known before the workflow runs: 'makeBatch()' is not an object",
    );
  });

  it("reads concurrency held in a constant", () => {
    const graph = parseWorkflow(`${IMPORTS}
const CONCURRENCY = { key: "payload.id", onConflict: "queue" } as const;
export const flow = defineWorkflow(({ defineBoundary }) => ({
  concurrency: CONCURRENCY,
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ payload: { id: string } }>) => input,
    }),
  ],
}));
`);
    expect(graph.concurrency).toEqual({
      key: "payload.id",
      onConflict: "queue",
    });
  });

  it("keeps permissions and connections written in place (ADR 0335)", () => {
    const flow = (config: string) => `${IMPORTS}
const PERMISSIONS = ["sessions:write"] as const;
const CRM = { alias: "crm" } as const;
export const flow = defineWorkflow(({ defineBoundary }) => ({
  ${config}
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`;
    expect(
      parseWorkflow(
        flow(
          `permissions: ["sessions:write"], connections: [{ alias: "crm", principal: "member" }],`,
        ),
      ),
    ).toMatchObject({
      permissions: ["sessions:write"],
      connections: [{ alias: "crm", principal: "member" }],
    });
    expect(() => parseWorkflow(flow("permissions: PERMISSIONS,"))).toThrow(
      "must contain constant JSON values",
    );
    expect(() => parseWorkflow(flow("connections: [CRM],"))).toThrow(
      "Workflow connection metadata must contain constant JSON values",
    );
    expect(() =>
      parseWorkflow(flow("...{ permissions: PERMISSIONS },")),
    ).toThrow(
      "Workflow 'flow' 'permissions' must be written in its config, not spread into it",
    );
    expect(() =>
      parseWorkflow(flow(`...{ connections: [{ alias: "crm" }] },`)),
    ).toThrow(
      "Workflow 'flow' 'connections' must be written in its config, not spread into it",
    );
  });

  it.each([
    {
      name: "through spreads",
      preamble: "const A = { ...B, maxAttempts: 4 };\nconst B = { ...A };",
      retry: "A",
    },
    {
      name: "through a property",
      preamble: "const A = { maxAttempts: 4, again: A };",
      retry: "A",
    },
  ])(
    "fails on a constant that refers to itself $name",
    ({ preamble, retry }) => {
      expect(() => parseWorkflow(flowWithRetry({ preamble, retry }))).toThrow(
        "refers to itself",
      );
    },
  );

  it("fails on constants that refer to each other across modules", () => {
    const parsed = parseProject({
      ".work/workflows/src/a.ts": `import { B } from "./b.js";\nexport const A = { ...B, maxAttempts: 4 };`,
      ".work/workflows/src/b.ts": `import { A } from "./a.js";\nexport const B = { ...A };`,
      ".work/workflows/src/flow.ts": flowWithRetry({
        preamble: `import { A } from "./a.js";`,
        retry: "A",
      }),
    });
    expect(parsed.errors.map((error) => error.message)).toEqual([
      expect.stringContaining("refers to itself"),
    ]);
  });

  it("fails on a boundary config whose spreads refer to each other", () => {
    expect(() =>
      parseWorkflow(`${IMPORTS}
const A = { ...B };
const B = { ...A };
export const flow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      ...A,
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`),
    ).toThrow("refers to itself");
  });

  it("leaves a workflow that does not parse out of the app contract, keeping the rest", () => {
    const files = {
      ".work/workflows/src/flows.ts": `${IMPORTS}
declare function attempts(): number;
export const broken = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      retry: { maxAttempts: attempts() },
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
export const healthy = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`,
      ".work/workflows/src/app-api.ts": `import { broken, healthy } from "./flows.js";
export const appApi = { broken, healthy };
`,
    };
    const parsed = parseProject(files);

    expect(parsed.appApi?.entries.map((entry) => entry.exposedName)).toEqual([
      "healthy",
    ]);
    expect(parsed.errors).toEqual([
      expect.objectContaining({ workflowName: "broken" }),
      {
        file: ".work/workflows/src/app-api.ts",
        message:
          "app-api.ts entry 'broken' names workflow 'broken', which does not parse.",
        workflowName: "broken",
      },
    ]);
    expect(
      prepareWorkflowExecution({ files, workflowName: "healthy" })?.graph.name,
    ).toBe("healthy");
  });

  it.each([
    {
      name: "triggers",
      config: `...TRIGGERS,`,
      preamble: `const TRIGGERS = { triggers: [] } as const;`,
      batch: false,
    },
    {
      name: "documents",
      config: `...DOCUMENTS,`,
      preamble: `const DOCUMENTS = { documents: [{ path: "store/notes", access: "read" }] } as const;`,
      batch: false,
    },
    {
      name: "sink",
      config: "",
      preamble: `const SINKS = { sink: { writeBatch: async () => ({}) } };`,
      batch: true,
    },
  ])(
    "refuses $name spread into a config",
    ({ name, config, preamble, batch }) => {
      const source = batch
        ? `${IMPORTS}
${preamble}
export const flow = defineWorkflow(({ defineBatch }) => ({
  steps: [
    defineBatch({
      ...SINKS,
      source: ({ input }) => input.source,
      process: async ({ item }) => item,
    }),
  ],
}));
`
        : `${IMPORTS}
${preamble}
export const flow = defineWorkflow(({ defineBoundary }) => ({
  ${config}
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ id: string }>) => input,
    }),
  ],
}));
`;
      expect(() => parseWorkflow(source)).toThrow(
        `'${name}' must be written in its config, not spread into it`,
      );
    },
  );
});
