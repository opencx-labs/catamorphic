import {
  type BatchFailurePolicy,
  type BatchOutput,
  type BoundaryContext,
  type Carried,
  defineBatchStep,
  defineWorkflow,
  type SessionChangedPaths,
  type SessionState,
  type WorkflowDefinition,
} from "../src/index.js";

type OrderInput = { orderId: string };
type PreparedOrder = { orderId: string; requestId: string };
type Approval = { approved: boolean };
type ApprovalState = { orderId: string; requestId: string };
type CompletedOrder = { orderId: string; completed: true };

const failurePolicy: BatchFailurePolicy = {
  mode: "continue",
  maxFailures: 10,
};
void failurePolicy;

interface InterfaceBatchInput {
  accountId: string;
}

defineWorkflow(({ defineBatch }) => ({
  steps: [
    defineBatch({
      source: async ({ input }: { input: InterfaceBatchInput }) => ({
        config: { accountId: input.accountId },
        source: {
          consistency: "snapshot" as const,
          initialize: async () => ({ snapshot: { at: "now" } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => item,
    }),
  ],
}));

defineWorkflow(({ defineBatch }) => ({
  steps: [
    defineBatch({
      failurePolicy: {
        mode: "fail_fast",
        // @ts-expect-error Batch failure policies reject unknown fields.
        reason: "invalid",
      },
      source: async ({ input }: { input: OrderInput }) => ({
        config: input,
        source: {
          consistency: "snapshot" as const,
          initialize: async () => ({ snapshot: { at: "now" } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => item,
    }),
  ],
}));

const childWorkflow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<PreparedOrder>) => ({
        orderId: input.orderId,
        completed: true as const,
      }),
    }),
  ],
}));

const validWorkflow = defineWorkflow(({ defineBoundary }) => ({
  controls: { cancel: true },
  steps: [
    defineBoundary({
      retry: { maxAttempts: 3 },
      run: async ({ input }: BoundaryContext<OrderInput>) => ({
        orderId: input.orderId,
        requestId: `request-${input.orderId}`,
      }),
    }),
    defineBoundary({
      run: ({ input, pause }: BoundaryContext<PreparedOrder>) =>
        pause<Approval, ApprovalState>({
          timeout: "24h",
          state: input,
        }),
    }),
    defineBoundary({
      run: ({
        input,
        callWorkflow,
      }: BoundaryContext<
        | {
            reason: "resumed";
            value: Approval;
            state: ApprovalState;
          }
        | { reason: "timed_out"; state: ApprovalState }
      >) =>
        callWorkflow(childWorkflow, {
          input: {
            orderId: input.state.orderId,
            requestId: input.state.requestId,
          },
        }),
    }),
  ],
}));

const validAssignment: WorkflowDefinition<OrderInput, CompletedOrder> =
  validWorkflow;
void validAssignment;

const doubleItems = defineBatchStep({
  batch: { maxItems: 10, maxWaitMs: 100 },
  run: async ({
    items,
  }: {
    items: readonly { key: string; value: number }[];
  }) =>
    items.map(({ key, value }) => ({
      key,
      status: "succeeded" as const,
      result: value * 2,
    })),
});

const mixedWorkflow = defineWorkflow(({ defineBatch, defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input }: BoundaryContext<{ accountId: string }>) => ({
        accountId: input.accountId,
        pageSize: 50,
      }),
    }),
    defineBatch({
      failurePolicy: { mode: "fail_fast" },
      source: async ({
        input,
      }: {
        input: { accountId: string; pageSize: number };
      }) => ({
        config: { accountId: input.accountId },
        source: {
          consistency: "snapshot" as const,
          initialize: async () => ({ snapshot: { highWaterMark: 10 } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => doubleItems(item),
      sink: {
        initialize: async () => ({ written: 0 }),
        writeBatch: async ({ records }) => ({
          state: { written: records.length },
          acknowledgedKeys: records.map(({ key }) => key),
        }),
        finalize: async ({ state }) => ({
          url: `https://example.test/${state?.written ?? 0}.json`,
        }),
      },
    }),
    defineBoundary({
      run: ({ input }: BoundaryContext<BatchOutput<{ url: string }>>) => ({
        artifactUrl: input.artifact.url,
        total: input.summary.total,
      }),
    }),
  ],
}));

const mixedAssignment: WorkflowDefinition<
  { accountId: string },
  { artifactUrl: string; total: number }
> = mixedWorkflow;
void mixedAssignment;

const noSinkWorkflow = defineWorkflow(({ defineBatch, defineBoundary }) => ({
  steps: [
    defineBatch({
      source: async ({ input }: { input: { accountId: string } }) => ({
        config: input,
        source: {
          consistency: "bounded" as const,
          initialize: async () => ({ snapshot: { highWaterMark: 10 } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => ({ doubled: item * 2 }),
    }),
    defineBoundary({
      run: ({ input }: BoundaryContext<BatchOutput>) => input.summary,
    }),
  ],
}));

const noSinkAssignment: WorkflowDefinition<
  { accountId: string },
  { total: number; succeeded: number; failed: number; skipped: number }
> = noSinkWorkflow;
void noSinkAssignment;

defineWorkflow(({ defineBatch }) => ({
  steps: [
    defineBatch({
      // @ts-expect-error Batch failure policy mode is checked.
      failurePolicy: { mode: "stop" },
      source: async ({ input }: { input: OrderInput }) => ({
        config: input,
        source: {
          consistency: "snapshot" as const,
          initialize: async () => ({ snapshot: { at: "now" } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => item,
    }),
  ],
}));

defineWorkflow(({ defineBatch }) => ({
  steps: [
    defineBatch({
      failurePolicy: {
        mode: "continue",
        // @ts-expect-error Batch maxFailures must be a number.
        maxFailures: "one",
      },
      source: async ({ input }: { input: OrderInput }) => ({
        config: input,
        source: {
          consistency: "snapshot" as const,
          initialize: async () => ({ snapshot: { at: "now" } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => item,
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) =>
  // @ts-expect-error Step 1 returns a number, but step 2 requires a string.
  ({
    steps: [
      defineBoundary({
        run: ({ input }: BoundaryContext<OrderInput>) => input.orderId.length,
      }),
      defineBoundary({
        run: ({ input }: BoundaryContext<string>) => input.length,
      }),
    ],
  }),
);

defineWorkflow(({ defineBatch, defineBoundary }) =>
  // @ts-expect-error A batch summary does not satisfy the next boundary input.
  ({
    steps: [
      defineBatch({
        source: async ({ input }: { input: OrderInput }) => ({
          config: input,
          source: {
            consistency: "snapshot" as const,
            initialize: async () => ({ snapshot: { at: "now" } }),
            readPage: async () => ({ items: [], done: true }),
          },
        }),
        process: async ({ item }: { item: number }) => item,
      }),
      defineBoundary({
        run: ({ input }: BoundaryContext<{ value: string }>) => input.value,
      }),
    ],
  }),
);

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    // @ts-expect-error Return callWorkflow(workflow, { input }) instead.
    defineBoundary({
      run: ({ input }: BoundaryContext<OrderInput>) =>
        input.orderId ? childWorkflow : childWorkflow,
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    // @ts-expect-error Date values are not JSON-compatible boundary inputs.
    defineBoundary({
      run: ({ input }: BoundaryContext<{ createdAt: Date }>) => ({
        createdAt: input.createdAt.toISOString(),
      }),
    }),
  ],
}));

// An object or null is JSON: a boundary may hand "nothing found" onward.
defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input }: BoundaryContext<OrderInput>) => ({
        order: input.orderId ? { id: input.orderId, lines: [1, 2] } : null,
      }),
    }),
    defineBoundary({
      run: ({
        input,
      }: BoundaryContext<{ order: { id: string; lines: number[] } | null }>) =>
        input.order?.id ?? "none",
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    // @ts-expect-error A Date or null is still not JSON-compatible.
    defineBoundary({
      run: ({ input }: BoundaryContext<{ createdAt: Date | null }>) =>
        input.createdAt?.toISOString() ?? "",
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    // @ts-expect-error Boundary outputs must be JSON-compatible.
    defineBoundary({
      run:
        ({ input }: BoundaryContext<OrderInput>) =>
        () =>
          input.orderId,
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ callWorkflow }: BoundaryContext<OrderInput>) =>
        callWorkflow(childWorkflow, {
          // @ts-expect-error Child workflow input is checked at the call site.
          input: { orderId: "order-1" },
        }),
    }),
  ],
}));

defineWorkflow(({ defineBatch }) => ({
  steps: [
    // @ts-expect-error Batch source input must be JSON-compatible.
    defineBatch({
      source: async ({ input }: { input: { createdAt: Date } }) => ({
        config: { createdAt: input.createdAt.toISOString() },
        source: {
          consistency: "snapshot" as const,
          initialize: async () => ({ snapshot: { at: "now" } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => item,
    }),
  ],
}));

defineWorkflow(({ defineBatch }) => ({
  steps: [
    // @ts-expect-error Batch process results must be JSON-compatible.
    defineBatch({
      source: async ({ input }: { input: OrderInput }) => ({
        config: input,
        source: {
          consistency: "snapshot" as const,
          initialize: async () => ({ snapshot: { at: "now" } }),
          readPage: async () => ({ items: [], done: true }),
        },
      }),
      process: async ({ item }: { item: number }) => new Date(item),
    }),
  ],
}));

defineWorkflow(() =>
  // @ts-expect-error Every workflow step must use a builder definition.
  ({
    steps: [async () => ({ done: true })],
  }),
);

// ADR 0260: a returned call carries state to the next step beside its result.
type Plan = { repository: string; number: number; note?: string };

const carriedWorkflow = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, connections }: BoundaryContext<Plan>) => {
        const get = connections.github?.get;
        if (!get) throw new Error("No github connection");
        return get(
          { path: `/repos/${input.repository}/pulls/${input.number}` },
          { state: input },
        );
      },
    }),
    defineBoundary({
      run: ({ input, host }: BoundaryContext<Carried<unknown, Plan>>) =>
        host["catamorphic.sessions"].read(
          { key: `pr-${input.state.repository}-${input.state.number}` },
          { state: { ...input.state, pull: input.result === null } },
        ),
    }),
    defineBoundary({
      run: ({
        input,
        callWorkflow,
      }: BoundaryContext<
        Carried<{ key: string | null }, Plan & { pull: boolean }>
      >) =>
        callWorkflow(childWorkflow, {
          input: { orderId: input.result.key ?? "", requestId: "r" },
          state: { number: input.state.number },
        }),
    }),
    defineBoundary({
      run: ({
        input,
        documents,
      }: BoundaryContext<Carried<CompletedOrder, { number: number }>>) =>
        documents.read(
          { path: `store/${input.result.orderId}.md` },
          { state: input.state },
        ),
    }),
    defineBoundary({
      run: ({
        input,
      }: BoundaryContext<
        Carried<{ path: string; text?: string }, { number: number }>
      >) => ({ number: input.state.number, text: input.result.text ?? "" }),
    }),
  ],
}));
void carriedWorkflow;

// Without state, the next step receives the result alone, as before.
defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ host }: BoundaryContext<OrderInput>) =>
        host["catamorphic.sessions"].read({ key: "k" }),
    }),
    defineBoundary({
      run: ({ input }: BoundaryContext<{ key: string | null }>) => input.key,
    }),
  ],
}));

// A chat family's usage reaches the next step typed; cost may be unknown.
defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ host }: BoundaryContext<OrderInput>) =>
        host["catamorphic.sessions"].read({
          key: "pr-42",
          family: true,
          include: ["usage"],
        }),
    }),
    defineBoundary({
      run: ({ input }: BoundaryContext<SessionState>) => ({
        spent: input.usage?.costUsd ?? 0,
        lowerBound: (input.usage?.unpricedCalls ?? 0) > 0,
        models: (input.usage?.models ?? []).map(
          (model) => model.model ?? "unknown",
        ),
      }),
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ host }: BoundaryContext<OrderInput>) =>
        // @ts-expect-error family is a boolean.
        host["catamorphic.sessions"].read({ sessionId: "s", family: "yes" }),
    }),
  ],
}));

// The paths between two commits of a chat reach the next step typed: what
// a setup workflow reads before it installs again.
type BaseMove = { sessionId: string; previous: string; commit: string };

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, host }: BoundaryContext<BaseMove>) =>
        host["catamorphic.sessions"].changedPaths({
          sessionId: input.sessionId,
          from: input.previous,
          to: input.commit,
        }),
    }),
    defineBoundary({
      run: ({ input }: BoundaryContext<SessionChangedPaths>) => ({
        install:
          !input.complete ||
          input.truncated ||
          input.paths.some((changed) => changed.endsWith("bun.lock")),
      }),
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ host }: BoundaryContext<BaseMove>) =>
        // @ts-expect-error Both commits are named.
        host["catamorphic.sessions"].changedPaths({
          sessionId: "s",
          from: "a",
        }),
    }),
  ],
}));

// A check of a submitted result reads what its files may be, then refuses
// with a reason or lets the result through by ending (ADR 0359).
type Finding = { sessionId: string; file: string; from: string; to: string };

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, host }: BoundaryContext<Finding>) =>
        host["catamorphic.sessions"].changedPaths(
          { sessionId: input.sessionId, from: input.from, to: input.to },
          { state: input },
        ),
    }),
    defineBoundary({
      run: ({
        input,
        host,
      }: BoundaryContext<Carried<SessionChangedPaths, Finding>>) =>
        input.result.complete && !input.result.paths.includes(input.state.file)
          ? host["catamorphic.sessions"].refuseResult({
              reason: `${input.state.file} is not in the diff.`,
            })
          : { refused: false as const },
    }),
    defineBoundary({
      run: ({ input }: BoundaryContext<{ refused: boolean }>) => input.refused,
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ host }: BoundaryContext<Finding>) =>
        // @ts-expect-error A refusal says why.
        host["catamorphic.sessions"].refuseResult({}),
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ input, host }: BoundaryContext<Finding>) =>
        host["catamorphic.sessions"].refuseResult({
          reason: "no",
          // @ts-expect-error The run refuses its own event's result: it names no chat.
          sessionId: input.sessionId,
        }),
    }),
  ],
}));

defineWorkflow(({ defineBoundary }) =>
  // @ts-expect-error The next step must accept the state the call carried.
  ({
    steps: [
      defineBoundary({
        run: ({ host }: BoundaryContext<OrderInput>) =>
          host["catamorphic.sessions"].read(
            { key: "k" },
            { state: { number: 1 } },
          ),
      }),
      defineBoundary({
        run: ({
          input,
        }: BoundaryContext<
          Carried<{ key: string | null }, { number: string }>
        >) => input.state.number,
      }),
    ],
  }),
);

defineWorkflow(({ defineBoundary }) => ({
  steps: [
    // @ts-expect-error The boundary's result must be JSON-compatible too.
    defineBoundary({
      run: ({ host }: BoundaryContext<OrderInput>) =>
        host["catamorphic.sessions"].read(
          { key: "k" },
          // @ts-expect-error Carried state must be JSON-compatible, at the call.
          { state: { at: new Date() } },
        ),
    }),
  ],
}));

// Type aliases with optional fields are JSON-compatible state.
type Optional = { reply?: string; inReplyTo?: number };
const optional: Optional = { reply: "x" };
defineWorkflow(({ defineBoundary }) => ({
  steps: [
    defineBoundary({
      run: ({ host }: BoundaryContext<OrderInput>) =>
        host["catamorphic.sessions"].read({ key: "k" }, { state: optional }),
    }),
  ],
}));
