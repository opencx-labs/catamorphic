# 0388 — Reuse recorded main trees in the origin cache

- **Status:** Accepted
- **Date:** 2026-12-13
- **Refines:** [0376](0376-an-origin-keeps-only-what-something-still-reaches.md) and [0387](0387-reuse-main-during-an-origin-refill.md)

## Context

During a cold start, older servers could upload a complete copy of a
repository for a small change. Each replica had to fit every copy on disk
before it could finish a refill or run normal compaction. Reusing main on
new fetches leaves the existing copies in the store.

## Decision

For a standalone snapshot, keep the locally indexed objects that differ
from a recorded main tree. A followed main is a required root of every
compaction. A session pin or an arbitrary cached pack could disappear
independently and cannot provide that guarantee.

Verify the incoming pack first. Build its local replacement in scratch
space and publish the index last. Keep the compacted pack whole. When
there is no suitable base, install the original pack as usual.

## Consequences

The cache needs space for shared files, changes and in-flight transfers.
It still reads and checks each stored pack. The store, retention periods
and data sent to other replicas do not change. Repositories with mostly
distinct content still need space for those objects.
