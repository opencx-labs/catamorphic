# 0374 — The server keeps no working trees; a chat is a ref

- **Status:** Accepted
- **Date:** 2026-12-07
- **Amends:** [0178](0178-session-workspaces-at-a-ref.md), [0322](0322-server-agents-start-subagents-in-their-workspace.md), [0343](0343-a-workspace-is-saved-as-a-git-pack.md), [0344](0344-every-server-chat-stands-on-a-branch.md), [0351](0351-a-shared-subsession-stands-on-its-workspace-and-waits-end-in-time.md), [0353](0353-a-workspaces-base-arrives-by-git-and-the-environment-says-how.md), [0356](0356-server-side-git-is-the-git-program.md), [0371](0371-an-attached-repository-is-taken-one-commit-at-a-time.md)

## Context

A clustered Work server on a large repository kept a full working tree of
it for every open chat (`projects/<tenant>/<project>/dev/session-<id>`):
1.65 GB each, 9.8 GB with five pull requests open, made again after every
restart (6.4 GB in two minutes), with page cache that held an 8 GB
container at its limit. The chats ran in sandboxes on workers, which have
their own checkouts. Nothing on the control plane read those files: a save
builds a tree in an index of its own (0343), a seed packs objects (0344),
the checkout gateway serves objects (0353), and a diff compares two
commits. Proposals, session artifacts, a code-host publish and a sync of a
repository Work does not follow each made a temporary checkout of `main`
for the same reason: to have a place to write files that only became
objects again.

## Decision

**A working tree exists only where an agent works.** On a server a chat's
state is its ref, `refs/heads/sessions/<id>` in the project's origin (on a
host without an origin, `refs/work/sessions/<id>` in the project's own
repository, so a person's folder lists no branch of it). Every server-side
Git operation is plumbing on bare repositories:

- **One bare repository per operation.** `openSessionRepository` makes a
  bare repository in the temporary folder that borrows the objects the
  chat's ref reaches (Git alternates, ADR 0356) and keeps that ref as
  `refs/work/checkpoint`; it is removed when the operation ends. A save
  indexes the sandbox's pack beside it and writes the checkpoint there
  (`commit-tree`), the origin takes what it lacks, and the ref moves by
  compare-and-swap from the checkpoint the save was built on. A seed packs
  from it, the checkout gateway serves from it (and only a commit the
  chat's ref reaches), a diff, an ahead count or a pull request's push
  reads it. A base pinned in the project mirror is borrowed from the
  mirror (`borrowFromMirror`), not copied. Nothing about a chat is kept on
  the machine between operations, so a restart rebuilds nothing per chat.
- **A base move is plumbing on the server.** `reset` is the new base's
  tree; `rebase` replays the agent's commits, and its uncommitted changes
  as one more commit, one `git merge-tree --write-tree` per commit (Git
  2.38, rename detection as a rebase has), each written back with its
  author and message. A commit that clashes ends the move with nothing
  changed and the paths named: the conflict contract of 0178 and 0344 is
  unchanged. Moving it into the sandbox was considered: the move happens
  before a turn's sandbox exists, and would have tied a move to placement
  and setup ordering. Doing it on the server needs a newer Git and
  nothing else.
- **No temporary checkouts.** `openOrigin` is a bare repository that
  borrows named origin refs; `commitFiles` writes a commit through that
  repository's own index (`read-tree`, `update-index`, `write-tree`,
  `commit-tree`). Proposals, session artifacts, a code-host publish and
  the sync of a repository Work does not follow use them.
  `openEphemeral` is gone.
- **Providers own the agent's working tree.** Local-process and
  microsandbox already seed their checkout from the chat's objects as a
  remote sandbox does; nothing changes for them. Native agents (Claude
  Code, Codex on a person's computer) work in the person's folder or a
  worktree the desktop owns (ADRs 0141, 0215); those are agents' working
  trees, not the server's, and are unchanged.

Deleted: `ProjectManager.openSession`, `openEphemeral`,
`resetSessionCheckout`, `settleInterruptedMove`, the copy's
"uncheckpointed work on this machine" refusal, `checkpointCopy`, seeding a
copy from the origin, and `currentSessionWork` (now `checkpointWork`, which
reads a checkpoint by its id).

## Consequences

- Disk on the control plane per open chat is the bare repository of the
  operation in progress (kilobytes, plus a save's own new objects while it
  runs). Hosts need Git 2.38 or newer; the stock server checks it at
  startup.
- A server's chat state survives a restart with an empty data folder
  wherever its origin does (an object store): there is nothing else.
- A copy an earlier version left under `dev/session-<id>` is removed when
  its chat closes; nothing reads it.
- Every operation pays for making a bare repository and borrowing
  (milliseconds, and a walk of the chat's own commits to learn where its
  history ends).
- A server-side reader of a chat's files reads blobs at its checkpoint
  (`readFile`), under the caps its caller sets; none checks out a tree.
