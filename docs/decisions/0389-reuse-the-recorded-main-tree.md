# 0389 — Reuse the recorded main tree across a moving remote

- **Status:** Accepted
- **Date:** 2026-12-14
- **Refines:** [0387](0387-reuse-main-during-an-origin-refill.md) and [0388](0388-reuse-recorded-main-trees-in-the-origin-cache.md)

## Context

During a refill a shallow review fetch could reuse main only if Work
stored a snapshot and the remote default branch still named that commit.
If main had history or the remote moved, a one-file change could store
the entire tree again. Under concurrent review traffic those copies
could exhaust the replica's temporary disk.

## Decision

When opening a shallow review during refill, request the exact recorded
main alongside the requested ref. The requested ref stays first and
determines the checkout. If the host refuses the optional base, fetch the
requested ref alone. Never negotiate from another session's pin.

Keep the base locally so the review can start without waiting for the
origin's packs. For a recorded main with history, seed only its tree and
files. A shallow fetch cannot supply its parents. Only a main already
recorded as a snapshot can seed a shallow commit. During refill, remove
a boundary only when the sender actually holds the history needed to
reopen it. A base reference alone does not prove it has those parents.

## Consequences

The origin retains its existing history, pins and compaction roots.
Concurrent pushes can reuse common objects while reading their own files.
A host that cannot supply the recorded main can still transfer a full
snapshot. Existing packs age out through normal compaction.
