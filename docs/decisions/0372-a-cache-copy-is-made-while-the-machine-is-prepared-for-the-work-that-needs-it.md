# 0372 — A cache copy is made while the machine is prepared for the work that needs it

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0334, 0354, 0360, 0366

## Context

A clustered server that makes one machine per chat key (a pull request
reviewer: each pull request gets its own machine) never filled its
Environment caches. A chat's first sandbox on a machine with no copy queued
a fill that waited until the machine was idle, that is until the chat that
needed it had gone. A fill was placed as work of its own, with no chat key,
and a machine kept for one key took only that key's work, so a fill asked
for before any such machine existed could never run. Every chat on every
new machine installed from the registries (about two minutes in the
measured case), and fills churned, about 200 in an hour, failing because no
machine was open to them.

## Decision

**A copy is made while the machine is prepared for the work that needs
it.** Before the sandbox of a chat, of a workflow run, or of a machine
preparation is made, each cache its Environment declares at the live
revision is made on that machine where it has to be: restored from the
host's cache store where it holds the right bytes (ADR 0360), otherwise
filled by the trusted fill (ADR 0334). It runs under that work's own
Allocation and reservation, in a short-lived sandbox of its own, and that
sandbox is destroyed before the work's sandbox is made, which then mounts
the copy read only. Nothing about it is placed or queued: a fill has no
admission, no wait, no requeue and no Allocation of its own.

**The fill's sandbox is the trusted fill's, under the work's reservation.**
It is made with the live revision's image, containers and Environment
network (read through `sandboxAt`, whatever revision the work was admitted
from), the cache's one new generation writable and nothing else of the
Environment's, within the work's resource ceiling. Its base arrives by Git
(ADR 0366) and it is widened to the live revision's setup network for the
fill command alone; setup secrets reach only that command, and only where
the machine isolates the project's work. The work's own sandbox does not
exist yet, so its network never widens, and the work's code (a pull
request's head) never runs there. Every step proves that the work's
Allocation is still active and its machine still holds its lease. It is
labeled `purpose=cache-fill`, `fill=<fill id>` and `fillFor=<allocation>`,
never `allocationId`, so nothing takes it for the work's own sandbox. Its
row records that its creation started before the create is asked
(`sandbox_creation_started`) and then its id (`sandbox_id`) until it is
destroyed; a dispatch pass removes one a stopped replica or a failed
destroy left. Resolving a create whose answer was lost, by asking the
machine, is ADR 0373's; that branch closes it for fills too.

**One maker per cache and machine.** The copy is made under a replica claim
per project, Environment, cache and machine (ADR 0193). Other work that
needs it waits on the claim for the fill's timeout plus two minutes, then
reads again: a copy made meanwhile is mounted (`joined`). A fill an earlier
holder left running is ended, its sandbox emptied and removed, its
generation retired at the next mount. Each attempt is a row of its own, so
`abandoned_generations` goes.

**A copy that cannot be made is an optimization lost.** A fill that fails,
times out, finds no room on the machine's disk (`diskFits` above the full
floor, by its recent report; nothing is reserved), or is still being made
by other work past that wait, leaves the work to start without the cache:
it installs from the network, the attempt says so, and the agent is told
why. After a fill failed at a revision on a machine, chats and runs there
start without that cache for 30 minutes before one is tried again at that
revision; a new live revision tries at once. A fill stopped because its
work ended is no failure. A machine preparation, which is asked for, always
tries.

**A copy behind the live revision is used as it is.** `main` moves on every
merge, and a copy one merge behind still saves nearly all of an install. A
copy is made again under the work being prepared only when the digest of
what decides its bytes changed (the cache's path, size and command, the
image and the checkout, recorded on the row as `declaration_digest`), or it
is more than 24 hours old. A machine preparation makes every copy behind
the live revision again, on its 8-hour cycle (ADR 0360).

**The attempt records it (ADR 0354).** A `cache.fill` phase per cache made
or waited for, with `cache` and `outcome`: `restored`, `filled`, `joined`,
`failed`, `no-room` or `waited-out`. A turn that waits for another
session changing a shared workspace (its setup claim, ADR 0324, and the
claim that makes its sandbox, ADR 0322) waits as long as before plus the
fill timeouts the Environment declares at the live revision.

**A machine preparation makes its caches the same way** under its own
Allocation, then makes its image's sandbox. It succeeds when every cache
was made and fails with why otherwise; there is nothing left to settle.

**Removed.** The `first-use` and `requested` reasons, `onlyWhenIdle`, a
fill's queue, claim, attempts, retries, wait for room and its placement
waits; `WaitingWork.kind: "fill"` and the fill cases of `principalsTake`
and the policy pack's `takes`; `fillCache` with `environment_cache_requests`
and the reviewer pack's scheduled `fillReviewCache`. An operator or a
workflow that wants a machine's copies made now calls `prepareMachine`.
The keyless placement of a preparation stays, named `prepare` and only for
a named machine.

Considered: filling at publish (it needs placement of its own on a busy
machine, the problem this solves); refreshing whenever a copy is behind
(on a busy project nearly every first chat after a merge would wait);
a fill as a child Allocation of the work (a second reservation on a
machine sized for one review).

## Consequences

The first chat on a new machine waits for its caches (a restore, or a fill
of up to its timeout) and every later chat there mounts them. A run makes
the copies its sandbox mounts, so a machine that only runs workflows has
them too. Breaking: `fillCache`, its capability call, the `CacheFill`
workflow type and `environment_cache_requests` are gone; a fill's `reason`
is `chat`, `run` or `prepare` and its status loses `queued`;
`EnvironmentAdmitArgs.fill` and `EnvironmentProvider.get`'s `fill` are
`prepare`; `accessTier` takes `prepare`; `WaitingWork.kind` loses `fill`;
`CacheFillsService` loses `request` and `drain` and gains `prepareCaches`;
`PhaseTimer.start` takes fields.
