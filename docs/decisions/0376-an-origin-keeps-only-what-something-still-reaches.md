# 0376 — An origin keeps only what something still reaches, and a networked server keeps Git bytes in object storage

- **Status:** Proposed
- **Date:** 2026-12-07
- **Amends:** 0012 (object-store origins), 0356 (packs and the cache), 0371

## Context

Nothing was ever removed from an origin. Closing a chat deleted its ref;
every pack and single object it wrote stayed, and a replica with an empty
disk installed every pack ever written. A server with many chats grew its
store, its backups and its boot refill without bound. On network Postgres
all of it sat in `stored_objects` beside the database's own rows.

## Decision

**Compaction.** Each project's origin is compacted once a day: under the
replica claim `origin-compaction:<project>` (ADR 0193), renewed while it
runs; a second claim, never released, makes it due once per interval on
every replica. The desktop and every Work server run the loop
(`core.originCompaction.start()`). On an object store, in this order:
list what is stored; read the roots; gather what they reach in the
replica's cache; write one pack of it (marked as a compaction's); take
older packs off the list after recording when (`retired/<id>`), their parts
removed 4 hours later, after any reader that listed them; remove single
objects and marks older than the grace period (24 hours), keeping `main`'s
program single for replicas that read it with no pack; write a new
`epoch`. A run whose roots are the last one's and that finds nothing
written since rewrites nothing. A repository on disk is repacked by Git
(`repack --cruft -d`, unreachable objects older than the grace period
expire), with the database's roots as refs under `refs/work/retained/`
only while it runs. A person's own folder as an origin is never touched.

**Safety.** Anything written within the grace period is kept whatever
reaches it, so a save whose ref has not moved yet loses nothing; a write of
an object already stored rewrites it, which makes it new again. The listing
comes first, so a write during a run is not looked at. A pack a save may
still be moving a ref to (listed within the grace period) has its tip and
bases as roots. A run stopped anywhere leaves every reachable object listed;
the next one retires the stopped run's pack whatever its age. A replica's
cache made before the current `epoch` is renewed (a new generation) before
its next save, so it never takes an object the store removed for stored;
the old generation stays four hours for copies borrowing from it. A reader
that listed a pack whose description is gone lists again.

**Roots, from one place.** Every ref of the origin, whatever its name
(`main`, branches, `refs/sessions/*`, drafts `refs/work/drafts/*`,
checkpoints and every other `refs/work/*`), and the records of `main`'s
tips (`followed/`, `history/`, ADR 0371) are roots without being named. A
new kind of ref is a root by being a ref. The database's are one query,
`originRootsInDatabase` (`packages/core/src/services/origin-roots.ts`), and
a test fails when a column holding a commit is added without it:

- kept while their row lives: `deployment_artifacts.commit_sha`,
  `workflow_runs.provenance->commitSha`, `workflow_enablements`,
  `watchers`, `trigger_definitions`, `trigger_definition_scans`,
  `published_revisions.commit_sha` and `previous_commit_sha`,
  `app_versions` (through `apps`), `session_artifacts` and
  `session_artifact_revisions`, `project_events.at_commit`,
  `environment_cache_archives`, `environment_cache_fills`,
  `machine_preparations`, `project_sandboxes` (each `commit_sha`);
- a chat's own, kept while it is open and for 7 days after it closed:
  `agent_sessions.base_commit_sha`, `workspace->commit`,
  `workspace_move->commit`, `agent_turns.checkpoint_before` and
  `checkpoint_after`, result items' `commit` (ADR 0323),
  `workspace_checkouts.commit_sha`. Closing ends a chat (ADR 0173): its ref
  and copy go, nothing continues it, its transcript stays readable as text,
  and what it published is on `main`. A turn's diff in a chat closed longer
  ago is not shown from the origin.

**Git bytes in object storage.** With `WORK_ORIGIN_BUCKET` (and
`WORK_ORIGIN_BUCKET_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID`,
`_SECRET_ACCESS_KEY`, `_PATH_STYLE`) or the `originBytes` hook, a server on
network Postgres keeps single objects and pack parts in an S3-compatible
bucket (AWS S3, R2, MinIO); refs, pack descriptions, marks and records stay
in Postgres. Refs are small, read on every operation, and need
compare-and-swap that Postgres does exactly; bucket conditional deletes
differ between providers (ADR 0191 probes them). Content-addressed bytes
need none of that. Rejected: everything in the bucket (a request per ref
read and per history mark, and drafts depend on the provider's `If-Match`
on deletes). A byte key the bucket lacks is read from Postgres, where an
origin written before the bucket keeps its bytes until
`POST /_work/operator/origins/move-bytes` (one project or all) copies and
then removes them; it is idempotent. PGlite keeps origins on disk.
`POST /_work/operator/origins/compact` compacts one project now.

## Consequences

An origin's size follows what is live, not what was ever written, and a
replica's refill installs one pack. `ObjectStore` gains `entries()` (keys
with size and write time): a breaking change for host stores. A chat
closed over a week ago loses its unpublished commits. The bytes store's
fallback read stays until a later change drops it; every replica must have
the same bucket configuration.
