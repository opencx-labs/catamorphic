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

Threads differ only in where their state lives. Claude Code and Codex
threads are portable (ADR 0198): their state is stored with Work and
restored wherever the next attempt runs, so a replaced sandbox never loses
them. An ACP agent's session lives only with the agent, so a new sandbox or
machine, or a pruned store, can have lost it, and only the agent can say so.

## Decision

**An attempt that resumes a thread whose state lives only with its agent
carries what a new thread is told** (`ThreadBinding.newThread.input`): the
turn's input after a full handoff of the conversation, built the way a
fresh thread's is. Portable threads carry nothing extra.

**A harness that finds the thread gone reports `thread.lost` and goes on in
the same attempt** with a new native thread told that input. Core marks the
lost thread `unavailable` (ADR 0245), records a new provider thread in its
place (the attempt's and the turn's), the `thread_lost` notice with the
harness's reason, and the `context_handoff` the new thread was told. The
new thread's `thread` event binds to it, so the next turn resumes it with no
handoff. One attempt, no failure, no retry.

**Only once per attempt.** A new thread lost again, or a `thread.lost` from
a harness given no `newThread`, marks the thread unavailable and the attempt
ends as it does; the next turn binds a thread of its own, handed the
conversation. ADR 0245's second attempt (`rebindLostThread`) is removed.

**The ACP adapter's judgement of "gone" is unchanged** (ADR 0245): a
refused reopen, an internal error for a session the agent no longer lists,
or a load that replays nothing of an unlisted session (Hermes). A session
the agent still lists, a crash, a sign-in or a passing error fails the turn
and leaves the session for the next one.

Considered: Work deciding beforehand that the thread cannot exist (it was
made in a sandbox or on a machine since replaced). That guesses: a sandbox
that was only restarted, or a host agent's store, may still hold the
session, and abandoning a live one costs its native context and a full
handoff; and it misses stores lost for other reasons. Once a refused reopen
costs nothing but the refusal, knowing beforehand saves one quick request.
Also considered: the adapter building the handoff itself, which cannot
reach the conversation (ADR 0245); a lazy host call for it, which adds a
protocol request for a rare path.

## Consequences

A replaced sandbox or machine costs an ACP chat one refused request, not a
failed attempt and a restart. Every resumed ACP turn builds a second, full
handoff it usually does not send (a read of the chat's items, up to
`HANDOFF_BUDGET_CHARS`); portable threads pay nothing. The turn may record
two handoffs: the delta for the lost thread, never sent, and the full one
the new thread was told. The runner protocol gains one optional field,
additive, so its version stays. Any harness can follow this model; today
only `@catamorphic/acp` reports a lost thread.
