import type {
  CloneSource,
  ProjectDraft,
  ProjectManager,
} from "@catamorphic/git";
import type {
  SandboxProvider,
  SandboxResources,
  SignInHarness,
} from "@catamorphic/sandbox";
import {
  resolveWorkflowPackageFallback,
  SandboxManagerImpl,
  uploadPluginPayloads,
} from "@catamorphic/sandbox";
import {
  PROJECT_LOCKFILE_PATHS,
  PROJECT_WORKFLOWS_PACKAGE_PATH,
  PROJECT_WORKSPACE_ROOT,
  publishedRef,
} from "@catamorphic/workflow/project-layout";
import type { Identity } from "../identity.js";
import type { DbSandboxStore } from "./db-sandbox-store.js";
import {
  SandboxSyncError,
  type SyncedFileChange,
  syncSandboxChanges,
} from "./sandbox-sync.js";

export interface PreparedDevSandbox {
  id: string;
  providerId: string;
  projectDirectory: string;
  baseCommitSha: string | null;
}

export class DevSandboxService {
  private readonly manager: SandboxManagerImpl;

  constructor(
    private readonly deps: {
      projectManager: ProjectManager;
      provider: SandboxProvider;
      store: DbSandboxStore;
      sessionId?: string;
      resources?: SandboxResources;
      /** The owner's sign-ins a new sandbox mounts (ADR 0199). */
      signIns?: ReadonlyArray<{ harness: SignInHarness; member: string }>;
    },
  ) {
    this.manager = new SandboxManagerImpl({
      provider: deps.provider,
      store: deps.store,
      resources: {
        cpuMillis: deps.resources?.cpuMillis,
        memoryMb: deps.resources?.memoryMb,
        storageMb: deps.resources?.storageMb,
        gpu: deps.resources?.gpu,
      },
      ...(deps.signIns ? { signIns: deps.signIns } : {}),
    });
  }

  /**
   * Make sure the sandbox exists. A chat's (`sessionId`) gets no project
   * file here: its checkout is seeded as Git from its session's ref before
   * the turn (ADRs 0344, 0374). A member's, for an app build, gets their
   * draft's files, cloned from the origin when the draft is in sync with
   * it.
   */
  async ensure(opts: {
    identity: Identity;
    projectId: string;
    refresh: boolean;
    /**
     * Put what a new sandbox starts with in it; default true. False leaves
     * it empty for a setup that may see its base alone (ADR 0257).
     */
    populate?: boolean;
  }): Promise<PreparedDevSandbox> {
    const populate = opts.populate ?? true;
    const sessionId = this.deps.sessionId;
    // A chat's files are read at its checkpoint, from its ref: Work keeps
    // no working tree of a chat on this machine (ADR 0374).
    const source: {
      head(): Promise<string | null>;
      readFile(file: string): Promise<string | undefined>;
      draft?: ProjectDraft;
      dispose(): Promise<void>;
    } = sessionId
      ? await this.deps.projectManager
          .openSessionRepository({
            tenantId: opts.identity.tenantId,
            projectId: opts.projectId,
            sessionId,
          })
          .then((repo) => ({
            head: async () => repo.checkpoint,
            readFile: async (file: string) => {
              const bytes = await repo.readFile(file).catch(() => null);
              return bytes ? new TextDecoder().decode(bytes) : undefined;
            },
            dispose: () => repo.dispose(),
          }))
      : await this.deps.projectManager
          .openDraft({
            tenantId: opts.identity.tenantId,
            projectId: opts.projectId,
            externalUserId: opts.identity.externalUserId,
          })
          .then((draft) => ({
            head: () => draft.resolveRef("HEAD").catch(() => null),
            readFile: (file: string) =>
              draft.readFile(file).catch(() => undefined),
            draft,
            dispose: () => draft.dispose(),
          }));
    try {
      const baseCommitSha = await source.head();
      const existing = await this.deps.store.findSandbox({
        projectId: opts.projectId,
        sandboxType: "dev",
        userId: opts.identity.externalUserId,
      });
      const cloneSource =
        existing || !source.draft || !populate
          ? undefined
          : await this.cloneSourceIfInSync({
              identity: opts.identity,
              projectId: opts.projectId,
              repo: source.draft,
            });
      const handle = await this.manager.ensureDevSandbox({
        projectId: opts.projectId,
        userId: opts.identity.externalUserId,
        cloneSource,
      });
      if (!populate)
        return {
          id: handle.id,
          providerId: handle.providerId,
          projectDirectory: this.projectDirectory,
          baseCommitSha,
        };
      if (source.draft && !cloneSource && (!existing || opts.refresh)) {
        await this.deps.provider.uploadFiles(
          handle.providerId,
          await source.draft.readAllFiles(),
          this.projectDirectory,
        );
      }
      const workflowPackage = await resolveWorkflowPackageFallback({
        hasLockfile: await Promise.all(
          PROJECT_LOCKFILE_PATHS.map(
            async (file) => (await source.readFile(file)) !== undefined,
          ),
        ).then((present) => present.some(Boolean)),
        packageJson: await source.readFile(PROJECT_WORKFLOWS_PACKAGE_PATH),
      });
      await uploadPluginPayloads({
        provider: this.deps.provider,
        sandboxId: handle.providerId,
        projectDir: `${this.projectDirectory}/${PROJECT_WORKSPACE_ROOT}`,
        plugins: workflowPackage ? [workflowPackage] : undefined,
      });
      return {
        id: handle.id,
        providerId: handle.providerId,
        projectDirectory: this.projectDirectory,
        baseCommitSha,
      };
    } finally {
      await source.dispose();
    }
  }

  get projectDirectory(): string {
    return `${this.deps.provider.workspaceRoot}/project`;
  }

  /**
   * Mirror the caller's dev-sandbox changes into the caller's draft right
   * now, without waiting for the current agent turn to finish. No-op when
   * the caller has no dev sandbox (host-execution agents edit the dev tree
   * directly). Used by builds that must see the agent's in-flight work.
   */
  async syncBack(opts: {
    identity: Identity;
    projectId: string;
  }): Promise<SyncedFileChange[]> {
    const existing = await this.deps.store.findSandbox({
      projectId: opts.projectId,
      sandboxType: "dev",
      userId: opts.identity.externalUserId,
    });
    if (!existing) return [];
    const status = await this.deps.provider.getSandboxStatus(
      existing.providerId,
    );
    if (status === "stopped" || status === "archived") {
      await this.deps.provider.startSandbox(existing.providerId);
    }
    // A build goes on with the dev tree as it is; the turn's own sync
    // reports the failure on its reply.
    return syncSandboxChanges({
      provider: this.deps.provider,
      projectManager: this.deps.projectManager,
      identity: opts.identity,
      projectId: opts.projectId,
      sandboxProviderId: existing.providerId,
      projectDir: this.projectDirectory,
    }).catch((error: unknown) => {
      if (!(error instanceof SandboxSyncError)) throw error;
      console.warn(`[catamorphic] ${error.message}`);
      return [];
    });
  }

  private async cloneSourceIfInSync(opts: {
    identity: Identity;
    projectId: string;
    repo: ProjectDraft;
  }): Promise<CloneSource | undefined> {
    const remoteBackend = this.deps.projectManager.remoteBackend;
    if (!remoteBackend?.getCloneSource) return undefined;
    const status = await opts.repo.status().catch(() => null);
    if (!status || status.dirty) return undefined;
    const head = await opts.repo.resolveRef("HEAD").catch(() => null);
    const remoteSha = await opts.repo
      .resolveRef(publishedRef())
      .catch(() => null);
    if (!head || head !== remoteSha) return undefined;
    return remoteBackend.getCloneSource(
      opts.identity.tenantId,
      opts.projectId,
      { scope: "read" },
    );
  }
}
