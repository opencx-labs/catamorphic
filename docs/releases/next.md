## Breaking changes

### The server needs Git 2.38 and keeps no working tree per chat

What changes: a chat on the server is a ref in its project's origin, and
the server no longer checks a copy of the repository out for it
(`projects/<tenant>/<project>/dev/session-<id>`). A chat's base moves with
`git merge-tree`, so the server stops at startup on Git older than 2.38
(ADR 0374). For embedders, `ProjectManager.openSession`, `openEphemeral`
and `currentSessionWork` are removed: use `openSessionRepository`,
`openOrigin` with `commitFiles`, and `checkpointWork`.
`seedSandboxRepository` takes `repoPath`.

What to do: install Git 2.38 or newer where the server runs; a host on
Ubuntu 22.04's Git (2.34) refuses to start until it is upgraded. Folders
an earlier version left under `dev/session-*` are removed when the new
version boots. Migration 114 records the base each turn began on.

### Workers upgrade with the control plane

What changes: saves, restores, uploads and cache archives travel on
one-time transfer URLs instead of the operations queue (ADR 0375,
migration 115). A worker of an earlier release is refused with 426.

What to do: upgrade every worker together with the control plane. With
several replicas, use a balancer that does not pin a machine's
connections to one replica.

### Object stores list their entries, and origins are compacted

What changes: `ObjectStore` gains `entries(prefix)`, each key with its
size and write time (ADR 0376). Once a day each project's origin drops
what nothing reaches and was written over a day ago; a chat closed over a
week ago loses the commits it never published. A server on network
Postgres may keep Git objects in an S3-compatible bucket
(`WORK_ORIGIN_BUCKET`).

What to do: a host with its own `ObjectStore` adds `entries()`. With
`WORK_ORIGIN_BUCKET`, set the same bucket settings on every replica.
