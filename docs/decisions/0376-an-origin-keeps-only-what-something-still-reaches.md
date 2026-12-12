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
list what is stored; read the roots, the records of what saves in flight
took for stored last; gather what they reach in the replica's cache (a
ref or record of `main` whose commit is in neither the listed packs nor
those taken off the list stops the run, naming the ref, before anything
is rewritten or removed); write one pack of it (marked as a compaction's);
take older packs off the list after recording when and with what
description (`retired/<id>`), their parts removed 4 hours later, after any
reader that listed them, and only once nothing a ref names may be held
there alone; remove single objects older than the grace period (24
hours), keeping `main`'s program single for replicas that read it with no
pack. A new `epoch` is written at the end, so caches drop what the store
no longer lists. A mark (where a snapshot's history ends) outlives its
commit by a week: the first run that finds the commit gone notes when, a
run a week later removes it. A run whose roots are the last one's and that
finds nothing written since rewrites nothing. A repository on disk is
repacked by Git (`repack --cruft -d`, then `prune`; unreachable objects
older than the grace period expire), with the database's roots as refs
under `refs/work/retained/` only while it runs, and skipped when its refs
and roots are the last run's, nothing is loose and one pack holds all. A
person's own folder as an origin is never touched.

**Safety, by construction.** A compaction deletes only what was nobody's
for a whole interval: a single object nothing reaches goes only when the
previous run also found it unreached, written at the same time, and every
deletion is conditional on the key's write time as it deletes
(`ObjectStore.deleteIfOlder`: one statement in Postgres, a HEAD then the
DELETE on S3). A save writes again whatever it needs that no root reaches,
which makes it new: an object already stored is rewritten, a snapshot is
stored again with its mark, and a commit is taken for stored only when
the store holds it and a ref, `main` or a record of `main` reaches it (an
ancestry, asked of Git once for every ref). Before it asks, the save
records the commit under `holding/<id>`, removed when its `withOrigin`
ends (after its ref moved), or by a compaction once older than the grace
period: a compaction reads these after every ref, so a ref that reached
the commit and goes before the save's own moves leaves it kept. Nothing a
save decides depends on a replica's cache, so a save is never stored
again because a compaction ran meanwhile. A pack a save may still be
moving a ref to (listed within the grace period) has its tip and bases as
roots. A cache brings itself up to the store before a save, in place: the
compaction's pack installed (the compacting replica keeps the one it
wrote), then the files of packs no longer listed and of packs gathered
from single objects before the run began removed. A copy borrows from the
cache its commit was made readable in, and a reader that listed a pack
whose description is gone lists again. On disk, an object written again is
touched, as Git does; a save holds its origin (in the process) from its
first write until its `withOrigin` ends, which covers the ref it moves, and
each compaction phase runs with no save under way. Git keeps a `shallow`
line as long as its commit. A seeded stress test interleaves saves,
reviews, drafts, pins and closes with compactions paused inside their
deletions, often to write again the very object about to go, and a pin
written across a whole compaction while the only other pin of its commit
goes, on three replicas and on disk, and checks after every compaction
and every step that stores that every ref and root reads whole from a
replica with nothing on its disk.

**Roots, from one place.** Every ref of the origin, whatever its name
(`main`, branches, `refs/sessions/*`, drafts `refs/work/drafts/*`,
checkpoints and every other `refs/work/*`), and the records of `main`'s
tips (`followed/`, `history/`, ADR 0371) are roots without being named. A
new kind of ref is a root by being a ref. Every pin the project mirror
makes for a chat (`refs/work/{base,move,previous,compared}/<session>` on
each replica) is received into the origin, what it lacks of it copied, as
`refs/work/pins/<session>/<kind>` (one ref per commit compared,
`compared/<commit>`): Git fetches nothing it can already read through the
origin and counts what the mirror's own refs reach as held, so a pin may
read objects only the origin keeps, whoever wrote them. All of a
session's go when it is released at close. A chat pins its base before
it is recorded: a sandbox chat stands on it before its record is
written, and a native chat reads it at its first turn, after. So its
start holds its pins on the replica making them until its record
commits, and the record keeps them from then until the chat closes. A
start certainly not recorded (its transaction never committed) gives
back what it pinned and the ref its base published; one whose COMMIT
failed may be recorded all the same, so it gives nothing back. A pin is
written only once the origin keeps its commit, and a fetch reads no pin
(ADR 0380). Before it fetches, a replica forgets from its own mirror
every pin the origin does not hold at the same commit (another replica
moved the chat on), and the pins of chats the database records as
closed, and of chats it has no record of that no start there holds (one
a stopped process left). That set of starts is held in the process, and
is complete only because each process has a mirror of its own on its own
disk: project storage shared by several instances would forget the pins
of another's starts again. A mirror made before pins were kept in the
origin drops every session's pin once, and fetches it again, kept, when
a session needs it (ADR 0380). The database's roots are one query,
`originRootsInDatabase` (`packages/core/src/services/origin-roots.ts`),
over typed lists of columns and JSON paths. A test fails for a column
shaped like a commit id (`commit`, `checkpoint` or a `sha` in its name, or
40 or 64 characters wide) that is neither a root nor named as something
else, and for a listed one with no test of its own. SHA-1 and SHA-256 ids
are both roots; an object-store origin (SHA-1 only) leaves a SHA-256 root
out with a warning.

- kept while their row lives: `deployment_artifacts.commit_sha`,
  `workflow_runs.provenance->commitSha`, result items' `commit` (ADR 0323:
  workflows, the project MCP and parent agents read results after a chat
  ends), `workflow_enablements`,
  `watchers`, `trigger_definitions`, `trigger_definition_scans`,
  `published_revisions.commit_sha` and `previous_commit_sha`,
  `app_versions` (through `apps`), `session_artifacts` and
  `session_artifact_revisions`, `project_events.at_commit`,
  `environment_cache_archives`, `environment_cache_fills`,
  `machine_preparations`, `project_sandboxes` (each `commit_sha`);
- a chat's own, kept while it is open and for 7 days after it closed:
  `agent_sessions.base_commit_sha`, `workspace->commit`,
  `workspace_move->commit`, `agent_turns.checkpoint_before`,
  `checkpoint_after` and `workspace_before->commit`,
  `workspace_checkouts.commit_sha`. Closing ends a chat
  (ADR 0173): its ref goes, nothing continues it, a closed chat is not
  forked (the API answers 409), its transcript stays readable as text, and
  what it published is on `main`. A turn's diff in a chat closed longer ago
  is not shown from the origin.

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
then removes them; it is idempotent. The first boot records in Postgres
where the deployment's bytes are (a store of their own, named by a mark
written into it, or Postgres), written only on what it read, so of two
first boots with different buckets one wins; a replica configured
otherwise refuses to start. Postgres moves to a bucket when the replicas restart with one; back
is not supported. PGlite keeps origins on disk.
`POST /_work/operator/origins/compact` compacts one project now.

## Consequences

An origin's size follows what is live, not what was ever written, and a
replica's refill installs one pack. `ObjectStore` gains `entries()` (keys
with size and write time): a breaking change for host stores. A chat
closed over a week ago loses its unpublished commits. The bytes store's
fallback read stays until a later change drops it. Cloudflare Artifacts and
Daytona origins are not compacted. What remains open: on S3 a write
that lands between a deletion's HEAD and its DELETE, of an object nobody
reached for a whole interval, is lost; Postgres checks and deletes in one
statement.
