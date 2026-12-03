import type { DB } from "@catamorphic/db";
import type {
  EnvironmentRequirements,
  EnvironmentResourcePolicy,
  WorkloadKind,
} from "@catamorphic/sandbox";
import { type Kysely, sql, type Transaction } from "kysely";
import { z } from "zod";
import type { WorkWakeups } from "./work-wakeups.js";

/**
 * Why work waits for a machine (ADR 0258): none open to it had room
 * (`capacity`), or none open to it was online (`unavailable`).
 */
export type PlacementWaitReason = "capacity" | "unavailable";

/** Where and as whom one piece of work would wait, and what it needs. */
export interface PlacementWaitTarget {
  environmentName: string;
  reason: PlacementWaitReason;
  /** The Environment's pool: node labels that must all match. */
  pool: Readonly<Record<string, string>>;
  /** Whose work it is: a member, or null for the project's own. */
  owner: string | null;
  /** The chat key of a project's own chat, or null (ADR 0349). */
  key: string | null;
  /**
   * What a machine must offer it: what sizes a machine (resources and
   * capabilities), and the trust, isolation and agent topology it needs.
   */
  requirements: {
    resources: EnvironmentResourcePolicy;
    capabilities: readonly string[];
  } & Pick<EnvironmentRequirements, "trust" | "isolation" | "topology">;
  /** Minutes the Environment lets work wait; 0 lets a new chat fail at once. */
  waitMinutes: number;
  /**
   * The one machine the work waits for (ADR 0361): the worker node that
   * keeps its stopped workspace. Absent for work any machine open to it
   * takes.
   */
  workerNodeId?: string;
  /**
   * Why the machines online and open to it cannot run it (ADR 0369), when
   * some are and it waits for one that can: said when the wait gives up.
   */
  unfit?: string;
}

/** One piece of work waiting for a machine, as the database sees it now. */
export interface PlacementWait {
  rootWorkloadId: string;
  environmentName: string;
  reason: PlacementWaitReason;
  /** Admission may be tried again: its backoff ended. */
  due: boolean;
  /** It waited as long as its Environment lets it. */
  expired: boolean;
  /** Minutes it may wait in all, or null to wait as long as it is queued. */
  limitMinutes: number | null;
  /**
   * The machine its host is starting or resuming for it (ADR 0349), when
   * there is one: a client says "its machine is starting" rather than
   * "waiting for a machine".
   */
  machine?: PlacementWaitMachine;
  /** Why the machines online cannot run it, when some are (ADR 0369). */
  unfit?: string;
}

/** A machine being made ready for waiting work, and how far along it is. */
export const PlacementWaitMachineSchema = z.object({
  name: z.string(),
  state: z.enum(["starting", "resuming"]),
});
export type PlacementWaitMachine = z.infer<typeof PlacementWaitMachineSchema>;

/**
 * A wait whose caller has not tried admission within this many seconds no
 * longer counts as demand: the process holding it stopped. Waits are tried
 * at most 30 seconds apart.
 */
export const PLACEMENT_WAIT_FRESH_SECONDS = 120;

/**
 * Work waiting for a machine (ADR 0258), in Postgres: written when
 * admission finds no machine, refreshed by every retry, and gone once the
 * work has its Allocation (in that transaction), its chat closes, or
 * nothing of it is queued. A host scaling machines with demand reads it,
 * and hears a `placement` hint in the process where a wait begins.
 * Retries back off from 5 to 30 seconds, by the database's clock.
 */
export class PlacementWaitsService {
  constructor(
    private readonly db: Kysely<DB>,
    /** Tells this process's host that work began waiting (ADR 0229). */
    private readonly wakeups?: WorkWakeups,
  ) {}

  /**
   * Record that the work waits, or refresh a wait already recorded: it
   * keeps when it started waiting and when it gives up, and is tried again
   * after its backoff. `limitMinutes` null waits as long as it is queued.
   */
  async record(args: {
    tenantId: string;
    projectId: string;
    workloadKind: WorkloadKind;
    rootWorkloadId: string;
    target: PlacementWaitTarget;
    limitMinutes: number | null;
    transaction?: Transaction<DB>;
  }): Promise<PlacementWait> {
    const { target } = args;
    // A wait nobody tried for a while (its turn was stopped, its process
    // died) starts over, rather than giving up at once.
    const stale = sql<boolean>`placement_waits.last_tried_at <= now() - make_interval(secs => ${PLACEMENT_WAIT_FRESH_SECONDS})`;
    const backoff = sql<Date>`now() + CASE WHEN ${stale} THEN interval '5 seconds' ELSE least(interval '30 seconds', greatest(interval '5 seconds', (now() - placement_waits.waiting_since) / 4)) END`;
    const expiresAt = sql<Date | null>`CASE WHEN ${stale} THEN excluded.expires_at ELSE placement_waits.expires_at END`;
    const row = await (args.transaction ?? this.db)
      .insertInto("placement_waits")
      .values({
        root_workload_id: args.rootWorkloadId,
        tenant_id: args.tenantId,
        project_id: args.projectId,
        workload_kind: args.workloadKind,
        environment_name: target.environmentName,
        pool: JSON.stringify(target.pool),
        owner: target.owner,
        chat_key: target.key,
        requirements: JSON.stringify(target.requirements),
        reason: target.reason,
        worker_node_id: target.workerNodeId ?? null,
        unfit: target.unfit ?? null,
        retry_at: sql<Date>`now() + interval '5 seconds'`,
        expires_at:
          args.limitMinutes === null
            ? null
            : sql<Date>`now() + make_interval(mins => ${args.limitMinutes})`,
      })
      .onConflict((conflict) =>
        conflict.column("root_workload_id").doUpdateSet({
          environment_name: (eb) => eb.ref("excluded.environment_name"),
          pool: (eb) => eb.ref("excluded.pool"),
          owner: (eb) => eb.ref("excluded.owner"),
          chat_key: (eb) => eb.ref("excluded.chat_key"),
          requirements: (eb) => eb.ref("excluded.requirements"),
          reason: (eb) => eb.ref("excluded.reason"),
          worker_node_id: (eb) => eb.ref("excluded.worker_node_id"),
          unfit: (eb) => eb.ref("excluded.unfit"),
          waiting_since: sql<Date>`CASE WHEN ${stale} THEN now() ELSE placement_waits.waiting_since END`,
          expires_at: expiresAt,
          last_tried_at: sql<Date>`now()`,
          // Never past the moment it gives up, so that is noticed then.
          retry_at: sql<Date>`least(${backoff}, coalesce(${expiresAt}, ${backoff}))`,
        }),
      )
      .returning((eb) => [
        ...waitColumns,
        // A subquery reads the table as it stood before this statement:
        // with no wait there that still counted, this one is new or
        // started over.
        eb
          .not(
            eb.exists(
              eb
                .selectFrom("placement_waits as earlier")
                .select("earlier.root_workload_id")
                .whereRef(
                  "earlier.root_workload_id",
                  "=",
                  "placement_waits.root_workload_id",
                )
                .where(
                  "earlier.last_tried_at",
                  ">",
                  sql<Date>`now() - make_interval(secs => ${PLACEMENT_WAIT_FRESH_SECONDS})`,
                ),
            ),
          )
          .as("began"),
      ])
      .executeTakeFirstOrThrow();
    // New demand for whoever makes machines. A refresh is none: it changes
    // nothing a plan reads. The caller's transaction may not have committed
    // yet, which a waiter's quick polls after a hint allow for.
    if (row.began) this.wakeups?.notify("placement");
    return waitFromRow(row);
  }

  /**
   * The work's wait, if it waits. One nobody tried for a while is not a
   * wait any more: recording it again starts it over.
   */
  async get(args: {
    rootWorkloadId: string;
  }): Promise<PlacementWait | undefined> {
    const row = await this.db
      .selectFrom("placement_waits")
      .select(waitColumns)
      .where("root_workload_id", "=", args.rootWorkloadId)
      .where(
        "last_tried_at",
        ">",
        sql<Date>`now() - make_interval(secs => ${PLACEMENT_WAIT_FRESH_SECONDS})`,
      )
      .executeTakeFirst();
    return row ? waitFromRow(row) : undefined;
  }

  /** The work no longer waits: it was placed, closed, or nothing is queued. */
  async clear(args: {
    rootWorkloadIds: readonly string[];
    transaction?: Transaction<DB>;
  }): Promise<void> {
    if (args.rootWorkloadIds.length === 0) return;
    await (args.transaction ?? this.db)
      .deleteFrom("placement_waits")
      .where("root_workload_id", "in", [...args.rootWorkloadIds])
      .execute();
  }

  /** Forget waits nobody tried for ten minutes: their callers are gone. */
  async sweep(): Promise<void> {
    await this.db
      .deleteFrom("placement_waits")
      .where("last_tried_at", "<", sql<Date>`now() - interval '10 minutes'`)
      .execute();
  }

  /**
   * Say which machine is being started or resumed for each piece of
   * waiting work (ADR 0349), and for the rest that none is: the host that
   * makes machines calls it after it planned. Only what changed is written.
   */
  async setMachines(args: {
    tenantId: string;
    machines: ReadonlyMap<string, PlacementWaitMachine>;
  }): Promise<void> {
    const rows = await this.db
      .selectFrom("placement_waits")
      .select(["root_workload_id", "machine"])
      .where("tenant_id", "=", args.tenantId)
      .execute();
    for (const row of rows) {
      const next = args.machines.get(row.root_workload_id) ?? null;
      const current =
        PlacementWaitMachineSchema.safeParse(row.machine).data ?? null;
      if (current?.name === next?.name && current?.state === next?.state)
        continue;
      await this.db
        .updateTable("placement_waits")
        .set({ machine: next ? JSON.stringify(next) : null })
        .where("root_workload_id", "=", row.root_workload_id)
        .execute();
    }
  }

  /**
   * A machine came online: every wait of the tenant is tried again now,
   * on whichever replica's sweep finds it first.
   */
  async wake(args: { tenantId: string }): Promise<void> {
    await this.db
      .updateTable("placement_waits")
      .set({ retry_at: sql<Date>`now()` })
      .where("tenant_id", "=", args.tenantId)
      .where("retry_at", ">", sql<Date>`now()`)
      .execute();
  }
}

const waitColumns = [
  "root_workload_id",
  "environment_name",
  "reason",
  "machine",
  "unfit",
  sql<boolean>`retry_at <= now()`.as("due"),
  sql<boolean>`coalesce(expires_at <= now(), false)`.as("expired"),
  sql<
    number | null
  >`round(extract(epoch from (expires_at - waiting_since)) / 60)::int`.as(
    "limit_minutes",
  ),
] as const;

function waitFromRow(row: {
  root_workload_id: string;
  environment_name: string;
  reason: string;
  machine: unknown;
  unfit: string | null;
  due: boolean;
  expired: boolean;
  limit_minutes: number | null;
}): PlacementWait {
  const machine = PlacementWaitMachineSchema.safeParse(row.machine).data;
  return {
    ...(machine ? { machine } : {}),
    ...(row.unfit ? { unfit: row.unfit } : {}),
    rootWorkloadId: row.root_workload_id,
    environmentName: row.environment_name,
    reason: row.reason === "unavailable" ? "unavailable" : "capacity",
    due: row.due,
    expired: row.expired,
    limitMinutes: row.limit_minutes === null ? null : Number(row.limit_minutes),
  };
}
