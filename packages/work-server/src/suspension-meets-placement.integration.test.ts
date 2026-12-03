import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EnvironmentBindingUnavailableError } from "@catamorphic/core";
import { MACHINE_CAPABILITIES } from "@catamorphic/sandbox";
import { WORKFLOW_PACKAGE_VERSION } from "@catamorphic/workflow";
import { expect, it } from "vitest";
import type { MachinesHook } from "./machines/contract.js";
import {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "./server.js";
import { createTestDatabase, testServerOptions } from "./test-support.js";

/*
 * Where a suspension meets placement (ADRs 0368, 0369, 0370), on real
 * servers sharing one database: an automation is suspended when placement
 * answers that its Environment can never be placed, and only then. Work
 * that merely has to wait (the machine that fits is full, or the host may
 * make one that takes it) starts no suspension. A host's machines hook makes
 * workers, and workers take agent work only: for a workflow run a server
 * with a hook is one that makes no machines.
 *
 * Two kinds of control plane take work here. `plain` lacks a
 * capability the automation's Environment requires; `able` offers it.
 */

const OPERATOR_SECRET = "placement-test-operator-secret-with-32-chars";
const SETUP_AGENT = "work-setup-agent";
const NEEDED = MACHINE_CAPABILITIES.personalCredentials;

const WORKFLOW = `import { type BoundaryContext, defineWorkflow, trigger } from "@catamorphic/workflow";

/** @displayname Sweep */
export const sweep = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("schedule", { cron: "0 0 1 1 *", timezone: "UTC" })],
  steps: [
    /** @displayname Note it */
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ note?: string }>) => ({
        note: input?.note ?? null,
      }),
    }),
  ],
}));
`;

interface Deployment {
  /** The replica that cannot run the automation's Environment. */
  plain: WorkServer;
  /** Start a replica that can; stopping it gives its machine back for good. */
  able(): Promise<WorkServer>;
  /** A call to `plain`'s setup mount. */
  setup(
    method: "GET" | "POST",
    url: string,
    body?: unknown,
  ): Promise<{ statusCode: number; json(): Record<string, unknown> }>;
  projectId: string;
  /** The automation, enabled for the project where only `able` can run it. */
  enablement: string;
}

/**
 * A deployment with one `plain` replica and a project automation that only
 * an `able` replica can run, enabled while one was there. `machines` gives
 * the server a machines hook, so it may make machines for waiting work.
 */
async function deployment(
  args: { machines: boolean },
  run: (deployment: Deployment) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "work-placement-"));
  const database = await createTestDatabase("work_placement");
  const servers: WorkServer[] = [];
  const hook: MachinesHook = {
    plan: async () => [],
    create: async () => ({ refused: "This test makes no machines" }),
    destroy: async () => ({ done: true }),
  };
  const replica = async (name: string, able: boolean) => {
    const server = await createWorkServer({
      ...testServerOptions({
        dataDir: path.join(root, `${name}-${servers.length}`),
        publicBases: ["https://placement.example.test"],
        env: {
          DATABASE_URL: database.url,
          WORK_SECRET: "placement-test-secret-with-at-least-32-chars",
          WORK_OPERATOR_SECRET: OPERATOR_SECRET,
          WORK_VAULT_KEY: Buffer.alloc(32, 5).toString("base64"),
          WORK_MACHINE_NAME: name,
          // These control planes take both kinds of work, so each kind is
          // judged against the same machine.
          WORK_CONTROL_PLANE_WORKLOADS: "agent,workflow",
          WORK_TRUST_CONTROL_PLANE_AGENTS: "1",
          ...(able ? { WORK_PERSONAL_CREDENTIALS: "accept" } : {}),
          PATH: process.env.PATH,
        },
      }),
      ...(args.machines ? { hooks: { machines: hook } } : {}),
    });
    servers.push(server);
    return server;
  };
  try {
    const plain = await replica("plain", false);
    const setup: Deployment["setup"] = (method, url, body) =>
      plain.operatorApp.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${OPERATOR_SECRET}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const core = plain.catamorphic.core;
    const project = await core.projects.create(
      { tenantId: SERVER_TENANT_ID, externalUserId: SETUP_AGENT },
      { name: "Placement" },
    );
    const deployed = await core.deployment.deploy(
      SERVER_TENANT_ID,
      project.id,
      SETUP_AGENT,
      {
        message: "An automation only some machines can run",
        files: {
          ".work/project.json": JSON.stringify({
            environments: {
              default: { workloads: ["workflow"] },
              special: {
                workloads: ["agent", "workflow"],
                requirements: { capabilities: [NEEDED] },
              },
            },
            defaultEnvironment: "default",
          }),
          ".work/package.json": JSON.stringify({
            name: "placement",
            private: true,
            workspaces: ["workflows"],
          }),
          ".work/workflows/package.json": JSON.stringify({
            name: "@project/workflows",
            private: true,
            type: "module",
            dependencies: {
              "@catamorphic/workflow": WORKFLOW_PACKAGE_VERSION,
            },
          }),
          ".work/workflows/src/sweep.ts": WORKFLOW,
        },
      },
    );
    expect(deployed.status, JSON.stringify(deployed)).toBe("deployed");

    // Consent needs a machine that can run it: one is there for now.
    const first = await replica("able", true);
    const request = {
      workflowName: "sweep",
      owner: { type: "project" },
      environment: "special",
    };
    const preview = await setup(
      "POST",
      `/api/projects/${project.id}/workflow-enablement-preview`,
      request,
    );
    expect(preview.statusCode, JSON.stringify(preview.json())).toBe(200);
    const created = await setup(
      "POST",
      `/api/projects/${project.id}/workflow-enablements`,
      { ...request, consentDigest: preview.json().consentDigest },
    );
    expect(created.statusCode, JSON.stringify(created.json())).toBe(201);
    await first.shutdown();

    await run({
      plain,
      able: () => replica("able", true),
      setup,
      projectId: project.id,
      enablement: String(created.json().id),
    });
  } finally {
    for (const server of servers) await server.shutdown().catch(() => {});
    await database.drop();
    await fs.rm(root, { recursive: true, force: true });
  }
}

const runNow = (at: Deployment) =>
  at.setup(
    "POST",
    `/api/projects/${at.projectId}/workflow-enablements/${at.enablement}/runs`,
    { input: {} },
  );

const automation = async (at: Deployment) =>
  (
    await at.setup(
      "GET",
      `/api/projects/${at.projectId}/workflow-enablements/${at.enablement}`,
    )
  ).json();

it.skipIf(!process.env.DATABASE_URL)(
  "suspends an automation no machine can ever run, says why on a run, and resumes it when a machine that can is there",
  () =>
    deployment({ machines: false }, async (at) => {
      // The only machine online and open to it lacks the capability, no
      // machine Work knows could run it, and this server makes none.
      const refused = await runNow(at);
      expect(refused.statusCode, JSON.stringify(refused.json())).toBe(409);
      expect(refused.json()).toMatchObject({
        reason: "environment_incompatible",
      });
      expect(await automation(at)).toMatchObject({
        status: "suspended",
        suspensionReason: "environment_incompatible",
      });
      // The cause on its record is the machine judged and what it lacks.
      const [event] = await at.plain.catamorphic.core.db
        .selectFrom("workflow_enablement_events")
        .select(["event_type", "reason", "metadata"])
        .where("enablement_id", "=", at.enablement)
        .where("event_type", "=", "suspended")
        .execute();
      expect(event).toMatchObject({ reason: "environment_incompatible" });
      expect(JSON.stringify(event?.metadata)).toContain(
        `Capability '${NEEDED}' is not available`,
      );

      // A machine that can run it joins: the next run checks again,
      // resumes the automation and starts, with no re-enable.
      await at.able();
      const started = await runNow(at);
      expect(started.statusCode, JSON.stringify(started.json())).toBe(201);
      expect(await automation(at)).toMatchObject({
        status: "active",
        suspensionReason: null,
      });
    }),
  240_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "does not suspend an automation whose run only has to wait for room on the machine that fits",
  () =>
    deployment({ machines: false }, async (at) => {
      const able = await at.able();
      const health = (
        await able.app.inject({ method: "GET", url: "/healthz" })
      ).json();
      // Other work holds every workspace the machine that fits has.
      const capacity: { workspaces?: number } = health.machine.capacity ?? {};
      const db = at.plain.catamorphic.core.db;
      for (let held = 0; held < (capacity.workspaces ?? 1); held += 1)
        await db
          .insertInto("execution_allocations")
          .values({
            tenant_id: SERVER_TENANT_ID,
            project_id: at.projectId,
            environment_name: "special",
            workload_kind: "workflow",
            root_workload_id: crypto.randomUUID(),
            binding_id: health.machine.id,
            worker_node_id: health.machine.id,
            policy_snapshot: JSON.stringify({}),
          })
          .execute();
      const waiting = await runNow(at);
      expect(await automation(at)).toMatchObject({
        status: "active",
        suspensionReason: null,
      });
      // The run is told to come back, with no suspension reason.
      expect(waiting.statusCode).toBe(409);
      expect(waiting.json()).toEqual({
        error: expect.stringContaining("no workspace capacity available"),
      });
    }),
  240_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "on a server that makes machines, agent work no machine online can run only has to wait: one may be made for it",
  () =>
    deployment({ machines: true }, async (at) => {
      // The same Environment and the same lone machine that lacks the
      // capability. A machine the hook makes is a worker, which takes
      // agent work: the answer is "not yet", with the machine judged.
      const admitted = at.plain.catamorphic.core.executionEnvironments.admit({
        identity: { tenantId: SERVER_TENANT_ID, externalUserId: SETUP_AGENT },
        projectId: at.projectId,
        environment: "special",
        requirements: { workload: "agent" },
      });
      await expect(admitted).rejects.toBeInstanceOf(
        EnvironmentBindingUnavailableError,
      );
      await expect(admitted).rejects.toThrow(
        /is online and open to this work yet: 'plain', the only machine online and open to this work, cannot run it: Capability 'credentials\.personal' is not available$/,
      );
    }),
  240_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "on a server that makes machines, a workflow run no control plane can run still suspends its automation, which resumes when one that can joins",
  () =>
    deployment({ machines: true }, async (at) => {
      // No machine the hook makes takes a workflow run, so for this work
      // the server makes none: the lone control plane that cannot run it
      // is a true never.
      const refused = await runNow(at);
      expect(refused.statusCode, JSON.stringify(refused.json())).toBe(409);
      expect(refused.json()).toMatchObject({
        reason: "environment_incompatible",
        error: expect.stringContaining("environment_incompatible"),
      });
      expect(await automation(at)).toMatchObject({
        status: "suspended",
        suspensionReason: "environment_incompatible",
      });

      await at.able();
      const started = await runNow(at);
      expect(started.statusCode, JSON.stringify(started.json())).toBe(201);
      expect(await automation(at)).toMatchObject({
        status: "active",
        suspensionReason: null,
      });
    }),
  240_000,
);
