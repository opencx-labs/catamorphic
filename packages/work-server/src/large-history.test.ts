import { execFile } from "node:child_process";
import { generateKeyPairSync, randomFillSync } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Identity } from "@catamorphic/core";
import { PROJECT_ROLES_DIR } from "@catamorphic/workflow/project-layout";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "./server.js";
import { say, testServerOptions } from "./test-support.js";
import {
  type GithubStandIn,
  type StandInRepository,
  startGithubStandIn,
} from "./testing/github-stand-in.js";

/**
 * A repository whose history packs to more than 2 GB, on a Work server
 * (ADR 0356): attached through the operator route, then a chat delivered
 * on a branch of it. It records how long each took and the most memory the
 * server's process, and the Git programs it started, held.
 *
 * Opt-in: it writes about 12 GB to disk and runs for minutes.
 *
 *   WORK_TEST_LARGE_HISTORY=1 [WORK_TEST_LARGE_HISTORY_DIR=<folder>] \
 *     [WORK_TEST_LARGE_HISTORY_CEILING_GIB=12] \
 *     bun run --cwd packages/work-server test src/large-history.test.ts
 */
const describeIf =
  process.env.WORK_TEST_LARGE_HISTORY === "1" ? describe : describe.skip;

const execute = promisify(execFile);
const GIB = 1024 ** 3;
/** One file's size in each commit: random bytes, which do not compress. */
const BLOB_BYTES = 8 * 1024 * 1024;
/** Commits in the history: together they pack to about 2.4 GiB. */
const COMMITS = 300;
/**
 * Past this, the run stops at once (the whole test process exits): the
 * server must not need it, and the machine it runs on is shared.
 */
const MEMORY_CEILING_BYTES =
  Number(process.env.WORK_TEST_LARGE_HISTORY_CEILING_GIB ?? 12) * GIB;

const git = async (cwd: string, args: readonly string[]) =>
  (
    await execute(
      "git",
      [
        "-C",
        cwd,
        "-c",
        "user.name=Ada",
        "-c",
        "user.email=ada@example.test",
        ...args,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    )
  ).stdout.trim();

const { privateKey: APP_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const setup: Identity = {
  tenantId: SERVER_TENANT_ID,
  externalUserId: "work-setup-agent",
};
const MEMBER_ROLE = {
  version: 1,
  name: "Member",
  agents: ["assistant"],
  environments: ["default"],
  documents: [{ path: "store/users/{user}/**", access: "write" }],
};

/** A working tree of the repository: its four large files. */
const WORKING_TREE_BYTES = 4 * BLOB_BYTES;

/** Bytes of every file under a folder, or 0 where there is none. */
function folderBytes(folder: string): number {
  if (!fs.existsSync(folder)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(folder, {
    recursive: true,
    withFileTypes: true,
  }))
    if (entry.isFile())
      total += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  return total;
}

/** Bytes of the packs a repository holds itself, and of its largest. */
function packBytes(objects: string): { total: number; largest: number } {
  const folder = path.join(objects, "pack");
  const sizes = fs.existsSync(folder)
    ? fs
        .readdirSync(folder)
        .filter((name) => name.endsWith(".pack"))
        .map((name) => fs.statSync(path.join(folder, name)).size)
    : [];
  return {
    total: sizes.reduce((sum, size) => sum + size, 0),
    largest: Math.max(0, ...sizes),
  };
}

/**
 * Watch this process's memory, and that of the Git programs under it,
 * while `work` runs. Past the ceiling the whole process exits.
 */
async function measured<T>(work: () => Promise<T>): Promise<{
  result: T;
  seconds: number;
  /** What this process held before the work began. */
  startProcessBytes: number;
  peakProcessBytes: number;
  peakGitBytes: number;
}> {
  const started = performance.now();
  const startProcessBytes = process.memoryUsage().rss;
  const peaks = { process: 0, git: 0 };
  let sampling = false;
  const sample = async () => {
    if (sampling) return;
    sampling = true;
    try {
      const own = process.memoryUsage().rss;
      peaks.process = Math.max(peaks.process, own);
      const { stdout } = await execute("ps", ["-axo", "pid=,ppid=,rss=,comm="]);
      const rows = stdout
        .split("\n")
        .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
        .flatMap((match) =>
          match
            ? [
                {
                  pid: Number(match[1]),
                  parent: Number(match[2]),
                  bytes: Number(match[3]) * 1024,
                  command: match[4] ?? "",
                },
              ]
            : [],
        );
      const under = new Set([process.pid]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const row of rows)
          if (under.has(row.parent) && !under.has(row.pid)) {
            under.add(row.pid);
            grew = true;
          }
      }
      const gitBytes = rows
        .filter((row) => under.has(row.pid) && /(^|\/)git\b/.test(row.command))
        .reduce((sum, row) => sum + row.bytes, 0);
      peaks.git = Math.max(peaks.git, gitBytes);
      if (own + gitBytes > MEMORY_CEILING_BYTES) {
        // Nothing here can be told to stop what holds the memory, so the
        // process goes, with what it measured.
        console.error(
          `large-history stopped ${JSON.stringify({
            seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
            serverProcessGiB: Number((own / GIB).toFixed(2)),
            gitProgramsGiB: Number((gitBytes / GIB).toFixed(2)),
            ceilingGiB: MEMORY_CEILING_BYTES / GIB,
          })}`,
        );
        process.exit(70);
      }
    } catch {
      // A sample that could not be taken is skipped.
    } finally {
      sampling = false;
    }
  };
  const timer = setInterval(() => void sample(), 250);
  try {
    const result = await work();
    await sample();
    return {
      result,
      seconds: (performance.now() - started) / 1000,
      startProcessBytes,
      peakProcessBytes: peaks.process,
      peakGitBytes: peaks.git,
    };
  } finally {
    clearInterval(timer);
  }
}

const gib = (bytes: number) => Number((bytes / GIB).toFixed(2));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

describeIf(
  "a repository whose history packs to more than 2 GB (ADR 0356)",
  () => {
    let root: string;
    let github: GithubStandIn;
    let big: StandInRepository;
    let server: WorkServer;
    let main: string;
    let feature: string;
    let projectId: string;

    beforeAll(async () => {
      const parent = process.env.WORK_TEST_LARGE_HISTORY_DIR ?? os.tmpdir();
      fs.mkdirSync(parent, { recursive: true });
      root = fs.mkdtempSync(path.join(parent, "work-large-history-"));
      github = await startGithubStandIn({
        repositories: ["acme/big"],
        gitRoot: path.join(root, "github"),
        app: {
          id: "123",
          slug: "work-acme",
          installationId: 77,
          privateKey: APP_KEY,
        },
      });
      big = github.repository("acme/big");

      // The repository as it existed before Work: a few hundred commits,
      // each replacing one of four large files with bytes that do not
      // compress, so the history's size is its pack's size.
      const author = path.join(root, "author");
      fs.mkdirSync(path.join(author, "data"), { recursive: true });
      await git(author, ["init", "-q", "-b", "main"]);
      await git(author, ["config", "core.compression", "0"]);
      await git(author, ["config", "gc.auto", "0"]);
      fs.mkdirSync(path.join(author, PROJECT_ROLES_DIR), { recursive: true });
      fs.writeFileSync(
        path.join(author, PROJECT_ROLES_DIR, "member.json"),
        `${JSON.stringify(MEMBER_ROLE, null, 2)}\n`,
      );
      fs.writeFileSync(path.join(author, "README.md"), "A large repository\n");
      // One buffer, refilled: the test\'s own memory must not pass for the
      // server\'s.
      const bytes = Buffer.alloc(BLOB_BYTES);
      for (let commit = 0; commit < COMMITS; commit++) {
        fs.writeFileSync(
          path.join(author, "data", `blob-${commit % 4}.bin`),
          randomFillSync(bytes),
        );
        await git(author, ["add", "-A"]);
        await git(author, ["commit", "-q", "-m", `Commit ${commit}`]);
      }
      main = await git(author, ["rev-parse", "HEAD"]);
      await git(author, ["checkout", "-q", "-b", "feature"]);
      fs.writeFileSync(path.join(author, "README.md"), "A pull request\n");
      await git(author, ["commit", "-q", "-am", "A pull request"]);
      feature = await git(author, ["rev-parse", "HEAD"]);
      // No search for similar files among random ones: there are none.
      await git(author, [
        "-c",
        "pack.window=0",
        "push",
        "-q",
        big.gitDirectory,
        "main",
        "feature",
      ]);
      await git(big.gitDirectory, [
        "-c",
        "pack.window=0",
        "repack",
        "-a",
        "-d",
        "-q",
      ]);
      fs.rmSync(author, { recursive: true, force: true });

      // The address the server is reached at is the one it says: a chat's
      // sandbox fetches its base from the checkout gateway there.
      const port = await freePort();
      server = await createWorkServer({
        ...testServerOptions({
          dataDir: path.join(root, "server"),
          publicBases: [`http://127.0.0.1:${port}`],
          env: { WORK_FAKE_AGENT: "1", PATH: process.env.PATH },
        }),
        hooks: {
          github: {
            apiBaseUrl: github.url,
            webBaseUrl: github.url,
            fetch: github.fetch,
          },
        },
      });
      await server.app.listen({ port, host: "127.0.0.1" });
      const connections = server.catamorphic.core.connections;
      if (!connections) throw new Error("Connections are required");
      // The organization's GitHub App, authorized once by an administrator.
      const created = await connections.createService({
        identity: setup,
        name: "github",
        providerKind: "github",
        principalKind: "tenant_service",
      });
      const started = await connections.beginServiceAuthorization({
        identity: setup,
        connectionId: created.id,
        redirectUri: `http://127.0.0.1:${port}/api/connection-authorizations/callback`,
      });
      await connections.completeAuthorization({
        identity: setup,
        state: started.authorizationId,
        callback: { appId: "123", privateKey: APP_KEY, installationId: "77" },
      });
    }, 30 * 60_000);

    afterAll(async () => {
      await server?.shutdown();
      await github?.close();
      if (root)
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }, 5 * 60_000);

    it("is one pack of more than 2 GB where it comes from", () => {
      const packs = packBytes(path.join(big.gitDirectory, "objects"));
      expect(packs.largest).toBeGreaterThan(2 * GIB);
    });

    it(
      "is attached through the operator route",
      async () => {
        const operatorSecret = fs
          .readFileSync(path.join(root, "server", "operator-secret"), "utf8")
          .trim();
        const attach = await measured(() =>
          server.operatorApp.inject({
            method: "POST",
            url: "/_work/operator/projects",
            headers: {
              authorization: `Bearer ${operatorSecret}`,
              "content-type": "application/json",
            },
            payload: JSON.stringify({
              name: "big",
              repository: "acme/big",
              admission: {
                mode: "invitation_only",
                defaultRole: "member",
                approvedDomains: [],
              },
            }),
          }),
        );
        expect(attach.result.statusCode, attach.result.body).toBe(201);
        const body = attach.result.json<{
          project: { id: string };
          roles: { source: string; slugs: string[] };
        }>();
        projectId = body.project.id;
        // Its roles were read from the commit the origin now holds.
        expect(body.roles).toEqual({ source: "repository", slugs: ["member"] });
        const origin = path.join(
          root,
          "server",
          "remotes",
          SERVER_TENANT_ID,
          `${projectId}.git`,
        );
        expect(await git(origin, ["rev-parse", "refs/heads/main"])).toBe(main);
        // The code host keeps the history. The origin holds the commit the
        // branch stands on, and nothing of what came before (ADR 0371).
        expect(packBytes(path.join(origin, "objects")).total).toBeLessThan(
          GIB / 4,
        );
        expect(await git(origin, ["rev-list", "--count", "main"])).toBe("1");
        console.log(
          `large-history attach ${JSON.stringify({
            seconds: Number(attach.seconds.toFixed(1)),
            serverProcessBeforeGiB: gib(attach.startProcessBytes),
            peakServerProcessGiB: gib(attach.peakProcessBytes),
            peakGitProgramsGiB: gib(attach.peakGitBytes),
          })}`,
        );
        // The server's own memory does not follow the repository's size.
        expect(attach.peakProcessBytes - attach.startProcessBytes).toBeLessThan(
          GIB,
        );
      },
      60 * 60_000,
    );

    it(
      "takes a chat on one of its branches",
      async () => {
        const sessions = server.catamorphic.core.agentSessions;
        if (!sessions) throw new Error("The server runs no chats");
        // Work says when a sandbox could not fetch its base and the base
        // is uploaded instead (ADR 0353): it must not say so here.
        const warn = vi.spyOn(console, "warn");
        // The project's data folder on the server, where a chat's working
        // tree was once kept (ADR 0374).
        const projectFolder = path.join(
          root,
          "server",
          "projects",
          SERVER_TENANT_ID,
          projectId,
        );
        const projectBytesBefore = folderBytes(projectFolder);
        const deliver = await measured(async () => {
          const session = await sessions.create(setup, projectId, {
            workspace: { ref: "feature" },
          });
          const reply = await say({
            sessions,
            identity: setup,
            projectId,
            sessionId: session.id,
            text: "run git log -1 --format=%s ;; run git rev-parse HEAD ;; run cat README.md",
          });
          return { sessionId: session.id, reply };
        });
        const { reply, sessionId } = deliver.result;
        const uploaded = warn.mock.calls.filter((call) =>
          String(call[0]).includes("could not fetch its base from the gateway"),
        );
        warn.mockRestore();
        expect(uploaded).toEqual([]);
        expect(reply.turn.status, reply.content).toBe("completed");
        expect(reply.content).toContain("A pull request");
        expect(reply.content).toContain(feature);
        // The chat is a ref: the server keeps no working tree of it, and
        // the project's data folder grew by far less than one.
        const dev = path.join(projectFolder, "dev");
        expect(
          fs.existsSync(dev)
            ? fs.readdirSync(dev).filter((name) => name.startsWith("session-"))
            : [],
        ).toEqual([]);
        expect(fs.existsSync(path.join(dev, `session-${sessionId}`))).toBe(
          false,
        );
        expect(folderBytes(projectFolder) - projectBytesBefore).toBeLessThan(
          WORKING_TREE_BYTES / 4,
        );
        console.log(
          `large-history deliver ${JSON.stringify({
            seconds: Number(deliver.seconds.toFixed(1)),
            serverProcessBeforeGiB: gib(deliver.startProcessBytes),
            peakServerProcessGiB: gib(deliver.peakProcessBytes),
            peakGitProgramsGiB: gib(deliver.peakGitBytes),
          })}`,
        );
        expect(
          deliver.peakProcessBytes - deliver.startProcessBytes,
        ).toBeLessThan(GIB);
      },
      60 * 60_000,
    );
  },
);
