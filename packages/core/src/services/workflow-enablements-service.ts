import { randomUUID } from "node:crypto";
import type { DB, Json } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  type WorkflowGraph,
  WorkflowSourceInvalidError,
} from "@catamorphic/parser";
import { workflowDocumentCovers } from "@catamorphic/workflow/document-access";
import type { Kysely, Selectable, Transaction } from "kysely";
import type { Identity } from "../identity.js";
import {
  hasProjectPermission,
  identityCovers,
  mayUseProject,
  projectPrincipalIdentity,
  type WorkflowDocumentDeclaration,
  workflowDocumentRefs,
} from "../identity.js";
import { AccessDeniedError } from "./artifact-scope.js";
import type { ConnectionAdmissionService } from "./connection-admission.js";
import type { ResolvedConnectionBinding } from "./connection-types.js";
import {
  AuthenticationRequiredError,
  ConnectionNotFoundError,
  ConnectionPermissionDeniedError,
  ConnectionUnavailableError,
} from "./connections-service.js";
import type { DeploymentArtifact } from "./deployment-artifacts-service.js";
import {
  EnvironmentAccessDeniedError,
  EnvironmentBindingUnavailableError,
  EnvironmentIncompatibleError,
  EnvironmentNotFoundError,
  EnvironmentPolicyInvalidError,
  type ExecutionEnvironmentsService,
  NoCompatibleEnvironmentError,
} from "./execution-environments-service.js";
import {
  PROJECT_EVENT_SOURCE,
  type ProjectEventsService,
} from "./project-events-service.js";
import { toJson } from "./run-coordinator.js";
import { startRecurringSchedules } from "./schedule-clock.js";
import {
  TriggerBindingsInvalidError,
  TriggerKindNotRegisteredError,
  TriggerModeNotAllowedError,
} from "./triggers-service.js";
import type { UserNotificationsService } from "./user-notifications-service.js";
import { EnvironmentCapacityError } from "./worker-capacity.js";
import {
  workflowEnablementAuthorityDigest,
  workflowEnablementConsentDigest,
} from "./workflow-enablement-consent.js";
import type {
  RevalidatedWorkflowEnablement,
  WorkflowEnablement,
  WorkflowEnablementConnection,
  WorkflowEnablementFollowOutcome,
  WorkflowEnablementOwner,
  WorkflowEnablementPreview,
  WorkflowEnablementStatus,
  WorkflowEnablementSuspensionReason,
  WorkflowEnablementTrigger,
} from "./workflow-enablement-types.js";
import { WorkflowNotFoundError } from "./workflows-service.js";

const tracer = getTracer("@catamorphic/core");

interface WorkflowTarget {
  remoteBranch?: string;
  artifact: DeploymentArtifact;
  requirements: WorkflowGraph["connections"];
  permissions: WorkflowGraph["permissions"];
  /** The store paths the workflow declares at the commit (ADR 0335). */
  documents: WorkflowGraph["documents"];
  /** The run secrets the project declares at the commit. */
  secrets?: readonly string[];
}

interface WorkflowEnablementsDeps {
  executionEnvironments: ExecutionEnvironmentsService;
  connectionAdmission?: ConnectionAdmissionService;
  resolveTarget(args: {
    identity: Identity;
    projectId: string;
    workflowName: string;
    commitSha?: string;
    remoteBranch?: string;
  }): Promise<WorkflowTarget>;
  ensureTriggerDefinitions(args: {
    identity: Identity;
    projectId: string;
    workflowName: string;
    commitSha: string;
    remoteBranch: string;
    environment?: string;
  }): Promise<void>;
  assertWorkflowAccess(args: {
    identity: Identity;
    projectId: string;
    workflowName: string;
  }): Promise<void>;
  resolveMemberIdentity?(args: {
    tenantId: string;
    projectId: string;
    externalUserId: string;
  }): Promise<Identity | null>;
  /**
   * Someone consented to an enablement again: created it, updated its
   * deployment, or turned it back on (ADR 0331 retries a failed deploy).
   */
  onConsented?(args: {
    projectId: string;
    workflowName: string;
    ownerKind: "member" | "project";
  }): Promise<void>;
  /**
   * The project's own events (ADR 0355): Work suspending an automation,
   * and resuming it, are each recorded as one (ADR 0368).
   */
  events: Pick<ProjectEventsService, "append">;
  /** Tells an automation's people that Work suspended or resumed it. */
  notifications: Pick<UserNotificationsService, "publish">;
  /** Members who may manage the project's automations (`automations:write`). */
  automationManagers(args: {
    tenantId: string;
    projectId: string;
  }): Promise<string[]>;
}

/**
 * A check answered that the automation may not or cannot run as consented
 * to: the typed reason, and the cause in the words it was given.
 */
interface Denial {
  reason: WorkflowEnablementSuspensionReason;
  detail: string;
}

export class WorkflowEnablementNotFoundError extends Error {
  constructor() {
    super("Workflow enablement not found");
    this.name = "WorkflowEnablementNotFoundError";
  }
}

export class WorkflowEnablementConsentRequiredError extends Error {
  constructor(readonly expectedDigest: string) {
    super("Workflow enablement consent is required");
    this.name = "WorkflowEnablementConsentRequiredError";
  }
}

export class WorkflowEnablementConflictError extends Error {
  constructor() {
    super("This workflow is already enabled for that owner and Environment");
    this.name = "WorkflowEnablementConflictError";
  }
}

/** Only a lasting enablement of `main` can follow it (ADR 0330). */
export class WorkflowEnablementFollowUnavailableError extends Error {
  constructor() {
    super(
      "Only an enablement of the published main branch that is not temporary can follow it",
    );
    this.name = "WorkflowEnablementFollowUnavailableError";
  }
}

export class WorkflowEnablementSuspendedError extends Error {
  constructor(
    readonly enablementId: string,
    readonly reason: string,
  ) {
    super(`Workflow enablement is unavailable: ${reason}`);
    this.name = "WorkflowEnablementSuspendedError";
  }
}

export class WorkflowEnablementsService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly deps: WorkflowEnablementsDeps,
  ) {}

  async preview(input: {
    identity: Identity;
    projectId: string;
    workflowName: string;
    environment?: string;
    owner?: WorkflowEnablementOwner;
    connectionSelections?: Readonly<Record<string, string>>;
    commitSha?: string;
    remoteBranch?: string;
  }): Promise<WorkflowEnablementPreview> {
    const owner = input.owner ?? {
      type: "member" as const,
      externalUserId: input.identity.externalUserId,
    };
    if (
      owner.type === "member" &&
      owner.externalUserId !== input.identity.externalUserId
    ) {
      throw new AccessDeniedError();
    }
    this.assertMayManage(input.identity, input.projectId, owner);
    await this.deps.assertWorkflowAccess({
      identity: input.identity,
      projectId: input.projectId,
      workflowName: input.workflowName,
    });
    const target = await this.deps.resolveTarget(input);
    // Only someone who holds a permission can hand it to a workflow: a
    // member's runs keep it only while they do; a project automation's
    // runs keep what was consented to (ADR 0158).
    const missing = target.permissions.filter(
      (permission) =>
        !hasProjectPermission(input.identity, input.projectId, permission),
    );
    if (missing.length > 0) {
      throw new AccessDeniedError(
        `This workflow needs permissions you do not have: ${missing.join(", ")}`,
      );
    }
    // The project's runs reach every declared store path (ADR 0335), so
    // only someone who reaches them all may hand them on; a member's own
    // runs reach only what the member does, so they may enable more.
    if (owner.type === "project") {
      const unreachable = target.documents.filter(
        (document) =>
          !workflowDocumentRefs({
            projectId: input.projectId,
            documents: [document],
          }).every((ref) => identityCovers(input.identity, ref)),
      );
      if (unreachable.length > 0) {
        throw new AccessDeniedError(
          `This workflow uses store documents you cannot reach: ${unreachable.map(describeDocument).join(", ")}`,
        );
      }
    }
    const admission = await this.deps.executionEnvironments.admit({
      identity: input.identity,
      projectId: input.projectId,
      environment: input.environment,
      requirements: { workload: "workflow" },
    });
    if (target.requirements.length > 0 && !this.deps.connectionAdmission) {
      throw new Error("Connection providers are not configured");
    }
    const resolved = target.requirements.length
      ? await this.deps.connectionAdmission!.admit({
          identity: input.identity,
          projectId: input.projectId,
          environment: admission.environmentName,
          requirements: target.requirements,
          unattended: owner.type === "project",
        })
      : [];
    for (const connection of resolved) {
      const selected = input.connectionSelections?.[connection.alias];
      if (selected && selected !== connection.connectionId) {
        throw new ConnectionUnavailableError(
          connection.alias,
          "The selected connection is not attached to this Environment alias",
          selected,
        );
      }
    }
    const connections = resolved.map(mapResolvedConnection);
    const capabilities = [
      ...new Set(connections.flatMap((connection) => connection.capabilities)),
    ].sort();
    const preview = {
      projectId: input.projectId,
      workflowName: input.workflowName,
      deploymentArtifactId: target.artifact.id,
      deploymentArtifactDigest: target.artifact.artifactDigest,
      commitSha: target.artifact.commitSha,
      remoteBranch: target.remoteBranch ?? input.remoteBranch ?? "main",
      environment: admission.environmentName,
      owner,
      connections,
      capabilities,
      permissions: [...target.permissions],
      documents: target.documents.map((document) => ({ ...document })),
      consentDigest: "",
      triggerCount: 0,
    };
    await this.deps.ensureTriggerDefinitions({
      identity: input.identity,
      projectId: input.projectId,
      workflowName: input.workflowName,
      commitSha: preview.commitSha,
      remoteBranch: preview.remoteBranch,
      environment: preview.environment,
    });
    const triggers = (
      await this.db
        .selectFrom("trigger_definitions")
        .select([
          "trigger_kind as kind",
          "config",
          "project_kind",
          "where_filters",
        ])
        .where("project_id", "=", input.projectId)
        .where("commit_sha", "=", preview.commitSha)
        .where("workflow_name", "=", input.workflowName)
        .orderBy("binding_index")
        .execute()
    ).map(({ project_kind, where_filters, ...trigger }) => ({
      ...trigger,
      ...(project_kind ? { projectKind: project_kind } : {}),
      where: where_filters,
    }));
    // Which project kinds workflows may record at this commit (ADR 0326):
    // making a verified kind recordable changes what can start the
    // workflow, so it is part of the authority (ADR 0330).
    const scanned = await this.db
      .selectFrom("trigger_definition_scans")
      .select("project_kinds")
      .where("project_id", "=", input.projectId)
      .where("commit_sha", "=", preview.commitSha)
      .executeTakeFirst();
    const recordable = new Set(
      (Array.isArray(scanned?.project_kinds)
        ? scanned.project_kinds
        : []
      ).flatMap((kind) =>
        kind &&
        typeof kind === "object" &&
        !Array.isArray(kind) &&
        kind.recordable === true &&
        typeof kind.name === "string"
          ? [kind.name]
          : [],
      ),
    );
    const authorityTriggers = triggers.map((trigger) =>
      trigger.projectKind && recordable.has(trigger.projectKind)
        ? { ...trigger, recordable: true as const }
        : trigger,
    );
    const labels = connections.length
      ? await this.db
          .selectFrom("connections")
          .select(["id", "label"])
          .where("tenant_id", "=", input.identity.tenantId)
          .where(
            "id",
            "in",
            connections.map((connection) => connection.connectionId),
          )
          .execute()
      : [];
    const consentDigest = workflowEnablementConsentDigest(preview);
    const authorityDigest = workflowEnablementAuthorityDigest({
      ...preview,
      triggers: authorityTriggers,
      secrets: target.secrets ?? [],
    });
    return {
      ...preview,
      consentDigest,
      authorityDigest,
      triggerCount: triggers.length,
      triggers: triggers.map(({ where: _where, ...trigger }) => trigger),
      connectionLabels: Object.fromEntries(
        labels.map((connection) => [connection.id, connection.label]),
      ),
    };
  }

  async create(
    input: Parameters<WorkflowEnablementsService["preview"]>[0] & {
      consentDigest: string;
      temporary?: boolean;
      expiresAt?: Date;
      /**
       * Move to each newly published revision (ADR 0330). Defaults to true
       * for a project automation of `main`, false for a member's own (it
       * uses their connections; they turn it on). A temporary one never
       * follows.
       */
      follow?: boolean;
      /** Attach ownership in the same transaction before triggers become visible. */
      onCreate?: (input: {
        transaction: Transaction<DB>;
        enablement: Selectable<DB["workflow_enablements"]>;
      }) => Promise<void>;
    },
  ): Promise<WorkflowEnablement> {
    return withSpan(
      {
        tracer,
        name: "workflow_enablement.create",
        attributes: {
          "catamorphic.tenant.id": input.identity.tenantId,
          "catamorphic.project.id": input.projectId,
          "catamorphic.workflow.name": input.workflowName,
        },
      },
      async () => {
        const preview = await this.preview(input);
        if (input.consentDigest !== preview.consentDigest) {
          throw new WorkflowEnablementConsentRequiredError(
            preview.consentDigest,
          );
        }
        const follows = followDefault({
          follow: input.follow,
          temporary: input.temporary ?? false,
          remoteBranch: preview.remoteBranch,
          owner: preview.owner,
        });
        let created: Selectable<DB["workflow_enablements"]>;
        try {
          created = await this.db.transaction().execute(async (trx) => {
            await this.lockRetainedSource({
              transaction: trx,
              identity: input.identity,
              projectId: input.projectId,
              commitSha: preview.commitSha,
              owner: preview.owner,
            });
            const row = await trx
              .insertInto("workflow_enablements")
              .values({
                tenant_id: input.identity.tenantId,
                project_id: input.projectId,
                workflow_name: input.workflowName,
                deployment_artifact_id: preview.deploymentArtifactId,
                commit_sha: preview.commitSha,
                remote_branch: preview.remoteBranch,
                environment_name: preview.environment,
                owner_kind: preview.owner.type,
                owner_external_user_id:
                  preview.owner.type === "member"
                    ? preview.owner.externalUserId
                    : null,
                owner_identity: toJson(input.identity),
                capabilities: toJson(preview.capabilities),
                permissions: toJson(preview.permissions),
                documents: toJson(preview.documents),
                consent_digest: preview.consentDigest,
                authority_digest: preview.authorityDigest,
                temporary: input.temporary ?? false,
                follow: follows,
                // What it was enabled at supersedes every revision recorded
                // so far: none of them moves it.
                followed_sequence: await latestRevisionSequence(
                  trx,
                  input.projectId,
                ),
                expires_at: input.expiresAt ?? null,
                created_by_external_user_id: input.identity.externalUserId,
              })
              .returningAll()
              .executeTakeFirstOrThrow();
            if (preview.connections.length > 0) {
              await trx
                .insertInto("workflow_enablement_connections")
                .values(
                  preview.connections.map((connection) => ({
                    enablement_id: row.id,
                    alias: connection.alias,
                    connection_id: connection.connectionId,
                    provider_kind: connection.providerKind,
                    principal_kind: connection.principalKind,
                    capabilities: toJson(connection.capabilities),
                  })),
                )
                .execute();
            }
            await trx
              .insertInto("workflow_enablement_triggers")
              .columns(["enablement_id", "trigger_definition_id"])
              .expression((eb) =>
                eb
                  .selectFrom("trigger_definitions")
                  .select([
                    eb.val(row.id).as("enablement_id"),
                    "trigger_definitions.id as trigger_definition_id",
                  ])
                  .where("project_id", "=", input.projectId)
                  .where("commit_sha", "=", preview.commitSha)
                  .where("workflow_name", "=", input.workflowName),
              )
              .execute();
            await this.recordEvent(
              trx,
              row.id,
              input.identity,
              "created",
              null,
            );
            if (
              preview.triggers.some((trigger) => trigger.kind === "schedule")
            ) {
              await startRecurringSchedules({
                transaction: trx,
                enablementId: row.id,
                resume: false,
              });
            }
            await input.onCreate?.({ transaction: trx, enablement: row });
            return row;
          });
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new WorkflowEnablementConflictError();
          }
          throw error;
        }
        await this.consented(created);
        return this.hydrate(created);
      },
    );
  }

  async list(input: {
    identity: Identity;
    projectId: string;
    workflowName?: string;
    includeAll?: boolean;
  }): Promise<WorkflowEnablement[]> {
    let query = this.db
      .selectFrom("workflow_enablements")
      .where("tenant_id", "=", input.identity.tenantId)
      .where("project_id", "=", input.projectId);
    if (input.workflowName) {
      query = query.where("workflow_name", "=", input.workflowName);
    }
    if (
      !input.includeAll ||
      !hasProjectPermission(input.identity, input.projectId, "automations:read")
    ) {
      // Everyone in the project sees its project automations; of members'
      // automations, only their own.
      const seesProject = mayUseProject(input.identity, input.projectId);
      query = query.where((eb) =>
        eb.or([
          ...(seesProject ? [eb("owner_kind", "=", "project")] : []),
          eb("owner_external_user_id", "=", input.identity.externalUserId),
        ]),
      );
    }
    const items = await Promise.all(
      (await query.select("id").orderBy("created_at", "desc").execute()).map(
        async (row) => {
          try {
            return await this.get({
              identity: input.identity,
              enablementId: row.id,
            });
          } catch (error) {
            if (error instanceof AccessDeniedError) return null;
            throw error;
          }
        },
      ),
    );
    return items.filter((item) => item !== null);
  }

  async get(input: {
    identity: Identity;
    enablementId: string;
  }): Promise<WorkflowEnablement> {
    return this.db.transaction().execute(async (transaction) => {
      const row = await this.requireRow({
        ...input,
        transaction,
        lock: "share",
      });
      await this.assertRetainedSourceOwner({ ...input, row, transaction });
      // Published automations retain ordinary administrative visibility.
      const readable =
        (row.owner_kind === "project" &&
          mayUseProject(input.identity, row.project_id)) ||
        row.owner_external_user_id === input.identity.externalUserId ||
        hasProjectPermission(
          input.identity,
          row.project_id,
          "automations:read",
        );
      if (!readable) throw new AccessDeniedError();
      return this.hydrate(row, transaction);
    });
  }

  async disable(input: {
    signal?: AbortSignal;
    identity: Identity;
    enablementId: string;
  }): Promise<WorkflowEnablement> {
    return this.setStatus(input, "disabled", null, "disabled");
  }

  async reenable(input: {
    identity: Identity;
    enablementId: string;
  }): Promise<WorkflowEnablement> {
    const current = await this.get(input);
    this.assertMayManage(input.identity, current.projectId, current.owner);
    const row = await this.requireRow(input);
    if (row.status === "disabled")
      throw new WorkflowEnablementSuspendedError(row.id, "disabled");
    // The checks every firing makes. A person turning it on is recorded as
    // theirs, not as Work resuming it.
    const checked = await this.check({ row });
    if ("denial" in checked) {
      await this.suspend({ row, denial: checked.denial });
      throw new WorkflowEnablementSuspendedError(row.id, checked.denial.reason);
    }
    const reenabled = await this.setStatus(input, "active", null, "reenabled");
    await this.consented({
      project_id: reenabled.projectId,
      workflow_name: reenabled.workflowName,
      owner_kind: reenabled.owner.type,
    });
    return reenabled;
  }

  async updateDeployment(input: {
    identity: Identity;
    enablementId: string;
    consentDigest: string;
    environment?: string;
    commitSha?: string;
    remoteBranch?: string;
    onUpdate?: (transaction: Transaction<DB>) => Promise<void>;
  }): Promise<WorkflowEnablement> {
    const current = await this.get(input);
    this.assertMayManage(input.identity, current.projectId, current.owner);
    const preview = await this.preview({
      identity: input.identity,
      projectId: current.projectId,
      workflowName: current.workflowName,
      environment: input.environment ?? current.environment,
      owner: current.owner,
      commitSha: input.commitSha,
      remoteBranch: input.remoteBranch ?? current.remoteBranch,
      connectionSelections: Object.fromEntries(
        current.connections.map((connection) => [
          connection.alias,
          connection.connectionId,
        ]),
      ),
    });
    if (preview.consentDigest !== input.consentDigest) {
      throw new WorkflowEnablementConsentRequiredError(preview.consentDigest);
    }
    await this.db.transaction().execute(async (trx) => {
      await this.lockRetainedSource({
        transaction: trx,
        identity: input.identity,
        projectId: current.projectId,
        commitSha: preview.commitSha,
        owner: preview.owner,
      });
      // Source callbacks lock retained journals before the enablement. Their
      // transactional writes roll back if the current-row authorization fails.
      await input.onUpdate?.(trx);
      const row = await this.requireRow({
        ...input,
        transaction: trx,
        lock: "update",
      });
      await this.assertRetainedSourceOwner({ ...input, row, transaction: trx });
      this.assertMayManage(input.identity, row.project_id, ownerFromRow(row));
      await this.writeDeployment({
        transaction: trx,
        row,
        preview,
        actor: input.identity,
        consentedBy: input.identity,
        eventType: "deployment_updated",
        followedSequence: await latestRevisionSequence(trx, current.projectId),
      });
    });
    await this.consented({
      project_id: current.projectId,
      workflow_name: current.workflowName,
      owner_kind: current.owner.type,
    });
    return this.get(input);
  }

  private async consented(row: {
    project_id: string;
    workflow_name: string;
    owner_kind: string;
  }): Promise<void> {
    await this.deps
      .onConsented?.({
        projectId: row.project_id,
        workflowName: row.workflow_name,
        ownerKind: row.owner_kind === "project" ? "project" : "member",
      })
      .catch((error: unknown) =>
        console.warn(
          "[catamorphic] Could not report a consented enablement",
          error,
        ),
      );
  }

  /** Turn following on or off (ADR 0330). Who may manage it may change it. */
  async setFollow(input: {
    identity: Identity;
    enablementId: string;
    follow: boolean;
  }): Promise<WorkflowEnablement> {
    await this.db.transaction().execute(async (trx) => {
      const row = await this.requireRow({
        ...input,
        transaction: trx,
        lock: "update",
      });
      await this.assertRetainedSourceOwner({ ...input, row, transaction: trx });
      this.assertMayManage(input.identity, row.project_id, ownerFromRow(row));
      // A member's automation runs with their own connections: only they
      // may let code others merge reach them (ADR 0330).
      if (
        input.follow &&
        row.owner_kind === "member" &&
        row.owner_external_user_id !== input.identity.externalUserId
      )
        throw new AccessDeniedError(
          "Only the member whose automation this is can let it follow the published program",
        );
      if (
        input.follow &&
        (row.temporary || row.remote_branch !== PUBLISHED_BRANCH)
      )
        throw new WorkflowEnablementFollowUnavailableError();
      if (row.follow === input.follow) return;
      await trx
        .updateTable("workflow_enablements")
        .set((eb) => ({
          follow: input.follow,
          revision: eb("revision", "+", 1),
          updated_at: new Date(),
        }))
        .where("id", "=", row.id)
        .execute();
      await this.recordEvent(
        trx,
        row.id,
        input.identity,
        input.follow ? "follow_on" : "follow_off",
        null,
      );
    });
    return this.get(input);
  }

  /**
   * Following enablements of a project that a published revision could
   * move (ADR 0330): lasting, not turned off, on `main`, behind it.
   */
  async followers(input: {
    projectId: string;
    sequence: number;
  }): Promise<Array<{ id: string; workflowName: string }>> {
    return this.db
      .selectFrom("workflow_enablements")
      .select(["id", "workflow_name as workflowName"])
      .where("project_id", "=", input.projectId)
      .where("follow", "=", true)
      .where("temporary", "=", false)
      .where("status", "!=", "disabled")
      .where("remote_branch", "=", PUBLISHED_BRANCH)
      .where((eb) =>
        eb.or([
          eb("followed_sequence", "is", null),
          eb("followed_sequence", "<", String(input.sequence)),
        ]),
      )
      .orderBy("created_at")
      .execute();
  }

  /**
   * The enablement's preview at a published commit, as its owner, and
   * whether its authority is the one consented to (ADR 0330). Building and
   * parsing the workflow and registering its triggers happen here, exactly
   * as enabling does.
   */
  async previewAtRevision(input: {
    enablementId: string;
    commitSha: string;
  }): Promise<
    | {
        kind: "ready";
        preview: WorkflowEnablementPreview;
        actor: Identity;
        enablement: WorkflowEnablement;
      }
    | { kind: "needs_consent"; reason: string }
    | { kind: "skipped"; reason: string }
    | { kind: "retry"; reason: string }
  > {
    const row = await this.db
      .selectFrom("workflow_enablements")
      .selectAll()
      .where("id", "=", input.enablementId)
      .executeTakeFirst();
    if (!row) throw new WorkflowEnablementNotFoundError();
    const actor = await this.consentingIdentity(row);
    if (!actor)
      return {
        kind: "needs_consent",
        reason: "The member who turned it on is no longer in the project",
      };
    const current = await this.hydrate(row);
    const previewAt = (commitSha: string) =>
      this.preview({
        identity: actor,
        projectId: row.project_id,
        workflowName: row.workflow_name,
        environment: row.environment_name,
        owner: current.owner,
        commitSha,
        remoteBranch: row.remote_branch,
        connectionSelections: Object.fromEntries(
          current.connections.map((connection) => [
            connection.alias,
            connection.connectionId,
          ]),
        ),
      });
    let preview: WorkflowEnablementPreview;
    let consented = row.authority_digest;
    try {
      preview = await previewAt(input.commitSha);
      // Enabled before the digest was kept: what it runs now is what was
      // agreed to.
      if (!consented) {
        consented = (await previewAt(row.commit_sha)).authorityDigest;
        await this.db
          .updateTable("workflow_enablements")
          .set({ authority_digest: consented })
          .where("id", "=", row.id)
          .where("authority_digest", "is", null)
          .execute();
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (isAuthorityError(error)) return { kind: "needs_consent", reason };
      // Only a failure the same files always produce skips the revision;
      // a database, network or capacity error is tried again.
      if (isRevisionBuildError(error)) return { kind: "skipped", reason };
      return { kind: "retry", reason };
    }
    if (preview.authorityDigest !== consented)
      return {
        kind: "needs_consent",
        reason:
          "This revision changes what the workflow may use or what starts it (connections, permissions, Environment, triggers or secrets)",
      };
    // Documents are compared by what they cover (ADR 0335): a narrower
    // declaration follows; a new path, or read to write, asks again.
    const widened = documentsBeyond({
      declared: preview.documents,
      consented: current.documents,
    });
    if (widened.length > 0)
      return {
        kind: "needs_consent",
        reason: `This revision uses store documents not consented to: ${widened.map(describeDocument).join(", ")}`,
      };
    return { kind: "ready", preview, actor, enablement: current };
  }

  /**
   * Move a following enablement to the published revision `sequence`
   * (ADR 0330) when its workflow builds there and its authority is
   * unchanged. Otherwise it stays and is marked `update_available`. Never
   * moves an enablement to a revision older than one it already followed.
   */
  async followRevision(input: {
    enablementId: string;
    commitSha: string;
    sequence: number;
  }): Promise<WorkflowEnablementFollowOutcome> {
    const { enablementId } = input;
    const before = await this.db
      .selectFrom("workflow_enablements")
      .select([
        "revision",
        "follow",
        "followed_sequence",
        "status",
        "project_id",
        "commit_sha",
      ])
      .where("id", "=", enablementId)
      .executeTakeFirst();
    if (
      !before?.follow ||
      before.status === "disabled" ||
      (before.followed_sequence !== null &&
        Number(before.followed_sequence) >= input.sequence)
    )
      return { kind: "unchanged", enablementId };
    // Its commit is a later revision than this one: never move back.
    const runsLater = await this.db
      .selectFrom("published_revisions")
      .select("sequence")
      .where("project_id", "=", before.project_id)
      .where("commit_sha", "=", before.commit_sha)
      .where("sequence", ">", String(input.sequence))
      .limit(1)
      .executeTakeFirst();
    if (runsLater) return { kind: "unchanged", enablementId };
    const ready = await this.previewAtRevision(input);
    if (ready.kind === "retry")
      return { kind: "retry", enablementId, reason: ready.reason };
    if (ready.kind !== "ready") {
      await this.db.transaction().execute(async (trx) => {
        // Considered at this revision: the next one is what it follows.
        await trx
          .updateTable("workflow_enablements")
          .set({
            update_available: true,
            followed_sequence: String(input.sequence),
            updated_at: new Date(),
          })
          .where("id", "=", enablementId)
          .where("commit_sha", "!=", input.commitSha)
          .where((eb) =>
            eb.or([
              eb("followed_sequence", "is", null),
              eb("followed_sequence", "<", String(input.sequence)),
            ]),
          )
          .execute();
        await this.recordEvent(
          trx,
          enablementId,
          { tenantId: "", externalUserId: FOLLOW_ACTOR },
          ready.kind === "skipped" ? "follow_skipped" : "follow_blocked",
          ready.reason,
          { commitSha: input.commitSha },
        );
      });
      return { kind: ready.kind, enablementId, reason: ready.reason };
    }
    const moved = await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("workflow_enablements")
        .selectAll()
        .where("id", "=", enablementId)
        .forUpdate()
        .executeTakeFirst();
      // A person changed it meanwhile, it stopped following, or another
      // pass already took it as far: leave it.
      if (
        !row?.follow ||
        row.status === "disabled" ||
        row.revision !== before.revision ||
        (row.followed_sequence !== null &&
          Number(row.followed_sequence) >= input.sequence)
      )
        return false;
      if (row.commit_sha === ready.preview.commitSha) {
        await trx
          .updateTable("workflow_enablements")
          .set({ followed_sequence: String(input.sequence) })
          .where("id", "=", enablementId)
          .execute();
        return false;
      }
      await this.writeDeployment({
        transaction: trx,
        row,
        preview: ready.preview,
        actor: { tenantId: row.tenant_id, externalUserId: FOLLOW_ACTOR },
        eventType: "followed",
        followedSequence: input.sequence,
        keepStatus: true,
      });
      return true;
    });
    return moved
      ? { kind: "moved", enablementId, commitSha: input.commitSha }
      : { kind: "unchanged", enablementId };
  }

  /**
   * Who consented to an enablement, as they are now: the member for their
   * own automation, the member who turned on a project automation. Null
   * once they left the project.
   */
  private async consentingIdentity(
    row: Selectable<DB["workflow_enablements"]>,
  ): Promise<Identity | null> {
    const stored = row.owner_identity as unknown as Identity;
    if (stored.scope === undefined || !this.deps.resolveMemberIdentity)
      return stored;
    return this.deps.resolveMemberIdentity({
      tenantId: row.tenant_id,
      projectId: row.project_id,
      externalUserId: stored.externalUserId,
    });
  }

  /** Point an enablement at a previewed deployment, triggers and all. */
  private async writeDeployment(input: {
    transaction: Transaction<DB>;
    row: Selectable<DB["workflow_enablements"]>;
    preview: WorkflowEnablementPreview;
    actor: Identity;
    /**
     * Who consented to this deployment. For a project automation they
     * become the one following previews as (ADR 0330), so another admin's
     * consent keeps it following after the first one leaves. A member's
     * automation stays its member's.
     */
    consentedBy?: Identity;
    eventType: string;
    /** The latest revision it now stands for, so none older moves it. */
    followedSequence?: number | string | null;
    /**
     * Following keeps a suspension, which the next check ends when it
     * passes (ADR 0368); a person's update reactivates.
     */
    keepStatus?: boolean;
  }): Promise<void> {
    const { transaction: trx, row, preview } = input;
    await trx
      .updateTable("workflow_enablements")
      .set((eb) => ({
        deployment_artifact_id: preview.deploymentArtifactId,
        environment_name: preview.environment,
        commit_sha: preview.commitSha,
        remote_branch: preview.remoteBranch,
        consent_digest: preview.consentDigest,
        authority_digest: preview.authorityDigest,
        capabilities: toJson(preview.capabilities),
        permissions: toJson(preview.permissions),
        documents: toJson(preview.documents),
        ...(input.consentedBy && row.owner_kind === "project"
          ? { owner_identity: toJson(input.consentedBy) }
          : {}),
        update_available: false,
        ...(input.keepStatus
          ? {}
          : { status: "active", suspension_reason: null }),
        ...(input.followedSequence !== undefined &&
        input.followedSequence !== null
          ? { followed_sequence: String(input.followedSequence) }
          : {}),
        revision: eb("revision", "+", 1),
        updated_at: new Date(),
      }))
      .where("id", "=", row.id)
      .execute();
    await this.repointActivations({ trx, row, commitSha: preview.commitSha });
    if (preview.triggers.some((trigger) => trigger.kind === "schedule")) {
      await startRecurringSchedules({
        transaction: trx,
        enablementId: row.id,
        resume: row.status === "disabled" && !input.keepStatus,
      });
    }
    await trx
      .deleteFrom("workflow_enablement_connections")
      .where("enablement_id", "=", row.id)
      .execute();
    if (preview.connections.length > 0) {
      await trx
        .insertInto("workflow_enablement_connections")
        .values(
          preview.connections.map((connection) => ({
            enablement_id: row.id,
            alias: connection.alias,
            connection_id: connection.connectionId,
            provider_kind: connection.providerKind,
            principal_kind: connection.principalKind,
            capabilities: toJson(connection.capabilities),
          })),
        )
        .execute();
    }
    await this.recordEvent(
      trx,
      row.id,
      input.actor,
      input.eventType,
      null,
      input.eventType === "followed" ? { commitSha: preview.commitSha } : {},
    );
  }

  /**
   * Point an enablement's activations at a commit's trigger definitions.
   * An activation whose trigger is unchanged there (its kind, project kind,
   * configuration and filters) is repointed in place: it keeps its id, its
   * creation time and its receipts, so an event it received before the move
   * and has not delivered yet is delivered after it, and a schedule keeps
   * its clock. A trigger new at the commit starts from now; one gone is
   * removed with what it held.
   */
  private async repointActivations(input: {
    trx: Transaction<DB>;
    row: Selectable<DB["workflow_enablements"]>;
    commitSha: string;
  }): Promise<void> {
    const { trx, row } = input;
    const identity = (definition: {
      trigger_kind: string;
      project_kind: string | null;
      config: unknown;
      where_filters: unknown;
    }) =>
      canonicalJson([
        definition.trigger_kind,
        definition.project_kind,
        definition.config,
        definition.where_filters,
      ]);
    const current = await trx
      .selectFrom("workflow_enablement_triggers as activation")
      .innerJoin(
        "trigger_definitions as definition",
        "definition.id",
        "activation.trigger_definition_id",
      )
      .select([
        "activation.id",
        "definition.trigger_kind",
        "definition.project_kind",
        "definition.config",
        "definition.where_filters",
      ])
      .where("activation.enablement_id", "=", row.id)
      .orderBy("definition.binding_index")
      .execute();
    const next = await trx
      .selectFrom("trigger_definitions")
      .select(["id", "trigger_kind", "project_kind", "config", "where_filters"])
      .where("project_id", "=", row.project_id)
      .where("commit_sha", "=", input.commitSha)
      .where("workflow_name", "=", row.workflow_name)
      .orderBy("binding_index")
      .execute();
    const unclaimed = [...current];
    for (const definition of next) {
      const key = identity(definition);
      const index = unclaimed.findIndex(
        (activation) => identity(activation) === key,
      );
      const [same] = index >= 0 ? unclaimed.splice(index, 1) : [];
      if (same) {
        await trx
          .updateTable("workflow_enablement_triggers")
          .set({ trigger_definition_id: definition.id, updated_at: new Date() })
          .where("id", "=", same.id)
          .execute();
      } else {
        await trx
          .insertInto("workflow_enablement_triggers")
          .values({
            enablement_id: row.id,
            trigger_definition_id: definition.id,
          })
          .execute();
      }
    }
    if (unclaimed.length > 0)
      await trx
        .deleteFrom("workflow_enablement_triggers")
        .where(
          "id",
          "in",
          unclaimed.map((activation) => activation.id),
        )
        .execute();
  }

  async markUpdateAvailable(input: {
    projectId: string;
    commitSha: string;
  }): Promise<void> {
    await this.db
      .updateTable("workflow_enablements")
      .set({ update_available: true, updated_at: new Date() })
      .where("project_id", "=", input.projectId)
      .where("commit_sha", "!=", input.commitSha)
      .where("temporary", "=", false)
      .where("update_available", "=", false)
      .execute();
  }

  /**
   * Check, as every firing and run start does, that an automation may
   * still run as it was consented to (ADR 0368).
   *
   * Only a typed answer suspends it: one that says the automation may not
   * or cannot run (its owner left, lost a permission or the Environment;
   * the project no longer declares the Environment or cannot place the
   * workflow in it; a connection is gone or changed). Any other failure is
   * thrown as itself: the firing fails, the enablement stays as it was,
   * and the next firing checks again.
   *
   * `suspended` is what the last check answered, not a latch: a suspended
   * enablement is checked again here, and one that passes is active again.
   * `disabled` is a person's and is never checked.
   */
  async revalidate(input: {
    identity: Identity;
    enablementId: string;
  }): Promise<RevalidatedWorkflowEnablement> {
    const row = await this.requireRow(input);
    if (row.status === "disabled") {
      throw new WorkflowEnablementSuspendedError(row.id, "disabled");
    }
    const checked = await this.check({ row });
    if ("denial" in checked) {
      await this.suspend({ row, denial: checked.denial });
      throw new WorkflowEnablementSuspendedError(row.id, checked.denial.reason);
    }
    return {
      enablement: await this.hydrate(
        row.status === "suspended" ? await this.resume({ row }) : row,
      ),
      ownerIdentity: checked.ownerIdentity,
    };
  }

  /**
   * Check a project's suspended enablements again (ADR 0368): what a
   * published revision fixed (the manifest declares the Environment again,
   * its policy is valid) resumes them without waiting for a firing.
   * Returns how many resumed. One whose check fails stays as it is.
   */
  async recheckSuspended(input: {
    tenantId: string;
    projectId: string;
  }): Promise<number> {
    return withSpan(
      {
        tracer,
        name: "workflow_enablement.recheck_suspended",
        attributes: {
          "catamorphic.tenant.id": input.tenantId,
          "catamorphic.project.id": input.projectId,
        },
      },
      async (span) => {
        const rows = await this.db
          .selectFrom("workflow_enablements")
          .select("id")
          .where("tenant_id", "=", input.tenantId)
          .where("project_id", "=", input.projectId)
          .where("status", "=", "suspended")
          .orderBy("created_at")
          .execute();
        let resumed = 0;
        for (const row of rows)
          if (await this.recheck({ ...input, enablementId: row.id }))
            resumed += 1;
        span.setAttribute("catamorphic.enablement.suspended", rows.length);
        span.setAttribute("catamorphic.enablement.resumed", resumed);
        return resumed;
      },
    );
  }

  /**
   * Check one suspended enablement again, as Work (ADR 0368). Returns
   * whether it is active now. A denial that stands is an answer and a
   * check that could not run says nothing: neither is thrown, so what
   * asked (an arriving event, a publish, a saved sign-in) goes on.
   */
  async recheck(input: {
    tenantId: string;
    enablementId: string;
  }): Promise<boolean> {
    try {
      await this.revalidate({
        identity: {
          tenantId: input.tenantId,
          externalUserId: REVALIDATION_ACTOR,
        },
        enablementId: input.enablementId,
      });
      return true;
    } catch (error) {
      if (!(error instanceof WorkflowEnablementSuspendedError))
        console.warn(
          `[catamorphic] Could not check suspended automation ${input.enablementId} again`,
          error,
        );
      return false;
    }
  }

  /**
   * The checks themselves: who the automation runs as, or the typed
   * denial. Writes nothing. Throws whatever is neither.
   */
  private async check(input: {
    row: Selectable<DB["workflow_enablements"]>;
  }): Promise<{ ownerIdentity: Identity } | { denial: Denial }> {
    const { row } = input;
    if (row.expires_at && row.expires_at <= new Date()) {
      return { denial: { reason: "expired", detail: "It reached its expiry" } };
    }
    const storedIdentity = row.owner_identity as unknown as Identity;
    const connections = await this.connectionRows(row.id);
    const permissions = stringArray(row.permissions);
    // A project automation never runs as the person who enabled it: it
    // runs as the project principal, allowed exactly what was consented to.
    const ownerIdentity =
      row.owner_kind === "project"
        ? projectPrincipalIdentity({
            tenantId: row.tenant_id,
            projectId: row.project_id,
            environment: row.environment_name,
            workflowName: row.workflow_name,
            connections,
            permissions,
            documents: documentArray(row.documents),
          })
        : storedIdentity.scope !== undefined && this.deps.resolveMemberIdentity
          ? await this.deps.resolveMemberIdentity({
              tenantId: row.tenant_id,
              projectId: row.project_id,
              externalUserId: row.owner_external_user_id!,
            })
          : storedIdentity;
    if (!ownerIdentity) {
      return {
        denial: {
          reason: "member_removed",
          detail: "Its owner is no longer in the project",
        },
      };
    }
    // A member's automation runs with their declared permissions only while
    // the member still holds every one.
    const revoked = permissions.filter(
      (permission) =>
        !hasProjectPermission(ownerIdentity, row.project_id, permission),
    );
    if (revoked.length > 0) {
      return {
        denial: {
          reason: "permission_revoked",
          detail: `Its owner no longer holds ${revoked.join(", ")}`,
        },
      };
    }
    try {
      await this.deps.assertWorkflowAccess({
        identity: ownerIdentity,
        projectId: row.project_id,
        workflowName: row.workflow_name,
      });
    } catch (error) {
      if (!(error instanceof AccessDeniedError)) throw error;
      return {
        denial: {
          reason: "workflow_denied",
          detail: "Its owner may no longer run this workflow",
        },
      };
    }
    try {
      await this.deps.executionEnvironments.admit({
        identity: ownerIdentity,
        projectId: row.project_id,
        environment: row.environment_name,
        requirements: { workload: "workflow" },
      });
    } catch (error) {
      // A full or offline machine says nothing about authority: the run's
      // own admission waits or fails retryably (ADR 0325).
      if (
        !(
          error instanceof EnvironmentCapacityError ||
          error instanceof EnvironmentBindingUnavailableError
        )
      ) {
        const reason = environmentDenial(error);
        if (!reason || !(error instanceof Error)) throw error;
        return { denial: { reason, detail: error.message } };
      }
    }
    if (connections.length > 0 && !this.deps.connectionAdmission) {
      return {
        denial: {
          reason: "connection_unavailable",
          detail: "Connection providers are not configured",
        },
      };
    }
    let live: ResolvedConnectionBinding[] | undefined;
    try {
      live = await this.deps.connectionAdmission?.admitSnapshot({
        identity: ownerIdentity,
        projectId: row.project_id,
        environment: row.environment_name,
        snapshot: connections,
      });
    } catch (error) {
      const reason = connectionDenial(error);
      if (!reason || !(error instanceof Error)) throw error;
      return { denial: { reason, detail: error.message } };
    }
    const narrowed = live?.find((connection) =>
      connections
        .find((candidate) => candidate.alias === connection.alias)
        ?.capabilities.some(
          (capability) => !connection.capabilities.includes(capability),
        ),
    );
    if (narrowed) {
      return {
        denial: {
          reason: "connection_capability_changed",
          detail: `Connection '${narrowed.alias}' no longer allows everything that was consented to`,
        },
      };
    }
    return { ownerIdentity };
  }

  /**
   * A member's connection is ready again: turn their suspended automations
   * back on where the check passes. One whose check still denies, or could
   * not run, is left as it is and never fails the sign-in that asked.
   */
  async reenableEligibleForMember(input: {
    identity: Identity;
  }): Promise<number> {
    const rows = await this.db
      .selectFrom("workflow_enablements")
      .select("id")
      .where("tenant_id", "=", input.identity.tenantId)
      .where("owner_kind", "=", "member")
      .where("owner_external_user_id", "=", input.identity.externalUserId)
      .where("status", "=", "suspended")
      .execute();
    let reenabled = 0;
    for (const row of rows) {
      try {
        await this.reenable({ identity: input.identity, enablementId: row.id });
        reenabled += 1;
      } catch (error) {
        if (!(error instanceof WorkflowEnablementSuspendedError))
          console.warn(
            `[catamorphic] Could not check suspended automation ${row.id} again`,
            error,
          );
      }
    }
    return reenabled;
  }

  /**
   * A connection changed (revoked, detached, refused at use): check every
   * active enablement that uses it, and suspend those the check now denies.
   * The check decides, never the caller, so a suspension is always a state
   * the next check answers the same way and nothing flaps (ADR 0368).
   * Returns how many were suspended. A check that could not run suspends
   * nothing and never fails the act that asked.
   */
  async recheckConnection(input: {
    identity: Identity;
    connectionId: string;
  }): Promise<number> {
    const rows = await this.db
      .selectFrom("workflow_enablements as enablement")
      .selectAll("enablement")
      .where("enablement.tenant_id", "=", input.identity.tenantId)
      .where("enablement.status", "=", "active")
      .where(
        "enablement.id",
        "in",
        this.db
          .selectFrom("workflow_enablement_connections")
          .select("enablement_id")
          .where("connection_id", "=", input.connectionId),
      )
      .orderBy("enablement.created_at")
      .execute();
    let suspended = 0;
    for (const row of rows) {
      try {
        const checked = await this.check({ row });
        if (!("denial" in checked)) continue;
        await this.suspend({
          row,
          denial: checked.denial,
          actor: input.identity,
        });
        suspended += 1;
      } catch (error) {
        console.warn(
          `[catamorphic] Could not check automation ${row.id} after its connection changed`,
          error,
        );
      }
    }
    return suspended;
  }

  /**
   * Record a typed denial the check just answered: an active enablement is
   * suspended, a suspended one takes the new reason. One already suspended
   * for this reason is left as it is, so a firing that meets the same
   * answer again writes and says nothing. Never touches one a person
   * disabled.
   */
  private async suspend(input: {
    row: Selectable<DB["workflow_enablements"]>;
    denial: Denial;
    /** Whose act it followed from; Work's own check when omitted. */
    actor?: Identity;
  }): Promise<void> {
    const { row, denial } = input;
    const actor = input.actor ?? {
      tenantId: row.tenant_id,
      externalUserId: REVALIDATION_ACTOR,
    };
    const transition = await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable("workflow_enablements")
        .set({
          status: "suspended",
          suspension_reason: denial.reason,
          updated_at: new Date(),
        })
        .where("id", "=", row.id)
        .where((eb) =>
          eb.or([
            eb("status", "=", "active"),
            eb.and([
              eb("status", "=", "suspended"),
              eb("suspension_reason", "is distinct from", denial.reason),
            ]),
          ]),
        )
        .executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) return null;
      const recorded = await this.recordEvent(
        trx,
        row.id,
        actor,
        "suspended",
        denial.reason,
        { detail: denial.detail },
      );
      await this.announce({
        transaction: trx,
        row,
        kind: AUTOMATION_SUSPENDED_EVENT,
        detail: { reason: denial.reason, message: denial.detail },
      });
      return recorded;
    });
    if (!transition) return;
    console.warn(
      `[catamorphic] Automation suspended: project ${row.project_id}, workflow ${row.workflow_name}, enablement ${row.id}, reason ${denial.reason} (${denial.detail})`,
    );
    await this.tell({
      row,
      transition: transition.id,
      kind: "automation_suspended",
      title: `${row.workflow_name} is paused`,
      body:
        denial.reason === "expired"
          ? `${denial.detail}.`
          : `${denial.detail}. Work checks again whenever something would start it, and it resumes once the check passes.`,
    });
  }

  /**
   * End a suspension whose check passed: the enablement is active again,
   * and that is recorded. Returns the row as it now is. One that is no
   * longer suspended is read again: another check resumed it, or a person
   * disabled it, which nothing here undoes.
   */
  private async resume(input: {
    row: Selectable<DB["workflow_enablements"]>;
  }): Promise<Selectable<DB["workflow_enablements"]>> {
    const { row } = input;
    const resumed = await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable("workflow_enablements")
        .set({
          status: "active",
          suspension_reason: null,
          updated_at: new Date(),
        })
        .where("id", "=", row.id)
        .where("status", "=", "suspended")
        .returningAll()
        .executeTakeFirst();
      if (!updated) return null;
      const recorded = await this.recordEvent(
        trx,
        row.id,
        { tenantId: row.tenant_id, externalUserId: REVALIDATION_ACTOR },
        "resumed",
        row.suspension_reason,
      );
      await this.announce({
        transaction: trx,
        row,
        kind: AUTOMATION_RESUMED_EVENT,
        detail: { reason: row.suspension_reason },
      });
      return { row: updated, transition: recorded.id };
    });
    if (resumed) {
      console.info(
        `[catamorphic] Automation resumed: project ${row.project_id}, workflow ${row.workflow_name}, enablement ${row.id}, was suspended for ${row.suspension_reason ?? "an unrecorded reason"}`,
      );
      await this.tell({
        row,
        transition: resumed.transition,
        kind: "automation_resumed",
        title: `${row.workflow_name} is running again`,
        body: "The check that paused it passes now.",
      });
      return resumed.row;
    }
    const current = await this.db
      .selectFrom("workflow_enablements")
      .selectAll()
      .where("id", "=", row.id)
      .executeTakeFirst();
    if (!current) throw new WorkflowEnablementNotFoundError();
    if (current.status !== "active")
      throw new WorkflowEnablementSuspendedError(
        current.id,
        current.status === "disabled"
          ? "disabled"
          : (current.suspension_reason ?? "suspended"),
      );
    return current;
  }

  /**
   * Record the project's own event for a suspension or its end, in the
   * transition's transaction. Only for the project's own automations: a
   * member's own is theirs, and is told to them alone.
   */
  private async announce(input: {
    transaction: Transaction<DB>;
    row: Selectable<DB["workflow_enablements"]>;
    kind: string;
    detail: { reason: string | null; message?: string };
  }): Promise<void> {
    const { row, kind } = input;
    if (row.owner_kind !== "project") return;
    await this.deps.events.append({
      projectId: row.project_id,
      source: PROJECT_EVENT_SOURCE,
      kind,
      externalId: `${kind}:${row.id}:${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      // Its causation names the enablement, so an automation bound to the
      // kind never runs for its own suspension.
      payload: {
        actor: { kind: "system", code: kind },
        causation: [row.id],
        detail: {
          enablementId: row.id,
          workflowName: row.workflow_name,
          environment: row.environment_name,
          ...input.detail,
        },
      },
      transaction: input.transaction,
    });
  }

  /**
   * Tell an automation's people: its member for their own, the members who
   * manage the project's automations for the project's. Every transition
   * is its own notice, keyed by the enablement event that recorded it.
   * Failing to tell them never fails the check that changed it.
   */
  private async tell(input: {
    row: Selectable<DB["workflow_enablements"]>;
    /** The id of the enablement event that recorded the transition. */
    transition: string;
    kind: string;
    title: string;
    body: string;
  }): Promise<void> {
    const { row } = input;
    try {
      const recipients =
        row.owner_kind === "member" && row.owner_external_user_id
          ? [row.owner_external_user_id]
          : await this.deps.automationManagers({
              tenantId: row.tenant_id,
              projectId: row.project_id,
            });
      for (const externalUserId of new Set(recipients))
        await this.deps.notifications.publish({
          identity: { tenantId: row.tenant_id, externalUserId },
          kind: input.kind,
          title: input.title,
          body: input.body,
          route: `/?project=${encodeURIComponent(row.project_id)}`,
          collapseKey: `automation_suspension:${row.id}:${input.transition}`,
          projectId: row.project_id,
        });
    } catch (error) {
      console.warn(
        "[catamorphic] Could not report a suspended or resumed automation",
        error,
      );
    }
  }

  private async setStatus(
    input: { identity: Identity; enablementId: string; signal?: AbortSignal },
    status: WorkflowEnablementStatus,
    reason: string | null,
    eventType: string,
  ): Promise<WorkflowEnablement> {
    input.signal?.throwIfAborted();
    await this.db.transaction().execute(async (trx) => {
      const row = await this.requireRow({
        ...input,
        transaction: trx,
        lock: "update",
      });
      await this.assertRetainedSourceOwner({ ...input, row, transaction: trx });
      this.assertMayManage(input.identity, row.project_id, ownerFromRow(row));
      // Recheck under the row lock. A concurrent stop takes precedence.
      if (status === "active" && row.status === "disabled")
        throw new WorkflowEnablementSuspendedError(row.id, "disabled");
      await trx
        .updateTable("workflow_enablements")
        .set((eb) => ({
          status,
          suspension_reason: reason,
          revision: eb("revision", "+", 1),
          updated_at: new Date(),
        }))
        .where("id", "=", input.enablementId)
        .execute();
      await this.recordEvent(
        trx,
        input.enablementId,
        input.identity,
        eventType,
        reason,
      );
      input.signal?.throwIfAborted();
    });
    return this.get(input);
  }

  /**
   * Whether this identity may turn project automations on, pause and update
   * them, and pause anyone's (`automations:write`, ADR 0158).
   */
  mayManageProjectAutomations(input: {
    identity: Identity;
    projectId: string;
  }): boolean {
    return hasProjectPermission(
      input.identity,
      input.projectId,
      "automations:write",
    );
  }

  /**
   * Record that someone started this automation by their own act (ADR
   * 0370), with who: a run a schedule or an event started has no such
   * record.
   */
  async recordHandRun(input: {
    identity: Identity;
    enablementId: string;
    runId: string;
  }): Promise<void> {
    await this.recordEvent(
      this.db,
      input.enablementId,
      input.identity,
      HAND_RUN_EVENT,
      null,
      { runId: input.runId },
    );
  }

  /** A member manages their own; everything else takes `automations:write`. */
  private assertMayManage(
    identity: Identity,
    projectId: string,
    owner: WorkflowEnablementOwner,
  ): void {
    if (
      owner.type === "member" &&
      owner.externalUserId === identity.externalUserId
    ) {
      return;
    }
    if (this.mayManageProjectAutomations({ identity, projectId })) return;
    throw new AccessDeniedError();
  }

  private async lockRetainedSource(input: {
    transaction: Transaction<DB>;
    identity: Identity;
    projectId: string;
    commitSha: string;
    owner: WorkflowEnablementOwner;
  }): Promise<void> {
    const source = await input.transaction
      .selectFrom("session_artifacts")
      .where("project_id", "=", input.projectId)
      .where(
        "id",
        "in",
        input.transaction
          .selectFrom("session_artifact_revisions")
          .select("artifact_id")
          .where("commit_sha", "=", input.commitSha),
      )
      .select(["id", "status", "owner_external_user_id"])
      .forUpdate()
      .executeTakeFirst();
    if (
      source &&
      (source.status !== "active" ||
        source.owner_external_user_id !== input.identity.externalUserId ||
        input.owner.type !== "member" ||
        input.owner.externalUserId !== source.owner_external_user_id)
    )
      throw new AccessDeniedError();
  }

  /** Retained source metadata has the same private audience as its immutable pin. */
  private async assertRetainedSourceOwner(input: {
    identity: Identity;
    row: Selectable<DB["workflow_enablements"]>;
    transaction: Kysely<DB>;
  }): Promise<void> {
    const source = await input.transaction
      .selectFrom("session_artifact_revisions as revision")
      .innerJoin(
        "session_artifacts as source",
        "source.id",
        "revision.artifact_id",
      )
      .where("source.project_id", "=", input.row.project_id)
      .where("revision.commit_sha", "=", input.row.commit_sha)
      .select([
        "source.owner_external_user_id",
        "source.name",
        "source.lifetime",
      ])
      .executeTakeFirst();
    if (
      source &&
      (source.owner_external_user_id !== input.identity.externalUserId ||
        (source.lifetime === "member" &&
          !identityCovers(input.identity, {
            kind: "workflow",
            projectId: input.row.project_id,
            name: source.name,
          })))
    )
      throw new AccessDeniedError();
  }

  private async requireRow(input: {
    identity: Identity;
    enablementId: string;
    transaction?: Kysely<DB>;
    lock?: "share" | "update";
  }) {
    let query = (input.transaction ?? this.db)
      .selectFrom("workflow_enablements")
      .selectAll()
      .where("id", "=", input.enablementId)
      .where("tenant_id", "=", input.identity.tenantId);
    if (input.lock === "share") query = query.forShare();
    if (input.lock === "update") query = query.forUpdate();
    const row = await query.executeTakeFirst();
    if (!row) throw new WorkflowEnablementNotFoundError();
    return row;
  }

  private async connectionRows(
    enablementId: string,
    database: Kysely<DB> = this.db,
  ): Promise<ResolvedConnectionBinding[]> {
    return (
      await database
        .selectFrom("workflow_enablement_connections")
        .selectAll()
        .where("enablement_id", "=", enablementId)
        .orderBy("alias")
        .execute()
    ).map((row) => ({
      connectionId: row.connection_id,
      alias: row.alias,
      providerKind: row.provider_kind,
      principalKind:
        row.principal_kind as ResolvedConnectionBinding["principalKind"],
      capabilities: stringArray(row.capabilities),
    }));
  }

  private async hydrate(
    row: Selectable<DB["workflow_enablements"]>,
    database: Kysely<DB> = this.db,
  ): Promise<WorkflowEnablement> {
    const [connections, triggers] = await Promise.all([
      this.connectionRows(row.id, database),
      database
        .selectFrom("workflow_enablement_triggers as activation")
        .innerJoin(
          "trigger_definitions as definition",
          "definition.id",
          "activation.trigger_definition_id",
        )
        .select([
          "activation.id",
          "activation.trigger_definition_id",
          "activation.status",
          "definition.trigger_kind",
          "definition.config",
          "definition.project_kind",
        ])
        .where("activation.enablement_id", "=", row.id)
        .orderBy("definition.binding_index")
        .execute(),
    ]);
    return {
      id: row.id,
      projectId: row.project_id,
      workflowName: row.workflow_name,
      deploymentArtifactId: row.deployment_artifact_id,
      commitSha: row.commit_sha,
      remoteBranch: row.remote_branch,
      environment: row.environment_name,
      owner: ownerFromRow(row),
      connections: connections.map(mapResolvedConnection),
      capabilities: stringArray(row.capabilities),
      permissions: stringArray(row.permissions),
      documents: documentArray(row.documents),
      consentDigest: row.consent_digest,
      status: row.status as WorkflowEnablementStatus,
      suspensionReason: row.suspension_reason,
      updateAvailable: row.update_available,
      follow: row.follow,
      temporary: row.temporary,
      expiresAt: row.expires_at?.toISOString() ?? null,
      revision: row.revision,
      triggers: triggers.map(
        (trigger): WorkflowEnablementTrigger => ({
          id: trigger.id,
          definitionId: trigger.trigger_definition_id,
          kind: trigger.trigger_kind,
          config: trigger.config,
          ...(trigger.project_kind
            ? { projectKind: trigger.project_kind }
            : {}),
          status: trigger.status as "active" | "paused",
        }),
      ),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private recordEvent(
    trx: Kysely<DB>,
    enablementId: string,
    identity: Identity,
    eventType: string,
    reason: string | null,
    metadata: Record<string, string> = {},
  ): Promise<{ id: string }> {
    return trx
      .insertInto("workflow_enablement_events")
      .values({
        enablement_id: enablementId,
        actor_external_user_id: identity.externalUserId,
        event_type: eventType,
        reason,
        metadata: toJson(metadata),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  }
}

/** The sequence of the latest revision recorded for a project, if any. */
async function latestRevisionSequence(
  db: Kysely<DB>,
  projectId: string,
): Promise<string | null> {
  const row = await db
    .selectFrom("published_revisions")
    .select("sequence")
    .where("project_id", "=", projectId)
    .orderBy("sequence", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.sequence ?? null;
}

/** The branch published revisions are of (ADR 0330). */
export const PUBLISHED_BRANCH = "main";

/** Recorded as the actor of what following does on its own. */
export const FOLLOW_ACTOR = "work:follow";

/** Recorded as the actor of a suspension, and of its end (ADR 0368). */
export const REVALIDATION_ACTOR = "work:revalidate";

/**
 * `project.automation-suspended` (ADR 0368): a check answered that one of
 * the project's own automations may not or cannot run as consented to,
 * and Work suspended it. `detail` has the enablement, its workflow and
 * Environment, the typed `reason` and the cause in words (`message`).
 * Recorded once per suspension, and again only when the reason changes. A
 * member's own automation is never announced to the project.
 */
export const AUTOMATION_SUSPENDED_EVENT = "project.automation-suspended";

/**
 * `project.automation-resumed` (ADR 0368): a suspended automation's check
 * passed and it is active again. `detail.reason` is what it had been
 * suspended for.
 */
export const AUTOMATION_RESUMED_EVENT = "project.automation-resumed";

/**
 * The Environment answers that suspend an automation (ADR 0368): its
 * owner may not use the Environment, the project does not declare it, its
 * policy is invalid, or it cannot run the workflow. Each is a fact about
 * the project or its members that lasts until someone changes it.
 * `NoCompatibleEnvironmentError` is not one: it folds in machines that are
 * full or offline for now, and a check always names its Environment.
 */
function environmentDenial(
  error: unknown,
): WorkflowEnablementSuspensionReason | null {
  if (error instanceof EnvironmentAccessDeniedError)
    return "environment_denied";
  if (error instanceof EnvironmentNotFoundError) return "environment_not_found";
  if (error instanceof EnvironmentIncompatibleError)
    return "environment_incompatible";
  if (error instanceof EnvironmentPolicyInvalidError)
    return "environment_policy_invalid";
  return null;
}

/**
 * The connection answers that suspend an automation (ADR 0368): the
 * connection is gone, signed out or attached differently, or its owner
 * may no longer use it.
 */
function connectionDenial(
  error: unknown,
): WorkflowEnablementSuspensionReason | null {
  if (error instanceof ConnectionPermissionDeniedError)
    return "connection_permission_denied";
  if (
    error instanceof ConnectionUnavailableError ||
    error instanceof ConnectionNotFoundError ||
    error instanceof AuthenticationRequiredError
  )
    return "connection_unavailable";
  return null;
}

/**
 * A project automation follows by default; a member's own does not, since
 * it uses the member's connections and they should see new code reach
 * them first (ADR 0330).
 */
function followDefault(input: {
  follow?: boolean;
  temporary: boolean;
  remoteBranch: string;
  owner: WorkflowEnablementOwner;
}): boolean {
  const eligible = !input.temporary && input.remoteBranch === PUBLISHED_BRANCH;
  if (input.follow && !eligible)
    throw new WorkflowEnablementFollowUnavailableError();
  return input.follow ?? (eligible && input.owner.type === "project");
}

/**
 * The workflow does not build at that revision: its source does not parse,
 * it is gone, or its triggers do not register. The same files always fail
 * the same way.
 */
function isRevisionBuildError(error: unknown): boolean {
  return [
    WorkflowNotFoundError,
    WorkflowSourceInvalidError,
    TriggerBindingsInvalidError,
    TriggerKindNotRegisteredError,
    TriggerModeNotAllowedError,
  ].some((type) => error instanceof type);
}

/**
 * Errors that mean the owner's authority no longer covers the revision, so
 * it needs a person. A machine or connection that is unavailable for now
 * (EnvironmentBindingUnavailableError, ConnectionUnavailableError) is not
 * one of them: that is tried again.
 */
function isAuthorityError(error: unknown): boolean {
  return [
    AccessDeniedError,
    AuthenticationRequiredError,
    ConnectionNotFoundError,
    ConnectionPermissionDeniedError,
    EnvironmentAccessDeniedError,
    EnvironmentIncompatibleError,
    EnvironmentNotFoundError,
    EnvironmentPolicyInvalidError,
    NoCompatibleEnvironmentError,
  ].some((type) => error instanceof type);
}

/** The enablement event of a run someone started by hand (ADR 0370). */
export const HAND_RUN_EVENT = "run_requested";

/**
 * Whether an identity may run an automation now, with an input of its own
 * choosing (ADR 0370). The run is the automation's owner's, not the
 * caller's: a member's own automation uses their connections, so only that
 * member starts it by hand; the project's takes managing project
 * automations (`automations:write`). Reaching the workflow is checked
 * separately, and Work's own dispatch of schedules and events asks nothing
 * here.
 */
export function mayRunAutomationNow(input: {
  identity: Identity;
  projectId: string;
  owner: WorkflowEnablementOwner;
}): boolean {
  return input.owner.type === "member"
    ? input.owner.externalUserId === input.identity.externalUserId
    : hasProjectPermission(
        input.identity,
        input.projectId,
        "automations:write",
      );
}

function ownerFromRow(
  row: Selectable<DB["workflow_enablements"]>,
): WorkflowEnablementOwner {
  return row.owner_kind === "member"
    ? { type: "member", externalUserId: row.owner_external_user_id! }
    : { type: "project" };
}

function mapResolvedConnection(
  connection: ResolvedConnectionBinding,
): WorkflowEnablementConnection {
  return { ...connection, capabilities: [...connection.capabilities] };
}

/** Stored document declarations (ADR 0335), as written by this service. */
function documentArray(value: Json): WorkflowDocumentDeclaration[] {
  return (Array.isArray(value) ? value : []).flatMap((item) =>
    item &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    typeof item.path === "string" &&
    (item.access === "read" || item.access === "write")
      ? [{ path: item.path, access: item.access }]
      : [],
  );
}

/** The declared documents no consented one covers (ADR 0335). */
function documentsBeyond(input: {
  declared: readonly WorkflowDocumentDeclaration[];
  consented: readonly WorkflowDocumentDeclaration[];
}): WorkflowDocumentDeclaration[] {
  return input.declared.filter(
    (document) =>
      !input.consented.some((consented) =>
        workflowDocumentCovers(consented, document),
      ),
  );
}

/** `store/polling/ (write)`: a declared path as consent shows it. */
function describeDocument(document: WorkflowDocumentDeclaration): string {
  return `${document.path} (${document.access})`;
}

function stringArray(value: Json): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

/** JSON with object keys sorted, so equal values compare equal. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}
