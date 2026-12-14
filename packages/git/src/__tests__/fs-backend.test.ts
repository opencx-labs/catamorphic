import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { ProjectManager } from "../project-manager.js";

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";

describe("FsBackend", () => {
  let tmpDir: string;
  let backend: FsBackend;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-test-"));
    backend = new FsBackend(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("initProject creates a directory with a .git folder", async () => {
    const repoPath = await backend.initProject(TENANT, PROJECT);

    expect(repoPath).toContain(TENANT);
    expect(repoPath).toContain(PROJECT);

    const gitDir = path.join(repoPath, ".git");
    const stat = await fs.stat(gitDir);
    expect(stat.isDirectory()).toBe(true);
  });

  it("keeps explicit roots addressable before the host persists its mapping", async () => {
    const explicitRoot = path.join(tmpDir, "chosen-folder");
    let registeredRoot: string | null = null;
    const rooted = new FsBackend(
      path.join(tmpDir, "internal"),
      async () => registeredRoot,
    );
    await rooted.initProject(TENANT, PROJECT, { rootPath: explicitRoot });
    expect(await rooted.exists(TENANT, PROJECT, "member")).toBe(true);
    const beforeRegistration = await rooted.acquireProject(
      TENANT,
      PROJECT,
      "member",
    );
    await fs.writeFile(
      path.join(beforeRegistration.repoPath, "plain.md"),
      "# Preserve this write",
    );
    await beforeRegistration.release();
    registeredRoot = explicitRoot;
    const afterRegistration = await rooted.acquireProject(
      TENANT,
      PROJECT,
      "member",
    );
    expect(afterRegistration.repoPath).toBe(beforeRegistration.repoPath);
    expect(
      await fs.readFile(
        path.join(afterRegistration.repoPath, "plain.md"),
        "utf8",
      ),
    ).toBe("# Preserve this write");
    await afterRegistration.release();
  });

  it("exists returns false for non-existent project", async () => {
    expect(await backend.exists(TENANT, PROJECT)).toBe(false);
  });

  it("exists returns true after initProject", async () => {
    await backend.initProject(TENANT, PROJECT);
    expect(await backend.exists(TENANT, PROJECT)).toBe(true);
  });

  it("acquireProject returns repoPath and release for existing project", async () => {
    await backend.initProject(TENANT, PROJECT);

    const { repoPath, release } = await backend.acquireProject(TENANT, PROJECT);
    expect(repoPath).toContain(PROJECT);
    expect(typeof release).toBe("function");
    await release();
  });

  it("acquireProject throws for non-existent project", async () => {
    await expect(backend.acquireProject(TENANT, PROJECT)).rejects.toThrow(
      "Project not found",
    );
  });

  it("deleteProject removes the directory", async () => {
    await backend.initProject(TENANT, PROJECT);
    expect(await backend.exists(TENANT, PROJECT)).toBe(true);

    await backend.deleteProject(TENANT, PROJECT);
    expect(await backend.exists(TENANT, PROJECT)).toBe(false);
  });

  it("keeps a copy for the project principal and refuses traversal", async () => {
    const copy = await backend.initProject(TENANT, PROJECT, {
      externalUserId: "catamorphic:project",
    });
    expect(path.basename(copy)).toBe("catamorphic%3aproject");
    expect(await backend.exists(TENANT, PROJECT, "catamorphic:project")).toBe(
      true,
    );
    const plain = await backend.initProject(TENANT, PROJECT, {
      externalUserId: "user-1.dev",
    });
    expect(path.basename(plain)).toBe("user-1.dev");
    for (const unsafe of ["..", "."]) {
      await expect(
        backend.initProject(TENANT, PROJECT, { externalUserId: unsafe }),
      ).rejects.toThrow("Invalid externalUserId");
    }
    expect(
      path.basename(
        await backend.initProject(TENANT, PROJECT, {
          externalUserId: "../escape",
        }),
      ),
    ).toBe("..%2fescape");
    // Every other byte, upper case included, is escaped one to one, so ids
    // that differ only by case never share a folder.
    const [upper, quoted] = await Promise.all(
      ["User-1.dev", "a'b"].map((externalUserId) =>
        backend.initProject(TENANT, PROJECT, { externalUserId }),
      ),
    );
    expect(path.basename(upper ?? "")).toBe("%55ser-1.dev");
    expect(path.basename(quoted ?? "")).toBe("a%27b");
  });

  it("rejects invalid UUIDs", async () => {
    await expect(backend.initProject("not-a-uuid", PROJECT)).rejects.toThrow(
      "Invalid UUID",
    );

    await expect(backend.initProject(TENANT, "../traversal")).rejects.toThrow(
      "Invalid UUID",
    );
  });
});

describe("the copies an earlier version kept for chats (ADR 0374)", () => {
  it("are removed, and nothing else is", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "fs-session-copies-"));
    const tenant = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
    const project = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";
    const dev = path.join(base, tenant, project, "dev");
    const other = path.join(
      base,
      tenant,
      "b1e2d3c4-b5a6-7890-dcba-fedcba987654",
      "dev",
    );
    for (const folder of [
      path.join(dev, "session-1b2c3d4e-0000-4000-8000-000000000001", ".git"),
      path.join(dev, "alice", ".git"),
      path.join(other, "session-2b2c3d4e-0000-4000-8000-000000000002"),
      path.join(base, ".mirrors", tenant, `${project}.git`),
    ])
      await fs.mkdir(folder, { recursive: true });
    const manager = new ProjectManager(new FsBackend(base));
    try {
      expect(await manager.removeSessionCopies()).toBe(2);
      expect(await fs.readdir(dev)).toEqual(["alice"]);
      await expect(fs.access(other)).rejects.toThrow();
      await fs.access(path.join(base, ".mirrors", tenant, `${project}.git`));
      expect(await manager.removeSessionCopies()).toBe(0);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
