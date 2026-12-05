import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type DB, migrateToLatest } from "@catamorphic/db";
import { FsBackend, ProjectManager } from "@catamorphic/git";
import {
  type EnvironmentBinding,
  type EnvironmentProvider,
  SANDBOX_CAPABILITIES,
  SandboxLabelLedger,
  type SandboxProvider,
} from "@catamorphic/sandbox";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CatamorphicCore } from "../core.js";
import type { Identity } from "../identity.js";
import { WorkerNodesService } from "../services/worker-nodes-service.js";
import { RecordingAdapter } from "./recording-adapter.js";

/*
 * A chat whose create was lost and that nobody came back to never keeps its
 * machine running (ADR 0373): stopping a machine's quiet workspaces asks
 * the machine about that create, and stops the workspace once nothing of
 * it can land.
 */

const schema = "catamorphic_uncertain_quiet";
const tenantId = crypto.randomUUID();
const ada: Identity = { tenantId, externalUserId: "ada" };
const db = new Kysely<DB>({
  dialect: new PGliteDialect({
    pglite: new PGlite({ extensions: { pgcrypto } }),
  }),
  plugins: [new WithSchemaPlugin(schema)],
});

let tmpDir: string;
let core: CatamorphicCore;
let projectId: string;
let lease: { id: string; token: string };
let descriptor: EnvironmentBinding;
const asked: string[] = [];
const stoppedSandboxes: string[] = [];
/** Runs once when the machine's binding is next resolved: a hook between steps. */
const between: { next?: () => Promise<void> } = {};
const ledger = new SandboxLabelLedger();

/** A managed machine that keeps no sandboxes and answers from its ledger. */
const machine: SandboxProvider = {
  workspaceRoot: "/workspace",
  capabilities: [SANDBOX_CAPABILITIES.sandboxesByLabel],
  sandboxesByLabel: (label) => {
    asked.push(`${label.key}=${label.value}`);
    return ledger.answer({ label, find: async () => [] });
  },
  createSandbox: async () => {
    throw new Error("Not made here");
  },
  destroySandbox: async () => {},
  startSandbox: async () => {},
  stopSandbox: async (id) => {
    stoppedSandboxes.push(id);
  },
  getSandboxStatus: async () => "stopped",
  executeCommand: async () => ({ exitCode: 0, result: "" }),
  uploadFiles: async () => {},
  downloadFile: async () => "",
  gitClone: async () => {},
  gitCheckout: async () => {},
};

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-quiet-"));
  await migrateToLatest({ db, schema });
  const nodeId = `machine-${crypto.randomUUID().slice(0, 8)}`;
  descriptor = {
    id: nodeId,
    label: "Machine",
    trust: "managed",
    isolation: "sandbox",
    workloads: ["agent"],
    agentTopologies: ["controller"],
    capabilities: [SANDBOX_CAPABILITIES.sandboxesByLabel],
    resources: {},
  };
  lease = await new WorkerNodesService(db).register({
    tenantId,
    authorityId: "quiet",
    descriptor,
  });
  const environments: EnvironmentProvider = {
    get: async ({ allocationBindingId }) => {
      const hook = between.next;
      between.next = undefined;
      await hook?.();
      return allocationBindingId === nodeId
        ? {
            kind: "placed",
            binding: {
              descriptor,
              workerNodeId: nodeId,
              sandboxProvider: machine,
            },
          }
        : { kind: "absent" };
    },
  };
  const agent = {
    id: "worker",
    harness: { placement: "host" as const, adapter: new RecordingAdapter() },
    topology: "controller" as const,
  };
  core = new CatamorphicCore({
    hostId: "quiet-test-host",
    db,
    projectManager: new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
    ),
    environmentProvider: environments,
    codingAgent: {
      defaultAgentId: () => agent.id,
      get: (id) => (id === agent.id ? agent : undefined),
      list: () => [agent],
    },
  });
  projectId = (await core.projects.create(ada, { name: "Quiet" })).id;
}, 60_000);

afterAll(async () => {
  await db.destroy();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

it("stops a chat's workspace whose create was lost once its machine says nothing can land", async () => {
  const sessionId = crypto.randomUUID();
  await db
    .insertInto("agent_sessions")
    .values({ id: sessionId, project_id: projectId, external_user_id: "ada" })
    .execute();
  // The chat's create started on the machine; its host stopped before the
  // answer, and it let go of its hold.
  const allocation = await db
    .insertInto("execution_allocations")
    .values({
      tenant_id: tenantId,
      project_id: projectId,
      environment_name: "dev",
      binding_id: descriptor.id,
      workload_kind: "agent",
      root_workload_id: sessionId,
      worker_node_id: lease.id,
      policy_snapshot: JSON.stringify({
        binding: descriptor,
        requirements: { workload: "agent" },
      }),
      sandbox_creation_started: true,
      sandbox_creation_attempt: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("agent_sessions")
    .set({ allocation_id: allocation.id })
    .where("id", "=", sessionId)
    .execute();
  const sessions = core.agentSessions;
  if (!sessions) throw new Error("No agent sessions");
  expect(
    await sessions.stopQuietWorkspaces({ workerNodeId: lease.id }),
  ).toEqual({ stopped: 1, busy: 0 });
  expect(asked).toEqual([`allocationCreate=${allocation.id}/1`]);
  const after = await db
    .selectFrom("execution_allocations")
    .select(["status", "sandbox_creation_started"])
    .where("id", "=", allocation.id)
    .executeTakeFirstOrThrow();
  expect(after).toEqual({ status: "stopped", sandbox_creation_started: false });
});

it("never marks a workspace stopped past a sandbox its create recorded meanwhile", async () => {
  const sessionId = crypto.randomUUID();
  await db
    .insertInto("agent_sessions")
    .values({ id: sessionId, project_id: projectId, external_user_id: "ada" })
    .execute();
  const allocation = await db
    .insertInto("execution_allocations")
    .values({
      tenant_id: tenantId,
      project_id: projectId,
      environment_name: "dev",
      binding_id: descriptor.id,
      workload_kind: "agent",
      root_workload_id: sessionId,
      worker_node_id: lease.id,
      policy_snapshot: JSON.stringify({
        binding: descriptor,
        requirements: { workload: "agent" },
      }),
      sandbox_creation_started: true,
      sandbox_creation_attempt: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("agent_sessions")
    .set({ allocation_id: allocation.id })
    .where("id", "=", sessionId)
    .execute();
  // After the machine's workspaces were listed and before the lost create
  // is settled, the create's answer arrives and records its sandbox.
  between.next = async () => {
    await db
      .updateTable("execution_allocations")
      .set({ sandbox_provider_id: "sandbox-recorded" })
      .where("id", "=", allocation.id)
      .execute();
  };
  const sessions = core.agentSessions;
  if (!sessions) throw new Error("No agent sessions");
  const outcome = await sessions.stopQuietWorkspaces({
    workerNodeId: lease.id,
  });
  const after = await db
    .selectFrom("execution_allocations")
    .select("status")
    .where("id", "=", allocation.id)
    .executeTakeFirstOrThrow();
  // The sandbox recorded meanwhile is saved before anything stops; this
  // machine cannot save it, so the workspace keeps running, never marked
  // stopped with its work unsaved.
  expect(outcome).toEqual({ stopped: 0, busy: 1 });
  expect(after.status).toBe("active");
  expect(stoppedSandboxes).toEqual([]);
});
