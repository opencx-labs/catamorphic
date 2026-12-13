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

What to do: before upgrading, run `bun run --cwd .work check` in each
project and replace computed policies with literals or `const` values bound
to literals. Update anything that matches run error text exactly.

## After upgrading

### A project mirror an earlier release damaged is cleared by a restart with an empty data directory

What changes: a Work server's project mirror now pins only what the
project's origin keeps, and forgets a pin the origin let go (ADR 0384). A
pin an earlier release left over a commit a compaction removed (chat starts
failed with `Could not read <commit>` and `could not parse commit
<commit>`) is not repaired. A fetch no longer walks it, and it goes when its
chat moves to a new base or closes. Until then, a fetch that misses an
object logs `The project mirror at <path> misses <commit>` with the refs
that reach it.

What to do: on a server whose data directory is not kept across restarts,
restart it: the mirrors (`<data>/projects/.mirrors/`) and origin caches
(`<data>/projects/.origins/`) are made again from the origin as chats need
them. With a data directory that is kept, stop the server, remove
`<data>/projects/.mirrors/`, and start it again.

### Chat starts no longer wait for a replica's copy of the origin to fill

What changes: on a Work server whose origins keep their packs in Postgres or
a bucket, a replica with an empty copy of a project's origin (a deploy with
no persistent data directory, or another replica's compaction) fills that
copy in the background, reading at most two packs and four parts at once,
and a chat start never waits for it (ADR 0383). Meanwhile a start fetches
its base from the code host and stores in the origin what it cannot show the
origin holds already: a pull request's files, once per new head.

What to do: nothing. The origin store grows by those copies until the next
compaction removes them.
