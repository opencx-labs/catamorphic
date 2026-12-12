# 0380 — A mirror pin stands only where the origin keeps it

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** [0376](0376-an-origin-keeps-only-what-something-still-reaches.md)

## Context

A replica's project mirror borrows the origin's objects through its cache
(ADR 0356), and pins what chats stand on. Since 0376 the origin keeps
each pin as `refs/work/pins/<session>/<kind>`, and a compaction removes
whatever no root reaches; the cache drops what it removed the next time
it is used. A mirror ref that names something the origin no longer keeps
then names objects that are gone, and the next fetch into that mirror
fails: in production, chat starts on force-pushed pull requests failed
with `Could not read <commit>` and `could not parse commit <commit>`.

Reproduced, the cause was a pin left behind: one replica pinned a
pull request's head whose parent it read only through its cache (and the
origin's repair of snapshot histories had dropped its boundary there),
another replica moved the chat on, so the origin's pins moved and the
first replica's did not, and a compaction removed the parent. The same
holds for a pin written before the origin kept it, when the process stops
in between or two writes of one pin interleave. Git's fetch then walked
that pin twice: to negotiate, and to check whether the update was forced.

## Decision

**A mirror ref names only what the project's origin keeps, with a
history that ends no deeper than the origin's.** By construction:

- **One write step.** `pinInMirror` fetches the commit as `FETCH_HEAD`
  (no ref names it), has the origin keep it under the pin's origin ref,
  and only then writes the pin, from the value it had when the commit
  arrived. When anything fails, the pin is as it was. One write of a pin
  runs at a time in a process.
- **A snapshot is a snapshot in the mirror too.** With `history: "none"`
  a pinned commit the mirror already held (named by its id, or read
  through what it borrows) is recorded as where its history ends, as a
  fetch of depth one records it.
- **A fetch reads no pin.** It negotiates from the project's main alone
  (from nothing, in a mirror that never borrowed main), with
  `fetch.showForcedUpdates` off: no ref is updated by it.
- **A pin the origin let go is forgotten.** Before a fetch, a mirror
  drops every pin the origin does not hold at the same commit (another
  replica moved the chat on, or released it), besides the pins of closed
  and unrecorded chats (0376). The mirror's pins are read before the
  origin's, and each is dropped only from the value read.
- **Fewer pins to keep.** A move's pin goes, in the mirror and then the
  origin, when its move settles with none pending. A mirror made before
  0376 drops every session's pin once. Release drops a chat's mirror pins
  before its origin pins.
- **Loud, not healed.** A fetch that fails on a missing object logs which
  of the mirror's refs reach it. The compaction stress test pins in
  mirrors and checks, after every compaction, that every mirror ref reads
  whole.

Checking every pin's history against the origin before each fetch was
considered: it costs a walk per pin per fetch, where comparing pin names
and commits costs one listing.

## Consequences

- A mirror on a cluster converges on the origin at each fetch: a pin
  another replica made stale goes before it can stop one.
- A fetch tells the remote only that the mirror has the project's main.
  With `history: "whole"`, a long-lived branch therefore downloads its own
  commits again on each fetch, at a cost that grows with the commits it
  has on top of main; a pull request's new head downloads what its older
  heads already brought. With `history: "none"` one commit arrives either
  way.
- A pin an earlier release damaged is not repaired: a fetch no longer
  walks it, and it goes when its chat moves or closes, or with the mirror
  (a restart with an empty data directory).
- The set of pins a process holds is complete only because each process
  has a mirror of its own (0376); a mirror shared between instances would
  need its writes ordered across them.
