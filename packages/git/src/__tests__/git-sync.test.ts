import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles } from "../bare-commit.js";
import { FsBackend } from "../fs-backend.js";
import { FsRemoteBackend } from "../fs-remote-backend.js";
import { fetchRemote, PushNotFastForwardError, push } from "../git-sync.js";
import { ProjectManager } from "../project-manager.js";
import type { ProjectRepo, RemoteBackend } from "../types.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const PROJECT = "22222222-2222-2222-2222-222222222222";
const USER_A = "user_a";
const AUTHOR_A = { name: "Alice", email: "alice@test.dev" };
const AUTHOR_B = { name: "Bob", email: "bob@test.dev" };

describe("git-sync", () => {
  let tmpDir: string;
  let devDir: string;
  let originDir: string;
  let manager: ProjectManager;
  let remote: RemoteBackend;
  let repoA: ProjectRepo;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-sync-"));
    devDir = path.join(tmpDir, "dev");
    originDir = path.join(tmpDir, "origin");
    await fs.mkdir(devDir, { recursive: true });
    await fs.mkdir(originDir, { recursive: true });

    remote = new FsRemoteBackend(originDir);
    manager = new ProjectManager(new FsBackend(devDir), remote);
    repoA = await manager.create(TENANT, PROJECT, {
      name: "sync-test",
      externalUserId: USER_A,
    });
  });

  afterEach(async () => {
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

  it("create initializes origin and pushes initial commit", async () => {
    await remote.withOrigin(TENANT, PROJECT, async (origin) => {
      const mainSha = await origin.resolveRef("refs/heads/main");
      expect(mainSha).toMatch(/^[0-9a-f]{40}$/);
      const log = await origin.log("refs/heads/main");
      expect(log).toHaveLength(1);
      expect(log[0]?.message.trim()).toBe("Initial commit");
    });
  });

  it("push transfers new commits to origin", async () => {
    await repoA.writeFile("src/new.ts", "export const v = 1;");
    const sha = await repoA.commit("add new", AUTHOR_A);
    const result = await push({
      dev: repoA,
      remote,
      tenantId: TENANT,
      projectId: PROJECT,
    });
    expect(result.sha).toBe(sha);
    const remoteSha = await remote.withOrigin(TENANT, PROJECT, async (origin) =>
      origin.resolveRef("refs/heads/main"),
    );
    expect(remoteSha).toBe(sha);
  });

  it("push throws when not a fast-forward", async () => {
    await repoA.writeFile("src/a.ts", "a");
    await repoA.commit("A: add a", AUTHOR_A);
    await push({ dev: repoA, remote, tenantId: TENANT, projectId: PROJECT });

    await publishElsewhere({
      path: "src/b.ts",
      content: "b",
      message: "B: add b",
    });

    await repoA.writeFile("src/a.ts", "a2");
    await repoA.commit("A: change a", AUTHOR_A);

    await expect(
      push({
        dev: repoA,
        remote,
        tenantId: TENANT,
        projectId: PROJECT,
      }),
    ).rejects.toBeInstanceOf(PushNotFastForwardError);
  });

  it("fetchRemote brings new commits into dev repo tracking ref", async () => {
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
    const trackingSha = await repoA.resolveRef("refs/work/published/main");
    expect(trackingSha).toBe(bSha);
  });
});
