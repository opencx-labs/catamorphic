import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeObjectReaders, openObjectReader } from "../git-objects.js";
import { nativeGit } from "../native-git.js";
import { NativeProjectRepo } from "../native-project-repo.js";

/**
 * Reading the files of a commit starts a fixed number of Git processes,
 * however many files it holds and whatever they are called. One Git for
 * each file made a read of thirty files cost over a hundred process
 * starts, which a busy machine took tens of seconds over.
 */

const person = [
  "-c",
  "user.name=Person",
  "-c",
  "user.email=person@example.test",
];

const git = async (cwd: string, args: readonly string[]) =>
  (await nativeGit(cwd, args)).trim();

/** Names Git keeps as they are, each a trap for whoever parses its output. */
const ODD_NAMES = [
  // Half an emoji, as the file system and Git keep it.
  "notes/plan �.md",
  // Reads like the first line of an answer from `git cat-file --batch`.
  "notes/a blob 12",
  "notes/0123456789012345678901234567890123456789 blob 3",
  // Reads like an escape, and like a quoted name.
  "notes/back\\nslash.md",
  'notes/"quoted".md',
  "notes/tab\there.md",
  "notes/line\nbreak.md",
  " leading space.md",
];

const ORDINARY = 40;

describe("the files of a commit", () => {
  let directory: string;
  let repoPath: string;
  let repo: NativeProjectRepo;
  let first: string;
  let second: string;
  const contents = new Map<string, string>();

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "snapshot-reads-"));
    repoPath = path.join(directory, "folder");
    await fs.mkdir(repoPath);
    await git(repoPath, ["init", "--quiet", "--initial-branch=main"]);
    contents.clear();
    for (let index = 0; index < ORDINARY; index++)
      contents.set(`src/group-${index % 4}/file-${index}.ts`, `// ${index}\n`);
    for (const [index, name] of ODD_NAMES.entries())
      contents.set(name, `odd ${index}\n`);
    for (const [name, text] of contents) {
      await fs.mkdir(path.dirname(path.join(repoPath, name)), {
        recursive: true,
      });
      await fs.writeFile(path.join(repoPath, name), text);
    }
    await git(repoPath, ["add", "-A"]);
    await git(repoPath, [...person, "commit", "--quiet", "-m", "First"]);
    first = await git(repoPath, ["rev-parse", "HEAD"]);
    for (let index = 0; index < ORDINARY / 2; index++)
      await fs.writeFile(
        path.join(repoPath, `src/group-${index % 4}/file-${index}.ts`),
        `// ${index}, changed\n`,
      );
    await git(repoPath, ["add", "-A"]);
    await git(repoPath, [...person, "commit", "--quiet", "-m", "Second"]);
    second = await git(repoPath, ["rev-parse", "HEAD"]);
    repo = new NativeProjectRepo("project", repoPath, async () => {});
  });

  afterEach(async () => {
    await repo.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  });

  /**
   * Run `work` with a Git in front of the real one that notes each time it
   * is started and hands the command on, and say how many times it was.
   */
  async function gitStarts(work: () => Promise<void>): Promise<number> {
    const machinePath = process.env.PATH ?? "";
    const counting = path.join(directory, "counting-git");
    const log = path.join(directory, "starts.log");
    const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    await fs.mkdir(counting, { recursive: true });
    await fs.writeFile(log, "");
    await fs.writeFile(
      path.join(counting, "git"),
      [
        "#!/bin/sh",
        `echo start >> ${quoted(log)}`,
        `PATH=${quoted(machinePath)}`,
        "export PATH",
        'exec git "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // Readers started before the count would not be counted, nor found.
    closeObjectReaders(repoPath);
    process.env.PATH = `${counting}${path.delimiter}${machinePath}`;
    try {
      await work();
    } finally {
      process.env.PATH = machinePath;
      closeObjectReaders(repoPath);
    }
    return (await fs.readFile(log, "utf8")).split("\n").filter(Boolean).length;
  }

  it("are read whole, whatever they are called, without a Git for each", async () => {
    let files: Record<string, string> = {};
    const starts = await gitStarts(async () => {
      files = await repo.readAllFilesAtRef(first);
    });
    expect(files).toEqual(Object.fromEntries(contents));
    expect(Object.keys(files)).toHaveLength(ORDINARY + ODD_NAMES.length);
    // The commit's id, its listing and one reader: nothing per file.
    expect(starts).toBeLessThanOrEqual(6);
  });

  it("are compared between two commits without a Git for each changed file", async () => {
    let changed = 0;
    const starts = await gitStarts(async () => {
      changed = (await repo.diff({ base: first, head: second })).length;
    });
    expect(changed).toBe(ORDINARY / 2);
    expect(starts).toBeLessThanOrEqual(8);
  });

  it("are read one at a time by any name, and a name that is not there is no file", async () => {
    const starts = await gitStarts(async () => {
      for (const [name, text] of contents)
        expect(
          new TextDecoder().decode(
            (await repo.readBlobAtRef(first, name)) ?? new Uint8Array(),
          ),
        ).toBe(text);
      for (const missing of [
        "notes/gone blob 12",
        "notes/gone\nblob 12",
        "notes/gone\u0000.md",
        "notes/gone �.md",
        // A folder is not a file.
        "notes",
        "src/group-0",
      ])
        expect(await repo.readBlobAtRef(first, missing)).toBeNull();
      // The reader is still in step with what it is asked.
      expect(
        new TextDecoder().decode(
          (await repo.readBlobAtRef(second, "src/group-0/file-0.ts")) ??
            new Uint8Array(),
        ),
      ).toBe("// 0, changed\n");
    });
    // Two readers, and one Git for each name with a line break in it.
    expect(starts).toBeLessThanOrEqual(6);
  });

  it("are still read by one holder of the folder when another is done with it", async () => {
    // Two requests at once open the same project folder, as two chats
    // created together do. Both read through the folder's one reader.
    const other = new NativeProjectRepo("project", repoPath, async () => {});
    const names = [...contents.keys()];
    // The reader is running, so each read below is asked of it at once.
    await repo.readBlobAtRef(first, names[0] ?? "");
    const reading = Promise.all(
      names.map((name) => repo.readBlobAtRef(first, name)),
    );
    // Every read has been asked and none answered: answers need the event
    // loop, and these turns never leave the current one.
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    await other.dispose();
    const read = await reading;
    expect(
      read.map((bytes) => new TextDecoder().decode(bytes ?? undefined)),
    ).toEqual([...contents.values()]);
    // And after it, without a reader that was closed under the folder.
    expect(await repo.readAllFilesAtRef(first)).toEqual(
      Object.fromEntries(contents),
    );
  });

  it("are read by many holders of the folder at once, each done as it finishes", async () => {
    const rounds = Array.from({ length: 30 }, async (_, index) => {
      const holder = new NativeProjectRepo("project", repoPath, async () => {});
      try {
        const name = `src/group-${index % 4}/file-${index}.ts`;
        const [one, all] = await Promise.all([
          holder.readBlobAtRef(first, name),
          holder.readAllFilesAtRef(second),
        ]);
        return [
          new TextDecoder().decode(one ?? undefined),
          Object.keys(all).length,
        ];
      } finally {
        await holder.dispose();
      }
    });
    expect(await Promise.all(rounds)).toEqual(
      Array.from({ length: 30 }, (_, index) => [
        `// ${index}\n`,
        ORDINARY + ODD_NAMES.length,
      ]),
    );
  });

  it("stop being read from a folder that is removed, and from any under it", async () => {
    await repo.readBlobAtRef(first, "src/group-0/file-0.ts");
    const reading = repo.readBlobAtRef(first, "src/group-1/file-1.ts");
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    // The folder above the repository is going: its readers are closed.
    closeObjectReaders(directory);
    await expect(reading).rejects.toThrow("The object reader was closed");
    // A folder beside it with a longer name is another folder.
    await repo.readBlobAtRef(first, "src/group-0/file-0.ts");
    const kept = repo.readBlobAtRef(first, "src/group-1/file-1.ts");
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    closeObjectReaders(`${repoPath}-other`);
    closeObjectReaders(path.join(repoPath, "src"));
    expect(new TextDecoder().decode((await kept) ?? undefined)).toBe("// 1\n");
  });

  it("a name that reads like an answer is not taken for one by the reader", async () => {
    const reader = await openObjectReader({ gitdir: repoPath, contents: true });
    try {
      // Asked together: an answer misread as a header would take the next
      // answer's bytes for its content.
      const [missing, present, alsoMissing, again] = await Promise.all([
        reader.ask(`${first}:notes/gone blob 12`),
        reader.ask(`${first}:notes/a blob 12`),
        reader.ask(`${first}:${"0".repeat(40)} blob 3`),
        reader.ask(`${first}:src/group-0/file-0.ts`),
      ]);
      expect(missing).toBeNull();
      expect(alsoMissing).toBeNull();
      expect(new TextDecoder().decode(present?.data)).toBe("odd 1\n");
      expect(new TextDecoder().decode(again?.data)).toBe("// 0\n");
    } finally {
      reader.stop();
    }
  });
});
