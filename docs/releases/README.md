# Release notes

What a release breaks for the people who run a Work server or embed the
Catamorphic libraries, and what they must do about it. A version's notes are
its `<version>.md` file in this folder: releases are published to the
downloads bucket and create no GitHub release
([ADR 0393](../decisions/0393-desktop-downloads-are-served-from-our-own-bucket.md)).

- `next.md` collects the next release's notes. A pull request that breaks an
  operator's or embedder's setup (configuration, deployment, storage, an
  upgrade order, a public library API) adds its entry there.
- `bun run release:version --version <version>` renames `next.md` to
  `<version>.md` and leaves an empty `next.md`. `bun run release:verify`
  refuses a release that leaves notes in `next.md`.
- A release that breaks nothing has no file, and `next.md` stays empty.

Write for operators and for the agents that upgrade servers for them: plain
words, exact names, one entry per change. Each entry says what changes and
what to do. For example:

```markdown
## Breaking changes

### The server and its workers upgrade together

What changes: the server sends its workers a new message format. A worker
from an earlier release cannot read it.

What to do: deploy the new version to the server and every worker at the
same time.
```
