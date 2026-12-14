# 0377 — A connection call says why its upstream failed

- **Status:** Accepted (refines 0162, 0175)
- **Date:** 2026-12-09

## Context

The broker turned every provider failure into `Connection action failed`
(ADR 0162), so a credential a provider's error might repeat never reached a
caller or the audit. That also hid every legitimate reason. On Work
0.1.0-alpha.46, a GitHub App's report comments on pull requests failed with
nothing more than `Connection call github.update_issue_comment failed:
Connection action failed`, and the server recorded nothing. GitHub's reply
was a 403 saying `Resource not accessible by integration`, with
`x-accepted-github-permissions: issues=write; pull_requests=write`. The team
had to reproduce it by hand to learn that the token lacked `pull_requests`.

## Decision

**Core defines `ConnectionUpstreamError`** next to
`ConnectionAuthorizationExpiredError`, with the stable code
`connection_upstream_failed`, a `reason` (its message) and an optional
numeric `status`. Throwing it is the provider's promise that the reason is
safe to show: the upstream status and the system's own message, never a
credential, a request body, or a header beyond the one that explains the
failure. The broker does not take that on trust: it turns control
characters into spaces, caps the reason at 1,000 characters, and keeps the
failure opaque if the reason repeats 16 characters of any secret in the
credential the call used. Otherwise it passes the error to the caller and
records `{ reason, status }` under `upstream` in the connection audit's
metadata. Every other failure stays opaque. Denied, refused, expired and unavailable calls behave as
before. The connection MCP endpoint returns the reason as a tool error, as it
does refusals.

**The GitHub provider maps GitHub's failures to it.** `GithubApiError` keeps
GitHub's `x-accepted-github-permissions` value, and the provider's reason
reads `GitHub answered 403: Resource not accessible by integration (accepted
permissions: issues=write; pull_requests=write)`. A token GitHub will not
mint names the permissions asked for. GitHub's message is capped, and what
explains it is added whole after it.

**A conversation's permission is read from what the call addresses.** GitHub
serves a pull request's conversation under `/issues/` and asks the
`pull_requests` permission there; `issues` reaches only issues. Actions on a
comment id read the comment with the installation's read-only token. Its web
address says which conversation it is on (`/pull/7#issuecomment-31` or
`/issues/8#issuecomment-33`); only when it does not is the conversation read.
They then mint `pull_requests` or `issues` write accordingly.
`complete_check_runs` with a pull request also asks `pull_requests: read` for
the pull request's commits. A typed action's App token always names its
permissions: the grant's type has no App variant without them, since an App
token naming none carries everything the installation holds.

**Resolving a review thread also writes contents.** GitHub's GraphQL
`resolveReviewThread` answers FORBIDDEN to an installation token with
`pull_requests: write` alone, or with `contents: read` or `issues: write`
added, even for the App that opened the thread; it accepts
`{ pull_requests: write, contents: write }` (the App's own tokens showed
this on alpha.47). `resolve_review_thread` reads threads and posts replies
with `pull_requests: write`, and mints that wider token for the mutation
alone. Contents write reaches the repository's files, so the token is
minted for the mutation alone, for the one repository, before anything is
written, and never handed to an agent or a sandbox. The installation token
cache keeps it for up to its hour only under that exact repository and
permission set, which no other connection action asks for; the code host's
merge, also on the control plane, asks the same set and may share it. A
reply can post and the resolve then fail (a 5xx, a timeout, a FORBIDDEN);
a retry completes it, since it skips threads already resolved and a reply
already last. The other GraphQL operations (the `ReviewThreads`,
`ThreadComments` and `ReviewThread` queries) need `pull_requests` alone.

**A permission an owner grants takes effect without a restart.** The
provider caches an installation's details, whose permissions shape its
read-only tokens. When GitHub refuses such a read (403), or will not mint
its token (422), the provider reads the installation again. If its
permissions changed, the read runs once more with them. Only reads retry,
since they may safely run twice.

**A pull request's checks say what could not be read.** A pull request
status read with an App's token asked only `pull_requests: read`. It then read
check runs (which need `checks`) and commit statuses (which need `statuses`),
and the refusal was swallowed, so checks vanished as if there were none. Each
kind is now read with a token asking only its own permission. A kind GitHub
refuses, or mints no token for because the installation lacks it, is named in
the status's `checks.unread`. Checks that passed only as far as they were
read are `unknown`, never `success`; the chip draws them as unknown.

Considered: reusing `ConnectionActionRefusedError`. It means the provider
declined the request as asked and tells the caller how to narrow it (ADR
0163); an upstream answer is neither. Considered: minting a token with both
`issues` and `pull_requests` write, narrowed to what the installation grants.
It costs no read, but grants more than the call needs. Considered: a short
lifetime for the cached installation. It still fails every call until the
lifetime ends, and costs reads when nothing changed.

## Consequences

Workflows, agents and the audit see why an upstream call failed, and a
missing App permission names itself. Every provider that adopts the error
must keep its reason free of secrets; providers that throw anything else
stay opaque. Editing or deleting a conversation comment costs one read
before the write (two when GitHub's address does not say where the comment
is). A refused read also costs a read of the installation. An App's pull
request status mints up to three tokens,
which the installation token cache then reuses. A token GitHub refuses
to mint is not cached, so an installation without `statuses` is asked again
on each status read.
