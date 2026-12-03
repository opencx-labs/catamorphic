import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase, type Json, migrateToLatest } from "@catamorphic/db";
import { FsBackend, FsRemoteBackend, ProjectManager } from "@catamorphic/git";
import type {
  DeploymentRuntimeProvider,
  RuntimeInvocation,
  RuntimeInvocationReceipt,
  RuntimeTerminalResult,
  SandboxProvider,
} from "@catamorphic/sandbox";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CatamorphicCore } from "../core.js";
import type { Identity } from "../identity.js";
import { AccessDeniedError } from "../services/artifact-scope.js";
import type { TriggerKindRuntime } from "../services/trigger-kinds.js";
import {
  TriggerBindingsInvalidError,
  TriggerKindNotRegisteredError,
  TriggerNotEnabledError,
  TriggerPayloadInvalidError,
} from "../services/triggers-service.js";
import { webhookConfig } from "../webhook-ingress.js";
import { testEnvironmentProvider } from "./test-environment.js";

const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_trg_${crypto.randomUUID().replaceAll("-", "")}`;

const identity: Identity = {
  tenantId: crypto.randomUUID(),
  externalUserId: "alice",
};

const ticketCreated: TriggerKindRuntime = {
  name: "ticket.created",
  description: "A ticket was created",
  display: { label: "Ticket Created", icon: "bell", color: "#ca8a04" },
  payloadJsonSchema: {
    type: "object",
    properties: { ticketId: { type: "string" } },
    required: ["ticketId"],
  },
  configJsonSchema: {
    type: "object",
    properties: { onlyPriority: { type: "string" } },
  },
  validatePayload: (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { ticketId?: unknown }).ticketId === "string"
      ? { ok: true }
      : { ok: false, errors: ["ticketId: expected a string"] },
  validateConfig: (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? { ok: true }
      : { ok: false, errors: ["config must be an object"] },
  deliveryKey: (payload) =>
    (payload as { ticketId?: string }).ticketId ?? undefined,
};

const TRIGGERED_WORKFLOWS = `
export const escalateTicket = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("ticket.created", { onlyPriority: "high" })],
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ ticketId: string }>) => ({
        escalated: input.ticketId,
      }),
    }),
  ],
}));

export const awaitApproval = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("ticket.created")],
  steps: [
    defineBoundary({
      run: ({ input, pause }: BoundaryContext<{ ticketId: string }>) =>
        pause<{ approved: boolean }, { ticketId: string }>({
          state: { ticketId: input.ticketId },
        }),
    }),
    defineBoundary({
      run: ({ input }: BoundaryContext<{
        reason: "resumed";
        value: { approved: boolean };
        state: { ticketId: string };
      }>) => input.value,
    }),
  ],
}));

export const flakyTicket = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("ticket.created")],
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ ticketId: string }>) => ({
        ok: input.ticketId,
      }),
    }),
  ],
}));
`;

function invokeRuntime(
  invocation: RuntimeInvocation,
): Promise<RuntimeInvocationReceipt> {
  if (invocation.kind !== "durable-boundary") {
    throw new Error(`Unexpected invocation kind '${invocation.kind}'`);
  }
  const { exportName, stepIndex } = invocation.target;
  const input =
    typeof invocation.input === "object" && invocation.input !== null
      ? ((invocation.input as { value?: unknown }).value ?? {})
      : {};
  const ticketId = (input as { ticketId?: string }).ticketId ?? "unknown";
  if (exportName === "flakyTicket") {
    throw new Error("simulated runtime outage");
  }
  const terminal: RuntimeTerminalResult =
    exportName === "awaitApproval" && stepIndex === 0
      ? {
          status: "completed",
          result: {
            type: "pause",
            transition: {
              __catamorphicDurableTransition: "pause",
              statePresent: true,
              state: { ticketId },
            },
          },
          steps: [],
        }
      : {
          status: "completed",
          result: { type: "completed", output: { escalated: ticketId } },
          steps: [],
        };
  return Promise.resolve({
    runtimeId: invocation.runtimeId,
    invocationId: invocation.invocationId,
    events: [],
    terminal,
  });
}

class FakeSandboxProvider implements SandboxProvider {
  readonly workspaceRoot = "/workspace";

  readonly deploymentRuntime: DeploymentRuntimeProvider = {
    ensureRuntime: async (args) => ({
      runtimeId: "fake-runtime",
      sandboxId: args.sandboxId,
      deploymentArtifactId: args.deploymentArtifactId,
      artifactDigest: args.artifactDigest,
      transformVersion: args.transformVersion,
      runtimeVersion: args.runtimeVersion,
      generation: "1",
      status: "healthy",
    }),
    invoke: (args) => invokeRuntime(args),
    cancel: async () => {},
    getHealth: async ({ runtimeId }) => ({
      runtimeId,
      runtimeStatus: "healthy",
      protocolVersion: 8,
      status: "healthy",
      activeInvocations: 0,
      queuedInvocations: 0,
      maxConcurrency: 8,
    }),
  };

  async createSandbox() {
    return {
      id: crypto.randomUUID(),
      providerId: `fake-sandbox-${crypto.randomUUID()}`,
      sandboxType: "execution" as const,
      status: "started" as const,
    };
  }

  async startSandbox(): Promise<void> {}
  async stopSandbox(): Promise<void> {}
  async destroySandbox(): Promise<void> {}
  async getSandboxStatus() {
    return "started" as const;
  }

  async executeCommand() {
    return { exitCode: 0, result: "" };
  }

  async uploadFiles(): Promise<void> {}
  async downloadFile(): Promise<string> {
    return "";
  }
  async gitClone(): Promise<void> {}
  async gitCheckout(): Promise<void> {}
}

describeIf("TriggersService end to end", () => {
  let tmpDir: string;
  let core: CatamorphicCore;
  let db: ReturnType<typeof createDatabase>;
  let projectId: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-triggers-"));
    const devDir = path.join(tmpDir, "dev");
    const originDir = path.join(tmpDir, "origin");
    await fs.mkdir(devDir, { recursive: true });
    await fs.mkdir(originDir, { recursive: true });
    const projectManager = new ProjectManager(
      new FsBackend(devDir),
      new FsRemoteBackend(originDir),
    );
    db = createDatabase({ connectionString, schema, poolSize: 8 });
    await migrateToLatest({ db, schema });
    const sandboxProvider = new FakeSandboxProvider();
    core = new CatamorphicCore({
      db,
      projectManager,
      sandboxProvider,
      environmentProvider: testEnvironmentProvider(sandboxProvider),
      triggerKinds: [ticketCreated],
    });

    const project = await core.projects.create(identity, {
      name: "triggers-e2e",
    });
    projectId = project.id;
    await core.projects.writeFile(
      identity,
      projectId,
      ".work/workflows/src/tickets.ts",
      {
        content: TRIGGERED_WORKFLOWS,
        commitMessage: "Add triggered workflows",
      },
    );
    const deployed = await core.deployment.deploy(
      identity.tenantId,
      projectId,
      identity.externalUserId,
      { message: "deploy triggered workflows" },
    );
    expect(deployed.status).toBe("deployed");
    for (const workflowName of [
      "escalateTicket",
      "awaitApproval",
      "flakyTicket",
    ]) {
      const preview = await core.workflowEnablements.preview({
        identity,
        projectId,
        workflowName,
      });
      await core.workflowEnablements.create({
        identity,
        projectId,
        workflowName,
        consentDigest: preview.consentDigest,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await core.runs.stopWorkers();
    await sql.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).execute(db);
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("members browse only their deployed workflows without receiving draft or unrelated files", async () => {
    const member: Identity = {
      ...identity,
      externalUserId: "workflow-member",
      scope: [{ kind: "workflow", projectId, name: "escalateTicket" }],
    };
    await core.projects.writeFile(identity, projectId, "private-notes.md", {
      content: "private draft",
    });
    const workflows = await core.workflows.list({
      identity: member,
      projectId,
    });
    expect(workflows.map((workflow) => workflow.name)).toEqual([
      "escalateTicket",
    ]);
    const detail = await core.workflows.get({
      identity: member,
      projectId,
      workflowName: "escalateTicket",
    });
    expect(detail.nodes.length).toBeGreaterThan(0);
    expect(detail.allFiles).toEqual({});
    expect(detail.projectFiles).toEqual([]);
    await expect(
      core.workflows.get({
        identity: member,
        projectId,
        workflowName: "flakyTicket",
      }),
    ).rejects.toThrow(AccessDeniedError);
    await expect(
      core.workflows.list({ identity: member, projectId, ref: "HEAD" }),
    ).rejects.toThrow(AccessDeniedError);
  });

  it("lists bindings frozen from the production commit", async () => {
    const bindings = await core.triggers.list({ identity, projectId });
    expect(bindings).toHaveLength(3);
    const escalate = bindings.find(
      (binding) => binding.workflowName === "escalateTicket",
    );
    expect(escalate).toMatchObject({
      kind: "ticket.created",
      config: { onlyPriority: "high" },
      canSuspend: false,
    });
    expect(escalate?.inputParameters[0]?.name).toBe("ticketId");
    expect(
      bindings.find((binding) => binding.workflowName === "awaitApproval")
        ?.canSuspend,
    ).toBe(true);

    // The scan is recorded, so later lists and fires read the table.
    const scans = await db
      .selectFrom("trigger_definition_scans")
      .selectAll()
      .where("project_id", "=", projectId)
      .execute();
    expect(scans).toHaveLength(1);
  });

  it("filters by kind and rejects unregistered kinds", async () => {
    const bindings = await core.triggers.list({
      identity,
      projectId,
      kind: "ticket.created",
    });
    expect(bindings).toHaveLength(3);
    await expect(
      core.triggers.list({ identity, projectId, kind: "nope" }),
    ).rejects.toBeInstanceOf(TriggerKindNotRegisteredError);
  });

  it("rejects invalid payloads before creating any run", async () => {
    await expect(
      core.triggers.fire({
        identity,
        projectId,
        kind: "ticket.created",
        payload: { wrong: true },
      }),
    ).rejects.toBeInstanceOf(TriggerPayloadInvalidError);
  });

  it("fires async: enrolls runs with the payload as input, once per delivery", async () => {
    const result = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-100" },
      mode: "async",
      workflows: ["escalateTicket"],
    });
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]).toMatchObject({
      workflowName: "escalateTicket",
      status: "started",
    });
    const runId = result.runs[0]?.runId ?? "";
    const run = await core.runs.get({ identity, runId });
    expect(run.input).toEqual({ ticketId: "T-100" });
    // A delivery id names the delivery, not a subject (ADR 0325).
    expect(run.correlationKey).toBeNull();
    expect(run.workflowEnablementId).toMatch(/^[0-9a-f-]{36}$/);

    // Redelivery with the same delivery key returns the run it started.
    const again = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-100" },
      workflows: ["escalateTicket"],
    });
    expect(again.runs[0]?.runId).toBe(runId);
  });

  it("runs.call completes due work when the host clock trails the database", async () => {
    const realNow = Date.now;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() - 60_000);
    try {
      const outcome = await core.runs.call({
        identity,
        projectId,
        workflowName: "escalateTicket",
        input: { ticketId: "clock-behind" },
        budgetMs: 20_000,
      });
      expect(outcome).toMatchObject({
        status: "completed",
        output: { escalated: "clock-behind" },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves a database-future job in backoff when the host clock is ahead", async () => {
    const run = await core.runs.triggerProduction({
      identity,
      projectId,
      workflowName: "escalateTicket",
      input: { ticketId: "clock-ahead" },
    });
    await db
      .updateTable("execution_jobs")
      .set({ available_at: sql<Date>`clock_timestamp() + interval '1 minute'` })
      .where("workflow_run_id", "=", run.id)
      .execute();
    const realNow = Date.now;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + 3_600_000);
    try {
      const outcome = await core.runs.driveInline({
        tenantId: identity.tenantId,
        runId: run.id,
        deadline: Date.now() + 5_000,
      });
      expect(outcome).toMatchObject({
        status: "suspended",
        suspendedOn: "backoff",
      });
      const job = await db
        .selectFrom("execution_jobs")
        .select(["status", "attempt"])
        .where("workflow_run_id", "=", run.id)
        .executeTakeFirstOrThrow();
      expect(job).toEqual({ status: "pending", attempt: 0 });
    } finally {
      clock.mockRestore();
    }
  });

  it("fires sync: completes a non-suspending workflow inline", async () => {
    const result = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-200" },
      mode: "sync",
      workflows: ["escalateTicket"],
      budgetMs: 20_000,
    });
    expect(result.runs[0]).toMatchObject({
      workflowName: "escalateTicket",
      status: "completed",
      output: { escalated: "T-200" },
    });
    const run = await core.runs.get({
      identity,
      runId: result.runs[0]?.runId ?? "",
    });
    expect(run.status).toBe("completed");
  }, 30_000);

  it("lets another authorized member fire a shared published subscription", async () => {
    const caller: Identity = {
      tenantId: identity.tenantId,
      externalUserId: "shared-trigger-sender",
      scope: [{ kind: "workflow", projectId, name: "escalateTicket" }],
    };
    const result = await core.triggers.fire({
      identity: caller,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "shared-sender" },
      mode: "sync",
      workflows: ["escalateTicket"],
    });
    expect(result.runs).toEqual([
      expect.objectContaining({
        status: "completed",
        output: { escalated: "shared-sender" },
      }),
    ]);
    const run = await db
      .selectFrom("workflow_runs")
      .select(["external_user_id", "session_artifact_id"])
      .where("id", "=", result.runs[0]?.runId ?? "")
      .executeTakeFirstOrThrow();
    expect(run).toEqual({
      external_user_id: identity.externalUserId,
      session_artifact_id: null,
    });
  });

  it.each(["target authorization", "live revalidation"] as const)(
    "does not enroll a private replacement after %s authorized a public pin",
    async (window) => {
      const name = "escalateTicket";
      const [published] = await core.workflowEnablements.list({
        identity,
        projectId,
        workflowName: name,
      });
      if (!published) throw new Error("Missing published subscription");
      const artifact = await core.sessionArtifacts.create({
        identity,
        projectId,
        lifetime: "member",
        kind: "workflow",
        name,
        source: `import { defineWorkflow, trigger, type BoundaryContext } from "@catamorphic/workflow";
export const escalateTicket = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("ticket.created")],
  steps: [defineBoundary({ run: ({ input }: BoundaryContext<{ ticketId: string }>) => ({ private: input.ticketId }) })]
}));`,
      });
      const caller: Identity = {
        tenantId: identity.tenantId,
        externalUserId: "racing-public-sender",
        scope: [{ kind: "workflow", projectId, name }],
      };
      let authorized = () => {};
      let resume = () => {};
      const paused = new Promise<void>((resolve) => {
        authorized = resolve;
      });
      const resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const originalAccess = core.runs.assertTriggerAccess.bind(core.runs);
      const access = vi.spyOn(core.runs, "assertTriggerAccess");
      const originalRevalidate = core.workflowEnablements.revalidate.bind(
        core.workflowEnablements,
      );
      const revalidate = vi.spyOn(core.workflowEnablements, "revalidate");
      if (window === "target authorization") {
        access.mockImplementationOnce(async (input) => {
          await originalAccess(input);
          authorized();
          await resumed;
        });
      } else {
        revalidate.mockImplementation(async (input) => {
          const result = await originalRevalidate(input);
          if (input.identity.externalUserId === caller.externalUserId) {
            authorized();
            await resumed;
          }
          return result;
        });
      }
      const request = core.triggers.fire({
        identity: caller,
        projectId,
        kind: "ticket.created",
        mode: "async",
        payload: { ticketId: `private-race-${window}` },
        workflows: [name],
      });
      const denied = expect(request).rejects.toBeInstanceOf(AccessDeniedError);
      try {
        await paused;
        const preview = await core.privateWorkflows.preview({
          identity,
          projectId,
          artifactId: artifact.id,
          revision: 1,
        });
        const replacement = await core.privateWorkflows.activate({
          identity,
          projectId,
          artifactId: artifact.id,
          revision: 1,
          consentDigest: preview.consentDigest,
        });
        expect(replacement.id).toBe(published.id);
        resume();
        await denied;
        const runs = await db
          .selectFrom("workflow_runs")
          .select("id")
          .where("session_artifact_id", "=", artifact.id)
          .execute();
        expect(runs).toEqual([]);
      } finally {
        resume();
        access.mockRestore();
        revalidate.mockRestore();
        await core.privateWorkflows.stop({
          identity,
          projectId,
          artifactId: artifact.id,
        });
        const preview = await core.workflowEnablements.preview({
          identity,
          projectId,
          workflowName: name,
          commitSha: published.commitSha,
          remoteBranch: published.remoteBranch,
        });
        await core.workflowEnablements.updateDeployment({
          identity,
          enablementId: published.id,
          commitSha: published.commitSha,
          remoteBranch: published.remoteBranch,
          consentDigest: preview.consentDigest,
        });
        await core.sessionArtifacts.discard({
          identity,
          projectId,
          artifactId: artifact.id,
        });
      }
    },
  );

  it("runs an automation now at the revision it moved to while the run started (ADR 0370)", async () => {
    const [published] = await core.workflowEnablements.list({
      identity,
      projectId,
      workflowName: "escalateTicket",
    });
    if (!published) throw new Error("Missing published subscription");
    const originalRevalidate = core.workflowEnablements.revalidate.bind(
      core.workflowEnablements,
    );
    const revalidate = vi.spyOn(core.workflowEnablements, "revalidate");
    // The first check reads the automation, and a following revision moves
    // it before the run is written.
    revalidate.mockImplementationOnce(async (input) => {
      const result = await originalRevalidate(input);
      await db
        .updateTable("workflow_enablements")
        .set((eb) => ({ revision: eb("revision", "+", 1) }))
        .where("id", "=", published.id)
        .execute();
      return result;
    });
    try {
      const { run } = await core.runs.runEnablement({
        identity,
        projectId,
        enablementId: published.id,
        input: { ticketId: "moved-while-starting" },
      });
      expect(run.workflowEnablementId).toBe(published.id);
      expect(revalidate).toHaveBeenCalledTimes(2);
    } finally {
      revalidate.mockRestore();
    }
  });

  it("fires sync: detaches with an honest outcome at the first pause", async () => {
    const result = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-300" },
      mode: "sync",
      workflows: ["awaitApproval"],
      budgetMs: 20_000,
    });
    const outcome = result.runs[0];
    expect(outcome?.status).toBe("suspended");
    if (outcome?.status === "suspended") {
      expect(outcome.suspendedOn).toBe("pause");
    }
    // The run is parked durably, resumable through the normal pause surface.
    const run = await core.runs.get({
      identity,
      runId: outcome?.runId ?? "",
    });
    expect(run.status).toBe("waiting");
    expect(run.activePause).not.toBeNull();
  }, 30_000);

  it("fires sync: a failing boundary detaches on retry backoff, leaving the queue in charge", async () => {
    const result = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-400" },
      mode: "sync",
      workflows: ["flakyTicket"],
      budgetMs: 20_000,
    });
    const outcome = result.runs[0];
    expect(outcome?.status).toBe("suspended");
    if (outcome?.status === "suspended") {
      expect(outcome.suspendedOn).toBe("backoff");
    }
    // The inline attempt burned a queue attempt; the job stays pending for
    // the polling workers to continue asynchronously.
    const jobs = await db
      .selectFrom("execution_jobs")
      .selectAll()
      .where("workflow_run_id", "=", outcome?.runId ?? "")
      .execute();
    expect(jobs[0]?.status).toBe("pending");
    expect(jobs[0]?.attempt).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("runs.call: settles a non-suspending workflow inline for a builder", async () => {
    const outcome = await core.runs.call({
      identity,
      projectId,
      workflowName: "escalateTicket",
      input: { ticketId: "T-500" },
      budgetMs: 20_000,
    });
    expect(outcome).toMatchObject({
      status: "completed",
      output: { escalated: "T-500" },
    });
    const run = await core.runs.get({ identity, runId: outcome.runId });
    expect(run.status).toBe("completed");
  }, 30_000);

  it("runs.call: a workflow-scoped viewer may call exactly its workflow", async () => {
    const viewer = {
      ...identity,
      externalUserId: "viewer",
      executionScope: [{ projectId, name: "default" }],
      scope: [{ kind: "workflow" as const, projectId, name: "escalateTicket" }],
    };
    const outcome = await core.runs.call({
      identity: viewer,
      projectId,
      workflowName: "escalateTicket",
      input: { ticketId: "T-501" },
      budgetMs: 20_000,
    });
    expect(outcome.status).toBe("completed");
    // The viewer can read the run it started, and nothing else.
    const run = await core.runs.get({ identity: viewer, runId: outcome.runId });
    expect(run.status).toBe("completed");
    await expect(
      core.runs.call({
        identity: viewer,
        projectId,
        workflowName: "awaitApproval",
        input: { ticketId: "T-502" },
      }),
    ).rejects.toThrow(AccessDeniedError);
  }, 30_000);

  it("runs.call: hands back the run at the first durable wait", async () => {
    const outcome = await core.runs.call({
      identity,
      projectId,
      workflowName: "awaitApproval",
      input: { ticketId: "T-503" },
      budgetMs: 20_000,
    });
    expect(outcome).toMatchObject({
      status: "suspended",
      suspendedOn: "pause",
    });
    const run = await core.runs.get({ identity, runId: outcome.runId });
    expect(run.status).toBe("waiting");
  }, 30_000);

  it("fans out one fire across every bound workflow", async () => {
    const result = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-500" },
      mode: "async",
    });
    expect(result.runs.map((run) => run.workflowName).sort()).toEqual([
      "awaitApproval",
      "escalateTicket",
      "flakyTicket",
    ]);
  });

  it("fails closed when a commit binds an unknown kind", async () => {
    const project = await core.projects.create(identity, {
      name: "bad-bindings",
    });
    await core.projects.writeFile(
      identity,
      project.id,
      ".work/workflows/src/bad.ts",
      {
        content: `
export const bad = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("not.registered")],
  steps: [
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ id: string }>) => ({ ok: true }),
    }),
  ],
}));
`,
        commitMessage: "bad binding",
      },
    );
    await core.deployment.deploy(
      identity.tenantId,
      project.id,
      identity.externalUserId,
      { message: "deploy bad binding" },
    );
    await expect(
      core.triggers.list({ identity, projectId: project.id }),
    ).rejects.toBeInstanceOf(TriggerBindingsInvalidError);
  });

  it("treats an undeployed project as having no bindings", async () => {
    const project = await core.projects.create(identity, {
      name: "undeployed",
    });
    const bindings = await core.triggers.list({
      identity,
      projectId: project.id,
    });
    expect(bindings).toEqual([]);
  });

  it("keeps trigger definitions inert without an enablement", async () => {
    const project = await core.projects.create(identity, {
      name: "inert-trigger",
    });
    await core.projects.writeFile(
      identity,
      project.id,
      ".work/workflows/src/inert.ts",
      {
        content: `
export const inert = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("ticket.created")],
  steps: [defineBoundary({ run: async ({ input }) => input })],
}));
`,
        commitMessage: "Add inert trigger definition",
      },
    );
    await core.deployment.deploy(
      identity.tenantId,
      project.id,
      identity.externalUserId,
      { message: "Deploy inert trigger" },
    );

    await expect(
      core.triggers.fire({
        identity,
        projectId: project.id,
        kind: "ticket.created",
        payload: { ticketId: "T-inert" },
      }),
    ).rejects.toBeInstanceOf(TriggerNotEnabledError);
  });

  it("keeps a consented revision active until its owner approves an update", async () => {
    const [before] = await core.workflowEnablements.list({
      identity,
      projectId,
      workflowName: "escalateTicket",
    });
    expect(before).toBeDefined();
    await core.projects.writeFile(
      identity,
      projectId,
      ".work/workflows/src/tickets.ts",
      {
        content: `${TRIGGERED_WORKFLOWS}\n// A newer production revision.\n`,
        commitMessage: "Revise triggered workflows",
      },
    );
    const deployed = await core.deployment.deploy(
      identity.tenantId,
      projectId,
      identity.externalUserId,
      { message: "Deploy revised triggered workflows" },
    );
    expect(deployed.status).toBe("deployed");

    await core.triggers.list({ identity, projectId });
    const [pendingUpdate] = await core.workflowEnablements.list({
      identity,
      projectId,
      workflowName: "escalateTicket",
    });
    expect(pendingUpdate).toMatchObject({
      commitSha: before?.commitSha,
      updateAvailable: true,
    });

    const result = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-pinned" },
      workflows: ["escalateTicket"],
    });
    const run = await core.runs.get({
      identity,
      runId: result.runs[0]?.runId ?? "",
    });
    expect(run.provenance.commitSha).toBe(before?.commitSha);
    expect(run.provenance.commitSha).not.toBe(deployed.commitSha);
  });

  it("starts one run per enablement for one delivery, and none is kept for interactive fires", async () => {
    const preview = await core.workflowEnablements.preview({
      identity,
      projectId,
      workflowName: "escalateTicket",
    });
    const second = await core.workflowEnablements.create({
      identity,
      projectId,
      workflowName: "escalateTicket",
      consentDigest: preview.consentDigest,
      temporary: true,
      expiresAt: new Date(Date.now() + 60_000),
    });
    try {
      const fire = () =>
        core.triggers.fire({
          identity,
          projectId,
          kind: "ticket.created",
          payload: { ticketId: "T-both" },
          workflows: ["escalateTicket"],
        });
      const first = await fire();
      // Each enablement's run, though the delivery is one.
      const ids = first.runs.map((run) => run.runId);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      // Delivered again, each enablement returns its own run.
      expect((await fire()).runs.map((run) => run.runId).sort()).toEqual(
        [...ids].sort(),
      );
    } finally {
      await core.workflowEnablements.disable({
        identity,
        enablementId: second.id,
      });
    }
    // A person's test fire of a fixed payload runs every time.
    const interactive = () =>
      core.triggers.fire({
        identity,
        projectId,
        kind: "ticket.created",
        payload: { ticketId: "T-sample" },
        workflows: ["escalateTicket"],
        interactive: true,
      });
    const once = (await interactive()).runs[0]?.runId;
    const twice = (await interactive()).runs[0]?.runId;
    expect(once).toBeDefined();
    expect(twice).not.toBe(once);
  });

  it("isolates an invalid owner enablement during trigger fan-out", async () => {
    const preview = await core.workflowEnablements.preview({
      identity,
      projectId,
      workflowName: "escalateTicket",
    });
    const expired = await core.workflowEnablements.create({
      identity,
      projectId,
      workflowName: "escalateTicket",
      consentDigest: preview.consentDigest,
      temporary: true,
      expiresAt: new Date(Date.now() - 1_000),
    });

    const result = await core.triggers.fire({
      identity,
      projectId,
      kind: "ticket.created",
      payload: { ticketId: "T-isolated" },
      workflows: ["escalateTicket"],
    });
    expect(result.runs).toHaveLength(1);
    expect(
      await core.workflowEnablements.get({
        identity,
        enablementId: expired.id,
      }),
    ).toMatchObject({ status: "suspended", suspensionReason: "expired" });
  });

  it("reaches a suspended enablement, whose check the firing runs again, and never a disabled one (ADR 0368)", async () => {
    const preview = await core.workflowEnablements.preview({
      identity,
      projectId,
      workflowName: "escalateTicket",
    });
    const second = await core.workflowEnablements.create({
      identity,
      projectId,
      workflowName: "escalateTicket",
      consentDigest: preview.consentDigest,
      temporary: true,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const listed = async () =>
      (
        await core.triggers.storedActiveActivations({
          identity,
          projectId,
          kind: "ticket.created",
        })
      ).some((activation) => activation.enablementId === second.id);
    const fire = (ticketId: string) =>
      core.triggers.fire({
        identity,
        projectId,
        kind: "ticket.created",
        payload: { ticketId },
        workflows: ["escalateTicket"],
      });
    const others = (await fire("T-before")).runs.length - 1;
    // Work suspended it for an answer that no longer holds.
    await db
      .updateTable("workflow_enablements")
      .set({
        status: "suspended",
        suspension_reason: "environment_not_found",
      })
      .where("id", "=", second.id)
      .execute();
    // It stays among what a dispatcher schedules and fires.
    expect(await listed()).toBe(true);
    expect((await fire("T-resumes")).runs).toHaveLength(others + 1);
    expect(
      await core.workflowEnablements.get({
        identity,
        enablementId: second.id,
      }),
    ).toMatchObject({ status: "active", suspensionReason: null });

    await core.workflowEnablements.disable({
      identity,
      enablementId: second.id,
    });
    expect(await listed()).toBe(false);
    expect((await fire("T-after")).runs).toHaveLength(others);
  });

  it("answers that the trigger is not enabled when every enablement is suspended and stays denied", async () => {
    // Every enablement of the project is suspended for a reason its check
    // still answers: its time is up.
    const suspended = await db
      .updateTable("workflow_enablements")
      .set({
        status: "suspended",
        suspension_reason: "expired",
        expires_at: new Date(Date.now() - 1_000),
      })
      .where("project_id", "=", projectId)
      .where("status", "=", "active")
      .returning(["id", "expires_at"])
      .execute();
    expect(suspended.length).toBeGreaterThan(0);
    try {
      await expect(
        core.triggers.fire({
          identity,
          projectId,
          kind: "ticket.created",
          payload: { ticketId: "T-none" },
          workflows: ["escalateTicket"],
        }),
      ).rejects.toBeInstanceOf(TriggerNotEnabledError);
    } finally {
      await db
        .updateTable("workflow_enablements")
        .set({ status: "active", suspension_reason: null, expires_at: null })
        .where(
          "id",
          "in",
          suspended.map((row) => row.id),
        )
        .execute();
    }
  });
});

/** The host webhook kind, hand-rolled from core's config schema (ADR 0171). */
const webhookKind: TriggerKindRuntime = {
  name: "webhook",
  modes: ["async"],
  payloadJsonSchema: { type: "object" },
  configJsonSchema: z.toJSONSchema(webhookConfig, { io: "input" }) as Json,
  validatePayload: () => ({ ok: true }),
  validateConfig: (value) => {
    const parsed = webhookConfig.safeParse(value);
    return parsed.success
      ? { ok: true }
      : {
          ok: false,
          errors: parsed.error.issues.map((issue) => issue.message),
        };
  },
  matches: ({ config, payload }) =>
    webhookConfig.safeParse(config).data?.name ===
    z.object({ payload: z.object({ name: z.string() }) }).safeParse(payload)
      .data?.payload.name,
  deliveryKey: (payload) =>
    z.object({ id: z.string() }).safeParse(payload).data?.id,
};

const GITHUB_TRIGGERS = `
import { defineTrigger, trigger } from "@catamorphic/workflow";

export const delivery = defineTrigger({
  name: "github.delivery",
  from: trigger("webhook", { name: "github" }),
});

export const pullRequest = defineTrigger({
  name: "github.pull_request",
  from: trigger("github.delivery"),
  where: { payload: { headers: { "x-github-event": "pull_request" } } },
});

export const issueComment = defineTrigger({
  name: "github.issue_comment",
  from: trigger("github.delivery"),
  where: { payload: { headers: { "x-github-event": "issue_comment" } } },
});
`;

const GITHUB_WORKFLOWS = `
export const onMerged = defineWorkflow(({ defineBoundary }) => ({
  triggers: [
    trigger("github.pull_request", {
      where: { payload: { body: { action: "closed", pull_request: { merged: true } } } },
    }),
  ],
  steps: [defineBoundary({ run: async ({ input }: BoundaryContext<{ id: string }>) => ({ id: input.id }) })],
}));

export const onPullRequest = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("github.pull_request")],
  steps: [defineBoundary({ run: async ({ input }: BoundaryContext<{ id: string }>) => ({ id: input.id }) })],
}));

export const onActivity = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("github.pull_request"), trigger("github.issue_comment")],
  steps: [defineBoundary({ run: async ({ input }: BoundaryContext<{ id: string }>) => ({ id: input.id }) })],
}));
`;

describeIf("Project trigger kinds end to end", () => {
  let tmpDir: string;
  let core: CatamorphicCore;
  let db: ReturnType<typeof createDatabase>;
  let projectId: string;
  const projectSchema = `catamorphic_ptk_${crypto.randomUUID().replaceAll("-", "")}`;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-ptk-"));
    const projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "dev")),
      new FsRemoteBackend(path.join(tmpDir, "origin")),
    );
    db = createDatabase({
      connectionString,
      schema: projectSchema,
      poolSize: 8,
    });
    await migrateToLatest({ db, schema: projectSchema });
    const sandboxProvider = new FakeSandboxProvider();
    core = new CatamorphicCore({
      db,
      projectManager,
      sandboxProvider,
      environmentProvider: testEnvironmentProvider(sandboxProvider),
      triggerKinds: [ticketCreated, webhookKind],
    });
    const project = await core.projects.create(identity, {
      name: "project-trigger-kinds",
    });
    projectId = project.id;
    await core.projects.writeFile(
      identity,
      projectId,
      ".work/triggers/github.ts",
      {
        content: GITHUB_TRIGGERS,
        commitMessage: "Add GitHub trigger kinds",
      },
    );
    await core.projects.writeFile(
      identity,
      projectId,
      ".work/workflows/src/github.ts",
      { content: GITHUB_WORKFLOWS, commitMessage: "Add GitHub workflows" },
    );
    const deployed = await core.deployment.deploy(
      identity.tenantId,
      projectId,
      identity.externalUserId,
      { message: "deploy GitHub workflows" },
    );
    expect(deployed.status).toBe("deployed");
    for (const workflowName of ["onMerged", "onPullRequest", "onActivity"]) {
      const preview = await core.workflowEnablements.preview({
        identity,
        projectId,
        workflowName,
      });
      await core.workflowEnablements.create({
        identity,
        projectId,
        workflowName,
        consentDigest: preview.consentDigest,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await core.runs.stopWorkers();
    await sql
      .raw(`DROP SCHEMA IF EXISTS "${projectSchema}" CASCADE`)
      .execute(db);
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("stores bindings resolved to the host kind with every filter", async () => {
    const bindings = await core.triggers.list({ identity, projectId });
    expect(
      bindings
        .map(({ workflowName, kind, projectKind, config, where }) => ({
          workflowName,
          kind,
          projectKind,
          config,
          where,
        }))
        .sort((a, b) =>
          `${a.workflowName}${a.projectKind}`.localeCompare(
            `${b.workflowName}${b.projectKind}`,
          ),
        ),
    ).toEqual([
      {
        workflowName: "onActivity",
        kind: "webhook",
        projectKind: "github.issue_comment",
        config: { name: "github" },
        where: [
          { payload: { headers: { "x-github-event": "issue_comment" } } },
        ],
      },
      {
        workflowName: "onActivity",
        kind: "webhook",
        projectKind: "github.pull_request",
        config: { name: "github" },
        where: [{ payload: { headers: { "x-github-event": "pull_request" } } }],
      },
      {
        workflowName: "onMerged",
        kind: "webhook",
        projectKind: "github.pull_request",
        config: { name: "github" },
        where: [
          {
            payload: {
              body: { action: "closed", pull_request: { merged: true } },
            },
          },
          { payload: { headers: { "x-github-event": "pull_request" } } },
        ],
      },
      {
        workflowName: "onPullRequest",
        kind: "webhook",
        projectKind: "github.pull_request",
        config: { name: "github" },
        where: [{ payload: { headers: { "x-github-event": "pull_request" } } }],
      },
    ]);
  });

  it("starts only the workflows whose filters match each delivery", async () => {
    const [endpoint] = await core.webhooks.list({ identity, projectId });
    const token = endpoint?.path.split("/").at(-1) ?? "";
    const deliver = async (input: {
      id: string;
      event: string;
      body: object;
    }) => {
      const receipt = await core.webhooks.receive({
        projectId,
        name: "github",
        token,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-GitHub-Event": input.event,
          "X-GitHub-Delivery": input.id,
        },
        query: {},
        body: Buffer.from(JSON.stringify(input.body)),
      });
      expect(receipt.type).toBe("event");
      await core.dispatchEvents();
    };
    const runs = async () =>
      (
        await db
          .selectFrom("workflow_runs")
          .select("workflow_name")
          .where("project_id", "=", projectId)
          .execute()
      )
        .map((run) => run.workflow_name)
        .sort();

    await deliver({
      id: "d-1",
      event: "pull_request",
      body: { action: "closed", number: 1, pull_request: { merged: false } },
    });
    expect(await runs()).toEqual(["onActivity", "onPullRequest"]);

    await deliver({
      id: "d-2",
      event: "pull_request",
      body: { action: "closed", number: 2, pull_request: { merged: true } },
    });
    expect(await runs()).toEqual([
      "onActivity",
      "onActivity",
      "onMerged",
      "onPullRequest",
      "onPullRequest",
    ]);

    // One comment: only the workflow that binds comments, exactly once.
    await deliver({
      id: "d-3",
      event: "issue_comment",
      body: { action: "created", issue: { number: 2 } },
    });
    expect(await runs()).toEqual([
      "onActivity",
      "onActivity",
      "onActivity",
      "onMerged",
      "onPullRequest",
      "onPullRequest",
    ]);
  }, 60_000);

  it("delivers an event at once even when the host clock trails the database", async () => {
    const [endpoint] = await core.webhooks.list({ identity, projectId });
    const token = endpoint?.path.split("/").at(-1) ?? "";
    const activity = async () =>
      (
        await db
          .selectFrom("workflow_runs")
          .select("id")
          .where("project_id", "=", projectId)
          .where("workflow_name", "=", "onActivity")
          .execute()
      ).length;
    const before = await activity();
    // Receipts become due at the database's now(). A host clock behind it
    // (or one truncated to milliseconds) must not defer a fresh delivery.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() - 5_000);
    try {
      const receipt = await core.webhooks.receive({
        projectId,
        name: "github",
        token,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-GitHub-Event": "issue_comment",
          "X-GitHub-Delivery": "d-skewed-clock",
        },
        query: {},
        body: Buffer.from(
          JSON.stringify({ action: "created", issue: { number: 3 } }),
        ),
      });
      expect(receipt.type).toBe("event");
      await core.dispatchEvents();
    } finally {
      vi.useRealTimers();
    }
    expect(await activity()).toBe(before + 1);
  }, 60_000);

  it("fails the scan when a project kind shadows a host kind or loops", async () => {
    const project = await core.projects.create(identity, {
      name: "bad-project-kinds",
    });
    await core.projects.writeFile(
      identity,
      project.id,
      ".work/triggers/bad.ts",
      {
        content: `
import { defineTrigger, trigger } from "@catamorphic/workflow";
export const shadow = defineTrigger({ name: "ticket.created", from: trigger("webhook", { name: "x" }) });
`,
        commitMessage: "shadowing kind",
      },
    );
    await core.projects.writeFile(
      identity,
      project.id,
      ".work/workflows/src/any.ts",
      {
        content: `
export const any = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("webhook", { name: "x" })],
  steps: [defineBoundary({ run: async ({ input }: BoundaryContext<{ id: string }>) => input })],
}));
`,
        commitMessage: "workflow",
      },
    );
    await core.deployment.deploy(
      identity.tenantId,
      project.id,
      identity.externalUserId,
      { message: "deploy" },
    );
    await expect(
      core.triggers.list({ identity, projectId: project.id }),
    ).rejects.toThrow("is already a host kind");
  });
});
