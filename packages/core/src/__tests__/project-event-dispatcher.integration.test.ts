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
import type { ConnectionAdmissionService } from "../services/connection-admission.js";
import { AuthenticationRequiredError } from "../services/connections-service.js";
import {
  EnvironmentNotFoundError,
  type ExecutionEnvironmentsService,
} from "../services/execution-environments-service.js";
import { ProjectEventDispatcher } from "../services/project-event-dispatcher.js";
import {
  PROJECT_EVENT_SOURCE,
  ProjectEventsService,
} from "../services/project-events-service.js";
import type { TriggersService } from "../services/triggers-service.js";
import { WaitedEventsService } from "../services/waited-events.js";
import {
  AUTOMATION_SUSPENDED_EVENT,
  WorkflowEnablementsService,
} from "../services/workflow-enablements-service.js";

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
/** The events delivered, in order: each would start a run. */
const delivered: string[] = [];
/** What a run started by a delivery does first, when a test says. */
let onRun: (() => Promise<void>) | undefined;
const dispatchAtCommit = vi.fn(
  async (args: { payload: { id: string }; workflows?: string[] }) => {
    delivered.push(args.payload.id);
    await onRun?.();
    return {
      kind: KIND,
      mode: "async" as const,
      commitSha,
      runs: [
        {
          workflowName: args.workflows?.[0] ?? "watchIssue",
          runId: crypto.randomUUID(),
          status: "started" as const,
        },
      ],
    };
  },
);
/** Whether the connection the automations share can be used. */
let connectionUsable = true;
const sharedConnection = {
  connectionId: crypto.randomUUID(),
  alias: "tracker",
  providerKind: "tracker",
  principalKind: "tenant_service" as const,
  capabilities: ["issues:read"],
};
const events = new ProjectEventsService(db);
const enablements = new WorkflowEnablementsService(db, {
  executionEnvironments: { admit } as unknown as ExecutionEnvironmentsService,
  connectionAdmission: {
    admitSnapshot: async () => {
      if (!connectionUsable)
        throw new AuthenticationRequiredError("review", []);
      return [sharedConnection];
    },
  } as unknown as ConnectionAdmissionService,
  resolveTarget: async () => {
    throw new Error("No test here previews an enablement");
  },
  ensureTriggerDefinitions: async () => undefined,
  assertWorkflowAccess: async () => undefined,
  events,
  notifications: { publish: async () => undefined },
  automationManagers: async () => [],
});
/**
 * The runs the dispatcher cancelled, in order, and how many cancels fail
 * before one works. One that works ends the run.
 */
const cancels = Object.assign([] as Array<{ runId: string; reason: string }>, {
  failing: 0,
});
const dispatcher = new ProjectEventDispatcher({
  db,
  triggers: { dispatchAtCommit } as unknown as TriggersService,
  enablements,
  cancelRun: async ({ runId, reason }) => {
    cancels.push({ runId, reason });
    if (cancels.failing > 0) {
      cancels.failing -= 1;
      throw new Error("the run's row was locked");
    }
    await db
      .updateTable("workflow_runs")
      .set({
        status: "canceled",
        cancel_requested_at: new Date(),
        cancel_reason: reason,
        completed_at: new Date(),
      })
      .where("id", "=", runId)
      .execute();
  },
});

/** An automation bound to an event kind, in the given state. */
async function automation(input: {
  workflowName: string;
  status: "active" | "suspended" | "disabled";
  owner?: "member" | "project";
  kind?: string;
  connected?: boolean;
}) {
  const definition = await db
    .insertInto("trigger_definitions")
    .values({
      project_id: projectId,
      commit_sha: commitSha,
      workflow_name: input.workflowName,
      trigger_kind: input.kind ?? KIND,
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
      owner_kind: input.owner ?? "member",
      owner_external_user_id:
        input.owner === "project" ? null : owner.externalUserId,
      owner_identity: owner,
      consent_digest: "d".repeat(64),
      created_by_external_user_id: owner.externalUserId,
      status: input.status,
      suspension_reason:
        input.status === "suspended" ? "environment_not_found" : null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (input.connected)
    await db
      .insertInto("workflow_enablement_connections")
      .values({
        enablement_id: enablement.id,
        alias: sharedConnection.alias,
        connection_id: sharedConnection.connectionId,
        provider_kind: sharedConnection.providerKind,
        principal_kind: sharedConnection.principalKind,
        capabilities: JSON.stringify(sharedConnection.capabilities),
      })
      .execute();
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

/** An event arrives; `waited` when its emitter waits for its runs. */
const emit = async (input: { waited?: boolean } = {}) =>
  (
    await db
      .insertInto("project_events")
      .values({
        project_id: projectId,
        source: "tracker",
        kind: KIND,
        external_id: crypto.randomUUID(),
        occurred_at: new Date(),
        payload: { issue: 1 },
        waited: input.waited ?? false,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;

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
  await db
    .insertInto("connections")
    .values({
      id: sharedConnection.connectionId,
      tenant_id: tenantId,
      label: "Tracker",
      name: "tracker",
      principal_kind: "tenant_service",
      provider_kind: "tracker",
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
  delivered.length = 0;
  cancels.length = 0;
  cancels.failing = 0;
  onRun = undefined;
  connectionUsable = true;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

describe("project events and a suspended enablement (ADR 0368)", () => {
  it("holds what arrives during a suspension, checks once per arrival, and delivers it all in order on resume", async () => {
    const watcher = await automation({
      workflowName: "watchIssue",
      status: "suspended",
    });
    admit.mockRejectedValue(new EnvironmentNotFoundError("review"));
    const first = await emit();
    expect(await dispatcher.dispatch()).toBe(0);
    // No delivery is made and no attempt is spent: the event waits.
    expect(await delivery({ ...watcher, eventId: first })).toBeUndefined();
    expect(admit).toHaveBeenCalledTimes(1);
    // Nothing new arrived: later passes do not check again.
    expect(await dispatcher.dispatch()).toBe(0);
    expect(await dispatcher.dispatch()).toBe(0);
    expect(admit).toHaveBeenCalledTimes(1);
    // Each arrival asks once more.
    const second = await emit();
    expect(await dispatcher.dispatch()).toBe(0);
    expect(admit).toHaveBeenCalledTimes(2);
    expect(await recorded(watcher.enablementId)).toEqual([]);
    expect(delivered).toEqual([]);

    // The next arrival's check passes: it resumes, and everything that
    // waited is delivered with it, oldest first.
    admit.mockResolvedValue({ environmentName: "review" });
    const third = await emit();
    expect(await dispatcher.dispatch()).toBe(3);
    expect(delivered).toEqual([first, second, third]);
    for (const eventId of [first, second, third])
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

  it("puts a delivery back to waiting when its check answers a denial, instead of spending its attempts", async () => {
    const watcher = await automation({
      workflowName: "watchDenied",
      status: "active",
    });
    // Active when the event arrives, so its delivery is made; the check
    // before the run then answers a typed denial.
    const first = await emit();
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("review"));
    expect(await dispatcher.dispatch()).toBe(0);
    expect(await enablement(watcher.enablementId)).toEqual({
      status: "suspended",
      suspension_reason: "environment_not_found",
    });
    expect(await delivery({ ...watcher, eventId: first })).toBeUndefined();
    expect(await recorded(watcher.enablementId)).toEqual(["suspended"]);
    // That event has had its check: it is no new arrival.
    expect(await dispatcher.dispatch()).toBe(0);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);

    // Long after any retry window, the next arrival's check passes and
    // nothing that was accepted is lost.
    const second = await emit();
    expect(await dispatcher.dispatch()).toBe(2);
    expect(delivered).toEqual([first, second]);
    expect(await recorded(watcher.enablementId)).toEqual([
      "suspended",
      "resumed",
    ]);
    await stop(watcher.enablementId);
  });

  it("settles a waited event that finds a project automation suspended, and never delivers it later", async () => {
    const gate = await automation({
      workflowName: "gateSetup",
      status: "suspended",
      owner: "project",
    });
    // Its emitter listed who it waits for before recording it: that was
    // this event's check, and the automation was still denied.
    const gating = await emit({ waited: true });
    expect(await dispatcher.dispatch()).toBe(0);
    expect(admit).not.toHaveBeenCalled();
    expect(await delivery({ ...gate, eventId: gating })).toMatchObject({
      status: "completed",
      attempt_count: 0,
      error: expect.stringContaining("was suspended when this event arrived"),
    });
    // An ordinary event resumes it. The waited one stays undelivered: its
    // run would start after what it was meant to gate.
    const ordinary = await emit();
    expect(await dispatcher.dispatch()).toBe(1);
    expect(delivered).toEqual([ordinary]);
    expect(await enablement(gate.enablementId)).toMatchObject({
      status: "active",
    });
    await stop(gate.enablementId);
  });

  it("holds a waited event for a member's own automation like any other, since nothing waits for it", async () => {
    const own = await automation({
      workflowName: "watchSetup",
      status: "suspended",
      owner: "member",
    });
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("review"));
    const waited = await emit({ waited: true });
    expect(await dispatcher.dispatch()).toBe(0);
    expect(await delivery({ ...own, eventId: waited })).toBeUndefined();
    const next = await emit();
    expect(await dispatcher.dispatch()).toBe(2);
    expect(delivered).toEqual([waited, next]);
    await stop(own.enablementId);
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

  it("does not loop two automations that hear suspensions and share a connection that failed", async () => {
    // Both alert on suspensions, and both use the same connection.
    const pair = await Promise.all(
      ["alertA", "alertB"].map((workflowName) =>
        automation({
          workflowName,
          status: "active",
          owner: "project",
          kind: AUTOMATION_SUSPENDED_EVENT,
          connected: true,
        }),
      ),
    );
    const ids = pair.map((one) => one.enablementId);
    /** What a run's failed call through the connection asks for. */
    const failAtUse = () =>
      enablements.recheckConnection({
        identity: owner,
        connectionId: sharedConnection.connectionId,
      });
    const transitions = async () =>
      (
        await db
          .selectFrom("workflow_enablement_events")
          .select("event_type")
          .where("enablement_id", "in", ids)
          .orderBy("id")
          .execute()
      ).map((event) => event.event_type);
    // Every run either starts would use the connection and fail again.
    onRun = async () => {
      await failAtUse();
    };

    // A call failed for a passing reason and the connection is still
    // usable: the check passes, so nothing is suspended and nothing starts.
    expect(await failAtUse()).toBe(0);
    for (let round = 0; round < 4; round += 1)
      expect(await dispatcher.dispatch()).toBe(0);
    expect(await transitions()).toEqual([]);
    expect(delivered).toEqual([]);

    // The provider refused the saved authorization: the connection needs
    // signing in again, and both are suspended, once.
    connectionUsable = false;
    expect(await failAtUse()).toBe(2);
    for (let round = 0; round < 4; round += 1)
      expect(await dispatcher.dispatch()).toBe(0);
    // Each one's suspension reached the other, whose check denies while
    // the connection is as it is: nothing resumes, runs or suspends again.
    expect(await transitions()).toEqual(["suspended", "suspended"]);
    expect(delivered).toEqual([]);

    // Signed in again: the next arrival resumes them, and each hears the
    // other's suspension, not its own.
    connectionUsable = true;
    onRun = undefined;
    await events.append({
      projectId,
      source: PROJECT_EVENT_SOURCE,
      kind: AUTOMATION_SUSPENDED_EVENT,
      externalId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      payload: { actor: {}, causation: [], detail: {} },
    });
    expect(await dispatcher.dispatch()).toBe(4);
    expect(await transitions()).toEqual([
      "suspended",
      "suspended",
      "resumed",
      "resumed",
    ]);
    await stop(...ids);
  });
});

describe("a waited event whose wait has ended (ADR 0381)", () => {
  /** Its emitter stopped waiting, saying why. */
  const endWait = (eventId: string, reason: string) =>
    db
      .updateTable("project_events")
      .set({ wait_ended_at: new Date(), wait_end_reason: reason })
      .where("id", "=", eventId)
      .execute();

  it("starts no run for it, however late its delivery comes, and says why", async () => {
    const { enablementId, activationId } = await automation({
      workflowName: "prepareLate",
      status: "active",
      owner: "project",
    });
    const eventId = await emit({ waited: true });
    await endWait(eventId, "Setup failed");
    await dispatcher.dispatch();
    expect(delivered).not.toContain(eventId);
    expect(await delivery({ activationId, eventId })).toMatchObject({
      status: "completed",
      error: expect.stringMatching(/nobody waits for this event.*Setup failed/),
    });
    await stop(enablementId);
  });

  it("cancels a run of it that is still going, and tries again when a cancel fails", async () => {
    const { enablementId } = await automation({
      workflowName: "prepareRetried",
      status: "active",
      owner: "project",
    });
    await stop(enablementId);
    const eventId = await emit({ waited: true });
    const run = await db
      .insertInto("workflow_runs")
      .values({
        project_id: projectId,
        workflow_name: "prepareRetried",
        workflow_enablement_id: enablementId,
        provenance: {},
        status: "running",
        event_id: eventId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await endWait(eventId, "Setup failed");
    cancels.failing = 1;
    await dispatcher.dispatch();
    await dispatcher.dispatch();
    expect([...cancels]).toEqual([
      { runId: run.id, reason: "Setup failed" },
      { runId: run.id, reason: "Setup failed" },
    ]);
    // Asked to stop once it worked: nothing more is asked of it.
    await dispatcher.dispatch();
    expect(cancels).toHaveLength(2);
  });

  it("leaves a member's own automation alone: its held delivery runs on resume, and its run goes on", async () => {
    const own = await automation({
      workflowName: "watchSetupLate",
      status: "suspended",
      owner: "member",
    });
    admit.mockRejectedValueOnce(new EnvironmentNotFoundError("review"));
    const waited = await emit({ waited: true });
    expect(await dispatcher.dispatch()).toBe(0);
    // The emitter stops waiting; nothing ever waited for the member's run.
    await endWait(waited, "Setup failed");
    const next = await emit();
    expect(await dispatcher.dispatch()).toBe(2);
    expect(delivered).toEqual([waited, next]);
    expect(await delivery({ ...own, eventId: waited })).toMatchObject({
      status: "completed",
      error: null,
    });
    await stop(own.enablementId);
  });

  it("cancels only a project automation's run of it, by the emitter and the sweep alike", async () => {
    const project = await automation({
      workflowName: "prepareShared",
      status: "active",
      owner: "project",
    });
    const member = await automation({
      workflowName: "watchShared",
      status: "active",
      owner: "member",
    });
    await stop(project.enablementId, member.enablementId);
    const eventId = await emit({ waited: true });
    const runOf = async (enablementId: string) =>
      (
        await db
          .insertInto("workflow_runs")
          .values({
            project_id: projectId,
            workflow_name: "prepareShared",
            workflow_enablement_id: enablementId,
            provenance: {},
            status: "running",
            event_id: eventId,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const ours = await runOf(project.enablementId);
    const theirs = await runOf(member.enablementId);
    const runIds = [ours, theirs];
    // The emitter ends its wait: the project automation's run is cancelled.
    await new WaitedEventsService({
      db,
      triggers: {} as unknown as TriggersService,
      cancelRun: async ({ runId, reason }) => {
        cancels.push({ runId, reason });
      },
    }).end({
      tenantId,
      event: { id: eventId, projectId },
      reason: "Setup failed",
    });
    expect([...cancels]).toEqual([{ runId: ours, reason: "Setup failed" }]);
    // The sweep cancels it too (its cancel above changed nothing), never
    // the member's.
    cancels.length = 0;
    await dispatcher.dispatch();
    expect([...cancels]).toEqual([{ runId: ours, reason: "Setup failed" }]);
    expect(
      await db
        .selectFrom("workflow_runs")
        .select(["id", "status"])
        .where("id", "in", runIds)
        .orderBy("id")
        .execute(),
    ).toEqual(
      [
        { id: ours, status: "canceled" },
        { id: theirs, status: "running" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
});
