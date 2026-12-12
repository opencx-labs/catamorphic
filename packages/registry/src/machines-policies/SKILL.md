---
name: machines-policies
description: Compose a Work machine plan using small policy functions.
---

# Plan your machines

Use `onePerPerson` for a list of users or the members of a project role,
`onDemand` to size and cap a pool of workers, and `onePerChatKey` for a
dedicated worker per project chat. Compose them with `compose` and exercise
the result through `@catamorphic/work-server/testing`.

Each policy owns its machines' lifecycle, so one policy's retention never
reaches another's machines:

```ts
plan: compose(
  // Stops when quiet; never destroyed for being stopped. It goes only
  // when the person leaves the role or their account is disabled.
  onePerPerson({
    prefix: "desk",
    role: { project, role: "engineer" },
    stopWhenQuietMinutes: 60,
  }),
  // Stops when quiet, and is destroyed after 3 stopped days.
  onePerChatKey({
    prefix: "pr",
    project,
    stopWhenQuietMinutes: 30,
    destroyStoppedAfterDays: 3,
  }),
  replaceNeverEnrolled({ minutes: 20 }),
)
```

A person's machine holds their Claude Code and Codex sign-ins, volumes and
images on its disk: stop it, never destroy it to save money. A stopped
machine starts again when its work waits for it. `onDemand` drops a
machine quiet for `idleMinutes`, keeping the most recently quiet up to
`keep`. Quiet is the machine's `quietSince` fact.

`onePerChatKey` makes at most `max` machines (default 50), spares
included. Stopped machines count toward it, so at the cap a new key's chat
takes the place of the machine that has been stopped longest: that machine
is dropped from the plan and Work destroys it, one for each waiting chat.
Only a machine stopped for 10 minutes or more that holds no live workspace
and that no waiting work wants gives up its place; a stopped workspace on it goes with it, as
with `destroyStoppedAfterDays`, and its chat continues from the save made
when it stopped. A running machine is never given up: with none stopped,
further keys wait. Spares fill free room only and never take a stopped
machine's place. Set `keep` to whether the key's pull request is still
open, so a closed pull request's machine goes as soon as it holds nothing,
and the places given up are those of open pull requests nobody is working
on.

Work that must run on one machine names it in `work.machine` (a sign-in made
on that machine, a workspace kept stopped there). Every policy plans that
machine running and makes no other for it; `takes` honors it.

Each machine names the project that accounts for it (`project`):
`onePerPerson` names its role's project (or `project`), `onePerChatKey`
and its spares name theirs. Its events (`machine.stopped`,
`machine.disk-low` and the rest) reach that project's workflows as well as
the projects it is for.

The Work server detects loss and replaces a managed machine your plan still
names. `replaceNeverEnrolled` limits how long an unconnected machine can
stay in the plan, and replaces it once (`attempts`, default 1): when its
replacement does not connect either, it is kept, and its notice says what
to check (most often the machine has no route to the server's public URL).
Fix the cause, then revoke the machine and it is made again.

## Warm spares

A machine made when a chat arrives starts cold: the chat waits for the
machine to boot, its Environment's image to build and its caches to fill.
`onePerChatKey({ spares: 2 })` keeps two machines ready with no key. Pair
it with `prepareSpares` as the hook's `onConnected`:

```ts
const review = { prefix: "pr", project, environment: "review" };
const machines = {
  plan: compose(onePerChatKey({ ...review, spares: 2, max: 20 })),
  onConnected: prepareSpares(review),
  ...verbs,
};
```

Each spare is planned as a spare of the project (`spare: true`, for the
project alone). When it connects, `prepareSpares` asks Work to prepare it
for the Environment: the image is built or pulled there and each cache is
filled, or restored from the host's cache store when it has one. The next
new chat with a key lands on a spare by itself, a prepared one first, and
Work hands it the machine in the same step, so two keys never share one.
The machine keeps its name and is that key's from then on; the next plan
names a new spare. A machine's `spare` and `preparations` facts say where
it stands, and so does its reason in the listing.

Size `spares` by how many new chats can start within one preparation time
(the image build plus the fills, often 10 minutes), and count them in
`max`: a spare is a running machine that does no work. A chat that arrives
when no spare is left gets a machine of its own, cold, as without spares,
taking the longest stopped machine's place when the policy is at `max`.
`stopWhenQuietMinutes` and `destroyStoppedAfterDays` leave a spare alone:
it is idle by design. A preparation that fails leaves a cold spare that still takes the
next chat, whose own preparation makes the caches it lacks (ADR 0372);
calling `prepare` again prepares it again.
