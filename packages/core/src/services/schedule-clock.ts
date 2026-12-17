import type { DB, Json } from "@catamorphic/db";
import { Cron } from "croner";
import type { Transaction } from "kysely";

export type ScheduleConfig =
  | { at: string }
  | { cron: string; timezone: string };

export function parseConfig(value: Json): ScheduleConfig {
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

export function nextRun(config: ScheduleConfig, after: Date): Date {
  if ("at" in config) return new Date(config.at);
  const next = new Cron(config.cron, {
    timezone: config.timezone,
    paused: true,
  }).nextRun(after);
  if (!next) throw new Error("Schedule has no next occurrence");
  return next;
}

/** Record the first due time before the activation is visible to the poller.
 * Following an unchanged trigger keeps its cursor. Explicitly resuming a
 * disabled schedule starts a fresh interval without replaying the pause.
 */
export async function startRecurringSchedules(input: {
  transaction: Transaction<DB>;
  enablementId: string;
  resume: boolean;
}) {
  const { transaction, enablementId, resume } = input;
  const schedules = await transaction
    .selectFrom("workflow_enablement_triggers as activation")
    .innerJoin(
      "trigger_definitions as definition",
      "definition.id",
      "activation.trigger_definition_id",
    )
    .select(["activation.id", "activation.created_at", "definition.config"])
    .where("activation.enablement_id", "=", enablementId)
    .where("activation.status", "=", "active")
    .where("definition.trigger_kind", "=", "schedule")
    .execute();
  const now = new Date();
  for (const schedule of schedules) {
    const config = parseConfig(schedule.config);
    if ("at" in config) continue;
    const next = nextRun(config, resume ? now : schedule.created_at);
    await transaction
      .insertInto("schedule_bindings")
      .values({
        activation_id: schedule.id,
        cron_expression: config.cron,
        timezone: config.timezone,
        next_fire_at: next,
      })
      .onConflict((conflict) =>
        resume
          ? conflict
              .column("activation_id")
              .doUpdateSet({ next_fire_at: next, updated_at: now })
          : conflict.column("activation_id").doNothing(),
      )
      .execute();
    if (resume) {
      await transaction
        .updateTable("schedule_occurrences")
        .set({
          status: "skipped",
          completed_at: now,
          updated_at: now,
          lease_owner: null,
          lease_expires_at: null,
        })
        .where("activation_id", "=", schedule.id)
        .where("status", "in", ["pending", "leased"])
        .where("scheduled_for", "<=", now)
        .execute();
    }
  }
}
