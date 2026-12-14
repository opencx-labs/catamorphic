import {
  APP_ICON_NAMES,
  type AppIconName,
  resolveAppIcon,
} from "@catamorphic/app";
import type { DB } from "@catamorphic/db";
import { OriginDraftRepo, type ProjectManager } from "@catamorphic/git";
import { getTracer, markSpanError, withSpan } from "@catamorphic/otel";
import {
  type AppApiSurface,
  parseProject,
  SANDBOX_STRIPPED_PACKAGES,
} from "@catamorphic/parser";
import type { SandboxProvider } from "@catamorphic/sandbox";
import {
  loadAppPackagePayload,
  removePackageDependencies,
  resolveWorkflowPackageFallback,
  uploadPluginPayloads,
} from "@catamorphic/sandbox";
import {
  AGENT_COMMIT_AUTHOR,
  appWorkspaceName,
  hasProjectLockfile,
  PROJECT_APPS_DIR,
  PROJECT_WORKFLOWS_PACKAGE_PATH,
  PROJECT_WORKSPACE_ROOT,
} from "@catamorphic/workflow/project-layout";
import type { Kysely, Selectable } from "kysely";
import {
  confineIdentity,
  type ExecutionEnvironmentRef,
  type Identity,
  identityCovers,
  narrowIdentity,
  type ProjectPermissionName,
} from "../identity.js";
import {
  type AppBundleStore,
  appBundleKey,
  appVersionPrefix,
} from "./app-bundle-store.js";
import {
  AppLimitExceededError,
  type AppPoliciesService,
  AppsDisabledError,
} from "./app-policies-service.js";
import { assertProjectPermission } from "./artifact-scope.js";
import type { DevSandboxService } from "./dev-sandbox-service.js";
import { requireTenantProject } from "./projects-service.js";
import { toJson } from "./run-coordinator.js";
import type { SessionArtifactsService } from "./session-artifacts-service.js";
import { PROGRAM_READ_OPTIONS } from "./workflow-source-files.js";

const tracer = getTracer("@catamorphic/core");

const APP_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/**
 * Hex object name only. The sha lands in shell commands and scratch-directory
 * paths inside the caller's sandbox, so a malformed value (e.g. `../project`)
 * must be rejected before it can traverse out of the build root.
 */
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const DEFAULT_MAX_BUNDLE_BYTES = 5 * 1024 * 1024;
/** Preview builds kept per app; older ones are pruned with their bundles. */
const PREVIEW_VERSIONS_KEPT = 3;
const INSTALL_TIMEOUT_SECONDS = 300;
const BUILD_TIMEOUT_SECONDS = 300;

export type AppVersionKind = "preview" | "published";
export type AppVersionStatus = "building" | "ready" | "failed";

export interface AppSummary {
  /** Directory name under apps/ — the identity of the app in code. */
  name: string;
  /** Null until the app has been built at least once. */
  id: string | null;
  activeVersionId: string | null;
  publishedAt: string | null;
  icon: AppIconName;
  title: string;
  /** Host data the newest ready build declares it reads (ADR 0148). */
  access: AppAccess;
}

/**
 * Host data an app version may read beyond its own workflows, declared by
 * the app in `package.json` under `catamorphic.access` and frozen into each
 * built version exactly like the callable workflow set. `sessions: "read"`
 * lets workflows the app calls list and read the viewer's own chats in the
 * project through the `catamorphic.sessions` host operations.
 */
export interface AppAccess {
  sessions?: "read";
}

export function parseAppAccess(value: unknown): AppAccess {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object") return {};
  const access: AppAccess = {};
  if ((parsed as { sessions?: unknown }).sessions === "read")
    access.sessions = "read";
  return access;
}

export interface AppPresentation {
  name: string;
  title: string;
  icon: AppIconName;
}

export interface AppVersion {
  id: string;
  appId: string;
  appName: string;
  kind: AppVersionKind;
  status: AppVersionStatus;
  commitSha: string | null;
  bundleBytes: number | null;
  /** Workflow names this version may invoke; null until the build succeeds. */
  allowedWorkflows: string[] | null;
  /** Host data this version reads beyond its workflows (ADR 0148). */
  access: AppAccess;
  error: string | null;
  isActive: boolean;
  createdAt: string;
  readyAt: string | null;
  publishedAt: string | null;
}

export interface AppBundle {
  code: string;
  css: string;
  /**
   * Cache validator for the version's bundle bytes. Versions are append-only
   * and never rebuilt in place, so a matching etag is always safe to serve
   * from cache.
   */
  etag: string;
}

export class AppNotFoundError extends Error {
  constructor(readonly appName: string) {
    super(`App '${appName}' not found in this project`);
    this.name = "AppNotFoundError";
  }
}

export class AppVersionNotFoundError extends Error {
  constructor(readonly versionId: string) {
    super(`App version '${versionId}' not found`);
    this.name = "AppVersionNotFoundError";
  }
}

export class AppBuildFailedError extends Error {
  constructor(readonly output: string) {
    super(`App build failed:\n${output}`);
    this.name = "AppBuildFailedError";
  }
}

export class AppBundleTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(`App bundle is ${bytes} bytes; the limit is ${limit}`);
    this.name = "AppBundleTooLargeError";
  }
}

export class AppContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppContractError";
  }
}

export class AppPublishStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppPublishStateError";
  }
}

/**
 * Builds, publishes, and serves user-built frontend apps.
 *
 * Which apps exist is derived from the project repo (`.work/apps/<name>/package.json`)
 * — code is the source of truth, and the `apps` table is only an anchor for
 * built artifacts and publish state, created lazily on first build.
 *
 * Builds run in the caller's dev sandbox: previews build the user's mutable
 * dev tree in place, published versions build a pristine checkout of a pinned
 * commit under a scratch directory. No new sandbox type is required.
 */
export class AppsService {
  /**
   * Serializes compiles that share a build root. Preview builds mutate the
   * caller's dev tree in place (strip manifests → install → restore), so two
   * interleaved previews could install against restored manifests or restore
   * a stripped manifest as the "original". Published builds get their own
   * per-version scratch root and never contend.
   * Replica memory (a): guards build roots on this process's own disk.
   */
  private readonly buildLocks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: Kysely<DB>,
    private readonly deps: {
      projectManager: ProjectManager;
      devSandboxes: DevSandboxService;
      provider: SandboxProvider;
      bundleStore: AppBundleStore;
      policies: AppPoliciesService;
      maxBundleBytes?: number;
      artifacts?: SessionArtifactsService;
      /** The project's declared Environments; an app runs where its viewer may. */
      projectEnvironments?: {
        list(args: {
          identity: Identity;
          projectId: string;
        }): Promise<{ environments: Readonly<Record<string, unknown>> }>;
      };
    },
  ) {}

  private withBuildLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.buildLocks.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.buildLocks.set(key, settled);
    void settled.then(() => {
      if (this.buildLocks.get(key) === settled) this.buildLocks.delete(key);
    });
    return run;
  }

  /** Apps present in the repo, merged with build/publish state. */
  async identityForApp(args: {
    identity: Identity;
    projectId: string;
    appName: string;
    channel?: "published" | "dev";
    versionId?: string;
  }): Promise<Identity> {
    const [row, executionScope] = await Promise.all([
      this.db
        .selectFrom("apps")
        .innerJoin("projects", "projects.id", "apps.project_id")
        .where("apps.project_id", "=", args.projectId)
        .where("apps.name", "=", args.appName)
        .where("projects.tenant_id", "=", args.identity.tenantId)
        .select("apps.session_artifact_id")
        .executeTakeFirst(),
      this.executionReach(args.identity, args.projectId),
    ]);
    const ref = {
      kind: "app",
      projectId: args.projectId,
      name: args.appName,
      channel: args.channel,
      versionId: args.versionId,
    } satisfies import("../identity.js").AppRef;
    if (row?.session_artifact_id && this.deps.artifacts) {
      // A session app is its own artifact; a viewer the artifact turns away
      // gets no scope at all.
      try {
        await this.deps.artifacts.get({
          ...args,
          artifactId: row.session_artifact_id,
        });
      } catch {
        return confineIdentity(args.identity, []);
      }
      return this.widenForAccess({
        ...confineIdentity(args.identity, [{ ...ref, channel: "dev" }]),
        executionScope,
      });
    }
    return this.widenForAccess({
      ...narrowIdentity(args.identity, ref),
      executionScope,
    });
  }

  /**
   * Where an app-narrowed identity may run its workflows: exactly where the
   * viewer may. A scoped identity keeps its own refs for this project; the
   * unbounded host identity (a desktop user in their own project) may use
   * every Environment the project declares. Without this, narrowing to an
   * app left no execution reach at all and every call failed with "no
   * accessible Environment" (ADR 0053 scoped identities need exact refs).
   */
  private async executionReach(
    viewer: Identity,
    projectId: string,
  ): Promise<readonly ExecutionEnvironmentRef[] | undefined> {
    if (viewer.executionScope) {
      return viewer.executionScope.filter((ref) => ref.projectId === projectId);
    }
    if (viewer.scope !== undefined) return undefined;
    const policy = await this.deps.projectEnvironments
      ?.list({ identity: viewer, projectId })
      .catch(() => undefined);
    if (!policy) return undefined;
    return Object.keys(policy.environments).map((name) => ({
      projectId,
      name,
    }));
  }

  /**
   * An app-narrowed identity gains the caller's own sessions when the
   * version it runs declares `access.sessions` (ADR 0148). The declaration
   * is frozen at build time from the app's package.json, so the bundle a
   * viewer opens and the data it may read come from the same commit.
   */
  private async widenForAccess(identity: Identity): Promise<Identity> {
    const scope = identity.scope ?? [];
    const [ref] = scope;
    if (ref?.kind !== "app") return identity;
    const access = await this.versionAccess(identity, ref);
    if (access.sessions !== "read") return identity;
    return {
      ...identity,
      scope: [...scope, { kind: "sessions", projectId: ref.projectId }],
    };
  }

  /**
   * The declared access of the version this ref resolves to: the same row
   * `viewState` serves for the ref, so the grant always belongs to the
   * bundle in front of the viewer (on `dev`, the viewer's own newest build).
   */
  private async versionAccess(
    identity: Identity,
    ref: import("../identity.js").AppRef,
  ): Promise<AppAccess> {
    let query = this.db
      .selectFrom("app_versions")
      .innerJoin("apps", "apps.id", "app_versions.app_id")
      .innerJoin("projects", "projects.id", "apps.project_id")
      .where("apps.project_id", "=", ref.projectId)
      .where("apps.name", "=", ref.name)
      .where("projects.tenant_id", "=", identity.tenantId)
      .where("app_versions.status", "=", "ready")
      .select("app_versions.access");
    query = ref.versionId
      ? query.where("app_versions.id", "=", ref.versionId)
      : ref.channel === "dev"
        ? query
            .where(
              "app_versions.built_by_external_user_id",
              "=",
              identity.externalUserId,
            )
            .orderBy("app_versions.created_at", "desc")
            .limit(1)
        : query.where("app_versions.is_active", "=", true);
    const row = await query.executeTakeFirst();
    return parseAppAccess(row?.access);
  }

  async list(args: {
    identity: Identity;
    projectId: string;
  }): Promise<AppSummary[]> {
    await this.requireProject(args.identity, args.projectId, "program:read");
    const names = await this.appNamesFromRepo(args);
    if (names.length === 0) return [];

    const rows = await this.db
      .selectFrom("apps")
      .leftJoin("app_versions", (join) =>
        join
          .onRef("app_versions.app_id", "=", "apps.id")
          .on("app_versions.is_active", "=", true),
      )
      .where("apps.project_id", "=", args.projectId)
      .where("apps.session_artifact_id", "is", null)
      .select([
        "apps.id",
        "apps.name",
        "apps.icon",
        "apps.title",
        "app_versions.id as active_version_id",
        "app_versions.published_at",
      ])
      .execute();
    const byName = new Map(rows.map((row) => [row.name, row]));
    // The declaration of the build this viewer opens on the `dev` channel
    // (their own newest, as `viewState` picks it), so a host can ask for
    // consent before opening a development build that reads their data.
    const latest = await this.db
      .selectFrom("app_versions")
      .innerJoin("apps", "apps.id", "app_versions.app_id")
      .where("apps.project_id", "=", args.projectId)
      .where("app_versions.status", "=", "ready")
      .where(
        "app_versions.built_by_external_user_id",
        "=",
        args.identity.externalUserId,
      )
      .distinctOn("apps.name")
      .orderBy("apps.name")
      .orderBy("app_versions.created_at", "desc")
      .select(["apps.name", "app_versions.access"])
      .execute();
    const accessByName = new Map(
      latest.map((row) => [row.name, parseAppAccess(row.access)]),
    );

    return names.map((name) => {
      const row = byName.get(name);
      return {
        name,
        id: row?.id ?? null,
        activeVersionId: row?.active_version_id ?? null,
        publishedAt: row?.published_at?.toISOString() ?? null,
        icon: resolveAppIcon(row?.icon),
        title: row?.title ?? name,
        access: accessByName.get(name) ?? {},
      };
    });
  }

  /** Host presentation, including the title of a retained session app. */
  async presentation(args: {
    identity: Identity;
    projectId: string;
    appName: string;
  }): Promise<AppPresentation> {
    await requireTenantProject(this.db, args.identity.tenantId, args.projectId);
    const row = await this.db
      .selectFrom("apps")
      .selectAll()
      .where("project_id", "=", args.projectId)
      .where("name", "=", args.appName)
      .executeTakeFirst();
    if (row?.session_artifact_id) {
      if (!this.deps.artifacts) throw new AppNotFoundError(args.appName);
      const artifact = await this.deps.artifacts.get({
        ...args,
        artifactId: row.session_artifact_id,
      });
      return {
        name: args.appName,
        title: artifact.title,
        icon: resolveAppIcon(row.icon),
      };
    }
    if (
      !identityCovers(args.identity, {
        kind: "app",
        projectId: args.projectId,
        name: args.appName,
      })
    )
      throw new AppNotFoundError(args.appName);
    if (!row) {
      await this.requireProject(args.identity, args.projectId, "program:read");
      if (!(await this.appNamesFromRepo(args)).includes(args.appName))
        throw new AppNotFoundError(args.appName);
    }
    return {
      name: args.appName,
      title: row?.title ?? args.appName,
      icon: resolveAppIcon(row?.icon),
    };
  }

  /** Titles and icons require no source mutation or build. */
  async updatePresentation(args: {
    identity: Identity;
    projectId: string;
    appName: string;
    icon?: AppIconName;
    title?: string;
  }): Promise<AppPresentation> {
    return withSpan(
      {
        tracer,
        name: "app.update_presentation",
        attributes: {
          "catamorphic.project.id": args.projectId,
          "catamorphic.app.name": args.appName,
        },
      },
      async () => {
        if (args.icon !== undefined && !APP_ICON_NAMES.includes(args.icon))
          throw new Error("Unknown app icon");
        const title = args.title?.trim();
        if (args.title !== undefined && (!title || title.length > 200))
          throw new Error("App title must contain 1 to 200 characters");
        if (args.icon === undefined && title === undefined)
          throw new Error("Supply a title or icon");
        const presentation = await this.presentation(args);
        const row = await this.db
          .selectFrom("apps")
          .selectAll()
          .where("project_id", "=", args.projectId)
          .where("name", "=", args.appName)
          .executeTakeFirst();
        if (row?.session_artifact_id) {
          if (!this.deps.artifacts) throw new AppNotFoundError(args.appName);
          await this.deps.artifacts.assertActive({
            ...args,
            artifactId: row.session_artifact_id,
          });
        } else {
          await this.requireProject(
            args.identity,
            args.projectId,
            "program:write",
          );
        }
        const appId = row?.id ?? (await this.ensureAppRow(args));
        await this.db.transaction().execute(async (trx) => {
          await trx
            .updateTable("apps")
            .set({
              ...(args.icon !== undefined
                ? { icon: args.icon === "default" ? null : args.icon }
                : {}),
              ...(!row?.session_artifact_id && title !== undefined
                ? { title }
                : {}),
              updated_at: new Date(),
            })
            .where("id", "=", appId)
            .execute();
          if (row?.session_artifact_id && title !== undefined) {
            await trx
              .updateTable("session_artifacts")
              .set({ title, updated_at: new Date() })
              .where("id", "=", row.session_artifact_id)
              .execute();
          }
        });
        return {
          ...presentation,
          icon: args.icon ?? presentation.icon,
          title: title ?? presentation.title,
        };
      },
    );
  }

  /**
   * Builds the app and records a version. Preview builds compile whatever is
   * in the caller's dev tree; published builds compile a pinned commit in a
   * clean scratch checkout so the artifact is exactly reproducible from git.
   */
  async build(args: {
    identity: Identity;
    projectId: string;
    appName: string;
    kind: AppVersionKind;
    /** Required for published builds; ignored for previews. */
    commitSha?: string;
    artifactId?: string;
  }): Promise<AppVersion> {
    return withSpan(
      {
        tracer,
        name: "app.build",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "user.id": args.identity.externalUserId,
          "catamorphic.project.id": args.projectId,
          "catamorphic.app.name": args.appName,
          "catamorphic.app.build_kind": args.kind,
        },
      },
      async (span) => {
        const artifact = args.artifactId
          ? await this.deps.artifacts?.get({
              ...args,
              artifactId: args.artifactId,
            })
          : undefined;
        if (
          args.artifactId &&
          (!artifact || artifact.appName !== args.appName)
        ) {
          throw new AppNotFoundError(args.appName);
        }
        if (artifact)
          await this.deps.artifacts?.assertActive({
            ...args,
            artifactId: artifact.id,
          });
        if (artifact && args.kind !== "preview")
          throw new AppPublishStateError(
            "Save session source to the project before publishing",
          );
        if (!artifact)
          await this.requireProject(
            args.identity,
            args.projectId,
            args.kind === "preview" ? "program:write" : "program:publish",
          );
        assertAppName(args.appName);
        const policy = await this.deps.policies.get(args.identity.tenantId);
        if (!policy.appsEnabled) {
          throw new AppsDisabledError(args.identity.tenantId);
        }
        if (policy.maxAppsPerProject && !artifact) {
          const names = await this.appNamesFromRepo(args);
          if (names.length > policy.maxAppsPerProject) {
            throw new AppLimitExceededError(
              `This project has ${names.length} apps but the tenant allows ${policy.maxAppsPerProject}; remove apps from the repo to build again`,
            );
          }
        }
        if (args.kind === "published") {
          if (!args.commitSha) {
            throw new AppPublishStateError(
              "A published build requires a commitSha",
            );
          }
          if (!COMMIT_SHA_PATTERN.test(args.commitSha)) {
            throw new AppPublishStateError(
              "commitSha must be a hex git object name",
            );
          }
        }

        const { appId, version } = await this.db
          .transaction()
          .execute(async (trx) => {
            if (artifact) {
              const retained = await trx
                .selectFrom("session_artifacts")
                .select(["status", "session_id"])
                .where("id", "=", artifact.id)
                .forUpdate()
                .executeTakeFirst();
              if (retained?.status !== "active" || !retained.session_id)
                throw new AppNotFoundError(args.appName);
            }
            const appId = await this.ensureAppRow(args, trx);
            const version = await trx
              .insertInto("app_versions")
              .values({
                app_id: appId,
                kind: args.kind,
                status: "building",
                commit_sha:
                  artifact?.commitSha ??
                  (args.kind === "published" ? args.commitSha : null),
                built_by_external_user_id: args.identity.externalUserId,
              })
              .returningAll()
              .executeTakeFirstOrThrow();
            return { appId, version };
          });
        span.setAttribute("catamorphic.app.version_id", version.id);

        try {
          // Preview builds compile what the caller has right now — including
          // an agent's in-flight sandbox work that hasn't hit the end-of-turn
          // sync yet — so pull sandbox changes into the dev tree first.
          if (args.kind === "preview" && !artifact) {
            await this.deps.devSandboxes.syncBack({
              identity: args.identity,
              projectId: args.projectId,
            });
          }
          // One snapshot feeds both the authorization parse and the compile
          // upload, so the frozen set and the bundle come from the same tree
          // — for previews too, where the dev repo can move mid-build.
          const files =
            artifact && this.deps.artifacts
              ? await this.deps.artifacts.files({
                  ...args,
                  artifactId: artifact.id,
                  commitSha: artifact.commitSha,
                })
              : await this.projectSnapshot(args);
          const { allowedWorkflows, workflowShapes } =
            this.resolveAppContract(files);
          const access = resolveAppAccess(
            files,
            artifact?.name ?? args.appName,
          );
          const bundle = await (args.kind === "preview"
            ? this.withBuildLock(
                `${args.projectId}:${args.identity.externalUserId}`,
                () =>
                  this.compile({
                    ...args,
                    appName: artifact?.name ?? args.appName,
                    isolated: Boolean(artifact),
                    versionId: version.id,
                    files,
                  }),
              )
            : this.compile({
                ...args,
                appName: artifact?.name ?? args.appName,
                isolated: Boolean(artifact),
                versionId: version.id,
                files,
              }));
          const installLimit =
            this.deps.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
          const limit = policy.maxBundleBytes
            ? Math.min(installLimit, policy.maxBundleBytes)
            : installLimit;
          const encoder = new TextEncoder();
          const codeBytes = encoder.encode(bundle.code);
          const cssBytes = encoder.encode(bundle.css);
          const bundleBytes = codeBytes.byteLength + cssBytes.byteLength;
          if (bundleBytes > limit) {
            throw new AppBundleTooLargeError(bundleBytes, limit);
          }

          const keyArgs = {
            tenantId: args.identity.tenantId,
            projectId: args.projectId,
            appId,
            versionId: version.id,
          };
          const bundleKey = appBundleKey({ ...keyArgs, file: "app.js" });
          const cssKey = appBundleKey({ ...keyArgs, file: "app.css" });
          await this.deps.bundleStore.put(bundleKey, codeBytes);
          await this.deps.bundleStore.put(cssKey, cssBytes);

          const ready = await this.db
            .updateTable("app_versions")
            .set({
              status: "ready",
              bundle_key: bundleKey,
              css_key: cssKey,
              bundle_bytes: bundleBytes,
              allowed_workflows: allowedWorkflows,
              // Frozen IO shapes for the callable set, so the MCP tool
              // surface serves real input schemas without a parse.
              workflow_shapes: toJson(workflowShapes),
              access: toJson(access),
              ready_at: new Date(),
            })
            .where("id", "=", version.id)
            .returningAll()
            .executeTakeFirstOrThrow();

          if (!artifact) await this.pruneOldPreviews({ ...keyArgs });
          return mapVersion(ready, args.appName);
        } catch (error) {
          markSpanError({
            span,
            errorType: error instanceof Error ? error.name : "_OTHER",
          });
          const failed = await this.db
            .updateTable("app_versions")
            .set({
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            })
            .where("id", "=", version.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          if (
            error instanceof AppBundleTooLargeError ||
            error instanceof AppBuildFailedError ||
            error instanceof AppContractError
          ) {
            return mapVersion(failed, args.appName);
          }
          throw error;
        }
      },
    );
  }

  /**
   * Sync any in-flight sandbox work into the dev tree and commit the whole
   * tree, returning the commit sha for a published build to pin. Returns the
   * current HEAD when the tree is already clean.
   */
  async commitDevTree(args: {
    identity: Identity;
    projectId: string;
    message: string;
  }): Promise<string> {
    return withSpan(
      {
        tracer,
        name: "app.commit_dev_tree",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "user.id": args.identity.externalUserId,
          "catamorphic.project.id": args.projectId,
        },
      },
      async () => {
        await this.requireProject(
          args.identity,
          args.projectId,
          "program:write",
        );
        await this.deps.devSandboxes.syncBack({
          identity: args.identity,
          projectId: args.projectId,
        });
        const repo = await this.deps.projectManager.openDraft({
          tenantId: args.identity.tenantId,
          projectId: args.projectId,
          externalUserId: args.identity.externalUserId,
        });
        try {
          // A server draft's tip already records every write (ADR 0191).
          if (repo instanceof OriginDraftRepo)
            return await repo.resolveRef("HEAD");
          const status = await repo.status();
          if (!status.dirty) return await repo.resolveRef("HEAD");
          return await repo.commit(args.message, AGENT_COMMIT_AUTHOR);
        } finally {
          await repo.dispose();
        }
      },
    );
  }

  /** Makes a ready published version the live one, atomically replacing any predecessor. */
  async publish(args: {
    identity: Identity;
    projectId: string;
    versionId: string;
  }): Promise<AppVersion> {
    return withSpan(
      {
        tracer,
        name: "app.publish",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "user.id": args.identity.externalUserId,
          "catamorphic.project.id": args.projectId,
        },
      },
      async () => {
        await this.requireProject(
          args.identity,
          args.projectId,
          "program:publish",
        );
        const policy = await this.deps.policies.get(args.identity.tenantId);
        if (!policy.appsEnabled) {
          throw new AppsDisabledError(args.identity.tenantId);
        }
        return this.db.transaction().execute(async (trx) => {
          const version = await trx
            .selectFrom("app_versions")
            .innerJoin("apps", "apps.id", "app_versions.app_id")
            .where("app_versions.id", "=", args.versionId)
            .where("apps.project_id", "=", args.projectId)
            .where("apps.session_artifact_id", "is", null)
            .selectAll("app_versions")
            .select("apps.name as app_name")
            .executeTakeFirst();
          if (!version) throw new AppVersionNotFoundError(args.versionId);
          if (version.kind !== "published" || version.status !== "ready") {
            throw new AppPublishStateError(
              "Only a ready published build can be made active",
            );
          }
          await trx
            .updateTable("app_versions")
            .set({ is_active: false })
            .where("app_id", "=", version.app_id)
            .where("is_active", "=", true)
            .execute();
          const active = await trx
            .updateTable("app_versions")
            .set({ is_active: true, published_at: new Date() })
            .where("id", "=", args.versionId)
            .returningAll()
            .executeTakeFirstOrThrow();
          return mapVersion(active, version.app_name);
        });
      },
    );
  }

  async listVersions(args: {
    identity: Identity;
    projectId: string;
    appName: string;
  }): Promise<AppVersion[]> {
    await this.requireProject(args.identity, args.projectId, "program:read");
    const rows = await this.db
      .selectFrom("app_versions")
      .innerJoin("apps", "apps.id", "app_versions.app_id")
      .where("apps.project_id", "=", args.projectId)
      .where("apps.name", "=", args.appName)
      .where("apps.session_artifact_id", "is", null)
      .selectAll("app_versions")
      .select("apps.name as app_name")
      .orderBy("app_versions.created_at", "desc")
      .execute();
    return rows.map((row) => mapVersion(row, row.app_name));
  }

  /**
   * Authorizes a bundle read without loading the bytes. A conditional request
   * (`If-None-Match`) must pass exactly the same access checks as a full one:
   * the validator is derived from the caller-supplied version id, so
   * answering 304 before authorizing would let anyone probe which versions
   * exist in any tenant.
   */
  async assertBundleReadable(args: {
    identity: Identity;
    projectId: string;
    versionId: string;
  }): Promise<void> {
    await this.requireProject(args.identity, args.projectId, "program:read");
    const version = await this.db
      .selectFrom("app_versions")
      .innerJoin("apps", "apps.id", "app_versions.app_id")
      .where("app_versions.id", "=", args.versionId)
      .where("apps.project_id", "=", args.projectId)
      .select(["app_versions.id", "apps.session_artifact_id"])
      .executeTakeFirst();
    if (!version) throw new AppVersionNotFoundError(args.versionId);
    if (version.session_artifact_id) {
      if (!this.deps.artifacts)
        throw new AppVersionNotFoundError(args.versionId);
      await this.deps.artifacts.get({
        ...args,
        artifactId: version.session_artifact_id,
      });
    }
  }

  /** Loads the stored bundle for one version. */
  async getBundle(args: {
    identity: Identity;
    projectId: string;
    versionId: string;
  }): Promise<AppBundle> {
    return withSpan(
      {
        tracer,
        name: "app.get_bundle",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "user.id": args.identity.externalUserId,
          "catamorphic.project.id": args.projectId,
        },
      },
      async () => {
        await this.assertBundleReadable(args);
        const version = await this.db
          .selectFrom("app_versions")
          .innerJoin("apps", "apps.id", "app_versions.app_id")
          .where("app_versions.id", "=", args.versionId)
          .where("apps.project_id", "=", args.projectId)
          .select(["app_versions.bundle_key", "app_versions.css_key"])
          .executeTakeFirst();
        if (!version?.bundle_key || !version.css_key) {
          throw new AppVersionNotFoundError(args.versionId);
        }
        const [code, css] = await Promise.all([
          this.deps.bundleStore.get(version.bundle_key),
          this.deps.bundleStore.get(version.css_key),
        ]);
        if (!code || !css) throw new AppVersionNotFoundError(args.versionId);
        const decoder = new TextDecoder();
        return {
          code: decoder.decode(code.data),
          css: decoder.decode(css.data),
          etag: `"${args.versionId}"`,
        };
      },
    );
  }

  /**
   * What a viewer should see for an app, as data rather than an error: the
   * host renders each state with its own copy, and a new state is a compile
   * error at the switch, not a mystery 403 (assertNever on the client).
   * This is the one read a scoped identity may perform: the identity must
   * cover `{ kind: "app", projectId, name, channel }` or the app reads as
   * not found.
   */
  async viewState(args: {
    identity: Identity;
    projectId: string;
    appName: string;
    /**
     * "published" (default) serves the active published version — what
     * external viewers see. "dev" serves the newest ready build this same
     * user made, so its author can open the version being developed right
     * now (mirrors the `dev` app ref in `resolveScope`).
     */
    channel?: "published" | "dev";
    versionId?: string;
    metadataOnly?: boolean;
  }): Promise<
    | { state: "not_found" }
    | { state: "not_published" }
    | {
        state: "ready";
        appId: string;
        versionId: string;
        code: string;
        css: string;
        allowedWorkflows: string[];
        /** Frozen per-workflow IO schemas, keyed by workflow name. */
        workflowShapes: Record<string, AppWorkflowShape>;
        /** Origins the mount's iframe CSP may allow (tenant policy). */
        allowedNetworkOrigins: string[];
      }
  > {
    // Deliberately NOT a permission check: viewers land here. Tenant scoping
    // still applies through the project join below, and a scoped identity
    // must cover this very app.
    if (
      !identityCovers(args.identity, {
        kind: "app",
        projectId: args.projectId,
        name: args.appName,
      })
    ) {
      return { state: "not_found" };
    }
    const app = await this.db
      .selectFrom("apps")
      .innerJoin("projects", "projects.id", "apps.project_id")
      .where("apps.project_id", "=", args.projectId)
      .where("apps.name", "=", args.appName)
      .where("projects.tenant_id", "=", args.identity.tenantId)
      .select(["apps.id", "apps.session_artifact_id"])
      .executeTakeFirst();
    if (!app) return { state: "not_found" };
    if (app.session_artifact_id) {
      if (!this.deps.artifacts) return { state: "not_found" };
      try {
        await this.deps.artifacts.get({
          ...args,
          artifactId: app.session_artifact_id,
        });
      } catch {
        return { state: "not_found" };
      }
    }

    let versionQuery = this.db
      .selectFrom("app_versions")
      .where("app_id", "=", app.id)
      .where("status", "=", "ready")
      .select([
        "id",
        "bundle_key",
        "css_key",
        "allowed_workflows",
        "workflow_shapes",
      ]);
    versionQuery =
      args.channel === "dev" || app.session_artifact_id
        ? versionQuery
            .where(
              "built_by_external_user_id",
              "=",
              args.identity.externalUserId,
            )
            .orderBy("created_at", "desc")
            .limit(1)
        : versionQuery.where("is_active", "=", true);
    if (args.versionId)
      versionQuery = versionQuery.where("id", "=", args.versionId);
    const version = await versionQuery.executeTakeFirst();
    if (!version?.bundle_key || !version.css_key) {
      return { state: "not_published" };
    }

    const [code, css] = args.metadataOnly
      ? [{ data: new Uint8Array() }, { data: new Uint8Array() }]
      : await Promise.all([
          this.deps.bundleStore.get(version.bundle_key),
          this.deps.bundleStore.get(version.css_key),
        ]);
    if (!code || !css) return { state: "not_published" };
    const policy = await this.deps.policies.get(args.identity.tenantId);
    const decoder = new TextDecoder();
    return {
      state: "ready",
      appId: app.id,
      versionId: version.id,
      code: decoder.decode(code.data),
      css: decoder.decode(css.data),
      allowedWorkflows: parseAllowedWorkflows(version.allowed_workflows) ?? [],
      workflowShapes: parseWorkflowShapes(version.workflow_shapes),
      allowedNetworkOrigins: policy.allowedNetworkOrigins,
    };
  }

  private async compile(args: {
    identity: Identity;
    projectId: string;
    appName: string;
    kind: AppVersionKind;
    versionId: string;
    isolated?: boolean;
    /** The snapshot to build — the same file set the frozen set was parsed from. */
    files: Record<string, string>;
  }): Promise<Pick<AppBundle, "code" | "css">> {
    const sandbox = await this.deps.devSandboxes.ensure({
      identity: args.identity,
      projectId: args.projectId,
      refresh: false,
    });

    let buildRoot = sandbox.projectDirectory;
    if (args.kind === "published" || args.isolated) {
      // Published artifacts must be reproducible from git alone, so they build
      // from a pristine checkout rather than the user's mutable dev tree.
      // Keyed by version id: two apps published from the same commit build
      // concurrently, and a sha-keyed directory would be torn down by one
      // build's cleanup while the other is mid-install.
      buildRoot = `${this.deps.provider.workspaceRoot}/app-builds/${args.versionId}`;
      await this.deps.provider.executeCommand(
        sandbox.providerId,
        `rm -rf ${shellQuote(buildRoot)} && mkdir -p ${shellQuote(buildRoot)}`,
        { timeout: 30 },
      );
    }
    // Both kinds build the snapshot: uploading it (rather than trusting the
    // sandbox's current tree for previews) is what keeps the compiled bundle
    // and the frozen authorization set on the same commit of reality.
    await this.deps.provider.uploadFiles(
      sandbox.providerId,
      args.files,
      buildRoot,
    );

    const appDir = `${buildRoot}/${PROJECT_APPS_DIR}/${args.appName}`;
    try {
      // @catamorphic/app is provided from the local install, not the
      // registry. Bun resolves the whole workspace at once, so strip the
      // dependency from every manifest that names it, install, then restore
      // the manifests and upload the runtime payload into node_modules.
      const manifests = Object.fromEntries(
        Object.entries(args.files).filter(([file]) =>
          file.endsWith("/package.json"),
        ),
      );
      const workflowPackage = await resolveWorkflowPackageFallback({
        packageJson: manifests[PROJECT_WORKFLOWS_PACKAGE_PATH],
        hasLockfile: hasProjectLockfile(args.files),
      });
      const suppliedPackages = [
        ...SANDBOX_STRIPPED_PACKAGES,
        ...(workflowPackage ? [workflowPackage.packageName] : []),
      ];
      const stripped = Object.fromEntries(
        Object.entries(manifests).map(([path, content]) => [
          path,
          removePackageDependencies({
            packageJson: content,
            packageNames: suppliedPackages,
          }),
        ]),
      );
      if (Object.keys(stripped).length > 0) {
        await this.deps.provider.uploadFiles(
          sandbox.providerId,
          stripped,
          buildRoot,
        );
      }
      const install = await this.deps.provider.executeCommand(
        sandbox.providerId,
        "bun install",
        {
          cwd: `${buildRoot}/${PROJECT_WORKSPACE_ROOT}`,
          timeout: INSTALL_TIMEOUT_SECONDS,
        },
      );
      if (Object.keys(manifests).length > 0) {
        await this.deps.provider.uploadFiles(
          sandbox.providerId,
          manifests,
          buildRoot,
        );
        // node_modules is hoisted to the workspace root; one payload there
        // serves every member.
        await uploadPluginPayloads({
          provider: this.deps.provider,
          sandboxId: sandbox.providerId,
          projectDir: `${buildRoot}/${PROJECT_WORKSPACE_ROOT}`,
          plugins: [
            await loadAppPackagePayload(),
            ...(workflowPackage ? [workflowPackage] : []),
          ],
        });
      }
      if (install.exitCode !== 0) {
        throw new AppBuildFailedError(install.result);
      }
      const build = await this.deps.provider.executeCommand(
        sandbox.providerId,
        "NODE_ENV=production bun run build",
        { cwd: appDir, timeout: BUILD_TIMEOUT_SECONDS },
      );
      if (build.exitCode !== 0) {
        throw new AppBuildFailedError(build.result);
      }
      const [code, css] = await Promise.all([
        this.deps.provider.downloadFile(
          sandbox.providerId,
          `${appDir}/dist/app.js`,
        ),
        this.deps.provider
          .downloadFile(sandbox.providerId, `${appDir}/dist/app.css`)
          .catch(() => ""),
      ]);
      return { code, css };
    } finally {
      if (buildRoot !== sandbox.projectDirectory) {
        await this.deps.provider
          .executeCommand(
            sandbox.providerId,
            `rm -rf ${shellQuote(buildRoot)}`,
            { timeout: 30 },
          )
          .catch(() => undefined);
      }
    }
  }

  /**
   * One file snapshot per build: published versions read the pinned commit,
   * previews read the dev tree once. The same snapshot is parsed for the
   * frozen workflow set and uploaded for the compile, so the authorization
   * set and the bundle cannot come from different states of the repo.
   */
  private async projectSnapshot(args: {
    identity: Identity;
    projectId: string;
    kind: AppVersionKind;
    commitSha?: string;
  }): Promise<Record<string, string>> {
    const repo = await this.deps.projectManager.openDraft({
      tenantId: args.identity.tenantId,
      projectId: args.projectId,
      externalUserId: args.identity.externalUserId,
    });
    try {
      return args.kind === "published" && args.commitSha
        ? await repo.readAllFilesAtRef(args.commitSha, PROGRAM_READ_OPTIONS)
        : await repo.readAllFiles(PROGRAM_READ_OPTIONS);
    } finally {
      await repo.dispose();
    }
  }

  /**
   * The workflows this version may invoke, frozen from `app-api.ts` in the
   * snapshot the bundle compiles from, so the authorization set and the type
   * surface cannot disagree. A project with apps but no valid contract
   * surface fails the build: a version with no frozen set would either be
   * uncallable or unbounded, and both are worse than an error.
   */
  private resolveAppContract(files: Record<string, string>): {
    allowedWorkflows: string[];
    workflowShapes: Record<
      string,
      { inputSchema: unknown; outputSchema: unknown }
    >;
  } {
    const parsed = parseProject(files);
    const surface: AppApiSurface | null = parsed.appApi;
    // An entry naming a workflow that does not parse is that workflow's
    // error and is left out of the contract; only the contract's own
    // errors refuse it (ADR 0382).
    const contractErrors = parsed.errors.filter(
      (error) =>
        error.file?.endsWith("app-api.ts") && error.workflowName === undefined,
    );
    if (contractErrors.length > 0) {
      throw new AppContractError(
        contractErrors.map((error) => error.message).join("\n"),
      );
    }
    if (!surface) {
      // Static generated UI needs no backend contract. An absent contract
      // freezes an empty callable set; it never means unrestricted access.
      return { allowedWorkflows: [], workflowShapes: {} };
    }
    const workflowShapes: Record<
      string,
      { inputSchema: unknown; outputSchema: unknown }
    > = {};
    for (const entry of surface.entries) {
      workflowShapes[entry.workflowName] = {
        inputSchema: entry.inputSchema ?? {},
        outputSchema: entry.outputSchema ?? {},
      };
    }
    return {
      allowedWorkflows: surface.entries
        .map((entry) => entry.workflowName)
        .sort(),
      workflowShapes,
    };
  }

  private async appNamesFromRepo(args: {
    identity: Identity;
    projectId: string;
  }): Promise<string[]> {
    const repo = await this.deps.projectManager.openDraft({
      tenantId: args.identity.tenantId,
      projectId: args.projectId,
      externalUserId: args.identity.externalUserId,
    });
    try {
      // Only manifests under the apps folder name an app: list that folder,
      // not the whole project, which may be a large folder of anything.
      const files = await repo.listFiles({ prefix: `${PROJECT_APPS_DIR}/` });
      const names = new Set<string>();
      for (const file of files) {
        const name = appWorkspaceName(file);
        if (name && /^[a-z0-9][a-z0-9-]*$/.test(name)) names.add(name);
      }
      return [...names].sort();
    } finally {
      await repo.dispose();
    }
  }

  private async ensureAppRow(
    args: {
      projectId: string;
      appName: string;
      artifactId?: string;
    },
    db = this.db,
  ): Promise<string> {
    const row = await db
      .insertInto("apps")
      .values({
        project_id: args.projectId,
        name: args.appName,
        session_artifact_id: args.artifactId ?? null,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["project_id", "name"])
          .doUpdateSet({ updated_at: new Date() })
          .where(
            "apps.session_artifact_id",
            args.artifactId ? "=" : "is",
            args.artifactId ?? null,
          ),
      )
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  private async pruneOldPreviews(args: {
    tenantId: string;
    projectId: string;
    appId: string;
  }): Promise<void> {
    const stale = await this.db
      .selectFrom("app_versions")
      .where("app_id", "=", args.appId)
      .where("kind", "=", "preview")
      .orderBy("created_at", "desc")
      .offset(PREVIEW_VERSIONS_KEPT)
      .select("id")
      .execute();
    for (const row of stale) {
      await this.deps.bundleStore.deletePrefix(
        appVersionPrefix({ ...args, versionId: row.id }),
      );
      await this.db
        .deleteFrom("app_versions")
        .where("id", "=", row.id)
        .execute();
    }
  }

  private async requireProject(
    identity: Identity,
    projectId: string,
    permission: ProjectPermissionName,
  ): Promise<void> {
    assertProjectPermission(identity, projectId, permission);
    await requireTenantProject(this.db, identity.tenantId, projectId);
  }
}

function mapVersion(
  row: Selectable<DB["app_versions"]>,
  appName: string,
): AppVersion {
  return {
    id: row.id,
    appId: row.app_id,
    appName,
    kind: row.kind as AppVersionKind,
    status: row.status as AppVersionStatus,
    commitSha: row.commit_sha,
    bundleBytes: row.bundle_bytes === null ? null : Number(row.bundle_bytes),
    allowedWorkflows: parseAllowedWorkflows(row.allowed_workflows),
    access: parseAppAccess(row.access),
    error: row.error,
    isActive: row.is_active,
    createdAt: row.created_at.toISOString(),
    readyAt: row.ready_at?.toISOString() ?? null,
    publishedAt: row.published_at?.toISOString() ?? null,
  };
}

export interface AppWorkflowShape {
  inputSchema: unknown;
  outputSchema: unknown;
}

function parseWorkflowShapes(value: unknown): Record<string, AppWorkflowShape> {
  if (value == null) return {};
  let parsed: unknown;
  try {
    parsed = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const shapes: Record<string, AppWorkflowShape> = {};
  for (const [name, shape] of Object.entries(parsed)) {
    if (typeof shape !== "object" || shape === null) continue;
    const record = shape as Record<string, unknown>;
    shapes[name] = {
      inputSchema: record.inputSchema ?? {},
      outputSchema: record.outputSchema ?? {},
    };
  }
  return shapes;
}

/**
 * The access an app declares in its package.json (`catamorphic.access`).
 * Unknown keys and values are ignored: only documented grants freeze.
 */
export function resolveAppAccess(
  files: Record<string, string>,
  appName: string,
): AppAccess {
  const source = files[`${PROJECT_APPS_DIR}/${appName}/package.json`];
  if (!source) return {};
  try {
    const manifest = JSON.parse(source) as {
      catamorphic?: { access?: unknown };
    };
    return parseAppAccess(manifest.catamorphic?.access);
  } catch {
    return {};
  }
}

function parseAllowedWorkflows(value: unknown): string[] | null {
  if (value == null) return null;
  let parsed: unknown;
  try {
    parsed = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return null;
  }
  return Array.isArray(parsed)
    ? parsed.filter((entry): entry is string => typeof entry === "string")
    : null;
}

function assertAppName(name: string): void {
  if (!APP_NAME_PATTERN.test(name) || name.length > 100) {
    throw new AppNotFoundError(name);
  }
}

function shellQuote(path: string): string {
  return `'${path.replaceAll("'", String.raw`'\''`)}'`;
}
