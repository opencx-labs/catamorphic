# 0356 — Server-side Git is the Git program, and histories move as packs

- **Status:** Proposed (amended by 0371: an attached repository arrives one commit at a time, and a borrower is told where the history it reads ends; amended by [0374](0374-the-server-keeps-no-working-trees-a-chat-is-a-ref.md): no working tree is kept on a server, and Work needs Git 2.38)
- **Date:** 2026-11-29
- **Amends:** 0012 (what an object-store origin stores), 0045 (the write path), 0004 (how Artifacts is synced)

## Context

A server could not hold a large repository. Attaching one whose history is a
single 4.7 GB pack ran for minutes on one core, took 16 GB of memory, and
failed with "Could not find" an object that exists. A shorter history attached,
then failed when a chat was delivered on a pull request. The JavaScript Git
library every managed copy used cannot read a pack over 2 GB and keeps objects
in memory, and Work moved a history between a copy and its origin one object
at a time, walking all of it.

Two implementations also stood side by side: the Git program for a person's
own folder, the mirror and sandbox checkouts, and the library for everything
a server holds.

## Decision

**Every repository on disk is read and written with the Git program.** One
class, `NativeProjectRepo`, is a person's folder or a copy Work manages
(`managed`: never follows a link, resolves only plain ref names, always
records the commit it is asked for). `ProjectRepoImpl`, `pull`, and the
`native` switches are removed; no package depends on the library. A missing
Git is a plain error at first use, and the stock server checks for Git 2.32 or
newer at startup. Every command is written for that Git: a value is kept from
reading as an option by `--end-of-options` where 2.32 honours it, and by the
revision followed by `--` for `checkout` and `reset`, which read the marker as
the revision until Git 2.43.1 (`revisionThenPaths` in `ref-names.ts` holds the
rule).

**An origin takes and gives whole histories as packs.** `OriginRepo` gains
`receive` (take a commit and what it reaches from a repository on this
machine) and `send` (make a commit readable in one). Publishing is `receive`
then the ref's compare-and-swap; nothing walks a history in this process.

**A managed copy borrows its origin's objects** (Git alternates) instead of
copying them: a chat's copy of a large repository costs its files and what
the chat adds. The host's mirror of the linked repository borrows too, so
the snapshot that arrived at attach is not downloaded again for the first
chat. Borrowed objects come without the lender's record of where its
history ends, so a borrower is told that for what it reads, each time it
borrows, and knows no ref but its own (ADR 0371). A copy or mirror whose
lender is gone is rebuilt.

**An origin on disk** (`FsRemoteBackend`, the Artifacts mirror) is a bare
repository: `receive` is a fetch into it, refs move with `git update-ref`
(atomic across processes), and single objects are read through one
long-lived `git cat-file`. A ref is looked up by asking that reader too, not
by a `git rev-parse` of its own: every workflow invocation looks up several,
and a process for each is a fork of the server for each. The reader resolves
a name when it is asked, so it sees refs as they are now; Git itself still
answers a full id and a lookup the reader failed.

**An origin in an object store keeps objects two ways.** Single objects under
`objects/<id>`, as before: what drafts and small saves write, readable with
no Git and no disk. Packs under `packs/<pack>.json` with their bytes in
8 MiB parts under `pack-parts/<pack>/`: what a save of more than 512 objects
or 16 MiB is stored as. A pack records the commits it was built on, so it is
whole once they are. What the origin already holds is read off its refs,
never off single objects. Each replica keeps the packs in a bare repository
(`cachePath`, required): a cache the store refills, always whole, from which
copies borrow. A cache made again is a new folder, so its borrowers see it
gone; a pack counts as held only while its file is there.

**Reading an object proves nothing about whose it is.** Borrowing lets a
copy, and the mirror, read everything their origin holds: other chats'
checkpoints, members' drafts. So a commit is taken as a chat's only by
reachability: a save may name as new only what its own pack brought (listed
before the pack's repository borrows anything), a base must be in the history
brought for it, and the mirror knows a commit id only under a ref of its own,
asking the remote from an empty repository otherwise.

**A managed repository runs Git with an environment Work builds**, never the
service account's: no system or global configuration, hooks, filters, signing
or credential helpers, only the https, http and local-path transports, and no
looking above its own folder for a repository. Repositories Work makes are
marked (`work-managed` in the Git directory); a person's folder keeps the
person's configuration. Ids and ref names are checked where they reach Git.

Considered and rejected: keeping the library for small repositories (two
paths, and the limit stays a cliff); storing every object singly from Git
(hundreds of thousands of writes, uncompressed); one bundle per origin
(rewritten on every save, ADR 0012's reason still holds); no cache, reading
packs from the store by range (a pack reader of our own).

## Consequences

- A history's size no longer bounds a server: memory stays with Git, which
  streams. Disk holds what an origin recorded once per origin on that
  machine. For an attached repository that is one snapshot per commit read,
  with no clone and no working tree at attach (ADR 0371).
- Existing origins need no migration: bare repositories and stored single
  objects are read as before. A stock server on network Postgres gains a
  cache folder under `projects/.origins`.
- Hosts must have Git on the machine that runs Work, including for an
  object-store origin once it holds a pack. Drafts on an object-store origin
  without packs still need neither Git nor disk.
- Breaking: `ObjectRemoteBackend` requires `cachePath`; an object over 64 MiB
  is refused by `OriginRepo.readObject` unless its caller raises the limit;
  managed copies follow Git's ignore rules and index (dot-files
  are content, a nested repository is a link, a commit of named paths leaves
  other staged changes alone); `readAllFiles` skips binary and oversized
  files instead of failing; `pull`, `ProjectRepoImpl` and
  `cloneFromRemote({ native })` are gone.
- Not done here: origins and caches are never repacked. On a host with an
  origin the project's own copy is no longer a clone (ADR 0371).
