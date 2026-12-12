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
bound to one, ...: 'base * 2' is computed`. Computed keys resolve when they
are constants; one that cannot be read may set a policy, so it fails the
same way. Each read has a node budget and memoizes the constants it has
evaluated, so shared constants cannot make the parse exponential, and a
constant that refers to itself, in one module or across several, fails as
such instead of recursing.

A workflow's `concurrency` uses the same reader. What a workflow asks a
person to approve stays written in place (ADR 0335): `permissions`,
`connections` and `documents` take literals in the workflow's own config, so
one edit to a shared constant cannot widen many workflows' requests with
nothing in their diffs. They, `triggers`, and a batch's `sink` (which hold
code) keep their rules and are refused when they would arrive through a
spread, instead of being silently dropped.

Values are checked for shape (`maxAttempts` a positive integer, durations
non-empty strings, rate-limit numbers positive).
Parse errors surface in the project check, the MCP check tool, and at run
start, so a policy is never silently defaulted.

The error belongs to its workflow: run preparation refuses that workflow's
runs and still prepares the project's others. Errors that are not a
workflow's own (secrets, trigger kinds, the app contract) still refuse every
workflow, and trigger registration still fails closed for the whole commit.
An app contract entry naming a workflow that does not parse is that
workflow's error: the entry is left out and the rest of the contract holds.

A boundary whose policy declared retries says how its run ended:
`Failed after 4 attempts: <error>` when it used them all, or
`Not retried (<reason>): <error>` when the coordinator refused a retry it had
left (its delivery was exhausted, or a call's state was too large). A
boundary without retries passes its error through unchanged, so a child's
message is not wrapped again by a parent that never retries.

Physical batch steps (`defineBatchStep`) keep their runtime-evaluated policy;
the parser resolves constants there too, but only for display and its
required-field check.

Rejected: evaluating policies by running the module (needs the sandbox and
breaks host-independent checks); a general constant folder (arithmetic,
template substitution), which grows without bound for little gain.

## Consequences

Policies can be shared across workflows as constants. Code that computed a
policy now fails the check instead of running once; a config that spreads
something unreadable fails too, since it may carry a policy. Run errors for
boundaries with retries gain a prefix. Deploy itself still does not parse; an
unreadable policy surfaces at check time and when that workflow's run
starts. The release note in `docs/releases` tells operators to run the check
before upgrading.
