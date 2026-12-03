import crypto from "node:crypto";
import type { DB, Json } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SchedulesService } from "../services/schedules-service.js";
import type { StoredTriggerActivation } from "../services/triggers-service.js";
import { WorkflowEnablementSuspendedError } from "../services/workflow-enablements-service.js";

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_schedules";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const tenantId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const bindingId = crypto.randomUUID();
const activationId = crypto.randomUUID();
const enablementId = crypto.randomUUID();
const artifactId = crypto.randomUUID();
const identity = { tenantId, externalUserId: "scheduler" };
const binding: StoredTriggerActivation = {
  id: bindingId,
  activationId,
  enablementId,
  commitSha: "a".repeat(40),
  environment: "production",
  workflowName: "dailyBrief",
  kind: "schedule",
  config: { cron: "* * * * *", timezone: "UTC" },
  where: [],
  canSuspend: false,
  inputParameters: [],
  inputSchema: {},
  outputSchema: {},
};
const fired: Json[] = [];
const dispatcher = {
  storedActiveActivations: vi.fn(async () => [binding]),
  dispatchAtCommit: vi.fn(async (args: { payload: Json }) => {
    fired.push(args.payload);
    return {
      kind: "schedule",
      mode: "async" as const,
      commitSha: binding.commitSha,
      runs: [
        {
          workflowName: binding.workflowName,
          runId: crypto.randomUUID(),
          status: "started" as const,
        },
      ],
    };
  }),
};

describe("schedule trigger dispatcher", () => {
  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    await db
      .insertInto("tenants")
      .values({ id: tenantId, name: "T" })
      .execute();
    await db
      .insertInto("projects")
      .values({ id: projectId, tenant_id: tenantId, name: "P" })
      .execute();
    await db
      .insertInto("trigger_definition_scans")
      .values({ project_id: projectId, commit_sha: binding.commitSha })
      .execute();
    await db
      .insertInto("trigger_definitions")
      .values({
        id: bindingId,
        project_id: projectId,
        commit_sha: binding.commitSha,
        workflow_name: binding.workflowName,
        trigger_kind: "schedule",
        config: binding.config,
        can_suspend: false,
        input_parameters: [],
      })
      .execute();
    await db
      .insertInto("deployment_artifacts")
      .values({
        id: artifactId,
        project_id: projectId,
        commit_sha: binding.commitSha,
        artifact_digest: "b".repeat(64),
        plugin_digest: "c".repeat(64),
        transform_version: "test",
        runtime_version: "test",
      })
      .execute();
    await db
      .insertInto("workflow_enablements")
      .values({
        id: enablementId,
        tenant_id: tenantId,
        project_id: projectId,
        workflow_name: binding.workflowName,
        deployment_artifact_id: artifactId,
        commit_sha: binding.commitSha,
        environment_name: binding.environment,
        owner_kind: "member",
        owner_external_user_id: identity.externalUserId,
        owner_identity: identity,
        consent_digest: "d".repeat(64),
        created_by_external_user_id: identity.externalUserId,
      })
      .execute();
    await db
      .insertInto("workflow_enablement_triggers")
      .values({
        id: activationId,
        enablement_id: enablementId,
        trigger_definition_id: bindingId,
      })
      .execute();
  }, 30_000);

  afterAll(async () => {
    await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
    await db.destroy();
  });

  it("materializes one missed occurrence and enrolls it through triggers", async () => {
    const schedules = new SchedulesService(db, dispatcher);
    await schedules.tick({
      identity,
      projectId,
      now: new Date("2026-08-29T10:00:01.000Z"),
    });
    await db
      .updateTable("schedule_bindings")
      .set({ next_fire_at: new Date("2026-08-29T10:01:00.000Z") })
      .where("activation_id", "=", activationId)
      .execute();

    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2026-08-29T10:05:00.000Z"),
      }),
    ).toEqual({ enrolled: 1 });
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      activationId,
      scheduledFor: "2026-08-29T10:01:00.000Z",
      firedAt: "2026-08-29T10:05:00.000Z",
    });
    expect(
      await db
        .selectFrom("schedule_bindings")
        .select("next_fire_at")
        .where("activation_id", "=", activationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ next_fire_at: new Date("2026-08-29T10:06:00.000Z") });

    dispatcher.dispatchAtCommit.mockRejectedValueOnce(
      new Error("temporary outage"),
    );
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2026-08-29T10:06:00.000Z"),
      }),
    ).toEqual({ enrolled: 0 });
    expect(
      await db
        .selectFrom("schedule_occurrences")
        .select(["status", "attempt_count"])
        .where("activation_id", "=", activationId)
        .where("scheduled_for", "=", new Date("2026-08-29T10:06:00.000Z"))
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending", attempt_count: 1 });
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2026-08-29T10:06:03.000Z"),
      }),
    ).toEqual({ enrolled: 1 });

    const firedBeforeConcurrentTick = fired.length;
    const secondWorker = new SchedulesService(db, dispatcher);
    const concurrent = await Promise.all([
      schedules.tick({
        identity,
        projectId,
        now: new Date("2026-08-29T10:07:00.000Z"),
      }),
      secondWorker.tick({
        identity,
        projectId,
        now: new Date("2026-08-29T10:07:00.000Z"),
      }),
    ]);
    expect(concurrent.reduce((sum, result) => sum + result.enrolled, 0)).toBe(
      1,
    );
    expect(fired).toHaveLength(firedBeforeConcurrentTick + 1);
  });
  it("fires a one-shot once after restart, including a missed deadline", async () => {
    await db.deleteFrom("schedule_bindings").execute();
    binding.config = { at: "2026-09-14T12:00:00Z" };
    const before = fired.length;
    const first = new SchedulesService(db, dispatcher);
    expect(
      await first.tick({
        identity,
        projectId,
        now: new Date("2026-09-07T12:00:00Z"),
      }),
    ).toEqual({ enrolled: 0 });
    const restarted = new SchedulesService(db, dispatcher);
    expect(
      await restarted.tick({
        identity,
        projectId,
        now: new Date("2027-01-14T13:00:00Z"),
      }),
    ).toEqual({ enrolled: 1 });
    expect(fired.at(-1)).toMatchObject({
      activationId,
      scheduledFor: "2026-09-14T12:00:00.000Z",
    });
    expect(
      await new SchedulesService(db, dispatcher).tick({
        identity,
        projectId,
        now: new Date("2027-02-14T13:00:00Z"),
      }),
    ).toEqual({ enrolled: 0 });
    expect(fired).toHaveLength(before + 1);
    expect(
      await db
        .selectFrom("schedule_bindings")
        .select("next_fire_at")
        .where("activation_id", "=", activationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ next_fire_at: null });
  });
  it("reschedules a completed one-shot and replaces a future deadline without firing the old time", async () => {
    const schedules = new SchedulesService(db, dispatcher);
    const before = fired.length;
    binding.config = { at: "2027-03-15T12:00:00Z" };
    await schedules.tick({
      identity,
      projectId,
      now: new Date("2027-03-01T12:00:00Z"),
    });
    expect(
      await db
        .selectFrom("schedule_bindings")
        .select("next_fire_at")
        .where("activation_id", "=", activationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ next_fire_at: new Date("2027-03-15T12:00:00Z") });
    binding.config = { at: "2027-03-22T12:00:00Z" };
    await schedules.tick({
      identity,
      projectId,
      now: new Date("2027-03-10T12:00:00Z"),
    });
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2027-03-15T12:00:00Z"),
      }),
    ).toEqual({ enrolled: 0 });
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2027-03-22T12:00:00Z"),
      }),
    ).toEqual({ enrolled: 1 });
    expect(fired.at(-1)).toMatchObject({
      scheduledFor: "2027-03-22T12:00:00.000Z",
    });
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2027-03-23T12:00:00Z"),
      }),
    ).toEqual({ enrolled: 0 });
    expect(fired).toHaveLength(before + 1);
  });

  it("skips a recurring schedule's occurrence that meets a suspension, and asks again at the next one (ADR 0368)", async () => {
    await db.deleteFrom("schedule_occurrences").execute();
    await db.deleteFrom("schedule_bindings").execute();
    binding.config = { cron: "* * * * *", timezone: "UTC" };
    const schedules = new SchedulesService(db, dispatcher);
    const occurrence = (scheduledFor: string) =>
      db
        .selectFrom("schedule_occurrences")
        .select(["status", "attempt_count", "error"])
        .where("activation_id", "=", activationId)
        .where("scheduled_for", "=", new Date(scheduledFor))
        .executeTakeFirstOrThrow();
    await schedules.tick({
      identity,
      projectId,
      now: new Date("2028-01-01T10:00:01.000Z"),
    });
    const before = fired.length;
    const attempts = dispatcher.dispatchAtCommit.mock.calls.length;

    // The enablement is suspended and its check answers the denial again.
    dispatcher.dispatchAtCommit.mockRejectedValueOnce(
      new WorkflowEnablementSuspendedError(
        enablementId,
        "environment_not_found",
      ),
    );
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2028-01-01T10:01:00.000Z"),
      }),
    ).toEqual({ enrolled: 0 });
    expect(await occurrence("2028-01-01T10:01:00.000Z")).toEqual({
      status: "skipped",
      attempt_count: 1,
      error: "Workflow enablement is unavailable: environment_not_found",
    });
    // Nothing is left to try again, when a failed occurrence would be.
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2028-01-01T10:01:30.000Z"),
      }),
    ).toEqual({ enrolled: 0 });
    expect(dispatcher.dispatchAtCommit.mock.calls).toHaveLength(attempts + 1);
    // The schedule kept its clock: the next occurrence asks again and runs.
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2028-01-01T10:02:00.000Z"),
      }),
    ).toEqual({ enrolled: 1 });
    expect(fired).toHaveLength(before + 1);
    expect(fired.at(-1)).toMatchObject({
      scheduledFor: "2028-01-01T10:02:00.000Z",
    });
  });

  it("lets a newer occurrence take the place of one that keeps failing, so a long failure does not end in a burst", async () => {
    await db.deleteFrom("schedule_occurrences").execute();
    await db.deleteFrom("schedule_bindings").execute();
    binding.config = { cron: "* * * * *", timezone: "UTC" };
    const schedules = new SchedulesService(db, dispatcher);
    await schedules.tick({
      identity,
      projectId,
      now: new Date("2028-03-01T10:00:01.000Z"),
    });
    const before = fired.length;
    // The database does not answer for three occurrences in a row.
    for (const minute of ["01", "02", "03"]) {
      dispatcher.dispatchAtCommit.mockRejectedValueOnce(
        new Error("terminating connection"),
      );
      expect(
        await schedules.tick({
          identity,
          projectId,
          now: new Date(`2028-03-01T10:${minute}:00.000Z`),
        }),
      ).toEqual({ enrolled: 0 });
    }
    const statuses = async () =>
      (
        await db
          .selectFrom("schedule_occurrences")
          .select(["scheduled_for", "status"])
          .where("activation_id", "=", activationId)
          .orderBy("scheduled_for")
          .execute()
      ).map(
        (row) =>
          `${row.scheduled_for.toISOString().slice(14, 16)}:${row.status}`,
      );
    expect(await statuses()).toEqual([
      "01:skipped",
      "02:skipped",
      "03:pending",
    ]);
    // It answers again: the one occurrence that waits runs, once.
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2028-03-01T10:03:30.000Z"),
      }),
    ).toEqual({ enrolled: 1 });
    expect(fired).toHaveLength(before + 1);
    expect(await statuses()).toEqual([
      "01:skipped",
      "02:skipped",
      "03:enrolled",
    ]);
  });

  it("keeps trying a one-time schedule that meets a suspension, since no later occurrence will ask", async () => {
    await db.deleteFrom("schedule_occurrences").execute();
    await db.deleteFrom("schedule_bindings").execute();
    binding.config = { at: "2028-02-01T12:00:00Z" };
    const schedules = new SchedulesService(db, dispatcher);
    const before = fired.length;
    await schedules.tick({
      identity,
      projectId,
      now: new Date("2028-01-31T12:00:00Z"),
    });
    dispatcher.dispatchAtCommit.mockRejectedValueOnce(
      new WorkflowEnablementSuspendedError(
        enablementId,
        "environment_not_found",
      ),
    );
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2028-02-01T12:00:00Z"),
      }),
    ).toEqual({ enrolled: 0 });
    expect(
      await db
        .selectFrom("schedule_occurrences")
        .select(["status", "attempt_count"])
        .where("activation_id", "=", activationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending", attempt_count: 1 });
    expect(
      await schedules.tick({
        identity,
        projectId,
        now: new Date("2028-02-01T12:00:03Z"),
      }),
    ).toEqual({ enrolled: 1 });
    expect(fired).toHaveLength(before + 1);
  });
});
