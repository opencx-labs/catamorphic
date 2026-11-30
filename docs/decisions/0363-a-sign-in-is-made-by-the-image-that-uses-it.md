# 0363 — A sign-in is made by the image that uses it

- **Status:** Proposed (amends 0199, 0213, 0342, 0350)
- **Date:** 2026-11-30

## Context

A member signs in to Claude Code or Codex on a machine of their own from
the Work app (ADRs 0199, 0213, 0342). The worker ran that login itself: the
`claude` on its own `PATH`, and for Codex the `@openai/codex` that
`@catamorphic/work-server` pinned. Chats then ran the CLI baked into their
Environment's image, with the member's home mounted. So every host had to
add Claude Code to its worker image as well as to its sandbox images, and
keep the two versions in step by hand; nothing checked that they matched.

A member's own machine also stops when idle (ADR 0350). The sign-in routes
answered `409 machine_offline` while it was stopped, and only waiting work
makes a host's plan start a machine, so a member had to start a chat just
to wake it.

## Decision

1. **The login runs in the image that uses it.** On a machine whose
   sandboxes run images (the container backend, microsandbox), the worker
   makes a short-lived sign-in sandbox from the image of the Environment
   the sign-in is for and runs the harness's own login inside it. That
   sandbox is no chat's Allocation: no workspace, no checkout, no project
   secrets, no personal files; it has the Environment's network. The
   member's pending home is mounted at exactly the path a turn mounts the
   placed home (`signInHomePath`; `CreateSandboxOpts.signInLogin`), so the
   binary that logs in is the binary that runs, writing where turns read.
   The link, the one-time code and Claude Code's pasted line go through
   the sandbox's process I/O. Staging, placing on success and never
   reporting a pending login as signed in are as before. The sandbox goes
   when the login ends, is cancelled or expires; a note beside the pending
   home lets a restarted worker remove one it left. The member's home must
   be writable by the image's user, as for turns.
2. **A sign-in names its Environment.** The begin request carries
   `{ project, environment }`; the server resolves the Environment's image
   and egress and sends them with the request (`sandbox` on
   `machine.harnessSignIn` begin). Only Environments that allow personal
   credentials, that the member may use and whose pool the machine carries
   qualify; the machine list, asked with `?project=`, names them per
   machine. A record (`machine_sign_ins`) notes the Environment and image
   each sign-in was made with, for display. Turns in other Environments on
   the machine use the same home.
3. **No image, the machine's own CLI.** On a machine without images
   (local-process, including a single server with
   `WORK_PERSONAL_CREDENTIALS=accept`), the login runs on the machine with
   its own `claude` or `codex`. Work-server no longer carries `@openai/codex`.
4. **A sign-in starts a stopped machine.** Beginning a sign-in on the
   member's own machine while it is starting, stopping, stopped or resuming
   answers `202 { state: "starting" }` and records waiting work of kind
   `"sign-in"` for exactly that machine (`WaitingWork.machine`;
   `sign_in_waits`), so the plan starts it. The client begins again once the
   machine serves; that begin clears the wait. A wait never begun stops
   counting after 10 minutes (`SIGN_IN_WAIT_MINUTES`).

Alternatives considered: a server-side continuation that begins the login
once the worker connects. It needs an attempt that outlives any one replica
and a way to hand the link to a client that may have gone; the client
already polls, so beginning again is simpler and as reliable. Keeping the
login on the worker and checking versions: it still asks every host to
install the CLI twice.

## Consequences

- The worker image no longer needs `claude` or `codex`; the Environment's
  image must have the CLI, as it already must for turns.
- A sign-in sandbox may build or pull the Environment's image first, so the
  begin operation's timeout follows image builds.
- `machine.harnessSignIn` begin carries a new field, so the worker protocol
  is 6; a worker of protocol 5 (still driven) ignores it and runs the login
  on its own `PATH`.
- A plan starts the stopped machine because the wait names it: every
  `machines-policies` policy plans a machine that `WaitingWork.machine`
  names running (ADR 0364), and the machine's stopped workspaces
  (ADR 0361) stay stopped while the sign-in runs.
- `work worker sign-in` in a terminal still runs on the machine, with its
  own CLI.
