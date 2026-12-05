import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Who asked for a turn on a boundary file, as they ask. */
const turns = vi.hoisted(() => ({
  asked: (_file: string) => {},
}));

vi.mock("../history-boundary.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../history-boundary.js")>();
  return {
    ...actual,
    withBoundaryFile: <T>(file: string, work: () => Promise<T>) => {
      turns.asked(file);
      return actual.withBoundaryFile(file, work);
    },
  };
});

const { FsRemoteBackend } = await import("../fs-remote-backend.js");
const { withBoundaryFile } = await import("../history-boundary.js");
const { initManagedRepository, nativeGit } = await import("../native-git.js");

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";

describe("a bare origin's receive and its boundary file (ADR 0371)", () => {
  let temp: string;

  beforeEach(async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-turn-"));
  });

  afterEach(async () => {
    turns.asked = () => {};
    await fs.rm(temp, { recursive: true, force: true });
  });

  it("takes its turn on the boundary file before Git rewrites it", async () => {
    // A copy with one commit to send.
    const copy = path.join(temp, "copy");
    await initManagedRepository({ path: copy });
    await fs.writeFile(path.join(copy, "a.txt"), "a\n");
    await nativeGit(copy, ["add", "-A"]);
    await nativeGit(copy, [
      "-c",
      "user.name=Member",
      "-c",
      "user.email=member@example.test",
      "commit",
      "--quiet",
      "-m",
      "A",
    ]);
    const commit = (await nativeGit(copy, ["rev-parse", "HEAD"])).trim();
    const backend = new FsRemoteBackend(path.join(temp, "origins"));
    await backend.withOrigin(TENANT, PROJECT, async (origin) => {
      await initManagedRepository({ path: origin.gitdir, bare: true });
      const held = () =>
        nativeGit(origin.gitdir, ["cat-file", "-e", `${commit}^{commit}`]).then(
          () => true,
          () => false,
        );
      const file = path.join(origin.gitdir, "shallow");
      // Something else of this process holds the file's turn (a cure
      // rewriting it), until it is let go.
      let release = () => {};
      const letGo = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holding = withBoundaryFile(file, () => letGo);
      let ask = () => {};
      const asked = new Promise<void>((resolve) => {
        ask = resolve;
      });
      turns.asked = (requested) => {
        if (requested === file) ask();
      };
      const received = origin.receive({ repoPath: copy, commit });
      const first = await Promise.race([
        asked.then(() => "asked for its turn"),
        received.then(() => "fetched"),
      ]);
      expect(first).toBe("asked for its turn");
      // Nothing arrived while the turn was held.
      expect(await held()).toBe(false);
      release();
      await holding;
      await received;
      expect(await held()).toBe(true);
    });
  }, 60_000);
});
