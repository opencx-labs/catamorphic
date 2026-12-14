# 0390 — Shallow pins preserve history boundaries

- **Status:** Accepted
- **Date:** 2026-12-14
- **Refines:** ADRs 0371, 0389

## Context

A review can start after its pull request has merged. A mirror that saw
the previous main can then hold both parents of the merge through separate
depth-one fetches. When the origin tried to restore the merge's history
during that review, it wrote a full pack for each parent. A single review
could therefore store the shared tree twice.

## Decision

When the object-store origin receives a mirror pin whose tip is shallow in
the sending repository, keep the existing history boundaries. The pin
records a snapshot. Other objects the mirror happens to hold do not turn
that operation into a history transfer.

Apply this rule only to snapshot pins. A checkpoint can supply the missing
parents even when the sender inherited a shallow mark. Skipping history
restoration for all shallow sends would break that case.

## Consequences

A delayed review can use the merge tree as a base and keep the exact
requested head. Full-history transfers, checkpoints and compaction still
restore history when they have the required objects. Existing packs follow
the usual compaction and retirement rules.
