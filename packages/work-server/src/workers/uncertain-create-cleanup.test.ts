import { randomBytes, randomUUID } from "node:crypto";
import {
  nodeExecutor,
  OperationWakeups,
  openRemoteOperation,
  RemoteOperationQueue,
  WorkerNodesService,
} from "@catamorphic/core";
import { type DB, migrateToLatest } from "@catamorphic/db";
import {
  generateExecutorKeyPair,
  SANDBOX_CAPABILITIES,
} from "@catamorphic/sandbox";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WorkerOfferSchema, WorkWorkerRegistry } from "./worker-registry.js";

/*
 * A worker's released workspace whose create was lost (ADR 0373): the
 * registry's cleanup of remote machines asks the worker, because it hands
 * the worker's provider what the worker offered, and gives the room back
 * once the worker says nothing can land.
 */

const schema = "work_uncertain_cleanup";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({
    pglite: new PGlite({ extensions: { pgcrypto } }),
  }),
  plugins: [new WithSchemaPlugin(schema)],
});
const tenantId = randomUUID();
const projectId = randomUUID();

/** A worker process's epoch: a UUIDv7 (ADR 0192). */
function epoch(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x70, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

beforeAll(async () => {
  await migrateToLatest({ db, schema });
  await db.insertInto("tenants").values({ id: tenantId, name: "T" }).execute();
  await db
    .insertInto("projects")
    .values({ id: projectId, tenant_id: tenantId, name: "P" })
    .execute();
}, 60_000);

afterAll(async () => {
  await db.destroy();
});

it("asks a worker that offered it about a lost create, and gives the room back", async () => {
  const registry = new WorkWorkerRegistry({
    db,
    nodes: new WorkerNodesService(db),
    tenantId,
    authorityId: "work:uncertain",
  });
  const keys = generateExecutorKeyPair();
  const enrollment = await registry.createEnrollment({ name: "builder" });
  const { nodeId } = await registry.enroll({
    code: enrollment.code,
    publicKey: keys.publicKey,
  });
  const session = epoch();
  await registry.connect({
    nodeId,
    name: "builder",
    session,
    offer: WorkerOfferSchema.parse({
      isolation: "sandbox",
      workspaceRoot: "/workspace",
      capacity: { workspaces: 2 },
      capabilities: [SANDBOX_CAPABILITIES.sandboxesByLabel],
    }),
    publicKey: keys.publicKey,
  });
  // A chat's workspace there whose create started, recorded nothing, and
  // was released: its control plane stopped mid-create.
  const allocation = await db
    .insertInto("execution_allocations")
    .values({
      tenant_id: tenantId,
      project_id: projectId,
      environment_name: "dev",
      binding_id: nodeId,
      workload_kind: "agent",
      root_workload_id: randomUUID(),
      worker_node_id: nodeId,
      policy_snapshot: JSON.stringify({}),
      status: "released",
      released_at: new Date(),
      sandbox_creation_started: true,
      sandbox_creation_attempt: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  // The worker: answers that it holds nothing under the label it is asked.
  const asked: string[] = [];
  const queue = new RemoteOperationQueue(db, {
    wakeups: new OperationWakeups(),
  });
  const stopping = new AbortController();
  const serving = (async () => {
    while (!stopping.signal.aborted) {
      const jobs = await queue.poll({
        executor: nodeExecutor(nodeId),
        leaseToken: session,
        pollId: randomUUID(),
        waitMs: 200,
        signal: stopping.signal,
        leaseHeld: async () => true,
      });
      for (const job of jobs) {
        const operation = openRemoteOperation({
          operationId: job.id,
          executor: nodeExecutor(nodeId),
          envelope: job.operation,
          privateKeys: [keys.privateKey],
        });
        if (operation.kind === "sandbox.byLabel")
          asked.push(`${operation.key}=${operation.value}`);
        await queue.complete({
          executor: nodeExecutor(nodeId),
          leaseToken: session,
          operationId: job.id,
          response:
            operation.kind === "sandbox.byLabel" ? { kind: "none" } : null,
        });
      }
    }
  })();
  try {
    await registry.maintain();
    await registry.settle();
  } finally {
    stopping.abort();
    await serving;
  }
  expect(asked).toEqual([`allocationId=${allocation.id}`]);
  const after = await db
    .selectFrom("execution_allocations")
    .select("capacity_released_at")
    .where("id", "=", allocation.id)
    .executeTakeFirstOrThrow();
  expect(after.capacity_released_at).not.toBeNull();
});
