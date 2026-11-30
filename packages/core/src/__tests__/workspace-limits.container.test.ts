import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ContainerSandboxProvider,
  DockerClient,
  dockerEndpoint,
  probeContainerSupport,
} from "@catamorphic/container";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import type {
  EnvironmentBinding,
  EnvironmentLimits,
} from "@catamorphic/sandbox";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allocationSandboxProvider } from "../services/allocation-sandbox-provider.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { admissionPolicy } from "../services/execution-environments-service.js";

/**
 * A workspace's container is given its ceiling, and its Allocation keeps
 * its reservation (ADR 0362): on a machine of one owner the container may
 * use the machine's whole budget, on a shared one what it reserves.
 *
 * Real containers, as packages/container's own tests: WORK_TEST_CONTAINER=1
 * with a Docker daemon (gVisor unless WORK_TEST_CONTAINER_RUNTIME=runc),
 * and DATABASE_URL.
 */
const enabled =
  process.env.WORK_TEST_CONTAINER === "1" && Boolean(process.env.DATABASE_URL);
const IMAGE =
  process.env.WORK_TEST_CONTAINER_IMAGE ??
  "oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a";
const MINUTES = 60_000;
/** A 2-CPU, 1 GiB machine whose workspaces reserve half of each. */
const BUDGET = { cpuMillis: 2000, memoryMb: 1024 };
const DEFAULTS = { cpuMillis: 1000, memoryMb: 512 };
const MIB = 1024 * 1024;

describe.skipIf(!enabled)("a workspace container's ceiling (ADR 0362)", () => {
  const schema = `limits_${randomUUID().replaceAll("-", "")}`;
  const identity = { tenantId: randomUUID(), externalUserId: "ada" };
  const projectId = randomUUID();
  const docker = new DockerClient(dockerEndpoint(process.env.DOCKER_HOST));
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const db = createDatabase({ pool, schema });
  let root = "";
  let provider: ContainerSandboxProvider;
  const sandboxes: string[] = [];

  beforeAll(async () => {
    const support = await probeContainerSupport(docker);
    if (!support.ok) throw new Error(support.reason);
    const wanted = process.env.WORK_TEST_CONTAINER_RUNTIME ?? "runsc";
    if (wanted === "runsc" && !support.runsc)
      throw new Error(
        "The daemon has no runsc runtime; set WORK_TEST_CONTAINER_RUNTIME=runc to run under runc",
      );
    root = fs.mkdtempSync(path.join(os.tmpdir(), "work-limits-ctest-"));
    if (!(await docker.inspectImage(IMAGE))) await docker.pullImage(IMAGE);
    provider = new ContainerSandboxProvider({
      docker,
      runtime:
        wanted === "runsc" && support.runsc
          ? support.runsc
          : { kind: "runc", ...support.runc },
      stateDirectory: path.join(root, "state"),
      image: IMAGE,
      namePrefix: "work-limits-test",
      setupCommand: "",
    });
    await migrateToLatest({ db, schema });
    await db
      .insertInto("tenants")
      .values({ id: identity.tenantId, name: "Limits" })
      .execute();
    await db
      .insertInto("projects")
      .values({ id: projectId, tenant_id: identity.tenantId, name: "Limits" })
      .execute();
  }, 10 * MINUTES);

  afterAll(async () => {
    for (const id of sandboxes)
      await provider?.destroySandbox(id).catch(() => {});
    await db.schema.dropSchema(schema).cascade().execute();
    await db.destroy();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }, 5 * MINUTES);

  /** One workspace on a machine of BUDGET, its container made and inspected. */
  const workspace = async (ceiling?: EnvironmentLimits) => {
    const descriptor: EnvironmentBinding = {
      id: `worker.${randomUUID()}`,
      label: "Machine",
      trust: "managed",
      isolation: "sandbox",
      workloads: ["agent"],
      agentTopologies: ["controller"],
      capabilities: [],
      resourceLimits: [...provider.resourceLimits],
      resources: BUDGET,
    };
    await db
      .insertInto("worker_nodes")
      .values({
        id: descriptor.id,
        tenant_id: identity.tenantId,
        authority_id: "limits",
        descriptor: JSON.stringify(descriptor),
        capacity: JSON.stringify({ workspaces: 4, ...BUDGET }),
        default_resources: JSON.stringify(DEFAULTS),
        lease_token: randomUUID(),
        lease_expires_at: new Date(Date.now() + 10 * MINUTES),
      })
      .execute();
    const allocation = await new ExecutionAllocationsService(db).create({
      identity,
      projectId,
      environmentName: "default",
      workloadKind: "agent",
      rootWorkloadId: randomUUID(),
      workerNodeId: descriptor.id,
      policy: admissionPolicy({
        admission: {
          environmentName: "default",
          reason: "requested",
          runtime: {
            descriptor,
            workerNodeId: descriptor.id,
            ...(ceiling ? { ceiling } : {}),
          },
          binding: descriptor,
          effectiveRequirements: { workload: "agent" },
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
        },
        connections: [],
      }),
    });
    const handle = await allocationSandboxProvider({
      db,
      allocation,
      provider,
    }).createSandbox({ labels: { owner: "fix-resource-limits" } });
    sandboxes.push(handle.providerId);
    const row = await db
      .selectFrom("execution_allocations")
      .select(["reserved_cpu_millis", "reserved_memory_mb"])
      .where("id", "=", allocation.id)
      .executeTakeFirstOrThrow();
    return {
      reserved: [row.reserved_cpu_millis, row.reserved_memory_mb],
      container: await docker.inspectContainer(handle.providerId),
    };
  };

  it(
    "gives a machine of one owner's whole budget to the container and reserves the default",
    async () => {
      const placed = await workspace(BUDGET);
      expect(placed.reserved).toEqual([DEFAULTS.cpuMillis, DEFAULTS.memoryMb]);
      expect(placed.container).toMatchObject({
        HostConfig: {
          NanoCpus: BUDGET.cpuMillis * 1_000_000,
          Memory: BUDGET.memoryMb * MIB,
          MemorySwap: BUDGET.memoryMb * MIB,
        },
      });
    },
    10 * MINUTES,
  );

  it(
    "holds a container on a shared machine to what it reserves",
    async () => {
      const placed = await workspace();
      expect(placed.reserved).toEqual([DEFAULTS.cpuMillis, DEFAULTS.memoryMb]);
      expect(placed.container).toMatchObject({
        HostConfig: {
          NanoCpus: DEFAULTS.cpuMillis * 1_000_000,
          Memory: DEFAULTS.memoryMb * MIB,
        },
      });
    },
    10 * MINUTES,
  );
});
