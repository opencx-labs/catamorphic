import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EnvironmentCapacityError,
  ExecutionAllocationsService,
  WorkerNodesService,
} from "@catamorphic/core";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import type { EnvironmentBinding } from "@catamorphic/sandbox";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerWorkMachine } from "../cluster.js";
import type { DesiredMachine } from "../machines/contract.js";
import { plannedMachine } from "../machines/sequencer.js";
import { MachineStore } from "./machine-store.js";

/**
 * A spare is handed to the first chat key placed on it (ADR 0360), in the
 * transaction that reserves that chat's capacity, under the machine's row
 * lock: two keys admitted against one spare at the same moment never both
 * land on it. And a machine kept for one key takes its project's machine
 * preparations, which have no key (ADR 0372).
 */
const schema = `spares_${randomUUID().replaceAll("-", "")}`;
const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL })
  : undefined;
const db = pool ? createDatabase({ pool, schema }) : undefined;
const tenantId = randomUUID();
const projectId = randomUUID();
const otherProject = randomUUID();
const authorityId = "spare-handoff";
let root = "";
let machine: Awaited<ReturnType<typeof registerWorkMachine>> | undefined;
let store: MachineStore | undefined;
let nodes: WorkerNodesService | undefined;

const worker = (name: string): EnvironmentBinding => ({
  id: `worker.${name}`,
  label: name,
  trust: "managed",
  isolation: "sandbox",
  workloads: ["agent"],
  agentTopologies: ["controller"],
  capabilities: ["network.egress"],
  resourceLimits: [],
  resources: {},
  labels: { node: `worker.${name}`, plane: "worker" },
});

/** A machine the plan named that connected and serves. */
async function serving(desired: DesiredMachine): Promise<void> {
  if (!store || !nodes) throw new Error("not set up");
  await store.intend({ machine: plannedMachine(desired) });
  await nodes.register({
    tenantId,
    authorityId,
    descriptor: worker(desired.name),
    capacity: { workspaces: 4 },
  });
  await store.setPhase({ name: desired.name, phase: "running" });
  await store.openPlacement({ name: desired.name });
}

beforeAll(async () => {
  if (!db) return;
  await migrateToLatest({ db, schema });
  await db
    .insertInto("tenants")
    .values({ id: tenantId, name: "Spares" })
    .execute();
  for (const id of [projectId, otherProject])
    await db
      .insertInto("projects")
      .values({ id, tenant_id: tenantId, name: `Project ${id.slice(0, 4)}` })
      .execute();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "work-spare-handoff-"));
  nodes = new WorkerNodesService(db);
  store = new MachineStore({
    db,
    nodes,
    tenantId,
    authorityId,
    enrollmentSecret: "spare-handoff-test-secret",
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
}, 60_000);

afterAll(async () => {
  await machine?.stop();
  await db?.schema.dropSchema(schema).cascade().execute();
  await db?.destroy();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!db)("handing a spare to a chat key (ADR 0360)", () => {
  interface Work {
    project?: string;
    chatKey?: string;
    prepare?: boolean;
    workerNodeId?: string;
    environment?: string;
  }
  /** The machine the work is placed on, if it is placed. */
  const place = async (args: Work) => {
    const placed = await answer(args);
    return placed?.kind === "placed" ? placed.binding : undefined;
  };
  /** The host's whole answer. */
  const answer = (args: Work) =>
    machine?.environmentProvider.get({
      tenantId,
      projectId: args.project ?? projectId,
      pool: {},
      requirements: { workload: "agent" },
      ...(args.chatKey ? { chatKey: args.chatKey } : {}),
      ...(args.prepare ? { prepare: true } : {}),
      ...(args.workerNodeId ? { workerNodeId: args.workerNodeId } : {}),
      ...(args.environment ? { environment: args.environment } : {}),
    });
  const allocations = () => {
    if (!db || !store) throw new Error("not set up");
    const machines = store;
    return new ExecutionAllocationsService(db, {
      placed: async ({ transaction, workerNodeId, policy }) => {
        await machines.claimSpare({
          transaction,
          nodeId: workerNodeId,
          projectId,
          chatKey: policy.chatKey,
        });
      },
    });
  };
  /** Reserve a chat's capacity where it was admitted, as its turn does. */
  const allocate = async (args: {
    chatKey?: string;
    binding: EnvironmentBinding;
    workerNodeId: string;
  }) =>
    allocations().create({
      identity: { tenantId, externalUserId: "project" },
      projectId,
      environmentName: "review",
      workloadKind: "agent",
      rootWorkloadId: randomUUID(),
      workerNodeId: args.workerNodeId,
      policy: {
        binding: args.binding,
        requirements: { workload: "agent" },
        ...(args.chatKey ? { chatKey: args.chatKey } : {}),
      },
    });
  const fact = async (name: string) =>
    (await store?.records())?.find((record) => record.facts.name === name)
      ?.facts;

  it("places one of two chats admitted at the same moment, and the machine is that key's", async () => {
    await serving({
      name: "spare-1",
      for: [{ project: projectId }],
      spare: true,
    });
    expect(await fact("spare-1")).toMatchObject({
      spare: true,
      for: [{ project: projectId }],
      state: "serving",
    });
    // Both chats are admitted against the spare before either is placed.
    const [first, second] = await Promise.all([
      place({ chatKey: "pr-1" }),
      place({ chatKey: "pr-2" }),
    ]);
    expect(first?.workerNodeId).toBe("worker.spare-1");
    expect(second?.workerNodeId).toBe("worker.spare-1");
    if (!first || !second) throw new Error("not admitted");
    const placed = await Promise.allSettled([
      allocate({
        chatKey: "pr-1",
        binding: first.descriptor,
        workerNodeId: "worker.spare-1",
      }),
      allocate({
        chatKey: "pr-2",
        binding: second.descriptor,
        workerNodeId: "worker.spare-1",
      }),
    ]);
    const won = placed.flatMap((outcome, index) =>
      outcome.status === "fulfilled" ? [index] : [],
    );
    const lost = placed.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    );
    // Exactly one landed; the other is refused as a full machine is, so
    // its chat is placed again.
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toBeInstanceOf(EnvironmentCapacityError);
    const [winner, loser] = won[0] === 0 ? ["pr-1", "pr-2"] : ["pr-2", "pr-1"];
    expect(await fact("spare-1")).toMatchObject({
      spare: false,
      for: [{ project: projectId, key: winner }],
      holding: { workspaces: 1 },
    });
    // Placed again, the other key finds no machine: it waits for one.
    expect(await answer({ chatKey: loser })).toEqual({ kind: "absent" });
    // The winner's later work lands there, on a machine now its own.
    const again = await place({ chatKey: winner });
    expect(again).toMatchObject({
      workerNodeId: "worker.spare-1",
      servesOnlyOwner: true,
    });
    // Its revision changed with the hand-off, and nothing was reset.
    expect(again?.descriptor.admissionRevision).not.toBe(
      first.descriptor.admissionRevision,
    );
    const row = await store?.row({ name: "spare-1" });
    expect(row).toMatchObject({ reset_pending: false, spare: false });
  });

  it("gives a spare no keyless work of its project, and none of another project's", async () => {
    await serving({
      name: "spare-2",
      for: [{ project: projectId }],
      spare: true,
    });
    expect(await answer({})).toEqual({ kind: "absent" });
    expect(
      await place({ project: otherProject, chatKey: "pr-1" }),
    ).toBeUndefined();
    // Its project's preparation is placed there and leaves it a spare.
    const fill = await place({
      prepare: true,
      workerNodeId: "worker.spare-2",
    });
    expect(fill?.workerNodeId).toBe("worker.spare-2");
    if (!fill) throw new Error("not admitted");
    await allocate({
      binding: fill.descriptor,
      workerNodeId: "worker.spare-2",
    });
    expect(await fact("spare-2")).toMatchObject({
      spare: true,
      for: [{ project: projectId }],
    });
  });

  it("places a project's machine preparation on a machine kept for one of its chat keys", async () => {
    await serving({
      name: "keyed-1",
      for: [{ project: projectId, key: "pr-9" }],
    });
    // A preparation runs as the project, with no key.
    expect(
      (await place({ prepare: true, workerNodeId: "worker.keyed-1" }))
        ?.workerNodeId,
    ).toBe("worker.keyed-1");
    // Other keyless work of the project still does not land there.
    expect(await answer({ workerNodeId: "worker.keyed-1" })).toEqual({
      kind: "absent",
    });
    // Nor does keyless work that only says it prepares, naming no machine
    // (ADR 0372).
    expect(await place({ prepare: true })).toBeUndefined();
    // Nor another project's preparation.
    expect(
      await place({
        project: otherProject,
        prepare: true,
        workerNodeId: "worker.keyed-1",
      }),
    ).toBeUndefined();
  });

  it("prefers a spare prepared for the chat's Environment", async () => {
    if (!db) throw new Error("not set up");
    // Both earlier spares are taken or holding; these two are fresh.
    await store?.configure({
      name: "spare-2",
      labels: {},
      trusted: false,
      reason: null,
      lostAfterMinutes: null,
      spare: false,
    });
    await serving({
      name: "a-cold",
      for: [{ project: projectId }],
      spare: true,
    });
    await serving({
      name: "b-warm",
      for: [{ project: projectId }],
      spare: true,
    });
    expect(
      (await place({ chatKey: "pr-20", environment: "review" }))?.workerNodeId,
    ).toBe("worker.a-cold");
    await db
      .insertInto("machine_preparations")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        environment_name: "review",
        worker_node_id: "worker.b-warm",
        status: "succeeded",
        image_at: new Date(),
        finished_at: new Date(),
      })
      .execute();
    expect(
      (await place({ chatKey: "pr-20", environment: "review" }))?.workerNodeId,
    ).toBe("worker.b-warm");
    // For another Environment it is as cold as the other.
    expect(
      (await place({ chatKey: "pr-20", environment: "build" }))?.workerNodeId,
    ).toBe("worker.a-cold");
    expect((await fact("b-warm"))?.preparations).toMatchObject([
      { project: projectId, environment: "review", status: "prepared" },
    ]);
    expect((await fact("a-cold"))?.preparations).toEqual([]);
  });

  it("says which machines take a project's preparations, online or not, and knows nothing of the rest", async () => {
    await serving({ name: "desk-1", for: [{ user: "ada" }] });
    await serving({ name: "nobody-1", for: [] });
    await serving({ name: "open-1" });
    const admits = (nodeId: string, project = projectId) =>
      store?.admitsProjectWork({ nodeId, projectId: project });
    // Its own: a machine for the project, for one of its keys, for anyone,
    // and the server's own machine.
    expect(await admits("worker.a-cold")).toBe(true);
    expect(await admits("worker.keyed-1")).toBe(true);
    expect(await admits("worker.open-1")).toBe(true);
    expect(await admits("control")).toBe(true);
    // Not its own: another project's, a member's, nobody's, and one Work
    // does not know all read the same.
    expect(await admits("worker.keyed-1", otherProject)).toBe(false);
    expect(await admits("worker.a-cold", otherProject)).toBe(false);
    expect(await admits("worker.desk-1")).toBe(false);
    expect(await admits("worker.nobody-1")).toBe(false);
    expect(await admits("worker.never-made")).toBe(false);
  });

  it("owes the host's onConnected a call once a machine serves, until it heard", async () => {
    const pending = async () =>
      (await store?.records())?.find((record) => record.facts.name === "a-cold")
        ?.connectedPending;
    expect(await pending()).toBe(true);
    await store?.heardConnected({ name: "a-cold" });
    expect(await pending()).toBe(false);
  });
});
