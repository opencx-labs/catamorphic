import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  objectContent,
  objectHeader,
  retireObjectReaders,
} from "../git-objects.js";

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "object-readers-"));
});
afterEach(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});

/** Each object's size: a round's answers take many reads of the pipe. */
const SIZE = 64 * 1024;

/** The Git processes reading objects of `repo` now. */
function readersOf(repo: string): number[] {
  return spawnSync("pgrep", ["-f", `${repo} cat-file`], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .map(Number);
}

describe("the readers this process keeps on a repository (ADR 0383)", () => {
  it("answer every question in flight when retired, then exit, and the next goes to a new one", async () => {
    const repo = path.join(temp, "repo");
    await fs.mkdir(repo);
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: repo,
    });
    const ids: string[] = [];
    for (let index = 0; index < 50; index++)
      ids.push(
        execFileSync("git", ["hash-object", "-w", "--stdin"], {
          cwd: repo,
          input: `${String(index).padStart(3, "0")}\n`.repeat(SIZE / 4),
          encoding: "utf8",
        }).trim(),
      );

    // Each round's questions are in flight when the readers are retired,
    // as a cache's renewal does when its packs change.
    const rounds: Promise<Uint8Array | null>[][] = [];
    const retired = new Set<number>();
    for (let round = 0; round < 5; round++) {
      let answered = 0;
      const asked = ids
        .flatMap((id) => [id, id, id, id])
        .map((name) =>
          objectContent({ gitdir: repo, name, size: SIZE }).then((answer) => {
            answered++;
            return answer?.data ?? null;
          }),
        );
      rounds.push(asked);
      // A reader holds them: it has answered one.
      await Promise.race(asked);
      const readers = readersOf(repo);
      expect(readers.length).toBeGreaterThan(0);
      for (const pid of readers) retired.add(pid);
      retireObjectReaders(repo);
      expect(answered).toBeLessThan(asked.length);
    }
    const answers = (
      await Promise.all(rounds.map((r) => Promise.all(r)))
    ).flat();
    expect(answers).toHaveLength(5 * 4 * ids.length);
    expect(answers.every((data) => data?.byteLength === SIZE)).toBe(true);
    // A retired reader exits once it has answered, long before an idle one.
    const left = () => readersOf(repo).filter((pid) => retired.has(pid));
    for (let tries = 0; left().length > 0 && tries < 80; tries++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(left()).toEqual([]);

    const after = await objectHeader({ gitdir: repo, name: ids[0] ?? "" });
    expect(after?.type).toBe("blob");
  });
});
