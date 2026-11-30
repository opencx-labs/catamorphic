# 0361 A machine stops with its quiet workspaces

- **Status:** Proposed
- **Date:** 2026-11-30
- **Amends:** 0173, 0258, 0349 and 0350.

## Context

A personal development machine (a desk, one per person, made by a host's
`hooks.machines` plan) should stop when nobody uses it and come back as it
was: each chat's sandbox with its installed packages, build output and home
directory. ADR 0350 stopped a machine only once no Allocation held its
capacity, and a workspace gave its capacity back only by being destroyed
(idle release, ADR 0173). So a desk stopped only after every chat's sandbox
was destroyed, and every resume rebuilt, checked out and set up each chat
again. With `idleReleaseMinutes: 0` sandboxes were kept, but the machine
then never stopped.

## Decision

When the plan wants a machine stopped, Work stops the workspaces on it that
are quiet and then stops the machine. A workspace is quiet while no session
working in it has a queued, held or running turn, nobody used a terminal, a
preview or a workflow's command there in the last two minutes (use is
marked once a minute), and no preparation runs on the machine. Each is
taken under its maintenance claim, saved to its session branch exactly as
idle release saves it, its sandbox stopped (never destroyed), and its
Allocation made `stopped`, keeping its capacity reservation. The machine
then becomes `stopping` under its node row lock, only while every
Allocation holding its capacity is stopped. While anything on it is in use,
the stop waits and the machine's notice says so.

`stopped` joins `active` and `released` as an Allocation status (migration
103). A stopped Allocation is still its chat's one workspace, survives the
machine's stop, start and the worker's new epoch, and is never touched by
idle release. Work for its chat (a turn, a terminal, a preview, a
workflow's command) waits for that machine: the plan reads it as
`WaitingWork` with `machine` set to the machine's name and reason
`unavailable`, and only that machine takes it. Once the machine serves,
the Allocation becomes `active` under the node row lock (shared; stopping
takes it exclusively), and the work proceeds as on a kept sandbox: the
sandbox is started, including what its backend starts with it (a nested
`dockerd`), with no new checkout and no setup unless the base moved (ADR
0355).

A stopped workspace is released when its chat closes, is archived or moves
Environment; its machine destroys the sandbox once it serves again, or the
sandbox goes with the machine. It is retired with its machine when the
machine is destroyed, reset for new owners, or lost; its chat continues from
the save made when it stopped.

Plan facts replace `idleSince` with `quietSince` (since when nothing on the
machine is in use, while it serves or drains) and add `holding.stopped`.
`holding.workspaces` counts active workspaces only. In the
`machines-policies` pack the stop is `onePerPerson({ stopWhenQuietMinutes })`
(ADR 0364), which never destroys a person's machine for being stopped. An
Environment whose machines the plan stops when quiet should set
`idleReleaseMinutes: 0`, so its workspaces are kept until the machine stops.

Alternatives: destroying sandboxes before a stop (today's behavior) loses
everything a chat installed; keeping every sandbox running on a machine
that never stops costs the machine. Stopping the machine while a turn or a
person is in it was never considered.

## Consequences

A desk stops within its plan's quiet time and resumes with each chat's
sandbox as it was. Its stopped workspaces keep their reservations, so a
resumed desk has the same room for them. A chat closed while its machine is
stopped keeps a released reservation until the machine serves or is
destroyed. Hosts reading `idleSince` move to `quietSince`.
