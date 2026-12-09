/**
 * Registration of a GitHub App (github.com → Settings → Developer settings).
 * Hosts bring their own app: catamorphic ships no client id. `clientSecret`
 * is only needed for the web authorization-code flow — device-flow-only hosts
 * (e.g. desktop apps, which cannot keep a secret) omit it.
 */
export interface GithubAppConfig {
  clientId: string;
  clientSecret?: string;
  /**
   * The app's URL slug (github.com/apps/<slug>). Needed to build the
   * installation URL where users grant repository access — OAuth
   * authorization alone identifies the user but grants no repos.
   */
  appSlug?: string;
}

/**
 * A user access token minted by a GitHub App. When the app has token
 * expiration enabled (the default), `refreshToken`/`expiresAt` are set and
 * the token must be refreshed via {@link refreshAccessToken} once stale.
 */
export interface GithubTokenSet {
  accessToken: string;
  /** Epoch ms when `accessToken` stops working; null for non-expiring. */
  expiresAt: number | null;
  refreshToken: string | null;
  /** Epoch ms when `refreshToken` itself expires; null when non-expiring. */
  refreshTokenExpiresAt: number | null;
}

export interface DeviceCodeGrant {
  deviceCode: string;
  /** Short code the user types at `verificationUri`. */
  userCode: string;
  verificationUri: string;
  /** Seconds until the device code expires. */
  expiresIn: number;
  /** Minimum seconds between poll attempts. */
  interval: number;
}

export interface GithubUser {
  login: string;
  id: number;
  avatarUrl: string;
  name: string | null;
}

export interface GithubRepo {
  id: number;
  /** e.g. `octocat/hello-world` */
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  cloneUrl: string;
  description: string | null;
  /** ISO timestamp of the last push. */
  pushedAt: string | null;
}

/**
 * Where a pull request stands, for a glance beside the chat that opened
 * it: its lifecycle, its size and what its checks say.
 */
export interface GithubPullRequestStatus {
  number: number;
  title: string;
  url: string;
  /** `owner/name`. */
  repository: string;
  author: string;
  head: string;
  base: string;
  state: "open" | "draft" | "merged" | "closed";
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Conversation and review comments together. */
  comments: number;
  /**
   * Absent when the head has no checks. `unknown` when nothing read failed
   * or is running but some kind could not be read: `unread` names it.
   */
  checks?: {
    state: "pending" | "success" | "failure" | "unknown";
    passed: number;
    failed: number;
    pending: number;
    /** Kinds of checks that could not be read, which the counts leave out. */
    unread?: GithubChecksKind[];
  };
  updatedAt: string;
}

/**
 * The kinds of checks on a commit, each read with its own permission by an
 * App: check runs with checks, commit statuses with statuses.
 */
export type GithubChecksKind = "check runs" | "commit statuses";

export interface GithubPullRequest {
  body?: string;
  headSha?: string;
  viewerLogin?: string;
  requestedReviewers?: string[];
  reviewRequestedForViewer?: boolean;
  reviewRequestsUnavailable?: boolean;

  number: number;
  title: string;
  url: string;
  author: string;
  /** Head branch name. */
  head: string;
  /** Base branch name. */
  base: string;
  draft: boolean;
  updatedAt: string;
}

export interface GithubPullRequestFile {
  path: string;
  /** added | modified | removed | renamed | … (GitHub's status values). */
  status: string;
  additions: number;
  deletions: number;
  /** Unified-diff hunk text; null for binary or oversized files. */
  patch: string | null;
  /** Set when status is "renamed". */
  previousPath?: string;
}

export type GithubReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

/**
 * An inline review comment. `line` is the line in the diff's file (on the
 * `side` given, `RIGHT` for the new version by default); `startLine` makes
 * it a multi-line comment.
 */
export interface GithubReviewComment {
  path: string;
  body: string;
  line?: number;
  side?: "LEFT" | "RIGHT";
  startLine?: number;
  startSide?: "LEFT" | "RIGHT";
}

/**
 * Who wrote a review, comment, or thread. `login` is the REST form: a GitHub
 * App's bot is `<app-slug>[bot]` with `type` `Bot`. `id` is the account's
 * database id when GitHub reports it (not for bots over GraphQL).
 */
export interface GithubActor {
  login: string;
  type: string;
  id: number | null;
}

export interface GithubReviewThreadComment {
  /** The comment's database id, for REST replies. */
  id: number;
  author: GithubActor | null;
  body: string;
  url: string;
  createdAt: string;
}

/** A pull request review thread (GraphQL `PullRequestReviewThread`). */
export interface GithubReviewThread {
  /** Node id, for `resolveReviewThread`. */
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  startLine: number | null;
  side: "LEFT" | "RIGHT" | null;
  /** Oldest first: the first comment opened the thread. */
  comments: GithubReviewThreadComment[];
}

export interface GithubPullRequestReview {
  id: number;
  /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED or PENDING. */
  state: string;
  author: GithubActor | null;
  body: string;
  commitId: string | null;
  submittedAt: string | null;
  url: string;
  /** The pull request the review belongs to. */
  number: number | null;
}

/** A pull request review comment or an issue comment, as REST reads one. */
export interface GithubComment {
  id: number;
  author: GithubActor | null;
  body: string;
  url: string;
  /** The pull request (or issue) the comment is on. */
  number: number | null;
  /** For a reply in a review thread, the comment it replies to. */
  inReplyTo?: number;
}

export interface GithubCheckRunAnnotation {
  path: string;
  startLine: number;
  endLine: number;
  level: "notice" | "warning" | "failure";
  message: string;
  title?: string;
}

/** Fields shared by creating and updating a check run. */
export interface GithubCheckRunFields {
  status?: "queued" | "in_progress" | "completed";
  conclusion?:
    | "action_required"
    | "cancelled"
    | "failure"
    | "neutral"
    | "success"
    | "skipped"
    | "timed_out";
  detailsUrl?: string;
  externalId?: string;
  /** ISO timestamps. */
  startedAt?: string;
  completedAt?: string;
  output?: {
    title: string;
    summary: string;
    text?: string;
    /** At most 50 per request (GitHub's limit). */
    annotations?: readonly GithubCheckRunAnnotation[];
  };
}

export interface GithubCheckRun {
  id: number;
  url: string | null;
  status: string;
  conclusion: string | null;
}

export interface GithubRepositoryEvent {
  id: string;
  /** GitHub's event class, for example PullRequestEvent. */
  type: string;
  actor: string | null;
  createdAt: string;
  /** Original GitHub payload. Normalization belongs to the event source. */
  payload: unknown;
}

/**
 * Server-side credentials of a GitHub App: what signs app JWTs. Distinct from
 * {@link GithubAppConfig}, which only identifies the app's OAuth client.
 */
export interface GithubAppCredentials {
  /** Numeric app ID, or the app's client ID; GitHub accepts both as issuer. */
  appId: string;
  /** PEM private key from the app's settings page (PKCS#1 or PKCS#8). */
  privateKey: string;
}

export type GithubPermissionLevel = "read" | "write" | "admin";

/** GitHub App permission names (`contents`, `pull_requests`, ...) to levels. */
export type GithubPermissions = Readonly<Record<string, GithubPermissionLevel>>;

/**
 * A short-lived installation access token (one hour). `repositories` lists
 * the full names it is limited to when the installation or the request
 * selected repositories; absent means every repository of the installation.
 */
export interface GithubInstallationToken {
  token: string;
  /** Epoch ms when the token stops working. */
  expiresAt: number;
  permissions: Record<string, string>;
  repositorySelection: "all" | "selected";
  repositories?: string[];
}

export interface GithubInstallation {
  id: number;
  /** The user or organization the app is installed on. */
  account: { login: string; id: number; type: string } | null;
  repositorySelection: "all" | "selected";
  permissions: Record<string, string>;
  events: string[];
  appSlug: string;
  suspendedAt: string | null;
}

/**
 * The app GitHub created at the end of the manifest flow. `privateKey`,
 * `clientSecret`, and `webhookSecret` are returned exactly once: store them
 * in the host's vault immediately.
 */
export interface GithubAppRegistration {
  appId: string;
  slug: string;
  name: string;
  owner: string | null;
  htmlUrl: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string | null;
  privateKey: string;
}

/** Any JSON value; structurally identical to hosts' JSON column types. */
export type GithubJson =
  | null
  | boolean
  | number
  | string
  | GithubJson[]
  | { [key: string]: GithubJson };

export class GithubAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GithubAuthError";
  }
}

/**
 * GitHub answered a request with a failure, or a request was invalid before
 * it was sent. `message` is GitHub's own `message` when it gave one.
 * `acceptedPermissions` is GitHub's `x-accepted-github-permissions` header:
 * the App permissions the endpoint accepts, such as
 * `issues=write; pull_requests=write`. `requestedPermissions` is what an
 * installation token request asked for, in the same form, when GitHub
 * refused to mint it. None of them ever holds a token.
 */
export class GithubApiError extends Error {
  readonly acceptedPermissions: string | undefined;
  readonly requestedPermissions: string | undefined;

  constructor(
    readonly status: number,
    message: string,
    options?: { acceptedPermissions?: string; requestedPermissions?: string },
  ) {
    super(message);
    this.name = "GithubApiError";
    this.acceptedPermissions = options?.acceptedPermissions;
    this.requestedPermissions = options?.requestedPermissions;
  }

  /**
   * The error a failed response stands for: its status, GitHub's `message`
   * (or `fallback`), and the permissions the endpoint accepts. Reads the body.
   */
  static async fromResponse(args: {
    response: Response;
    fallback?: string;
  }): Promise<GithubApiError> {
    const body: unknown = await args.response.json().catch(() => undefined);
    const message =
      typeof body === "object" &&
      body !== null &&
      "message" in body &&
      typeof body.message === "string" &&
      body.message.length > 0
        ? body.message
        : (args.fallback ?? `GitHub API returned ${args.response.status}`);
    const accepted = args.response.headers
      .get("x-accepted-github-permissions")
      ?.trim();
    return new GithubApiError(
      args.response.status,
      message,
      accepted ? { acceptedPermissions: accepted } : undefined,
    );
  }
}

/**
 * GraphQL answered, with errors (HTTP 200 and an `errors` list). `type` is
 * GitHub's error class, such as `NOT_FOUND` or `FORBIDDEN`.
 */
export class GithubGraphqlError extends GithubApiError {
  constructor(
    readonly errors: ReadonlyArray<{ message: string; type?: string }>,
    status = 200,
  ) {
    super(
      status,
      `GitHub GraphQL: ${errors.map((error) => error.message).join("; ") || "unknown error"}`,
    );
    this.name = "GithubGraphqlError";
  }
}

export type FetchLike = typeof fetch;
