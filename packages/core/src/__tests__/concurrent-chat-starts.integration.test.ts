import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import {
  FsBackend,
  InMemoryObjectStore,
  nativeGit,
  ObjectRemoteBackend,
  ProjectManager,
} from "@catamorphic/git";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Identity } from "../identity.js";
import { AgentSessionsService } from "../services/agent-sessions-service.js";
import type { RegisteredCodingAgent } from "../services/coding-agent-registry.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { ExecutionEnvironmentsService } from "../services/execution-environments-service.js";
import { baseHistoryOf } from "../services/followed-repository.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import {
  closedSessions,
  SessionWorkspaces,
} from "../services/session-workspaces.js";
import { RecordingAdapter } from "./recording-adapter.js";
import { testEnvironmentProvider } from "./test-environment.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (
    await execFileAsync("git", [
      "-C",
      cwd,
      "-c",
      "user.name=Upstream",
      "-c",
      "user.email=upstream@example.test",
      ...args,
    ])
  ).stdout.trim();

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_concurrent_chat_starts";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const identity: Identity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  externalUserId: "reviews",
};

/** The pull requests a review workflow starts a chat on at once. */
const PULLS = [4701, 4716, 4761, 4766, 4796];

/**
 * A chat's start that has fetched its base and is about to stand on it
 * waits here until `proceed` is called: as one does while later starts of
 * the same project fetch theirs, when fetches are slow.
 */
class HeldProjectManager extends ProjectManager {
  private gate: Promise<void> | null = null;
  private resume: () => void = () => {};
  private arrived = 0;

  /** Hold every start at its base from now on. */
  hold(): void {
    this.gate = new Promise((resolve) => {
      this.resume = resolve;
    });
  }

  /** How many starts reached their base while held. */
  waiting(): number {
    return this.arrived;
  }

  proceed(): void {
    this.gate = null;
    this.resume();
  }

  override async setSessionBase(
    args: Parameters<ProjectManager["setSessionBase"]>[0],
  ): Promise<void> {
    const gate = this.gate;
    if (gate) {
      this.arrived += 1;
      await gate;
    }
    return super.setSessionBase(args);
  }
}

/**
 * A workflow that reviews pull requests starts one chat per pull request
 * within seconds, each on its head (`refs/pull/<n>/head`), in a project
 * that follows a repository, with its origin in an object store. Each
 * start fetches its head into the project mirror, pinned for its chat,
 * and stands on that pin after it; its chat is recorded only then. Starts
 * whose fetches finished while earlier ones had yet to stand on their
 * base each get their own base: none loses its pin to a later start.
 */
describe("chats started at once on different refs", () => {
  let tmpDir: string;
  let remote: string;
  let projectId: string;
  let projectManager: HeldProjectManager;
  let sessions: AgentSessionsService;
  /** Each pull request's head and the tree it has. */
  const heads = new Map<number, { commit: string; tree: string }>();

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "concurrent-starts-"));
    // The code host: main, and a pull request's head on it for each.
    const seed = path.join(tmpDir, "seed");
    await fs.mkdir(seed);
    await git(seed, ["init", "-q", "-b", "main"]);
    await fs.writeFile(path.join(seed, "README.md"), "main\n");
    await git(seed, ["add", "-A"]);
    await git(seed, ["commit", "-q", "-m", "Main"]);
    remote = path.join(tmpDir, "host.git");
    await execFileAsync("git", ["clone", "-q", "--bare", seed, remote]);
    for (const pull of PULLS) {
      await git(seed, ["checkout", "-q", "-b", `pull-${pull}`, "main"]);
      await fs.writeFile(path.join(seed, `pull-${pull}.md`), `${pull}\n`);
      await git(seed, ["add", "-A"]);
      await git(seed, ["commit", "-q", "-m", `Pull request ${pull}`]);
      await git(seed, ["push", "-q", remote, `HEAD:refs/pull/${pull}/head`]);
      heads.set(pull, {
        commit: await git(seed, ["rev-parse", "HEAD"]),
        tree: await git(seed, ["rev-parse", "HEAD^{tree}"]),
      });
    }

    projectManager = new HeldProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
      new ObjectRemoteBackend({
        store: new InMemoryObjectStore(),
        cachePath: path.join(tmpDir, "origin-cache"),
      }),
    );
    const projects = new ProjectsService(db, projectManager, [], {
      seedFiles: {},
    });
    projectId = (await projects.create(identity, { name: "Reviews" })).id;
    await db
      .updateTable("projects")
      .set({
        remote_url: `file://${remote}`,
        remote_ownership: "attached",
        default_branch: "main",
      })
      .where("id", "=", projectId)
      .execute();

    const agent: RegisteredCodingAgent = {
      id: "reviewer",
      harness: { placement: "host", adapter: new RecordingAdapter() },
      topology: "controller",
    };
    sessions = new AgentSessionsService(db, {
      hostId: "concurrent-starts-host",
      projectManager,
      executionEnvironments: new ExecutionEnvironmentsService(
        new ProjectEnvironmentsService(db, projectManager),
        testEnvironmentProvider(),
      ),
      executionAllocations: new ExecutionAllocationsService(db),
      codingAgents: {
        defaultAgentId: () => agent.id,
        get: (id) => (id === agent.id ? agent : undefined),
        list: () => [agent],
      },
      // Wired as the server wires it.
      workspaces: new SessionWorkspaces({
        projectManager,
        origin: async () => ({ url: `file://${remote}`, branch: "main" }),
        history: (input) => baseHistoryOf({ db, projectManager, ...input }),
        closedSessions: (input) => closedSessions({ db, ...input }),
      }),
    });
  }, 60_000);

  afterAll(async () => {
    await sessions?.stopLocalTurns();
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("each stand on their own ref's commit", async () => {
    // Each start begins once the one before it fetched its base, and every
    // one stands on its base only after the last has fetched.
    projectManager.hold();
    const starts: Promise<{ sessionId: string }>[] = [];
    for (const [index, pull] of PULLS.entries()) {
      starts.push(
        sessions.chatForKey(identity, projectId, {
          key: `pr-${pull}`,
          workspace: { ref: `refs/pull/${pull}/head` },
        }),
      );
      await vi.waitFor(() => expect(projectManager.waiting()).toBe(index + 1), {
        timeout: 20_000,
      });
    }
    projectManager.proceed();
    const started = await Promise.allSettled(starts);
    expect(
      started.flatMap((result) =>
        result.status === "rejected" ? [String(result.reason)] : [],
      ),
    ).toEqual([]);

    for (const [index, pull] of PULLS.entries()) {
      const result = started[index];
      if (result?.status !== "fulfilled") throw new Error("Not started");
      const head = heads.get(pull);
      const row = await db
        .selectFrom("agent_sessions")
        .select(["workspace", "chat_key"])
        .where("id", "=", result.value.sessionId)
        .executeTakeFirstOrThrow();
      expect(row.chat_key).toBe(`pr-${pull}`);
      expect(row.workspace).toMatchObject({
        ref: `refs/pull/${pull}/head`,
        commit: head?.commit,
      });
      // The chat's own ref holds that pull request's files.
      const repository = await projectManager.openSessionRepository({
        tenantId: identity.tenantId,
        projectId,
        sessionId: result.value.sessionId,
      });
      try {
        expect(repository.checkpoint).not.toBeNull();
        expect(
          (
            await nativeGit(repository.repoPath, [
              "rev-parse",
              `${repository.checkpoint}^{tree}`,
            ])
          ).trim(),
        ).toBe(head?.tree);
      } finally {
        await repository.dispose();
      }
    }
  });
});
