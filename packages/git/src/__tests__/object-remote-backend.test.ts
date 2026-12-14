import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles } from "../bare-commit.js";
import { parseCommit, wrapObject } from "../git-object-codec.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import {
  FsBackend,
  fetchRemote,
  ProjectManager,
  type ProjectRepo,
  PushNotFastForwardError,
  push,
} from "../index.js";
import { nativeGitBytes } from "../native-git.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";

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

/** A folder for an object-store origin's packs on this machine. */
const originCache = () => mkdtempSync(join(tmpdir(), "work-origin-cache-"));

const TENANT = "11111111-1111-1111-1111-111111111111";
const PROJECT = "22222222-2222-2222-2222-222222222222";
const USER_A = "user_a";
const AUTHOR_A = { name: "Alice", email: "alice@test.dev" };
const AUTHOR_B = { name: "Bob", email: "bob@test.dev" };

describe("git object codec", () => {
  it("computes the same oid as Git for blobs", async () => {
    const data = new TextEncoder().encode("export const v = 1;\n");
    const { sha } = wrapObject({ type: "blob", data });
    const oid = new TextDecoder()
      .decode(
        await nativeGitBytes(os.tmpdir(), ["hash-object", "--stdin"], data),
      )
      .trim();
    expect(sha).toBe(oid);
  });

  it("parses commit author, parents, and message", () => {
    const commitText = [
      "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      "parent aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "author Alice <alice@test.dev> 1752249600 +0300",
      "committer Alice <alice@test.dev> 1752249600 +0300",
      "",
      "add feature",
      "",
    ].join("\n");
    const parsed = parseCommit(new TextEncoder().encode(commitText));
    expect(parsed.tree).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    expect(parsed.parents).toEqual([
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]);
    expect(parsed.author).toEqual({
      name: "Alice",
      email: "alice@test.dev",
      timestamp: 1752249600,
    });
    expect(parsed.message.trim()).toBe("add feature");
  });
});

describe("ObjectRemoteBackend lifecycle", () => {
  it("initRemote is idempotent and exists/deleteRemote work", async () => {
    const backend = newOrigin({
      cachePath: originCache(),
      store: new InMemoryObjectStore(),
    });
    expect(await backend.exists(TENANT, PROJECT)).toBe(false);
    await backend.initRemote(TENANT, PROJECT);
    await backend.initRemote(TENANT, PROJECT);
    expect(await backend.exists(TENANT, PROJECT)).toBe(true);
    await backend.deleteRemote(TENANT, PROJECT);
    expect(await backend.exists(TENANT, PROJECT)).toBe(false);
  });

  it("rejects non-uuid tenant/project ids", async () => {
    const backend = newOrigin({
      cachePath: originCache(),
      store: new InMemoryObjectStore(),
    });
    await expect(backend.initRemote("../evil", PROJECT)).rejects.toThrow(
      /Invalid UUID/,
    );
  });
});

describe("ObjectOriginRepo ref CAS", () => {
  const SHA_1 = "a".repeat(40);
  const SHA_2 = "b".repeat(40);

  async function origin() {
    const backend = newOrigin({
      cachePath: originCache(),
      store: new InMemoryObjectStore(),
    });
    await backend.initRemote(TENANT, PROJECT);
    return { backend };
  }

  it("creates a ref with expected: null and rejects re-creation", async () => {
    const { backend } = await origin();
    await backend.withOrigin(TENANT, PROJECT, async (repo) => {
      await repo.updateRef({
        ref: "refs/heads/main",
        sha: SHA_1,
        expected: null,
      });
      expect(await repo.resolveRef("refs/heads/main")).toBe(SHA_1);
      await expect(
        repo.updateRef({ ref: "refs/heads/main", sha: SHA_2, expected: null }),
      ).rejects.toThrow(/moved/);
    });
  });

  it("updates when expected matches and rejects when it does not", async () => {
    const { backend } = await origin();
    await backend.withOrigin(TENANT, PROJECT, async (repo) => {
      await repo.updateRef({
        ref: "refs/heads/main",
        sha: SHA_1,
        expected: null,
      });
      await repo.updateRef({
        ref: "refs/heads/main",
        sha: SHA_2,
        expected: SHA_1,
      });
      expect(await repo.resolveRef("refs/heads/main")).toBe(SHA_2);
      await expect(
        repo.updateRef({
          ref: "refs/heads/main",
          sha: SHA_1,
          expected: SHA_1,
        }),
      ).rejects.toThrow(/moved/);
    });
  });

  it("force-updates when expected is omitted", async () => {
    const { backend } = await origin();
    await backend.withOrigin(TENANT, PROJECT, async (repo) => {
      await repo.updateRef({ ref: "refs/heads/main", sha: SHA_1 });
      await repo.updateRef({ ref: "refs/heads/main", sha: SHA_2 });
      await repo.updateRef({
        ref: "refs/heads/watchers/temporary",
        sha: SHA_1,
      });
      await repo.updateRef({
        ref: "refs/heads/watchers/temporary-other",
        sha: SHA_2,
      });
      await repo.deleteRef({ ref: "refs/heads/watchers/temporary" });
      await repo.deleteRef({ ref: "refs/heads/watchers/temporary" });
      expect(await repo.resolveRef("refs/heads/watchers/temporary")).toBeNull();
      expect(await repo.resolveRef("refs/heads/watchers/temporary-other")).toBe(
        SHA_2,
      );

      expect(await repo.resolveRef("refs/heads/main")).toBe(SHA_2);
    });
  });
});

describe("git-sync over ObjectRemoteBackend", () => {
  let tmpDir: string;
  let manager: ProjectManager;
  let remote: ObjectRemoteBackend;
  let repoA: ProjectRepo;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-s3-"));
    remote = newOrigin({
      cachePath: originCache(),
      store: new InMemoryObjectStore(),
      keyPrefix: "test/",
    });
    manager = new ProjectManager(new FsBackend(tmpDir), remote);
    repoA = await manager.create(TENANT, PROJECT, {
      name: "s3-sync-test",
      externalUserId: USER_A,
    });
  });

  afterEach(async () => {
    await closeOrigins();
    await repoA.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** Another machine commits a file on the origin's main and publishes it. */
  async function publishElsewhere(input: {
    path: string;
    content: string;
    message: string;
  }): Promise<string> {
    const repoB = await manager.openOrigin({
      tenantId: TENANT,
      projectId: PROJECT,
      refs: ["refs/heads/main"],
    });
    try {
      const sha = await commitFiles({
        repoPath: repoB.repoPath,
        parent: await repoB.resolveRef("refs/heads/main"),
        changes: [{ path: input.path, content: input.content }],
        message: input.message,
        author: AUTHOR_B,
      });
      await push({
        dev: repoB,
        remote,
        tenantId: TENANT,
        projectId: PROJECT,
        localSha: sha,
      });
      return sha;
    } finally {
      await repoB.dispose();
    }
  }

  it("create initializes the origin and pushes the initial commit", async () => {
    await remote.withOrigin(TENANT, PROJECT, async (origin) => {
      const mainSha = await origin.resolveRef("refs/heads/main");
      expect(mainSha).toMatch(/^[0-9a-f]{40}$/);
      const log = await origin.log("refs/heads/main");
      expect(log).toHaveLength(1);
      expect(log[0]?.message.trim()).toBe("Initial commit");
      expect(log[0]?.author.name).toBe("Work");
    });
  });

  it("push transfers new commits to the origin", async () => {
    await repoA.writeFile("src/new.ts", "export const v = 1;");
    const sha = await repoA.commit("add new", AUTHOR_A);
    const result = await push({
      dev: repoA,
      remote,
      tenantId: TENANT,
      projectId: PROJECT,
    });
    expect(result.sha).toBe(sha);
    const remoteSha = await remote.withOrigin(TENANT, PROJECT, (origin) =>
      origin.resolveRef("refs/heads/main"),
    );
    expect(remoteSha).toBe(sha);
  });

  it("reads the origin's main through a bare repository", async () => {
    await repoA.writeFile("src/feature.ts", "export const feature = true;");
    const sha = await repoA.commit("add feature", AUTHOR_A);
    await push({ dev: repoA, remote, tenantId: TENANT, projectId: PROJECT });

    const repoB = await manager.openOrigin({
      tenantId: TENANT,
      projectId: PROJECT,
      refs: ["refs/heads/main"],
    });
    try {
      expect(await repoB.resolveRef("refs/heads/main")).toBe(sha);
      const files = await repoB.readAllFilesAtRef("refs/heads/main");
      expect(files["src/feature.ts"]).toBe("export const feature = true;");
      expect(files[".work/project.json"]).toContain("s3-sync-test");
    } finally {
      await repoB.dispose();
    }
  });

  it("push throws when not a fast-forward", async () => {
    await publishElsewhere({
      path: "src/b.ts",
      content: "b",
      message: "B: add b",
    });

    await repoA.writeFile("src/a.ts", "a2");
    await repoA.commit("A: change a", AUTHOR_A);
    await expect(
      push({ dev: repoA, remote, tenantId: TENANT, projectId: PROJECT }),
    ).rejects.toBeInstanceOf(PushNotFastForwardError);
  });

  it("fetchRemote updates the tracking ref", async () => {
    const bSha = await publishElsewhere({
      path: "src/b.ts",
      content: "b",
      message: "B: add b",
    });

    const result = await fetchRemote({
      dev: repoA,
      remote,
      tenantId: TENANT,
      projectId: PROJECT,
    });
    expect(result.sha).toBe(bSha);
    expect(await repoA.resolveRef("refs/work/published/main")).toBe(bSha);
  });

  it("listRefs sees branches pushed to the origin", async () => {
    await repoA.writeFile("src/x.ts", "x");
    await repoA.commit("x", AUTHOR_A);
    const headSha = await repoA.resolveRef("HEAD");
    await push({
      dev: repoA,
      remote,
      tenantId: TENANT,
      projectId: PROJECT,
      remoteBranch: "work/2026-07-11_16-00",
    });

    const refs = await remote.withOrigin(TENANT, PROJECT, (origin) =>
      origin.listRefs("refs/heads/"),
    );
    const names = refs.map((r) => r.ref);
    expect(names).toContain("refs/heads/main");
    expect(names).toContain("refs/heads/work/2026-07-11_16-00");
    expect(
      refs.find((r) => r.ref === "refs/heads/work/2026-07-11_16-00")?.sha,
    ).toBe(headSha);
  });

  it("log walks history with messages and authors", async () => {
    await repoA.writeFile("src/one.ts", "1");
    await repoA.commit("one", AUTHOR_A);
    await repoA.writeFile("src/two.ts", "2");
    await repoA.commit("two", AUTHOR_B);
    await push({ dev: repoA, remote, tenantId: TENANT, projectId: PROJECT });

    const log = await remote.withOrigin(TENANT, PROJECT, (origin) =>
      origin.log("refs/heads/main"),
    );
    expect(log.map((c) => c.message.trim())).toEqual([
      "two",
      "one",
      "Initial commit",
    ]);
    expect(log[0]?.author.email).toBe("bob@test.dev");
    expect(log.every((c) => c.timestamp > 0)).toBe(true);
  });
});
