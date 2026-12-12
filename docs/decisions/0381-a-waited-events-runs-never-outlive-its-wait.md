# 0381 — A waited event's runs never outlive its wait

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** 0355 (a waited event, and `session.workspace-setup`)

## Context

Review chats on a production server set up again while their pull requests
were pushed in quick succession (`sandbox: "kept"`, `reason: "base-moved"`).
Six runs of the project's `prepareReview` automation failed at a later step:
`catamorphic.sessions.exec` with `in: "setup"` answered "Not authorized to
perform that operation".

The setup's event had a delivery that failed three times. A waited event's
emitter gives up on such a delivery, so the setup ended failed, as ADR 0355
says. It cancelled nothing: only a timeout, an abort or a thrown error
cancelled the event's runs. The dispatcher went on retrying for minutes, and
a later try started the run, stamped with an event that was no longer the
chat's setup. Its `exec in: "setup"` was not from the current setup, so it
fell to the ordinary workspace check, and a setup's run holds no
`sessions:write`: it reaches the chat through its setup alone. The refusal
that would have named the cause came after that check. Two other ways to the
same state: a new setup replacing a record whose turn's process stopped
before it ended it, and a cancel that failed and was only logged.

## Decision

**A wait ends, and says so.** `project_events.wait_ended_at` and
`wait_end_reason` record the end of a waited event's wait. Its emitter ends it
however the wait ended, succeeded, failed, timed out or stopped:
`WaitedEventsService.end` (in place of `cancel`) records the end once, then
cancels each run of the event's project automations that has not ended. A
workspace's setup ends its event in `runSetupHook`'s `finally`; then the chat
stops naming it in `agent_sessions.setup_run` and what its runs started in
the workspace stops, even when ending the wait failed. A result check ends
its event too (ADR 0359).

Only what was waited for ends: the runs of project automations. A member's
own automation hears the event too and is never waited for (ADR 0355), so
its delivery, held while it is suspended or made late, still starts its run
(ADR 0368), and its run goes on.

**Nothing starts after it.** The dispatcher starts no project automation's
run for a delivery of an event whose wait has ended: it completes the
delivery with no run and the emitter's reason. After each pass it cancels any
project automation's run of an ended wait not yet asked to stop: one a
delivery started in the moment the wait ended, or one whose cancel failed. A
cancel that fails again is tried at its next pass, so a failed cancel is
retried, not only logged, for a day after its wait ended: the sweep reads
only those waits.

**A setup replaced is ended.** Recording a chat's setup replaces whatever
`setup_run` held, under the chat's row lock; a different event found there
is ended ("A newer setup of this workspace replaced it"), and what its runs
started in the workspace stops, a widening it held undone, before anything
of the new setup starts.

**The refusal comes first.** A run of a chat's setup event that asks for a
command `in: "setup"` after that setup ended gets `SetupEndedError`, a
`SessionExecRefusedError`, before any permission is checked. It grants
nothing.

Considered: counting an unstarted delivery as still pending (the turn would
wait minutes for an automation that cannot start); a dispatcher check of
`setup_run` (it knows events, not the chats they set up, and other waited
events have no chat); cancelling only in the emitter (a process that stops
in between, or a cancel that fails, leaves the run going).

## Consequences

A setup's runs end with their setup, whichever way it ended, and one that
starts late never runs a command in the workspace. A delivery after the wait
says why it started nothing. Deploy events are delivered by their emitter at
a revision and never by the dispatcher, so this changes nothing for them.
