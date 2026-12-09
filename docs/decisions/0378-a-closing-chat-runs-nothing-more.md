# 0378 — A closing chat runs nothing more

- **Status:** Accepted
- **Date:** 2026-12-09
- **Amends:** 0173 (close), 0193 (close waits on Postgres)

## Context

A project workflow closed its weekly audit chat after the chat's turn. Two
of the chat's subsessions finished after that turn: their results queued a
second turn, which a worker claimed and began preparing on a fresh machine.
The close asked it to stop and waited 30 seconds for it; preparation does
not notice a stop, so the wait ran out. Until then the chat was still
`active`, because close marked it closed only after the wait: a subsession
that settled meanwhile (close itself interrupts them) steered its result
into the stopping turn. The turn reached its model grant, which is never
issued to a turn asked to stop, and failed with "this chat has no model
connection". Settling, it carried the unread result into a third turn of
its own, `queued` on a closed chat. Nothing cancels it and no worker runs a
closed chat, so it waited forever.

## Decision

**Closing begins closed.** Close marks the chat and its subsessions
`closed` in the same transaction that cancels their queued turns and asks
running ones to stop, under their row locks. Every admission check that
reads the chat's status refuses from that commit on. Close then waits for
running turns as before, and what the chat holds outside its row is given
back once none runs (ADR 0193).

**A closed chat's log queues no turn.** The session log is the only writer
of turns. Under the session lock it already applies turn changes to the
turns as they stand (`currentTurns`); it now applies them to the chat as it
stands too: in a closed chat, a turn change that would leave a turn
`queued` or `held` is written `cancelled` ("Chat closed"), exactly as close
cancels a queued turn, its input kept. This covers every writer at once: a
steered message carried into a turn of its own, a continuation, a rerun or
retry, a mailbox import that raced the close, and any future one.

**What reaches a closed chat.** A message (a person's, an agent's, a
workflow's `deliver` by session id) is refused with `session_closed`, as
before; a delivery by key starts a new chat, as before. A task
notification, Work's report about a task the chat started (a subsession's
result), is kept on the closed chat as a record with no turn, steer or
attention, so the subsession's delegation settles instead of retrying
forever and the result stays readable. A person's `retry` of a closed
chat's turn is refused.

**A turn asked to stop ends stopped.** A turn whose preparation fails after
its stop was requested settles `interrupted`, its ending the stop that was
asked for, not the failure of what the stop withdrew.

Considered: a separate `closing` status (a new state for every reader of
status, where `closed` with resources still held already exists since ADR
0193); refusing turns with an error at the log (a turn whose settlement
carries a steered message over would fail to settle); checks at each
caller (the bug was a caller nobody had thought of).

## Consequences

Nothing a close stops can start or leave work in the chat, whatever settles
while its turns stop. A preparation still runs to its end after a stop
(stopping it early is separate work); it no longer ends with a misleading
error. Turns left `queued` on closed chats before this change stay as they
are.
