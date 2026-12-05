# 0372 — A cache copy is made while the machine is prepared for the work that needs it

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0322, 0324, 0334, 0354, 0360, 0366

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

**Only a machine that takes the project's own trusted work fills.** The
machine the work runs on is asked as a preparation would be
(`machineAdmits`, the project's own keyless work): a machine kept for the
project or one of its chat keys fills; one kept for a member runs that
member's work on a host they control, so it only restores from the store
(a read) and never fills, and nothing it holds is ever saved. Whether the
machine isolates the project's work, and so whether setup secrets may
reach the fill command, is answered the same way (`getRuntimeBinding` with
`prepare`): a machine kept for one chat key serves the project's work
alone, plain containers or not.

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
Allocation is still active and its machine still holds its lease, and a
check every 15 seconds stops a running fill command once it is not; the
work's own ending (a cancelled turn or run) stops it too. It is
labeled `purpose=cache-fill`, `fill=<fill id>` and `fillFor=<allocation>`,
never `allocationId`, so nothing takes it for the work's own sandbox. Its
row records that its creation started before the create is asked
(`sandbox_creation_started`) and then its id (`sandbox_id`) until it is
destroyed; a dispatch pass removes one a stopped replica or a failed
destroy left. Resolving a create whose answer was lost, by asking the
machine, is ADR 0373's; that branch closes it for fills too.

**One maker per cache and machine.** The copy is made under a replica claim
per project, Environment, cache and machine (ADR 0193). Other work that
needs it waits while a live holder keeps the claim, with no deadline of
its own: the holder renews it, every step it runs has its own bound, and
a holder that died lets it lapse within a minute. The waiting work's own
ending ends its wait. Then it reads again: a copy made meanwhile is
mounted (`joined`). A fill an earlier holder left running is ended, its
sandbox emptied and removed, its generation retired at the next mount. A
holder that loses the claim mid-fill stops the fill and answers only once
the fill has ended and its sandbox is gone. Each attempt is a row of its
own, so `abandoned_generations` goes.

**A copy that cannot be made is an optimization lost.** A fill that fails,
times out, or finds no room on the machine's disk, and anything else that
goes wrong making one cache, leaves the work to start without that cache:
it installs from the network, the attempt says so, and the agent is told
why. Only the work's own ending fails its preparation.

**A fill holds the cache's size on its machine while it runs; admission
counts it.** The fill's row is inserted holding `reserved_mb` (the cache's
`sizeMb`) only where it fits by the rule admission applies to a workspace
(ADR 0336); otherwise the outcome is `no-room` and no fill sandbox is
made. Its size counts against the machine's disk budget beside every
reservation there, in the transaction that takes the machine's row lock
admission takes, so a fill and a new workspace never both count on the
same budget. The free space it is checked against is the machine's latest
report, as for any workspace: room reserved and not yet written is not
taken from it, the same gap two workspaces admitted back to back have. The machine's usage counts a fill's `reserved_mb` while its row runs
and the work it fills for still holds its capacity: settling the row
however it ends gives the room back with no second statement, and a row a
dead process left holds nothing past its work. The work's own Allocation
never changes. The operator's inventory of a machine's workspaces shows a
running fill's room on its workspace as `cacheFillStorageMb`. Not done:
placement does not prefer a machine with room for the caches a chat's
machine lacks. After a fill failed at a revision on a machine, chats and runs there
start without that cache for 30 minutes before one is tried again at that
revision; a new live revision tries at once. A fill stopped because its
work ended is no failure. A machine preparation, which is asked for, always
tries.

**A copy behind the live revision is used as it is.** `main` moves on every
merge, and a copy one merge behind still saves nearly all of an install. A
copy is made again under the work being prepared only when the digest of
what decides its bytes changed (the cache's path, size and command, the
image and the checkout, recorded on the row as `declaration_digest`), or it
is more than 24 hours old. A copy's age is when its bytes were filled
(`filled_at`): a restored copy keeps the age of the fill that saved the
archive. So a restore takes only an archive filled from the same
declaration within the last 24 hours: one older would be mounted as new by
every short-lived machine and no fill would ever bring the store forward.
A machine with no copy takes the newest such archive, one whose copy is
made again the live revision's; otherwise it fills. A machine preparation
makes every copy behind the live revision again, on its 8-hour cycle (ADR
0360).

**Saving is off the work's path.** A fill publishes and gives its claim
back at once; a later dispatch pass offers a filled (never restored) copy
of a revision the store holds no archive of, streaming it from its machine
in the background.

**The attempt records it (ADR 0354).** A `cache.fill` phase per cache made
or waited for, with `cache` and `outcome`: `restored`, `filled`, `joined`,
`failed` or `no-room`. A turn that waits for another session changing a
shared workspace (its setup claim, ADR 0324, and the claim that makes its
sandbox, ADR 0322) waits the same way, while a live holder holds it, until
its own turn ends: the holder may fill caches first, and the fixed bound
ADR 0324 set from the setup's timeouts is gone.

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

**Cleanup.** A dispatch pass ends running fills nobody holds, and removes
the sandboxes and check helpers that fills no longer running recorded,
those tried longest ago first, so machines that do not answer hold no
others back. A row whose sandbox's create was asked and never answered
stays until the machine is asked about it. A machine retired ends its
running fills and forgets their sandboxes. Migration 110 gives back the
Allocations the old queue's fills held, so each machine's cleanup
destroys their sandboxes; every replica is upgraded with it, since older
ones read the columns it drops.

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
`CacheFillsService` loses `request` and gains `prepareCaches`;
`PhaseTimer.start` takes one keyed object with fields; `getRuntimeBinding`
takes `prepare`; `withReplicaClaim` takes a `signal`; `setupClaimWaitMs`
is gone.
