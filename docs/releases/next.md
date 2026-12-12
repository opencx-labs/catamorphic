## Breaking changes

### Workflow policies must be readable before a run starts

What changes: a boundary's `retry` and `rateLimits`, a batch's
`failurePolicy` and a workflow's `controls` and `concurrency` are read from
source, including
from `const` values (in the same file or imported from a project file),
`as const` and `satisfies` (ADR 0382). A computed value (a call, arithmetic, a
`let`), or a config that spreads one, fails the project check, naming the
workflow, step and property. Before, the policy was silently ignored: a step
whose `retry` was a constant ran once. Values are also checked: `maxAttempts`
must be a positive integer, rate-limit `capacity`, `refillRatePerSecond` and
`cost` must be positive, and `failurePolicy.mode` must be `continue` or
`fail_fast`. A workflow's `triggers`, `permissions`, `connections` and
`documents` and a batch's `sink` must be written in the config itself;
spreading them into it fails the check instead of dropping them.

A workflow whose policy cannot be read refuses its runs with that message;
the project's other workflows still run, and an app contract that exposes it
leaves that entry out and keeps the rest. Trigger registration still fails
closed for the whole commit while any workflow fails to parse, as it does for
any other workflow error, so a project's triggers and automations do not
register at that commit until the workflow is fixed.

A boundary that declares retries and exhausts them now fails its run with
`Failed after N attempts: <error>`. One whose remaining retry is refused fails
with `Not retried (<reason>): <error>`. A boundary without retries keeps its
error unchanged.

What to do: before upgrading, run `bun run --cwd .catamorphic check` in each
project and replace computed policies with literals or `const` values bound
to literals. Update anything that matches run error text exactly.
