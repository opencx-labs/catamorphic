# 0380 — Guards can review connection discovery

- **Status:** Accepted (amends 0162, 0175)
- **Date:** 2026-12-12

## Context

Listing tools can contact a server with the same credential used to run a tool.
Git advertises refs before a fetch. A host that withdraws permission to use a
connection needs to stop both requests, including tool lookups Work makes to
check whether an action is read-only.

## Decision

Let a connection guard opt into discovery with `reviewDiscovery`. The broker
marks these checks with `discovery: true` and reports `tools/list`, `git:read`
or `git:write`. It uses the same actor, grant and provider filters as for an
action. Only an explicit allow permits discovery. An unattended lookup cannot
pause for approval. The audit records the decision before credentials are used.

Changing every existing guard would send new operations to hosts that only
know their providers' action names. A separate policy on HTTP routes would
miss internal tool lookups.

## Consequences

Existing guards keep their behavior. Opted-in hosts pay for a check on each
lookup. Local capability lists that never call a provider need no credential.
The host decides which identity service, if any, to consult.
