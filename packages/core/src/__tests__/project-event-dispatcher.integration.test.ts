import crypto from "node:crypto";
import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  EnvironmentNotFoundError,
  type ExecutionEnvironmentsService,
} from "../services/execution-environments-service.js";
import { ProjectEventDispatcher } from "../services/project-event-dispatcher.js";
import { ProjectEventsService } from "../services/project-events-service.js";
import type { TriggersService } from "../services/triggers-service.js";
import { WorkflowEnablementsService } from "../services/workflow-enablements-service.js";

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_event_dispatcher";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const tenantId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const artifactId = crypto.randomUUID();
const commitSha = "a".repeat(40);
const owner = { tenantId, externalUserId: "owner" };
const KIND = "issue.changed";

const admit = vi.fn(async () => ({ environmentName: "review" }));
const dispatchAtCommit = vi.fn(async (_args: { enablementIds?: string[] }) => ({
  kind: KIND,
  mode: "async" as const,
  commitSha,
  runs: [
    {
      workflowName: "watchIssue",
      runId: crypto.randomUUID(),
      status: "started" as const,
    },
  ],
}));
const events = new ProjectEventsService(db);
const enablements = new WorkflowEnablementsService(db, {
  executionEnvironments: { admit } as unknown as ExecutionEnvironmentsService,
  resolveTarget: async () => {
    throw new Error("No test here previews an enablement");
  },
  ensureTriggerDefinitions: async () => undefined,
  assertWorkflowAccess: async () => undefined,
  events,
  notifications: { publish: async () => undefined },
  automationManagers: async () => [],
});
const dispatcher = new ProjectEventDispatcher(
  db,
  { dispatchAtCommit } as unknown as TriggersService,
  enablements,
);

/** A member's automation bound to the event kind, in the given state. */
async function automation(input: {
  workflowName: string;
  status: "active" | "suspended" | "disabled";
}) {
  const definition = await db
    .insertInto("trigger_definitions")
    .values({
      project_id: projectId,
      commit_sha: commitSha,
      workflow_name: input.workflowName,
      trigger_kind: KIND,
      config: {},
      can_suspend: false,
      input_parameters: [],
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const enablement = await db
    .insertInto("workflow_enablements")
    .values({
      tenant_id: tenantId,
      project_id: projectId,
      workflow_name: input.workflowName,
      deployment_artifact_id: artifactId,
      commit_sha: commitSha,
      environment_name: "review",
      owner_kind: "member",
      owner_external_user_id: owner.externalUserId,
      owner_identity: owner,
      consent_digest: "d".repeat(64),
      created_by_external_user_id: owner.externalUserId,
      status: input.status,
      suspension_reason:
        input.status === "suspended" ? "environment_not_found" : null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const activation = await db
    .insertInto("workflow_enablement_triggers")
    .values({
      enablement_id: enablement.id,
      trigger_definition_id: definition.id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { enablementId: enablement.id, activationId: activation.id };
}

const emit = async () =>
  (
    await events.append({
      projectId,
      source: "tracker",
      kind: KIND,
      externalId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      payload: { issue: 1 },
    })
  ).event.id;

const delivery = (input: { activationId: string; eventId: string }) =>
  db
    .selectFrom("project_event_deliveries")
    .select(["status", "attempt_count", "error"])
    .where("activation_id", "=", input.activationId)
    .where("event_id", "=", input.eventId)
    .executeTakeFirst();

const enablement = (enablementId: string) =>
  db
    .selectFrom("workflow_enablements")
    .select(["status", "suspension_reason"])
    .where("id", "=", enablementId)
    .executeTakeFirstOrThrow();

const recorded = async (enablementId: string) =>
  (
    await db
      .selectFrom("workflow_enablement_events")
      .select("event_type")
      .where("enablement_id", "=", enablementId)
      .orderBy("id")
      .execute()
  ).map((event) => event.event_type);

/** Stop a test's automations, so the next one's events reach only its own. */
const stop = (...ids: string[]) =>
  db
    .updateTable("workflow_enablements")
    .set({ status: "disabled", suspension_reason: null })
    .where("id", "in", ids)
    .execute();

beforeAll(async () => {
  await migrateToLatest({ db, schema });
  await db.insertInto("tenants").values({ id: tenantId, name: "T" }).execute();
  await db
    .insertInto("projects")
    .values({ id: projectId, tenant_id: tenantId, name: "P" })
    .execute();
  await db
    .insertInto("trigger_definition_scans")
    .values({ project_id: projectId, commit_sha: commitSha })
    .execute();
  await db
    .insertInto("deployment_artifacts")
    .values({
      id: artifactId,
      project_id: projectId,
      commit_sha: commitSha,
      artifact_digest: "b".repeat(64),
      plugin_digest: "c".repeat(64),
      transform_version: "test",
      runtime_version: "test",
    })
    .execute();
}, 30_000);

afterAll(async () => {
  await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
  await db.destroy();
});

beforeEach(() => {
  admit.mockReset();
  admit.mockImplementation(async () => ({ environmentName: "review" }));
  dispatchAtCommit.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

describe("project events and a suspended enablement (ADR 0368)", () => {
  it("delivers an event to a suspended enablement whose check passes, and resumes it", async () => {
    const watcher = await automation({
      workflowName: "watchIssue",
      status: "suspended",
    });
    const eventId = await emit();
    expect(await dispatcher.dispatch()).toBe(1);
    expect(dispatchAtCommit).toHaveBeenCalledTimes(1);
    expect(dispatchAtCommit.mock.calls[0]?.[0]).toMatchObject({
      enablementIds: [watcher.enablementId],
      activationIds: [watcher.activationId],
    });
    expect(await delivery({ ...watcher, eventId })).toMatchObject({
      status: "completed",
      attempt_count: 1,
      error: null,
    });
    expect(await enablement(watcher.enablementId)).toEqual({
      status: "active",
      suspension_reason: null,
    });
    expect(await recorded(watcher.enablementId)).toEqual(["resumed"]);
    await stop(watcher.enablementId);
  });

  it("records the denial on the delivery of one still denied, and gives up after the attempts any failed delivery gets", async () => {
    const watcher = await automation({
      workflowName: "watchDenied",
      status: "suspended",
    });
    admit.mockRejectedValue(new EnvironmentNotFoundError("review"));
    const eventId = await emit();
    expect(await dispatcher.dispatch()).toBe(0);
    expect(dispatchAtCommit).not.toHaveBeenCalled();
    expect(await delivery({ ...watcher, eventId })).toEqual({
      status: "pending",
      attempt_count: 1,
      error: "Workflow enablement is unavailable: environment_not_found",
    });
    // It is tried again only when its backoff says so, not at once.
    expect(await dispatcher.dispatch()).toBe(0);
    expect(admit).toHaveBeenCalledTimes(1);
    // The same answer again suspends nothing anew and records nothing.
    expect(await recorded(watcher.enablementId)).toEqual([]);
    expect(await enablement(watcher.enablementId)).toEqual({
      status: "suspended",
      suspension_reason: "environment_not_found",
    });
    // Its last attempt, as for any delivery that kept failing.
    await db
      .updateTable("project_event_deliveries")
      .set({ attempt_count: 9, next_attempt_at: sql<Date>`now()` })
      .where("activation_id", "=", watcher.activationId)
      .where("event_id", "=", eventId)
      .execute();
    expect(await dispatcher.dispatch()).toBe(0);
    expect(await delivery({ ...watcher, eventId })).toMatchObject({
      status: "failed",
      attempt_count: 10,
    });
    await stop(watcher.enablementId);
  });

  it("gives an event no delivery to an enablement a person disabled", async () => {
    const off = await automation({
      workflowName: "watchOff",
      status: "disabled",
    });
    const eventId = await emit();
    expect(await dispatcher.dispatch()).toBe(0);
    expect(await delivery({ ...off, eventId })).toBeUndefined();
    expect(admit).not.toHaveBeenCalled();
    expect(await enablement(off.enablementId)).toEqual({
      status: "disabled",
      suspension_reason: null,
    });
  });
});
