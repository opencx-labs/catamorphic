import type { DB } from "@catamorphic/db";
import {
  advertiseCheckout,
  CommitNotPublishedError,
  nativeGit,
  openCheckoutSource,
  type ProjectManager,
  serveCheckout,
} from "@catamorphic/git";
import { getTracer, withSpan } from "@catamorphic/otel";
import type { Span } from "@opentelemetry/api";
import { type Kysely, sql } from "kysely";
import { hashBearer, randomBearer } from "./connections-service.js";
import {
  type GitGatewayResponse,
  grantFromAuthorization,
  gunzip,
} from "./git-gateway.js";

const tracer = getTracer("@catamorphic/core");
const encoder = new TextEncoder();

/*
 * A workspace's base over Git (ADR 0353). Work serves the commit a
 * workspace stands on from a repository made for the request that reads
 * the session's ref, which reaches it (ADR 0374), at
 * `<gateway>/checkout/<id>`, to whoever presents the checkout's token:
 * the sandbox that is being given its base, for as long as that takes.
 * The remote holds that commit and its tree and nothing else, so the
 * token grants exactly what its holder is being handed, and it is revoked
 * when the checkout ends.
 *
 * A checkout may also name the project itself at a commit of its
 * published `main` (ADR 0366): a cache fill's sandbox belongs to no
 * session. It is served the same way, from a repository made for the
 * request that borrows the project's origin and checks out no files.
 */

/** How long a checkout may be fetched unless its issuer says otherwise. */
const DEFAULT_TTL_SECONDS = 15 * 60;
/** The longest any checkout stays fetchable. */
export const MAX_CHECKOUT_TTL_SECONDS = 4 * 60 * 60;

/** One checkout as its issuer holds it. */
export interface IssuedCheckout {
  id: string;
  /** Presented as a bearer; never stored. */
  token: string;
}

/** One smart HTTP request for a checkout. */
export interface CheckoutRequest {
  /** The checkout the path names. */
  id: string;
  operation: "advertise" | "upload-pack";
  /** The `Authorization` header as sent. */
  authorization: string | undefined;
  headers: Readonly<Record<string, string | undefined>>;
  body?: AsyncIterable<Uint8Array>;
  /**
   * Aborted when the request ends, answered or not: what was made to serve
   * it is removed then, even when its answer was never read.
   */
  signal?: AbortSignal;
}

class CheckoutRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CheckoutRefusal";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An id no checkout has: a malformed one is looked up as this. */
const NO_CHECKOUT = "00000000-0000-0000-0000-000000000000";

/** What a fetch without a live checkout's token is told, through Git. */
const ENDED =
  "This checkout has ended. Work serves a workspace's base only while its checkout command runs: what a filtered or sparse checkout left out has to be fetched by that command (`checkout.command` of the Environment in .work/project.json).";

/** What a project's checkout of a commit outside its `main` is told. */
const NOT_PUBLISHED =
  "This checkout names a commit that is not in the history of the project's published main, and a project's checkout serves nothing else.";

export class WorkspaceCheckoutsService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly deps: { projectManager: ProjectManager },
  ) {}

  /**
   * Let one commit be fetched: of a session's workspace, or, without a
   * session, of the project's published `main` (ADR 0366). Which commits a
   * checkout may serve is decided when it is served, from the origin as it
   * is then: one that `main`, or the session's ref, does not reach is
   * refused.
   */
  async issue(args: {
    tenantId: string;
    projectId: string;
    /** The session whose workspace holds the commit (ADR 0322). */
    sessionId?: string;
    commit: string;
    ttlSeconds?: number;
  }): Promise<IssuedCheckout> {
    const token = randomBearer();
    const ttl = Math.min(
      Math.max(1, args.ttlSeconds ?? DEFAULT_TTL_SECONDS),
      MAX_CHECKOUT_TTL_SECONDS,
    );
    // What ended a while ago is of no use to anyone.
    await this.db
      .deleteFrom("workspace_checkouts")
      .where("expires_at", "<", sql<Date>`now() - interval '1 day'`)
      .execute();
    const row = await this.db
      .insertInto("workspace_checkouts")
      .values({
        tenant_id: args.tenantId,
        project_id: args.projectId,
        session_id: args.sessionId ?? null,
        commit_sha: args.commit,
        token_hash: hashBearer(token),
        expires_at: sql<Date>`now() + make_interval(secs => ${ttl})`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { id: row.id, token };
  }

  /** End a checkout: its token stops working at once. Safe to repeat. */
  async revoke(args: { id: string }): Promise<void> {
    await this.db
      .updateTable("workspace_checkouts")
      .set({ revoked_at: sql<Date>`now()` })
      .where("id", "=", args.id)
      .where("revoked_at", "is", null)
      .execute();
  }

  /**
   * The repository a session's checkout is served from (ADR 0374): one
   * made for the request that reads the session's ref, and the commit must
   * be in what that ref reaches. Whatever its issuer named, a session's
   * checkout serves its own workspace and nothing else its origin holds.
   */
  private async sessionSource(input: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    commit: string;
  }): Promise<{ repoPath: string; dispose(): Promise<void> }> {
    const repo = await this.deps.projectManager.openSessionRepository(input);
    const held =
      repo.checkpoint !== null &&
      /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(input.commit) &&
      (await nativeGit(repo.repoPath, [
        "merge-base",
        "--is-ancestor",
        input.commit,
        repo.checkpoint,
      ]).then(
        () => true,
        () => false,
      ));
    if (held) return repo;
    await repo.dispose();
    throw new CheckoutRefusal(403, NOT_IN_SESSION);
  }

  /** Answer one smart HTTP request, or say why not. */
  async handle(request: CheckoutRequest): Promise<GitGatewayResponse> {
    try {
      return await withSpan(
        {
          tracer,
          name: "gateway.checkout",
          attributes: { "catamorphic.git.operation": request.operation },
        },
        (span) => this.serve({ request, span }),
      );
    } catch (error) {
      return refusal(error);
    }
  }

  private async serve(input: {
    request: CheckoutRequest;
    span: Span;
  }): Promise<GitGatewayResponse> {
    const { request } = input;
    const token = grantFromAuthorization(request.authorization);
    const checkout = await this.db
      .selectFrom("workspace_checkouts")
      .select(["tenant_id", "project_id", "session_id", "commit_sha"])
      .where("id", "=", UUID.test(request.id) ? request.id : NO_CHECKOUT)
      .where("token_hash", "=", hashBearer(token ?? ""))
      .where("revoked_at", "is", null)
      .where("expires_at", ">", sql<Date>`now()`)
      .executeTakeFirst();
    // 403, never 401: nobody signs in to a checkout, and Git shows the
    // person a 403's text where a 401 only asks them for a username.
    if (!token || !checkout) throw new CheckoutRefusal(403, ENDED);
    input.span.setAttributes({
      "catamorphic.tenant.id": checkout.tenant_id,
      "catamorphic.project.id": checkout.project_id,
      // A session's workspace, or the project's own published main (ADR 0366).
      "catamorphic.checkout.source": checkout.session_id
        ? "session"
        : "project",
    });
    if (request.operation === "upload-pack" && !request.body)
      throw new CheckoutRefusal(400, "A request body is required");
    // A repository that reads the session's ref (ADR 0374), or for a
    // project's checkout one that only borrows its origin: nothing is
    // checked out to serve a commit.
    const repo = checkout.session_id
      ? await this.sessionSource({
          tenantId: checkout.tenant_id,
          projectId: checkout.project_id,
          sessionId: checkout.session_id,
          commit: checkout.commit_sha,
        })
      : await this.deps.projectManager
          .openPublishedCommit({
            tenantId: checkout.tenant_id,
            projectId: checkout.project_id,
            commit: checkout.commit_sha,
          })
          .catch((error: unknown) => {
            // Whatever its issuer named, a project's checkout serves its
            // published main and nothing else its origin holds.
            if (error instanceof CommitNotPublishedError)
              throw new CheckoutRefusal(403, NOT_PUBLISHED);
            throw error;
          });
    const source = await openCheckoutSource({
      repoPath: repo.repoPath,
      commit: checkout.commit_sha,
    }).catch(async (error: unknown) => {
      await repo.dispose();
      throw error;
    });
    // Once, whichever comes first: the answer read to its end, or the
    // request ending without it (a body never read never runs its own
    // `finally`).
    let released: Promise<void> | undefined;
    const release = () => {
      released ??= (async () => {
        await source.dispose().catch(() => {});
        await repo.dispose().catch(() => {});
      })();
      return released;
    };
    if (request.signal?.aborted) void release();
    else
      request.signal?.addEventListener("abort", () => void release(), {
        once: true,
      });
    const body = request.body;
    const answer =
      request.operation === "advertise" || !body
        ? advertiseCheckout({ directory: source.directory })
        : serveCheckout({
            directory: source.directory,
            commit: source.commit,
            request: /gzip/i.test(request.headers["content-encoding"] ?? "")
              ? gunzip(body)
              : body,
          });
    return {
      status: 200,
      headers: {
        "content-type":
          request.operation === "advertise"
            ? "application/x-git-upload-pack-advertisement"
            : "application/x-git-upload-pack-result",
        "cache-control": "no-cache",
      },
      // The source lives exactly as long as its answer is being read.
      body: (async function* () {
        try {
          yield* answer;
        } finally {
          await release();
        }
      })(),
    };
  }
}

/**
 * What a session's checkout of a commit its chat does not stand on is
 * told: the session's checkout serves its base, which its ref reaches.
 */
const NOT_IN_SESSION =
  "This checkout names a commit that this chat's workspace does not hold, and a chat's checkout serves nothing else.";

function refusal(error: unknown): GitGatewayResponse {
  const status = error instanceof CheckoutRefusal ? error.status : 502;
  if (!(error instanceof CheckoutRefusal))
    console.warn("[catamorphic] A checkout request failed", {
      errorType: error instanceof Error ? error.name : "Error",
    });
  return {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-cache",
    },
    body: encoder.encode(
      `${error instanceof CheckoutRefusal ? error.message : "Work could not serve this checkout"}\n`,
    ),
  };
}

/** The smart HTTP operation a checkout path names, and the checkout. */
export function checkoutTarget(input: {
  method: "GET" | "POST";
  /** The path below `<gateway>/checkout/`. */
  path: string;
  service: string | undefined;
}): { id: string; operation: CheckoutRequest["operation"] } | null {
  const path = input.path.replace(/^\/+|\/+$/g, "");
  const [id, ...rest] = path.split("/");
  const tail = rest.join("/");
  if (!id) return null;
  if (
    input.method === "GET" &&
    tail === "info/refs" &&
    input.service === "git-upload-pack"
  )
    return { id, operation: "advertise" };
  if (input.method === "POST" && tail === "git-upload-pack")
    return { id, operation: "upload-pack" };
  return null;
}
