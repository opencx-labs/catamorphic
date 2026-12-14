# 0387 — Reuse main during an origin refill

- **Status:** Accepted
- **Date:** 2026-12-13
- **Refines:** [0383](0383-a-chat-start-never-waits-for-the-origin-to-fill.md), [0384](0384-a-mirror-pin-stands-only-where-the-origin-keeps-it.md)

## Context

While a replica fills its origin cache, the first shallow fetch has no
base. Keeping even a one-file change can then upload another complete
snapshot. Each copy makes the next refill larger.

## Decision

When Work stores main as a snapshot, ask for the remote's default commit
in the same shallow fetch. Keep the requested ref first. Only Work's
own main, if present in the mirror, can serve as the base for a new pin.
The next fetch can negotiate from that commit while the origin is still
filling. Keep that snapshot in the local cache once so the first workspace
can read its files without waiting for the refill. Never negotiate from
another session's pin.

An unavailable default branch must not prevent fetching an available ref.
Keep the existing fallback when the repository and Work disagree on main.
Keep the origin's write before the mirror pin and keep the existing refill
and compaction rules. Waiting for every pack would bring back the startup
deadline problem.

## Consequences

A first shallow fetch can transfer the differences between two trees.
When the default commit matches main, a small change needs only its new
objects in the store. Full-history fetches are unchanged. Old copies stay
subject to the origin's usual compaction.
