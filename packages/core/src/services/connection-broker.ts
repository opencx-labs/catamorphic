import { createHash } from "node:crypto";
import type { Json, JsonObject } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import { type Sandboxing, sandboxingRefusal } from "@catamorphic/sandbox";
import type { Identity } from "../identity.js";
import { identityMayUseConnection, isProjectPrincipal } from "../identity.js";
import {
  type ConnectionActionGuard,
  type ConnectionGuardRecord,
  reviewConnectionAction,
} from "./connection-guards.js";
import {
  type ConnectionHttpEndpoint,
  type ConnectionModelEndpoint,
  type ConnectionProvider,
  type ConnectionProviderRegistry,
  ConnectionUpstreamError,
  type GitRemoteCredentials,
  isConnectionAuthorizationExpiredError,
  isConnectionUpstreamError,
} from "./connection-providers.js";
import {
  isHttpMethodCapability,
  MODEL_CAPABILITY,
  type ResolvedConnectionBinding,
} from "./connection-types.js";
import {
  AuthenticationRequiredError,
  ConnectionPermissionDeniedError,
  type ConnectionsService,
  ConnectionUnavailableError,
} from "./connections-service.js";
import type { ExecutionAllocationsService } from "./execution-allocations-service.js";
import { bindingRepositories, repositoryBelow } from "./git-repositories.js";
import { requireAttemptTime } from "./run-abortable.js";
import type { WorkflowEnablementsService } from "./workflow-enablements-service.js";

const tracer = getTracer("@catamorphic/core");

/** A guard refused a brokered action, or the person asked declined it. */
export class ConnectionActionDeniedError extends Error {
  readonly code = "connection_action_denied";

  constructor(readonly reason: string) {
    super(`Connection action denied: ${reason}`);
    this.name = "ConnectionActionDeniedError";
  }
}

/**
 * A provider refused a request as asked (too costly, too broad, not a single
 * query). The message tells the caller how to narrow it (ADR 0163).
 */
export class ConnectionActionRefusedError extends Error {
  readonly code = "connection_action_refused";

  constructor(message: string) {
    super(message);
    this.name = "ConnectionActionRefusedError";
  }
}

/** Review policy for every brokered action (ADR 0162). */
export interface ConnectionGateway {
  guards: readonly ConnectionActionGuard[];
  /** Re-resolve a member's current authority for every session call. */
  resolveMemberIdentity?: (args: {
    tenantId: string;
    projectId: string;
    externalUserId: string;
  }) => Promise<Identity | null>;
  /** How long one guard may take before the action escalates (ADR 0183). */
  guardTimeoutMs?: number;
  /**
   * Ask an agent session's person to approve an escalated action, as a
   * request on the session's working turn (ADR 0197).
   */
  approve?: (input: {
    sessionId: string;
    title: string;
    description: string;
    server: string;
    tool: string;
    input: Record<string, unknown>;
  }) => Promise<"allow" | "deny">;
  /** The member who owns an agent session, for review and audit. */
  sessionOwner?: (sessionId: string) => Promise<string | undefined>;
  /** The session agent's sandboxing: contained agents only read (ADR 0182). */
  sessionSandboxing?: (sessionId: string) => Promise<Sandboxing | undefined>;
  /**
   * A project's linked remote URL, which scopes a Git-serving binding that
   * names no repositories (ADR 0175). Without it such a binding reaches none.
   */
  projectRemote?: (args: {
    tenantId: string;
    projectId: string;
  }) => Promise<string | null | undefined>;
}

export class ConnectionBroker {
  constructor(
    private readonly connections: ConnectionsService,
    private readonly providers: ConnectionProviderRegistry,
    private readonly allocations: ExecutionAllocationsService,
    private readonly workflowEnablements?: () => WorkflowEnablementsService,
    private readonly gateway: ConnectionGateway = { guards: [] },
  ) {}

  async listActions(args: {
    identity: Identity;
    allocationId: string;
    alias: string;
    agentSessionId?: string;
  }) {
    const { allocation, binding, provider } =
      await this.resolveInvocation(args);
    await this.connections.refreshIfNeeded({
      identity: args.identity,
      connectionId: binding.connectionId,
    });
    const listActions = provider.listActions;
    if (!listActions) {
      return binding.capabilities.map((name) => ({
        name,
        description: `${binding.alias} ${name}`,
        inputSchema: { type: "object", additionalProperties: true } as Json,
      }));
    }
    await this.reviewDiscovery({
      ...args,
      projectId: allocation.projectId,
      binding,
      action: "tools/list",
    });
    return this.connections.withCredential({
      identity: args.identity,
      connectionId: binding.connectionId,
      use: (material) =>
        listActions({
          material,
          capabilities: binding.capabilities,
        }),
    });
  }

  /**
   * Whether a provider's actions are an MCP server's tools, whose results
   * agents receive as the server sent them (ADR 0225).
   */
  servesMcp(providerKind: string): boolean {
    return this.providers.get(providerKind)?.mcp === true;
  }

  async invoke(args: {
    identity: Identity;
    allocationId: string;
    alias: string;
    action: string;
    input: Json;
    caller?: "agent" | "workflow";
    agentSessionId?: string;
    signal?: AbortSignal;
    deadlineAt?: string;
  }): Promise<Json> {
    return withSpan(
      {
        tracer,
        name: "connection.invoke",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "user.id": args.identity.externalUserId,
          "catamorphic.allocation.id": args.allocationId,
          "catamorphic.connection.alias": args.alias,
          "catamorphic.connection.action": args.action,
        },
      },
      () => this.invokeUninstrumented(args),
    );
  }

  private async invokeUninstrumented(args: {
    identity: Identity;
    allocationId: string;
    alias: string;
    action: string;
    input: Json;
    caller?: "agent" | "workflow";
    agentSessionId?: string;
    signal?: AbortSignal;
    deadlineAt?: string;
  }): Promise<Json> {
    args.signal?.throwIfAborted();
    const { allocation, binding, provider } =
      await this.resolveInvocation(args);
    const digest = createHash("sha256")
      .update(JSON.stringify(args.input))
      .digest("hex");
    if (!binding.capabilities.includes(args.action)) {
      await this.connections.audit({
        identity: args.identity,
        projectId: allocation.projectId,
        connectionId: binding.connectionId,
        allocationId: allocation.id,
        eventType: "connection.invoked",
        outcome: "denied",
        action: args.action,
        argumentsDigest: digest,
      });
      throw new Error(`Connection action '${args.action}' is not permitted`);
    }
    const requireSandboxing = async () => {
      if (
        args.caller === "agent" &&
        args.agentSessionId &&
        (await this.gateway.sessionSandboxing?.(args.agentSessionId)) ===
          "contained" &&
        !(await this.readsOnly({
          identity: args.identity,
          projectId: allocation.projectId,
          allocationId: allocation.id,
          agentSessionId: args.agentSessionId,
          binding,
          provider,
          action: args.action,
        }))
      ) {
        await this.connections.audit({
          identity: args.identity,
          projectId: allocation.projectId,
          connectionId: binding.connectionId,
          allocationId: allocation.id,
          eventType: "connection.invoked",
          outcome: "denied",
          action: args.action,
          argumentsDigest: digest,
          metadata: { sandboxing: "contained" },
        });
        throw new ConnectionActionDeniedError(
          sandboxingRefusal({
            sandboxing: "contained",
            action: `call ${args.alias} ${args.action}, which can change ${args.alias}`,
          }),
        );
      }
    };
    await requireSandboxing();
    const review = await this.review({
      identity: args.identity,
      allocationId: args.allocationId,
      action: args.action,
      input: args.input,
      ...(args.agentSessionId ? { agentSessionId: args.agentSessionId } : {}),
      ...(args.caller ? { caller: args.caller } : {}),
      projectId: allocation.projectId,
      connection: {
        id: binding.connectionId,
        kind: binding.providerKind,
        alias: binding.alias,
      },
    });
    if (review.verdict === "deny") {
      await this.connections.audit({
        identity: args.identity,
        projectId: allocation.projectId,
        connectionId: binding.connectionId,
        allocationId: allocation.id,
        eventType: "connection.invoked",
        outcome: "denied",
        action: args.action,
        argumentsDigest: digest,
        metadata: review.metadata,
      });
      throw new ConnectionActionDeniedError(review.reason);
    }
    // A guard may await a person: the authority it reviewed can end meanwhile.
    const current = await this.resolveInvocation(args);
    if (JSON.stringify(current.binding) !== JSON.stringify(binding))
      throw new ConnectionActionDeniedError(
        "Connection authorization changed; retry the action",
      );
    await requireSandboxing();
    /** The revision of the connection whose authorization the call used. */
    let used: number | undefined;
    /** A copy of the credential the call used, to keep it out of a reason. */
    let usedMaterial: Uint8Array | undefined;
    try {
      await this.connections.refreshIfNeeded({
        identity: args.identity,
        connectionId: binding.connectionId,
      });
      const git = provider.git;
      const repositories = git
        ? bindingRepositories({
            policy: binding.git,
            bases: git.remoteBaseUrls,
            projectRemote: binding.git?.repositories
              ? undefined
              : await this.gateway.projectRemote?.({
                  tenantId: args.identity.tenantId,
                  projectId: allocation.projectId,
                }),
          })
        : undefined;
      const result = await this.connections.withCredential({
        identity: args.identity,
        connectionId: binding.connectionId,
        use: (material, connection) => {
          used = connection.revision;
          usedMaterial = material.slice();
          args.signal?.throwIfAborted();
          if (args.signal && args.deadlineAt)
            requireAttemptTime({
              signal: args.signal,
              deadlineAt: args.deadlineAt,
            });
          return provider.invoke({
            ...(args.signal ? { signal: args.signal } : {}),
            ...(args.deadlineAt ? { deadlineAt: args.deadlineAt } : {}),
            material,
            action: args.action,
            input: args.input,
            capabilities: binding.capabilities,
            connection: { id: connection.id, revision: connection.revision },
            ...(repositories ? { repositories } : {}),
          });
        },
      });
      args.signal?.throwIfAborted();
      await this.connections.audit({
        identity: args.identity,
        projectId: allocation.projectId,
        connectionId: binding.connectionId,
        allocationId: allocation.id,
        eventType: "connection.invoked",
        outcome: "allowed",
        action: args.action,
        argumentsDigest: digest,
        metadata: review.metadata,
      });
      return result;
    } catch (cause) {
      // An upstream failure's reason is safe by its contract (ADR 0377), so
      // the audit says why the call failed; any other failure stays opaque.
      const reason = isConnectionUpstreamError(cause)
        ? safeUpstreamReason({ reason: cause.message, material: usedMaterial })
        : undefined;
      const upstream =
        reason !== undefined && isConnectionUpstreamError(cause)
          ? {
              reason,
              ...(typeof cause.status === "number" &&
              Number.isSafeInteger(cause.status)
                ? { status: cause.status }
                : {}),
            }
          : undefined;
      await this.connections.audit({
        identity: args.identity,
        projectId: allocation.projectId,
        connectionId: binding.connectionId,
        allocationId: allocation.id,
        eventType: "connection.invoked",
        outcome: "error",
        action: args.action,
        argumentsDigest: digest,
        metadata: upstream
          ? { ...jsonObject(review.metadata), upstream }
          : review.metadata,
      });
      if (
        cause instanceof ConnectionUnavailableError ||
        isConnectionAuthorizationExpiredError(cause)
      ) {
        // A suspension is a state the automation's check answers the same
        // way (ADR 0368), or it would resume at the next check and fail
        // again. A provider that refused the saved authorization leaves
        // the connection needing sign-in, which every check then denies.
        // Anything else (a refresh that never reached the provider)
        // suspends only what the check itself denies now: usually nothing,
        // and the call fails as itself.
        if (isConnectionAuthorizationExpiredError(cause) && used !== undefined)
          await this.connections.authorizationRejected({
            identity: args.identity,
            connectionId: binding.connectionId,
            revision: used,
          });
        else if (allocation.policy.workflowEnablementId)
          await this.workflowEnablements?.().recheckConnection({
            identity: args.identity,
            connectionId: binding.connectionId,
          });
        throw new ConnectionUnavailableError(
          args.alias,
          isConnectionAuthorizationExpiredError(cause)
            ? "Connection authorization has expired"
            : "Connection is unavailable",
          binding.connectionId,
        );
      }
      if (
        cause instanceof ConnectionActionDeniedError ||
        cause instanceof ConnectionActionRefusedError
      )
        throw cause;
      if (upstream)
        throw new ConnectionUpstreamError({
          reason: upstream.reason,
          ...(upstream.status !== undefined ? { status: upstream.status } : {}),
        });
      throw new Error("Connection action failed");
    } finally {
      usedMaterial?.fill(0);
    }
  }

  /**
   * Upstream Git credentials for one request through the Git gateway
   * (ADR 0175). The binding must be a Git connection holding `git:read`
   * (fetch) or `git:write` (push). With `review`, the action passes the
   * guards like any brokered action (kind = the provider, action `fetch` or
   * `push`, input = repository and refs) and the returned `audit` records
   * how it ended. Write access for an agent session also needs a mode that
   * may propose changes: a read-only agent never pushes (ADR 0176). The
   * credentials serve this one request and never leave the control plane.
   */
  async gitAccess(args: {
    identity: Identity;
    allocationId: string;
    alias: string;
    access: "read" | "write";
    remoteUrl: string;
    /** The agent session asking, whose mode bounds write access. */
    agentSessionId?: string;
    review?: {
      action: "fetch" | "push";
      input: Json;
      agentSessionId?: string;
    };
  }): Promise<{
    credentials: GitRemoteCredentials;
    binding: ResolvedConnectionBinding;
    audit: (outcome: "allowed" | "error", metadata?: Json) => Promise<void>;
  }> {
    return withSpan(
      {
        tracer,
        name: "connection.git",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "catamorphic.allocation.id": args.allocationId,
          "catamorphic.connection.alias": args.alias,
          "catamorphic.connection.action":
            args.review?.action ?? `git:${args.access}`,
        },
      },
      async () => {
        const { allocation, binding, provider } = await this.resolveInvocation({
          ...args,
          agentSessionId: args.agentSessionId ?? args.review?.agentSessionId,
        });
        const git = provider.git;
        if (!git) {
          throw new ConnectionActionRefusedError(
            `Connection '${args.alias}' does not serve Git`,
          );
        }
        const record = async (
          outcome: "allowed" | "denied" | "error",
          metadata?: Json,
        ) => {
          if (!args.review) return;
          await this.connections.audit({
            identity: args.identity,
            projectId: allocation.projectId,
            connectionId: binding.connectionId,
            allocationId: allocation.id,
            eventType: "connection.git",
            outcome,
            action: args.review.action,
            argumentsDigest: createHash("sha256")
              .update(JSON.stringify(args.review.input))
              .digest("hex"),
            ...(metadata === undefined ? {} : { metadata }),
          });
        };
        const capability = args.access === "write" ? "git:write" : "git:read";
        if (!binding.capabilities.includes(capability)) {
          await record("denied", { reason: `missing ${capability}` });
          throw new ConnectionActionDeniedError(
            args.access === "write"
              ? `this session may not push through '${args.alias}' (it lacks git:write)`
              : `this session may not fetch through '${args.alias}' (it lacks git:read)`,
          );
        }
        const repositories = bindingRepositories({
          policy: binding.git,
          bases: git.remoteBaseUrls,
          projectRemote: binding.git?.repositories
            ? undefined
            : await this.gateway.projectRemote?.({
                tenantId: args.identity.tenantId,
                projectId: allocation.projectId,
              }),
        });
        const repository = git.remoteBaseUrls
          .map((base) => repositoryBelow(args.remoteUrl, base))
          .find((path) => path !== null);
        if (!repository || !repositories.includes(repository)) {
          await record("denied", { reason: "repository outside binding" });
          throw new ConnectionActionDeniedError(
            "The repository is outside this connection's current binding",
          );
        }
        // A contained agent's work never leaves its sandbox (ADR 0182):
        // refuse the push advertisement and the push itself.
        const sessionId = args.agentSessionId ?? args.review?.agentSessionId;
        const sandboxing =
          args.access === "write" && sessionId
            ? await this.gateway.sessionSandboxing?.(sessionId)
            : undefined;
        if (sandboxing === "contained") {
          await record("denied", {
            sandboxing,
            ...(args.review ? { input: args.review.input } : {}),
          });
          throw new ConnectionActionDeniedError(
            sandboxingRefusal({
              sandboxing,
              action: `push through '${args.alias}'`,
            }),
          );
        }
        if (!args.review) {
          await this.reviewDiscovery({
            ...args,
            projectId: allocation.projectId,
            binding,
            action: capability,
          });
        }
        const review = args.review
          ? await this.review({
              identity: args.identity,
              projectId: allocation.projectId,
              allocationId: allocation.id,
              connection: {
                id: binding.connectionId,
                kind: binding.providerKind,
                alias: binding.alias,
              },
              action: args.review.action,
              input: args.review.input,
              caller: "agent",
              ...(args.review.agentSessionId
                ? { agentSessionId: args.review.agentSessionId }
                : {}),
            })
          : undefined;
        const reviewMetadata: Json = review?.metadata ?? {};
        if (review?.verdict === "deny") {
          await record("denied", {
            ...jsonObject(review.metadata),
            ...(args.review ? { input: args.review.input } : {}),
          });
          throw new ConnectionActionDeniedError(review.reason);
        }
        const current = await this.resolveInvocation({
          ...args,
          ...(sessionId ? { agentSessionId: sessionId } : {}),
        });
        if (JSON.stringify(current.binding) !== JSON.stringify(binding))
          throw new ConnectionActionDeniedError(
            "Connection authorization changed; retry the action",
          );
        if (
          args.access === "write" &&
          sessionId &&
          (await this.gateway.sessionSandboxing?.(sessionId)) === "contained"
        )
          throw new ConnectionActionDeniedError(
            "This session is contained and may not push",
          );
        try {
          await this.connections.refreshIfNeeded({
            identity: args.identity,
            connectionId: binding.connectionId,
          });
          const credentials = await this.connections.withCredential({
            identity: args.identity,
            connectionId: binding.connectionId,
            use: (material) =>
              git.credentials({
                material,
                remoteUrl: args.remoteUrl,
                access: args.access,
              }),
          });
          return {
            credentials,
            binding,
            audit: (outcome, metadata) =>
              record(outcome, {
                ...jsonObject(reviewMetadata),
                ...(args.review ? { input: args.review.input } : {}),
                ...(metadata === undefined ? {} : jsonObject(metadata)),
              }),
          };
        } catch (cause) {
          await record("error", {
            ...jsonObject(reviewMetadata),
            ...(args.review ? { input: args.review.input } : {}),
          });
          if (
            cause instanceof ConnectionUnavailableError ||
            isConnectionAuthorizationExpiredError(cause)
          ) {
            throw new ConnectionUnavailableError(
              args.alias,
              isConnectionAuthorizationExpiredError(cause)
                ? "Connection authorization has expired"
                : "Connection is unavailable",
              binding.connectionId,
            );
          }
          throw cause;
        }
      },
    );
  }

  /**
   * Read credentials for the control plane's own fetch of a remote through
   * one of a session's Git-capable bindings (ADR 0178: seeding a workspace
   * at a ref). Undefined when no binding serves the remote with `git:read`.
   * Audited as a `mirror` fetch; the credential never leaves the control
   * plane.
   */
  async mirrorCredentials(args: {
    identity: Identity;
    projectId: string;
    bindings: readonly ResolvedConnectionBinding[];
    remoteUrl: string;
  }): Promise<GitRemoteCredentials | undefined> {
    const match = args.bindings.flatMap((binding) => {
      const git = this.providers.get(binding.providerKind)?.git;
      return git &&
        binding.capabilities.includes("git:read") &&
        git.remoteBaseUrls.some((base) => args.remoteUrl.startsWith(base))
        ? [{ binding, git }]
        : [];
    })[0];
    if (!match) return undefined;
    const { binding, git } = match;
    const audit = (outcome: "allowed" | "error") =>
      this.connections.audit({
        identity: args.identity,
        projectId: args.projectId,
        connectionId: binding.connectionId,
        eventType: "connection.git",
        outcome,
        action: "mirror",
        metadata: { alias: binding.alias, remoteUrl: args.remoteUrl },
      });
    try {
      await this.connections.refreshIfNeeded({
        identity: args.identity,
        connectionId: binding.connectionId,
      });
      const credentials = await this.connections.withCredential({
        identity: args.identity,
        connectionId: binding.connectionId,
        use: (material) =>
          git.credentials({
            material,
            remoteUrl: args.remoteUrl,
            access: "read",
          }),
      });
      await audit("allowed");
      return credentials;
    } catch (error) {
      await audit("error");
      throw error;
    }
  }

  /**
   * The upstream endpoint and key headers of a model alias (ADR 0180). The
   * binding must hold `model`. The gateway keeps the result briefly per
   * grant and connection revision, so a call does not decrypt the key
   * again; the headers never leave the control plane.
   */
  async modelEndpoint(args: {
    identity: Identity;
    allocationId: string;
    alias: string;
    agentSessionId?: string;
  }): Promise<{
    endpoint: ConnectionModelEndpoint;
    headers: Record<string, string>;
    binding: ResolvedConnectionBinding;
    projectId: string;
  }> {
    return withSpan(
      {
        tracer,
        name: "connection.model.resolve",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "catamorphic.allocation.id": args.allocationId,
          "catamorphic.connection.alias": args.alias,
        },
      },
      async () => {
        const { allocation, binding, provider } =
          await this.resolveInvocation(args);
        const endpoint = provider.model;
        if (!endpoint) {
          throw new ConnectionActionRefusedError(
            `Connection '${args.alias}' is not a model API`,
          );
        }
        if (!binding.capabilities.includes(MODEL_CAPABILITY)) {
          await this.connections.audit({
            identity: args.identity,
            projectId: allocation.projectId,
            connectionId: binding.connectionId,
            allocationId: allocation.id,
            eventType: "connection.model",
            outcome: "denied",
            metadata: {
              ...(args.agentSessionId
                ? { sessionId: args.agentSessionId }
                : {}),
              reason: `missing ${MODEL_CAPABILITY}`,
            },
          });
          throw new ConnectionActionDeniedError(
            `this session may not call models through '${args.alias}' (it lacks ${MODEL_CAPABILITY})`,
          );
        }
        try {
          await this.connections.refreshIfNeeded({
            identity: args.identity,
            connectionId: binding.connectionId,
          });
          const headers = await this.connections.withCredential({
            identity: args.identity,
            connectionId: binding.connectionId,
            use: async (material) => endpoint.headers({ material }),
          });
          return {
            endpoint,
            headers,
            binding,
            projectId: allocation.projectId,
          };
        } catch (cause) {
          if (
            cause instanceof ConnectionUnavailableError ||
            isConnectionAuthorizationExpiredError(cause)
          ) {
            throw new ConnectionUnavailableError(
              args.alias,
              "Connection is unavailable",
              binding.connectionId,
            );
          }
          throw cause;
        }
      },
    );
  }

  /**
   * The upstream endpoint and key headers of an HTTP API alias for code in
   * sandboxes (ADR 0212), with which of the binding's methods only read
   * and whether the session's agent is contained (ADR 0182). The gateway
   * keeps the result briefly per grant and connection revision, so a
   * request does not decrypt the key again; the headers never leave the
   * control plane.
   */
  async httpEndpoint(args: {
    identity: Identity;
    allocationId: string;
    alias: string;
    agentSessionId?: string;
  }): Promise<{
    endpoint: ConnectionHttpEndpoint;
    headers: Record<string, string>;
    binding: ResolvedConnectionBinding;
    projectId: string;
    /** The binding's methods that only read: a contained agent's only ones. */
    reads: readonly string[];
    contained: boolean;
  }> {
    return withSpan(
      {
        tracer,
        name: "connection.http.resolve",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "catamorphic.allocation.id": args.allocationId,
          "catamorphic.connection.alias": args.alias,
        },
      },
      async () => {
        const { allocation, binding, provider } =
          await this.resolveInvocation(args);
        const endpoint = provider.http;
        if (!endpoint) {
          throw new ConnectionActionRefusedError(
            `Connection '${args.alias}' is not an HTTP API code in sandboxes can call`,
          );
        }
        const contained = args.agentSessionId
          ? (await this.gateway.sessionSandboxing?.(args.agentSessionId)) ===
            "contained"
          : false;
        try {
          await this.connections.refreshIfNeeded({
            identity: args.identity,
            connectionId: binding.connectionId,
          });
          const headers = await this.connections.withCredential({
            identity: args.identity,
            connectionId: binding.connectionId,
            use: async (material) => endpoint.headers({ material }),
          });
          return {
            endpoint,
            headers,
            binding,
            projectId: allocation.projectId,
            // Reading is the provider's call; without one, GET reads.
            reads: binding.capabilities.filter(
              (capability) =>
                isHttpMethodCapability(capability) &&
                (provider.readOnly
                  ? provider.readOnly(capability)
                  : capability === "get"),
            ),
            contained,
          };
        } catch (cause) {
          if (
            cause instanceof ConnectionUnavailableError ||
            isConnectionAuthorizationExpiredError(cause)
          ) {
            throw new ConnectionUnavailableError(
              args.alias,
              "Connection is unavailable",
              binding.connectionId,
            );
          }
          throw cause;
        }
      },
    );
  }

  /**
   * Review one request of code in a sandbox to an HTTP API alias (ADR
   * 0212) and return how to audit its end. The method must be one of the
   * binding's capabilities; a contained agent's session may only read (ADR
   * 0182); then the guards see connection kind = the provider, action =
   * the lowercase method, and input = path and query, never the
   * credential or the body. Every refusal is audited here, as
   * `connection.http`.
   */
  async reviewHttpCall(args: {
    identity: Identity;
    projectId: string;
    allocationId: string;
    binding: Pick<
      ResolvedConnectionBinding,
      "connectionId" | "alias" | "providerKind" | "capabilities"
    >;
    /** The lowercase method, as guards and the audit see it. */
    action: string;
    /** The capability the method needs: `get` for GET and HEAD. */
    capability: string;
    /** The binding's methods that only read. */
    reads: readonly string[];
    /** The session's agent is contained (ADR 0182). */
    contained: boolean;
    input: JsonObject;
    agentSessionId?: string;
  }): Promise<
    (outcome: "allowed" | "error", metadata?: Json) => Promise<void>
  > {
    const { binding } = args;
    const method = args.action.toUpperCase();
    const record = (outcome: "allowed" | "denied" | "error", metadata?: Json) =>
      this.connections.audit({
        identity: args.identity,
        projectId: args.projectId,
        connectionId: binding.connectionId,
        allocationId: args.allocationId,
        eventType: "connection.http",
        outcome,
        action: args.action,
        metadata: {
          ...(args.agentSessionId ? { sessionId: args.agentSessionId } : {}),
          input: args.input,
          ...(metadata === undefined ? {} : jsonObject(metadata)),
        },
      });
    if (!binding.capabilities.includes(args.capability)) {
      await record("denied", { reason: `missing ${args.capability}` });
      throw new ConnectionActionDeniedError(
        `this session may not send ${method} through '${binding.alias}' (it lacks ${args.capability})`,
      );
    }
    if (args.contained && !args.reads.includes(args.capability)) {
      await record("denied", { sandboxing: "contained" });
      throw new ConnectionActionDeniedError(
        sandboxingRefusal({
          sandboxing: "contained",
          action: `send ${method} through '${binding.alias}', which can change ${binding.alias}`,
        }),
      );
    }
    const review = await this.review({
      identity: args.identity,
      projectId: args.projectId,
      allocationId: args.allocationId,
      connection: {
        id: binding.connectionId,
        kind: binding.providerKind,
        alias: binding.alias,
      },
      action: args.action,
      input: args.input,
      caller: "agent",
      // The gateway's identity is already the session's owner.
      actor: args.identity.externalUserId,
      ...(args.agentSessionId ? { agentSessionId: args.agentSessionId } : {}),
    });
    if (review.verdict === "deny") {
      await record("denied", review.metadata);
      throw new ConnectionActionDeniedError(review.reason);
    }
    return (outcome, metadata) =>
      record(outcome, {
        ...jsonObject(review.metadata),
        ...(metadata === undefined ? {} : jsonObject(metadata)),
      });
  }

  /** Whether this provider's tool and Git ref lookups have a guard (ADR 0380). */
  reviewsDiscovery({ kind }: { kind: string }): boolean {
    return this.gateway.guards.some(
      (guard) =>
        guard.reviewDiscovery && (!guard.kinds || guard.kinds.includes(kind)),
    );
  }

  /** Whether any guard reviews connections of `kind` (ADR 0183). */
  reviews(kind: string): boolean {
    return this.gateway.guards.some(
      (guard) => !guard.kinds || guard.kinds.includes(kind),
    );
  }

  /**
   * Review one model call as connection kind `model` (action = method and
   * path, input = provider, model and stream, never the prompt) and return
   * how to audit its end. Without guards this reads nothing.
   */
  async reviewModelCall(args: {
    identity: Identity;
    projectId: string;
    allocationId: string;
    connectionId: string;
    alias: string;
    action: string;
    input: JsonObject;
    agentSessionId?: string;
  }): Promise<
    (outcome: "allowed" | "error", metadata?: Json) => Promise<void>
  > {
    const record = (outcome: "allowed" | "denied" | "error", metadata?: Json) =>
      this.connections.audit({
        identity: args.identity,
        projectId: args.projectId,
        connectionId: args.connectionId,
        allocationId: args.allocationId,
        eventType: "connection.model",
        outcome,
        action: args.action,
        metadata: {
          ...(args.agentSessionId ? { sessionId: args.agentSessionId } : {}),
          input: args.input,
          ...(metadata === undefined ? {} : jsonObject(metadata)),
        },
      });
    const review = await this.review({
      identity: args.identity,
      projectId: args.projectId,
      allocationId: args.allocationId,
      connection: {
        id: args.connectionId,
        kind: MODEL_CAPABILITY,
        alias: args.alias,
      },
      action: args.action,
      input: args.input,
      caller: "agent",
      // The gateway's identity is already the session's owner.
      actor: args.identity.externalUserId,
      ...(args.agentSessionId ? { agentSessionId: args.agentSessionId } : {}),
    });
    if (review.verdict === "deny") {
      await record("denied", review.metadata);
      throw new ConnectionActionDeniedError(review.reason);
    }
    return (outcome, metadata) =>
      record(outcome, {
        ...jsonObject(review.metadata),
        ...(metadata === undefined ? {} : jsonObject(metadata)),
      });
  }

  /**
   * Audit a model call the gateway refused before its guards ran: a path
   * the connection does not serve, a rewrite's refusal, a model outside the
   * binding (ADR 0256).
   */
  async auditModelRefusal(args: {
    identity: Identity;
    projectId: string;
    allocationId: string;
    connectionId: string;
    action: string;
    reason: string;
    agentSessionId?: string;
  }): Promise<void> {
    await this.connections.audit({
      identity: args.identity,
      projectId: args.projectId,
      connectionId: args.connectionId,
      allocationId: args.allocationId,
      eventType: "connection.model",
      outcome: "denied",
      action: args.action,
      metadata: {
        ...(args.agentSessionId ? { sessionId: args.agentSessionId } : {}),
        reason: args.reason,
      },
    });
  }

  /**
   * Run the gateway's guards. Escalations ask the agent session's person;
   * a workflow cannot wait on a person mid-step, so it is refused.
   */
  private async review(args: {
    identity: Identity;
    projectId: string;
    allocationId: string;
    connection: { id: string; kind: string; alias: string };
    action: string;
    input: Json;
    caller?: "agent" | "workflow";
    agentSessionId?: string;
    discovery?: true;
    /** The member acting, when the caller already knows it. */
    actor?: string;
  }): Promise<
    | { verdict: "allow"; metadata: Json }
    | { verdict: "deny"; reason: string; metadata: Json }
  > {
    if (this.gateway.guards.length === 0) {
      return { verdict: "allow", metadata: {} };
    }
    const caller = args.caller ?? "workflow";
    const actor =
      args.actor ||
      (args.agentSessionId &&
        (await this.gateway.sessionOwner?.(args.agentSessionId))) ||
      args.identity.externalUserId;
    const outcome = await reviewConnectionAction({
      guards: this.gateway.guards,
      ...(this.gateway.guardTimeoutMs
        ? { timeoutMs: this.gateway.guardTimeoutMs }
        : {}),
      context: {
        tenantId: args.identity.tenantId,
        projectId: args.projectId,
        actor,
        caller,
        ...(args.agentSessionId ? { agentSessionId: args.agentSessionId } : {}),
        allocationId: args.allocationId,
        connection: args.connection,
        ...(args.discovery ? { discovery: true } : {}),
        action: args.action,
        input: args.input,
      },
    });
    const metadata = (
      records: ConnectionGuardRecord[],
      approval?: "approved" | "denied" | "unavailable",
    ): Json => ({
      actor,
      caller,
      guards: records.map((record) => ({ ...record })),
      ...(approval ? { approval } : {}),
    });
    if (outcome.verdict === "allow") {
      return { verdict: "allow", metadata: metadata(outcome.records) };
    }
    if (outcome.verdict === "deny") {
      return {
        verdict: "deny",
        reason: outcome.reason,
        metadata: metadata(outcome.records),
      };
    }
    if (
      args.discovery ||
      caller !== "agent" ||
      !args.agentSessionId ||
      !this.gateway.approve
    ) {
      return {
        verdict: "deny",
        reason: `requires human approval (${outcome.reason})`,
        metadata: metadata(outcome.records, "unavailable"),
      };
    }
    const decision = await this.gateway.approve({
      sessionId: args.agentSessionId,
      title: `Allow ${args.action} on ${args.connection.alias}?`,
      description: `Needs your approval: ${outcome.reason}`,
      server: `connection_${args.connection.alias}`,
      tool: args.action,
      input: jsonRecord(args.input),
    });
    return decision === "allow"
      ? { verdict: "allow", metadata: metadata(outcome.records, "approved") }
      : {
          verdict: "deny",
          reason: `not approved (${outcome.reason})`,
          metadata: metadata(outcome.records, "denied"),
        };
  }

  /** A discovery decision precedes credential use, including internal lookups (ADR 0380). */
  private async reviewDiscovery(args: {
    identity: Identity;
    projectId: string;
    allocationId: string;
    agentSessionId?: string;
    binding: ResolvedConnectionBinding;
    action: "tools/list" | "git:read" | "git:write";
  }) {
    const {
      identity,
      projectId,
      allocationId,
      agentSessionId,
      binding,
      action,
    } = args;
    if (!this.reviewsDiscovery({ kind: binding.providerKind })) return;
    const review = await this.review({
      identity,
      projectId,
      allocationId,
      action,
      discovery: true,
      input: {},
      ...(agentSessionId ? { caller: "agent", agentSessionId } : {}),
      connection: {
        id: binding.connectionId,
        kind: binding.providerKind,
        alias: binding.alias,
      },
    });
    await this.connections.audit({
      identity,
      projectId,
      allocationId,
      connectionId: binding.connectionId,
      action,
      eventType: "connection.discovery",
      outcome: review.verdict === "allow" ? "allowed" : "denied",
      metadata: {
        ...jsonObject(review.metadata),
        ...(agentSessionId ? { sessionId: agentSessionId } : {}),
      },
    });
    if (review.verdict === "deny")
      throw new ConnectionActionDeniedError(review.reason);
    // Git already revalidates the binding immediately before issuing credentials.
    if (action === "tools/list") {
      const current = await this.resolveInvocation({
        identity,
        allocationId,
        alias: binding.alias,
        ...(agentSessionId ? { agentSessionId } : {}),
      });
      if (JSON.stringify(current.binding) !== JSON.stringify(binding))
        throw new ConnectionActionDeniedError(
          "Connection authorization changed; retry the action",
        );
    }
  }

  /** Whether a provider action only reads (ADR 0176). */
  private async readsOnly(args: {
    identity: Identity;
    projectId: string;
    allocationId: string;
    agentSessionId: string;
    binding: ResolvedConnectionBinding;
    provider: ConnectionProvider;
    action: string;
  }): Promise<boolean> {
    if (args.provider.readOnly) return args.provider.readOnly(args.action);
    const listActions = args.provider.listActions;
    if (!listActions) return false;
    await this.reviewDiscovery({ ...args, action: "tools/list" });
    const actions = await this.connections.withCredential({
      identity: args.identity,
      connectionId: args.binding.connectionId,
      use: (material) =>
        listActions({ material, capabilities: args.binding.capabilities }),
    });
    const annotations = actions.find(
      (candidate) => candidate.name === args.action,
    )?.annotations;
    return (
      typeof annotations === "object" &&
      annotations !== null &&
      !Array.isArray(annotations) &&
      annotations.readOnlyHint === true
    );
  }

  private async resolveInvocation(args: {
    identity: Identity;
    allocationId: string;
    alias: string;
    agentSessionId?: string;
  }) {
    const allocation = await this.allocations.get({
      identity: args.identity,
      allocationId: args.allocationId,
    });
    if (allocation?.status !== "active") {
      throw new Error("Allocation is unavailable");
    }
    const selected = allocation.policy.connections?.find(
      (candidate) => candidate.alias === args.alias,
    );
    if (!selected) {
      throw new Error(`Connection alias '${args.alias}' is unavailable`);
    }
    const owner =
      args.agentSessionId && this.gateway.sessionOwner
        ? await this.gateway.sessionOwner(args.agentSessionId)
        : args.identity.externalUserId;
    const sessionIdentity = owner
      ? { ...args.identity, externalUserId: owner }
      : args.identity;
    const identity =
      args.agentSessionId &&
      this.gateway.resolveMemberIdentity &&
      owner &&
      !isProjectPrincipal(owner)
        ? await this.gateway.resolveMemberIdentity({
            tenantId: args.identity.tenantId,
            projectId: allocation.projectId,
            externalUserId: owner,
          })
        : sessionIdentity;
    if (
      !owner ||
      !identity ||
      identity.tenantId !== args.identity.tenantId ||
      (this.gateway.resolveMemberIdentity &&
        args.agentSessionId &&
        identity.externalUserId !== owner)
    )
      throw new ConnectionActionDeniedError(
        "Connection authority is unavailable",
      );
    if (allocation.policy.workflowEnablementId) {
      try {
        await this.workflowEnablements?.().revalidate({
          identity: args.identity,
          enablementId: allocation.policy.workflowEnablementId,
        });
      } catch {
        throw new ConnectionUnavailableError(
          args.alias,
          "Workflow enablement authority is unavailable",
          selected.connectionId,
        );
      }
    }
    if (
      !identityMayUseConnection(
        identity,
        allocation.projectId,
        allocation.environmentName,
        args.alias,
      )
    ) {
      throw new ConnectionActionDeniedError("Connection permission denied");
    }
    await this.connections.refreshIfNeeded({
      identity,
      connectionId: selected.connectionId,
    });
    const [binding] = await this.connections
      .resolveSnapshot({
        identity,
        projectId: allocation.projectId,
        environment: allocation.environmentName,
        snapshot: [selected],
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionPermissionDeniedError)
          throw new ConnectionActionDeniedError("Connection permission denied");
        if (error instanceof AuthenticationRequiredError)
          throw new ConnectionUnavailableError(
            args.alias,
            "Connection is unavailable",
            selected.connectionId,
          );
        throw error;
      });
    if (!binding)
      throw new ConnectionActionDeniedError(
        "Connection authority is unavailable",
      );
    const provider = this.providers.get(binding.providerKind);
    if (!provider) throw new Error("Connection provider is unavailable");
    return { allocation, binding, provider };
  }
}

/** The longest upstream reason the broker passes on. */
const MAX_UPSTREAM_REASON_CHARS = 1_000;
/** The shortest run of a credential a reason may not repeat. */
const CREDENTIAL_WINDOW_CHARS = 16;

/**
 * An upstream failure's reason as the broker passes it on (ADR 0377): with
 * control characters and runs of whitespace made single spaces, and capped.
 * A provider promises its reason is safe; the broker does not take that on
 * trust for the credential it handed over. Undefined, so the failure stays
 * opaque, when the reason is empty or repeats 16 characters of any secret
 * in the credential the call used.
 */
function safeUpstreamReason(args: {
  reason: string;
  material: Uint8Array | undefined;
}): string | undefined {
  const reason = args.reason.replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!reason) return undefined;
  if (
    args.material &&
    credentialRuns(args.material).some((run) => reason.includes(run))
  )
    return undefined;
  return reason.slice(0, MAX_UPSTREAM_REASON_CHARS);
}

/**
 * Every run of {@link CREDENTIAL_WINDOW_CHARS} characters in a credential's
 * secrets: its string values when it is JSON, else its text, each split at
 * whitespace. Shorter words (kinds, names, ids) are not secrets.
 */
function credentialRuns(material: Uint8Array): string[] {
  const text = new TextDecoder().decode(material);
  const values: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") values.push(value);
    else if (Array.isArray(value)) for (const item of value) collect(item);
    else if (typeof value === "object" && value !== null)
      for (const item of Object.values(value)) collect(item);
  };
  try {
    collect(JSON.parse(text));
  } catch {
    values.push(text);
  }
  const runs = new Set<string>();
  for (const word of values.flatMap((value) => value.split(/\s+/)))
    for (let start = 0; start + CREDENTIAL_WINDOW_CHARS <= word.length; start++)
      runs.add(word.slice(start, start + CREDENTIAL_WINDOW_CHARS));
  return [...runs];
}

function jsonObject(value: Json | undefined): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : {};
}

function jsonRecord(value: Json): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : { value };
}
