import { randomBytes, randomUUID } from "node:crypto";
import { type DB, migrateToLatest } from "@catamorphic/db";
import {
  type CreateSandboxOpts,
  type EnvironmentBinding,
  generateExecutorKeyPair,
  SANDBOX_CAPABILITIES,
  SandboxLabelClosedError,
  SandboxLabelLedger,
  type SandboxProvider,
} from "@catamorphic/sandbox";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../identity.js";
import {
  allocationSandboxProvider,
  cleanupWorkerAllocations,
  resolveLostCreate,
} from "../services/allocation-sandbox-provider.js";
import {
  type ExecutionAllocation,
  ExecutionAllocationsService,
} from "../services/execution-allocations-service.js";
import {
  nodeExecutor,
  OperationWakeups,
  openRemoteOperation,
  RemoteOperationQueue,
  registerExecutorKey,
} from "../services/remote-operations.js";
import { WorkerNodesService } from "../services/worker-nodes-service.js";

/*
 * A create whose answer was lost is resolved by asking its machine (ADR
 * 0373): for a released Allocation by its cleanup, and for an active one
 * at its next create, once its creator let go.
 */

const schema = "catamorphic_uncertain_create";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({
    pglite: new PGlite({ extensions: { pgcrypto } }),
  }),
  plugins: [new WithSchemaPlugin(schema)],
});
const identity: Identity = { tenantId: randomUUID(), externalUserId: "ada" };
const projectId = randomUUID();
const binding: EnvironmentBinding = {
  id: "machine",
  label: "Machine",
  trust: "managed",
  isolation: "sandbox",
  workloads: ["agent"],
  agentTopologies: ["controller"],
  capabilities: [],
  resources: {},
};
const allocations = new ExecutionAllocationsService(db);
const nodes = new WorkerNodesService(db);

beforeAll(async () => {
  await migrateToLatest({ db, schema });
  await db
    .insertInto("tenants")
    .values({ id: identity.tenantId, name: "Tenant" })
    .execute();
  await db
    .insertInto("projects")
    .values({ id: projectId, tenant_id: identity.tenantId, name: "Creates" })
    .execute();
}, 60_000);

afterAll(async () => {
  await db.destroy();
});

/** A UUIDv7 executor epoch for a process started now. */
function epochNow(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x70, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A gate a test opens: what a create still running waits on. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * A machine as the providers make it: its sandboxes keep their labels, and
 * its creates and lookups share one ledger (ADR 0373). `held` makes the
 * next create wait, `began` hears it start; `failing` makes it throw after
 * making its sandbox (a half-made one its own cleanup could not remove);
 * `landed` hears the next create's sandbox made, and `handOver` holds its
 * answer after that. `destroyHeld` holds the next destroy once
 * `destroying` heard it start; `destroyFails` names one sandbox whose next
 * destroy fails. `answers` is false for a machine older than the
 * capability.
 */
function machine(options: { answers?: boolean } = {}) {
  const ledger = new SandboxLabelLedger();
  const sandboxes = new Map<string, Readonly<Record<string, string>>>();
  const destroyed: string[] = [];
  const asked: string[] = [];
  const next: {
    held?: Promise<void>;
    failing?: boolean;
    began?: () => void;
    landed?: () => void;
    handOver?: Promise<void>;
    destroyHeld?: Promise<void>;
    destroying?: () => void;
    destroyFails?: string;
  } = {};
  const made = async (opts: CreateSandboxOpts) => {
    const end = ledger.begin({ labels: opts.labels });
    try {
      const { held, failing, began } = next;
      next.held = undefined;
      next.failing = undefined;
      next.began = undefined;
      began?.();
      if (held) await held;
      const id = `sandbox-${randomUUID().slice(0, 8)}`;
      sandboxes.set(id, { ...opts.labels });
      if (failing) throw new Error("The sandbox did not start");
      return {
        id,
        providerId: id,
        sandboxType: "execution" as const,
        status: "started" as const,
      };
    } finally {
      end();
    }
  };
  // The machine made it and its ledger let go; its answer is on its way.
  const make = async (opts: CreateSandboxOpts) => {
    const { landed, handOver } = next;
    next.landed = undefined;
    next.handOver = undefined;
    const handle = await made(opts);
    landed?.();
    if (handOver) await handOver;
    return handle;
  };
  const provider: SandboxProvider = {
    workspaceRoot: "/workspace",
    ...(options.answers === false
      ? {}
      : {
          capabilities: [SANDBOX_CAPABILITIES.sandboxesByLabel],
          sandboxesByLabel: (label) => {
            asked.push(`${label.key}=${label.value}`);
            return ledger.answer({
              label,
              find: async ({ key, value }) =>
                [...sandboxes]
                  .filter(([, labels]) => labels[key] === value)
                  .map(([id]) => id),
            });
          },
        }),
    createSandbox: make,
    destroySandbox: async (id) => {
      const { destroyHeld, destroying } = next;
      next.destroyHeld = undefined;
      next.destroying = undefined;
      destroying?.();
      if (destroyHeld) await destroyHeld;
      if (next.destroyFails === id) {
        next.destroyFails = undefined;
        throw new Error(`The machine could not destroy ${id} now`);
      }
      destroyed.push(id);
      sandboxes.delete(id);
    },
    startSandbox: async () => {},
    stopSandbox: async () => {},
    getSandboxStatus: async () => "started",
    executeCommand: async () => ({ exitCode: 0, result: "" }),
    uploadFiles: async () => {},
    downloadFile: async () => "",
    gitClone: async () => {},
    gitCheckout: async () => {},
  };
  return { provider, sandboxes, destroyed, asked, next };
}

async function node() {
  return nodes.register({
    tenantId: identity.tenantId,
    authorityId: "creates",
    descriptor: { ...binding, id: `machine-${randomUUID().slice(0, 8)}` },
  });
}

function allocate(workerNodeId: string): Promise<ExecutionAllocation> {
  return allocations.create({
    identity,
    projectId,
    environmentName: "dev",
    workloadKind: "agent",
    rootWorkloadId: randomUUID(),
    workerNodeId,
    policy: { binding, requirements: { workload: "agent" } },
  });
}

async function row(allocationId: string) {
  return db
    .selectFrom("execution_allocations")
    .select([
      "sandbox_creation_started",
      "sandbox_creation_attempt",
      "sandbox_creation_until",
      "sandbox_provider_id",
      "capacity_released_at",
    ])
    .where("id", "=", allocationId)
    .executeTakeFirstOrThrow();
}

/** The create's host stopped mid-create: creation started, nothing recorded, no hold. */
async function lostCreate(args: { allocationId: string; attempt: number }) {
  await db
    .updateTable("execution_allocations")
    .set({
      sandbox_creation_started: true,
      sandbox_creation_attempt: args.attempt,
      sandbox_creation_until: null,
      sandbox_provider_id: null,
    })
    .where("id", "=", args.allocationId)
    .execute();
}

/** Nobody renewed a creator's hold: it lapsed a second ago. */
async function lapseHold(allocationId: string) {
  await db
    .updateTable("execution_allocations")
    .set({ sandbox_creation_until: sql<Date>`now() - interval '1 second'` })
    .where("id", "=", allocationId)
    .execute();
}

/** What a create of `attempt` on that machine was labelled with. */
function labelsOf(args: { allocationId: string; attempt: number }) {
  return {
    allocationId: args.allocationId,
    allocationCreate: `${args.allocationId}/${args.attempt}`,
  };
}

describe("a released Allocation's lost create (ADR 0373)", () => {
  it("keeps the room on a machine that cannot be asked", async () => {
    const lease = await node();
    const old = machine({ answers: false });
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 1 });
    await allocations.release({ identity, allocationId: allocation.id });
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: old.provider,
      }),
    ).toBe(0);
    expect((await row(allocation.id)).capacity_released_at).toBeNull();
  });

  it("gives the room back once the machine says nothing can land, and refuses the create after", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 1 });
    await allocations.release({ identity, allocationId: allocation.id });
    // A cache fill's own sandbox for this Allocation is not its sandbox.
    const fill = await box.provider.createSandbox({
      labels: { purpose: "cache-fill", fill: "f-1", fillFor: allocation.id },
    });
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).toBe(1);
    expect(box.asked).toEqual([`allocationId=${allocation.id}`]);
    expect(box.destroyed).toEqual([]);
    expect(box.sandboxes.has(fill.providerId)).toBe(true);
    expect((await row(allocation.id)).capacity_released_at).not.toBeNull();
    // The create still on its way arrives: it makes nothing.
    await expect(
      box.provider.createSandbox({
        labels: labelsOf({ allocationId: allocation.id, attempt: 1 }),
      }),
    ).rejects.toBeInstanceOf(SandboxLabelClosedError);
    expect(box.sandboxes.size).toBe(1);
  });

  it("records and destroys the sandboxes the machine names, then gives the room back", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 1 });
    // The create landed; its answer never reached anyone.
    const landed = await box.provider.createSandbox({
      labels: labelsOf({ allocationId: allocation.id, attempt: 1 }),
    });
    await allocations.release({ identity, allocationId: allocation.id });
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).toBe(1);
    expect(box.destroyed).toEqual([landed.providerId]);
    const after = await row(allocation.id);
    expect(after.sandbox_provider_id).toBe(landed.providerId);
    expect(after.capacity_released_at).not.toBeNull();
  });

  it("keeps the room while a create for it still runs there, and takes it back once it lands", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 1 });
    // An image build that runs for as long as it runs.
    const building = gate();
    box.next.held = building.opened;
    const running = box.provider.createSandbox({
      labels: labelsOf({ allocationId: allocation.id, attempt: 1 }),
    });
    await allocations.release({ identity, allocationId: allocation.id });
    for (let pass = 0; pass < 3; pass++)
      expect(
        await cleanupWorkerAllocations({
          db,
          workerNode: lease,
          provider: box.provider,
        }),
      ).toBe(0);
    expect((await row(allocation.id)).capacity_released_at).toBeNull();
    building.open();
    const landed = await running;
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).toBe(1);
    expect(box.destroyed).toEqual([landed.providerId]);
    expect((await row(allocation.id)).capacity_released_at).not.toBeNull();
  });
});

describe("a released Allocation's lost create, held and shared (ADR 0373)", () => {
  it("waits for a creator that still holds its create before asking", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 1 });
    // A create its host started a moment ago: its grace has not run out.
    await db
      .updateTable("execution_allocations")
      .set({ sandbox_creation_until: sql<Date>`now() + interval '2 minutes'` })
      .where("id", "=", allocation.id)
      .execute();
    await allocations.release({ identity, allocationId: allocation.id });
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).toBe(0);
    expect(box.asked).toEqual([]);
    await lapseHold(allocation.id);
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).toBe(1);
    expect(box.asked).toEqual([`allocationId=${allocation.id}`]);
  });

  it("destroys every sandbox the machine names, and gives the room back only once all are gone", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 2 });
    const first = await box.provider.createSandbox({
      labels: labelsOf({ allocationId: allocation.id, attempt: 1 }),
    });
    const second = await box.provider.createSandbox({
      labels: labelsOf({ allocationId: allocation.id, attempt: 2 }),
    });
    await allocations.release({ identity, allocationId: allocation.id });
    box.next.destroyFails = first.providerId;
    await expect(
      cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).rejects.toThrow("could not be destroyed");
    // The one that went is gone; the room and nothing recorded stay.
    expect(box.destroyed).toEqual([second.providerId]);
    const kept = await row(allocation.id);
    expect(kept.sandbox_provider_id).toBeNull();
    expect(kept.capacity_released_at).toBeNull();
    // The next pass asks again and finds what is left.
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).toBe(1);
    expect(box.sandboxes.size).toBe(0);
    expect((await row(allocation.id)).capacity_released_at).not.toBeNull();
  });

  it("finds a sandbox a release before attempts made, once its Allocation is released", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    // As the migration leaves a create stuck before it: attempt 0.
    await lostCreate({ allocationId: allocation.id, attempt: 0 });
    const older = await box.provider.createSandbox({
      labels: { allocationId: allocation.id },
    });
    // While it is active, today's rule: it is not asked about, nor made again.
    const workspace = allocationSandboxProvider({
      db,
      allocation,
      provider: box.provider,
      workerLeaseToken: lease.token,
    });
    await expect(workspace.createSandbox({})).rejects.toThrow(
      "already in progress",
    );
    expect(box.asked).toEqual([]);
    await allocations.release({ identity, allocationId: allocation.id });
    expect(
      await cleanupWorkerAllocations({
        db,
        workerNode: lease,
        provider: box.provider,
      }),
    ).toBe(1);
    expect(box.destroyed).toEqual([older.providerId]);
  });
});

describe("an active Allocation's lost create (ADR 0373)", () => {
  const guarded = (args: {
    allocation: ExecutionAllocation;
    provider: SandboxProvider;
    token: string;
  }) =>
    allocationSandboxProvider({
      db,
      allocation: args.allocation,
      provider: args.provider,
      workerLeaseToken: args.token,
    });

  it("creates again after a create that threw, and never adopts what it left", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    const workspace = guarded({
      allocation,
      provider: box.provider,
      token: lease.token,
    });
    box.next.failing = true;
    await expect(workspace.createSandbox({})).rejects.toThrow("did not start");
    const [halfMade] = [...box.sandboxes.keys()];
    const failed = await row(allocation.id);
    expect(failed.sandbox_creation_started).toBe(true);
    expect(failed.sandbox_creation_attempt).toBe(1);
    // The creator let go when it threw.
    expect(failed.sandbox_creation_until).toBeNull();
    const fresh = await workspace.createSandbox({});
    expect(box.asked).toEqual([`allocationCreate=${allocation.id}/1`]);
    expect(box.destroyed).toEqual([halfMade]);
    expect(fresh.providerId).not.toBe(halfMade);
    expect(box.sandboxes.get(fresh.providerId)).toMatchObject(
      labelsOf({ allocationId: allocation.id, attempt: 2 }),
    );
    const after = await row(allocation.id);
    expect(after.sandbox_provider_id).toBe(fresh.providerId);
    expect(after.sandbox_creation_until).toBeNull();
  });

  it("creates again once the machine says nothing of the lost attempt can land, and refuses that attempt there", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 3 });
    const fresh = await guarded({
      allocation,
      provider: box.provider,
      token: lease.token,
    }).createSandbox({});
    expect(box.asked).toEqual([`allocationCreate=${allocation.id}/3`]);
    expect((await row(allocation.id)).sandbox_creation_attempt).toBe(4);
    expect(fresh.providerId).toBeTruthy();
    await expect(
      box.provider.createSandbox({
        labels: labelsOf({ allocationId: allocation.id, attempt: 3 }),
      }),
    ).rejects.toBeInstanceOf(SandboxLabelClosedError);
  });

  it("refuses this create while the lost one still runs on the machine, then replaces what it made", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 1 });
    const building = gate();
    box.next.held = building.opened;
    const running = box.provider.createSandbox({
      labels: labelsOf({ allocationId: allocation.id, attempt: 1 }),
    });
    const workspace = guarded({
      allocation,
      provider: box.provider,
      token: lease.token,
    });
    await expect(workspace.createSandbox({})).rejects.toThrow(
      "already in progress",
    );
    building.open();
    const landed = await running;
    const fresh = await workspace.createSandbox({});
    expect(box.destroyed).toEqual([landed.providerId]);
    expect(fresh.providerId).not.toBe(landed.providerId);
  });

  it("never lets a slow creator record a sandbox it was given up for while it is destroyed", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    const workspace = guarded({
      allocation,
      provider: box.provider,
      token: lease.token,
    });
    // The machine made it; the creator has not recorded it yet.
    const landed = gate();
    const handOver = gate();
    box.next.landed = landed.open;
    box.next.handOver = handOver.opened;
    const slow = workspace.createSandbox({}).catch((error: unknown) => error);
    await landed.opened;
    // Its renewals stopped arriving: the hold lapsed while it is alive.
    await lapseHold(allocation.id);
    const destroying = gate();
    const destroyHeld = gate();
    box.next.destroying = destroying.open;
    box.next.destroyHeld = destroyHeld.opened;
    const resolving = resolveLostCreate({
      db,
      allocationId: allocation.id,
      provider: box.provider,
    });
    // The resolver destroys what the machine named; the creator wakes now.
    await destroying.opened;
    handOver.open();
    const failure = await slow;
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("given up");
    destroyHeld.open();
    expect(await resolving).toBe("resolved");
    const after = await row(allocation.id);
    // Nothing points at the destroyed sandbox, and the next create may go.
    expect(after.sandbox_provider_id).toBeNull();
    expect(after.sandbox_creation_started).toBe(false);
    expect(box.sandboxes.size).toBe(0);
  });

  it("keeps today's rule for a create stuck before attempts were numbered", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    await lostCreate({ allocationId: allocation.id, attempt: 0 });
    expect(
      await resolveLostCreate({
        db,
        allocationId: allocation.id,
        provider: box.provider,
      }),
    ).toBe("pending");
    expect(box.asked).toEqual([]);
  });

  it("never asks while the creator still holds its create", async () => {
    const lease = await node();
    const box = machine();
    const allocation = await allocate(lease.id);
    const workspace = guarded({
      allocation,
      provider: box.provider,
      token: lease.token,
    });
    const building = gate();
    const began = gate();
    box.next.held = building.opened;
    box.next.began = began.open;
    const first = workspace.createSandbox({});
    await began.opened;
    // The claim is held: a second create is refused without asking.
    expect((await row(allocation.id)).sandbox_creation_until).not.toBeNull();
    await expect(workspace.createSandbox({})).rejects.toThrow(
      "already in progress",
    );
    expect(
      await resolveLostCreate({
        db,
        allocationId: allocation.id,
        provider: box.provider,
      }),
    ).toBe("pending");
    expect(box.asked).toEqual([]);
    building.open();
    const made = await first;
    expect((await row(allocation.id)).sandbox_provider_id).toBe(
      made.providerId,
    );
  });
});

describe("a control plane that dies mid-create (ADR 0373)", () => {
  it("leaves a create the next one resolves by asking the worker over the queue", async () => {
    const keys = generateExecutorKeyPair();
    const id = `worker.${randomUUID().slice(0, 8)}`;
    const epoch = epochNow();
    await registerExecutorKey({
      db,
      executor: nodeExecutor(id),
      publicKey: keys.publicKey,
    });
    await nodes.connectRemote({
      tenantId: identity.tenantId,
      authorityId: "creates",
      descriptor: {
        ...binding,
        id,
        capabilities: [SANDBOX_CAPABILITIES.sandboxesByLabel],
      },
      capacity: { workspaces: 2 },
      epoch,
      offer: { workspaceRoot: "/workspace", processes: false },
    });
    const box = machine();
    // The worker: takes each operation, runs it on its machine and
    // answers, each on its own as its runner does.
    const executor = new RemoteOperationQueue(db, {
      wakeups: new OperationWakeups(),
    });
    const refused = gate();
    const refusals: unknown[] = [];
    const stopping = new AbortController();
    const serving = (async () => {
      while (!stopping.signal.aborted) {
        const jobs = await executor.poll({
          executor: nodeExecutor(id),
          leaseToken: epoch,
          pollId: randomUUID(),
          max: 4,
          waitMs: 200,
          signal: stopping.signal,
          leaseHeld: async () => true,
        });
        for (const job of jobs)
          void (async () => {
            const operation = openRemoteOperation({
              operationId: job.id,
              executor: nodeExecutor(id),
              envelope: job.operation,
              privateKeys: [keys.privateKey],
            });
            const answer = await (async () => {
              if (operation.kind === "create")
                return box.provider.createSandbox(operation.options);
              if (operation.kind === "sandbox.byLabel")
                return box.provider.sandboxesByLabel?.({
                  key: operation.key,
                  value: operation.value,
                });
              if (operation.kind === "destroy")
                return box.provider.destroySandbox(operation.sandboxId);
              throw new Error(`Not served here: ${operation.kind}`);
            })();
            await executor
              .complete({
                executor: nodeExecutor(id),
                leaseToken: epoch,
                operationId: job.id,
                response: answer ?? null,
              })
              .catch((error: unknown) => {
                refusals.push(error);
                refused.open();
              });
          })();
      }
    })();
    // Two replicas, each with its own queue and wakeups.
    const replica = (capabilities: readonly string[]) =>
      new RemoteOperationQueue(db, {
        wakeups: new OperationWakeups(),
      }).provider({
        executor: nodeExecutor(id),
        leaseToken: async () => epoch,
        leaseHeld: async () => true,
        label: "The worker",
        workspaceRoot: "/workspace",
        processes: false,
        capabilities,
      });
    try {
      const allocation = await allocate(id);
      const building = gate();
      const began = gate();
      box.next.held = building.opened;
      box.next.began = began.open;
      // The first replica asks for the sandbox and dies waiting: its
      // operation is abandoned as a dying controller leaves it.
      const dying = allocationSandboxProvider({
        db,
        allocation,
        provider: replica([SANDBOX_CAPABILITIES.sandboxesByLabel]),
      })
        .createSandbox({})
        .catch((error: unknown) => error);
      await began.opened;
      await allocations.release({ identity, allocationId: allocation.id });
      // While the first replica lives, its hold keeps the machine unasked.
      const next = replica([SANDBOX_CAPABILITIES.sandboxesByLabel]);
      const remote = { id, remote: true as const };
      expect(
        await cleanupWorkerAllocations({
          db,
          workerNode: remote,
          provider: next,
        }),
      ).toBe(0);
      expect(box.asked).toEqual([]);
      // It dies: nobody renews its hold, which lapses.
      await lapseHold(allocation.id);
      // The next replica's cleanup: the create still runs on the worker.
      expect(
        await cleanupWorkerAllocations({
          db,
          workerNode: remote,
          provider: next,
        }),
      ).toBe(0);
      expect((await row(allocation.id)).capacity_released_at).toBeNull();
      // The dying replica's wait ends without anyone to hear it, and the
      // worker's late answer is refused.
      await db
        .updateTable("remote_operations")
        .set({ status: "failed" })
        .where("executor", "=", nodeExecutor(id))
        .where("status", "in", ["pending", "running"])
        .execute();
      await dying;
      building.open();
      await refused.opened;
      expect(refusals).toHaveLength(1);
      const [landed] = [...box.sandboxes.keys()];
      expect(landed).toBeTruthy();
      // A pass after it lands finds the sandbox and gives the room back.
      expect(
        await cleanupWorkerAllocations({
          db,
          workerNode: remote,
          provider: next,
        }),
      ).toBe(1);
      expect(box.destroyed).toEqual([landed]);
      expect((await row(allocation.id)).capacity_released_at).not.toBeNull();
      // An executor that never offered the answer is never asked.
      const other = await allocate(id);
      await lostCreate({ allocationId: other.id, attempt: 1 });
      await allocations.release({ identity, allocationId: other.id });
      const asked = box.asked.length;
      expect(
        await cleanupWorkerAllocations({
          db,
          workerNode: remote,
          provider: replica([]),
        }),
      ).toBe(0);
      expect(box.asked.length).toBe(asked);
    } finally {
      stopping.abort();
      await serving;
    }
  });
});
