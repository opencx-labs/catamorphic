import type {
  ArtifactRef,
  BatchItemStep,
  CallRunInput,
  CancelRunInput,
  CatamorphicCore,
  CodeHostRepository,
  ConnectionRecord,
  WorkflowDetail as CoreWorkflowDetail,
  WorkflowSummary as CoreWorkflowSummary,
  CreateProjectInput,
  EnrollmentConflictPolicy,
  GetRunInput,
  Identity,
  ListBatchItemStepsInput,
  ListBatchItemsInput,
  ListBatchItemsResult,
  ListProjectsInput,
  ListProjectsResult,
  ListRunsInput,
  ListRunsResult,
  PauseRunInput,
  Project,
  ProjectFileEntry,
  ProjectPermissionRef,
  PublishedRevision,
  ResumeRunInput,
  ResumeRunPauseInput,
  Run,
  RunCallOutcome,
  RunDetail,
  RunSignalReceipt,
  SignalRunInput,
  TriggerBindingInfo,
  TriggerFireResult,
  TriggerKindInfo,
  TriggerMode,
  TriggerProductionRunInput,
  UpdateProjectInput,
  WorkflowEnablement,
  WorkflowEnablementOwner,
  WorkflowEnablementPreview,
  WriteFileInput,
} from "@catamorphic/core";
import type { Json } from "@catamorphic/db";
import { correlationAttributes, withTelemetryContext } from "@catamorphic/otel";
import type { AgentCapabilityGateway } from "@catamorphic/sandbox";
import type { TriggerKindDefinition } from "./define-trigger-kind.js";

export type WorkflowSummary = Omit<CoreWorkflowSummary, "execution">;
type PublicWorkflowNode = Omit<
  CoreWorkflowDetail["nodes"][number],
  "workflowTarget"
>;
export type WorkflowDetail = Omit<CoreWorkflowDetail, "execution" | "nodes"> & {
  nodes: PublicWorkflowNode[];
};

export interface ProjectsResource {
  create(args: CreateProjectInput): Promise<Project>;
  list(args: ListProjectsInput): Promise<ListProjectsResult>;
  get(args: { projectId: string }): Promise<Project>;
  update(args: { projectId: string } & UpdateProjectInput): Promise<Project>;
  delete(args: { projectId: string }): Promise<void>;
}

/**
 * Repositories through the caller's personal code-host connection (ADR
 * 0177). The connection itself is authorized through core connections
 * (`core.connections.beginPersonalAuthorization`).
 */
export interface CodeHostsResource {
  /** The caller's personal connection to the host's provider, if any. */
  connection(args: { provider: string }): Promise<ConnectionRecord | null>;
  listRepositories(args: { provider: string }): Promise<CodeHostRepository[]>;
  /** Clone a repository into a new project it is attached to (ADR 0170). */
  importRepository(args: {
    provider: string;
    fullName: string;
    name?: string;
  }): Promise<Project>;
  /** Publish an unlinked project to a new repository Work owns (ADR 0170). */
  publishProject(args: {
    projectId: string;
    provider: string;
    name: string;
    organization?: string;
    visibility?: "private" | "public";
  }): Promise<{ fullName: string; remoteUrl: string }>;
}

export interface WorkflowsResource {
  list(args: { projectId: string; ref?: string }): Promise<WorkflowSummary[]>;
  get(args: {
    projectId: string;
    workflowName: string;
    ref?: string;
  }): Promise<WorkflowDetail>;
}

export interface WorkflowEnablementsResource {
  preview(args: {
    projectId: string;
    workflowName: string;
    environment?: string;
    owner?: WorkflowEnablementOwner;
    connectionSelections?: Readonly<Record<string, string>>;
    commitSha?: string;
    remoteBranch?: string;
  }): Promise<WorkflowEnablementPreview>;
  create(args: {
    projectId: string;
    workflowName: string;
    environment?: string;
    owner?: WorkflowEnablementOwner;
    connectionSelections?: Readonly<Record<string, string>>;
    commitSha?: string;
    remoteBranch?: string;
    consentDigest: string;
    temporary?: boolean;
    expiresAt?: Date;
    /** Move to each newly published revision (ADR 0330); default true. */
    follow?: boolean;
  }): Promise<WorkflowEnablement>;
  list(args: {
    projectId: string;
    workflowName?: string;
    includeAll?: boolean;
  }): Promise<WorkflowEnablement[]>;
  get(args: { enablementId: string }): Promise<WorkflowEnablement>;
  disable(args: { enablementId: string }): Promise<WorkflowEnablement>;
  reenable(args: { enablementId: string }): Promise<WorkflowEnablement>;
  updateDeployment(args: {
    enablementId: string;
    consentDigest: string;
  }): Promise<WorkflowEnablement>;
  /** Turn following the published program on or off (ADR 0330). */
  setFollow(args: {
    enablementId: string;
    follow: boolean;
  }): Promise<WorkflowEnablement>;
}

export interface FilesResource {
  list(args: { projectId: string }): Promise<ProjectFileEntry[]>;
  read(args: { projectId: string; path: string }): Promise<string>;
  readAll(args: { projectId: string }): Promise<Record<string, string>>;
  write(
    args: { projectId: string; path: string } & WriteFileInput,
  ): Promise<string>;
}

export interface RunsResource {
  triggerProduction(
    args: Omit<TriggerProductionRunInput, "identity">,
  ): Promise<Run>;
  /**
   * Start a run of an enabled automation, as the automation itself: under
   * the owner and authority already consented to, whoever this client is
   * bound to (ADR 0370). Allowed to a member for their own automation and,
   * for a project automation, to an identity holding `automations:write`;
   * either must be allowed to run the workflow.
   */
  triggerWithEnablement(
    args: Omit<TriggerProductionRunInput, "identity" | "environment"> & {
      enablementId: string;
    },
  ): Promise<Run>;
  /**
   * Triggers a run and drives it inline until it settles or reaches a
   * durable wait — the request-path shape of execution. Same authorization
   * and durable run record as `triggerProduction`; a `suspended` outcome
   * carries the run id for `get` polling.
   */
  call(args: Omit<CallRunInput, "identity">): Promise<RunCallOutcome>;
  list(args: Omit<ListRunsInput, "identity">): Promise<ListRunsResult>;
  get(args: Omit<GetRunInput, "identity">): Promise<RunDetail>;
  cancel(args: Omit<CancelRunInput, "identity">): Promise<Run>;
  /** Buffer or deliver a callback to one explicitly addressed run generation. */
  signalByKey(
    args: Omit<SignalRunInput, "identity">,
  ): Promise<RunSignalReceipt>;
  /** Terminates the live run for a key. Resolves null when none was live. */
  cancelByKey(args: {
    projectId: string;
    workflowName: string;
    correlationKey: string;
    reason?: string;
  }): Promise<Run | null>;
  pauseProcessing(args: Omit<PauseRunInput, "identity">): Promise<Run>;
  resumeProcessing(args: Omit<ResumeRunInput, "identity">): Promise<Run>;
  submitInput(args: Omit<ResumeRunPauseInput, "identity">): Promise<Run>;
  listItems(
    args: Omit<ListBatchItemsInput, "identity">,
  ): Promise<ListBatchItemsResult>;
  listItemSteps(
    args: Omit<ListBatchItemStepsInput, "identity">,
  ): Promise<BatchItemStep[]>;
}

/** A trigger kind reference: the typed definition value, or its bare name. */
export type TriggerKindRef<Payload = Json, Config = Json> =
  | TriggerKindDefinition<Payload, Config>
  | string;

/**
 * Custom trigger surface. Fire a host-defined kind with a payload and every
 * workflow bound to it at the production commit runs; pass the
 * `defineTriggerKind` value as `kind` and the payload/config types flow
 * through. Sync firings return settled outcomes, detaching to the queue —
 * with an honest `suspended` outcome — at the first durable wait; check
 * `canSuspend` on a binding for the workflows where that can happen.
 */
export interface TriggersResource {
  /** The host's registered kinds, as static metadata. */
  kinds(): TriggerKindInfo[];
  list<Config = Json>(args: {
    projectId: string;
    kind?: TriggerKindRef<Json, Config>;
  }): Promise<Array<Omit<TriggerBindingInfo, "config"> & { config: Config }>>;
  fire<Payload = Json>(args: {
    projectId: string;
    kind: TriggerKindRef<Payload, Json>;
    payload: Payload;
    /** Defaults to async. */
    mode?: TriggerMode;
    /** Restrict to these bound workflows (e.g. the one tool the AI called). */
    workflows?: readonly string[];
    correlationKey?: string;
    onConflict?: EnrollmentConflictPolicy;
    /** This delivery's identity; the kind's `deliveryKey` when absent. */
    deliveryKey?: string;
    /** Sync only: wall-clock budget before detaching. Defaults to 30s. */
    budgetMs?: number;
  }): Promise<TriggerFireResult>;
  /**
   * Writes the generated `work-triggers.d.ts` into the project's dev
   * tree when drifted from the registered kinds.
   */
  syncTypes(args: {
    projectId: string;
  }): Promise<{ paths: string[]; updated: boolean }>;
}

function withIdentity<T>(identity: Identity, fn: () => T): T {
  const parent = correlationAttributes();
  return withTelemetryContext(
    {
      attributes: {
        "catamorphic.tenant.id": identity.tenantId,
        "user.id": identity.externalUserId,
      },
      reset:
        parent["catamorphic.tenant.id"] !== identity.tenantId ||
        parent["user.id"] !== identity.externalUserId,
    },
    fn,
  );
}

function kindName(kind: TriggerKindRef<unknown, unknown>): string {
  return typeof kind === "string" ? kind : kind.name;
}

function buildTriggers(
  core: CatamorphicCore,
  identity: Identity,
): TriggersResource {
  return {
    kinds: () => withIdentity(identity, () => core.triggers.listKinds()),
    list: async (args) =>
      withIdentity(
        identity,
        async () =>
          (await core.triggers.list({
            identity,
            projectId: args.projectId,
            kind: args.kind === undefined ? undefined : kindName(args.kind),
          })) as never,
      ),
    fire: (args) =>
      withIdentity(identity, () =>
        core.triggers.fire({
          identity,
          projectId: args.projectId,
          kind: kindName(args.kind),
          payload: args.payload as Json,
          mode: args.mode,
          workflows: args.workflows,
          correlationKey: args.correlationKey,
          onConflict: args.onConflict,
          deliveryKey: args.deliveryKey,
          budgetMs: args.budgetMs,
        }),
      ),
    syncTypes: (args) =>
      withIdentity(identity, () =>
        core.triggers.syncTypes({ identity, projectId: args.projectId }),
      ),
  };
}

function buildProjects(
  core: CatamorphicCore,
  identity: Identity,
): ProjectsResource {
  return {
    create: (args) =>
      withIdentity(identity, () => core.projects.create(identity, args)),
    list: (args) =>
      withIdentity(identity, () => core.projects.list(identity, args)),
    get: ({ projectId }) =>
      withIdentity(identity, () => core.projects.get(identity, projectId)),
    update: ({ projectId, ...input }) =>
      withIdentity(identity, () =>
        core.projects.update(identity, projectId, input),
      ),
    delete: ({ projectId }) =>
      withIdentity(identity, () => core.projects.delete(identity, projectId)),
  };
}

function buildWorkflows(
  core: CatamorphicCore,
  identity: Identity,
): WorkflowsResource {
  return {
    list: async (args) =>
      withIdentity(identity, async () =>
        (await core.workflows.list({ ...args, identity })).map(
          toPublicWorkflowSummary,
        ),
      ),
    get: async (args) =>
      withIdentity(identity, async () =>
        toPublicWorkflowDetail(await core.workflows.get({ ...args, identity })),
      ),
  };
}

function toPublicWorkflowSummary(
  workflow: CoreWorkflowSummary,
): WorkflowSummary {
  const { execution: _execution, ...summary } = workflow;
  return summary;
}

function toPublicWorkflowDetail(workflow: CoreWorkflowDetail): WorkflowDetail {
  const { execution: _execution, nodes, ...detail } = workflow;
  return {
    ...detail,
    nodes: nodes.map(({ workflowTarget: _workflowTarget, ...node }) => node),
  };
}

function buildFiles(core: CatamorphicCore, identity: Identity): FilesResource {
  return {
    list: ({ projectId }) =>
      withIdentity(identity, () =>
        core.projects.listFiles(identity, projectId),
      ),
    read: ({ projectId, path }) =>
      withIdentity(identity, () =>
        core.projects.readFile(identity, projectId, path),
      ),
    readAll: ({ projectId }) =>
      withIdentity(identity, () =>
        core.projects.readAllFiles(identity, projectId),
      ),
    write: ({ projectId, path, ...input }) =>
      withIdentity(identity, () =>
        core.projects.writeFile(identity, projectId, path, input),
      ),
  };
}

function buildCodeHosts(
  core: CatamorphicCore,
  identity: Identity,
): CodeHostsResource {
  return {
    connection: ({ provider }) =>
      withIdentity(
        identity,
        async () =>
          (await core.codeHosts.personalConnection({ identity, provider })) ??
          null,
      ),
    listRepositories: ({ provider }) =>
      withIdentity(identity, () =>
        core.codeHosts.listRepositories({ identity, provider }),
      ),
    importRepository: (args) =>
      withIdentity(identity, () =>
        core.codeHosts.importRepository({ ...args, identity }),
      ),
    publishProject: (args) =>
      withIdentity(identity, () =>
        core.codeHosts.publishProject({ ...args, identity }),
      ),
  };
}

function buildRuns(core: CatamorphicCore, identity: Identity): RunsResource {
  return {
    triggerProduction: (args) =>
      withIdentity(identity, () =>
        core.runs.triggerProduction({ ...args, identity }),
      ),
    // Checked like the HTTP route: the unchecked core method is for
    // Work's own dispatch of schedules and events.
    triggerWithEnablement: (args) =>
      withIdentity(identity, async () => {
        const { run } = await core.runs.runEnablement({ ...args, identity });
        return run;
      }),
    call: (args) =>
      withIdentity(identity, () => core.runs.call({ ...args, identity })),
    list: (args) =>
      withIdentity(identity, () => core.runs.list({ ...args, identity })),
    get: (args) =>
      withIdentity(identity, () => core.runs.get({ ...args, identity })),
    cancel: (args) =>
      withIdentity(identity, () => core.runs.cancel({ ...args, identity })),
    signalByKey: (args) =>
      withIdentity(identity, () =>
        core.runs.signalByKey({ ...args, identity }),
      ),
    cancelByKey: (args) =>
      withIdentity(identity, () =>
        core.runs.cancelByKey({ ...args, identity }),
      ),
    pauseProcessing: (args) =>
      withIdentity(identity, () => core.runs.pause({ ...args, identity })),
    resumeProcessing: (args) =>
      withIdentity(identity, () => core.runs.resume({ ...args, identity })),
    submitInput: (args) =>
      withIdentity(identity, () =>
        core.runs.resumePause({ ...args, identity }),
      ),
    listItems: (args) =>
      withIdentity(identity, () => core.runs.listItems({ ...args, identity })),
    listItemSteps: (args) =>
      withIdentity(identity, () =>
        core.runs.listItemSteps({ ...args, identity }),
      ),
  };
}

/** A project's published revisions and how they went live (ADRs 0330, 0331). */
export interface PublishedRevisionsResource {
  list(args: {
    projectId: string;
    limit?: number;
  }): Promise<PublishedRevision[]>;
  /**
   * Try the project's latest revision again when it failed: its deploy
   * workflow runs again, then followers move. Needs `automations:write`.
   */
  retry(args: { projectId: string }): Promise<PublishedRevision>;
}

function buildPublishedRevisions(
  core: CatamorphicCore,
  identity: Identity,
): PublishedRevisionsResource {
  return {
    list: (args) =>
      withIdentity(identity, () =>
        core.publishedRevisions.list({ ...args, identity }),
      ),
    retry: (args) =>
      withIdentity(identity, () =>
        core.publishedRevisions.retry({ ...args, identity }),
      ),
  };
}

function buildWorkflowEnablements(
  core: CatamorphicCore,
  identity: Identity,
): WorkflowEnablementsResource {
  return {
    preview: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.preview({ ...args, identity }),
      ),
    create: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.create({ ...args, identity }),
      ),
    list: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.list({ ...args, identity }),
      ),
    get: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.get({ ...args, identity }),
      ),
    disable: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.disable({ ...args, identity }),
      ),
    reenable: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.reenable({ ...args, identity }),
      ),
    updateDeployment: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.updateDeployment({ ...args, identity }),
      ),
    setFollow: (args) =>
      withIdentity(identity, () =>
        core.workflowEnablements.setFollow({ ...args, identity }),
      ),
  };
}

/**
 * Catamorphic client bound to a specific host org + host user. Produced by
 * `Catamorphic#forTenant({ tenantId }).forUser({ externalUserId })`. Every call
 * forwards the identity to the underlying core services; hosts never pass ids
 * inline.
 */
export class ScopedClient {
  readonly capabilities: (args: {
    projectId: string;
    sessionId: string;
    allocationId?: string;
  }) => AgentCapabilityGateway;
  readonly sessionArtifacts: ReturnType<typeof buildSessionArtifacts>;
  readonly privateState: ReturnType<typeof buildPrivateState>;
  readonly privateWorkflows: ReturnType<typeof buildPrivateWorkflows>;
  readonly notifications: ReturnType<typeof buildNotifications>;
  readonly apps: ReturnType<typeof buildApps>;
  readonly projects: ProjectsResource;
  readonly workflows: WorkflowsResource;
  readonly workflowEnablements: WorkflowEnablementsResource;
  readonly publishedRevisions: PublishedRevisionsResource;
  readonly files: FilesResource;
  readonly runs: RunsResource;
  readonly triggers: TriggersResource;
  readonly codeHosts: CodeHostsResource;

  constructor(
    core: CatamorphicCore,
    private readonly identity: Identity,
  ) {
    this.capabilities = (args) =>
      core.agentCapabilities.forSession({ ...args, identity });
    this.sessionArtifacts = buildSessionArtifacts(core, identity);
    this.privateState = buildPrivateState(core, identity);
    this.privateWorkflows = buildPrivateWorkflows(core, identity);
    this.notifications = buildNotifications(core, identity);
    this.apps = buildApps(core, identity);
    this.projects = buildProjects(core, identity);
    this.workflows = buildWorkflows(core, identity);
    this.workflowEnablements = buildWorkflowEnablements(core, identity);
    this.publishedRevisions = buildPublishedRevisions(core, identity);
    this.files = buildFiles(core, identity);
    this.runs = buildRuns(core, identity);
    this.triggers = buildTriggers(core, identity);
    this.codeHosts = buildCodeHosts(core, identity);
  }

  get tenantId(): string {
    return this.identity.tenantId;
  }

  get externalUserId(): string {
    return this.identity.externalUserId;
  }
}

/**
 * Intermediate stage produced by `Catamorphic#forTenant({ tenantId })`. Exists
 * so embedders can bind the tenant once at the edge of their request handler,
 * then bind the user id only once they know which user to act as.
 */
export class TenantScopedClient {
  constructor(
    private readonly core: CatamorphicCore,
    readonly tenantId: string,
  ) {}

  /**
   * Binds the user. Omit `scope` only for a host-root identity; a scoped
   * member passes the artifacts it reaches (`*` for every one of a kind) and
   * the project permissions it holds (ADRs 0053, 0055 and 0158). Hosts with
   * committed roles use `core.memberships.identityFor` instead.
   */
  forUser(args: {
    externalUserId: string;
    scope?: readonly ArtifactRef[];
    projectPermissions?: readonly ProjectPermissionRef[];
  }): ScopedClient {
    return new ScopedClient(this.core, {
      tenantId: this.tenantId,
      externalUserId: args.externalUserId,
      ...(args.scope === undefined ? {} : { scope: args.scope }),
      ...(args.projectPermissions === undefined
        ? {}
        : { projectPermissions: args.projectPermissions }),
    });
  }
}

/** The same session source API is available to hosts without HTTP or MCP. */
function buildSessionArtifacts(core: CatamorphicCore, identity: Identity) {
  type Service = CatamorphicCore["sessionArtifacts"];
  const build = async (artifact: Awaited<ReturnType<Service["get"]>>) => ({
    artifact,
    build:
      artifact.appName && core.apps
        ? await core.apps.build({
            identity,
            projectId: artifact.projectId,
            appName: artifact.appName,
            artifactId: artifact.id,
            kind: "preview",
          })
        : null,
  });
  return {
    list: (args: Omit<Parameters<Service["list"]>[0], "identity">) =>
      core.sessionArtifacts.list({ ...args, identity }),
    get: (args: Omit<Parameters<Service["get"]>[0], "identity">) =>
      core.sessionArtifacts.get({ ...args, identity }),
    files: (args: Omit<Parameters<Service["files"]>[0], "identity">) =>
      core.sessionArtifacts.files({ ...args, identity }),
    create: async (
      args: Omit<Parameters<Service["create"]>[0], "identity">,
    ) => {
      if (args.kind === "app" && !core.apps)
        throw new Error("App building is unavailable");
      return build(await core.sessionArtifacts.create({ ...args, identity }));
    },
    update: async (args: Omit<Parameters<Service["update"]>[0], "identity">) =>
      build(await core.sessionArtifacts.update({ ...args, identity })),
    discard: async (
      args: Omit<Parameters<Service["discard"]>[0], "identity">,
    ) => {
      const artifact = await core.sessionArtifacts.discard({
        ...args,
        identity,
      });
      if (artifact.sessionId)
        await core.watchers?.stop({
          identity,
          projectId: artifact.projectId,
          sessionId: artifact.sessionId,
          watcherId: artifact.id,
        });
    },
  };
}

function buildApps(core: CatamorphicCore, identity: Identity) {
  type Service = NonNullable<CatamorphicCore["apps"]>;
  const service = () => {
    if (!core.apps) throw new Error("Apps are unavailable");
    return core.apps;
  };
  return {
    list: (args: Omit<Parameters<Service["list"]>[0], "identity">) =>
      service().list({ ...args, identity }),
    presentation: (
      args: Omit<Parameters<Service["presentation"]>[0], "identity">,
    ) => service().presentation({ ...args, identity }),
    updatePresentation: (
      args: Omit<Parameters<Service["updatePresentation"]>[0], "identity">,
    ) => service().updatePresentation({ ...args, identity }),
  };
}

function buildPrivateState(core: CatamorphicCore, identity: Identity) {
  type Service = CatamorphicCore["privateState"];
  return {
    read: (args: Omit<Parameters<Service["read"]>[0], "identity">) =>
      core.privateState.read({ ...args, identity }),
    write: (args: Omit<Parameters<Service["write"]>[0], "identity">) =>
      core.privateState.write({ ...args, identity }),
    delete: (args: Omit<Parameters<Service["delete"]>[0], "identity">) =>
      core.privateState.delete({ ...args, identity }),
  };
}
function buildPrivateWorkflows(core: CatamorphicCore, identity: Identity) {
  type Service = CatamorphicCore["privateWorkflows"];
  return {
    hasEnabled: (
      args: Omit<Parameters<Service["hasEnabled"]>[0], "identity"> = {},
    ) => core.privateWorkflows.hasEnabled({ ...args, identity }),
    preview: (args: Omit<Parameters<Service["preview"]>[0], "identity">) =>
      core.privateWorkflows.preview({ ...args, identity }),
    activate: (args: Omit<Parameters<Service["activate"]>[0], "identity">) =>
      core.privateWorkflows.activate({ ...args, identity }),
    stop: (args: Omit<Parameters<Service["stop"]>[0], "identity">) =>
      core.privateWorkflows.stop({ ...args, identity }),
    run: (args: Omit<Parameters<Service["run"]>[0], "identity">) =>
      core.privateWorkflows.run({ ...args, identity }),
  };
}
function buildNotifications(core: CatamorphicCore, identity: Identity) {
  return {
    publish: (
      args: Omit<
        Parameters<CatamorphicCore["notifications"]["notify"]>[0],
        "identity"
      >,
    ) => core.notifications.notify({ ...args, identity }),
  };
}
