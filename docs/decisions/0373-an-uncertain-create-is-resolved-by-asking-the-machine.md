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
forgotten after a day, longer than any create can wait in the queue. The
forwarding provider sends `sandbox.byLabel` only to executors that offered the
capability on connect; an older executor is never asked and keeps today's rule.

**Only an Allocation's own sandbox carries `allocationId`.** Each create also
carries `allocationCreate=<id>/<attempt>`: the claim numbers attempts
(`sandbox_creation_attempt`, migration 113). A cache fill's sandbox for an
Allocation is labelled `fillFor`, never `allocationId`.

**Released.** Cleanup asks by `allocationId`, under the maintenance claim:
named sandboxes are recorded, destroyed, and the room freed; `creating` keeps
the room for the next pass, however long an image build runs; `none` frees it.

**Active.** The creator holds its attempt (`sandbox_creation_until`, renewed
every 30 seconds, lapsing after two minutes, cleared when its create returns or
throws). Once it lapsed, the next create asks about that attempt alone: `none`
proceeds with the next attempt, `creating` refuses this create as before, and
named sandboxes are destroyed, never adopted (a create that threw may have left
one half made), before a fresh one. A creator whose attempt was given up meanwhile
records nothing. Stopping a machine's quiet workspaces (ADR 0361) settles such
a chat's create the same way.

Considered: deciding from the queue's row state and the executor's lease (it
leaks, as above), and recording each create's operation id (it still could not
fence a create already taken).

## Consequences

A control plane dying mid-create costs one cleanup pass, not the machine. Each
cleanup ask has a span with `catamorphic.allocation.id` and the answer.
Not closed: two executor processes for one machine at once (a superseded worker
still building an image while its successor answers `none`); the successor
cannot see the other's create. Cloudflare passes no labels and keeps today's
rule. A sandbox an older release made for an active Allocation without
`allocationCreate` is found only once the Allocation is released.

A cache fill whose create was lost can use the same fence later: one create per
fill row, so it asks by its one exact pair `fill=<id>`, and the ledger closes
that pair alone. No new operation is needed.
