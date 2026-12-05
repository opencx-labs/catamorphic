import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addBoundary, readBoundary } from "../history-boundary.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

describe("the record of where a repository's history ends", () => {
  let directory: string;
  let file: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-"));
    file = path.join(directory, "shallow");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("only grows, sorted as Git keeps it, and says whether anything was added", async () => {
    expect(await addBoundary({ file, commits: [C, A] })).toBe(true);
    expect(await addBoundary({ file, commits: [A] })).toBe(false);
    expect(await addBoundary({ file, commits: [B, C] })).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(`${A}\n${B}\n${C}\n`);
    expect([...(await readBoundary(file))]).toEqual([A, B, C]);
    await expect(
      addBoundary({ file, commits: ["--upload-pack=x"] }),
    ).rejects.toThrow(/not a commit/);
  });

  it("takes over a lock a stopped process left, and says so", async () => {
    await addBoundary({ file, commits: [A] });
    // A process stopped while it held the lock, some minutes ago.
    const lock = `${file}.lock`;
    await fs.writeFile(lock, "half a list");
    const minutesAgo = new Date(Date.now() - 5 * 60_000);
    await fs.utimes(lock, minutesAgo, minutesAgo);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await addBoundary({ file, commits: [B] })).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(`${A}\n${B}\n`);
    expect(warned).toHaveBeenCalledWith(
      expect.stringMatching(/Taking over .*shallow\.lock/),
    );
    await expect(fs.access(lock)).rejects.toThrow();
  });

  it("leaves a lock another process holds now, and asks to be tried again", async () => {
    await addBoundary({ file, commits: [A] });
    const lock = `${file}.lock`;
    await fs.writeFile(lock, "being written");
    await expect(addBoundary({ file, commits: [B] })).rejects.toThrow(
      /Another process is recording .*Try again/,
    );
    // Nothing of the holder's was touched, and nothing was added.
    expect(await fs.readFile(lock, "utf8")).toBe("being written");
    expect(await fs.readFile(file, "utf8")).toBe(`${A}\n`);
    // Once the holder is done, the same call succeeds.
    await fs.rm(lock);
    expect(await addBoundary({ file, commits: [B] })).toBe(true);
  });
});
