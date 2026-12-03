# 0367 — A restart of a few seconds is invisible to a running turn

- **Status:** Proposed
- **Date:** 2026-12-03
- **Amends:** 0190, 0198, 0293, 0357

## Context

A clustered server's control plane was restarted on purpose while five chats
ran on worker machines, each with up to 18 subsessions. The stop took 18 of
its 25 seconds and the next process answered 2 seconds later. Every chat
finished, but the restart failed about 22 turns on model calls answered 401,
19 tool calls on their client's 60 second limit, and reset the model calls
in flight. By reading:

- A model grant was live only under the lease that issued it (ADR 0293).
  A hand-back ends that lease, and the next holder claims under a new one.
- The listener closed first, with every connection, while this process still
  held its turns. Turns were handed back at the start of the stop and sat
  unheld for the rest of it.
- Every tool call, and every connection call, read the agent's committed
  definition from the project's stored files again. One read's tool calls
  were answered one behind another. A reattach waited for new grants to be
  written into the sandbox. A worker asked a control plane it had lost again
  after up to 30 seconds.

## Decision

**Model access is fenced by the attempt, not by who holds the turn.** A grant
is live while its attempt is the turn's active attempt, the turn, attempt,
session and Allocation are in states that may call a model, and nobody asked
the turn to stop. The lease token is no part of it, so a hand-back, a stop
and a boot leave the runner calling its model, and a new attempt cuts the old
one off at once. What bounds a runner nobody holds: with no control plane
there is no gateway; any live replica claims a lapsed turn within its lease
and drives it or ends the attempt as lost; a person's stop needs no holder; a
turn unheld for five minutes (`UNHELD_SECONDS`) loses its model until it is
held again, and a claim that could hold nothing (its machine not connected,
its owner unable to act) hands it back as unheld as it was; and a grant
expires an hour after the last holder renewed it. A reattach issues nothing
before it reads the runner: it renews in the background.

The `model_lease_token` column stays for this release and is dropped in a
later one: a process of the previous release reads and writes it, and this
release writes into it the lease a grant was issued under, for that process
alone. During a rolling deploy either release's grant is then served by
either, while the lease it was issued under holds. Once a turn has changed
hands, an old process refuses its grants (401, which fails that turn's
attempt) until the new holder renews them, as it always refused its own
after a hand-back: finish the roll promptly.

**An attempt runs the agent it started as.** The attempt keeps its committed
agent files (`agent_turn_attempts.agent_source`) and reads from that copy, on
any replica and never from the project's stored files: its `sandboxing`,
`harnessPermissions`, the narrowing `toolPolicies`, `results`, `delegation`
and tool timeout, for its tool calls, its ending, and what a connection or
capability call asks about the chat. A change to an agent's definition,
including lowering its sandboxing, denying a tool or deleting the agent,
takes effect at the next attempt. The copy can never widen: it is what was
committed when the attempt started. Still read at every call, as they stand:
the owner's roles and membership (`roles-service.ts` `load`, at each claim
and, for a member's chat, each connection call), an automation's enablement,
and connection permission and grants (`connection-broker.ts`
`resolveInvocation`). To stop a running attempt now, interrupt its turn, or
remove the access it uses. Tools that read the project themselves (starting
a subsession, discovering capabilities) read it fresh.

**One read's tool calls are answered each on its own**, native state in
order; what a read appended to the thread is stored before any of its tool
calls starts. After a takeover the first read holds every call made
meanwhile. How many run at once is what one answer of the model holds.

**A stopping server leaves its turns first.** It stops claiming and takes no
new model call, answering each with `x-work-gateway-stopping` (the calls it
took finish, for up to 10 seconds). Where another process can take the turn,
one whose runner outlives this process is served meanwhile, as itself (it
may end, retry or restart as on any day), then handed back at its first
moment with no call in flight; one still preparing is handed back at once. A
turn that finalizes settles here. The rest settle here as before. Whatever
else is still held when the stop's time is up is handed back, never left for
its lease to lapse. Only then does the listener close. A single process that
starts again (the desktop, ADR 0246) hands every turn back at once.

**The sandbox's model endpoint sends a call again** for up to a minute, on a
monotonic clock, when no response header arrived (the gateway could not be
reached, or the connection was reset) or the gateway said it is stopping. A
provider's own answer is never resent, and cannot carry the gateway's
header. A call given up leaves a line in the runner's log. ACP agents
(OpenCode among them) always call through this endpoint, and Claude Code
does where it runs as its own user. Codex, and Claude Code otherwise, call
the gateway directly: they receive the 503 and then a refused connection,
and rely on their own retries, which this repository does not configure.

**A worker asks a lost control plane again within 5 seconds.**

Considered: re-issuing grants before the lease ends (still a window, and a
write into every sandbox at each takeover); holding or resending tool calls
in the runner (a call already waits in the runner's output and is read from
the recorded cursor, so the protocol is unchanged); a single insert for
starting a subsession (no call crosses the limit in steady state).

## Consequences

- With the server's data directory kept, a restart is a pause: no 401, calls
  answered until the hand-back and again once workers reconnect.
- **With an empty data directory, tool calls made in the gap still wait for
  the project's first committed read**, which claiming a turn needs for its
  owner's roles. ADR 0371 (a repository held at the commits Work reads)
  shrinks that read and ADR 0368 (a cold start cannot lose a read) makes it
  wait rather than fail. Until 0371, a data directory on a volume avoids it.
- A model answer cut after its headers still fails that call: the harness
  decides. A call resent after a reset the gateway had already sent on
  reaches the provider twice: its cost twice, its answer once.
- A tool call still running when the stop's time is up is answered by the
  next holder as before (ADR 0198): it may have completed, check first.
- A served turn that retries a passing failure and is handed back in its
  pause is prepared by the next holder at once, without the rest of it.
- Breaking: `TurnEngineHost.prepare` and `reattach` take no `leaseToken`;
  `ModelGrantFence` has none; `TurnEngine.stop`'s `handBack` takes
  `{ sessionId, location }`. Migration 108.
