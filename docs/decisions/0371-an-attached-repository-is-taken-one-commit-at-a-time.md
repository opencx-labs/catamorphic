# 0371 — An attached repository is taken one commit at a time

- **Status:** Proposed (amended by [0374](0374-the-server-keeps-no-working-trees-a-chat-is-a-ref.md): a chat's base is borrowed from the mirror into a bare repository made for each operation)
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

**For a project that follows a repository on a code host, the code host is
the record of its history.** A project follows a repository when it is linked
to one Work did not create and its copies are Work's to manage: one
definition, in core (`followedRepository`), asked by the deploy gate, the
published sync and every place that chooses how much of a base's past a chat
is given. Work's origin then holds one snapshot of each commit it read, and
what Work itself wrote (drafts, session work, checkpoints). A project with no
remote, a repository Work created (its `main` is written and merged here) and
a person's own folder keep their whole history and work as before.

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

**Where recorded history ends is one fact per commit, set when the commit
first enters the origin; a mark only ever goes, and only once the commit's
parents are stored with it.** A bare origin keeps it where Git does, in its
`shallow` file. An object-store origin keeps one mark per commit,
`shallow/<id>`, written before the commit's objects, so whoever can read the
commit can read the mark; a pack's description names the marks of its
commits, and a replica's cache writes them into its own `shallow` file before
it places what it installs. A commit already held with its parents is never
cut afterwards: another chat's commits may stand on it.

**A snapshot whose parents arrive later becomes an ordinary commit.** A
reviewing chat that starts on a pull request's head before its author's
checkpoint reaches the origin, or a `main` that follows a chat's commit,
stores that commit as a snapshot first. When a copy that holds it with its
parents later sends a commit that reaches it, the origin stores those
parents first, as their own range, then takes the mark off, then stores what
arrived. A stop in between leaves the mark and some objects nothing reaches.
Whether the copy holds the parents is asked of the commit's own text: a copy
that borrowed the mark lists the commit in its `shallow` file while holding
its parents, and that line is dropped there first. A mark whose commit the
store never received (a save that stopped after writing it) makes no base:
the arriving range stores the commit with its parents, and the mark goes
after. It is asked only when the sending copy's own history ends somewhere
(a copy of a followed repository): one mark looked up per arriving commit
and per base. Before a replica sends a commit, it looks up the marks of the
lines its own `shallow` file would report for it; one that is gone has its
parents gathered and its line dropped. A process keeps a mark it learned for
a minute. A copy that was already told a commit is a snapshot and is not
told again sees less history, never a parent that is not there.

**A repository that borrows objects is told where the histories it reads
end.** Git's alternates carry objects and not the `shallow` file (run on Git
2.50: a borrower without it fails to traverse the parents), so `borrowObjects`
gives the borrower the boundary of the commits it is sent, each time. A
borrower knows only its own refs: `core.alternateRefsPrefixes` names a prefix
no ref uses, because Git otherwise walks from every ref of the lender when it
fetches, into histories the borrower was never told the end of.

**Nothing treats the boundary as an error.** In-process readers see a
boundary commit as a commit with no parents, as Git does: a log ends there and
says so (`historyEnds`, which the commits route carries and the project's
commit list shows as one line), and a commit beyond it is not known to be
reachable.
A draft and a `main` that followed to a later snapshot meet at the `main` the
draft last stood on. A rebase of a chat's commits needs those commits and the
new base, and nothing between two bases.

**The commits `main` stood on are recorded** (`followed/<id>`, looked up by
id and never listed; `history/<id>` for a tip `main` left whose own history
the origin holds). A later `main` does not reach an earlier one, so this
record, not ancestry, is what says a commit was published
(`isPublishedCommit`): a deployment pinned at an earlier commit still reads,
and the head of a pull request a chat started from, which is a boundary
commit too, is not mistaken for one. Where a history is held, an origin on
disk is asked through Git, which is exact, and so is an origin in an object
store, in its cache once both commits are gathered there. Only reading the
program or a draft at a commit by its id walks in the server's process
(`mayReadCommit`), which gives up after 20,000
commits and does not look behind a commit made (committer time, which a
rebase sets anew) more than a day before the one it seeks; a commit past
either limit is refused, never granted.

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
  so such an origin written before this change reports `diverged` on its
  first follow. The operator pushes that commit to the code host as any
  branch, or lets the code host serve a commit by its id; the next pass
  follows. A code host that could not be asked at all is an error for that
  pass, not `diverged`.
- Known limit: a copy already told that a commit is a snapshot (by a
  replica before the commit was made ordinary, or by a pack written before
  then) keeps that line until it is sent the commit's history again; the
  replica itself corrects its line before its next send. It shows less
  history, never a parent that is missing.
- A lock on a repository's `shallow` file that a stopped process left is
  taken over after a minute, with a log line. Work's own writes and the Git
  commands that rewrite the file take turns in the process, so a lock found
  held has no holder there.
- Breaking: `OriginRepo` gains `isBoundary`, `recordMain`, `wasMain`,
  `mainHistories` and the optional `isAncestor`; `fetchIntoMirror`,
  `copyFromMirror`, `moveCheckoutBase` and the project manager's
  `setSessionBase`, `adoptSessionBase` and `moveSessionBase` take `history`
  from their caller; `DeploymentService.deploy` refuses a server project
  that follows a repository on every surface.
- Not done here: `openEphemeral` still checks out a whole tree for a
  proposal or a session artifact.
