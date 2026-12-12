type Fetch = (input: unknown, init?: RequestInit) => Promise<Response>;

/** The App installation the stand-in serves: `octo`'s, id 77, slug `work`. */
export const STAND_IN_INSTALLATION_ID = 77;

/** What the production App holds. */
export const PRODUCTION_PERMISSIONS: Readonly<Record<string, string>> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  checks: "write",
  statuses: "read",
  metadata: "read",
};

/**
 * Wrap a fake GitHub in GitHub's permission rules for installation tokens,
 * as the App's own tokens showed them. It answers the installation with
 * `installation` as its permissions, and mints only what those grant (422
 * otherwise, as GitHub does). Each token minted then reaches only:
 *
 * - a conversation under `/issues/` (the issue, its comments, a comment by
 *   id) with pull_requests on a pull request and issues on an issue;
 * - `/pulls/...` with pull_requests;
 * - check runs and suites with checks;
 * - commit statuses with statuses;
 * - GraphQL review thread queries with pull_requests, and the
 *   `resolveReviewThread` mutation with pull_requests and contents write,
 *   as GitHub enforces it (pull_requests alone is FORBIDDEN).
 *
 * A REST refusal is GitHub's 403 with `x-accepted-github-permissions`; a
 * GraphQL one is a 200 whose `errors` say FORBIDDEN, with no data. A token
 * minted for some repositories finds any other one missing (404), and so
 * does every token a conversation comment `commentOn` does not place.
 * Paths the rules do not name pass to the wrapped fake, as do tokens it did
 * not mint (a member's own) for the paths they may reach.
 */
export function enforceGithubPermissions(args: {
  fetch: Fetch;
  installation: Readonly<Record<string, string>>;
  /** Pull request numbers; every other conversation is an issue. */
  pulls?: ReadonlySet<number>;
  /** The conversation each conversation comment is on, by comment id. */
  commentOn?: ReadonlyMap<number, number>;
}): Fetch {
  const pulls = args.pulls ?? new Set<number>();
  const commentOn = args.commentOn ?? new Map<number, number>();
  const granted = new Map<
    string,
    { permissions: Record<string, string>; repositories?: string[] }
  >();
  const notFound = () =>
    Response.json({ message: "Not Found" }, { status: 404 });
  const installed = () =>
    Response.json({
      id: STAND_IN_INSTALLATION_ID,
      account: { login: "octo", id: 1, type: "Organization" },
      repository_selection: "all",
      permissions: args.installation,
      events: [],
      app_slug: "work",
      suspended_at: null,
    });
  return async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/api\/v3(?=\/)/, "");
    if (
      method === "GET" &&
      (path === "/orgs/octo/installation" ||
        path === `/app/installations/${STAND_IN_INSTALLATION_ID}`)
    )
      return installed();
    if (
      method === "POST" &&
      path === `/app/installations/${STAND_IN_INSTALLATION_ID}/access_tokens`
    ) {
      const requested: {
        permissions?: Record<string, string>;
        repositories?: string[];
      } = JSON.parse(String(init?.body ?? "{}"));
      const asked = requested.permissions ?? { ...args.installation };
      if (
        Object.entries(asked).some(
          ([name, level]) => rank(args.installation[name]) < rank(level),
        )
      )
        return Response.json(
          {
            message:
              "The permissions requested are not granted to this installation.",
          },
          { status: 422 },
        );
      const response = await args.fetch(input, init);
      const minted: { token: string } = JSON.parse(
        await response.clone().text(),
      );
      granted.set(minted.token, {
        permissions: asked,
        ...(requested.repositories
          ? { repositories: requested.repositories }
          : {}),
      });
      return response;
    }
    const token = new Headers(init?.headers)
      .get("authorization")
      ?.replace(/^Bearer /, "");
    const grant = token ? granted.get(token) : undefined;
    if (method === "POST" && path.replace(/^\/api/, "") === "/graphql") {
      const query: unknown = JSON.parse(String(init?.body ?? "{}")).query;
      const required = graphqlNeeds(typeof query === "string" ? query : "");
      if (
        grant &&
        Object.entries(required).some(
          ([name, level]) => rank(grant.permissions[name]) < rank(level),
        )
      )
        return Response.json({
          data: null,
          errors: [
            {
              type: "FORBIDDEN",
              message: "Resource not accessible by integration",
            },
          ],
        });
      return args.fetch(input, init);
    }
    const repository = /^\/repos\/[^/]+\/([^/]+)/.exec(path)?.[1];
    if (
      grant?.repositories &&
      repository !== undefined &&
      !grant.repositories.includes(repository)
    )
      return notFound();
    const need = needs({ method, path, pulls, commentOn });
    if (need === "unknown") return notFound();
    if (
      grant &&
      need &&
      rank(grant.permissions[need.permission]) < rank(need.level)
    )
      return Response.json(
        {
          message: "Resource not accessible by integration",
          documentation_url: "https://docs.github.com/rest",
        },
        {
          status: 403,
          headers: { "x-accepted-github-permissions": need.accepted },
        },
      );
    return args.fetch(input, init);
  };
}

/**
 * What a GraphQL operation needs: the `resolveReviewThread` mutation asks
 * contents write besides pull_requests (the App's own tokens showed it);
 * the review thread queries ask pull_requests alone.
 */
function graphqlNeeds(query: string): Record<string, string> {
  const operation = /^\s*(query|mutation)\s+(\w+)/.exec(query);
  if (operation?.[1] === "mutation")
    return operation[2] === "ResolveReviewThread"
      ? { pull_requests: "write", contents: "write" }
      : { pull_requests: "write" };
  return { pull_requests: "read" };
}

function rank(level: string | undefined): number {
  return level === "write" || level === "admin" ? 2 : level === "read" ? 1 : 0;
}

/**
 * What one request needs; `unknown` for a comment no conversation holds,
 * undefined when the rules leave it open.
 */
function needs(args: {
  method: string;
  path: string;
  pulls: ReadonlySet<number>;
  commentOn: ReadonlyMap<number, number>;
}):
  | { permission: string; level: string; accepted: string }
  | "unknown"
  | undefined {
  const rest = /^\/repos\/[^/]+\/[^/]+\/(.+)$/.exec(args.path)?.[1];
  if (!rest) return undefined;
  const level = args.method === "GET" ? "read" : "write";
  const only = (permission: string) => ({
    permission,
    level,
    accepted: `${permission}=${level}`,
  });
  const conversation = (number: number) => ({
    permission: args.pulls.has(number) ? "pull_requests" : "issues",
    level,
    accepted: `issues=${level}; pull_requests=${level}`,
  });
  const comment = /^issues\/comments\/(\d+)$/.exec(rest);
  if (comment) {
    const number = args.commentOn.get(Number(comment[1]));
    return number === undefined ? "unknown" : conversation(number);
  }
  const issue = /^issues\/(\d+)(?:\/comments)?$/.exec(rest);
  if (issue) return conversation(Number(issue[1]));
  if (/^pulls(?:\/|$)/.test(rest)) return only("pull_requests");
  if (
    /^(?:check-runs|check-suites|commits\/\w+\/check-(?:runs|suites))/.test(
      rest,
    )
  )
    return only("checks");
  if (/^(?:statuses\/\w+|commits\/\w+\/status(?:es)?)$/.test(rest))
    return only("statuses");
  return undefined;
}
