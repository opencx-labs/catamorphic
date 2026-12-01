import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FsOriginRepo } from "../fs-remote-backend.js";
import { closeObjectReaders, objectHeader } from "../git-objects.js";
import { initManagedRepository } from "../native-git.js";

/**
 * Looking a ref up in an origin on disk asks the repository's long-lived
 * reader and starts no Git. Every workflow invocation looks up several
 * (which draft, which `main`), so a process for each made a batch start
 * four Git processes an item, each a fork of the whole server process. The
 * answers are the ones `git rev-parse --verify --quiet` gave, as the
 * repository is when asked.
 */

const run = promisify(execFile);
const MACHINE_PATH = process.env.PATH ?? "";
const COMMITS = 8;

/** Git as another process runs it: not through Work, and never counted. */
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

/** What Git itself answers for a name, or null where it names nothing. */
const revParse = (gitdir: string, name: string) =>
  other(gitdir, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    name,
  ]).then(
    (id) => id || null,
    () => null,
  );

describe("a ref looked up in an origin on disk", () => {
  let directory: string;
  let gitdir: string;
  let work: string;
  let origin: FsOriginRepo;
  let commits: string[];
  let log: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "origin-refs-"));
    gitdir = path.join(directory, "origin.git");
    work = path.join(directory, "work");
    log = path.join(directory, "starts.log");
    await initManagedRepository({ path: gitdir, bare: true });
    await fs.mkdir(work);
    await other(work, ["init", "--quiet", "--initial-branch=main"]);
    commits = [];
    for (let index = 0; index < COMMITS; index++) {
      await fs.writeFile(path.join(work, "file.txt"), `${index}\n`);
      await other(work, ["add", "-A"]);
      await other(work, ["commit", "--quiet", "-m", `Commit ${index}`]);
      commits.push(await other(work, ["rev-parse", "HEAD"]));
    }
    await other(work, [
      "push",
      "--quiet",
      gitdir,
      `${commits[0]}:refs/heads/main`,
      `${commits[COMMITS - 1]}:refs/heads/latest`,
    ]);
    origin = new FsOriginRepo(gitdir);
    // A Git in front of the real one that notes each start (its process
    // id and what it was asked) and hands the command on.
    const counting = path.join(directory, "counting-git");
    const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    await fs.mkdir(counting);
    await fs.writeFile(log, "");
    await fs.writeFile(
      path.join(counting, "git"),
      [
        "#!/bin/sh",
        `echo "$$ $*" >> ${quoted(log)}`,
        `PATH=${quoted(MACHINE_PATH)}`,
        "export PATH",
        'exec git "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${counting}${path.delimiter}${MACHINE_PATH}`;
    // An idle reader stops by itself after a few seconds. These tests count
    // starts, so that clock stands still: a slow machine counts the same.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    process.env.PATH = MACHINE_PATH;
    closeObjectReaders(gitdir);
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** Each Git this process started since the test began. */
  async function starts(): Promise<Array<{ pid: number; command: string }>> {
    return (await fs.readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => ({
        pid: Number(line.slice(0, line.indexOf(" "))),
        command: line.slice(line.indexOf(" ") + 1),
      }));
  }

  const commit = (index: number): string => {
    const id = commits[index];
    if (!id) throw new Error(`No commit ${index}`);
    return id;
  };

  it("sees a ref another process moved, packed, deleted or made after the reader started", async () => {
    const main = "refs/heads/main";
    const draft = "refs/work/drafts/person";
    expect(await origin.resolveRef(main)).toBe(commit(0));

    // Moved by a push.
    await other(work, ["push", "--quiet", gitdir, `${commit(1)}:${main}`]);
    expect(await origin.resolveRef(main)).toBe(commit(1));
    // Moved by `git update-ref`.
    await other(gitdir, ["update-ref", main, commit(2)]);
    expect(await origin.resolveRef(main)).toBe(commit(2));
    // Packed, then moved.
    await other(gitdir, ["pack-refs", "--all"]);
    expect(await origin.resolveRef(main)).toBe(commit(2));
    await other(gitdir, ["update-ref", main, commit(3)]);
    expect(await origin.resolveRef(main)).toBe(commit(3));
    // Moved, then packed.
    await other(gitdir, ["update-ref", main, commit(4)]);
    await other(gitdir, ["pack-refs", "--all"]);
    expect(await origin.resolveRef(main)).toBe(commit(4));

    // Made after the reader started, then deleted between two lookups.
    expect(await origin.resolveRef(draft)).toBeNull();
    await other(gitdir, ["update-ref", draft, commit(5)]);
    expect(await origin.resolveRef(draft)).toBe(commit(5));
    await other(gitdir, ["update-ref", "-d", draft]);
    expect(await origin.resolveRef(draft)).toBeNull();
    // The same for one that was packed when it was deleted.
    await other(gitdir, ["update-ref", draft, commit(6)]);
    await other(gitdir, ["pack-refs", "--all"]);
    expect(await origin.resolveRef(draft)).toBe(commit(6));
    await other(gitdir, ["update-ref", "-d", draft]);
    expect(await origin.resolveRef(draft)).toBeNull();

    // A commit that arrived as a pack after the reader started.
    await fs.writeFile(path.join(work, "file.txt"), "packed\n");
    await other(work, ["commit", "--quiet", "-a", "-m", "Packed"]);
    const packed = await other(work, ["rev-parse", "HEAD"]);
    await other(gitdir, ["config", "receive.unpackLimit", "1"]);
    await other(work, ["push", "--quiet", gitdir, `${packed}:${main}`]);
    expect(await origin.resolveRef(main)).toBe(packed);
    // And after every pack it had open was replaced.
    await other(gitdir, ["repack", "-a", "-d", "--quiet"]);
    await other(gitdir, ["prune-packed"]);
    expect(await origin.resolveRef(main)).toBe(packed);

    // One reader answered all of it: every answer above is a long-lived
    // process seeing what another wrote since it started.
    expect((await starts()).map((start) => start.command)).toEqual([
      `-C ${gitdir} cat-file --batch-check`,
    ]);
  });

  it("starts no Git for a lookup after the first, whether the ref is there or not", async () => {
    await origin.resolveRef("refs/heads/main");
    const first = (await starts()).length;
    expect(first).toBe(1);
    for (let round = 0; round < 50; round++) {
      expect(await origin.resolveRef("refs/heads/main")).toBe(commit(0));
      expect(await origin.resolveRef("refs/heads/latest")).toBe(
        commit(COMMITS - 1),
      );
      expect(await origin.resolveRef("HEAD")).toBe(commit(0));
      expect(await origin.resolveRef("refs/work/drafts/person")).toBeNull();
    }
    expect((await starts()).length).toBe(first);
  });

  it("answers what `git rev-parse --verify --quiet` answers", async () => {
    await other(work, ["tag", "-a", "v1", "-m", "Tagged", commit(1)]);
    await other(work, ["push", "--quiet", gitdir, "refs/tags/v1"]);
    const tag = await other(work, ["rev-parse", "refs/tags/v1"]);
    // An annotated tag is its own object: its id, not its commit's.
    expect(tag).not.toBe(commit(1));
    expect(await origin.resolveRef("refs/tags/v1")).toBe(tag);

    const absent = "1".repeat(40);
    // A full id is named back whether or not its object is here.
    expect(await origin.resolveRef(absent)).toBe(absent);
    for (const name of [
      "refs/heads/main",
      "refs/heads/latest",
      "refs/heads/none",
      "refs/work/drafts/person",
      "refs/tags/v1",
      "HEAD",
      // Not a full ref: Git's own search finds the branch, or the tag.
      "main",
      "v1",
      "heads/main",
      "none",
      // A valid ref name that Git reads as the start of an id.
      commit(0).slice(0, 12),
      commit(0),
      absent,
    ])
      expect({ name, id: await origin.resolveRef(name) }).toEqual({
        name,
        id: await revParse(gitdir, name),
      });
  });

  it("refuses a name that is not a ref before any Git reads it, and stays in step", async () => {
    await origin.resolveRef("refs/heads/main");
    const before = (await starts()).length;
    for (const name of [
      "refs/heads/main^{tree}",
      "refs/heads/main^{commit}",
      "refs/heads/main:file.txt",
      "refs/heads/main~1",
      "refs/heads/main@{0}",
      "refs/heads/ma in",
      " refs/heads/main",
      "refs/heads/main ",
      "refs/heads/main\n",
      // Two names to a reader that takes one a line.
      "refs/heads/main\nrefs/heads/latest",
      "refs/heads/main\0",
      "refs/heads/main\trest",
      "-refs/heads/main",
      "--batch-all-objects",
      "",
    ])
      await expect(origin.resolveRef(name)).rejects.toThrow(/Invalid ref/);
    // Nothing was written to the reader: each answer is still its own.
    expect(await origin.resolveRef("refs/heads/latest")).toBe(
      commit(COMMITS - 1),
    );
    expect(await origin.resolveRef("refs/heads/none")).toBeNull();
    expect(await origin.resolveRef("refs/heads/main")).toBe(commit(0));
    expect((await starts()).length).toBe(before);
  });

  it("gives each of many lookups at once its own answer", async () => {
    const expected = new Map<string, string | null>();
    const updates: string[] = [];
    for (let index = 0; index < 40; index++) {
      const id = commit(index % COMMITS);
      expected.set(`refs/heads/branch-${index}`, id);
      expected.set(`refs/heads/absent-${index}`, null);
      updates.push(`${id}:refs/heads/branch-${index}`);
    }
    await other(work, ["push", "--quiet", gitdir, ...updates]);
    // Every name several times, interleaved, all asked before one answer.
    const names = [...expected.keys()];
    const asked = Array.from(
      { length: names.length * 5 },
      (_, index) => names[(index * 7) % names.length] ?? "",
    );
    const answers = await Promise.all(
      asked.map((name) => origin.resolveRef(name)),
    );
    expect(answers).toEqual(asked.map((name) => expected.get(name)));
    expect((await starts()).length).toBe(1);
  });

  it("fails the lookups a reader died with, and starts another for the next", async () => {
    expect((await objectHeader({ gitdir, name: "refs/heads/main" }))?.oid).toBe(
      commit(0),
    );
    const [reader] = await starts();
    if (!reader) throw new Error("No reader was started");
    // The reader's Git is killed, and lookups are asked of it before this
    // process has heard: they are the lookups it died with.
    process.kill(reader.pid, "SIGKILL");
    const died = await Promise.allSettled(
      ["refs/heads/main", "refs/heads/latest", "refs/heads/none"].map((name) =>
        objectHeader({ gitdir, name }),
      ),
    );
    expect(died.map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    // None was answered with another's answer, and the next has a reader.
    expect(
      (await objectHeader({ gitdir, name: "refs/heads/latest" }))?.oid,
    ).toBe(commit(COMMITS - 1));
    expect((await starts()).map((start) => start.command)).toEqual([
      `-C ${gitdir} cat-file --batch-check`,
      `-C ${gitdir} cat-file --batch-check`,
    ]);
  });

  it("answers a ref whose reader died by asking Git itself", async () => {
    await origin.resolveRef("refs/heads/main");
    const [reader] = await starts();
    if (!reader) throw new Error("No reader was started");
    process.kill(reader.pid, "SIGKILL");
    // Never "no such ref" because the reader could not say.
    expect(
      await Promise.all([
        origin.resolveRef("refs/heads/main"),
        origin.resolveRef("refs/heads/latest"),
        origin.resolveRef("refs/heads/none"),
      ]),
    ).toEqual([commit(0), commit(COMMITS - 1), null]);
    const commands = (await starts()).map((start) => start.command);
    expect(
      commands.filter((command) => command.includes("rev-parse")),
    ).toHaveLength(3);
    // The next is asked of a new reader.
    expect(await origin.resolveRef("refs/heads/latest")).toBe(
      commit(COMMITS - 1),
    );
    const after = (await starts()).map((start) => start.command);
    expect(after).toHaveLength(commands.length + 1);
    expect(after.at(-1)).toBe(`-C ${gitdir} cat-file --batch-check`);
  });
});
