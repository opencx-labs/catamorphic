import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createDatabase, type DB, migrateToLatest } from "@catamorphic/db";
import {
  FsBackend,
  InMemoryObjectStore,
  nativeGit,
  ObjectRemoteBackend,
  ProjectManager,
} from "@catamorphic/git";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CatamorphicCore } from "../core.js";
import type { Identity } from "../identity.js";
import type { AgentSessionsService } from "../services/agent-sessions-service.js";
import { basePin, originPins } from "../services/session-workspaces.js";
import { RecordingAdapter } from "./recording-adapter.js";
import { testEnvironmentProvider } from "./test-environment.js";

/** Every origin a test opened: closed, their refills stopped, before its folder goes (ADR 0383). */
const opened: ObjectRemoteBackend[] = [];
function newOrigin(
  opts: ConstructorParameters<typeof ObjectRemoteBackend>[0],
): ObjectRemoteBackend {
  const origin = new ObjectRemoteBackend(opts);
  opened.push(origin);
  return origin;
}
async function closeOrigins(): Promise<void> {
  await Promise.all(opened.splice(0).map((origin) => origin.close()));
}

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

// Postgres when the run has one, else PGlite in this process.
const connectionString = process.env.DATABASE_URL ?? "";
const schema = `catamorphic_starts_${crypto.randomUUID().replaceAll("-", "")}`;
const identity: Identity = {
  tenantId: crypto.randomUUID(),
  externalUserId: "reviews",
};

/** The pull requests a review workflow starts a chat on at once. */
const PULLS = [4701, 4716, 4761, 4766, 4796];

/**
 * A chat's start that has fetched its base and is about to stand on it
 * waits here while held: as one does while later starts of the same
 * project fetch theirs, when fetches are slow.
 */
class HeldProjectManager extends ProjectManager {
  private gate: Promise<void> | null = null;
  private resume: () => void = () => {};
  private arrived = 0;

  /** Hold every start at its base from now on. */
  hold(): void {
    this.arrived = 0;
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
 * before the chat is recorded, and the fetch first forgets the pins of
 * chats that are gone (ADR 0376). Wired as the server wires it.
 */
describe("chats started at once on different refs", () => {
  let tmpDir: string;
  let remote: string;
  let db: Kysely<DB>;
  let core: CatamorphicCore;
  let origins: ObjectRemoteBackend;
  let projectManager: HeldProjectManager;
  /** Each pull request's head and the tree it has. */
  const heads = new Map<number, { commit: string; tree: string }>();

  const sessions = (): AgentSessionsService => {
    if (!core.agentSessions) throw new Error("sessions not configured");
    return core.agentSessions;
  };

  /** A project that follows the code host's repository. */
  const project = async (name: string): Promise<string> => {
    const id = (await core.projects.create(identity, { name })).id;
    await db
      .updateTable("projects")
      .set({
        remote_url: `file://${remote}`,
        remote_ownership: "attached",
        default_branch: "main",
      })
      .where("id", "=", id)
      .execute();
    return id;
  };

  /** The sessions the project's mirror pins a base for. */
  const pinnedBases = async (projectId: string): Promise<string[]> => {
    const mirror = projectManager.mirrorPath({
      tenantId: identity.tenantId,
      projectId,
    });
    if (!mirror) throw new Error("No mirror");
    return (
      await nativeGit(mirror, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/work/base/",
      ])
    )
      .split("\n")
      .filter(Boolean)
      .map((ref) => ref.slice("refs/work/base/".length))
      .sort();
  };

  /** Refs under `prefix` in the project's origin. */
  const originRefs = (projectId: string, prefix: string) =>
    origins.withOrigin(identity.tenantId, projectId, async (origin) =>
      (await origin.listRefs(prefix)).map((entry) => entry.ref).sort(),
    );

  beforeAll(async () => {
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

    db = connectionString
      ? createDatabase({ connectionString, schema, poolSize: 4 })
      : new Kysely<DB>({
          dialect: new PGliteDialect({
            pglite: new PGlite({ extensions: { pgcrypto } }),
          }),
          plugins: [new WithSchemaPlugin(schema)],
        });
    await migrateToLatest({ db, schema });
    origins = newOrigin({
      store: new InMemoryObjectStore(),
      cachePath: path.join(tmpDir, "origin-cache"),
    });
    projectManager = new HeldProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
      origins,
    );
    const agent = {
      id: "reviewer",
      harness: { placement: "host" as const, adapter: new RecordingAdapter() },
      topology: "controller" as const,
    };
    core = new CatamorphicCore({
      hostId: "concurrent-starts-host",
      db,
      projectManager,
      environmentProvider: testEnvironmentProvider(),
      codingAgent: {
        defaultAgentId: () => agent.id,
        get: (id) => (id === agent.id ? agent : undefined),
        list: () => [agent],
      },
    });
  }, 120_000);

  afterAll(async () => {
    await closeOrigins();
    await core?.agentSessions?.stopLocalTurns();
    await sql.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).execute(db);
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("each stand on their own ref's commit", async () => {
    const projectId = await project("Reviews");
    // Each start begins once the one before it fetched its base, and every
    // one stands on its base only after the last has fetched.
    projectManager.hold();
    const starts: Promise<{ sessionId: string }>[] = [];
    for (const [index, pull] of PULLS.entries()) {
      starts.push(
        sessions().chatForKey(identity, projectId, {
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

  it("gives back what a start that was not recorded pinned and published", async () => {
    const projectId = await project("One review per pull request");
    // Two deliveries for the same pull request start at once: each pins
    // and publishes a base for a chat of its own, and one is recorded.
    projectManager.hold();
    const starts = [0, 1].map(() =>
      sessions().chatForKey(identity, projectId, {
        key: "pr-4766",
        workspace: { ref: "refs/pull/4766/head" },
      }),
    );
    await vi.waitFor(() => expect(projectManager.waiting()).toBe(2), {
      timeout: 20_000,
    });
    projectManager.proceed();
    const [first, second] = await Promise.all(starts);
    expect(second?.sessionId).toBe(first?.sessionId);
    const kept = first?.sessionId ?? "";

    expect(await pinnedBases(projectId)).toEqual([kept]);
    const pins = await originRefs(projectId, "refs/work/pins/");
    expect(pins.length).toBeGreaterThan(0);
    expect(pins.filter((ref) => !ref.startsWith(originPins(kept)))).toEqual([]);
    expect(await originRefs(projectId, "refs/heads/sessions/")).toEqual([
      `refs/heads/sessions/${kept}`,
    ]);
  });

  it("forgets, at the next fetch, a pin no start here holds for a chat with no record", async () => {
    const projectId = await project("After a restart");
    // A start that stopped with the process left its base pinned.
    const stopped = crypto.randomUUID();
    await core.sessionWorkspaces.fetch({
      identity,
      projectId,
      sessionId: stopped,
      ref: "refs/pull/4701/head",
      pin: basePin(stopped),
    });
    expect(await pinnedBases(projectId)).toEqual([stopped]);

    const { sessionId } = await sessions().chatForKey(identity, projectId, {
      key: "pr-4716",
      workspace: { ref: "refs/pull/4716/head" },
    });

    expect(await pinnedBases(projectId)).toEqual([sessionId]);
  });
});
