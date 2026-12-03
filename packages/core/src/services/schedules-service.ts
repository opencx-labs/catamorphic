import { randomUUID } from "node:crypto";
import type { DB, Json } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import { Cron } from "croner";
import { type Kysely, sql } from "kysely";
import type { Identity } from "../identity.js";
import type {
  StoredTriggerActivation,
  TriggerFireResult,
} from "./triggers-service.js";
import { WorkflowEnablementSuspendedError } from "./workflow-enablements-service.js";

const tracer = getTracer("@catamorphic/core");

type ScheduleConfig = { at: string } | { cron: string; timezone: string };

interface ScheduleTriggerDispatcher {
  storedActiveActivations(args: {
    identity: Identity;
    projectId: string;
    kind: string;
  }): Promise<StoredTriggerActivation[]>;
  dispatchAtCommit(args: {
    commitSha: string;
    remoteBranch: string;
    identity: Identity;
    projectId: string;
    kind: string;
    payload: Json;
    environment?: string;
    mode?: "async" | "sync";
    workflows?: readonly string[];
    enablementIds?: readonly string[];
    activationIds?: readonly string[];
    deliveryKey?: string;
  }): Promise<TriggerFireResult>;
}

interface ClaimedOccurrence {
  activationId: string;
  enablementId: string;
  scheduledFor: Date;
  workflowName: string;
  environment: string;
  attemptCount: number;
  commitSha: string;
  remoteBranch: string;
}

/** Materializes and dispatches the built-in `schedule` trigger kind. */
export class SchedulesService {
  private readonly workerId = `schedule:${randomUUID()}`;

  constructor(
    private readonly db: Kysely<DB>,
    private readonly triggers: ScheduleTriggerDispatcher,
  ) {}

  async tick(args: {
    identity: Identity;
    projectId: string;
    now?: Date;
  }): Promise<{ enrolled: number }> {
    return withSpan(
      {
        tracer,
        name: "trigger.schedule.tick",
        attributes: { "catamorphic.project.id": args.projectId },
      },
      async () => {
        const now = args.now ?? new Date();
        await this.synchronize(args.identity, args.projectId, now);
        await this.materializeDue(args.projectId, now);
        return {
          enrolled: await this.dispatchPending(
            args.identity,
            args.projectId,
            now,
          ),
        };
      },
    );
  }

  private async synchronize(
    identity: Identity,
    projectId: string,
    now: Date,
  ): Promise<void> {
    const bindings = await this.triggers.storedActiveActivations({
      identity,
      projectId,
      kind: "schedule",
    });
    for (const binding of bindings) {
      const config = parseConfig(binding.config);
      const existing = await this.db
        .selectFrom("schedule_bindings")
        .selectAll()
        .where("activation_id", "=", binding.activationId)
        .executeTakeFirst();
      const cron = "cron" in config ? config.cron : null;
      const timezone = "timezone" in config ? config.timezone : null;
      const at = "at" in config ? new Date(config.at) : null;
      const changed =
        !existing ||
        existing.cron_expression !== cron ||
        existing.timezone !== timezone ||
        existing.fire_at?.getTime() !== at?.getTime();
      const nextFireAt = changed ? nextRun(config, now) : existing.next_fire_at;
      await this.db
        .insertInto("schedule_bindings")
        .values({
          activation_id: binding.activationId,
          cron_expression: cron,
          timezone,
          fire_at: at,
          next_fire_at: nextFireAt,
        })
        .onConflict((conflict) =>
          conflict.column("activation_id").doUpdateSet(({ ref }) => ({
            cron_expression: cron,
            timezone,
            fire_at: at,
            // Only a configuration change resets the clock. An unchanged
            // concurrent tick must preserve another worker's advanced cursor.
            next_fire_at: sql`case when
              ${ref("schedule_bindings.cron_expression")} is distinct from ${cron}
              or ${ref("schedule_bindings.timezone")} is distinct from ${timezone}
              or ${ref("schedule_bindings.fire_at")} is distinct from ${at}
              then ${nextFireAt}
              else ${ref("schedule_bindings.next_fire_at")} end`,
            updated_at: now,
          })),
        )
        .execute();
    }
    const ids = bindings.map((binding) => binding.activationId);
    let stale = this.db
      .deleteFrom("schedule_bindings")
      .where(
        "activation_id",
        "in",
        this.db
          .selectFrom("workflow_enablement_triggers as activation")
          .innerJoin(
            "workflow_enablements as enablement",
            "enablement.id",
            "activation.enablement_id",
          )
          .select("activation.id")
          .where("enablement.project_id", "=", projectId),
      );
    if (ids.length > 0) stale = stale.where("activation_id", "not in", ids);
    await stale.execute();
  }

  private async materializeDue(projectId: string, now: Date): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const due = await transaction
        .selectFrom("schedule_bindings")
        .innerJoin(
          "workflow_enablement_triggers as activation",
          "activation.id",
          "schedule_bindings.activation_id",
        )
        .innerJoin(
          "workflow_enablements as enablement",
          "enablement.id",
          "activation.enablement_id",
        )
        .selectAll("schedule_bindings")
        .where("enablement.project_id", "=", projectId)
        .where("schedule_bindings.next_fire_at", "<=", now)
        .forUpdate("schedule_bindings")
        .skipLocked()
        .execute();
      for (const row of due) {
        const scheduledFor = row.next_fire_at;
        if (!scheduledFor) continue;
        await transaction
          .insertInto("schedule_occurrences")
          .values({
            activation_id: row.activation_id,
            scheduled_for: scheduledFor,
            next_attempt_at: now,
          })
          .onConflict((conflict) => conflict.doNothing())
          .execute();
        // One occurrence of a recurring schedule waits to start at a time.
        // An older one that keeps failing (the database, the network) gives
        // way to this one, as missed ticks already coalesce into one, so a
        // long failure never ends with every missed occurrence running at
        // once.
        if (!row.fire_at)
          await transaction
            .updateTable("schedule_occurrences")
            .set({
              status: "skipped",
              completed_at: now,
              updated_at: now,
            })
            .where("activation_id", "=", row.activation_id)
            .where("scheduled_for", "<", scheduledFor)
            .where("status", "=", "pending")
            .execute();
        const config: ScheduleConfig = row.fire_at
          ? { at: row.fire_at.toISOString() }
          : {
              cron: row.cron_expression ?? "",
              timezone: row.timezone ?? "UTC",
            };
        await transaction
          .updateTable("schedule_bindings")
          .set({
            last_scheduled_for: scheduledFor,
            // Coalesce missed clock ticks into this one durable occurrence.
            // The next due time is computed from the worker's current clock,
            // not by replaying every interval spent offline.
            next_fire_at: "at" in config ? null : nextRun(config, now),
            updated_at: now,
          })
          .where("activation_id", "=", row.activation_id)
          .execute();
      }
    });
  }

  private async dispatchPending(
    identity: Identity,
    projectId: string,
    now: Date,
  ): Promise<number> {
    const occurrences = await this.claimPending(projectId, now);
    let enrolled = 0;
    for (const occurrence of occurrences) {
      const deliveryKey = `${occurrence.activationId}:${occurrence.scheduledFor.toISOString()}`;
      try {
        // A process can die after TriggersService durably inserts the run but
        // before this occurrence records the receipt. Look for that exact
        // run before redelivery so lease expiry never duplicates a schedule.
        const existingRun = await this.db
          .selectFrom("workflow_runs")
          .select("id")
          .where("project_id", "=", projectId)
          .where("workflow_name", "=", occurrence.workflowName)
          .where("delivery_key", "=", deliveryKey)
          .orderBy("created_at", "asc")
          .executeTakeFirst();
        if (existingRun) {
          await this.settleEnrolled(occurrence, [existingRun.id], now);
          enrolled += 1;
          continue;
        }
        const result = await this.triggers.dispatchAtCommit({
          commitSha: occurrence.commitSha,
          remoteBranch: occurrence.remoteBranch,
          identity,
          projectId,
          kind: "schedule",
          mode: "async",
          workflows: [occurrence.workflowName],
          enablementIds: [occurrence.enablementId],
          activationIds: [occurrence.activationId],
          environment: occurrence.environment,
          deliveryKey,
          payload: {
            activationId: occurrence.activationId,
            scheduledFor: occurrence.scheduledFor.toISOString(),
            firedAt: now.toISOString(),
          },
        });
        await this.settleEnrolled(
          occurrence,
          result.runs.map((run) => run.runId),
          now,
        );
        enrolled += 1;
      } catch (error) {
        // A suspended enablement's check answered a typed denial again
        // (ADR 0368). That is an answer, not a failure: this occurrence of
        // a recurring schedule is skipped and the next one asks again, so
        // occurrences never pile up behind a suspension. A one-time
        // schedule has no next one and keeps trying like any failure.
        if (
          error instanceof WorkflowEnablementSuspendedError &&
          (await this.recurs(occurrence.activationId))
        ) {
          await this.db
            .updateTable("schedule_occurrences")
            .set({
              status: "skipped",
              completed_at: now,
              lease_owner: null,
              lease_expires_at: null,
              error: error.message,
              updated_at: now,
            })
            .where("activation_id", "=", occurrence.activationId)
            .where("scheduled_for", "=", occurrence.scheduledFor)
            .where("status", "=", "leased")
            .where("lease_owner", "=", this.workerId)
            .execute();
          continue;
        }
        await this.db
          .updateTable("schedule_occurrences")
          .set({
            status: "pending",
            next_attempt_at: new Date(
              now.getTime() +
                Math.min(300_000, 1_000 * 2 ** occurrence.attemptCount),
            ),
            lease_owner: null,
            lease_expires_at: null,
            error: error instanceof Error ? error.message : String(error),
            updated_at: now,
          })
          .where("activation_id", "=", occurrence.activationId)
          .where("scheduled_for", "=", occurrence.scheduledFor)
          .where("status", "=", "leased")
          .where("lease_owner", "=", this.workerId)
          .execute();
      }
    }
    return enrolled;
  }

  /** Whether an activation's schedule has a later occurrence to come. */
  private async recurs(activationId: string): Promise<boolean> {
    const binding = await this.db
      .selectFrom("schedule_bindings")
      .select("next_fire_at")
      .where("activation_id", "=", activationId)
      .executeTakeFirst();
    return Boolean(binding?.next_fire_at);
  }

  private async claimPending(
    projectId: string,
    now: Date,
  ): Promise<ClaimedOccurrence[]> {
    return this.db.transaction().execute(async (transaction) => {
      const rows = await transaction
        .selectFrom("schedule_occurrences")
        .innerJoin(
          "workflow_enablement_triggers as activation",
          "activation.id",
          "schedule_occurrences.activation_id",
        )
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
          "schedule_occurrences.activation_id",
          "schedule_occurrences.scheduled_for",
          "schedule_occurrences.attempt_count",
          "activation.enablement_id",
          "definition.workflow_name",
          "enablement.environment_name",
          "enablement.commit_sha",
          "enablement.remote_branch",
        ])
        .where("enablement.project_id", "=", projectId)
        .where((expression) =>
          expression.or([
            expression.and([
              expression("schedule_occurrences.status", "=", "pending"),
              expression("schedule_occurrences.next_attempt_at", "<=", now),
            ]),
            expression.and([
              expression("schedule_occurrences.status", "=", "leased"),
              expression("schedule_occurrences.lease_expires_at", "<=", now),
            ]),
          ]),
        )
        .orderBy("schedule_occurrences.scheduled_for")
        .limit(100)
        .forUpdate("schedule_occurrences")
        .skipLocked()
        .execute();
      const leaseExpiresAt = new Date(now.getTime() + 60_000);
      for (const row of rows) {
        await transaction
          .updateTable("schedule_occurrences")
          .set({
            status: "leased",
            attempt_count: row.attempt_count + 1,
            lease_owner: this.workerId,
            lease_expires_at: leaseExpiresAt,
            updated_at: now,
          })
          .where("activation_id", "=", row.activation_id)
          .where("scheduled_for", "=", row.scheduled_for)
          .execute();
      }
      return rows.map((row) => ({
        commitSha: row.commit_sha,
        remoteBranch: row.remote_branch,
        activationId: row.activation_id,
        enablementId: row.enablement_id,
        scheduledFor: row.scheduled_for,
        workflowName: row.workflow_name,
        environment: row.environment_name,
        attemptCount: row.attempt_count + 1,
      }));
    });
  }

  private async settleEnrolled(
    occurrence: ClaimedOccurrence,
    runIds: string[],
    now: Date,
  ): Promise<void> {
    const result = await this.db
      .updateTable("schedule_occurrences")
      .set({
        status: "enrolled",
        run_ids: runIds,
        completed_at: now,
        lease_owner: null,
        lease_expires_at: null,
        error: null,
        updated_at: now,
      })
      .where("activation_id", "=", occurrence.activationId)
      .where("scheduled_for", "=", occurrence.scheduledFor)
      .where("status", "=", "leased")
      .where("lease_owner", "=", this.workerId)
      .executeTakeFirst();
    if (result.numUpdatedRows === 0n) {
      throw new Error("Schedule occurrence lease was lost");
    }
  }
}

function parseConfig(value: Json): ScheduleConfig {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.at === "string" &&
    Number.isFinite(Date.parse(value.at))
  )
    return { at: value.at };
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value.cron === "string" &&
    typeof value.timezone === "string"
  ) {
    return { cron: value.cron, timezone: value.timezone };
  }
  throw new Error("Invalid schedule trigger config");
}

function nextRun(config: ScheduleConfig, after: Date): Date {
  if ("at" in config) return new Date(config.at);
  const next = new Cron(config.cron, {
    timezone: config.timezone,
    paused: true,
  }).nextRun(after);
  if (!next) throw new Error("Schedule has no next occurrence");
  return next;
}

/** Next intended occurrence, even before the scheduler's first enrollment tick. */
export async function nextScheduledTime(input: {
  db: Kysely<DB>;
  enablementId: string | null;
}): Promise<string | null> {
  if (!input.enablementId) return null;
  const schedules = await input.db
    .selectFrom("workflow_enablement_triggers as activation")
    .innerJoin(
      "trigger_definitions as definition",
      "definition.id",
      "activation.trigger_definition_id",
    )
    .leftJoin(
      "schedule_bindings as schedule",
      "schedule.activation_id",
      "activation.id",
    )
    .select([
      "schedule.activation_id",
      "schedule.next_fire_at",
      "definition.config",
      "activation.config_overlay",
    ])
    .where("activation.enablement_id", "=", input.enablementId)
    .where("definition.trigger_kind", "=", "schedule")
    .execute();
  const dates = schedules
    .flatMap((schedule) => {
      if (schedule.activation_id)
        return schedule.next_fire_at
          ? [schedule.next_fire_at.toISOString()]
          : [];
      const base = schedule.config;
      const overlay = schedule.config_overlay;
      const config =
        base &&
        typeof base === "object" &&
        !Array.isArray(base) &&
        overlay &&
        typeof overlay === "object" &&
        !Array.isArray(overlay)
          ? { ...base, ...overlay }
          : base;
      try {
        return [nextRun(parseConfig(config), new Date()).toISOString()];
      } catch {
        return [];
      }
    })
    .sort();
  return dates[0] ?? null;
}
