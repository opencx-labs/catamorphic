import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Identity } from "@catamorphic/core";
import { CheckpointMovedError } from "@catamorphic/server-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { executionSettingsFromEnv } from "../execution-config.js";
import {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "../server.js";
import { gitHttpServer, replyOf, testServerOptions } from "../test-support.js";
import { startWorkWorker } from "./worker-runtime.js";

const execute = promisify(execFile);
const git = async (cwd: string, args: readonly string[]) =>
  (await execute("git", ["-C", cwd, ...args])).stdout.trim();

/**
 * The control plane keeps no working tree (ADR 0374): a chat whose agent
 * works on a worker is a ref on the server through its whole life, and a
 * restart of the control plane rebuilds nothing for it. The upstream holds
 * a file far larger than everything else, so a working tree of the chat on
 * the control plane would show in its disk at once.
 */
const UPSTREAM_USER = "robot";
const UPSTREAM_SECRET = `upstream-secret-${randomUUID()}`;
/** The size of the upstream file no chat changes. */
const LARGE_BYTES = 4 * 1024 * 1024;
/** What the control plane's own Git storage may grow by per chat. */
const PER_CHAT_BYTES = 512 * 1024;
const identity: Identity = {
  tenantId: SERVER_TENANT_ID,
  externalUserId: "work-setup-agent",
};
const author = ["-c", "user.name=Upstream", "-c", "user.email=up@example.test"];
const agent = "git -c user.name=Agent -c user.email=agent@example.test";

let root: string;
let server: WorkServer;
let port: number;
let operatorSecret: string;
let projectId: string;
let upstream: http.Server;
let upstreamBase: string;
let repository: string;
let work: string;
const workers: Array<Awaited<ReturnType<typeof startWorkWorker>>> = [];

const controlPlane = () => path.join(root, "control-plane");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const found = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(found));
    });
  });
}

async function waitFor(
  check: () => Promise<boolean>,
  what: string,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Commit files upstream on the pull request's branch and push its head. */
async function pushPullRequest(files: Record<string, string>, message: string) {
  for (const [name, content] of Object.entries(files))
    fs.writeFileSync(path.join(work, name), content);
  await git(work, ["add", "-A"]);
  await git(work, [...author, "commit", "-q", "-m", message]);
  await git(work, ["push", "-q", repository, "HEAD:refs/pull/43/head"]);
  return git(work, ["rev-parse", "HEAD"]);
}

/**
 * Every folder under the control plane's data folder that is a working
 * tree: one holding a `.git`, beside files, other than a person's own
 * project folder. And every per-chat folder by name.
 */
function workingTrees(): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(directory, entry.name);
      if (entry.name.startsWith("session-") || entry.name === "dev")
        found.push(full);
      if (entry.name === ".git") {
        // A checkout: anything beside its .git is a file of a working tree.
        // The project's own folder holds its first commit's files and is
        // the project's, not a chat's.
        const beside = fs
          .readdirSync(directory)
          .filter((name) => name !== ".git");
        if (
          beside.length > 0 &&
          directory !==
            path.join(controlPlane(), "projects", SERVER_TENANT_ID, projectId)
        )
          found.push(directory);
        continue;
      }
      walk(full);
    }
  };
  walk(path.join(controlPlane(), "projects"));
  return found;
}

/** Bytes of every file under a folder. */
function bytesUnder(directory: string): number {
  let total = 0;
  const walk = (folder: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    }
  };
  walk(directory);
  return total;
}

/**
 * Bytes the control plane keeps for its projects beyond their origins
 * (`remotes/`, which hold each chat's own objects and the bases it stood
 * on) and the project mirror (a cache of the upstream): where a working
 * tree of a chat, or a copy of its objects, would be.
 */
function storageBytes(): number {
  const projects = path.join(controlPlane(), "projects");
  return bytesUnder(projects) - bytesUnder(path.join(projects, ".mirrors"));
}

/**
 * Bare repositories and files made for one operation and not removed (ADR
 * 0374): in the control plane's own temporary folder on its data disk,
 * and in this process's temporary folder.
 */
function leftScratch(before: ReadonlySet<string>): string[] {
  const own = path.join(controlPlane(), "tmp");
  const listed = (folder: string) => {
    try {
      return fs.readdirSync(folder).map((name) => path.join(folder, name));
    } catch {
      return [];
    }
  };
  return [...listed(os.tmpdir()), ...listed(own)].filter(
    (entry) =>
      /^work-(session|origin|bare|checkout|seed|save|published|probe|follow|transfer)-/.test(
        path.basename(entry),
      ) && !before.has(entry),
  );
}

/** What is in the temporary folders now. */
function scratchNow(): Set<string> {
  return new Set(leftScratch(new Set()));
}

async function startServer(): Promise<void> {
  server = await createWorkServer(
    testServerOptions({
      dataDir: controlPlane(),
      publicBases: [`http://127.0.0.1:${port}`],
      env: {
        WORK_FAKE_AGENT: "1",
        WORK_CONTROL_PLANE_WORKLOADS: "workflow",
        WORK_GATEWAY_CONFIG: path.join(root, "gateway.json"),
        PATH: process.env.PATH,
      },
    }),
  );
  await server.app.listen({ port, host: "127.0.0.1" });
}

async function workerConnected(): Promise<boolean> {
  const machines = (
    await server.operatorApp.inject({
      method: "GET",
      url: "/_work/operator/machines",
      headers: { authorization: `Bearer ${operatorSecret}` },
    })
  ).json();
  return machines.machines.some(
    (machine: { id: string; available: boolean }) =>
      machine.id === "worker.reviewer" && machine.available,
  );
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "work-no-working-trees-"));
  // Every temporary folder this process makes is its own to count: other
  // suites on this machine make theirs elsewhere.
  fs.mkdirSync(path.join(root, "tmp"));
  process.env.TMPDIR = path.join(root, "tmp");
  const projects = path.join(root, "upstream");
  repository = path.join(projects, "repo.git");
  fs.mkdirSync(repository, { recursive: true });
  await git(repository, ["init", "--bare", "-q", "-b", "main"]);
  work = path.join(root, "upstream-work");
  fs.mkdirSync(work);
  await git(work, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(work, "large.bin"), randomBytes(LARGE_BYTES));
  fs.writeFileSync(path.join(work, "readme.md"), "hello\n");
  await git(work, ["add", "-A"]);
  await git(work, [...author, "commit", "-q", "-m", "Initial"]);
  await git(work, ["push", "-q", repository, "main"]);
  await git(work, ["checkout", "-q", "-b", "feature"]);
  await pushPullRequest({ "app.ts": "export const one = 1;\n" }, "Add app");
  upstream = gitHttpServer({
    projectRoot: projects,
    user: UPSTREAM_USER,
    secret: UPSTREAM_SECRET,
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve),
  );
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("No upstream address");
  upstreamBase = `http://127.0.0.1:${address.port}/`;
  fs.writeFileSync(
    path.join(root, "gateway.json"),
    JSON.stringify({
      connections: [
        {
          type: "git",
          kind: "upstream-git",
          displayName: "Upstream Git",
          baseUrl: upstreamBase,
        },
      ],
    }),
  );
  port = await freePort();
  await startServer();
  operatorSecret = fs
    .readFileSync(path.join(controlPlane(), "operator-secret"), "utf8")
    .trim();
  const core = server.catamorphic.core;
  projectId = (await core.projects.create(identity, { name: "Reviews" })).id;
  await core.deployment.deploy(
    SERVER_TENANT_ID,
    projectId,
    identity.externalUserId,
    {
      message: "Chats run on the review pool with Git",
      files: {
        ".work/project.json": JSON.stringify({
          environments: {
            automation: { pool: { plane: "control" }, workloads: ["workflow"] },
            review: {
              pool: { pool: "review" },
              workloads: ["agent"],
              connections: {
                code: {
                  provider: "upstream-git",
                  principal: "service",
                  service: "upstream",
                  git: { push: ["work/*"] },
                },
              },
            },
          },
          defaultEnvironment: "review",
        }),
        ".work/agents/reviewer.json": JSON.stringify({
          version: 1,
          name: "Reviewer",
          kind: "builtin",
          environment: { allowed: ["review"], preferred: ["review"] },
          connections: ["code"],
        }),
      },
    },
  );
  await core.db
    .updateTable("projects")
    .set({
      remote_url: `${upstreamBase}repo.git`,
      remote_branch: "main",
      default_branch: "main",
      remote_ownership: "attached",
    })
    .where("id", "=", projectId)
    .execute();
  const connections = core.connections;
  if (!connections) throw new Error("Connections are unavailable");
  const created = await connections.createService({
    identity,
    name: "upstream",
    providerKind: "upstream-git",
    principalKind: "project_service",
    projectId,
  });
  const started = await connections.beginServiceAuthorization({
    identity,
    connectionId: created.id,
    redirectUri: `http://127.0.0.1:${port}/api/connection-authorizations/callback`,
  });
  await connections.completeAuthorization({
    identity,
    state: started.authorizationId,
    callback: { username: UPSTREAM_USER, password: UPSTREAM_SECRET },
  });
  const enrollment = await server.operatorApp.inject({
    method: "POST",
    url: "/_work/operator/workers",
    headers: {
      authorization: `Bearer ${operatorSecret}`,
      "content-type": "application/json",
    },
    payload: JSON.stringify({
      name: "reviewer",
      labels: { pool: "review" },
      trusted: true,
    }),
  });
  expect(enrollment.statusCode).toBe(201);
  workers.push(
    await startWorkWorker({
      controlPlaneUrl: `http://127.0.0.1:${port}`,
      dataDir: path.join(root, "reviewer"),
      enrollmentCode: enrollment.json().code,
      execution: executionSettingsFromEnv({
        WORK_SANDBOX: "local-process",
        PATH: process.env.PATH,
        WORK_MAX_WORKSPACES: "8",
      }),
    }),
  );
  await waitFor(workerConnected, "the review worker to connect");
}, 180_000);

afterAll(async () => {
  await Promise.all(workers.map((running) => running.stop()));
  await server?.shutdown();
  upstream?.closeAllConnections();
  await new Promise((resolve) => upstream?.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
}, 120_000);

describe("a chat on a worker is a ref on the control plane (ADR 0374)", () => {
  let sessionId = "";
  const sessions = () => {
    const found = server.catamorphic.core.agentSessions;
    if (!found) throw new Error("Agent sessions are unavailable");
    return found;
  };
  const say = async (id: string, message: string) =>
    replyOf(await sessions().sendMessage(identity, projectId, id, message))
      .content;
  const settled = (id: string) =>
    waitFor(
      async () =>
        (
          await server.catamorphic.core.db
            .selectFrom("agent_turns")
            .select("status")
            .where("session_id", "=", id)
            .execute()
        ).every(
          (turn) => !["queued", "running", "waiting"].includes(turn.status),
        ),
      "the chat's turns to settle",
    );
  const sessionRef = (id: string) =>
    server.catamorphic.core.projectManager.sessionCheckpoint({
      tenantId: SERVER_TENANT_ID,
      projectId,
      sessionId: id,
    });
  const checkpointFile = async (id: string, file: string) => {
    const repo =
      await server.catamorphic.core.projectManager.openSessionRepository({
        tenantId: SERVER_TENANT_ID,
        projectId,
        sessionId: id,
      });
    try {
      const bytes = await repo.readFile(file);
      return bytes ? new TextDecoder().decode(bytes) : null;
    } finally {
      await repo.dispose();
    }
  };
  /**
   * Nothing of a chat but its ref, after every step: no working tree, and
   * every bare repository an operation made removed once the operations
   * in flight (a follow-up turn a subsession's notice started) end.
   */
  const noWorkingTree = async (
    scratch: ReadonlySet<string>,
    grownFrom: number,
  ) => {
    expect(workingTrees()).toEqual([]);
    await waitFor(
      async () => leftScratch(scratch).length === 0,
      `the operations' bare repositories to be removed: ${leftScratch(scratch).join(", ")}`,
      30_000,
    );
    expect(storageBytes() - grownFrom).toBeLessThan(PER_CHAT_BYTES);
  };

  it("leaves no working tree through a chat's life: saves, moves, a shared subsession, close", async () => {
    const scratch = scratchNow();
    const before = storageBytes();
    const origins = bytesUnder(path.join(controlPlane(), "remotes"));
    const chat = await sessions().create(identity, projectId, {
      agentId: `project:${projectId}:reviewer`,
      workspace: { ref: "refs/pull/43/head" },
    });
    sessionId = chat.id;
    const firstBase = (await sessions().get(identity, projectId, sessionId))
      .workspace?.commit;
    expect(firstBase).toMatch(/^[0-9a-f]{40}$/);
    // The base came by Git from the checkout gateway, served from the
    // chat's ref: the sandbox stands on it with the large file.
    expect(
      await say(
        sessionId,
        "run git rev-parse HEAD && git cat-file -s HEAD:large.bin",
      ),
    ).toBe(`exit=0\n${firstBase}\n${LARGE_BYTES}`);
    expect(
      (
        await server.catamorphic.core.db
          .selectFrom("workspace_checkouts")
          .select("commit_sha")
          .where("session_id", "=", sessionId)
          .execute()
      ).map((row) => row.commit_sha),
    ).toContain(firstBase);
    await noWorkingTree(scratch, before);

    // A turn that commits and leaves a change uncommitted: a save.
    const head = (
      await say(
        sessionId,
        `run git checkout -q -b work/fix && printf one > fix.txt && git add fix.txt && ${agent} commit -qm 'Add fix' && printf draft > notes.md && git rev-parse HEAD`,
      )
    )
      .split("\n")
      .at(-1);
    await settled(sessionId);
    const saved = await server.catamorphic.core.projectManager.sessionWork({
      tenantId: SERVER_TENANT_ID,
      projectId,
      sessionId,
      base: firstBase ?? "",
    });
    expect(saved).toMatchObject({ head, branch: "work/fix" });
    expect(await checkpointFile(sessionId, "notes.md")).toBe("draft");
    await noWorkingTree(scratch, before);

    // The pull request moves on; the chat rebases onto it.
    const secondBase = await pushPullRequest(
      { "readme.md": "hello again\n" },
      "Update readme",
    );
    await sessions().requestWorkspace(identity, projectId, sessionId, {
      ref: "refs/pull/43/head",
      update: "rebase",
    });
    expect(
      await say(
        sessionId,
        "run git log --format=%s -3 && git status --porcelain && cat notes.md",
      ),
      // The new base is a snapshot (ADR 0371): its history ends at it.
    ).toBe("exit=0\nAdd fix\nUpdate readme\n?? notes.md\ndraft");
    await settled(sessionId);
    expect(
      (await sessions().get(identity, projectId, sessionId)).workspace,
    ).toMatchObject({ commit: secondBase });
    await noWorkingTree(scratch, before);

    // A move that clashes with the agent's commit changes nothing: the
    // chat stays on its base, its agent's HEAD where it was.
    const rebased = await server.catamorphic.core.projectManager.sessionWork({
      tenantId: SERVER_TENANT_ID,
      projectId,
      sessionId,
      base: secondBase,
    });
    await pushPullRequest({ "fix.txt": "upstream\n" }, "Upstream fix");
    await sessions().requestWorkspace(identity, projectId, sessionId, {
      ref: "refs/pull/43/head",
      update: "rebase",
    });
    expect(
      await say(sessionId, "run git log --format=%s -1 && cat fix.txt"),
    ).toBe("exit=0\nAdd fix\none");
    await settled(sessionId);
    const kept = await sessions().get(identity, projectId, sessionId);
    expect(kept.workspace).toMatchObject({ commit: secondBase });
    expect(
      await server.catamorphic.core.db
        .selectFrom("agent_sessions")
        .select("workspace_move")
        .where("id", "=", sessionId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ workspace_move: null });
    expect(
      await server.catamorphic.core.projectManager.sessionWork({
        tenantId: SERVER_TENANT_ID,
        projectId,
        sessionId,
        base: secondBase,
      }),
    ).toMatchObject({ head: rebased.head, branch: "work/fix" });
    await noWorkingTree(scratch, before);

    // A reset discards the chat's commits and changes.
    const thirdBase = await git(work, ["rev-parse", "HEAD"]);
    await sessions().requestWorkspace(identity, projectId, sessionId, {
      ref: "refs/pull/43/head",
      update: "reset",
    });
    expect(
      await say(
        sessionId,
        "run git rev-parse HEAD && cat fix.txt && git status --porcelain",
      ),
    ).toBe(`exit=0\n${thirdBase}\nupstream`);
    await settled(sessionId);
    await noWorkingTree(scratch, before);

    // A subsession that shares the workspace reads it from the same ref.
    await say(sessionId, "write-file shared.md from the parent");
    await settled(sessionId);
    const child = await sessions().createSubsession(
      identity,
      projectId,
      sessionId,
      { task: "read-file shared.md" },
    );
    expect(child.workspace).toBe("shared");
    await waitFor(
      async () =>
        (
          await sessions().transcript(identity, projectId, child.session.id)
        ).some((message) => message.content === "from the parent"),
      "the shared subsession to read its workspace",
    );
    await settled(child.session.id);
    await settled(sessionId);
    expect(await sessionRef(child.session.id)).toBeNull();
    await noWorkingTree(scratch, before);
    // What the chat's life cost on disk, for the record.
    console.log(
      `no-working-trees disk ${JSON.stringify({
        projectsBytes: storageBytes() - before,
        originBytes: bytesUnder(path.join(controlPlane(), "remotes")) - origins,
        largeFileBytes: LARGE_BYTES,
      })}`,
    );
  }, 300_000);

  it("rebuilds nothing per chat when the control plane restarts with chats open", async () => {
    const scratch = scratchNow();
    const before = storageBytes();
    const listing = () =>
      fs
        .readdirSync(path.join(controlPlane(), "projects"), {
          recursive: true,
        })
        .map(String)
        .filter((name) => !name.startsWith(".mirrors"))
        .sort();
    const listed = listing();
    await server.shutdown();
    // A copy an earlier version kept for a chat, on this disk across the
    // upgrade: nothing reads it, and the boot removes it.
    const old = path.join(
      controlPlane(),
      "projects",
      SERVER_TENANT_ID,
      projectId,
      "dev",
      `session-${randomUUID()}`,
    );
    fs.mkdirSync(path.join(old, ".git"), { recursive: true });
    fs.writeFileSync(path.join(old, "large.bin"), randomBytes(64 * 1024));
    await startServer();
    await waitFor(
      async () => !fs.existsSync(path.dirname(old)),
      "the boot to remove the copy an earlier version kept",
    );
    await waitFor(workerConnected, "the worker to connect again");
    // The open chat's next turn finds its work where its ref keeps it.
    expect(await say(sessionId, "read-file shared.md")).toBe("from the parent");
    await settled(sessionId);
    expect(listing()).toEqual(listed);
    await noWorkingTree(scratch, before);
  }, 300_000);

  it("puts a chat's base back with its checkpoint when it rolls back past a move, and fetches that base next turn", async () => {
    const warn = vi.spyOn(console, "warn");
    try {
      const chat = await sessions().create(identity, projectId, {
        agentId: `project:${projectId}:reviewer`,
        workspace: { ref: "refs/pull/43/head" },
      });
      const first = (await sessions().get(identity, projectId, chat.id))
        .workspace?.commit;
      expect(await say(chat.id, "run git rev-parse HEAD")).toBe(
        `exit=0\n${first}`,
      );
      await settled(chat.id);
      const moved = await pushPullRequest(
        { "later.md": "after the turn rolled back to\n" },
        "Later",
      );
      await sessions().requestWorkspace(identity, projectId, chat.id, {
        ref: "refs/pull/43/head",
        update: "reset",
      });
      expect(await say(chat.id, "run git rev-parse HEAD")).toBe(
        `exit=0\n${moved}`,
      );
      await settled(chat.id);
      const [turn] = await server.catamorphic.core.db
        .selectFrom("agent_turns")
        .select("id")
        .where("session_id", "=", chat.id)
        .orderBy("ordinal")
        .execute();
      const receipt = await sessions().command(identity, projectId, chat.id, {
        type: "rollback",
        commandId: randomUUID(),
        turnId: turn?.id ?? "",
      });
      expect(receipt.status).toBe("accepted");
      // The base the first turn stood on came back with its checkpoint.
      expect(
        (await sessions().get(identity, projectId, chat.id)).workspace,
      ).toMatchObject({ commit: first });
      const rolledBackAt = new Date();
      warn.mockClear();
      expect(
        await say(chat.id, "run git rev-parse HEAD && ls later.md 2>&1"),
      ).toMatch(new RegExp(`^exit=\\d+\\n${first}\\n.*No such file`));
      await settled(chat.id);
      // Fetched from the gateway, which serves what the chat's ref
      // reaches: never refused and uploaded instead.
      expect(
        warn.mock.calls.filter((call) =>
          String(call[0]).includes("uploading it instead"),
        ),
      ).toEqual([]);
      expect(
        (
          await server.catamorphic.core.db
            .selectFrom("workspace_checkouts")
            .select(["commit_sha", "created_at"])
            .where("session_id", "=", chat.id)
            .execute()
        )
          .filter((row) => new Date(row.created_at) >= rolledBackAt)
          .map((row) => row.commit_sha),
      ).toEqual([first]);
      await sessions().close(identity, projectId, chat.id);
    } finally {
      warn.mockRestore();
    }
  }, 300_000);

  it("tries a base move once more when a save from elsewhere moved the chat's ref first", async () => {
    const manager = server.catamorphic.core.projectManager;
    const chat = await sessions().create(identity, projectId, {
      agentId: `project:${projectId}:reviewer`,
      workspace: { ref: "refs/pull/43/head" },
    });
    expect(await say(chat.id, "write-file elsewhere.md first")).toBe(
      "Wrote elsewhere.md",
    );
    await settled(chat.id);
    const moved = await pushPullRequest(
      { "raced.md": "the base the move goes to\n" },
      "Raced",
    );
    await sessions().requestWorkspace(identity, projectId, chat.id, {
      ref: "refs/pull/43/head",
      update: "rebase",
    });
    // The first try loses its compare-and-swap, as when another replica
    // saved the chat while the move was built.
    const original = manager.moveSessionBase.bind(manager);
    let tries = 0;
    manager.moveSessionBase = async (args) => {
      tries++;
      if (tries === 1) throw new CheckpointMovedError();
      return original(args);
    };
    try {
      expect(
        await say(
          chat.id,
          "run git rev-parse refs/work/base && cat elsewhere.md",
        ),
      ).toBe(`exit=0\n${moved}\nfirst`);
    } finally {
      manager.moveSessionBase = original;
    }
    expect(tries).toBe(2);
    await settled(chat.id);
    await sessions().close(identity, projectId, chat.id);
  }, 300_000);

  it("forgets a closed chat's ref and leaves nothing of it behind", async () => {
    const scratch = scratchNow();
    expect(await sessionRef(sessionId)).toMatch(/^[0-9a-f]{40}$/);
    await sessions().close(identity, projectId, sessionId);
    await waitFor(
      async () => (await sessionRef(sessionId)) === null,
      "the chat's ref to be removed",
    );
    await noWorkingTree(scratch, storageBytes());
  }, 120_000);
});
