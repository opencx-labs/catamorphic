# 0368 — A suspension is a typed answer, checked again

- **Status:** Accepted (amends 0325, 0330, 0355, 0356)
- **Date:** 2026-12-03

## Context

On a clustered server a schedule-triggered project automation was suspended at
its first firing after a restart with an empty data folder, and stayed
suspended for 76 minutes until someone turned it back on by hand. Nothing
failed and nothing was logged.

Three things combined. A reader of an object-store origin that waited behind
another reader's refill of the cold cache was told "Object not found". The
walk that decides whether a commit may be read took every failed read for
"not reachable", so the published program read as empty, the manifest as
absent, and the default Environment policy stood in for it. And revalidation,
which runs before every firing and run start, mapped every error but capacity,
an offline machine and an invalid policy to `environment_denied` and wrote
`suspended`, a status nothing but a person ever left.

## Decision

**"Not found" means it is not there.** `readObject` throws a typed
`ObjectNotFoundError`; the reachability walk, tree lookups, the cache's own
files, a working-tree file and a local ref each treat only "not there" as
absence and throw any other failed read. A commit a ref names is readable
without reading it. A reader reads the origin cache again after a refill,
whoever did the installing.

**Only a typed answer suspends, and only the check gives it.** The check
suspends on an answer that says the automation may not or cannot run as
consented to, and throws everything else, so the firing fails and is tried
again:

| Answer | Reason |
| --- | --- |
| `EnvironmentAccessDeniedError` | `environment_denied`: the owner's roles do not grant it. |
| `EnvironmentNotFoundError` | `environment_not_found`: the published manifest does not declare it. |
| `EnvironmentPolicyInvalidError` | `environment_policy_invalid` |
| `EnvironmentIncompatibleError` | `environment_incompatible`, for the reasons it gave: a manifest fact, or no machine open to the work can fit it. |
| `AccessDeniedError` (workflow) | `workflow_denied` |
| Connection permission denied; unavailable, not found, sign-in required | `connection_permission_denied`; `connection_unavailable` |

Capacity, an offline machine (ADR 0325) and `NoCompatibleEnvironmentError`,
which folds those in, never suspend. Nothing else suspends either: a
connection that fails at use is checked, not suspended by its caller, so a
suspension is always a state the next check answers the same way. A provider
that refuses the saved authorization leaves the connection expired, which the
check denies until someone signs in.

**`suspended` is the last answer, not a latch.** Whatever would start a
suspended enablement checks it again, and a pass makes it active: a fire, a
schedule occurrence (schedules keep their clock), an arriving event or webhook
request, and a publish, which is what usually fixes a manifest. `disabled` is a
person's and is never checked; there is no manual suspend.

**Events wait; nothing accepted is lost.** Deliveries are made for active
enablements only. An event that arrives for a suspended one checks it once
(`suspension_checked_sequence` remembers which arrivals have) and, denied,
waits with no delivery and no attempt spent. On resume everything held is
delivered, oldest first. A delivery that existed when its check denied is
removed, so its event waits too. A webhook for a suspended automation is
accepted and held.

**A gating event is never delivered to a listener its emitter did not wait
for.** An emitter's listing (ADR 0355) checks suspended project listeners
first; one still denied is not waited for, and the dispatcher settles the
event for it with no run. `session.request-opened` lists inside the turn's
transaction and so does not check. A listener that something else resumes
between a listing and the dispatcher's pass still gets the event unwaited, as
one enabled in that gap always could: an event does not record who waits.

**Every transition is said.** A warning in the server's log, the enablement
event with Work as actor, and a notification of its own to the owning member
or the automation managers. The project's own automations are also a project
event, `project.automation-suspended` or `project.automation-resumed`, that a
workflow binds to alert. The same answer again says nothing.

A recurring schedule's occurrence that meets the denial is skipped, and an
older unstarted occurrence gives way to a newer one, so none pile up.

Considered: a periodic sweep of suspended enablements (a loop and a clock for
what firings and publishes already pace); checking at the moment an event is
appended (it runs inside the appender's transaction).

## Consequences

A suspended automation's webhook answers success and its request is delivered
on resume, where it answered not found. A waited event that arrived while a
project automation was suspended is no longer delivered when it resumes.
Hosts pass `events`, `notifications` and `automationManagers` to
`WorkflowEnablementsService`; `revalidate` loses `allowSuspended`, and
`suspendForConnection` is `recheckConnection`. Migration 112 adds the cursor.
A suspension's cause in words is kept on its events, not on the enablement.
