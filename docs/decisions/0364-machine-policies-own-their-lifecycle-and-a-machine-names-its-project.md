# 0364 — Machine policies own their lifecycle, and a machine names its project

- **Status:** Proposed
- **Date:** 2026-11-30
- **Amends:** [0349](0349-machines-are-decided-and-made-by-host-code.md) (where machine events go), [0360](0360-warm-spares-and-a-shared-cache-store-are-host-code.md) (the `machines-policies` pack)

## Context

The `machines-policies` pack had producing policies (`onePerPerson`,
`onePerChatKey`, `onDemand`) and free-standing modifiers (`stopWhenIdle`,
`destroyStoppedAfter`, `dropWhenIdle`) that acted on every machine planned
before them unless scoped with `only`. The pack's own example combined
`onePerPerson` with `destroyStoppedAfter({ days: 14 })`: a person's machine
stopped two weeks was destroyed and made again from nothing, losing that
person's Claude Code and Codex sign-ins, volumes and images, though a
sign-in needs a machine that persists. A deployment adding desks beside
pull request review machines would have destroyed every desk after the
reviews' three stopped days.

Machine events were recorded only for projects named in a machine's
principals. A person's machine is `for: [{ user }]`, so its events reached
no project: a project's workflows could not hear that its people's
machines stopped, started or ran short of disk.

## Decision

**Each producing policy owns its machines' lifecycle.** The free-standing
`stopWhenIdle`, `destroyStoppedAfter` and `dropWhenIdle` are removed;
composing policies never changes what another policy's machines do.
`replaceNeverEnrolled` stays: it is a safety rule for every machine.

- `onePerPerson({ stopWhenQuietMinutes? })` stops a person's machine once
  nothing on it has been in use that long. It has no destroy option: the
  machine goes only when the person no longer qualifies (left the role, or
  their account is disabled).
- `onePerChatKey({ stopWhenQuietMinutes?, destroyStoppedAfterDays?, keep? })`
  stops a key's machine when quiet and drops one stopped that many days.
- `onDemand({ idleMinutes, keep })` keeps owning its idle drop; spares keep
  their own rules (never stopped: idle by design).

Quiet is `MachineFacts.quietSince`, which replaces `idleSince`: since when
nothing on the machine has been in use, while it serves or drains. A machine
holding only quiet or stopped workspaces is quiet (ADR 0361), so a person's
machine stops with their workspaces kept. Work that must run on one machine
carries `WaitingWork.machine` (its name, or null): a chat whose workspace is
stopped there (ADR 0361) or a sign-in begun on it (ADR 0363). Every
policy treats it as wanting exactly that machine: a stopped machine it names
is planned running, and no policy makes another for it. `takes()` honors it.

**A machine names the project that accounts for it.**
`DesiredMachine.project` (a project id) is stored on the machine
(`work_machines.project_id`), read back as `MachineFacts.project`, and
carried on `MachineEvent.machine.project`. A machine's events are recorded
as Project Events for that project and the projects in its `for`, each
once. `onePerPerson` with `role` names the role's project, `onePerChatKey`
and its spares name theirs. A change of `project` alone needs no reset: it
grants nobody access. There is no foreign key: the plan is host code, and
naming a project that does not exist only means no project hears it.

Alternatives: keeping the modifiers with a required `only` still let one
forgotten scope destroy desks; recording a person's machine events for
every project the person belongs to would broadcast one person's machine to
projects that do not account for it.

## Consequences

A plan composes desks, pools and review machines without one's retention
reaching another. Hosts using the removed modifiers move the same numbers
onto the policy that makes those machines. A project's workflows bind
`machine.stopped`, `machine.disk-low` and the rest for its people's
machines. Hosts writing their own plans set `project` to get the same.
