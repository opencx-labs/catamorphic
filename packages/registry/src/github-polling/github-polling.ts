import {
  type BoundaryContext,
  type DocumentEntry,
  defineWorkflow,
  type RecordedEvent,
  type RecordedEventInput,
  type TriggerPayload,
  trigger,
} from "@catamorphic/workflow";

// The repository this project polls, "acme/web": replace it with yours
// (owner/name), and the cursor document's name with it. Recorded events
// carry this name in `repository.full_name`, which the review workflows'
// `where` filters match.
const REPOSITORY = "acme/web";

/**
 * The project store document that keeps the cursor between polls. It must
 * stay under the folder the workflow declares in `documents` below.
 */
const CURSOR_PATH = "store/github-polling/acme-web.json";

/** Its folder: a list's prefix is a folder, never part of a name. */
const CURSOR_FOLDER = CURSOR_PATH.slice(0, CURSOR_PATH.lastIndexOf("/"));

/**
 * Pull requests read per poll, most recently updated first (and, while the
 * baseline learns them, open ones oldest created first). GitHub's list
 * items are large (each carries both repositories), so keep a page well
 * under the connection's 1 MiB response; a full page continues on the next
 * page at the next poll.
 */
const PULL_PAGE = 20;

/** Comments read per poll, oldest change first. */
const COMMENT_PAGE = 50;

/** How long a closed pull request is remembered, to tell a reopen apart. */
const KEEP_CLOSED_DAYS = 30;

/**
 * The most the cursor's remembered pull requests take, in bytes of JSON.
 * The cursor travels in each poll's carried state, which holds at most
 * 256 KiB; past this, titles are shortened and then the fewest pull
 * requests forgotten (see `withinBudget`).
 */
const KNOWN_BYTES = 192 * 1024;

/** How far the first poll reads back before its own clock: a minute. */
const CLOCK_SKEW_MS = 60_000;

interface GithubUser {
  login: string;
  type: string;
}

/** A pull request as GitHub's REST list returns it (the fields compared). */
interface RestPull {
  number: number;
  state: "open" | "closed";
  title: string;
  body: string | null;
  html_url: string;
  draft: boolean;
  user: GithubUser;
  requested_reviewers: GithubUser[];
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  merged_at: string | null;
}

interface RestComment {
  id: number;
  body: string;
  html_url: string;
  user: GithubUser;
  created_at: string;
  updated_at: string;
}

interface RestIssueComment extends RestComment {
  issue_url: string;
}

interface RestReviewComment extends RestComment {
  pull_request_url: string;
  path: string;
  line: number | null;
}

/**
 * What the poller remembers of a pull request. Kept small: the cursor
 * travels in a poll's carried state with every pull request it knows.
 */
interface PullSnapshot {
  head: string;
  state: "open" | "closed";
  draft: boolean;
  title: string;
  updatedAt: string;
  /** When it last closed, if it did: what tells one reopening from the next. */
  closedAt?: string | null;
}

/** An open pull request the baseline read, with what it remembers of it. */
interface OpenPull {
  number: number;
  createdAt: string;
  snapshot: PullSnapshot;
}

/** What the poller remembers of a pull request as GitHub lists it. */
function snapshotOf({ pull }: { pull: RestPull }): PullSnapshot {
  return {
    head: pull.head.sha,
    state: pull.state,
    draft: pull.draft,
    title: pull.title,
    updatedAt: pull.updated_at,
    ...(pull.closed_at === null ? {} : { closedAt: pull.closed_at }),
  };
}

/** A pull request's page on GitHub, from its number. */
const pullUrl = (number: string) =>
  `https://github.com/${REPOSITORY}/pull/${number}`;

/** The cursor document. */
export interface PollCursor {
  repository: string;
  /** When polling began: nothing from before it becomes an event. */
  baselineAt: string;
  pulls: {
    /** Pull requests updated at or after this were not all seen yet. */
    since: string;
    /** The list page the next poll reads, while a sweep is behind. */
    page: number;
    /** The newest change seen when the sweep began. */
    sweepTop: string;
    /**
     * The page of open pull requests the baseline reads next, oldest
     * created first; null once every open pull request is known. Until then
     * nothing is compared and nothing recorded: polling is not live yet.
     */
    openPage: number | null;
    known: Record<string, PullSnapshot>;
  };
  issueComments: { since: string };
  reviewComments: { since: string };
}

type GithubEvent =
  | RecordedEventInput<"github.pull_request">
  | RecordedEventInput<"github.issue_comment">
  | RecordedEventInput<"github.pull_request_review_comment">;

/**
 * A list from the connection's `get` (`{ status, body, truncated? }`), or
 * why it is not one: the boundary fails and retries.
 */
function listOf<Item>(response: unknown, what: string): Item[] {
  const { status, body, truncated } = (response ?? {}) as {
    status?: number;
    body?: unknown;
    truncated?: boolean;
  };
  if (status !== 200)
    throw new Error(`GitHub answered ${status} listing ${what}`);
  if (truncated)
    throw new Error(
      `GitHub's list of ${what} exceeded one response; lower the page size`,
    );
  if (!Array.isArray(body))
    throw new Error(`GitHub did not return a list of ${what}`);
  return body as Item[];
}

/** The latest of ISO timestamps, which sort as text. */
const latest = (times: readonly string[], fallback: string) =>
  [fallback, ...times].sort().at(-1) ?? fallback;

/** The number at the end of an issue or pull request API URL. */
const numberOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

/** The payload a webhook delivery of `event` would have stored. */
function delivery<Body extends object>(event: string, id: string, body: Body) {
  return {
    name: "github",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": id,
    },
    query: {},
    contentType: "application/json",
    body,
  };
}

/** Bytes of a value as JSON, as carried state is measured. */
const bytesOf = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

/** Bytes of a title kept once the cursor is over its budget. */
const SHORT_TITLE_BYTES = 80;

/** A title cut to at most `bytes` of UTF-8, never inside a character. */
function cutTitle({ title, bytes }: { title: string; bytes: number }): string {
  const characters: string[] = [];
  let used = 0;
  for (const character of title) {
    used += bytesOf(character) - 2;
    if (used > bytes) break;
    characters.push(character);
  }
  return characters.join("");
}

/** Each remembered pull request, changed by `shrink`. */
const shrunk = (args: {
  known: Record<string, PullSnapshot>;
  shrink: (pull: PullSnapshot) => PullSnapshot;
}): Record<string, PullSnapshot> =>
  Object.fromEntries(
    Object.entries(args.known).map(([number, pull]) => [
      number,
      args.shrink(pull),
    ]),
  );

/**
 * The remembered pull requests, within `KNOWN_BYTES`. Past it, they are
 * shrunk before any is forgotten: closed ones lose their titles, then open
 * ones' titles are cut to `SHORT_TITLE_BYTES`, so a comment's event may
 * carry a shortened title. Only then are closed pull requests forgotten,
 * longest closed first, then open ones that changed least recently. A
 * forgotten one that changes is recorded as one the cursor does not know.
 */
function withinBudget({
  known,
}: {
  known: Record<string, PullSnapshot>;
}): Record<string, PullSnapshot> {
  if (bytesOf(known) <= KNOWN_BYTES) return known;
  const untitled = shrunk({
    known,
    shrink: (pull) => (pull.state === "closed" ? { ...pull, title: "" } : pull),
  });
  if (bytesOf(untitled) <= KNOWN_BYTES) return untitled;
  const short = shrunk({
    known: untitled,
    shrink: (pull) => ({
      ...pull,
      title: cutTitle({ title: pull.title, bytes: SHORT_TITLE_BYTES }),
    }),
  });
  return forgotten({ known: short });
}

/**
 * The remembered pull requests with the fewest forgotten to fit
 * `KNOWN_BYTES`: closed ones first, longest closed first, then open ones
 * that changed least recently.
 */
function forgotten({
  known,
}: {
  known: Record<string, PullSnapshot>;
}): Record<string, PullSnapshot> {
  const total = bytesOf(known);
  if (total <= KNOWN_BYTES) return known;
  const since = (pull: PullSnapshot) => pull.closedAt ?? pull.updatedAt;
  const forgetting = Object.entries(known).sort(
    ([, left], [, right]) =>
      Number(left.state === "open") - Number(right.state === "open") ||
      since(left).localeCompare(since(right)),
  );
  const kept = { ...known };
  let over = total - KNOWN_BYTES;
  for (const [number, pull] of forgetting) {
    if (over <= 0) break;
    delete kept[number];
    // The entry, its key and the comma between entries.
    over -= bytesOf(number) + bytesOf(pull) + 2;
  }
  return kept;
}

/**
 * Remember the open pull requests a baseline page read. Only one created
 * before polling began and unchanged since the cursor's `since` is
 * remembered as it is now, and one the cursor knows keeps what it knew. One
 * changed since is left unknown: the first live sweep finds that change and
 * records it as a pull request the baseline missed, never folding it into
 * the baseline.
 */
function learnOpen(args: {
  known: Record<string, PullSnapshot>;
  open: readonly OpenPull[];
  baselineAt: string;
  since: string;
}): Record<string, PullSnapshot> {
  const known = { ...args.known };
  for (const pull of args.open)
    if (
      pull.createdAt < args.baselineAt &&
      pull.snapshot.updatedAt < args.since &&
      !known[String(pull.number)]
    )
      known[String(pull.number)] = pull.snapshot;
  return withinBudget({ known });
}

/** The page of open pull requests to read after this one, if any. */
const nextOpenPage = ({
  open,
  page,
}: {
  open: readonly OpenPull[];
  page: number;
}) => (open.length === PULL_PAGE ? page + 1 : null);

/** Whether a cursor has learned every open pull request. */
const isLive = (cursor: PollCursor | null) =>
  cursor !== null && cursor.pulls.openPage === null;

/**
 * The pull request events a poll found and the cursor after them. Pure:
 * everything it compares comes from GitHub's REST API.
 *
 * Polling starts with a baseline that records nothing: the first poll
 * remembers the most recently changed pull requests and the first page of
 * open ones, and each poll after it reads the next page of open pull
 * requests (`open`) until every one is known. Only then does polling go
 * live, comparing each change with what was remembered, so the first
 * change to a pull request older than polling is found like any other.
 */
export function planPulls(args: {
  cursor: PollCursor | null;
  startedAt: string;
  /** The page of pull requests by recent change, while live or first. */
  pulls: RestPull[];
  /** A page of open pull requests, while the baseline reads them. */
  open: OpenPull[];
}): { events: GithubEvent[]; next: PollCursor } {
  if (!args.cursor) {
    // A minute early, so a runner's clock ahead of GitHub's costs a change
    // made just then a review of its own, never the change.
    const since = new Date(
      Date.parse(args.startedAt) - CLOCK_SKEW_MS,
    ).toISOString();
    return {
      events: [],
      next: {
        repository: REPOSITORY,
        baselineAt: args.startedAt,
        pulls: {
          since,
          page: 1,
          sweepTop: since,
          openPage: nextOpenPage({ open: args.open, page: 1 }),
          known: learnOpen({
            known: Object.fromEntries(
              args.pulls.map((pull) => [
                String(pull.number),
                snapshotOf({ pull }),
              ]),
            ),
            open: args.open,
            baselineAt: args.startedAt,
            since,
          }),
        },
        issueComments: { since: args.startedAt },
        reviewComments: { since: args.startedAt },
      },
    };
  }
  const cursor = args.cursor;
  if (cursor.pulls.openPage !== null) {
    // The baseline goes on: nothing is compared until it is complete, and
    // the changes and comments since it began are read once it is.
    return {
      events: [],
      next: {
        ...cursor,
        pulls: {
          ...cursor.pulls,
          openPage: nextOpenPage({
            open: args.open,
            page: cursor.pulls.openPage,
          }),
          known: learnOpen({
            known: cursor.pulls.known,
            open: args.open,
            baselineAt: cursor.baselineAt,
            since: cursor.pulls.since,
          }),
        },
      },
    };
  }
  const newest = latest(
    args.pulls.map((pull) => pull.updated_at),
    cursor.pulls.since,
  );
  const known = { ...cursor.pulls.known };
  const events: GithubEvent[] = [];
  const repository = { full_name: REPOSITORY };

  // Pull requests, oldest change first: compare each with what was seen.
  const changed = args.pulls
    .filter((pull) => pull.updated_at >= cursor.pulls.since)
    .reverse();
  for (const pull of changed) {
    const before = known[String(pull.number)];
    // Ids name the change from what was remembered, never what changed
    // since: a poll that recorded and then lost its cursor write finds the
    // same change again, with the same id, however the pull request moved on.
    const recordPull = (
      action: string,
      key: string | null,
      extra: { before?: string; after?: string } = {},
    ) => {
      const eventId = `pull_request:${pull.number}:${action}${key === null ? "" : `:${key}`}`;
      events.push({
        kind: "github.pull_request",
        id: eventId,
        occurredAt: pull.updated_at,
        payload: delivery("pull_request", eventId, {
          action,
          number: pull.number,
          ...extra,
          pull_request: { ...pull, merged: pull.merged_at !== null },
          repository,
          // The REST list does not say who acted; the author stands in.
          sender: pull.user,
        }),
      });
    };
    const isNew = pull.created_at >= cursor.baselineAt;
    if (pull.state === "closed") {
      // Closed while known open, or closed since polling began though the
      // cursor does not know it (forgotten, or missed by the baseline), so
      // its chat is closed. Once per close.
      const closedAt = pull.closed_at ?? pull.updated_at;
      if (
        before?.state === "open" ||
        (!before && (isNew || closedAt >= cursor.baselineAt))
      )
        recordPull("closed", closedAt);
    } else if (!before) {
      // Opened since polling began: a pull request opens once. An older one
      // the cursor does not know (it changed before the baseline read it,
      // moved between the pages it read, or was forgotten) has its current
      // head as new, whatever changed.
      if (isNew) recordPull("opened", null);
      else recordPull("synchronize", pull.head.sha);
    } else if (before.state === "closed") {
      // Once per close it reopens from.
      recordPull("reopened", before.closedAt ?? before.updatedAt);
    } else {
      if (before.draft && !pull.draft)
        recordPull("ready_for_review", pull.head.sha);
      if (before.head !== pull.head.sha)
        recordPull("synchronize", pull.head.sha, {
          before: before.head,
          after: pull.head.sha,
        });
    }
    known[String(pull.number)] = snapshotOf({ pull });
  }

  // A full page of changes may hide more on the next page: keep sweeping
  // older pages until one reaches what was already seen.
  const full =
    args.pulls.length === PULL_PAGE &&
    args.pulls.every((pull) => pull.updated_at >= cursor.pulls.since);
  const sweepTop = cursor.pulls.page === 1 ? newest : cursor.pulls.sweepTop;
  const pulls = full
    ? { since: cursor.pulls.since, page: cursor.pulls.page + 1, sweepTop }
    : { since: sweepTop, page: 1, sweepTop };

  // Forget pull requests closed long ago.
  const forgetBefore = new Date(
    Date.parse(args.startedAt) - KEEP_CLOSED_DAYS * 86_400_000,
  ).toISOString();
  for (const [number, pull] of Object.entries(known))
    if (pull.state === "closed" && pull.updatedAt < forgetBefore)
      delete known[number];

  return {
    events,
    next: {
      ...cursor,
      pulls: { ...pulls, openPage: null, known: withinBudget({ known }) },
    },
  };
}

/** Comments created since polling began, by people. */
const human = (cursor: PollCursor) => (comment: RestComment) =>
  comment.user.type !== "Bot" && comment.created_at >= cursor.baselineAt;

/**
 * Where a comment list reads from next. While a pull request sweep is
 * behind (its next page is not the first), a comment may be on a pull
 * request it has not reached yet, which was skipped: the same comments are
 * read again until the sweep ends (the ones recorded are not recorded twice).
 */
const commentsSince = (args: {
  cursor: PollCursor;
  since: string;
  comments: readonly RestComment[];
}) =>
  args.cursor.pulls.page !== 1
    ? args.since
    : latest(
        args.comments.map((comment) => comment.updated_at),
        args.since,
      );

/**
 * The conversation comment events on known pull requests and the cursor
 * after them. A comment is recorded only on a pull request the poller
 * knows: GitHub's comment lists do not say whether an issue is a pull
 * request, or its state.
 */
export function planIssueComments(args: {
  cursor: PollCursor;
  comments: RestIssueComment[];
}): { events: GithubEvent[]; next: PollCursor } {
  const { cursor } = args;
  const events: GithubEvent[] = [];
  for (const comment of args.comments.filter(human(cursor))) {
    const number = numberOf(comment.issue_url);
    const pull = cursor.pulls.known[number];
    if (!pull) continue;
    const eventId = `issue_comment:${comment.id}`;
    events.push({
      kind: "github.issue_comment",
      id: eventId,
      occurredAt: comment.created_at,
      payload: delivery("issue_comment", eventId, {
        action: "created",
        issue: {
          number: Number(number),
          title: pull.title,
          state: pull.state,
          html_url: pullUrl(number),
          pull_request: {
            url: `https://api.github.com/repos/${REPOSITORY}/pulls/${number}`,
          },
        },
        comment: {
          id: comment.id,
          body: comment.body,
          html_url: comment.html_url,
          user: comment.user,
        },
        repository: { full_name: REPOSITORY },
        sender: comment.user,
      }),
    });
  }
  return {
    events,
    next: {
      ...cursor,
      issueComments: {
        since: commentsSince({
          cursor,
          since: cursor.issueComments.since,
          comments: args.comments,
        }),
      },
    },
  };
}

/** The review comment events on known pull requests and the cursor after them. */
export function planReviewComments(args: {
  cursor: PollCursor;
  comments: RestReviewComment[];
}): { events: GithubEvent[]; next: PollCursor } {
  const { cursor } = args;
  const events: GithubEvent[] = [];
  for (const comment of args.comments.filter(human(cursor))) {
    const number = numberOf(comment.pull_request_url);
    const pull = cursor.pulls.known[number];
    if (!pull) continue;
    const eventId = `pull_request_review_comment:${comment.id}`;
    events.push({
      kind: "github.pull_request_review_comment",
      id: eventId,
      occurredAt: comment.created_at,
      payload: delivery("pull_request_review_comment", eventId, {
        action: "created",
        pull_request: {
          number: Number(number),
          title: pull.title,
          state: pull.state,
          html_url: pullUrl(number),
        },
        comment: {
          id: comment.id,
          body: comment.body,
          html_url: comment.html_url,
          path: comment.path,
          line: comment.line,
          user: comment.user,
        },
        repository: { full_name: REPOSITORY },
        sender: comment.user,
      }),
    });
  }
  return {
    events,
    next: {
      ...cursor,
      reviewComments: {
        since: commentsSince({
          cursor,
          since: cursor.reviewComments.since,
          comments: args.comments,
        }),
      },
    },
  };
}

/** A plain object, as JSON gives one. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A remembered pull request, or undefined when the entry is not one. */
function snapshotFrom({ value }: { value: unknown }): PullSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const { head, state, draft, title, updatedAt, closedAt } = value;
  if (
    typeof head !== "string" ||
    (state !== "open" && state !== "closed") ||
    typeof draft !== "boolean" ||
    typeof title !== "string" ||
    typeof updatedAt !== "string"
  )
    return undefined;
  return {
    head,
    state,
    draft,
    title,
    updatedAt,
    ...(typeof closedAt === "string" ? { closedAt } : {}),
  };
}

/** A `{ since }` position of the cursor, or why it is not one. */
function sinceFrom({ value, what }: { value: unknown; what: string }): {
  since: string;
} {
  if (isRecord(value) && typeof value.since === "string")
    return { since: value.since };
  throw new Error(
    `The cursor document has no ${what}: delete it, and the next poll begins a baseline again`,
  );
}

/**
 * The cursor document's text as a cursor, or why it is not one. One written
 * before the baseline read open pull requests (no `pulls.openPage`) reads
 * them first, from the first page; one larger than `KNOWN_BYTES` forgets
 * as `withinBudget` says.
 */
function cursorOf({ text }: { text: string }): PollCursor {
  const value: unknown = JSON.parse(text);
  const pulls = isRecord(value) ? value.pulls : undefined;
  if (
    !isRecord(value) ||
    typeof value.repository !== "string" ||
    typeof value.baselineAt !== "string" ||
    !isRecord(pulls) ||
    typeof pulls.page !== "number" ||
    typeof pulls.sweepTop !== "string" ||
    !isRecord(pulls.known)
  )
    throw new Error(
      "The cursor document is not a cursor: delete it, and the next poll begins a baseline again",
    );
  const known: Record<string, PullSnapshot> = {};
  for (const [number, entry] of Object.entries(pulls.known)) {
    const snapshot = snapshotFrom({ value: entry });
    if (snapshot) known[number] = snapshot;
  }
  return {
    repository: value.repository,
    baselineAt: value.baselineAt,
    pulls: {
      ...sinceFrom({ value: pulls, what: "pulls.since" }),
      page: pulls.page,
      sweepTop: pulls.sweepTop,
      openPage:
        pulls.openPage === undefined
          ? 1
          : typeof pulls.openPage === "number"
            ? pulls.openPage
            : null,
      known: withinBudget({ known }),
    },
    issueComments: sinceFrom({
      value: value.issueComments,
      what: "issueComments.since",
    }),
    reviewComments: sinceFrom({
      value: value.reviewComments,
      what: "reviewComments.since",
    }),
  };
}

interface Poll {
  cursor: PollCursor | null;
  /** The cursor document's version; 0 before the first poll. */
  version: number;
  startedAt: string;
}

/**
 * What each step carries after the pull requests are compared: the cursor
 * so far and how many events were recorded. GitHub's lists are never
 * carried: each arrives as the `result` of the step that reads it, so the
 * carried state stays within its 256 KiB however large they are.
 */
interface Carried {
  next: PollCursor;
  version: number;
  /** The poll began with every open pull request known: it reads comments. */
  live: boolean;
  recorded: number;
}

/** Events recorded by the step before, added to what was carried. */
const counted = (args: {
  result: { events: { created: boolean }[] };
  state: Carried;
}): Carried => ({
  ...args.state,
  recorded:
    args.state.recorded +
    args.result.events.filter((event) => event.created).length,
});

/** What a step that asks GitHub nothing this poll hands on: an empty list. */
const NOTHING_LISTED: { status: number; body: unknown[] } = {
  status: 200,
  body: [],
};

/** What a step that records nothing hands on. */
const NOTHING_RECORDED: { events: RecordedEvent[] } = { events: [] };

/** @displayname Poll GitHub */
export const pollGithub = defineWorkflow(({ defineBoundary }) => ({
  permissions: ["events:write"],
  // The cursor's folder: the only store paths its runs reach (ADR 0335).
  documents: [{ path: "store/github-polling/", access: "write" }],
  // Every minute. Each poll is a run: shorter intervals cost runs and
  // GitHub requests; longer ones delay reviews by up to the interval.
  triggers: [trigger("schedule", { cron: "* * * * *", timezone: "UTC" })],
  connections: [
    { alias: "github", principal: "service", capabilities: ["get"] },
  ],
  steps: [
    /** @displayname Find the cursor */
    defineBoundary({
      run: ({ documents }: BoundaryContext<TriggerPayload<"schedule">>) =>
        documents.list({ prefix: CURSOR_FOLDER, source: "store" }),
    }),
    /** @displayname Read the cursor */
    defineBoundary({
      run: ({ input, documents }: BoundaryContext<DocumentEntry[]>) =>
        input.some((entry) => entry.path === CURSOR_PATH)
          ? documents.read({ path: CURSOR_PATH })
          : { version: 0 },
    }),
    /** @displayname List open pull requests */
    defineBoundary({
      run: ({
        input,
        connections,
      }: BoundaryContext<{ version?: number; text?: string }>) => {
        const poll: Poll = {
          cursor: input.text ? cursorOf({ text: input.text }) : null,
          version: input.version ?? 0,
          startedAt: new Date().toISOString(),
        };
        // Only while the baseline reads them, a page a poll.
        if (isLive(poll.cursor)) return { result: NOTHING_LISTED, state: poll };
        return connections.github.get(
          {
            path: `/repos/${REPOSITORY}/pulls`,
            query: {
              state: "open",
              sort: "created",
              direction: "asc",
              per_page: String(PULL_PAGE),
              page: String(poll.cursor?.pulls.openPage ?? 1),
            },
          },
          { state: poll },
        );
      },
    }),
    /** @displayname List pull requests */
    defineBoundary({
      run: ({
        input,
        connections,
      }: BoundaryContext<{ result: unknown; state: Poll }>) => {
        const poll = input.state;
        // Carried as snapshots: GitHub's list items are large.
        const open = listOf<RestPull>(input.result, "open pull requests").map(
          (pull): OpenPull => ({
            number: pull.number,
            createdAt: pull.created_at,
            snapshot: snapshotOf({ pull }),
          }),
        );
        // While the baseline reads open pull requests, changes wait for it.
        if (poll.cursor !== null && !isLive(poll.cursor))
          return { result: NOTHING_LISTED, state: { poll, open } };
        return connections.github.get(
          {
            path: `/repos/${REPOSITORY}/pulls`,
            query: {
              state: "all",
              sort: "updated",
              direction: "desc",
              per_page: String(PULL_PAGE),
              page: String(poll.cursor?.pulls.page ?? 1),
            },
          },
          { state: { poll, open } },
        );
      },
    }),
    /** @displayname Record pull request changes */
    defineBoundary({
      run: ({
        input,
        host,
      }: BoundaryContext<{
        result: unknown;
        state: { poll: Poll; open: OpenPull[] };
      }>) => {
        const { poll, open } = input.state;
        const { events, next } = planPulls({
          cursor: poll.cursor,
          startedAt: poll.startedAt,
          pulls: listOf<RestPull>(input.result, "pull requests"),
          open,
        });
        const state: Carried = {
          next,
          version: poll.version,
          live: isLive(poll.cursor),
          recorded: 0,
        };
        return events.length > 0
          ? host["catamorphic.events"].record({ events }, { state })
          : { result: NOTHING_RECORDED, state };
      },
    }),
    /** @displayname List conversation comments */
    defineBoundary({
      run: ({
        input,
        connections,
      }: BoundaryContext<{
        result: { events: { created: boolean }[] };
        state: Carried;
      }>) => {
        const state = counted(input);
        if (!state.live) return { result: NOTHING_LISTED, state };
        return connections.github.get(
          {
            path: `/repos/${REPOSITORY}/issues/comments`,
            query: {
              since: state.next.issueComments.since,
              sort: "updated",
              direction: "asc",
              per_page: String(COMMENT_PAGE),
            },
          },
          { state },
        );
      },
    }),
    /** @displayname Record conversation comments */
    defineBoundary({
      run: ({
        input,
        host,
      }: BoundaryContext<{ result: unknown; state: Carried }>) => {
        const { events, next } = planIssueComments({
          cursor: input.state.next,
          comments: listOf<RestIssueComment>(input.result, "comments"),
        });
        const state: Carried = { ...input.state, next };
        return events.length > 0
          ? host["catamorphic.events"].record({ events }, { state })
          : { result: NOTHING_RECORDED, state };
      },
    }),
    /** @displayname List review comments */
    defineBoundary({
      run: ({
        input,
        connections,
      }: BoundaryContext<{
        result: { events: { created: boolean }[] };
        state: Carried;
      }>) => {
        const state = counted(input);
        if (!state.live) return { result: NOTHING_LISTED, state };
        return connections.github.get(
          {
            path: `/repos/${REPOSITORY}/pulls/comments`,
            query: {
              since: state.next.reviewComments.since,
              sort: "updated",
              direction: "asc",
              per_page: String(COMMENT_PAGE),
            },
          },
          { state },
        );
      },
    }),
    /** @displayname Record review comments */
    defineBoundary({
      run: ({
        input,
        host,
      }: BoundaryContext<{ result: unknown; state: Carried }>) => {
        const { events, next } = planReviewComments({
          cursor: input.state.next,
          comments: listOf<RestReviewComment>(input.result, "review comments"),
        });
        const state: Carried = { ...input.state, next };
        return events.length > 0
          ? host["catamorphic.events"].record({ events }, { state })
          : { result: NOTHING_RECORDED, state };
      },
    }),
    /** @displayname Advance the cursor */
    defineBoundary({
      run: ({
        input,
        documents,
      }: BoundaryContext<{
        result: { events: { created: boolean }[] };
        state: Carried;
      }>) => {
        const state = counted(input);
        // A poll that overlapped another fails here instead of moving the
        // cursor back; the next poll records anything it missed.
        return documents.write(
          {
            path: CURSOR_PATH,
            text: JSON.stringify(state.next),
            contentType: "application/json",
            ifVersion: state.version,
          },
          { state: { recorded: state.recorded } },
        );
      },
    }),
    /** @displayname Report the poll */
    defineBoundary({
      run: ({
        input,
      }: BoundaryContext<{
        result: DocumentEntry;
        state: { recorded: number };
      }>) => ({
        recorded: input.state.recorded,
        cursorVersion: input.result.version ?? 0,
      }),
    }),
  ],
}));
