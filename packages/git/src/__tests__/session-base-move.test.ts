import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles } from "../bare-commit.js";
import { initManagedRepository, nativeGit } from "../native-git.js";
import { replayCommits } from "../session-base-move.js";

/**
 * A chat's base moves on the server with no working tree (ADR 0374): each
 * of its commits is replayed by Git's own merge in a bare repository, as a
 * rebase in a checkout would replay it.
 */
describe("replaying a chat's commits onto a new base", () => {
  let repoPath: string;
  const author = { name: "Agent", email: "agent@example.test" };
  const git = (args: readonly string[]) =>
    nativeGit(repoPath, args).then((output) => output.trim());
  const commit = (
    parent: string | null,
    files: Record<string, string | null>,
    message: string,
  ) =>
    commitFiles({
      repoPath,
      parent,
      changes: Object.entries(files).map(([file, content]) => ({
        path: file,
        content,
      })),
      message,
      author,
    });
  const read = (commitId: string, file: string) =>
    git(["cat-file", "blob", `${commitId}:${file}`]);

  let oldBase: string;
  beforeEach(async () => {
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "work-replay-"));
    await initManagedRepository({ path: repoPath, bare: true });
    oldBase = await commit(
      null,
      { "a.txt": "one\ntwo\nthree\n", "b.txt": "bee\n" },
      "Base",
    );
  });

  afterEach(async () => {
    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it("replays each commit with its author and message, in a repository with no working tree", async () => {
    const first = await commit(oldBase, { "c.txt": "sea\n" }, "Add c");
    const second = await commit(
      first,
      { "a.txt": "one\nTWO\nthree\n" },
      "Edit a",
    );
    const newBase = await commit(oldBase, { "b.txt": "BEE\n" }, "Upstream b");
    const moved = await replayCommits({
      repoPath,
      from: oldBase,
      to: newBase,
      start: second,
    });
    if (moved.status !== "moved") throw new Error("expected a move");
    expect(
      await git(["log", "--format=%s|%an|%ae", `${newBase}..${moved.tip}`]),
    ).toBe("Edit a|Agent|agent@example.test\nAdd c|Agent|agent@example.test");
    expect(await git(["log", "-1", "--format=%cn", moved.tip])).toBe("Work");
    expect(await read(moved.tip, "a.txt")).toBe("one\nTWO\nthree");
    expect(await read(moved.tip, "b.txt")).toBe("BEE");
    expect(await read(moved.tip, "c.txt")).toBe("sea");
    expect(await git(["rev-parse", "--is-bare-repository"])).toBe("true");
  });

  it("follows a file the new base renamed, as a rebase does", async () => {
    const edited = await commit(
      oldBase,
      { "a.txt": "one\ntwo\nthree, edited\n" },
      "Edit a",
    );
    const renamed = await commit(
      oldBase,
      { "a.txt": null, "moved/a.txt": "one\ntwo\nthree\n" },
      "Move a",
    );
    const moved = await replayCommits({
      repoPath,
      from: oldBase,
      to: renamed,
      start: edited,
    });
    if (moved.status !== "moved") throw new Error("expected a move");
    expect(await read(moved.tip, "moved/a.txt")).toBe(
      "one\ntwo\nthree, edited",
    );
    await expect(read(moved.tip, "a.txt")).rejects.toThrow();
  });

  it("stops on a clash, naming the files, and keeps nothing", async () => {
    const mine = await commit(
      oldBase,
      { "a.txt": "one\nmine\nthree\n" },
      "Mine",
    );
    const theirs = await commit(
      oldBase,
      { "a.txt": "one\ntheirs\nthree\n" },
      "Theirs",
    );
    expect(
      await replayCommits({ repoPath, from: oldBase, to: theirs, start: mine }),
    ).toEqual({ status: "conflict", files: ["a.txt"] });
  });

  it("drops a commit the new base already holds and keeps one that was empty from the start", async () => {
    const same = await commit(
      oldBase,
      { "b.txt": "BEE\n" },
      "Same as upstream",
    );
    const empty = await commit(same, {}, "Empty on purpose");
    const newBase = await commit(oldBase, { "b.txt": "BEE\n" }, "Upstream b");
    const moved = await replayCommits({
      repoPath,
      from: oldBase,
      to: newBase,
      start: empty,
    });
    if (moved.status !== "moved") throw new Error("expected a move");
    expect(await git(["log", "--format=%s", `${newBase}..${moved.tip}`])).toBe(
      "Empty on purpose",
    );
  });

  it("leaves merge commits out and replays the commits they merged", async () => {
    const left = await commit(oldBase, { "l.txt": "left\n" }, "Left");
    const right = await commit(oldBase, { "r.txt": "right\n" }, "Right");
    const merged = await git([
      "commit-tree",
      `${await commitFiles({ repoPath, parent: left, changes: [{ path: "r.txt", content: "right\n" }], message: "x", author })}^{tree}`,
      "-p",
      left,
      "-p",
      right,
      "-m",
      "Merge",
    ]);
    const newBase = await commit(oldBase, { "n.txt": "new\n" }, "Upstream");
    const moved = await replayCommits({
      repoPath,
      from: oldBase,
      to: newBase,
      start: merged,
    });
    if (moved.status !== "moved") throw new Error("expected a move");
    expect(
      (await git(["log", "--format=%s", `${newBase}..${moved.tip}`]))
        .split("\n")
        .sort(),
    ).toEqual(["Left", "Right"]);
    expect(await read(moved.tip, "l.txt")).toBe("left");
    expect(await read(moved.tip, "r.txt")).toBe("right");
  });
});
