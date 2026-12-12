import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { objectHeader, retireObjectReaders } from "../git-objects.js";

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "object-readers-"));
});
afterEach(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});

describe("the readers this process keeps on a repository (ADR 0383)", () => {
  it("answer every question in flight when retired, and the next goes to a new one", async () => {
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
          input: `object ${index}\n`,
          encoding: "utf8",
        }).trim(),
      );

    // Questions in flight while the readers are retired, again and again,
    // as a cache's renewal does when its packs change.
    const asked = ids.flatMap((id) => [
      objectHeader({ gitdir: repo, name: id }),
      objectHeader({ gitdir: repo, name: id }),
    ]);
    for (let round = 0; round < 5; round++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      retireObjectReaders(repo);
    }
    const answers = await Promise.all(asked);
    const after = await objectHeader({ gitdir: repo, name: ids[0] ?? "" });

    expect(answers.every((answer) => answer?.type === "blob")).toBe(true);
    expect(after?.type).toBe("blob");
  });
});
