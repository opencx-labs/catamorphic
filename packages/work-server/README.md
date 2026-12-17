# @catamorphic/work-server

The Work server as a library (ADR 0160). Deploy it from your own TypeScript
entry point and image, pinned to the release you run (ADR 0294). Work
publishes libraries; your server supplies its hooks.

```ts
import {
  createWorkServer,
  workServerConfigFromEnv,
} from "@catamorphic/work-server";

const server = await createWorkServer({
  config: workServerConfigFromEnv(process.env),
  hooks: {
    connectionProviders: [myInternalToolsProvider],
    routes: ({ app }) => {
      app.get("/internal/ping", async () => ({ ok: true }));
    },
  },
});
await server.operatorApp.listen({ port: 4701, host: "127.0.0.1" });
await server.app.listen({ port: 4700, host: "0.0.0.0" });
```

## Config is data, hooks are code

`config` is a typed, serializable `WorkServerConfig`, validated at boot by the
same schemas as the environment parser. `hooks` are code. Only
`workServerConfigFromEnv` knows the `WORK_*` variables and file paths
documented in [`apps/server`](../../apps/server/README.md): it reads
`WORK_AUTH_CONFIG` (default `<WORK_DATA_DIR>/auth-config.json`) into
`config.auth` and `WORK_GATEWAY_CONFIG` into `config.gateway`, resolving each
secret a file names by variable into its value (ADR 0183). `createWorkServer`
reads no configuration file.

A server can build the config in code instead, for example from a secret
manager:

```ts
const base = workServerConfigFromEnv(process.env);
const server = await createWorkServer({
  config: {
    ...base,
    auth: {
      providers: [
        {
          kind: "google-workspace",
          clientId: secrets.googleClientId,
          clientSecret: secrets.googleClientSecret,
          domains: ["example.com"],
          // The service account key itself; no file on disk.
          directory: { credentials: { key: secrets.directoryKey } },
        },
      ],
    },
    gateway: {
      connections: [
        {
          kind: "slack-mcp",
          displayName: "Slack",
          url: "https://mcp.slack.com/mcp",
          oauth: { client: { id: "1234.5678", secret: secrets.slackSecret } },
        },
      ],
    },
  },
});
```

`WorkAuthConfigSchema` and `GatewayConfigSchema` are exported for hosts that
validate earlier. Generated state stays in files under `dataDir` (the vault
key, the generated secrets, the host id, worker credentials); the matching
config fields and hooks (`secret`, `vaultKeys`, `operatorSecret`) supply them
instead. With `databaseUrl` the server is a disposable replica (ADR 0190):
`secret`, vault keys, and `operatorSecret` are required, it writes no identity
to `dataDir`, and it registers a new machine at every start. `server.lost`
resolves when that machine's lease is lost (`/healthz` then answers 503;
`/readyz` answers 503 whenever renewals fail); the host should then shut down so
its supervisor starts a fresh process.

## OAuth token endpoint

Token requests use `/api/auth/oauth2/token`, as advertised by OAuth discovery.
The former `/api/auth/mcp/token` URL is not supported. Reconnect saved clients
that still use it, and use the client authentication method registered with the
provider. Work does not translate form-body secrets to Basic authentication.

The one-time forward migration still converts older auth databases into the
current schema. See [ADR 0296](../../docs/decisions/0296-one-oauth-token-endpoint.md).

## Hooks

| Hook | Adds |
| --- | --- |
| `agentCapabilities` | Host capabilities, profiles, and approvals for agents |
| `capabilityProviders` | Existing SDK capability providers and `context.host` workflow calls; authorize each call using its host-stamped caller |
| `connectionProviders` | Connection providers beside the configured MCP endpoints |
| `github` | Options of the built-in `github` connection provider: Enterprise Server URLs, the App's OAuth client for members' own connections (ADR 0177) |
| `connectionGuards` | Guards that review each gateway action (ADR 0162). Work ships none; a guard is host code (ADR 0183) |
| `vaultKeys` | Credential vault keys from a key service instead of `WORK_VAULT_KEY` |
| `directories` | Upstream directories (beyond Google Workspace) that keep accounts active or disable them (ADR 0161) |
| `machines` | Host policy and infrastructure. `plan` returns desired workers from facts about people, machines and waiting work. Idempotent `create`, `destroy` and optional `stop`, `start`, and `describe` act on that plan. Work handles enrollment, placement, draining and loss recovery (ADRs 0349 and 0350). |
| `projectHooks` | Named code run when a project is created and deleted (ADRs 0046, 0331); each needs a unique `name`. `onProjectCreated` may return `{ secrets }`, kept sealed as the project's shared secrets (for example a `DATABASE_URL` for a schema and role it made on the host's Postgres; see `INTEGRATION.md`). `onProjectDeleted` cleans up; one that throws or answers `{ done: false }` is retried with backoff until done, and never blocks the delete |
| `originBytes` | An `ObjectStore` for projects' Git objects and pack parts on network Postgres, instead of `WORK_ORIGIN_BUCKET` (ADR 0376); refs stay in Postgres |
| `projectSeeds` | Changes to the files seeded into new projects |
| `routes` | Extra routes on the public application |

Hooks extend the server. They cannot remove sign-in, admission, membership
resolution, the loopback-only operator listener, or execution fencing.

## Guards

A guard is a `ConnectionActionGuard`: a `name`, optional connection `kinds`,
and `review(context)` answering `allow`, `deny`, or `escalate`. Guards are
company policy, so they live in the host's code, not in Work (ADR 0183). The
server keeps the mechanics: a guard that throws denies, one slower than
`config.connectionGuardTimeoutMs` (default 30 seconds) escalates, an
escalation asks the agent's person or the chat's approvers, and every verdict
is in the connection audit. Name `kinds` so a guard only sees the connections
it judges. Examples:
[secrets and the gateway](../../skills/setup-work-server/references/secrets-and-gateway.md#guards-are-host-code).

## Routine controls

Opt in when members should be able to schedule approved read-only checks.
[Routine controls](src/routines/controls.ts) use Work's private workflows and
run history. A member can set an end time or leave the check running.
The host supplies the operations, authenticated routes and any Slack transport.

```ts
import {
  createRoutineControls, createWorkServer, handleRoutineTurn,
  type RoutineOptions, type WorkServer, type WorkServerConfig,
} from "@catamorphic/work-server";

async function start(config: WorkServerConfig, options: Omit<RoutineOptions, "core">) {
  const controls = createRoutineControls({
    ...options,
    core: () => server.catamorphic.core,
  });
  const server: WorkServer = await createWorkServer({
    config,
    hooks: { capabilityProviders: [controls.provider] },
  });
  return { server, controls };
}
```

- Keep a separate random `signingKey` of at least 32 bytes on the host,
  stable across restarts and replicas. Losing it invalidates the signed
  records in member-private state.
- Resolve `controls.forMember({ identity, projectId })` from the authenticated
  request. Preserve the caller's scope. The controller intersects it with live
  membership. In `authorize`, return the checks currently allowed for that
  member (`id`, `label`, `description`) and `canReview`. Remove a check to
  revoke access. Work repeats authorization at dispatch and before returning
  the result.
- In `check({ routine, runId, signal, ...member })`, select a fixed operation
  by `routine.check`. Honor cancellation, keep credentials on the host and
  return a safe summary. Treat instructions, memory and skill text as data.

Members need access to their private workflows and execution environment.
Commands require `private-state:write` and, for scoped tokens, `documents:write`.
Scheduling and run commands also require `sessions:run` on scoped tokens.
Checks run every 5, 10, 15, 30 or 60 minutes on UTC clock boundaries.
Pause and stop cancel active runs. Only a paused routine can resume.

### Optional analysis for personal checks

Set `RoutineOptions.analysis` to `{ read, analyze }` to give new or edited
personal checks separate steps for reading and analysis. Earlier workflows
keep calling `options.check` until an `edit` command. Routed checks always use
`options.check`.

- In `read`, use approved host credentials to fetch evidence directly. Return
  only text safe to store and share with the model.
- In `analyze`, give the model only the evidence and relevant saved
  instructions, memory and approved skill. Keep tools, credentials and skill
  drafts out of the model request. Return `{ summary, status: "completed" }`
  or use `"unavailable"` with a fallback summary that includes the evidence.
  Without saved guidance, Work skips the model call and returns the evidence.

Work checks the active run, pinned workflow and current step. It rejects
analysis if the evidence differs from the preceding step's recorded output
or the routine revision changed. Steps can retry. Use `runId` to deduplicate
model calls.

The member's signed private state holds the current guidance. Work records
the evidence and revision, then the summary and analysis status, as step
outputs. The run result contains only the summary. Work does not capture
the host's assembled model prompt.

### Panel

Call `snapshot()` and `command(input, requestId)` on the member's controls
from your authenticated endpoints. Use `RoutineCommandSchema` and
`RoutineSnapshotSchema` from `@catamorphic/work-server/routines` to validate
requests and responses. Reuse the same request ID on retry and give each new
command a unique ID across the member's routines and clients in this project.
The [journal](src/routines/journal.ts) retains the last 512 receipts.
A duplicate returns a fresh snapshot. Updates carry the routine ID and
revision. A skill proposal stays pending until a member with review
permission explicitly approves or rejects that revision.

Import `RoutinesPanel` from `@catamorphic/ui` and import
`@catamorphic/ui/routines.css` once. Pass the current `snapshot` and an async
`onCommand` that replaces it with the command response. Reject with a safe
error message. Refresh the snapshot as runs finish.

### Watcher workspace

Render `WatcherWorkspace` from `@catamorphic/ui` with the authenticated
member's own threads and snapshot. Import `@catamorphic/ui/watcher.css`.
This view displays routines, instructions, approved skills, scoped memory,
Slack transcripts and run history. To use an existing design system, consume
`useWatcher`, `watcherRoutineDetails` and `watcherRunResult` from `@catamorphic/ui`.
Keep the original thread request separate from saved instructions. Only
reviewers can see a proposed skill, which stays inactive until approved. Serve it
from a read-only API. Do not send a global transcript feed to the browser
for client-side filtering. The separate `RoutinesPanel` is an opt-in
editor for hosts that intentionally support web mutations.

### Read-only workflow graph

Call `workflow(id, runId?)` on the authenticated member's controls. Pass the
routine ID to get the graph for its pinned workflow version. Include a run ID
to get the latest recorded attempt for each step in that run. The method
returns `null` if the workflow is unavailable or the run does not belong to
that member, routine and pinned version. Clear the previous graph in that case.
The response's `execution` field shows the plan and short commit. For separate
steps it also shows the recorded revision and analysis outcome (`completed`,
`skipped` or `unavailable`) when present. The graph omits step inputs and outputs.

Validate the response with `RoutineWorkflowSchema.nullable()` from
`@catamorphic/work-server/routines`. Give the diagram a parent with a height.

```tsx
import { WorkflowDiagram } from "@catamorphic/ui";
import "@catamorphic/ui/styles.css";
import type { RoutineWorkflow } from "@catamorphic/work-server/routines";

function RoutineGraph({ workflow }: { workflow: RoutineWorkflow | null }) {
  if (!workflow) return <p>Workflow unavailable.</p>;
  const executionState = Object.fromEntries(
    workflow.steps.map(({ nodeId, status }) => [nodeId, status]),
  );
  return (
    <div style={{ height: 480 }}>
      <WorkflowDiagram graph={workflow.graph} executionState={executionState} />
    </div>
  );
}
```

### Slack DMs and channel mentions

For an opt-in channel, use `createWatcherChannel` on authenticated Slack
events. Configure one channel and subscribe to app mentions. The sender
and bot must both belong. Keep the public acknowledgement ephemeral with
`respond`. Use `client.openDm` to resolve the sender's own private destination.
The first private message starts a fresh DM thread. Map its Slack receipt
back to the originating request. Persist the event before acknowledging it
and deduplicate Slack retries. Never use the channel timestamp as a DM root.

Verify the workspace, app, sender, DM and event before calling
[the scheduling agent](src/routines/agent.ts). Exclude forwarded content,
edits, files, quotes and bot messages. Pass only unanswered clarifications
from this member and thread. Clear them when resolved and expire stale ones.

```ts
const result = await handleRoutineTurn({
  controls: controls.forMember(member),
  eventId: delivery.event_id,
  threadId: event.thread_ts ?? event.ts,
  dm: event.channel,
  message: event.text,
  pending,
  infer, // ({ system, prompt, schema }) => Promise<unknown>
});
```

When the result contains `proposal`, no schedule has started. Save the exact
command and show its topic, source, destination, interval and expiry to the
authenticated sender. Require a bounded, single-use Start or Dismiss action
on that proposal. Verify the sender, workspace, app, DM and message receipt
again. Apply only the stored command with its original event ID. Read back
the active schedule before reporting success. Do not treat a model response
or a typed “yes” as authorization to post to a channel.

Supply a structured model call without shell, service credentials or tools.
Work validates its selection, applies it with the member's permissions and
uses the saved state for the receipt. Reply once in the same DM. Save a
question for a follow-up when `result.pending` is true. An undefined result
hands ordinary chat back to the host. A `review` result is a pending skill proposal. Present the exact draft as
plain text in the member's verified DM. Accept only an explicit button on
the original receipt with the same member, routine, revision and permission.
Reject expired or superseded proposals and repeated decisions.
The separate `handleRoutineMessage` helper accepts fixed commands only.

To reuse existing project access, call `client.person(slackUserId)` on the
authenticated sender and pass that result to `resolveSlackMember` with
`server` and `projectId`. This requires Slack's `users:read` and
`users:read.email`. Only a confirmed local human profile and a verified,
active Work project member with private workflow access can match.
Never use an email or identity from prompt text. Pin the workspace, app,
sender, DM and resulting Work user ID together in host storage. Pass that ID
as `linkedUserId` on subsequent checks. Repeat the lookup when accepting a
request, executing a check and sending results. Missing membership, revoked
directory access or an unavailable directory blocks the operation. Use
[company identity](../../skills/setup-work-server/references/company-identity.md)
for team access.

For a Slack topic watch, expose a check with `routed: true` and implement
`verifyRoute` using a [monitor](src/routines/slack-monitor.ts) bound to the
verified member and DM. Use `createSlackChannelClient` with that installation's
bot user ID, workspace ID and token. Require membership of both sender and
bot in the source and destination channels. A shared destination may reveal
that a match happened. Only internal channels can be sources.

Call the monitor's `check` in the host check callback. For semantic matching,
`matchSlackTopic` accepts a separate tool-free model call. Top-level message
text goes to that model. The result stores only matching timestamps. For each
completed run call `deliver` with its signed routine, a fresh activation check
and a durable, atomic receipt reservation. Never relay the raw result. A link
goes to the chosen destination once, even across overlapping checks.
Changing the destination requires a new routine.

## Your own image

Install an exact `@catamorphic/work-server` release in your own Bun project.
Commit `package.json` and `bun.lock`, keep Catamorphic packages on that same
release, and add any SDKs your hooks use. Start from the boot/listen/shutdown
example in [`apps/server/src/index.ts`](../../apps/server/src/index.ts), or
compose `createWorkServer` directly. Keep the operator listener on loopback,
stop on `server.lost`, and handle SIGTERM with a bounded shutdown.

`createWorkServer` is the server, never a tool: a process that calls it on a
shared database is a replica that runs and moves work, and says so in one
line at boot when it joins another. Setup scripts call the running server's operator listener
instead, which serves project setup under `/api` (ADR 0370; see
[Project setup on the running server](../../skills/setup-work-server/references/stock-server.md#project-setup-on-the-running-server)).

When copying the reference server or worker entry point, copy the complete
`dependencies` from that release's [`apps/server/package.json`](../../apps/server/package.json)
into your own manifest, replacing each `workspace:*` with that exact Work
version. This manifest includes the OpenTelemetry SDK, resources and exporters
required by the entry points' static `@catamorphic/otel/node` import. They are
needed even with telemetry disabled. Installing only `@catamorphic/work-server`
and `@catamorphic/otel` is insufficient for those copied entry points. A host
that supplies its own entry point without `@catamorphic/otel/node` can use a
smaller dependency set.

Create a `.dockerignore` before building:

```text
node_modules
**/node_modules
.git
.env
.env.*
.work/app-data
server-data
```

This keeps local dependencies from overwriting the image's Linux install and
keeps credentials and mutable state out of the build context.

A minimal company-owned image for a project with `server.ts`:

```dockerfile
FROM oven/bun:1.4.4
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
RUN mkdir -p /data && chown bun:bun /data
USER bun
ENV WORK_DATA_DIR=/data
EXPOSE 4700
CMD ["bun", "server.ts"]
```

Exclude secrets and local state from the build context. Add the toolchain,
health check and assets your deployment uses; this minimal example does not
supply them. If serving the PWA, build that release's `apps/pwa` and supply
its output through `config.pwaDist` or `WORK_PWA_DIST`. Verify `/readyz`, OAuth,
SIGTERM, restart recovery, and your actual workloads in your own image.

For enrolled workers, build a worker image with the same pinned library.
The installer currently starts `bun apps/server/src/worker.ts`, so include
that release's `worker.ts`, `worker-cli.ts` and `work.ts` at those paths,
plus the complete reference manifest dependencies described above. Install a `work` command forwarding to `work.ts` for
machine-local sign-in commands. Supply the exact worker image in your host installer or user-data recipe. Control-plane hooks and credentials
stay off workers. A workflow launching its own external runner does not need
this enrollment or image contract.

## Upgrading

Before moving to a new version, read its release notes
(`docs/releases/<version>.md` in the [Catamorphic repository](https://github.com/opencx-labs/catamorphic/tree/main/docs/releases)). A release
that changes deployment, configuration, storage or the upgrade order of the
server and its workers says so under **Breaking changes**, with what to do.

## Compose the use case

A missing native service integration is ordinary application work when the
existing primitives suffice. Use project workflows for orchestration and
reconciliation, npm SDKs for IO, and an application-owned Postgres schema or
database for job state, receipts, inboxes and publication effects. Use
`hooks.connectionProviders` for brokered service actions,
`hooks.capabilityProviders` for workflow host calls, and `hooks.routes` for
authenticated callbacks. `agentCapabilities` serves agent tools and is a
different contract. Check caller identity and project authority inside each
host function; registering a function is not an authorization policy.

Keep allocator, database and GitHub write credentials out of review code.
For workers that enroll with Work, compose a host plan with the
`machines-ec2`, `machines-hetzner` or `machines-workflows` recipe.
Use `machines-install` to set up the worker and
`@catamorphic/work-server/testing` to check your hook. Keep prepared
machines with `onePerChatKey({ spares })` and `prepareSpares` from
`machines-policies` (at its `max`, a new chat key takes the place of the
machine stopped longest), and share Environment caches between machines with
`hooks.cacheStore` (`machines-cache-store` keeps them in a directory). See
[workflow composition](../../skills/setup-work-server/references/workflow-composition.md)
and [the machine plan](../../skills/setup-work-server/references/cluster-deployment.md#a-machine-plan).
