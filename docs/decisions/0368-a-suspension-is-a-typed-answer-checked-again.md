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
"not reachable", so the published program at that commit read as empty, the
project manifest as absent, and the default Environment policy stood in for
it. And revalidation, which runs before every firing and run start, mapped
every error but capacity, an offline machine and an invalid policy to
`environment_denied` and wrote `suspended`, a status nothing but a person ever
left: no firing reaches a suspended enablement, and the scheduler dropped its
schedule.

## Decision

**"Not found" means the origin does not hold it.** `readObject` throws a typed
`ObjectNotFoundError`; `isReachable` and the tree lookups that tolerated a
failure tolerate only that (or a path through a link). Any other failed read
is thrown. A reader reads the origin cache again after a refill, whoever did
the installing.

**Only a typed answer suspends.** Revalidation suspends on an answer that says
the automation may not or cannot run as consented to, and throws everything
else, so the firing fails and its dispatcher tries again:

| Answer | Reason | Why it lasts |
| --- | --- | --- |
| `EnvironmentAccessDeniedError` | `environment_denied` | The owner's roles do not grant it. |
| `EnvironmentNotFoundError` | `environment_not_found` | The published manifest does not declare it. |
| `EnvironmentPolicyInvalidError` | `environment_policy_invalid` | The published manifest is invalid. |
| `EnvironmentIncompatibleError` | `environment_incompatible` | The Environment cannot run the workflow, for the reasons it gave: a manifest fact, or that no machine open to the work can fit it. |
| `AccessDeniedError` (workflow) | `workflow_denied` | The owner may not run it. |
| Connection permission denied; unavailable, not found, sign-in required | `connection_permission_denied`; `connection_unavailable` | The connection or its attachment changed. |

Passing, never a suspension: capacity and an offline machine (ADR 0325), and
`NoCompatibleEnvironmentError`, which folds those in and cannot arise for a
named Environment. The membership, permission, capability and expiry checks
were already typed.

**`suspended` is the last answer, not a latch.** Every delivery path (fires,
project events, webhooks, schedules, which keep their clock) reaches a
suspended enablement, revalidation checks it again, and a pass makes it active.
A publish checks the project's suspended enablements too, since a publish is
what usually fixes a manifest. `disabled` is a person's and is never checked:
there is no manual suspend. A person's own re-enable is still recorded as
theirs. A recurring schedule's occurrence that meets the denial again is
skipped, so occurrences do not pile up; a one-time schedule keeps trying.

**Every suspension and resume is said.** A warning in the server's log (project,
workflow, reason, cause), the enablement event with Work as actor, a
notification to the owning member or the automation managers, and a project
event, `project.automation-suspended` or `project.automation-resumed`, that a
workflow binds to alert. The same answer again says nothing.

Considered: a periodic sweep that revalidates suspended enablements. It adds a
loop and a clock for what firings and publishes already pace.

## Consequences

Project events that arrive during a suspension now get a delivery, tried the
dispatcher's usual attempts and then recorded as failed, instead of none and a
burst on re-enable. Hosts must pass `events`, `notifications` and
`automationManagers` to `WorkflowEnablementsService`. `revalidate` loses
`allowSuspended`. A suspension's cause in words is kept on its events, not on
the enablement row.
