# 0382 — A policy in a constant reads as if inline, and one that cannot be read fails the check

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

A boundary's `retry` and `rateLimits`, a workflow's `controls`, and a batch's
`failurePolicy` are read by the parser from source and carried in the
execution descriptor; the coordinator never runs project code to learn them.
The parser read them only from inline object literals. A step written
`retry: RETRY` (a `const ... as const`) produced an empty retry descriptor,
and the coordinator defaulted it to one attempt. In production a step that
hit the five-minute boundary deadline, which ADR 0295 retries by policy, was
lost twelve times this way with nothing saying the policy had not applied.
An inline `maxAttempts: MAX` was dropped the same way, and a rate limit whose
values were not literals was discarded.

## Decision

The parser reads policies with one small static reader
(`packages/parser/src/static-policy.ts`), not a general evaluator. It accepts
literals (strings, numbers, booleans, null, arrays, objects), and follows an
identifier to a `const` whose initializer it can read, in the same module or
imported from a project file the parse already loads. Parentheses, `as`,
`as const`, `satisfies`, non-null assertions, shorthand properties, spreads
of readable constants, and property access on them (`POLICIES.fast`) resolve
the same way. The descriptor keeps its expression fields, now holding the
resolved literal's source form, so stored execution plans keep their shape.

Anything else that supplies a policy (a call, arithmetic, a `let`, an
undeclared name, a spread of something unreadable) throws a parse error that
names the workflow, the step and the property path, for example
`Workflow 'sync' boundary 1 'retry.maxAttempts' must be a literal or a const
bound to one, ...: 'base * 2' is computed`. Values are checked for shape
(`maxAttempts` a positive integer, durations non-empty strings, rate-limit
numbers positive). Parse errors already surface in the project check, the
MCP check tool, and at run start, so a policy is never silently defaulted.

A boundary's final failure says how many attempts it made:
`Failed after 4 attempts: <error>`, or `after 1 attempt` when it never
retried, so a missing policy cannot be misread again.

Physical batch steps (`defineBatchStep`) keep their runtime-evaluated policy;
the parser resolves constants there too, but only for display and its
required-field check.

Rejected: evaluating policies by running the module (needs the sandbox and
breaks host-independent checks); a general constant folder (arithmetic,
template substitution), which grows without bound for little gain.

## Consequences

Policies can be shared across workflows as constants. Code that computed a
policy now fails the check instead of running once; a boundary config that
spreads something unreadable fails too, since it may carry a policy. Run
errors for boundaries gain the attempt prefix. Deploy itself still does not
parse; an unreadable policy surfaces at check time and when a run starts.
