import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { FsRemoteBackend } from "../fs-remote-backend.js";
import { NativeProjectRepo } from "../native-project-repo.js";
import { ProjectManager } from "../project-manager.js";
import { revisionThenPaths } from "../ref-names.js";
import { moveCheckoutBase, pinInMirror } from "../workspace-mirror.js";
import { saveSession, sessionFile } from "./session-saves.js";

/**
 * `git checkout` and `git reset` are given their revision followed by
 * `--`, never `--end-of-options` before it. Git older than 2.43.1 (Debian
 * 12, Ubuntu 22.04 and 24.04, older Xcode) reads that marker as the
 * revision and fails, and Work supports Git from 2.38. A machine with a
 * new Git runs either form, so these tests look at what Git was asked.
 */

const run = promisify(execFile);
const MACHINE_PATH = process.env.PATH ?? "";
const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** Git as a person runs it: not through Work, and never recorded. */
async function other(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Person",
      "-c",
      "user.email=person@example.test",
      ...args,
    ],
    { env: { ...process.env, PATH: MACHINE_PATH } },
  );
  return stdout.trim();
}

describe("a revision given to checkout and reset", () => {
  let directory: string;
  let work: string;
  let first: string;
  let second: string;
  let log: string;

  beforeEach(async () => {
    directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "git-forms-")),
    );
    work = path.join(directory, "work");
    log = path.join(directory, "asked.log");
    await fs.mkdir(work);
    await other(work, ["init", "--quiet", "--initial-branch=main"]);
    await fs.writeFile(path.join(work, "file.txt"), "one\n");
    await other(work, ["add", "-A"]);
    await other(work, ["commit", "--quiet", "-m", "One"]);
    first = await other(work, ["rev-parse", "HEAD"]);
    await other(work, ["branch", "other"]);
    await fs.writeFile(path.join(work, "file.txt"), "two\n");
    await other(work, ["commit", "--quiet", "-a", "-m", "Two"]);
    second = await other(work, ["rev-parse", "HEAD"]);
    // A Git in front of the real one that notes what it is asked, one
    // argument a line and a blank line after each command, and hands it on.
    const recording = path.join(directory, "recording-git");
    const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    await fs.mkdir(recording);
    await fs.writeFile(log, "");
    await fs.writeFile(
      path.join(recording, "git"),
      [
        "#!/bin/sh",
        `{ printf '%s\\n' "$@"; echo; } >> ${quoted(log)}`,
        `PATH=${quoted(MACHINE_PATH)}`,
        "export PATH",
        'exec git "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${recording}${path.delimiter}${MACHINE_PATH}`;
  });

  afterEach(async () => {
    process.env.PATH = MACHINE_PATH;
    await fs.rm(directory, { recursive: true, force: true });
  });

  /**
   * The `checkout` and `reset` commands Work ran since the test began, each
   * from its subcommand on.
   */
  async function asked(): Promise<string[][]> {
    return (await fs.readFile(log, "utf8"))
      .split("\n\n")
      .map((command) => command.split("\n").filter(Boolean))
      .flatMap((command) => {
        const at = command.findIndex(
          (argument) => argument === "checkout" || argument === "reset",
        );
        return at < 0 ? [] : [command.slice(at)];
      });
  }

  it("is followed by `--`, and is refused when it reads as an option", () => {
    expect(revisionThenPaths("main")).toEqual(["main", "--"]);
    expect(revisionThenPaths(first)).toEqual([first, "--"]);
    for (const value of ["-b", "--orphan", "--end-of-options", "main\n-b"])
      expect(() => revisionThenPaths(value)).toThrow(/cannot be passed to Git/);
  });

  it("switches and makes branches in a copy without the marker", async () => {
    const repo = new NativeProjectRepo("project", work, async () => {});
    try {
      await repo.checkout("other");
      expect(await other(work, ["symbolic-ref", "--short", "HEAD"])).toBe(
        "other",
      );
      await repo.checkout();
      expect(await other(work, ["symbolic-ref", "--short", "HEAD"])).toBe(
        "main",
      );
      await repo.createBranch("fresh");
      expect(await other(work, ["symbolic-ref", "--short", "HEAD"])).toBe(
        "fresh",
      );
      expect(await other(work, ["rev-parse", "HEAD"])).toBe(second);
      await repo.createBranch("from-other", "other");
      expect(await other(work, ["symbolic-ref", "--short", "HEAD"])).toBe(
        "from-other",
      );
      expect(await other(work, ["rev-parse", "HEAD"])).toBe(first);
      // A file named like a branch is still not what is checked out.
      await fs.writeFile(path.join(work, "main"), "a file\n");
      await repo.checkout("main");
      expect(await other(work, ["symbolic-ref", "--short", "HEAD"])).toBe(
        "main",
      );
      await expect(repo.checkout("--orphan")).rejects.toThrow(
        /cannot be passed to Git/,
      );
      await expect(repo.createBranch("x", "--orphan")).rejects.toThrow(
        /cannot be passed to Git/,
      );
    } finally {
      await repo.dispose();
    }
    expect(await asked()).toEqual([
      ["checkout", "other", "--"],
      ["checkout", "main", "--"],
      ["checkout", "-b", "fresh"],
      ["checkout", "-b", "from-other", "other", "--"],
      ["checkout", "main", "--"],
    ]);
  });

  it("moves a chat's workspace to a new base without the marker", async () => {
    const mirrorPath = path.join(directory, "mirror.git");
    const pin = `refs/sessions/${SESSION}`;
    const { commit } = await pinInMirror({
      keep: async () => {},
      mirrorPath,
      url: work,
      ref: "main",
      pin,
      history: "whole",
    });
    expect(commit).toBe(second);
    const copy = path.join(directory, "copy");
    await other(directory, ["clone", "--quiet", work, copy]);
    await other(copy, ["reset", "--quiet", "--hard", first]);
    await fs.writeFile(log, "");

    expect(
      await moveCheckoutBase({
        repoPath: copy,
        mirrorPath,
        pin,
        from: first,
        to: second,
        update: "reset",
        history: "whole",
      }),
    ).toEqual({ status: "moved", head: second });
    expect(await fs.readFile(path.join(copy, "file.txt"), "utf8")).toBe(
      "two\n",
    );
    expect(await asked()).toEqual([
      ["reset", "--quiet", "--hard", second, "--"],
    ]);
  });

  it("puts a chat back on a checkpoint without asking Git to check out or reset", async () => {
    const manager = new ProjectManager(
      new FsBackend(path.join(directory, "projects")),
      new FsRemoteBackend(path.join(directory, "origins")),
    );
    const project = await manager.create(TENANT, PROJECT, {
      name: "kept",
      initialFiles: { "file.txt": "kept\n" },
    });
    const main = await project.resolveRef("HEAD");
    await project.dispose();
    const session = {
      tenantId: TENANT,
      projectId: PROJECT,
      sessionId: SESSION,
    };
    await manager.setSessionBase({
      ...session,
      commit: main,
      history: "whole",
    });
    const kept = await manager.sessionCheckpoint(session);
    if (!kept) throw new Error("expected a checkpoint");
    await saveSession({
      manager,
      args: session,
      base: main,
      work: { files: { "file.txt": "changed\n" } },
    });
    expect(
      await sessionFile({ manager, args: session, path: "file.txt" }),
    ).toBe("changed\n");
    await fs.writeFile(log, "");

    await manager.resetSession({ ...session, commit: kept });
    expect(await manager.sessionCheckpoint(session)).toBe(kept);
    expect(
      await sessionFile({ manager, args: session, path: "file.txt" }),
    ).toBe("kept\n");
    // A chat is its ref: going back moves it, and no checkout is touched.
    expect(await asked()).toEqual([]);
  });

  it("is never given after the marker anywhere in the product", async () => {
    const root = path.resolve(import.meta.dirname, "../../../..");
    const offenders: string[] = [];
    let markers = 0;
    for (const group of ["packages", "apps"]) {
      for (const name of await fs.readdir(path.join(root, group))) {
        const source = path.join(root, group, name, "src");
        const files = await fs
          .readdir(source, { recursive: true })
          .catch(() => []);
        for (const file of files) {
          if (!/\.tsx?$/.test(file) || /__tests__|\.test\./.test(file))
            continue;
          const text = await fs.readFile(path.join(source, file), "utf8");
          for (const match of text.matchAll(/"--end-of-options"/g)) {
            markers += 1;
            // The argument list the marker sits in: back to its opening
            // bracket, on to the one that closes it.
            let start = match.index;
            for (let depth = 0; start >= 0; start--) {
              if (text[start] === "]") depth += 1;
              else if (text[start] === "[" && depth-- === 0) break;
            }
            let end = match.index;
            for (let depth = 0; end < text.length; end++) {
              if (text[end] === "[") depth += 1;
              else if (text[end] === "]" && depth-- === 0) break;
            }
            if (/"(?:checkout|reset)"/.test(text.slice(start, end)))
              offenders.push(`${group}/${name}/src/${file}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
    // The search found the argument lists it is meant to look at.
    expect(markers).toBeGreaterThan(20);
  });
});
