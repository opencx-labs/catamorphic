# 0370 — Setup is calls to the running server, and the setup mount serves what a route opts into

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0059, 0172 (the operator listener), 0158 (who starts an automation)

## Context

The Work server's loopback operator listener covered projects, people,
memberships, workers, machines, the GitHub App and service connections.
Project-level setup (a project secret, enabling or re-enabling an automation,
running one once, reading caches) existed only on the API members sign in to.
A clustered server's setup script therefore built its own server against the
same Postgres for each step. A second server is a full replica by design: it
registered a node, recovered "stopped" machines and moved their runs, ran
work in the wrong kind of sandbox, peaked at 4 to 6 GB per command, and its
machine plan terminated and replaced machines. A workflow it started ran as
the setup identity, which made a member-owned chat that a
one-machine-per-chat policy never gives a machine.

## Decision

**Never construct the server for a setup or admin task. Every step is a call
to the running server's operator listener.** There is no setup mode: nobody
needs a second process.

**The project API is mounted twice, not duplicated.** `catamorphicPlugin`
takes `callers: "people" | "setup"`. The Work server registers it on the
operator listener at `/api` with `callers: "setup"`, the operator credential
as the bearer and the setup identity (the host's root identity
`work-setup-agent`) as the caller. On a setup mount, in the plugin's one
identity hook:

- no route is anonymous: a call without the credential is `401` on every
  path, including webhook deliveries, the gateways and public publications;
- a route is served only when it opts in (`config: { setup: true }`); every
  other route, every route added later and every path the API does not
  have answers `404` `{ code: "not_served" }` naming where it is served.
  Marking what to leave out instead would serve each new route to setup
  until someone remembered;
- the setup identity is nobody, so it owns nothing: enabling there requires
  `owner: { type: "project" }`, else `403` `{ code: "person_required" }`.

Served to setup: list and read projects; project secrets (list, set,
delete); automations (preview, enable, list, read, disable, re-enable,
consent again, run now); read a run; Environments and their caches; trigger kinds; webhooks
(list, rotate); published revisions. Left out, each a one-line decision to
add: files, deploy and drafts, documents and proposals, apps, plugins, roles
and memberships (`/_work/operator` covers people), firing a trigger kind,
running a workflow as the caller, a member's own secret value, and
everything that belongs to a person (chats and what hangs off one, devices,
notifications, personal environment, private state, the MCP endpoints).

**What the setup identity reaches there.** The operator credential proves
machine access (the data directory or configuration that holds the database,
the vault key and the signing secrets) and already acted as the root
identity to create projects, attach repositories, write roles, grant
memberships with arbitrary `grants`, and create and authorize service
connections. The mount adds, as that same root: setting and clearing shared
secret values (never reading one), consenting to a project automation with
whatever its workflow declares, pausing and resuming any automation, reading
any run by id, and webhook URLs with their tokens. It cannot run a member's
own automation, read a chat, or reach private state.

**An enabled automation runs now, as itself.**
`POST /projects/:id/workflow-enablements/:enablementId/runs` (core:
`runs.runEnablement`) starts a run through the enablement: its owner's
identity (the project principal for a project automation), unattended, at
the commit and Environment consented to, whoever asked. A project automation
takes `automations:write`; a member's own is started by hand only by that
member, since it runs with their connections; either must be allowed to run
the workflow. A workflow bound to a host-only kind still starts only by the
host's dispatch (ADR 0327). Firing a trigger kind keeps its meaning: an
event delivered to every automation bound to that kind. Run now makes the
check every firing makes (ADR 0368): a suspended automation answers `409`
with its reason while the denial stands and resumes and runs once the cause
is gone, with no re-enable; one a person turned off always refuses. The SDK client's
`runs.triggerWithEnablement` is the same checked call; before, any identity
a host bound a client to could start any automation of its tenant as that
automation's owner. The unchecked core method stays for Work's own dispatch
of schedules and events.

**A second process is visible.** A server on a shared database logs one
line at boot: how many live server processes it joins and what it does as a
replica (runs queued work in its own sandboxes, fires schedules, delivers
events, plans machines, moves stopped processes' work).

Considered and rejected: a setup mode that boots the server without
workers (two kinds of server, and still a cold replica holding gigabytes);
copying each needed route under `/_work/operator` (parallel routes and
schemas); serving the whole plugin minus marked routes (fails open).

## Consequences

Setup scripts become HTTP calls and stop holding database credentials. The
plugin gains a second, closed audience any embedding host can use. A route
a setup step later needs is opened by one flag and one line in the plugin's
`setup-mount` test, which pins the list. A cache-fill request route, when it
exists, belongs beside `GET /projects/:id/environment-caches` with the same
flag.
