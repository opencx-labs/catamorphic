import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  orderedTurns,
  sessionStateFromSnapshot,
} from "@catamorphic/agent-protocol";
import { ClaudeCodeTranscriptReader } from "@catamorphic/claude-code";
import { CodexRolloutReader } from "@catamorphic/codex";
import {
  AgentSessionNotFoundError,
  type ConnectionProvider,
  projectDataDirectory,
  startEventDispatcher,
  startProjectEventMonitorWorker,
} from "@catamorphic/core";
import type { DB } from "@catamorphic/db";
import { DEFAULT_SCHEMA } from "@catamorphic/db";
import {
  apiErrorResponse,
  apiNotFoundResponse,
  catamorphicPlugin,
  errorLogFields,
  instrumentHttpServer,
  requestLogFields,
} from "@catamorphic/fastify-plugin";
import {
  dockerImageBuilder,
  MicrosandboxSandboxProvider,
} from "@catamorphic/microsandbox";
import {
  type Catamorphic,
  connectionAuthorizationPage,
  createCatamorphic,
  defineStaticEnvironments,
  FsBundleStore,
  type GithubConnectionProvider,
  githubCodeHost,
  prepareScratchRoot,
} from "@catamorphic/server-sdk";
import { createPushTransport } from "@catamorphic/server-sdk/web-push";
import cors from "@fastify/cors";
import { app as electronApp } from "electron";
import Fastify, { type FastifyInstance } from "fastify";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { rosterAgentId } from "../../shared/voice.js";
import type { WorkspaceBridge } from "../agent-bridge.js";
import { readAgentCredentials } from "../agent-credentials.js";
import { removeAgentState } from "../agent-state.js";
import {
  accessTokenFresh,
  signInRefreshable,
  signInUsable,
} from "../auth-health.js";
import type { CodeApprovals } from "../code-approvals.js";
import type { ConnectorsService } from "../connectors.js";
import { DesktopCredentialVault } from "../credential-vault.js";
import { customizationProcessCapabilities } from "../customization-process-capabilities.js";
import {
  CUSTOMIZATION_PROCESSES_STATE_KEY,
  type CustomizationProcesses,
} from "../customization-processes.js";
import { desktopCustomizationProcesses } from "../customization-processes-host.js";
import {
  type DesktopNotificationDestination,
  desktopNotificationTransport,
} from "../desktop-notifications.js";
import {
  ExternalSessionImporter,
  externalSessionHomes,
} from "../external-sessions.js";
import {
  findImageBuilderCommand,
  imageBuilderEnvironment,
} from "../image-builder-command.js";
import type { IncognitoSessionsStore } from "../incognito-sessions.js";
import { InstalledClaudeCodeFinder } from "../installed-claude-code.js";
import { localPerson } from "../local-person.js";
import { McpAppViews } from "../mcp-app-view-authorization.js";
import type { McpAppsService } from "../mcp-apps.js";
import { desktopPersonalEnvironment } from "../personal-environment-host.js";
import type { PersonalEnvironmentSync } from "../personal-environment-sync.js";
import type { ProfileConfigManager } from "../profile-config.js";
import type { ProfilesStore } from "../profiles.js";
import { forwardRemoteApi } from "../remote-api.js";
import { RemoteClientRunners } from "../remote-client-runner.js";
import { RemoteSessionMirror } from "../remote-mirror.js";
import { RemotePreviewOrigins } from "../remote-previews.js";
import {
  changesChatLists,
  startSessionChangeHints,
} from "../session-change-hints.js";
import { shutdownDesktopServices } from "../shutdown.js";
import { userSkillFiles, userSkillInfos } from "../user-skills.js";
import {
  profileMcpConnectionBindings,
  syncProfileMcpWorkflowConnections,
} from "../workflow-mcp-connections.js";
import { DesktopAgentRegistry } from "./agent-registry.js";
import { type AssistantAccess, assistantTools } from "./assistant-tools.js";
import { openChatPullRequest } from "./chat-pull-request.js";
import {
  connectorMcpPath,
  connectorMcpTokens,
  registerConnectorMcpRoute,
} from "./connector-mcp.js";
import { validateDatabaseFiles } from "./database-files.js";
import { openDatabaseThread } from "./database-thread.js";
import { desktopCapabilitySource } from "./desktop-capabilities.js";
import { DESKTOP_SETTINGS_SKILL } from "./desktop-settings-skill.js";
import { E2eLocalSandboxProvider } from "./e2e-fakes.js";
import { desktopGithubProvider } from "./github.js";
import { githubPollingEventSource } from "./github-events.js";
import {
  type HostSkillsRuntime,
  materializeHostSkills,
} from "./host-skills.js";
import { DESKTOP_TENANT_ID, DESKTOP_USER_ID } from "./identity.js";
import { localApiRefusal, newDesktopApiToken } from "./local-api-guard.js";
import type { DataPaths } from "./paths.js";
import { ProjectRootsStore } from "./project-roots.js";
import { registryCapability } from "./registry.js";
import { REMOTE_ENVIRONMENT_SKILL } from "./remote-environment-skill.js";
import { SessionCheckouts, usableCheckout } from "./session-checkouts.js";
import { SessionNotes } from "./session-notes.js";
import { mayRunAgain, SignInRecovery } from "./sign-in-recovery.js";
import { syncReport } from "./sync-report.js";
import { TableCompactor } from "./table-compaction.js";
import {
  findTmux,
  TerminalChats,
  terminalChatTools,
} from "./terminal-chats.js";
import {
  DESKTOP_MCP_TOOL_KINDS,
  DESKTOP_TRIGGER_KINDS,
  DesktopTriggers,
} from "./triggers.js";
import {
  isolationConflictPeerSessionIds,
  type ProjectSessionContext,
} from "./workspace-context-agent.js";
import { DESKTOP_WORKSPACE_SKILL } from "./workspace-skill.js";
import { WorkspaceStateStore } from "./workspace-state.js";
import type { VoiceControl } from "./workspace-tools.js";

/**
 * How often the embedded server's idle pollers look for work no write in
 * this process announced (ADR 0229): scheduled retries and timers carry
 * their own due time, so this bounds only what nothing hinted.
 */
const DESKTOP_IDLE_POLL_MS = 5_000;

export interface EmbeddedServer {
  url: string;
  /**
   * What the desktop's own windows send in {@link DESKTOP_API_TOKEN_HEADER}
   * so the API tells them from web pages; the main process adds it.
   */
  apiToken: string;
  mcpAppViews?: McpAppViews;
  clientRunners: RemoteClientRunners;
  catamorphic: Catamorphic;
  customizationProcesses: CustomizationProcesses;
  /** Whether approved persistent work needs an engine after the UI quits. */
  hasBackgroundWork: () => Promise<boolean>;
  /**
   * The person's GitHub connection provider (ADR 0177): device-flow sign-in
   * and the `gh` CLI credential become their personal `github` connection.
   */
  github: GithubConnectionProvider;
  projectRoots: ProjectRootsStore;
  /** Desktop-local checkout assignment and Git worktree lifecycle. */
  sessionCheckouts: SessionCheckouts;
  returnSessionToProjectFolder: (input: {
    projectId: string;
    sessionId: string;
  }) => ReturnType<SessionCheckouts["returnPrimary"]>;
  /** Per-project open-workspace snapshots (tabs, chats, ordering). */
  workspaceStates: WorkspaceStateStore;
  /** Dynamic roster of configured agents (per-profile agents.json files). */
  agentRegistry: DesktopAgentRegistry;
  /** Runs chats failed on a sign-in again once it works (ADR 0228). */
  signInRecovery: SignInRecovery;
  /** Desktop trigger kinds: firing helpers for chat/terminal event sources. */
  triggers: DesktopTriggers;
  hasCodingAgent: boolean;
  /**
   * Stop the execution worker and release in-flight job leases.
   *
   * Called on OS sleep: a lease held through sleep expires on the wall clock
   * while the process is frozen, discarding the step's work. Releasing before
   * the freeze parks the job as `pending` with its attempt refunded, so it is
   * reclaimed within a poll interval of waking.
   */
  suspendExecution: () => Promise<void>;
  /** Restart the execution worker after OS resume. No-op while running. */
  resumeExecution: () => void;
  /** Poll linked remote hosts for messages addressed to local sessions. */
  syncSessionMailboxes: () => void;
  /** The member's remote environment per linked project (ADR 0184). */
  personalEnvironment: PersonalEnvironmentSync;
  /**
   * Hear when this server's chats may have changed (ADR 0229): it logged
   * session events or served a change to a project. Bursts arrive as one.
   */
  onSessionsChanged: (listener: () => void) => () => void;
  sessionMoveEligibility: (
    projectId: string,
    sessionId: string,
  ) => Promise<{ canMove: boolean; reason: string | null }>;
  moveSessionToServer: (
    projectId: string,
    sessionId: string,
  ) => Promise<{ ok: true; serverUrl: string; remoteProjectId: string }>;
  /** A remote chat's preview on its own loopback origin (ADR 0209). */
  openRemotePreview: (input: {
    projectId: string;
    sessionId: string;
    port: number;
  }) => Promise<string>;
  /** An agent's "Sync chats from" switch may have changed (ADR 0233). */
  refreshExternalSessions: () => void;
  /** Chats a terminal holds (ADR 0391). */
  terminalChats: TerminalChats;
  shutdown: () => Promise<void>;
}

/**
 * What the server asks of whoever shows the app: all of it is here, so the
 * engine's channel has one list to carry (ADR 0341).
 */
export interface EmbeddedServerHost {
  openNotification?: (
    destination: DesktopNotificationDestination,
  ) => Promise<void>;
  launchNotificationId?: string;
  /** The database's thread ended while the server ran: nothing works. */
  databaseLost?: (error: Error) => void;
  /** A project's files moved under its windows. */
  gitChanged?: (projectId: string) => void;
  /** Where the person is (ADR 0265): the project in front of their window. */
  personProject?: (profileId: string) => string | null;
  /** Voice on this desktop (ADR 0216). */
  voice?: VoiceControl;
  /** The agent's customization tool, answered by the source runtime. */
  customization?: (
    projectId: string,
    input: Record<string, unknown>,
  ) => Promise<unknown>;
}

export async function startEmbeddedServer(
  paths: DataPaths,
  profiles: ProfilesStore,
  profileConfig: ProfileConfigManager,
  approvalsFor: (profileId: string) => CodeApprovals,
  workspaceBridge?: WorkspaceBridge,
  connectors?: ConnectorsService,
  mcpApps?: McpAppsService,
  incognitoSessions?: IncognitoSessionsStore,
  connectionProviders?: readonly ConnectionProvider[],
  ownerProfile: (ownerId: number) => string | undefined = () => undefined,
  host: EmbeddedServerHost = {},
): Promise<EmbeddedServer> {
  validateDatabaseFiles(paths.db);
  fs.mkdirSync(paths.db, { recursive: true });
  const hostId = loadOrCreateHostId(path.join(paths.root, "host-id"));
  // Every operation's temporary repositories and files go beside this
  // profile's data, and what a stopped app left there goes now (ADR 0374).
  await prepareScratchRoot({ directory: path.join(paths.root, "tmp") });

  // The database runs on a thread of its own: a statement never holds up
  // the thread that routes every window's input.
  const pglite = openDatabaseThread(paths.db, {
    onLost: (error) => {
      console.error("[desktop] the database thread stopped:", error);
      host.databaseLost?.(error);
    },
  });
  const db = new Kysely<DB>({
    dialect: new PGliteDialect({ pglite }),
    plugins: [new WithSchemaPlugin(DEFAULT_SCHEMA)],
  });
  // WithSchemaPlugin only rewrites built queries; core's raw-SQL paths (the
  // worker's claim CTE) resolve tables via search_path, which createDatabase
  // configures per-connection on server deployments. PGlite is one session
  // for the process's lifetime, so set it once here — without this the
  // polling worker can never claim a job.
  await sql.raw(`SET search_path TO "${DEFAULT_SCHEMA}", public`).execute(db);

  // E2E runs swap the real sandbox + agents for deterministic local fakes.
  const e2eFakeAgent = process.env.CATAMORPHIC_E2E_FAKE_AGENT === "1";
  const resolveProjectData = async ({ projectId }: { projectId: string }) => {
    const root = projectRoots.getSync(projectId);
    return root ? projectDataDirectory({ root }) : undefined;
  };
  const imageBuilderCommand = findImageBuilderCommand();
  const sandboxProvider = e2eFakeAgent
    ? new E2eLocalSandboxProvider(
        resolveProjectData,
        path.join(paths.root, "e2e-sandboxes"),
      )
    : new MicrosandboxSandboxProvider({
        projectDataDirectory: resolveProjectData,
        // Environments that name a Dockerfile run here when Docker or
        // Podman is installed (ADR 0176).
        ...(imageBuilderCommand
          ? {
              imageBuilder: dockerImageBuilder({
                command: imageBuilderCommand,
                env: imageBuilderEnvironment({ command: imageBuilderCommand }),
              }),
            }
          : {}),
        // Development only: builds fetch @catamorphic/* from the local
        // registry, which a sandbox can only reach through the host network.
        ...(process.env.CATAMORPHIC_SANDBOX_HOST_NETWORK === "1"
          ? { networkProfiles: ["public", "private", "host"] as const }
          : {}),
      });
  const clientRunners = new RemoteClientRunners(profileConfig, sandboxProvider);
  const environmentProvider = defineStaticEnvironments([
    {
      descriptor: {
        id: "local",
        label: "This Mac",
        description: "Run on this desktop",
        trust: "local",
        isolation: "sandbox",
        workloads: ["agent", "workflow"],
        agentTopologies: ["controller", "native"],
        capabilities: ["network.egress"],
        resources: {},
      },
      sandboxProvider,
    },
  ]);

  // Desktop projects live in user-visible folders; the mapping is desktop
  // state (its own PGlite schema), injected into storage as a resolver so
  // the shared catamorphic schema never learns about filesystem paths.
  const projectRoots = new ProjectRootsStore(pglite);
  const previousDataDir = process.env.CATAMORPHIC_DESKTOP_PREVIOUS_DATA_DIR;
  await projectRoots.init(
    previousDataDir
      ? { from: previousDataDir, to: path.dirname(paths.root) }
      : undefined,
  );
  const sessionCheckouts = new SessionCheckouts({
    pglite,
    worktreesDirectory: path.join(paths.root, "worktrees"),
    projectRoot: (projectId) => projectRoots.getSync(projectId),
    // Read once the server is up: only the person's actions and resting
    // chats ask (ADR 0215).
    sessionRunning: async ({ projectId, sessionId }) =>
      (await catamorphic.core.agentSessions
        ?.get(desktopIdentity, projectId, sessionId)
        .then((session) => session.running)
        .catch(() => false)) ?? false,
  });
  await sessionCheckouts.init();
  const workspaceStates = new WorkspaceStateStore(pglite);
  await workspaceStates.init();

  // Agents resolve dynamically from the per-profile agents.json files, so
  // adding or editing an agent in Settings needs no server restart. In e2e
  // mode the default profile is seeded with two fake-backed agents so the
  // renderer's agent flows (lists, switching, effort) run for real.
  // Known only after listen(); the resolver reads it lazily, and sessions
  // can only start once the server is up.
  let apiBaseUrl: string | undefined;
  // Core's SecretsService only exists once createCatamorphic returns; the
  // registry reads it through this late-bound seam (same pattern as
  // apiBaseUrl above) for secret-credentialed project agents (ADR 0050).
  let projectSecretResolver:
    | ((projectId: string, name: string) => Promise<string | undefined>)
    | undefined;
  // Host-tier skills (ADR 0049) materialize from core's resolved set once
  // createCatamorphic returns; the registry reads them lazily (same seam).
  let hostSkillsRuntime: HostSkillsRuntime | undefined;
  let sessionPeersResolver:
    | ((
        projectId: string,
        sessionId: string,
      ) => Promise<ProjectSessionContext[]>)
    | undefined;
  let projectNameResolver:
    | ((projectId: string) => Promise<string | undefined>)
    | undefined;
  let requiresIsolatedCheckout: (
    projectId: string,
    sessionId: string,
    checkoutPath: string,
  ) => Promise<boolean> = async () => false;
  let isolationConflictPeers: (
    projectId: string,
    sessionId: string,
  ) => Promise<string[]> = async () => [];
  let syncWorkflowConnections: (profileId?: string) => Promise<void> =
    async () => {};
  let workflowConnectionSync = Promise.resolve();
  // Session mirroring to ADR 0055 remote links (late-bound: reads core
  // through the closure after createCatamorphic returns).
  const sessionMirror = new RemoteSessionMirror({
    hostId,
    identity: {
      tenantId: DESKTOP_TENANT_ID,
      externalUserId: DESKTOP_USER_ID,
    },
    getSessionSync: () => catamorphic.core.sessionSync,
    profiles,
    profileConfig,
    // Desktop-local privacy flag (ADR 0062): never crosses core.
    isIncognito: (sessionId) => incognitoSessions?.has(sessionId) ?? false,
    markIncognito: (sessionId) => incognitoSessions?.set(sessionId, true),
    // The log after the remote's watermark (ADR 0197), or a base snapshot.
    exportMirror: ({ projectId, sessionId, after }) =>
      catamorphic.core.agentSessions
        ? catamorphic.core.agentSessions.mirrorExport({
            identity: {
              tenantId: DESKTOP_TENANT_ID,
              externalUserId: DESKTOP_USER_ID,
            },
            projectId,
            sessionId,
            after,
          })
        : Promise.reject(new Error("agent sessions unavailable")),
    sessionDetail: (projectId, sessionId) =>
      catamorphic.core.agentSessions
        ? catamorphic.core.agentSessions.get(
            { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
            projectId,
            sessionId,
          )
        : Promise.reject(new Error("agent sessions unavailable")),
    listSessions: async (projectId) =>
      catamorphic.core.agentSessions
        ? (
            await catamorphic.core.agentSessions.list(
              {
                tenantId: DESKTOP_TENANT_ID,
                externalUserId: DESKTOP_USER_ID,
              },
              projectId,
              { limit: 1_000 },
            )
          ).items
        : [],
    beginHandoff: (projectId, sessionId, destinationHostId) =>
      catamorphic.core.agentSessions
        ? catamorphic.core.agentSessions.beginHandoff(
            {
              tenantId: DESKTOP_TENANT_ID,
              externalUserId: DESKTOP_USER_ID,
            },
            projectId,
            sessionId,
            { destinationHostId },
          )
        : Promise.reject(new Error("agent sessions unavailable")),
    cancelHandoff: (projectId, sessionId) =>
      catamorphic.core.agentSessions
        ? catamorphic.core.agentSessions.cancelHandoff(
            {
              tenantId: DESKTOP_TENANT_ID,
              externalUserId: DESKTOP_USER_ID,
            },
            projectId,
            sessionId,
          )
        : Promise.reject(new Error("agent sessions unavailable")),
    completeHandoff: (
      projectId,
      sessionId,
      destinationHostId,
      authorityRevision,
    ) =>
      catamorphic.core.agentSessions
        ? catamorphic.core.agentSessions.completeHandoff(
            {
              tenantId: DESKTOP_TENANT_ID,
              externalUserId: DESKTOP_USER_ID,
            },
            projectId,
            sessionId,
            { destinationHostId, authorityRevision },
          )
        : Promise.reject(new Error("agent sessions unavailable")),
    markFork: (projectId, sessionId, fork) =>
      catamorphic.core.agentSessions
        ? catamorphic.core.agentSessions.recordMirrorFork(
            { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
            projectId,
            sessionId,
            fork,
          )
        : Promise.resolve(),
    importMailbox: (projectId, item) =>
      catamorphic.core.agentSessions
        ? catamorphic.core.agentSessions.importMailbox(
            { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
            projectId,
            item,
          )
        : Promise.reject(new Error("agent sessions unavailable")),
  });
  // Where agents' own harness sign-ins live on this machine (ADR 0199).
  const credentialPlaces = {
    homeDir: electronApp.getPath("home"),
    agentHomesDir: paths.agentHomesDir,
  };
  const connectorTokens = connectorMcpTokens();
  const agentRegistry = new DesktopAgentRegistry({
    profiles,
    profileConfig,
    authoringAssetsFile: path.join(
      electronApp.getAppPath(),
      "out/main/authoring-assets.json",
    ),
    agentHomesDir: paths.agentHomesDir,
    harnessComponentsDir: paths.harnessComponentsDir,
    attachmentsDir: paths.attachmentsDir,
    agentStateDir: paths.agentStateDir,
    ...(e2eFakeAgent
      ? {}
      : { installedClaudeCode: new InstalledClaudeCodeFinder() }),
    e2eFake: e2eFakeAgent,
    workspaceBridge,
    connectors,
    // A harness that searches its tools reaches each profile connector as
    // an MCP server of its own, served from the host's pool (ADR 0225).
    ...(mcpApps
      ? {
          connectorMcp: {
            url: (input: {
              projectId: string;
              sessionId: string;
              server: string;
            }) =>
              apiBaseUrl
                ? `${apiBaseUrl}${connectorMcpPath(input)}`
                : undefined,
            token: connectorTokens.token,
          },
        }
      : {}),
    // Project agents (`project:<id>:<slug>`, ADR 0050): definitions are
    // read from the project's folder; secrets resolve through core.
    projectRootPath: (projectId) => projectRoots.getSync(projectId),
    projectName: (projectId) =>
      projectNameResolver?.(projectId) ?? Promise.resolve(undefined),
    projectSecret: (projectId, name) =>
      projectSecretResolver?.(projectId, name) ?? Promise.resolve(undefined),
    hostSkills: () => hostSkillsRuntime,
    // The profile's personal skill tier (ADR 0056), read live per turn.
    userSkills: (profileId) =>
      userSkillInfos(profileConfig.userSkillsDir(profileId)),
    sessionPeers: (projectId, sessionId) =>
      sessionPeersResolver?.(projectId, sessionId) ?? Promise.resolve([]),
    // Where the chat works, when it is not the project folder (ADR 0215).
    checkoutNotice: (projectId, sessionId) =>
      sessionCheckouts.notice({ projectId, sessionId }),
    // A turn turned away on a sign-in that can still refresh retries once
    // (ADR 0228); its CLI writes a debug log under Work's logs.
    signInRefreshable: async (signIn) =>
      signInRefreshable({
        harness: signIn.harness,
        raw: (await readAgentCredentials(signIn, credentialPlaces)).raw,
        now: Date.now(),
      }),
    logsDir: electronApp.getPath("logs"),
  });
  if (host.voice) agentRegistry.setVoice(host.voice);
  // The assistant sees the window the person is in (ADR 0265).
  if (host.personProject) agentRegistry.setPersonPlace(host.personProject);
  if (host.customization)
    agentRegistry.workspaceToolkit?.setCustomization(host.customization);
  // A chat that failed on its agent's sign-in runs again once the sign-in
  // works, however it came back (ADR 0228).
  const signInRecovery = new SignInRecovery({
    credentialAgentId: rosterAgentId,
    signInFor: (agentId) => agentRegistry.signInFor(agentId),
    readSignIn: async (signIn) => {
      const credentials = await readAgentCredentials(signIn, credentialPlaces);
      const read = {
        harness: signIn.harness,
        raw: credentials.raw,
        now: Date.now(),
      };
      return {
        fingerprint: credentials.fingerprint,
        usable: signInUsable(read),
        fresh: accessTokenFresh(read),
      };
    },
    mayRunAgain: async ({ projectId, sessionId, turnId }) => {
      const service = catamorphic.core.agentSessions;
      if (!service) return false;
      const detail = await service.get(desktopIdentity, projectId, sessionId);
      const state = sessionStateFromSnapshot(detail.snapshot);
      return mayRunAgain({
        turnId,
        session: detail,
        turns: orderedTurns(state),
        items: state.items,
      });
    },
    retry: async ({ projectId, sessionId, turnId }) => {
      const service = catamorphic.core.agentSessions;
      if (!service) return;
      // A message the person sent since comes first: the retry is refused.
      const receipt = await service.command(
        desktopIdentity,
        projectId,
        sessionId,
        { type: "retry", commandId: randomUUID(), turnId },
        { ifLatestTurnId: turnId },
      );
      if (receipt.status === "rejected" && receipt.error?.code !== "not_latest")
        console.warn(
          `[desktop] A chat's turn did not run again after its agent signed in: ${receipt.error?.message ?? "rejected"}`,
        );
    },
  });
  if (e2eFakeAgent) {
    const agents = profileConfig.forDefaultProfile().agents;
    if (agents.listMetadata().length === 0) {
      agents.create({ name: "Fake Agent", harness: "ai-sdk" });
      agents.create({ name: "Other Fake", harness: "ai-sdk" });
    }
  }

  // GitHub is an ordinary connection (ADR 0177): the person signs in once
  // and it backs import, sync, pull requests, and the event poller.
  const github = desktopGithubProvider();
  const processCapabilities = customizationProcessCapabilities({
    member: { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
    manager: () => customizationProcesses,
    authorizeWorkflow: (context) =>
      catamorphic.core.authorizeWorkflowHostCall(context),
    owner: async ({ projectId, sourcePath }) => {
      const projectRoot = await projectRoots.get(projectId);
      if (!projectRoot)
        throw new Error("Background services need a local project folder.");
      return {
        profileId: profiles.profileForProject(projectId).id,
        projectId,
        modulePath: path.resolve(projectRoot, sourcePath),
      };
    },
    declaredPermissions: async ({
      identity,
      projectId,
      runId,
      workflowName,
    }) => {
      const run = await catamorphic.core.runs.get({ identity, runId });
      if (
        run.projectId !== projectId ||
        run.workflowName !== workflowName ||
        !run.provenance.commitSha
      )
        throw new Error("This workflow run has no pinned process authority.");
      return (
        await catamorphic.core.runs.resolveProductionWorkflow({
          identity,
          projectId,
          workflowName,
          commitSha: run.provenance.commitSha,
        })
      ).permissions;
    },
  });
  const notifications = desktopNotificationTransport({
    prefs: (projectId) => profileConfig.forProject(projectId).prefs.load(),
    open: (destination) =>
      host.openNotification?.(destination) ?? Promise.resolve(),
    resolve: async (eventId) => {
      if (
        !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(
          eventId,
        )
      )
        return;
      const event = await db
        .selectFrom("user_notification_events")
        .select(["project_id", "route", "title"])
        .where("id", "=", eventId)
        .where("tenant_id", "=", DESKTOP_TENANT_ID)
        .where("external_user_id", "=", DESKTOP_USER_ID)
        .where("kind", "=", "customization")
        .executeTakeFirst();
      return event?.project_id
        ? {
            projectId: event.project_id,
            route: event.route,
            title: event.title,
          }
        : undefined;
    },
  });
  const catamorphic = createCatamorphic({
    // Every write to this database is this process's own, and each one
    // wakes the poller it concerns at once, so idle pollers look rarely
    // (ADR 0229).
    idlePollMs: DESKTOP_IDLE_POLL_MS,
    hostSkills: (defaults) => ({
      ...defaults,
      "configuring-catamorphic-desktop/SKILL.md": DESKTOP_SETTINGS_SKILL,
      "desktop-workspace/SKILL.md": DESKTOP_WORKSPACE_SKILL,
      "remote-environment/SKILL.md": REMOTE_ENVIRONMENT_SKILL,
    }),
    hostId,
    database: { db },
    storage: {
      localCheckouts: true,
      projectsPath: paths.projects,
      remotesPath: paths.remotes,
      projectPathResolver: (_tenantId, projectId) =>
        projectRoots.get(projectId),
    },
    sandboxProvider,
    environmentProvider,
    credentialVault: new DesktopCredentialVault(
      path.join(paths.root, "credentials.json"),
    ),
    resolveMemberIdentity: async ({ tenantId, externalUserId }) =>
      tenantId === DESKTOP_TENANT_ID && externalUserId === DESKTOP_USER_ID
        ? { tenantId, externalUserId }
        : null,
    connectionProviders: [...(connectionProviders ?? []), github],
    codeHosts: [githubCodeHost(github)],
    // No public webhook URL here: watchers poll GitHub instead, recording
    // the events the project's `github` webhook would have received.
    projectEventSources: [
      githubPollingEventSource({
        core: () => catamorphic.core,
        provider: github,
      }),
    ],
    connectionBindings: async ({ projectId, environment }) =>
      profileMcpConnectionBindings({
        profiles,
        profileConfig,
        projectId,
        environment,
      }),
    connectionMcpUrl: () =>
      apiBaseUrl ? `${apiBaseUrl}/api/connection-mcp` : undefined,
    // Sandboxes on this machine reach the Git gateway on loopback (ADR 0175).
    gatewayUrl: () => (apiBaseUrl ? `${apiBaseUrl}/api/gateway` : undefined),
    codingAgent: agentRegistry,
    // Native agents (Claude Code, Codex) run in the project's user-visible
    // WorkerNode folder.
    nativeAgentCheckout: {
      resolve: (input) =>
        sessionCheckouts.resolveForAgent({
          ...input,
          requiresIsolation: (checkoutPath) =>
            requiresIsolatedCheckout(
              input.projectId,
              input.sessionId,
              checkoutPath,
            ),
        }),
      // A subsession that asked for its own workspace (ADR 0322).
      plan: (input) => sessionCheckouts.plan(input),
      checkpoint: async (input) => {
        const checkout = await sessionCheckouts.describe(input);
        if (
          checkout.kind === "external" ||
          (checkout.kind !== "managed" &&
            !projectRoots.checkpointsEnabled(input.projectId))
        )
          return null;
        return sessionCheckouts.checkpoint(input);
      },
      // Rollback (ADR 0197): each turn records the commit it started from;
      // only a checkout the chat owns, or one nothing else changed, moves.
      head: (input) => sessionCheckouts.head(input),
      restore: (input) => sessionCheckouts.restore(input),
      // A chat's own worktree is set up like a new workspace and put away
      // with the chat (ADR 0215).
      setup: (input) => sessionCheckouts.setup(input),
      // ...and with it what its runner kept (ADR 0321), even when the
      // checkout could not be put away.
      release: async (input) => {
        try {
          await sessionCheckouts.putAway(input);
          host.gitChanged?.(input.projectId);
        } finally {
          await removeAgentState({
            agentStateDir: paths.agentStateDir,
            ...input,
          });
        }
      },
    },
    appBundleStore: new FsBundleStore(paths.appBundles),
    pushNotifications: createPushTransport({ dataDir: paths.root }),
    notificationTransport: notifications,
    capabilityProviders: [processCapabilities.provider],
    documentBlobStore: new FsBundleStore(
      path.join(paths.root, "document-blobs"),
    ),
    triggerKinds: DESKTOP_TRIGGER_KINDS,
    mcpToolKinds: DESKTOP_MCP_TOOL_KINDS,
    agentCapabilities: {
      // Who the agent works with: the person at this computer and, for a
      // project linked to a company server, their roles there (ADR 0152).
      currentUser: async ({ projectId }) => {
        const roles = profileConfig
          .forProject(projectId)
          .remoteProjects.get(projectId)?.capabilities?.roles;
        return { ...localPerson(), ...(roles ? { roles } : {}) };
      },
      capabilities: [registryCapability, ...processCapabilities.agents],
      sources: [
        desktopCapabilitySource({
          core: () => catamorphic.core,
          agents: agentRegistry,
          mcpApps,
          workingDirectory: async ({ projectId, sessionId }) =>
            (await sessionCheckouts.resolve({ projectId, sessionId })) ??
            undefined,
        }),
      ],
    },
    projectHooks: [
      {
        name: "work-desktop-workflow-connections",
        onProjectCreated: async () => syncWorkflowConnections(),
      },
    ],
    // The user's personal skill tier (ADR 0056): profile-local files,
    // listed and readable beside project and host skills, never shared.
    userSkills: (_identity, projectId) =>
      userSkillFiles(
        profileConfig.userSkillsDir(profiles.profileForProject(projectId).id),
      ),
    // `triggers` is assigned right after construction; turns can only
    // settle later, once a chat message round-trips.
    onToolAlwaysAllowed: (event) => agentRegistry.rememberToolAllowed(event),
    onAgentTurnSettled: (event) => {
      signInRecovery.settled(event);
      // The browser tabs the turn drove go back to the person.
      void workspaceBridge
        ?.releaseTurn(event.projectId, {
          sessionId: event.sessionId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
          ...(event.retrying ? { retrying: true } : {}),
        })
        .catch(() => {});
      triggers.onAgentTurnSettled(
        event,
        projectRoots.checkpointsEnabled(event.projectId),
      );
      // Linked projects converge with their remote after every settled
      // turn (ADR 0044); no-remote projects no-op on one row read.
      const primary = projectRoots.getSync(event.projectId);
      if (
        primary &&
        projectRoots.checkpointsEnabled(event.projectId) &&
        path.resolve(primary) === path.resolve(event.workingDirectory)
      ) {
        catamorphic.core.remoteSync.syncInBackground(
          { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
          event.projectId,
        );
      }
      // Local-first, synced (ADR 0061): the settled transcript mirrors to
      // the ADR 0055 remote link, so phones on that server see this chat
      // and can continue it there when this desktop is gone.
      sessionMirror.mirrorInBackground(event.projectId, event.sessionId);
      // The turn checkpoint just moved git state; a sidebar waiting on
      // its 15s poll would show stale rows (and stale rows diff against
      // a HEAD that already contains them — two identical panes).
      host.gitChanged?.(event.projectId);
    },
  });
  const triggers = new DesktopTriggers(catamorphic);
  // Copies an earlier version kept for chats are nobody's now (ADR 0374).
  void catamorphic.core.projectManager
    .removeSessionCopies()
    .catch((error: unknown) =>
      console.warn(
        "[desktop] Could not remove the chat copies an earlier version kept",
        error,
      ),
    );

  // Secret-credentialed project agents (credentials.source: "secret") read
  // their key from the project's secrets — production value first, test
  // value as the fallback for projects only configured for test runs.
  projectSecretResolver = async (projectId, name) => {
    const secrets = catamorphic.core.secrets;
    if (!secrets) return undefined;
    const identity = {
      tenantId: DESKTOP_TENANT_ID,
      externalUserId: DESKTOP_USER_ID,
    };
    const { values } = await secrets.loadForRun({ identity, projectId });
    return values[name] || undefined;
  };

  const { applied } = await catamorphic.migrate();
  if (applied.length > 0) {
    console.log(`[desktop] Applied migrations: ${applied.join(", ")}`);
  }
  // PGlite has no autovacuum (ADR 0319). The first pass, before any window
  // reads the tables, reclaims what an older profile accumulated; later
  // passes find compacted tables and finish in milliseconds.
  const tableCompactor = new TableCompactor(pglite, {
    log: (message) => console.log(`[desktop] ${message}`),
  });
  await tableCompactor.compact().catch((error: unknown) => {
    console.warn("[desktop] Table compaction failed", error);
  });
  tableCompactor.start({ intervalMs: 30 * 60_000 });
  // Each project's origin keeps only what something still reaches (ADR
  // 0376); a person's own folder is never touched.
  const stopOriginCompaction = catamorphic.core.originCompaction.start({
    log: (message) => console.log(`[desktop] ${message}`),
  });

  const desktopIdentity = {
    tenantId: DESKTOP_TENANT_ID,
    externalUserId: DESKTOP_USER_ID,
  };
  const mcpAppViews = mcpApps
    ? new McpAppViews({
        core: () => catamorphic.core,
        agents: agentRegistry,
        identity: desktopIdentity,
        mcpApps,
        ownerProfile,
      })
    : undefined;
  // A background command or a watch tells its chat's agent how it went
  // (ADR 0155): a task notification (ADR 0217) that reaches the agent's
  // turn while it works, or wakes it, and opens to its terminal.
  workspaceBridge?.setBackgroundNotifier(async (input) => {
    await catamorphic.core.agentSessions?.notify(
      desktopIdentity,
      input.projectId,
      input.sessionId,
      {
        task: input.task,
        summary: input.summary,
        detail: input.detail,
        source: input.surfaceKey
          ? { kind: "surface", key: input.surfaceKey }
          : null,
        idempotencyKey: input.idempotencyKey,
      },
    );
  });
  catamorphic.core.agentSessions?.setArchiveResourcesHandler({
    impact: async ({ projectId, sessionIds }) => ({
      activeProcessCount: workspaceBridge
        ? await workspaceBridge.sessionProcessCount(projectId, sessionIds)
        : 0,
    }),
    stop: async (input) => {
      await catamorphic.core.watchers?.stopForSessions(input);
      if (workspaceBridge) {
        await workspaceBridge.stopSessionProcesses(
          input.projectId,
          input.sessionIds,
        );
      }
    },
  });
  // Chats archived while a turn could not stop, and worktrees an agent
  // left, are put away once the server is up (ADR 0215).
  void sessionCheckouts
    .sweep({
      resting: async ({ projectId, sessionId }) => {
        const session = await catamorphic.core.agentSessions?.get(
          desktopIdentity,
          projectId,
          sessionId,
        );
        return Boolean(
          session &&
            !session.running &&
            (session.archivedAt !== null || session.status === "closed"),
        );
      },
    })
    .catch((error) =>
      console.warn(
        `[desktop] putting away resting worktrees failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    );
  syncWorkflowConnections = (profileId?: string) => {
    // OAuth discovery, registration, token exchange, and tool probing can
    // each update the profile store. Serialize their projections so two
    // snapshots never race the connection service's compare-and-swap.
    workflowConnectionSync = workflowConnectionSync
      .then(() =>
        syncProfileMcpWorkflowConnections({
          core: catamorphic.core,
          profiles,
          profileConfig,
          identity: desktopIdentity,
          profileId,
        }),
      )
      .catch((error) =>
        console.warn(
          `[desktop] workflow connection sync failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      );
    return workflowConnectionSync;
  };
  await syncWorkflowConnections();
  profileConfig.onConnectionsChanged((profileId) => {
    void syncWorkflowConnections(profileId);
  });
  isolationConflictPeers = async (projectId, sessionId) => {
    const detail = await catamorphic.core.agentSessions?.get(
      desktopIdentity,
      projectId,
      sessionId,
    );
    if (!detail) return [];
    const peers = await catamorphic.core.agentSessions?.listPeers(
      desktopIdentity,
      projectId,
      sessionId,
    );
    // Sessions sharing one workspace work there by choice (ADR 0322).
    const workspace = detail.workspaceSessionId ?? sessionId;
    return isolationConflictPeerSessionIds({
      projectId,
      agentId: detail.agentId,
      peers: (peers ?? [])
        .filter(
          (peer) =>
            peer.running &&
            !(incognitoSessions?.has(peer.id) ?? false) &&
            peer.id !== workspace &&
            peer.workspaceSessionId !== workspace,
        )
        .map((peer) => ({ id: peer.id, agentId: peer.agentId })),
      defaultAgentId: (id) => agentRegistry.defaultAgentId(id),
      coordinationForAgent: (id) => agentRegistry.coordinationForAgent(id),
    });
  };
  requiresIsolatedCheckout = async (projectId, sessionId, checkoutPath) => {
    const peerSessionIds = await isolationConflictPeers(projectId, sessionId);
    return sessionCheckouts.isOccupied({
      projectId,
      sessionId,
      path: checkoutPath,
      peerSessionIds,
    });
  };
  projectNameResolver = async (projectId) =>
    (await catamorphic.core.projects.get(desktopIdentity, projectId)).name;
  sessionPeersResolver = async (projectId, sessionId) => {
    const peers =
      (await catamorphic.core.agentSessions?.listPeers(
        desktopIdentity,
        projectId,
        sessionId,
      )) ?? [];
    // A private chat stays out of reach, except to the sessions it started:
    // the assistant's sessions report back to its chat (ADR 0216).
    const ancestors = new Set<string>();
    let parent = (
      await catamorphic.core.agentSessions
        ?.get(desktopIdentity, projectId, sessionId)
        .catch(() => null)
    )?.parentSessionId;
    while (parent && !ancestors.has(parent) && ancestors.size < 16) {
      ancestors.add(parent);
      parent = (
        await catamorphic.core.agentSessions
          ?.get(desktopIdentity, projectId, parent)
          .catch(() => null)
      )?.parentSessionId;
    }
    const visible = peers.filter(
      (peer) =>
        !(incognitoSessions?.has(peer.id) ?? false) || ancestors.has(peer.id),
    );
    return Promise.all(
      visible.map(async (peer) => {
        const checkout = await sessionCheckouts.describe({
          projectId,
          sessionId: peer.id,
        });
        return {
          ...peer,
          checkout: {
            kind: checkout.kind,
            branch: checkout.branch,
            available: checkout.available,
          },
        };
      }),
    );
  };

  /** A chat as people read it (ADR 0197), for read_tab and peer reads. */
  const readTranscript = async (projectId: string, sessionId: string) => {
    const service = catamorphic.core.agentSessions;
    if (!service) return null;
    const [detail, messages] = await Promise.all([
      service.get(desktopIdentity, projectId, sessionId),
      service.transcript(desktopIdentity, projectId, sessionId),
    ]);
    return {
      title: detail.title,
      messages: messages.map(({ role, content }) => ({ role, content })),
    };
  };
  // Sessions following others' notes (ADR 0216): the assistant hears the
  // sessions it starts, and chats it is asked to follow, as they work.
  const sessionNotes = new SessionNotes({
    sequence: async ({ projectId, sessionId }) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return (await service.get(desktopIdentity, projectId, sessionId)).snapshot
        .sequence;
    },
    subscribe: async ({ projectId, sessionId }, input) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.subscribe(desktopIdentity, projectId, sessionId, input);
    },
    deliver: async (follower, input) =>
      catamorphic.core.agentSessions?.notify(
        desktopIdentity,
        follower.projectId,
        follower.sessionId,
        {
          task: {
            type: "followed_session",
            id: input.followed.sessionId,
            title: input.followed.title,
            status: input.status,
          },
          summary: input.summary,
          detail: input.detail,
          source: {
            kind: "session",
            sessionId: input.followed.sessionId,
            ...(input.followed.projectId === follower.projectId
              ? {}
              : { projectId: input.followed.projectId }),
          },
          idempotencyKey: input.idempotencyKey,
        },
      ),
  });
  // The assistant manages the person's chats in every project of the
  // profile, as the person (ADR 0216).
  const assistantAccess: AssistantAccess = {
    projects: async (projectId) => {
      const owned = profiles.profileForProject(projectId).projectIds;
      const projects = await Promise.all(
        owned.map((id) =>
          catamorphic.core.projects
            .get(desktopIdentity, id)
            .then((project) => ({ id, name: project.name }))
            .catch(() => null),
        ),
      );
      return projects.filter((project) => project !== null);
    },
    list: async (projectId) =>
      (
        await catamorphic.core.agentSessions?.list(desktopIdentity, projectId, {
          limit: 50,
        })
      )?.items ?? [],
    get: async (projectId, sessionId) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.get(desktopIdentity, projectId, sessionId);
    },
    // The assistant's chat may live in another project: its causation
    // comes from there.
    deliver: async (projectId, sessionId, { authorProjectId, ...input }) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      const causation =
        input.author.kind === "agent"
          ? await service.causalContext({
              identity: desktopIdentity,
              projectId: authorProjectId,
              sessionId: input.author.sessionId,
            })
          : [];
      return service.deliver(desktopIdentity, projectId, sessionId, {
        ...input,
        // Named with its project, so the chat it came from opens.
        author:
          input.author.kind === "agent" && authorProjectId !== projectId
            ? { ...input.author, projectId: authorProjectId }
            : input.author,
        causation,
      });
    },
    interrupt: async (projectId, sessionId) =>
      catamorphic.core.agentSessions?.interrupt(
        desktopIdentity,
        projectId,
        sessionId,
      ),
    // As the person: the assistant passes on what they told it.
    answer: async (projectId, sessionId, { requestId, answers }) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      const receipt = await service.command(
        desktopIdentity,
        projectId,
        sessionId,
        {
          type: "respond",
          commandId: randomUUID(),
          requestId,
          response: { kind: "question", answers },
        },
      );
      if (receipt.status === "rejected")
        throw new Error(
          receipt.error?.message ?? "The chat did not take the answer.",
        );
    },
    follow: async ({ follower, followed, title, on }) => {
      if (!on) {
        sessionNotes.unfollow(followed.sessionId);
        return;
      }
      // A session the assistant started reports its own result.
      const detail = await catamorphic.core.agentSessions
        ?.get(desktopIdentity, followed.projectId, followed.sessionId)
        .catch(() => null);
      await sessionNotes.follow({
        follower,
        followed,
        title,
        reportsResults: detail?.parentSessionId !== follower.sessionId,
      });
    },
    hidden: (sessionId) => incognitoSessions?.has(sessionId) ?? false,
  };
  agentRegistry.setAssistant({
    tools: assistantTools(assistantAccess),
    // It follows the sessions it starts (ADR 0216).
    follow: (input) => assistantAccess.follow({ ...input, on: true }),
  });
  agentRegistry.workspaceToolkit?.setSessionCoordinationBridge({
    list: (projectId, sessionId) =>
      sessionPeersResolver?.(projectId, sessionId) ?? Promise.resolve([]),
    read: async (projectId, ownSessionId, peerSessionId) => {
      const peers = await sessionPeersResolver?.(projectId, ownSessionId);
      if (!peers?.some((peer) => peer.id === peerSessionId)) return null;
      return readTranscript(projectId, peerSessionId);
    },
    send: async (projectId, ownSessionId, peerSessionId, content, mode) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      const peers = await sessionPeersResolver?.(projectId, ownSessionId);
      if (!peers?.some((peer) => peer.id === peerSessionId)) {
        throw new Error("That project session is not visible.");
      }
      const ownSession = await service.get(
        desktopIdentity,
        projectId,
        ownSessionId,
      );
      return service.deliver(desktopIdentity, projectId, peerSessionId, {
        content,
        author: {
          kind: "agent",
          sessionId: ownSessionId,
          agentId: ownSession.agentId,
        },
        mode,
      });
    },
    spawn: async (projectId, sessionId, input) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.createSubsession(
        desktopIdentity,
        projectId,
        sessionId,
        input,
      );
    },
    listSubsessions: async (projectId, sessionId) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.listSubsessions(desktopIdentity, projectId, sessionId);
    },
    waitForSubsessions: async (projectId, sessionId, input) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.waitForSubsessions(
        desktopIdentity,
        projectId,
        sessionId,
        input,
      );
    },
    interruptSubsession: async (projectId, sessionId, childSessionId) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      await service.interruptSubsession(
        desktopIdentity,
        projectId,
        sessionId,
        childSessionId,
      );
    },
    requestAttention: async (projectId, sessionId) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.requestAttention(desktopIdentity, projectId, sessionId);
    },
    setActivity: async (projectId, sessionId, activity) => {
      await catamorphic.core.agentSessions?.setActivity(
        desktopIdentity,
        projectId,
        sessionId,
        activity,
      );
    },
    setMetadata: async (projectId, sessionId, values) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.setMetadata({
        identity: desktopIdentity,
        projectId,
        sessionId,
        values,
      });
    },
    readMetadata: async (projectId, sessionId) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.metadata({
        identity: desktopIdentity,
        projectId,
        sessionId,
      });
    },
  });
  agentRegistry.workspaceToolkit?.setTodoListBridge({
    read: async (projectId, sessionId) => {
      const detail = await catamorphic.core.agentSessions?.get(
        desktopIdentity,
        projectId,
        sessionId,
      );
      if (!detail) throw new Error("Agent sessions are not configured");
      return detail.todos;
    },
    replace: async (projectId, sessionId, items) => {
      const service = catamorphic.core.agentSessions;
      if (!service) throw new Error("Agent sessions are not configured");
      return service.replaceTodos(desktopIdentity, projectId, sessionId, items);
    },
  });
  const returnSessionToProjectFolder = ({
    projectId,
    sessionId,
  }: {
    projectId: string;
    sessionId: string;
  }) =>
    sessionCheckouts.withAssignmentLock({
      projectId,
      operation: async () => {
        const root = projectRoots.getSync(projectId);
        if (!root) throw new Error(`Project '${projectId}' has no folder`);
        if (await requiresIsolatedCheckout(projectId, sessionId, root)) {
          throw new Error(
            "Isolation policy prevents using the project folder while another protected session is running there.",
          );
        }
        return sessionCheckouts.returnPrimary({ projectId, sessionId });
      },
    });
  agentRegistry.workspaceToolkit?.setCheckoutBridge({
    current: (projectId, sessionId) =>
      sessionCheckouts.describe({ projectId, sessionId }),
    list: (projectId) => sessionCheckouts.list(projectId),
    create: async (projectId, sessionId) => {
      return sessionCheckouts.createManaged({
        projectId,
        sessionId,
        ensureAvailable: async (checkoutPath) => {
          if (
            await requiresIsolatedCheckout(projectId, sessionId, checkoutPath)
          ) {
            throw new Error(
              "Isolation policy prevents sharing the new worktree with another running session.",
            );
          }
        },
      });
    },
    use: (projectId, sessionId, checkoutPath) =>
      sessionCheckouts.withAssignmentLock({
        projectId,
        operation: async () => {
          if (
            await requiresIsolatedCheckout(projectId, sessionId, checkoutPath)
          ) {
            throw new Error(
              "Isolation policy prevents using a checkout occupied by another running session.",
            );
          }
          return sessionCheckouts.adopt({
            projectId,
            sessionId,
            path: checkoutPath,
          });
        },
      }),
    returnToPrimary: (projectId, sessionId) =>
      returnSessionToProjectFolder({ projectId, sessionId }),
  });
  agentRegistry.workspaceToolkit?.setSessionVisibility(
    async (_projectId, sessionId) =>
      !(incognitoSessions?.has(sessionId) ?? false),
  );

  // The workspace toolkit's read_tab expands chat tabs into transcripts;
  // the chat store only exists from here on.
  agentRegistry.workspaceToolkit?.setChatTranscriptReader(
    async (projectId, sessionId) => {
      if (incognitoSessions?.has(sessionId)) return null;
      return readTranscript(projectId, sessionId);
    },
  );

  // The agent's set_chat_icon tool writes straight through the chat store
  // (works for every harness — ai-sdk mounts it as a tool, Claude Code as
  // an MCP tool).
  agentRegistry.workspaceToolkit?.setChatIconSetter(
    async (projectId, sessionId, icon) => {
      await catamorphic.core.agentSessions?.setIcon(
        { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
        projectId,
        sessionId,
        icon,
      );
    },
  );

  // The agent's build_app tool: compile in the dev sandbox and (usually)
  // publish, so "build me a dashboard" ends with something the user can
  // open — not an unpublished draft.
  agentRegistry.workspaceToolkit?.setAppBuilder(
    async (projectId, appName, publish) => {
      const apps = catamorphic.core.apps;
      if (!apps) return { status: "failed", error: "Apps are not configured" };
      const identity = {
        tenantId: DESKTOP_TENANT_ID,
        externalUserId: DESKTOP_USER_ID,
      };
      // Published builds compile a pinned commit: commit the dev tree
      // (pulling any in-flight sandbox work back first) and build that sha.
      const commitSha = publish
        ? await apps.commitDevTree({
            identity,
            projectId,
            message: `Publish ${appName}`,
          })
        : undefined;
      const version = await apps.build({
        identity,
        projectId,
        appName,
        kind: publish ? "published" : "preview",
        commitSha,
      });
      if (version.status !== "ready") {
        return {
          status: "failed",
          versionId: version.id,
          error: version.error ?? "Build failed",
        };
      }
      if (!publish) return { status: "preview_ready", versionId: version.id };
      await apps.publish({ identity, projectId, versionId: version.id });
      return { status: "published", versionId: version.id };
    },
  );

  // The agent's git tools (ADR 0044): explicit sync and PR creation on the
  // project's linked remote, through the provider-agnostic core service.
  agentRegistry.workspaceToolkit?.setGitBridge({
    sync: async (projectId, sessionId) => {
      const checkout = usableCheckout(
        await sessionCheckouts.describe({ projectId, sessionId }),
      );
      if (checkout.kind !== "primary") {
        return {
          status: "isolated",
          branch: checkout.branch,
          note: "This session is isolated, so main was not synced. Use create_pull_request to share this worktree's changes.",
        };
      }
      // Core decides by the project's remote ownership (ADR 0170): an
      // attached repository is only fetched and fast-forwarded.
      return syncReport(
        await catamorphic.core.remoteSync.sync(
          { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
          projectId,
        ),
      );
    },
    // The chat's checkout, then core's one function (ADR 0345): push its
    // branch as the chat's own, open the pull request, record it.
    createPullRequest: (projectId, sessionId, input) =>
      openChatPullRequest({
        pullRequests: catamorphic.core.pullRequests,
        checkouts: sessionCheckouts,
        identity: desktopIdentity,
        projectId,
        sessionId,
        ...input,
      }),
  });

  // Host-tier skills: framework defaults plus desktop configuration guidance,
  // staged for native discovery and listed in every harness's system prompt.
  try {
    hostSkillsRuntime = materializeHostSkills(
      paths.hostSkillsDir,
      catamorphic.core.hostSkillFiles,
    );
  } catch (cause) {
    // Skills are additive; a failed materialization must not stop boot.
    console.warn("[desktop] host-skills materialization failed:", cause);
  }

  // The agent's read_skill tool: by-name skill content from either tier,
  // through core's SkillsService (project files win name collisions).
  agentRegistry.workspaceToolkit?.setSkillReader(async (projectId, name) => {
    const result = await catamorphic.core.skills.read(
      { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
      projectId,
      name,
    );
    if (!result) return null;
    return {
      name: result.skill.name,
      source: result.skill.source,
      path: result.skill.path,
      content: result.content,
    };
  });

  // Fastify's default 1MB body cap rejects a single pasted screenshot;
  // media attachments are ~10MB each (base64 4/3), the composer caps the
  // total it sends well below this.
  const app: FastifyInstance = Fastify({
    logger: {
      level: "warn",
      serializers: { req: requestLogFields, err: errorLogFields },
    },
    bodyLimit: 96 * 1024 * 1024,
    // Windows are already closed at shutdown. Remaining Chromium requests
    // must not keep HTTP close (and therefore the database flush) waiting.
    forceCloseConnections: true,
  });
  app.setErrorHandler(apiErrorResponse);
  app.setNotFoundHandler(apiNotFoundResponse);
  // A linked project is a remote authority. Never execute its API operations
  // under the desktop's loopback root identity.
  app.addHook("preHandler", async (request, reply) => {
    const match = request.url.match(/^\/api\/projects\/([^/?]+)(?:[/?]|$)/);
    if (!match?.[1]) return;
    await forwardRemoteApi({
      request,
      reply,
      profiles: profileConfig,
      projectId: decodeURIComponent(match[1]),
      apiPath: request.url.slice(4),
    });
  });
  app.route<{ Params: { projectId: string; "*": string } }>({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    url: "/desktop/projects/:projectId/remote-api/*",
    handler: async (request, reply) => {
      const params = request.params;
      const query = request.url.includes("?")
        ? request.url.slice(request.url.indexOf("?"))
        : "";
      const forwarded = await forwardRemoteApi({
        request,
        reply,
        profiles: profileConfig,
        projectId: params.projectId,
        apiPath: `/${params["*"].replace(/^api\//, "")}${query}`,
      });
      if (!forwarded)
        return reply
          .status(404)
          .send({ error: "Project has no remote authority" });
    },
  });
  // Chat lists in the app's windows refresh on these hints rather than on
  // a short poll (ADR 0229).
  const sessionsListeners = new Set<() => void>();
  const sessionHints = startSessionChangeHints({
    wakeups: catamorphic.core.wakeups,
    send: () => {
      for (const listener of sessionsListeners) listener();
    },
  });
  // Chats a terminal holds (ADR 0391): Claude Code's or Codex's own
  // interface in the chat's place, reaching Work through the chat's tools
  // and its hooks.
  const terminalChatIdentity = {
    tenantId: DESKTOP_TENANT_ID,
    externalUserId: DESKTOP_USER_ID,
  };
  const terminalChats = new TerminalChats({
    stateFile: path.join(paths.root, "terminal-chats.json"),
    agent: (agentId) => agentRegistry.terminalChatAgent(agentId),
    createSession: async ({
      projectId,
      agentId,
      harness,
      nativeSessionId,
      cwd,
      sourcePath,
    }) => {
      const sessions = catamorphic.core.agentSessions;
      if (!sessions) throw new Error("agent sessions unavailable");
      const now = new Date().toISOString();
      // An import with nothing in it yet: the chat is listed at once and
      // bound to the session id the CLI is started with (ADR 0233), or to
      // Codex's thread once it names it.
      const created = await sessions.importTranscript(
        terminalChatIdentity,
        projectId,
        {
          transcript: {
            harness,
            nativeSessionId,
            cwd,
            title: null,
            model: null,
            startedAt: now,
            turns: [],
          },
          sourcePath,
          contentSha256: createHash("sha256").digest("hex"),
          sourceModifiedAt: now,
          agentId,
          source: "desktop",
        },
      );
      if (!created.sessionId) throw new Error("Work could not make this chat.");
      sessionHints.hint();
      return { sessionId: created.sessionId };
    },
    bindSession: async ({ projectId, ...input }) => {
      const sessions = catamorphic.core.agentSessions;
      if (!sessions) throw new Error("agent sessions unavailable");
      const { outcome } = await sessions.bindImportedSession(
        terminalChatIdentity,
        projectId,
        input,
      );
      return outcome;
    },
    importedSession: async ({ projectId, sessionId }) => {
      const sessions = catamorphic.core.agentSessions;
      if (!sessions) throw new Error("agent sessions unavailable");
      const detail = await sessions
        .get(terminalChatIdentity, projectId, sessionId)
        .catch((error: unknown) => {
          // A deleted chat is gone; anything else is asked again later.
          if (error instanceof AgentSessionNotFoundError) return undefined;
          throw error;
        });
      if (!detail?.imported) return undefined;
      return {
        harness: detail.imported.harness,
        nativeSessionId: detail.imported.nativeSessionId,
        agentId: detail.agentId,
        continuedInWork: detail.snapshot.turns.some(
          (turn) => turn.providerThreadId !== null,
        ),
        archived: detail.visibility === "archived",
      };
    },
    projectRoot: (projectId) => projectRoots.getSync(projectId) ?? undefined,
    workingDirectory: (input) => sessionCheckouts.resolve(input),
    tools: async ({ projectId, sessionId, agentId }) => {
      const surface = agentRegistry.capabilitySurface(agentId);
      if (!surface) return [];
      const workingDirectory = await sessionCheckouts
        .resolve({ projectId, sessionId })
        .catch(() => undefined);
      return terminalChatTools({
        tools: surface.tools,
        context: {
          projectId,
          sessionId,
          caller: terminalChatIdentity,
          ...(workingDirectory ? { workingDirectory } : {}),
        },
      });
    },
    tmux: () => findTmux(),
    heldChanged: () => externalSessions.refresh(),
    hint: (nativeSessionId) => externalSessions.hint(nativeSessionId),
    settled: ({ projectId, sessionId }) => {
      // The tabs the CLI's turn drove go back to the person.
      void workspaceBridge
        ?.releaseTurn(projectId, { sessionId })
        .catch(() => {});
    },
    log: (message, error) => console.warn(`[desktop] ${message}`, error),
  });
  // Chats Claude Code and Codex ran outside Work, imported beside its own
  // (ADR 0233); off until an agent's "Sync chats from" switch turns it on.
  const externalSessions = new ExternalSessionImporter({
    homes: externalSessionHomes(),
    stateFile: path.join(paths.root, "external-session-imports.json"),
    profiles: () =>
      profiles.list().profiles.map((profile) => {
        const config = profileConfig.forProfile(profile.id);
        const agents = config.agents.listMetadata();
        const remoteLinks = config.remoteProjects.list();
        // The first agent of each tool whose "Sync chats from" switch is on.
        const importer = (harness: "claude-code" | "codex") =>
          agents.find(
            (agent) => agent.harness === harness && agent.syncSessions,
          )?.id;
        const claude = importer("claude-code");
        const codex = importer("codex");
        return {
          id: profile.id,
          importers: {
            ...(claude ? { "claude-code": claude } : {}),
            ...(codex ? { codex } : {}),
          },
          // Every project with a folder this profile owns, those it
          // has not claimed yet included. A connected project's chats live
          // on its server (ADR 0098): it imports none.
          projectIds: projectRoots
            .projectIds()
            .filter(
              (projectId) =>
                profiles.profileForProject(projectId).id === profile.id &&
                !remoteLinks[projectId],
            ),
        };
      }),
    projectRoot: (projectId) => projectRoots.getSync(projectId),
    readers: {
      "claude-code": ({ nativeSessionId }) =>
        new ClaudeCodeTranscriptReader({ sessionId: nativeSessionId }),
      codex: () => new CodexRolloutReader(),
    },
    importTranscript: async ({ projectId, agentId, ...input }) => {
      const sessions = catamorphic.core.agentSessions;
      if (!sessions) throw new Error("agent sessions unavailable");
      return sessions.importTranscript(
        { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
        projectId,
        { ...input, agentId, source: "desktop" },
      );
    },
    held: () => terminalChats.held(),
    changed: () => sessionHints.hint(),
    log: (message, error) => console.warn(`[desktop] ${message}`, error),
  });
  externalSessions.refresh();
  // CLIs still running in tmux from before reach Work again at once; a
  // chat deleted, archived or continued by a Work turn lets its terminal go.
  terminalChats.serveHeld();
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  const reconcileTerminalChats = () => {
    if (reconcileTimer) return;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      void terminalChats.reconcile();
    }, 500);
    reconcileTimer.unref?.();
  };
  const stopReconciling = [
    catamorphic.core.wakeups.subscribe("chats", reconcileTerminalChats),
    catamorphic.core.wakeups.subscribe("sessions", reconcileTerminalChats),
  ];
  reconcileTerminalChats();
  app.addHook("onResponse", (request, _reply, done) => {
    // A request that changes chats (from any window, tool or client) hints
    // beside core's own hints; other project requests never do.
    if (
      changesChatLists({
        method: request.method,
        route: request.routeOptions.url,
      })
    )
      sessionHints.hint();
    done();
  });
  app.addHook("onSend", (request, reply, payload, done) => {
    if (
      request.method === "GET" &&
      request.url.startsWith("/api/connection-authorizations/callback?") &&
      request.headers.accept?.includes("text/html")
    ) {
      reply
        .type("text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .header(
          "content-security-policy",
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
      done(
        null,
        connectionAuthorizationPage({ success: reply.statusCode < 400 }),
      );
    } else done(null, payload);
  });
  instrumentHttpServer(app);
  // The API answers as the person at this computer: web pages in any
  // browser on it must not reach it (local-api-guard.ts).
  const apiToken = newDesktopApiToken();
  app.addHook("onRequest", async (request, reply) => {
    const refusal = localApiRefusal({
      method: request.method,
      url: request.url,
      headers: request.headers,
      port: request.socket.localPort ?? 0,
      token: apiToken,
    });
    if (refusal) return reply.status(403).send({ error: refusal });
  });
  await app.register(cors, {
    origin: [
      "work-internal://shell",
      ...(!electronApp.isPackaged && process.env.ELECTRON_RENDERER_URL
        ? [new URL(process.env.ELECTRON_RENDERER_URL).origin]
        : []),
    ],
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
  // The desktop is a single-user host: every request is the one local user,
  // a builder with the full project surface. This line is the whole of the
  // desktop's identity story — there is no default inside the plugin.
  await app.register(catamorphicPlugin, {
    core: catamorphic.core,
    identity: () => ({
      tenantId: DESKTOP_TENANT_ID,
      externalUserId: DESKTOP_USER_ID,
    }),
    prefix: "/api",
  });

  // MCP Apps view documents, served (not srcdoc'd) so each carries its own
  // CSP instead of inheriting the shell's, which would block inline scripts.
  if (mcpApps) {
    registerConnectorMcpRoute(app, {
      core: () => catamorphic.core,
      agents: agentRegistry,
      mcpApps,
      identity: {
        tenantId: DESKTOP_TENANT_ID,
        externalUserId: DESKTOP_USER_ID,
      },
      tokens: connectorTokens,
    });
  }

  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Embedded server bound to an unexpected address");
  }
  const url = `http://127.0.0.1:${address.port}`;
  apiBaseUrl = url;
  console.log(`[desktop] API ready on ${url}/api`);
  const privateIdentity = {
    tenantId: DESKTOP_TENANT_ID,
    externalUserId: DESKTOP_USER_ID,
  };
  const localProjects = async () => {
    const { items } = await catamorphic.core.projects.list(privateIdentity, {
      limit: 1000,
    });
    return items.map((project) => project.id);
  };
  const customizationProcesses = desktopCustomizationProcesses({
    root: path.join(paths.root, "customization-processes"),
    approvalsFor,
    profiles,
    config: profileConfig,
    rootFor: (projectId) => projectRoots.get(projectId),
    toolchain: () => agentRegistry.nativeToolchainEnvironment(),
    workPorts: () => [address.port],
    projects: localProjects,
    readState: (projectId) =>
      catamorphic.core.privateState.read({
        identity: privateIdentity,
        projectId,
        key: CUSTOMIZATION_PROCESSES_STATE_KEY,
      }),
    writeState: ({ projectId, ifVersion, value }) =>
      catamorphic.core.privateState.write({
        identity: privateIdentity,
        projectId,
        key: CUSTOMIZATION_PROCESSES_STATE_KEY,
        ifVersion,
        value,
      }),
  });
  await customizationProcesses.restore();
  const hasBackgroundWork = async () => {
    if (customizationProcesses.hasEnabled()) return true;
    for (const projectId of await localProjects())
      if (
        await catamorphic.core.privateWorkflows.hasEnabled({
          identity: privateIdentity,
          projectId,
        })
      )
        return true;
    return false;
  };
  // Remote chats' previews, each on its own loopback origin; restored tabs
  // find theirs again (ADR 0209).
  const remotePreviews = new RemotePreviewOrigins({
    file: path.join(paths.root, "remote-previews.json"),
    profiles: profileConfig,
  });
  void remotePreviews
    .restore()
    .catch((error) =>
      console.warn("[desktop] Previews could not listen again", error),
    );

  let shutdownDone: Promise<void> | undefined;

  // PGlite is a single serialized connection; more worker concurrency would
  // only queue on the connection mutex.
  const startWorker = () =>
    catamorphic.startExecutionWorker({ name: "desktop", concurrency: 1 });
  let worker: ReturnType<typeof startWorker> | null = startWorker();
  catamorphic.startAgentWorker({
    resolveIdentity: async ({ tenantId, externalUserId }) =>
      tenantId === DESKTOP_TENANT_ID && externalUserId === DESKTOP_USER_ID
        ? { tenantId, externalUserId }
        : null,
  });
  let notificationTick: Promise<unknown> | undefined;
  const notificationTimer = setInterval(() => {
    if (shutdownDone || notificationTick) return;
    notificationTick = catamorphic.core.notifications
      .publishFailedAgentTurns({ authorityHostId: hostId })
      .then(() =>
        catamorphic.core.notifications.drain(`desktop-notifications:${hostId}`),
      )
      .catch((error) =>
        console.warn("[catamorphic] Notification delivery failed", error),
      )
      .finally(() => {
        notificationTick = undefined;
      });
  }, 5_000);
  notificationTimer.unref();
  const projectEventWorker = startProjectEventMonitorWorker({
    monitors: catamorphic.core.projectEventMonitors,
    providers: catamorphic.core.projectEventSources,
    placement: "local",
    idlePollMs: DESKTOP_IDLE_POLL_MS,
    wakeups: catamorphic.core.wakeups,
  });
  const eventDispatcher = startEventDispatcher({ core: catamorphic.core });
  const suspendExecution = async () => {
    await clientRunners.stop();
    const current = worker;
    worker = null;
    await current?.stop().catch(() => {});
  };
  const resumeExecution = () => {
    if (shutdownDone) return;
    clientRunners.resume();
    if (worker) return;
    worker = startWorker();
  };

  // Project workspaces type-check `trigger()` against a generated
  // work-triggers.d.ts; refresh it everywhere in the background so
  // the coding agent always sees the host's current kinds.
  void triggers
    .syncAllProjectTypes((projectId) =>
      projectRoots.checkpointsEnabled(projectId),
    )
    .catch(() => {});

  // Remote sync sweep (ADR 0044): converge every linked project at boot and
  // on an interval. Sync also fires after each settled turn; the service
  // coalesces overlapping calls per project.
  const identity = {
    tenantId: DESKTOP_TENANT_ID,
    externalUserId: DESKTOP_USER_ID,
  };
  const syncAllRemotes = async () => {
    const { items } = await catamorphic.core.projects.list(identity, {
      limit: 100,
    });
    for (const project of items) {
      if (!projectRoots.checkpointsEnabled(project.id)) continue;
      catamorphic.core.remoteSync.syncInBackground(identity, project.id);
    }
  };
  void syncAllRemotes().catch(() => {});
  const remoteSyncTimer = setInterval(
    () => void syncAllRemotes().catch(() => {}),
    10 * 60 * 1000,
  );
  let scheduleTick: Promise<void> | undefined;
  const runScheduleTick = async () => {
    const { items } = await catamorphic.core.projects.list(identity, {
      limit: 1_000,
    });
    for (const project of items) {
      if (shutdownDone) return;
      // Enablements are host-owned durable state. Synced workflow source alone
      // does not activate a schedule; locally created temporary workflows must
      // still run when their project is linked to a remote.
      await catamorphic.core.schedules.tick({
        identity,
        projectId: project.id,
      });
    }
  };
  const tickSchedules = (): Promise<void> => {
    if (shutdownDone) return Promise.resolve();
    scheduleTick ??= runScheduleTick().finally(() => {
      scheduleTick = undefined;
    });
    return scheduleTick;
  };
  void tickSchedules().catch(() => {});
  const scheduleTimer = setInterval(
    () => void tickSchedules().catch(() => {}),
    15_000,
  );
  sessionMirror.syncMailboxesInBackground();
  const sessionMailboxTimer = setInterval(
    () => sessionMirror.syncMailboxesInBackground(),
    5_000,
  );
  // Remote environments (ADR 0184): the member's chosen files, sent to each
  // linked server whose Environments allow them. Sign-ins stay on the
  // machine they were made on (ADR 0199).
  const personalEnvironment = desktopPersonalEnvironment({
    profiles,
    profileConfig,
    projectRoot: (projectId) => projectRoots.get(projectId),
  });
  personalEnvironment.start();
  sessionMirror.syncMirrorsInBackground();
  const sessionMirrorTimer = setInterval(
    () => sessionMirror.syncMirrorsInBackground(),
    30_000,
  );

  const shutdown = () => {
    shutdownDone ??= (async () => {
      mcpAppViews?.dispose();
      await clientRunners.stop();
      personalEnvironment.stop();
      clearInterval(remoteSyncTimer);
      clearInterval(notificationTimer);
      clearInterval(sessionMailboxTimer);
      clearInterval(sessionMirrorTimer);
      // Before the slow steps below: no rewrite may start during shutdown.
      const compactionStopped = tableCompactor.stop();
      stopOriginCompaction();
      const sessionImports = externalSessions.dispose();
      for (const stop of stopReconciling) stop();
      clearTimeout(reconcileTimer);
      const terminalChatsStopped = terminalChats.dispose();
      sessionHints.dispose();
      sessionsListeners.clear();
      clearInterval(scheduleTimer);
      sessionNotes.dispose();
      signInRecovery.dispose();
      await shutdownDesktopServices({
        steps: [
          // A read in flight stops before the services it imports into.
          { name: "session imports", dispose: () => sessionImports },
          { name: "terminal chats", dispose: () => terminalChatsStopped },
          { name: "schedules", dispose: () => scheduleTick?.catch(() => {}) },
          {
            name: "notifications",
            dispose: async () => {
              await notificationTick;
            },
          },
          { name: "project events", dispose: () => projectEventWorker.stop() },
          {
            name: "watcher dispatch",
            dispose: () => eventDispatcher.stop(),
          },
          { name: "workflow execution", dispose: suspendExecution },
          {
            name: "customization processes",
            dispose: () => customizationProcesses.close(),
          },
          { name: "previews", dispose: () => remotePreviews.close() },
          { name: "HTTP server", dispose: () => app.close() },
          { name: "framework services", dispose: () => catamorphic.close() },
          { name: "table compaction", dispose: () => compactionStopped },
          // After the turns stopped: the harnesses kept warm for their chats.
          { name: "warm harnesses", dispose: () => agentRegistry.dispose() },
          // The host owns Kysely. Always attempt its WAL flush last and report
          // a failure instead of silently treating an unsafe shutdown as clean.
          // Work the quit caught between two statements sends the next one
          // first: Kysely refuses it from the moment it is destroyed.
          {
            name: "database",
            dispose: async () => {
              await pglite.quiet();
              await db.destroy();
            },
          },
        ],
      });
    })();
    return shutdownDone;
  };

  void notifications
    .restore(host.launchNotificationId)
    .catch((error: unknown) =>
      console.warn(
        "[desktop] Notification destinations could not be restored:",
        error,
      ),
    );
  return {
    url,
    apiToken,
    mcpAppViews,
    clientRunners,
    catamorphic,
    customizationProcesses,
    hasBackgroundWork,
    github,
    projectRoots,
    sessionCheckouts,
    returnSessionToProjectFolder,
    workspaceStates,
    agentRegistry,
    signInRecovery,
    triggers,
    get hasCodingAgent() {
      return agentRegistry.hasAgents();
    },
    suspendExecution,
    resumeExecution,
    syncSessionMailboxes: () => sessionMirror.syncMailboxesInBackground(),
    personalEnvironment,
    onSessionsChanged: (listener) => {
      sessionsListeners.add(listener);
      return () => sessionsListeners.delete(listener);
    },
    sessionMoveEligibility: (projectId, sessionId) =>
      sessionMirror.eligibility(projectId, sessionId),
    moveSessionToServer: (projectId, sessionId) =>
      sessionMirror.moveToServer(projectId, sessionId),
    openRemotePreview: (address) => remotePreviews.open(address),
    refreshExternalSessions: () => externalSessions.refresh(),
    terminalChats,
    shutdown,
  };
}

function loadOrCreateHostId(file: string): string {
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // First boot creates a stable identity below.
  }
  const hostId = `desktop:${randomUUID()}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${hostId}\n`, { mode: 0o600 });
  return hostId;
}
