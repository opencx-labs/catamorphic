import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { FsBackend, FsRemoteBackend, ProjectManager } from "@catamorphic/git";
import type {
  EnvironmentBinding,
  EnvironmentProvider,
  SandboxProvider,
} from "@catamorphic/sandbox";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CatamorphicCore } from "../core.js";
import type { Identity } from "../identity.js";
import { cleanupWorkerAllocations } from "../services/allocation-sandbox-provider.js";
import { MemoryCredentialVault } from "../services/credential-vault.js";
import { ExecutionJobsService } from "../services/execution-jobs-service.js";
import { toJson } from "../services/run-coordinator.js";
import { wakeStoppedAllocation } from "../services/stopped-workspaces.js";
import { WorkerNodesService } from "../services/worker-nodes-service.js";

/**
 * Losing a disposable machine (ADR 0190): its workflow runs move to a live
 * node with their jobs, its chats' workspaces are released for readmission,
 * and the node row goes once nothing active is left on it.
 */

const schema = `recovery_${randomUUID().replaceAll("-", "")}`;
const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL })
  : undefined;
const db = pool ? createDatabase({ pool, schema }) : undefined;
/** Connections of their own, named so a lock wait counts only theirs. */
const tagged: Array<ReturnType<typeof createDatabase>> = [];
function taggedDatabase(name: string) {
  const connection = createDatabase({
    pool: new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      application_name: name,
      max: 2,
    }),
    schema,
  });
  tagged.push(connection);
  return connection;
}
async function waitingOnLock(name: string): Promise<number> {
  if (!db) return 0;
  const result = await sql<{ waiting: number }>`SELECT count(*)::int AS waiting
    FROM pg_stat_activity
    WHERE application_name = ${name} AND wait_event_type = 'Lock'`.execute(db);
  return result.rows[0]?.waiting ?? 0;
}
const authorityId = "recovery-test";
const identity: Identity = {
  tenantId: randomUUID(),
  externalUserId: "recovery-member",
};
const projectId = randomUUID();
const DEPARTED = "departed-member";
let root = "";
let core: CatamorphicCore | undefined;
let nodes: WorkerNodesService | undefined;

const descriptor = (id: string): EnvironmentBinding => ({
  id,
  label: id,
  trust: "managed",
  isolation: "process",
  workloads: ["agent", "workflow"],
  agentTopologies: ["controller"],
  capabilities: [],
  resources: {},
  labels: { node: id, plane: "control" },
});

/** Places work on the first live node, as a host's provider would. */
function nodeProvider(service: WorkerNodesService): EnvironmentProvider {
  return {
    get: async ({ tenantId, allocationBindingId, workerNodeId }) => {
      const live = (await service.list({ tenantId, authorityId })).filter(
        (node) =>
          node.available &&
          (!allocationBindingId || node.id === allocationBindingId) &&
          (!workerNodeId || node.id === workerNodeId),
      );
      const chosen = live[0];
      return chosen
        ? {
            kind: "placed",
            binding: { descriptor: chosen.descriptor, workerNodeId: chosen.id },
          }
        : { kind: "absent" };
    },
  };
}

beforeAll(async () => {
  if (!db) return;
  await migrateToLatest({ db, schema });
  root = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-recovery-"));
  const projectManager = new ProjectManager(
    new FsBackend(path.join(root, "dev")),
    new FsRemoteBackend(path.join(root, "remote")),
  );
  await db
    .insertInto("tenants")
    .values({ id: identity.tenantId, name: "Recovery" })
    .execute();
  await db
    .insertInto("projects")
    .values({ id: projectId, tenant_id: identity.tenantId, name: "Recovery" })
    .execute();
  const repo = await projectManager.create(identity.tenantId, projectId, {
    name: "recovery",
    externalUserId: identity.externalUserId,
    initialFiles: {
      ".work/project.json": JSON.stringify({
        environments: {
          default: {
            workloads: ["agent", "workflow"],
            connections: {
              directory: {
                provider: "fixture",
                principal: "service",
                service: "directory",
                capabilities: ["read"],
              },
            },
          },
        },
      }),
    },
  });
  await repo.dispose();
  nodes = new WorkerNodesService(db);
  core = new CatamorphicCore({
    db,
    projectManager,
    environmentProvider: nodeProvider(nodes),
    credentialVault: new MemoryCredentialVault(),
    connectionProviders: [
      {
        kind: "fixture",
        displayName: "Fixture",
        beginAuthorization: async () => ({
          challenge: { kind: "url", url: "https://fixture.invalid" },
        }),
        completeAuthorization: async () => ({
          material: new Uint8Array(),
          account: {},
          scopes: [],
          capabilities: ["read"],
        }),
        invoke: async () => null,
      },
    ],
    // The host's member resolver: someone who left may run nothing.
    resolveMemberIdentity: async ({ tenantId, externalUserId }) =>
      externalUserId === DEPARTED ? null : { tenantId, externalUserId },
  });
});

afterAll(async () => {
  await Promise.all(tagged.splice(0).map((connection) => connection.destroy()));
  await db?.schema.dropSchema(schema).cascade().execute();
  await db?.destroy();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function register(
  authority = authorityId,
): Promise<{ id: string; token: string }> {
  if (!nodes) throw new Error("Database required");
  const id = `node.${randomUUID()}`;
  return nodes.register({
    tenantId: identity.tenantId,
    authorityId: authority,
    descriptor: descriptor(id),
    defaults: { cpuMillis: 1000, memoryMb: 1024 },
    disposable: true,
  });
}

/** Earlier tests' nodes stop taking work (but are not lost yet). */
async function quietOthers(): Promise<void> {
  await db
    ?.updateTable("worker_nodes")
    .set({ lease_expires_at: sql<Date>`now() - interval '1 second'` })
    .where("authority_id", "=", authorityId)
    .where("lease_expires_at", ">", sql<Date>`now()`)
    .execute();
}

/** The node's process died this long ago: nothing renews its lease. */
async function lapse(nodeId: string, seconds: number): Promise<void> {
  await db
    ?.updateTable("worker_nodes")
    .set({
      lease_expires_at: sql<Date>`now() - make_interval(secs => ${seconds})`,
    })
    .where("id", "=", nodeId)
    .execute();
}

/** A waiting run (with a child sharing its Allocation) and a chat on a node. */
async function placeWork(args: {
  nodeId: string;
  environment?: string;
  status?: string;
  owner?: string;
}): Promise<{ runId: string; childId: string; allocationId: string }> {
  if (!core || !db) throw new Error("Database required");
  const runId = randomUUID();
  const childId = randomUUID();
  const allocation = await core.executionAllocations.create({
    identity,
    projectId,
    environmentName: args.environment ?? "default",
    workloadKind: "workflow",
    rootWorkloadId: runId,
    workerNodeId: args.nodeId,
    policy: {
      binding: descriptor(args.nodeId),
      requirements: { workload: "workflow" },
    },
  });
  const run = {
    project_id: projectId,
    workflow_name: "approve",
    provenance: {},
    status: "waiting",
    allocation_id: allocation.id,
    external_user_id: args.owner ?? identity.externalUserId,
  };
  await db
    .insertInto("workflow_runs")
    .values({ ...run, id: runId, status: args.status ?? "waiting" })
    .execute();
  // The root waits on a child run, which shares its Allocation.
  const step = await db
    .insertInto("workflow_step_attempts")
    .values({
      run_id: runId,
      step_index: 0,
      step_node_id: "call-child",
      executor: "boundary",
      attempt: 1,
      status: "waiting",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("workflow_runs")
    .values({
      ...run,
      id: childId,
      parent_run_id: runId,
      parent_workflow_step_attempt_id: step.id,
    })
    .execute();
  await core.executionAllocations.create({
    identity,
    projectId,
    environmentName: "default",
    workloadKind: "agent",
    rootWorkloadId: randomUUID(),
    workerNodeId: args.nodeId,
    policy: {
      binding: descriptor(args.nodeId),
      requirements: { workload: "agent" },
    },
  });
  return { runId, childId, allocationId: allocation.id };
}

it.skipIf(!db)(
  "moves a lost node's runs to a live node, releases its chats, and deletes it",
  async () => {
    if (!core || !db || !nodes) return;
    const lost = await register();
    const live = await register();
    const work = await placeWork({ nodeId: lost.id });
    const job = await new ExecutionJobsService(db).enqueue({
      tenantId: identity.tenantId,
      kind: "durable_boundary",
      payload: {},
      workflowRunId: work.childId,
    });
    const claimOn = (lease: { id: string; token: string }) =>
      new ExecutionJobsService(db, lease).claim({
        workerId: `test:${lease.id}`,
        kinds: ["durable_boundary"],
      });

    // Only the node holding a run's Allocation claims its jobs.
    expect(await claimOn(live)).toEqual([]);
    // Within the grace period a lapsed lease is not yet a lost machine.
    await lapse(lost.id, 5);
    expect(
      (await core.nodeRecovery.recoverLostNodes({ authorityId })).nodes,
    ).toBe(0);

    await lapse(lost.id, 300);
    const result = await core.nodeRecovery.recoverLostNodes({ authorityId });
    expect(result).toMatchObject({
      nodes: 1,
      movedRuns: 1,
      releasedChats: 1,
      failedRuns: 0,
      waitingRuns: 0,
      deletedNodes: 1,
    });
    const runs = await db
      .selectFrom("workflow_runs as run")
      .innerJoin(
        "execution_allocations as allocation",
        "allocation.id",
        "run.allocation_id",
      )
      .select([
        "run.id",
        "allocation.worker_node_id",
        "allocation.status",
        "allocation.binding_id",
      ])
      .where("run.id", "in", [work.runId, work.childId])
      .execute();
    expect(runs).toHaveLength(2);
    for (const run of runs)
      expect(run).toMatchObject({
        worker_node_id: live.id,
        binding_id: live.id,
        status: "active",
      });
    const retired = await db
      .selectFrom("execution_allocations")
      .select(["status", "release_reason", "capacity_released_at"])
      .where("worker_node_id", "=", lost.id)
      .execute();
    expect(retired).toHaveLength(2);
    for (const allocation of retired) {
      expect(allocation).toMatchObject({
        status: "released",
        release_reason: "node_lost",
      });
      expect(allocation.capacity_released_at).not.toBeNull();
    }
    expect(
      await db
        .selectFrom("worker_nodes")
        .select("id")
        .where("id", "=", lost.id)
        .executeTakeFirst(),
    ).toBeUndefined();
    // The live node now claims the moved run's job.
    expect((await claimOn(live)).map((claimed) => claimed.id)).toEqual([
      job.id,
    ]);
    // A second pass has nothing left to do.
    expect(
      (await core.nodeRecovery.recoverLostNodes({ authorityId })).nodes,
    ).toBe(0);
  },
  30_000,
);

it.skipIf(!db)(
  "recovers a released node at once, and waits while no machine can take its runs",
  async () => {
    if (!core || !db || !nodes) return;
    // Every other node is gone: nothing can take the work yet.
    await db
      .updateTable("worker_nodes")
      .set({ lease_expires_at: sql<Date>`now() - interval '1 second'` })
      .where("authority_id", "=", authorityId)
      .execute();
    const stopped = await register();
    const work = await placeWork({ nodeId: stopped.id });
    await nodes.release({ lease: stopped });
    const node = await db
      .selectFrom("worker_nodes")
      .select("enabled")
      .where("id", "=", stopped.id)
      .executeTakeFirstOrThrow();
    // Releasing a disposable node retires it for good.
    expect(node.enabled).toBe(false);
    const waiting = await core.nodeRecovery.recoverLostNodes({
      authorityId,
      nodeIds: [stopped.id],
    });
    expect(waiting).toMatchObject({
      nodes: 1,
      movedRuns: 0,
      waitingRuns: 1,
      releasedChats: 1,
      deletedNodes: 0,
    });

    const replacement = await register();
    const moved = await core.nodeRecovery.recoverLostNodes({
      authorityId,
      nodeIds: [stopped.id],
    });
    expect(moved).toMatchObject({ movedRuns: 1, deletedNodes: 1 });
    const run = await db
      .selectFrom("workflow_runs as run")
      .innerJoin(
        "execution_allocations as allocation",
        "allocation.id",
        "run.allocation_id",
      )
      .select("allocation.worker_node_id")
      .where("run.id", "=", work.runId)
      .executeTakeFirstOrThrow();
    expect(run.worker_node_id).toBe(replacement.id);
  },
  30_000,
);

it.skipIf(!db)(
  "fails a run tree its Environment can no longer place",
  async () => {
    if (!core || !db) return;
    const lost = await register();
    await register();
    const work = await placeWork({ nodeId: lost.id, environment: "removed" });
    await lapse(lost.id, 300);
    const result = await core.nodeRecovery.recoverLostNodes({
      authorityId,
      nodeIds: [lost.id],
    });
    expect(result).toMatchObject({ failedRuns: 1, deletedNodes: 1 });
    const runs = await db
      .selectFrom("workflow_runs")
      .select(["status", "error"])
      .where("id", "in", [work.runId, work.childId])
      .execute();
    for (const run of runs) {
      expect(run.status).toBe("failed");
      expect(run.error).toContain("Environment 'removed' is not declared");
    }
    const allocation = await db
      .selectFrom("execution_allocations")
      .select(["status", "release_reason"])
      .where("id", "=", work.allocationId)
      .executeTakeFirstOrThrow();
    expect(allocation).toEqual({
      status: "released",
      release_reason: "node_lost",
    });
  },
  30_000,
);

it.skipIf(!db)(
  "two concurrent passes move a run once",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lost = await register();
    const live = await register();
    const work = await placeWork({ nodeId: lost.id });
    await lapse(lost.id, 300);
    const passes = await Promise.all([
      core.nodeRecovery.recoverLostNodes({ authorityId, nodeIds: [lost.id] }),
      core.nodeRecovery.recoverLostNodes({ authorityId, nodeIds: [lost.id] }),
    ]);
    expect(passes.reduce((sum, pass) => sum + pass.movedRuns, 0)).toBe(1);
    const allocations = await db
      .selectFrom("execution_allocations")
      .select(["worker_node_id", "status"])
      .where("root_workload_id", "=", work.runId)
      .orderBy("created_at")
      .execute();
    expect(allocations).toEqual([
      { worker_node_id: lost.id, status: "released" },
      { worker_node_id: live.id, status: "active" },
    ]);
  },
  30_000,
);

it.skipIf(!db)(
  "a heartbeat waits behind a step that ends its run and releases the Allocation, without a deadlock",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const node = await register();
    const work = await placeWork({ nodeId: node.id });
    const renewing = `renewal-${randomUUID()}`;
    const jobs = new ExecutionJobsService(taggedDatabase(renewing), node);
    await jobs.enqueue({
      tenantId: identity.tenantId,
      kind: "durable_boundary",
      payload: {},
      workflowRunId: work.runId,
    });
    const [held] = await jobs.claim({
      workerId: "renewing-worker",
      kinds: ["durable_boundary"],
      leaseSeconds: 60,
    });
    if (!held?.leaseToken) throw new Error("The node claimed nothing");
    const leaseToken = held.leaseToken;
    let renewal: Promise<boolean> | undefined;
    // The coordinator's order when a step ends its run: it locks the job
    // row to prove ownership, then releases the run's Allocation.
    await db.transaction().execute(async (trx) => {
      await trx
        .selectFrom("execution_jobs")
        .select("id")
        .where("id", "=", held.id)
        .forUpdate()
        .execute();
      renewal = jobs.heartbeat({
        jobId: held.id,
        workerId: "renewing-worker",
        leaseToken,
        leaseGeneration: held.leaseGeneration,
      });
      await expect
        .poll(() => waitingOnLock(renewing), { timeout: 5_000 })
        .toBe(1);
      await trx
        .updateTable("execution_allocations")
        .set({ status: "released", released_at: new Date() })
        .where("id", "=", work.allocationId)
        .where("status", "=", "active")
        .execute();
    });
    // The waiting renewal completes from its own snapshot; the next one
    // finds the Allocation released and stops the job.
    expect(await renewal).toBe(true);
    expect(
      await jobs.heartbeat({
        jobId: held.id,
        workerId: "renewing-worker",
        leaseToken,
        leaseGeneration: held.leaseGeneration,
      }),
    ).toBe(false);
  },
  30_000,
);

it.skipIf(!db)(
  "a claim by id loses to a run being cancelled or failed instead of deadlocking with it",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const node = await register();
    const work = await placeWork({ nodeId: node.id });
    await new ExecutionJobsService(db, node).enqueue({
      tenantId: identity.tenantId,
      kind: "durable_boundary",
      payload: {},
      workflowRunId: work.runId,
    });
    const job = await db
      .selectFrom("execution_jobs")
      .select("id")
      .where("workflow_run_id", "=", work.runId)
      .executeTakeFirstOrThrow();
    const claiming = `claim-${randomUUID()}`;
    const driver = new ExecutionJobsService(taggedDatabase(claiming), node);
    let claim: Promise<unknown> | undefined;
    // The coordinator's order when it cancels or fails a run: it cancels
    // the run's open jobs, then releases the run's Allocation.
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("execution_jobs")
        .set({
          status: "canceled",
          leased_by: null,
          lease_token: null,
          heartbeat_at: null,
          lease_expires_at: null,
          completed_at: new Date(),
          updated_at: new Date(),
        })
        .where("workflow_run_id", "=", work.runId)
        .where("status", "in", ["pending", "running"])
        .execute();
      let settled = false;
      claim = driver.claimById({ jobId: job.id, workerId: "sync-driver" });
      claim.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      // A sync driver arrives mid-cancel: it either gives up on the locked
      // job at once or waits for it.
      await expect
        .poll(async () => settled || (await waitingOnLock(claiming)) > 0, {
          timeout: 5_000,
        })
        .toBe(true);
      await trx
        .updateTable("execution_allocations")
        .set({ status: "released", released_at: new Date() })
        .where("id", "=", work.allocationId)
        .where("status", "=", "active")
        .execute();
    });
    // Losing the race is a null, never an error.
    expect(await claim).toBeNull();
  },
  30_000,
);

it.skipIf(!db)(
  "a job still leased on the lost node is fenced from it and claimed once on the new one",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lost = await register();
    const live = await register();
    const work = await placeWork({ nodeId: lost.id });
    await new ExecutionJobsService(db).enqueue({
      tenantId: identity.tenantId,
      kind: "durable_boundary",
      payload: {},
      workflowRunId: work.runId,
    });
    const jobsOn = (lease: { id: string; token: string }) =>
      new ExecutionJobsService(db, lease);
    // The lost node's process claimed the job before it froze.
    const [held] = await jobsOn(lost).claim({
      workerId: "lost-worker",
      kinds: ["durable_boundary"],
      leaseSeconds: 600,
    });
    if (!held?.leaseToken) throw new Error("The lost node claimed nothing");
    await lapse(lost.id, 300);
    expect(
      (
        await core.nodeRecovery.recoverLostNodes({
          authorityId,
          nodeIds: [lost.id],
        })
      ).movedRuns,
    ).toBe(1);
    // The old holder can no longer extend its lease: its run moved away.
    expect(
      await jobsOn(lost).heartbeat({
        jobId: held.id,
        workerId: "lost-worker",
        leaseToken: held.leaseToken,
        leaseGeneration: held.leaseGeneration,
      }),
    ).toBe(false);
    // Nobody else claims it while the old lease stands.
    const claimOnLive = () =>
      jobsOn(live).claim({
        workerId: "live-worker",
        kinds: ["durable_boundary"],
      });
    expect(await claimOnLive()).toEqual([]);
    // Once that lease lapses, the job returns and only the new node takes it.
    await db
      .updateTable("execution_jobs")
      .set({ lease_expires_at: sql<Date>`now() - interval '1 second'` })
      .where("id", "=", held.id)
      .execute();
    await jobsOn(live).requeueExpired();
    expect((await claimOnLive()).map((claimed) => claimed.id)).toEqual([
      held.id,
    ]);
  },
  30_000,
);

it.skipIf(!db)(
  "fails an operator-paused run, and a run whose owner left, instead of holding them",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lost = await register();
    await register();
    const paused = await placeWork({
      nodeId: lost.id,
      environment: "removed",
      status: "paused",
    });
    const departed = await placeWork({ nodeId: lost.id, owner: DEPARTED });
    await lapse(lost.id, 300);
    const result = await core.nodeRecovery.recoverLostNodes({
      authorityId,
      nodeIds: [lost.id],
    });
    expect(result).toMatchObject({ failedRuns: 2, deletedNodes: 1 });
    const runs = await db
      .selectFrom("workflow_runs")
      .select(["id", "status", "error"])
      .where("id", "in", [paused.runId, departed.runId])
      .execute();
    expect(runs.map((run) => run.status)).toEqual(["failed", "failed"]);
    expect(runs.find((run) => run.id === departed.runId)?.error).toContain(
      "its owner may no longer run work",
    );
  },
  30_000,
);

it.skipIf(!db)(
  "takes the lost nodes it looked at longest ago first",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    // Another deployment, where no machine can take work: both wait.
    const elsewhere = "recovery-starvation";
    const stuck = await register(elsewhere);
    const newer = await register(elsewhere);
    await placeWork({ nodeId: stuck.id });
    await placeWork({ nodeId: newer.id });
    await lapse(stuck.id, 600);
    await lapse(newer.id, 300);
    const seen: string[] = [];
    for (let round = 0; round < 2; round += 1) {
      const pass = await core.nodeRecovery.recoverLostNodes({
        authorityId: elsewhere,
        limit: 1,
      });
      expect(pass).toMatchObject({ nodes: 1, waitingRuns: 1 });
      const [latest] = await db
        .selectFrom("worker_nodes")
        .select("id")
        .where("id", "in", [stuck.id, newer.id])
        .orderBy("recovery_attempted_at", (order) => order.desc().nullsLast())
        .execute();
      if (latest) seen.push(latest.id);
    }
    expect(seen).toEqual([stuck.id, newer.id]);
  },
  30_000,
);

/** No remote IO: cleanup failure is injected at the physical teardown seam. */
function cleanupProvider(): SandboxProvider {
  return {
    workspaceRoot: "/workspace",
    createSandbox: async () => ({
      id: "workspace",
      providerId: "workspace",
      status: "started",
      sandboxType: "execution",
    }),
    startSandbox: async () => {},
    stopSandbox: async () => {},
    destroySandbox: vi.fn(async () => {}),
    getSandboxStatus: async () => "started",
    executeCommand: async () => ({ exitCode: 0, result: "" }),
    uploadFiles: async () => {},
    downloadFile: async () => "",
    gitClone: async () => {},
    gitCheckout: async () => {},
  };
}

it.skipIf(!db)(
  "parks sharing workflows only after jobs and registered invocations have ended",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lease = await register();
    const work = await placeWork({ nodeId: lease.id });
    const jobs = new ExecutionJobsService(db, lease);
    const job = await jobs.enqueue({
      tenantId: identity.tenantId,
      workflowRunId: work.childId,
      kind: "batch_item",
      payload: {},
    });
    // A waiting parent does not retire its child's runnable batch allocation.
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    expect(
      (
        await core.executionAllocations.get({
          identity,
          allocationId: work.allocationId,
        })
      )?.status,
    ).toBe("active");
    const claimed = await jobs.claimById({
      jobId: job.id,
      workerId: "sharing",
    });
    if (!claimed?.leaseToken) throw Error("No lease");
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    expect(
      (
        await core.executionAllocations.get({
          identity,
          allocationId: work.allocationId,
        })
      )?.status,
    ).toBe("active");
    await jobs.complete({
      jobId: job.id,
      workerId: "sharing",
      leaseToken: claimed.leaseToken,
      leaseGeneration: claimed.leaseGeneration,
    });
    // An uncertain runtime remains a blocker independently of job status.
    await db
      .insertInto("active_run_invocations")
      .values({
        invocation_id: randomUUID(),
        execution_job_id: job.id,
        workflow_run_id: work.childId,
        lease_token: claimed.leaseToken,
        lease_generation: claimed.leaseGeneration,
      })
      .execute();
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.childId });
    expect(
      (
        await core.executionAllocations.get({
          identity,
          allocationId: work.allocationId,
        })
      )?.status,
    ).toBe("active");
    await db
      .deleteFrom("active_run_invocations")
      .where("execution_job_id", "=", job.id)
      .execute();
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.childId });
    expect(
      (
        await core.executionAllocations.get({
          identity,
          allocationId: work.allocationId,
        })
      )?.releaseReason,
    ).toBe("idle");
  },
);

/*
 * A pause timeout and a host call's follower need no placement (ADRs 0289,
 * 0324): parking, workspace cleanup and readmission ignore them, and
 * claiming and lease renewal need no Allocation for them. A follower that
 * parking ignored but claiming still placed could never be claimed again
 * once its run parked, nor renew a lease taken before: the run waited for
 * good.
 */
for (const kind of ["durable_pause_timeout", "host_call_wait"] as const) {
  it.skipIf(!db)(
    `follows a parked run's ${kind} job from any replica, holding none of its capacity`,
    async () => {
      if (!core || !db || !nodes) return;
      await quietOthers();
      const lease = await register();
      const elsewhere = await register();
      const work = await placeWork({ nodeId: lease.id });
      const database = db;
      const allocationRow = () =>
        database
          .selectFrom("execution_allocations")
          .select(["status", "release_reason", "capacity_released_at"])
          .where("id", "=", work.allocationId)
          .executeTakeFirstOrThrow();
      const onNode = new ExecutionJobsService(db, lease);
      const job = await onNode.enqueue({
        tenantId: identity.tenantId,
        workflowRunId: work.runId,
        kind,
        payload: {},
      });

      // Claimed while the run still holds its Allocation.
      const first = await onNode.claimById({
        jobId: job.id,
        workerId: "first",
      });
      if (!first?.leaseToken) throw Error("No lease");
      const held = {
        jobId: job.id,
        workerId: "first",
        leaseToken: first.leaseToken,
        leaseGeneration: first.leaseGeneration,
      };

      // It runs, and the run parks under it: it uses none of the Allocation.
      await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
      expect(await allocationRow()).toMatchObject({
        status: "released",
        release_reason: "idle",
        capacity_released_at: null,
      });
      // The workspace and its capacity come back while the job still runs.
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: cleanupProvider(),
      });
      expect((await allocationRow()).capacity_released_at).not.toBeNull();
      // The lease taken before the park renews after it.
      expect(await onNode.heartbeat(held)).toBe(true);

      // Due now by the database's clock, which claims read: the host's
      // can run ahead of it, and a job due a moment later is not claimed.
      const dueNow = async () => {
        const { rows } = await sql<{
          now: Date;
        }>`select clock_timestamp() as now`.execute(database);
        const [row] = rows;
        if (!row) throw Error("The database has no clock");
        return row.now;
      };
      // Its slice ended with the work unfinished: another replica's node
      // follows on, though the run has no placement there or anywhere.
      expect(
        await onNode.release({ ...held, availableAt: await dueNow() }),
      ).toBe(true);
      const other = new ExecutionJobsService(db, elsewhere);
      const [second] = await other.claim({ workerId: "second", kinds: [kind] });
      if (second?.id !== job.id || !second.leaseToken)
        throw Error("The parked run's job was not claimable");
      const moved = {
        jobId: job.id,
        workerId: "second",
        leaseToken: second.leaseToken,
        leaseGeneration: second.leaseGeneration,
      };
      expect(await other.heartbeat(moved)).toBe(true);
      expect(
        await other.release({ ...moved, availableAt: await dueNow() }),
      ).toBe(true);
      // So does a host that registered no node at all.
      const unplaced = new ExecutionJobsService(db);
      const third = await unplaced.claimById({
        jobId: job.id,
        workerId: "third",
      });
      if (!third?.leaseToken) throw Error("No lease");
      const last = {
        jobId: job.id,
        workerId: "third",
        leaseToken: third.leaseToken,
        leaseGeneration: third.leaseGeneration,
      };
      expect(await unplaced.heartbeat(last)).toBe(true);

      // Due or running, it readmits nothing: the run stays parked.
      await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
      const allocationOf = async () =>
        (
          await database
            .selectFrom("workflow_runs")
            .select("allocation_id")
            .where("id", "=", work.runId)
            .executeTakeFirstOrThrow()
        ).allocation_id;
      expect(await allocationOf()).toBe(work.allocationId);

      // Compute does need the placement. The wait's end queues the next
      // boundary while its own job still runs: nobody claims the boundary
      // on the parked Allocation, and the run is readmitted for it at once.
      const boundary = await onNode.enqueue({
        tenantId: identity.tenantId,
        workflowRunId: work.runId,
        kind: "durable_boundary",
        payload: {},
      });
      for (const claimer of [onNode, other, unplaced])
        expect(
          await claimer.claimById({ jobId: boundary.id, workerId: "early" }),
        ).toBeNull();
      await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
      const readmitted = await allocationOf();
      expect(readmitted).not.toBe(work.allocationId);
      expect(await unplaced.complete(last)).toBe(true);
      const placed = await db
        .selectFrom("execution_allocations")
        .select(["status", "worker_node_id"])
        .where("id", "=", readmitted ?? "")
        .executeTakeFirstOrThrow();
      expect(placed.status).toBe("active");
      const claimer = placed.worker_node_id === lease.id ? onNode : other;
      expect(
        await claimer.claimById({ jobId: boundary.id, workerId: "resumed" }),
      ).not.toBeNull();
    },
  );
}

it.skipIf(!db)(
  "retains the physical budget on teardown failure, then atomically readmits sharing runs once",
  async () => {
    if (!core || !db || !nodes) return;
    await quietOthers();
    const lease = await register();
    const work = await placeWork({ nodeId: lease.id });
    await db
      .updateTable("execution_allocations")
      .set({
        sandbox_creation_started: true,
        sandbox_provider_id: "physical-workspace",
      })
      .where("id", "=", work.allocationId)
      .execute();
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    const jobs = new ExecutionJobsService(db, lease);
    const pending = await jobs.enqueue({
      tenantId: identity.tenantId,
      workflowRunId: work.childId,
      kind: "durable_boundary",
      payload: {},
    });
    const provider = cleanupProvider();
    vi.mocked(provider.destroySandbox).mockRejectedValueOnce(
      Error("Teardown failed"),
    );
    await expect(
      cleanupWorkerAllocations({ db, workerNode: lease, provider }),
    ).rejects.toThrow("Teardown failed");
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.childId });
    expect(
      await jobs.claimById({ jobId: pending.id, workerId: "stale" }),
    ).toBeNull();
    expect(
      (
        await db
          .selectFrom("execution_allocations")
          .select("capacity_released_at")
          .where("id", "=", work.allocationId)
          .executeTakeFirstOrThrow()
      ).capacity_released_at,
    ).toBeNull();
    expect(
      (await nodes.list({ tenantId: identity.tenantId, authorityId })).find(
        (node) => node.id === lease.id,
      )?.usage,
    ).toEqual({ workspaces: 2, cpuMillis: 2000, memoryMb: 2048, storageMb: 0 });
    await cleanupWorkerAllocations({ db, workerNode: lease, provider });
    const recovery = core.nodeRecovery;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        recovery.reconcileWorkflowWaits({ runId: work.childId }),
      ),
    );
    const rows = await db
      .selectFrom("workflow_runs")
      .select(["id", "allocation_id"])
      .where("id", "in", [work.runId, work.childId])
      .execute();
    const ids = new Set(rows.map((run) => run.allocation_id));
    expect(ids.size).toBe(1);
    expect(ids.has(work.allocationId)).toBe(false);
    const fresh = await db
      .selectFrom("execution_allocations")
      .select("id")
      .where("root_workload_id", "=", work.runId)
      .where("status", "=", "active")
      .execute();
    expect(fresh).toHaveLength(1);
    expect(
      await jobs.claimById({ jobId: pending.id, workerId: "fresh" }),
    ).not.toBeNull();
  },
);

it.skipIf(!db)(
  "fails a parked scoped owner's tree after their authority is revoked",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lease = await register();
    const work = await placeWork({ nodeId: lease.id, owner: DEPARTED });
    await db
      .updateTable("workflow_runs")
      .set({ caller_scope: [{ kind: "workflow", projectId, name: "approve" }] })
      .where("id", "in", [work.runId, work.childId])
      .execute();
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    await cleanupWorkerAllocations({
      db,
      workerNode: lease,
      provider: cleanupProvider(),
    });
    await new ExecutionJobsService(db, lease).enqueue({
      tenantId: identity.tenantId,
      workflowRunId: work.childId,
      kind: "durable_boundary",
      payload: {},
    });
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    const rows = await db
      .selectFrom("workflow_runs")
      .select(["status", "error"])
      .where("id", "in", [work.runId, work.childId])
      .execute();
    expect(rows.every((run) => run.status === "failed")).toBe(true);
    expect(rows[0]?.error).toContain("owner may no longer");
  },
);

it.skipIf(!db)(
  "keeps parked roots parked when their node dies and admits only a runnable continuation",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lost = await register();
    const work = await placeWork({ nodeId: lost.id });
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    await lapse(lost.id, 300);
    const live = await register();
    const recovery = await core.nodeRecovery.recoverLostNodes({
      authorityId,
      nodeIds: [lost.id],
    });
    expect(recovery).toMatchObject({ movedRuns: 0, deletedNodes: 1 });
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    expect(
      (
        await db
          .selectFrom("workflow_runs")
          .select("allocation_id")
          .where("id", "=", work.runId)
          .executeTakeFirstOrThrow()
      ).allocation_id,
    ).toBe(work.allocationId);
    await new ExecutionJobsService(db, live).enqueue({
      tenantId: identity.tenantId,
      workflowRunId: work.childId,
      kind: "durable_boundary",
      payload: {},
    });
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.childId });
    const allocation = await db
      .selectFrom("execution_allocations")
      .select(["id", "worker_node_id"])
      .where("root_workload_id", "=", work.runId)
      .where("status", "=", "active")
      .executeTakeFirstOrThrow();
    expect(allocation.worker_node_id).toBe(live.id);
  },
);

it.skipIf(!db)(
  "revokes parked grants and refuses a revoked selected connection on resume",
  async () => {
    if (!core?.connectionGrants || !db) return;
    await quietOthers();
    const lease = await register();
    const work = await placeWork({ nodeId: lease.id });
    const connectionId = randomUUID();
    await db
      .insertInto("connections")
      .values({
        id: connectionId,
        tenant_id: identity.tenantId,
        project_id: projectId,
        name: "directory",
        label: "Directory",
        provider_kind: "fixture",
        principal_kind: "project_service",
        status: "ready",
        credential_ref: "fixture",
      })
      .execute();
    const allocation = await core.executionAllocations.get({
      identity,
      allocationId: work.allocationId,
    });
    if (!allocation) throw Error("No Allocation");
    await db
      .updateTable("execution_allocations")
      .set({
        policy_snapshot: toJson({
          ...allocation.policy,
          connections: [
            {
              connectionId,
              alias: "directory",
              providerKind: "fixture",
              principalKind: "project_service",
              capabilities: ["read"],
            },
          ],
        }),
      })
      .where("id", "=", allocation.id)
      .execute();
    const grant = await core.connectionGrants.issue({
      identity,
      allocationId: allocation.id,
      alias: "directory",
      channel: "sandbox",
    });
    expect(
      await core.connectionGrants.validate({ token: grant.token }),
    ).not.toBeNull();
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    expect(
      await core.connectionGrants.validate({ token: grant.token }),
    ).toBeNull();
    await cleanupWorkerAllocations({
      db,
      workerNode: lease,
      provider: cleanupProvider(),
    });
    await db
      .updateTable("connections")
      .set({ status: "revoked" })
      .where("id", "=", connectionId)
      .execute();
    await new ExecutionJobsService(db, lease).enqueue({
      tenantId: identity.tenantId,
      workflowRunId: work.childId,
      kind: "durable_boundary",
      payload: {},
    });
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    expect(
      (
        await db
          .selectFrom("workflow_runs")
          .select("status")
          .where("id", "=", work.runId)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("failed");
    expect(
      await db
        .selectFrom("execution_allocations")
        .select("id")
        .where("root_workload_id", "=", work.runId)
        .where("status", "=", "active")
        .execute(),
    ).toEqual([]);
  },
);

it.skipIf(!db)(
  "records capacity demand for a continuation and clears it when the root is canceled",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lease = await register();
    const work = await placeWork({ nodeId: lease.id });
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.runId });
    await cleanupWorkerAllocations({
      db,
      workerNode: lease,
      provider: cleanupProvider(),
    });
    // The fixture's independent chat still holds the one workspace.
    await db
      .updateTable("worker_nodes")
      .set({ capacity: { workspaces: 1 } })
      .where("id", "=", lease.id)
      .execute();
    const job = await new ExecutionJobsService(db, lease).enqueue({
      tenantId: identity.tenantId,
      workflowRunId: work.childId,
      kind: "durable_boundary",
      payload: {},
    });
    await core.nodeRecovery.reconcileWorkflowWaits({ runId: work.childId });
    expect(
      await core.placementWaits.get({ rootWorkloadId: work.runId }),
    ).toMatchObject({ reason: "capacity", limitMinutes: null });
    await core.runs.cancel({ identity, runId: work.runId });
    expect(
      await core.placementWaits.get({ rootWorkloadId: work.runId }),
    ).toBeUndefined();
    expect(
      (
        await db
          .selectFrom("execution_jobs")
          .select("status")
          .where("id", "=", job.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("canceled");
  },
);

/** An agent's Allocation on a node, as a chat's workspace holds it. */
async function placeChat(nodeId: string): Promise<string> {
  if (!core) throw new Error("Database required");
  const allocation = await core.executionAllocations.create({
    identity,
    projectId,
    environmentName: "default",
    workloadKind: "agent",
    rootWorkloadId: randomUUID(),
    workerNodeId: nodeId,
    policy: {
      binding: descriptor(nodeId),
      requirements: { workload: "agent" },
    },
  });
  return allocation.id;
}

it.skipIf(!db)(
  "retires everything a machine held, once, however many replicas ask (ADR 0348)",
  async () => {
    if (!core || !db || !nodes) return;
    await quietOthers();
    // An enrolled worker's node: it is never deleted, and its id is reused.
    const lease = await register();
    await db
      .updateTable("worker_nodes")
      .set({ disposable: false })
      .where("id", "=", lease.id)
      .execute();
    const chats = [await placeChat(lease.id), await placeChat(lease.id)];
    // One stopped with its machine while quiet (ADR 0361): it goes with
    // the machine as a live one does.
    await db
      .updateTable("execution_allocations")
      .set({ status: "stopped" })
      .where("id", "=", chats[1] ?? "")
      .execute();
    // One workspace was given back idle and its sandbox not yet destroyed.
    const idle = await placeChat(lease.id);
    await core.executionAllocations.release({
      identity,
      allocationId: idle,
      reason: "idle",
    });
    const usage = async () =>
      (await nodes?.list({ tenantId: identity.tenantId, authorityId }))?.find(
        (node) => node.id === lease.id,
      )?.usage.workspaces;
    expect(await usage()).toBe(3);

    await lapse(lease.id, 600);
    // Node recovery leaves a machine that is not disposable alone.
    expect(
      (
        await core.nodeRecovery.recoverLostNodes({
          authorityId,
          nodeIds: [lease.id],
        })
      ).nodes,
    ).toBe(0);
    const passes = await Promise.all(
      Array.from({ length: 4 }, () =>
        core?.nodeRecovery.retireNodeWork({ nodeId: lease.id, reason: "lost" }),
      ),
    );
    expect(passes.reduce((sum, pass) => sum + (pass?.released ?? 0), 0)).toBe(
      2,
    );
    expect(passes.reduce((sum, pass) => sum + (pass?.freed ?? 0), 0)).toBe(1);
    expect(
      await db
        .selectFrom("execution_allocations")
        .select(["status", "release_reason"])
        .select(sql<boolean>`capacity_released_at IS NOT NULL`.as("freed"))
        .where("id", "in", [...chats, idle])
        .execute(),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        status: "released",
        release_reason: "node_lost",
        freed: true,
      })),
    );
    expect(await usage()).toBe(0);
    // The node stays, for the machine enrolled under its name next.
    expect(
      await db
        .selectFrom("worker_nodes")
        .select("id")
        .where("id", "=", lease.id)
        .executeTakeFirst(),
    ).toEqual({ id: lease.id });
    expect(
      await core.nodeRecovery.retireNodeWork({
        nodeId: lease.id,
        reason: "replaced",
      }),
    ).toEqual({ released: 0, freed: 0, evictedFills: 0, remaining: 0 });
  },
);

it.skipIf(!db)(
  "wakes a stopped workspace only while its machine serves, and a closed chat's stopped workspace is released (ADR 0361)",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lease = await register();
    const chat = await placeChat(lease.id);
    const closed = await placeChat(lease.id);
    await db
      .updateTable("execution_allocations")
      .set({ status: "stopped" })
      .where("id", "in", [chat, closed])
      .execute();
    const statusOf = async (id: string) =>
      (
        await db
          ?.selectFrom("execution_allocations")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      )?.status;
    // Not accepting work (it is resuming, or its plan dropped it): it waits.
    await db
      .updateTable("worker_nodes")
      .set({ admission_revision: null })
      .where("id", "=", lease.id)
      .execute();
    expect(await wakeStoppedAllocation({ db, allocationId: chat })).toEqual({
      kind: "waiting",
      workerNodeId: lease.id,
    });
    expect(await statusOf(chat)).toBe("stopped");
    // Serving again: woken, its reservation as it was.
    await db
      .updateTable("worker_nodes")
      .set({ admission_revision: randomUUID() })
      .where("id", "=", lease.id)
      .execute();
    expect(await wakeStoppedAllocation({ db, allocationId: chat })).toEqual({
      kind: "active",
    });
    expect(await statusOf(chat)).toBe("active");
    // A stopped workspace is released like a live one when its chat ends.
    await core.executionAllocations.release({ identity, allocationId: closed });
    expect(await statusOf(closed)).toBe("released");
    expect(await wakeStoppedAllocation({ db, allocationId: closed })).toEqual({
      kind: "gone",
    });
  },
);

it.skipIf(!db)(
  "retires one Allocation whose sandbox is gone, and leaves a live run to node recovery (ADR 0348)",
  async () => {
    if (!core || !db) return;
    await quietOthers();
    const lease = await register();
    const chat = await placeChat(lease.id);
    const other = await placeChat(lease.id);
    expect(
      await core.nodeRecovery.retireAllocationWork({
        allocationId: chat,
        reason: "sandbox-unknown",
      }),
    ).toBe(true);
    // Once: it is no longer active.
    expect(
      await core.nodeRecovery.retireAllocationWork({
        allocationId: chat,
        reason: "sandbox-unknown",
      }),
    ).toBe(false);
    expect(
      await db
        .selectFrom("execution_allocations")
        .select(["id", "status", "release_reason"])
        .where("id", "in", [chat, other])
        .orderBy("created_at")
        .execute(),
    ).toEqual([
      { id: chat, status: "released", release_reason: "node_lost" },
      { id: other, status: "active", release_reason: null },
    ]);
    // A workflow run still going is moved by node recovery, never dropped.
    const work = await placeWork({ nodeId: lease.id });
    const retired = await core.nodeRecovery.retireNodeWork({
      nodeId: lease.id,
      reason: "lost",
    });
    expect(retired).toMatchObject({ released: 2, remaining: 1 });
    expect(
      (
        await db
          .selectFrom("execution_allocations")
          .select("status")
          .where("id", "=", work.allocationId)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("active");
  },
);
