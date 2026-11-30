---
name: machines-policies
description: Compose a Work machine plan using small policy functions.
---

# Plan your machines

Use `onePerPerson` for a list of users or the members of a project role.
Use `onDemand` to size and cap a pool of workers or `onePerChatKey` for a
dedicated worker per project chat. `stopWhenIdle` keeps disk while work is
quiet, and `destroyStoppedAfter` bounds retention. The Work server detects
loss and replaces a managed machine if your plan still names it. Use
`replaceNeverEnrolled` to limit how long an unconnected machine can stay
in the plan. Compose these policies with `compose` and exercise the result
through `@catamorphic/work-server/testing`.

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
when no spare is left gets a machine of its own, cold, as without spares.
`stopWhenIdle` and `dropWhenIdle` leave a spare alone: it is idle by
design. A preparation that fails leaves a cold spare that still takes the
next chat; the project's scheduled cache fill prepares it again, and so
does calling `prepare` again.
