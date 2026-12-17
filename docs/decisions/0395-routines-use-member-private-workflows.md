# 0395 Routines use member-private workflows

- **Status:** Accepted
- **Date:** 2026-12-17
- **Builds on:** [0307](0307-typed-private-work-customizations.md)

## Context

Members need to start a temporary check, change its schedule and stop it from
either a panel or a Slack thread. Publishing a project workflow for each
request would give personal work a shared lifetime. A second scheduler would
have to reconcile cancellations, retries and run history with Work.

## Decision

The [optional controller](../../packages/work-server/src/routines/controls.ts)
creates a private TypeScript workflow for the member. Its generated source
contains only a generated name, a validated schedule and a call to the host's
`work.routines` capability. Work owns the source revision, activation,
expiry, runs and cancellation. The host supplies the authenticated member
and the read-only checks that member may run.

Keep settings, memory, skill proposals and command receipts in the member's
existing private state. Members can edit that state elsewhere, so the
[journal](../../packages/work-server/src/routines/journal.ts) signs the tenant,
project, member, document version and contents, including each workflow's
commit. The signature detects copied or replayed records. It grants no access.
At dispatch and before returning a result, verify the live membership, check
permission, run, source and schedule. Only an explicit decision on the current
revision can promote a proposed skill. Text never grants a new capability.

## Consequences

The panel and Slack adapter share one command path. A host can add a check
once and let members schedule it without a project deployment. The host
must retain the signing key across restarts and replicas, verify each
sender and handle cancellation inside its check.

For free-form requests the host supplies an isolated structured inference
call. A turn proposes a single typed operation. Its caller, event key,
thread, expiry calculation and record revision come from the host and
controller. Human approval of a skill is never a model operation.

A channel watch binds an immutable source, destination and topic to the
signed record. Channel mentions receive private replies. Only the verified
member can confirm a proposed route. Verify access before activation, when checking the source,
and before delivering each link. A separate tool-free call may identify
matching messages. It cannot choose the destination or perform an action.
