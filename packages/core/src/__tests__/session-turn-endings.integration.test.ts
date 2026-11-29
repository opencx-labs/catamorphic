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
import { type DB, migrateToLatest } from "@catamorphic/db";
import { FsBackend, ProjectManager } from "@catamorphic/git";
import type { SandboxProvider } from "@catamorphic/sandbox";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Identity } from "../identity.js";
import { AgentSessionsService } from "../services/agent-sessions-service.js";
import type { RegisteredCodingAgent } from "../services/coding-agent-registry.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { ExecutionEnvironmentsService } from "../services/execution-environments-service.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import { testEnvironmentProvider } from "./test-environment.js";

/*
 * Why a turn ended, as a chat's people and other chats read it (ADR 0357).
 * A person's stop names the person. Work stopping is nobody's stop: the
 * turn's record says so through the API, the transcript the session tools
 * read says so, and a subsession cut short that way tells its parent at
 * once, in words that say no person stopped it and what happens next.
 */

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_session_turn_endings";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const identity: Identity = {
  tenantId: "66666666-6666-4666-8666-666666666666",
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

describe("why a turn ended, for the chat's readers (ADR 0357)", () => {
  let tmpDir: string;
  let sessions: AgentSessionsService;
  let projectId: string;

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "turn-endings-"));
    const projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
    );
    const projects = new ProjectsService(db, projectManager);
    // Recovers by continuing, as agents do unless they say otherwise.
    const continuing: RegisteredCodingAgent = {
      id: "continuing",
      harness: { placement: "host", adapter: new EchoAdapter() },
      topology: "native",
    };
    // Stays where a cut-short turn left it.
    const resting: RegisteredCodingAgent = {
      ...continuing,
      id: "resting",
      recovery: "stop",
    };
    const agents = [continuing, resting];
    sessions = new AgentSessionsService(db, {
      hostId: "turn-endings-host",
      projectManager,
      executionEnvironments: new ExecutionEnvironmentsService(
        new ProjectEnvironmentsService(db, projectManager),
        testEnvironmentProvider(unusedSandbox),
      ),
      executionAllocations: new ExecutionAllocationsService(db),
      codingAgents: {
        defaultAgentId: () => "continuing",
        get: (id: string) => agents.find((agent) => agent.id === id),
        list: () => agents,
      },
      nativeAgentCheckout: {
        resolve: async ({ projectId: id }: { projectId: string }) => {
          const checkout = path.join(tmpDir, id);
          await fs.mkdir(checkout, { recursive: true });
          return { path: checkout, owned: false };
        },
        checkpoint: () => Promise.resolve(null),
        head: () => Promise.resolve("c0ffee".padEnd(40, "0")),
      },
    });
    projectId = (await projects.create(identity, { name: "Endings" })).id;
  }, 30_000);

  afterAll(async () => {
    await sessions.stopLocalTurns({ timeoutMs: 2_000 });
    await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function state(sessionId: string): Promise<SessionState> {
    const detail = await sessions.get(identity, projectId, sessionId);
    return sessionStateFromSnapshot(detail.snapshot);
  }

  const turnsOf = async (sessionId: string) =>
    orderedTurns(await state(sessionId));

  /** The chat's turn is working: its harness said so. */
  const working = (sessionId: string) =>
    vi.waitFor(
      async () => {
        const [turn] = await turnsOf(sessionId);
        expect(turn?.status).toBe("running");
        expect(turn?.activity).toBe("Working");
      },
      { timeout: 20_000, interval: 50 },
    );

  const settled = (sessionId: string, status: string) =>
    vi.waitFor(
      async () => {
        const [turn] = await turnsOf(sessionId);
        expect(turn?.status).toBe(status);
      },
      { timeout: 20_000, interval: 50 },
    );

  it("names the person who stopped a turn, on its record and in the transcript", async () => {
    const chat = await sessions.create(identity, projectId, {});
    await sessions.command(identity, projectId, chat.id, {
      type: "send",
      commandId: randomUUID(),
      text: "build the thing [[hang]]",
    });
    await working(chat.id);
    await sessions.command(identity, projectId, chat.id, {
      type: "interrupt",
      commandId: randomUUID(),
    });
    await settled(chat.id, "interrupted");
    const turns = await turnsOf(chat.id);
    // A person's stop: no continuation, and nothing says otherwise.
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      status: "interrupted",
      ending: { cause: "stopped", by: "builder" },
      error: null,
    });
    const attempts = Object.values((await state(chat.id)).attempts);
    expect(attempts).toMatchObject([
      { status: "interrupted", ending: { cause: "stopped", by: "builder" } },
    ]);
    const transcript = await sessions.transcript(identity, projectId, chat.id);
    expect(transcript.at(-1)).toMatchObject({
      role: "system",
      content: "This turn was stopped by builder before it finished.",
      turnId: turns[0]?.id,
    });
    // A workflow that hears the turn was interrupted hears why.
    const heard = await db
      .selectFrom("project_events")
      .select("payload")
      .where("kind", "=", "session.turn-changed")
      .where(sql<string>`payload->'detail'->>'turnId'`, "=", turns[0]?.id ?? "")
      .where(sql<string>`payload->'detail'->>'status'`, "=", "interrupted")
      .executeTakeFirstOrThrow();
    expect(heard.payload).toMatchObject({
      detail: {
        status: "interrupted",
        ending: { cause: "stopped", by: "builder" },
      },
    });
  }, 60_000);

  it("records a parent's agent stopping its subsession as that person's stop, through their agent", async () => {
    const parent = await sessions.create(identity, projectId, {});
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "[[hang]]" },
    );
    await working(child.session.id);
    await sessions.interruptSubsession(
      identity,
      projectId,
      parent.id,
      child.session.id,
    );
    await settled(child.session.id, "interrupted");
    expect((await turnsOf(child.session.id))[0]?.ending).toEqual({
      cause: "stopped",
      by: "builder",
      through: "agent",
      sessionId: parent.id,
    });
    const transcript = await sessions.transcript(
      identity,
      projectId,
      child.session.id,
    );
    expect(transcript.at(-1)?.content).toBe(
      "This turn was stopped by builder (their agent in another chat stopped it) before it finished.",
    );
  }, 60_000);

  // Last: Work stops here, and this service claims no turn again.
  it("tells a parent at once when Work stopping cut its subsession short, and what it does next", async () => {
    // Each parent starts a copy of itself: one agent recovers by
    // continuing, the other stays where a cut-short turn left it.
    const parent = await sessions.create(identity, projectId, {
      agentId: "continuing",
    });
    const continuing = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "review the migration [[hang]]" },
    );
    const restingParent = await sessions.create(identity, projectId, {
      agentId: "resting",
    });
    const resting = await sessions.createSubsession(
      identity,
      projectId,
      restingParent.id,
      { task: "review the schema [[hang]]" },
    );
    await working(continuing.session.id);
    await working(resting.session.id);

    // Work stops while both run. Nobody asked either to stop.
    await sessions.stopLocalTurns({ timeoutMs: 10_000 });

    for (const child of [continuing, resting]) {
      const [turn] = await turnsOf(child.session.id);
      expect(turn).toMatchObject({
        status: "interrupted",
        cancellationRequested: false,
        ending: { cause: "host_stopped" },
        error: {
          message:
            "Work stopped (it quit, restarted or was ended) while this turn was running, so the turn was cut short. Quitting Work does not stop a turn: nobody stopped this one.",
        },
      });
    }
    // One continues by itself; the other waits for a message.
    expect(
      (await turnsOf(continuing.session.id)).map((turn) => turn.status),
    ).toEqual(["interrupted", "queued"]);
    expect(
      (await turnsOf(resting.session.id)).map((turn) => turn.status),
    ).toEqual(["interrupted"]);

    // Each parent heard of its child, in words that say no person stopped it.
    const heardBy = async (parentId: string, childId: string) =>
      (await state(parentId)).items
        .flatMap((item) => (item.kind === "task_notification" ? [item] : []))
        .find((item) => item.task.id === childId);
    const continues = await heardBy(parent.id, continuing.session.id);
    expect(continues).toMatchObject({
      summary: expect.stringMatching(/was cut short and continues by itself$/),
      task: { type: "subsession", status: "update" },
    });
    expect(continues?.detail).toContain("No person stopped it");
    expect(continues?.detail).toContain(
      "It continues by itself where it left off and reports its result when it finishes",
    );
    const waits = await heardBy(restingParent.id, resting.session.id);
    expect(waits).toMatchObject({
      summary: expect.stringMatching(/was cut short and waits for a message$/),
      task: { type: "subsession", status: "stopped" },
    });
    expect(waits?.detail).toContain("No person stopped it");
    expect(waits?.detail).toContain("it waits for a message");
    // Both still report to their parent when they finish: neither was
    // stopped.
    for (const parentId of [parent.id, restingParent.id])
      expect(
        (await sessions.listSubsessions(identity, projectId, parentId)).map(
          (child) => child.status,
        ),
      ).toEqual(["running"]);

    // Whoever reads their chats through the session tools reads the same.
    const transcript = await sessions.transcript(
      identity,
      projectId,
      resting.session.id,
    );
    expect(transcript.at(-1)).toMatchObject({
      role: "system",
      content:
        "Work stopped (it quit, restarted or was ended) while this turn was running, so the turn was cut short. Quitting Work does not stop a turn: nobody stopped this one. It did not continue by itself: it waits for a message.",
    });
    const continued = await sessions.transcript(
      identity,
      projectId,
      continuing.session.id,
    );
    expect(continued.map((line) => line.content)).toContain(
      "Work stopped (it quit, restarted or was ended) while this turn was running, so the turn was cut short. Quitting Work does not stop a turn: nobody stopped this one. It continued by itself.",
    );
  }, 60_000);
});
