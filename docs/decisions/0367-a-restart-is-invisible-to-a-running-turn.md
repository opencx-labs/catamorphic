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
the turn to stop. The lease token is no part of it (`model_lease_token` is
dropped), so a hand-back, a stop and a boot leave the runner calling its
model, and a new attempt cuts the old one off at once. What bounds a runner
nobody holds: with no control plane there is no gateway; any live replica
claims a lapsed turn within its lease and drives it or ends the attempt as
lost; a person's stop needs no holder; a turn unheld for five minutes
(`UNHELD_SECONDS`) loses its model until it is held again; and a grant
expires an hour after the last holder renewed it. A reattach issues nothing
before it reads the runner: it renews in the background.

**An attempt runs with the agent definition it started with.** A change to
the definition takes effect at the next attempt. The attempt keeps its
committed files (`agent_turn_attempts.agent_source`), and its tool calls, its
ending, and the sandboxing a connection or capability call asks about are
read from that, on any replica, never from the project's stored files. Only
the definition is kept. Authority is read as it stands: the owner's roles
when a holder claims the turn (`roles-service.ts` `load`, cached per process
by revision) and at each connection call for a member's chat
(`connection-broker.ts` `resolveInvocation`), an automation's enablement at
each connection call (same function), and grants and the Allocation at every
call. Tool policies already travel to the runner at its start. Tools that
read the project themselves (starting a subsession, discovering
capabilities) read it fresh.

**One read's tool calls are answered each on its own**, native state in
order. After a takeover the first read holds every call made meanwhile.

**A stopping server leaves its turns first.** It stops claiming and takes no
new model call, answering each with `x-work-gateway-stopping` (the calls it
took finish, for up to 10 seconds). A turn whose runner outlives the process
is served meanwhile, then handed back at its first moment with no call in
flight; one still preparing is handed back at once. The rest settle here as
before. Whatever is still held when the stop's time is up is handed back,
never left for its lease to lapse. Only then does the listener close.

**The sandbox's model endpoint sends a call the gateway did not take again**
for up to a minute: the gateway could not be reached, or said it is
stopping. Only while no byte of an answer arrived; a provider's own answer
is never resent there. A call given up leaves a line in the runner's log.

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
- A model answer cut mid-stream still fails that call: the harness decides.
  A call resent after a crash may reach the provider twice.
- A tool call still running when the stop's time is up is answered by the
  next holder as before (ADR 0198): it may have completed, check first.
- Breaking: `TurnEngineHost.prepare` and `reattach` take no `leaseToken`;
  `ModelGrantFence` has none; `TurnEngine.stop`'s `handBack` takes
  `{ sessionId, location }`. Migration 108.
