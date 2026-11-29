import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  orderedTurns,
  type SessionState,
  sessionStateFromSnapshot,
} from "@catamorphic/agent-protocol";
import { EchoAdapter } from "@catamorphic/agent-runner";
import type { DB, Json } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { FsBackend, ProjectManager } from "@catamorphic/git";
import type { SandboxProvider } from "@catamorphic/sandbox";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Identity } from "../identity.js";
import { AgentSessionsService } from "../services/agent-sessions-service.js";
import type { RegisteredCodingAgent } from "../services/coding-agent-registry.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { ExecutionEnvironmentsService } from "../services/execution-environments-service.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import type { RunsService } from "../services/runs-service.js";
import {
  RESULT_CHECK_EVENT,
  type ResultCheckOutcome,
  ResultChecksService,
  ResultRefusalError,
} from "../services/sessions/result-checks.js";
import { recordResult } from "../services/sessions/session-results.js";
import type { TriggerKindRuntime } from "../services/trigger-kinds.js";
import { TriggersService } from "../services/triggers-service.js";
import { WaitedEventsService } from "../services/waited-events.js";
import { testEnvironmentProvider } from "./test-environment.js";

/*
 * A project checks a typed result before Work records it (ADR 0359): the
 * agent's `submit_result` call records `session.result-check` as a waited
 * event when a project automation listens for it, waits for the runs it
 * starts, and records the result only when none refused and all ended well.
 *
 * The agent is the echo harness calling the real tool. The dispatcher is
 * played by hand, writing the receipts and stamped runs it would, and each
 * run does what its workflow would: it calls the refusal operation, or
 * ends, fails, or keeps running.
 */

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_result_checks";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const identity: Identity = {
  tenantId: "44444444-4444-4444-8444-444444444444",
  externalUserId: "builder",
};
const unusedSandbox = new Proxy(
  { workspaceRoot: "/unused" } as SandboxProvider,
  {
    get(target, property) {
      if (property in target) return target[property as keyof typeof target];
      return () => {
        throw new Error(`Unexpected sandbox call: ${String(property)}`);
      };
    },
  },
);

const findingSchema = {
  type: "object",
  required: ["title"],
  additionalProperties: false,
  properties: { title: { type: "string", minLength: 1 } },
};

/** A JSON object's fields, or none. */
function fields(value: Json | undefined): { [key: string]: Json | undefined } {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

/** The kind as a host registers it: config selects names and an agent. */
const resultCheck: TriggerKindRuntime = {
  name: RESULT_CHECK_EVENT,
  payloadJsonSchema: { type: "object" },
  configJsonSchema: { type: "object" },
  validatePayload: () => ({ ok: true }),
  validateConfig: () => ({ ok: true }),
  matches: ({ config, payload }) => {
    const event = fields(fields(payload).payload);
    const names = fields(config).names;
    const agent = fields(config).agentId;
    const name = fields(event.detail).name;
    return (
      (!Array.isArray(names) || (name !== undefined && names.includes(name))) &&
      (agent === undefined || agent === event.agentId)
    );
  },
};

/** A tool directive the echo harness runs: `[[tool <name> <json>]]`. */
const tool = (name: string, input: unknown) =>
  `[[tool ${name} ${JSON.stringify(input)}]]`;
const submit = (title: string, name = "finding") =>
  tool("submit_result", { name, value: { title } });

const Detail = z.object({
  name: z.string(),
  value: z.unknown(),
  sessionId: z.string(),
  turnId: z.string(),
  attemptId: z.string(),
  agentId: z.string().nullable(),
  parentSessionId: z.string().nullable(),
  input: z.object({ itemId: z.string(), kind: z.string() }).nullable(),
  commit: z.string().nullable(),
});
const Payload = z.object({
  sessionId: z.string(),
  session: z.object({ parentSessionId: z.string().nullable() }),
  detail: Detail,
});

/** One workflow bound to the event, as its enablement and activation. */
interface Bound {
  workflow: string;
  owner: "project" | "member";
  activationId: string;
  enablementId: string;
  run: Workflow;
}

/** What a run of a bound workflow does with the event it was started by. */
type Workflow = (run: {
  runId: string;
  detail: z.infer<typeof Detail>;
  /** `host["catamorphic.sessions"].refuseResult`, as this run. */
  refuse: (reason: string) => Promise<{ refused: true }>;
}) => Promise<
  | "completed"
  | "running"
  | { status: "failed" | "canceled"; error?: string }
  /** The dispatcher could not start it. */
  | { unstarted: string }
>;

/** A finding's title, or undefined for any other value. */
const titleOf = (value: unknown) =>
  z.object({ title: z.string() }).safeParse(value).data?.title;

const passes: Workflow = async () => "completed";
/** Refuses a finding titled `bad`, as a project's rule would. */
const refusesBad: Workflow = async ({ detail, refuse }) => {
  if (titleOf(detail.value) === "bad")
    await refuse("A finding cites a file in the diff.");
  return "completed";
};

describe("a project's check of a submitted result (ADR 0359)", () => {
  let tmpDir: string;
  let sessions: AgentSessionsService;
  let projects: ProjectsService;
  let events: WaitedEventsService;
  let checks: ResultChecksService;
  const canceled: string[] = [];

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "result-checks-"));
    const projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
    );
    projects = new ProjectsService(db, projectManager);
    const reviewer: RegisteredCodingAgent = {
      id: "reviewer",
      harness: { placement: "host", adapter: new EchoAdapter() },
      topology: "native",
      results: { finding: findingSchema, vote: findingSchema },
    };
    sessions = new AgentSessionsService(db, {
      hostId: "result-checks-host",
      projectManager,
      executionEnvironments: new ExecutionEnvironmentsService(
        new ProjectEnvironmentsService(db, projectManager),
        testEnvironmentProvider(unusedSandbox),
      ),
      executionAllocations: new ExecutionAllocationsService(db),
      codingAgents: {
        defaultAgentId: () => "reviewer",
        get: (id: string) => (id === "reviewer" ? reviewer : undefined),
        list: () => [reviewer],
      },
      nativeAgentCheckout: {
        resolve: async ({ projectId }: { projectId: string }) => {
          const checkout = path.join(tmpDir, projectId);
          await fs.mkdir(checkout, { recursive: true });
          return { path: checkout, owned: false };
        },
        checkpoint: () => Promise.resolve(null),
        head: () => Promise.resolve("c0ffee".padEnd(40, "0")),
      },
    });
    const triggers = new TriggersService(db, {
      kinds: [resultCheck],
      // Listening reads bindings only: it starts no run and opens no repository.
      projectManager: undefined as unknown as ProjectManager,
      runs: undefined as unknown as RunsService,
    });
    events = new WaitedEventsService({
      db,
      triggers,
      cancelRun: async ({ runId }) => {
        canceled.push(runId);
        await ends(runId, "canceled");
      },
      pollMs: 10,
    });
    checks = waiting(60_000);
    sessions.setResultChecks(checks);
  }, 30_000);

  afterAll(async () => {
    await sessions.stopLocalTurns({ timeoutMs: 2_000 });
    await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** The checks as core makes them, waiting at most `waitMs`. */
  const waiting = (waitMs: number) =>
    new ResultChecksService({
      db,
      events,
      log: sessions.log,
      waitMs,
      pollMs: 10,
    });

  /** A run moved to `status`; one that ended says when. */
  const ends = (runId: string, status: string, error?: string) =>
    db
      .updateTable("workflow_runs")
      .set({ status, error: error ?? null, completed_at: new Date() })
      .where("id", "=", runId)
      .execute();

  /** A project with one chat of the reviewer. */
  async function chat() {
    const project = await projects.create(identity, { name: "Reviews" });
    const session = await sessions.create(identity, project.id);
    return { projectId: project.id, sessionId: session.id };
  }

  /** Bind workflows to the event, each turned on for the project or a member. */
  async function bind(
    projectId: string,
    workflows: Array<{
      workflow: string;
      run: Workflow;
      owner?: "project" | "member";
      config?: Json;
    }>,
  ): Promise<Bound[]> {
    const commitSha = "c".repeat(40);
    const artifact = await db
      .insertInto("deployment_artifacts")
      .values({
        project_id: projectId,
        commit_sha: commitSha,
        artifact_digest: "test",
        plugin_digest: "none",
        runtime_version: "test",
        transform_version: "test",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("trigger_definition_scans")
      .values({ project_id: projectId, commit_sha: commitSha })
      .execute();
    const bound: Bound[] = [];
    for (const entry of workflows) {
      const definition = await db
        .insertInto("trigger_definitions")
        .values({
          project_id: projectId,
          commit_sha: commitSha,
          trigger_kind: RESULT_CHECK_EVENT,
          workflow_name: entry.workflow,
          config: JSON.stringify(entry.config ?? {}),
          where_filters: JSON.stringify([]),
          can_suspend: false,
          input_parameters: JSON.stringify([]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const owner = entry.owner ?? "project";
      const enablement = await db
        .insertInto("workflow_enablements")
        .values({
          tenant_id: identity.tenantId,
          project_id: projectId,
          workflow_name: entry.workflow,
          deployment_artifact_id: artifact.id,
          commit_sha: commitSha,
          environment_name: "default",
          owner_kind: owner,
          owner_external_user_id: owner === "member" ? "builder" : null,
          owner_identity: {
            tenantId: identity.tenantId,
            externalUserId: identity.externalUserId,
          },
          consent_digest: "test",
          created_by_external_user_id: "builder",
          // The chats here are a member's: changing them needs this.
          permissions: JSON.stringify(["sessions:write"]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const activation = await db
        .insertInto("workflow_enablement_triggers")
        .values({
          enablement_id: enablement.id,
          trigger_definition_id: definition.id,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      bound.push({
        workflow: entry.workflow,
        owner,
        activationId: activation.id,
        enablementId: enablement.id,
        run: entry.run,
      });
    }
    return bound;
  }

  /** The check events of a project, oldest first. */
  const checked = async (projectId: string) =>
    (
      await db
        .selectFrom("project_events")
        .select(["id", "payload", "waited"])
        .where("project_id", "=", projectId)
        .where("kind", "=", RESULT_CHECK_EVENT)
        .orderBy("sequence")
        .execute()
    ).map((row) => ({
      id: row.id,
      waited: row.waited,
      payload: Payload.parse(row.payload),
    }));

  /** The runs the events of a project started, oldest first. */
  const runs = (projectId: string) =>
    db
      .selectFrom("workflow_runs")
      .select(["id", "workflow_name", "status", "event_id"])
      .where("project_id", "=", projectId)
      .orderBy("created_at")
      .execute();

  const checkRows = (sessionId: string) =>
    db
      .selectFrom("result_checks")
      .select(["event_id", "status", "reason", "refusals", "result_item_id"])
      .where("session_id", "=", sessionId)
      .orderBy("created_at")
      .execute();

  /**
   * Play the dispatcher for a project until stopped: each waited check
   * event is delivered once to every bound workflow, as a run stamped with
   * the event, which then does what its workflow does. A member's own
   * automation hears the event too.
   */
  function dispatching(projectId: string, bound: readonly Bound[]) {
    const seen = new Set<string>();
    const working: Array<Promise<void>> = [];
    const deliver = async (event: { id: string; payload: Json }) => {
      const detail = Payload.parse(event.payload).detail;
      for (const listener of bound) {
        const receipt = (input: {
          status: string;
          runIds: string[];
          error?: string;
        }) =>
          db
            .insertInto("project_event_deliveries")
            .values({
              activation_id: listener.activationId,
              event_id: event.id,
              status: input.status,
              run_ids: JSON.stringify(input.runIds),
              error: input.error ?? null,
            })
            .execute();
        const run = await db
          .insertInto("workflow_runs")
          .values({
            project_id: projectId,
            workflow_name: listener.workflow,
            workflow_enablement_id: listener.enablementId,
            provenance: JSON.stringify({}),
            status: "running",
            event_id: event.id,
            delivery_key: `event:${listener.activationId}:${event.id}`,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const ended = await listener.run({
          runId: run.id,
          detail,
          refuse: (reason) =>
            checks.refuse({ projectId, runId: run.id, args: { reason } }),
        });
        if (typeof ended === "object" && "unstarted" in ended) {
          await db
            .deleteFrom("workflow_runs")
            .where("id", "=", run.id)
            .execute();
          await receipt({
            status: "failed",
            runIds: [],
            error: ended.unstarted,
          });
          continue;
        }
        await receipt({ status: "completed", runIds: [run.id] });
        if (ended === "completed") await ends(run.id, "completed");
        else if (ended !== "running")
          await ends(run.id, ended.status, ended.error);
      }
    };
    const timer = setInterval(() => {
      working.push(
        (async () => {
          const rows = await db
            .selectFrom("project_events")
            .select(["id", "payload"])
            .where("project_id", "=", projectId)
            .where("kind", "=", RESULT_CHECK_EVENT)
            .where("waited", "=", true)
            .execute();
          for (const row of rows) {
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            await deliver(row);
          }
        })(),
      );
    }, 10);
    return async () => {
      clearInterval(timer);
      await Promise.all(working);
    };
  }

  async function state(projectId: string, sessionId: string) {
    const detail = await sessions.get(identity, projectId, sessionId);
    return sessionStateFromSnapshot(detail.snapshot);
  }

  /** Send a message and wait for every turn of the chat to settle. */
  async function turn(projectId: string, sessionId: string, text: string) {
    await sessions.command(identity, projectId, sessionId, {
      type: "send",
      commandId: randomUUID(),
      text,
    });
    await vi.waitFor(
      async () => {
        const turns = orderedTurns(await state(projectId, sessionId));
        expect(turns.length).toBeGreaterThan(0);
        expect(turns.every((entry) => entry.status === "completed")).toBe(true);
      },
      { timeout: 15_000, interval: 20 },
    );
    return state(projectId, sessionId);
  }

  const toolResults = (chat: SessionState) =>
    chat.items
      .filter((item) => item.kind === "tool_call")
      .sort((a, b) => a.position - b.position)
      .map((item) =>
        item.kind === "tool_call"
          ? JSON.stringify(item.result ?? item.error)
          : "",
      );
  const notices = (chat: SessionState) =>
    chat.items.flatMap((item) =>
      item.kind === "notice" && item.code.startsWith("result_")
        ? [{ code: item.code, text: item.text }]
        : [],
    );
  const recorded = async (projectId: string, sessionId: string) =>
    (await sessions.results(identity, projectId, sessionId))
      .map((result) => titleOf(result.value))
      .reverse();

  /** One submission by a chat whose bound workflows are played by hand. */
  async function submitted(input: {
    workflows: Parameters<typeof bind>[1];
    message: string;
    /** The chat that submits, when the workflows need to know it. */
    chat?: { projectId: string; sessionId: string };
  }) {
    const { projectId, sessionId } = input.chat ?? (await chat());
    const bound = await bind(projectId, input.workflows);
    const stop = dispatching(projectId, bound);
    try {
      const after = await turn(projectId, sessionId, input.message);
      return { projectId, sessionId, bound, state: after };
    } finally {
      await stop();
    }
  }

  it("records at once, with no event and no wait, when no project automation listens", async () => {
    // Nobody plays the dispatcher: a submission that waited would not end.
    const none = await chat();
    const plain = await turn(none.projectId, none.sessionId, submit("first"));
    expect(toolResults(plain)[0]).toContain("Recorded the finding result");
    expect(await checked(none.projectId)).toEqual([]);
    expect(await checkRows(none.sessionId)).toEqual([]);

    // A member's own automation hears the event and never decides.
    const own = await chat();
    await bind(own.projectId, [
      { workflow: "mine", owner: "member", run: refusesBad },
    ]);
    const heard = await turn(own.projectId, own.sessionId, submit("bad"));
    expect(toolResults(heard)[0]).toContain("Recorded the finding result");
    expect(await checked(own.projectId)).toEqual([]);

    // A project automation that selects another result does not listen.
    const other = await chat();
    await bind(other.projectId, [
      { workflow: "votes", run: refusesBad, config: { names: ["vote"] } },
    ]);
    const skipped = await turn(other.projectId, other.sessionId, submit("bad"));
    expect(toolResults(skipped)[0]).toContain("Recorded the finding result");
    expect(await checked(other.projectId)).toEqual([]);
    expect(await recorded(other.projectId, other.sessionId)).toEqual(["bad"]);
  });

  it("records the event with what was submitted, waits for its run, and records the result it let through", async () => {
    const seen: Array<z.infer<typeof Detail>> = [];
    const during: unknown[] = [];
    const { projectId, sessionId } = await chat();
    const { state } = await submitted({
      chat: { projectId, sessionId },
      workflows: [
        {
          workflow: "checkFindings",
          run: async ({ detail }) => {
            seen.push(detail);
            during.push(...(await recorded(projectId, sessionId)));
            return "completed";
          },
        },
      ],
      message: submit("off by one"),
    });
    expect(toolResults(state)[0]).toContain("Recorded the finding result");
    // Nothing was recorded while the check ran.
    expect(during).toEqual([]);
    const [event] = await checked(projectId);
    expect(event?.waited).toBe(true);
    expect(event?.payload.sessionId).toBe(sessionId);
    expect(event?.payload.detail).toMatchObject({
      name: "finding",
      value: { title: "off by one" },
      sessionId,
      agentId: "reviewer",
      parentSessionId: null,
      input: { kind: "user_message" },
    });
    expect(seen).toEqual([event?.payload.detail]);
    const [turnRow] = orderedTurns(state);
    expect(event?.payload.detail.turnId).toBe(turnRow?.id);
    const results = await sessions.results(identity, projectId, sessionId);
    expect(results).toHaveLength(1);
    // The result is what the check was told it would be.
    expect(results[0]).toMatchObject({
      name: "finding",
      value: { title: "off by one" },
      turnId: event?.payload.detail.turnId,
      attemptId: event?.payload.detail.attemptId,
      commit: event?.payload.detail.commit,
      input: { itemId: event?.payload.detail.input?.itemId },
    });
    expect(await checkRows(sessionId)).toEqual([
      {
        event_id: event?.id,
        status: "recorded",
        reason: null,
        refusals: [],
        result_item_id: results[0]?.id,
      },
    ]);
    expect(await runs(projectId)).toEqual([
      expect.objectContaining({
        workflow_name: "checkFindings",
        status: "completed",
        event_id: event?.id,
      }),
    ]);
    expect(notices(state)).toEqual([]);
  });

  it("records nothing for a refused result, tells the agent why, and records the corrected one", async () => {
    const { projectId, sessionId, state } = await submitted({
      workflows: [{ workflow: "checkFindings", run: refusesBad }],
      message: `${submit("bad")} ${submit("good")}`,
    });
    const [refused, accepted] = toolResults(state);
    expect(refused).toContain("Not recorded.");
    expect(refused).toContain("the check refused it");
    expect(refused).toContain(
      "checkFindings: A finding cites a file in the diff.",
    );
    expect(refused).toContain("submit it again");
    expect(refused).toContain('"isError":true');
    expect(accepted).toContain("Recorded the finding result");
    // Only the corrected one is a result, for every reader.
    expect(await recorded(projectId, sessionId)).toEqual(["good"]);
    const read = await sessions.states(identity, {
      sessions: [{ projectId, sessionId }],
      detail: true,
    });
    expect(read[0]?.results.map((result) => result.value)).toEqual([
      { title: "good" },
    ]);
    expect(
      await db
        .selectFrom("project_events")
        .select("id")
        .where("project_id", "=", projectId)
        .where("kind", "=", "session.result-recorded")
        .execute(),
    ).toHaveLength(1);
    // The refusal is kept: the check, the event's value, a line in the log.
    const rows = await checkRows(sessionId);
    expect(rows.map((row) => row.status)).toEqual(["refused", "recorded"]);
    expect(rows[0]?.result_item_id).toBeNull();
    expect(rows[0]?.refusals).toEqual([
      expect.objectContaining({
        workflowName: "checkFindings",
        reason: "A finding cites a file in the diff.",
      }),
    ]);
    const [first] = await checked(projectId);
    expect(first?.payload.detail.value).toEqual({ title: "bad" });
    expect(notices(state)).toEqual([
      {
        code: "result_refused",
        text: "This project's check refused the finding result, so it was not recorded. checkFindings: A finding cites a file in the diff.",
      },
    ]);
    // Both submissions count toward the turn's.
    const [turnRow] = orderedTurns(state);
    expect(
      await db
        .selectFrom("agent_turns")
        .select("result_submissions")
        .where("id", "=", turnRow?.id ?? "")
        .executeTakeFirstOrThrow(),
    ).toEqual({ result_submissions: 2 });
  });

  it("runs every listener, and one refusal refuses", async () => {
    const ran: string[] = [];
    const { projectId, sessionId, state } = await submitted({
      workflows: [
        {
          workflow: "checkDiff",
          run: async ({ refuse }) => {
            ran.push("checkDiff");
            await refuse("src/app.ts is not in the diff.");
            return "completed";
          },
        },
        {
          workflow: "checkStyle",
          run: async () => {
            ran.push("checkStyle");
            return "completed";
          },
        },
      ],
      message: submit("a finding"),
    });
    expect(ran.sort()).toEqual(["checkDiff", "checkStyle"]);
    expect(toolResults(state)[0]).toContain(
      "checkDiff: src/app.ts is not in the diff.",
    );
    expect(toolResults(state)[0]).not.toContain("checkStyle");
    expect(await recorded(projectId, sessionId)).toEqual([]);
    expect((await runs(projectId)).map((run) => run.status)).toEqual([
      "completed",
      "completed",
    ]);
  });

  it.each([
    {
      how: "a run failed",
      run: (async () => ({
        status: "failed",
        error: "TypeError: files is undefined",
      })) satisfies Workflow,
      says: "checkFindings failed (TypeError: files is undefined)",
    },
    {
      how: "a run was canceled",
      run: (async () => ({ status: "canceled" })) satisfies Workflow,
      says: "checkFindings was canceled",
    },
    {
      how: "a listener never started",
      run: (async () => ({
        unstarted: "its deployment is missing",
      })) satisfies Workflow,
      says: "checkFindings did not start (its deployment is missing)",
    },
  ])(
    "fails closed when $how: nothing is recorded and the agent is told the check did not finish",
    async ({ run, says }) => {
      const { projectId, sessionId, state } = await submitted({
        workflows: [
          { workflow: "checkFindings", run },
          { workflow: "checkStyle", run: passes },
        ],
        message: submit("a finding"),
      });
      const [answer] = toolResults(state);
      expect(answer).toContain("Not recorded.");
      expect(answer).toContain("the check did not finish");
      expect(answer).toContain(says);
      expect(answer).toContain("Submit it again");
      expect(await recorded(projectId, sessionId)).toEqual([]);
      expect(await checkRows(sessionId)).toEqual([
        expect.objectContaining({
          status: "unchecked",
          reason: says,
          result_item_id: null,
        }),
      ]);
      expect(notices(state)).toEqual([
        {
          code: "result_unchecked",
          text: `This project's check of the finding result did not finish, so it was not recorded: ${says}.`,
        },
      ]);
    },
  );

  it("stops waiting at its deadline, cancels the runs still going, and takes no refusal afterwards", async () => {
    const late: Array<() => Promise<unknown>> = [];
    sessions.setResultChecks(waiting(300));
    try {
      const { projectId, sessionId, state } = await submitted({
        workflows: [
          {
            workflow: "slowCheck",
            run: async ({ refuse }) => {
              late.push(() => refuse("Too late."));
              return "running";
            },
          },
        ],
        message: submit("a finding"),
      });
      const [answer] = toolResults(state);
      expect(answer).toContain("the check did not finish");
      expect(answer).toContain(
        "its time ran out before slowCheck ended, so it was canceled",
      );
      expect(await recorded(projectId, sessionId)).toEqual([]);
      const [run] = await runs(projectId);
      expect(run?.status).toBe("canceled");
      expect(canceled).toContain(run?.id);
      // The wait ended: the run that was started for it refuses nothing.
      await expect(late[0]?.()).rejects.toThrow(ResultRefusalError);
      await expect(late[0]?.()).rejects.toThrow(/no longer waits/);
      expect((await checkRows(sessionId))[0]).toMatchObject({
        status: "unchecked",
        refusals: [],
      });
    } finally {
      sessions.setResultChecks(checks);
    }
  });

  it("lets only a run the event started for a project automation refuse", async () => {
    const tried: Array<Promise<unknown>> = [];
    const { projectId, sessionId, bound, state } = await submitted({
      workflows: [
        {
          workflow: "mine",
          owner: "member",
          // A member's own automation hears the event and cannot refuse.
          run: async ({ refuse }) => {
            tried.push(refuse("I do not like it.").catch((error) => error));
            await tried[0];
            return "completed";
          },
        },
        { workflow: "checkFindings", run: passes },
      ],
      message: submit("a finding"),
    });
    expect(await tried[0]).toBeInstanceOf(ResultRefusalError);
    expect(toolResults(state)[0]).toContain("Recorded the finding result");
    expect(await recorded(projectId, sessionId)).toEqual(["a finding"]);

    // A project automation's run that no event started, and one another
    // kind of event started, refuse nothing.
    const project = bound.find((entry) => entry.owner === "project");
    for (const eventId of [null, randomUUID()]) {
      const run = await db
        .insertInto("workflow_runs")
        .values({
          project_id: projectId,
          workflow_name: "checkFindings",
          workflow_enablement_id: project?.enablementId ?? null,
          provenance: JSON.stringify({}),
          status: "running",
          event_id: eventId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await expect(
        checks.refuse({ projectId, runId: run.id, args: { reason: "No." } }),
      ).rejects.toThrow(/Only a run a result's check started refuses it/);
    }
    // Nor does a run of another project, by this event's stamp.
    const elsewhere = await chat();
    const [started] = await runs(projectId);
    await expect(
      checks.refuse({
        projectId: elsewhere.projectId,
        runId: started?.id ?? "",
        args: { reason: "No." },
      }),
    ).rejects.toThrow(ResultRefusalError);
    // A refusal says why.
    await expect(
      checks.refuse({ projectId, runId: started?.id ?? "", args: {} }),
    ).rejects.toThrow();
  });

  it("checks a subsession's result as its own event, naming its parent, and hands the parent only what was recorded", async () => {
    const parent = await chat();
    const bound = await bind(parent.projectId, [
      { workflow: "checkFindings", run: refusesBad },
    ]);
    const stop = dispatching(parent.projectId, bound);
    try {
      const child = await sessions.createSubsession(
        identity,
        parent.projectId,
        parent.sessionId,
        { task: `${submit("bad")} ${submit("good")}` },
      );
      await vi.waitFor(
        async () => {
          const [entry] = await sessions.listSubsessions(
            identity,
            parent.projectId,
            parent.sessionId,
          );
          expect(entry?.status).toBe("completed");
          // The refused one never reaches the parent.
          expect(entry?.results.map((result) => result.value)).toEqual([
            { title: "good" },
          ]);
        },
        { timeout: 15_000, interval: 20 },
      );
      const events = await checked(parent.projectId);
      expect(events.map((event) => event.payload.detail.value)).toEqual([
        { title: "bad" },
        { title: "good" },
      ]);
      for (const event of events) {
        // The event is the submitting session's, and says whose child it is.
        expect(event.payload.sessionId).toBe(child.session.id);
        expect(event.payload.session.parentSessionId).toBe(parent.sessionId);
        expect(event.payload.detail).toMatchObject({
          sessionId: child.session.id,
          parentSessionId: parent.sessionId,
        });
      }
      expect(
        (
          await sessions.results(identity, parent.projectId, parent.sessionId, {
            family: true,
          })
        ).map((result) => result.value),
      ).toEqual([{ title: "good" }]);
      expect(
        (await checkRows(child.session.id)).map((row) => row.status),
      ).toEqual(["refused", "recorded"]);
    } finally {
      await stop();
    }
  });

  it("checks and records a submission once when the same call arrives again, and ends its wait with the call's", async () => {
    const { projectId, sessionId } = await chat();
    const gate: { open?: () => void } = {};
    const opened = new Promise<void>((resolve) => {
      gate.open = resolve;
    });
    const bound = await bind(projectId, [
      {
        workflow: "checkFindings",
        run: async ({ detail }) => {
          if (titleOf(detail.value) === "never") return "running";
          await opened;
          return "completed";
        },
      },
    ]);
    // A turn that keeps working, as one whose agent's call is retried.
    await sessions.command(identity, projectId, sessionId, {
      type: "send",
      commandId: randomUUID(),
      text: "[[hang]]",
    });
    const working = await vi.waitFor(
      async () => {
        const row = await db
          .selectFrom("agent_turns")
          .select(["id", "active_attempt_id"])
          .where("session_id", "=", sessionId)
          .where("status", "=", "running")
          .executeTakeFirstOrThrow();
        if (!row.active_attempt_id) throw new Error("No attempt yet");
        return { turnId: row.id, attemptId: row.active_attempt_id };
      },
      { timeout: 15_000, interval: 20 },
    );
    const call = (title: string, stopWaiting = new AbortController().signal) =>
      checks.check({
        projectId,
        sessionId,
        ...working,
        name: "finding",
        value: { title },
        stopWaiting,
        record: (trx) =>
          recordResult(trx, sessions.log, {
            sessionId,
            ...working,
            name: "finding",
            value: { title },
          }),
      });
    const stop = dispatching(projectId, bound);
    try {
      // The same value twice while its check runs: one check, one result.
      const first = call("same");
      await vi.waitFor(
        async () => expect(await checked(projectId)).toHaveLength(1),
        { timeout: 5_000, interval: 10 },
      );
      const again = call("same");
      await new Promise((resolve) => setTimeout(resolve, 100));
      gate.open?.();
      const outcomes = await Promise.all([first, again]);
      const [one] = await sessions.results(identity, projectId, sessionId);
      expect(outcomes).toEqual<ResultCheckOutcome[]>([
        { status: "recorded", itemId: one?.id ?? "" },
        { status: "recorded", itemId: one?.id ?? "" },
      ]);
      // And once more after it was recorded: the same answer, nothing new.
      expect(await call("same")).toEqual(outcomes[0]);
      expect(await checked(projectId)).toHaveLength(1);
      expect(await runs(projectId)).toHaveLength(1);
      expect(await recorded(projectId, sessionId)).toEqual(["same"]);

      // A recording that fails ends the check without a result: the call
      // fails as it would have, and the check takes no refusal afterwards.
      await expect(
        checks.check({
          projectId,
          sessionId,
          ...working,
          name: "finding",
          value: { title: "broken" },
          stopWaiting: new AbortController().signal,
          record: async () => {
            throw new Error("The log is full");
          },
        }),
      ).rejects.toThrow("The log is full");
      expect((await checkRows(sessionId)).at(-1)).toMatchObject({
        status: "unchecked",
        reason: "Work could not end the check",
        result_item_id: null,
      });
      expect(await recorded(projectId, sessionId)).toEqual(["same"]);

      // The call's own wait ending ends the check: unchecked, run canceled.
      const stopWaiting = new AbortController();
      const waited = call("never", stopWaiting.signal);
      await vi.waitFor(
        async () => expect(await runs(projectId)).toHaveLength(3),
        { timeout: 5_000, interval: 10 },
      );
      stopWaiting.abort();
      expect(await waited).toEqual({
        status: "unchecked",
        reason:
          "Work stopped waiting before checkFindings ended, so it was canceled",
      });
      expect((await runs(projectId))[2]?.status).toBe("canceled");
      expect(await recorded(projectId, sessionId)).toEqual(["same"]);
      // A value refused or left unchecked is checked afresh when sent again.
      const retried = call("never", AbortSignal.abort());
      expect((await retried).status).toBe("unchecked");
      expect(await checked(projectId)).toHaveLength(4);
    } finally {
      await stop();
      await sessions.interrupt(identity, projectId, sessionId);
    }
  });
});
