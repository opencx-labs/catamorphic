# Machines: control plane, replicas, and workers

Use this for adding execution capacity or availability to a Work server
(ADRs 0164, 0167), including a machine for every employee. Custom embedders
keep their own identity, database, Environment provider, storage, and
deployment.

## Choose the smallest topology that fits

| Situation | Topology |
| --- | --- |
| A person or a small trusted team | One Work server, PGlite, default execution (`WORK_SANDBOX=auto`). Nothing below applies. |
| More agent capacity, or agents that must not run beside the server's secrets | One server (the control plane) plus enrolled **workers** |
| Each person or team gets their own machine | Workers with named principals, enrolled by hand or supplied by the host plan |
| Bursty work (pull request reviews) needs big machines only while it runs | A host plan sizes machines to waiting work and stops or destroys them once idle |
| Cloud VMs or dedicated servers without hardware virtualization | Workers with the **container backend** under gVisor (see [sandbox backends](#sandbox-backends)) |
| The brain must survive a machine failure | Control-plane **replicas** on shared Postgres, plus workers |

## Sandbox backends

Every machine (control plane or worker) runs its sandboxes with one backend
(ADR 0204), chosen by `WORK_SANDBOX`:

| `WORK_SANDBOX` | Sandboxes | Isolation |
| --- | --- | --- |
| `auto` (default) | The best this machine offers, in this order: microsandbox, the container backend under gVisor, the container backend under runc, local processes | As chosen |
| `microsandbox` | One microVM each. Needs an Apple silicon Mac, or Linux (x64, arm64) with a `/dev/kvm` the server can open read-write, and the `msb` runtime (`MSB_PATH`, `~/.microsandbox/bin/msb`, or the SDK's own) | `sandbox` |
| `container` | One OCI container each through the Docker Engine API (`DOCKER_HOST` as `unix://` or plain `tcp://`, or `/var/run/docker.sock`), under `WORK_CONTAINER_RUNTIME=runsc` (gVisor) or `runc`. Unset, gVisor when the daemon has a `runsc` runtime, else runc | `sandbox` under gVisor, `process` under runc |
| `local-process` | Plain processes of the server, for a trusted single-tenant machine (ADR 0047) | `process` |

The machine logs its choice and the reason at start (`Sandboxes: container
(auto: This machine has no usable /dev/kvm, so microsandbox cannot run here;
containers run under gVisor (runsc))`), and `GET /_work/operator/machines`
shows it as each machine's `descriptor.backend` (`kind`, `runtime`,
`reason`). A backend named explicitly that cannot run refuses to start and
says what is missing; microsandbox without KVM, for example, answers "This
machine has no usable /dev/kvm, so microsandbox cannot run here. Use
WORK_SANDBOX=container (gVisor) or auto." With `auto`, a machine whose only
choice is local processes refuses CPU or memory budgets it cannot enforce.

**gVisor for the container backend.** Install gVisor from its apt repository
(`https://storage.googleapis.com/gvisor/releases release main`, key
`https://gvisor.dev/archive.key`) or its release archive, which holds `runsc`,
`containerd-shim-runsc-v1`, and the `gvisor-bin/` sidecars `runsc` runs from
beside itself. Register it in `/etc/docker/daemon.json` with Work's runtime
arguments and restart Docker:

```json
{
  "runtimes": {
    "runsc": {
      "path": "/usr/bin/runsc",
      "runtimeArgs": ["--host-uds=open", "--net-raw"]
    }
  }
}
```

`--host-uds=open` lets a sandbox reach the egress proxy's socket, so the
machine offers `network.policy`; `--net-raw` lets the sandbox's own Docker
daemon run, so it offers `containers`. A `runsc` runtime without them works,
and the machine simply does not advertise those capabilities (its start log
says which are missing). Check it with
`docker run --rm --runtime=runsc --network none alpine echo ok`.

Under runc, the container backend isolates only by kernel namespaces, as
local processes do by process: it counts as `process` isolation everywhere
(placement, personal credentials), and nested Docker needs privileged
containers, which the operator must accept with `WORK_CONTAINER_PRIVILEGED=1`.
A privileged container can leave its network and reach the machine, so such
a machine offers no `network.policy`, and a Postgres control plane refuses
to run agents on it as it does for plain processes.

Open sandboxes join the `work-sandboxes` bridge network, which the backend
creates with inter-container traffic off, so sandboxes on one machine cannot
reach each other; they resolve names with the machine's own name servers
(those in `/etc/resolv.conf`, or systemd-resolved's upstream ones, else
Docker's fallback `8.8.8.8`). A network of that name with inter-container
traffic on is refused: remove it and the backend makes it again. Each
sandbox runs at most 4096 processes (`WORK_SANDBOX_PIDS_LIMIT`). A worker
that died while creating a sandbox leaves a record in its data directory,
and the next start removes that half-made sandbox.

A worker that runs in a container finds the host path of its data
directory by inspecting its own container, so sign-ins, egress sockets, and
project data it bind-mounts into sandboxes must live on a mount from the
machine: mount the data directory from the machine, preferably at the same
path.

A worker holds only its own machine credential and the private key its
operations are sealed to: no `DATABASE_URL`, `WORK_SECRET`, `WORK_VAULT_KEY`,
member tokens, or connection credentials.
A replica holds all of them, so only machines you would trust with the whole
brain become replicas. Never add a replica just for capacity.

## Add a worker

1. On the control plane, create a single-use enrollment code on the loopback
   operator listener (port 4701) with the operator bearer:
   `POST /_work/operator/workers` with `{ "name": "build-1" }`. Names are
   lowercase letters, digits, and dashes. The code expires in 30 minutes.
   Add `labels`, `for` principals and `trusted` as needed. An administrator
   may use `{ "email": "dana@example.com" }` to name a verified account.
2. On the worker, start the pinned worker image with the enrollment code
   and the control-plane URL. The `machines-install` registry recipe can
   install Docker and gVisor, generate cloud-init or mount an optional
   install-script route in your host. With the container backend, give
   the worker access to the daemon's socket (and its group, since the image runs as an unprivileged
   user) and its data directory from the machine at the same path:

   ```bash
   docker run -d --name work-worker \
     -v /srv/work-worker:/srv/work-worker -e WORK_DATA_DIR=/srv/work-worker \
     -v /var/run/docker.sock:/var/run/docker.sock \
     --group-add "$(stat -c %g /var/run/docker.sock)" \
     -e WORK_CONTROL_PLANE_URL=https://brain.example.com \
     -e WORK_WORKER_ENROLLMENT=<code> \
     -e WORK_MAX_WORKSPACES=4 \
     <your worker image> bun apps/server/src/worker.ts
   ```

   `WORK_SANDBOX` defaults to `auto` ([sandbox backends](#sandbox-backends)):
   on a machine without KVM and with a gVisor runtime this runs gVisor
   containers. Check the worker's start log for its choice.

   Pass the code through the deployment's secret mechanism; it is needed only
   for the first start. Every worker call states the worker's protocol; a
   control plane that cannot drive it answers `426` with
   `{ "code": "upgrade_required", "serverProtocol", "minimum" }`, and the
   worker logs which side to update and asks again every few minutes. Run
   workers of the control plane's release, and upgrade the control plane
   before its workers: a worker older than sealed operations (protocol 1) is
   answered `426`. From this release, a worker or a member's This machine
   that offers a capability the control plane does not know still connects;
   the control plane uses only the capabilities it knows (ADR 0373). The worker generates an X25519
   key pair when it enrolls and sends only the public key. It stores its
   credential in `/data/worker-credential` and the private key in
   `/data/worker-key` (both owner-only), and refuses to start if
   `DATABASE_URL`, `WORK_SECRET`, or `WORK_VAULT_KEY` is set. It dials out;
   open no inbound port. A worker needs two routes: out to its package
   sources and image registry, and to the server's public URL. A machine
   with neither (no public address in a subnet with no NAT) never connects.
3. Check `GET /_work/operator/machines` for `worker.build-1` with
   `available: true`, and `GET /_work/operator/workers` for its last contact
   (its last call to any replica).
4. Nothing in projects changes: the `default` Environment already runs agents
   on any machine open to their owner. To reserve machines for some work, give
   them a label and select it in `.work/project.json`
   (`{ "pool": { "class": "gpu" }, "workloads": ["agent"] }`); `node` and
   `plane` (`control` or `worker`) are always set.
5. Verify as a member: `project_overview` shows the Environment runs agents,
   and an agent command runs on the worker.

Revoke a worker with `DELETE /_work/operator/workers/:name`; its credential and
node stop working at once, and what it held is retired: its chats' workspaces
are released and their next messages run on another machine open to their
owner, from their last save ([Lost machines](#waiting-stopping-and-recovery)). Re-enroll the
same name with a new code: it starts as a new machine, with nothing of the
old one's.

### Sealed operations and credential rotation

Every operation queued for a worker (commands, uploaded files, members'
secrets and personal files) is sealed to that worker's public key before it
is written to Postgres (ADR 0207): the row, the write-ahead log, and backups
hold only the operation's kind and ciphertext that only the worker's private
key opens. Even the ciphertext is dropped once the operation has run.
Results are not sealed; they enter the chat's record anyway.

The queue carries control messages only: one operation, or one result,
holds at most 1 MiB (ADR 0375). The queue is rows in Postgres, so nothing
sized by a repository or a file set travels in it: a workspace's base is
fetched with Git, and a save's pack, a restore's seed pack, uploaded and
downloaded files and cache archives each stream through a one-time transfer
at `/api/transfers/<transfer>`, which the worker makes itself. Keep that
route reachable from every worker. Its body is sealed with a key only the
operation carries, so a plain-HTTP link (a LAN or `.local` address) shows
nothing and can change nothing. With several replicas, a transfer is served
by the replica whose operation waits on it, and a worker's request that
reaches another replica is relayed to it, still sealed, so a worker may
know one replica's address alone. Each replica gives the others its
address: `WORK_REPLICA_URL` (for example `http://10.0.3.7:4700`), which you
set whenever there is more than one replica; a single replica needs none.
Unset, it is guessed from where the replica listens, and logged at
startup. Replicas must reach each other there, as they reach their
shared Postgres. Only a holder no replica can reach is answered 421, using
nothing up, and the worker asks again, up to 120 times, on a new connection
each time; up to 16 replicas are supported. The balancer must not buffer a
transfer's body: a buffered upload
travels whole before the 421 that sends it back. A transfer whose replica
is gone is refused at once, and the operation that needed it fails; the
next save or restore starts clean. Anything larger than a control message is
refused where it is asked for, with an error naming the kind of operation
and its size. A command that ran is never failed for what it printed:
output past the limit comes back trimmed to its end, with a first line
saying how much was left out. A control plane and its workers must be the
same release: a worker of an earlier one is answered 426.

A worker replaces its credential and key pair every 30 days on its own. To
ask for a rotation now, for example after a credential may have leaked, call
`POST /_work/operator/workers/:name/rotate`. The worker hears it in its next
answer from the control plane (its heartbeat calls every 10 seconds), writes
the new credential and key to its data volume, and then uses them. The old
credential keeps working until the new one is first used, then stops, so a
rotation never interrupts running work and a lost answer is simply asked
again. Rotation requests are ordered, so one delayed on its way never
replaces a later one's credential. Until the new credential is accepted
once, the worker keeps the pair it replaces in
`/data/worker-identity.previous` and goes back to it if the new one is
refused. `GET /_work/operator/workers` shows each worker's
`credentialIssuedAt` and whether a rotation it was asked for is still
`rotationRequested`. A worker enrolled by an earlier release generates and
registers its key the first time it connects after its update.

The data volume is the worker's identity. Losing it, or replacing its key
file, means enrolling the worker again: revoke it and create a new code. A
worker whose key does not match the one it enrolled with is refused with
`403`.

Workers run agent sandboxes only. Workflow runs, which receive project secrets,
execute on the control plane; a worker's sandboxes receive only the secrets a
project lists on their Environment, where the placement isolates the work's
owner ([secrets in Environments](secrets-and-gateway.md#secrets-in-environments)).
For developer and review agents use an isolating backend on workers:
microsandbox, or the container backend under gVisor, which `auto` picks where
they can run (see capacity below).

Each workflow run has a sandbox of its own on the control plane's machine. A
deployment's dependencies are installed there once per machine, by its first
run, and every later run starts from that prepared copy without installing
and without the registry (ADR 0365). How the copy is handed over depends on
the server's sandbox backend, shown as the capability `deployments.prepared`:

- **Local processes** (the default): each run's sandbox gets its own clone of
  the prepared tree, so what a run writes under its project directory stays
  its own. Where the data folder's filesystem has copy-on-write (APFS, Btrfs,
  XFS with reflinks) the clone shares the tree's blocks; on ext4 it is a plain
  copy of the installed tree for every run, in time and in disk while the run
  lives (measured on ext4: about 15 ms for a 6 MB tree of a thousand files,
  about half a second for 467 MB of 23,000 files).
  The tree runs at another absolute path than it was installed at, so a
  dependency whose install bakes its own path in will not find it. The
  prepared trees are under `sandboxes/.prepared` in the data folder, and
  that folder can be removed with an ordinary recursive remove.
- **Containers** (gVisor, or runc without privileged containers): the copy is
  a Docker volume mounted read only in every run's sandbox. Nothing is
  copied, and no run can write it, whatever it runs as.
- **Microsandbox**, and a container machine that runs privileged runc
  containers (`WORK_CONTAINER_PRIVILEGED=1`): not offered. Each run installs
  in its own sandbox, as before.

The first run of a deployment on a machine makes two sandboxes: one installs
and is removed once its copy is sealed, and the run starts in the second.
First runs that arrive together prepare once and then start together. A
preparation that fails leaves nothing, and the next run prepares again, as
it does when the copy is gone after the machine's disk was replaced. A copy
belongs to what its install ran on: when an image's tag moves to another
image, or the server's Bun is upgraded, the next run prepares again. A
deployment without a lockfile keeps the versions its install resolved for
as long as its copy is used on that machine, so commit a lockfile. The server logs one line per
start, `Deployment <id> started from this machine's prepared copy in 280 ms;
its runtime started in 21 ms`, and the span `deployment_runtime.ensure`
carries `catamorphic.deployment.start` (`prepared`, `copy`, `installed` or
`runtime`).

## Keep agent code away from the control plane

A company deployment should run agents on workers, not beside the control
plane's secrets. Set `WORK_CONTROL_PLANE_WORKLOADS=workflow` on the control
plane (or empty to run nothing locally). A Postgres control plane refuses to
start agents as plain subprocesses: its backend must be microsandbox or the
container backend (named, or what `auto` found), unless the operator sets
`WORK_TRUST_CONTROL_PLANE_AGENTS=1` for a fully trusted team.

The `default` Environment then puts workflows on the control plane (the only
machines offering workflows) and agents on workers, with no project change.
Label the control plane with `WORK_MACHINE_LABELS=pool=agents,class=large`
when an Environment should select it.

## Placement and machine policy

An Environment's `pool` matches machine labels, including Work's reserved
`node` and `plane` labels. A machine's `for` lists principals that may run
work on it. Use `{ user: id }` for a person's work in any eligible project,
`{ project: id }` for a project's own work, or `{ project: id, key }` for
one project chat. Omit `for` to allow anyone whose role and Environment
permit it. An empty list serves nobody. Work prefers a matching chat-key
machine, then a dedicated owner, then a shared machine and then open
capacity. The Environment's `strict` setting limits fallback.

Placement says why it did not place work (ADR 0369). With no machine online
and open to the work, or none with room now, the work waits as its
Environment allows. When every machine online and open to it can never run
it (it asks for more memory than the machine offers, or for storage the
machine cannot reserve) and no other will come, it fails at once and names
the machine and each requirement it does not meet: `Environment 'review'
cannot be placed: 'pr-12', the only machine online and open to this work,
cannot run it: It asks for 57,344 MB of memory and this machine offers
47,442 MB`. With a machines hook, no other comes only when one of those
machines is the one made for the chat's own key; a project's pool, a spare
or a person's machine may be joined by one the plan sizes for the wait, so
that work waits, and its wait and its failure say why the machines online
do not fit. With no machines hook, no other comes when none of the enrolled
machines could run it by its last offer, online or not. A hook makes workers,
and workers take agent work only, so a workflow run is judged as on a server
with no hook: when no control plane could run it, its automation is paused
with `environment_incompatible` and resumes once a control plane that can
run it joins. Keep an Environment's
`requirements.resources` within what its machine type offers a workspace.
`storageMb` is reserved on a machine that reports its disk, which every
stock backend does from its first measurement; work that reserves storage
waits for that first report on a machine that has just connected.

Shared workers need sandbox isolation unless their host sets `trusted: true`.
Only a machine for a single person can hold that person's harness sign-ins.
When a chat idles past `idleReleaseMinutes`, Work saves its workspace and
gives back the reservation. The next turn restores it. Closing a chat
releases its workspace and key for good. An Environment whose machines the
plan stops when quiet (a desk per person) should set `idleReleaseMinutes:
0`: its workspaces are then kept until the machine stops, and stop with it.

A plan reads `quietSince` on each machine: since when nothing on it is in
use, while it serves. It is null while a turn is queued or running in any
of its chats, someone used a terminal, a preview or a workflow command there
in the last two minutes, or a preparation runs. `holding.workspaces` counts
its live workspaces and `holding.stopped` the stopped ones it keeps. Waiting
work with `machine` set is a chat whose workspace a stopped machine keeps:
only that machine takes it, so a plan resumes that machine.

### A machine plan

On a custom Work server, pass one `hooks.machines` object. Its `plan`
takes `{ now, people, machines, work }` and returns the whole set of desired
machines. Names are stable. Each entry can include principals, placement
labels, an opaque cloud shape, a reason, a loss threshold and a desired
state. The infrastructure verbs `create`, `destroy`, `stop`, `start`
and `describe` belong to the host. Work records intent and enrollment
first and retries with stable operation identities under a replica claim.

This plan gives a solo operator's signed-in account a machine. The
deployment supplies `provisioner` using a registry recipe or its own code.

```ts
const machines = {
  ...provisioner,
  plan: async ({ people }) => people
    .filter(person => person.active && person.email === operatorEmail)
    .map(person => ({ name: "operator-desk", for: [{ user: person.id }] })),
} satisfies MachinesHook;
```

A company can read its own directory and join it to Work's accounts.
Keep the directory lookup in the plan and use stable Work account IDs.

```ts
const machines = {
  ...provisioner,
  plan: async ({ people }) => {
    const engineers = new Set(await directory.engineerEmails());
    return people.filter(person => person.active && engineers.has(person.email))
      .map(person => ({
        name: nameOf(person.id), for: [{ user: person.id }],
        labels: { pool: "engineering" },
      }));
  },
} satisfies MachinesHook;
```

Copy `machines-policies` for on-demand, per-person and per-chat-key
policies. Each owns its machines' lifecycle, so composing them never changes
what another's machines do (ADR 0364):

```ts
plan: compose(
  // A person's machine stops when quiet and is never destroyed for being
  // stopped: their sign-ins, volumes and images stay on its disk.
  onePerPerson({ prefix: "desk", role: { project, role: "engineer" }, stopWhenQuietMinutes: 60 }),
  // A review machine stops when quiet and is destroyed after 3 stopped days.
  onePerChatKey({ prefix: "pr", project, stopWhenQuietMinutes: 30, destroyStoppedAfterDays: 3 }),
  replaceNeverEnrolled({ minutes: 20 }),
)
```

Stopped machines count toward `onePerChatKey`'s `max`. At the cap, a chat
for a key with no machine takes the place of the machine stopped longest
(stopped 10 minutes or more, holding no live workspace, wanted by no
waiting work): the plan drops
it and Work destroys it, so stopped review machines never keep a new pull
request waiting for their days to pass. A running machine is never given
up. Give it `keep` (is the key's pull request still open?) so machines of
closed pull requests go first.

`replaceNeverEnrolled` replaces a machine that never connected once
(`attempts`, default 1), whatever `minutes` is. When its replacement does not connect either, it is
kept: a machine made the same way would fail the same way. Each machine's
facts carry `replacedUnconnected`, the count a plan of your own reads.

A plan entry's `project` names the project that accounts for the machine:
its events (`machine.stopped`, `machine.disk-low` and the rest) reach that
project's workflows as well as the projects in `for`. `onePerPerson` with
`role` sets it, so a project hears about its people's machines. Waiting work
with `machine` set must run on that machine: the policies start it and make
no other. Choose `machines-ec2` or
`machines-hetzner` for cloud verbs, `machines-workflows` to call an admin
project's enabled workflows, and `machines-install` for pinned Linux
worker images and user data. The `@catamorphic/work-server/testing` contract
kit runs a plan and verbs against a simulated Work server.

### Warm spares

A machine made when a chat arrives starts cold: the chat waits while it
boots, its Environment's image is built and its caches are filled. Keeping
machines ready is host code, from three pieces (ADR 0360):

- `onConnected({ machine, prepare })` on the machines hook runs once a
  machine's worker connected and it serves. Work calls it again until it
  resolves, so make it safe to repeat.
- `prepare({ project, environment })` prepares that machine for an
  Environment: its image is built or pulled there and each cache it
  declares is filled there, from a revision of `main` that went live. A
  workflow with `caches:write` does the same with
  `host["catamorphic.environments"].prepareMachine({ environment, machine })`.
  Asking again joins the preparation, and starts a failed one again. It
  names only a machine that takes its project's work (for the project, one
  of its chat keys, or anyone): any other is refused as an unknown machine.
- A plan entry with `spare: true` and `for: [{ project }]` is a spare. It
  takes only that project's chats that have a key, and its preparations. Work
  hands it to the first such chat as it places it: `for` narrows to that
  key under the machine's lock, so two keys never share a spare, and
  nothing is reset. Plan it for its key from then on.

Each machine's facts carry `spare` and `preparations` (`preparing`,
`prepared` or `failed`, with the error), so a plan tells a warm spare from a
cold one, and placement prefers a machine prepared for the chat's
Environment. `onePerChatKey({ spares })` with `prepareSpares` from
`machines-policies` does all of this:

```ts
const review = { prefix: "pr", project, environment: "review" };
const machines = {
  ...provisioner,
  plan: compose(onePerChatKey({ ...review, spares: 2, max: 20 })),
  onConnected: prepareSpares(review),
} satisfies MachinesHook;
```

Size `spares` by how many new chats can start within one preparation (the
image build plus the caches' fills). A spare is a running machine that does no
work, and it counts toward `max`. Spares fill free room only: at the cap
a new chat takes a stopped machine's place, never a spare. A machine is prepared for an Environment
only while the caches it holds were not evicted; Work makes a sandbox of the
image again every 8 hours, so the machine's own cleanup keeps it.

### A shared cache store

By default each machine fills its own copy of an Environment's caches, as
the first work that needs them there is prepared.
Pass `hooks.cacheStore` to share them (ADR 0360). A store has two
functions over a stream of bytes, `save({ key, archive })` and
`restore({ key })`, keyed by project, Environment, cache and the revision
of `main` a trusted fill ran at. After a fill publishes a cache on a machine,
a later pass saves its archive, off the chat's path; a machine that lacks
the cache restores the newest archive, and one whose copy is made again
restores the live revision's, before it runs the fill command, each only
when that archive was filled from the same declaration of the cache within
the last day (a restored copy keeps that fill's age). Work records each archive's digest when it saves
and accepts a restore only when the bytes that arrive are those, then runs
the size and secret checks a filled cache passes. Otherwise the machine
fills, as with no store. Only a trusted fill's cache is ever saved.

Cache archives pass through the control plane: the machine streams to
`/api/transfers/<transfer>` and the server streams to your store, a
chunk at a time, holding no transaction while bytes move. Size the server's
network for one archive per save and one per restore, each up to the cache's
`sizeMb` (16 GiB for the review pack), and keep that route reachable from
every worker. A transfer's token opens one stream. A save is stopped (413)
once it passed the cache's `sizeMb`, a quarter more and 64 MiB for the
archive's format, and a restore is cut off at the size Work recorded when it
saved, so neither a worker nor the store can make the other side write
without bound. The `machines-cache-store` recipe keeps archives in a
directory every replica mounts.

### Waiting, stopping and recovery

With a machines hook, chats wait when eligible capacity is unavailable.
The Environment's `waitMinutes` overrides `WORK_MACHINE_WAIT_MINUTES`
(default 30 minutes). The chat shows when its machine is starting or
resuming. Work destroys a machine only after it has released its live
work. When the plan wants a machine stopped, Work stops it once everything
on it is quiet: each quiet workspace is saved to its chat's branch, its
sandbox is stopped (never destroyed) and it keeps its reservation. While a
turn, a terminal, a preview or setup is in use there, the stop waits and
the machine's notice says so. A stop retains the worker's data directory,
volumes, sign-ins and stopped workspaces. The next message, terminal,
preview or workflow command for such a chat waits for that machine; the
chat shows it resuming, and the turn continues in the same sandbox with no
new checkout or setup. A stopped workspace is released when its chat
closes, is archived or moves Environment, and retired when its machine is
destroyed, reset for new owners or lost. A missing worker becomes
unreachable and then lost. Work retires its work and chats continue from
their last save when capacity returns. The plan gets the loss facts and can keep the name to replace it.
A machine someone stopped on its platform is not lost: when the hook's
`describe` reports it stopped and the plan wants it running, Work calls
`start`, and it comes back with its disk and its chats' workspaces as after
a reboot (ADR 0369). A hook with no `start` gets a notice saying so. A machine whose `start`
never answers is lost once it has been resuming for its loss limit and ten
minutes more.

A machine that was created and whose worker has not connected after five
minutes gets a notice and one log line (ADR 0369), with what its platform
reports. The install script calls `POST /api/workers/hello` with the
enrollment code before it installs anything, so the notice tells a machine
with no route to the server's public URL (nothing arrived) from one whose
install is slow or failed (the hello arrived). An install script of your own
should make the same call; it always answers 204 and consumes nothing. The
script uses `curl`, or `wget` where an image has only that. Fix
the cause, then revoke the machine (`DELETE /_work/operator/workers/:name`)
and the plan makes it again.
A change of principals that would expose the previous owner's state
waits for safe reset before the new owner can use it.

### Through the API

Use `GET /_work/operator/workers` for inventory and the latest plan result,
and `POST /_work/operator/machines/plan` to run a pass. Administrators
can use `GET /api/work/machines/workers` and `POST /api/work/machines/plan`.
A failing plan is visible in the inventory with its time and error.

Hand-enrolled machines are visible to the plan. It can update their
placement and reason. Use `POST /_work/operator/workers` to issue a code
and `PATCH /_work/operator/workers/:name` for placement changes. Use
`DELETE /_work/operator/workers/:name` to revoke the worker immediately.
Revoking a machine the hook made whose worker never connected destroys it,
and the plan makes it again.

## Add a control-plane replica

A replica on network Postgres is disposable (ADR 0190): everything durable
lives in Postgres or in its configuration, so any replica can be replaced by a
fresh one with an empty disk at any time.

1. Provision the same version with its own `WORK_DATA_DIR`. It may be empty
   and need not persist: it holds only session checkouts, sandboxes, and this
   replica's cache of what its origins hold as packs (`projects/.origins`,
   ADR 0356), which Postgres refills. An attached repository is stored as
   one snapshot of each commit the server followed or a chat started from,
   never its history (ADR 0371), so size the disk for the files of one
   commit of the largest repository plus its chats' files; a snapshot is
   downloaded again, from Postgres, the first time an empty replica needs
   it for a chat; the project's program (`.work/`) is read without it. Postgres (or the
   [origin bucket](#origin-storage)) holds the same: budget one commit's
   files per attached repository, plus what changes with each merge to its
   default branch and what open chats wrote. What no ref, chat or record
   still reaches is removed once a day (ADR 0376). A project attached
   before ADR 0371 still holds its whole history until the repository is
   attached again as a new project. Delete `projects` as a whole or not at all: chats' copies borrow
   from the cache beside them. Never
   share one data directory between two running replicas: a replica removes
   the sandboxes it finds there when it starts.
2. Supply the deployment's `DATABASE_URL`, `WORK_SECRET`, `WORK_VAULT_KEY`,
   `WORK_OPERATOR_SECRET`, `WORK_PUBLIC_URL`, the origin bucket's
   `WORK_ORIGIN_BUCKET*` variables when it has one, sign-in configuration
   (`WORK_AUTH_CONFIG`), and gateway configuration (`WORK_GATEWAY_CONFIG`)
   through the secret mechanism. Boot refuses a Postgres deployment without
   `WORK_OPERATOR_SECRET`, since every replica must answer the same operator
   credential. With TLS to Postgres (`sslmode=require` or stricter), the
   server checks the certificate against the host in `DATABASE_URL`, as Node
   does: name the host the certificate was issued for, not its IP address,
   unless the certificate lists that address. All replicas share one public
   HTTPS origin behind the load balancer; set `WORK_MDNS=off`. With more
   than one replica, give each the address the others reach it on,
   `WORK_REPLICA_URL` (such as its pod's `http://<pod IP>:4700`; never the
   public URL, which boot refuses), ADR 0375. Without it a replica guesses
   from where it listens, which on a host with several networks (a VPN,
   `docker0`, a CNI bridge) may be one the others cannot reach; each
   replica logs the address it gives at startup. Set
   `WORK_TRUSTED_PROXIES` to the balancer's (and any CDN's) addresses so
   sign-in limits count each person's address, not the balancer's; the
   limits are shared by every replica
   ([sign-in limits](stock-server.md#sign-in-limits)).
3. Start the normal server under a restart policy. Boot migrates with
   database coordination, checks that origin, secrets, vault key id, and
   sign-in configuration match, and registers a new machine
   (`node.<uuid>`, `plane=control`) with a renewable lease. The machine lives
   as long as the process: a restarted replica is a new machine.
4. Probe it. `/readyz` (readiness) answers 503 while its lease is not
   renewing, for example during a database failover, or while the machine is
   disabled; the balancer then routes around it. `/healthz` (liveness) answers
   503 only once the lease is lost, which is permanent (the database refused
   a renewal, or none landed for 45 seconds): the process then exits and its
   supervisor starts a fresh one. Never point liveness at `/readyz`:
   a database blip shorter than the 45 second lease would restart every
   replica. On Kubernetes, also set `terminationGracePeriodSeconds` to at
   least 30, so a stopping replica can let its chat turns finish (up to 15
   seconds) and move its work before it is killed. The image exits within 25
   seconds of SIGTERM whatever is still running.
5. Workers reach the replicas through the load balancer, and any replica
   answers any worker call (ADR 0187). A worker retries a failed call, such as
   a 502 or a replica restarting, without ending its session or interrupting
   its agents. Set the balancer's idle timeout above 30 seconds (a poll waits
   up to 20). For `/api/transfers/*` (ADR 0375), allow request bodies as
   large as the largest transfer (a save's pack reaches 1.5 GiB, a cache
   archive its cache's size), turn request and response buffering off (nginx
   buffers by default: `proxy_request_buffering off;` and
   `proxy_buffering off;`), and use no session affinity, so a worker's
   retries reach every replica. A worker owns its lease (ADR
   0192): its own calls renew it, and any replica runs its agents. Stopping a
   replica affects only the turns that replica was running: a stopping
   replica hands those on workers to the next replica and lets the others
   finish or interrupts them (see below), and a crashed
   one's are settled as interrupted by another replica once their turn lease
   lapses, about a minute later. The chats' next turns run on any replica. A
   worker that is away for more than 45 seconds is unavailable: its chats'
   turns wait, and in-flight operations its controllers stopped waiting for
   fail as uncertain. When it calls again, the same process simply carries
   on. A replica that queues an operation wakes the worker's poll it is
   serving at once, and one that receives a result wakes its own waiting
   turn at once (ADR 0207). Across replicas, a waiting poll checks the queue every
   250 milliseconds and a waiting turn checks for its result every 100
   milliseconds, so each operation takes a little longer with several
   replicas.
6. No replica keeps state another replica needs in memory (ADR 0193).
   Whether a chat is running, and whether it may be changed, comes from its
   turn's lease in Postgres, so every replica answers the same. An interrupt,
   close, or archive sent to any replica reaches the turn within about a
   second; a closed chat's workspace is given back only once its turn has
   stopped. One replica at a time publishes a project, creates a deployment
   runtime, or syncs a company project, under a claim in Postgres. A deploy
   applies on every replica at once: roles and program reads follow the
   published commit. Following workflow enablements move to each published
   revision one project at a time, after the project's deploy workflows
   (the ones that bind `project.deploy`), under a per-project claim, so no
   two replicas move one twice or out of order (ADRs 0330, 0331, 0355).

A restarted worker process connects under a new epoch. The operations it had
in flight fail as uncertain and are never replayed; its sandboxes and chats
carry on. Two processes must never share one worker's data volume: the older
one stops for good once the newer one connects. A new process whose clock is
behind its predecessor's waits up to 45 seconds for the old lease to lapse.

The operator can disable any machine with
`PATCH /_work/operator/machines/:id` and `{ "enabled": false }`. Lease fencing
blocks new claims and renewal of old execution ownership. A disabled
replica's lease lapses, its process exits, and its work is recovered like a
lost replica's. A disabled single server keeps running, answers 503 on
`/readyz`, takes no work, and resumes when its own operator API enables it
again. A disabled worker keeps its sessions: they do not silently move to a
different machine.

## Origin storage

A project's origin is its refs and its Git objects. On network Postgres both
live in Postgres unless the deployment names a bucket for the objects
(ADR 0376):

- `WORK_ORIGIN_BUCKET`, `WORK_ORIGIN_BUCKET_ACCESS_KEY_ID` and
  `WORK_ORIGIN_BUCKET_SECRET_ACCESS_KEY`, with
  `WORK_ORIGIN_BUCKET_ENDPOINT` for anything but AWS S3
  (`https://<account>.r2.cloudflarestorage.com` for R2),
  `WORK_ORIGIN_BUCKET_REGION` (default `auto`) and
  `WORK_ORIGIN_BUCKET_PATH_STYLE=on` for MinIO. Single objects and pack
  parts go to the bucket under `origins/`; refs, pack descriptions and
  history records stay in Postgres, which compares and swaps them. Boot
  writes, reads and removes one object there and refuses to start when the
  bucket refuses. An embedding host passes `hooks.originBytes` instead.
- Every replica must have the same bucket settings: the first boot records
  where the deployment's Git bytes are, and a replica with another bucket,
  or with none where the deployment has one, refuses to start. To start
  using a bucket on a running deployment: stop every replica, set the
  variables on all of them, start them, then move what Postgres already
  holds with
  `POST /_work/operator/origins/move-bytes` (body `{}` for every project, or
  `{ "projectId": "…" }` for one). It copies, then removes, and is safe to
  repeat; until it has run, objects Postgres still holds are read from
  there.
- Each origin is compacted once a day by one replica: what no ref, open (or
  recently closed) chat, deployment, run, enablement or other record reaches
  and that is older than a day is removed, and a replica with an empty disk
  installs one pack. `POST /_work/operator/origins/compact` with
  `{ "projectId": "…" }` compacts one now and answers its sizes before and
  after.

## Shared state and recovery

Network Postgres holds core state, Better Auth in its own schema, worker leases,
permission requests, runner jobs, project origin refs and (without an
[origin bucket](#origin-storage)) objects, members' program
drafts (refs in each project's origin, ADR 0191), deployment/app bundles,
and encrypted vault records. A member's draft is the same on every replica,
so any replica answers any `program_*` call, and replacing a replica loses
no draft. Neither `WORK_SECRET` (sign-in and notification
signing) nor `WORK_VAULT_KEY` (the credential vault) is stored in these records.
Back up the database and protect both secrets separately. Rotate the vault key
by moving the old key to `WORK_VAULT_PREVIOUS_KEYS`; see
[secrets and the gateway](secrets-and-gateway.md).

A replica that stops (SIGTERM) stops claiming work, returns its running
workflow jobs to the queue, lets its running chat turns finish (and
interrupts any still running after about ten seconds), gives its machine
back, moves its work to the other replicas at once, and removes its
sandboxes. Its turns leave first, while it still answers workers and
sandboxes (ADR 0367): a turn whose agent runs on a worker keeps running
there, its tool calls are answered until none is in flight, and it is then
handed to whichever replica serves next. Its agent's model calls go on
through the restart: one the stopping replica did not take is sent again by
the sandbox for up to a minute, and one already answering has ten seconds
to finish, after which it fails for the harness to retry. That resend is
the sandbox endpoint's, which ACP agents such as OpenCode always use and
Claude Code uses where it runs as its own user; Codex, and Claude Code
otherwise, call the gateway themselves and rely on their own retries. A worker asks a
control plane it lost again within five seconds.

A replica that restarts with an empty data directory first reads the
project again from its origin. Until that first read is done, tool calls
its agents made in the gap wait for it, and on a repository with a long
history they can pass their client's limit. A data directory on a volume
avoids this today (ADR 0367). A replica that dies is lost once its lease has lapsed
for 30 seconds (about a minute and a quarter after its last renewal). Every
replica checks for lost replicas every ten seconds and recovers their work:

- runnable workflow runs get a workspace on a live replica in their own
  Environment. Durable waits park their root's Allocation once no sharing
  child or batch compute is runnable and every invocation has ended. Cleanup
  must destroy the old sandbox before its physical capacity returns. Paused
  roots stay parked when their former machine is lost; a continuation gets
  fresh admission with current owner and connection authority. Its sandbox is rebuilt from the
  deployed commit and its step journal carries on; a step whose outcome was
  uncertain retries as after a restart. The run is placed for its owner
  with their current access, as a chat's next turn is. A run that no replica
  can take waits for one; a run whose Environment the project removed, or
  whose owner may no longer act, fails with the reason.
  Logical tenant run capacity is freed when the run ends. A parked run keeps
  its deployed artifact and journal, not its workspace files or processes.
  A runnable continuation with no available machine records ordinary placement
  demand, including work the host plans machines for;
- each chat's workspace on that replica is released; its next turn is
  admitted on a live machine and restores the workspace from its
  `sessions/<id>` branch. Chats on workers and on members' machines keep
  their workspaces: any replica runs their turns. A worker that is itself
  lost is handled the same way ([Lost machines](#waiting-stopping-and-recovery));
- the lost machine disappears from `GET /_work/operator/machines`.

Server agent sessions checkpoint to isolated `sessions/<id>` branches in the
shared origin after every settled turn. Relocation reconstructs the workspace
and model history; it does not migrate a live process or publish session edits
to project `main`. Failed checkpoint persistence is a failed turn requiring
recovery. Work not checkpointed before a machine is lost, and a chat's
background processes, are gone with it and never automatically replayed.
Members' program drafts live in the project origin (ADR 0191), never on a
replica, so losing one loses no draft.

A replica that starts with an empty data folder refills its copy of each
project's origin on first use. A read that arrives meanwhile waits for the
refill, and one that fails (the store, the network) fails only the work that
made it: a firing fails and is tried again, and no automation is paused for
it. Work pauses an automation only on a definite answer (its owner lost
access, the project no longer declares its Environment, a connection is gone),
checks it again whenever something would start it and after each published
revision, and resumes it once the check passes (ADR 0368). Events and webhook
requests that arrive meanwhile wait and are delivered in order on resume. Each
pause is a warning in the server's log that names the project, the workflow
and the reason (`Automation suspended`), a notification to the people who
manage the automation, and, for the project's own automations, a
`project.automation-suspended` project event; alert on any of the three.

## A member's This machine

Declare a project Environment with `device: "member"`, workload `agent`,
and appropriate role grants. The desktop's **Connect This machine** action starts
an authenticated SDK runner using its local sandbox provider. It receives no
Postgres credentials. Its operations are sealed to a key kept in the member's
desktop profile, whose public half the runner registers each time it
connects (ADR 0207). Discovery and every operation retain the member's current
project and Environment permissions. Closing the desktop or losing authorization
stops the runner. A new connection lifetime cannot revive an old allocation.
The runner renews its own lease through any replica, so its chats belong to no
replica: any replica runs their turns, and they continue when the replica
that admitted them stops (ADR 0192). While the runner is away, its chats' turns stay
queued instead of failing. When it connects again, a new connection cannot
revive the old workspace (see above): each chat is admitted on the new
connection and its workspace rebuilt from its `sessions/<id>` branch.

Stock local execution uses the controller topology: the host model loop and
connection broker stay on the server; sandbox commands and files run on the
member's machine. Native local CLI execution is not advertised by the stock host.
Do not call a controller sandbox a locally running model or promise offline use.

## Connections and verification

`WORK_GATEWAY_CONFIG` declares the connections the server brokers (MCP
endpoints, HTTP APIs, databases, Git hosts, model APIs); guards that review
them are code in a custom server. See
[secrets and the gateway](secrets-and-gateway.md). This is host endpoint
configuration, not workflow logic or a second role model.
Organization administrators connect the named service connections once;
projects commit which Environment binds which name in `.work/project.json`,
and roles grant the aliases (ADR 0172). Members authorize their own accounts
and explicitly review each workflow before enabling it. Service credentials
stay on the control plane: workers reach them only through the gateway, and
Postgres sessions are pooled on the control plane, not on workers.

Verify cross-instance sign-in, PKCE exchange, refresh, approval replies, chosen
machine execution, role revocation, and checkpoint recovery with deterministic
fixtures. Verify the installed release's contracts before applying these steps.
Live provider checks and production deployment need authorization for those
external actions; never simulate enrollment through direct database writes.

## Capacity and isolated development

For developer agents on managed machines, use an isolating backend
([sandbox backends](#sandbox-backends)): microsandbox where the machine has
KVM (or is an Apple silicon Mac), else the container backend under gVisor.
`WORK_SANDBOX=auto`, the default, picks between them and logs why. Install
and verify the runtime first: microsandbox's `msb` and access to
`/dev/kvm`, or Docker with a `runsc` runtime. Setting an environment
variable alone supplies neither. Keep microsandbox's machine-local state,
and the Docker daemon's data, on persistent storage.

Set these environment variables on each machine's service before starting it:

```dotenv
WORK_SANDBOX=auto
WORK_MAX_WORKSPACES=4
WORK_CAPACITY_CPU_MILLIS=8000
WORK_CAPACITY_MEMORY_MB=16384
WORK_WORKSPACE_CPU_MILLIS=1000
WORK_WORKSPACE_MEMORY_MB=1024
WORK_SANDBOX_IMAGE=oven/bun
```

With `auto`, a machine that can only run local processes refuses these
budgets at start instead of ignoring them.

Capacity is an admission budget, not total machine RAM or CPU. Leave room for
Postgres (if colocated), the stock server, model controllers, builds, and the OS.
Defaults reserve one core and 1024 MiB per sandbox; the default machine budget
uses available CPUs minus one and 75% of host memory, with eight workspace slots.
Set explicit budgets in containers: OS memory reporting may describe the host.

Agent definitions reuse `environment.requirements.resources`; there is no second
agent resource configuration file. For example, merge this into an ordinary
`.work/agents/developer.json` definition:

```json
{
  "environment": {
    "allowed": ["development"],
    "preferred": ["development"],
    "requirements": {
      "isolation": "sandbox",
      "resources": {
        "cpuMillis": 2000,
        "memoryMb": 4096,
        "commandTimeoutSeconds": 1800
      }
    }
  }
}
```

`resources` is what a workspace reserves on its machine. Its sandbox's
ceiling is set where it is placed (ADR 0362): `requirements.limits`
(`cpuMillis`, `memoryMb`, each at least its reservation) when the Environment
or agent names them; otherwise, on a machine whose `for` names one owner (one
person, one project, or one chat key), the machine's whole budget; otherwise
the reservation. A ceiling never exceeds the machine's budget. So a person's
own 8-CPU machine admits two chats that reserve 4 CPUs each, and either may use
all 8 while the other is quiet. Shared machines keep each sandbox to its
reservation unless an Environment names `limits`, which lets its sandboxes
compete for what the machine has beyond their reservations. A member's own
device keeps the reservation unless `limits` is set.

```json
"requirements": {
  "resources": { "cpuMillis": 2000, "memoryMb": 4096 },
  "limits": { "cpuMillis": 8000, "memoryMb": 16384 }
}
```

Microsandbox enforces whole-core CPU limits (multiples of 1000 millicores),
memory in MiB, and `storageMb` as the size of the VM's root disk, which holds
the workspace. The container backend enforces CPU in any millicores and
memory in MiB (Docker's `NanoCpus` and `Memory`, without swap). It cannot
cap a workspace's disk (the workspace is a Docker volume), so there
`storageMb` is reserved at admission and the machine's disk measured, not
enforced (ADR 0336; see [Disk](#disk)). GPU limits are rejected by the stock
providers.
Native host CLI execution does not enforce these sandbox limits; use controller
agents for this setup. The stock controller and connection broker remain outside
the sandbox. `resources.commandTimeoutSeconds` bounds one foreground command, an
agent's shell command included (ten minutes when unset). Longer work runs as a
background command: the built-in agent starts it with `run_background_command`,
follows it with `read_background_output`, and stops it with
`stop_background_command`. Background processes run inside the workspace on
the worker and end when the chat closes or the workspace is destroyed
(ADR 0174). The local-process backend has a workspace-slot budget but rejects
CPU/memory budgets; it is still for trusted single-tenant work only.

A managed session reserves its workspace at creation, including between turns.
Background development servers stay within the same sandbox and budget. Full machines
stop accepting new Allocations; already admitted sessions keep their placement.
Archive, close, or move unused sessions to retire their workspaces. Restoring an
archived session needs fresh admission. Workflow root allocations release on
termination. Cleanup runs on the owning node; capacity returns only after its
sandbox is destroyed. A stopped sandbox still has a reservation for safe
restart. A restarted container sandbox keeps its workspace (a Docker volume of
its own) and its volumes; under gVisor the rest of its filesystem starts over
from the image, so the setup step runs again and what an agent installed
outside the workspace and volumes is gone.

Inspect `GET /_work/operator/machines` for budget, usage, and
`acceptingWork`; `GET /_work/operator/machines/:id/workspaces` identifies
retained allocations, each with the room a cache fill running for it holds
(`cacheFillStorageMb`). Missing heartbeat or a cleanup error never frees capacity.
A sandbox creation whose answer was lost (its control plane stopped mid-create,
or the create failed) is resolved by asking the machine (ADR 0373): cleanup
destroys the sandboxes it names by the `allocationId` label and then frees the
room, waits while a create for it still runs there (an image build), and frees
the room once the machine says it holds none, after which that machine refuses
any create for it still on its way. A chat whose create failed creates again the
same way. Container, microsandbox and local-process machines of this release
answer; a machine that cannot (an older worker) keeps the room reserved. For
one of those, inspect the backend for the `allocationId` label, stop and remove
any matching sandbox, then use the loopback-only
`POST /_work/operator/machines/:id/workspaces/:allocationId/confirm-destroyed`
with `{ "confirmedDestroyed": true }` only after verifying physical cleanup.
The allocation must first be retired by closing/archiving/moving its session or
terminating its workflow. This is operator recovery, not a way to oversubscribe.
Do not switch a machine's sandbox backend while it still owns workspaces.

Member runners report their actual isolation and supported limits at registration;
This machine remains local trust even when it uses a VM. Unsupported requirements
are rejected before use, and the ceiling travels with sandbox creation.

### Disk

Disk is a resource Work manages on each machine (ADR 0336). Every 30
seconds a machine measures the filesystems its sandboxes write to (the
backend's state and, for the container backend, Docker's data root where the
worker sees it at the same path; a worker in its own container measures its
state, which is on the machine's disk; a server's database is not measured
for itself) and reports the one with the least room above its floor, with its
renewals. Set the floor and how long
Work's own leftovers stay:

```dotenv
WORK_DISK_FLOOR_MB=10240         # kept free on each filesystem; 0 keeps none
WORK_DISK_CRITICAL_MB=1024       # workflow runs start down to this; 0 keeps none
WORK_IMAGE_RETENTION_HOURS=24    # unused images, prepared deployments, sandboxes' Docker data
```

Without `WORK_DISK_FLOOR_MB` the floor is 10% of the filesystem, at most 10
GiB, on every machine many workspaces share: an enrolled worker, and a
server whose own sandboxes are containers or microVMs. A server that runs its
work as local processes (a single stock server's default) keeps only the
critical floor by default: its chats share one disk with its database and its
people's files, and holding them back would free nothing. A machine whose
free space is under its floor takes no new workspace: the work
waits as it does for CPU or memory, and the refusal says what the machine has
free and keeps, and that freeing space on it is what helps. The machines plan
sees each machine's latest report, with `disk.low` set while it is under its
floor, and decides what replaces it: the `machines-policies` on-demand policy
lets a machine short of disk go once it holds no work, and a machine with room
takes its place. Workflow runs start down to the lower critical
floor (by default 1%, at most 1 GiB), so a server whose chats stopped still
runs the workflows that free or replace machines, and nothing starts into a
truly full disk. A cache fill holds its cache's size on its machine while
it runs, and admission counts it against the machine's disk budget, under
the same lock: it starts only while its reservations fit the budget and
the machine's latest reported free space less that size stays above the
floor, as for any workspace, and the work it was made for starts without
the cache otherwise. A stock server's
database usually shares the measured filesystem: its growth counts too. An Environment's `storageMb` is reserved like memory, within
the disk less its floor, and admitted only while free space less it stays
above the floor; it is enforced only by microsandbox. A report the server
heard over 5 minutes ago (dated on arrival, not by the machine's clock) does
not hold a machine back.

The machine removes what Work left that nothing used for
`WORK_IMAGE_RETENTION_HOURS` of the time it ran, hourly and at once while
under its floor (a stretch it was stopped or down does not count, so a
machine resumed after days still has its images):
images it pulled or built itself that no container uses and no other machine
sharing the Docker daemon still claims (a claim is a tag each machine renews
daily while it uses the image, ignored after a week; never its default image, one it
found there, or a build from before builds carried their builder), and the
dangling images and build cache of each running sandbox with containers. A workspace keeps one `$WORK_PROGRAM` copy per
program commit it ran; a copy goes once no `exec` there used it for a day,
none used it since the workspace's oldest active turn began (at most a week
back), and none
starting or running uses it, and each `exec`'s output files go once its
result is recorded. A deployment's prepared copy goes the same way as an
image: once no run's sandbox started from it for
`WORK_IMAGE_RETENTION_HOURS` and none mounts it, along with whatever an
interrupted preparation left; the next run of that deployment prepares it
again. A copy is on the disk the machine measures and is not reserved, since
its size is unknown before its install. Volumes and caches keep their own
retention. A failed turn,
run, `exec` or cache fill on a machine under its floor says so with the
machine's numbers (the turn's error kind is `out_of_disk`, and its attempt's
diagnostics keep the line); output that says `ENOSPC` gets the same
explanation, but only the machine's own measurement starts an episode. The
first report under the floor logs it and records `machine.disk-low` once per
episode, with the report: every project the machine's `for` names hears it
as a project event, and so does the host's `machines.onEvent` where the
server has a machines hook. The episode ends once free space is back above
1.1 times the floor. `GET /_work/operator/machines` shows each
machine's `disk`, `diskLowSince` and `usage.storageMb`.

## Assign a development machine to one user

Environments say what work needs; they never name a machine (ADR 0167). A
machine for one person is a worker whose principals name only them: enroll it
with `"for": [{ "email": "dana@example.com" }]`, change an enrolled
worker's principals with `PATCH /_work/operator/workers/:name`, or let the
machines plan give each person one ([A machine plan](#a-machine-plan)).
Their chats prefer it to shared machines, nobody else's work lands on it, and
it may run their own Claude Code and Codex sign-ins and files (ADRs 0184, 0213, 0342). Access decides placement,
not OS accounts or network access on the machine.

Choose the trust boundary before provisioning. Control-plane replicas carry
the whole deployment's authority. Put developer machines in as workers (or as a
member's **This machine** runner); neither receives Postgres, vault, or
sign-in secrets. A worker that serves several people must isolate their
agents from each other: microVMs or gVisor, never plain processes unless the
operator marks those people as trusting each other.

## Images, containers, and egress

An Environment chooses its sandbox (ADR 0176) in `.work/project.json`:

```json
{
  "environments": {
    "review": {
      "workloads": ["agent"],
      "image": ".work/images/review.Dockerfile",
      "requirements": { "containers": true },
      "network": { "egress": "allowlist", "allow": ["github.com", "*.npmjs.org"] },
      "approvals": { "waitMinutes": 60 }
    }
  }
}
```

- `image` is an OCI reference (`node:22`) or a project Dockerfile.
  Microsandbox and container machines boot images; the container backend
  pulls a missing image with its Docker daemon. A Dockerfile needs a machine
  with a builder: the container backend builds with its own daemon (the
  classic builder, so BuildKit-only Dockerfile features are not available);
  microsandbox needs `WORK_IMAGE_BUILDER=docker` (or `podman`) and that CLI
  and its daemon on the machine. The build context is the Dockerfile alone;
  each machine builds a digest once and keeps it cached. Build steps (`RUN`)
  use the builder's network, not the Environment's `network.egress`, so
  review a Dockerfile's downloads like the rest of the program, or give the
  builder's daemon a restricted default network or proxy.
- `requirements.containers` places the work where the sandbox gets its own
  container runtime, and the image must ship `dockerd`: use `docker:dind` or a
  Dockerfile `FROM` it. On microsandbox, Docker runs inside the VM (on by
  default; `WORK_SANDBOX_CONTAINERS=0` turns it off) on a private disk. On the
  container backend under gVisor, the sandbox's own daemon runs inside the
  sandbox (with all capabilities, which gVisor virtualizes, and without
  iptables, since gVisor has no NAT): nested containers reach each other and
  the sandbox, published ports answer on the sandbox's `127.0.0.1`, and
  nested containers reach the outside only through the sandbox's proxy,
  which the sandbox's Docker CLI hands every container and build it starts.
  The machine's `runsc` needs `--net-raw` for this. Under runc the sandbox
  must be privileged, so the container backend offers containers there only
  with `WORK_CONTAINER_PRIVILEGED=1`; `WORK_SANDBOX_CONTAINERS=0` turns them
  off on either runtime. Without a volume at `/var/lib/docker` the nested
  daemon's images live in the sandbox and go with it (under gVisor, also
  with a restart).
  A trusted local-process machine offers containers with
  `WORK_DOCKER_SOCKET=/var/run/docker.sock`: each sandbox gets its own
  endpoint as `DOCKER_HOST` that serves only the API routes and settings the
  Docker CLI and Compose use. The sandbox sees only what it started, cannot
  run privileged containers, add capabilities or devices, share host
  namespaces, use other volume drivers, or mount host paths outside its
  workspace, and everything it started is removed with it. Images are a
  cache shared by the machine. Builds use the classic builder
  (`DOCKER_BUILDKIT=0` is set for the sandbox), so `docker buildx` and
  BuildKit-only Dockerfile features are not available there. Where Compose
  is a per-user plugin (Docker Desktop), also set `WORK_DOCKER_CLI_PLUGINS`
  to that plugin directory.
- `network.egress` is `open` (default), `gateway` (only this server's public
  host and port, from `WORK_PUBLIC_URL`, and DNS), or `allowlist`.
  Microsandbox enforces it in the VM's network, containers inside the VM
  included. The container backend enforces it without a firewall (ADR 0204):
  a restricted sandbox has no network interface but loopback, and its only
  way out is a socket mounted from the machine, where the worker serves an
  HTTP proxy that admits the allowlist (`CONNECT` for TLS, absolute URLs for
  plain HTTP), resolves names itself, checks every address a name resolves
  to, and refuses everything else with 403 (a host that is not a valid name
  or IP literal with 400). The machine's own addresses (loopback, link-local
  such as cloud metadata) are reached only through an entry naming that
  exact address and port, such as a development gateway's
  `127.0.0.1:<port>` (or `localhost:<port>` for loopback).
  A forwarder in the sandbox, run with the image's Bun or Node, listens on
  `127.0.0.1:3128`, and `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and
  `NODE_USE_ENV_PROXY` point there. Tools that ignore proxy variables, and
  anything that is not HTTP (Git over SSH, for example), have no network;
  use HTTPS remotes. The machine's `runsc` needs `--host-uds=open` for this;
  runc needs nothing. A restricted image must already contain git, bash,
  and Bun or Node, since the setup step cannot install them.
  Local-process refuses such Environments unless the operator sets
  `WORK_UNENFORCED_EGRESS=accept`, which runs them with open egress.
- `volumes` (ADR 0208) keep directories on the machine across a member's
  sandboxes. Microsandbox keeps each as a named volume (a disk for an
  `exclusive` one, sized by `sizeMb`), and the container backend as a Docker
  volume named `work-volume-<key>`; both mount at absolute paths or under
  `~`, the image user's home. Local-process keeps them only under `~` (each
  sandbox's own home) and refuses absolute paths. A machine forgets a volume
  no sandbox used for `WORK_VOLUME_RETENTION_DAYS` (default 30), checked
  hourly; a volume a sandbox still mounts, even a stopped one, is kept.
  Microsandbox keeps volumes only where the Work server gives it a state
  directory, as the stock server and workers do.

Machines advertise `images`, `images.build`, `containers`,
`network.policy`, `network.setup`, `commands.separate`, `caches`, `disk`
(it reports its disk, ADR 0336), and `volumes`, `sign-ins` and one
`sign-in:<harness>:<member>` per member signed in on them, and a
local-process machine `harness.claude-code` and `harness.codex` when those
CLIs are on its `PATH`; `GET /_work/operator/machines` shows them with the
machine's `descriptor.backend`. An Environment no machine satisfies reports
which capability is missing. Sandbox budgets include nested containers; the
microsandbox Docker disk has its own size, and local-process containers are
not budgeted.

### Setup and volumes

Images hold a team's toolchain; setup and volumes hold what the project
installs with it, so the second workspace on a machine starts from warm
caches (ADR 0208):

```json
{
  "environments": {
    "dev": {
      "workloads": ["agent"],
      "image": ".work/images/dev.Dockerfile",
      "requirements": { "containers": true },
      "setup": {
        "command": "corepack enable && pnpm install --frozen-lockfile",
        "timeoutMinutes": 45
      },
      "volumes": {
        "pnpm": "~/.local/share/pnpm/store",
        "docker": { "path": "/var/lib/docker", "exclusive": true, "sizeMb": 20480 }
      }
    }
  }
}
```

- `checkout.command` says how a new workspace gets the commit it stands
  on (ADR 0353). A sandbox fetches that commit from the Work server with
  Git: Work makes the project folder a repository whose remote `work`
  serves the commit, its tree and its files and nothing else, and runs the
  command there with `WORK_BASE` naming it, before setup and before the
  chat's secrets, grants or earlier work arrive. When it ends, `HEAD` must
  be that commit, or the turn fails with what the command printed. Without
  one, Work runs `git fetch --depth=1 work "$WORK_BASE" && git checkout
  --force --detach FETCH_HEAD`: every file, no history. A large monorepo
  takes less, for example one cone without the other files' contents:
  `"checkout": { "command": "git sparse-checkout set --cone apps/web .work
  && git fetch --depth=1 --filter=blob:none work \"$WORK_BASE\" && git
  checkout --detach FETCH_HEAD", "timeoutMinutes": 15 }` (15 minutes by
  default, 240 at most). The token that lets the sandbox fetch lives in
  the command's environment only and ends with it, so a checkout that left
  files out cannot read them later: the command fetches what the work
  needs, and Git says so when something asks for more. A fetch may leave
  out file contents (`--filter=blob:none`, `blob:limit=<n>`) or trees
  (`tree:<n>`) and use no other filter, and an object asked for by its id
  is served only when the commit reaches it. It runs again in a
  workspace rebuilt after idle release, and when the base moves, where Git
  sends only what the checkout lacks. The chat's own commits and uncommitted
  files come back on top of it afterwards. Keep `.work` in a sparse cone.
  The image's Git must be 2.31 or newer, which reads the token from the
  command's environment. A sandbox that cannot fetch (an older Git, a
  gateway it does not reach) gets its base uploaded instead when the
  Environment names no command, and the server's log says why ("A sandbox
  could not fetch its base from the gateway; uploading it instead"). The
  gateway's address is the server's public address (`WORK_PUBLIC_URL`, else
  `http://127.0.0.1:` and `PORT`): one sandboxes cannot reach, or one that
  names a port the server does not listen on, sends every base by upload,
  and the chats still start. Look for that line after changing either. The upload
  is a pack the server writes to its temp folder and sends in parts of
  4 MiB, reading one part at a time, so it needs disk for the pack and no
  memory to speak of. A cache fill's sandbox gets its revision the same
  way, by this command (ADR 0366).
- `setup.command` is a shell command run in the project folder of every
  new workspace before its first turn, once the chat's secrets and the
  member's personal files are in place, again when the command changes,
  and again when the workspace's base moves (a review chat reset to each
  push), unless a project workflow listens for the setup event: then a
  sandbox that already set up is kept and the workflow decides (below). A
  workspace rebuilt after idle release runs it again. Its first
  failing command stops it. Output is appended to `.work-session/setup.log`
  beside the project, and the chat shows that the workspace is being set
  up. A failure, or a run longer than `setup.timeoutMinutes` (30 by
  default), is told to the agent with the end of the log; the turn goes
  on, and setup runs again before the next turn. The command reads what it
  runs on and why (ADR 0354): `WORK_BASE` is the commit the workspace
  stands on; `WORK_PREVIOUS_BASE` is the commit this sandbox's last setup
  ran on, unset when the sandbox has not set up yet; `WORK_SETUP_REASON` is
  `created` (a new workspace), `rebuilt` (made again, as after idle
  release), `base-moved` or `changed` (the command changed), the reason
  the setup event carries. A setup on its own
  network (below) reads them too. An install that takes minutes can skip
  what did not change, such as `[ -n "${WORK_PREVIOUS_BASE:-}" ] && git
  diff --quiet "$WORK_PREVIOUS_BASE" "$WORK_BASE" -- pnpm-lock.yaml ||
  pnpm install --frozen-lockfile`, where the checkout holds both commits.
  A member may add their own `setup` in `.work/personal/environment.json`:
  it runs after the Environment's with the same variables, only in their
  own chats in Environments with `"personalCredentials": true`, and only
  for turns they wrote.
- `setup.network.allow` lists the only hosts the Environment's setup
  reaches while it runs (ADR 0257), for an Environment whose `network` is
  `gateway` or `allowlist`; `setup.secrets` names the project secrets it
  runs with: `"setup": { "command": "pnpm install --frozen-lockfile",
  "network": { "allow": ["registry.npmjs.org", "npm.pkg.github.com"] },
  "secrets": ["NPM_TOKEN"] }`. A name listed there and not in the
  Environment's own `secrets` is the setup's alone (ADR 0358): it is in the
  environment of the setup command and of the commands a setup run starts
  `in: "setup"`, and never in a turn's sandbox, the agent's process, a
  subagent, or a command `in: "session"`. Use that for a registry token an
  install needs and the agent that then reads untrusted code must not
  have. The same rule decides what may be named as for the Environment's
  own list: a secret the project declares, not a webhook signing secret,
  not a variable Work depends on. In a member's own chat it is given only
  to the setup of a turn the owner wrote, and only where the machine
  isolates its owner; a setup that ran without it tells the agent. Its
  value is masked in the setup log, both in what the agent is told and in
  the `setup.log` that stays in the sandbox (which keeps the last 256 KiB
  of each run), and in what a run's commands print; each delivery is
  audited by name and fingerprint. When a setup's command ends, Work ends
  what it left running: its process group, and any process that still
  carries the setup's mark in its environment (`WORK_SETUP_RUN`). What Work
  does not do: it does not look at what the setup writes. A file the setup
  leaves with the value in it (an `.npmrc`, a cached credential, a config
  an install script wrote) stays in the sandbox for the agent to read
  unless the setup removes it. Pass the token by environment and have the
  command delete what it wrote, such as `trap 'rm -f .npmrc' EXIT`. And it
  cannot vouch for code the setup runs from the checkout. The command and
  the list of secrets are the project's, but the checkout is the chat's
  base: a package's install scripts run with the secret and can write it
  anywhere the setup can, or hand it to a process that hides from Work. On
  a base the project does not control, such as a pull request's head, a
  setup with secrets must not run the base's scripts: install with
  `--ignore-scripts` (`pnpm install --frozen-lockfile --ignore-scripts`,
  `npm ci --ignore-scripts`, `bun install --ignore-scripts`), and run the
  scripts the review needs in a later step without the secret. `setup.secrets` needs
  `setup.network`: only that setup runs in a sandbox holding its base
  alone, where nothing an agent ran before could read the value from the
  setup's process. It runs in a new sandbox holding the
  workspace's base commit alone, with no grant, gateway variable or other
  secret, widened to those hosts (not even the gateway), and narrowed again
  before the session's work, grants, secrets and files arrive; a setup that
  must run again gets a new sandbox in the same Allocation, at once where
  no workflow listens for the setup event, and when a run asks where one
  does (below). Every chat's
  workspace stands on a commit (the ref a delivery gave it with
  `workspace: { ref }`, else the repository's default branch), so every
  chat runs it; a chat whose sandbox holds its owner's sign-in from the
  start is told it did not run. Such an Environment
  declares no volumes, which would carry what agents wrote into the next
  setup; it declares read-only `caches` instead (below). It needs a machine that advertises
  `network.setup`: the container backend wherever it enforces
  `network.policy` (the worker narrows by itself when the setup's time is
  up), or local-process under `WORK_UNENFORCED_EGRESS=accept`. Microsandbox
  fixes a VM's network when it is created and does not offer it. The hosts
  you list could receive the base checkout and the secrets the setup names.
- `commands: { "separate": true, "connections": ["github"] }` runs the
  agent's commands apart from it (ADR 0332): each sandbox is an agent
  container (the harness, its grants, model and Work tool endpoints, its
  state) and a command container (setup, `exec`, terminals, background
  processes, the agent's shell commands, Docker) sharing only the checkout.
  The worker serves each sandbox's command socket into the agent container
  alone and runs what arrives there in the command container. Commands hold
  grants only for the bindings `connections` lists, never a model's. It
  needs `commands.separate`: the container backend wherever it enforces
  `network.policy` and runs no privileged containers. The command container
  gets the Environment's `requirements.resources`; the agent container its
  own share, `"agentResources": { "cpuMillis": 1000, "memoryMb": 2048 }` by
  default, and the Allocation reserves both, so size `capacity` for the
  pair. A chat whose harness runs outside the sandbox (the built-in agent)
  and a workflow's sandbox get the command container alone and reserve no
  agent share. In the agent container the runner runs as root and the harness as
  uid 10001; the checkout's group is gid 10001, and every `git` in the
  image is replaced there by Work's, which runs in the command container.
  Codex cannot run in such an Environment (it picks its own shell);
  Claude Code loads no settings files there; an ACP agent needs
  `"acp": { "shell": true, "projectConfig": false }` in its definition,
  which OpenCode cannot honestly state.
- A project workflow sets workspaces up by binding the setup event in its
  own source (ADR 0355): `triggers: [trigger("session.workspace-setup",
  {})]`, with `where` to narrow it, such as `{ where: { payload: { session:
  { key: { $prefix: "pr-" } } } } }`, enabled as a project automation.
  `setup.workflow` was removed. An Environment names no workflow, a manifest
  that still has the field is invalid and says to bind the trigger, and
  `setup` takes `command`, `timeoutMinutes`, `network` and `secrets`, with
  or without a command. Work records the event where setup is due, after
  `setup.command` where it ran one, and the turn waits for every run the
  event starts for a project automation, within `setup.timeoutMinutes`.
  Several listening workflows all run, and the turn goes on when all have
  ended. A run that fails or is canceled, a listener that could not start,
  or the deadline (runs still going are canceled) is a failed setup: the
  agent is told, the turn goes on, and setup is asked again before the next
  turn. The event's `input.payload.detail` has `reason`, `environment`,
  `workspace: { ref, commit }`, `previous: { commit } | null` (the base
  this sandbox last set up on) and `sandbox`. A workflow decides by the
  operations it calls, never by what it returns. `exec` with `in: "setup"`
  runs on the setup's network as above and is accepted only from a run the
  chat's setup event started; `in: "session"` runs on the chat's own.
  `$WORK_PROGRAM` names a read-only copy of the run's `.work/` folder for
  trusted files; `cp` keeps that mode, so `cp -f` replaces an earlier copy.
  A member's own automation may bind the event, but the turn never waits
  for it and it may not run commands `in: "setup"`. A project automation
  hears a member's own chat only when it declares `sessions:write`; the
  project's own chats need nothing extra. Chats in folders on people's
  computers record no setup event. The attempt records the wait in two
  phases (ADRs 0354, 0358): `setup.dispatch`, from the event being recorded
  until every run it starts had begun, and `setup.workflow`, the time those
  runs then took. Each `exec` result says how long its command waited
  before it started (`waitedMs`: the workspace or a new sandbox, the
  program's copy, the network) and how long it ran (`durationMs`), so a
  slow setup shows which of the three it was.
- `sandbox` in that event says what Work did. `"new"`: the sandbox has not
  set up before (Work made it for this turn, or its earlier setup failed),
  and Work ran `setup.command` in it first. `"kept"`: the
  chat already set this sandbox up, and setup is due because the base moved
  or the command changed. Work replaced nothing and did not run
  `setup.command` again; it moved the checkout to the new base in place
  (Git sends what it lacks, and ignored files such as installed packages
  stay). A sandbox is not kept while another session's turn runs in the
  workspace: it is replaced as before. If a run then calls `exec` with `in: "setup"` and the setup has a
  network of its own, Work makes a new sandbox at that point (same
  Allocation, base checked out, `setup.command` run in it on that network)
  and runs the command there. Later `in: "setup"` calls of the same setup
  use it, and the chat's saved work and credentials arrive after. What a
  run did in the kept sandbox before asking is lost with it, so network
  work goes first. If no run asks, the sandbox, its checkout and what setup
  installed stay, and setup is recorded done for the new base. `in:
  "session"` never asks for a new sandbox, and without a setup network
  `in: "setup"` runs in place. To decide,
  `host["catamorphic.sessions"].changedPaths({ sessionId, from, to })`
  answers `{ paths, truncated, complete }` from the chat's ref on the
  control plane: at most 2000 paths, and `complete: false` with no paths
  when the chat's history does not hold a commit, to be read as
  "everything may have changed". A workflow compares `previous.commit` with `workspace.commit`
  and asks only when a lockfile changed. The `session-workflows` skill and
  the `pull-request-reviews` pack's skill each hold a worked example.
- This changed what a push costs. Where a workflow listens, a push no
  longer reruns `setup.command` by itself in a sandbox that already set up:
  the workflow asks for the setup's network to have it run again. Where
  nobody listens, nothing changed: every push replaces the sandbox of an
  Environment whose setup has a network and reruns the command. A kept
  sandbox reviews a later revision where an earlier revision already ran
  code. That is the workflow's choice, and there is no other switch.
- `volumes` name directories kept on the machine for each owner (a member,
  or the project for its own chats and runs) and project: the owner's next
  sandbox on that machine mounts the same directory, and nobody else's does.
  A path is absolute or starts with `~/`, the sandbox user's home. Point
  package stores and caches at them, such as pnpm's store above.
- An `exclusive` volume, such as a Docker data root or a database's data
  directory, is mounted into one sandbox at a time. Placement records which
  sandbox holds it, in Postgres, so every replica agrees; a sandbox that
  starts while another of the same owner's holds it gets an empty temporary
  one that goes away with it, and its agent is told. The hold ends when the
  holding sandbox is destroyed. `sizeMb` sizes the disk a backend gives an
  exclusive volume when it needs one.
- Volumes stay on their machine: moving to another machine starts cold.
  They hold whatever the owner's code writes there, credentials included.
  Machines advertise `volumes` when their backend keeps them; local-process
  keeps only paths under `~`. A machine forgets volumes nobody used for 30
  days (`WORK_VOLUME_RETENTION_DAYS`) and a member's volumes when a pooled
  machine is reset.
- `caches` name directories every sandbox of the Environment mounts read
  only, setup's on its own network included, and that only a trusted fill
  writes (ADR 0334): `"caches": { "pnpm": { "path":
  "~/.cache/work/pnpm-store", "sizeMb": 16384, "fill": { "command": "pnpm
  fetch --store-dir ~/.cache/work/pnpm-store", "timeoutMinutes": 30 } } }`.
  A machine's copy is made while the machine is prepared for the first
  chat or workflow run that needs it, before that work's sandbox, under its
  Allocation (ADR 0372): restored from a [shared cache
  store](#a-shared-cache-store) where it holds that cache, else filled by
  the cache's command at the revision of `main` that last went live
  (`applied` after the deploy gate), with that revision's cache command,
  path, size, image and setup network and secrets, in a short-lived sandbox
  holding that revision alone, with no grant, within the work's resource
  limits. The work's own code never runs there and never writes a cache.
  Only a machine that takes the project's own work (for the project, one
  of its chat keys, or anyone) fills; a machine kept for a member restores
  from the store at most, and nothing it holds is saved.
  The sandbox fetches that revision from the Work server with Git, as a
  chat's workspace does and with the Environment's own `checkout` command,
  so a cache is filled against the files the Environment's chats see: a
  fill command that reads a file outside a sparse cone needs the cone to
  include it. The sandbox is made on the Environment's network, and reaches
  the hosts in `setup.network.allow` only while the fill command runs (ADR
  0366); the work's own sandbox is made only after it is gone. A host that
  serves its sandboxes no gateway uploads the revision in parts instead.
  Work publishes the new generation only when the fill exited 0, stayed
  within `sizeMb` (10 GiB by default) and holds none of its setup secrets'
  values, both checked once the fill's sandbox is gone from a fresh helper
  that mounts the generation read only and has no network and no setup
  (Work's own sandbox), so a sandbox sees the old cache or the new one; a
  failed or refused fill's generation is emptied, and a sandbox or helper a
  stopped replica left is removed on the next pass. The secret check
  catches a trusted fill command's accidents, not a hostile command. Other
  work on the machine that needs the same cache meanwhile waits for it and
  mounts it. A fill that fails, runs past its `timeoutMinutes`, or finds the
  machine's free disk less `sizeMb` under its floor (ADR 0336) leaves the
  work to start without the cache: setup installs from the network, and
  the attempt (its `cache.fill` phase) and the agent say why. After a
  failure, chats and runs on that machine try that revision again only
  after 30 minutes. A copy behind the live revision is used as it is; it is
  made again when the cache's command, path or size, the image or the
  checkout changed, or once it is a day old. A machine preparation makes
  every copy behind the live revision again, and is how an operator or a
  workflow with `caches:write` asks for a machine's copies now
  (`host["catamorphic.environments"].prepareMachine({ environment, machine
  })`); nothing else asks for a fill. Copies live on each machine as Docker
  volumes, one per generation, and each mount retires the generations that
  are neither published nor being filled. A setup that may mount (a sandbox
  with its own Docker) can lay a writable overlay over a cache, so a
  changed lockfile fetches only what is new (the review pack does). Each copy holds `.work-cache.json` (the commit of `main`
  that filled it and when), and a new workspace's agent is told the same.
  A copy no sandbox mounted for `WORK_VOLUME_RETENTION_DAYS` is evicted,
  and a pooled machine's reset forgets them all. `GET
  /projects/:id/environment-caches` (`automations:read`) lists each cache's
  copies, sizes, last use and recent fills with their errors. Only the
  container backend offers `caches`, and it refuses them in a privileged
  runc sandbox, whose root could remount one writable; under gVisor they
  are enforced.

## Members' own sign-ins and files

An Environment with `"personalCredentials": true` lets a member's chats run
Claude Code and Codex on the member's own Claude and ChatGPT sign-ins, made
from the Work app on a machine of their own (ADRs 0199, 0213, 0342,
[harnesses](harnesses.md#members-own-sign-ins)), and lets their listed files
reach their own chats. The sign-in never leaves that machine: the worker
reports only `sign-in:claude-code:<member>` and `sign-in:codex:<member>` in
its offer, and placement takes only a machine reporting the chat owner's. A
sign-in runs only on the member's own machine: a worker whose principals name
only that person, or a single server's own machine whose operator set
`WORK_PERSONAL_CREDENTIALS=accept`. A machine holds one person's sign-ins at
most (that person may hold both), so a shared machine runs Claude Code and
Codex on keys whatever its isolation. The sign-in lives on that machine's
disk, so the machine has to persist: a desk the host plan keeps for the member,
or a hand-enrolled worker whose principals name only that person, not a
machine the host plan destroys when idle. `onePerPerson` from
`machines-policies` stops a quiet desk and never destroys it for being
stopped. A sign-in names the Environment it is made with (ADR 0363): on a
machine whose sandboxes run images, the worker runs the login in a
short-lived sandbox of that Environment's image, so the CLI that signs in is
the one the chats run, and the worker image needs no `claude` or `codex`; on
local processes the login runs the machine's own CLI. A sign-in begun while
the member's machine is stopped is waiting work of kind `sign-in` with
`machine` set to that machine, so a plan that starts a machine for work
waiting for it (every `machines-policies` policy does) starts it; it waits
10 minutes at most. Whether a member's use of
their plan this way is allowed under the provider's terms remains the
operator's responsibility. Personal files follow the isolation rule:
microsandbox, gVisor containers, a worker whose principals name only that
person, or the member's device. A process-isolated machine (local
processes, or containers under runc) that serves several people (a
`trusted` worker, or the control plane itself) refuses them unless its
operator sets `WORK_PERSONAL_CREDENTIALS=accept` on that machine (the
worker's own environment, like `WORK_UNENFORCED_EGRESS`), which advertises
`credentials.personal`. Give such Environments egress to `api.anthropic.com`,
`claude.ai`, `claude.com`, `platform.claude.com` and `console.anthropic.com`
for Claude Code, and to `chatgpt.com`, `auth.openai.com` and `api.openai.com`
for Codex, when they restrict it. A company
that wants Codex or Claude Code for everyone binds a model connection
instead ([harnesses](harnesses.md)).

The same placements receive the secrets an Environment lists, with each
member's own value in their own chats (ADR 0206,
[secrets in Environments](secrets-and-gateway.md#secrets-in-environments)).
A project chat receives the shared values on a sandboxed machine or on a
worker whose principals name only that project.

## Unattended agents

A committed agent's `sandboxing` decides what leaves its sandbox:
`contained` keeps every change in the sandbox, pushes nothing, and calls only
read connection actions, `propose` may propose but not deploy or publish,
`publish` may do what its roles allow. The Work server defaults project
agents to `propose`. Its `toolPolicies` narrow tools on the server as on the
desktop. A Claude Code or Codex agent's own permission mode is separate:
`harnessPermissions` (see [harnesses](harnesses.md)).

An approval in a project chat goes to the approvers the automation named when
it delivered (`deliver({ key, audience: "project", approvers: { members: [...],
roles: ["reviewer"] } })`). They get a notification, the chat appears for
them, and they may answer its approval card without otherwise holding the chat.
It waits `approvals.waitMinutes` (30 by default) and then is denied with a
reason. A chat with no approvers refuses at once, unless a project automation
listens for its requests (`session.request-opened`, ADR 0352): the approval
then waits for that automation's answer, `approvals.waitMinutes` where the
Environment sets it, else two minutes.

## Terminals and previews

A member works in a chat's workspace beside its agent (ADR 0209): the chat's
owner, or anyone with `sessions:write` for a project chat. A terminal is a
login shell (bash, else sh) started as one of the workspace's background
processes, on a pseudo-terminal when the sandbox has util-linux `script` (or
the BSD `script` of macOS for local-process there), else an interactive shell
on a pipe, which the open answer reports as `pty: false`. It starts in the
project folder with the Environment's secrets (ADR 0206) loaded when the
workspace has them. A project chat whose workspace holds the project's
secrets opens a terminal only for someone holding `secrets:write`.
`POST /api/projects/:id/agent/sessions/:sessionId/terminals`
opens one, readmitting and starting the chat's workspace when it was given
back; its output is read with `GET .../terminals/:terminalId/output?cursor&waitMs`,
and `POST .../input`, `POST .../resize` and `DELETE .../terminals/:terminalId`
follow. Only the person who opened a terminal reaches it. A terminal ends
with its workspace. Using a terminal (typing, or reading its output) or a
preview keeps the workspace from being released as idle, as a turn does.

`/api/projects/:id/agent/sessions/:sessionId/previews/:port/*` forwards any
HTTP request to that port inside a running workspace, made by the sandbox's
own Bun or Node (20 or later), so it works on every backend and behind
restricted egress. Bodies travel as sent, every `Set-Cookie` comes back, and
a redirect to the server itself stays below the preview. Responses are capped
at 16 MiB, and WebSocket upgrades (live reload) are not forwarded. A preview
never starts a workspace. The desktop opens a remote chat's terminal as a
terminal tab and its preview in a browser tab, adding the member's
credentials itself; other clients send the member's bearer token.

## Docker, development services, and private HTTP

Catamorphic does not require a team service manifest or parse Compose files.
Agents run `docker compose up`, package scripts, or other ordinary commands
in an Environment that asks for `containers` (above). Advertising a custom
`docker` capability does not install Docker or grant access to a socket, and
no sandbox receives the host's Docker socket directly.
Keep database volumes outside disposable checkouts and back them up through the
host's normal process. Archiving or moving a session can destroy its workspace.

The host owns HTTP routing and access protection. Bind a development service to
a private interface on its command target, then expose it through the host's
chosen private network, authenticated reverse proxy, or identity-aware gateway.
Tailscale is one host option, not a Catamorphic dependency. Configure its access
rules for the intended user and any explicitly permitted collaborators. If a
proxy handles authentication, configure it independently of the app's own login
and block direct access that would bypass it. Environment permission does not
automatically create a network rule. Do not publish an unprotected URL merely
because the service is on a developer's private Allocation.

Verify access as the owner, an allowed collaborator, and an unrelated user;
verify both the advertised endpoint and direct reachability. `localhost` refers
to the machine where the command executes, which can differ from the agent loop
or the user's browser. Record the reachable URL and access instructions through
the host's normal service inventory; a host capability can expose that inventory
to authorized agents. Catamorphic does not install tunnels or infer proxy rules.

## Updating machines

Use the host's service manager, container deployment, or existing orchestration.
Catamorphic does not ship a Kubernetes distribution or a second updater for
managed machines. Pin a release or image digest and keep replicas and workers
on the same version; do not assume arbitrary mixed-version operation is safe.
Update the control plane first, then workers; a worker keeps its credential and
data volume across updates.

1. Back up shared Postgres and verify recovery of the separately protected
   deployment secret. Review the release's migration and compatibility notes.
2. Stop submitting new work through the host's maintenance controls. Wait for
   turns and external actions to settle and verify their checkpoints. Inspect
   retained workspace processes and data that require persistence.
3. Stop each control-plane replica with SIGTERM: its work moves to the
   replicas still running, or waits for the next one to start. Then start the
   new version; boot applies coordinated migrations. A replica needs no data
   volume or identity carried over, though with an empty data directory the
   tool calls of agents at work wait for its first read of each project
   (see [shared state and recovery](#shared-state-and-recovery)). While
   replicas of two releases run side by side, a model call is served by
   whichever replica it reaches. The one exception is a turn that changed
   hands during the roll: a replica of the older release refuses its model
   calls until the turn's new holder has renewed its grants (ADR 0367). So
   replace the old replicas promptly rather than leaving a roll half done.
4. For a worker or a single server, disable the machine through the operator
   API before replacing its process. Disabling fences claims and lease
   renewal; it is not a graceful drain of running work. Never use it as
   evidence that an external action was undone. Update the service/image while
   preserving that machine's own data volume and identity. Re-enable the
   machine through the operator API and verify heartbeat, capabilities, and
   capacity before use.
5. Test sign-in, a permitted session, private HTTP access, and checkpoint
   persistence. Explicitly recover or relocate interrupted sessions. A service
   restart does not move a live process or promise automatic replay.

A package downgrade cannot undo forward-only database migrations. Follow the
release's recovery plan, which may require restoring the database and matching
application version. Hosts with unattended rollout requirements can automate
these existing controls in their own deployment system.
