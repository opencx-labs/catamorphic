# 0369 — Placement says why, and a machine that does not connect is noticed

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0167 and 0258 (what a host answers when it places work), 0349 and 0364 (a machine that never connects, and one stopped outside Work), 0350 (the install script)

## Context

On a clustered server that makes one machine per pull request chat, an
Environment asked for 57,344 MB of memory and 81,920 MB of storage. Its
machine type offered 47,442 MB, and each new machine offered no disk to
reserve storage on. (A new machine's state folder does not exist at its
first disk measurement, and a machine's offer was fixed when it connected;
that this is what those machines hit is inferred from the code, not
observed on them.) The machines came online, no chat was ever placed, and each first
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
isolation, trust) is "never on this machine". Some things are neither. A
machine of another pool, and one that does not take this kind of work (a
control plane kept for workflow runs), are not open to the work and are not
judged. A machine its owner has not signed in on yet, where the work runs
on a sign-in, and one that measures its disk and has not reported it yet,
where the work reserves storage, are "not yet": neither placed on nor
called unfit. A machine's state folder is made before it is first measured,
so a new machine offers its disk when it connects, and a later report gives
a machine its disk without a reconnect.

Work is `incompatible` when every machine online and open to it can never
run it and no other will come. Another may always come when a machine Work
knows could run it and does not take it now: offline, stopped, resuming,
being reset, or not yet as above. Beyond that it depends on the host:

- **A host that makes machines for waiting work** (a machines hook) may
  make one sized for the wait, so the work waits, when the work is of a
  kind a made machine takes (agent work; see below for workflow runs). The one exception is the
  machine made for this chat's own key: it is the host's answer for that
  chat, and no other comes for it. A project's pool, a spare, or a person's
  own machine beside a shared pool are not that: more may be made.
- **A host that makes none** has only the machines that enrolled. "Never"
  holds when none of them could run the work by its last offer, online or
  not. A worker revoked to be enrolled again counts by its last offer. A
  machine that never enrolled cannot be known, and failing with the reason
  is right there.

Two examples:

- A chat's own machine is too small. The chat waits while its machine is
  made, as before, since nothing is online to judge. The moment that
  machine enrolls, admission refuses with `EnvironmentIncompatibleError`
  naming it and what it lacks; the wait ends and the turn fails saying so.
- A small machine of a project's pool is online, and the host's plan sizes
  a machine from waiting work (`sizeFor`). The work waits: its wait row is
  the only demand the plan reads, and it still carries the requirements a
  sizing plan uses. The wait also carries why the machine online does not
  fit, shown while it waits and in the failure if no fitting machine comes.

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
only when a hello arrives after it. The marker and the words are one write.
The script says hello with `curl`, or `wget` where an image has only that,
and says on the machine when it has neither. How long a machine has been
starting is counted from when its platform made it, not from when Work
first asked.

**Replacing a machine that never connected is bounded, in the policy.**
ADR 0364 keeps that decision in `replaceNeverEnrolled`; it stays the one
owner. Work counts, per name, the machines in a row that were destroyed
having been created and never connected, whether or not their notice was
due yet, and gives the next machine of the name the count as
`MachineFacts.replacedUnconnected`. The policy replaces
while the count is below `attempts` (default 1) and keeps the machine after
that, with its notice. Revoking a machine that never enrolled now destroys
it, so the plan makes it again once the cause is fixed.

**A machine stopped outside Work is started.** When `describe` reports an
unreachable machine `stopped` and the plan wants it running, Work makes it
`resuming` and calls `start`, leaving everything it holds as after a
reboot. Nothing is retired. A hook with no `start` gets a notice, and the
machine is lost at its limit as before. A resuming machine whose `start`
never answers is lost once it has been resuming for its loss limit and the
resume grace, so its chats continue from their last save; that holds for a
machine Work stopped too.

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
change.

What now fails at once where it used to wait, or be reported as "no
machine online": on a host with a fixed set of machines, the desktop
included, an Environment whose pool matches a machine that cannot run it.
The common case is an Environment that sets CPU or memory on a machine
that declares no such limit ("This Mac" declares none): its chats are
refused and its automations suspended with that reason, where they waited
or failed as unavailable before. On a server with no machines hook, work
too large for every enrolled machine is refused at once, as is work a
never-enrolled machine would have fitted. A queued run and a run being
recovered from a lost machine fail the same way where they used to wait.

A hook counts only for work a made machine takes. A machine the host makes
is a worker, and a worker takes agent work only, so for a workflow run a
server with a hook is one that makes none: when no control plane that
enrolled could run it, the answer is `incompatible`, and its automation is
suspended with `environment_incompatible` until one that can run it joins
(ADRs 0368, 0370). The rule reads the workloads the worker registry gives a
worker, so it follows if workers ever take workflow runs. Hosts with their own install script
should call the hello route, or their unconnected machines always read as
"no route". Migration 111 adds `placement_waits.unfit`, three columns on
`work_machines`, and `work_machine_unconnected`.
