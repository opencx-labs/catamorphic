# 0379 — A lost thread is replaced in the same attempt

- **Status:** Accepted (amends 0198, 0241, 0245)
- **Date:** 2026-12-09

## Context

ADR 0245 runs a turn whose native thread is gone once more: the attempt
that found the thread gone fails, and a second attempt on a new thread is
handed the conversation. A benchmark of Work 0.1.0-alpha.46 (OpenCode
review chats in container sandboxes) paid for that on every machine restart
and sandbox replacement: OpenCode keeps its sessions inside the sandbox, so
the next turn's reopen was refused, the attempt failed, and the retry
started the agent, its tools and its prompt again, about 15 s later.

## Decision

**The harness asks for a new thread's input when, and only when, it finds
its thread gone.** It reports `thread.lost` (the thread is never resumed
again, ADR 0245), then makes the host call `thread.replace`
(`AttemptHost.replaceThread`). Core answers `{ text }`: the turn's input as
the attempt's start carried it, after a full handoff of the conversation.
A thread that reopens builds nothing. The handoff is built on the first ask
and kept with the attempt (`agent_turn_attempts.replacement_handoff`, first
write wins), so an ask answered again after a takeover, and the record made
later, carry exactly what was sent. Inputs steered in after the start stay
out of both: the harness took them in, or a restart carries them. Host
calls ride the runner channel, so this works in process, in sandboxes, on
remote workers and on member runners, and a takeover answers a pending call
again.

**Core answers null unless the attempt may be replaced:** its own thread
was reported gone, the turn has not begun (no `turn.started`), it was not
replaced already, and the turn was not asked to stop nor its chat closed
(ADR 0378). A stop or close that lands after the answer wins too: nothing
is recorded. The harness then ends the attempt as before, and the
next turn starts a new thread handed the conversation. A thread lost after
the turn began is never replaced, so items of two native threads never mix.

**The replacement is recorded only once the harness opened it.** The
harness reports `thread.replaced { reason }` after its new thread exists;
core then records, with ids derived from the attempt, a new provider
thread in the lost one's place (the attempt's and the turn's), the
`thread_lost` notice with the reason, and the kept `context_handoff`. A
harness that fails to open the new thread leaves no record. The new thread's `thread` event binds to it, so
the next turn resumes it.

**One model for every harness.** Any adapter may follow it; Claude Code and
Codex store their threads with Work (ADR 0198) and so never lose one to a
replaced sandbox. ADR 0245's second attempt (`rebindLostThread`) is
removed. The runner protocol becomes version 5, so a runner without the
call is refused at start rather than failing such turns.

**"Gone" means the session is absent** (amends ADR 0245's judgement in the
ACP adapter). An agent that lists its sessions is judged by its list: gone
only when it does not list the session, asked once more after 500 ms for an
error that does not name the session missing. A list that cannot tell (past
ten pages, or failing) leaves it to the error's own words. One that cannot
list is gone only when its error names the session (its id, or "session")
as missing, or it no longer has the method. Invalid params about a folder, "model not found" and other
errors fail the turn and leave the session to the next one.

Considered: building the handoff for every resumed turn and sending it in
the start frame, which costs an unbounded read of the chat's items, held
twice in memory and stored with the attempt, for a turn that almost always
reopens (this decision's first version); Work deciding beforehand that the
thread cannot exist (made in a sandbox since replaced), which guesses: a
restarted sandbox or a host agent's store may still hold it; the adapter
building the handoff itself, which cannot reach the conversation.

## Consequences

A replaced sandbox or machine costs an ACP chat one refused request and a
handoff read, not a failed attempt and a restart. The handoff is stored
once, only on that path, in a column of its own: the attempt's runner state
is rewritten from memory with every batch. A new thread's item and
attachments are the attempt's own. A host's `AttemptHost` wrapper must
forward `replaceThread` (`docs/releases/next.md`).
