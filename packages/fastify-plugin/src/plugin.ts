import type { CatamorphicCore, Identity, TokenScope } from "@catamorphic/core";
import {
  AccessDeniedError,
  AgentSessionClosedError,
  DeploymentBlockedError,
  EnvironmentPolicyInvalidError,
  FULL_TOKEN_SCOPE,
  hasTokenScope,
  ProjectNotFoundError,
  ServerDraftError,
  SessionArtifactConflictError,
  SessionArtifactNotFoundError,
  SessionArtifactValidationError,
  TokenScopeRequiredError,
} from "@catamorphic/core";
import {
  DraftBinaryResolutionError,
  DraftBusyError,
  DraftIgnoredPathError,
  DraftPathError,
  DraftRefNotAllowedError,
  DraftsUnsupportedError,
  DraftUnresolvedError,
  InvalidBaseError,
  InvalidRefNameError,
  NoDraftError,
  RefMovedError,
} from "@catamorphic/git";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import {
  type MountCallers,
  notServedToSetup,
  PersonRequiredError,
  personRequired,
} from "./callers.js";
import {
  attachIdentity,
  HttpIdentityError,
  type IdentityResolver,
} from "./http-identity.js";
import { apiErrorResponse } from "./request-logging.js";
import { registerAgentRoutes } from "./routes/agent.js";
import { registerAgentCapabilityRoutes } from "./routes/agent-capabilities.js";
import { registerAppRoutes } from "./routes/apps.js";
import { registerAppsMcpRoutes } from "./routes/apps-mcp.js";
import { registerClientRunnerRoutes } from "./routes/client-runners.js";
import { registerCodeHostRoutes } from "./routes/code-hosts.js";
import { registerConnectionMcpRoutes } from "./routes/connection-mcp.js";
import { registerConnectionRoutes } from "./routes/connections.js";
import { registerDocumentRoutes } from "./routes/documents.js";
import { registerEnvironmentRoutes } from "./routes/environments.js";
import { registerGitGatewayRoutes } from "./routes/git-gateway.js";
import { registerHttpGatewayRoutes } from "./routes/http-gateway.js";
import { registerMeRoutes } from "./routes/me.js";
import { registerMembershipRoutes } from "./routes/memberships.js";
import { registerModelGatewayRoutes } from "./routes/model-gateway.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerParseRoutes } from "./routes/parse.js";
import { registerPersonalEnvironmentRoutes } from "./routes/personal-environment.js";
import { registerPluginRoutes } from "./routes/plugins.js";
import { registerPrivateCustomizationRoutes } from "./routes/private-customizations.js";
import { registerProjectMcpRoutes } from "./routes/project-mcp.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerPublicationRoutes } from "./routes/publications.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerServerMcpRoutes } from "./routes/server-mcp.js";
import { registerSessionArtifactRoutes } from "./routes/session-artifacts.js";
import { registerSessionMailboxRoutes } from "./routes/session-mailboxes.js";
import { registerSessionPreviewRoutes } from "./routes/session-previews.js";
import { registerSessionTerminalRoutes } from "./routes/session-terminals.js";
import { registerTriggerRoutes } from "./routes/triggers.js";
import { registerWatcherRoutes } from "./routes/watchers.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { registerWorkflowEnablementRoutes } from "./routes/workflow-enablements.js";
import { registerWorkflowRoutes } from "./routes/workflows.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** OAuth scope required for a member to call this route. */
    tokenScope?: TokenScope;
    /**
     * Anonymous, or authenticated by the route itself (a webhook's token,
     * a gateway grant, a public publication): no identity is required.
     */
    public?: boolean;
    /**
     * Served to the host's setup identity too (ADR 0370): a step that sets
     * a project up, or shows that one worked. A route without it answers
     * 404 on a mount whose callers are `setup`.
     */
    setup?: boolean;
  }
}

export interface CatamorphicPluginOptions {
  /**
   * Wired catamorphic services (build them with `@catamorphic/server-sdk` or
   * `createCatamorphicCore`). Required for any non-trivial route; when
   * omitted, project / run / workflow endpoints respond 503.
   */
  core?: CatamorphicCore;
  /**
   * Who is calling. Runs on every request before any route; returns the root
   * identity for the host itself, a scoped identity with project permissions
   * for a member (an admin, an app user, a customer), or `null` for 401. Typically a few lines that read the host's
   * own session and its entitlement table:
   *
   * ```ts
   * identity: async (req) => {
   *   const session = await verifySession(req);
   *   if (!session) return null;
   *   const base = { tenantId: session.orgId, externalUserId: session.userId };
   *   if (session.isEmployee) return base;
   *   return { ...base, scope: await entitlementsFor(session.userId) };
   * }
   * ```
   *
   * Hosts whose auth terminates in front of the plugin pass
   * `identityFromHeaders()`.
   */
  identity: IdentityResolver;
  /**
   * Coarse host feature switches (ADR 0055). Enforced server-side by the
   * routes concerned AND advertised on `GET /me`, so a client (the desktop,
   * a member's own agent) can show what is possible instead of discovering
   * it by 403. Scope stays the mechanism for "may not"; these are the few
   * things a host decides for everyone.
   */
  features?: Partial<HostFeatures>;
  /**
   * The API base outsiders reach this plugin at (e.g.
   * `https://brain.acme.com/api`), for URLs handed to other services such
   * as webhook URLs. Defaults to the request's own origin and mount prefix.
   */
  publicApiBase?: string;
  /** Host additions to the project MCP endpoint (ADR 0166). */
  projectMcp?: ProjectMcpHost;
  /** What the MCP endpoints need from a host with replicas or OAuth. */
  mcp?: McpHost;
  /**
   * Who calls this mount (ADR 0370); `people` unless set. A host mounts the
   * plugin a second time with `setup` for its own setup authority (a
   * server's operator credential): only routes that opt in are served
   * there. See {@link MountCallers}.
   */
  callers?: MountCallers;
}

/**
 * Host settings for the MCP endpoints (ADR 0347). `stateSecret` signs the
 * state a wait hands a client with what it asks; replicas must share it,
 * and a host that sets none gets one per process. `resourceMetadataUrl`
 * is the OAuth protected-resource document a step-up challenge names.
 */
export interface McpHost {
  stateSecret?: string;
  resourceMetadataUrl?: string;
}

/**
 * What a host adds to `POST /projects/:projectId/mcp`: the name a client
 * shows, a paragraph appended to the orientation every client receives at
 * `initialize`, and tools the host owns (the Work server's shares). Host
 * tools see the caller's identity and enforce their own permissions.
 */
export interface ProjectMcpHost {
  serverInfo?: { name: string; title: string; version?: string };
  instructions?: string;
  tools?: (args: {
    identity: Identity;
    projectId: string;
  }) => ProjectMcpHostTool[];
}

export interface ProjectMcpHostTool {
  definition: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  };
  /** Returns the tool's result; a thrown error becomes a tool error. */
  call: (args: Record<string, unknown>) => Promise<unknown>;
}

/** What a host enables for all callers; defaults are the most permissive. */
export interface HostFeatures {
  /** Which publication audiences may be created: both, members only, or none. */
  publications: "public" | "members" | false;
  /** Whether members may propose program changes. */
  proposals: boolean;
  /** Whether the project MCP endpoint is served. */
  mcp: boolean;
  /** Largest store document accepted (bytes). */
  storeUploadMaxBytes: number;
}

export const DEFAULT_HOST_FEATURES: HostFeatures = {
  publications: "public",
  proposals: true,
  mcp: true,
  storeUploadMaxBytes: 64 * 1024 * 1024,
};

export interface RouteContext {
  core?: CatamorphicCore;
  features: HostFeatures;
  publicApiBase?: string;
  projectMcp?: ProjectMcpHost;
  mcp?: McpHost;
  callers: MountCallers;
}

/**
 * Mountable Fastify plugin exposing the catamorphic HTTP API. Hosts register
 * it on their own Fastify instance:
 *
 * ```ts
 * app.register(catamorphicPlugin, { core, prefix: "/api" });
 * ```
 *
 * The generated api-client (`@catamorphic/api-client`) expects the routes
 * under `/api`, so mount with that prefix unless you also change the client's
 * `baseUrl`. The plugin is fully encapsulated: it sets Zod validator /
 * serializer compilers and an error handler for its own scope only, and it
 * registers no CORS — the host owns cross-origin policy.
 *
 * Identity comes from the host's `identity` resolver — the only identity
 * mechanism; there is no header fallback unless the host opts into
 * `identityFromHeaders()` explicitly.
 */
/**
 * 403 with the scope to ask for (RFC 6750), for a grant that lacks one:
 * the same answer over REST and both MCP endpoints.
 */
export function insufficientScope(
  reply: FastifyReply,
  scope: TokenScope,
  mcp: McpHost | undefined,
): FastifyReply {
  return (
    reply
      .status(403)
      .header(
        "www-authenticate",
        `Bearer error="insufficient_scope", scope="${scope}"${
          mcp?.resourceMetadataUrl
            ? `, resource_metadata="${mcp.resourceMetadataUrl}"`
            : ""
        }`,
      )
      // A body every route's declared 403 can carry.
      .send({
        error: `This needs the ${scope} scope, which this client was not granted.`,
        code: "not_authorized",
        retryable: false,
        scope,
      })
  );
}

export const catamorphicPlugin: FastifyPluginAsync<
  CatamorphicPluginOptions
> = async (app, opts) => {
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const callers = opts.callers ?? "people";

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpIdentityError) {
      return reply.status(400).send({ error: err.message });
    }
    if (err instanceof PersonRequiredError) return personRequired(reply, err);
    if (
      err instanceof SessionArtifactNotFoundError ||
      err instanceof SessionArtifactConflictError ||
      err instanceof SessionArtifactValidationError
    ) {
      return reply.status(err.statusCode).send({ error: err.message });
    }
    // The grant lacks a scope the call needs: a step-up challenge names it.
    if (err instanceof TokenScopeRequiredError)
      return insufficientScope(reply, err.scope, opts.mcp);
    if (err instanceof AccessDeniedError) {
      return reply.status(403).send({ error: err.message });
    }
    if (err instanceof ProjectNotFoundError) {
      return reply.status(404).send({ error: "Project not found" });
    }
    // The project's committed policy is invalid: its owners fix it.
    if (err instanceof EnvironmentPolicyInvalidError) {
      return reply
        .status(422)
        .send({ error: err.message, code: "environment_policy_invalid" });
    }
    // A normal state the person resolves (record changes first), not a fault.
    if (
      err instanceof DeploymentBlockedError ||
      err instanceof ServerDraftError ||
      err instanceof DraftBusyError ||
      err instanceof DraftUnresolvedError ||
      err instanceof DraftsUnsupportedError
    ) {
      return reply.status(409).send({ error: err.message });
    }
    // A closed chat takes no more work and is not forked: a chat closed a
    // week ago no longer keeps the commit it stood on (ADR 0376).
    if (err instanceof AgentSessionClosedError)
      return reply
        .status(409)
        .send({ error: err.message, code: "session_closed" });
    // A publish that lost its race to another change of the project.
    if (err instanceof RefMovedError) {
      return reply.status(409).send({
        error:
          "The project changed on the server while publishing. Download its changes, then publish again.",
      });
    }
    // A malformed ref or base, a path the program never holds, a text
    // resolution for a binary file, or a change to a read-only view.
    if (
      err instanceof InvalidRefNameError ||
      err instanceof InvalidBaseError ||
      err instanceof DraftIgnoredPathError ||
      err instanceof DraftBinaryResolutionError ||
      err instanceof NoDraftError
    ) {
      return reply.status(400).send({ error: err.message });
    }
    // Another member's draft, or a path the draft does not hold.
    if (
      err instanceof DraftRefNotAllowedError ||
      (err instanceof DraftPathError && err.code === "ENOENT")
    ) {
      return reply.status(404).send({ error: err.message });
    }
    if (err instanceof DraftPathError) {
      return reply.status(409).send({ error: err.message });
    }
    return apiErrorResponse(err, _req, reply);
  });

  // Identity is resolved once per request, before any route runs, and
  // stashed on the request for `resolveIdentity`. A `null` is the host
  // saying "not signed in".
  app.addHook("onRequest", async (request, reply) => {
    // Public publications (ADR 0055) are the one anonymous surface: the
    // route mints its own document-scoped identity. A missing/invalid
    // session is still resolved (a signed-in member reading a public link
    // is fine) but never required.
    // The setup mount has no anonymous surface: every call there carries
    // its credential (ADR 0370).
    const config = request.routeOptions.config;
    const isPublic = callers === "people" && config.public === true;
    let identity: Awaited<ReturnType<typeof opts.identity>> = null;
    try {
      identity = await opts.identity(request);
    } catch (error) {
      if (!isPublic) throw error;
    }
    if (!identity) {
      if (isPublic) return;
      return reply.status(401).send({ error: "Unauthorized" });
    }
    // The setup identity reaches only what opts in, so a route added later
    // is closed to it until someone decides otherwise.
    if (callers === "setup" && config.setup !== true)
      return notServedToSetup(reply);
    // A client reads only what its person let it read (ADR 0347): no
    // route is a way around a grant without `work:read`.
    if (!isPublic && !hasTokenScope(identity, "work:read"))
      return insufficientScope(reply, "work:read", opts.mcp);
    const tokenScope =
      request.routeOptions.config.tokenScope ??
      (request.method === "GET" || request.method === "HEAD"
        ? "work:read"
        : FULL_TOKEN_SCOPE);
    if (!isPublic && !hasTokenScope(identity, tokenScope))
      return insufficientScope(reply, tokenScope, opts.mcp);
    const runnerId = request.headers["x-catamorphic-runner"];
    attachIdentity(
      request,
      typeof runnerId === "string" && /^[0-9a-f-]{36}$/i.test(runnerId)
        ? { ...identity, clientRunnerId: runnerId }
        : identity,
    );
  });

  // A path this API does not have answers there like any route it does
  // not serve: the hook above has already refused a call without the
  // credential.
  if (callers === "setup")
    app.setNotFoundHandler((_request, reply) => notServedToSetup(reply));

  const ctx: RouteContext = {
    core: opts.core,
    callers,
    ...(opts.projectMcp ? { projectMcp: opts.projectMcp } : {}),
    ...(opts.mcp ? { mcp: opts.mcp } : {}),
    ...(opts.publicApiBase
      ? { publicApiBase: opts.publicApiBase.replace(/\/$/, "") }
      : {}),
    // Explicit `undefined` from a host (a field computed from env) must not
    // erase the default.
    features: {
      ...DEFAULT_HOST_FEATURES,
      ...Object.fromEntries(
        Object.entries(opts.features ?? {}).filter(([, v]) => v !== undefined),
      ),
    },
  };

  registerMeRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerEnvironmentRoutes(app, ctx);
  registerPersonalEnvironmentRoutes(app, ctx);
  registerConnectionRoutes(app, ctx);
  registerConnectionMcpRoutes(app, ctx);
  registerGitGatewayRoutes(app, ctx);
  registerModelGatewayRoutes(app, ctx);
  registerHttpGatewayRoutes(app, ctx);
  registerWorkflowRoutes(app, ctx);
  registerWorkflowEnablementRoutes(app, ctx);
  registerTriggerRoutes(app, ctx);
  registerRunRoutes(app, ctx);
  registerAgentRoutes(app, ctx);
  registerClientRunnerRoutes(app, ctx);
  registerSessionMailboxRoutes(app, ctx);
  registerSessionTerminalRoutes(app, ctx);
  registerSessionPreviewRoutes(app, ctx);
  registerNotificationRoutes(app, ctx);
  registerWatcherRoutes(app, ctx);
  registerMembershipRoutes(app, ctx);
  registerDocumentRoutes(app, ctx);
  registerPublicationRoutes(app, ctx);
  registerWebhookRoutes(app, ctx);
  registerAppRoutes(app, ctx);
  registerSessionArtifactRoutes(app, ctx);
  registerPrivateCustomizationRoutes(app, ctx);
  registerAppsMcpRoutes(app, ctx);
  registerProjectMcpRoutes(app, ctx);
  registerServerMcpRoutes(app, ctx);
  registerAgentCapabilityRoutes(app, ctx);
  registerCodeHostRoutes(app, ctx);
  registerPluginRoutes(app, ctx);
  registerParseRoutes(app, ctx);
};
