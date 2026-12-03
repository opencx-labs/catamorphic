# 0369 — Placement says why, and a machine that does not connect is noticed

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0167 and 0258 (what a host answers when it places work), 0349 and 0364 (a machine that never connects, and one stopped outside Work), 0350 (the install script)

## Context

On a clustered server that makes one machine per pull request chat, an
Environment asked for 57,344 MB of memory and 81,920 MB of storage. Its
machine type offered 47,442 MB, and its container backend reserves no
storage. The machines came online, no chat was ever placed, and each first
turn failed after the 30-minute machine wait saying only that no machine
came online. The host's `EnvironmentProvider` answered `undefined` both for
"no machine is online" and for "the machine that is online can never run
this", and admission read both as a wait.

The same day five machines were created in a subnet with no route to the
server. Work showed and logged nothing while they sat in `starting`; the
policy pack's `replaceNeverEnrolled` replaced them after 20 minutes with
machines that failed the same way, for ever. And a machine someone stopped
on its platform by hand was lost after five minutes, destroyed and made
again cold, though its disk and its chats' workspaces were intact.

## Decision

**A host answers where work runs with one of four things.**
`EnvironmentProvider.get` returns an `EnvironmentPlacement`: `placed` on a
machine; `absent` (nothing online and open to the work can take it yet, and
one may come); `full` (a machine that can run it has no room now); or
`incompatible` (machines open to the work are online, none can ever run it,
and no other will come). `undefined` and the thrown capacity error are gone
from the contract. `absent` and `incompatible` carry the machine judged
(the narrowest open to the work, then the fewest reasons), how many were
judged, and each requirement it does not meet in words: "It asks for 57,344
MB of memory and this machine offers 47,442 MB".

**What "can never run it" means.** A machine is judged against what the
work needs. What other work holds (workspaces, CPU, memory, disk in use, the
disk floor) is "not now": `full`. What the machine is (a memory or storage
ceiling, a limit its sandboxes cannot enforce, a missing capability,
isolation, trust) is "never on this machine". Three things are neither: a
machine of another pool, one that does not take this kind of work (a
control plane kept for workflow runs), and one its owner has not signed in
on yet where the work runs on a sign-in. Those are not open to the work,
and are not judged.

Work is `incompatible` when every machine online and open to it can never
run it and no other will come. Another may come when a machine Work knows
could run it and does not serve now (offline, stopped, resuming, being
reset, not signed in), or when the machines online are shared and the host
makes machines for waiting work. No other comes when one of the machines
online is the work's own (its chat key's or its person's machine: the one
the host makes for it), or when the host has no machines hook. Two examples:

- A chat's own machine is too small. The chat waits while its machine is
  made, as before, since nothing is online to judge. The moment that
  machine enrolls, admission refuses with `EnvironmentIncompatibleError`
  naming it and what it lacks; the wait ends and the turn fails saying so.
- A small shared machine is online, and the host's plan sizes a machine
  from waiting work (`sizeFor`). The work waits: its wait row is the only
  demand the plan reads, and it still carries the requirements a sizing
  plan uses. The wait also carries why the machine online does not fit,
  shown while it waits and in the failure if no fitting machine comes.

Admission writes no wait for `incompatible`, and a wait already there is
cleared by the refusal. A provider over a fixed set (`defineStaticEnvironments`)
answers `incompatible` whenever bindings match the pool and none fits.

**A machine that does not connect says so.** Five minutes after its
platform made it (a healthy first boot connects in a minute and a half, a
slow one in five), a machine still `starting` gets a notice and one log
line: when it was created, that its worker has not connected, and what its
platform reports, from one `describe`. The install script first calls
`POST /api/workers/hello` with the enrollment code, before it installs
anything; Work records that on the machine. So the notice tells "nothing
from it reached this server: it has no route to the server's public URL"
from "its install reached the server, so the install is slow or failed". The
route answers 204 whatever the code. The notice is said once, and again
only when a hello arrives after it. How long a machine has been starting is
counted from when its platform made it, not from when Work first asked.

**Replacing a machine that never connected is bounded, in the policy.**
ADR 0364 keeps that decision in `replaceNeverEnrolled`; it stays the one
owner. Work counts, per name, the machines in a row that were destroyed
having been noticed and never connected, and gives the next machine of the
name the count as `MachineFacts.replacedUnconnected`. The policy replaces
while the count is below `attempts` (default 1) and keeps the machine after
that, with its notice. Revoking a machine that never enrolled now destroys
it, so the plan makes it again once the cause is fixed.

**A machine stopped outside Work is started.** When `describe` reports an
unreachable machine `stopped` and the plan wants it running, Work makes it
`resuming` and calls `start`, leaving everything it holds as after a
reboot. Nothing is retired. A hook with no `start` gets a notice, and the
machine is lost at its limit as before.

Alternatives. Failing whenever an online machine cannot run the work would
break hosts that size machines from waiting work. Carrying the
never-connected count inside one pass does not work: the plan names a
machine again only in the pass after it is gone. Marking a hand-stopped
machine's workspaces `stopped` needs a save that cannot run on a machine
that is off.

**Proposed, not built: a hook says the largest machine it can make.** A
machines hook could declare `largest: { cpuMillis, memoryMb, storageMb }`.
Publishing an Environment that asks for more would then be refused at
publish, before any chat waits. It needs a place in publish validation and
a rule for hosts with several machine shapes, so it is left for its own
decision.

## Consequences

A requirement no machine can meet fails in seconds with the number that is
wrong. Custom `EnvironmentProvider`s return the new type (breaking). The
compatibility reasons read as sentences; code matching the old strings must
change. A pool that mixes machine sizes on a server with no machines hook
now refuses oversized work at once. Hosts with their own install script
should call the hello route, or their unconnected machines always read as
"no route". Migration 111 adds `placement_waits.unfit`, three columns on
`work_machines`, and `work_machine_unconnected`.
