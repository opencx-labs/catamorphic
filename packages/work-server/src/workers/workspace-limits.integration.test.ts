import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkerNodesService } from "@catamorphic/core";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import type { EnvironmentBinding } from "@catamorphic/sandbox";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ownerCeiling, registerWorkMachine } from "../cluster.js";
import type { DesiredMachine } from "../machines/contract.js";
import { plannedMachine } from "../machines/sequencer.js";
import { MachineStore } from "./machine-store.js";

/**
 * Where a sandbox's ceiling comes from (ADR 0362): a machine whose
 * principals name one owner offers its whole budget to whatever is placed
 * there; a machine shared by several offers none, so a sandbox there is
 * held to what it reserves.
 */
const BUDGET = { cpuMillis: 8000, memoryMb: 16_384 };

describe("ownerCeiling", () => {
  it("offers the budget of a machine of one owner, and nothing otherwise", () => {
    const capacity = { workspaces: 4, ...BUDGET };
    expect(ownerCeiling({ for: [{ user: "ada" }], capacity })).toEqual(BUDGET);
    expect(
      ownerCeiling({ for: [{ project: randomUUID() }], capacity }),
    ).toEqual(BUDGET);
    expect(
      ownerCeiling({
        for: [{ project: randomUUID(), key: "pr-1" }],
        capacity,
      }),
    ).toEqual(BUDGET);
    expect(
      ownerCeiling({ for: [{ user: "ada" }, { user: "bob" }], capacity }),
    ).toBeUndefined();
    expect(ownerCeiling({ for: null, capacity })).toBeUndefined();
    expect(ownerCeiling({ for: [], capacity })).toBeUndefined();
    expect(
      // A machine that reports workspace slots alone.
      ownerCeiling({ for: [{ user: "ada" }], capacity: {} }),
    ).toBeUndefined();
    expect(ownerCeiling({ for: [{ user: "ada" }], capacity: null })).toBe(
      undefined,
    );
  });
});

const schema = `limits_${randomUUID().replaceAll("-", "")}`;
const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL })
  : undefined;
const db = pool ? createDatabase({ pool, schema }) : undefined;
const tenantId = randomUUID();
const projectId = randomUUID();
const authorityId = "workspace-limits";
let root = "";
let machine: Awaited<ReturnType<typeof registerWorkMachine>> | undefined;
let store: MachineStore | undefined;
let nodes: WorkerNodesService | undefined;

const worker = (desired: DesiredMachine): EnvironmentBinding => ({
  id: `worker.${desired.name}`,
  label: desired.name,
  trust: "managed",
  isolation: "sandbox",
  workloads: ["agent"],
  agentTopologies: ["controller"],
  capabilities: ["network.egress"],
  resourceLimits: ["cpuMillis", "memoryMb"],
  resources: BUDGET,
  labels: {
    ...desired.labels,
    node: `worker.${desired.name}`,
    plane: "worker",
  },
});

/** A machine the plan named that connected and serves. */
async function serving(desired: DesiredMachine): Promise<void> {
  if (!store || !nodes) throw new Error("not set up");
  await store.intend({ machine: plannedMachine(desired) });
  await nodes.register({
    tenantId,
    authorityId,
    descriptor: worker(desired),
    capacity: { workspaces: 4, ...BUDGET },
    defaults: { cpuMillis: 4000, memoryMb: 8192 },
  });
  await store.setPhase({ name: desired.name, phase: "running" });
  await store.openPlacement({ name: desired.name });
}

beforeAll(async () => {
  if (!db) return;
  await migrateToLatest({ db, schema });
  await db
    .insertInto("tenants")
    .values({ id: tenantId, name: "Limits" })
    .execute();
  await db
    .insertInto("projects")
    .values({ id: projectId, tenant_id: tenantId, name: "Limits" })
    .execute();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "work-workspace-limits-"));
  nodes = new WorkerNodesService(db);
  store = new MachineStore({
    db,
    nodes,
    tenantId,
    authorityId,
    enrollmentSecret: "workspace-limits-test-secret",
  });
  const placements = store;
  machine = await registerWorkMachine({
    db,
    tenantId,
    authorityId,
    nodeId: "control",
    disposable: true,
    label: "Server",
    sandboxProvider: new LocalProcessSandboxProvider({
      root: path.join(root, "control"),
    }),
    // Workflows only: chats go to the workers.
    workloads: ["workflow"],
    placement: { workers: () => placements.placements() },
  });
  await serving({
    name: "ada-own",
    for: [{ user: "ada" }],
    labels: { lane: "own" },
  });
  await serving({
    name: "team",
    for: [{ user: "ada" }, { user: "bob" }],
    labels: { lane: "team" },
  });
  await serving({
    name: "review",
    for: [{ project: projectId }],
    labels: { lane: "review" },
  });
}, 60_000);

afterAll(async () => {
  await machine?.stop();
  await db?.schema.dropSchema(schema).cascade().execute();
  await db?.destroy();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!db)("placement's ceiling (ADR 0362)", () => {
  const place = async (args: { lane: string; owner?: string }) => {
    const answer = await machine?.environmentProvider.get({
      tenantId,
      projectId,
      pool: { lane: args.lane },
      requirements: { workload: "agent" },
      ...(args.owner ? { ownerUserId: args.owner } : {}),
    });
    return answer?.kind === "placed" ? answer.binding : undefined;
  };

  it("offers a member's own machine's whole budget", async () => {
    expect(await place({ lane: "own", owner: "ada" })).toMatchObject({
      workerNodeId: "worker.ada-own",
      ceiling: BUDGET,
    });
  });

  it("offers a project's own machine's whole budget to its work", async () => {
    expect(await place({ lane: "review" })).toMatchObject({
      workerNodeId: "worker.review",
      ceiling: BUDGET,
    });
  });

  it("offers nothing beyond the reservation on a machine several people share", async () => {
    const shared = await place({ lane: "team", owner: "ada" });
    expect(shared?.workerNodeId).toBe("worker.team");
    expect(shared?.ceiling).toBeUndefined();
  });
});
