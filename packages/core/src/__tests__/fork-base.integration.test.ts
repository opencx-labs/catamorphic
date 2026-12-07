import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EchoAdapter } from "@catamorphic/agent-runner";
import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { FsBackend, FsRemoteBackend, ProjectManager } from "@catamorphic/git";
import type { SandboxProvider } from "@catamorphic/sandbox";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../identity.js";
import {
  AgentSessionClosedError,
  AgentSessionsService,
} from "../services/agent-sessions-service.js";
import type { RegisteredCodingAgent } from "../services/coding-agent-registry.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { ExecutionEnvironmentsService } from "../services/execution-environments-service.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import { testEnvironmentProvider } from "./test-environment.js";

/*
 * A closed chat's own commits are kept a week (ADR 0376). A fork copies
 * its source's base, so a closed chat is never forked, whether or not
 * its base is still kept: the refusal names the chat as closed.
 */

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_fork_base";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const identity: Identity = {
  tenantId: "22222222-2222-4222-8222-222222222222",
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

describe("forking a closed chat", () => {
  let tmpDir: string;
  let sessions: AgentSessionsService;
  let projects: ProjectsService;
  let projectManager: ProjectManager;

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "fork-base-"));
    projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
      new FsRemoteBackend(path.join(tmpDir, "remotes")),
    );
    projects = new ProjectsService(db, projectManager);
    const agent: RegisteredCodingAgent = {
      id: "worker",
      harness: { placement: "host", adapter: new EchoAdapter() },
      topology: "native",
    };
    sessions = new AgentSessionsService(db, {
      hostId: "fork-base-test-host",
      projectManager,
      executionEnvironments: new ExecutionEnvironmentsService(
        new ProjectEnvironmentsService(db, projectManager),
        testEnvironmentProvider(unusedSandbox),
      ),
      executionAllocations: new ExecutionAllocationsService(db),
      codingAgents: {
        defaultAgentId: () => "worker",
        get: (id: string) => (id === agent.id ? agent : undefined),
        list: () => [agent],
      },
    });
  }, 30_000);

  afterAll(async () => {
    await sessions.stopLocalTurns({ timeoutMs: 2_000 });
    await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** A chat standing on `base`, closed. */
  async function closedChat(projectId: string, base: string) {
    const session = await sessions.create(identity, projectId);
    await db
      .updateTable("agent_sessions")
      .set({ status: "closed", base_commit_sha: base })
      .where("id", "=", session.id)
      .execute();
    return session;
  }

  it("refuses one whose base the origin no longer holds", async () => {
    const project = await projects.create(identity, { name: "Gone" });
    const source = await closedChat(project.id, "a".repeat(40));

    await expect(
      sessions.fork(identity, project.id, source.id),
    ).rejects.toBeInstanceOf(AgentSessionClosedError);
  });

  it("refuses one whose base is still kept the same way", async () => {
    const project = await projects.create(identity, { name: "Kept" });
    const main = await projectManager.mainCommit({
      tenantId: identity.tenantId,
      projectId: project.id,
    });
    const source = await closedChat(project.id, main);

    await expect(
      sessions.fork(identity, project.id, source.id),
    ).rejects.toThrow(`Agent session '${source.id}' is closed`);
  });
});
