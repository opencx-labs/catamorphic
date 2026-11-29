# 0208 — Workspaces keep what members build: setup and volumes

- **Status:** Accepted (amended by [0257](0257-setup-has-its-own-network.md): `setup` is an object with its own network, and runs again when the workspace's base moves; by [0324](0324-workflows-run-commands-in-a-chats-workspace.md): setup can be a workflow, which since [0355](0355-hooks-are-triggers-a-waited-event-and-setup-asks-before-it-replaces.md) binds `session.workspace-setup` in its own source; by [0332](0332-commands-run-apart-from-the-agent.md): where commands run apart, setup and volumes belong to the command container; by [0334](0334-read-only-caches-only-a-trusted-fill-writes.md): read-only caches that only a trusted fill writes; by [0336](0336-disk-is-a-resource-work-manages-on-machines.md): images, sandboxes' Docker data and other leftovers of Work's go once unused, volumes keep their retention)
- **Date:** 2026-10-06
- **Refines:** 0173, 0176, 0184

> Setup also runs in a desktop chat's own worktree: [ADR 0215](0215-a-chats-own-worktree.md).

## Context

Each chat gets its own sandbox, released after it idles (ADR 0173). An image
holds a team's toolchain (ADR 0176), but every new workspace still installed
the project's dependencies from nothing, re-pulled its Docker images, and lost
a member's own tools. A persistent machine bought nothing beyond its image
cache.

## Decision

**Setup.** An Environment's `setup` is a shell command run in the project
folder of every new workspace, and again when the command changes, after
secrets and personal files are in place and before the turn
(`setupTimeoutMinutes`, default 30). A member may add their own `setup` in
`.work/personal/environment.json`; it runs after the Environment's, only in
their own chats where personal credentials are allowed. Output goes to
`.work-session/setup.log`, the chat shows that the workspace is being set
up, and a failure is told to the agent with the end of the log; the turn
goes on.

**Volumes.** An Environment's `volumes` name directories that persist on the
machine for each owner (a member, or the project for its own chats) and
project: `{ "pnpm": "~/.local/share/pnpm/store", "docker": { "path":
"/var/lib/docker", "exclusive": true, "sizeMb": 20480 } }`. `~` is the
sandbox user's home. A volume is mounted into every sandbox of its owner on
that machine. An `exclusive` volume, such as a Docker data root or a
database, is mounted into one sandbox at a time: placement records which, and
a sandbox that starts while it is held gets an empty temporary one and is
told. A released workspace on the machine that still holds it and runs
nothing is destroyed first, so a chat readmitted right after it idled gets
its volume back. Machines advertise `volumes`; local-process supports only
paths under `~`. A machine forgets volumes nobody used for 30 days
(`WORK_VOLUME_RETENTION_DAYS`) and a member's volumes when a pooled machine
is reset (ADR 0205).

Considered: a Dockerfile build context with the lockfile, so images hold
dependencies (every lockfile change rebuilds every machine's image), and one
persistent home per member (concurrent chats would share and break it).

## Consequences

The second workspace on a machine installs from warm caches and reuses its
Docker images. Volumes hold whatever the owner's code writes there,
credentials included, and stay on that machine only. Moving to another
machine starts cold.
