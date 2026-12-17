# 0394 Workspace commands count as machine demand

- **Status:** Accepted
- **Date:** 2026-12-17
- **Refines:** 0258, 0324, 0349

## Context

A workflow may open a chat, prepare its checkout with `sessions.exec`, then
queue its first turn. If all workers are full the command waits, but the
machine plan sees no queued turn. A host that counts pending session actions
also misses the wait because the command is claimed before it asks for room.

## Decision

Count the chat's existing placement wait while a live workflow command waits
for that chat's first workspace. Refresh the wait on admission retries and
notify the planner when the command first needs a machine. Both the plan and
its change check use this same demand. A follower runs on the control plane
and needs no placement of its own.

## Consequences

The host sees one request per waiting chat with its usual owner, pool and
requirements. An idle chat, a canceled run and an expired command do not
keep a machine in demand. Machine size and pool policy stay with the host.
