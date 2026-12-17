import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AccessDeniedError } from "@catamorphic/core";
import { DEFAULT_SCHEMA } from "@catamorphic/db";
import { sql } from "kysely";
import { expect, it, type TestContext } from "vitest";
import {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "../server.js";
import { testServerOptions } from "../test-support.js";
import {
  type RoutineCheck,
  RoutineCommandSchema,
  RoutineSnapshotSchema,
  RoutineWorkflowSchema,
} from "./contract.js";
import { createRoutineControls, type RoutineOptions } from "./controls.js";
import { handleRoutineMessage } from "./slack.js";

const operatorSecret = "routine-tests-private-operator-secret";

async function provision(server: WorkServer) {
  const create = async (resource: "projects" | "users", payload: unknown) => {
    const result = await server.operatorApp.inject({
      method: "POST",
      url: `/_work/operator/${resource}`,
      headers: {
        authorization: `Bearer ${operatorSecret}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify(payload),
    });
    expect(result.statusCode, result.body).toBe(201);
    return result;
  };
  const project = await create("projects", {
    name: "Routine checks",
    roles: [
      {
        slug: "member",
        definition: {
          version: 1,
          name: "Member",
          workflows: ["*"],
          environments: ["default"],
          permissions: ["private-state:write"],
        },
      },
    ],
    admission: {
      mode: "invitation_only",
      defaultRole: "member",
      approvedDomains: [],
    },
  });
  const projectId = project.json<{ project: { id: string } }>().project.id;
  const member = async (username: string) => {
    const response = await create("users", {
      username,
      name: username,
      password: "test-password",
      memberships: [{ projectId, roles: ["member"] }],
    });
    const identity = await server.catamorphic.core.memberships.identityFor({
      tenantId: SERVER_TENANT_ID,
      projectId,
      externalUserId: response.json<{ user: { id: string } }>().user.id,
    });
    if (!identity) throw new Error("Missing test membership");
    return { identity, projectId };
  };
  return { owner: await member("alice"), other: await member("bobby") };
}

const create = {
  action: "create",
  check: "health",
  name: "Service health",
  everyMinutes: 60,
  expiresAt: null,
  instructions: "",
} as const;

async function setup(
  { onTestFinished }: TestContext,
  verifyRoute?: RoutineOptions["verifyRoute"],
  analysis?: RoutineOptions["analysis"],
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-routines-"));
  let server: WorkServer;
  onTestFinished(async () => {
    gate.release.abort();
    await server?.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const check: RoutineCheck = {
    id: "health",
    label: "Service health",
    description: "Read the latest sample",
  };
  const access = { checks: [check], canReview: false };
  const calls: string[] = [];
  const gate = { release: new AbortController(), hold: false };
  const options: RoutineOptions = {
    analysis,
    core: () => server.catamorphic.core,
    signingKey: randomBytes(32),
    verifyRoute,
    authorize: async () => access,
    check: async ({ routine, runId, signal }) => {
      signal.throwIfAborted();
      calls.push(runId);
      if (gate.hold) await once(gate.release.signal, "abort", { signal });
      return `${routine.memory} ${routine.skill} (${runId})`;
    },
  };
  const controls = createRoutineControls(options);
  server = await createWorkServer({
    ...testServerOptions({
      dataDir,
      publicBases: ["https://work.local:4700"],
      env: { WORK_OPERATOR_SECRET: operatorSecret, PATH: process.env.PATH },
    }),
    hooks: { capabilityProviders: [controls.provider] },
  });
  const { owner, other } = await provision(server);
  const core = server.catamorphic.core;
  const panel = controls.forMember(owner);
  const slack = (text: string, eventId: string) =>
    handleRoutineMessage({
      text,
      eventId,
      threadId: "D123:1.00",
      controls: panel,
    });
  const finished = async (runId: string) => {
    const result = () =>
      core.db
        .selectFrom("workflow_runs")
        .select(["id", "status", "error", "result"])
        .where("id", "=", runId)
        .executeTakeFirstOrThrow();
    await expect
      .poll(async () => (await result()).status, { timeout: 30_000 })
      .toMatch(/^(completed|failed|canceled)$/);
    return result();
  };
  return {
    core,
    owner,
    other,
    panel,
    slack,
    controls,
    options,
    access,
    check,
    calls,
    gate,
    finished,
  };
}

it("uses the same private schedule for Slack and panel actions, with fresh access checks", async (ctx) => {
  const {
    core,
    owner,
    other,
    panel,
    slack,
    controls,
    access,
    check,
    calls,
    gate,
    finished,
  } = await setup(ctx);
  const request = "watch service health every 60m for 2 hours";
  expect(await slack(request, "create")).toContain("active");
  await slack(request, "create");
  const first = await panel.snapshot();
  expect(first.routines).toHaveLength(1);
  const initial = first.routines[0];
  if (!initial?.nextRunAt) throw new Error("No active routine schedule");
  const id = initial.id;
  const target = { id, revision: initial.revision };
  const otherPanel = controls.forMember(other);
  const graph = RoutineWorkflowSchema.parse(await panel.workflow(id));
  expect(graph).toMatchObject({
    routineId: id,
    revision: initial.revision,
    steps: [],
    runId: null,
    graph: {
      nodes: [
        {
          type: "input",
          label: initial.name,
          triggerBindings: [
            {
              kind: "schedule",
              config: { cron: "0 * * * *", timezone: "UTC" },
            },
          ],
        },
        { type: "durable-boundary", label: "Read evidence" },
        { type: "step", label: check.label },
        { type: "durable-boundary", label: "Return the result" },
      ],
    },
  });
  const [input, read, host, result] = graph.graph.nodes;
  expect(host?.parentId).toBe(read?.id);
  expect(graph.graph.edges).toMatchObject([
    { source: input?.id, target: read?.id },
    { source: read?.id, target: result?.id },
  ]);
  expect(await otherPanel.workflow(id)).toBeNull();
  expect((await otherPanel.snapshot()).routines).toHaveLength(0);
  await expect(
    otherPanel.command({ ...target, action: "stop" }, "foreign"),
  ).rejects.toBeInstanceOf(AccessDeniedError);

  await slack("note: Canary.", "note");
  await slack("propose skill: Count errors.", "draft");
  const draft = (await panel.snapshot()).routines[0];
  expect(draft).toMatchObject({
    memory: "Canary.",
    skill: "",
    proposedSkill: "Count errors.",
  });
  if (!draft) throw new Error("Missing draft");
  const approve = { action: "approve", id, revision: draft.revision } as const;
  await expect(panel.command(approve, "denied")).rejects.toBeInstanceOf(
    AccessDeniedError,
  );
  access.canReview = true;
  await slack("propose skill: Count retries.", "next-draft");
  await expect(panel.command(approve, "stale")).rejects.toThrow(/changed/);
  const revision = (await panel.snapshot()).routines[0]?.revision;
  await slack(`approve skill ${id} v${revision}`, "approved");

  await Promise.all([slack("run now", "manual"), slack("run now", "manual")]);
  const runs = core.db
    .selectFrom("workflow_runs")
    .select(["id", "status", "error"])
    .where("session_artifact_id", "=", id);
  const manual = await runs
    .where("workflow_enablement_id", "is", null)
    .execute();
  expect(manual).toHaveLength(1);
  const started = manual[0];
  if (!started) throw new Error("Manual check did not start");
  expect(await finished(started.id)).toMatchObject({
    status: "completed",
    error: null,
  });
  expect((await panel.snapshot()).routines[0]?.runs).toContainEqual(
    expect.objectContaining({
      id: started.id,
      status: "completed",
      summary: `Canary. Count retries. (${started.id})`,
    }),
  );
  expect(await slack("history", "history")).toContain("Canary. Count retries.");
  const overlay = RoutineWorkflowSchema.parse(
    await panel.workflow(id, started.id),
  );
  expect(overlay.runId).toBe(started.id);
  expect(overlay.steps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        nodeId: read?.id,
        status: "completed",
        startedAt: expect.any(String),
        completedAt: expect.any(String),
      }),
      expect.objectContaining({
        nodeId: result?.id,
        status: "completed",
        startedAt: expect.any(String),
        completedAt: expect.any(String),
      }),
    ]),
  );
  expect(JSON.stringify(overlay)).not.toMatch(
    /Canary|Count retries|work\.routines|watch[a-f0-9]{32}|defineBoundary/,
  );
  expect(await otherPanel.workflow(id, started.id)).toBeNull();
  const otherRoutine = (await otherPanel.command(create, "own")).routines[0];
  if (!otherRoutine) throw new Error("Missing other member's routine");
  expect(await otherPanel.workflow(otherRoutine.id)).not.toBeNull();
  expect(await otherPanel.workflow(otherRoutine.id, started.id)).toBeNull();
  await otherPanel.command(
    { action: "stop", id: otherRoutine.id, revision: otherRoutine.revision },
    "end",
  );

  await slack("pause", "pause");
  expect(await core.privateWorkflows.hasEnabled(owner)).toBe(false);
  await slack(`edit ${id} every 30m for 4 hours`, "edit");
  expect((await panel.snapshot()).routines[0]).toMatchObject({
    status: "paused",
    nextRunAt: null,
    everyMinutes: 30,
  });
  expect(await panel.workflow(id, started.id)).toBeNull();
  expect(
    (await panel.workflow(id))?.graph.nodes[0]?.triggerBindings?.[0]?.config
      .cron,
  ).toBe("*/30 * * * *");
  await slack("resume", "resume");
  expect(await core.privateWorkflows.hasEnabled(owner)).toBe(true);
  // Advance the real schedule via its clock input to exercise both dispatch paths.
  await core.schedules.tick(owner);
  const resumed = (await panel.snapshot()).routines[0];
  if (!resumed?.nextRunAt) throw new Error("No next run after resuming");
  expect(Date.parse(resumed.expiresAt ?? "")).toBeGreaterThan(
    Date.parse(initial.expiresAt ?? ""),
  );
  const enabled = await core.workflowEnablements.list(owner);
  expect(enabled.filter((e) => e.status === "active")).toMatchObject([
    { expiresAt: resumed.expiresAt },
  ]);

  const fire = async (now: Date) => {
    const tick = await core.schedules.tick({ ...owner, now });
    expect(tick.enrolled).toBe(1);
    const run = await runs
      .where("workflow_enablement_id", "is not", null)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    return finished(run.id);
  };
  const due = new Date(resumed.nextRunAt);
  const scheduled = await fire(due);
  expect(scheduled).toMatchObject({ status: "completed", error: null });
  expect(calls).toContain(scheduled.id);
  const next = new Date(due.getTime() + 30 * 60_000);
  expect((await panel.snapshot()).routines[0]?.nextRunAt).toBe(
    next.toISOString(),
  );

  access.checks = [];
  expect(await panel.workflow(id, scheduled.id)).toBeNull();
  expect((await panel.snapshot()).routines).toHaveLength(0);
  await expect(
    panel.command({ action: "run", id, revision: resumed.revision }, "revoked"),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  await slack("run now", "manual");
  expect(
    await runs.where("workflow_enablement_id", "is", null).execute(),
  ).toHaveLength(1);
  const denied = await fire(next);
  expect(denied).toMatchObject({
    status: "failed",
    error: expect.stringContaining("Not authorized"),
  });
  expect(calls).not.toContain(denied.id);
  access.checks = [check];
  // Hold a real host call open so stopping has to cancel an in-flight run.
  gate.hold = true;
  const running = await panel.command(
    { id, revision: resumed.revision, action: "run" },
    "last",
  );
  const inFlight = running.routines[0]?.runs[0]?.id;
  if (!inFlight) throw new Error("No run to stop");
  try {
    await expect
      .poll(() => calls.includes(inFlight), { timeout: 20_000 })
      .toBe(true);
    const active = await panel.workflow(id, inFlight);
    expect(active?.steps.some((step) => step.status === "running")).toBe(true);
    expect(active?.steps.some((step) => step.status === "completed")).toBe(
      false,
    );
    await slack("stop this routine", "stop");
  } finally {
    gate.release.abort();
  }
  expect(await finished(inFlight)).toMatchObject({ status: "canceled" });
  expect((await panel.workflow(id, scheduled.id))?.runId).toBe(scheduled.id);
  expect(await core.privateWorkflows.hasEnabled(owner)).toBe(false);
  expect((await panel.snapshot()).routines[0]).toMatchObject({
    status: "stopped",
    nextRunAt: null,
  });
}, 120_000);

it("pins evidence and tool-free analysis as separate steps, preserving legacy and routed checks", async (ctx) => {
  const analyzed: string[] = [];
  let available = true;
  const { panel, owner, options, access, check, calls, finished } = await setup(
    ctx,
    async () => {},
    {
      read: async ({ runId }) => `Read ${runId}`,
      analyze: async ({ evidence, routine }) => {
        analyzed.push(evidence);
        return {
          summary: `${evidence} / ${routine.instructions}`,
          status: available ? "completed" : "unavailable",
        };
      },
    },
  );
  const legacy = createRoutineControls({
    ...options,
    analysis: undefined,
  }).forMember(owner);
  const command = { ...create, instructions: "Summarize privately" };
  const [old] = (await legacy.command(command, "old")).routines;
  if (!old) throw new Error("Missing original check");
  const run = async (item: { id: string; revision: number }) => {
    const state = await panel.command(
      { id: item.id, revision: item.revision, action: "run" },
      crypto.randomUUID(),
    );
    const id = state.routines.find((r) => r.id === item.id)?.runs[0]?.id;
    if (!id) throw new Error("Missing run");
    const row = await finished(id);
    expect(row).toMatchObject({ status: "completed", error: null });
    return row;
  };
  const first = await run(old);
  expect(calls).toEqual([first.id]);
  const original = await panel.workflow(old.id, first.id);
  expect(original?.execution).toMatchObject({
    plan: "combined",
    analysis: null,
    revision: null,
  });
  const [edited] = (
    await panel.command(
      {
        action: "edit",
        id: old.id,
        revision: old.revision,
        name: old.name,
        instructions: command.instructions,
        everyMinutes: 5,
        expiresAt: null,
      },
      "update",
    )
  ).routines;
  if (!edited) throw new Error("Missing edited check");
  expect(await panel.workflow(old.id, first.id)).toBeNull();
  const graph = await panel.workflow(edited.id);
  expect(graph?.execution).toMatchObject({
    plan: "separate",
    commit: expect.stringMatching(/^[a-f0-9]{12}$/),
    analysis: null,
    revision: null,
  });
  expect(graph?.execution.commit).not.toBe(original?.execution.commit);
  expect(
    graph?.graph.nodes.map((n) => [n.label, n.metadata.operation]),
  ).toEqual([
    [old.name, "trigger"],
    ["Read evidence", "read"],
    [check.label, "read"],
    ["Agent analysis", "analyze"],
    ["Summarize evidence", "analyze"],
    ["Return the result", "return"],
  ]);
  expect(graph?.graph.nodes[0]?.triggerBindings?.[0]?.display).toMatchObject({
    label: "Every 5 min",
    icon: "clock",
  });
  const second = await run(edited);
  expect(second.result).toEqual({
    summary: `Read ${second.id} / ${command.instructions}`,
  });
  expect(analyzed).toEqual([`Read ${second.id}`]);
  const recorded = await panel.workflow(edited.id, second.id);
  expect(recorded?.execution).toEqual({
    ...graph?.execution,
    analysis: "completed",
    revision: edited.revision,
  });
  expect(
    recorded?.steps
      .filter((s) => s.status === "completed")
      .map((s) => s.nodeId),
  ).toEqual(
    graph?.graph.nodes
      .filter((n) => n.type === "durable-boundary")
      .map((n) => n.id),
  );
  expect(JSON.stringify(recorded)).not.toContain(command.instructions);
  expect(JSON.stringify(recorded)).not.toContain(`Read ${second.id}`);
  available = false;
  const failed = await run(edited);
  expect((await panel.workflow(edited.id, failed.id))?.execution.analysis).toBe(
    "unavailable",
  );
  const [empty] = (await panel.command(create, "plain")).routines;
  if (!empty) throw new Error("Missing plain check");
  const plain = await run(empty);
  expect(plain.result).toEqual({ summary: `Read ${plain.id}` });
  expect((await panel.workflow(empty.id, plain.id))?.execution).toMatchObject({
    plan: "separate",
    analysis: "skipped",
    revision: empty.revision,
  });
  await panel.command(
    {
      action: "memory",
      id: empty.id,
      revision: empty.revision,
      text: "Use counts",
    },
    "note",
  );
  expect((await panel.workflow(empty.id, plain.id))?.execution).toMatchObject({
    analysis: "skipped",
    revision: empty.revision,
  });
  access.checks = [check, { ...check, id: "messages", routed: true }];
  const [routed] = (
    await panel.command(
      {
        ...command,
        check: "messages",
        route: { source: "CONE", destination: "CTWO", topic: "flood" },
      },
      "channel",
    )
  ).routines;
  if (!routed) throw new Error("Missing routed check");
  const channel = await run(routed);
  expect((await panel.workflow(routed.id, channel.id))?.execution.plan).toBe(
    "combined",
  );
  expect(calls).toEqual([first.id, channel.id]);
  expect(analyzed).toEqual([`Read ${second.id}`, `Read ${failed.id}`]);
}, 120_000);

it("rejects stale or forged evidence and rechecks access before publishing the agent's output", async (ctx) => {
  const analyses: string[] = [];
  const release = new AbortController();
  const { panel, options, core, controls, owner, access, check, finished } =
    await setup(ctx, undefined, {
      read: async ({ runId }) => runId,
      analyze: async ({ evidence, signal }) => {
        analyses.push(evidence);
        if (analyses.length === 1)
          await once(release.signal, "abort", { signal });
        return { summary: "Verified sample", status: "completed" };
      },
    });
  const [item] = (
    await panel.command(
      { ...create, instructions: "Summarize privately" },
      "start",
    )
  ).routines;
  if (!item) throw new Error("Missing routine");
  const source = await core.sessionArtifacts.get({
    ...owner,
    artifactId: item.id,
  });
  const launch = async () => {
    const run = await core.privateWorkflows.run({
      ...owner,
      artifactId: item.id,
      revision: source.revision,
    });
    return run.id;
  };
  // Hold the first authorization of the second boundary, after the
  // evidence is durable. Change settings before the agent sees it.
  const beforeAnalysis = new AbortController();
  let waiting = false;
  options.authorize = async () => {
    if (!waiting && !beforeAnalysis.signal.aborted) {
      const active = await core.db
        .selectFrom("workflow_run_states")
        .innerJoin(
          "workflow_runs",
          "workflow_runs.id",
          "workflow_run_states.run_id",
        )
        .where("session_artifact_id", "=", item.id)
        .where("current_step_index", "=", 1)
        .where("status", "=", "running")
        .select("run_id")
        .executeTakeFirst();
      if (active && !waiting) {
        waiting = true;
        await once(beforeAnalysis.signal, "abort");
      }
    }
    return access;
  };
  const first = await launch();
  try {
    await expect.poll(() => waiting, { timeout: 20_000 }).toBe(true);
    await panel.command(
      {
        action: "memory",
        id: item.id,
        revision: item.revision,
        text: "Include the window",
      },
      "note",
    );
  } finally {
    beforeAnalysis.abort();
  }
  expect(await finished(first)).toMatchObject({
    status: "failed",
    result: null,
  });
  expect((await panel.workflow(item.id, first))?.execution).toMatchObject({
    revision: item.revision,
    analysis: null,
  });
  expect(analyses).toEqual([]);

  const revision = item.revision + 1;
  const second = await launch();
  try {
    await expect.poll(() => analyses, { timeout: 20_000 }).toEqual([second]);
    const analyze = controls.provider.calls?.analyze;
    if (!analyze) throw new Error("Missing routine host operation");
    const context = {
      caller: owner.identity,
      projectId: owner.projectId,
      workflowName: source.name,
      runId: second,
      deadlineAt: new Date(Date.now() + 30000).toISOString(),
      signal: new AbortController().signal,
    };
    await expect(
      analyze(context, { evidence: first, revision }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(analyses).toEqual([second]);
    access.checks = [];
  } finally {
    release.abort();
  }
  expect(await finished(second)).toMatchObject({
    status: "failed",
    result: null,
  });
  expect(await panel.workflow(item.id, second)).toBeNull();

  access.checks = [check];
  const third = await launch();
  expect(await finished(third)).toMatchObject({
    status: "completed",
    result: { summary: "Verified sample" },
  });
  expect(analyses).toEqual([second, third]);
}, 120_000);

it("rejects copied or replayed private state, even for an already handled request", async (ctx) => {
  const { core, owner, other, panel, controls } = await setup(ctx);
  const first = await panel.command(create, "same");
  const routine = first.routines[0];
  if (!routine) throw new Error("Routine not created");
  expect((await panel.snapshot()).routines[0]?.id).toBe(routine.id);

  const key = "routine-controls";
  const saved = await core.privateState.read({ ...owner, key });
  expect(saved.value).not.toBeNull();
  await core.privateState.write({
    ...other,
    key,
    value: saved.value,
    ifVersion: 0,
  });
  await expect(controls.forMember(other).snapshot()).rejects.toBeInstanceOf(
    AccessDeniedError,
  );

  await panel.command(
    { action: "stop", id: routine.id, revision: routine.revision },
    "stop",
  );
  expect((await panel.snapshot()).routines[0]?.status).toBe("stopped");
  const current = await core.privateState.read({ ...owner, key });
  await core.privateState.write({
    ...owner,
    key,
    value: saved.value,
    ifVersion: current.version,
  });
  await expect(panel.snapshot()).rejects.toBeInstanceOf(AccessDeniedError);
  await expect(panel.command(create, "same")).rejects.toBeInstanceOf(
    AccessDeniedError,
  );
  await core.privateState.delete({
    ...owner,
    key,
    ifVersion: current.version + 1,
  });
  await expect(panel.snapshot()).rejects.toBeInstanceOf(AccessDeniedError);
  expect(await core.privateWorkflows.hasEnabled(owner)).toBe(false);
}, 120_000);

it("declines a changed private workflow both from the panel and at dispatch", async (ctx) => {
  const { core, owner, panel, calls, finished } = await setup(ctx);
  const routine = (await panel.command(create, "start")).routines[0];
  if (!routine) throw new Error("Routine not created");
  const address = { ...owner, artifactId: routine.id };
  const artifact = await core.sessionArtifacts.get(address);
  const original = await core.privateWorkflows.run({
    ...address,
    revision: artifact.revision,
  });
  expect(await finished(original.id)).toMatchObject({ status: "completed" });
  expect(calls).toContain(original.id);
  expect(await panel.workflow(routine.id, original.id)).not.toBeNull();

  // Keep the same check and name while changing the independently editable revision.
  const source = (await core.sessionArtifacts.files(address))[
    artifact.sourcePath
  ];
  if (!source) throw new Error("Missing private workflow");
  const updated = await core.sessionArtifacts.update({
    ...address,
    revision: artifact.revision,
    files: { [artifact.sourcePath]: `${source}\n// Member edit\n` },
  });
  const target = { id: routine.id, revision: routine.revision };
  await expect(
    panel.command({ ...target, action: "run" }, "run"),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  expect(await panel.workflow(routine.id)).toBeNull();
  const changed = await core.privateWorkflows.run({
    ...address,
    revision: updated.revision,
  });
  expect(await finished(changed.id)).toMatchObject({
    status: "failed",
    error: expect.stringContaining("Not authorized"),
  });
  expect(calls).not.toContain(changed.id);
  await panel.command({ ...target, action: "stop" }, "stop");
  expect(await panel.workflow(routine.id, changed.id)).toBeNull();
  expect(await core.privateWorkflows.hasEnabled(owner)).toBe(false);
}, 120_000);

it("retries a failed schedule activation without a duplicate or a false receipt", async (ctx) => {
  const { core, owner, panel } = await setup(ctx);
  // This PGlite database belongs to the test. Reject a real activation write, leaving existing rows alone.
  const failActivation = async (action: () => Promise<unknown>) => {
    const table = sql.table(`${DEFAULT_SCHEMA}.workflow_enablements`);
    await sql`ALTER TABLE ${table} ADD CONSTRAINT deny_test_activation CHECK (status <> 'active') NOT VALID`.execute(
      core.db,
    );
    try {
      await expect(action()).rejects.toThrow(/deny_test_activation/);
      expect(await core.privateWorkflows.hasEnabled(owner)).toBe(false);
      expect(
        (await panel.snapshot()).routines.filter((r) => r.status === "active"),
      ).toHaveLength(0);
    } finally {
      await sql`ALTER TABLE ${table} DROP CONSTRAINT deny_test_activation`.execute(
        core.db,
      );
    }
  };
  await failActivation(() => panel.command(create, "start"));
  const [recovered, repeated] = await Promise.all([
    panel.command(create, "start"),
    panel.command(create, "start"),
  ]);
  expect(recovered.routines).toMatchObject([{ status: "active" }]);
  expect(repeated.routines[0]?.id).toBe(recovered.routines[0]?.id);
  expect(await core.workflowEnablements.list(owner)).toHaveLength(1);
  const first = recovered.routines[0];
  if (!first) throw new Error("Failed to recover routine");
  const edit = {
    action: "edit",
    id: first.id,
    revision: first.revision,
    name: first.name,
    instructions: first.instructions,
    expiresAt: null,
  } as const;
  const results = await Promise.allSettled([
    panel.command({ ...edit, everyMinutes: 15 }, "fifteen"),
    panel.command({ ...edit, everyMinutes: 30 }, "thirty"),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected")).toMatchObject([
    {
      reason: expect.objectContaining({
        message: expect.stringMatching(/changed/),
      }),
    },
  ]);
  const current = (await panel.snapshot()).routines[0];
  expect(current).toMatchObject({
    status: "active",
    everyMinutes: results[0]?.status === "fulfilled" ? 15 : 30,
  });
  if (!current) throw new Error("Missing edited routine");

  await failActivation(() =>
    panel.command(
      { ...edit, revision: current.revision, everyMinutes: 10 },
      "edit-failed",
    ),
  );
  const paused = (await panel.snapshot()).routines[0];
  expect(paused).toMatchObject({
    status: "paused",
    everyMinutes: 10,
    nextRunAt: null,
  });
  if (!paused) throw new Error("Missing paused routine");
  const resumed = await panel.command(
    { action: "resume", id: first.id, revision: paused.revision },
    "resume",
  );
  expect(resumed.routines).toMatchObject([
    { id: first.id, status: "active", everyMinutes: 10 },
  ]);
}, 120_000);

it("deduplicates a run after its receipt fails and withholds results after membership revocation", async (ctx) => {
  const { core, owner, panel, gate, calls, finished } = await setup(ctx);
  const routine = (await panel.command(create, "start")).routines[0];
  if (!routine) throw new Error("Missing routine");
  const run = {
    action: "run",
    id: routine.id,
    revision: routine.revision,
  } as const;
  // Fail after enrollment, before the host can acknowledge the request.
  const table = sql.table(`${DEFAULT_SCHEMA}.store_documents`);
  await sql`ALTER TABLE ${table} ADD CONSTRAINT deny_test_receipt CHECK (path <> 'store/routine-controls.json') NOT VALID`.execute(
    core.db,
  );
  try {
    await expect(panel.command(run, "first")).rejects.toThrow(
      /deny_test_receipt/,
    );
  } finally {
    await sql`ALTER TABLE ${table} DROP CONSTRAINT deny_test_receipt`.execute(
      core.db,
    );
  }
  const manual = () =>
    core.db
      .selectFrom("workflow_runs")
      .where("session_artifact_id", "=", routine.id)
      .where("workflow_enablement_id", "is", null)
      .select("id")
      .execute();
  const initial = await manual();
  expect(initial).toHaveLength(1);
  const first = initial[0];
  if (!first) throw new Error("Missing enrolled run");
  await panel.command(run, "first");
  expect(await manual()).toEqual(initial);
  expect(await finished(first.id)).toMatchObject({
    status: "completed",
    result: { summary: expect.stringContaining(first.id) },
  });

  gate.hold = true;
  const pending = await panel.command(run, "second");
  const id = pending.routines[0]?.runs[0]?.id;
  if (!id || id === first.id) throw new Error("Missing second run");
  try {
    await expect.poll(() => calls.includes(id), { timeout: 20_000 }).toBe(true);
    await core.memberships.revoke({
      identity: {
        tenantId: SERVER_TENANT_ID,
        externalUserId: "work-setup-agent",
      },
      projectId: owner.projectId,
      externalUserId: owner.identity.externalUserId,
    });
    expect(await panel.workflow(routine.id, first.id)).toBeNull();
    await expect(panel.snapshot()).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(panel.command(run, "first")).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
  } finally {
    gate.release.abort();
  }
  expect(await finished(id)).toMatchObject({
    status: "failed",
    result: null,
    error: expect.stringContaining("Not authorized"),
  });
}, 120_000);

it("enrolls the promised first check even if the first scheduler poll is four seconds late", async (ctx) => {
  const { panel, core, owner, calls, finished } = await setup(ctx);
  const created = await panel.command(
    { ...create, everyMinutes: 5 },
    "first-slot",
  );
  const routine = created.routines[0];
  if (!routine?.nextRunAt) throw new Error("Missing first scheduled time");
  const due = new Date(routine.nextRunAt);
  const now = new Date(due.getTime() + 4_000);
  expect(await core.schedules.tick({ ...owner, now })).toEqual({ enrolled: 1 });
  expect(await core.schedules.tick({ ...owner, now })).toEqual({ enrolled: 0 });
  const run = await core.db
    .selectFrom("workflow_runs")
    .where("session_artifact_id", "=", routine.id)
    .select(["id", "input"])
    .executeTakeFirstOrThrow();
  expect(run.input).toMatchObject({ scheduledFor: routine.nextRunAt });
  expect(await finished(run.id)).toMatchObject({ status: "completed" });
  expect(calls).toEqual([run.id]);

  // A quick pause and resume, with no scheduler poll between them, must
  // not recover time that the member intentionally left disabled.
  const pause = await panel.command(
    { action: "pause", id: routine.id, revision: routine.revision },
    "off",
  );
  const paused = pause.routines[0];
  if (!paused) throw new Error("Missing paused check");
  const prior = await core.db
    .updateTable("schedule_bindings")
    .set({ next_fire_at: new Date(Date.now() - 60_000) })
    .returning("activation_id")
    .executeTakeFirstOrThrow();
  await core.db
    .insertInto("schedule_occurrences")
    .values({
      activation_id: prior.activation_id,
      scheduled_for: new Date(Date.now() - 120_000),
      status: "leased",
      lease_owner: "poller-before-pause",
      lease_expires_at: new Date(Date.now() - 30_000),
    })
    .execute();
  const resumed = await panel.command(
    { action: "resume", id: routine.id, revision: paused.revision },
    "on",
  );
  expect(resumed.routines[0]?.status).toBe("active");
  expect(await core.schedules.tick(owner)).toEqual({ enrolled: 0 });
  expect(calls).toEqual([run.id]);
}, 60_000);

it("binds the source, topic and destination to the member and checks permission again before returning evidence", async (ctx) => {
  const verified: {
    actor: string;
    check: string;
    source: string;
    destination: string;
    topic: string;
  }[] = [];
  const grants = new Set<string>();
  const {
    core,
    owner,
    other,
    panel,
    controls,
    access,
    check,
    calls,
    gate,
    finished,
  } = await setup(ctx, async (member, check, route) => {
    const actor = member.identity.externalUserId;
    verified.push({ actor, check, ...route });
    if (
      !grants.has(actor) ||
      !["GSOURCE", "COTHER"].includes(route.source) ||
      !["DUSER", "CTEAM"].includes(route.destination)
    )
      throw new AccessDeniedError();
  });
  grants.add(owner.identity.externalUserId);
  const pair = { source: "GSOURCE", destination: "DUSER" };
  const otherPair = { source: "COTHER", destination: "CTEAM" };
  const routed = { ...check, id: "messages", routed: true };
  access.checks = [check, routed];
  const request = { ...create, check: routed.id };
  const route = { ...pair, topic: "  Retry errors  " };
  const command = { ...request, route };
  expect(
    RoutineCommandSchema.parse({
      ...command,
      route: { ...route, source: "CSOURCE", destination: "GTEAM" },
    }),
  ).toMatchObject({ route: { source: "CSOURCE", destination: "GTEAM" } });
  await expect(panel.command(request, "missing")).rejects.toBeInstanceOf(
    AccessDeniedError,
  );
  await expect(
    panel.command({ ...create, route }, "unexpected"),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  await expect(
    panel.command(
      { ...command, route: { ...route, source: "CDENIED" } },
      "source",
    ),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  await expect(
    panel.command(
      { ...command, route: { ...route, destination: "CDENIED" } },
      "destination",
    ),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  await expect(
    controls.forMember(other).command(command, "foreign-create"),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  verified.length = 0;
  expect(
    await core.sessionArtifacts.list({ ...owner, lifetime: "member" }),
  ).toHaveLength(0);
  for (const fields of [
    { source: "DOTHER" },
    { destination: "@here" },
    { topic: "  " },
    { topic: "a".repeat(501) },
    { actor: "other" },
  ])
    expect(
      RoutineCommandSchema.safeParse({
        ...command,
        route: { ...route, ...fields },
      }).success,
    ).toBe(false);
  expect(
    RoutineCommandSchema.safeParse({
      ...command,
      createdAt: "2000-01-01T00:00:00Z",
    }).success,
  ).toBe(false);
  const startedAt = Date.now();
  const saved = RoutineSnapshotSchema.parse(
    await panel.command(command, "create"),
  );
  const first = saved.routines[0];
  if (!first?.createdAt) throw new Error("No server creation time");
  expect(Date.parse(first.createdAt)).toBeGreaterThanOrEqual(startedAt);
  expect(Date.parse(first.createdAt)).toBeLessThanOrEqual(Date.now());
  expect(first).toMatchObject({
    route: { ...pair, topic: "Retry errors" },
    instructions: "",
  });
  expect(saved.checks).toContainEqual(routed);
  const confirmation = {
    actor: owner.identity.externalUserId,
    check: routed.id,
    ...first.route,
  };
  expect(verified).toEqual([confirmation, confirmation]);
  const target = { id: first.id, revision: first.revision };
  const foreign = controls.forMember(other);
  expect((await foreign.snapshot()).routines).toEqual([]);
  await expect(
    foreign.command({ ...target, action: "run" }, "foreign"),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  const edit = {
    ...target,
    action: "edit",
    name: first.name,
    everyMinutes: 15,
    expiresAt: null,
    instructions: "Show counts",
  } as const;
  expect(
    RoutineCommandSchema.safeParse({
      ...edit,
      route: { ...route, ...otherPair },
    }).success,
  ).toBe(false);
  const edited = (await panel.command(edit, "edit")).routines[0];
  expect(edited).toMatchObject({
    route: first.route,
    createdAt: first.createdAt,
    instructions: edit.instructions,
  });
  if (!edited) throw new Error("Missing edited routine");
  const run = { ...target, revision: edited.revision, action: "run" } as const;
  verified.length = 0;
  gate.hold = true;
  const started = (await panel.command(run, "first")).routines[0]?.runs[0];
  if (!started) throw new Error("Missing routed run");
  try {
    await expect
      .poll(() => calls.includes(started.id), { timeout: 20_000 })
      .toBe(true);
    expect(verified).toEqual([confirmation]);
    grants.clear();
    // No Slack call in the snapshot. It stays possible to stop this routine.
    expect((await panel.snapshot()).routines[0]?.route).toEqual(first.route);
    expect(verified).toEqual([confirmation]);
  } finally {
    gate.release.abort();
  }
  expect(await finished(started.id)).toMatchObject({
    status: "failed",
    result: null,
    error: expect.stringContaining("Not authorized"),
  });
  const blocked = (await panel.command(run, "revoked")).routines[0]?.runs[0];
  if (!blocked || blocked.id === started.id)
    throw new Error("Missing second run");
  expect(await finished(blocked.id)).toMatchObject({
    status: "failed",
    result: null,
    error: expect.stringContaining("Not authorized"),
  });
  expect(calls).toEqual([started.id]);
  expect(verified).toEqual([confirmation, confirmation, confirmation]);
  verified.length = 0;
  access.checks = [check, { ...routed, routed: false }];
  expect((await panel.snapshot()).routines).toEqual([]);
  access.checks = [check, routed];
  const stopped = await panel.command(
    { action: "stop", id: first.id, revision: edited.revision },
    "stop",
  );
  expect(stopped.routines[0]?.status).toBe("stopped");
  expect(verified).toEqual([]);
}, 120_000);

it("refuses routed checks when the host has no route verifier", async (ctx) => {
  const { access, check, panel } = await setup(ctx);
  access.checks = [{ ...check, routed: true }];
  await expect(
    panel.command(
      {
        ...create,
        route: { source: "CSOURCE", destination: "CTEAM", topic: "Incidents" },
      },
      "denied",
    ),
  ).rejects.toBeInstanceOf(AccessDeniedError);
  expect((await panel.snapshot()).routines).toEqual([]);
}, 60_000);
