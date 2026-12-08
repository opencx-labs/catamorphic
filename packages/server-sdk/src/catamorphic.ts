import type {
  AgentCapabilityOptions,
  AgentTurnSettledEvent,
  AppBundleStore,
  CapabilityProviderRuntime,
  CatamorphicCore,
  CatamorphicCoreConfig,
  CodeHost,
  CodingAgentRegistry,
  ConnectionProvider,
  CredentialVault,
  DeploymentRuntimeCleanupResult,
  DeploymentRuntimeHealthResult,
  DeploymentRuntimeRetirementResult,
  ExecutionWorkerHandle,
  ExecutionWorkerOptions,
  Identity,
  McpToolKindSpec,
  NativeAgentCheckout,
  OriginCompactionConfig,
  ProjectEventSourceProvider,
  ProjectLifecycleHooks,
  PushNotificationTransport,
  RegisteredCodingAgent,
  RetentionConfig,
  TriggerKindRuntime,
  UserNotificationTransport,
} from "@catamorphic/core";
import {
  createCatamorphicCore,
  DeploymentRuntimeNotSupportedError,
} from "@catamorphic/core";
import type { DB } from "@catamorphic/db";
import {
  createDatabase,
  DEFAULT_SCHEMA,
  migrateToLatest,
} from "@catamorphic/db";
import type { ProjectPathResolver } from "@catamorphic/git";
import {
  CheckoutRemoteBackend,
  FsBackend,
  FsRemoteBackend,
  ProjectManager,
} from "@catamorphic/git";
import type { PluginResolver } from "@catamorphic/plugins";
import type {
  EnvironmentProvider,
  SandboxProvider,
} from "@catamorphic/sandbox";
import type { Kysely } from "kysely";
import type pg from "pg";
import {
  type HostPluginDefinition,
  mergeHostPlugins,
} from "./define-plugin.js";
import { TenantScopedClient } from "./scoped-client.js";

export type DatabaseConfig =
  /**
   * Host-owned `pg.Pool`. Catamorphic manages its own tables inside a
   * dedicated schema (default `catamorphic`) and never ends the pool.
   */
  | { pool: pg.Pool; schema?: string }
  /**
   * Connection string for a pool catamorphic creates itself. Closed by
   * `Catamorphic#close()`.
   */
  | { connectionString: string; schema?: string }
  /**
   * Pre-built Kysely instance for advanced hosts. Must already be scoped to
   * catamorphic's schema (search_path or `WithSchemaPlugin`).
   */
  | { db: Kysely<DB>; schema?: string };

export type StorageConfig =
  /**
   * Filesystem-backed git storage: per-user working copies under
   * `projectsPath`, bare origin repos under `remotesPath`. The simplest way
   * to run. For Cloudflare Artifacts-backed origins, construct a
   * `ProjectManager` with `ArtifactsRemoteBackend` from
   * `@catamorphic/cloudflare` and pass it as `projectManager`.
   */
  | {
      projectsPath: string;
      remotesPath: string;
      /**
       * Optional host-owned lookup mapping a project to an explicit working
       * copy directory (e.g. the desktop app's user-visible project folders).
       * Return null to use the internal projectsPath layout. The host also
       * owns persisting that mapping — catamorphic never stores filesystem
       * paths.
       */
      projectPathResolver?: ProjectPathResolver;
      /** Existing local checkouts use native Git and retain published commits in place. */
      localCheckouts?: boolean;
    }
  /** Custom `ProjectManager` wiring (e.g. Artifacts remote backend). */
  | { projectManager: ProjectManager };

/**
 * Everything `createCatamorphic` takes. A coding agent needs a stable host
 * identity for the sessions it runs, so `hostId` is required with
 * `codingAgent`.
 */
export type CreateCatamorphicConfig = CatamorphicHostConfig &
  (
    | {
        /**
         * Pluggable coding agent(s) for AI-assisted editing: a single
         * `RegisteredCodingAgent` (its `harness` an in-process adapter such as
         * `createAiSdkAdapter` from `@catamorphic/ai-sdk`, or a sandbox runner
         * bundle id such as `claude-code`; ADR 0198) or a `CodingAgentRegistry`
         * when the host offers several agents. Requires `sandboxProvider`;
         * enables the agent-session APIs.
         */
        codingAgent: RegisteredCodingAgent | CodingAgentRegistry;
        /** Stable host identity the agent sessions belong to. */
        hostId: string;
      }
    | { codingAgent?: undefined; hostId?: string }
  );

export interface CatamorphicHostConfig {
  agentCapabilities?: AgentCapabilityOptions;
  /** Optional leased execution instance. The host owns registration/heartbeat. */
  workerNode?: CatamorphicCoreConfig["workerNode"];
  /** How often idle pollers look for work (ADR 0229); see the core option. */
  idlePollMs?: CatamorphicCoreConfig["idlePollMs"];
  /** How long a turn waits for a reshaped workspace (ADR 0332); see the core option. */
  reshapeWaitMinutes?: CatamorphicCoreConfig["reshapeWaitMinutes"];
  /** Environment caches (ADR 0334); see the core option. */
  caches?: CatamorphicCoreConfig["caches"];
  /**
   * One-time transfer URLs (ADR 0375): how files, packs and cache archives
   * stream between this host and remote machines. Serve its `receive` and
   * `send` at the URL it builds.
   */
  transfers?: CatamorphicCoreConfig["transfers"];
  /** Host code run as an Allocation is placed (ADR 0360); see the core option. */
  allocationPlaced?: CatamorphicCoreConfig["allocationPlaced"];
  database: DatabaseConfig;
  storage: StorageConfig;
  /**
   * Required once the host executes runs. Read-only embedders can omit it.
   * The provider is automatically wrapped with OpenTelemetry instrumentation.
   */
  sandboxProvider?: SandboxProvider;
  /** Host-owned realizations of project logical Environments. */
  environmentProvider: EnvironmentProvider;
  /** Permit authenticated clients to supply explicitly granted local execution. */
  clientExecution?: boolean;
  credentialVault?: CredentialVault;
  connectionProviders?: readonly ConnectionProvider[];
  /** Review every brokered connection action (ADR 0162). */
  connectionGuards?: CatamorphicCoreConfig["connectionGuards"];
  /** How long one guard may take before its action escalates (ADR 0183). */
  connectionGuardTimeoutMs?: CatamorphicCoreConfig["connectionGuardTimeoutMs"];
  /** Rewrite model request bodies before the gateway's policy (ADR 0256). */
  modelRequestRewrites?: CatamorphicCoreConfig["modelRequestRewrites"];
  /**
   * Connection aliases the host offers beside those committed in each
   * Environment of `.work/project.json` (ADR 0172).
   */
  connectionBindings?: CatamorphicCoreConfig["connectionBindings"];
  /** Re-resolve current member authority before unattended dispatch. */
  resolveMemberIdentity?: CatamorphicCoreConfig["resolveMemberIdentity"];
  /** Name members by email in workflows' host calls (ADR 0210). */
  memberIdForEmail?: CatamorphicCoreConfig["memberIdForEmail"];
  /** URL resolver for the Fastify plugin's brokered `/connection-mcp` route. */
  connectionMcpUrl?: (args: {
    projectId: string;
    sessionId: string;
    alias: string;
  }) => string | undefined;
  /**
   * The plugin's gateway routes (`<api>/gateway`) as sandboxes reach them
   * (ADR 0175); enables Git through the gateway for Git-capable aliases.
   */
  gatewayUrl?: CatamorphicCoreConfig["gatewayUrl"];
  /** Required once the host uses plugins + secrets. */
  pluginResolver?: PluginResolver;
  /**
   * Resolve a project's directory on the host filesystem, required for
   * registry agents with `topology: "native"` (Claude Code, Codex).
   */
  nativeAgentCheckout?: NativeAgentCheckout;
  /**
   * How long finished runs are kept before they and everything hanging off
   * them are purged. Defaults to 90 days; pass `{ enabled: false }` to keep
   * runs forever. Per-tenant windows go through `tenantPolicies`.
   */
  retention?: RetentionConfig;
  /**
   * How often each project's origin is compacted to what something still
   * reaches (ADR 0376). The host starts the loop with
   * `core.originCompaction.start()`.
   */
  originCompaction?: OriginCompactionConfig;
  /**
   * Production runtime sandbox tuning: supervisor concurrency and the idle
   * auto-stop window. Defaults match the previous hardcoded values (4
   * concurrent invocations, 15 idle minutes).
   */
  deploymentRuntime?: {
    maxConcurrency?: number;
    autoStopMinutes?: number;
  };
  /**
   * Where built app bundles are stored (`S3ObjectStore` from `@catamorphic/s3`
   * satisfies this). Requires `sandboxProvider`; without both, app
   * build/publish surfaces are unavailable.
   */
  appBundleStore?: AppBundleStore;
  /** Hard cap on a built app bundle (js + css). Defaults to 5 MiB. */
  maxAppBundleBytes?: number;
  /**
   * Code hosts over connections (ADR 0177), e.g. `githubCodeHost(github)`
   * beside `defineGithubConnectionProvider` in `connectionProviders`. Sync,
   * pull requests, proposals, repository import, and publishing act through
   * the caller's own connection to the host's provider, else the service
   * connection named like the provider.
   */
  codeHosts?: readonly CodeHost[];
  /**
   * The host's custom trigger kinds, built with `defineTriggerKind`.
   * Workflows subscribe with `triggers: [trigger("kind", config)]`; firing a
   * kind through `scoped.triggers.fire` runs every subscribed workflow.
   */
  triggerKinds?: readonly TriggerKindRuntime[];
  /** Generic host-owned event sources that feed normalized project events. */
  projectEventSources?: readonly ProjectEventSourceProvider[];
  /**
   * Which trigger kinds are AI-callable tools, built with `mcpToolKind`.
   * Powers the per-project MCP endpoint: one tool per binding of each
   * named kind. Every named kind must also appear in `triggerKinds`.
   */
  mcpToolKinds?: readonly McpToolKindSpec[];
  /**
   * Project webhook intake: `maxBodyBytes` is the largest body any endpoint
   * may accept (default 1 MiB, at most 64 MiB). A binding's
   * `trigger("webhook", { maxBodyBytes })` may ask for up to it.
   */
  webhooks?: { maxBodyBytes?: number };
  /**
   * Fires after a coding-agent chat turn settles — a natural place to fire
   * a chat trigger kind. Exceptions are swallowed and never delay the turn.
   */
  onAgentTurnSettled?: (event: AgentTurnSettledEvent) => void | Promise<void>;
  /**
   * Where a person opens a chat, when the host has a public address: the
   * `url` every session state carries (ADR 0346).
   */
  sessionUrl?: (chat: {
    projectId: string;
    sessionId: string;
  }) => string | undefined;
  /** A person chose "Always allow" for an agent's tool; the host keeps it (ADR 0054). */
  onToolAlwaysAllowed?: CatamorphicCoreConfig["onToolAlwaysAllowed"];
  /** Optional host-owned delivery transport for durable user notifications. */
  pushNotifications?: PushNotificationTransport;
  notificationTransport?: UserNotificationTransport;
  /**
   * Boot-registered plugin host halves (ADR 0046), built with
   * `definePlugin`. Each contributes capability providers, project
   * lifecycle hooks, trigger kinds, and MCP tool kinds; contributions merge
   * with the top-level arrays and name collisions fail at boot. The same
   * package's sandbox half is attached per project through the plugin
   * catalog — registration is the only way code enters the host process.
   */
  plugins?: readonly HostPluginDefinition[];
  /**
   * Host capability providers (ADR 0046), built with `defineCapability`:
   * named fulfillers for plugin manifest `requires` declarations. Resolved
   * at run launch into env values that are never persisted — mint
   * short-lived per-project credentials here.
   */
  capabilityProviders?: readonly CapabilityProviderRuntime[];
  /**
   * Project lifecycle hooks (ADR 0046): provision per-project
   * infrastructure on create (a throw rolls the create back), deprovision
   * on delete (a throw aborts the delete). Hooks must be idempotent.
   */
  projectHooks?: readonly ProjectLifecycleHooks[];
  /**
   * Transform the default per-project seed files (skills). Receives the
   * framework defaults; return the final map. Replacing or removing entries
   * is legitimate — an embedder's own app-design doctrine belongs here, and
   * a removed seed never resurrects (ADR 0049).
   */
  projectSeeds?: (defaults: Record<string, string>) => Record<string, string>;
  /**
   * Transform the default host-tier skills: playbooks the host ships,
   * listed alongside a project's own `.work/skills/` without being
   * written into the project repo. Same contract as `projectSeeds`
   * (ADR 0049); a project skill with the same name shadows a host skill.
   */
  hostSkills?: (defaults: Record<string, string>) => Record<string, string>;
  /**
   * The calling user's personal skill tier (ADR 0056): `<name>/SKILL.md`
   * keyed files resolved LIVE per call, listed and readable for the
   * caller beside the project and host tiers, never on the shared
   * surface. Absent = no user tier.
   */
  userSkills?: (
    identity: Identity,
    projectId: string,
  ) => Record<string, string>;
  /**
   * The standing system prompt for coding-agent sessions: omit for the
   * framework's workflow-authoring default, pass a string to replace it,
   * or `false` for none (ADR 0049).
   */
  standingAgentPrompt?: string | false;
  /** Where store bytes live (ADR 0055), passed through to core. */
  documentBlobStore?: CatamorphicCoreConfig["documentBlobStore"];
  /**
   * Hosts and ports (`work.acme.com:443`) sandboxes reach this control plane
   * at; restricted egress always allows them (ADR 0176).
   */
  gatewayHosts?: CatamorphicCoreConfig["gatewayHosts"];
  /**
   * Minutes work waits for a machine in an Environment that names no
   * `waitMinutes`: set by a host that makes machines for waiting work.
   */
  placementWaitMinutes?: CatamorphicCoreConfig["placementWaitMinutes"];
}

function resolveDatabase(config: DatabaseConfig): {
  db: Kysely<DB>;
  schema: string;
  ownsDb: boolean;
} {
  const schema = config.schema ?? DEFAULT_SCHEMA;
  if ("db" in config) {
    return { db: config.db, schema, ownsDb: false };
  }
  if ("pool" in config) {
    return {
      db: createDatabase({ pool: config.pool, schema }),
      schema,
      ownsDb: false,
    };
  }
  return {
    db: createDatabase({ connectionString: config.connectionString, schema }),
    schema,
    ownsDb: true,
  };
}

function resolveStorage(config: StorageConfig): ProjectManager {
  if ("projectManager" in config) {
    return config.projectManager;
  }
  const shared = new FsRemoteBackend(config.remotesPath);
  const roots = config.localCheckouts ? config.projectPathResolver : undefined;
  return new ProjectManager(
    new FsBackend(config.projectsPath, config.projectPathResolver),
    roots ? new CheckoutRemoteBackend(roots, shared) : shared,
    roots,
  );
}

/**
 * Library-direct entry point for embedding catamorphic in a Node/Bun backend.
 * Hosts construct this once at boot and keep it around for the process
 * lifetime. Identity is bound per request with keyed tenant and user objects.
 */
export class Catamorphic {
  private readonly workerHandles = new Set<ExecutionWorkerHandle>();
  private readonly agentWorkerHandles = new Set<{ stop(): Promise<void> }>();
  readonly core: CatamorphicCore;

  private readonly schema: string;
  private readonly ownsDb: boolean;

  constructor(config: CreateCatamorphicConfig | { core: CatamorphicCore }) {
    if ("core" in config) {
      this.core = config.core;
      this.schema = DEFAULT_SCHEMA;
      this.ownsDb = false;
      return;
    }
    const { db, schema, ownsDb } = resolveDatabase(config.database);
    this.schema = schema;
    this.ownsDb = ownsDb;
    const contributions = mergeHostPlugins({
      plugins: config.plugins ?? [],
      capabilityProviders: config.capabilityProviders ?? [],
      projectHooks: config.projectHooks ?? [],
      triggerKinds: config.triggerKinds ?? [],
      mcpToolKinds: config.mcpToolKinds ?? [],
      connectionProviders: config.connectionProviders ?? [],
    });
    this.core = createCatamorphicCore({
      hostId: config.hostId,
      agentCapabilities: config.agentCapabilities,
      workerNode: config.workerNode,
      idlePollMs: config.idlePollMs,
      ...(config.reshapeWaitMinutes !== undefined
        ? { reshapeWaitMinutes: config.reshapeWaitMinutes }
        : {}),
      ...(config.caches ? { caches: config.caches } : {}),
      ...(config.transfers ? { transfers: config.transfers } : {}),
      ...(config.allocationPlaced
        ? { allocationPlaced: config.allocationPlaced }
        : {}),
      db,
      projectManager: resolveStorage(config.storage),
      sandboxProvider: config.sandboxProvider,
      environmentProvider: config.environmentProvider,
      clientExecution: config.clientExecution,
      credentialVault: config.credentialVault,
      connectionProviders: contributions.connectionProviders,
      ...(config.connectionGuards
        ? { connectionGuards: config.connectionGuards }
        : {}),
      ...(config.connectionGuardTimeoutMs
        ? { connectionGuardTimeoutMs: config.connectionGuardTimeoutMs }
        : {}),
      ...(config.modelRequestRewrites
        ? { modelRequestRewrites: config.modelRequestRewrites }
        : {}),
      ...(config.connectionBindings
        ? { connectionBindings: config.connectionBindings }
        : {}),
      resolveMemberIdentity: config.resolveMemberIdentity,
      ...(config.memberIdForEmail
        ? { memberIdForEmail: config.memberIdForEmail }
        : {}),
      connectionMcpUrl: config.connectionMcpUrl,
      ...(config.gatewayUrl ? { gatewayUrl: config.gatewayUrl } : {}),
      pluginResolver: config.pluginResolver,
      codingAgent: config.codingAgent,
      nativeAgentCheckout: config.nativeAgentCheckout,
      ...(config.retention === undefined
        ? {}
        : { retention: config.retention }),
      ...(config.originCompaction === undefined
        ? {}
        : { originCompaction: config.originCompaction }),
      ...(config.deploymentRuntime === undefined
        ? {}
        : { deploymentRuntime: config.deploymentRuntime }),
      appBundleStore: config.appBundleStore,
      maxAppBundleBytes: config.maxAppBundleBytes,
      ...(config.codeHosts ? { codeHosts: config.codeHosts } : {}),
      triggerKinds: contributions.triggerKinds,
      projectEventSources: config.projectEventSources,
      mcpToolKinds: contributions.mcpToolKinds,
      ...(config.webhooks ? { webhooks: config.webhooks } : {}),
      onAgentTurnSettled: config.onAgentTurnSettled,
      ...(config.sessionUrl ? { sessionUrl: config.sessionUrl } : {}),
      ...(config.onToolAlwaysAllowed
        ? { onToolAlwaysAllowed: config.onToolAlwaysAllowed }
        : {}),
      pushNotifications: config.pushNotifications,
      notificationTransport: config.notificationTransport,
      capabilityProviders: contributions.capabilityProviders,
      projectHooks: contributions.projectHooks,
      projectSeeds: config.projectSeeds,
      hostSkills: config.hostSkills,
      userSkills: config.userSkills,
      standingAgentPrompt: config.standingAgentPrompt,
      documentBlobStore: config.documentBlobStore,
      gatewayHosts: config.gatewayHosts,
      placementWaitMinutes: config.placementWaitMinutes,
    });
  }

  /**
   * Apply pending migrations inside catamorphic's schema. Idempotent and
   * scoped: the host's own tables are never touched. Call it from a deploy
   * step or at boot.
   */
  async migrate(): Promise<{ applied: string[] }> {
    const { applied } = await migrateToLatest({
      db: this.core.db,
      schema: this.schema,
    });
    return { applied };
  }

  /**
   * Bind the tenant (host's org id). Returns an intermediate client that
   * still needs a user id via `.forUser({ externalUserId })`.
   */
  forTenant(args: { tenantId: string }): TenantScopedClient {
    return new TenantScopedClient(this.core, args.tenantId);
  }

  startExecutionWorker(
    options: ExecutionWorkerOptions = {},
  ): ExecutionWorkerHandle {
    if (!this.core.sandboxProvider) {
      throw new Error("Sandbox provider required to start execution workers");
    }
    const handle = this.core.runs.startWorker(options);
    this.workerHandles.add(handle);
    void handle.done.finally(() => this.workerHandles.delete(handle));
    return handle;
  }

  /** Recover queued agent work with freshly resolved host identity. */
  startAgentWorker(
    options: {
      resolveIdentity?: (args: {
        tenantId: string;
        projectId: string;
        externalUserId: string;
      }) => Promise<Identity | null>;
      pollIntervalMs?: number;
    } = {},
  ): { stop(): Promise<void> } {
    if (!this.core.agentSessions)
      throw new Error("Coding agent required to start an agent worker");
    const handle = this.core.agentSessions.startWorker({
      ...options,
      resolveIdentity:
        options.resolveIdentity ??
        ((args) => this.core.memberships.identityFor(args)),
    });
    const owned = {
      stop: async () => {
        await handle.stop();
        this.agentWorkerHandles.delete(owned);
      },
    };
    this.agentWorkerHandles.add(owned);
    return owned;
  }

  redriveExecutionJob(args: {
    tenantId: string;
    jobId: string;
    availableAt?: Date;
  }): Promise<boolean> {
    return this.core.runs.redriveJob(args);
  }

  /**
   * Per-tenant execution limits: queue share, concurrency ceilings, active-run
   * ceilings, and per-bucket rate overrides.
   *
   * Deliberately host-only — it is not reachable through the HTTP surface,
   * because a tenant must not be able to raise its own limits. Hosts wire it to
   * their own plan/billing tier logic.
   */
  get tenantPolicies() {
    return this.core.tenantPolicies;
  }

  /**
   * Materialize a deployment's runtime ahead of its first trigger, so the
   * cold start (sandbox create, workspace upload, dependency install,
   * supervisor boot) happens at deploy time instead of on the first run's
   * critical path. Idempotent: a warm runtime is found and reused.
   */
  warmDeploymentRuntime(args: {
    tenantId: string;
    externalUserId: string;
    projectId: string;
    workflowName: string;
    commitSha: string;
    artifactId: string;
  }): Promise<void> {
    const { tenantId, externalUserId, ...rest } = args;
    return this.core.runs.warmProductionRuntime({
      ...rest,
      identity: { tenantId, externalUserId },
    });
  }

  reconcileDeploymentRuntimeHealth(
    args: { limit?: number } = {},
  ): Promise<DeploymentRuntimeHealthResult> {
    const service = this.core.deploymentRuntime;
    if (!service) throw new DeploymentRuntimeNotSupportedError();
    return service.reconcileHealth(args);
  }

  retireIdleDeploymentRuntimes(args: {
    idleBefore: Date;
    limit?: number;
  }): Promise<DeploymentRuntimeRetirementResult> {
    const service = this.core.deploymentRuntime;
    if (!service) throw new DeploymentRuntimeNotSupportedError();
    return service.retireIdle(args);
  }

  cleanupOldDeploymentArtifactRuntimes(args: {
    lastUsedBefore: Date;
    limit?: number;
  }): Promise<DeploymentRuntimeCleanupResult> {
    const service = this.core.deploymentRuntime;
    if (!service) throw new DeploymentRuntimeNotSupportedError();
    return service.cleanupOldArtifacts(args);
  }

  /**
   * Hand every turn this process runs back for the next process to take,
   * instead of interrupting it (ADR 0246). For a host that starts again
   * on the same database, such as a desktop app restarting to update: a
   * runner that outlives this process is reattached, and a turn whose
   * runner goes with it continues where it left off, as after a crash
   * (ADR 0198). This process claims no more turns; `close()` follows.
   */
  async handBackTurns(): Promise<void> {
    await Promise.allSettled(
      [...this.agentWorkerHandles].map((handle) => handle.stop()),
    );
    await this.core.agentSessions?.stopLocalTurns({ handBack: "all" });
  }

  /**
   * Release resources catamorphic created itself (currently: the pg pool when
   * booted from a connection string). Host-owned pools and Kysely instances
   * are left untouched.
   */
  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.agentWorkerHandles].map((handle) => handle.stop()),
    );
    // Turns running here are interrupted at once and settle before the
    // database goes; a sandbox runner is handed back for another replica
    // to reattach (ADR 0198).
    await this.core.agentSessions
      ?.stopLocalTurns({ timeoutMs: 3_000 })
      .catch((error: unknown) =>
        console.warn("[catamorphic] Could not stop local turns", error),
      );
    await Promise.allSettled(
      [...this.workerHandles].map((handle) => handle.stop()),
    );
    if (this.ownsDb) {
      await this.core.db.destroy();
    }
  }
}

/**
 * Convenience factory so hosts can do
 * `const cat = createCatamorphic({ database, storage, ... })`.
 */
export function createCatamorphic(
  config: CreateCatamorphicConfig | { core: CatamorphicCore },
): Catamorphic {
  return new Catamorphic(config);
}
