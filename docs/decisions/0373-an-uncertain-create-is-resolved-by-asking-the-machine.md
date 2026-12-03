# 0373 — An uncertain sandbox create is resolved by asking the machine

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0192, 0207, 0348, 0361

## Context

An Allocation's sandbox create marks the Allocation `sandbox_creation_started`
before it asks the machine, and records the sandbox's id after. A create that
throws, or whose control plane stops mid-call, leaves creation started and no
id. Cleanup then refused for ever to give that Allocation's room back, because
the machine might hold a sandbox nobody knows the id of. That default is right
and its end state was wrong: on a clustered server a control plane that died
during a create left its machine never quiet, so it never stopped. An active
Allocation in that state could never create again.

The operations queue cannot say a create can no longer land. The Allocation
records neither the create's operation nor its lease; a controller deletes its
row as soon as it stops waiting, so failed and gone look the same while the
executor may still be running it; and under one lease, a create a poll has
taken but not yet started can begin after any answer.

## Decision

**The machine fences.** A provider that lists `sandboxes.byLabel` answers
`sandboxesByLabel({ key, value })` with the sandboxes carrying that label
(from the backend's own labels: Docker's, a microsandbox VM's, a local-process
sandbox's `labels.json`), `creating` while a create carrying it runs there, or
`none`. Before reading the backend it closes the label, and every later create
carrying a closed label is refused before it makes anything. A create begins
synchronously, first thing, in the same process-local ledger, so one of the two
is always first: `none` is final whatever order the queue delivers in. The
ledger is replica memory (ADR 0193): a new process is a new executor lease
whose queue never delivers the old lease's operations. A closed label is
forgotten after a day, longer than any create can wait in the queue. A machine
is asked only about `allocationId`, `allocationCreate` and `fill`, labels naming
one sandbox's maker: closing a shared one (a project, a purpose) would refuse
every create there. The forwarding provider sends `sandbox.byLabel` only to
executors that offered the capability on connect; an older executor is never
asked and keeps today's rule. A member's This machine (local trust, never
asked) does not offer it. From this release a server drops an offered
capability it does not know instead of refusing the whole offer, so an
executor newer than its control plane still connects; control planes are
upgraded before their workers.

**Only an Allocation's own sandbox carries `allocationId`.** Each create also
carries `allocationCreate=<id>/<attempt>`: the claim numbers attempts
(`sandbox_creation_attempt`, migration 113). Today a cache fill's sandbox is
made through the fill's own Allocation and carries that Allocation's
`allocationId`. Once ADR 0372 lands, a fill's sandbox is made outside any
Allocation, labelled `fill=<id>` and never `allocationId`, and recovered by
that label.

**The creator holds its attempt.** It holds `sandbox_creation_until`, renewed
every 30 seconds, lapsing after two minutes, cleared when its create returns or
throws, and records its sandbox only while it still holds it. Nobody asks the
machine before taking the attempt from its creator in one conditional update
(the hold lapsed or was let go, no sandbox recorded, the same attempt): a slow
live creator that loses that race records nothing and throws, and the next ask
finds and destroys what it made.

**Released.** Once taken, cleanup asks by `allocationId` under the maintenance
claim. One sandbox named is recorded, destroyed, and the room freed. Several
are recorded as none and all destroyed, and the room comes back only once every
one is gone; otherwise the next pass asks again (the label stays closed).
`creating` keeps the room for the next pass, however long an image build runs;
`none` frees it.

**Active.** Once taken, the next create asks about that attempt alone: `none`
proceeds with the next attempt, `creating` refuses this create as before, and
named sandboxes are destroyed, never adopted (a create that threw may have left
one half made), before a fresh one. A create stuck before attempts were
numbered (attempt 0) keeps today's rule while active. Stopping a machine's
quiet workspaces (ADR 0361) settles such a chat's create the same way, and
reads the workspace's sandbox again under its claim before stopping it.

Considered: deciding from the queue's row state and the executor's lease (it
leaks, as above), and recording each create's operation id (it still could not
fence a create already taken).

## Consequences

A control plane dying mid-create costs one cleanup pass, not the machine. Each
cleanup ask has a span with `catamorphic.allocation.id` and the answer.
Not closed: two executor processes for one machine at once (a superseded worker
still building an image while its successor answers `none`); the successor
cannot see the other's create. Cloudflare passes no labels and keeps today's
rule. A create stuck before this release (attempt 0, its sandbox without
`allocationCreate`) holds its Allocation's room while the Allocation is active,
as before; once the Allocation is released, its cleanup finds that sandbox by
`allocationId`.

A cache fill whose create was lost can use the same fence later: one create per
fill row, so it asks by its one exact pair `fill=<id>`, and the ledger closes
that pair alone. No new operation is needed.
