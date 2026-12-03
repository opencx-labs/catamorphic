# 0371 — An attached repository is taken one commit at a time

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0012 (what an object-store origin stores), 0044 and 0170 (how an attached repository is followed), 0178 (what the mirror fetches), 0344 (a chat's base), 0353 (what a session's copy holds), 0356 (what attach copies, and what a borrower knows)

## Context

Attaching a repository of 38,000 commits to a clustered server took 106
seconds and 10 GB of memory, and put 3.9 GB into the server's object store,
refilled to each replica's disk at every boot. Nothing on a server reads that
past: agents work at depth 1 (ADR 0353), and every reader on the control plane
needs one commit's tree or Work's own objects. Following the repository then
checked out a working tree of all of it every minute, whether or not anything
had moved.

## Decision

**For a project attached to a repository on a code host, the code host is the
record of its history.** Work's origin holds one snapshot of each commit it
read, and what Work itself wrote (drafts, session work, checkpoints). Projects
with no remote, repositories Work created, and a person's own folder keep
their whole history and work as before.

**Attach and following take the tip of the branch with no history.** The
commit is fetched (`--depth=1`) into a bare scratch repository that borrows
the origin, with no working tree and no clone, and the origin stores what
differs from the snapshot it already holds. Following asks the code host
where its branch stands (`ls-remote`) and does nothing more while that is
where `main` stands. A chat's base (a branch, tag, commit or pull request
head) is fetched the same way into the mirror and the session's copy.

**`main` is the code host's branch, provided what `main` leaves is the code
host's too.** Work never writes an attached `main` (ADR 0170), so there is
nothing to merge and no fast-forward to check. The commit `main` leaves must
be one following recorded, or one the code host serves when asked for it by
id. A `main` the code host does not have was written here: it stays, and the
project reports `diverged` until the code host has that commit. So that none
is written, `DeploymentService.deploy` itself refuses a project attached to a
repository that existed before Work.

**Where recorded history ends is one fact per commit, decided when the commit
first enters the origin and never changed.** A bare origin keeps it where Git
does, in its `shallow` file. An object-store origin keeps one mark per commit,
`shallow/<id>`, written before the commit's objects, so whoever can read the
commit can read the mark; a pack's description names the marks of its
commits, and a replica's cache writes them into its own `shallow` file before
it places what it installs. A commit already held with its parents is never
cut afterwards: another chat's commits may stand on it.

**A repository that borrows objects is told where the histories it reads
end.** Git's alternates carry objects and not the `shallow` file (run on Git
2.50: a borrower without it fails to traverse the parents), so `borrowObjects`
gives the borrower the boundary of the commits it is sent, each time. A
borrower knows only its own refs: `core.alternateRefsPrefixes` names a prefix
no ref uses, because Git otherwise walks from every ref of the lender when it
fetches, into histories the borrower was never told the end of.

**Nothing treats the boundary as an error.** In-process readers see a
boundary commit as a commit with no parents, as Git does: a log ends there and
says so (`historyEnds`), and a commit beyond it is not known to be reachable.
A draft and a `main` that followed to a later snapshot meet at the `main` the
draft last stood on. A rebase of a chat's commits needs those commits and the
new base, and nothing between two bases.

**The commits `main` stood on are recorded** (`followed/<id>`, looked up by
id and never listed; `history/<id>` for a tip `main` left whose own history
the origin holds). A later `main` does not reach an earlier one, so this
record, not ancestry, is what says a commit was published
(`isPublishedCommit`): a deployment pinned at an earlier commit still reads,
and the head of a pull request a chat started from, which is a boundary
commit too, is not mistaken for one.

**Only what changed is stored and sent.** A commit with no parents gives
Git's plain listing nothing to leave out, so each move would store the whole
tree again; the origin lists with `--objects-edge-aggressive`, as Git's own
server does for a client whose history is cut. A chat's pull request push
asks the remote what the two have in common first (`push.negotiate`), for the
same reason. The program is read by walking to its folder (`.work/`) alone,
and when a commit of `main` is stored as a pack, the commit, its root folder
and that folder are stored as single objects too (within the limits a small
save has): a replica that has not fetched the pack reads roles, workflows and
apps at once, and fetches the pack when a chat needs the repository's files.

Considered and rejected: a partial clone in the origin (a promisor remote
that fetches on demand: the server's reads would depend on the code host
being reachable); keeping history and repacking (the cost is the history
itself); the boundary as a database column (the Git program must read it,
from a file in the repository it runs in); a migration tool (re-attaching
does it).

## Consequences

- Attach costs the size of one commit, not of the history. Each move of
  `main` adds one mark, one record and the objects that changed. Nothing
  prunes them yet.
- A log of an attached project's `main` is one commit long. The history is
  on the code host.
- An origin written before this change keeps its history and reads as
  before. Its first move records the tip it leaves, so everything that tip
  reaches stays published; the new tip is a snapshot. Re-attaching the
  repository to a new project reclaims the space.
- A code host that refuses a commit asked for by id (Git's protocol 0 with
  default settings) cannot vouch for a `main` it was not recorded following,
  so such an origin written before this change reports `diverged`.
- Breaking: `OriginRepo` gains `isBoundary`, `recordMain`, `wasMain` and
  `mainHistories`; `fetchIntoMirror`, `copyFromMirror` and `moveCheckoutBase`
  take `history`; `DeploymentService.deploy` refuses an attached server
  project on every surface.
- Not done here: `openEphemeral` still checks out a whole tree for a
  proposal or a session artifact.
