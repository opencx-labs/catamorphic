# 0360 — Warm spares and a shared cache store are host code

- **Status:** Proposed (amended by [0364](0364-machine-policies-own-their-lifecycle-and-a-machine-names-its-project.md): each policy of the pack owns its machines' lifecycle; amended by [0372](0372-a-cache-copy-is-made-while-the-machine-is-prepared-for-the-work-that-needs-it.md): a preparation makes its caches as any work's preparation does, `fillCache` is gone, and a spare takes preparations, not fills; amended by [0375](0375-bulk-bytes-never-travel-the-operations-queue.md): an archive's transfer is one of the control plane's general transfers, at `/api/transfers/:id`, bound to its operation)
- **Date:** 2026-11-29
- **Amends:** 0349, 0334 (and 0336, 0208 in what they say of caches per machine)

## Context

A deployment gives each chat key its own machine. A new machine made its
first chat pay for everything: measured, 764 s of cache fill, about 10
minutes of it building the Environment's image. Caches are kept per machine
(ADR 0334), a fill ran as the project with no chat key, and placement refused
it on a machine kept for one key, so such machines never got a cache at all.
Keeping a machine ready had two holes: nothing prepared it, and a spare for
the whole project could be given to two keys before the next plan narrowed it.

## Decision

**Warm spares are host code, from three pieces Work provides.**

- `hooks.machines.onConnected({ machine, prepare })` runs once a machine's
  worker connected and it serves (made, resumed, or enrolled by hand). The
  sequencer calls it under its claim and again until it resolves.
- `prepare({ project, environment, commit? })`, also
  `host["catamorphic.environments"].prepareMachine` under `caches:write`,
  prepares one machine for one Environment: a sandbox of the Environment's
  image is made and removed there, in an Allocation of its own, and each
  cache the live revision declares is filled there. One row per project,
  Environment and machine; asking again joins it and starts a failed one
  again. It is the project's trusted work as a fill is, at a revision that
  went live. `fillCache` takes `machine`. Either names only a machine that
  takes its project's work: any other is refused like one Work does not know. Work makes the image's sandbox again
  every 8 hours, since a machine removes an image unused for a day (ADR 0336).
- A plan names a spare: `{ for: [{ project }], spare: true }`. It takes only
  that project's chats that have a key, and its fills. As Work places the
  first such chat, in the transaction that reserves its capacity and under
  the worker node's row lock, it narrows `for` to that key and changes the
  node's admission revision: a second key admitted at the same moment is
  refused as by a full machine and placed again. Nothing is reset. A plan
  that still calls it a spare changes nothing; it is never widened back.

Machine facts gain `spare` and `preparations`, and placement prefers a
machine prepared for the work's Environment among equally narrow ones. A
fill is placed on a machine for any chat key of its project. The
`machines-policies` pack is the reference: `onePerChatKey({ spares })` with
`prepareSpares`.

**A cache store is a host hook with two verbs.** `hooks.cacheStore` has
`save({ key, archive })` and `restore({ key })` over byte streams, keyed by
project, Environment, cache and the published revision the trusted fill ran
at. After a fill publishes, Work offers that generation: the machine streams
its archive to a one-time URL of the control plane, which pipes it into the
store, hashing as it passes. A fill asks the store first: one that names a
revision restores that revision's archive, one that takes whatever is current
(first use, a preparation) the newest. A restore is accepted only when the
control plane and the machine both counted the digest and size Work recorded
at the save, and the generation then passes the size and secret checks of a
filled one; anything else is emptied by an offline helper and the fill runs.
A transfer's token opens one stream, used up in one statement as it begins.
A save stops once it passed its cache's `sizeMb`, a quarter more and 64 MiB
for the archive's format; a restore is cut off at the size Work recorded.
An archive is unpacked as it arrives, before it is checked: on real
containers an entry with `../`, a link to the directory above and a hard
link out are refused, an absolute path lands in the generation, and a write
through an absolute link lands in the throwaway container that holds the
generation, never the host. Device nodes and setuid files do land in the
generation, which no sandbox mounts unless its digest was verified.
A restored copy is a fill row in a generation volume, so reservation,
retention, retirement, pruning and reset treat it as a filled one. Only a
trusted fill's generation is ever saved, never a chat's sandbox. With no
store, nothing changes. `machines-cache-store` ships a directory store.

Considered: machines talking to the store themselves with presigned URLs
(bytes stay off the control plane, but one upload is capped at 5 GiB, so a
cache needs multipart inside the worker, a shared directory cannot be served,
and every machine needs a route to the store); a `for: []` spare (handing it
over is a reset, which deletes its volumes and caches); narrowing at
admission (an admission that places nothing would use up a spare); a Work
setting for spares (how many, and when one is worth its cost, is policy).

## Consequences

A chat on a prepared spare builds no image and fills no cache. Cache archives
pass through the control plane, a cache's size per save and per restore,
streamed with backpressure and with no transaction held; the fill keeps its
own renewed claim and reservation while a restore streams. A spare is a
running machine doing no work. The archive of a revision is saved once, by
the first fill to finish, so machines filling together all fill. Machines of
one Environment are assumed alike: an archive is not keyed by architecture.
A store keeps what the host lets it; the directory store keeps three per
cache. Breaking: `MachineFacts`, `MachineWorld` and the sequencer's records
have new required fields, `CacheFill` gains `restored`, and `MachineVerb` and
a fill's `reason` each gain a value.
