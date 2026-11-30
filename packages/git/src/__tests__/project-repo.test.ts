import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { nativeGit } from "../native-git.js";
import { ProjectManager } from "../project-manager.js";
import type { ProjectRepo } from "../types.js";

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";

describe("ProjectRepo", () => {
  let tmpDir: string;
  let manager: ProjectManager;
  let repo: ProjectRepo;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-repo-"));
    manager = new ProjectManager(new FsBackend(tmpDir));
    repo = await manager.create(TENANT, PROJECT, { name: "test-proj" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await repo.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe("file operations", () => {
    it("selects sources before opening large files and skips nested repositories", async () => {
      await repo.writeFile("workflows/main.ts", "export const value = 1");
      // A nested repository on disk; the file APIs refuse any .git segment.
      await expect(
        repo.writeFile("nested/.git/HEAD", "ref: refs/heads/main"),
      ).rejects.toThrow(".git");
      await fs.mkdir(path.join(repo.repoPath, "nested"), { recursive: true });
      await nativeGit(path.join(repo.repoPath, "nested"), [
        "init",
        "--quiet",
        "--initial-branch=main",
      ]);
      await repo.writeFile("nested/workflows/other.ts", "other repository");
      const large = await fs.open(path.join(repo.repoPath, "archive.bin"), "w");
      await large.truncate(256 * 1024 * 1024);
      await large.close();
      const files = await repo.readAllFiles({
        filter: (file) => file.endsWith(".ts"),
        excludeNestedRepositories: true,
      });
      expect(files).toEqual({ "workflows/main.ts": "export const value = 1" });
      // A whole snapshot leaves out what is too large to be source, and
      // what belongs to another repository.
      const everything = await repo.readAllFiles();
      expect(everything).not.toHaveProperty("archive.bin");
      expect(everything).not.toHaveProperty("nested/workflows/other.ts");
      expect(everything["workflows/main.ts"]).toBe("export const value = 1");
    });

    it("refuses paths through symbolic links and any-case .git segments", async () => {
      await fs.symlink("/etc", path.join(repo.repoPath, "outside"));
      await expect(repo.readFile("outside/hosts")).rejects.toThrow(
        "Symbolic links",
      );
      await expect(repo.writeFile("outside/x", "y")).rejects.toThrow(
        "Symbolic links",
      );
      await expect(repo.writeFile(".GIT/config", "x")).rejects.toThrow(".git");
    });

    it("honors hierarchical ignore rules without hiding already tracked files", async () => {
      await repo.writeFile("tracked.ts", "tracked");
      await repo.commit("track file", {
        name: "Test",
        email: "test@example.com",
      });
      await repo.writeFile(".gitignore", "*.ts\ngenerated/\n!keep.ts\n");
      await repo.writeFile("ignored.ts", "skip");
      await repo.writeFile("keep.ts", "keep");
      await repo.writeFile("src/.gitignore", "!local.ts\n");
      await repo.writeFile("src/local.ts", "nested exception");
      await repo.writeFile("generated/huge.ts", "skip directory");
      const files = await repo.readAllFiles();
      expect(files["tracked.ts"]).toBe("tracked");
      expect(files["keep.ts"]).toBe("keep");
      expect(files["src/local.ts"]).toBe("nested exception");
      expect(files["ignored.ts"]).toBeUndefined();
      expect(files["generated/huge.ts"]).toBeUndefined();
    });

    it("diffs changed blobs without loading unchanged large content", async () => {
      await repo.writeFile("unchanged.txt", "unchanged");
      await repo.writeFile("changed.txt", "before");
      const base = await repo.commit("before", {
        name: "Test",
        email: "test@example.com",
      });
      await repo.writeFile("changed.txt", "after");
      const head = await repo.commit("after", {
        name: "Test",
        email: "test@example.com",
      });
      const read = vi.spyOn(repo, "readBlobAtRef");
      expect(await repo.diff({ base, head })).toEqual([
        {
          path: "changed.txt",
          kind: "modified",
          before: "before",
          after: "after",
        },
      ]);
      expect(read.mock.calls.map((call) => call[1])).toEqual([
        "changed.txt",
        "changed.txt",
      ]);
    });

    it("writeFile and readFile round-trip", async () => {
      await repo.writeFile("src/hello.ts", "export const x = 1;");
      const content = await repo.readFile("src/hello.ts");
      expect(content).toBe("export const x = 1;");
    });

    it("writeFile creates nested directories", async () => {
      await repo.writeFile("src/deep/nested/file.ts", "content");
      const content = await repo.readFile("src/deep/nested/file.ts");
      expect(content).toBe("content");
    });

    it("deleteFile removes a file", async () => {
      await repo.writeFile("temp.ts", "data");
      await repo.deleteFile("temp.ts");
      await expect(repo.readFile("temp.ts")).rejects.toThrow();
    });

    it("listFiles returns all non-hidden, non-ignored files", async () => {
      await repo.writeFile("src/a.ts", "a");
      await repo.writeFile("src/b.ts", "b");

      const files = await repo.listFiles();
      expect(files).toContain("src/a.ts");
      expect(files).toContain("src/b.ts");
      expect(files).toContain(".work/project.json");
      // The seeded ignore rules are project content…
      expect(files).toContain(".work/.gitignore");
      // …but the .git directory itself never lists.
      expect(files.some((f) => f === ".git" || f.startsWith(".git/"))).toBe(
        false,
      );
    });

    it("readAllFiles returns a map of path -> content", async () => {
      await repo.writeFile("src/x.ts", "x-content");

      const allFiles = await repo.readAllFiles();
      expect(allFiles["src/x.ts"]).toBe("x-content");
      expect(allFiles[".work/project.json"]).toBeDefined();
    });

    it("rejects paths with ..", async () => {
      await expect(repo.readFile("../escape.ts")).rejects.toThrow(
        "Path traversal",
      );
    });

    it("rejects .git paths", async () => {
      await expect(repo.readFile(".git/config")).rejects.toThrow(
        "Cannot access .git",
      );
    });

    it("rejects absolute paths", async () => {
      await expect(repo.readFile("/etc/passwd")).rejects.toThrow(
        "Absolute paths not allowed",
      );
    });
  });

  describe("git operations", () => {
    it.each([1, 128, 512])("commits %i files in one commit", async (count) => {
      const files = Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `src/file-${index}.ts`,
          `export const value${index} = ${index};\n`,
        ]),
      );
      await Promise.all(
        Object.entries(files).map(([file, content]) =>
          repo.writeFile(file, content),
        ),
      );
      const sha = await repo.commit("Save project files", {
        name: "Test",
        email: "test@test.com",
      });
      expect(await repo.readAllFilesAtRef(sha)).toMatchObject(files);
      expect((await repo.status()).dirty).toBe(false);
    });

    it("preserves executable-bit changes even when file content is unchanged", async () => {
      const author = { name: "Test", email: "test@test.com" };
      await repo.writeFile("script.sh", "#!/bin/sh\necho hello\n");
      await fs.chmod(path.join(repo.repoPath, "script.sh"), 0o644);
      await repo.commit("Baseline", author);
      await fs.chmod(path.join(repo.repoPath, "script.sh"), 0o755);
      const sha = await repo.commit("Make executable", author);
      expect(
        await nativeGit(repo.repoPath, ["ls-tree", sha, "--", "script.sh"]),
      ).toMatch(/^100755 /);
    });

    it("leaves a nested repository's files to that repository", async () => {
      const author = ["-c", "user.name=Test", "-c", "user.email=test@test.com"];
      for (const name of ["one", "two"]) {
        const nested = path.join(repo.repoPath, name);
        await fs.mkdir(nested, { recursive: true });
        await nativeGit(nested, ["init", "--quiet", "--initial-branch=main"]);
        await repo.writeFile(`${name}/src/index.ts`, name);
        await nativeGit(nested, ["add", "-A"]);
        await nativeGit(nested, [...author, "commit", "--quiet", "-m", name]);
      }
      await repo.writeFile("src/own.ts", "own");
      const sha = await repo.commit("Save parent project", {
        name: "Test",
        email: "test@test.com",
      });
      // Git records a nested repository as a link to its commit, never its
      // files or its metadata.
      const files = await repo.readAllFilesAtRef(sha);
      expect(files["src/own.ts"]).toBe("own");
      for (const name of ["one", "two"])
        expect(
          Object.keys(files).some((file) => file.startsWith(`${name}/`)),
        ).toBe(false);
    });

    it("commits additions, modifications, and deletions while excluding ignored files", async () => {
      const author = { name: "Test", email: "test@test.com" };
      await repo.writeFile("src/changed.ts", "before");
      await repo.writeFile("src/deleted.ts", "delete me");
      await repo.commit("Baseline", author);
      const ignore = await repo.readFile(".work/.gitignore");
      await repo.writeFile(".gitignore", `${ignore}\n*.log\n`);
      await repo.writeFile("src/changed.ts", "after");
      await repo.writeFile("src/added.ts", "new");
      await repo.deleteFile("src/deleted.ts");
      await repo.writeFile("src/debug.log", "ignored");
      await repo.writeFile("node_modules/dependency/index.js", "ignored");
      await repo.writeFile(".hidden/file.ts", "hidden");

      const sha = await repo.commit("Save changes", author);
      const files = await repo.readAllFilesAtRef(sha);
      // What Git's ignore rules leave out stays out; a folder whose name
      // starts with a dot is content like any other.
      expect(files).toMatchObject({
        "src/changed.ts": "after",
        "src/added.ts": "new",
        ".hidden/file.ts": "hidden",
      });
      for (const excluded of [
        "src/deleted.ts",
        "src/debug.log",
        "node_modules/dependency/index.js",
      ]) {
        expect(files).not.toHaveProperty(excluded);
      }
    });

    it("limits staging to requested paths and preserves other staged changes", async () => {
      const author = { name: "Test", email: "test@test.com" };
      for (const file of ["selected.ts", "deleted.ts", "outside.ts", "kept.ts"])
        await repo.writeFile(file, "before");
      await repo.commit("Baseline", author);
      await repo.writeFile("selected.ts", "after");
      await repo.writeFile("added.ts", "new");
      await repo.writeFile("outside.ts", "unstaged");
      await repo.writeFile("staged.ts", "already staged");
      await nativeGit(repo.repoPath, ["add", "--", "staged.ts"]);
      await repo.deleteFile("deleted.ts");
      await repo.deleteFile("kept.ts");

      const sha = await repo.commit("Selected changes", author, {
        paths: ["selected.ts", "added.ts", "deleted.ts"],
      });
      const files = await repo.readAllFilesAtRef(sha);
      expect(files).toMatchObject({
        "selected.ts": "after",
        "added.ts": "new",
        "outside.ts": "before",
        "kept.ts": "before",
      });
      expect(files).not.toHaveProperty("deleted.ts");
      // What was staged beside the requested paths stays staged, uncommitted.
      expect(files).not.toHaveProperty("staged.ts");
      expect(
        await nativeGit(repo.repoPath, ["diff", "--cached", "--name-only"]),
      ).toContain("staged.ts");
      expect(await repo.readFile("outside.ts")).toBe("unstaged");
      expect((await repo.status()).dirty).toBe(true);
    });

    it("supports deletion-only and empty path selections", async () => {
      const author = { name: "Test", email: "test@test.com" };
      await repo.writeFile("deleted.ts", "before");
      await repo.commit("Baseline", author);
      await repo.deleteFile("deleted.ts");
      await repo.writeFile("outside.ts", "unstaged");
      const empty = await repo.commit("No selected changes", author, {
        paths: [],
      });
      expect(await repo.readAllFilesAtRef(empty)).toMatchObject({
        "deleted.ts": "before",
      });
      const sha = await repo.commit("Delete selected file", author, {
        paths: ["deleted.ts"],
      });
      const files = await repo.readAllFilesAtRef(sha);
      expect(files).not.toHaveProperty("deleted.ts");
      expect(files).not.toHaveProperty("outside.ts");
    });

    it("commit stages all files and returns a SHA", async () => {
      await repo.writeFile("src/new.ts", "new file");

      const sha = await repo.commit("Add new file", {
        name: "Test",
        email: "test@test.com",
      });

      expect(sha).toMatch(/^[0-9a-f]{40}$/);
    });

    it("log returns commit history", async () => {
      await repo.writeFile("src/change.ts", "v1");
      await repo.commit("First change", {
        name: "Test",
        email: "test@test.com",
      });

      await repo.writeFile("src/change.ts", "v2");
      await repo.commit("Second change", {
        name: "Test",
        email: "test@test.com",
      });

      const commits = await repo.log();
      expect(commits.length).toBeGreaterThanOrEqual(3); // initial + 2
      expect(commits[0]?.message.trim()).toBe("Second change");
      expect(commits[1]?.message.trim()).toBe("First change");
    });

    it("log respects maxCount", async () => {
      await repo.writeFile("src/a.ts", "a");
      await repo.commit("commit a", {
        name: "Test",
        email: "test@test.com",
      });

      const commits = await repo.log({ maxCount: 1 });
      expect(commits).toHaveLength(1);
    });

    it("resolveRef returns a 40-char SHA for HEAD", async () => {
      const sha = await repo.resolveRef("HEAD");
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
    });

    it("resolveRef returns same SHA as latest commit", async () => {
      await repo.writeFile("src/test.ts", "test");
      const commitSha = await repo.commit("test commit", {
        name: "Test",
        email: "test@test.com",
      });

      const headSha = await repo.resolveRef();
      expect(headSha).toBe(commitSha);
    });
  });
});

describe("personal workflow files", () => {
  let directory: string;
  let repo: ProjectRepo;
  const privatePath = ".work/personal/profile-one/workflows/private.ts";

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "personal-workflows-"));
    repo = await new ProjectManager(new FsBackend(directory)).create(
      TENANT,
      PROJECT,
      { name: "private-files" },
    );
    await fs.mkdir(path.dirname(path.join(repo.repoPath, privatePath)), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repo.repoPath, privatePath),
      "export const privateValue = 'not project content';",
    );
  });
  afterEach(async () => {
    await repo.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("excludes personal files from discovery, sandbox source snapshots, and checkpoints", async () => {
    expect(await repo.listFiles()).not.toContain(privatePath);
    expect(await repo.readAllFiles()).not.toHaveProperty(privatePath);
    await repo.writeFile(
      "workflows/src/shared.ts",
      "export const shared = true;",
    );
    const commit = await repo.commit("Save shared work", {
      name: "Test",
      email: "test@example.com",
    });
    const files = await repo.readAllFilesAtRef(commit);
    expect(files["workflows/src/shared.ts"]).toBeDefined();
    expect(files[privatePath]).toBeUndefined();
    expect(
      await fs.readFile(path.join(repo.repoPath, privatePath), "utf8"),
    ).toContain("not project content");
    expect((await repo.status()).dirty).toBe(false);
  });

  it("refuses indexed private files and hides private blobs from historical program reads", async () => {
    await nativeGit(repo.repoPath, ["add", "--force", "--", privatePath]);
    await expect(
      repo.commit("Checkpoint", { name: "Test", email: "test@example.com" }),
    ).rejects.toThrow("Personal files are tracked");
    // Simulate a pre-existing accidental commit made outside the framework.
    await nativeGit(repo.repoPath, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--quiet",
      "-m",
      "Legacy accidental commit",
    ]);
    const sha = (await nativeGit(repo.repoPath, ["rev-parse", "HEAD"])).trim();
    expect(await repo.listFilesAtRef(sha)).not.toContain(privatePath);
    expect(await repo.readAllFilesAtRef(sha)).not.toHaveProperty(privatePath);
    await expect(repo.readBlobAtRef(sha, privatePath)).rejects.toThrow(
      "local-only",
    );
  });

  it("rejects direct project API access, including normalized aliases", async () => {
    for (const candidate of [privatePath, `workflows/../${privatePath}`]) {
      await expect(repo.readFile(candidate)).rejects.toThrow("local-only");
      await expect(repo.writeFile(candidate, "replacement")).rejects.toThrow(
        "local-only",
      );
      await expect(repo.readFileBytes(candidate)).rejects.toThrow("local-only");
    }
  });
});
