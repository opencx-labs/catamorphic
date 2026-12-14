## Breaking changes

These changes need a coordinated upgrade: the control plane, its workers
and members' desktops move to this release together.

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
migration 115), sealed end to end with a key derived from the server's
auth secret, so no new setting is needed. A worker of an earlier release
is refused with 426, and members' desktops connected before the upgrade
are asked to update when they reconnect. A file asked for whole is capped
at 24 MiB. Up to 16 replicas are supported.

What to do: upgrade every worker together with the control plane. A
balancer in front of the replicas must allow request bodies at least as
large as the largest transfer (packs reach 1.5 GiB), must not buffer
requests or responses for `/api/transfers`, and must not use session
affinity. A replica relays a transfer to the one that holds it: with more
than one replica, set `WORK_REPLICA_URL` on each to an address the others
reach (not the public URL).

### Object stores list their entries, and origins are compacted

What changes: `ObjectStore` gains `entries(prefix)`, each key with its
size and write time, and `deleteIfOlder(key, before)`, which must not
delete a key last written at or after `before`, checked as it deletes; a
host that supplies its own store no longer compiles until it adds both
(ADR 0376). Once a day each project's origin drops what no ref, open
chat, result or other record reaches and that was written over a day ago.
A single object goes only when two runs at least that long apart both
found it unreached and unwritten, so the first run after upgrading removes
no single objects. A run that finds a ref or a record of `main` naming a
commit the origin does not hold stops and removes nothing, logging
"Compacting the origin of project <id> failed: The project's origin does
not hold <sha> (<ref>)". A chat closed over a week ago loses the commits
it never published, and a closed chat is not forked (409). Cloudflare
Artifacts and Daytona origins, a person's own folder, and SHA-256 origins
on an object store (skipped with a warning) are not compacted. Each
replica's first fetch into a project mirror after upgrading drops the
mirror's `previous` and `compared` pins once. A server on network Postgres
may keep Git objects in an S3-compatible bucket (`WORK_ORIGIN_BUCKET` and
`WORK_ORIGIN_BUCKET_*`, or the `originBytes` hook); refs stay in Postgres.

What to do: a host with its own `ObjectStore` adds `entries()` and
`deleteIfOlder()`. When a compaction logs that the origin does not hold a
commit, remove or repair that ref and the next run proceeds. To use a
bucket, stop every replica, set the same `WORK_ORIGIN_BUCKET*` values on
all of them, start them, then call `POST /_work/operator/origins/move-bytes`
with `{}` (safe to repeat). A replica with another bucket, or none, refuses
to start, and moving back to Postgres is not supported.
