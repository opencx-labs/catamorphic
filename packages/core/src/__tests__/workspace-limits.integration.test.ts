import { randomUUID } from "node:crypto";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import type {
  CreateSandboxOpts,
  EnvironmentBinding,
  EnvironmentLimits,
  EnvironmentRequirements,
  SandboxProvider,
} from "@catamorphic/sandbox";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { allocationSandboxProvider } from "../services/allocation-sandbox-provider.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import {
  admissionPolicy,
  type EnvironmentAdmission,
} from "../services/execution-environments-service.js";

/**
 * A chat reserves what it needs and may use what its machine has (ADR
 * 0362): admission reserves `resources` against the machine's budget, and
 * the sandbox's ceiling is fixed where the machine is known. A machine of
 * one owner offers its whole budget, a shared one the reservation, an
 * Environment's `limits` win, and nothing exceeds the machine's budget.
 */
const schema = `limits_${randomUUID().replaceAll("-", "")}`;
const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL })
  : undefined;
const db = pool ? createDatabase({ pool, schema }) : undefined;
const identity = { tenantId: randomUUID(), externalUserId: "ada" };
const projectId = randomUUID();
/** An 8-CPU, 16 GiB machine whose chats reserve 4 CPUs and 8 GiB each. */
const BUDGET = { cpuMillis: 8000, memoryMb: 16_384 };
const DEFAULTS = { cpuMillis: 4000, memoryMb: 8192 };

beforeAll(async () => {
  if (!db) return;
  await migrateToLatest({ db, schema });
  await db
    .insertInto("tenants")
    .values({ id: identity.tenantId, name: "Limits" })
    .execute();
  await db
    .insertInto("projects")
    .values({ id: projectId, tenant_id: identity.tenantId, name: "Limits" })
    .execute();
});
afterAll(async () => {
  await db?.schema.dropSchema(schema).cascade().execute();
  await db?.destroy();
});

const binding = (
  overrides: Partial<EnvironmentBinding> = {},
): EnvironmentBinding => ({
  id: `worker.${randomUUID()}`,
  label: "Machine",
  trust: "managed",
  isolation: "sandbox",
  workloads: ["agent"],
  agentTopologies: ["controller"],
  capabilities: [],
  resourceLimits: ["cpuMillis", "memoryMb"],
  resources: BUDGET,
  ...overrides,
});

/** An admission as the Environment service makes it, on `descriptor`. */
const admitted = (args: {
  descriptor: EnvironmentBinding;
  requirements?: Omit<EnvironmentRequirements, "workload">;
  /** The placement's own ceiling: a machine of one owner offers its budget. */
  ceiling?: EnvironmentLimits;
}): EnvironmentAdmission => ({
  environmentName: "default",
  reason: "requested",
  runtime: {
    descriptor: args.descriptor,
    workerNodeId: args.descriptor.id,
    ...(args.ceiling ? { ceiling: args.ceiling } : {}),
  },
  binding: args.descriptor,
  effectiveRequirements: { workload: "agent", ...args.requirements },
  sandbox: {},
  personalCredentials: false,
  isolated: true,
  wait: {
    environmentName: "default",
    pool: {},
    owner: "ada",
    key: null,
    requirements: { resources: {}, capabilities: [] },
    waitMinutes: 0,
  },
});

describe.skipIf(!db)("a workspace's ceiling (ADR 0362)", () => {
  const allocations = () => {
    if (!db) throw new Error("no database");
    return new ExecutionAllocationsService(db);
  };
  /** A machine of `capacity`, and one workspace placed on it. */
  const place = async (args: {
    descriptor?: EnvironmentBinding;
    capacity?: { cpuMillis?: number; memoryMb?: number };
    requirements?: Omit<EnvironmentRequirements, "workload">;
    ceiling?: EnvironmentLimits;
  }) => {
    if (!db) throw new Error("no database");
    const descriptor = args.descriptor ?? binding();
    await db
      .insertInto("worker_nodes")
      .values({
        id: descriptor.id,
        tenant_id: identity.tenantId,
        authority_id: "limits",
        descriptor: JSON.stringify(descriptor),
        capacity: JSON.stringify({
          workspaces: 4,
          ...(args.capacity ?? BUDGET),
        }),
        default_resources: JSON.stringify(DEFAULTS),
        lease_token: randomUUID(),
        lease_expires_at: new Date(Date.now() + 60_000),
      })
      .execute();
    const allocation = await allocations().create({
      identity,
      projectId,
      environmentName: "default",
      workloadKind: "agent",
      rootWorkloadId: randomUUID(),
      workerNodeId: descriptor.id,
      policy: admissionPolicy({
        admission: admitted({
          descriptor,
          ...(args.requirements ? { requirements: args.requirements } : {}),
          ...(args.ceiling ? { ceiling: args.ceiling } : {}),
        }),
        connections: [],
      }),
    });
    const row = await db
      .selectFrom("execution_allocations")
      .select(["reserved_cpu_millis", "reserved_memory_mb"])
      .where("id", "=", allocation.id)
      .executeTakeFirstOrThrow();
    const createSandbox = vi.fn(async (_opts: CreateSandboxOpts) => ({
      id: "sandbox",
      providerId: `sandbox-${allocation.id}`,
      sandboxType: "execution" as const,
      status: "started" as const,
    }));
    const provider: SandboxProvider = {
      workspaceRoot: "/workspace",
      createSandbox,
      destroySandbox: async () => {},
      startSandbox: async () => {},
      stopSandbox: async () => {},
      getSandboxStatus: async () => "started",
      executeCommand: async () => ({ exitCode: 0, result: "" }),
      uploadFiles: async () => {},
      downloadFile: async () => "",
      gitClone: async () => {},
      gitCheckout: async () => {},
    };
    await allocationSandboxProvider({
      db,
      allocation,
      provider,
    }).createSandbox({});
    return {
      allocation,
      reserved: {
        cpuMillis: row.reserved_cpu_millis,
        memoryMb: row.reserved_memory_mb,
      },
      given: createSandbox.mock.calls[0]?.[0]?.resources,
    };
  };

  it("gives a sandbox on a machine of one owner the machine's whole budget, reserving the default", async () => {
    const placed = await place({ ceiling: BUDGET });
    expect(placed.reserved).toEqual(DEFAULTS);
    expect(placed.allocation.policy.requirements).toMatchObject({
      resources: DEFAULTS,
      limits: BUDGET,
    });
    expect(placed.given).toMatchObject(BUDGET);
  });

  it("gives a sandbox on a shared machine what it reserves", async () => {
    const placed = await place({});
    expect(placed.reserved).toEqual(DEFAULTS);
    expect(placed.allocation.policy.requirements.limits).toBeUndefined();
    expect(placed.given).toMatchObject(DEFAULTS);
  });

  it("takes the Environment's limits over the machine's own ceiling, key by key", async () => {
    const placed = await place({
      ceiling: BUDGET,
      requirements: {
        resources: { cpuMillis: 2000, memoryMb: 4096 },
        limits: { cpuMillis: 6000 },
      },
    });
    expect(placed.reserved).toEqual({ cpuMillis: 2000, memoryMb: 4096 });
    expect(placed.given).toMatchObject({ cpuMillis: 6000, memoryMb: 16_384 });
  });

  it("takes the Environment's limits on a shared machine too", async () => {
    const placed = await place({
      requirements: { limits: { cpuMillis: 6000, memoryMb: 12_288 } },
    });
    expect(placed.reserved).toEqual(DEFAULTS);
    expect(placed.given).toMatchObject({ cpuMillis: 6000, memoryMb: 12_288 });
  });

  it("never gives more than the machine's budget", async () => {
    const placed = await place({
      requirements: { limits: { cpuMillis: 64_000, memoryMb: 1_000_000 } },
    });
    expect(placed.given).toMatchObject(BUDGET);
  });

  it("never gives less than the reservation", async () => {
    // An agent reserving more than its Environment's limit allows.
    const placed = await place({
      requirements: {
        resources: { cpuMillis: 6000, memoryMb: 12_288 },
        limits: { cpuMillis: 5000, memoryMb: 10_240 },
      },
    });
    expect(placed.given).toMatchObject({ cpuMillis: 6000, memoryMb: 12_288 });
  });

  it("takes a microsandbox machine's budget in whole cores", async () => {
    const placed = await place({
      descriptor: binding({ backend: { kind: "microsandbox" } }),
      capacity: { cpuMillis: 7500, memoryMb: 16_384 },
      ceiling: { cpuMillis: 7500, memoryMb: 16_384 },
    });
    expect(placed.given).toMatchObject({ cpuMillis: 7000, memoryMb: 16_384 });
  });

  it("gives no ceiling a machine cannot enforce", async () => {
    const placed = await place({
      descriptor: binding({ resourceLimits: ["memoryMb"] }),
      ceiling: BUDGET,
    });
    expect(placed.allocation.policy.requirements.limits).toEqual({
      memoryMb: BUDGET.memoryMb,
    });
  });
});
