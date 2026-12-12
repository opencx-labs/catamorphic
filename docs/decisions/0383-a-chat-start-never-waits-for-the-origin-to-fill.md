# 0383 — A chat start never waits for this machine's copy of the origin to fill

- **Status:** Proposed (amends 0356, 0376)
- **Date:** 2026-12-12

## Context

A replica with no persistent disk starts with an empty copy of each
project's origin (ADR 0356's cache). In production, a project whose origin
held about 4 GB of packs in Postgres made every chat start for about 30
minutes after a deploy wait for that copy to fill: lending the origin to
the project mirror gathered `main`, which installed every pack, one 8 MiB
part at a time, under the cache's lock; keeping the pin in the origin
(ADR 0376) asked the copy whether it held the pinned commit, which
refilled it again, behind the same lock. Starts passed their five-minute
deadline and kept queueing, since nothing stopped when a start was
abandoned, and `git index-pack` on every core slowed lease renewals and
requests.

## Decision

- **Lending is never a wait.** `RemoteBackend.readyToLend` (optional)
  says whether this machine can lend `main` now. An object-store origin
  answers yes only when its copy holds `main` and no refill it started is
  still running. Otherwise it starts one refill in the background, at most
  one per project in the process, and answers no. `lendToMirror` then
  returns at once, and the mirror fetches from the code host what it needs:
  one commit with `history: "none"`.
- **A mirror that borrows nothing keeps nothing in the origin.**
  `keepInOrigin` returns when the repository it reads from has no
  alternates. Such a pin holds everything it reaches, so nothing of it is
  read through the origin, and ADR 0376's reason to keep it there does not
  apply. Once the origin has been lent to the mirror, pins are kept as
  before.
- **A start that stops, stops.** The start's `AbortSignal` goes through
  `SessionWorkspaces.fetch` and `defaultBase` to lending, `fetchIntoMirror`
  and `keepInOrigin` (`withOrigin`'s new `options.signal`). Waits for the
  mirror's and the cache's locks end on abort, and the waiter's work never
  runs. A fetch's Git runs in a process group of its own, killed whole, so
  its HTTP helper and connection go with it. A refill that others may be
  waiting for runs on. A stopped `defaultBase` throws instead of falling
  back to the project's own `main`.
- **A refill costs less.** Pack parts are read four ahead, in order, so an
  install holds at most five parts and four database connections. Git
  indexes them with up to four threads (half the cores), below this
  process's priority. `PostgresObjectStore.get` reads `bytea` as base64
  text and returns Node's buffer with no further copy: about 30% faster
  than hex for an 8 MiB part. node-postgres cannot read binary results (its
  protocol parser decodes every value as UTF-8), so binary format was not
  an option.

Considered and left out:

- **Holding the mirror's lock only around the ref update** (fetching
  outside it): the mirror's pin path is being changed elsewhere, and its
  waits are now abortable.
- **A lock per pack instead of per cache:** readers of what is installed
  already take no lock, and a caller that needs a missing object cannot
  know which pack holds it before that pack is indexed.
- **Recording the chat first and fetching its base at its first turn:** a
  larger change, left for later.

## Consequences

A chat start on a cold replica costs the code host one commit's files and
never touches the copy, which fills in the background. The first starts
after a deploy store nothing in the origin for their pins. Until a start
lends, the mirror keeps its own copy of what it fetched, using more disk.
Hosts' `RemoteBackend`s need not change: both additions are optional.
