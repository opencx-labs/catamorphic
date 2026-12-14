# 0178: Session workspaces at a ref of the project's remote

- **Status:** Accepted (a workspace is saved as a Git pack per [0343](0343-a-workspace-is-saved-as-a-git-pack.md); amended by [0344](0344-every-server-chat-stands-on-a-branch.md): every sandbox chat stands on a base, the agent's branch and commits are kept, and a rebase replays them; amended by [0374](0374-the-server-keeps-no-working-trees-a-chat-is-a-ref.md): a chat keeps no copy on the server, its base is borrowed from the mirror, and a rebase is replayed with `git merge-tree`)
- **Date:** 2026-09-27
- **Refines:** 0044, 0100, 0173, 0175

## Context

Reviewing a change means working in the project as of that change. A chat's
workspace could only start from the project's own published tree, so an
automation could not give an agent "this pull request's head", and nothing
recorded which commit a review looked at. Sandboxes hold no Git credential, so
they cannot fetch the ref themselves, and large repositories make a fresh
clone per chat expensive.

## Decision

**A session's workspace has a base: a ref of the project's linked remote.**
`create` and `deliver` (workflow host operations, the project MCP, REST)
accept `workspace: { ref, update? }`, where `ref` is a branch, tag, commit,
or full ref such as `refs/pull/42/head`. The chat records its base as
`workspace: { ref, commit }` in its snapshot, so a review cites exactly what
it reviewed.

**The control plane fetches; sandboxes are seeded.** The host keeps one bare
mirror per project (`StorageBackend.mirrorPath`), fetches the ref into it
(the commit it names and no history before it, where Work manages the
project's copies: ADR 0371)
with the credential of the session's Git-capable binding (ADR 0175) or,
failing that, the code host's (`RemoteSyncService.origin`, the one lookup of
origin credentials), and pins the commit per session. For sandbox agents the
commit is published as the session's `sessions/<id>` branch, so idle release
and rehydration (0173) keep it, and the sandbox is seeded from the session's
copy as one uploaded shallow pack: the checkout stands on the base commit with
real history back to it and the session's saved work uncommitted on top.
Work's checkpoint commits never reach anything the agent pushes. Native
agents (the desktop) get a managed worktree created at the commit. A chat at
a ref always works in its own copy, never a member's dev copy, and does not
sync the project store (it holds the remote's tree, not the project's).

**Later deliveries move the base.** A delivery naming a ref the open chat is
not on fetches it at once and applies the move before the chat's next turn:
`rebase` (default) replays the chat's work since the old base onto the new
one, `reset` discards it. A conflicting rebase is undone and reported to the
agent instead of failing the delivery. The agent is told the old and new
heads and which files changed between them. Only a checkout the chat owns
moves: a native chat still in the person's project folder first gets its own
worktree at the new base, and the project folder or a worktree the person
assigned is never reset or rebased (the agent is told nothing moved). A move
delivered while another is applied waits for the next turn.

**Sandbox sync compares trees.** The per-turn copy of sandbox changes now
diffs a snapshot of the working tree against `refs/work/synced` in a private
index, so commits and branches the agent makes with live Git are copied like
any edit and never hidden from checkpoints.

Considered: cloning the ref inside the sandbox through the gateway (puts the
whole transfer on every chat and needs a Git binding even to read);
blobless partial mirrors (session copies need complete objects to checkpoint,
so this is deferred until copies can borrow the mirror's objects).

## Consequences

A pull request automation delivers to `pr-<n>` with
`workspace: { ref: "refs/pull/<n>/head" }` and each push moves the same chat.
Projects without a linked remote cannot start at a ref. Mirrors grow with
every fetched ref and are pruned only by deleting the project; pins are
dropped when a chat closes. A project chat started by a project automation
still uses only the enablement's consented connections (0173), so it seeds
from the code host's credentials unless the chat's Environment binding is
available to it. ADR 0181 makes it available: a project chat uses its own
Environment's service bindings.
