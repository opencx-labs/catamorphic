import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  EVERY_ARTIFACT,
  type Identity,
  identityCovers,
  PROJECT_PRINCIPAL_ID,
} from "../identity.js";
import { AccessDeniedError } from "../services/artifact-scope.js";
import type { ConnectionAdmissionService } from "../services/connection-admission.js";
import {
  AuthenticationRequiredError,
  ConnectionPermissionDeniedError,
  ConnectionUnavailableError,
} from "../services/connections-service.js";
import {
  EnvironmentAccessDeniedError,
  EnvironmentBindingUnavailableError,
  EnvironmentIncompatibleError,
  EnvironmentNotFoundError,
  EnvironmentPolicyInvalidError,
  type ExecutionEnvironmentsService,
  NoCompatibleEnvironmentError,
} from "../services/execution-environments-service.js";
import {
  PROJECT_EVENT_SOURCE,
  ProjectEventsService,
} from "../services/project-events-service.js";
import { UserNotificationsService } from "../services/user-notifications-service.js";
import { EnvironmentCapacityError } from "../services/worker-capacity.js";
import type { WorkflowEnablementSuspensionReason } from "../services/workflow-enablement-types.js";
import {
  AUTOMATION_RESUMED_EVENT,
  AUTOMATION_SUSPENDED_EVENT,
  REVALIDATION_ACTOR,
  WorkflowEnablementConflictError,
  WorkflowEnablementConsentRequiredError,
  WorkflowEnablementSuspendedError,
  WorkflowEnablementsService,
} from "../services/workflow-enablements-service.js";
import { projectAdmin } from "./project-admin.js";

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_workflow_enablements";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const tenantId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const memberA: Identity = {
  tenantId,
  externalUserId: "member-a",
  scope: [{ kind: "workflow", projectId, name: "watchInbox" }],
  executionScope: [{ projectId, name: "default" }],
};
const memberB: Identity = {
  ...memberA,
  externalUserId: "member-b",
};
let artifact = {
  id: crypto.randomUUID(),
  projectId,
  commitSha: "a".repeat(40),
  artifactDigest: "artifact-a",
  pluginDigest: "plugins",
  runtimeVersion: "test",
  transformVersion: "test",
  status: "ready" as const,
  createdAt: new Date().toISOString(),
  readyAt: new Date().toISOString(),
  lastUsedAt: new Date().toISOString(),
};
let service: WorkflowEnablementsService;
const admit = vi.fn(async () => ({ environmentName: "default" }));
let resolvedMemberA: Identity | null = memberA;
/** What the workflow under test declares in `permissions`. */
let declared: string[] = [];
const assertWorkflowAccess = vi.fn(
  async ({
    identity,
    workflowName,
  }: {
    identity: Identity;
    workflowName: string;
  }) => {
    if (
      !identityCovers(identity, {
        kind: "workflow",
        projectId,
        name: workflowName,
      })
    ) {
      throw new AccessDeniedError();
    }
  },
);
/** What a suspension and its end tell people, and whom. */
const publish = vi.fn(async (_notice: { kind: string }) => undefined);
const automationManagers = vi.fn(async () => ["manager-a", "manager-b"]);
const surfacing = {
  events: new ProjectEventsService(db),
  notifications: { publish },
  automationManagers,
};

beforeAll(async () => {
  await migrateToLatest({ db, schema });
  await db.insertInto("tenants").values({ id: tenantId, name: "T" }).execute();
  await db
    .insertInto("projects")
    .values({ id: projectId, tenant_id: tenantId, name: "P" })
    .execute();
  await insertArtifact(artifact);
  service = new WorkflowEnablementsService(db, {
    executionEnvironments: { admit } as unknown as ExecutionEnvironmentsService,
    resolveTarget: vi.fn(async () => ({
      artifact,
      requirements: [],
      permissions: declared,
      documents: [],
    })),
    ensureTriggerDefinitions: vi.fn(async () => undefined),
    assertWorkflowAccess,
    resolveMemberIdentity: vi.fn(async ({ externalUserId }) =>
      externalUserId === "member-a" ? resolvedMemberA : memberB,
    ),
    ...surfacing,
  });
});

afterAll(async () => {
  await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
  await db.destroy();
});

async function insertArtifact(value: typeof artifact) {
  await db
    .insertInto("deployment_artifacts")
    .values({
      id: value.id,
      project_id: projectId,
      commit_sha: value.commitSha,
      artifact_digest: value.artifactDigest,
      plugin_digest: value.pluginDigest,
      runtime_version: value.runtimeVersion,
      transform_version: value.transformVersion,
    })
    .execute();
}

describe("WorkflowEnablementsService", () => {
  it("requires the exact preview consent and isolates member ownership", async () => {
    const preview = await service.preview({
      identity: memberA,
      projectId,
      workflowName: "watchInbox",
      remoteBranch: "release",
    });
    await expect(
      service.create({
        identity: memberA,
        projectId,
        workflowName: "watchInbox",
        remoteBranch: "release",
        consentDigest: "0".repeat(64),
      }),
    ).rejects.toBeInstanceOf(WorkflowEnablementConsentRequiredError);

    await expect(
      service.create({
        identity: memberA,
        projectId,
        workflowName: "watchInbox",
        remoteBranch: "release",
        consentDigest: preview.consentDigest,
        onCreate: async ({ transaction, enablement }) => {
          expect(
            await transaction
              .selectFrom("workflow_enablement_events")
              .select("event_type")
              .where("enablement_id", "=", enablement.id)
              .execute(),
          ).toEqual([{ event_type: "created" }]);
          throw new Error("Owner was archived during preparation");
        },
      }),
    ).rejects.toThrow("Owner was archived during preparation");
    expect(await service.list({ identity: memberA, projectId })).toEqual([]);
    expect(
      await db
        .selectFrom("workflow_enablement_events")
        .select("enablement_id")
        .execute(),
    ).toEqual([]);

    const created = await service.create({
      identity: memberA,
      projectId,
      workflowName: "watchInbox",
      remoteBranch: "release",
      consentDigest: preview.consentDigest,
    });
    expect(created.owner).toEqual({
      type: "member",
      externalUserId: "member-a",
    });
    await expect(
      service.create({
        identity: memberA,
        projectId,
        workflowName: "watchInbox",
        remoteBranch: "release",
        consentDigest: preview.consentDigest,
      }),
    ).rejects.toBeInstanceOf(WorkflowEnablementConflictError);
    await expect(
      service.get({ identity: memberB, enablementId: created.id }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      service.preview({
        identity: memberB,
        projectId,
        workflowName: "watchInbox",
        owner: { type: "member", externalUserId: "member-a" },
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("preserves administrative access to published member automations", async () => {
    const preview = await service.preview({
      identity: memberB,
      projectId,
      workflowName: "watchInbox",
    });
    const created = await service.create({
      identity: memberB,
      projectId,
      workflowName: "watchInbox",
      consentDigest: preview.consentDigest,
    });
    const admin: Identity = {
      tenantId,
      externalUserId: "foreign-admin",
      ...projectAdmin(projectId),
    };
    expect(
      await service.get({ identity: admin, enablementId: created.id }),
    ).toMatchObject({ id: created.id });
    expect(
      await service.list({ identity: admin, projectId, includeAll: true }),
    ).toContainEqual(expect.objectContaining({ id: created.id }));
    expect(
      await service.disable({ identity: admin, enablementId: created.id }),
    ).toMatchObject({ status: "disabled" });
  });

  it("keeps the pinned revision until a freshly consented update", async () => {
    const [created] = await service.list({ identity: memberA, projectId });
    expect(created?.commitSha).toBe("a".repeat(40));

    artifact = {
      ...artifact,
      id: crypto.randomUUID(),
      commitSha: "b".repeat(40),
      artifactDigest: "artifact-b",
    };
    await insertArtifact(artifact);
    await service.markUpdateAvailable({
      projectId,
      commitSha: artifact.commitSha,
    });
    const stillPinned = await service.get({
      identity: memberA,
      enablementId: created!.id,
    });
    expect(stillPinned).toMatchObject({
      commitSha: "a".repeat(40),
      updateAvailable: true,
    });

    const preview = await service.preview({
      identity: memberA,
      projectId,
      workflowName: "watchInbox",
      remoteBranch: "release",
    });
    const updated = await service.updateDeployment({
      identity: memberA,
      enablementId: created!.id,
      consentDigest: preview.consentDigest,
    });
    expect(updated).toMatchObject({
      commitSha: "b".repeat(40),
      remoteBranch: "release",
      updateAvailable: false,
      revision: 2,
    });
  });

  it("suspends after workflow access is removed and reenables after it returns", async () => {
    const [created] = await service.list({ identity: memberA, projectId });
    resolvedMemberA = { ...memberA, scope: [] };
    await expect(
      service.revalidate({
        identity: memberA,
        enablementId: created!.id,
      }),
    ).rejects.toBeInstanceOf(WorkflowEnablementSuspendedError);
    expect(
      await service.get({ identity: memberA, enablementId: created!.id }),
    ).toMatchObject({
      status: "suspended",
      suspensionReason: "workflow_denied",
    });

    resolvedMemberA = memberA;
    expect(
      await service.reenable({
        identity: memberA,
        enablementId: created!.id,
      }),
    ).toMatchObject({ status: "active", suspensionReason: null });
  });

  it("names a broken Environment policy as the reason, not lost access", async () => {
    const [created] = await service.list({ identity: memberA, projectId });
    admit.mockRejectedValueOnce(
      new EnvironmentPolicyInvalidError(
        "defaultEnvironment must name a valid declared Environment",
      ),
    );
    await expect(
      service.revalidate({ identity: memberA, enablementId: created!.id }),
    ).rejects.toBeInstanceOf(WorkflowEnablementSuspendedError);
    expect(
      await service.get({ identity: memberA, enablementId: created!.id }),
    ).toMatchObject({
      status: "suspended",
      suspensionReason: "environment_policy_invalid",
    });
    expect(
      await service.reenable({ identity: memberA, enablementId: created!.id }),
    ).toMatchObject({ status: "active", suspensionReason: null });
  });

  it("a full or offline machine is not lost access: the enablement stays active", async () => {
    const [created] = await service.list({ identity: memberA, projectId });
    for (const error of [
      new EnvironmentCapacityError("worker"),
      new EnvironmentBindingUnavailableError("default"),
    ]) {
      admit.mockRejectedValueOnce(error);
      await expect(
        service.revalidate({ identity: memberA, enablementId: created!.id }),
      ).resolves.toMatchObject({ enablement: { status: "active" } });
      expect(
        await service.get({ identity: memberA, enablementId: created!.id }),
      ).toMatchObject({ status: "active", suspensionReason: null });
    }
  });

  it("project automations: admins enable them, members see them, runs are the project's", async () => {
    const builder: Identity = {
      tenantId,
      externalUserId: "builder",
      ...projectAdmin(projectId),
      executionScope: [{ projectId, name: "default" }],
    };
    const forProject = { type: "project" as const };
    expect(
      service.mayManageProjectAutomations({ identity: memberA, projectId }),
    ).toBe(false);
    expect(
      service.mayManageProjectAutomations({ identity: builder, projectId }),
    ).toBe(true);
    await expect(
      service.preview({
        identity: memberA,
        projectId,
        workflowName: "watchInbox",
        owner: forProject,
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);

    const preview = await service.preview({
      identity: builder,
      projectId,
      workflowName: "watchInbox",
      owner: forProject,
    });
    const created = await service.create({
      identity: builder,
      projectId,
      workflowName: "watchInbox",
      owner: forProject,
      consentDigest: preview.consentDigest,
    });
    expect(created.owner).toEqual(forProject);

    // Everyone sees the project's automation; only its managers change it.
    for (const member of [memberA, memberB]) {
      expect(
        (await service.list({ identity: member, projectId })).map(
          (item) => item.id,
        ),
      ).toContain(created.id);
    }
    await expect(
      service.disable({ identity: memberA, enablementId: created.id }),
    ).rejects.toBeInstanceOf(AccessDeniedError);

    // It runs as the project, never as the admin who switched it on.
    const revalidated = await service.revalidate({
      identity: builder,
      enablementId: created.id,
    });
    expect(revalidated.ownerIdentity).toEqual({
      tenantId,
      externalUserId: PROJECT_PRINCIPAL_ID,
      scope: [
        { kind: "workflow", projectId, name: "watchInbox" },
        { kind: "agent", projectId, name: EVERY_ARTIFACT },
      ],
      executionScope: [{ projectId, name: "default" }],
      projectPermissions: [],
      connectionScope: [],
    });
    expect(
      await service.disable({ identity: builder, enablementId: created.id }),
    ).toMatchObject({ status: "disabled" });
  });

  it("declared permissions: only a holder turns it on, and a member's runs keep them only while held", async () => {
    declared = ["sessions:write"];
    try {
      const holder: Identity = {
        ...memberA,
        externalUserId: "holder",
        projectPermissions: [{ projectId, permission: "sessions:*" }],
      };
      await expect(
        service.preview({
          identity: memberA,
          projectId,
          workflowName: "watchInbox",
        }),
      ).rejects.toThrow("permissions you do not have: sessions:write");

      const preview = await service.preview({
        identity: holder,
        projectId,
        workflowName: "watchInbox",
      });
      expect(preview.permissions).toEqual(["sessions:write"]);
      const created = await service.create({
        identity: holder,
        projectId,
        workflowName: "watchInbox",
        consentDigest: preview.consentDigest,
      });
      expect(created.permissions).toEqual(["sessions:write"]);

      // Still held: the run is admitted.
      let current: Identity = holder;
      const resolving = new WorkflowEnablementsService(db, {
        executionEnvironments: {
          admit: vi.fn(async () => ({ environmentName: "default" })),
        } as unknown as ExecutionEnvironmentsService,
        resolveTarget: vi.fn(async () => ({
          artifact,
          requirements: [],
          permissions: declared,
          documents: [],
        })),
        ensureTriggerDefinitions: vi.fn(async () => undefined),
        assertWorkflowAccess: vi.fn(async () => undefined),
        resolveMemberIdentity: vi.fn(async () => current),
        ...surfacing,
      });
      await expect(
        resolving.revalidate({ identity: holder, enablementId: created.id }),
      ).resolves.toMatchObject({ ownerIdentity: holder });

      // The member's role lost it: the automation suspends.
      current = { ...holder, projectPermissions: [] };
      await expect(
        resolving.revalidate({ identity: holder, enablementId: created.id }),
      ).rejects.toBeInstanceOf(WorkflowEnablementSuspendedError);
      expect(
        await resolving.get({ identity: holder, enablementId: created.id }),
      ).toMatchObject({
        status: "suspended",
        suspensionReason: "permission_revoked",
      });

      // A project automation keeps what was consented, not tied to the enabler.
      const admin: Identity = {
        tenantId,
        externalUserId: "admin",
        ...projectAdmin(projectId),
        executionScope: [{ projectId, name: "default" }],
      };
      const projectPreview = await service.preview({
        identity: admin,
        projectId,
        workflowName: "triageRequests",
        owner: { type: "project" },
        environment: "default",
      });
      const project = await service.create({
        identity: admin,
        projectId,
        workflowName: "triageRequests",
        owner: { type: "project" },
        environment: "default",
        consentDigest: projectPreview.consentDigest,
      });
      const run = await service.revalidate({
        identity: admin,
        enablementId: project.id,
      });
      expect(run.ownerIdentity.projectPermissions).toEqual([
        { projectId, permission: "sessions:write" },
      ]);
    } finally {
      declared = [];
    }
  });
});

describe("suspension is a typed answer, checked again (ADR 0368)", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    admit.mockReset();
    admit.mockImplementation(async () => ({ environmentName: "default" }));
    publish.mockClear();
    automationManagers.mockClear();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A member's own automation of a workflow no other test enables. */
  async function enable(workflowName: string) {
    const identity: Identity = {
      tenantId,
      externalUserId: `owner-of-${workflowName}`,
    };
    const preview = await service.preview({
      identity,
      projectId,
      workflowName,
    });
    const created = await service.create({
      identity,
      projectId,
      workflowName,
      consentDigest: preview.consentDigest,
    });
    return { identity, enablementId: created.id, workflowName };
  }

  const recorded = (enablementId: string) =>
    db
      .selectFrom("workflow_enablement_events")
      .select([
        "event_type as type",
        "reason",
        "actor_external_user_id as actor",
        "metadata",
      ])
      .where("enablement_id", "=", enablementId)
      .orderBy("id")
      .execute();

  const projectEvents = async (enablementId: string) =>
    (
      await db
        .selectFrom("project_events")
        .select(["source", "kind", "payload"])
        .where("project_id", "=", projectId)
        .where("source", "=", PROJECT_EVENT_SOURCE)
        .orderBy("sequence")
        .execute()
    ).filter((event) => JSON.stringify(event.payload).includes(enablementId));

  const state = async (input: { identity: Identity; enablementId: string }) => {
    const { status, suspensionReason } = await service.get(input);
    return { status, suspensionReason };
  };

  it("a failure that is no typed answer fails that firing and leaves the enablement active", async () => {
    const automation = await enable("pollInbox");
    // What a replica answers while its origin cache refills, an Environment
    // answer that folds in machines that are only full or offline, and a
    // database that did not answer the workflow check.
    const cold = new Error(`Object not found: ${"c".repeat(40)}`);
    const noRoom = new NoCompatibleEnvironmentError({
      default: ["No machine for it is online and open to this work"],
    });
    const database = new Error("terminating connection");
    admit.mockRejectedValueOnce(cold);
    await expect(service.revalidate(automation)).rejects.toBe(cold);
    admit.mockRejectedValueOnce(noRoom);
    await expect(service.revalidate(automation)).rejects.toBe(noRoom);
    assertWorkflowAccess.mockRejectedValueOnce(database);
    await expect(service.revalidate(automation)).rejects.toBe(database);

    expect(await state(automation)).toEqual({
      status: "active",
      suspensionReason: null,
    });
    expect(await recorded(automation.enablementId)).toMatchObject([
      { type: "created" },
    ]);
    expect(await projectEvents(automation.enablementId)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    // The next firing checks again and runs.
    await expect(service.revalidate(automation)).resolves.toMatchObject({
      enablement: { status: "active" },
    });
  });

  it.each([
    [
      "environment_denied",
      new EnvironmentAccessDeniedError("default"),
    ] as const,
    ["environment_not_found", new EnvironmentNotFoundError("default")] as const,
    [
      "environment_incompatible",
      new EnvironmentIncompatibleError("default", [
        "No machine open to this work has 64 GB of memory",
      ]),
    ] as const,
    [
      "environment_policy_invalid",
      new EnvironmentPolicyInvalidError("Project manifest is not valid JSON"),
    ] as const,
  ])(
    "suspends for %s, says so, and resumes when the check passes",
    async (reason, denial) => {
      const automation = await enable(`denied-${reason}`);
      admit.mockRejectedValueOnce(denial);
      const refused = await service
        .revalidate(automation)
        .catch((error) => error);
      expect(refused).toBeInstanceOf(WorkflowEnablementSuspendedError);
      expect(refused).toMatchObject({ reason });
      expect(await state(automation)).toEqual({
        status: "suspended",
        suspensionReason: reason,
      });

      // The server's log names the project, the workflow and the reason.
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain(projectId);
      expect(line).toContain(automation.workflowName);
      expect(line).toContain(reason);
      expect(line).toContain(denial.message);
      // Recorded as Work's, with the cause in the words it was given.
      expect(await recorded(automation.enablementId)).toMatchObject([
        { type: "created" },
        {
          type: "suspended",
          reason,
          actor: REVALIDATION_ACTOR,
          metadata: { detail: denial.message },
        },
      ]);
      // A member's own automation is theirs: the project hears nothing.
      expect(await projectEvents(automation.enablementId)).toEqual([]);
      // Its member is told, in the words of the cause.
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]?.[0]).toMatchObject({
        identity: {
          tenantId,
          externalUserId: automation.identity.externalUserId,
        },
        kind: "automation_suspended",
        title: `${automation.workflowName} is paused`,
        body: expect.stringContaining(denial.message),
        projectId,
      });

      // The same answer again writes and says nothing more.
      admit.mockRejectedValueOnce(denial);
      await expect(service.revalidate(automation)).rejects.toMatchObject({
        reason,
      });
      expect(await recorded(automation.enablementId)).toHaveLength(2);
      expect(await projectEvents(automation.enablementId)).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(1);

      // The next check passes: it is active again, and that is recorded.
      await expect(service.revalidate(automation)).resolves.toMatchObject({
        enablement: { status: "active", suspensionReason: null },
      });
      expect(await state(automation)).toEqual({
        status: "active",
        suspensionReason: null,
      });
      expect((await recorded(automation.enablementId)).at(-1)).toMatchObject({
        type: "resumed",
        reason,
        actor: REVALIDATION_ACTOR,
      });
      expect(await projectEvents(automation.enablementId)).toEqual([]);
      expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
        kind: "automation_resumed",
      });
    },
  );

  it("records a new reason when the answer changes while suspended", async () => {
    const automation = await enable("changingAnswer");
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("default"));
    await expect(service.revalidate(automation)).rejects.toMatchObject({
      reason: "environment_not_found",
    });
    admit.mockRejectedValueOnce(new EnvironmentAccessDeniedError("default"));
    await expect(service.revalidate(automation)).rejects.toMatchObject({
      reason: "environment_denied",
    });
    expect(await state(automation)).toEqual({
      status: "suspended",
      suspensionReason: "environment_denied",
    });
    expect(
      (await recorded(automation.enablementId)).map((event) => event.reason),
    ).toEqual([null, "environment_not_found", "environment_denied"]);
    expect(warn).toHaveBeenCalledTimes(2);
    await service.revalidate(automation);
  });

  it("types the workflow and connection checks the same way", async () => {
    const automation = await enable("usesAConnection");
    const connection = await db
      .insertInto("connections")
      .values({
        tenant_id: tenantId,
        label: "Inbox",
        principal_kind: "member",
        owner_external_user_id: automation.identity.externalUserId,
        provider_kind: "mail",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("workflow_enablement_connections")
      .values({
        enablement_id: automation.enablementId,
        alias: "inbox",
        connection_id: connection.id,
        provider_kind: "mail",
        principal_kind: "member",
        capabilities: JSON.stringify(["mail:read"]),
      })
      .execute();
    const admitSnapshot = vi.fn(async () => [
      {
        connectionId: connection.id,
        alias: "inbox",
        providerKind: "mail",
        principalKind: "member" as const,
        capabilities: ["mail:read"],
      },
    ]);
    const connected = new WorkflowEnablementsService(db, {
      executionEnvironments: {
        admit,
      } as unknown as ExecutionEnvironmentsService,
      connectionAdmission: {
        admitSnapshot,
      } as unknown as ConnectionAdmissionService,
      resolveTarget: vi.fn(async () => ({
        artifact,
        requirements: [],
        permissions: [],
        documents: [],
      })),
      ensureTriggerDefinitions: vi.fn(async () => undefined),
      assertWorkflowAccess,
      ...surfacing,
    });

    // A store that did not answer is no answer about the connection.
    const store = new Error("The store did not answer");
    admitSnapshot.mockRejectedValueOnce(store);
    await expect(connected.revalidate(automation)).rejects.toBe(store);
    expect(await state(automation)).toMatchObject({ status: "active" });

    for (const [denial, reason] of [
      [new ConnectionPermissionDeniedError(), "connection_permission_denied"],
      [new ConnectionUnavailableError("inbox"), "connection_unavailable"],
      [
        new AuthenticationRequiredError("default", []),
        "connection_unavailable",
      ],
    ] as const) {
      admitSnapshot.mockRejectedValueOnce(denial);
      await expect(connected.revalidate(automation)).rejects.toMatchObject({
        reason,
      });
      expect(await state(automation)).toEqual({
        status: "suspended",
        suspensionReason: reason,
      });
    }
    // The connection allows less than was consented to.
    admitSnapshot.mockResolvedValueOnce([
      {
        connectionId: connection.id,
        alias: "inbox",
        providerKind: "mail",
        principalKind: "member" as const,
        capabilities: [],
      },
    ]);
    await expect(connected.revalidate(automation)).rejects.toMatchObject({
      reason: "connection_capability_changed",
    });
    // The workflow check: only "not allowed" suspends.
    assertWorkflowAccess.mockRejectedValueOnce(new AccessDeniedError());
    await expect(connected.revalidate(automation)).rejects.toMatchObject({
      reason: "workflow_denied",
    });
    await expect(connected.revalidate(automation)).resolves.toMatchObject({
      enablement: { status: "active" },
    });
  });

  it("never checks or resumes an enablement a person disabled", async () => {
    const automation = await enable("turnedOff");
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("default"));
    await expect(service.revalidate(automation)).rejects.toMatchObject({
      reason: "environment_not_found",
    });
    // A person turns it off while it is suspended.
    await service.disable(automation);
    admit.mockClear();
    publish.mockClear();

    // Every check would pass now, and none runs.
    await expect(service.revalidate(automation)).rejects.toMatchObject({
      reason: "disabled",
    });
    expect(admit).not.toHaveBeenCalled();
    // Nor does a publish's check of the project's suspended enablements
    // reach it.
    await service.recheckSuspended({ tenantId, projectId });
    expect(await state(automation)).toEqual({
      status: "disabled",
      suspensionReason: null,
    });
    expect(
      (await recorded(automation.enablementId)).map((event) => event.type),
    ).toEqual(["created", "suspended", "disabled"]);
    expect(publish).not.toHaveBeenCalled();
    await expect(service.reenable(automation)).rejects.toMatchObject({
      reason: "disabled",
    });
  });

  it("a person's own turning on is recorded as theirs", async () => {
    const automation = await enable("turnedBackOn");
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("default"));
    await expect(service.revalidate(automation)).rejects.toMatchObject({
      reason: "environment_not_found",
    });
    // Still denied: it stays suspended and the person is told why.
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("default"));
    await expect(service.reenable(automation)).rejects.toMatchObject({
      reason: "environment_not_found",
    });
    expect(await service.reenable(automation)).toMatchObject({
      status: "active",
      suspensionReason: null,
    });
    expect((await recorded(automation.enablementId)).at(-1)).toMatchObject({
      type: "reenabled",
      actor: automation.identity.externalUserId,
    });
  });

  it("checks a project's suspended enablements again on request, as a publish does", async () => {
    // Whatever earlier cases left suspended is settled first.
    await service.recheckSuspended({ tenantId, projectId });
    const fixed = await enable("fixedByAPublish");
    const stillDenied = await enable("stillDenied");
    const unanswered = await enable("unanswered");
    for (const automation of [fixed, stillDenied, unanswered]) {
      admit.mockRejectedValueOnce(new EnvironmentNotFoundError("review"));
      await expect(service.revalidate(automation)).rejects.toMatchObject({
        reason: "environment_not_found",
      });
    }
    // In the order they were made: one passes, one is still denied, one
    // check cannot run.
    const failure = new Error("The store did not answer");
    admit
      .mockResolvedValueOnce({ environmentName: "default" })
      .mockRejectedValueOnce(new EnvironmentNotFoundError("review"))
      .mockRejectedValueOnce(failure);
    warn.mockClear();
    expect(await service.recheckSuspended({ tenantId, projectId })).toBe(1);
    expect(await state(fixed)).toMatchObject({ status: "active" });
    expect(await state(stillDenied)).toEqual({
      status: "suspended",
      suspensionReason: "environment_not_found",
    });
    expect(await state(unanswered)).toEqual({
      status: "suspended",
      suspensionReason: "environment_not_found",
    });
    // Only the check that could not run is logged; nothing was suspended.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toBe(failure);
  });

  it("tells the people who manage automations about the project's own", async () => {
    const admin: Identity = {
      tenantId,
      externalUserId: "admin",
      ...projectAdmin(projectId),
      executionScope: [{ projectId, name: "default" }],
    };
    const preview = await service.preview({
      identity: admin,
      projectId,
      workflowName: "projectPoller",
      owner: { type: "project" },
      environment: "default",
    });
    const created = await service.create({
      identity: admin,
      projectId,
      workflowName: "projectPoller",
      owner: { type: "project" },
      environment: "default",
      consentDigest: preview.consentDigest,
    });
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("default"));
    await expect(
      service.revalidate({ identity: admin, enablementId: created.id }),
    ).rejects.toMatchObject({ reason: "environment_not_found" });
    expect(
      publish.mock.calls.map(([notice]) => notice).map((notice) => notice.kind),
    ).toEqual(["automation_suspended", "automation_suspended"]);
    expect(automationManagers).toHaveBeenCalledWith({ tenantId, projectId });
    // The project's own automation is a project event a workflow can bind
    // and an operator can list.
    await service.revalidate({ identity: admin, enablementId: created.id });
    expect(await projectEvents(created.id)).toMatchObject([
      {
        source: PROJECT_EVENT_SOURCE,
        kind: AUTOMATION_SUSPENDED_EVENT,
        payload: {
          actor: { kind: "system", code: AUTOMATION_SUSPENDED_EVENT },
          causation: [created.id],
          detail: {
            enablementId: created.id,
            workflowName: "projectPoller",
            environment: "default",
            reason: "environment_not_found",
            message: "Environment 'default' is not declared by this project",
          },
        },
      },
      {
        kind: AUTOMATION_RESUMED_EVENT,
        payload: {
          causation: [created.id],
          detail: {
            enablementId: created.id,
            reason: "environment_not_found",
          },
        },
      },
    ]);
  });

  it("tells every transition, through the notifications that are really stored", async () => {
    const telling = new WorkflowEnablementsService(db, {
      executionEnvironments: {
        admit,
      } as unknown as ExecutionEnvironmentsService,
      resolveTarget: vi.fn(async () => ({
        artifact,
        requirements: [],
        permissions: [],
        documents: [],
      })),
      ensureTriggerDefinitions: vi.fn(async () => undefined),
      assertWorkflowAccess,
      ...surfacing,
      notifications: new UserNotificationsService(db),
    });
    const automation = await enable("toldEveryTime");
    const told = async () =>
      (
        await db
          .selectFrom("user_notification_events")
          .select("kind")
          .where("tenant_id", "=", tenantId)
          .where("external_user_id", "=", automation.identity.externalUserId)
          .orderBy("created_at")
          .orderBy("id")
          .execute()
      ).map((notice) => notice.kind);
    // Paused, running again, paused again: three notices, not one.
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("default"));
    await expect(telling.revalidate(automation)).rejects.toMatchObject({
      reason: "environment_not_found",
    });
    await telling.revalidate(automation);
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("default"));
    await expect(telling.revalidate(automation)).rejects.toMatchObject({
      reason: "environment_not_found",
    });
    expect(await told()).toEqual([
      "automation_suspended",
      "automation_resumed",
      "automation_suspended",
    ]);
    await telling.revalidate(automation);
  });

  it("a suspension is a state the check answers the same way: every reason is denied again at once", async () => {
    const connection = await db
      .insertInto("connections")
      .values({
        tenant_id: tenantId,
        label: "Shared",
        name: "shared-inbox",
        principal_kind: "tenant_service",
        provider_kind: "mail",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const binding = {
      connectionId: connection.id,
      alias: "inbox",
      providerKind: "mail",
      principalKind: "tenant_service" as const,
      capabilities: ["mail:read"],
    };
    /** What the world answers while a condition lasts. */
    const world: {
      member: Identity | null;
      workflow: Error | null;
      environment: Error | null;
      connection: Error | "narrowed" | null;
    } = { member: null, workflow: null, environment: null, connection: null };
    const checking = new WorkflowEnablementsService(db, {
      executionEnvironments: {
        admit: async () => {
          if (world.environment) throw world.environment;
          return { environmentName: "default" };
        },
      } as unknown as ExecutionEnvironmentsService,
      connectionAdmission: {
        admitSnapshot: async () => {
          if (world.connection instanceof Error) throw world.connection;
          return [
            world.connection === "narrowed"
              ? { ...binding, capabilities: [] }
              : binding,
          ];
        },
      } as unknown as ConnectionAdmissionService,
      resolveTarget: vi.fn(async () => ({
        artifact,
        requirements: [],
        permissions: declared,
        documents: [],
      })),
      ensureTriggerDefinitions: vi.fn(async () => undefined),
      assertWorkflowAccess: async () => {
        if (world.workflow) throw world.workflow;
      },
      resolveMemberIdentity: async () => world.member,
      ...surfacing,
    });
    /** A scoped member's automation, so their membership is resolved. */
    const holder: Identity = {
      tenantId,
      externalUserId: "invariant-holder",
      scope: [{ kind: "workflow", projectId, name: "*" }],
      executionScope: [{ projectId, name: "default" }],
      projectPermissions: [{ projectId, permission: "sessions:*" }],
    };
    // What makes a check answer each reason: its time is up, or the world
    // answers differently.
    const conditions = {
      expired: "expired",
      member_removed: { member: null },
      permission_revoked: { member: { ...holder, projectPermissions: [] } },
      workflow_denied: { workflow: new AccessDeniedError() },
      environment_denied: {
        environment: new EnvironmentAccessDeniedError("default"),
      },
      environment_not_found: {
        environment: new EnvironmentNotFoundError("default"),
      },
      environment_incompatible: {
        environment: new EnvironmentIncompatibleError("default", [
          "Workload 'workflow' is not declared",
        ]),
      },
      environment_policy_invalid: {
        environment: new EnvironmentPolicyInvalidError("not valid JSON"),
      },
      connection_unavailable: {
        connection: new AuthenticationRequiredError("default", []),
      },
      connection_permission_denied: {
        connection: new ConnectionPermissionDeniedError(),
      },
      connection_capability_changed: { connection: "narrowed" },
    } satisfies Record<
      WorkflowEnablementSuspensionReason,
      Partial<typeof world> | "expired"
    >;
    declared = ["sessions:write"];
    try {
      for (const [reason, condition] of Object.entries(conditions)) {
        world.member = holder;
        world.workflow = null;
        world.environment = null;
        world.connection = null;
        const preview = await checking.preview({
          identity: holder,
          projectId,
          workflowName: `invariant-${reason}`,
        });
        const created = await checking.create({
          identity: holder,
          projectId,
          workflowName: `invariant-${reason}`,
          consentDigest: preview.consentDigest,
        });
        await db
          .insertInto("workflow_enablement_connections")
          .values({
            enablement_id: created.id,
            alias: binding.alias,
            connection_id: binding.connectionId,
            provider_kind: binding.providerKind,
            principal_kind: binding.principalKind,
            capabilities: JSON.stringify(binding.capabilities),
          })
          .execute();
        const automation = { identity: holder, enablementId: created.id };
        await checking.revalidate(automation);

        if (condition === "expired")
          await db
            .updateTable("workflow_enablements")
            .set({ expires_at: new Date(Date.now() - 1_000) })
            .where("id", "=", created.id)
            .execute();
        else Object.assign(world, condition);
        // However it comes to be suspended: by its own check, or by the
        // check a changed connection asks for.
        if (reason.startsWith("connection_"))
          expect(
            await checking.recheckConnection({
              identity: holder,
              connectionId: connection.id,
            }),
          ).toBeGreaterThanOrEqual(1);
        else
          await expect(checking.revalidate(automation)).rejects.toMatchObject({
            reason,
          });
        expect(await state(automation)).toEqual({
          status: "suspended",
          suspensionReason: reason,
        });
        // Checked again at once, nothing having changed: the same denial,
        // no resume, nothing more recorded.
        for (let again = 0; again < 2; again += 1)
          await expect(checking.revalidate(automation)).rejects.toMatchObject({
            reason,
          });
        expect((await recorded(created.id)).map((event) => event.type)).toEqual(
          ["created", "suspended"],
        );
        await checking.disable(automation);
      }
    } finally {
      declared = [];
    }
  });

  it("suspends nothing for a connection that failed at use and is still usable", async () => {
    const automation = await enable("usesAHealthyConnection");
    const connection = await db
      .insertInto("connections")
      .values({
        tenant_id: tenantId,
        label: "Healthy",
        principal_kind: "member",
        owner_external_user_id: automation.identity.externalUserId,
        provider_kind: "mail",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("workflow_enablement_connections")
      .values({
        enablement_id: automation.enablementId,
        alias: "inbox",
        connection_id: connection.id,
        provider_kind: "mail",
        principal_kind: "member",
        capabilities: JSON.stringify(["mail:read"]),
      })
      .execute();
    const admitSnapshot = vi.fn(async () => [
      {
        connectionId: connection.id,
        alias: "inbox",
        providerKind: "mail",
        principalKind: "member" as const,
        capabilities: ["mail:read"],
      },
    ]);
    const connected = new WorkflowEnablementsService(db, {
      executionEnvironments: {
        admit,
      } as unknown as ExecutionEnvironmentsService,
      connectionAdmission: {
        admitSnapshot,
      } as unknown as ConnectionAdmissionService,
      resolveTarget: vi.fn(async () => ({
        artifact,
        requirements: [],
        permissions: [],
        documents: [],
      })),
      ensureTriggerDefinitions: vi.fn(async () => undefined),
      assertWorkflowAccess,
      ...surfacing,
    });
    // A call through it failed for a passing reason: the check still
    // passes, so nothing is suspended, and nothing resumes and fails again.
    expect(
      await connected.recheckConnection({
        identity: automation.identity,
        connectionId: connection.id,
      }),
    ).toBe(0);
    expect(await state(automation)).toMatchObject({ status: "active" });
    // A check that could not run suspends nothing and is not thrown at
    // whoever changed the connection.
    admitSnapshot.mockRejectedValueOnce(new Error("The store did not answer"));
    expect(
      await connected.recheckConnection({
        identity: automation.identity,
        connectionId: connection.id,
      }),
    ).toBe(0);
    expect(await state(automation)).toMatchObject({ status: "active" });
    expect(
      (await recorded(automation.enablementId)).map((event) => event.type),
    ).toEqual(["created"]);
  });

  it("never fails a member's sign-in on a check that could not run", async () => {
    const first = await enable("signInFirst");
    const second = await enable("signInSecond");
    // Both are one member's, suspended.
    const member = first.identity;
    await db
      .updateTable("workflow_enablements")
      .set({
        owner_external_user_id: member.externalUserId,
        status: "suspended",
        suspension_reason: "connection_unavailable",
      })
      .where("id", "in", [first.enablementId, second.enablementId])
      .execute();
    // The first one's check cannot run; the second one's passes.
    admit.mockRejectedValueOnce(new Error("The store did not answer"));
    expect(await service.reenableEligibleForMember({ identity: member })).toBe(
      1,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    const states = await db
      .selectFrom("workflow_enablements")
      .select("status")
      .where("id", "in", [first.enablementId, second.enablementId])
      .execute();
    expect(states.map((row) => row.status).sort()).toEqual([
      "active",
      "suspended",
    ]);
    await service.recheckSuspended({ tenantId, projectId });
  });
});
