import { GITHUB_TRIGGER_LIBRARY } from "./github-trigger-library.js";

/** Agent guidance; shipped through the existing skill discovery surfaces. */
export const WRITING_WORKFLOWS_SKILL = `---
name: writing-workflows
description: Write or edit Catamorphic workflow TypeScript, step functions, trigger declarations, connections, and app-facing contracts.
---

# Writing workflows

Every workflow is an exported \`defineWorkflow\` value. Code is the source of
truth; the host derives the visual graph from its TypeScript AST.

Read the existing project layout and generated types first. Use \`workflow-lifecycle\`
for new source placement or enablement, \`session-workflows\` for reminders and
session actions, \`durable-workflows\` for transitions/retries, and \`batch-workflows\`
for persisted paged collections. Load the guidance needed by the task.

## Choose the scope

| Need | Primitive |
| --- | --- |
| Ordinary orchestration over one input | A builder-scoped \`defineBoundary\` with \`"use step"\` helper calls |
| A persisted retry boundary, pause, child call, host or connection operation | Another boundary; return its transition and consume the result in the next boundary |
| A finite paged collection with per-item progress and resumption | Builder-scoped \`defineBatch\` |
| Physically coalesce compatible item calls | Exported \`defineBatchStep\`, called only inside \`defineBatch.process\` |

A small input array can use a loop or \`Promise.all\` inside one boundary. A step
helper is visual detail, not a checkpoint. Failed boundary attempts repeat all
its ordinary IO; make side effects safe to retry. Persistence does not roll back
external calls.

## Authoring shape

Keep definitions at module scope with an inline builder object and \`steps\` array.
Use direct \`defineBoundary\` / \`defineBatch\` entries and inline callbacks. Never
add a workflow kind, a \`stage\` abstraction, or a \`"use workflow"\` directive.
Import from the project's established wrapper, otherwise \`@catamorphic/workflow\`.

\`\`\`typescript
import { type BoundaryContext, defineWorkflow } from "@catamorphic/workflow";

/**
 * @displayname Prepare greeting
 * @param name - @displayname Recipient name | @description Person to greet
 */
export const prepareGreeting = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    /** @displayname Format greeting */
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ name: string }>) => {
        const message = await formatGreeting({ name: input.name });
        return { message };
      },
    }),
  ],
}));

/**
 * @displayname Format greeting
 * @param name - @displayname Recipient name | @description Person to greet
 */
async function formatGreeting({ name }: { name: string }) {
  "use step";
  return \`Hello, \${name.trim()}!\`;
}
\`\`\`

Use one destructured object parameter for step helpers and explicit
\`BoundaryContext<Input>\` types for boundary callbacks. A named context parameter
is also supported for returned host calls. Put IO in \`"use step"\` helpers;
keep orchestration readable with calls, conditions, loops, and \`Promise.all\`.
Write each call as its own statement (\`const x = await step(...)\`) or return
it: a call nested inside an object literal or another call's arguments runs but
is not drawn on the canvas.

Policies (\`retry\`, \`rateLimits\`, \`controls\`, \`concurrency\`, a batch's
\`failurePolicy\`) are read from source before anything runs. Write them
inline, or as a \`const\` bound to literals (\`as const\` and imports from
project files are fine). A call, arithmetic, or a \`let\` fails the project
check naming the step and property, and only that workflow stops running;
see \`durable-workflows\` for retry. Reading \`POLICIES.fast\` reads the whole
\`POLICIES\` object, so keep shared policy constants small and free of
functions. What a person approves stays in the workflow's own source: write
\`permissions\`, \`connections\`, \`documents\`, \`triggers\` and a batch's
\`sink\` in the config itself, with literals, not spread into it.

Add \`@displayname\` to UI-facing workflows, boundaries, steps, and parameter
metadata. Optional \`@description\` and \`@icon\` explain purpose. Place scope JSDoc
immediately above the \`defineBoundary(...)\` or \`defineBatch(...)\` array entry.
Labels describe real behavior: a formatting example must not claim to send mail.

## Triggers and connections

Declare \`triggers: [trigger("literal-kind", { constant: "config" })]\` alongside
\`steps\`, with \`trigger\` imported from \`@catamorphic/workflow\` (it is not a
builder argument). Kind names and config/payload shapes come from the host-generated
\`.work/workflows/src/work-triggers.d.ts\`: the host's kinds and the project's own
(see Project trigger kinds). Config is inline constant data, not an expression
evaluated at runtime. Which events start a run belongs in \`where\`; what a run
does with one belongs in ordinary workflow code.

The trigger payload is the first scope's input. Multiple triggers require an
input accepting every payload. A generated \`Hole<"Name">\` asks this workflow's
concrete input type to define that part of the schema; do not use \`any\` or
\`unknown\` there. For tool-call triggers this input becomes the tool argument schema.
If every kind is rejected as \`never\`, refresh types through the host rather than
fabricating a registry or editing generated declarations.

Every binding may add \`where\`, a filter the host checks before a run starts:
\`trigger("schedule", { cron: "0 8 * * 1-5", timezone: "UTC", where: { ... } })\`.
It mirrors the payload; a leaf is a value (equal), a list of values (one of),
\`{ $exists: true | false }\`, or \`{ $prefix: "slack:" }\` (a string that starts
with it, such as a namespace of chat keys). Keys starting with \`$\` are
operators, so a payload field named \`exists\` or \`prefix\` matches by value.
Header names match in any case.
Filter in \`where\` rather than in code, so unrelated events never start runs.

Runs about one subject can take turns. Declare
\`concurrency: { key: "payload.session.key", onConflict: "queue" }\` beside
\`triggers\` and \`steps\`: \`key\` is a dot path into the run input (constant
data), and its value, a string or number, names the subject. With \`queue\` a
run whose subject already has a live run waits, in arrival order and holding
no machine, until the runs ahead of it settle; its status reads \`queued\`.
\`ignore\` returns the live run instead, \`restart\` replaces it, \`error\`
refuses. A run whose input has no value at the path runs unkeyed. Use
\`queue\` whenever a run reads state and then writes based on it (a verdict,
a counter, a posted comment), so two overlapping runs never both read the old
state. A key holds at most 100 queued runs; when events can flood (an
agent's results, a busy chat's statuses), add \`coalesce: ["kind",
"payload.detail.turnId"]\`, one to four more paths: a run that would queue
while one with exactly the same values (and the same program, Environment,
owner and enablement) still waits joins it instead, so a flood holds one
waiting run. Only an event the host delivers with no one waiting joins:
a call, a synchronous fire and a setup run report their own run's outcome
and never join. A joined delivery's redelivery returns the run it joined,
and cancelling that run ends every delivery that joined it. Coalesce only runs that take
nothing from their own event but what the values name, and read the rest
(results, the chat, GitHub) when they start. A delivery's own id (a webhook's, a schedule occurrence, an event) is
already deduplicated: the same delivery never starts a second run.

Webhooks use \`trigger("webhook", { name: "github" })\`: a lowercase name that
becomes the project's URL segment. The server stores each request durably and
answers 202 before the workflow runs, so a redelivery (same delivery id header) runs
once. The payload's \`payload\` holds \`{ name, headers, query, contentType, body,
origin }\`, with JSON and form bodies parsed. \`origin\` says where it came from:
\`{ type: "request" }\` for a request to the URL, checked as \`verify\` declares;
\`{ type: "host" }\` when the host fetched it itself (the desktop's GitHub poller);
\`{ type: "workflow", workflowName, runId, enablementId? }\` when a workflow
recorded it (below). A binding that must act only on signed requests adds
\`where: { payload: { origin: { type: "request" } } }\`. The config declares how the endpoint checks senders, always with a
project secret's name:

- \`verify: { scheme: "hmac", secret, header, prefix?, encoding?: "hex" | "base64",
  algorithm?: "sha1" | "sha256" | "sha512", content?, timestamp?, separator?,
  secretEncoding?, secretPrefix? }\` signs \`content\` (default \`"{body}"\`; also
  \`{timestamp}\` and \`{header:<name>}\`). \`timestamp: { header, prefix?,
  separator?, toleranceSeconds? }\` rejects replays (default 300 seconds) and
  requires \`{timestamp}\` in \`content\`, since an unsigned timestamp can be
  rewritten. A composite header is split on \`separator\` and its parts that
  start with \`prefix\` are the values: Stripe is \`separator: ",", prefix: "v1="\`
  with \`timestamp: { header: "stripe-signature", separator: ",", prefix: "t=" }\`;
  Standard Webhooks is \`separator: " ", prefix: "v1,"\` with keys in
  \`secretEncoding: "base64", secretPrefix: "whsec_"\`. Signing keys shorter than
  16 bytes are rejected.
- \`verify: { scheme: "token", secret, header | query, prefix? }\` compares a
  shared token (GitLab's \`x-gitlab-token\`); the token is never stored.
- \`respond: [{ when, echo, token? }]\` answers a handshake with 200 and the
  echoed value instead of starting runs: \`{ when: { body: { type:
  "url_verification" } }, echo: "body.challenge" }\` for Slack, or for GET
  subscriptions \`{ when: { method: "GET", query: { "hub.mode": "subscribe" } },
  echo: "query.hub.challenge", token: { secret, query: "hub.verify_token" } }\`.
  A rule without \`token\` answers only requests that pass \`verify\`.
- \`deliveryId\` names where a sender repeats its own event id when it sends
  no delivery-id header (\`"body.event_id"\` for Slack, \`"body.id"\` for
  Stripe), so a retried event is stored and run once.
- \`maxBodyBytes\` raises the 1 MiB body limit up to the server's maximum.

Every binding of one webhook name in a commit must declare identical settings,
so declare an integration's webhook once, in a project trigger kind. While
enablements sit on different commits (one workflow updated, another not yet),
the URL checks requests by the most recently deployed commit's settings and
every listening workflow still receives the events; expired enablements do not
count. Declare the secret
it names with \`defineSecrets\` in the same file and mark it
\`use: "webhook"\`, so the project can store its value while runs never
receive it: signing secrets are checked on the server only. People who manage the
project copy the URL from the workflow's **Automatic** view after enabling it.
Webhooks reach servers that are online, so enable them on a brain server.

Schedules use either \`{ at: "an absolute ISO timestamp with offset" }\` or
\`{ cron: "0 8 * * 1-5", timezone: "Asia/Amman" }\`. Their payload is
\`{ activationId: string; scheduledFor: string; firedAt: string }\`. Use
\`session-workflows\` for complete executable timer and notification recipes.
Event triggers (schedules, webhooks, session and GitHub events) are inert
until enabled, and enablements pin a revision. An \`ai.tool-call\` trigger
needs no enablement: once deployed, the workflow is a tool on the project MCP
for every caller whose role grants it, and it runs as that caller.

Declare required provider aliases, principal policy, and actions in an inline
\`connections\` array. Roles and the host's enablement flow resolve access and
credentials; see \`workflow-lifecycle\`. Brokered calls such as
\`context.connections.gmail.search(...)\` are returned host transitions, not
ordinary promises; pass \`{ state }\` as a second argument to keep data across
one (\`durable-workflows\`). Chats are reached with one operation, \`deliver\`: by \`sessionId\`
for a known chat, or by \`key\` for the chat this workflow keeps for that key,
started on first use (the enabling member's chat, or for a project enablement a
project chat; see \`session-workflows\`). \`mode: "message_only"\` with
\`attention: "required"\` alerts without invoking a model (the agent reads it
with its next turn); \`queue\` (the default) has the agent do work. \`exec\`
runs a command in a chat's workspace and returns its exit code and output; a
workflow that binds \`session.workspace-setup\` sets a chat's workspace up before
its turns, one that binds \`session.result-check\` checks a typed result an
agent submits before it is recorded and may refuse it (\`refuseResult\`), and
one that binds \`project.deploy\` runs before a published revision goes live
(no configuration names a workflow), and one that binds
\`project.automation-suspended\` or \`project.automation-resumed\` hears when
Work pauses or resumes one of the project's automations, to alert on it. The
first three are in \`session-workflows\`, the deploy and the automation events
in \`workflow-lifecycle\`.

A run holds no project permission it does not declare. Name the ones it needs
in an inline \`permissions\` array, such as \`permissions: ["sessions:write"]\`
to deliver into other people's chats by \`sessionId\`, or \`["sessions:read"]\`
to list them. Turning the workflow on shows the list, and only someone who
holds every permission can turn it on. A member's automation keeps them only
while that member does; a project automation keeps what was consented to.
Declare the fewest that work; see \`workflow-lifecycle\`.

The project store works the same way. A run reaches only the \`store/\` paths
its workflow declares in an inline \`documents\` array, whoever starts it (an
automation, a person by hand, an agent's tool call, a watcher), so declare
every store path the workflow reads or writes, such as
\`documents: [{ path: "store/github-polling/", access: "write" }]\` for a
cursor it reads and rewrites. A path ending in \`/\` is a folder and covers
what is under it (\`store/a/\` never covers \`store/ab\`); any other path is
one document; \`write\` also reads. Write each entry out with plain string
literals, never a variable or a template with values: the paths a person
approves are the paths in the source. Turning the workflow on shows them
beside its permissions. A project automation's runs reach exactly those
paths, and only someone who reaches them can turn it on for the project; any
other run reaches the part of them its caller does. A store call outside the
list fails with \`Not authorized\`. Only the host's root identity (a desktop's
own projects) is not narrowed, so a run you start there passing does not show
it works for members. The declaration limits the documents calls a run makes,
not the workflow's own code: run as a local process (trusted single-tenant
hosts only), that code shares the server's filesystem.

## Project trigger kinds

A project names the events it cares about in \`.work/triggers/<name>.ts\`: each
export is \`defineTrigger({ name, description?, from: trigger(...), where? })\`,
another kind narrowed by a filter. Workflows bind it by name like a host kind,
with their own \`where\` on top; every filter along the chain must match. Write
\`name\` and \`from\` literally (no variables) and pick names the host does not
already register. A type argument states the payload the filtered events carry;
\`Narrow<Base, Patch>\` types part of it, such as a webhook's body. The host
regenerates \`work-triggers.d.ts\` with these kinds; \`bun run --cwd .work check\`
checks them.

A GitHub library, for a repository or GitHub App webhook sending JSON to the
project's \`github\` URL with the secret stored as \`GITHUB_WEBHOOK_SECRET\`. The
desktop has no public URL; its session watchers receive the same events by
polling (see \`session-workflows\`), so this library works there too:

\`\`\`typescript
${GITHUB_TRIGGER_LIBRARY}\`\`\`

Ready-made automations are packs: \`registry.read\` lists them, and fetches
one with its files and docs to copy into the project and adapt. The
\`slack-threads\` pack has the Slack library (\`slack.event\`, \`slack.mention\`,
\`slack.message\`) and a chat per thread; the \`pull-request-reviews\` pack is a
code and security review of every pull request, built on this library; the
\`github-polling\` pack feeds this library on a server GitHub cannot reach.

**Recording events.** When no webhook can arrive (a private server), a
workflow polls the source itself and records what it finds as events of the
project's own kinds: \`host["catamorphic.events"].record({ events: [{ kind, id,
payload, occurredAt? }] })\`, returned from a boundary like any host call, up
to 100 events per call. The workflow declares \`permissions: ["events:write"]\`,
and in \`documents\` the store folder where it keeps its cursor.
\`kind\` must be a project kind built on \`webhook\` (host kinds such as
\`session.*\`, \`schedule\` or \`webhook\` itself are refused). When that
webhook declares \`verify\`, only signed requests fire the kind unless a kind
along its chain says \`recordable: true\` in \`defineTrigger\`, as the GitHub
library's \`github.delivery\` does; recorded events carry no signature. \`payload\` is
what the kind's events carry, \`{ name, headers, query, contentType, body }\`:
the host refuses one its kind's \`where\` filters would not deliver, and one
over the webhook body limit (1 MiB). Recorded events start every workflow
bound to the kind exactly as a delivery would, except the recorder itself:
the host adds \`origin\` and the run's causation, so a workflow never starts
itself through its own events. \`id\` is the change's stable identity
(\`pull_request:42:synchronize:<sha>\`): an id the project already has for the
kind is a no-op returning the existing event, so retried polls are safe.
Keep the poll's cursor in a store document written with \`ifVersion\`, and
record nothing on the first poll (a baseline), or the existing backlog
arrives as new events. The \`github-polling\` pack is a complete poller.

A workflow that runs only for merged pull requests:

\`\`\`typescript
import { type BoundaryContext, defineWorkflow, type TriggerPayload, trigger } from "@catamorphic/workflow";

/**
 * @displayname Summarize a merged pull request
 * @param title - @displayname Title | @description The pull request's title
 * @param url - @displayname Link | @description Where the pull request lives
 */
async function summarizeMerge({ title, url }: { title: string; url: string }) {
  "use step";
  return \`Merged: \${title} (\${url})\`;
}

/** @displayname Note merged pull requests */
export const noteMergedPullRequests = defineWorkflow(({ defineBoundary }) => ({
  triggers: [
    trigger("github.pull_request", {
      where: { payload: { body: { action: "closed", pull_request: { merged: true } } } },
    }),
  ],
  steps: [
    /** @displayname Summarize */
    defineBoundary({
      run: async ({ input }: BoundaryContext<TriggerPayload<"github.pull_request">>) => {
        const pull = input.payload.body.pull_request;
        return { summary: await summarizeMerge({ title: pull.title, url: pull.html_url }) };
      },
    }),
  ],
}));
\`\`\`

## App contracts and secrets

Expose only intended workflows from \`.work/workflows/src/app-api.ts\`; use \`building-apps\`
for the app contract and client. App inputs are untrusted: validate identifiers,
clamp numbers, and bound arrays before acting. Inputs and outputs must survive
JSON: use ISO strings and plain data, not dates, maps, streams, or functions.

App reads intended for \`.call()\` must complete inline. Pauses, retries, rate
limits, batches, and child calls can require asynchronous execution; use
\`.start()\` and the returned handle for that work.

For direct service credentials, declare an inline \`defineSecrets\` object and
read its returned accessor in step helpers. Never hardcode credentials or read
them directly from \`process.env\`. Secret names are SCREAMING_SNAKE_CASE and
cannot start with \`CATAMORPHIC_\`. Configure values through the host; an unset
required secret throws. Secrets stay in backend execution, never app bundles or
returned results. Prefer declared connections for member accounts and brokered access.

The host-provided non-secret \`process.env.WORK_APP_DATA_DIR\` is the location
for persistent local data. Follow \`work-projects\` for its storage contract.

## Verify the result

Run \`bun run --cwd .work check\` after structural changes. It checks parsing,
trigger bindings, and app contracts; \`--write\` refreshes generated app types.
Fix the earliest boundary type mismatch instead of adding assertions or ignoring
errors. Check the actual workflow through the host at the intended revision and
exercise relevant success, quiet, failure, and retry paths. Do not invoke paid or
externally mutating integrations just to test them without authorization.

Writing, checking, deploying, and enabling are separate outcomes. Report only
those verified, with the workflow/source/run links the host returns.
`;
