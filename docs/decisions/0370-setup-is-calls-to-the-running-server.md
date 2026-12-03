# 0370 — Setup is calls to the running server, and the setup mount serves what a route opts into

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0059, 0172 (the operator listener), 0158 (who starts an automation)

## Context

The Work server's loopback operator listener covered projects, people,
workers, machines and service connections. Project-level setup (a secret,
enabling an automation, running one once, reading caches) existed only on
the API members sign in to, so a clustered server's setup script built its
own server against the same Postgres for each step. A second server is a
full replica by design: it registered a node, recovered "stopped" machines
and moved their runs, ran work in the wrong kind of sandbox, held 4 to 6 GB
per command, and its machine plan replaced machines. A workflow it started
ran as the setup identity, which made a member-owned chat that a
one-machine-per-chat policy never gives a machine.

## Decision

**Never construct the server for a setup or admin task. Every step is a call
to the running server's operator listener.** There is no setup mode: nobody
needs a second process. A server that joins another live one on a shared
database says so in one line at boot, naming what it does as a replica.

**The project API is mounted twice, not duplicated.** `catamorphicPlugin`
takes `callers: "people" | "setup"`. The Work server registers it on the
operator listener at `/api` with `callers: "setup"`, the operator credential
as the bearer and the setup identity (the host's root identity) as the
caller. In the plugin's one identity hook, a setup mount:

- has no anonymous route: without the credential every path is `401`;
- serves a route only when it opts in (`config: { setup: true }`). Every
  other route, every route added later and every unknown path is `404`
  `not_served`. Marking what to leave out instead would fail open;
- lets the setup identity own nothing, because it is nobody: enabling there
  requires the project as owner, and it never runs a member's own
  automation (`403` `person_required`).

The served set is what sets a project up and shows that it worked. It is
listed in the guide ([Project setup on the running
server](../../skills/setup-work-server/references/stock-server.md#project-setup-on-the-running-server))
and pinned by `setup-mount.test.ts`. The operator credential already proved
machine access and acted as root for projects, roles, memberships and
service connections; the mount adds no chat, no private state and no secret
value to that.

**An enabled automation runs now, as itself**
(`POST …/workflow-enablements/:enablementId/runs`, core
`runs.runEnablement`): one run through the enablement, as its owner,
unattended, at the commit and Environment consented to, whoever asked, with
who asked recorded on the enablement's events. It makes the check every
firing makes (ADR 0368), and when a published revision moves the automation
while the run starts, the whole check is made once more, not in a loop.

**Who may run one now is one rule** (`mayRunAutomationNow`), since the run
is the owner's and not the caller's: the project's automation takes
`automations:write`; a member's own is run by hand only by that member. The
SDK client's `runs.triggerWithEnablement` is this checked call, where it was
one any bound identity could make.

**The rule does not cover events.** Firing a trigger kind keeps the meaning
ADR 0039 gave it: it starts every enablement of a published workflow the
sender may run, as its owner, a member's included. Hosts whose own identity
enables workflows and whose end users deliver events depend on that.

Rejected: a setup mode without workers (two kinds of server, still a cold
replica); copies of the routes under `/_work/operator` (parallel routes and
schemas); the whole plugin minus marked routes (fails open).

## Consequences

Setup scripts become HTTP calls and stop holding database credentials. The
plugin gains a second, closed audience any embedding host can use. A route
a setup step later needs is opened by one flag and one line in that test.

Breaking for hosts: `client.runs.triggerWithEnablement` now needs the bound
identity to be allowed (no scope, or reach of the workflow and
`automations:write`) and, with such an identity, a project-owned
automation; a member's own is started only by a client bound to that
member. The `machines-workflows` recipe needs both.
