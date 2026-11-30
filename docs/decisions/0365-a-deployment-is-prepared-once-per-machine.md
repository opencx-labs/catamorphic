# 0365 — A deployment is prepared once per machine, and every run starts from that copy

- **Status:** Accepted
- **Date:** 2026-11-30
- **Amends:** 0047, 0204, 0336 (builds on 0334)

## Context

A workflow run on a worker-node Allocation gets a sandbox of its own, under
its Allocation's lease, and that sandbox installed the deployment's
dependencies from the registry every time: on a clustered Work server, 17
runs of one deployment installed 17 times. An install is network, not work:
measured at 10.7 to 40.9 s per run while the registry was slow. A typed
result is now checked by a run its agent waits on for a minute (ADR 0359),
so a slow install can refuse a result. A static binding does not have the
problem: its runs share one runtime, which installed once.

## Decision

**One sealed copy of each deployment per machine.** The first run of a
deployment on a machine installs it, in a sandbox as before, never on the
host. What that install left is sealed as the machine's copy, and every
run's sandbox on that machine starts from it without installing and without
the network. A run still has its own sandbox under its own Allocation, so
capacity accounting and lost-machine recovery are unchanged.

**One provider contract** (`@catamorphic/sandbox`, capability
`deployments.prepared`). `createSandbox({ preparedDeployment: { key, path,
mode } })`: `prepare` gives one sandbox an empty directory at `path`;
`preparedDeployments.seal({ sandboxId })` ends that sandbox, so nothing an
install script left running writes later, and fixes what is there as the
copy, whole or not at all; `start` gives a sandbox the sealed copy at the
same `path`, where nothing it does reaches the copy (a write fails or stays
in that sandbox). A machine with no sealed copy never makes an empty one:
the handle says `absent`, the rule a missing cache generation follows (ADR
0334). `has` and `remove` complete it. Per backend, by what it can
guarantee:

- **Containers** (unprivileged runc, gVisor): a Docker volume per
  preparation, writable in the preparing sandbox and mounted read only in
  every later one. Root cannot remount it under runc without privileges, and
  runsc opens it read only on the host; ADR 0334 proved both. A volume is
  the copy only once the provider's state file names it, and one that was
  never sealed goes with its sandbox. A machine that runs privileged runc
  containers does not offer the capability.
- **Local processes**: no mount exists and mode bits do not stop root, so
  sealing moves the installed tree out of the sandbox by a rename, and each
  sandbox gets its own clone of it: copy-on-write where the filesystem has
  it (APFS, Btrfs, XFS), a plain copy otherwise. A run that writes its
  project directory, `node_modules`, or through a link writes its clone.
  The sealed tree keeps its files read only and its folders removable by
  their owner, so removing a data folder never fails on a copy; each clone
  gets the folders' modes back.
  As ADR 0047 says, a local process can still write any file of the
  server's user if it goes looking.
- **Microsandbox, Cloudflare, machines driven from afar**: not offered.
  They install in each run's sandbox as before. Microsandbox's SDK has a
  read-only mount, but nothing here proves a VM's root cannot write it.

**The run never executes where the install ran.** The preparing sandbox is
the first run's own (its Allocation's). Once sealed it is replaced, as a
setup's sandbox is (ADR 0257), and the run starts in a new one from the
copy, like every later run.

**Identity.** The key is a digest of the artifact's id and digest (its
files, packages, transform and runtime versions) and the Environment's
image, since native builds belong to what boots. A reference can move, so
each copy also records what its install ran on (the image's id in a
container, the machine's Bun for a local process), and a sandbox that runs
on another starts from no copy: the deployment is prepared again. A sandbox
holds the copy at the sandbox path it was installed at. A deployment
without a lockfile keeps the versions its install resolved on each machine
for as long as that copy is used.

**Concurrency and failure.** A replica claim per machine and key (ADR
0193) covers the install alone: a second first run waits, then finds the
copy, and every run makes its sandbox outside the claim, so a burst of
first runs installs once and starts together. A preparation that fails, or
whose claim moved on, seals nothing; the next run prepares again.
The machine's disk is the record: a copy missing after a restart or a
cleanup is prepared again, so there is no table.

**Retention and disk** (ADR 0336). Copies live on the filesystems machines
already measure. The machine's cleanup removes copies no sandbox started
from for `WORK_IMAGE_RETENTION_HOURS` of the time it ran and that none
mounts, and what an interrupted preparation left. That retention is how a
replaced deployment's copy leaves a machine: a worker-node Allocation's
runtime rows end with it, so nothing there retires an artifact. Where a
host retires artifacts through the default binding's cleanup, that
machine's copy is removed with the artifact. Nothing is reserved: a copy's
size is unknown before its install.

Considered: an Environment cache (ADR 0334) for it. A cache is declared by
a project, filled by a project's command at a published revision in an
Allocation of its own, refreshed in generations, and never waited for; a
deployment's copy is content-addressed, filled by Work's own install, and
its first run is the fill. We reuse the mechanism, not the machinery. A
machine preparation row (ADR 0360) would record what the disk already
says. Hard links on local-process cost nothing per run, but a write through
one reaches the copy. Capturing the first run's own directory would leave
its install's processes beside the run. Sharing one runtime per machine, as
a static binding does, gives up a sandbox per run.

## Consequences

A deployment installs once per machine and image; a run's start is a
sandbox and a mount, or a copy. A deployment's first run on a machine makes
two sandboxes. On local-process without copy-on-write each run copies the
installed tree (on ext4: about 15 ms for a 6 MB tree of a thousand entries,
about half a second for 467 MB of 23,000), in disk too while the run lives,
and the tree runs at another absolute path than it was installed at: an
install that bakes its own path in breaks.
`deployment_runtime.ensure` says how
a sandbox got its deployment (`catamorphic.deployment.start`: `prepared`,
`copy`, `installed`, `runtime`) with spans for the preparation and the
start, and the machine logs one line per start with both durations. The
static binding path is unchanged. Breaking: `DeploymentRuntimeStore` gains
`withPreparationLock`; `SandboxCapability` gains a value.
