# 0375 — Bulk bytes never travel the operations queue

- **Status:** Accepted
- **Date:** 2026-12-07
- **Amends:** 0207, 0343, 0360, 0366 (and 0187 in what a receipt carries)

## Context

A clustered control plane reaches its machines through a queue in Postgres
(ADR 0187): one row per operation, written, rewritten and deleted once each,
stringified, sealed (ADR 0207) and base64-encoded into jsonb. ADR 0366 capped
a row at 24 MiB, and bulk content still travelled through it: a save's pack
as up to 512 command receipts of 4 MiB, a session's seed pack as 3 MiB
uploads, every file set an `upload` sent whole (capability snapshots, app
builds, personal files, previews), and every `download` answered whole. A
benchmark measured `remote_operations` at 1.2 GB on disk with two live rows,
dead TOAST from large payloads, and several copies of each payload in the
server's heap at once.

## Decision

**The operations queue carries control messages only.** Anything sized by a
repository, a file set or a build moves on a one-time transfer URL, streamed
through the request itself between this process's disk (or the host's cache
store) and the machine that needs it: never held whole in the server's heap,
never written to a Postgres row. The operation carries the URL, sealed, and
the sha256 and length of the bytes.

- **One mechanism.** ADR 0360's cache archive transfers become the general
  one: a `transfers` table (the hash of a 256-bit token, a direction, the
  most it carries, an expiry, what passed) and one route,
  `PUT|GET /api/transfers/:id`. A cache archive's transfer reaches the
  host's store from any replica. Every other transfer is held in memory by
  the process whose operation waits on it, as working state of a request it
  serves (ADR 0193).
- **Saves.** The snapshot leaves the pack in the sandbox's Git directory as
  it is; `file.read` has the machine PUT it, and the controller pipes the
  request body into `ReceivedPack.receive` (`receiveSandboxPack`, the one
  seam of a save's receiving side) with backpressure. Native Git checks
  every byte; the machine's digest must match what arrived.
- **Restores.** A seed pack is one file: `file.write` has the machine GET it
  from the controller's disk into its own, check it, and write it into the
  sandbox, where `git index-pack` reads it.
- **Uploads and downloads.** `uploadFiles` on a remote machine always sends
  its files as one stream (Work's own length-prefixed format, both ends one
  release); `downloadFile` always comes back on a PUT. Capability
  snapshots, app builds, personal files, previews and runner bundles take
  this road unchanged at their call sites.
- **Providers.** `SandboxProvider` gains optional `readFile` and `writeFile`
  streams. The forwarding provider implements them with transfers;
  `readSandboxFile` and `writeSandboxFile` read and write through commands
  and uploads, a part at a time, where a provider has neither. In-process
  providers (the desktop's local-process and microsandbox) take that road,
  as their saves and restores did, and never touch the queue.
- **Authority, as tight as an operation's.** A transfer is bound to the one
  operation that carries it in the transaction that queues it, with that
  operation's executor and lease. It is claimed once, in one statement,
  only while that operation is `running` under them, in its own direction,
  before its expiry (the operation's own timeout). Its token reaches only
  the machine its operation is sealed to; a lease that moves on fails the
  operation and so the transfer. A token presented before its operation is
  queued, twice, late, the other way, or after its machine restarted is
  refused. Nothing outlives the operation.
- **Replicas.** A transfer held by another replica is answered 421 before
  anything is used up, and the machine asks again on a new connection for
  up to two minutes: a balancer that spreads requests brings it home.
- **The cap.** `REMOTE_OPERATION_MAX_BYTES` is 1 MiB, and the worker
  routes' body limit with it. The largest legitimate message is a piece of a
  process's input or output: the forwarding provider writes at most 128 KiB
  (`REMOTE_PROCESS_CHUNK_BYTES`) per operation and asks for no larger reads,
  which JSON may grow sixfold where it escapes control characters (768 KiB).
  Next is a `create` with a 64 KiB Dockerfile. More is refused loudly, as
  before; a command's output is still trimmed to fit, keeping its end. A
  preview's response travels inline only below 256 KiB.
- **One release.** Worker protocol 7 is the only one a control plane
  drives: a control plane and its workers, and members' runners, must be
  the same release.

Considered: routing transfers between replicas (replicas have no addresses
of their own); staging every transfer in the host's store (a second copy,
and a store every deployment would need); keeping inline uploads under a
threshold (two roads, and the small ones were the secrets).

## Consequences

A queue row is a few kilobytes; the dead weight of large payloads is gone.
Moving 64 MiB through a save, a restore or an upload grows the server's
live memory by about 3 to 15 MiB in the tests; a `downloadFile` still
returns its whole string, once. A deployment of several replicas needs a
balancer that does not pin a machine's connections to one replica. Workers
of an older release are refused with 426 and must be upgraded with the
control plane.
