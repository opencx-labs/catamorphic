/** Agent guidance; shipped through the existing skill discovery surfaces. */
export const DURABLE_WORKFLOWS_SKILL = `---
name: durable-workflows
description: Design Catamorphic boundary retries and returned transitions for pauses, child workflows, host calls, documents, and brokered connections.
---

# Durable workflow boundaries

Use \`writing-workflows\` for the basic definition shape. This skill covers what
persists between invocations and how to continue after a transition. Every run
uses an immutable deployed revision; editing source does not change a running
workflow. Import the host's established wrapper or \`@catamorphic/workflow\`.

## Persistence and side effects

A boundary is one retry unit. If an attempt fails, every ordinary operation in
that callback can run again. A \`"use step"\` helper is not a separate checkpoint,
and an external write is not undone. Use stable business idempotency keys or
an idempotent destination. Split boundaries when independent continuation or
retry behavior is needed, not merely to add visual nodes.

Boundary inputs, outputs, pause state/values, and child inputs/outputs must be
JSON-compatible. Carry ids and data across boundaries, not resources or functions.
The output of one boundary becomes the next input; it does not implicitly merge
with earlier inputs. A returned call can carry state across, below.

## Attempt deadlines and cancellation

A boundary attempt has one five-minute budget from its persisted start. Its
callback and returned host, documents, or connection operation share that
absolute deadline. A recovered execution job retains it; a boundary-policy
retry starts a new attempt. Admission waiting happens before the clock starts.
A durable pause or child wait holds no execution timer after the boundary returns.

Host functions receive \`signal\` and the ISO \`deadlineAt\` in their first
context argument. Connection providers receive them with the invocation. Pass
\`signal\` into SDK/HTTP requests (for example \`fetch(url, { signal })\` or
an AWS SDK call's \`{ abortSignal: signal }\`) and check it before effects.
Cancellation and lease loss are observed through the existing job heartbeat;
worker shutdown aborts directly. The host stops awaiting an uncooperative async
provider, but it cannot preempt synchronous code or undo an accepted external
write. Late results cannot complete a canceled or superseded attempt.

Long cloud jobs should return their resource id promptly, then wait through
ordinary pauses, callbacks, or bounded polls. Use resource ledgers, idempotency
keys, and independent reconciliation for cleanup and uncertain external effects.

## Durable waits and capacity

A durable wait keeps the run's deployed artifact and journal. When no sharing
child or batch work is runnable and all invocations have ended, the root gives
back its physical workspace. Capacity returns only after sandbox teardown
succeeds; a failed teardown still holds its budget. Pause timeouts do not need
a workspace. A continuation receives a fresh Allocation in the same Environment,
with current owner and connection checks, and may run on another machine.

Carry state in boundary data or declared persistent storage. Files and background
processes in a workflow workspace do not survive parking. A parent waiting for a
runnable child, or one waiting batch item beside runnable items, keeps the shared
Allocation. Logical active-run limits remain in force while physical slots are
free. Use independent workflows to reconcile external resources; parking does
not clean up AWS instances or undo an accepted external request.

## External resources, callbacks, and cancellation

Durability records progress; it does not make an external API and a database
transaction atomic. Workflow glue using SDKs, HTTP and an application Postgres
ledger is normal. For resources such as cloud machines, persist intent and a
stable operation id before dispatch, retain receipts, and reconcile an uncertain
response before repeating a create. Keep launch parameters fixed across retries.

Use independent scheduled reconciliation for cleanup after cancellation,
exhausted retries, superseded work and orphaned resources. Cancellation stops
continuation and fences late results. It does not run remaining boundaries,
guarantee a JavaScript finally block, or undo an accepted external request.
Host and connection calls share the persisted attempt deadline described above.
Their providers must observe cancellation before effects. Keep business-state
transactions short. A dedicated serialization lock may bracket bounded network
IO when effect intents and receipts commit independently.

Named callbacks can buffer within an existing run generation. Persist an
authenticated callback in an application inbox when acceptance must outlive
that generation. Correlation keys deduplicate live runs, not permanent business
jobs; keep desired business state and command identities in the application.

Serialize publications by their subject with
\`concurrency: { key, onConflict: "queue" }\` (see writing-workflows): each run
then reads what the one before it recorded. Keep that state where the subject
is. For a chat, that is its session metadata: \`read\` with
\`include: ["metadata"]\` returns it, and \`host["catamorphic.sessions"].setMetadata({ sessionId, set:
{ "review.verdicts": verdicts } })\` records it (null removes a key; at most 32
keys, 16 KB a value, 64 KB in all). Prefix the keys a workflow owns with its
purpose (\`review.\`): agents and people write metadata too. So when an agent
can write the record (its own chat's metadata), decide from the destination
(the check runs GitHub shows) and keep the record as a cache, written last;
a planted entry must never suppress a write. Model allowed transitions
explicitly; an old success must not overwrite a newer failure.

Give every external write a stable identity (the turn or event and what it
writes) and pass it as the destination's stamp or idempotency key, so a
boundary retried after a lost answer finds the write the destination already
accepted. Store the destination's id once you have it. A stamp is retry
lookup, not exclusion: the queue keeps two runs from writing at once, and a
list that lags a write can still let one retry post it again. Work's
database never makes an arbitrary external side effect exactly once.

## Return one transition

\`pause\`, \`callWorkflow\`, \`documents\`, \`host\`, and \`connections\` are boundary
capabilities. Return a transition directly from the callback. Do not await it,
wrap it in a \`"use step"\` helper, invoke multiple transitions in one boundary,
or put it inside \`Promise.all\`. Its resolved result becomes the next boundary's
input, or with \`{ state }\` its \`result\` beside that state. Ordinary step IO
can still be awaited before returning a transition.

- \`pause\` retains optional state and waits for explicit resumption. With a
  timeout it resolves to \`reason: "resumed" | "timed_out"\`; handle both.
- \`callWorkflow(child, { input })\` invokes a static child definition and resolves
  to its output. Never return the definition itself or construct it inside \`run\`.
- Documents, host calls, and brokered connections execute under host-authorized
  access. \`caller\` is stamped by the host, never inferred from workflow input.
  Do not manufacture caller identity. Retrying an operation can reissue it;
  follow that capability's idempotency contract.
- Session calls are described by \`session-workflows\`, including queued remote
  receipts. A queued receipt is not proof the target action has completed.

Private state and notifications use the same host transition:
\`host["catamorphic.privateState"].write({ key, value, ifVersion })\` compares the
version, while \`host["catamorphic.notifications"].publish({ title, idempotencyKey })\`
records a durable notification without a model turn. See workflow-lifecycle for
ownership, declared permissions and activation.

## Approval with timeout and a child call

This executable example assumes an approval request has already been created.
Only an explicit positive approval invokes the child. The child records a result;
replace its body with the intended idempotent business operation.

\`\`\`typescript
import { type BoundaryContext, type PauseResult, defineWorkflow } from "@catamorphic/workflow";

type Order = { orderId: string; requestId: string };
type Approval = { approved: boolean };

/** @displayname Record approved order */
export const finishOrder = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    /** @displayname Record approval */
    defineBoundary({
      run: ({ input }: BoundaryContext<Order>) => ({
        orderId: input.orderId,
        status: "approved",
      }),
    }),
  ],
}));

/** @displayname Wait for order approval */
export const approveOrder = defineWorkflow(({ defineBoundary }) => ({
  controls: { cancel: true },
  steps: [
    /** @displayname Await approval */
    defineBoundary({
      run: ({ input, pause }: BoundaryContext<Order>) =>
        pause<Approval, Order>({ timeout: "24h", state: input }),
    }),
    /** @displayname Apply approval decision */
    defineBoundary({
      run: ({ input, callWorkflow }: BoundaryContext<PauseResult<Approval, Order>>) => {
        if (input.reason === "timed_out") {
          return { orderId: input.state.orderId, status: "timed_out" };
        }
        if (!input.value.approved) {
          return { orderId: input.state.orderId, status: "rejected" };
        }
        return callWorkflow(finishOrder, { input: input.state });
      },
    }),
  ],
}));
\`\`\`

A zero-duration timeout is immediately due. A pause without a timeout has no
automatic timeout result. Cancellation is a
separate authenticated terminal control, declared with \`controls: { cancel: true }\`.
Do not invent \`context.cancel()\` or a cancelled \`PauseResult\` branch.

## Callbacks before a named wait

Use an ordinary authenticated webhook or server hook to call
\`client.runs.signalByKey({ projectId, workflowName, correlationKey, runId,
  signal: "reviewReady", idempotencyKey: eventId, value })\`.
Carry the enrollment's run id in the external operation's callback metadata.
The id fences its generation: a late callback cannot reach a restart. A signal
never creates a run or queues for a missing, terminal or canceling generation.

A matching \`pause({ signal: "reviewReady", state })\` consumes the oldest buffered
value once, even when the callback arrived before the pause. An unnamed pause
or another signal name does not consume it. An expired pause times out first;
the event remains available for a later matching pause. Exact pause-id resume
still targets only that existing pause and never buffers.

The receipt reports \`buffered\`, \`resumed\` with its pause id, or \`discarded\` when
termination cleared an unconsumed event. Retrying the same idempotency key with
the same name and JSON value returns that receipt's current state. Reusing the
key with different content conflicts. Receiving a receipt does not mean the
workflow's business effects completed. Current \`runs:write\` authority is required
even for duplicate receipt reads; accepting a signal never grants execution
rights to the run's owner.

Each value is at most 64 KiB; a run accepts at most 256 pending signals and
1,024 lifetime receipts. Limits reject atomically. Termination clears pending
values and keeps bounded deduplication receipts until ordinary run retention.
Use an application-owned inbox for larger streams, indefinite history, events
before enrollment, or cross-generation business delivery. This glue belongs in
normal workflow and host code; no native integration is required.

## Carry state across a call

A call's result alone reaches the next boundary. To keep what the call does
not return (the trigger's ids, a parsed plan, an earlier read), pass
\`{ state }\` as its second argument: the next boundary receives
\`{ result, state }\`, typed \`Carried<Result, State>\`. Every returned call
takes it: \`connections.*\`, \`host.*\`, \`documents.*\`, and
\`callWorkflow(child, { input, state })\`, as \`pause\` takes \`state\`. State is
JSON (checked at the call), at most 256 KiB, persisted with the run, and a
retried step runs the call again with the same state; any other key in that
argument is refused. Carry ids and the data later steps use, not whole
responses.

\`\`\`typescript
import { type BoundaryContext, type Carried, defineWorkflow } from "@catamorphic/workflow";

type Order = { orderId: string; customer: string };

/** @displayname Brief an order's customer */
export const briefOrder = defineWorkflow(({ defineBoundary }) => ({
  // The store paths its runs read and write (see writing-workflows).
  documents: [
    { path: "store/customers/", access: "read" },
    { path: "store/orders/", access: "write" },
  ],
  steps: [
    /** @displayname Read the customer's notes */
    defineBoundary({
      run: ({ input, documents }: BoundaryContext<Order>) =>
        documents.read({ path: "store/customers/" + input.customer + "/notes.md" }, { state: input }),
    }),
    /** @displayname Write the brief */
    defineBoundary({
      run: ({ input, documents }: BoundaryContext<Carried<{ path: string; text?: string }, Order>>) =>
        documents.write({
          path: "store/orders/" + input.state.orderId + "/brief.md",
          text: "Order " + input.state.orderId + "\\n\\n" + (input.result.text ?? "").slice(0, 2000),
        }),
    }),
  ],
}));
\`\`\`

## Keyed queues and restarts

A queued run holds no Allocation, job or active-run slot. It starts when
every earlier run for its key has settled (completed, failed or canceled),
admitted then like any run; a full machine leaves it queued. Canceling a
queued run ends it where it stands, and a run that fails frees the key for
the next. \`signalByKey\` and \`cancelByKey\` address the live run, never one
waiting behind it.

Keyed enrollment with \`onConflict: "restart"\` cancels the observed live run
and commits its replacement and first job together. Failed admission or job
initialization preserves the old run. A competing restart surfaces a conflict.
Physical cancellation and cleanup follow the commit; external effects still
need application operation identities and reconciliation. A correlation key
identifies a live journey, not permanent business deduplication.

## Retry policy and diagnostics

Set \`retry: { maxAttempts: 3, backoff: { initial: "1s", maximum: "30s", multiplier: 2 } }\`
on a boundary when retries fit the operation. Bound IO timeouts separately.
A policy shared by several boundaries can live in a \`const\`, in the same file
or imported from another project file:

\`\`\`typescript
import { type BoundaryContext, defineWorkflow } from "@catamorphic/workflow";

type Order = { orderId: string };

const PATIENT_RETRY = {
  maxAttempts: 4,
  backoff: { initial: "10s", maximum: "2m", multiplier: 3 },
} as const;

/** @displayname Sync an order to the ledger */
export const syncOrderToLedger = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    /** @displayname Write the order */
    defineBoundary({
      retry: PATIENT_RETRY,
      run: async ({ input }: BoundaryContext<Order>) => {
        await putLedger({ path: "/orders/" + input.orderId });
        return input;
      },
    }),
    /** @displayname Close the order */
    defineBoundary({
      retry: PATIENT_RETRY,
      run: async ({ input }: BoundaryContext<Order>) => {
        await putLedger({ path: "/orders/" + input.orderId + "/closed" });
        return { orderId: input.orderId, status: "closed" };
      },
    }),
  ],
}));

/**
 * @displayname Put to the ledger
 * @param path - @displayname Ledger path | @description Resource to write; repeating the write is safe
 */
async function putLedger({ path }: { path: string }) {
  "use step";
  const response = await fetch("https://ledger.example.com" + path, { method: "PUT" });
  if (!response.ok) throw new Error("Ledger answered " + response.status);
}
\`\`\`

The host reads the policy from source, never by running it, so each value must
be a literal or a \`const\` bound to one. Reading \`POLICIES.fast\` reads all of
\`POLICIES\`, so keep shared policy constants small and free of functions. \`retry: makeRetry()\`,
\`maxAttempts: base * 2\`, a \`let\`, or a spread of something computed fails the
project check with the step and property named. A boundary that declared
retries and used them all fails its run with "Failed after N attempts: ...";
one whose retry was refused says why, as "Not retried (reason): ...". A
boundary without retries passes its error through unchanged, so a failure
with neither prefix on a boundary you meant to retry means its policy did
not apply.
Transient failures can justify retry; business rejection usually belongs in an
explicit result branch. Preserve a mutation's key across attempts.

Check the project's actual package version and generated types before working
around a missing export. Update a dependency to the host's supported version if
needed; never copy runtime helpers or silence type errors.

| Diagnostic | Correction |
| --- | --- |
| Boundary N resolves to a value that N+1 does not accept | Compare the resolved output with the next \`BoundaryContext<Input>\`, including every pause or child-result branch. |
| Input/output must be JSON-compatible | Replace non-persistable values with ids or JSON data. |
| Return callWorkflow instead of a workflow definition | Return \`callWorkflow(child, { input })\` from the boundary. |
| Unknown input or recursive inference | Annotate the callback's \`BoundaryContext<Input>\`; do not add generics to \`defineWorkflow\` as a workaround. |
| Trigger payload rejected by the first scope | Match the generated trigger payload and refresh its types through the host. |

Fix the earliest mismatch first; later errors often cascade. Validate with the
project checker, then exercise resumption, timeout/rejection, retries, and any
terminal control used by the workflow. See \`batch-workflows\` for per-item replay.
`;
