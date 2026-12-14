import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import { ProjectManager } from "../project-manager.js";
import { prepareScratchRoot, scratchRoot } from "../scratch.js";

/** Every origin a test opened: closed, their refills stopped, before its folder goes (ADR 0383). */
const opened: ObjectRemoteBackend[] = [];
function newOrigin(
  opts: ConstructorParameters<typeof ObjectRemoteBackend>[0],
): ObjectRemoteBackend {
  const origin = new ObjectRemoteBackend(opts);
  opened.push(origin);
  return origin;
}
async function closeOrigins(): Promise<void> {
  await Promise.all(opened.splice(0).map((origin) => origin.close()));
}

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";

/**
 * Every operation's temporary repositories and files go in one folder the
 * host names on its data disk (ADR 0374), never the system's temporary
 * folder, which may be memory; what a stopped process left there goes at
 * boot, and nothing else there is touched.
 */
describe("the folder operations work in", () => {
  // Each test file has modules of its own: the root set here is this
  // file's alone.
  const dir = mkdtempSync(path.join(os.tmpdir(), "scratch-test-"));
  afterAll(async () => {
    await closeOrigins();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("removes what operations left at boot and nothing else, and holds a chat's repository while it is read", async () => {
    const root = path.join(dir, "data", "tmp");
    await fs.mkdir(path.join(root, "work-session-left"), { recursive: true });
    await fs.writeFile(path.join(root, "work-save-left"), "half a pack");
    await fs.writeFile(path.join(root, "operator-notes.txt"), "mine");
    await prepareScratchRoot({ directory: root });
    expect((await fs.readdir(root)).sort()).toEqual(["operator-notes.txt"]);
    expect(scratchRoot()).toBe(root);

    const manager = new ProjectManager(
      new FsBackend(path.join(dir, "projects")),
      newOrigin({
        store: new InMemoryObjectStore(),
        cachePath: mkdtempSync(join(tmpdir(), "work-origin-cache-")),
      }),
    );
    const main = await manager.create(TENANT, PROJECT, {
      initialFiles: { "notes.md": "hello\n" },
    });
    const base = await main.resolveRef("HEAD");
    await main.dispose();
    const args = { tenantId: TENANT, projectId: PROJECT, sessionId: "s1" };
    await manager.setSessionBase({ ...args, commit: base, history: "whole" });
    const repo = await manager.openSessionRepository(args);
    expect(path.dirname(repo.repoPath)).toBe(root);
    expect(path.basename(repo.repoPath)).toMatch(/^work-session-/);
    await repo.dispose();
    expect((await fs.readdir(root)).sort()).toEqual(["operator-notes.txt"]);
  });
});
