import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type WorkerNodeLease, WorkerNodesService } from "@catamorphic/core";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import {
  type EnvironmentBinding,
  type EnvironmentRequirements,
  MACHINE_CAPABILITIES,
  signInCapability,
} from "@catamorphic/sandbox";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerWorkMachine } from "../cluster.js";
import type { MachinePrincipal } from "../machines/contract.js";
import type { ScheduledPlacement } from "./placement.js";

/**
 * Placement says why (ADR 0369). A host answers where work runs with one of
 * four things: placed; nothing online and open to it yet (it may wait); no
 * room right now (it may wait); or no machine open to it can ever run it,
 * with the machine judged and what it lacks. Two servers here share one
 * database: `fixed` makes no machines, `made` has a machines hook.
 */
const schema = `says_why_${randomUUID().replaceAll("-", "")}`;
const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL })
  : undefined;
const db = pool ? createDatabase({ pool, schema }) : undefined;
const projectId = randomUUID();
let root = "";

type Host = Awaited<ReturnType<typeof registerWorkMachine>>;
const hosts: {
  tenantId: string;
  host: Host;
  policies: Map<string, ScheduledPlacement>;
}[] = [];
const leases = new Map<string, WorkerNodeLease>();

/** What the evidence asked for: more memory than the machine type has. */
const TOO_MUCH: EnvironmentRequirements = {
  workload: "agent",
  resources: { memoryMb: 57_344, storageMb: 81_920 },
};
const FITS: EnvironmentRequirements = {
  workload: "agent",
  resources: { memoryMb: 32_768 },
};
const NO_MEMORY =
  "It asks for 57,344 MB of memory and this machine offers 47,442 MB";
const NO_STORAGE =
  "It asks for 81,920 MB of storage, which this machine can neither limit nor reserve (it reports no disk)";

/** A worker of 47,442 MB whose container backend reserves no storage. */
const descriptor = (args: {
  name: string;
  lane: string;
  memoryMb?: number;
  capabilities?: readonly string[];
}): EnvironmentBinding => ({
  id: `worker.${args.name}`,
  label: args.name,
  trust: "managed",
  isolation: "sandbox",
  workloads: ["agent"],
  agentTopologies: ["controller"],
  capabilities: ["network.egress", ...(args.capabilities ?? [])],
  resourceLimits: ["cpuMillis", "memoryMb"],
  resources: { cpuMillis: 8_000, memoryMb: args.memoryMb ?? 47_442 },
  // As a worker's connection stores them: its placement's labels too.
  labels: { lane: args.lane, node: `worker.${args.name}`, plane: "worker" },
});

async function server(args: { machinesOnDemand: boolean }) {
  if (!db) throw new Error("not set up");
  const tenantId = randomUUID();
  const policies = new Map<string, ScheduledPlacement>();
  // Each server is its own deployment, with a control machine of its own.
  const name = `${args.machinesOnDemand ? "made" : "fixed"}-${hosts.length}`;
  const host = await registerWorkMachine({
    db,
    tenantId,
    authorityId: `says-why-${name}`,
    nodeId: `control-${name}`,
    disposable: true,
    label: "Server",
    sandboxProvider: new LocalProcessSandboxProvider({
      root: path.join(root, name),
    }),
    // Workflow runs only: an agent's work is never judged against it.
    workloads: ["workflow"],
    placement: { workers: async () => policies },
    machinesOnDemand: args.machinesOnDemand,
  });
  hosts.push({ tenantId, host, policies });
  const nodes = new WorkerNodesService(db);
  return {
    tenantId,
    /** A worker of this server, serving in `lane` for `for` (null: anyone). */
    worker: async (worker: {
      name: string;
      lane: string;
      for: readonly MachinePrincipal[] | null;
      memoryMb?: number;
      capabilities?: readonly string[];
      leaving?: boolean;
      /** A spare of its project no chat key has taken (ADR 0360). */
      spare?: boolean;
      /**
       * Revoked, to be enrolled again: Work keeps its node and last offer,
       * and no placement until an operator issues its new code.
       */
      revoked?: boolean;
    }) => {
      const binding = descriptor(worker);
      const memoryMb = binding.resources.memoryMb ?? 0;
      leases.set(
        worker.name,
        await nodes.register({
          tenantId,
          authorityId: `says-why-${name}`,
          descriptor: binding,
          capacity: { workspaces: 4, cpuMillis: 8_000, memoryMb },
          defaults: { cpuMillis: 1_000, memoryMb: 1_024 },
        }),
      );
      if (worker.revoked) {
        await db
          .updateTable("worker_nodes")
          .set({ enabled: false })
          .where("id", "=", binding.id)
          .execute();
        return;
      }
      policies.set(binding.id, {
        labels: { lane: worker.lane },
        for: worker.for,
        trusted: false,
        accepting: !worker.leaving,
        leaving: worker.leaving ?? false,
        admissionRevision: null,
        ...(worker.spare ? { spare: true } : {}),
      });
    },
    place: (work: {
      lane: string;
      requirements: EnvironmentRequirements;
      chatKey?: string;
      owner?: string;
    }) =>
      host.environmentProvider.get({
        tenantId,
        projectId,
        pool: { lane: work.lane },
        requirements: work.requirements,
        ...(work.chatKey ? { chatKey: work.chatKey } : {}),
        ...(work.owner ? { ownerUserId: work.owner } : {}),
      }),
  };
}

/** The worker stopped calling: its lease is over. */
async function offline(name: string): Promise<void> {
  await db
    ?.updateTable("worker_nodes")
    .set({ lease_expires_at: new Date(0) })
    .where("id", "=", `worker.${name}`)
    .execute();
}

/** Other work holds this much of a worker's memory. */
async function holding(args: {
  tenantId: string;
  name: string;
  memoryMb: number;
}): Promise<void> {
  await db
    ?.insertInto("projects")
    .values({ id: projectId, tenant_id: args.tenantId, name: "Reviews" })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
  await db
    ?.insertInto("execution_allocations")
    .values({
      tenant_id: args.tenantId,
      project_id: projectId,
      environment_name: "review",
      workload_kind: "agent",
      root_workload_id: randomUUID(),
      binding_id: `worker.${args.name}`,
      worker_node_id: `worker.${args.name}`,
      policy_snapshot: JSON.stringify({}),
      reserved_memory_mb: args.memoryMb,
    })
    .execute();
}

beforeAll(async () => {
  if (!db) return;
  await migrateToLatest({ db, schema });
  root = fs.mkdtempSync(path.join(os.tmpdir(), "work-says-why-"));
}, 60_000);

afterAll(async () => {
  for (const { host } of hosts) await host.stop();
  await db?.schema.dropSchema(schema).cascade().execute();
  await db?.destroy();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!db)("placement says why (ADR 0369)", () => {
  it("fails at once when the chat's own machine can never run it, on a server that makes machines", async () => {
    const made = await server({ machinesOnDemand: true });
    const key = { project: projectId, key: "pr-4761" };
    // Before its machine enrolled there is nothing to judge: it waits.
    expect(
      await made.place({
        lane: "review",
        chatKey: key.key,
        requirements: TOO_MUCH,
      }),
    ).toEqual({ kind: "absent" });
    // The machine made for this chat key enrolls: the answer is known.
    await made.worker({ name: "pr-4761", lane: "review", for: [key] });
    expect(
      await made.place({
        lane: "review",
        chatKey: key.key,
        requirements: TOO_MUCH,
      }),
    ).toEqual({
      kind: "incompatible",
      unfit: {
        machine: { id: "worker.pr-4761", label: "pr-4761" },
        machines: 1,
        reasons: [NO_STORAGE, NO_MEMORY],
      },
    });
    // Work it can run is placed there.
    expect(
      await made.place({
        lane: "review",
        chatKey: key.key,
        requirements: FITS,
      }),
    ).toMatchObject({
      kind: "placed",
      binding: { workerNodeId: "worker.pr-4761" },
    });
    // Another chat's key is not this machine's: nothing is open to it.
    expect(
      await made.place({
        lane: "review",
        chatKey: "pr-4796",
        requirements: TOO_MUCH,
      }),
    ).toEqual({ kind: "absent" });
  });

  it("waits, saying why, when only shared machines are online and the server may make one that fits", async () => {
    const made = await server({ machinesOnDemand: true });
    await made.worker({ name: "made-shared", lane: "ci", for: null });
    // A plan that sizes machines from waiting work reads this wait.
    expect(await made.place({ lane: "ci", requirements: TOO_MUCH })).toEqual({
      kind: "absent",
      unfit: {
        machine: { id: "worker.made-shared", label: "made-shared" },
        machines: 1,
        reasons: [NO_STORAGE, NO_MEMORY],
      },
    });
  });

  it("waits when a project's pool has only a small machine online: the server may make one sized for the wait", async () => {
    const made = await server({ machinesOnDemand: true });
    // An on-demand pool for the project's own work: for one principal, and
    // not the machine made for this chat.
    await made.worker({
      name: "pool-1",
      lane: "project-pool",
      for: [{ project: projectId }],
    });
    for (const chatKey of ["pr-9", undefined])
      expect(
        await made.place({
          lane: "project-pool",
          requirements: TOO_MUCH,
          ...(chatKey ? { chatKey } : {}),
        }),
      ).toEqual({
        kind: "absent",
        unfit: {
          machine: { id: "worker.pool-1", label: "pool-1" },
          machines: 1,
          reasons: [NO_STORAGE, NO_MEMORY],
        },
      });
  });

  it("waits when the only machine online is a per-key policy's spare", async () => {
    const made = await server({ machinesOnDemand: true });
    await made.worker({
      name: "pr-spare-1",
      lane: "spares",
      for: [{ project: projectId }],
      spare: true,
    });
    // The spare is too small for this chat: one of its own may be made.
    expect(
      await made.place({
        lane: "spares",
        chatKey: "pr-10",
        requirements: TOO_MUCH,
      }),
    ).toMatchObject({
      kind: "absent",
      unfit: { machine: { id: "worker.pr-spare-1" }, machines: 1 },
    });
  });

  it("waits when a person's own small machine sits beside a shared pool that may grow", async () => {
    const made = await server({ machinesOnDemand: true });
    await made.worker({
      name: "desk-ada",
      lane: "team",
      for: [{ user: "ada" }],
    });
    await made.worker({ name: "team-1", lane: "team", for: null });
    // Not strict: her work may run on a shared machine made for it.
    expect(
      await made.place({ lane: "team", owner: "ada", requirements: TOO_MUCH }),
    ).toEqual({
      kind: "absent",
      unfit: {
        // Said of the machine nearest to her work: her own.
        machine: { id: "worker.desk-ada", label: "desk-ada" },
        machines: 2,
        reasons: [NO_STORAGE, NO_MEMORY],
      },
    });
  });

  it("fails at once on a server that makes no machines, judged against the closest of its machines", async () => {
    const fixed = await server({ machinesOnDemand: false });
    await fixed.worker({ name: "fixed-small", lane: "ci", for: null });
    await fixed.worker({
      name: "fixed-large",
      lane: "ci",
      for: null,
      memoryMb: 65_536,
    });
    expect(await fixed.place({ lane: "ci", requirements: TOO_MUCH })).toEqual({
      kind: "incompatible",
      unfit: {
        machine: { id: "worker.fixed-large", label: "fixed-large" },
        machines: 2,
        reasons: [NO_STORAGE],
      },
    });
  });

  it("waits for a machine that could run it and is not serving now", async () => {
    const fixed = await server({ machinesOnDemand: false });
    await fixed.worker({ name: "lane-small", lane: "nightly", for: null });
    await fixed.worker({
      name: "lane-large",
      lane: "nightly",
      for: null,
      memoryMb: 65_536,
    });
    const asks: EnvironmentRequirements = {
      workload: "agent",
      resources: { memoryMb: 57_344 },
    };
    expect(
      await fixed.place({ lane: "nightly", requirements: asks }),
    ).toMatchObject({
      kind: "placed",
      binding: { workerNodeId: "worker.lane-large" },
    });
    // The one that fits stops calling: it may come back, so the work waits
    // and says why the one online does not fit.
    await offline("lane-large");
    expect(await fixed.place({ lane: "nightly", requirements: asks })).toEqual({
      kind: "absent",
      unfit: {
        machine: { id: "worker.lane-small", label: "lane-small" },
        machines: 1,
        reasons: [NO_MEMORY],
      },
    });
    // One being destroyed will not come back.
    const leaving = await server({ machinesOnDemand: false });
    await leaving.worker({ name: "going-small", lane: "nightly", for: null });
    await leaving.worker({
      name: "going-large",
      lane: "nightly",
      for: null,
      memoryMb: 65_536,
      leaving: true,
    });
    expect(
      await leaving.place({ lane: "nightly", requirements: asks }),
    ).toMatchObject({
      kind: "incompatible",
      unfit: { machine: { id: "worker.going-small" }, machines: 1 },
    });
  });

  it("waits for a worker that was revoked to be enrolled again, when its last offer could run the work", async () => {
    const fixed = await server({ machinesOnDemand: false });
    await fixed.worker({ name: "kept-small", lane: "batch", for: null });
    await fixed.worker({
      name: "rekeyed-large",
      lane: "batch",
      for: null,
      memoryMb: 65_536,
      revoked: true,
    });
    const asks: EnvironmentRequirements = {
      workload: "agent",
      resources: { memoryMb: 57_344 },
    };
    // Not enrolled now, and known: it may be back, so this is not "never".
    expect(await fixed.place({ lane: "batch", requirements: asks })).toEqual({
      kind: "absent",
      unfit: {
        machine: { id: "worker.kept-small", label: "kept-small" },
        machines: 1,
        reasons: [NO_MEMORY],
      },
    });
    // One whose last offer could not run it either changes nothing.
    const none = await server({ machinesOnDemand: false });
    await none.worker({ name: "only-small", lane: "batch", for: null });
    await none.worker({
      name: "rekeyed-small",
      lane: "batch",
      for: null,
      revoked: true,
    });
    expect(
      await none.place({ lane: "batch", requirements: asks }),
    ).toMatchObject({
      kind: "incompatible",
      unfit: { machine: { id: "worker.only-small" }, machines: 1 },
    });
  });

  it("waits for a machine's first disk report rather than calling it unable to reserve storage", async () => {
    if (!db) throw new Error("not set up");
    const made = await server({ machinesOnDemand: true });
    const key = { project: projectId, key: "pr-disk" };
    // It connected before its first measurement: it says it measures.
    await made.worker({
      name: "pr-disk",
      lane: "storage",
      for: [key],
      capabilities: [MACHINE_CAPABILITIES.diskPending],
    });
    const asks: EnvironmentRequirements = {
      workload: "agent",
      resources: { memoryMb: 32_768, storageMb: 81_920 },
    };
    const place = () =>
      made.place({ lane: "storage", chatKey: key.key, requirements: asks });
    // The chat's own machine, online, and not "never": its report comes.
    expect(await place()).toEqual({ kind: "absent" });
    const lease = leases.get("pr-disk");
    if (!lease) throw new Error("not registered");
    const GIB = 1024 ** 3;
    await new WorkerNodesService(db).reportDisk({
      lease,
      disk: {
        path: "/var/lib/work",
        totalBytes: 200 * GIB,
        freeBytes: 180 * GIB,
        floorBytes: 10 * GIB,
        criticalBytes: GIB,
        measuredAt: new Date().toISOString(),
      },
    });
    // Reported: it reserves storage from then on, with no reconnect.
    expect(await place()).toMatchObject({
      kind: "placed",
      binding: {
        workerNodeId: "worker.pr-disk",
        descriptor: {
          capabilities: expect.arrayContaining([MACHINE_CAPABILITIES.disk]),
          resources: { storageMb: 190 * 1024 },
        },
      },
    });
    // A machine that measures no disk at all can never reserve storage.
    await made.worker({
      name: "pr-nodisk",
      lane: "storage",
      for: [{ project: projectId, key: "pr-nodisk" }],
    });
    expect(
      await made.place({
        lane: "storage",
        chatKey: "pr-nodisk",
        requirements: asks,
      }),
    ).toMatchObject({
      kind: "incompatible",
      unfit: {
        machine: { id: "worker.pr-nodisk" },
        reasons: [
          "It asks for 81,920 MB of storage, which this machine can neither limit nor reserve (it reports no disk)",
        ],
      },
    });
  });

  it("waits for room: what other work holds is not a reason", async () => {
    const fixed = await server({ machinesOnDemand: false });
    await fixed.worker({ name: "busy", lane: "busy", for: null });
    await holding({ tenantId: fixed.tenantId, name: "busy", memoryMb: 40_000 });
    // 32,768 MB fits the machine, and not beside the 40,000 MB in use.
    expect(await fixed.place({ lane: "busy", requirements: FITS })).toEqual({
      kind: "full",
      machine: { id: "worker.busy" },
    });
  });

  it("waits for its owner's sign-in rather than calling her machine unfit", async () => {
    const fixed = await server({ machinesOnDemand: false });
    const signedIn = signInCapability({ harness: "codex", member: "ada" });
    await fixed.worker({
      name: "ada-box",
      lane: "desk",
      for: [{ user: "ada" }],
    });
    const requirements: EnvironmentRequirements = {
      workload: "agent",
      capabilities: [signedIn],
    };
    expect(
      await fixed.place({ lane: "desk", owner: "ada", requirements }),
    ).toEqual({ kind: "absent" });
    // Signed in or not, a machine too small for the work never runs it.
    expect(
      await fixed.place({
        lane: "desk",
        owner: "ada",
        requirements: { ...requirements, resources: { memoryMb: 57_344 } },
      }),
    ).toMatchObject({
      kind: "incompatible",
      unfit: {
        machine: { id: "worker.ada-box" },
        machines: 1,
        reasons: [NO_MEMORY],
      },
    });
  });
});
