import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles } from "../bare-commit.js";
import {
  initManagedRepository,
  nativeGit,
  nativeGitBytes,
} from "../native-git.js";
import { DraftIgnoredPathError, DraftPathError } from "../origin-objects.js";

/**
 * A commit of files written as objects in a bare repository (ADR 0374)
 * keeps what a commit of a checkout kept: an executable stays one, the
 * project's ignore rules keep a path out, and nothing is written through a
 * link or into a nested repository.
 */
describe("a commit of files in a bare repository", () => {
  let repoPath: string;
  let parent: string;
  const author = { name: "Member", email: "member@example.test" };
  const git = (args: readonly string[]) =>
    nativeGit(repoPath, args).then((output) => output.trim());

  beforeEach(async () => {
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "work-bare-commit-"));
    await initManagedRepository({ path: repoPath, bare: true });
    const write = async (content: string) =>
      Buffer.from(
        await nativeGitBytes(
          repoPath,
          ["hash-object", "-w", "--stdin"],
          new TextEncoder().encode(content),
        ),
      )
        .toString("utf8")
        .trim();
    const ignore = await write(".env\nsecrets/\n");
    const script = await write("#!/bin/sh\necho run\n");
    const readme = await write("hello\n");
    const target = await write("readme.md");
    const index = [
      `100644 ${ignore}\t.gitignore`,
      `100755 ${script}\tbin/run.sh`,
      `100644 ${readme}\treadme.md`,
      `120000 ${target}\tdocs`,
      `160000 ${"a".repeat(40)}\tvendor/lib`,
    ].join("\0");
    await nativeGit(repoPath, ["read-tree", "--empty"]);
    await nativeGitBytes(
      repoPath,
      ["update-index", "-z", "--index-info"],
      new TextEncoder().encode(`${index}\0`),
    );
    const tree = await git(["write-tree"]);
    parent = await git([
      "-c",
      "user.name=Seed",
      "-c",
      "user.email=seed@example.test",
      "commit-tree",
      tree,
      "-m",
      "Seed",
    ]);
  });

  afterEach(async () => {
    await fs.rm(repoPath, { recursive: true, force: true });
  });

  const commit = (changes: Record<string, string | null>) =>
    commitFiles({
      repoPath,
      parent,
      changes: Object.entries(changes).map(([file, content]) => ({
        path: file,
        content,
      })),
      message: "Change",
      author,
    });

  it("keeps an executable file executable, and writes a new file as a regular one", async () => {
    const changed = await commit({
      "bin/run.sh": "#!/bin/sh\necho changed\n",
      "bin/new.sh": "#!/bin/sh\n",
    });
    const modes = await git(["ls-tree", "-r", changed, "--", "bin"]);
    expect(modes).toMatch(/^100755 blob [0-9a-f]+\tbin\/run\.sh$/m);
    expect(modes).toMatch(/^100644 blob [0-9a-f]+\tbin\/new\.sh$/m);
    expect(await git(["cat-file", "blob", `${changed}:bin/run.sh`])).toBe(
      "#!/bin/sh\necho changed",
    );
  });

  it("refuses a new path the project's ignore rules keep out, naming it", async () => {
    for (const ignored of [".env", "secrets/key.pem", "node_modules/x/y.js"]) {
      const attempt = commit({ "readme.md": "edited\n", [ignored]: "x" });
      await expect(attempt).rejects.toBeInstanceOf(DraftIgnoredPathError);
      await expect(attempt).rejects.toThrow(ignored);
    }
    // A file the parent already tracks is the project's, ignored or not.
    expect(await commit({ ".gitignore": ".env\n" })).toMatch(/^[0-9a-f]{40}$/);
  });

  it("refuses a link, a path through one, and a nested repository", async () => {
    for (const through of ["docs", "docs/inside.md"])
      await expect(commit({ [through]: "x" })).rejects.toBeInstanceOf(
        DraftPathError,
      );
    await expect(commit({ docs: null })).rejects.toBeInstanceOf(DraftPathError);
    for (const nested of ["vendor/lib", "vendor/lib/file.c"])
      await expect(commit({ [nested]: "x" })).rejects.toBeInstanceOf(
        DraftPathError,
      );
  });
});
