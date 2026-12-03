import { type DB, type Json, storedJson } from "@catamorphic/db";
import {
  OriginDraftRepo,
  type ProjectManager,
  refreshPublished,
} from "@catamorphic/git";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  appApiTypesPath,
  appWorkspaceNames,
  holeSchemaErrors,
  matchesAllWhere,
  type ParameterInfo,
  type ProjectTriggerKind,
  parseProject,
  renderAppApiTypesModule,
  resolveTriggerBinding,
  triggerPermissionError,
  webhookSettingsConflicts,
} from "@catamorphic/parser";
import {
  PROJECT_CHECK_SCRIPT_PATH,
  PROJECT_WORKFLOWS_PACKAGE_PATH,
} from "@catamorphic/workflow/project-layout";
import type { Kysely, Transaction } from "kysely";
import {
  hasProjectPermission,
  type Identity,
  SYSTEM_AUTHOR,
} from "../identity.js";
import { PROJECT_CHECK_SCRIPT } from "../seeds.js";
import {
  AccessDeniedError,
  assertProjectPermission,
  resolveScope,
} from "./artifact-scope.js";
import { requireTenantProject } from "./projects-service.js";
import { jsonColumn, toJson } from "./run-coordinator.js";
import type {
  EnrollmentConflictPolicy,
  RunSuspensionReason,
  RunsService,
} from "./runs-service.js";
import {
  renderTriggerTypesModule,
  TRIGGER_TYPES_SOURCE_PATH,
} from "./trigger-codegen.js";
import {
  buildTriggerKindRegistry,
  MCP_POLL_RUN_TOOL,
  type McpToolKindSpec,
  type TriggerKindInfo,
  type TriggerKindRuntime,
  type TriggerMode,
  triggerKindInfo,
} from "./trigger-kinds.js";
import type { WorkflowEnablement } from "./workflow-enablement-types.js";
import {
  WorkflowEnablementSuspendedError,
  type WorkflowEnablementsService,
} from "./workflow-enablements-service.js";
import { WORKFLOW_READ_OPTIONS } from "./workflow-source-files.js";

const tracer = getTracer("@catamorphic/core");

/** A workflow's subscription to a kind, as hosts introspect it. */
export interface TriggerBindingInfo {
  workflowName: string;
  /** The host kind that fires the binding. */
  kind: string;
  /** That kind's config, without `where`. */
  config: Json;
  /**
   * Filters the payload must satisfy, all of them (ADR 0171): the
   * binding's own `where` and those of every project kind it resolves
   * through. Evaluated before a run starts.
   */
  where: Json[];
  /** The project trigger kind the workflow bound, for display. */
  projectKind?: string;
  /**
   * Whether any execution path can leave the run waiting on the clock or the
   * queue. `false` guarantees a sync firing returns a settled outcome.
   */
  canSuspend: boolean;
  inputParameters: ParameterInfo[];
  /** JSON Schema of the workflow input — tool-definition-ready. */
  inputSchema: Json;
  /** JSON Schema of the workflow's resolved output. */
  outputSchema: Json;
}

export interface StoredTriggerBinding extends TriggerBindingInfo {
  id: string;
  commitSha: string;
}

export interface StoredTriggerActivation extends StoredTriggerBinding {
  activationId: string;
  enablementId: string;
  environment: string;
}

/**
 * A project trigger kind as a scan resolved it (ADR 0326): the host kind
 * that fires it, that kind's config, and every filter along its chain.
 */
export interface ResolvedProjectKind {
  name: string;
  kind: string;
  config: Json;
  where: Json[];
  /** A kind along its chain declared `recordable: true`. */
  recordable: boolean;
}

export type TriggerSuspensionReason = RunSuspensionReason;

export type TriggerFireOutcome =
  | { workflowName: string; runId: string; status: "started" }
  | { workflowName: string; runId: string; status: "completed"; output: Json }
  | { workflowName: string; runId: string; status: "failed"; error: string }
  | {
      workflowName: string;
      runId: string;
      status: "suspended";
      suspendedOn: TriggerSuspensionReason;
    };

export interface TriggerFireResult {
  kind: string;
  mode: TriggerMode;
  commitSha: string | null;
  runs: TriggerFireOutcome[];
}

export class TriggerKindNotRegisteredError extends Error {
  constructor(kind: string, registered: string[]) {
    super(
      `Trigger kind '${kind}' is not registered with this host. Registered kinds: ${
        registered.length > 0 ? registered.join(", ") : "(none)"
      }`,
    );
    this.name = "TriggerKindNotRegisteredError";
  }
}

/** A caller fired a kind only the host dispatches (ADR 0327). */
export class TriggerKindHostOnlyError extends Error {
  constructor(kind: string) {
    super(`Trigger kind '${kind}' is dispatched only by the host`);
    this.name = "TriggerKindHostOnlyError";
  }
}

export class TriggerModeNotAllowedError extends Error {
  constructor(
    kind: string,
    mode: TriggerMode,
    allowed: readonly TriggerMode[],
  ) {
    super(
      `Trigger kind '${kind}' does not allow '${mode}' firing (allowed: ${allowed.join(", ")})`,
    );
    this.name = "TriggerModeNotAllowedError";
  }
}

export class TriggerPayloadInvalidError extends Error {
  constructor(
    kind: string,
    readonly errors: string[],
  ) {
    super(
      `Payload for trigger kind '${kind}' is invalid: ${errors.join("; ")}`,
    );
    this.name = "TriggerPayloadInvalidError";
  }
}

export class TriggerNotEnabledError extends Error {
  constructor(readonly kind: string) {
    super(`No active workflow enablement subscribes to trigger '${kind}'`);
    this.name = "TriggerNotEnabledError";
  }
}

/** The project's committed code declares bindings the host cannot honor. */
export class TriggerBindingsInvalidError extends Error {
  constructor(
    readonly projectId: string,
    readonly commitSha: string,
    readonly errors: string[],
  ) {
    super(
      `Trigger bindings at commit ${commitSha.slice(0, 12)} are invalid:\n${errors
        .map((error) => `  - ${error}`)
        .join("\n")}`,
    );
    this.name = "TriggerBindingsInvalidError";
  }
}

interface ScanResult {
  commitSha: string | null;
  bindings: TriggerBindingInfo[];
}

/** One active project automation subscribed to a kind (ADR 0355). */
export interface ProjectListener {
  /** The activation a dispatch delivers the event to. */
  activationId: string;
  enablementId: string;
  workflowName: string;
  tenantId: string;
  /** The Environment its runs are admitted on. */
  environment: string;
  /** The project permissions consented to when it was turned on. */
  permissions: string[];
}

/** The Project Event a host dispatch delivers (ADR 0355). */
interface DeliveredEvent {
  id: string;
  /** Its emitter waits for the runs it starts. */
  waited: boolean;
}

interface PinnedRevision {
  commitSha: string;
  remoteBranch: string;
}

interface FireArgs {
  identity: Identity;
  projectId: string;
  kind: string;
  payload: Json;
  environment?: string;
  mode?: TriggerMode;
  workflows?: readonly string[];
  enablementIds?: readonly string[];
  /** Narrows to exact activations: a durable delivery names the one it serves. */
  activationIds?: readonly string[];
  /** The subject's key, overriding the workflow's declared one (ADR 0325). */
  correlationKey?: string;
  onConflict?: EnrollmentConflictPolicy;
  /**
   * This delivery's identity; the kind's own `deliveryKey` when absent. One
   * delivery starts at most one run of each workflow.
   */
  deliveryKey?: string;
  budgetMs?: number;
  /** User-initiated tool calls use the caller's live authority. */
  interactive?: boolean;
}

interface TriggersServiceDeps {
  privateSource?: (input: {
    identity: Identity;
    projectId: string;
    commitSha: string;
  }) => Promise<Record<string, string> | null>;
  kinds: readonly TriggerKindRuntime[];
  /** Tool-kind declarations; scan validates effective tool-name uniqueness. */
  mcpToolKinds?: readonly McpToolKindSpec[];
  projectManager: ProjectManager;
  runs: RunsService;
  workflowEnablements?: () => WorkflowEnablementsService;
}

const DEFAULT_SYNC_BUDGET_MS = 30_000;
const MAX_SYNC_BUDGET_MS = 300_000;

/**
 * Host-defined trigger kinds: workflows subscribe with
 * `triggers: [trigger("kind", config)]`, hosts fire a kind with a payload and
 * every subscribed workflow runs. Bindings are extracted from the production
 * commit and frozen per (project, commit) in `trigger_definitions`, so firing —
 * a host request-path operation — reads a table, not a ts-morph parse.
 *
 * Sync firing drives the run's existing queue jobs inline (claim → run →
 * claim next) and detaches at the first wait — a pause, a retry backoff, a
 * rate limit, a batch, a child workflow, or budget exhaustion — by simply
 * leaving the next job pending for the polling workers.
 */
export class TriggersService {
  /** Replica memory (c): trigger kinds the host registers at boot. */
  private readonly registry: Map<string, TriggerKindRuntime>;
  /**
   * Scan memo keyed `projectId:commitSha`; sha-immutable, so hits are valid.
   * Replica memory (b): keyed by commit sha.
   */
  private readonly scans = new Map<string, Promise<TriggerBindingInfo[]>>();

  constructor(
    private readonly db: Kysely<DB>,
    private readonly deps: TriggersServiceDeps,
  ) {
    this.registry = buildTriggerKindRegistry(deps.kinds);
  }

  listKinds(): TriggerKindInfo[] {
    return [...this.registry.values()].map(triggerKindInfo);
  }

  kindInfo(name: string): TriggerKindInfo | null {
    const kind = this.registry.get(name);
    return kind ? triggerKindInfo(kind) : null;
  }

  /** Whether the host registers `name` itself. */
  isHostKind(name: string): boolean {
    return this.registry.has(name);
  }

  /** Whether the host alone dispatches `name` (ADR 0327). */
  isHostOnlyKind(name: string): boolean {
    return this.registry.get(name)?.hostOnly === true;
  }

  /**
   * The project's own trigger kinds at a revision, resolved (ADR 0326),
   * scanning the revision the first time it is seen.
   */
  async projectKindsAtCommit(args: {
    identity: Identity;
    projectId: string;
    commitSha: string;
    remoteBranch: string;
  }): Promise<ResolvedProjectKind[]> {
    await this.ensureScanAtCommit(args);
    const scan = await this.db
      .selectFrom("trigger_definition_scans")
      .select("project_kinds")
      .where("project_id", "=", args.projectId)
      .where("commit_sha", "=", args.commitSha)
      .executeTakeFirst();
    const kinds = scan?.project_kinds;
    return Array.isArray(kinds)
      ? kinds.flatMap((value) => {
          const kind = resolvedKindFromJson(value);
          return kind ? [kind] : [];
        })
      : [];
  }

  /**
   * Why the host would not deliver `event` as the project kind `kind`
   * (ADR 0326): the root kind's payload schema and `matches`, then every
   * filter along the chain. Empty when it would.
   */
  recordedEventErrors(args: {
    kind: ResolvedProjectKind;
    event: Json;
  }): string[] {
    const root = this.registry.get(args.kind.kind);
    if (!root) return [`it builds on unknown trigger kind '${args.kind.kind}'`];
    const check = root.validatePayload(args.event);
    if (!check.ok) return check.errors;
    // Matched as the dispatcher will read it back from its row.
    const payload = storedJson(args.event);
    if (root.matches && !root.matches({ config: args.kind.config, payload }))
      return [
        `it does not match the '${root.name}' config of '${args.kind.name}'`,
      ];
    if (!matchesAllWhere(args.kind.where, payload))
      return [`it does not match the filters of '${args.kind.name}'`];
    return [];
  }

  /**
   * Renders the generated `work-triggers.d.ts` content: the host's kinds
   * and the project's own (ADR 0171), typed from their trigger modules.
   */
  typesModuleContent(
    input: { projectKinds?: readonly ProjectTriggerKind[] } = {},
  ): string {
    return renderTriggerTypesModule({
      kinds: [...this.registry.values()],
      projectKinds: (input.projectKinds ?? []).filter(
        (kind) => !this.registry.has(kind.name),
      ),
    });
  }

  /**
   * Writes every generated type projection into the project's dev tree and
   * commits when drifted: the trigger-kinds augmentation
   * (`.work/workflows/src/work-triggers.d.ts`) and, per app workspace, the
   * typed app-api client (`.work/apps/<name>/src/work-app-api.d.ts`).
   * Generated files are projections of code the host or project owns —
   * regenerated on change, never hand-edited.
   */
  async syncTypes(args: {
    identity: Identity;
    projectId: string;
  }): Promise<{ paths: string[]; updated: boolean }> {
    await requireTenantProject(this.db, args.identity.tenantId, args.projectId);
    assertProjectPermission(args.identity, args.projectId, "program:write");
    const repo = await this.deps.projectManager.openDraft({
      tenantId: args.identity.tenantId,
      projectId: args.projectId,
      externalUserId: args.identity.externalUserId,
    });
    try {
      const files = await repo.readAllFiles(WORKFLOW_READ_OPTIONS);
      // Generated types and the check script exist to serve the workflow
      // workspace. A project without one (docs-only, imported plain repo)
      // must not have a .work/workflows/ directory conjured into it (ADR 0043).
      if (files[PROJECT_WORKFLOWS_PACKAGE_PATH] === undefined) {
        return { paths: [], updated: false };
      }
      const changes = new Map<string, string>();
      const parsed = parseProject(files);
      const triggerContent = this.typesModuleContent({
        projectKinds: parsed.triggerKinds,
      });
      if (files[TRIGGER_TYPES_SOURCE_PATH] !== triggerContent) {
        changes.set(TRIGGER_TYPES_SOURCE_PATH, triggerContent);
      }
      if (parsed.appApi && parsed.errors.length === 0) {
        const content = renderAppApiTypesModule(parsed.appApi.entries);
        for (const appName of appWorkspaceNames(files)) {
          const path = appApiTypesPath(appName);
          if (files[path] !== content) changes.set(path, content);
        }
      }
      // Seed the project-owned check script once; it is the project's to
      // edit afterwards, so an existing file is never overwritten.
      if (files[PROJECT_CHECK_SCRIPT_PATH] === undefined) {
        changes.set(PROJECT_CHECK_SCRIPT_PATH, PROJECT_CHECK_SCRIPT);
      }
      if (changes.size === 0) return { paths: [], updated: false };
      const message = "Sync catamorphic generated types";
      if (repo instanceof OriginDraftRepo) {
        await repo.write({
          changes: [...changes].map(([path, content]) => ({ path, content })),
          message,
        });
      } else {
        for (const [path, content] of changes) {
          await repo.writeFile(path, content);
        }
        await repo.commit(message, SYSTEM_AUTHOR);
      }
      return { paths: [...changes.keys()], updated: true };
    } finally {
      await repo.dispose();
    }
  }

  /**
   * Lists the workflows bound to a kind (or all kinds) at the project's
   * current production commit. An undeployed project has no bindings.
   */
  async list(args: {
    identity: Identity;
    projectId: string;
    kind?: string;
  }): Promise<TriggerBindingInfo[]> {
    if (args.kind && !this.registry.has(args.kind)) {
      throw new TriggerKindNotRegisteredError(args.kind, [
        ...this.registry.keys(),
      ]);
    }
    await requireTenantProject(this.db, args.identity.tenantId, args.projectId);
    const scan = await this.ensureScan(args);
    // Without `program:read`, only the workflows the caller may run.
    const reachable = hasProjectPermission(
      args.identity,
      args.projectId,
      "program:read",
    )
      ? null
      : ((
          await resolveScope({
            db: this.db,
            identity: args.identity,
            projectId: args.projectId,
          })
        )?.allowedWorkflows ?? null);
    return scan.bindings.filter(
      (binding) =>
        (!args.kind || binding.kind === args.kind) &&
        (!reachable || reachable.has(binding.workflowName)),
    );
  }

  /**
   * Lists frozen bindings from an explicit immutable revision. Temporary
   * workflow enablements use the same parser, registry, and authorization
   * projection as the production commit.
   */
  async listAtCommit(args: {
    identity: Identity;
    projectId: string;
    commitSha: string;
    remoteBranch: string;
    environment?: string;
    kind?: string;
    workflowName?: string;
  }): Promise<TriggerBindingInfo[]> {
    if (args.kind && !this.registry.has(args.kind)) {
      throw new TriggerKindNotRegisteredError(args.kind, [
        ...this.registry.keys(),
      ]);
    }
    await this.deps.privateSource?.(args);
    const bindings = await this.ensureScanAtCommit(args);
    return bindings.filter(
      (binding) =>
        (!args.kind || binding.kind === args.kind) &&
        (!args.workflowName || binding.workflowName === args.workflowName),
    );
  }

  /**
   * The workflows that bind `kind` at a published commit (ADR 0355), for an
   * event its emitter delivers at that revision rather than to each
   * activation: those with a binding whose config and `where` match
   * `payload` as a dispatch matches them. None where the host registers no
   * such kind.
   */
  async workflowsBoundAtCommit(args: {
    identity: Identity;
    projectId: string;
    commitSha: string;
    remoteBranch: string;
    kind: string;
    payload: Json;
  }): Promise<string[]> {
    const kind = this.registry.get(args.kind);
    if (!kind) return [];
    const bindings = await this.listAtCommit({
      identity: args.identity,
      projectId: args.projectId,
      commitSha: args.commitSha,
      remoteBranch: args.remoteBranch,
      kind: kind.name,
    });
    // As stored, with U+FFFD for half an emoji or a NUL, like a dispatch.
    const payload = storedJson(args.payload);
    return [
      ...new Set(
        bindings
          .filter(
            (binding) =>
              (kind.matches?.({ config: binding.config, payload }) ?? true) &&
              matchesAllWhere(binding.where, payload),
          )
          .map((binding) => binding.workflowName),
      ),
    ];
  }

  /** Production binding rows for host-owned durable trigger dispatchers. */
  async storedProductionBindings(args: {
    identity: Identity;
    projectId: string;
    kind: string;
  }): Promise<StoredTriggerBinding[]> {
    const scan = await this.ensureScan(args);
    if (!scan.commitSha) return [];
    const rows = await this.db
      .selectFrom("trigger_definitions")
      .selectAll()
      .where("project_id", "=", args.projectId)
      .where("commit_sha", "=", scan.commitSha)
      .where("trigger_kind", "=", args.kind)
      .execute();
    return rows.map((row) => ({
      id: row.id,
      commitSha: row.commit_sha,
      ...bindingFromRow(row),
    }));
  }

  /**
   * Active runtime instances of pinned trigger definitions, including
   * temporary source. Those of a suspended enablement are among them: its
   * next firing checks it again, and a schedule keeps its clock meanwhile
   * (ADR 0368). Never those of a disabled one.
   */
  async storedActiveActivations(args: {
    identity: Identity;
    projectId: string;
    kind: string;
  }): Promise<StoredTriggerActivation[]> {
    const rows = await this.db
      .selectFrom("workflow_enablement_triggers as activation")
      .innerJoin(
        "workflow_enablements as enablement",
        "enablement.id",
        "activation.enablement_id",
      )
      .innerJoin(
        "trigger_definitions as definition",
        "definition.id",
        "activation.trigger_definition_id",
      )
      .innerJoin("projects", "projects.id", "enablement.project_id")
      .select([
        "activation.id as activation_id",
        "activation.enablement_id",
        "definition.id",
        "definition.commit_sha",
        "definition.workflow_name",
        "definition.trigger_kind",
        "definition.config",
        "definition.where_filters",
        "definition.project_kind",
        "definition.can_suspend",
        "definition.input_parameters",
        "definition.input_schema",
        "definition.output_schema",
        "enablement.environment_name",
      ])
      .where("projects.tenant_id", "=", args.identity.tenantId)
      .where("definition.project_id", "=", args.projectId)
      .where("definition.trigger_kind", "=", args.kind)
      .where("activation.status", "=", "active")
      .where("enablement.status", "!=", "disabled")
      .where(({ or, eb }) =>
        or([
          eb("enablement.expires_at", "is", null),
          eb("enablement.expires_at", ">", new Date()),
        ]),
      )
      .execute();
    return rows.map((row) => ({
      activationId: row.activation_id,
      enablementId: row.enablement_id,
      id: row.id,
      commitSha: row.commit_sha,
      environment: row.environment_name,
      ...bindingFromRow(row),
    }));
  }

  /**
   * Whether an active project automation subscribes to `kind` for this
   * payload (ADR 0352): its trigger's config and `where` matched as a
   * dispatch matches them. A member's own automation does not count: it
   * acts for one person, never for the project. Read with `executor`, so
   * a caller inside a transaction asks through it.
   */
  async projectListens(args: {
    executor?: Kysely<DB> | Transaction<DB>;
    projectId: string;
    kind: string;
    payload: Json;
  }): Promise<boolean> {
    return (await this.projectListeners(args)).length > 0;
  }

  /**
   * The active project automations subscribed to `kind` (ADRs 0352, 0355),
   * by activation: those whose trigger's config and `where` match
   * `payload` as a dispatch matches them. A member's own automation is
   * never one of them.
   *
   * With a payload this is an emitter listing who it will wait for, which
   * is the event's arrival for a suspended listener (ADR 0368): each is
   * checked again first, so one that resumes is listed and waited for, and
   * one still denied is neither waited for nor handed the event later. An
   * emitter that asks inside its own transaction (`executor`) gets the
   * active listeners as they stand: a check there would write on a second
   * connection while the first holds the transaction.
   *
   * Without a payload it answers who is bound to the kind at all, whatever
   * they select: suspended automations too, since the listing that follows
   * may resume them. Never a disabled one.
   */
  async projectListeners(args: {
    executor?: Kysely<DB> | Transaction<DB>;
    projectId: string;
    kind: string;
    payload?: Json;
  }): Promise<ProjectListener[]> {
    const kind = this.registry.get(args.kind);
    if (!kind) return [];
    const enablements = this.deps.workflowEnablements?.();
    if (args.payload !== undefined && !args.executor && enablements) {
      const suspended = await this.db
        .selectFrom("workflow_enablement_triggers as activation")
        .innerJoin(
          "workflow_enablements as enablement",
          "enablement.id",
          "activation.enablement_id",
        )
        .innerJoin(
          "trigger_definitions as definition",
          "definition.id",
          "activation.trigger_definition_id",
        )
        .select(["enablement.id", "enablement.tenant_id"])
        .distinct()
        .where("definition.project_id", "=", args.projectId)
        .where("definition.trigger_kind", "=", kind.name)
        .where("activation.status", "=", "active")
        .where("enablement.status", "=", "suspended")
        .where("enablement.owner_kind", "=", "project")
        .orderBy("enablement.id")
        .execute();
      for (const row of suspended)
        await enablements.recheck({
          tenantId: row.tenant_id,
          enablementId: row.id,
        });
    }
    const rows = await (args.executor ?? this.db)
      .selectFrom("workflow_enablement_triggers as activation")
      .innerJoin(
        "workflow_enablements as enablement",
        "enablement.id",
        "activation.enablement_id",
      )
      .innerJoin(
        "trigger_definitions as definition",
        "definition.id",
        "activation.trigger_definition_id",
      )
      .select([
        "activation.id as activation_id",
        "enablement.id as enablement_id",
        "enablement.tenant_id",
        "enablement.environment_name",
        "enablement.permissions",
        "definition.workflow_name",
        "definition.config",
        "definition.where_filters",
      ])
      .where("definition.project_id", "=", args.projectId)
      .where("definition.trigger_kind", "=", kind.name)
      .where("activation.status", "=", "active")
      .where((eb) =>
        args.payload === undefined
          ? eb("enablement.status", "!=", "disabled")
          : eb("enablement.status", "=", "active"),
      )
      .where("enablement.owner_kind", "=", "project")
      .where(({ or, eb }) =>
        or([
          eb("enablement.expires_at", "is", null),
          eb("enablement.expires_at", ">", new Date()),
        ]),
      )
      .orderBy("activation.id")
      .execute();
    // As stored, with U+FFFD for half an emoji or a NUL, like a dispatch.
    const payload =
      args.payload === undefined ? undefined : storedJson(args.payload);
    return rows
      .filter(
        (row) =>
          payload === undefined ||
          ((kind.matches?.({ config: row.config ?? {}, payload }) ?? true) &&
            matchesAllWhere(
              Array.isArray(row.where_filters) ? row.where_filters : [],
              payload,
            )),
      )
      .map((row) => ({
        activationId: row.activation_id,
        enablementId: row.enablement_id,
        workflowName: row.workflow_name,
        tenantId: row.tenant_id,
        environment: row.environment_name,
        permissions: Array.isArray(row.permissions)
          ? row.permissions.filter(
              (permission): permission is string =>
                typeof permission === "string",
            )
          : [],
      }));
  }

  /**
   * The project's MCP tool roster at its production commit: effective tool
   * name → workflow name, for every binding of a registered tool kind. The
   * same naming the deploy scan validates and the MCP endpoint serves.
   */
  async mcpToolNames(args: {
    identity: Identity;
    projectId: string;
  }): Promise<ReadonlyMap<string, string>> {
    const specs = new Map(
      (this.deps.mcpToolKinds ?? []).map((spec) => [spec.kind, spec]),
    );
    const names = new Map<string, string>();
    if (specs.size === 0) return names;
    for (const binding of await this.list(args)) {
      const spec = specs.get(binding.kind);
      if (!spec) continue;
      const name = spec.tool(binding.config).name ?? binding.workflowName;
      if (!names.has(name)) names.set(name, binding.workflowName);
    }
    return names;
  }

  async fire(args: FireArgs): Promise<TriggerFireResult> {
    return this.fireFromScan(args, () => this.ensureScan(args));
  }

  /** Fire ordinary trigger bindings from an explicit immutable revision. */
  async fireAtCommit(
    args: FireArgs & PinnedRevision,
  ): Promise<TriggerFireResult> {
    return this.fireFromScan(
      args,
      async () => ({
        commitSha: args.commitSha,
        bindings: await this.ensureScanAtCommit(args),
      }),
      { commitSha: args.commitSha, remoteBranch: args.remoteBranch },
    );
  }

  /**
   * Host dispatcher entry point for one durable, consented activation.
   * `event` names the Project Event being delivered (ADR 0355): the run it
   * starts is stamped with it, which no caller's fire can do.
   */
  async dispatchAtCommit(
    args: FireArgs & PinnedRevision & { event?: DeliveredEvent },
  ): Promise<TriggerFireResult> {
    const enablementId = args.enablementIds?.[0];
    const service = this.deps.workflowEnablements?.();
    if (!enablementId || args.enablementIds?.length !== 1 || !service)
      throw new AccessDeniedError();
    const { enablement, ownerIdentity } = await service.revalidate({
      identity: args.identity,
      enablementId,
    });
    if (
      enablement.projectId !== args.projectId ||
      enablement.commitSha !== args.commitSha ||
      enablement.remoteBranch !== args.remoteBranch
    )
      throw new AccessDeniedError();
    const dispatch = { ...args, identity: ownerIdentity };
    return this.fireFromScan(
      dispatch,
      async () => ({
        commitSha: args.commitSha,
        bindings: await this.ensureScanAtCommit(dispatch),
      }),
      { commitSha: args.commitSha, remoteBranch: args.remoteBranch },
      false,
      args.event,
    );
  }

  private async fireFromScan(
    args: FireArgs,
    scan: () => Promise<ScanResult>,
    pinned?: PinnedRevision,
    callerInitiated = true,
    event?: DeliveredEvent,
  ): Promise<TriggerFireResult> {
    await requireTenantProject(this.db, args.identity.tenantId, args.projectId);
    const kind = this.registry.get(args.kind);
    if (!kind) {
      throw new TriggerKindNotRegisteredError(args.kind, [
        ...this.registry.keys(),
      ]);
    }
    if (callerInitiated && kind.hostOnly)
      throw new TriggerKindHostOnlyError(kind.name);
    const mode = args.mode ?? "async";
    const allowedModes = kind.modes ?? ["sync", "async"];
    if (!allowedModes.includes(mode)) {
      throw new TriggerModeNotAllowedError(kind.name, mode, allowedModes);
    }
    const payloadCheck = kind.validatePayload(args.payload);
    if (!payloadCheck.ok) {
      throw new TriggerPayloadInvalidError(kind.name, payloadCheck.errors);
    }
    // A person's own fire (a tool call, a test of a fixed payload) runs
    // every time; a delivery's id dedupes only what systems deliver.
    const kindDeliveryKey = args.interactive
      ? undefined
      : kind.deliveryKey?.(args.payload);

    return withSpan(
      {
        tracer,
        name: "trigger.fire",
        attributes: {
          "catamorphic.tenant.id": args.identity.tenantId,
          "user.id": args.identity.externalUserId,
          "catamorphic.project.id": args.projectId,
          "catamorphic.trigger.kind": kind.name,
          "catamorphic.trigger.mode": mode,
        },
      },
      async (span) => {
        const scanned = await scan();
        const productionDefinitions = scanned.bindings.filter(
          (binding) => binding.kind === kind.name,
        );
        // Every enablement of the kind was suspended when the fire began:
        // unless one resumes, the kind is not enabled, as when none exists.
        let noneActive = false;
        let targets: Array<{
          binding: TriggerBindingInfo;
          enablementId?: string;
          activationId?: string;
          commitSha?: string;
          expectedEnablement?: Pick<
            WorkflowEnablement,
            "commitSha" | "consentDigest" | "revision"
          >;
        }>;
        if (args.interactive) {
          targets = productionDefinitions.map((binding) => ({
            binding,
            commitSha: scanned.commitSha ?? undefined,
          }));
        } else {
          const activations = await this.db
            .selectFrom("workflow_enablement_triggers as activation")
            .innerJoin(
              "workflow_enablements as enablement",
              "enablement.id",
              "activation.enablement_id",
            )
            .innerJoin(
              "trigger_definitions as definition",
              "definition.id",
              "activation.trigger_definition_id",
            )
            .select([
              "activation.id as activation_id",
              "activation.enablement_id",
              "enablement.status as enablement_status",
              "enablement.consent_digest",
              "enablement.revision",
              "definition.id",
              "definition.commit_sha",
              "definition.workflow_name",
              "definition.trigger_kind",
              "definition.config",
              "definition.where_filters",
              "definition.project_kind",
              "definition.can_suspend",
              "definition.input_parameters",
              "definition.input_schema",
              "definition.output_schema",
            ])
            .where("definition.project_id", "=", args.projectId)
            .where("definition.trigger_kind", "=", kind.name)
            .where("activation.status", "=", "active")
            // A suspended enablement is a target too: its check runs
            // again, and it starts a run only if that passes (ADR 0368).
            .where("enablement.status", "!=", "disabled")
            .execute();
          targets = activations.map((activation) => ({
            enablementId: activation.enablement_id,
            activationId: activation.activation_id,
            commitSha: activation.commit_sha,
            expectedEnablement: {
              commitSha: activation.commit_sha,
              consentDigest: activation.consent_digest,
              revision: activation.revision,
            },
            binding: bindingFromRow(activation),
          }));
          if (productionDefinitions.length > 0 && targets.length === 0) {
            throw new TriggerNotEnabledError(kind.name);
          }
          noneActive =
            productionDefinitions.length > 0 &&
            !activations.some(
              (activation) => activation.enablement_status === "active",
            );
        }
        if (args.enablementIds) {
          const enabled = new Set(args.enablementIds);
          targets = targets.filter(
            (target) => target.enablementId && enabled.has(target.enablementId),
          );
        }
        if (args.activationIds) {
          const activations = new Set(args.activationIds);
          targets = targets.filter(
            (target) =>
              target.activationId && activations.has(target.activationId),
          );
        }
        if (args.workflows) {
          const wanted = new Set(args.workflows);
          targets = targets.filter(({ binding }) =>
            wanted.has(binding.workflowName),
          );
        }
        if (callerInitiated) {
          // Check every target before enrolling any. A private enablement's
          // owner does not grant its source or results to the event's sender.
          const visible = await Promise.all(
            targets.map(async (target) => {
              try {
                await this.deps.runs.assertTriggerAccess({
                  identity: args.identity,
                  projectId: args.projectId,
                  workflowName: target.binding.workflowName,
                  commitSha: target.commitSha,
                });
                return true;
              } catch (error) {
                if (!(error instanceof AccessDeniedError)) throw error;
                return false;
              }
            }),
          );
          if (
            (args.workflows || args.enablementIds || args.activationIds) &&
            visible.some((allowed) => !allowed)
          )
            throw new AccessDeniedError();
          targets = targets.filter((_, index) => visible[index]);
        }
        // Bindings hold their config and filters as stored, with U+FFFD for
        // half of an emoji or a NUL; the payload is matched in that form.
        const payload = storedJson(args.payload);
        if (kind.matches) {
          targets = targets.filter(({ binding }) =>
            kind.matches?.({ config: binding.config as Json, payload }),
          );
        }
        // Declarative filters run here, on the control plane, for every
        // kind and every fire path (ADR 0171).
        targets = targets.filter(({ binding }) =>
          matchesAllWhere(binding.where, payload),
        );
        span.setAttribute("catamorphic.trigger.target_count", targets.length);

        const budgetMs = Math.min(
          Math.max(1_000, args.budgetMs ?? DEFAULT_SYNC_BUDGET_MS),
          MAX_SYNC_BUDGET_MS,
        );
        const deadline = Date.now() + budgetMs;

        const attempts = await Promise.allSettled(
          targets.map(({ binding, enablementId, expectedEnablement }) =>
            this.fireOne({
              identity: args.identity,
              projectId: args.projectId,
              workflowName: binding.workflowName,
              payload: args.payload,
              environment: args.environment,
              mode,
              correlationKey: args.correlationKey,
              onConflict: args.onConflict,
              // One delivery starts one run for each enablement it reaches:
              // a member's and the project's enablement of a workflow each
              // get theirs (ADR 0325). A caller's own key is already scoped.
              deliveryKey:
                args.deliveryKey ??
                (kindDeliveryKey && enablementId
                  ? `${enablementId}:${kindDeliveryKey}`
                  : undefined),
              deadline,
              commitSha: scanned.commitSha,
              triggerKind: binding.kind,
              enablementId,
              expectedEnablement,
              interactive: args.interactive ?? false,
              pinned,
              callerInitiated,
              event,
            }),
          ),
        );
        const runs: TriggerFireOutcome[] = [];
        for (const attempt of attempts) {
          if (attempt.status === "fulfilled") {
            runs.push(attempt.value);
          } else if (
            !(attempt.reason instanceof WorkflowEnablementSuspendedError)
          ) {
            throw attempt.reason;
          }
        }
        if (noneActive && runs.length === 0)
          throw new TriggerNotEnabledError(kind.name);
        return { kind: kind.name, mode, commitSha: scanned.commitSha, runs };
      },
    );
  }

  private async fireOne(args: {
    identity: Identity;
    projectId: string;
    workflowName: string;
    payload: Json;
    environment?: string;
    mode: TriggerMode;
    correlationKey?: string;
    onConflict?: EnrollmentConflictPolicy;
    deliveryKey?: string;
    deadline: number;
    commitSha: string | null;
    triggerKind: string;
    enablementId?: string;
    expectedEnablement?: Pick<
      WorkflowEnablement,
      "commitSha" | "consentDigest" | "revision"
    >;
    interactive: boolean;
    pinned?: PinnedRevision;
    callerInitiated: boolean;
    event?: DeliveredEvent;
  }): Promise<TriggerFireOutcome> {
    const runArgs = {
      identity: args.identity,
      projectId: args.projectId,
      workflowName: args.workflowName,
      input: args.payload,
      environment: args.environment,
      correlationKey: args.correlationKey,
      onConflict: args.onConflict,
      deliveryKey: args.deliveryKey,
    };
    // The host's own dispatch says so, which a workflow bound to a
    // host-only kind requires (ADR 0327); a caller's fire never does.
    const dispatch = args.callerInitiated
      ? undefined
      : {
          kind: args.triggerKind,
          mode: args.mode,
          ...(args.event ? { event: args.event } : {}),
        };
    const run = args.enablementId
      ? await this.deps.runs.triggerWithEnablement(
          {
            ...runArgs,
            enablementId: args.enablementId,
            expected: args.expectedEnablement,
          },
          dispatch,
        )
      : args.pinned
        ? await this.deps.runs.triggerAtCommit(
            {
              ...runArgs,
              commitSha: args.pinned.commitSha,
              remoteBranch: args.pinned.remoteBranch,
            },
            dispatch,
          )
        : await this.deps.runs.triggerProduction(runArgs, dispatch);
    if (args.callerInitiated)
      await this.deps.runs.get({ identity: args.identity, runId: run.id });
    if (args.mode === "async") {
      return {
        workflowName: args.workflowName,
        runId: run.id,
        status: "started",
      };
    }
    const outcome = await this.deps.runs.driveInline({
      tenantId: args.identity.tenantId,
      runId: run.id,
      deadline: args.deadline,
    });
    if (args.callerInitiated)
      await this.deps.runs.get({ identity: args.identity, runId: run.id });
    return { workflowName: args.workflowName, ...outcome };
  }

  /**
   * Resolves the production commit and returns its frozen bindings, scanning
   * (parse → validate → persist) the first time a commit is seen.
   */
  private async ensureScan(args: {
    identity: Identity;
    projectId: string;
  }): Promise<ScanResult> {
    const remote = this.deps.projectManager.remoteBackend;
    if (!remote) return { commitSha: null, bindings: [] };
    const repo = await this.deps.projectManager.openDraft({
      tenantId: args.identity.tenantId,
      projectId: args.projectId,
      externalUserId: args.identity.externalUserId,
    });
    let commitSha: string | null = null;
    let files: Record<string, string> | undefined;
    try {
      commitSha = await refreshPublished({
        repo,
        remote,
        tenantId: args.identity.tenantId,
        projectId: args.projectId,
      });
      if (!commitSha) return { commitSha: null, bindings: [] };
      // Offer the update; only publishers record revisions (ADR 0330).
      await this.deps.workflowEnablements?.().markUpdateAvailable({
        projectId: args.projectId,
        commitSha,
      });

      const memoKey = `${args.projectId}:${commitSha}`;
      const memoized = this.scans.get(memoKey);
      if (memoized) {
        return { commitSha, bindings: await memoized };
      }
      const recorded = await this.readRecordedScan({
        projectId: args.projectId,
        commitSha,
      });
      if (recorded) {
        this.scans.set(memoKey, Promise.resolve(recorded));
        this.capScanMemo();
        return { commitSha, bindings: recorded };
      }
      files = await repo.readAllFilesAtRef(commitSha, WORKFLOW_READ_OPTIONS);
    } finally {
      await repo.dispose();
    }

    const memoKey = `${args.projectId}:${commitSha}`;
    const scanning = this.scanAndRecord({
      identity: args.identity,
      projectId: args.projectId,
      commitSha,
      files,
    });
    this.scans.set(memoKey, scanning);
    this.capScanMemo();
    try {
      return { commitSha, bindings: await scanning };
    } catch (error) {
      this.scans.delete(memoKey);
      throw error;
    }
  }

  private async ensureScanAtCommit(args: {
    identity: Identity;
    projectId: string;
    commitSha: string;
    remoteBranch: string;
    environment?: string;
  }): Promise<TriggerBindingInfo[]> {
    // Cached definitions are private source too; authorize before either cache.
    const retainedFiles = await this.deps.privateSource?.(args);
    const memoKey = `${args.projectId}:${args.commitSha}`;
    const memoized = this.scans.get(memoKey);
    if (memoized) return memoized;
    const recorded = await this.readRecordedScan(args);
    if (recorded) {
      this.scans.set(memoKey, Promise.resolve(recorded));
      this.capScanMemo();
      return recorded;
    }

    let files: Record<string, string>;
    if (retainedFiles) files = retainedFiles;
    else {
      const remote = this.deps.projectManager.remoteBackend;
      if (!remote) {
        throw new Error("Trigger revisions require durable project storage");
      }
      // The scanner never writes: it reads the published branch where the
      // host keeps it (the origin, or the project folder).
      const repo = await this.deps.projectManager.openPublished({
        tenantId: args.identity.tenantId,
        projectId: args.projectId,
      });
      try {
        const fetchedCommit = await refreshPublished({
          repo,
          remote,
          tenantId: args.identity.tenantId,
          projectId: args.projectId,
          branch: args.remoteBranch,
        });
        if (fetchedCommit !== args.commitSha) {
          throw new Error(
            `Trigger revision ${args.commitSha} is not available at '${args.remoteBranch}'`,
          );
        }
        files = await repo.readAllFilesAtRef(
          args.commitSha,
          WORKFLOW_READ_OPTIONS,
        );
      } finally {
        await repo.dispose();
      }
    }
    const scanning = this.scanAndRecord({
      identity: args.identity,
      projectId: args.projectId,
      commitSha: args.commitSha,
      files,
      environment: args.environment,
    });
    this.scans.set(memoKey, scanning);
    this.capScanMemo();
    try {
      return await scanning;
    } catch (error) {
      this.scans.delete(memoKey);
      throw error;
    }
  }

  private capScanMemo(): void {
    // Each deploy strands its predecessor's entry; keep the map bounded.
    while (this.scans.size > 256) {
      const oldest = this.scans.keys().next().value;
      if (oldest === undefined) return;
      this.scans.delete(oldest);
    }
  }

  private async readRecordedScan(args: {
    projectId: string;
    commitSha: string;
  }): Promise<TriggerBindingInfo[] | null> {
    const scan = await this.db
      .selectFrom("trigger_definition_scans")
      .select("scanned_at")
      .where("project_id", "=", args.projectId)
      .where("commit_sha", "=", args.commitSha)
      .executeTakeFirst();
    if (!scan) return null;
    const rows = await this.db
      .selectFrom("trigger_definitions")
      .selectAll()
      .where("project_id", "=", args.projectId)
      .where("commit_sha", "=", args.commitSha)
      .orderBy("workflow_name", "asc")
      .orderBy("binding_index", "asc")
      .execute();
    return rows.map(bindingFromRow);
  }

  private async scanAndRecord(args: {
    identity: Identity;
    projectId: string;
    commitSha: string;
    files: Record<string, string>;
    environment?: string;
  }): Promise<TriggerBindingInfo[]> {
    const parsed = parseProject(args.files);
    const errors: string[] = [];
    // Fail closed, like app contract resolution: shipping a commit whose
    // workflows cannot be parsed means the binding set is unknowable.
    for (const error of parsed.errors) {
      errors.push(
        error.file ? `${error.file}: ${error.message}` : error.message,
      );
    }
    errors.push(...this.projectKindErrors(parsed.triggerKinds));
    const projectKinds = this.resolvedProjectKinds(parsed.triggerKinds);
    const bindings: Array<
      TriggerBindingInfo & {
        connectionRequirements: Json;
        bindingIndex: number;
      }
    > = [];
    for (const workflow of parsed.workflows) {
      for (const [bindingIndex, written] of workflow.graph.triggers.entries()) {
        // Project kinds (ADR 0171) resolve to the host kind they build on,
        // carrying every filter along the chain.
        const resolved = resolveTriggerBinding({
          binding: written,
          projectKinds: parsed.triggerKinds,
        });
        if (!resolved.ok) {
          errors.push(
            `Workflow '${workflow.functionName}' trigger '${written.kind}': ${resolved.error}`,
          );
          continue;
        }
        const binding = resolved.binding;
        const kind = this.registry.get(binding.kind);
        if (!kind) {
          errors.push(
            `Workflow '${workflow.functionName}' binds unknown trigger kind '${written.kind}' (registered: ${[...this.registry.keys()].join(", ") || "none"}; project: ${parsed.triggerKinds.map((projectKind) => projectKind.name).join(", ") || "none"})`,
          );
          continue;
        }
        const configCheck = kind.validateConfig(binding.config as Json);
        if (!configCheck.ok) {
          errors.push(
            `Workflow '${workflow.functionName}' trigger '${written.kind}' config: ${configCheck.errors.join("; ")}`,
          );
          continue;
        }
        // A kind whose events name what only some members may read is bound
        // only by workflows that ask for it when turned on (ADR 0210).
        const permissionError = triggerPermissionError({
          kind: kind.name,
          required: kind.requiredPermissions,
          declared: workflow.graph.permissions,
        });
        if (permissionError) {
          errors.push(
            `Workflow '${workflow.functionName}' trigger '${written.kind}': ${permissionError}`,
          );
          continue;
        }
        // Holes in the kind's template freeze to this workflow's derived
        // input schema (ADR 0042). A hole that would freeze to nothing —
        // undeclared or permissive — fails the commit closed: shipping a
        // tool/endpoint with an unknowable argument shape is an authoring
        // error better caught at deploy than at call time.
        const holeErrors = holeSchemaErrors({
          payloadSchema: kind.payloadJsonSchema,
          inputSchema: workflow.graph.inputSchema ?? {},
        });
        if (holeErrors.length > 0) {
          errors.push(
            ...holeErrors.map(
              (error) =>
                `Workflow '${workflow.functionName}' trigger '${binding.kind}': ${error}`,
            ),
          );
          continue;
        }
        // As every replica reads it back from its row, with U+FFFD for
        // half of an emoji or a NUL the source wrote, so this replica
        // matches and names it as the others do.
        bindings.push(
          storedJson({
            workflowName: workflow.functionName,
            kind: binding.kind,
            config: binding.config as Json,
            where: binding.where as Json[],
            ...(binding.projectKind
              ? { projectKind: binding.projectKind }
              : {}),
            canSuspend: workflow.graph.canSuspend,
            inputParameters: workflow.graph.input.parameters,
            inputSchema: (workflow.graph.inputSchema ?? {}) as Json,
            outputSchema: (workflow.graph.outputSchema ?? {}) as Json,
            connectionRequirements: toJson(workflow.graph.connections),
            bindingIndex,
          }),
        );
      }
    }
    // One webhook name is one URL that verifies and answers senders one
    // way: every binding of a name, however it got there (directly or
    // through project kinds), must declare the same settings. Projects run
    // the same rule in their local check.
    errors.push(
      ...webhookSettingsConflicts(
        bindings.filter((binding) => binding.kind === "webhook"),
      ),
    );
    // Effective MCP tool names must be unique per project and may not claim
    // the shared poll tool. Serve time keeps a backstop, but the primary
    // enforcement is here: a name collision should stop the deploy, not
    // brick the project's tool roster for an agent mid-session.
    const toolSpecs = new Map(
      (this.deps.mcpToolKinds ?? []).map((spec) => [spec.kind, spec]),
    );
    const toolNames = new Map<string, string>();
    for (const binding of bindings) {
      const spec = toolSpecs.get(binding.kind);
      if (!spec) continue;
      const name = spec.tool(binding.config).name ?? binding.workflowName;
      if (name === MCP_POLL_RUN_TOOL) {
        errors.push(
          `Workflow '${binding.workflowName}' trigger '${binding.kind}': tool name '${name}' is reserved`,
        );
        continue;
      }
      const owner = toolNames.get(name);
      if (owner) {
        errors.push(
          `Workflows '${owner}' and '${binding.workflowName}' both resolve to MCP tool name '${name}'; rename one via its trigger config`,
        );
        continue;
      }
      toolNames.set(name, binding.workflowName);
    }
    if (errors.length > 0) {
      throw new TriggerBindingsInvalidError(
        args.projectId,
        args.commitSha,
        errors,
      );
    }
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("trigger_definition_scans")
        .values({
          project_id: args.projectId,
          commit_sha: args.commitSha,
          project_kinds: jsonColumn(toJson(projectKinds)),
        })
        .onConflict((oc) =>
          oc.columns(["project_id", "commit_sha"]).doNothing(),
        )
        .execute();
      if (bindings.length > 0) {
        await trx
          .insertInto("trigger_definitions")
          .values(
            bindings.map((binding) => ({
              project_id: args.projectId,
              commit_sha: args.commitSha,
              trigger_kind: binding.kind,
              workflow_name: binding.workflowName,
              // Config and schemas are whatever JSON the source wrote, a
              // bare string included.
              config: jsonColumn(binding.config),
              where_filters: binding.where,
              project_kind: binding.projectKind ?? null,
              binding_index: binding.bindingIndex,
              can_suspend: binding.canSuspend,
              input_parameters: toJson(binding.inputParameters),
              input_schema: jsonColumn(binding.inputSchema),
              output_schema: jsonColumn(binding.outputSchema),
              connection_requirements: binding.connectionRequirements,
            })),
          )
          .onConflict((oc) =>
            oc
              .columns([
                "project_id",
                "commit_sha",
                "workflow_name",
                "binding_index",
              ])
              .doNothing(),
          )
          .execute();
      }
    });
    return bindings.map(
      ({ connectionRequirements: _, bindingIndex: __, ...binding }) => binding,
    );
  }

  /** Every project kind that resolves to a registered host kind. */
  private resolvedProjectKinds(
    kinds: readonly ProjectTriggerKind[],
  ): ResolvedProjectKind[] {
    return kinds.flatMap((kind) => {
      if (this.registry.has(kind.name)) return [];
      const resolved = resolveTriggerBinding({
        binding: { kind: kind.name, config: {} },
        projectKinds: kinds,
      });
      if (!resolved.ok || !this.registry.has(resolved.binding.kind)) return [];
      return [
        storedJson({
          name: kind.name,
          kind: resolved.binding.kind,
          config: resolved.binding.config as Json,
          where: resolved.binding.where as Json[],
          recordable: resolved.binding.recordable === true,
        }),
      ];
    });
  }

  /**
   * Project kinds that could never fire on this host (ADR 0171): a name a
   * host kind already has, or a chain whose root kind is not registered or
   * rejects the config. Checked whether or not a workflow binds them.
   */
  private projectKindErrors(kinds: readonly ProjectTriggerKind[]): string[] {
    const errors: string[] = [];
    for (const kind of kinds) {
      if (this.registry.has(kind.name)) {
        errors.push(
          `Trigger kind '${kind.name}' (${kind.filePath}) is already a host kind; give the project's kind another name`,
        );
        continue;
      }
      const resolved = resolveTriggerBinding({
        binding: { kind: kind.name, config: {} },
        projectKinds: kinds,
      });
      if (!resolved.ok) continue; // a cycle, reported by the parse
      const root = this.registry.get(resolved.binding.kind);
      if (!root) {
        errors.push(
          `Trigger kind '${kind.name}' builds on unknown trigger kind '${resolved.binding.kind}'`,
        );
        continue;
      }
      const check = root.validateConfig(resolved.binding.config as Json);
      if (!check.ok)
        errors.push(
          `Trigger kind '${kind.name}' from '${root.name}' config: ${check.errors.join("; ")}`,
        );
    }
    return errors;
  }
}

/** A stored definition as hosts introspect it. */
function bindingFromRow(row: {
  workflow_name: string;
  trigger_kind: string;
  config: Json;
  where_filters: Json;
  project_kind: string | null;
  can_suspend: boolean;
  input_parameters: Json;
  input_schema: Json;
  output_schema: Json;
}): TriggerBindingInfo {
  return {
    workflowName: row.workflow_name,
    kind: row.trigger_kind,
    config: row.config ?? {},
    where: Array.isArray(row.where_filters) ? row.where_filters : [],
    ...(row.project_kind ? { projectKind: row.project_kind } : {}),
    canSuspend: row.can_suspend,
    inputParameters: (row.input_parameters ?? []) as unknown as ParameterInfo[],
    inputSchema: row.input_schema ?? {},
    outputSchema: row.output_schema ?? {},
  };
}

function resolvedKindFromJson(value: Json): ResolvedProjectKind | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { name, kind, config, where, recordable } = value;
  if (typeof name !== "string" || typeof kind !== "string") return null;
  return {
    name,
    kind,
    config: config ?? {},
    where: Array.isArray(where) ? where : [],
    recordable: recordable === true,
  };
}
