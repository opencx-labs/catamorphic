---
name: machines-cache-store
description: Share Environment caches between Work machines through a store the host owns.
---

# Share caches between machines

Each machine keeps its own copy of an Environment's caches, so a new machine
fills them from nothing before its first chat is warm. A cache store lets a
new machine restore what a trusted fill already made on another.

Pass `directoryCacheStore({ root })` to the Work server as
`hooks.cacheStore`. `root` is a directory every replica of the server
mounts: a shared filesystem, or a volume of a single server. `keep` is how
many archives stay per cache (3 by default).

After a fill publishes a cache on a machine, Work saves its archive to the
store, one per cache and revision of `main`. A machine that lacks the cache
restores the archive before it runs the fill command. Work records the
digest of every archive it saves and checks each restore against it, then
runs the size and secret checks a filled cache passes, so a changed or
cut-off archive is refused and the machine fills instead.

Archives pass through the Work server on their way: a machine streams to
the server, and the server streams to the store. Nothing is held in memory,
but the server's network carries each cache once per save and once per
restore, so size it for your largest cache (16 GiB for the review pack).
Work stops a save that passes the cache's `sizeMb` with a quarter more and
64 MiB for the archive's format, so a store needs that much room per
archive it keeps.

A store is two functions, `save({ key, archive })` and `restore({ key })`,
over a stream of bytes. Write your own for an object store that takes
streamed uploads: keep one archive under each key, and resolve `save` only
once every byte is kept.
