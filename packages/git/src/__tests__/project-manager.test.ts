import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles } from "../bare-commit.js";
import { FsBackend } from "../fs-backend.js";
import { FsRemoteBackend } from "../fs-remote-backend.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { nativeGit } from "../native-git.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import {
  GitObjectCache,
  isPublishedCommit,
  OriginObjects,
} from "../origin-objects.js";
import { CommitNotPublishedError, ProjectManager } from "../project-manager.js";
import { saveSession, sessionFile } from "./session-saves.js";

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

/** A folder for an object-store origin's packs on this machine. */
const originCache = () => mkdtempSync(join(tmpdir(), "work-origin-cache-"));

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";

describe("ProjectManager", () => {
  let tmpDir: string;
  let manager: ProjectManager;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-pm-"));
    manager = new ProjectManager(new FsBackend(tmpDir));
  });

  afterEach(async () => {
    await closeOrigins();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("create initializes a repo with only the manifest and an initial commit (ADR 0043)", async () => {
    const repo = await manager.create(TENANT, PROJECT, {
      name: "test-project",
    });

    const files = await repo.listFiles();
    expect(files).toContain(".work/project.json");
    // No eager workspace scaffold: the workflow workspace arrives on demand.
    expect(files).not.toContain("package.json");
    expect(files).not.toContain("contracts/package.json");
    expect(files).not.toContain("workflows/package.json");

    const manifest = JSON.parse(await repo.readFile(".work/project.json"));
    expect(manifest.name).toBe("test-project");
    expect(manifest.defaultEnvironment).toBe("default");
    expect(manifest.environments).toEqual({
      default: {
        description: "Run where this host places work",
        workloads: ["agent", "workflow"],
      },
    });

    const commits = await repo.log();
    expect(commits).toHaveLength(1);
    expect(commits[0]?.message.trim()).toBe("Initial commit");

    await repo.dispose();
  });

  it("discards temporary work without touching a host-mapped project folder", async () => {
    const rootPath = path.join(tmpDir, "user-project");
    const remote = newOrigin({
      cachePath: originCache(),
      store: new InMemoryObjectStore(),
    });
    manager = new ProjectManager(new FsBackend(tmpDir), remote);
    const project = await manager.create(TENANT, PROJECT, {
      name: "P",
      rootPath,
    });
    const head = await project.resolveRef();
    await project.writeFile("draft.txt", "User's uncommitted work");
    const isolated = await manager.openOrigin({
      tenantId: TENANT,
      projectId: PROJECT,
      refs: ["refs/heads/main"],
    });
    const isolatedPath = isolated.repoPath;
    try {
      expect(isolatedPath).not.toBe(rootPath);
      const main = await isolated.resolveRef("refs/heads/main");
      const written = await commitFiles({
        repoPath: isolatedPath,
        parent: main,
        changes: [{ path: "watcher.ts", content: "Temporary source" }],
        message: "Watcher",
        author: { name: "Test", email: "test@example.com" },
      });
      expect((await isolated.readAllFilesAtRef(written))["watcher.ts"]).toBe(
        "Temporary source",
      );
      // Written as objects only: no ref of its own or the origin moved.
      expect(await isolated.resolveRef("refs/heads/main")).toBe(main);
      expect(await project.resolveRef()).toBe(head);
      expect(await project.readFile("draft.txt")).toBe(
        "User's uncommitted work",
      );
      expect(await project.listFiles()).not.toContain("watcher.ts");
    } finally {
      await isolated.dispose();
      await project.dispose();
    }
    await expect(fs.access(isolatedPath)).rejects.toThrow();
  });

  it.each(["filesystem", "object-store"] as const)(
    "opens a published commit as a bare repository that borrows its %s origin (ADR 0366)",
    async (kind) => {
      const remote =
        kind === "filesystem"
          ? new FsRemoteBackend(path.join(tmpDir, "origins"))
          : newOrigin({
              cachePath: originCache(),
              store: new InMemoryObjectStore(),
            });
      manager = new ProjectManager(
        new FsBackend(path.join(tmpDir, "copies")),
        remote,
      );
      const args = { tenantId: TENANT, projectId: PROJECT };
      const created = await manager.create(TENANT, PROJECT, { name: "P" });
      await created.dispose();
      const publish = async (content: string) => {
        const done = await manager.publishFiles({
          ...args,
          files: { "README.md": content },
          message: content.trim(),
          author: { name: "Test", email: "test@example.com" },
        });
        if (done.status !== "deployed") throw new Error("not published");
        return done.commitSha;
      };
      const first = await publish("first\n");
      const second = await publish("second\n");
      // A member's draft is in the same origin, and is not main's.
      const draft = await manager.openDraft({ ...args, externalUserId: "ada" });
      await draft.writeFile("README.md", "draft\n");
      await draft.dispose();
      const drafted = await remote.withOrigin(TENANT, PROJECT, (origin) =>
        origin.resolveRef("refs/work/drafts/ada"),
      );
      expect(drafted).toMatch(/^[0-9a-f]{40}$/);

      const repo = await manager.openPublishedCommit({
        ...args,
        commit: second,
      });
      try {
        // No working tree: a bare repository, with the commit's files only
        // as objects it reads from its origin.
        expect(
          (
            await nativeGit(repo.repoPath, [
              "rev-parse",
              "--is-bare-repository",
            ])
          ).trim(),
        ).toBe("true");
        expect(await fs.readdir(repo.repoPath)).not.toContain("README.md");
        expect(
          await nativeGit(repo.repoPath, ["show", `${second}:README.md`]),
        ).toBe("second\n");
        // Borrowed, not copied: it holds no object of its own.
        const counted = await nativeGit(repo.repoPath, ["count-objects", "-v"]);
        expect(counted).toMatch(/^count: 0$/m);
        expect(counted).toMatch(/^in-pack: 0$/m);
      } finally {
        await repo.dispose();
      }
      await expect(fs.access(repo.repoPath)).rejects.toThrow();
      // A project that follows no repository keeps its whole history, and
      // the answer is ancestry: any commit main reaches, and nothing else
      // the origin holds or not.
      const published = (commit: string) =>
        remote.withOrigin(TENANT, PROJECT, (origin) =>
          isPublishedCommit({ origin, commit }),
        );
      expect(await published(second)).toBe(true);
      expect(await published(first)).toBe(true);
      expect(await published(drafted ?? "")).toBe(false);
      expect(await published("e".repeat(40))).toBe(false);
      expect(
        await remote.withOrigin(
          TENANT,
          "f1e2d3c4-b5a6-7890-dcba-fedcba987655",
          (origin) => isPublishedCommit({ origin, commit: second }),
        ),
      ).toBe(false);
      const earlier = await manager.openPublishedCommit({
        ...args,
        commit: first,
      });
      await earlier.dispose();
      for (const commit of [drafted ?? "", "e".repeat(40)])
        await expect(
          manager.openPublishedCommit({ ...args, commit }),
        ).rejects.toBeInstanceOf(CommitNotPublishedError);
    },
  );

  it.each(["filesystem", "object-store"] as const)(
    "says exactly that a commit of main is published under a rebased commit with an old author date (%s origin)",
    async (kind) => {
      const remote =
        kind === "filesystem"
          ? new FsRemoteBackend(path.join(tmpDir, "origins"))
          : newOrigin({
              cachePath: originCache(),
              store: new InMemoryObjectStore(),
            });
      manager = new ProjectManager(
        new FsBackend(path.join(tmpDir, "copies")),
        remote,
      );
      const args = { tenantId: TENANT, projectId: PROJECT };
      const created = await manager.create(TENANT, PROJECT, { name: "P" });
      await created.dispose();
      const done = await manager.publishFiles({
        ...args,
        files: { "README.md": "first\n" },
        message: "first",
        author: { name: "Test", email: "test@example.com" },
      });
      if (done.status !== "deployed") throw new Error("not published");
      const first = done.commitSha;
      // A commit rebased onto it keeps an author date three days older;
      // its committer date is the rebase's.
      const now = Math.floor(Date.now() / 1000);
      const rebased = await remote.withOrigin(
        TENANT,
        PROJECT,
        async (origin) => {
          const objects = new OriginObjects(origin, new GitObjectCache());
          const tree = (await objects.commit(first)).tree;
          const sha = await origin.writeObject({
            type: "commit",
            data: new TextEncoder().encode(
              `tree ${tree}\nparent ${first}\n` +
                `author Test <test@example.com> ${now - 3 * 86_400} +0000\n` +
                `committer Test <test@example.com> ${now} +0000\n\nRebased\n`,
            ),
          });
          // Then one imported as it was made years ago, both dates old.
          const imported = await origin.writeObject({
            type: "commit",
            data: new TextEncoder().encode(
              `tree ${tree}\nparent ${sha}\n` +
                "author Test <test@example.com> 1577836800 +0000\n" +
                "committer Test <test@example.com> 1577836800 +0000\n\nImported\n",
            ),
          });
          await origin.updateRef({
            ref: "refs/heads/main",
            sha: imported,
            expected: first,
          });
          return sha;
        },
      );
      await remote.withOrigin(TENANT, PROJECT, async (origin) => {
        // Git decides: no date of a commit after it matters.
        expect(await isPublishedCommit({ origin, commit: first })).toBe(true);
        // The walk in this process stops by when a commit was made, which
        // a rebase sets anew.
        expect(
          await new OriginObjects(origin, new GitObjectCache()).isReachable({
            sha: first,
            tips: [rebased],
          }),
        ).toBe(true);
      });
      const repo = await manager.openPublishedCommit({
        ...args,
        commit: first,
      });
      await repo.dispose();
    },
  );

  it("importExisting opens a Git checkout without writing a manifest", async () => {
    const rootPath = path.join(tmpDir, "existing");
    await fs.mkdir(rootPath, { recursive: true });
    await fs.writeFile(path.join(rootPath, "notes.md"), "# Notes\n");
    await nativeGit(rootPath, ["init", "-b", "feature"]);
    await expect(
      manager.create(TENANT, PROJECT, { rootPath, importExisting: true }),
    ).rejects.toThrow("Register the checkout");
    manager = new ProjectManager(
      new FsBackend(tmpDir, async () => rootPath),
      undefined,
      async () => rootPath,
    );

    const repo = await manager.create(TENANT, PROJECT, {
      name: "adopted",
      rootPath,
      importExisting: true,
    });

    const files = await repo.listFiles();
    expect(files).toContain("notes.md");
    expect(files).not.toContain(".work/project.json");
    expect(await repo.readFile("notes.md")).toBe("# Notes\n");

    await repo.dispose();
  });

  it("create with initialFiles includes them in the repo", async () => {
    const repo = await manager.create(TENANT, PROJECT, {
      name: "my-proj",
      initialFiles: {
        "src/main.ts": 'console.log("hello");',
      },
    });

    const content = await repo.readFile("src/main.ts");
    expect(content).toBe('console.log("hello");');

    await repo.dispose();
  });

  it("open returns a repo for an existing project", async () => {
    const created = await manager.create(TENANT, PROJECT);
    await created.dispose();

    const opened = await manager.open(TENANT, PROJECT);
    const files = await opened.listFiles();
    expect(files).toContain(".work/project.json");

    await opened.dispose();
  });

  it("open throws for non-existent project", async () => {
    await expect(manager.open(TENANT, PROJECT)).rejects.toThrow();
  });

  it("delete removes the project", async () => {
    const repo = await manager.create(TENANT, PROJECT);
    await repo.dispose();

    expect(await manager.exists(TENANT, PROJECT)).toBe(true);
    await manager.delete(TENANT, PROJECT);
    expect(await manager.exists(TENANT, PROJECT)).toBe(false);
  });
});

it("moves session checkpoints between machine caches without publishing or mixing sessions", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-session-work-"));
  const remote = newOrigin({
    store: new InMemoryObjectStore(),
    cachePath: originCache(),
  });
  const a = new ProjectManager(new FsBackend(path.join(dir, "a")), remote);
  const b = new ProjectManager(new FsBackend(path.join(dir, "b")), remote);
  const args = {
    tenantId: TENANT,
    projectId: PROJECT,
    sessionId: "session-one",
  };
  const author = { name: "Agent", email: "agent@example.test" };
  try {
    const main = await a.create(TENANT, PROJECT, {
      initialFiles: { "notes.md": "original" },
    });
    const base = await main.resolveRef("HEAD");
    await main.dispose();
    await a.setSessionBase({ ...args, commit: base, history: "whole" });
    await saveSession({
      manager: a,
      args,
      base,
      message: "First turn",
      author,
      work: { files: { "notes.md": "first turn" } },
    });
    expect(await sessionFile({ manager: b, args, path: "notes.md" })).toBe(
      "first turn",
    );
    await saveSession({
      manager: b,
      args,
      base,
      message: "Second turn",
      author,
      work: { files: { "notes.md": "second turn" } },
    });
    expect(await sessionFile({ manager: a, args, path: "notes.md" })).toBe(
      "second turn",
    );
    // Saving a chat publishes nothing of the project's.
    expect(await a.mainCommit({ tenantId: TENANT, projectId: PROJECT })).toBe(
      base,
    );
    // Another chat has nothing of this one's.
    const two = { ...args, sessionId: "session-two" };
    expect(await b.sessionCheckpoint(two)).toBeNull();
    await b.setSessionBase({ ...two, commit: base, history: "whole" });
    expect(await sessionFile({ manager: b, args: two, path: "notes.md" })).toBe(
      "original",
    );
  } finally {
    await closeOrigins();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
