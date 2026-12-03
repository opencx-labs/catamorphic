import type { DB } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import { type Kysely, type Selectable, sql } from "kysely";
import { type Identity, projectPrincipalIdentity } from "../identity.js";
import {
  allocationSandboxProvider,
  withAllocationSandboxPolicy,
} from "./allocation-sandbox-provider.js";
import {
  CacheFillRefusedError,
  type CacheFillsService,
} from "./cache-fills.js";
import { machineCopies, queueMachineFill } from "./cache-mounts.js";
import type { ExecutionAllocationsService } from "./execution-allocations-service.js";
import {
  admissionPolicy,
  type ExecutionEnvironmentsService,
} from "./execution-environments-service.js";
import { EnvironmentCapacityError } from "./worker-capacity.js";

const tracer = getTracer("@catamorphic/core");

/** Tries of one preparation's image step, counting runs a lost replica left. */
export const MACHINE_PREPARATION_ATTEMPTS = 3;

/** How long a replica holds an image step without renewing its claim. */
const CLAIM_MS = 2 * 60_000;

/** A preparation whose machine took no work for this long fails. */
const QUEUE_LIMIT_MINUTES = 60;

/**
 * How often a prepared machine's image is used again, by making a sandbox
 * of it: a machine removes an image none of its sandboxes was made from for
 * a day it ran (ADR 0336), and a spare makes none until it is handed over.
 */
export const MACHINE_PREPARATION_REFRESH_HOURS = 8;

/** Image steps one pass starts, and preparations one pass settles. */
const CLAIM_LIMIT = 8;
const SETTLE_LIMIT = 200;

type PreparationRow = Selectable<DB["machine_preparations"]>;

/**
 * An image step one pass claimed, and the Allocations earlier runs of the
 * preparation still held, released with the claim.
 */
interface ClaimedStep {
  row: PreparationRow;
  earlier: Array<{ id: string; sandboxProviderId: string | null }>;
}

/** A machine's preparation for one Environment (ADR 0360). */
export interface MachinePreparationState {
  id: string;
  project: string;
  environment: string;
  /** The machine, by its node id. */
  machine: string;
  /**
   * `queued`: waits for its machine. `running`: its image is being built
   * or pulled, or its caches filled. `succeeded`: the image is on the
   * machine and every cache has a copy there. `failed`: see `error`.
   */
  status: "queued" | "running" | "succeeded" | "failed";
  /** The published revision it prepared from; null until it starts. */
  commit: string | null;
  /** The caches that revision declares. */
  caches: string[];
  /** When a sandbox of the Environment's image was last made there. */
  imageAt: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

const STATUSES: readonly MachinePreparationState["status"][] = [
  "queued",
  "running",
  "succeeded",
  "failed",
];

function cachesOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : [];
}

export function preparationStateOf(
  row: PreparationRow,
): MachinePreparationState {
  return {
    id: row.id,
    project: row.project_id,
    environment: row.environment_name,
    machine: row.worker_node_id,
    status: STATUSES.find((status) => status === row.status) ?? "queued",
    commit: row.commit_sha,
    caches: cachesOf(row.caches),
    imageAt: row.image_at?.toISOString() ?? null,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}

/**
 * Machines prepared for an Environment before any chat needs them (ADR
 * 0360): a sandbox of the Environment's image is made and removed on the
 * machine, so the image is built or pulled there, and each cache the
 * Environment declares is filled there (restored from the host's store
 * where it holds one). A preparation is the project's own trusted work, as
 * a fill is: it runs at a revision of `main` that went live, and nothing a
 * chat controls takes part. One row per project, Environment and machine,
 * claimed with `SKIP LOCKED`, so any replica runs it and asking again is
 * safe.
 */
export class MachinePreparationsService {
  /**
   * Image steps this process runs, so a host (or a test) can wait for them.
   * Replica memory (a): each is a step this replica claimed through its
   * renewed Postgres claim; if the replica dies the claim lapses and another
   * replica runs the step again.
   */
  private readonly running = new Set<Promise<void>>();

  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      cacheFills: Pick<
        CacheFillsService,
        "liveRevision" | "declaredAt" | "requireMachine"
      >;
      executionEnvironments: ExecutionEnvironmentsService;
      executionAllocations: ExecutionAllocationsService;
      /** How often a running step renews its claim; a quarter of it by default. */
      claimRenewMs?: number;
    },
  ) {}

  /**
   * Prepare `machine` for `environment`: join the preparation under way,
   * start one, or start a failed one again. A machine already prepared
   * answers as it is. `commit`, when given, must be a revision of `main`
   * that went live; the published `main` otherwise.
   */
  async request(args: {
    identity: Identity;
    projectId: string;
    environment: string;
    /** The machine, by its node id. */
    machine: string;
    commit?: string;
  }): Promise<MachinePreparationState> {
    return withSpan(
      {
        tracer,
        name: "machine.prepare_request",
        attributes: {
          "catamorphic.project.id": args.projectId,
          "catamorphic.environment.name": args.environment,
          "catamorphic.worker.id": args.machine,
        },
      },
      async () => {
        const { tenantId } = args.identity;
        const commit = await this.deps.cacheFills.liveRevision({
          tenantId,
          projectId: args.projectId,
          ...(args.commit !== undefined ? { commit: args.commit } : {}),
        });
        const definition = await this.deps.cacheFills.declaredAt({
          tenantId,
          projectId: args.projectId,
          environment: args.environment,
          commit,
        });
        if (!definition)
          throw new CacheFillRefusedError(
            `The project declares no Environment '${args.environment}' at ${commit.slice(0, 12)}, the revision a machine would be prepared from`,
          );
        // As a fill is: only a machine that takes this project's work.
        await this.deps.cacheFills.requireMachine({
          tenantId,
          projectId: args.projectId,
          machine: args.machine,
        });
        const named = args.commit !== undefined ? commit : null;
        const started = await this.deps.db
          .insertInto("machine_preparations")
          .values({
            tenant_id: tenantId,
            project_id: args.projectId,
            environment_name: args.environment,
            worker_node_id: args.machine,
            commit_sha: named,
          })
          .onConflict((conflict) =>
            conflict
              .columns(["project_id", "environment_name", "worker_node_id"])
              // A failed one starts again; any other is joined as it is.
              .doUpdateSet({
                status: "queued",
                commit_sha: named,
                attempts: 0,
                error: null,
                retry_at: null,
                claimed_until: null,
                queued_at: sql<Date>`now()`,
                finished_at: null,
              })
              .where("machine_preparations.status", "=", "failed"),
          )
          .returningAll()
          .executeTakeFirst();
        if (started) return preparationStateOf(started);
        const existing = await this.deps.db
          .selectFrom("machine_preparations")
          .selectAll()
          .where("project_id", "=", args.projectId)
          .where("environment_name", "=", args.environment)
          .where("worker_node_id", "=", args.machine)
          .executeTakeFirstOrThrow();
        return preparationStateOf(existing);
      },
    );
  }

  /** The preparations of a tenant's machines, or of one project's. */
  async list(args: {
    tenantId: string;
    projectId?: string;
  }): Promise<MachinePreparationState[]> {
    const rows = await this.deps.db
      .selectFrom("machine_preparations")
      .selectAll()
      .where("tenant_id", "=", args.tenantId)
      .$if(args.projectId !== undefined, (query) =>
        query.where("project_id", "=", args.projectId ?? ""),
      )
      .orderBy("created_at")
      .execute();
    return rows.map(preparationStateOf);
  }

  /**
   * A machine was reset or is gone (ADR 0349): nothing of a preparation is
   * left on it. Its next connection is prepared anew by whoever asks.
   */
  async forgetMachine(args: { machine: string }): Promise<void> {
    await this.deps.db
      .deleteFrom("machine_preparations")
      .where("worker_node_id", "=", args.machine)
      .execute();
  }

  /**
   * One pass: fail preparations that waited too long, start the image
   * steps that are due on this replica, and settle those whose caches were
   * filled. Steps run in the background; {@link drain} waits for them.
   */
  async dispatch(): Promise<number> {
    await this.expire();
    const claimed = await this.claim();
    for (const step of claimed) {
      const run = this.run(step)
        .catch((error: unknown) =>
          console.warn(
            `[catamorphic] Machine preparation ${step.row.id} failed`,
            error,
          ),
        )
        .finally(() => this.running.delete(run));
      this.running.add(run);
    }
    await this.settle();
    return claimed.length;
  }

  /** Wait for the image steps this process runs. */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }

  private async expire(): Promise<void> {
    const expired = await this.deps.db
      .updateTable("machine_preparations")
      .set({
        status: "failed",
        error: `Its machine took no work for ${QUEUE_LIMIT_MINUTES} minutes`,
        finished_at: sql<Date>`now()`,
        claimed_until: null,
      })
      .where("status", "=", "queued")
      .where(
        sql<boolean>`queued_at < now() - make_interval(mins => ${QUEUE_LIMIT_MINUTES})`,
      )
      .returning(["id", "tenant_id"])
      .execute();
    // A preparation that ends waiting holds nothing (ADR 0366): what a run
    // of it left before it went back to the queue goes with it.
    for (const row of expired)
      await this.deps.executionAllocations.releaseRooted({
        tenantId: row.tenant_id,
        rootWorkloadId: row.id,
      });
  }

  /**
   * Claim due image steps: queued preparations, running ones whose replica
   * stopped renewing, and prepared ones whose image was last used long ago.
   * A claim gives back in the same transaction whatever an earlier run of
   * the preparation still holds (ADR 0366).
   */
  private async claim(): Promise<ClaimedStep[]> {
    return this.deps.db.transaction().execute(async (trx) => {
      const due = await trx
        .selectFrom("machine_preparations")
        .selectAll()
        .where((eb) => {
          const ready = eb.or([
            eb("retry_at", "is", null),
            eb("retry_at", "<=", sql<Date>`now()`),
          ]);
          const unclaimed = eb.or([
            eb("claimed_until", "is", null),
            eb("claimed_until", "<", sql<Date>`now()`),
          ]);
          return eb.or([
            eb.and([eb("status", "=", "queued"), ready]),
            eb.and([
              eb("status", "=", "running"),
              eb("claimed_until", "<", sql<Date>`now()`),
            ]),
            eb.and([
              eb("status", "=", "succeeded"),
              eb(
                "image_at",
                "<",
                sql<Date>`now() - make_interval(hours => ${MACHINE_PREPARATION_REFRESH_HOURS})`,
              ),
              ready,
              unclaimed,
            ]),
          ]);
        })
        .orderBy("queued_at")
        .limit(CLAIM_LIMIT)
        .forUpdate()
        .skipLocked()
        .execute();
      const claimed: ClaimedStep[] = [];
      for (const row of due) {
        const refresh = row.status === "succeeded";
        if (!refresh && row.attempts >= MACHINE_PREPARATION_ATTEMPTS) {
          // What its last run left on the machine goes too (ADR 0366): the
          // machine's cleanup destroys a released Allocation's sandbox and
          // gives its reservation back.
          await this.deps.executionAllocations.releaseRooted({
            tenantId: row.tenant_id,
            rootWorkloadId: row.id,
            transaction: trx,
          });
          await trx
            .updateTable("machine_preparations")
            .set({
              status: "failed",
              error:
                row.error ??
                `Its replica stopped ${MACHINE_PREPARATION_ATTEMPTS} times while it ran`,
              finished_at: sql<Date>`now()`,
              claimed_until: null,
            })
            .where("id", "=", row.id)
            .execute();
          continue;
        }
        const updated = await trx
          .updateTable("machine_preparations")
          .set({
            ...(refresh
              ? {}
              : {
                  status: "running",
                  attempts: row.attempts + 1,
                  started_at: sql<Date>`now()`,
                }),
            claimed_until: sql<Date>`now() + make_interval(secs => ${CLAIM_MS / 1000})`,
            retry_at: null,
          })
          .where("id", "=", row.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        const earlier = await this.deps.executionAllocations.releaseRooted({
          tenantId: row.tenant_id,
          rootWorkloadId: row.id,
          transaction: trx,
        });
        claimed.push({ row: updated, earlier });
      }
      return claimed;
    });
  }

  /** Run one claimed image step to its end. */
  private async run(step: ClaimedStep): Promise<void> {
    const { row } = step;
    // The row as this run claimed it: an attempt another replica took
    // over counts on, so a run that stalled neither renews its successor's
    // claim nor writes over what that run records.
    const mine = () =>
      this.deps.db
        .updateTable("machine_preparations")
        .where("id", "=", row.id)
        .where("status", "=", row.status)
        .where("attempts", "=", row.attempts)
        .where("claimed_until", "is not", null);
    const lost = new AbortController();
    const renew = setInterval(
      () => {
        void mine()
          .set({
            claimed_until: sql<Date>`now() + make_interval(secs => ${CLAIM_MS / 1000})`,
          })
          .executeTakeFirst()
          .then((result) => {
            if (Number(result.numUpdatedRows) === 0)
              lost.abort(
                new Error("This preparation's claim moved to another run"),
              );
          })
          .catch(() => {});
      },
      this.deps.claimRenewMs ?? CLAIM_MS / 4,
    );
    renew.unref?.();
    try {
      await withSpan(
        {
          tracer,
          name: "machine.prepare",
          attributes: {
            "catamorphic.project.id": row.project_id,
            "catamorphic.environment.name": row.environment_name,
            "catamorphic.worker.id": row.worker_node_id,
          },
        },
        async () => {
          const outcome = await this.image({
            row,
            earlier: step.earlier,
            signal: lost.signal,
          });
          lost.signal.throwIfAborted();
          if ("later" in outcome) {
            // Its machine is not there for it now: it waits its turn again.
            await mine()
              .set({
                // A prepared machine stays prepared: only its image's
                // next use waits.
                ...(row.status === "succeeded"
                  ? {}
                  : {
                      status: "queued",
                      attempts: Math.max(0, row.attempts - 1),
                      error: outcome.later,
                    }),
                claimed_until: null,
                retry_at: sql<Date>`now() + make_interval(secs => ${backoffSeconds(row.attempts)})`,
              })
              .execute();
            return;
          }
          await mine()
            .set({
              image_at: sql<Date>`now()`,
              commit_sha: outcome.commit,
              caches: JSON.stringify(outcome.caches),
              claimed_until: null,
              error: null,
            })
            .execute();
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await mine()
        .set({
          status: "failed",
          error: message.slice(-4_000),
          finished_at: sql<Date>`now()`,
          claimed_until: null,
        })
        .execute();
    } finally {
      clearInterval(renew);
      // However this run ended, an image step keeps nothing on its machine
      // (ADR 0366): its sandbox was only made to bring the image there.
      await this.releaseEnded(row).catch((error: unknown) =>
        console.warn(
          `[catamorphic] Could not release what machine preparation ${row.id} held`,
          error,
        ),
      );
    }
    await this.settle({ id: row.id }).catch(() => {});
  }

  /**
   * The image step: a sandbox of the Environment's image, as its live
   * revision declares it, made and removed on the machine in an Allocation
   * of its own. It mounts nothing and runs nothing. Answers the revision
   * and the caches it declares, or why the machine could not take it yet.
   */
  private async image(args: {
    row: PreparationRow;
    /** What its claim released of earlier runs, to remove there. */
    earlier: ClaimedStep["earlier"];
    signal: AbortSignal;
  }): Promise<{ commit: string; caches: string[] } | { later: string }> {
    const { row, signal } = args;
    const node = row.worker_node_id;
    const identity = projectPrincipalIdentity({
      tenantId: row.tenant_id,
      projectId: row.project_id,
      environment: row.environment_name,
    });
    const commit = await this.deps.cacheFills.liveRevision({
      tenantId: row.tenant_id,
      projectId: row.project_id,
      // A refresh keeps the revision it prepared from only while it is live.
      ...(row.commit_sha && row.status !== "succeeded"
        ? { commit: row.commit_sha }
        : {}),
    });
    const definition = await this.deps.cacheFills.declaredAt({
      tenantId: row.tenant_id,
      projectId: row.project_id,
      environment: row.environment_name,
      commit,
    });
    if (!definition)
      throw new CacheFillRefusedError(
        `The project declares no Environment '${row.environment_name}' at ${commit.slice(0, 12)}, the live revision a machine is prepared from`,
      );
    const caches = Object.keys(definition.caches ?? {}).sort();
    const workload = definition.workloads.includes("agent")
      ? "agent"
      : "workflow";
    const placed = await this.deps.executionEnvironments
      .admitOrWait({
        identity,
        projectId: row.project_id,
        owner: null,
        environment: row.environment_name,
        workerNodeId: node,
        requirements: { workload },
        commit,
        // The project's own trusted work, placed as a fill is: a machine
        // for one of the project's chat keys takes it too.
        fill: { storageMb: 0 },
        always: true,
      })
      .catch((error: unknown) => ({
        error: error instanceof Error ? error : new Error(String(error)),
      }));
    if (!("admission" in placed)) return { later: placed.error.message };
    const { admission } = placed;
    const machine = admission.runtime.sandboxProvider;
    if (admission.runtime.workerNodeId !== node || !machine)
      return { later: "Its machine is not available to this Environment now" };
    const image = admission.sandbox.image;
    // The machine's own image needs no preparing.
    if (!image) return { commit, caches };
    // The sandbox an earlier run left; the machine's own cleanup destroys
    // a released Allocation's sandbox too.
    for (const { sandboxProviderId } of args.earlier)
      if (sandboxProviderId)
        await machine.destroySandbox(sandboxProviderId).catch(() => {});
    const policy = admissionPolicy({ admission, connections: [] });
    const allocation = await this.deps.executionAllocations
      .create({
        identity,
        projectId: row.project_id,
        environmentName: row.environment_name,
        workloadKind: workload,
        rootWorkloadId: row.id,
        workerNodeId: node,
        policy: {
          ...policy,
          // The image alone: none of the Environment's volumes or caches.
          sandbox: {
            image,
            ...(admission.sandbox.containers ? { containers: true } : {}),
            ...(admission.sandbox.egress
              ? { egress: admission.sandbox.egress }
              : {}),
          },
        },
      })
      .catch((error: unknown) => {
        if (error instanceof EnvironmentCapacityError) return error;
        throw error;
      });
    if (allocation instanceof EnvironmentCapacityError)
      return { later: allocation.message };
    await this.deps.db
      .updateTable("machine_preparations")
      .set({ allocation_id: allocation.id })
      .where("id", "=", row.id)
      .execute();
    const guarded =
      allocation.policy.binding.trust === "managed"
        ? allocationSandboxProvider({
            db: this.deps.db,
            allocation,
            provider: machine,
            ...(admission.runtime.workerLeaseToken
              ? { workerLeaseToken: admission.runtime.workerLeaseToken }
              : {}),
          })
        : withAllocationSandboxPolicy({
            db: this.deps.db,
            allocation,
            provider: machine,
          });
    let sandboxId: string | undefined;
    try {
      signal.throwIfAborted();
      const handle = await guarded.createSandbox({
        labels: { purpose: "machine-prepare", projectId: row.project_id },
      });
      sandboxId = handle.providerId;
      // The machine's cleanup finds it by its Allocation.
      await this.deps.db
        .updateTable("execution_allocations")
        .set({ sandbox_provider_id: handle.providerId })
        .where("id", "=", allocation.id)
        .where("sandbox_provider_id", "is", null)
        .execute();
      signal.throwIfAborted();
      return { commit, caches };
    } finally {
      if (sandboxId)
        await machine
          .destroySandbox(sandboxId)
          .catch((error: unknown) =>
            console.warn(
              `[catamorphic] Could not remove preparation sandbox ${sandboxId}`,
              error,
            ),
          );
      await this.deps.executionAllocations
        .release({ identity, allocationId: allocation.id, reason: "retired" })
        .catch(() => {});
    }
  }

  /**
   * Give back what a preparation holds once no run holds its claim (ADR
   * 0366): its step ended, however it ended, or the row is gone. While
   * another run holds the claim, what is rooted at the preparation is that
   * run's, and is left to it.
   */
  private async releaseEnded(
    row: Pick<PreparationRow, "id" | "tenant_id">,
  ): Promise<void> {
    const current = await this.deps.db
      .selectFrom("machine_preparations")
      .select("claimed_until")
      .where("id", "=", row.id)
      .executeTakeFirst();
    if (current?.claimed_until) return;
    await this.deps.executionAllocations.releaseRooted({
      tenantId: row.tenant_id,
      rootWorkloadId: row.id,
    });
  }

  /**
   * Settle preparations whose image is on their machine: one succeeds once
   * every cache its revision declares has a copy there, fails when a cache's
   * fill failed, and otherwise queues the fills it still needs. A prepared
   * machine that lost a copy is being prepared again, and one that failed
   * for a cache is prepared once a later fill (the project's schedule)
   * gave it that copy.
   */
  private async settle(only?: { id: string }): Promise<void> {
    const rows = await this.deps.db
      .selectFrom("machine_preparations")
      .selectAll()
      .where("status", "in", ["running", "succeeded", "failed"])
      .where("image_at", "is not", null)
      .where((eb) =>
        eb.or([
          eb("status", "=", "succeeded"),
          eb("claimed_until", "is", null),
        ]),
      )
      .$if(only !== undefined, (query) =>
        query.where("id", "=", only?.id ?? ""),
      )
      .orderBy("queued_at")
      .limit(SETTLE_LIMIT)
      .execute();
    for (const row of rows) await this.settleOne(row);
  }

  private async settleOne(row: PreparationRow): Promise<void> {
    const { db } = this.deps;
    const node = row.worker_node_id;
    const caches = cachesOf(row.caches);
    const copies =
      caches.length > 0
        ? await machineCopies({
            db,
            projectId: row.project_id,
            environment: row.environment_name,
            node,
          })
        : new Map<string, unknown>();
    const missing = caches.filter((name) => !copies.has(name));
    const current = db
      .updateTable("machine_preparations")
      .where("id", "=", row.id)
      .where("status", "=", row.status);
    if (row.status === "failed") {
      // It asks for nothing by itself; a fill someone else asked for may
      // have given it what it lacked.
      if (missing.length === 0)
        await current
          .set({
            status: "succeeded",
            finished_at: sql<Date>`now()`,
            error: null,
          })
          .execute();
      return;
    }
    const failures: string[] = [];
    for (const cache of missing) {
      const latest = await db
        .selectFrom("environment_cache_fills")
        .select(["status", "error", "finished_at"])
        .where("project_id", "=", row.project_id)
        .where("environment_name", "=", row.environment_name)
        .where("cache_name", "=", cache)
        .where("worker_node_id", "=", node)
        .orderBy("created_at", "desc")
        .limit(1)
        .executeTakeFirst();
      if (latest?.status === "queued" || latest?.status === "running") continue;
      // A fill that failed since this preparation began is its failure.
      if (
        row.status === "running" &&
        latest?.status === "failed" &&
        latest.finished_at &&
        row.started_at &&
        latest.finished_at >= row.started_at
      ) {
        failures.push(
          `Cache '${cache}' could not be filled: ${latest.error ?? "its fill failed"}`,
        );
        continue;
      }
      await queueMachineFill({
        db,
        tenantId: row.tenant_id,
        projectId: row.project_id,
        environment: row.environment_name,
        cache,
        node,
        // Whatever is current: the store's newest archive, else a fill of
        // the live revision.
        commit: null,
        reason: "prepare",
        onlyWhenIdle: true,
      });
    }
    if (failures.length > 0) {
      await current
        .set({
          status: "failed",
          error: failures.join("\n").slice(-4_000),
          finished_at: sql<Date>`now()`,
        })
        .execute();
      return;
    }
    if (missing.length === 0 && row.status === "running")
      await current
        .set({
          status: "succeeded",
          finished_at: sql<Date>`now()`,
          error: null,
        })
        .execute();
    if (missing.length > 0 && row.status === "succeeded")
      await current
        .set({
          status: "running",
          started_at: sql<Date>`now()`,
          finished_at: null,
        })
        .execute();
  }
}

/** Seconds before a preparation its machine could not take is tried again. */
function backoffSeconds(attempts: number): number {
  return Math.min(300, 15 * 2 ** Math.min(attempts, 4));
}
