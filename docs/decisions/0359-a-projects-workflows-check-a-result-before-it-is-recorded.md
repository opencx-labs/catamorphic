# 0359 — A project's workflows check a result before it is recorded

- **Status:** Proposed
- **Date:** 2026-11-29
- **Builds on:** [0355](0355-hooks-are-triggers-a-waited-event-and-setup-asks-before-it-replaces.md) (hooks are triggers, a waited event). **Amends:** 0323

## Context

Work validates a typed result against its JSON Schema and records it (ADR
0323). A project has rules a schema cannot say: a finding cites a file that is
in the diff, a vote names the commit it looked at, a verdict has two
confirming votes. A pull request reviewer learned of a bad result from
`session.result-recorded`, after it was recorded and its agent had moved on.
ADR 0352 left a check of a submitted result undecided; ADR 0355 named it as a
later use of the waited event.

## Decision

**`session.result-check` is a waited session event.** When `submit_result`'s
value passes its schema, Work asks who listens: active project automations
bound to the kind whose config (`names`, `agentId`, `sessionId`) and `where`
match, and which may change the chat. A member's own automation hears the
event and never counts. With none, nothing is recorded as waited and the
result is recorded at once, as before, for one read of the bindings. Otherwise
the event is recorded with the chat's snapshot and, in `detail`, `name`,
`value`, `sessionId`, `turnId`, `attemptId`, `agentId`, `parentSessionId`,
`input` and `commit` (what the result will be recorded with). A subsession's
result is its own event, about that subsession. No agent definition or
manifest names a workflow.

**A run refuses with an operation.** `sessions.refuseResult({ reason })`
refuses the result of the event the calling run was started by: only a
project automation's run stamped with that event (`workflow_runs.event_id`, as
`exec` with `in: "setup"`), and only while the check waits. It names no chat.
It is a workflow operation, not a session operation over MCP or REST. Several
listeners all run, and one refusal refuses.

**The call waits at most a minute**, and less when the tool's `stopWaiting`
signal fires first (ADRs 0264, 0351). No refusal and every run completed: the
result is recorded and the tool answers as before. Refused: nothing is
recorded, and the tool's answer gives each reason and says to submit again.

**It fails closed.** A run that failed, was canceled or never started, or a
wait that ended first (runs still going are canceled), records nothing, and
the tool says the check did not finish and why, as a failed setup is a failed
setup. A broken check therefore stops that result. The project fixes the
workflow or turns its automation off: with nobody listening results are
recorded unchecked, and a listener turned off mid-wait is no longer waited for.

**One row per check** (`result_checks`, migration 101), keyed by the event. A
check ends once, under the session's lock, in the transaction that records the
result; a refusal is an update only a `waiting` check takes. A call sent again
with the same turn, name, value and input joins the check under way or answers
with the item it recorded; a refused or unchecked value is checked afresh. A
check whose server stopped is ended as unchecked by the next call that finds
it 15 seconds past its deadline.

**What was not recorded leaves a trace**: a notice in the chat's log
(`result_refused`, `result_unchecked`) with the reason, the check's row, and
the event, which keeps the value. None is a `result` item, so reads, waits and
parents never count it. A mirror's pushed check event is dropped: a mirrored
result stays the pusher's word (ADR 0323).

Considered: the run's return value as the decision (a second firing model, ADR
0355); a workflow named by the agent definition (ADR 0039); a pending result
item confirmed later (results are never rewritten, and every reader would
learn a state); failing open (a rule that silently stops applying); ending at
the first refusal (the agent would correct one reason at a time).

## Consequences

A checked result costs a workflow run and holds the tool call for it, so a
check stays short. Every submission still counts toward a turn's 100. Checks
that read the panel see only recorded results. Not built: a view of refused
results beyond the chat's log, and a limit on listeners per result.
