---
name: github-polling
title: GitHub polling
description: How this project gets GitHub events without a public webhook URL: a schedule workflow polls the repository and records pull request and comment events of the project's GitHub trigger kinds. Use when adapting, debugging, or explaining the poller, its cursor, or missing or late GitHub events.
---

# GitHub polling

This project's Work server cannot be reached by GitHub, so GitHub's webhook
never arrives. Instead `pollGithub` (`.work/workflows/src/github-polling.ts`,
installed from the `github-polling` pack and the team's to change) reads the
repository through the project's `github` connection on a schedule and
records what changed as events of the project's own trigger kinds
(`.work/triggers/github.ts`). Workflows bound to those kinds, such as the
pull request reviews, run exactly as they would on a webhook delivery: they
never know the difference.

## What it records

| Kind | When | Event id |
| --- | --- | --- |
| `github.pull_request` `opened` | A pull request created after polling began | `pull_request:<number>:opened` |
| `github.pull_request` `synchronize` | A known open pull request's head changed (`before` and `after` set), or an older open pull request the cursor does not know changed in any way (no `before`: its current head is new) | `pull_request:<number>:synchronize:<head sha>` |
| `github.pull_request` `ready_for_review` | A known draft is no longer a draft | `pull_request:<number>:ready_for_review:<head sha>` |
| `github.pull_request` `reopened` | A known closed pull request is open again | `pull_request:<number>:reopened:<when it had closed>` |
| `github.pull_request` `closed` | A known open pull request closed or merged (`merged` says which), or one the cursor does not know that closed after polling began | `pull_request:<number>:closed:<closed_at>` |
| `github.issue_comment` `created` | A person commented on a known pull request's conversation | `issue_comment:<comment id>` |
| `github.pull_request_review_comment` `created` | A person commented on a known pull request's diff | `pull_request_review_comment:<comment id>` |

Each payload is shaped like the webhook delivery of that event:
`x-github-event` and `x-github-delivery` headers (the delivery header is the
event id) and a body with `action`, the pull request as GitHub's REST API
returns it (plus `merged`), `repository.full_name` and `sender`. The REST
list does not say who acted on a pull request, so `sender` is its author.
The host adds `origin: { type: "workflow", workflowName, runId,
enablementId }`; a trigger that must accept only signed webhook deliveries
filters on `origin: { type: "request" }`.

An id is recorded once: a retried poll, an overlapping one, or a comment
edited later records nothing new. Ids name the change from what the cursor
remembered, never the pull request's state after it, so a poll that recorded
and then lost its cursor write records nothing twice when the next poll
finds the same change: a push in between is folded into that `opened` (the
review checks out the pull request's current head). Comments by accounts
whose GitHub `type` is `Bot` (including the App itself) are skipped by
type, never by login.
Comments on plain issues are skipped too: GitHub's comment lists do not say
whether an issue is a pull request or its state, and the poller records
only what it can state.

## The cursor

The cursor is the project store document `CURSOR_PATH`
(`store/github-polling/<repository>.json`), written with `ifVersion` after
every poll, so two overlapping polls never move it backwards: the later
write fails and the next poll picks up anything it missed. The workflow
declares its folder in `documents` (`store/github-polling/`, write, ADR
0335): turned on for the project, its runs reach that folder and nothing
else of the store, so keep `CURSOR_PATH` under it. It holds:

- `baselineAt`: when polling began. The first sweep reads changes from a
  minute before it, so a runner's clock ahead of GitHub's costs at most an
  extra review, never a change. Nothing created before it becomes an
  `opened` event. **The baseline records nothing**: the first poll
  remembers the most recently updated pull requests (one page, open and
  closed) and the first page of open pull requests, and each poll after it
  reads the next page of open ones, oldest created first, `PULL_PAGE` a
  poll, until a page is short. So every open pull request is known with
  its head and draft flag, and the existing backlog never floods the
  reviews. Until then nothing else is asked of GitHub and nothing is
  recorded; once it is complete, polling goes live and reads the changes
  and comments made since `baselineAt`. A pull request the baseline reads
  that changed since polling began is not remembered as it is now: the
  first live poll finds that change, so nothing made during the baseline
  is folded into it. A pull request opened during the baseline is
  recorded as `opened`.
- `pulls.openPage`: the page of open pull requests the baseline reads
  next; null once it is complete. A cursor written before this field
  existed reads every open pull request once, from page 1, then goes on:
  after the upgrade, the poller records nothing for about a minute for
  every 20 open pull requests, and then records what changed meanwhile.
  Delete the document to take the whole baseline again.
- `pulls.known`: each remembered pull request's head, state, draft flag,
  title and when it last changed (and closed), which is how a push, a
  reopen or a close is told apart from a comment that only touched
  `updated_at`. Closed pull requests are forgotten after
  `KEEP_CLOSED_DAYS`.
- An open pull request older than `baselineAt` that the cursor does not
  know (it changed while the baseline read the pages, it moved between
  them, or it was forgotten) is recorded on its first change of any kind,
  a comment or a label as much as a push, as a `synchronize` of its
  current head without `before`: the review reads it as the whole change.
  Its id is the same a push to that head would have, so it is recorded
  once.
- `pulls.since`, `pulls.page`, `pulls.sweepTop`: pull requests are read newest
  change first, `PULL_PAGE` at a time. When a whole page is newer than
  `since`, the next poll reads the next page until it reaches what was
  seen, then starts again from the top.
- `issueComments.since`, `reviewComments.since`: comments are read oldest
  change first from GitHub's `since`, `COMMENT_PAGE` at a time. While a
  sweep is behind they stay where they are: a comment on a pull request the
  sweep has not reached was skipped, and is recorded once it has.

To start over, delete the document: the next poll begins a baseline again.

### What a poll carries

A step's carried state holds at most 256 KiB. GitHub's lists are never
carried: each arrives as the `result` of the step that reads it, which
records its events at once, so only the cursor and a page of open pull
request snapshots travel between steps, however large the pull requests'
bodies, repositories or comments are. The cursor's `pulls.known` is kept
under `KNOWN_BYTES` (192 KiB), which holds about 990 open pull requests
with 60-character titles but only about 215 with 256-character titles in a
script of 3-byte characters. Past it, the cursor shrinks before it forgets:
closed pull requests lose their titles, then open ones' titles are cut to
80 bytes (`SHORT_TITLE_BYTES`; a comment's event then carries the shortened
title). That holds about 900 open pull requests in any script, or about
1,100 closed ones. Only past that are closed pull requests forgotten,
longest closed first, then the open ones that changed least recently. A
forgotten one is recorded as one the cursor does not know (above) when it
next changes, or as `closed` when it closes. The pack's tests of a
thousand open and a thousand closed pull requests with 256-character
titles, beside a full page of list items with 60,000-character bodies and
full pages of long comments, carry at most about 197 KB live and 215 KB
while the baseline reads a page.

Everything compared comes from one source, GitHub's REST API through the
connection's `get`, so text never differs between sources.

## The interval

The schedule polls every minute (`cron: "* * * * *"`). Each live poll is
one run of three GitHub requests (pull requests, conversation comments,
review comments); a baseline poll asks only for its page of open pull
requests, and the first one also for the recent changes. A shorter
interval is not possible with cron; a longer one (`*/5 * * * *`) costs a
fifth of the runs and requests and delays
every event by up to five minutes. GitHub's rate limit for an App
installation is far above a poll a minute. Events are at most one interval
late and arrive in the order the poll finds them, not GitHub's.

## Files

- `.work/project.json`: the `github-poller` Environment, for workflows only,
  binds the `github` service connection with just `get`.
- `.work/triggers/github.ts`: the GitHub trigger library (the same file the
  `pull-request-reviews` pack and `writing-workflows` ship). Its webhook
  verifies GitHub's signature, so `github.delivery` says `recordable: true`:
  without it the host refuses every recorded event of its kinds. The webhook
  stays declared, so the same kinds also fire if the server ever receives
  GitHub's webhook; with both, filter on `origin` to avoid acting twice.
- `.work/workflows/src/github-polling.ts`: `REPOSITORY` and `CURSOR_PATH` at
  the top, `planPulls`, `planIssueComments` and `planReviewComments` (pure:
  the comparison and the events), and the workflow's steps (read the
  cursor; list open pull requests while the baseline reads them; list pull
  requests and record their changes; list and record conversation
  comments, then review comments; advance the cursor).

## Turn it on and check it

1. Check the project (the project MCP `program_check` tool) and deploy.
2. Turn `pollGithub` on for the project in the `github-poller` Environment
   with its `github` connection. Its consent lists what it declares:
   `events:write`, which recording needs, and the cursor folder
   `store/github-polling/` (write). Whoever turns it on needs
   `automations:write` and `events:write`, and a role whose `documents`
   include `{ "path": "store/github-polling/**", "access": "write" }` or a
   wider write, such as the seeded admin's
   `{ "path": "store/**", "access": "write" }`. A plain `"store/**"` entry
   only reads, and the consent is refused.
3. After the first run, the cursor document exists and no event was
   recorded. Once its `pulls.openPage` is null (one poll for every 20 open
   pull requests), polling is live. Open a pull request: within two polls
   an event `pull_request:<number>:opened` exists and the workflows bound to
   `github.pull_request` start.

A poll that fails (GitHub answering 5xx, a list too large for one
response) fails its run and retries like any boundary; the cursor only
moves when a poll succeeds. Events a failed poll already recorded are
found again by the next one, with the same ids, and not recorded twice.
