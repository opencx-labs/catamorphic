# 0366 — A cache fill's base arrives by Git, and the operations queue refuses what is too large

- **Status:** Proposed (amended by [0372](0372-a-cache-copy-is-made-while-the-machine-is-prepared-for-the-work-that-needs-it.md): a fill runs under the Allocation of the work it is made for; there is no fill Allocation to give back; amended by [0375](0375-bulk-bytes-never-travel-the-operations-queue.md): a seed pack is written whole on a transfer URL, and the cap is 1 MiB of control messages)
- **Date:** 2026-12-03
- **Amends:** 0187, 0257, 0334, 0344, 0353

## Context

A clustered server's control plane, held to 4 GiB, was killed for memory
about a minute after a chat closed, twice. A large repository was attached.
The chat's machine had no copy of an Environment cache, so a fill was queued
and admitted when the chat let the machine go. The fill gave its sandbox
the published revision the old way (ADR 0353 left fills on the upload): a
whole working tree checked out in the server's temp folder, a pack of it
collected in the server's memory (a 2 GiB ceiling, and up to three times the
pack held at once), every part encoded up front, and each part written as a
row of the operations queue, which left 1.2 GB of dead rows in a morning.
A fill that failed could also leave an Allocation behind: an attempt whose
replica stopped never released its own, and the next attempt released it
only after it had been admitted again, so one that failed or waited first
kept the machine held, and could keep itself out of the room it had
reserved.

## Decision

**A fill's sandbox fetches its base, as a chat's does.** It is made on the
Environment's own network, where it reaches the gateway, holding nothing.
It fetches the live revision from `<gateway>/checkout/<id>` with a grant
that ends with the command (ADR 0353), by the same function a chat's setup
uses, with the checkout command the Environment declares at that revision
(Work's own without one): a cache is filled against the tree its chats see.
Then, and only then, the sandbox is widened to the revision's setup network
for the fill command alone, and narrowed when it ended; a sandbox that
cannot be narrowed is stopped (ADR 0257). Secrets still reach only the
command's environment. The trust rule of ADR 0334 stands: a published
revision that went live, in a sandbox of its own.

**A checkout may name the project at a commit.** A fill belongs to no
session, so `workspace_checkouts.session_id` may be null: the checkout is
then served from a repository made for the request that borrows the
project's origin, bare, with no files checked out. The origin also holds
other chats' checkpoints and members' drafts, so such a checkout serves only
a commit in the history of the origin's `main`, decided when it is served,
whatever commit its issuer named. Where the origin's recorded history ends,
the walk ends: a commit not found by then is refused like any other.

**A checkout serves what its commit reaches, by Work's own check.** Git's
`upload-pack` checks that a wanted commit is reachable from what it
advertised, and makes no such check for a tree or a file asked for by its
id; the store a checkout borrows holds more than its commit. So the gateway
reads a request's wants before Git is asked. A request that wants only the
commit goes on as it is. Any other object must be one the commit reaches
(`git rev-list --objects` on the source, walked once for that request and
ticked off against the wants, so only the request's ids are held), or the
request is answered as Git answers a commit it does not serve. A session's
checkout (ADR 0353) is served by the same code and is covered too. Only
filters that name nothing of the server's are allowed: `blob:none`,
`blob:limit` and `tree`; `sparse:oid=<blob>` is refused. A request's wants
are read up to 16 MiB, about 300,000 objects asked for at once.

**A grant that cannot be ended fails what it was for.** When revoking a
checkout fails, the delivery fails with it, for a fill and for a chat's
workspace alike: nothing widens, no setup runs and no agent starts while a
token that reads the base may still be live. The grant still ends by
itself, a minute past its command's timeout.

**Where a sandbox cannot fetch, the base is uploaded, a part at a time.**
The rule is a chat's: a host that serves its sandboxes no gateway uploads;
Work's own fetch failing uploads and says why in the log; a command the
Environment names is never replaced, and is refused where no gateway is
served. The upload reads from the same borrowing repository.

**Nothing sized by a repository is held whole.** Git writes a seed pack to
a file; its builder answers the pack's size, its object count and a
generator that reads and encodes one 3 MiB part when it is asked for, into
one buffer. The session's own work (ADR 0344) travels the same way. A pack
of any size can be built and sent.

**The operations queue has a cap.** One operation, or one receipt, holds
at most 24 MiB of JSON before sealing (`REMOTE_OPERATION_MAX_BYTES`). More
is refused before any row is written, with an error naming the operation's
kind and its size; an executor refuses to send such a receipt and reports
the operation as failed in the same words, so its caller hears at once. The
number is what travels whole today: a preview's request or response body
(16 MiB, 21.4 MiB as base64) and a member's personal files (16.7 MiB as
base64); a seed part and a save's chunk are 4 MiB. Two more sends are whole
and have no bound of their own, so 24 MiB is now their limit: a deployment's
workspace files, uploaded in one operation to a machine that takes no
archive, and an app build's source files. A command's result is never
refused for its size: the command ran, so output past what a receipt holds
is trimmed by its executor, keeping its end and saying how much was left
out, where failing the operation would have its caller run it again.

**A fill holds nothing once it ends, and nothing before it begins again.**
Every Allocation rooted at a fill is released in the transaction that
claims an attempt, so before anything can fail or wait and never under a
run that still holds the claim, and when the fill reaches any ending:
published, failed, joined to another, out of attempts, or waited out.
Machine preparations follow the same rule, and a preparation's run writes
only to the attempt it claimed.

Considered: adding the gateway to the setup network (the base and the
setup's hosts reachable at once, against ADR 0257's order); a grant that
names a session made for the fill (a session nobody talks to, with a copy
checked out for it); streaming the pack straight from Git to the uploads
with no file (the object count is needed before the first part, and a
failure half way through Git would follow parts already sent); a cap of one
seed part (it refuses previews and personal files, which are not in parts
yet).

## Consequences

- A fill of a large repository costs the control plane a child process and
  a few megabytes, and the queue a few small rows.
- A sparse or blobless Environment fills its cache against that checkout. A
  fill used to get every file: a fill command that reads files outside the
  cone must have the Environment's `checkout` fetch them.
- A fill's sandbox starts on the Environment's network, not the setup's. It
  holds nothing then, and the setup's hosts are reached only by the command.
- `gatewayUrl` is asked without a `sessionId` for a fill.
- An attempt whose sandbox creation fails without an answer still keeps its
  reservation, as every uncertain creation does: nothing proves the machine
  made no sandbox, so that room is not a fill's to give back.
- A project checkout makes its repository again for each request (an origin
  lookup and an ancestry walk): a blobless checkout pays that for each lazy
  fetch.
- An executor older than this change still fails a command whose output
  passes the cap, with the error that names it.
- Follow-up: previews, personal files, deployment workspaces and app build
  sources in parts, so the cap can come down to a seed part's size.
