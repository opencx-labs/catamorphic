# 0383 — A chat start never waits for this machine's copy of the origin to fill

- **Status:** Proposed (amends 0356, 0376, 0384)
- **Date:** 2026-12-12

## Context

A replica with no persistent disk starts with an empty copy of each
project's origin (ADR 0356's cache). In production, a project whose origin
held about 4 GB of packs in Postgres made every chat start for about 30
minutes after a deploy wait for that copy to fill.

- Lending the origin to the project mirror gathered `main`, which read
  every pack, one 8 MiB part at a time, under the copy's lock.
- Every save then asked the copy whether a root reached what it stored
  (ADR 0376), which filled it again behind the same lock: keeping a pin,
  standing a chat on its base, and its first seed.
- Starts passed their five-minute deadline and kept queueing, since nothing
  stopped when a start was abandoned.
- `git index-pack` on every core slowed lease renewals and requests.

## Decision

**The start skips the refill, never the keep.**

- **Lending.** `RemoteBackend.readyToLend` (optional) says whether the copy
  is filled and up to the store. An object-store origin answers yes only
  when its copy holds `main`, is at the store's last compaction, and no
  refill it started still runs. Otherwise it starts one, at most one per
  project in the process, and answers no. The refill brings the copy up to
  the last compaction, reads every listed pack and gathers `main`.
  `lendToMirror` then returns at once, and the mirror fetches what it needs
  from the code host.
- **Every pin is still kept in the origin** (ADR 0376). A save never fills
  or waits for the copy. While `readyToLend` says no, it decides what it
  may take for stored from the store and from what the copy holds already,
  in this order:
  - a commit already marked as a snapshot is stored again with its mark,
    which changes nothing;
  - one `main` stood on, or that a ref names, is relied on: a compaction
    keeps every ref's and record's commit whole, or stops;
  - one a tip the copy holds reaches is relied on.

  Anything else is stored again from the repository it comes from, which
  ADR 0376 allows (a compaction drops the copies):
  - for `history: "none"`, the pinned commit's snapshot;
  - for `"whole"`, what it reaches beyond the origin's `main` when that
    repository holds `main`, else all it reaches.

  A save starts a refill only when the copy is behind the store's last
  compaction (another replica compacted), and does not wait for it. A copy
  at the last compaction that lacks the current `main` (an empty one, or
  one `main` has moved past) gets no refill from a save: saves on it decide
  from the store until a chat's start fills it, or a read misses. Reads
  (`readObject`, `hasObject`, `send`, `isAncestor`) still fill the copy in
  the foreground with what they need. A renewal retires the Git processes
  reading the copy: they answer what they were asked, and the next
  question goes to a new one.
- **A mark never cuts a commit the origin holds whole.** A cold save cannot
  tell a commit the origin has never seen (every new pull request head)
  from one it holds whole in a pack this machine has not read. Telling
  them apart would need that pack, which is the wait this decision
  removes. So it may mark a commit that is held whole, and the mark is made
  harmless:
  - a copy that holds the commit's parents never applies the mark;
  - a compaction finds every marked commit whose parents the origin holds
    (in a pack, or one at a time), gathers that history into its pack, and
    removes the mark once the pack is listed.

  The same covers a mark left on a commit whose parents later arrived from
  a repository that was not shallow.
- **A mirror pin stands only where an origin ref keeps it** (ADR 0384), on a
  cold copy as on a warm one: `pinInMirror` writes the pin only once the
  keep has run, so a start whose keep is still storing has no pin for
  another fetch's cleanup to forget. What a mirror fetched before it
  borrowed anything stays readable from it too: Work never repacks or
  prunes a mirror (`gc.auto=0` in every managed repository). An earlier
  draft of this decision skipped keeping the pins of a mirror that borrows
  nothing. It was dropped: pins kept nowhere are forgotten by the next
  fetch's cleanup, and a marker for them would let another replica's move
  leave a pin naming what nothing keeps.
- **The copy fills without a long lock.**
  - A pack is read with no lock on the copy held: Git places it whole,
    under a name of its own. Only recording where its history ends, and
    marking it installed, take the lock. Each pack is read once per
    process, however many wait for it.
  - What single objects hold is gathered outside the lock, and only placing
    the result takes it.
  - A pack a save uploads is kept in the copy only when the histories it
    was built on are there already. Otherwise it is read from the store when
    needed.

  So reading what is there, and placing what a save wrote, never waits for
  a refill.
- **A server fills few copies at once.** At most two packs, and four parts,
  are read at once in the process, across every project. After a deploy,
  or another replica's compaction, many copies want filling; the database's
  connections and the cores stay free for requests and lease renewals. An
  object found in no single object is looked for in the newest packs
  first, and every pack is read only if it is not there.
- **A start that stops, stops.**
  - The start's `AbortSignal` goes to lending, forgetting the pins the
    origin no longer keeps (ADR 0384), `pinInMirror` (its waits for the
    pin and the mirror, and the fetch), `keepInOrigin`, `setSessionBase`
    and the first turn's seed (`withOrigin`'s `options.signal`). A start
    stopped while lending waits goes no further.
  - A caller still waiting for the mirror's or the copy's lock stops at
    once, and its work never runs. One whose work has begun hears how it
    ended once it has stopped.
  - A pack being read for others runs on.
  - A fetch's Git leads a process group of its own, which is asked to stop
    (`SIGTERM`, so Git removes its lock files) and killed 3 seconds later
    if any of it is left. That includes the helper that holds the
    connection to the code host.
  - A fetch that can be stopped notes the mirror's lock files before its
    Git starts. After one whose Git had to be killed, still in its turn
    and under the mirror's lock, those that appeared since are removed,
    and no others. Lending writes into the mirror (its borrowing,
    a ref) under the same lock.
  - A save's own upload stops when its caller does: packing, between
    parts, and between single objects.
  - A stopped `defaultBase` throws instead of falling back to the project's
    own `main`.
  - A host that shuts down stops the refills too. `ObjectRemoteBackend`'s
    `close()` stops the refills it set going and every pack being read into
    its copies, and returns once they have stopped: nothing is written
    under `cachePath` after it, and no refill starts again. The Work server
    closes its origins after it stops taking requests, before its database
    goes.
  - A pack is read into a folder of its own and moved into the copy whole,
    so one stopped or failed part way is removed with its folder. Git never
    leaves a temporary pack in the copy for a later process to sweep.
- **A refill costs less.**
  - Pack parts are read four ahead, in order: an install holds at most five
    parts and four database connections.
  - Git indexes them with up to four threads (half the cores), below the
    server's priority.
  - `PostgresObjectStore.get` reads `bytea` as base64 text: node-postgres
    cannot read binary results (its parser decodes every value as UTF-8). It
    is about 30% faster than hex for an 8 MiB part. Postgres breaks base64
    into lines, so the runtime decodes into a buffer sized for the text and
    copies once into an exact one: about 30 MB held per part in flight,
    against about 48 MB as hex.

Considered and left out:

- **Fetching outside the mirror's lock**: ADR 0384's `pinInMirror` holds
  the mirror's lock for the fetch and again for the pin's write, and the
  waits for both now stop with the start.
- **Recording the chat first and fetching its base at its first turn:** a
  larger change, for later.

## Consequences

A chat start on a cold replica never touches the copy, which fills in the
background. Its cost:

- With `history: "none"`: one commit from the code host, and that commit's
  files stored again in the origin, since nothing shows the origin holds
  them.
- With `history: "whole"` (a repository Work created, a person's own
  folder): the branch's whole history from the code host, and stored again
  beyond the origin's `main` if the mirror holds it.

Until the copy has filled, saves store more than they would. A project
with no code host, whose only copy of `main` is its origin, still waits for
`main` when a chat stands on it. Hosts' `RemoteBackend`s need not change:
both additions are optional.
