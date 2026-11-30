# 0362 — A chat reserves what it needs and may use what its machine has

- **Status:** Proposed
- **Date:** 2026-11-30
- **Amends:** 0100 (what `requirements.resources` limits), 0332 (the command container's ceiling)

## Context

An Environment's `requirements.resources` (`cpuMillis`, `memoryMb`) was two
things at once: what admission reserves against a machine's budget, and the
sandbox's hard limit (the container backend's `NanoCpus`, `Memory` and
`MemorySwap`; microsandbox's VM CPUs and memory). On a machine that serves one
person, their chats compete for a budget that person owns anyway. With 4 CPUs
per chat on an 8-CPU machine, two chats fit and each is held to 4 CPUs even
when it runs alone. Smaller requests fit more chats but starve builds.

## Decision

**`resources` is what a chat reserves; `limits` is what its sandbox may use.**

- `requirements.resources.cpuMillis` and `memoryMb` keep meaning what
  admission reserves, wherever requirements appear: an Environment, an agent
  definition's `environment.requirements`, waiting work. Usage, machine facts
  and operator listings keep showing reservations.
- New optional `requirements.limits: { cpuMillis?, memoryMb? }`, in the same
  units and under the same provider rules (microsandbox: whole cores, MiB).
  Each limit is at least its reservation; a manifest or agent definition
  naming less is refused. An agent's and its Environment's limits merge to the
  larger, like resources.
- The ceiling is decided at placement, where the machine is known, and kept
  in the Allocation's policy (`requirements.limits`; no migration): the named
  limit; otherwise, on a machine whose principals name one owner (one person,
  one project, or one project chat key; managed or enrolled by hand), the
  machine's whole reported budget; otherwise the reservation, as before. It
  is never above the machine's budget and never below the reservation, set
  only for what the machine enforces, and a microsandbox machine's budget is
  taken in whole cores. The host decides which machines offer their budget:
  its environment provider returns `ceiling` with the runtime binding.
- A member's own device ("This machine") keeps the reservation as its ceiling
  unless `limits` is set. Local-process machines still refuse CPU and memory.
- Sandbox creation gives the provider the ceiling (`CreateSandboxOpts.resources`
  stays the provider's hard limit); the reservation stays on the Allocation.
  The workspace's own report (`assignments.current`) shows both.
- `commands.agentResources` (ADR 0332) is unchanged: the agent container gets
  and reserves its own share; `limits` applies to the command container.

## Consequences

- A person's own machine runs one busy chat at full speed and still admits as
  many chats as their reservations allow. Chats on it may together use more
  than the machine has: the kernel shares it, and memory pressure falls on
  that one person's work.
- Shared machines behave as before unless an Environment opts in with
  `limits`, accepting that its sandboxes may contend beyond their reservation.
- An Allocation admitted before this keeps its reservation as its ceiling.
  A changed `limits` reaches a chat when its workspace is made again.
