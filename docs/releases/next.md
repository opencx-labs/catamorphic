## After upgrading

### A project mirror an earlier release damaged is cleared by a restart with an empty data directory

What changes: a Work server's project mirror now pins only what the
project's origin keeps, and forgets a pin the origin let go (ADR 0380). A
pin an earlier release left over a commit a compaction removed (chat starts
failed with `Could not read <commit>` and `could not parse commit
<commit>`) is not repaired. A fetch no longer walks it, and it goes when its
chat moves to a new base or closes. Until then, a fetch that misses an
object logs `The project mirror at <path> misses <commit>` with the refs
that reach it.

What to do: on a server whose data directory is not kept across restarts,
restart it: the mirrors (`<data>/projects/.mirrors/`) and origin caches
(`<data>/projects/.origins/`) are made again from the origin as chats need
them. With a data directory that is kept, stop the server, remove
`<data>/projects/.mirrors/`, and start it again.
