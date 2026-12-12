import { randomUUID } from "node:crypto";
import type { DB, Json } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import { type Kysely, sql } from "kysely";
import { assertAgentSessionAccess } from "./agent-session-access.js";
import type { TriggersService } from "./triggers-service.js";
import type { WorkWakeups } from "./work-wakeups.js";
import {
  WorkflowEnablementSuspendedError,
  type WorkflowEnablementsService,
} from "./workflow-enablements-service.js";

const tracer = getTracer("@catamorphic/core");
const LEASE_SECONDS = 60;
/**
 * One durable event dispatcher for permanent and session-owned enablements.
 * Receipts become due at the database's `now()`, so every due, lease and
 * backoff instant reads the same clock: a host clock behind it (or Date's
 * millisecond truncation) never defers a receipt written moments earlier.
 */
export class ProjectEventDispatcher {
  private readonly workerId = randomUUID();
  private readonly db: Kysely<DB>;
  private readonly triggers: TriggersService;
  private readonly enablements: WorkflowEnablementsService;
  private readonly wakeups?: WorkWakeups;
  private readonly cancelRun: CancelRun;
  constructor(deps: {
    db: Kysely<DB>;
    triggers: TriggersService;
    enablements: WorkflowEnablementsService;
    /** Tells this process's workers a waited event's run is queued. */
    wakeups?: WorkWakeups;
    /** Cancel a run of a waited event whose wait has ended (ADR 0381). */
    cancelRun: CancelRun;
  }) {
    this.db = deps.db;
    this.triggers = deps.triggers;
    this.enablements = deps.enablements;
    this.wakeups = deps.wakeups;
    this.cancelRun = deps.cancelRun;
  }

  async dispatch(input: { limit?: number } = {}): Promise<number> {
    return withSpan({ tracer, name: "project.events.dispatch" }, async () => {
      const limit = input.limit ?? 100;
      try {
        return await this.deliver({ limit });
      } finally {
        // After this pass's deliveries, so a run one started for a wait
        // that ended meanwhile is stopped in the same pass.
        await this.endRunsOfEndedWaits({ limit });
      }
    });
  }

  private async deliver(input: { limit: number }): Promise<number> {
    const { limit } = input;
    await this.settleUnwaited();
    await this.checkArrivals({ limit });
    // Deliveries are made for active enablements only. What arrived for
    // one that was suspended has none and waits; once it resumes, this
    // makes its deliveries, oldest first (ADR 0368).
    await this.db
      .insertInto("project_event_deliveries")
      .columns(["activation_id", "event_id"])
      .expression(() =>
        this.undelivered()
          .select(["activation.id", "event.id"])
          .where("enablement.status", "=", "active")
          .orderBy("event.sequence")
          .limit(limit),
      )
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    const rows = await this.db.transaction().execute(async (trx) => {
      const due = await trx
        .selectFrom("project_event_deliveries as receipt")
        .innerJoin(
          "workflow_enablement_triggers as activation",
          "activation.id",
          "receipt.activation_id",
        )
        .innerJoin(
          "workflow_enablements as enablement",
          "enablement.id",
          "activation.enablement_id",
        )
        .innerJoin("projects", "projects.id", "enablement.project_id")
        .innerJoin("project_events as event", "event.id", "receipt.event_id")
        .selectAll("event")
        .select([
          "receipt.activation_id",
          "receipt.attempt_count",
          "enablement.id as enablement_id",
          "enablement.workflow_name",
          "enablement.commit_sha",
          "enablement.remote_branch",
          "enablement.environment_name",
          "enablement.owner_external_user_id",
          "enablement.owner_kind",
          "projects.tenant_id",
        ])
        .where(({ or, and, eb }) =>
          or([
            and([
              eb("receipt.status", "=", "pending"),
              eb("receipt.next_attempt_at", "<=", sql<Date>`now()`),
            ]),
            and([
              eb("receipt.status", "=", "leased"),
              eb("receipt.lease_expires_at", "<=", sql<Date>`now()`),
            ]),
          ]),
        )
        .orderBy("event.sequence")
        .limit(limit)
        .forUpdate("receipt")
        .skipLocked()
        .execute();
      for (const row of due)
        await trx
          .updateTable("project_event_deliveries")
          .set({
            status: "leased",
            lease_owner: this.workerId,
            lease_expires_at: sql<Date>`now() + make_interval(secs => ${LEASE_SECONDS})`,
            attempt_count: row.attempt_count + 1,
          })
          .where("activation_id", "=", row.activation_id)
          .where("event_id", "=", row.id)
          .execute();
      return due;
    });
    // A batch can take longer than a single run admission. Retain all leased
    // receipts until their individual result is recorded.
    const heartbeat = setInterval(() => {
      void this.db
        .updateTable("project_event_deliveries")
        .set({
          lease_expires_at: sql<Date>`now() + make_interval(secs => ${LEASE_SECONDS})`,
        })
        .where("lease_owner", "=", this.workerId)
        .where("status", "=", "leased")
        .execute()
        .catch(() => undefined);
    }, 20_000);
    heartbeat.unref();
    let count = 0;
    try {
      for (const row of rows) {
        try {
          // Nobody waits for this event any more (ADR 0381): it starts no
          // run of a project automation, and its emitter's reason is the
          // delivery's record. A member's own automation was never waited
          // for: its delivery goes on, held or late, as any other's.
          if (row.wait_ended_at !== null && row.owner_kind === "project") {
            await this.db
              .updateTable("project_event_deliveries")
              .set({
                status: "completed",
                run_ids: [],
                error: `No run was started: nobody waits for this event any more (${row.wait_end_reason ?? "its wait ended"}).`,
                lease_owner: null,
                lease_expires_at: null,
              })
              .where("activation_id", "=", row.activation_id)
              .where("event_id", "=", row.id)
              .where("lease_owner", "=", this.workerId)
              .execute();
            this.wakeups?.notify("waited");
            continue;
          }
          const { ownerIdentity: identity } = await this.enablements.revalidate(
            {
              identity: {
                tenantId: row.tenant_id,
                externalUserId: row.owner_external_user_id ?? "",
              },
              enablementId: row.enablement_id,
            },
          );
          const payload = object(row.payload);
          const chain = Array.isArray(payload?.causation)
            ? payload.causation.filter(
                (value): value is string => typeof value === "string",
              )
            : [];
          const cycle = chain.includes(row.enablement_id) || chain.length >= 16;
          if (
            row.source === "session" &&
            typeof payload?.sessionId === "string"
          ) {
            const session = await this.db
              .selectFrom("agent_sessions")
              .select(["external_user_id", "agent_id"])
              .where("id", "=", payload.sessionId)
              .where("project_id", "=", row.project_id)
              .executeTakeFirstOrThrow();
            assertAgentSessionAccess({
              identity,
              projectId: row.project_id,
              externalUserId: session.external_user_id,
              agentId: session.agent_id,
              intent: "change",
            });
          }
          // One event starts at most one run of each activation's workflow,
          // whatever key the workflow names its runs by (ADR 0325).
          const deliveryKey = `event:${row.activation_id}:${row.id}`;
          const existing = await this.db
            .selectFrom("workflow_runs")
            .select("id")
            .where("project_id", "=", row.project_id)
            .where("workflow_name", "=", row.workflow_name)
            .where("delivery_key", "=", deliveryKey)
            .executeTakeFirst();
          const result = cycle
            ? []
            : existing
              ? [existing.id]
              : (
                  await this.triggers.dispatchAtCommit({
                    identity,
                    projectId: row.project_id,
                    commitSha: row.commit_sha,
                    remoteBranch: row.remote_branch,
                    environment: row.environment_name,
                    kind: row.kind,
                    payload: {
                      id: row.id,
                      sequence: Number(row.sequence),
                      projectId: row.project_id,
                      source: row.source,
                      kind: row.kind,
                      externalId: row.external_id,
                      occurredAt: row.occurred_at.toISOString(),
                      receivedAt: row.received_at.toISOString(),
                      payload: row.payload,
                    },
                    enablementIds: [row.enablement_id],
                    activationIds: [row.activation_id],
                    workflows: [row.workflow_name],
                    mode: "async",
                    deliveryKey,
                    // The run is stamped with its event, and a waited
                    // event's run is its own (ADR 0355).
                    event: { id: row.id, waited: row.waited },
                  })
                ).runs.map((run) => run.runId);
          await this.db
            .updateTable("project_event_deliveries")
            .set({
              status: "completed",
              run_ids: result,
              error: cycle ? "Causal cycle suppressed" : null,
              lease_owner: null,
              lease_expires_at: null,
            })
            .where("activation_id", "=", row.activation_id)
            .where("event_id", "=", row.id)
            .where("lease_owner", "=", this.workerId)
            .execute();
          // Its emitter waits (ADR 0355): the run's first job is claimed
          // now, not at the end of a worker's quick wait, and the emitter
          // sees its delivery made (ADR 0358).
          if (row.waited) this.wakeups?.notify("waited");
          await this.db
            .updateTable("watchers")
            .set(({ ref }) => ({
              cursor_sequence: sql`greatest(${ref("cursor_sequence")}, ${row.sequence})`,
              last_error: null,
              updated_at: new Date(),
            }))
            .where("workflow_enablement_id", "=", row.enablement_id)
            .execute();
          count += result.length;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          // The enablement's check answered a typed denial: it is
          // suspended. That is no failed delivery and burns no attempt.
          // The event goes back to waiting, and is delivered when the
          // enablement resumes (ADR 0368). One a person disabled is not
          // waited for: its delivery fails as it always did.
          if (
            error instanceof WorkflowEnablementSuspendedError &&
            error.reason !== "disabled"
          ) {
            await this.hold({
              activationId: row.activation_id,
              enablementId: row.enablement_id,
              eventId: row.id,
              sequence: row.sequence,
              gating: row.waited && row.owner_kind === "project",
            });
            continue;
          }
          await this.db
            .updateTable("project_event_deliveries")
            .set({
              status: row.attempt_count >= 9 ? "failed" : "pending",
              error: message,
              next_attempt_at: sql<Date>`now() + make_interval(secs => ${Math.min(
                300,
                2 ** row.attempt_count,
              )})`,
              lease_owner: null,
              lease_expires_at: null,
            })
            .where("activation_id", "=", row.activation_id)
            .where("event_id", "=", row.id)
            .where("lease_owner", "=", this.workerId)
            .execute();
          await this.db
            .updateTable("watchers")
            .set({ last_error: message, updated_at: new Date() })
            .where("workflow_enablement_id", "=", row.enablement_id)
            .execute();
        }
      }
      return count;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /**
   * Cancel the runs of project automations for waited events whose wait has
   * ended (ADR 0381) that nobody asked to stop yet: one a delivery started
   * after its emitter stopped waiting, or one whose cancel failed when the
   * wait ended. A cancel that fails again is tried at the next pass, for a
   * day: a delivery that could still start one does so within minutes, and
   * a run whose cancel fails that long is beyond what retrying mends. A
   * member's own automation's runs were never waited for, and go on.
   */
  private async endRunsOfEndedWaits(input: { limit: number }): Promise<void> {
    const runs = await this.db
      .selectFrom("workflow_runs as run")
      .innerJoin("project_events as event", "event.id", "run.event_id")
      .innerJoin("projects", "projects.id", "run.project_id")
      .innerJoin(
        "workflow_enablements as enablement",
        "enablement.id",
        "run.workflow_enablement_id",
      )
      .select(["run.id", "projects.tenant_id", "event.wait_end_reason"])
      .where("event.wait_ended_at", ">", sql<Date>`now() - interval '1 day'`)
      .where("enablement.owner_kind", "=", "project")
      .where("run.status", "not in", ["completed", "failed", "canceled"])
      .where("run.cancel_requested_at", "is", null)
      .limit(input.limit)
      .execute();
    for (const run of runs)
      await this.cancelRun({
        tenantId: run.tenant_id,
        runId: run.id,
        reason: run.wait_end_reason ?? "Nobody waits for its event any more",
      }).catch((error: unknown) =>
        console.warn(
          `[catamorphic] Could not cancel run ${run.id} of an event nobody waits for any more; trying again at the next pass`,
          error,
        ),
      );
  }

  /**
   * Events an activation was made for and has no delivery of, joined to
   * its enablement and definition. Not those delivered at a published
   * revision, which are their emitter's to deliver there (a deploy, ADR
   * 0355), nor those of a paused activation or an expired enablement.
   */
  private undelivered() {
    return this.db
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
      .innerJoin("project_events as event", (join) =>
        join
          .onRef("event.project_id", "=", "enablement.project_id")
          .onRef("event.kind", "=", "definition.trigger_kind")
          .onRef("event.received_at", ">=", "activation.created_at"),
      )
      .where("event.at_commit", "is", null)
      .where("activation.status", "=", "active")
      .where(({ or, eb }) =>
        or([
          eb("enablement.expires_at", "is", null),
          eb("enablement.expires_at", ">", sql<Date>`now()`),
        ]),
      )
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("project_event_deliveries as receipt")
              .select("receipt.event_id")
              .whereRef("receipt.event_id", "=", "event.id")
              .whereRef("receipt.activation_id", "=", "activation.id"),
          ),
        ),
      );
  }

  /**
   * A waited event (ADR 0355) that finds a project automation suspended is
   * settled at once, with no run: its emitter did not wait for that
   * listener, so the listener never hears it later, after what it was
   * meant to gate. The emitter's own listing was the event's check of the
   * suspension. A member's own automation is never waited for, so for it a
   * waited event is held like any other.
   */
  private async settleUnwaited(): Promise<void> {
    await this.db
      .insertInto("project_event_deliveries")
      .columns(["activation_id", "event_id", "status", "error"])
      .expression(() =>
        this.undelivered()
          .select([
            "activation.id",
            "event.id",
            sql<string>`'completed'`.as("status"),
            sql<string>`${NOT_WAITED_FOR}`.as("error"),
          ])
          .where("event.waited", "=", true)
          .where("enablement.status", "=", "suspended")
          .where("enablement.owner_kind", "=", "project"),
      )
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  /**
   * An event that arrived for a suspended enablement checks it again, once
   * (ADR 0368): `suspension_checked_sequence` is the newest event whose
   * arrival already did. One that passes is active, and its deliveries are
   * made in this same pass. One still denied gets no delivery: its events
   * wait, and the next arrival asks again. A check that could not run is
   * logged and counts as this arrival's: the next arrival, firing or
   * publish asks again.
   */
  private async checkArrivals(input: { limit: number }): Promise<void> {
    const arrivals = await this.undelivered()
      .select(["enablement.id", "enablement.tenant_id"])
      .select((eb) => eb.fn.max("event.sequence").as("newest"))
      .where("enablement.status", "=", "suspended")
      .where((eb) =>
        eb.or([
          eb("enablement.suspension_checked_sequence", "is", null),
          eb(
            "event.sequence",
            ">",
            eb.ref("enablement.suspension_checked_sequence"),
          ),
        ]),
      )
      // A gating event is settled by `settleUnwaited`, never an arrival.
      .where((eb) =>
        eb.not(
          eb.and([
            eb("event.waited", "=", true),
            eb("enablement.owner_kind", "=", "project"),
          ]),
        ),
      )
      .groupBy(["enablement.id", "enablement.tenant_id"])
      .orderBy("enablement.id")
      .limit(input.limit)
      .execute();
    for (const arrival of arrivals) {
      const newest = String(arrival.newest);
      // Taken before the check, so replicas do not each make it.
      const taken = await this.db
        .updateTable("workflow_enablements")
        .set({ suspension_checked_sequence: newest })
        .where("id", "=", arrival.id)
        .where("status", "=", "suspended")
        .where((eb) =>
          eb.or([
            eb("suspension_checked_sequence", "is", null),
            eb("suspension_checked_sequence", "<", newest),
          ]),
        )
        .executeTakeFirst();
      if (taken.numUpdatedRows !== 1n) continue;
      await this.enablements.recheck({
        tenantId: arrival.tenant_id,
        enablementId: arrival.id,
      });
    }
  }

  /**
   * Put back a delivery whose enablement turned out suspended. An ordinary
   * event's delivery is removed, so the event waits like one that arrived
   * during the suspension and is delivered, in order, on resume; it has had
   * its check, so it is no new arrival. A gating event's is settled with no
   * run: its emitter stops waiting and the listener never hears it late.
   */
  private async hold(input: {
    activationId: string;
    enablementId: string;
    eventId: string;
    sequence: string;
    gating: boolean;
  }): Promise<void> {
    const leased = this.db
      .updateTable("project_event_deliveries")
      .set({
        status: "completed",
        error: NOT_WAITED_FOR,
        lease_owner: null,
        lease_expires_at: null,
      })
      .where("activation_id", "=", input.activationId)
      .where("event_id", "=", input.eventId)
      .where("lease_owner", "=", this.workerId);
    if (input.gating) {
      await leased.execute();
      this.wakeups?.notify("waited");
      return;
    }
    await this.db
      .deleteFrom("project_event_deliveries")
      .where("activation_id", "=", input.activationId)
      .where("event_id", "=", input.eventId)
      .where("lease_owner", "=", this.workerId)
      .execute();
    await this.db
      .updateTable("workflow_enablements")
      .set({ suspension_checked_sequence: input.sequence })
      .where("id", "=", input.enablementId)
      .where("status", "=", "suspended")
      .where((eb) =>
        eb.or([
          eb("suspension_checked_sequence", "is", null),
          eb("suspension_checked_sequence", "<", input.sequence),
        ]),
      )
      .execute();
  }
}

/** Cancel one run, as the project principal of its tenant. */
type CancelRun = (input: {
  tenantId: string;
  runId: string;
  reason: string;
}) => Promise<void>;

/** Why a gating event's delivery to a suspended project automation has no run. */
const NOT_WAITED_FOR =
  "The automation was suspended when this event arrived, so nothing waited for it and it was not delivered";
function object(value: Json): { [key: string]: Json | undefined } | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : undefined;
}
