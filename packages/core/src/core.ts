import type { SessionMessageAuthor } from "@catamorphic/agent-protocol";
import { type DB, type Json, withStorableParameters } from "@catamorphic/db";
import type { ProjectManager } from "@catamorphic/git";
import type { PluginResolver } from "@catamorphic/plugins";
import type {
  EnvironmentProvider,
  SandboxProvider,
} from "@catamorphic/sandbox";
import { instrumentSandboxProvider } from "@catamorphic/sandbox";
import {
  PROJECT_MANIFEST_PATH,
  PROJECT_SKILLS_DIR,
} from "@catamorphic/workflow/project-layout";
import type { Kysely } from "kysely";
import {
  hasProjectPermission,
  type Identity,
  intersectProjectPermissions,
  intersectScope,
  mayUseProject,
  PROJECT_PRINCIPAL_ID,
} from "./identity.js";
import { HOST_SKILLS, SEED_SKILLS } from "./seeds.js";
import type { AgentCapabilityOptions } from "./services/agent-capabilities-service.js";
import { AgentCapabilitiesService } from "./services/agent-capabilities-service.js";
import { AgentContextService } from "./services/agent-context-service.js";
import { AgentDefinitionsService } from "./services/agent-definitions-service.js";
import {
  AgentSessionsService,
  type AgentTurnSettledEvent,
  type NativeAgentCheckout,
  type ToolAlwaysAllowedEvent,
} from "./services/agent-sessions-service.js";
import type { AppBundleStore } from "./services/app-bundle-store.js";
import { AppPoliciesService } from "./services/app-policies-service.js";
import { AppStorageService } from "./services/app-storage-service.js";
import { AppsService } from "./services/apps-service.js";
import {
  AccessDeniedError,
  assertScopeAllowsWorkflow,
} from "./services/artifact-scope.js";
import { BatchExecutionHandler } from "./services/batch-execution-handler.js";
import { BoundaryExecutionHandler } from "./services/boundary-execution-handler.js";
import { CacheFillsService } from "./services/cache-fills.js";
import {
  CacheArchivesService,
  type CacheStore,
} from "./services/cache-store.js";
import {
  type CapabilityProviderRuntime,
  CapabilityRegistry,
} from "./services/capability-providers.js";
import {
  chatOwner,
  defaultDeliveryKey,
  parseChatDelivery,
} from "./services/chat-delivery.js";
import { ClientRunnersService } from "./services/client-runners-service.js";
import type { CodeHost } from "./services/code-host.js";
import { CodeHostsService } from "./services/code-hosts-service.js";
import {
  type CodingAgentRegistry,
  isCodingAgentRegistry,
  type RegisteredCodingAgent,
  singleAgentRegistry,
} from "./services/coding-agent-registry.js";
import { ConnectionAdmissionService } from "./services/connection-admission.js";
import { ConnectionBroker } from "./services/connection-broker.js";
import { ConnectionCapabilityGrantsService } from "./services/connection-capability-grants.js";
import type {
  ConnectionActionGuard,
  ModelRequestRewrite,
} from "./services/connection-guards.js";
import {
  type ConnectionProvider,
  ConnectionProviderRegistry,
} from "./services/connection-providers.js";
import type { EnvironmentConnectionBinding } from "./services/connection-types.js";
import { ConnectionsService } from "./services/connections-service.js";
import type { CredentialVault } from "./services/credential-vault.js";
import { DbSandboxStore } from "./services/db-sandbox-store.js";
import { DeploymentArtifactsService } from "./services/deployment-artifacts-service.js";
import { DeploymentRuntimeService } from "./services/deployment-runtime-service.js";
import { KyselyDeploymentRuntimeStore } from "./services/deployment-runtime-store.js";
import { DeploymentService } from "./services/deployment-service.js";
import { DevSandboxService } from "./services/dev-sandbox-service.js";
import {
  type DocumentBlobStore,
  DocumentsService,
} from "./services/documents-service.js";
import { environmentsCapability } from "./services/environments-capability.js";
import { eventsCapability } from "./services/events-capability.js";
import {
  type AllocationPlacedHook,
  ExecutionAllocationsService,
} from "./services/execution-allocations-service.js";
import { ExecutionEnvironmentsService } from "./services/execution-environments-service.js";
import { ExecutionJobsService } from "./services/execution-jobs-service.js";
import { ExecutionWorkerService } from "./services/execution-worker-service.js";
import {
  baseHistoryOf,
  followedRepository,
} from "./services/followed-repository.js";
import { GitGatewayService } from "./services/git-gateway.js";
import { HostCallFollowers } from "./services/host-call-waits.js";
import { executeHostCall } from "./services/host-calls.js";
import {
  dbHttpGatewayStore,
  HttpGatewayService,
} from "./services/http-gateway.js";
import { MachinePreparationsService } from "./services/machine-preparations.js";
import { MembershipsService } from "./services/memberships-service.js";
import {
  dbModelGatewayStore,
  ModelGatewayService,
} from "./services/model-gateway.js";
import { NodeRecoveryService } from "./services/node-recovery-service.js";
import {
  type OriginCompactionConfig,
  OriginCompactionService,
} from "./services/origin-compaction-service.js";
import { PersonalEnvironmentService } from "./services/personal-environment-service.js";
import { PlacementWaitsService } from "./services/placement-waits.js";
import { PluginsService } from "./services/plugins-service.js";
import {
  privateCustomizationAgentCapabilities,
  privateCustomizationHostCapabilities,
} from "./services/private-customization-capabilities.js";
import { PrivateStateService } from "./services/private-state-service.js";
import { PrivateWorkflowsService } from "./services/private-workflows-service.js";
import { readProgramFile } from "./services/program-reader.js";
import { ProjectEnvironmentsService } from "./services/project-environments-service.js";
import { ProjectEventDispatcher } from "./services/project-event-dispatcher.js";
import type { ProjectEventSourceProvider } from "./services/project-event-monitors-service.js";
import { ProjectEventMonitorsService } from "./services/project-event-monitors-service.js";
import { ProjectEventsService } from "./services/project-events-service.js";
import {
  type ProjectLifecycleHooks,
  ProjectsService,
} from "./services/projects-service.js";
import { ProposalsService } from "./services/proposals-service.js";
import { PublicationsService } from "./services/publications-service.js";
import { PublishedRevisionsService } from "./services/published-revisions-service.js";
import { PullRequestsService } from "./services/pull-requests-service.js";
import { RateReservationsService } from "./services/rate-reservations-service.js";
import { RemoteSyncService } from "./services/remote-sync-service.js";
import {
  type RetentionConfig,
  RetentionService,
} from "./services/retention-service.js";
import { RolesService } from "./services/roles-service.js";
import { requireAttemptTime } from "./services/run-abortable.js";
import { RunCoordinator } from "./services/run-coordinator.js";
import { RunPluginsLoader } from "./services/run-plugins-loader.js";
import { RunsService } from "./services/runs-service.js";
import { RuntimeEventsService } from "./services/runtime-events-service.js";
import { SchedulesService } from "./services/schedules-service.js";
import { secretsCapability } from "./services/secrets-capability.js";
import { SecretsService } from "./services/secrets-service.js";
import { SessionArtifactsService } from "./services/session-artifacts-service.js";
import {
  SESSION_EXEC_WAIT_PREFIX,
  SessionExecService,
} from "./services/session-exec.js";
import type { SessionMailboxesService } from "./services/session-mailboxes-service.js";
import {
  SESSION_OPERATION_NAMES,
  SessionOperationsService,
  sessionOperationHostName,
} from "./services/session-operations.js";
import { SessionPreviewsService } from "./services/session-previews-service.js";
import { SessionSyncService } from "./services/session-sync-service.js";
import { SessionTerminalsService } from "./services/session-terminals-service.js";
import { SessionWaitsService } from "./services/session-waits-service.js";
import {
  recordedSessions,
  SessionWorkspaces,
} from "./services/session-workspaces.js";
import { REQUEST_OPENED_EVENT } from "./services/sessions/request-events.js";
import { ResultChecksService } from "./services/sessions/result-checks.js";
import { SkillsService } from "./services/skills-service.js";
import { TenantPoliciesService } from "./services/tenant-policies-service.js";
import type { TransfersService } from "./services/transfers.js";
import type {
  McpToolKindSpec,
  TriggerKindRuntime,
} from "./services/trigger-kinds.js";
import { TriggersService } from "./services/triggers-service.js";
import {
  type PushNotificationTransport,
  UserNotificationsService,
  type UserNotificationTransport,
} from "./services/user-notifications-service.js";
import { WaitedEventsService } from "./services/waited-events.js";
import { WatchersService } from "./services/watchers-service.js";
import { WebhooksService } from "./services/webhooks-service.js";
import { WorkWakeups } from "./services/work-wakeups.js";
import {
  FOLLOW_ACTOR,
  PUBLISHED_BRANCH,
  WorkflowEnablementsService,
} from "./services/workflow-enablements-service.js";
import { WorkflowsService } from "./services/workflows-service.js";
import { WorkspaceCheckoutsService } from "./services/workspace-checkouts.js";

export interface CatamorphicCoreConfig {
  agentCapabilities?: AgentCapabilityOptions;
  /** Stable host identity. Required when `codingAgent` enables sessions. */
  hostId?: string;
  /**
   * This process's own local node lease beneath the logical host authority.
   * Work on it runs only here; work on remote nodes and on no node runs on
   * any host of the authority (ADR 0192).
   */
  workerNode?: { id: string; token: string };
  /**
   * Environment caches (ADR 0334): a machine's copy no sandbox mounted for
   * `retentionDays` (30 by default, as `WORK_VOLUME_RETENTION_DAYS`) is
   * evicted and never mounted again.
   */
  /**
   * One-time transfer URLs (ADR 0375): how files, packs and cache archives
   * stream between this host and remote machines, never through the
   * operations queue. The host serves `transfers.receive` (PUT) and
   * `transfers.send` (GET) at the URL it builds. Required for a cache store
   * and for members' This machine runners.
   */
  transfers?: TransfersService;
  caches?: {
    retentionDays?: number;
    /**
     * The host's cache store (ADR 0360): what a trusted fill wrote is saved
     * there, and a machine that lacks a cache restores it from there before
     * it fills from nothing. With none, every machine fills its own.
     */
    store?: CacheStore;
    /**
     * Whether a machine may take a project's own trusted work with no chat
     * key (a cache fill, a preparation), as the host's placement would
     * decide it, online or not. A fill or preparation that names a machine
     * it does not admit is refused like one naming an unknown machine.
     * Absent, every machine of the tenant admits every project.
     */
    machineAdmits?: (args: {
      tenantId: string;
      projectId: string;
      machine: string;
    }) => Promise<boolean> | boolean;
  };
  /**
   * Host code run as an Allocation is placed on a machine, under the
   * machine's row lock (ADR 0360): a host hands a spare machine to the
   * first chat key placed on it here.
   */
  allocationPlaced?: AllocationPlacedHook;
  /**
   * How long this process's pollers (workflow and agent workers, event
   * delivery, live session streams) wait after a poll while no work was
   * found, hinted or due (ADR 0229). Writes made in this process hint them
   * at once, so only work written elsewhere waits for an idle poll.
   * Default: they always wait their short interval. A single-process host,
   * where every write is its own, can raise it freely; a host with several
   * replicas trades that much latency for work another replica writes.
   */
  idlePollMs?: number;
  /**
   * How long a chat's turn waits for its workspace to be given back and
   * made again in the shape its agents need (ADR 0332), held by a turn, a
   * question or a person working there, before it fails saying what held
   * it. Default 10 minutes.
   */
  reshapeWaitMinutes?: number;
  /**
   * Where project-store bytes live when a document is not text (ADR 0055):
   * inline in Postgres by default; a filesystem or S3-compatible store
   * (`FsBundleStore`, `S3ObjectStore`) when configured. Metadata, versions,
   * text and the search index always stay in the database.
   */
  documentBlobStore?: DocumentBlobStore;
  db: Kysely<DB>;
  projectManager: ProjectManager;
  sandboxProvider?: SandboxProvider;
  /** Host-owned realizations of project logical Environments. */
  environmentProvider: EnvironmentProvider;
  /** Permit authenticated clients to supply explicitly granted local execution. */
  clientExecution?: boolean;
  /** Opaque host-owned storage for external provider credentials. */
  credentialVault?: CredentialVault;
  /** Host-side external-system drivers. Requires `credentialVault`. */
  connectionProviders?: readonly ConnectionProvider[];
  /**
   * Connection aliases the host offers in an Environment beside the ones
   * committed in `.work/project.json` (ADR 0172), such as a desktop's own
   * profile MCP servers (ADR 0086). A committed alias of the same name wins.
   */
  connectionBindings?: (args: {
    tenantId: string;
    projectId: string;
    environment: string;
  }) => Promise<Readonly<Record<string, EnvironmentConnectionBinding>>>;
  /**
   * Checks every brokered connection action from agents and workflows (ADR
   * 0162). Escalations ask the agent session's person with a session request.
   * Guards are host code (ADR 0183).
   */
  connectionGuards?: readonly ConnectionActionGuard[];
  /**
   * How long one connection guard may take before its action escalates to a
   * person (default 30 seconds). A throwing guard always denies.
   */
  connectionGuardTimeoutMs?: number;
  /**
   * Rewrite model request bodies through the gateway before its policy
   * reads them (ADR 0256), in order: pin an aggregator's providers, drop
   * fields. Host code, as guards are; each is bounded by the guard timeout.
   */
  modelRequestRewrites?: readonly ModelRequestRewrite[];
  /** Re-resolve live authority for dispatch, gateways and OAuth callbacks. */
  resolveMemberIdentity?: (args: {
    tenantId: string;
    /** Absent for a tenant-wide or personal connection authorization. */
    projectId?: string;
    externalUserId: string;
  }) => Promise<Identity | null>;
  /**
   * The external user id of whoever signs in with `email`, or null. Lets
   * workflows name members by email (`catamorphic.secrets`, ADR 0210);
   * without it they name members by id only.
   */
  memberIdForEmail?: (args: {
    tenantId: string;
    email: string;
  }) => Promise<string | null>;
  /**
   * Where sandboxes reach the control plane: its public URL's host and port
   * (`work.acme.com:443`, see `gatewayHostOf`; a bare host allows every
   * port). An Environment with restricted egress always reaches them, and
   * `egress: "gateway"` reaches nothing else (ADR 0176).
   */
  gatewayHosts?: readonly string[];
  /**
   * Minutes work waits for a machine in an Environment that names no
   * `waitMinutes` (ADR 0349): for a host that makes machines for waiting
   * work, so a new chat waits for its machine instead of failing at once.
   */
  placementWaitMinutes?: number;
  /** Reachable control-plane endpoint for allocation-bound agent MCP grants. */
  connectionMcpUrl?: (args: {
    projectId: string;
    sessionId: string;
    alias: string;
  }) => string | undefined;
  /**
   * The gateway's base URL as a session's sandbox reaches it (ADRs 0175,
   * 0180), e.g. `https://work.example.com/api/gateway`, where the host
   * mounts the plugin's gateway routes. Sandboxes get Git configured for
   * `<gatewayUrl>/git/<alias>/`, harnesses reach models at
   * `<gatewayUrl>/model/<alias>/`, and code reaches HTTP APIs at
   * `<gatewayUrl>/http/<alias>` (ADR 0212). A new workspace fetches the
   * commit it stands on from `<gatewayUrl>/checkout/<id>` (ADR 0353), and
   * so does a cache fill's sandbox (ADR 0366), which belongs to no session:
   * `sessionId` is absent then. Absent, Git, model and HTTP aliases are not
   * offered to sandboxes, and a workspace's or a fill's base is uploaded to
   * it instead.
   */
  gatewayUrl?: (args: {
    projectId: string;
    sessionId?: string;
  }) => string | undefined;
  pluginResolver?: PluginResolver;
  /**
   * Pluggable coding agent(s): one {@link RegisteredCodingAgent}, or a
   * {@link CodingAgentRegistry} when the host offers several (the desktop
   * registers one per profile agent). Each names a harness that runs in
   * this process or beside its workspace (ADR 0198). Questions and
   * approvals are session requests every client answers (ADR 0197).
   */
  codingAgent?: RegisteredCodingAgent | CodingAgentRegistry;
  /**
   * Resolve a project's directory on the host filesystem, required for
   * registry agents with `topology: "native"` (Claude Code, Codex).
   */
  nativeAgentCheckout?: NativeAgentCheckout;
  /**
   * How long finished runs are kept. Defaults to 90 days; set
   * `{ enabled: false }` to keep everything. Individual tenants can be given a
   * different window through `tenantPolicies`.
   */
  retention?: RetentionConfig;
  /**
   * How often each project's origin is compacted to what something still
   * reaches, and how long what was written or what a closed chat made is
   * kept (ADR 0376). The host starts the loop: `originCompaction.start()`.
   */
  originCompaction?: OriginCompactionConfig;
  /**
   * Production runtime sandbox tuning. Everything here trades cold-start
   * latency against idle sandbox cost; the defaults match the previous
   * hardcoded values.
   */
  deploymentRuntime?: {
    /**
     * Concurrent invocations one runtime supervisor accepts before queueing.
     * Defaults to 4.
     */
    maxConcurrency?: number;
    /**
     * Minutes of idleness before the provider auto-stops a sandbox. A stopped
     * sandbox restarts much faster than a fresh one materializes, but every
     * stop still puts the next invocation through sandbox-start plus a health
     * poll. Defaults to 15.
     */
    autoStopMinutes?: number;
    /**
     * Where a machine many runs share writes one line per start that made
     * a sandbox: whether it prepared the deployment or started from the
     * machine's copy, and how long each took (ADR 0365). Defaults to the
     * console.
     */
    log?: (line: string) => void;
  };
  /**
   * Where built app bundles are stored (`S3ObjectStore` from `@catamorphic/s3`
   * satisfies this). Apps require both this and `sandboxProvider`; without
   * either, app build/publish surfaces are unavailable.
   */
  appBundleStore?: AppBundleStore;
  /** Hard cap on a built app bundle (js + css). Defaults to 5 MiB. */
  maxAppBundleBytes?: number;
  /**
   * Code hosts over connections (ADRs 0044, 0177): pull requests and
   * repositories for remotes a connection provider serves with Git. Each
   * names a registered `connectionProviders` kind. Sync, pull requests,
   * proposals, import, and publishing act through the caller's own
   * connection to that provider, else the service connection named like it.
   */
  codeHosts?: readonly CodeHost[];
  /**
   * Host-defined trigger kinds. Workflows subscribe with
   * `triggers: [trigger("kind", config)]`; the host fires a kind with a
   * payload and every subscribed workflow runs. Build these with
   * `defineTriggerKind` from `@catamorphic/server-sdk`.
   */
  triggerKinds?: readonly TriggerKindRuntime[];
  /** Generic external event sources that feed normalized Project Events. */
  projectEventSources?: readonly ProjectEventSourceProvider[];
  /**
   * Which trigger kinds are AI-callable tools, and how to project a
   * binding's config into MCP tool metadata. Powers the per-project MCP
   * endpoint (`POST /projects/:id/mcp`): one tool per binding of every
   * kind named here. Every named kind must appear in `triggerKinds`.
   */
  mcpToolKinds?: readonly McpToolKindSpec[];
  /**
   * Project webhook intake (ADRs 0156, 0171). `maxBodyBytes` is the largest
   * body any endpoint may accept (default 1 MiB, at most 64 MiB); a
   * workflow's `trigger("webhook", { maxBodyBytes })` may ask for up to it.
   */
  webhooks?: { maxBodyBytes?: number };
  /**
   * Fires after a coding-agent chat turn settles (completed, failed, or
   * awaiting input). Host-owned; a natural place to fire a chat trigger
   * kind. Exceptions are swallowed and never delay the turn.
   */
  onAgentTurnSettled?: (event: AgentTurnSettledEvent) => void | Promise<void>;
  /**
   * Where a person opens a chat, when the host has a public address: the
   * `url` session states carry (ADR 0346).
   */
  sessionUrl?: (chat: {
    projectId: string;
    sessionId: string;
  }) => string | undefined;
  /** A person chose "Always allow" for an agent's tool; the host keeps it (ADR 0054). */
  onToolAlwaysAllowed?: (event: ToolAlwaysAllowedEvent) => void | Promise<void>;
  /** Optional host-owned Web Push transport. Events remain durable without it. */
  pushNotifications?: PushNotificationTransport;
  notificationTransport?: UserNotificationTransport;
  /**
   * Host-side capability providers (ADR 0046): named fulfillers for plugin
   * `requires` declarations, resolved at run launch into env values that
   * are never persisted. Build these with `defineCapability` from
   * `@catamorphic/server-sdk`. Duplicate names fail at boot.
   */
  capabilityProviders?: readonly CapabilityProviderRuntime[];
  /**
   * Host-side project lifecycle hooks (ADRs 0046, 0331), each uniquely
   * named. `onProjectCreated` failures roll the create back and queue the
   * cleanup of hooks that already ran; `onProjectDeleted` never blocks the
   * delete and is retried until it reports done. Hooks must be idempotent.
   */
  projectHooks?: readonly ProjectLifecycleHooks[];
  /**
   * Transform the default per-project seed files (skills). Receives the
   * framework defaults; return the final map. Replacing or removing entries
   * is legitimate — an embedder's own app-design doctrine belongs here
   * (ADR 0049). The same set supplies the default host skill tier for projects
   * without those files; agent turns never restore deleted seeds (ADR 0142).
   */
  projectSeeds?: (defaults: Record<string, string>) => Record<string, string>;
  /**
   * Transform the default host-tier skills (ADR 0049): playbooks the host
   * ships, listed alongside a project's own `.work/skills/` without being
   * written into the project repo. Receives the framework defaults keyed by
   * `<name>/SKILL.md`; return the final map. Replacing or removing entries
   * is legitimate. A project skill with the same name shadows a host skill.
   */
  hostSkills?: (defaults: Record<string, string>) => Record<string, string>;
  /**
   * The calling user's personal skill tier (ADR 0056): files keyed
   * `<name>/SKILL.md` like `hostSkills`, resolved LIVE per call so edits
   * apply without a restart. Personal by definition — listed and readable
   * for the caller, never on the shared surface. Absent = no user tier.
   */
  userSkills?: (
    identity: Identity,
    projectId: string,
  ) => Record<string, string>;
  /**
   * The standing system prompt prepended to every coding-agent session.
   * `undefined` keeps the framework default (the workflow-authoring
   * primer), a string replaces it, `false` removes it entirely
   * (ADR 0049).
   */
  standingAgentPrompt?: string | false;
}

/**
 * Container for all catamorphic services wired against a single DB + storage
 * backend. Framework-agnostic: consumed by `@catamorphic/server-sdk`
 * (library-direct embedding) and by `@catamorphic/fastify-plugin` (HTTP
 * surface). Host apps
 * construct exactly one of these at boot and hand it to whichever surface
 * they use.
 */
export class CatamorphicCore {
  readonly db: Kysely<DB>;
  /** This process's hints that durable work may be waiting (ADR 0229). */
  readonly wakeups = new WorkWakeups();
  /** See {@link CatamorphicCoreConfig.idlePollMs}. */
  readonly idlePollMs?: number;
  readonly projectManager: ProjectManager;
  readonly sandboxProvider?: SandboxProvider;
  readonly pluginResolver?: PluginResolver;

  readonly projects: ProjectsService;
  readonly projectEvents: ProjectEventsService;
  /** Project webhook URLs and their durable intake (ADR 0156). */
  readonly webhooks: WebhooksService;
  readonly projectEventMonitors: ProjectEventMonitorsService;
  readonly projectEventSources: readonly ProjectEventSourceProvider[];
  readonly workflows: WorkflowsService;
  readonly runs: RunsService;
  readonly triggers: TriggersService;
  readonly workflowEnablements: WorkflowEnablementsService;
  /** Published revisions going live in order (ADRs 0330, 0331). */
  readonly publishedRevisions: PublishedRevisionsService;
  /** Events whose emitter waits for the runs they start (ADR 0355). */
  readonly waitedEvents: WaitedEventsService;
  /** Cancel a run of a waited event whose wait has ended (ADR 0381). */
  private readonly cancelWaitedRun: (input: {
    tenantId: string;
    runId: string;
    reason: string;
  }) => Promise<void>;
  readonly schedules: SchedulesService;
  readonly deployment: DeploymentService;
  readonly deploymentArtifacts: DeploymentArtifactsService;
  readonly deploymentRuntime?: DeploymentRuntimeService;
  readonly skills: SkillsService;
  readonly agentDefinitions: AgentDefinitionsService;
  readonly clientRunners?: ClientRunnersService;
  readonly projectEnvironments: ProjectEnvironmentsService;
  readonly executionEnvironments: ExecutionEnvironmentsService;
  readonly agentCapabilities: AgentCapabilitiesService;
  readonly executionAllocations: ExecutionAllocationsService;
  /** Environment caches and their trusted fills (ADR 0334). */
  readonly cacheFills: CacheFillsService;
  /** The host's cache store and its transfers (ADR 0360); absent with no store. */
  readonly cacheArchives: CacheArchivesService | undefined;
  /** One-time transfer URLs (ADR 0375), when the host serves them. */
  readonly transfers: TransfersService | undefined;
  /** Machines prepared for an Environment before a chat needs them (ADR 0360). */
  readonly machinePreparations: MachinePreparationsService;
  /** Work waiting for a machine (ADR 0258), the demand machine rules read. */
  readonly placementWaits: PlacementWaitsService;
  /** Moves the work of lost disposable machines (ADR 0190). */
  readonly nodeRecovery: NodeRecoveryService;
  readonly connections?: ConnectionsService;
  readonly connectionAdmission?: ConnectionAdmissionService;
  readonly connectionBroker?: ConnectionBroker;
  readonly connectionGrants?: ConnectionCapabilityGrantsService;
  /** Git smart HTTP for sandboxes, authorized by session grants (ADR 0175). */
  readonly gitGateway?: GitGatewayService;
  /** A workspace's base over Git, served by Work itself (ADR 0353). */
  readonly workspaceCheckouts: WorkspaceCheckoutsService;
  /** Models through the gateway for sandbox harnesses (ADR 0180). */
  readonly modelGateway?: ModelGatewayService;
  /** HTTP APIs through the gateway for code in sandboxes (ADR 0212). */
  readonly httpGateway?: HttpGatewayService;
  /** Workspaces at a ref of a project's linked remote (ADR 0178). */
  readonly sessionWorkspaces: SessionWorkspaces;
  /** Pull requests from a chat's or a proposal's checkout (ADR 0345). */
  readonly pullRequests: PullRequestsService;
  /** Committed `.work/roles/*.json` and their expansion into identities (ADR 0055). */
  readonly roles: RolesService;
  /** Stock `user → roles + grants` per project (ADR 0055). */
  readonly memberships: MembershipsService;
  /** The documents surface: program (git) + project store (ADR 0055). */
  readonly documents: DocumentsService;
  readonly privateState: PrivateStateService;
  readonly privateWorkflows: PrivateWorkflowsService;
  /** Propose-a-change: member edits as branches/PRs on their behalf (ADR 0055). */
  readonly proposals: ProposalsService;
  /** Whether proposals can open pull requests (a code host is configured). */
  readonly proposalsOpenPullRequests: boolean;
  /** Publications: documents served to an audience at a stable URL (ADR 0055). */
  readonly publications: PublicationsService;
  readonly tenantPolicies: TenantPoliciesService;
  readonly retention: RetentionService;
  /** Keeps each project's origin to what something still reaches (ADR 0376). */
  readonly originCompaction: OriginCompactionService;
  readonly plugins?: PluginsService;
  readonly secrets?: SecretsService;
  /** Members' own logins and files for their own chats (ADR 0184). */
  readonly personalEnvironments: PersonalEnvironmentService;
  readonly runPluginsLoader: RunPluginsLoader;
  private connectionProviderRegistry?: ConnectionProviderRegistry;
  /** A project member's current identity: the host's resolver, else stock memberships. */
  private readonly resolveMember: (args: {
    tenantId: string;
    projectId: string;
    externalUserId: string;
  }) => Promise<Identity | null>;
  readonly devSandboxes?: DevSandboxService;
  readonly agentContext?: AgentContextService;
  readonly agentSessions?: AgentSessionsService;
  readonly sessionMailboxes?: SessionMailboxesService;
  /** Durable transcript replication outbox, drained by the embedding host. */
  readonly sessionSync?: SessionSyncService;
  readonly watchers?: WatchersService;
  /** The session operations every surface projects (ADR 0346). */
  readonly sessionOperations?: SessionOperationsService;
  /** Waits their callers left running (ADR 0347). */
  readonly sessionWaits: SessionWaitsService;
  /** Terminals people open in a chat's workspace (ADR 0209). */
  readonly sessionTerminals?: SessionTerminalsService;
  /** Workflows' commands in chats' workspaces (ADR 0324). */
  readonly sessionExec?: SessionExecService;
  /** A project's checks of typed results before they are recorded (ADR 0359). */
  readonly resultChecks?: ResultChecksService;
  /** Previews of servers running in a chat's workspace (ADR 0209). */
  readonly sessionPreviews?: SessionPreviewsService;
  readonly apps?: AppsService;
  readonly sessionArtifacts: SessionArtifactsService;
  readonly appPolicies: AppPoliciesService;
  /** Pull requests and repositories through connections (ADR 0177). */
  readonly codeHosts: CodeHostsService;
  readonly remoteSync: RemoteSyncService;
  readonly notifications: UserNotificationsService;
  readonly appStorage: AppStorageService;
  /** Tool-kind declarations behind the per-project MCP endpoint. */
  readonly mcpToolKinds: readonly McpToolKindSpec[];
  /** The host's registered capability providers (ADR 0046). */
  readonly capabilities: CapabilityRegistry;
  /** The resolved per-project seed files, after the host's hook (ADR 0049). */
  readonly seedFiles: Record<string, string>;
  /** The resolved host-tier skill files, after the host's hook (ADR 0049). */
  readonly hostSkillFiles: Record<string, string>;

  constructor(config: CatamorphicCoreConfig) {
    // Every parameter reaches Postgres as a value it stores, on every
    // host's database.
    this.db = withStorableParameters(config.db);
    this.idlePollMs = config.idlePollMs;
    this.notifications = new UserNotificationsService(
      this.db,
      config.pushNotifications,
      config.notificationTransport,
    );
    this.projectManager = config.projectManager;
    // Doctrine resolves ONCE, at boot: every consumer below (project
    // creation, host skill discovery) sees the same host-final set (ADR 0049).
    this.seedFiles = config.projectSeeds?.({ ...SEED_SKILLS }) ?? SEED_SKILLS;
    // Imported repositories stay untouched. Offer their missing framework
    // skills through the existing host tier; project/user skills still win.
    const skillPrefix = `${PROJECT_SKILLS_DIR}/`;
    const defaultHostSkills = {
      ...Object.fromEntries(
        Object.entries(this.seedFiles)
          .filter(([file]) => file.startsWith(skillPrefix))
          .map(([file, content]) => [file.slice(skillPrefix.length), content]),
      ),
      ...HOST_SKILLS,
    };
    this.hostSkillFiles =
      config.hostSkills?.({ ...defaultHostSkills }) ?? defaultHostSkills;
    this.sandboxProvider = config.sandboxProvider
      ? instrumentSandboxProvider(config.sandboxProvider)
      : undefined;
    this.pluginResolver = config.pluginResolver;
    this.devSandboxes = this.sandboxProvider
      ? new DevSandboxService({
          projectManager: this.projectManager,
          provider: this.sandboxProvider,
          store: new DbSandboxStore(this.db),
        })
      : undefined;

    this.appPolicies = new AppPoliciesService(this.db);
    this.sessionArtifacts = new SessionArtifactsService(
      this.db,
      this.projectManager,
      config.appBundleStore,
    );
    this.apps =
      this.sandboxProvider && this.devSandboxes && config.appBundleStore
        ? new AppsService(this.db, {
            projectManager: this.projectManager,
            devSandboxes: this.devSandboxes,
            provider: this.sandboxProvider,
            bundleStore: config.appBundleStore,
            policies: this.appPolicies,
            maxBundleBytes: config.maxAppBundleBytes,
            artifacts: this.sessionArtifacts,
            // Constructed later in this constructor; resolved per call.
            projectEnvironments: {
              list: (args) => this.projectEnvironments.list(args),
            },
          })
        : undefined;

    const sessionDeliveryCapability: CapabilityProviderRuntime = {
      name: "catamorphic.sessions",
      description:
        "Read and act on chats; deliver messages to a chat by id or by a workflow key",
      calls: {
        // Every session operation, by its workflow name (ADR 0346).
        ...Object.fromEntries(
          SESSION_OPERATION_NAMES.map((operation) => [
            sessionOperationHostName(operation),
            async (
              context: import("./services/capability-providers.js").HostCallContext,
              args: unknown,
            ) => {
              if (!this.sessionOperations)
                throw new Error("Coding agents are not configured");
              const origin = await this.workflowSessionOrigin(context);
              requireAttemptTime(context);
              return this.sessionOperations.execute({
                identity: context.caller,
                projectId: context.projectId,
                operation,
                signal: context.signal,
                args,
                ...origin,
              });
            },
          ]),
        ),
        stop: async (context, args) => {
          const origin = await this.workflowSessionOrigin(context);
          requireAttemptTime(context);
          const watcher =
            origin.author.kind === "workflow"
              ? origin.author.watcher
              : undefined;
          if (!watcher || !this.sessionOperations)
            throw new Error(
              "Only a temporary workflow can stop its own activation",
            );
          return this.sessionOperations.execute({
            identity: context.caller,
            projectId: context.projectId,
            operation: "session_stop_watcher",
            signal: context.signal,
            ...origin,
            args: {
              ...(args && typeof args === "object" ? args : {}),
              sessionId: watcher.sessionId,
              watcherId: watcher.id,
            },
          });
        },
        // A command in a chat's workspace (ADR 0324); one that outlives
        // the attempt parks the step until it ends.
        exec: async (context, args) => {
          if (!this.sessionExec)
            throw new Error("Coding agents are not configured");
          const origin = await this.workflowSessionOrigin(context);
          requireAttemptTime(context);
          return this.sessionExec.execute({
            caller: context.caller,
            projectId: context.projectId,
            runId: context.runId,
            author: origin.author,
            causation: origin.causation,
            signal: context.signal,
            deadlineAt: context.deadlineAt,
            args,
          });
        },
        // A run refuses the result its event asks about (ADR 0359): only
        // one that event started, while the submission waits for it.
        refuseResult: async (context, args) => {
          if (!this.resultChecks)
            throw new Error("Coding agents are not configured");
          requireAttemptTime(context);
          return this.resultChecks.refuse({
            projectId: context.projectId,
            runId: context.runId,
            args,
          });
        },
        deliver: async (context, args) => {
          if (!this.agentSessions) {
            throw new Error("Coding agents are not configured");
          }
          const input = parseChatDelivery(args);
          const origin = await this.workflowSessionOrigin(context);
          requireAttemptTime(context);
          const idempotencyKey =
            input.idempotencyKey ??
            defaultDeliveryKey({
              runId: context.runId,
              chat: "sessionId" in input ? input.sessionId : input.key,
              content: input.content,
            });
          const message = {
            content: input.content,
            signal: context.signal,
            author: origin.author,
            mode: input.mode,
            ...(input.attention ? { attention: input.attention } : {}),
            idempotencyKey,
            causation: origin.causation,
            // A chat a workflow keeps alerts its people when the turn settles.
            ...(input.notification || "key" in input
              ? { alert: input.notification ?? {} }
              : {}),
          };
          const nameApprovers = async (owner: Identity, sessionId: string) => {
            const approvers = input.approvers;
            if (!approvers || !this.agentSessions) return;
            for (const member of approvers.members ?? [])
              if (
                !(await this.resolveMember({
                  tenantId: owner.tenantId,
                  projectId: context.projectId,
                  externalUserId: member,
                }))
              )
                throw new Error(
                  `Approver ${member} is not a member of this project`,
                );
            requireAttemptTime(context);
            await this.agentSessions.setApprovers({
              identity: owner,
              projectId: context.projectId,
              sessionId,
              approvers,
              signal: context.signal,
            });
          };
          if ("sessionId" in input) {
            await nameApprovers(context.caller, input.sessionId);
            requireAttemptTime(context);
            const receipt = await this.agentSessions.deliver(
              context.caller,
              context.projectId,
              input.sessionId,
              {
                ...message,
                ...(input.workspace ? { workspace: input.workspace } : {}),
              },
            );
            return {
              ...receipt,
              sessionId: input.sessionId,
              sessionCreated: false,
            };
          }
          // A chat named by key belongs to whoever the automation serves;
          // the key belongs to the project, so every automation in it
          // reaches the same chat (ADR 0173).
          const run = await this.db
            .selectFrom("workflow_runs")
            .select("workflow_enablement_id")
            .where("id", "=", context.runId)
            .executeTakeFirst();
          const enablement = run?.workflow_enablement_id
            ? await this.db
                .selectFrom("workflow_enablements")
                .select(["owner_kind", "owner_external_user_id"])
                .where("id", "=", run.workflow_enablement_id)
                .executeTakeFirstOrThrow()
            : undefined;
          const owner = await chatOwner({
            caller: context.caller,
            projectId: context.projectId,
            audience: input.audience,
            enablement,
            resolveMember: this.resolveMember,
          });
          // Placed by its own Environment, never the run's: the one this
          // delivery names, else the agent's preferred, else the project
          // default.
          requireAttemptTime(context);
          const chat = await this.agentSessions.chatForKey(
            owner,
            context.projectId,
            {
              key: input.key,
              signal: context.signal,
              workflowName: context.workflowName,
              ...(input.agentSlug ? { agentSlug: input.agentSlug } : {}),
              ...(input.environment ? { environment: input.environment } : {}),
              ...(input.title ? { title: input.title } : {}),
              ...(input.workspace ? { workspace: input.workspace } : {}),
              origin,
            },
          );
          requireAttemptTime(context);
          await nameApprovers(owner, chat.sessionId);
          requireAttemptTime(context);
          const receipt = await this.agentSessions.deliver(
            owner,
            context.projectId,
            chat.sessionId,
            message,
          );
          return { ...receipt, ...chat };
        },
      },
    };
    this.capabilities = new CapabilityRegistry([
      sessionDeliveryCapability,
      ...privateCustomizationHostCapabilities({
        state: () => this.privateState,
        notifications: () => this.notifications,
        workflows: () => this.privateWorkflows,
        artifacts: () => this.sessionArtifacts,
        authorizeWorkflow: (context) => this.authorizeWorkflowHostCall(context),
      }),
      environmentsCapability({
        // Constructed further down; resolved per call.
        machinePreparations: () => this.machinePreparations,
        authorize: (context) => this.authorizeWorkflowHostCall(context),
      }),
      eventsCapability({
        db: this.db,
        // Constructed further down; resolved per call.
        events: () => this.projectEvents,
        triggers: () => this.triggers,
        maxPayloadBytes: () => this.webhooks.maxBodyBytes,
        authorize: (context) => this.authorizeWorkflowHostCall(context),
      }),
      secretsCapability({
        // Constructed further down; resolved per call.
        secrets: () => this.secrets,
        ...(config.memberIdForEmail
          ? { memberIdForEmail: config.memberIdForEmail }
          : {}),
      }),
      ...(config.capabilityProviders ?? []),
    ]);
    this.projects = new ProjectsService(
      this.db,
      this.projectManager,
      config.projectHooks,
      {
        seedFiles: this.seedFiles,
        // Constructed later; read per call.
        storeHostSecrets: (args) => {
          if (!this.secrets) throw new Error("Project secrets are unavailable");
          return this.secrets.storeHostValues(args);
        },
      },
    );
    this.projectEvents = new ProjectEventsService(this.db, this.wakeups);
    this.webhooks = new WebhooksService(this.db, {
      events: this.projectEvents,
      ...(config.webhooks?.maxBodyBytes !== undefined
        ? { maxBodyBytes: config.webhooks.maxBodyBytes }
        : {}),
      secretValue: async ({ projectId, name }) => {
        const project = await this.db
          .selectFrom("projects")
          .select("tenant_id")
          .where("id", "=", projectId)
          .executeTakeFirst();
        return project && this.secrets
          ? this.secrets.value({
              tenantId: project.tenant_id,
              projectId,
              name,
            })
          : undefined;
      },
    });
    this.projectEventMonitors = new ProjectEventMonitorsService(
      this.db,
      this.wakeups,
    );
    this.appStorage = new AppStorageService(this.db);
    this.projectEventSources = config.projectEventSources ?? [];
    this.workflows = new WorkflowsService(this.projectManager, this.projects);
    this.projectEnvironments = new ProjectEnvironmentsService(
      this.db,
      this.projectManager,
    );
    this.executionAllocations = new ExecutionAllocationsService(this.db, {
      ...(config.allocationPlaced ? { placed: config.allocationPlaced } : {}),
    });
    this.placementWaits = new PlacementWaitsService(this.db, this.wakeups);
    this.sessionWaits = new SessionWaitsService(this.db);
    this.clientRunners = config.clientExecution
      ? new ClientRunnersService(
          this.db,
          this.projectEnvironments,
          config.transfers,
        )
      : undefined;
    const clientRunners = this.clientRunners;
    this.executionEnvironments = new ExecutionEnvironmentsService(
      this.projectEnvironments,
      config.environmentProvider,
      clientRunners
        ? {
            // A member's own machine is no host's node: any host runs its
            // chats while its runner's lease is live (ADR 0192).
            // Connected or not: nothing else can be said of it here, and
            // admission judges its requirements against the binding.
            get: async (args) => {
              const binding = await clientRunners.binding(args);
              return binding ? { kind: "placed", binding } : { kind: "absent" };
            },
          }
        : undefined,
      {
        gatewayHosts: config.gatewayHosts ?? [],
        ...(config.placementWaitMinutes !== undefined
          ? { defaultWaitMinutes: config.placementWaitMinutes }
          : {}),
      },
    );
    this.workspaceCheckouts = new WorkspaceCheckoutsService(this.db, {
      projectManager: this.projectManager,
    });
    const cacheStore = config.caches?.store;
    const transfers = config.transfers;
    if (cacheStore && !transfers)
      throw new Error(
        "A cache store needs transfers: where machines stream archives to and from this host",
      );
    this.transfers = transfers;
    this.cacheArchives =
      cacheStore && transfers
        ? new CacheArchivesService({
            db: this.db,
            store: cacheStore,
            transfers,
          })
        : undefined;
    this.cacheFills = new CacheFillsService({
      ...(this.cacheArchives ? { archives: this.cacheArchives } : {}),
      ...(config.caches?.machineAdmits
        ? { machineAdmits: config.caches.machineAdmits }
        : {}),
      db: this.db,
      projectManager: this.projectManager,
      projectEnvironments: this.projectEnvironments,
      executionEnvironments: this.executionEnvironments,
      // Constructed further down; resolved per call.
      secrets: () => this.secrets,
      // A fill's sandbox fetches its base where a chat's does (ADR 0366).
      checkoutGateway: (args) => {
        const gateway = config.gatewayUrl?.(args)?.replace(/\/+$/, "");
        return gateway
          ? { checkouts: this.workspaceCheckouts, url: `${gateway}/checkout` }
          : undefined;
      },
      retentionDays: config.caches?.retentionDays ?? 30,
    });
    this.machinePreparations = new MachinePreparationsService({
      db: this.db,
      cacheFills: this.cacheFills,
      executionEnvironments: this.executionEnvironments,
      executionAllocations: this.executionAllocations,
    });
    this.agentCapabilities = new AgentCapabilitiesService({
      db: this.db,
      hostId: config.workerNode?.id ?? config.hostId,
      allocations: this.executionAllocations,
      environments: this.executionEnvironments,
      options: {
        ...config.agentCapabilities,
        capabilities: [
          ...privateCustomizationAgentCapabilities({
            state: () => this.privateState,
            notifications: () => this.notifications,
            workflows: () => this.privateWorkflows,
            artifacts: () => this.sessionArtifacts,
            authorizeWorkflow: (context) =>
              this.authorizeWorkflowHostCall(context),
          }),
          ...(config.agentCapabilities?.capabilities ?? []),
        ],
      },
      resolveMemberIdentity: config.resolveMemberIdentity,
      // Constructed below; read at call time.
      memberRoles: (args) => this.memberships.describeMember(args),
      sessionSandboxing: async (args) =>
        this.agentSessions?.agentSandboxing(args),
    });
    const connectionProviders = config.connectionProviders ?? [];
    const credentialVault = config.credentialVault;
    if (connectionProviders.length > 0 && !credentialVault) {
      throw new Error(
        "credentialVault is required when connectionProviders are configured",
      );
    }
    const providers = new ConnectionProviderRegistry(connectionProviders);
    const executionJobs = new ExecutionJobsService(
      this.db,
      config.workerNode,
      this.wakeups,
    );
    if (connectionProviders.length > 0 && credentialVault) {
      const hostBindings = config.connectionBindings;
      this.connections = new ConnectionsService({
        db: this.db,
        jobs: executionJobs,
        vault: credentialVault,
        providers,
        ...(config.resolveMemberIdentity
          ? { resolveMemberIdentity: config.resolveMemberIdentity }
          : {}),
        // Committed bindings are read with the Environment they belong to
        // (ADR 0172); a host may add its own aliases beside them, and a
        // committed alias wins over a host one of the same name.
        bindings: async ({ identity, projectId, environment }) => {
          const [definition, host] = await Promise.all([
            this.projectEnvironments.get({
              identity,
              projectId,
              name: environment,
            }),
            hostBindings?.({
              tenantId: identity.tenantId,
              projectId,
              environment,
            }),
          ]);
          return { ...host, ...definition?.connections };
        },
        onMemberConnectionReady: async (identity) => {
          if (this.workflowEnablements) {
            await this.workflowEnablements.reenableEligibleForMember({
              identity,
            });
          }
        },
        onConnectionUnavailable: async ({ identity, connectionId }) => {
          if (this.workflowEnablements) {
            await this.workflowEnablements.recheckConnection({
              identity,
              connectionId,
            });
          }
        },
      });
      this.connectionAdmission = new ConnectionAdmissionService(
        this.connections,
      );
      this.connectionBroker = new ConnectionBroker(
        this.connections,
        providers,
        this.executionAllocations,
        () => this.workflowEnablements,
        {
          guards: config.connectionGuards ?? [],
          ...(config.resolveMemberIdentity
            ? { resolveMemberIdentity: config.resolveMemberIdentity }
            : {}),
          ...(config.connectionGuardTimeoutMs
            ? { guardTimeoutMs: config.connectionGuardTimeoutMs }
            : {}),
          approve: async (request) =>
            (await this.agentSessions?.askApproval({
              sessionId: request.sessionId,
              title: request.title,
              description: request.description,
              origin: {
                kind: "host",
                id: request.server,
                displayName: "Connection gateway",
              },
              approval: {
                action: `${request.server} · ${request.tool}`,
                details: request.description,
                tool: {
                  server: request.server,
                  name: request.tool,
                  input: JSON.parse(JSON.stringify(request.input)),
                },
              },
            })) ?? "deny",
          sessionOwner: async (sessionId) =>
            (
              await this.db
                .selectFrom("agent_sessions")
                .select("external_user_id")
                .where("id", "=", sessionId)
                .where("status", "=", "active")
                .executeTakeFirst()
            )?.external_user_id,
          sessionSandboxing: async (sessionId) => {
            const session = await this.db
              .selectFrom("agent_sessions")
              .select("project_id")
              .where("id", "=", sessionId)
              .executeTakeFirst();
            return session
              ? this.agentSessions?.agentSandboxing({
                  projectId: session.project_id,
                  sessionId,
                })
              : undefined;
          },
          projectRemote: async ({ tenantId, projectId }) =>
            (
              await this.db
                .selectFrom("projects")
                .select("remote_url")
                .where("id", "=", projectId)
                .where("tenant_id", "=", tenantId)
                .executeTakeFirst()
            )?.remote_url,
        },
      );
      this.connectionGrants = new ConnectionCapabilityGrantsService(
        this.db,
        this.executionAllocations,
      );
      this.connectionProviderRegistry = providers;
      this.gitGateway = new GitGatewayService({
        db: this.db,
        grants: this.connectionGrants,
        allocations: this.executionAllocations,
        broker: this.connectionBroker,
        providers,
        connections: this.connections,
      });
      this.modelGateway = new ModelGatewayService({
        store: dbModelGatewayStore(this.db),
        broker: this.connectionBroker,
        rewrites: config.modelRequestRewrites ?? [],
        ...(config.connectionGuardTimeoutMs
          ? { rewriteTimeoutMs: config.connectionGuardTimeoutMs }
          : {}),
      });
      this.httpGateway = new HttpGatewayService({
        store: dbHttpGatewayStore(this.db),
        broker: this.connectionBroker,
      });
    }
    this.codeHosts = new CodeHostsService({
      db: this.db,
      projectManager: this.projectManager,
      projects: this.projects,
      hosts: config.codeHosts ?? [],
      providers,
      ...(this.connections ? { connections: this.connections } : {}),
    });
    // Provider-agnostic remote sync (ADR 0044): credentials come from the
    // connection that backs the origin (ADR 0177).
    this.remoteSync = new RemoteSyncService(
      this.db,
      this.projectManager,
      this.codeHosts,
      (input) => this.published(input),
    );
    this.pullRequests = new PullRequestsService(this.codeHosts, {
      ...(this.connections
        ? {
            audit: (event) =>
              this.connections
                ? this.connections.audit(event)
                : Promise.resolve(),
          }
        : {}),
    });
    this.sessionWorkspaces = new SessionWorkspaces({
      projectManager: this.projectManager,
      origin: (input) => this.remoteSync.origin(input),
      history: (input) =>
        baseHistoryOf({
          db: this.db,
          projectManager: this.projectManager,
          ...input,
        }),
      // Constructed later, with the connection providers; read per call.
      bindingCredentials: (input) =>
        this.connectionBroker?.mirrorCredentials(input) ??
        Promise.resolve(undefined),
      recordedSessions: ({ sessionIds }) =>
        recordedSessions({ db: this.db, sessionIds }),
    });
    this.deployment = new DeploymentService(
      this.projectManager,
      (input) => this.published(input),
      (input) =>
        followedRepository({
          db: this.db,
          projectManager: this.projectManager,
          ...input,
        }),
    );
    this.deploymentArtifacts = new DeploymentArtifactsService(this.db);
    this.deploymentRuntime = this.sandboxProvider
      ? new DeploymentRuntimeService(
          new KyselyDeploymentRuntimeStore(this.db),
          {
            provider: this.sandboxProvider,
            artifacts: this.deploymentArtifacts,
            maxConcurrency: config.deploymentRuntime?.maxConcurrency,
            autoStopMinutes: config.deploymentRuntime?.autoStopMinutes,
          },
        )
      : undefined;
    // Read at call time: memberships are constructed further down.
    this.resolveMember =
      config.resolveMemberIdentity ??
      ((args) => this.memberships.identityFor(args));
    this.retention = new RetentionService(this.db, config.retention);
    this.originCompaction = new OriginCompactionService(this.db, {
      projectManager: this.projectManager,
      ...(config.originCompaction ? { config: config.originCompaction } : {}),
    });
    const executionWorker = new ExecutionWorkerService(
      executionJobs,
      this.retention,
      this.db,
      { wakeups: this.wakeups, idlePollMs: config.idlePollMs },
    );
    const runtimeEvents = new RuntimeEventsService(this.db);
    const rateReservations = new RateReservationsService(this.db);
    this.tenantPolicies = new TenantPoliciesService(this.db);

    if (this.pluginResolver) {
      this.plugins = new PluginsService(
        this.db,
        this.pluginResolver,
        this.capabilities.names,
      );
    }
    // Secrets exist independently of plugins: a project declares its own with
    // `defineSecrets` in code, and plugins may declare additional ones.
    this.secrets = new SecretsService({
      db: this.db,
      ...(this.plugins ? { plugins: this.plugins } : {}),
      projectDeclarations: (args) =>
        args.purpose === "run"
          ? this.workflows.declaredSecretsForRun(args)
          : this.workflows.listDeclaredSecrets(args),
      ...(config.credentialVault ? { vault: config.credentialVault } : {}),
      environments: this.projectEnvironments,
      isMember: async (args) => {
        const member = await this.resolveMember(args);
        return member !== null && mayUseProject(member, args.projectId);
      },
    });
    this.personalEnvironments = new PersonalEnvironmentService({
      db: this.db,
      ...(config.credentialVault ? { vault: config.credentialVault } : {}),
      environments: this.projectEnvironments,
    });
    this.runPluginsLoader = new RunPluginsLoader(
      this.secrets,
      this.plugins && this.pluginResolver
        ? { plugins: this.plugins, resolver: this.pluginResolver }
        : undefined,
      this.capabilities,
    );
    if (this.plugins && this.pluginResolver) {
      this.agentContext = new AgentContextService(
        this.plugins,
        this.pluginResolver,
      );
    }

    const coordinator = new RunCoordinator(this.db, executionJobs);
    this.nodeRecovery = new NodeRecoveryService({
      db: this.db,
      environments: this.executionEnvironments,
      allocations: this.executionAllocations,
      coordinator,
      connections: this.connectionAdmission,
      waits: this.placementWaits,
      // Read at call time: memberships are constructed further down.
      resolveOwner: (args) => this.resolveMember(args),
    });
    executionWorker.registerAllocationMaintenance({
      handler: async (args) => {
        try {
          await this.nodeRecovery.reconcileWorkflowWaits(args);
        } finally {
          // A settled run frees its key; the sweep starts any queued run
          // whose turn came while no job settled here (ADR 0325).
          await this.runs.startQueuedRuns(args);
        }
      },
    });
    executionWorker.registerExhaustedHandler((args) =>
      coordinator.handleExhaustedJob(args),
    );
    this.runs = new RunsService(this.db, {
      privateSource: (input) => this.sessionArtifacts.privateSource(input),
      // Read at call time: memberships are constructed further down.
      resolveOwner: (args) => this.resolveMember(args),
      appPolicies: this.appPolicies,
      projectManager: this.projectManager,
      sandboxProvider: this.sandboxProvider,
      devSandboxes: this.devSandboxes,
      runPluginsLoader: this.runPluginsLoader,
      deploymentArtifacts: this.deploymentArtifacts,
      deploymentRuntime: this.deploymentRuntime,
      deploymentRuntimeOptions: config.deploymentRuntime,
      executionJobs,
      executionEnvironments: this.executionEnvironments,
      executionAllocations: this.executionAllocations,
      cacheFills: this.cacheFills,
      connectionAdmission: this.connectionAdmission,
      executionWorker,
      runtimeEvents,
      coordinator,
      tenantPolicies: this.tenantPolicies,
      workflowEnablements: () => this.workflowEnablements,
      // Read at call time: triggers are constructed further down.
      hostOnlyKind: (kind) => this.triggers?.isHostOnlyKind(kind) === true,
    });
    // A machine gave room back (its cleanup destroyed a released
    // workspace): queued runs that found no room are tried now, not at
    // their backoff (ADR 0325). One pass at a time; a hint that comes
    // during one asks for another, as the room it tells of may be newer
    // than what that pass read.
    const roomPass = { running: false, again: false };
    const tryWaitingRuns = (): void => {
      if (roomPass.running) {
        roomPass.again = true;
        return;
      }
      roomPass.running = true;
      void this.runs
        .startQueuedRuns({ roomFreed: true })
        .catch((error: unknown) =>
          console.warn(
            "[catamorphic] Queued runs waiting for room were not tried at once",
            error,
          ),
        )
        .finally(() => {
          roomPass.running = false;
          if (!roomPass.again) return;
          roomPass.again = false;
          tryWaitingRuns();
        });
    };
    this.wakeups.subscribe("capacity", tryWaitingRuns);
    const hostCallFollowers = new HostCallFollowers();
    hostCallFollowers.register({
      prefix: SESSION_EXEC_WAIT_PREFIX,
      follower: (args) => {
        if (!this.sessionExec)
          return Promise.resolve({
            status: "failed" as const,
            error: "Coding agents are not configured",
          });
        return this.sessionExec.follow(args);
      },
    });
    new BoundaryExecutionHandler(this.db, {
      coordinator,
      worker: executionWorker,
      hostCallFollowers,
      rateReservations,
      tenantPolicies: this.tenantPolicies,
      invokeRuntime: (args) =>
        this.runs.invokeProductionRuntime({
          ...args,
          allocationId: requireAllocationId(args.allocationId),
        }),
      resolveChild: (args) => this.runs.resolveProductionWorkflow(args),
      callHost: (args) =>
        executeHostCall(
          { documents: this.documents, capabilities: this.capabilities },
          args,
        ),
      ...(this.connectionBroker
        ? {
            callConnection: (args: {
              signal: AbortSignal;
              deadlineAt: string;
              caller: Identity;
              allocationId: string;
              alias: string;
              action: string;
              input: Json;
            }) =>
              this.connectionBroker!.invoke({
                identity: args.caller,
                allocationId: args.allocationId,
                alias: args.alias,
                action: args.action,
                input: args.input,
                caller: "workflow",
                signal: args.signal,
                deadlineAt: args.deadlineAt,
              }),
            parkConnectionCall: (args: {
              caller: Identity;
              projectId: string;
              workflowRunId: string;
              workflowStepAttemptId: string;
              executionJobId: string;
              allocationId: string;
              alias: string;
              connectionId: string;
            }) =>
              this.connections!.parkWorkflowRequirement({
                identity: args.caller,
                projectId: args.projectId,
                workflowRunId: args.workflowRunId,
                workflowStepAttemptId: args.workflowStepAttemptId,
                executionJobId: args.executionJobId,
                allocationId: args.allocationId,
                alias: args.alias,
                connectionId: args.connectionId,
              }),
          }
        : {}),
    });
    new BatchExecutionHandler(this.db, {
      coordinator,
      jobs: executionJobs,
      rateReservations,
      worker: executionWorker,
      invokeRuntime: (args) =>
        this.runs.invokeProductionRuntime({
          ...args,
          allocationId: requireAllocationId(args.allocationId),
        }),
    });
    this.mcpToolKinds = config.mcpToolKinds ?? [];
    const registeredKinds = new Set(
      (config.triggerKinds ?? []).map((kind) => kind.name),
    );
    for (const spec of this.mcpToolKinds) {
      if (!registeredKinds.has(spec.kind)) {
        throw new Error(
          `mcpToolKinds names trigger kind '${spec.kind}', which is not in triggerKinds`,
        );
      }
    }
    this.triggers = new TriggersService(this.db, {
      privateSource: (input) => this.sessionArtifacts.privateSource(input),
      kinds: config.triggerKinds ?? [],
      mcpToolKinds: this.mcpToolKinds,
      projectManager: this.projectManager,
      runs: this.runs,
      workflowEnablements: () => this.workflowEnablements,
    });
    this.workflowEnablements = new WorkflowEnablementsService(this.db, {
      executionEnvironments: this.executionEnvironments,
      connectionAdmission: this.connectionAdmission,
      resolveTarget: (args) => this.runs.resolveEnablementTarget(args),
      ensureTriggerDefinitions: async (args) => {
        await this.triggers.listAtCommit({
          identity: args.identity,
          projectId: args.projectId,
          workflowName: args.workflowName,
          commitSha: args.commitSha,
          remoteBranch: args.remoteBranch,
          environment: args.environment,
        });
      },
      assertWorkflowAccess: (args) =>
        assertScopeAllowsWorkflow({
          db: this.db,
          policies: this.appPolicies,
          ...args,
        }),
      resolveMemberIdentity: this.resolveMember,
      // Constructed later; read per call.
      onConsented: (input) => this.publishedRevisions.retryAfterConsent(input),
      events: this.projectEvents,
      notifications: this.notifications,
      automationManagers: (input) => this.automationManagers(input),
    });
    this.schedules = new SchedulesService(this.db, this.triggers);

    this.skills = new SkillsService(this.db, this.projectManager, {
      hostSkills: this.hostSkillFiles,
      ...(config.userSkills ? { userSkills: config.userSkills } : {}),
    });
    // Committed project agent definitions (ADR 0050). The "e2e-fake" kind
    // is a desktop test seam, accepted only under the e2e flag — mirroring
    // how the desktop swaps in its fake harness and pick-folder stub.
    this.agentDefinitions = new AgentDefinitionsService(
      this.db,
      this.projectManager,
      { allowE2eFake: process.env.CATAMORPHIC_E2E_FAKE_AGENT === "1" },
    );
    this.roles = new RolesService(this.db, this.projectManager);
    this.memberships = new MembershipsService(this.db, this.roles);
    // An event whose emitter waits for the runs it starts (ADR 0355): a
    // workspace's setup, a revision's deploy.
    // A run of a waited event nobody waits for any more (ADR 0381),
    // cancelled by the event's emitter or, failing that, the dispatcher.
    this.cancelWaitedRun = async ({ tenantId, runId, reason }) => {
      await coordinator.cancel({
        identity: { tenantId, externalUserId: PROJECT_PRINCIPAL_ID },
        runId,
        reason,
      });
    };
    this.waitedEvents = new WaitedEventsService({
      db: this.db,
      triggers: this.triggers,
      cancelRun: this.cancelWaitedRun,
      wakeups: this.wakeups,
      makeRunAvailable: (input) => executionJobs.makeRunAvailable(input),
    });
    const waitedEvents = this.waitedEvents;
    this.publishedRevisions = new PublishedRevisionsService({
      db: this.db,
      enablements: this.workflowEnablements,
      runs: () => this.runs,
      // A deploy is delivered at the revision it publishes: its bindings
      // are read there, on the published branch.
      boundWorkflows: ({ tenantId, projectId, commitSha, kind, payload }) =>
        this.triggers.workflowsBoundAtCommit({
          identity: { tenantId, externalUserId: FOLLOW_ACTOR },
          projectId,
          commitSha,
          remoteBranch: PUBLISHED_BRANCH,
          kind,
          payload,
        }),
      recordEvent: (input) => waitedEvents.record(input),
      readManifest: async ({ tenantId, projectId, commitSha }) => {
        const repo = await this.projectManager.openPublished({
          tenantId,
          projectId,
        });
        try {
          return await readProgramFile(repo, commitSha, PROJECT_MANIFEST_PATH);
        } finally {
          await repo.dispose();
        }
      },
      publishedHead: async ({ tenantId, projectId }) => {
        const remote = this.projectManager.remoteBackend;
        if (!remote) return null;
        // An origin without `main` answers null itself. A read that fails
        // is thrown: taken for "no main", the revision would be dropped
        // without a word and no automation would follow it.
        return remote.withOrigin(tenantId, projectId, (origin) =>
          origin.resolveRef("refs/heads/main"),
        );
      },
      notifications: this.notifications,
      automationManagers: (input) => this.automationManagers(input),
      wakeups: this.wakeups,
    });
    this.documents = new DocumentsService(this.db, {
      projectManager: this.projectManager,
      ...(config.documentBlobStore
        ? { blobStore: config.documentBlobStore }
        : {}),
    });
    this.privateState = new PrivateStateService(this.documents);
    this.privateWorkflows = new PrivateWorkflowsService(this.db, {
      artifacts: this.sessionArtifacts,
      enablements: this.workflowEnablements,
      runs: this.runs,
    });
    this.publications = new PublicationsService(this.db);
    this.proposalsOpenPullRequests = this.codeHosts.available;
    this.proposals = new ProposalsService(
      this.db,
      this.projectManager,
      this.codeHosts,
      this.pullRequests,
    );

    if (config.codingAgent) {
      if (!config.hostId) {
        throw new Error("hostId is required when codingAgent is configured");
      }
      const codingAgents = isCodingAgentRegistry(config.codingAgent)
        ? config.codingAgent
        : singleAgentRegistry(config.codingAgent);
      this.agentSessions = new AgentSessionsService(this.db, {
        agentCapabilities: this.agentCapabilities,
        // A project automation bound to the request event (ADR 0352).
        requestListeners: ({ executor, projectId, event }) =>
          this.triggers.projectListens({
            executor,
            projectId,
            kind: REQUEST_OPENED_EVENT,
            payload: event,
          }),
        hostId: config.hostId,
        workerNode: config.workerNode,
        wakeups: this.wakeups,
        idlePollMs: config.idlePollMs,
        ...(config.reshapeWaitMinutes !== undefined
          ? { reshapeWaitMinutes: config.reshapeWaitMinutes }
          : {}),
        projectManager: this.projectManager,
        codingAgents,
        nativeAgentCheckout: config.nativeAgentCheckout,
        executionEnvironments: this.executionEnvironments,
        executionAllocations: this.executionAllocations,
        cacheFills: this.cacheFills,
        connectionAdmission: this.connectionAdmission,
        connectionGrants: this.connectionGrants,
        connectionMcpUrl: config.connectionMcpUrl,
        workspaces: this.sessionWorkspaces,
        checkouts: this.workspaceCheckouts,
        pullRequests: this.pullRequests,
        personalEnvironments: this.personalEnvironments,
        secrets: this.secrets,
        ...(config.gatewayUrl
          ? {
              sandboxGateway: {
                url: (args: { projectId: string; sessionId: string }) =>
                  config.gatewayUrl?.(args),
                remoteBaseUrls: (providerKind: string) =>
                  this.connectionProviderRegistry?.get(providerKind)?.git
                    ?.remoteBaseUrls,
                modelApi: (providerKind: string) =>
                  this.connectionProviderRegistry?.get(providerKind)?.model
                    ?.api,
                servesHttp: (providerKind: string) =>
                  this.connectionProviderRegistry?.get(providerKind)?.http !==
                  undefined,
                turnUsage: async (args: {
                  sessionId: string;
                  turnId: string;
                }) => this.modelGateway?.sessionUsage(args),
              },
            }
          : {}),
        plugins: this.plugins,
        pluginResolver: this.pluginResolver,
        ...(config.onToolAlwaysAllowed
          ? { onToolAlwaysAllowed: config.onToolAlwaysAllowed }
          : {}),
        onTurnSettled: async (event) => {
          if (
            event.status === "completed" ||
            event.status === "awaiting_input" ||
            (event.status === "failed" && !event.interrupted) ||
            event.notification
          ) {
            await this.notifications
              .publish({
                identity: event.identity,
                projectId: event.projectId,
                sessionId: event.sessionId,
                kind: event.retrying
                  ? "agent_reconnecting"
                  : event.status === "awaiting_input"
                    ? "agent_question"
                    : event.status === "failed"
                      ? "agent_failed"
                      : "agent_completed",
                title: event.retrying
                  ? "An agent lost its connection"
                  : event.status === "awaiting_input"
                    ? "An agent needs your input"
                    : event.status === "failed"
                      ? "An agent run failed"
                      : (event.notification?.title ?? "An agent finished"),
                body: event.retrying
                  ? "Retrying automatically. Open the chat to check progress."
                  : event.status === "awaiting_input"
                    ? "Open the chat to answer the question."
                    : event.status === "failed"
                      ? "Open the chat to see what went wrong."
                      : (event.notification?.body ??
                        "Open the chat to see the result."),
                route: `/?project=${encodeURIComponent(event.projectId)}&session=${encodeURIComponent(event.sessionId)}`,
                collapseKey: `agent-turn:${event.turnId ?? event.messageId}:${event.retrying ? "reconnecting" : event.status}`,
              })
              .catch(() => {
                // Notification delivery is additive. A transient failure must
                // never suppress the host's existing settled-turn hook.
              });
          }
          // A turn that waits on its person has not settled: the host's
          // settled-turn hook (sync, releasing what the turn held) is not
          // told, only the chat's people (ADR 0346).
          if (event.status !== "awaiting_input")
            await config.onAgentTurnSettled?.(event);
        },
        standingAgentPrompt: config.standingAgentPrompt,
        ...(config.sessionUrl ? { sessionUrl: config.sessionUrl } : {}),
        mcpToolNames: (identity, projectId) =>
          this.triggers.mcpToolNames({ identity, projectId }),
        appPolicies: this.appPolicies,
      });
      const chats = this.agentSessions;
      this.pullRequests.bindChats({
        record: (input) => chats.recordPullRequest(input),
      });
      this.sessionMailboxes = this.agentSessions.mailboxes;
      this.sessionSync = new SessionSyncService(this.db);
      this.watchers = new WatchersService(this.db, {
        artifacts: this.sessionArtifacts,
        projectManager: this.projectManager,
        runs: this.runs,
        triggers: this.triggers,
        workflowEnablements: this.workflowEnablements,
        events: this.projectEvents,
        monitors: this.projectEventMonitors,
        sessions: this.agentSessions,
        eventSources: this.projectEventSources,
        wakeups: this.wakeups,
      });
      const agentSessions = this.agentSessions;
      this.sessionOperations = new SessionOperationsService(
        this.db,
        agentSessions,
        {
          watchers: () => this.watchers,
          chatOwner: (input) =>
            chatOwner({
              ...input,
              enablement: undefined,
              resolveMember: this.resolveMember,
            }),
          projectManager: this.projectManager,
          bringCommit: (input) => agentSessions.bringCommit(input),
        },
      );
      this.sessionTerminals = new SessionTerminalsService({
        db: this.db,
        sessions: this.agentSessions,
      });
      this.sessionExec = new SessionExecService({
        db: this.db,
        sessions: this.agentSessions,
        projectManager: this.projectManager,
      });
      // A workspace's setup is an event project workflows bind (ADR
      // 0355): the turn waits for the runs it starts.
      const sessionExec = this.sessionExec;
      this.agentSessions.setSetupHooks({
        events: this.waitedEvents,
        end: (input) => sessionExec.endSetup(input),
      });
      // A result an agent submits is an event project workflows bind
      // too (ADR 0359): the call waits for the runs it starts.
      this.resultChecks = new ResultChecksService({
        db: this.db,
        events: this.waitedEvents,
        log: this.agentSessions.log,
      });
      this.agentSessions.setResultChecks(this.resultChecks);
      this.sessionPreviews = new SessionPreviewsService({
        db: this.db,
        sessions: this.agentSessions,
      });
      this.agentSessions.setSessionActionHandler(async (input) => {
        if (!this.sessionOperations) throw new Error("Unknown session action");
        return this.sessionOperations.execute(input);
      });
      this.agentSessions.setArchiveResourcesHandler({
        impact: async () => ({ activeProcessCount: 0 }),
        stop: (input) =>
          this.watchers?.stopForSessions(input) ?? Promise.resolve(),
      });
    }
  }
  /**
   * One pass of durable event delivery (ADR 0138, 0156): retire expired
   * watchers, then run every active workflow bound to new Project Events
   * (webhooks, chat events, polled sources). Hosts call it on a timer with
   * `startEventDispatcher`, whether or not coding agents are configured.
   */
  async dispatchEvents(input: { limit?: number } = {}): Promise<number> {
    await this.watchers?.expireDue(input);
    // Published revisions go live (ADRs 0330, 0331) and host cleanups of
    // deleted projects retry here, on whichever replica gets there first.
    const advanced = await this.publishedRevisions
      .advance()
      .catch((error: unknown) => {
        console.warn(
          "[catamorphic] Published revisions did not advance",
          error,
        );
        return 0;
      });
    const cleaned = await this.projects
      .retryCleanups()
      .catch((error: unknown) => {
        console.warn("[catamorphic] Project cleanups did not run", error);
        return 0;
      });
    // Cache fills are made as work is prepared (ADR 0372); a pass evicts
    // unused copies and removes what stopped fills left (ADR 0334).
    const filling = await this.cacheFills.dispatch().catch((error: unknown) => {
      console.warn("[catamorphic] Cache fills did not sweep", error);
      return 0;
    });
    // Machines are prepared for their Environments the same way (ADR 0360).
    const preparing = await this.machinePreparations
      .dispatch()
      .catch((error: unknown) => {
        console.warn(
          "[catamorphic] Machine preparations did not dispatch",
          error,
        );
        return 0;
      });
    return (
      advanced +
      cleaned +
      filling +
      preparing +
      (await new ProjectEventDispatcher({
        db: this.db,
        triggers: this.triggers,
        enablements: this.workflowEnablements,
        wakeups: this.wakeups,
        cancelRun: this.cancelWaitedRun,
      }).dispatch(input))
    );
  }

  /**
   * A revision of `main` was published (ADR 0330): record it so following
   * enablements move there, and offer the update to the others.
   */
  private async published(input: {
    projectId: string;
    commitSha: string;
  }): Promise<void> {
    await this.publishedRevisions.record(input);
    await this.workflowEnablements.markUpdateAvailable(input);
  }

  /**
   * Who manages a project's automations (`automations:write`), to tell
   * them about a revision that did not go live (ADR 0331). Hosts without
   * memberships (the desktop) have none; reports then go to whoever turned
   * the automation on.
   */
  private async automationManagers(input: {
    tenantId: string;
    projectId: string;
  }): Promise<string[]> {
    const members = await this.db
      .selectFrom("memberships")
      .select("external_user_id")
      .where("project_id", "=", input.projectId)
      .execute();
    const managers: string[] = [];
    for (const member of members) {
      const identity = await this.memberships.identityFor({
        tenantId: input.tenantId,
        projectId: input.projectId,
        externalUserId: member.external_user_id,
      });
      if (
        identity &&
        hasProjectPermission(identity, input.projectId, "automations:write")
      )
        managers.push(member.external_user_id);
    }
    if (managers.length > 0) return managers;
    return (
      await this.db
        .selectFrom("workflow_enablements")
        .select("created_by_external_user_id")
        .distinct()
        .where("project_id", "=", input.projectId)
        .where("owner_kind", "=", "project")
        .execute()
    ).map((row) => row.created_by_external_user_id);
  }

  /** Revalidate live run authority and intersect it with the caller's pinned grants. */
  async authorizeWorkflowHostCall(
    context: import("./services/capability-providers.js").HostCallContext,
  ): Promise<Identity> {
    requireAttemptTime(context);
    const run = await this.db
      .selectFrom("workflow_runs")
      .where("id", "=", context.runId)
      .where("project_id", "=", context.projectId)
      .select([
        "status",
        "external_user_id",
        "workflow_enablement_id",
        "session_artifact_id",
      ])
      .executeTakeFirst();
    if (
      !run ||
      run.external_user_id !== context.caller.externalUserId ||
      ["completed", "failed", "canceled", "canceling"].includes(run.status)
    )
      throw new AccessDeniedError();
    if (run.session_artifact_id) {
      const source = await this.sessionArtifacts.get({
        identity: context.caller,
        projectId: context.projectId,
        artifactId: run.session_artifact_id,
      });
      if (source.status !== "active") throw new AccessDeniedError();
    }
    const live = run.workflow_enablement_id
      ? (
          await this.workflowEnablements.revalidate({
            identity: context.caller,
            enablementId: run.workflow_enablement_id,
          })
        ).ownerIdentity
      : context.caller.scope !== undefined
        ? await this.resolveMember({
            tenantId: context.caller.tenantId,
            projectId: context.projectId,
            externalUserId: context.caller.externalUserId,
          })
        : context.caller;
    if (
      !live ||
      live.tenantId !== context.caller.tenantId ||
      live.externalUserId !== context.caller.externalUserId
    )
      throw new AccessDeniedError();
    requireAttemptTime(context);
    return {
      ...context.caller,
      ...(context.caller.scope === undefined
        ? live.scope
          ? { scope: live.scope }
          : {}
        : { scope: intersectScope(context.caller.scope, live) }),
      ...(context.caller.scope === undefined
        ? live.projectPermissions
          ? { projectPermissions: live.projectPermissions }
          : {}
        : {
            projectPermissions: intersectProjectPermissions(
              context.caller.projectPermissions ?? [],
              live,
            ),
          }),
    };
  }

  private async workflowSessionOrigin(
    context: import("./services/capability-providers.js").HostCallContext,
  ) {
    const run = await this.db
      .selectFrom("workflow_runs")
      .select(["workflow_enablement_id", "input", "provenance"])
      .where("id", "=", context.runId)
      .where("project_id", "=", context.projectId)
      .executeTakeFirstOrThrow();
    const watcher = run.workflow_enablement_id
      ? await this.db
          .selectFrom("watchers")
          .select(["id", "session_id"])
          .where("workflow_enablement_id", "=", run.workflow_enablement_id)
          .executeTakeFirst()
      : undefined;
    const event =
      run.input && typeof run.input === "object" && !Array.isArray(run.input)
        ? run.input.payload
        : null;
    const previous =
      event &&
      typeof event === "object" &&
      !Array.isArray(event) &&
      Array.isArray(event.causation)
        ? event.causation.filter((id): id is string => typeof id === "string")
        : [];
    const causation = [
      ...previous,
      ...(run.workflow_enablement_id ? [run.workflow_enablement_id] : []),
    ];
    const runInput =
      run.input && typeof run.input === "object" && !Array.isArray(run.input)
        ? run.input
        : {};
    const author: SessionMessageAuthor = {
      kind: "workflow",
      runId: context.runId,
      workflowName: context.workflowName,
      ...(run.provenance &&
      typeof run.provenance === "object" &&
      !Array.isArray(run.provenance) &&
      typeof run.provenance.displayName === "string"
        ? { displayName: run.provenance.displayName }
        : {}),
      ...(run.workflow_enablement_id
        ? { enablementId: run.workflow_enablement_id }
        : {}),
      ...(watcher?.session_id
        ? { watcher: { id: watcher.id, sessionId: watcher.session_id } }
        : {}),
      ...(typeof runInput.scheduledFor === "string"
        ? { scheduledFor: runInput.scheduledFor }
        : {}),
      ...(typeof runInput.firedAt === "string"
        ? { firedAt: runInput.firedAt }
        : {}),
    };
    return { author, causation };
  }
}

export function createCatamorphicCore(
  config: CatamorphicCoreConfig,
): CatamorphicCore {
  return new CatamorphicCore(config);
}

function requireAllocationId(allocationId: string | null): string {
  if (!allocationId) {
    throw new Error("Workflow execution requires an Environment Allocation");
  }
  return allocationId;
}
