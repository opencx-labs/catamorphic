import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  orderedTurns,
  pendingRequests,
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
import {
  committedAgentEntry,
  parseCommittedAgentSource,
} from "../services/agent-definitions-service.js";
import { AgentSessionsService } from "../services/agent-sessions-service.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { ExecutionEnvironmentsService } from "../services/execution-environments-service.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import { testEnvironmentProvider } from "./test-environment.js";

/*
 * An attempt runs with the agent definition it started with (ADR 0367).
 * Whoever holds its turn answers its tool calls from what the attempt
 * keeps, never from the project's stored files: a server that just booted
 * with nothing of the project on its disk answers them at once, and a
 * change to the definition takes effect at the next attempt.
 */

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_attempt_agent";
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
const DEFINITION = JSON.stringify({
  version: 1,
  name: "Helper",
  kind: "builtin",
  sandboxing: "propose",
});
const author = { name: "builder", email: "builder@example.com" };

describe("an attempt keeps the agent definition it started with (ADR 0367)", () => {
  let tmpDir: string;
  let sessions: AgentSessionsService;
  let projectManager: ProjectManager;
  let projectId: string;

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "attempt-agent-"));
    projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
    );
    const projects = new ProjectsService(db, projectManager);
    projectId = (await projects.create(identity, { name: "Kept" })).id;
    const repo = await projectManager.open(identity.tenantId, projectId);
    try {
      await repo.writeFile(".work/agents/helper.json", DEFINITION);
      await repo.commit("Add the helper", author);
    } finally {
      await repo.dispose();
    }
    sessions = new AgentSessionsService(db, {
      hostId: "attempt-agent-host",
      projectManager,
      executionEnvironments: new ExecutionEnvironmentsService(
        new ProjectEnvironmentsService(db, projectManager),
        testEnvironmentProvider(unusedSandbox),
      ),
      executionAllocations: new ExecutionAllocationsService(db),
      codingAgents: {
        defaultAgentId: () => undefined,
        get: () => undefined,
        list: () => [],
        projectAgent: ({ id }) => ({
          id,
          harness: { placement: "host", adapter: new EchoAdapter() },
          topology: "native",
        }),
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

  /** The question the agent waits on now, once it asked `question`. */
  const asked = (sessionId: string, question: string) =>
    vi.waitFor(
      async () => {
        const request = pendingRequests(await state(sessionId)).find(
          (candidate) =>
            candidate.questions?.some((entry) => entry.question === question),
        );
        if (!request) throw new Error(`The agent has not asked '${question}'`);
        return request;
      },
      { timeout: 20_000, interval: 50 },
    );

  const answer = (sessionId: string, requestId: string) =>
    sessions.command(identity, projectId, sessionId, {
      type: "respond",
      commandId: randomUUID(),
      requestId,
      response: { kind: "question", answers: ["Yes"] },
    });

  it("answers a tool call while the project's files cannot be read, from what the attempt keeps", async () => {
    const agentId = `project:${projectId}:helper`;
    const session = await sessions.create(identity, projectId, { agentId });
    // The agent stops at a question, calls a tool, and stops again.
    await sessions.command(identity, projectId, session.id, {
      type: "send",
      commandId: randomUUID(),
      text: "[[ask First]] [[tool close_questions {}]] [[ask Second]] Done.",
    });
    const first = await asked(session.id, "First");
    const attempt = await db
      .selectFrom("agent_turn_attempts")
      .select("agent_source")
      .where("session_id", "=", session.id)
      .executeTakeFirstOrThrow();
    expect(attempt.agent_source).toEqual({
      agentId,
      slug: "helper",
      definition: DEFINITION,
    });
    // The project's stored files are gone from this server (a boot with an
    // empty disk), and its definition changes meanwhile.
    const repo = await projectManager.open(identity.tenantId, projectId);
    try {
      await repo.writeFile(".work/agents/helper.json", "not a definition");
      await repo.commit("Break the helper", author);
    } finally {
      await repo.dispose();
    }
    const unreadable = [
      vi
        .spyOn(projectManager, "open")
        .mockRejectedValue(new Error("Object not found")),
      vi
        .spyOn(projectManager, "openPublished")
        .mockRejectedValue(new Error("Object not found")),
    ];
    try {
      // What a connection or capability call asks before it acts (it
      // would answer "contained", and refuse writes, were the definition
      // read from the project now).
      expect(
        await sessions.agentSandboxing({ projectId, sessionId: session.id }),
      ).toBe("propose");
      await answer(session.id, first.id);
      // It reached its second question: the call between them was answered.
      const second = await asked(session.id, "Second");
      const call = (await state(session.id)).items.find(
        (item) => item.kind === "tool_call",
      );
      expect(call).toMatchObject({
        kind: "tool_call",
        tool: "close_questions",
        status: "completed",
        error: null,
      });
      expect(JSON.stringify(call)).toContain("No open questions matched.");
      for (const spy of unreadable) spy.mockRestore();
      await answer(session.id, second.id);
    } finally {
      for (const spy of unreadable) spy.mockRestore();
    }
    await vi.waitFor(
      async () =>
        expect(
          orderedTurns(await state(session.id)).map((turn) => turn.status),
        ).toEqual(["completed"]),
      { timeout: 20_000, interval: 50 },
    );
    // The changed definition is the next attempt's: it cannot start.
    await sessions.command(identity, projectId, session.id, {
      type: "send",
      commandId: randomUUID(),
      text: "Again.",
    });
    await vi.waitFor(
      async () =>
        expect(
          orderedTurns(await state(session.id)).map((turn) => turn.status),
        ).toEqual(["completed", "failed"]),
      { timeout: 20_000, interval: 50 },
    );
  }, 60_000);

  it("reads back what an attempt kept, and nothing that is not it", () => {
    const kept = {
      agentId: "project:p:helper",
      slug: "helper",
      definition: DEFINITION,
      promptFile: "Be brief.",
    };
    expect(parseCommittedAgentSource(JSON.parse(JSON.stringify(kept)))).toEqual(
      kept,
    );
    expect(committedAgentEntry({ source: kept })).toMatchObject({
      slug: "helper",
      definition: { name: "Helper" },
      promptFile: "Be brief.",
    });
    // No committed file: the host's own agent of that name, if it has one.
    expect(
      committedAgentEntry({
        source: { slug: "assistant", definition: null },
      }),
    ).toBeUndefined();
    for (const other of [
      null,
      "helper",
      [],
      { slug: "helper" },
      { ...kept, definition: 1 },
    ])
      expect(parseCommittedAgentSource(other)).toBeUndefined();
  });
});
