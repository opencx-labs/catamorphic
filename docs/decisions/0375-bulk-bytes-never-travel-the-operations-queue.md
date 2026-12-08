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
  release); `downloadFile` always comes back on a PUT, read on the machine
  as a stream. A caller holds a downloaded file as one string, so a file
  asked for whole may be at most 24 MiB (a preview's largest response is
  16 MiB as base64), and a larger one is refused; a caller that keeps a part
  asks for it with `maxBytes`, and the machine sends no more: an agent's
  `read` takes a file's start, `edit` refuses a file past 8 MiB, a
  runtime's failing log is read as its tail. Capability snapshots, app
  builds, personal files and runner bundles take this road unchanged.
- **Providers.** `SandboxProvider` gains optional `readFile` and `writeFile`
  streams. The forwarding provider implements them with transfers;
  `readSandboxFile` and `writeSandboxFile` read and write through commands
  and uploads, a part at a time, where a provider has neither. In-process
  providers (the desktop's local-process and microsandbox) take that road,
  as their saves and restores did, and never touch the queue.
- **Bodies are sealed.** Every body travels sealed with a key of its own,
  derived (HKDF) from a secret of at least 32 bytes the control plane's
  replicas share, the transfer's id and its direction, and carried to the
  machine only inside its operation, itself sealed to the machine's key
  (ADR 0207). Each attempt of a body starts with a version byte and a
  random 32-byte salt, and its frames are sealed under a key derived from
  the transfer's key and that salt, so a request sent again over bytes that
  changed never reuses a keystream. AES-256-GCM in frames of 64 KiB, each
  authenticated as it streams, its nonce its index, its additional data the
  version, transfer, direction, salt, index and whether it is the last, the
  last one empty. A body cut short, damaged, reordered or sealed for
  another transfer does not open. Secrets, personal files and seed packs
  stay as confidential as when they travelled inside operations, over a
  plain-HTTP link (a LAN or `.local` address) too, and nobody on the path
  can put other bytes in their place. Refusing plain HTTP was rejected:
  the desktop's LAN and `.local` links are legitimate.
- **Authority, as tight as an operation's.** A transfer is bound to the one
  operation that carries it in the transaction that queues it, with that
  operation's executor and lease. It is claimed once, in one statement,
  only while that operation is `running` under them, in its own direction,
  before its expiry (the operation's own timeout). Its token reaches only
  the machine its operation is sealed to; a lease that moves on fails the
  operation and so the transfer. A token presented before its operation is
  queued, twice, late, the other way, or after its machine restarted is
  refused. Nothing outlives the operation.
- **Replicas.** A transfer is held by the replica whose operation waits on
  it, which records in the transfer's row the address the other replicas
  reach it on (`WORK_REPLICA_URL`, by default the address it listens on).
  A machine reaches the control plane by one address, which may be any
  replica, or always the same one (no balancer, a worker that knows one
  address, a turn that moved to another replica). The replica its request
  reaches relays it to the holder as it came: still sealed, body and
  answer piped a chunk at a time with backpressure, every check (token,
  direction, operation, machine, lease) left to the holder, nothing opened,
  claimed or kept on the way, and never relayed twice. Only a holder that
  gave no address, or cannot be reached, is answered 421, before anything
  is used up; the machine asks again, up to 120 times, on a new connection
  each time, so a balancer that spreads requests still brings it home. A
  holder is a replica's worker node: one whose lease lapsed more than a
  renewal ago is gone, and its transfers are refused at once, so the
  machine stops and the next save starts clean. 502 to 504 and no answer
  are ridden out for two minutes. The balancer must not buffer
  `/api/transfers` and must take bodies as large as a pack; replicas must
  reach each other on their replica addresses, as they reach their shared
  Postgres.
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
  the same release. A worker newer than its control plane asks again
  within seconds, since the control plane is the side being updated. A
  member's runner must offer `files.transfer` to register, and the upgrade
  ends every runner's lease, so one of an earlier release registers again
  and is told to update.

Considered for a machine that reaches the wrong replica: the operation's
continuation done by whichever replica receives the bytes, through the
shared store (bytes staged a second time, and on the stock Postgres host
the store is Postgres rows); making the machine's own replica the holder
(the bytes live on the controller's replica, which cannot reach the
machine); retrying only (a worker that knows one replica never reaches
another). Relaying needs only that replicas reach each other. Also
considered: staging every transfer in the host's store (a second copy, and
a store every deployment would need); keeping inline uploads under a
threshold (two roads, and the small ones were the secrets).

## Consequences

A queue row is a few kilobytes; the dead weight of large payloads is gone.
Sealing costs one AES-GCM pass and 20 bytes a frame.
Moving 64 MiB through a save, a restore or an upload grows the server's
live memory by about 3 to 15 MiB in the tests; a `downloadFile` still
returns its whole string, once. A deployment of several replicas needs a
balancer that does not pin a machine's connections to one replica. Workers
of an older release are refused with 426 and must be upgraded with the
control plane.
