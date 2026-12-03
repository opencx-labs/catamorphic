# 0357 — A tool's wait counts from the call, and a turn's record says why it ended

- **Status:** Proposed
- **Date:** 2026-11-29
- **Amends:** 0198, 0246, 0264, 0351

## Context

Two failures in how a turn runs, both found in use.

On a server whose agents run in sandboxes on worker machines, an agent whose
client gives a tool call up after 60 seconds still lost `wait_for_subsessions`
calls. ADR 0351 ends a wait 15 seconds early, counted from when the server
*read* the call. The runner's output is pulled through the worker and the
answer is pushed back through it, and both trips came out of that margin.

On the desktop, a subsession's turn ended while processes on the machine were
being stopped. It was recorded as interrupted with no reason, exactly as a
person's stop is. Nothing told its parent and nothing continued it. Its
harness had been interrupted too, so its own transcript said its user stopped
it, and its next turn answered "I've paused the work as you asked".

## Decision

**A wait's limit counts from when the agent made the call.** The runner times
every frame (`at`) and every call (`calledAt`) on a clock of its own that only
moves forward (protocol 4). Two machines' clocks are not compared: the host
keeps, per attempt, the smallest difference between a frame's reading and its
writing, which is the clocks' offset plus the fastest hand-over seen, and a
call read later than that was made that long ago. The reserve for the answer's
trip back stays a quarter of the limit, 15 seconds at most, and grows to half
again the slowest of the last eight acknowledged answers plus the runner's own
lead, never past half the limit. Each call of a read has its own limit and
is answered on its own, never behind another (ADR 0367).

**The runner answers a waiting tool itself.** It sits beside the agent and is
handed the client's limit (`AttemptStart.toolTimeoutMs`). For a tool declared
a wait (`ExtraTool.waits` with `readOnly`: it reads, waits, and keeps no place
between calls) it answers a tenth of the limit before it, five seconds at
most, saying to call again, and drops the host's late answer. A tool with
effects, or one that reads "since the last call", is never answered there.
This is what makes a wait independent of the path: a constant delay cannot be
told from a clock offset, so the host's estimate alone could not.

**A turn's record says why it ended.** `Turn.ending` and `Attempt.ending`:
`stopped` (by whom, and through their agent, a message sent to run at once, or
closing the chat), `host_stopped`, `process_ended` (exit code or signal) or
`machine_lost`. It is in the log, the API, the detail of
`session.turn-changed` and the transcript the session tools read. Only `stopped` is somebody's stop, written when it is asked and read
under the session's lock when the turn settles. A harness that ends its turn
as interrupted is `host_stopped` only when Work, stopping, told it to;
otherwise something outside Work ended it, recorded as `process_ended`.

**A turn nobody stopped is recovered as a lost machine's is** (ADRs 0198,
0246). It continues by itself where the agent's `recovery` is `continue`, with
a prompt saying what cut it short and that nobody asked it to stop; otherwise
it settles with the reason and the next turn's input begins with a note saying
so. When Work stopped before its harness had begun it, the same turn runs
again. A harness whose process ended before it began settles the turn as it
said (one that cannot start still fails it), a failure the harness named (a
lost sign-in, a provider's limit) stays that failure. The chain of
continuations is bounded by cause. A continuation whose own process ends is
not continued again: a harness that dies twice in a row is more likely broken
than unlucky. A turn Work's stopping cut short is continued while fewer than
three continuations (`MAX_HOST_STOP_CONTINUATIONS`) stand between it and the
last turn that carried an input: two restarts during one long task are
ordinary (ADR 0246), and a turn that ends Work itself (an agent restarting the
app it works on) would otherwise run again at every start. The stop after
that settles with the reason and the next turn hears it. A lost machine's
chain is unchanged (ADR 0348). A subsession tells its parent at once, and its
delegation stays running.

**A harness is told whether anyone asked** (`interrupt({ cause })`). When
nobody did, Claude Code's CLI is aborted, Codex is closed and an ACP agent is
sent SIGTERM: none receives the interrupt it would keep in its transcript as
its user's.

Considered: wall clocks with a clamped skew (a sandbox resumed from a stop can
be far behind, and every wait would then end at once); a round trip to measure
the offset (more protocol for what the runner's own answer already covers);
`readOnly` alone as the declaration (the desktop's output reader is read-only
and keeps a place); a notice item per ending (the chat would say it twice).

## Consequences

Breaking: runner protocol 4, `AttemptControl.interrupt` takes a cause,
`AttemptHost` gains `now`, `TurnEngineHost.hostTool` takes `calledAt`,
`toolAnswerMs` takes an object, `CONTINUATION_PROMPT` became
`continuationPrompt`, `INTERRUPTED_TURN_MESSAGE` is gone, and turns and
attempts gain `ending` (migration 099). A call in the first frames a holder
reads is still timed from its reading.

Quitting Work is not a recorded stop. A person who quits while an agent works
gets that turn continued when Work reopens; stopping the turn first is how
they stop it.
