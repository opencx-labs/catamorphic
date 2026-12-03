import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { NativeProjectRepo } from "../native-project-repo.js";
import { ProjectManager } from "../project-manager.js";

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";

vi.mock("../network.js", () => ({
  cloneFromRemote: vi.fn(async (opts: { repoPath: string }) => {
    // Simulate a clone by committing a file the way a real clone would
    // materialize history in the fresh repo.
    await fs.writeFile(path.join(opts.repoPath, "README.md"), "# hello\n");
    const repo = new NativeProjectRepo("x", opts.repoPath, async () => {}, {
      managed: true,
    });
    const sha = await repo.commit("Imported from remote", {
      name: "octo",
      email: "octo@example.com",
    });
    return { sha, remoteBranch: "master" };
  }),
}));

describe("ProjectManager.create with cloneFrom on a host without an origin", () => {
  let tmpDir: string;
  let manager: ProjectManager;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-clone-"));
    // The project's own copy is the only place it lives here, so it is a
    // clone with its files. A host with an origin takes one commit into
    // the origin instead (ADR 0371; `attached-one-commit.test.ts`).
    manager = new ProjectManager(new FsBackend(path.join(tmpDir, "projects")));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("clones instead of scaffolding", async () => {
    const { cloneFromRemote } = await import("../network.js");

    const repo = await manager.create(TENANT, PROJECT, {
      name: "imported",
      initialFiles: { "should-not-exist.ts": "nope" },
      cloneFrom: {
        url: "https://github.com/octo/hello.git",
        credentials: { username: "x-access-token", password: "tok" },
      },
    });

    expect(cloneFromRemote).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://github.com/octo/hello.git",
        managed: true,
      }),
    );

    const files = await repo.listFiles();
    expect(files).toContain("README.md");
    // No scaffold, no initialFiles: imported history stays pristine.
    expect(files).not.toContain("contracts/package.json");
    expect(files).not.toContain("should-not-exist.ts");

    const commits = await repo.log();
    expect(commits[0]?.message.trim()).toBe("Imported from remote");
    await repo.dispose();
  });
});
