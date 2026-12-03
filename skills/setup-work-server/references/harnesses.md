# Harnesses on the server: Claude Code, Codex and ACP agents

A project agent may be Claude Code, Codex, or any agent that speaks the
Agent Client Protocol (OpenCode, Hermes) instead of the built-in agent
(ADRs 0180, 0255). The CLI runs inside the chat's sandbox, on a worker or
on the control plane, and reaches its model through the gateway with the
chat's grant. The model key stays in the control plane's vault; the sandbox
holds only the grant, which stops working when the chat closes.

Members can also run Claude Code and Codex on **their own Claude and
ChatGPT subscriptions**, signed in from the Work app on a machine of their
own (ADRs 0199, 0213, 0342): see
[Members' own sign-ins](#members-own-sign-ins) below.

## 1. Connect the model key

`anthropic` and `openai` are built-in connection kinds. An administrator
creates the service connection and enters the key through the form (see
[Service connections and administrators](secrets-and-gateway.md#service-connections-and-administrators)):

1. `POST /_work/operator/service-connections` with
   `{ "name": "anthropic", "providerKind": "anthropic" }`.
2. `POST …/:id/authorize`, then `POST …/authorize/complete` with
   `{ "authorizationId", "fields": { "apiKey": "…" } }`.

For OpenRouter, a self-hosted OpenAI-compatible server, or a provider at
another base URL, declare the kind in `WORK_GATEWAY_CONFIG` first:

```json
{ "type": "model", "kind": "openrouter", "displayName": "OpenRouter",
  "api": "openai", "baseUrl": "https://openrouter.ai/api/v1" }
```

`api` is `anthropic` (Messages, for Claude Code) or `openai` (Responses and
Chat Completions, for Codex and most ACP agents). An entry with kind
`anthropic` or `openai` replaces the built-in one. The server's own
`OPENROUTER_API_KEY` serves only its built-in assistant on the control
plane, and the server's own `ANTHROPIC_API_KEY` (and the other key
variables) only the built-in assistant and any guards your server adds;
harnesses never receive them.

### Pin what requests carry: your own server image

Without a rewrite, the gateway forwards what the agent sends. An aggregator
such as OpenRouter routes a request to whichever providers it names, so
routing policy belongs in your control-plane code. Add a model request
rewrite (ADR 0256) to your own entry point
([deployment guide](../../../packages/work-server/README.md#your-own-image),
ADR 0294):

```ts
import {
  createWorkServer,
  defineModelConnectionProvider,
  lanAddresses,
  type ModelRequestRewrite,
  startMdnsResponder,
  workServerConfigFromEnv,
} from "@catamorphic/work-server";

// OpenRouter, serving completions and the model list only.
const openrouter = defineModelConnectionProvider({
  kind: "openrouter",
  displayName: "OpenRouter",
  api: "openai",
  baseUrl: "https://openrouter.ai/api/v1",
  paths: ["/chat/completions", "/models"],
});

// Fallback models, routes, presets and plugins reach past `provider`.
const DROPPED = new Set(["models", "route", "preset", "plugins"]);

// Whatever an agent asks: these providers only, no data kept, no fallbacks.
const pinProviders: ModelRequestRewrite = {
  name: "pin-openrouter-providers",
  kinds: ["openrouter"],
  rewrite: ({ body }) => ({
    ...Object.fromEntries(
      Object.entries(body).filter(([field]) => !DROPPED.has(field)),
    ),
    provider: {
      only: ["<provider slug>"],
      allow_fallbacks: false,
      data_collection: "deny",
      zdr: true,
    },
  }),
};

// …and in the file's createWorkServer call:
//   hooks: { connectionProviders: [openrouter], modelRequestRewrites: [pinProviders] },
```

A rewrite gets the method, the path, the headers (read-only), the parsed
body, and who calls (tenant, project, alias, provider kind, connection,
whose key, session), and returns the body to send or throws
`ConnectionActionRefusedError` to refuse. Rewrites run in order, before the
binding's model allowlist and the guards, so those judge the body that is
sent; each is bounded by the guard timeout, and a slow or failing one
refuses the call. A connection with a rewrite serves JSON bodies only: one
it cannot parse, or one sent content-encoded, is refused, and every refusal
is audited. What `provider` does not reach belongs in the same rewrite:
OpenRouter's server tools (web search) and PDF parsing by a plugin provider
send content elsewhere, so drop those entries too, and allow exact model
ids in the binding.

## 2. Bind it in the Environment

```json
"environments": {
  "build": {
    "pool": { "pool": "build" },
    "workloads": ["agent"],
    "image": ".work/images/harness.Dockerfile",
    "connections": {
      "anthropic": { "provider": "anthropic", "principal": "service", "service": "anthropic",
                     "model": { "allow": ["claude-*"] } }
    }
  }
}
```

- `model.allow` lists model id patterns the alias serves; absent, any. With
  it, every POST must name an allowed model, and every model it may fall
  back to (OpenRouter's `models`). A `*` stops at `:` and `@`, so
  `deepseek/*` serves no `:online` variant or `@preset`; name those to
  allow them. Prefer exact ids.
- The gateway passes the provider's API through: any method and path below
  the base URL, the body byte for byte unless the connection rewrites it,
  and the answer streamed back. It adds the stored key and drops the
  caller's key, cookies, and hop-by-hop and forwarding headers. A rewrite
  runs first, so `model.allow` and guards judge the body that is sent.
- A custom server's guards review every call as connection kind `model`
  (`kinds: ["model"]`), action the method and path (`POST v1/messages`,
  `GET v1/models`), with the provider, model, and stream, never the prompt.
  Restrict endpoints or spending there, for example by summing `model_usage`.
  Work has no budgets or price tables of its own.
- Usage is read from each answer as it passes: Anthropic Messages, OpenAI
  Responses, and Chat Completions when the harness asks for
  `stream_options.include_usage`. An answer the gateway cannot read counts
  zero. When the answer says what the provider charged (OpenRouter's
  `usage.cost`), `model_usage.cost_usd` keeps it; otherwise it is null.
- Each call's span carries its project, chat, turn, agent, tokens and
  reported cost under OpenTelemetry's GenAI names (see `OBSERVABILITY.md`).
  Workflows read a chat's totals, with the subsessions they may read, through
  `host["catamorphic.sessions"].read({ key, family: true, include: ["usage"] })`; clients use
  `GET /api/projects/:projectId/agent/sessions/:sessionId/usage?family=true`.

## 3. Put the CLI in the image

The harness runs the `claude` or `codex` command it finds on the sandbox's
PATH, or an ACP agent's own command. Sandboxes need bash, git, `base64`,
`tail`, and `mkfifo` besides:

```dockerfile
# .work/images/harness.Dockerfile
FROM node:26-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code @openai/codex opencode-ai
```

In an Environment with restricted egress, bake in whatever the agent would
download on first use (OpenCode's provider packages, for example), since
the sandbox reaches only the gateway.

Microsandbox machines build and boot that image. A local-process worker runs
commands on its own machine, so install the CLIs there (for the Work image,
a derived image `FROM` it that adds them to the PATH). Work runs the harness
through its agent runner, a single file it uploads into the sandbox and runs
with Bun or Node (ADR 0198): the Work image has Bun, and microsandbox
installs Node in an image that has neither.

## 4. Define the agent

`.work/agents/coder.json`:

```json
{
  "version": 1,
  "name": "Coder",
  "kind": "claude-code",
  "model": "claude-sonnet-5",
  "credentials": { "source": "connection", "connection": "anthropic" },
  "environment": { "allowed": ["build"], "preferred": ["build"] }
}
```

`kind` is `claude-code`, `codex` or `acp`; `credentials.connection` names
the model alias of the agent's Environment (its API must match the
harness).

An ACP agent names its command, and runs only on a model connection:

```json
{
  "version": 1,
  "name": "Reviewer",
  "kind": "acp",
  "acp": { "command": ["opencode", "acp"] },
  "model": "deepseek/deepseek-v4.1-flash",
  "credentials": { "source": "connection", "connection": "openrouter" },
  "environment": { "allowed": ["review"], "preferred": ["review"] }
}
```

The agent keeps its key for as long as it runs, while the chat's grant is
renewed every 20 minutes, so Work serves the connection on the sandbox's
loopback for the turn under a key of its own and reads the grant for each
request. The endpoint closes with the turn, so anything the agent left
running loses its model. The agent finds it three ways: ACP's
`providers/set` when it takes providers from its client (providers that
speak another API are turned off); the variables `WORK_MODEL_BASE_URL`,
`WORK_MODEL_API_KEY`, `WORK_MODEL_API` and `WORK_MODEL` (the definition's
`model`), plus `OPENAI_BASE_URL` and `OPENAI_API_KEY` (or `ANTHROPIC_*`);
and the definition's `model` chosen through the agent's model option, when
it offers one (the chat shows a notice when it offers models but not that
one).
Processes the agent starts inherit the variables. For
OpenCode, a configuration the command names points a provider at them:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "work": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "{env:WORK_MODEL_BASE_URL}", "apiKey": "{env:WORK_MODEL_API_KEY}" },
      "models": { "deepseek/deepseek-v4.1-flash": {} }
    }
  },
  "model": "work/deepseek/deepseek-v4.1-flash"
}
```

with the file in the image and
`"command": ["env", "OPENCODE_CONFIG=/etc/opencode/work.json", "OPENCODE_DISABLE_PROJECT_CONFIG=1", "opencode", "acp"]`.
In a review sandbox the repository is the pull request's, so the agent's
settings come from the image, not the checkout. Its plugins do not:
OpenCode loads them from the checkout whatever its settings say (see
[Commands apart from the agent](#commands-apart-from-the-agent)).

The definition's `effort` (or the chat's, or a delegation's) is set
through the agent's thought level option after the model, since an agent's
levels follow its model: OpenCode offers its model's variants as "Effort".
A level the agent does not offer, or refuses, leaves the turn at the
agent's own setting, and the chat shows a notice saying which levels it
offers (ADR 0328). A turn's usage is what the agent reports: its tokens in
its prompt answer, its context size, and the session cost it reports in
USD less what it reported before the turn. A model call the provider
refuses for now (rate limited, overloaded) shows in the chat as the
provider retrying, until the agent's next output. On a server
the ACP command needs no member's approval: it runs in the sandbox, which
is the boundary, wherever the machine isolates; on a trusted local-process
worker it runs on that machine itself.
A change to an agent's definition takes effect the next time a turn of it
starts or restarts (ADR 0367): a turn already running keeps the definition
it started with to its end, a lowered `sandboxing`, a denied tool and the
agent's removal included, and it never gains anything from an edit. To stop
a running turn now, interrupt it, or remove the access it uses (a role, a
membership, a connection, an automation's enablement), which is read at
every call.

`sandboxing` works as for every agent: the sandbox is the boundary, and core
decides what leaves it (ADR 0182). The harness's own permission mode is a
separate `harnessPermissions` field in its native values:
`{ "permissionMode": "auto" }` for Claude Code (`default`, `acceptEdits`,
`plan`, `auto`, `dontAsk`, `bypassPermissions`; default `acceptEdits`), or
`{ "sandbox": "workspace-write", "approvals": "never" }` for Codex (default
`danger-full-access`, since the Work sandbox is the boundary). Both settings
are in the definition's consent hash. The repository's `CLAUDE.md` and
`.claude/` apply as in the CLI.

### Commands apart from the agent

An Environment with `"commands": { "separate": true }` runs everything the
agent's shell runs in a command container beside the agent's, sharing only
the checkout (ADR 0332), so code from the repository cannot read the
chat's grants or call its model or Work's tools. Each harness takes it its
own way:

- **Claude Code** runs Bash, Monitor and background tasks through Work's
  shim (`CLAUDE_CODE_SHELL`), finds Work's `git` first on its `PATH`, and
  loads no settings files and only Work's MCP servers: the checkout's
  `CLAUDE.md` and `.claude/` (hooks, MCP servers, skills, permissions)
  would run or steer it from the repository, so they are not read there.
  It reaches its model through the runner's loopback endpoint on a key
  for that turn alone. Its file tools resolve links and stay in the
  checkout and its temporary folder.
- **ACP agents** run there only under a contract their definition states,
  since Work cannot see inside them: every way the agent runs code goes
  through `$SHELL` (`"shell": true`), and it loads no configuration,
  plugins, MCP servers, language servers, formatters or instructions from
  the checkout (`"projectConfig": false`), with `"env"` naming the
  variables that make it so, which Work sets on its process. Work points
  `SHELL` at the shim and puts its `git` first on `PATH`. Without both the
  turn is refused. OpenCode does not qualify: version 1.19.5 loads plugins
  from the checkout's `.opencode/` folder and `opencode.json` whatever
  `OPENCODE_DISABLE_PROJECT_CONFIG` says, so run it only in Environments
  that run commands beside the agent, where the repository's code can
  reach what the agent holds.
- **Codex** is refused: it picks its own shell, so its commands cannot be
  sent apart. Use it in Environments that run commands beside the agent.
- **The built-in agent** runs on the control plane; its tools already run
  in the command container.

In the agent's container Work's runner runs as root and the harness as
uid 10001, which owns none of the checkout (it edits it through gid
10001). The runner's folder, with the turn's model grant, is root's alone,
and the shim and the harness's configuration home are root's and only
readable, so a link the repository's code swaps in the checkout leads a
harness's file tools nowhere its user may not go. Every `git` in the
image is replaced there by Work's, so Git named by any path runs in the
command container, whoever owns the checkout. The container runs with
no-new-privileges, so a setuid program left in the checkout runs as the
harness. Work's shim starts in its own folder, on Node where the image has
it (else Bun with no configuration or `.env` files), and an ACP launcher
starts in the harness's home, so a `bunfig.toml`, `.npmrc` or `.env` in
the checkout loads into neither. So do the stdio MCP servers Work gives an
agent, so `npx`, `bunx` or `uvx` there never resolve the checkout's
`node_modules/.bin`, `.npmrc`, `bunfig.toml` or `uv.toml`.

What it does not cover:

- The agent still reads what the repository's code wrote, links included,
  so hostile content can talk it into misusing its own authority (its
  model, its Work tools, the connections it holds).
- A link can still lead a harness's file tools to what its own user holds:
  its cache home and transcripts, its loopback key (which serves only that
  turn, only on its loopback), and a member's sign-in when it runs on one.
  A harness that runs programs from its cache home could be led to plant
  one there.
- Docker's volume driver does not apply `nosymfollow` to the shared
  checkout under runc or gVisor (tested), so the Claude Code hook and the
  harness's own user carry that instead.
- An ACP agent is trusted on its definition's word (`shell`,
  `projectConfig`).
- `$WORK_PROGRAM`'s copy on the command side is only as trustworthy as the
  command container once the repository's code ran; give the agent the
  path of its own copy.

## Verify

From a chat with the agent: it edits a file and runs a command; `env` in
the sandbox shows `ANTHROPIC_BASE_URL` (or the Codex provider) pointing at
`<WORK_PUBLIC_URL>/api/gateway/model/<alias>`, or for an ACP agent
`WORK_MODEL_BASE_URL` on `127.0.0.1` with only the loopback key, never the
grant or the provider's key; the audit lists
`connection.model` calls; after closing the chat, its grant is refused. If an
Environment restricts egress, the gateway's host is always reachable.

## Members' own sign-ins

A developer can run Claude Code on **their own Claude subscription** and
Codex on **their own ChatGPT subscription** in their own chats, and bring
files the repository never tracks (`.env`, `apps/api/.env.local`). A
sign-in stays on the machine it was made on (ADRs 0199, 0213, 0342): the
harness's own unmodified login runs on a machine of the member's own, into
a home for them on that machine's disk. The CLI that signs in is the one
that runs the member's chats (ADR 0363): on a machine whose sandboxes run
images (containers, microsandbox), the login runs inside a short-lived
sandbox of the image of the Environment the sign-in is for, with that home
mounted where chats mount it. Work never reads, copies, uploads,
stores or forwards it; the machine reports only that the member is signed
in (`sign-in:claude-code:<member id>`, `sign-in:codex:<member id>`).

**What Anthropic's terms say, and what they leave to you.** Anthropic's
Claude Code legal page
(<https://code.claude.com/docs/en/legal-and-compliance>, read 2026-11-20)
forbids third parties from offering Claude.ai login in their own
applications, routing requests through plan credentials on behalf of users,
and collecting, storing or intermediating Claude.ai credentials or session
tokens. It says that does not prevent an end user from signing in to the
unmodified Claude Code binary with their own Claude subscription, including
where a platform hosts Claude Code, when the binary is unmodified with none
of its authentication methods removed, disabled or restricted, each person
authenticates with their own credentials and is billed directly, nobody
pays for, resells or intermediates usage, and plan limits assume ordinary,
individual usage. Work is built to those conditions: the unmodified
`claude` that runs the member's chats runs its own login, the member finishes Anthropic's own browser
flow themselves, and Claude Code talks to Anthropic directly. This is our
reading of that page, not an approval by Anthropic. Enforcement is at
Anthropic's discretion, and whether a given use is allowed under its terms
(or OpenAI's, for Codex) remains the operator's responsibility.

**One person's account per machine.** A provider meters a plan by account
across every surface, and one address signed in to several people's
accounts looks like a shared or resold account however well the sandboxes
are isolated. So a member signs in only on a machine of their own:

- a worker whose principals name only them (`{ "for": [{ "email": "ada@example.com" }] }` at enrollment),
  such as one the host plan keeps for every active member
  ([cluster deployment](cluster-deployment.md)); or
- a single server's own machine whose operator set
  `WORK_PERSONAL_CREDENTIALS=accept` (a single person's server): the first
  member to sign in there holds it.

A machine never takes a second person's login of either harness, from the
app or a terminal; one person may hold both a Claude Code and a Codex
sign-in there. A company that wants Claude Code or Codex for everyone on
shared machines uses keys: a model connection through the gateway, or a
member's own API key as their personal connection.

**The machine has to persist.** A sign-in lives on one machine's disk, so
it needs a machine that stays: a desk the host plan keeps for the member, or a
hand-enrolled worker whose principals name only that person. A machine created
on demand and destroyed when idle loses the sign-in with its disk. A stop
keeps it and a reset deletes it.

To allow sign-ins, an administrator needs both of these:

1. An Environment that allows them:
   `"environments": { "mine": { "pool": { "owner": "ada" }, "workloads": ["agent"], "personalCredentials": true } }`.
   The implicit `default` Environment does not. On a machine that runs
   images, its `image` must have the harness's CLI, as it must for chats.
2. A machine of the member's own, as above.

**Who runs the login, and what the machine needs.**

| Machine | The login runs | Needs |
| --- | --- | --- |
| Containers or microsandbox | in a sign-in sandbox of the Environment's image (no workspace, checkout, secrets or personal files; the Environment's network) | `claude` or `codex` in that image; the worker image needs neither |
| Local processes (a single server with `WORK_PERSONAL_CREDENTIALS=accept`, or a process worker) | on the machine | `claude` or `codex` on the machine's `PATH` |

With an `allowlist` egress, list the provider's hosts there (the egress
list below) so both the login and the chats reach them. The sign-in
sandbox goes when the login ends, is cancelled or expires. A sign-in made
with one Environment's image is used by chats in every Environment on that
machine; the app shows which Environment made it.

**Members sign in from the app.** In the Work app, a connected project's
Remote environment lists the member's own machines under Sign-ins, with a
row for each harness. A sign-in names the project Environment it is made
with: the only one that allows personal credentials and runs on that
machine, or the one the member chooses there. On a machine that is stopped
(ADR 0350), **Sign in** stays available: the app shows "Starting your
machine", the server records the sign-in as waiting work for exactly that
machine (kind `sign-in`) so the host's plan starts it, and the sign-in
continues once the machine serves. A sign-in nobody continues stops
counting after 10 minutes. A pending, denied, cancelled, expired or failed login
never replaces the member's sign-in, and a machine that restarts forgets
pending logins. **Sign out** deletes that harness's home from that machine.

- **Sign in to Claude Code** makes the machine run `claude auth login` in a
  fresh home. The app shows the link it printed; the member opens it in
  their own browser, signs in to Claude there, and pastes the code the page
  gives them into the app, which the machine hands to the login. The code
  travels sealed to the machine (ADR 0207) and is never logged, stored or
  shown again.
- **Sign in to Codex** makes the machine run `codex login --device-auth`.
  The app shows Codex's link and one-time code, and the member enters the
  code in their own browser and approves. Device-code sign-in must be on
  for the member's ChatGPT account (ChatGPT Settings, Security), and
  allowed by the workspace administrator on a business plan; when it is
  off, Codex refuses and the app shows its words.

Either way the token is issued to the harness on that machine and never
leaves it.

An operator can do the same in a terminal on the machine (the member
completes the login; the operator never sees a token):

```bash
docker exec -it work-worker work worker sign-in claude-code --member <member id>
docker exec -it work-worker work worker sign-in codex --member <member id>
work worker sign-ins                                     # who is signed in here
work worker sign-out claude-code --member <member id>    # remove it from this machine
```

Outside the image, `bun apps/server/src/worker.ts sign-in ...` does the
same. It runs `claude auth login` with `CLAUDE_CONFIG_DIR`, or `codex login
--device-auth` with `CODEX_HOME`, at
`<WORK_DATA_DIR>/sign-ins/<harness>/<member id>`; login arguments after
`--` replace the default ones, so every sign-in method the CLI has stays
available. A terminal sign-in always runs the machine's own `claude` or
`codex` on its `PATH`, so on a worker image without them, sign in from the
app instead. `<member id>` is the
member's Work user id (`GET /api/me` as them). A running worker reports a
new or removed sign-in within seconds; the server's own machine does too.
Claude Code on macOS keeps its sign-in in the Keychain rather than its
home, so these sign-ins are for Linux machines: on a Mac the login reports
that it left no sign-in.

A chat runs on a member's sign-in only when all of this holds, and every
turn checks it again:

- the machine reports the chat owner's sign-in (placement takes no other
  machine), and it is the owner's own machine as above;
- the machine isolates the member: a worker whose access names only them, or
  a local-process machine whose operator sets `WORK_PERSONAL_CREDENTIALS=accept`;
- the turn is the owner's own message: never a project chat, another
  member's message, an administrator's, or an automation's delivery.

Members then see the agents **Claude Code** and **Codex** (ids
`project:<projectId>:claude-code` and `project:<projectId>:codex`; a role
must name them or `*`). A committed definition can run on the member's
sign-in too: `"credentials": { "source": "personal" }` with `kind`
`claude-code` or `codex`. The harness runs in the sandbox with its home
mounted from the machine (microsandbox and containers: a read-write bind
mount of that one member's home; local-process: a link to it), so its own
token refresh keeps working and nothing leaves the machine. The harness in
the sandbox has to run as a user that can write that home: the user the
worker runs as, or root. It talks to its provider directly: no gateway, no
organization key. Claude Code on a sign-in is started without
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` or
`CLAUDE_CODE_OAUTH_TOKEN`, whatever a project secret or an Environment
sets, so nothing redirects it to another credential; the last three cannot
be project secrets at all. Cloudflare sandboxes refuse sign-ins.
The mounted home holds the harness's refresh token, which code the agent
runs can read, as on the member's own computer: allow sign-ins only in
projects whose code the member would run on their own machine, and restrict
the Environment's egress (`network.egress: "allowlist"`). Codex is told to
keep its sign-in in its home's own file.

Listed files work as before: the member's desktop sends the files named in
the project's `.work/personal/environment.json`
(`{ "files": [".env", "apps/api/.env.local"] }`); the server seals them and
writes them only into that member's own chats, at their repository paths,
listed in `.git/info/exclude`. `GET /api/projects/:id/personal-environment`
(their own token) shows each file's path and size, never a value; `DELETE`
forgets them. Values such as each engineer's own API key belong in project
secrets with a value per member instead, which reach the agent and its shells
as environment variables ([secrets in Environments](secrets-and-gateway.md#secrets-in-environments)).

What the machines need:

- The CLI: on the machine's `PATH` for local-process (the server advertises
  `harness.claude-code` / `harness.codex` when it finds `claude` / `codex`),
  or in the Environment's `image` for microsandbox (see step 3 above).
- Egress to the providers: `api.anthropic.com`, `claude.ai`, `claude.com`,
  `platform.claude.com` and `console.anthropic.com` for Claude Code;
  `chatgpt.com` and `api.openai.com` (and `auth.openai.com`) for Codex. With
  `network.egress: "allowlist"`, list them. The login reaches the same
  hosts: from its sign-in sandbox on a machine that runs images, from the
  machine itself otherwise.

## Limits

- An ACP agent runs one process per turn and cannot be steered mid-turn: a
  message sent while it works restarts the turn with it (ADR 0241).
- An ACP agent's session lives in its sandbox. When the sandbox is
  replaced (idle release, a lost machine, a new base), the next turn starts
  a new session handed the conversation: a summary, plus the chat's
  accepted results and the requests no result answers yet, verbatim, in
  at most half of it (ADR 0328). Work does not carry the agent's own store.
- A reopened ACP session reports no cost for the turn unless the agent
  reported its total before the turn; tokens and context still show.
- Model usage on a member's own sign-in comes from the harness's reports,
  not from gateway rows.
