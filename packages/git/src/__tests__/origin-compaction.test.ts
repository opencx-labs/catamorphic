import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckoutRemoteBackend } from "../checkout-remote-backend.js";
import { FsRemoteBackend } from "../fs-remote-backend.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { initManagedRepository, nativeGit } from "../native-git.js";
import { ObjectOriginCache } from "../object-origin-cache.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import type { ObjectStore } from "../object-store.js";
import type { OriginRepo, RemoteBackend } from "../types.js";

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
const DAY = 24 * 60 * 60_000;
const GRACE = DAY;
/** More files than a save stores one by one: such a save is a pack. */
const FILES = 600;

const git = async (cwd: string, args: readonly string[]) =>
  (await nativeGit(cwd, args)).trim();

const person = [
  "-c",
  "user.name=Person",
  "-c",
  "user.email=person@example.test",
];

let temp: string;
/** The store's and compaction's clock: real time plus what a test adds. */
let skew = 0;
const now = () => Date.now() + skew;

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "origin-compaction-"));
  skew = 0;
});

afterEach(async () => {
  await closeOrigins();
  await fs.rm(temp, { recursive: true, force: true });
});

/** A store whose writes and deletes a test can watch and interrupt. */
function watchedStore(inner: ObjectStore = new InMemoryObjectStore({ now })) {
  const hooks: {
    put?: (key: string) => Promise<void> | void;
    delete?: (key: string) => Promise<void> | void;
    get?: (key: string) => Promise<void> | void;
  } = {};
  const store: ObjectStore = {
    get: async (key) => {
      await hooks.get?.(key);
      return inner.get(key);
    },
    has: (key) => inner.has(key),
    put: async (key, data, opts) => {
      await hooks.put?.(key);
      return inner.put(key, data, opts);
    },
    list: (prefix) => inner.list(prefix),
    entries: (prefix) => inner.entries(prefix),
    delete: async (key, opts) => {
      await hooks.delete?.(key);
      return inner.delete(key, opts);
    },
    deleteIfOlder: async (key, before) => {
      await hooks.delete?.(key);
      return inner.deleteIfOlder(key, before);
    },
    deletePrefix: (prefix) => inner.deletePrefix(prefix),
  };
  return { store, inner, hooks };
}

let replicas = 0;
/** A replica: its own cache on its own disk, the same store. */
function replica(input: { store: ObjectStore; bytes?: ObjectStore }) {
  return newOrigin({
    store: input.store,
    ...(input.bytes ? { bytes: input.bytes } : {}),
    cachePath: path.join(temp, `replica-${++replicas}`),
  });
}

const origin = <T>(backend: RemoteBackend, fn: (o: OriginRepo) => Promise<T>) =>
  backend.withOrigin(TENANT, PROJECT, fn);

/** A repository on this machine that commits are made in. */
async function workRepo() {
  const work = path.join(temp, "work");
  await fs.mkdir(work, { recursive: true });
  await git(work, ["init", "--quiet", "--initial-branch=main"]);
  const commit = async (input: {
    files: Record<string, string>;
    message: string;
    /** The commit it stands on; the current one when left out. */
    on?: string;
  }) => {
    if (input.on)
      await git(work, ["checkout", "--quiet", "--detach", input.on]);
    for (const [file, content] of Object.entries(input.files)) {
      await fs.mkdir(path.dirname(path.join(work, file)), { recursive: true });
      await fs.writeFile(path.join(work, file), content);
    }
    await git(work, ["add", "-A"]);
    await git(work, [...person, "commit", "--quiet", "-m", input.message]);
    return git(work, ["rev-parse", "HEAD"]);
  };
  const many = (prefix: string) =>
    Object.fromEntries(
      Array.from({ length: FILES }, (_, index) => [
        `${prefix}/group-${index % 20}/file-${index}.ts`,
        `export const ${prefix.replace(/\W/g, "_")}${index} = "${prefix}-${index}";\n`,
      ]),
    );
  /** The id of `file`'s blob at `commit`. */
  const blob = (commit: string, file: string) =>
    git(work, ["rev-parse", `${commit}:${file}`]);
  return { work, commit, many, blob };
}

/** Store `commit` from `work` in the origin and move `ref` to it. */
async function save(input: {
  backend: RemoteBackend;
  work: string;
  commit: string;
  ref?: string;
}) {
  await origin(input.backend, async (o) => {
    await o.receive({
      repoPath: input.work,
      commit: input.commit,
      ...(input.ref ? { ref: input.ref } : {}),
    });
    if (input.ref) await o.updateRef({ ref: input.ref, sha: input.commit });
  });
}

/**
 * Whether `commit` and everything it reaches can be read on a replica
 * that has nothing on its disk: copied into an empty repository, with no
 * object missing there.
 */
async function readsWhole(backend: RemoteBackend, commit: string) {
  const target = await fs.mkdtemp(path.join(temp, "read-"));
  await initManagedRepository({ path: target, bare: true });
  await origin(backend, (o) => o.send({ repoPath: target, commit }));
  const missing = (
    await git(target, ["rev-list", "--objects", "--missing=print", commit])
  )
    .split("\n")
    .filter((line) => line.startsWith("?"));
  expect(missing).toEqual([]);
}

const holds = (backend: RemoteBackend, sha: string) =>
  origin(backend, (o) => o.hasObject(sha));

const compact = (
  backend: ObjectRemoteBackend | FsRemoteBackend | CheckoutRemoteBackend,
  input: { roots?: readonly string[]; retireAfterMs?: number } = {},
) =>
  backend.compact({
    tenantId: TENANT,
    projectId: PROJECT,
    roots: input.roots ?? [],
    graceMs: GRACE,
    retireAfterMs: input.retireAfterMs ?? 0,
    now,
  });

/** An origin with a large `main` (a pack) and a store to watch. */
async function project() {
  const watched = watchedStore();
  const backend = replica({ store: watched.store });
  await backend.initRemote(TENANT, PROJECT);
  const repo = await workRepo();
  const main = await repo.commit({
    files: { ...repo.many("src"), ".work/project.json": "{}\n" },
    message: "Start",
  });
  await save({
    backend,
    work: repo.work,
    commit: main,
    ref: "refs/heads/main",
  });
  return { ...watched, backend, repo, main };
}

const packsListed = async (store: ObjectStore) =>
  (await store.list(`${TENANT}/${PROJECT}/packs/`)).length;

describe("compacting an object-store origin", () => {
  it("removes a closed chat's objects and keeps main", async () => {
    const { store, backend, repo, main } = await project();
    // One chat saved a large change (a pack), another a small one.
    const large = await repo.commit({
      files: repo.many("generated"),
      message: "Generate",
      on: main,
    });
    const small = await repo.commit({
      files: { "notes.md": "only this chat wrote this\n" },
      message: "Note",
      on: main,
    });
    const smallBlob = await repo.blob(small, "notes.md");
    const largeBlob = await repo.blob(large, "generated/group-0/file-0.ts");
    await save({
      backend,
      work: repo.work,
      commit: large,
      ref: "refs/sessions/a",
    });
    await save({
      backend,
      work: repo.work,
      commit: small,
      ref: "refs/sessions/b",
    });
    expect(await packsListed(store)).toBe(2);
    // Both chats close.
    await origin(backend, async (o) => {
      await o.deleteRef({ ref: "refs/sessions/a" });
      await o.deleteRef({ ref: "refs/sessions/b" });
    });
    skew += 2 * DAY;

    const report = await compact(backend);
    // What it alone wrote one object at a time goes a run later, still
    // unreached and written at the same time.
    skew += DAY;
    await compact(backend);

    expect(report.bytesAfter).toBeLessThan(report.bytesBefore);
    expect(report.packsRetired).toBe(2);
    const fresh = replica({ store });
    expect(await holds(fresh, small)).toBe(false);
    expect(await holds(fresh, smallBlob)).toBe(false);
    expect(await holds(fresh, large)).toBe(false);
    expect(await holds(fresh, largeBlob)).toBe(false);
    await readsWhole(fresh, main);
  });

  it("removes a superseded draft's objects and keeps the draft", async () => {
    const { store, backend, repo, main } = await project();
    const first = await repo.commit({
      files: { "draft.md": "a first draft\n" },
      message: "Draft",
      on: main,
    });
    const firstBlob = await repo.blob(first, "draft.md");
    const ref = "refs/work/drafts/alice";
    await save({ backend, work: repo.work, commit: first, ref });
    // The draft is written again, from main: the first is nobody's now.
    const second = await repo.commit({
      files: { "draft.md": "a second draft\n" },
      message: "Draft again",
      on: main,
    });
    await save({ backend, work: repo.work, commit: second, ref });
    skew += 2 * DAY;

    await compact(backend);
    skew += DAY;
    await compact(backend);

    const fresh = replica({ store });
    expect(await holds(fresh, first)).toBe(false);
    expect(await holds(fresh, firstBlob)).toBe(false);
    await readsWhole(fresh, second);
  });

  describe("keeps what each kind of root reaches", () => {
    const kinds: {
      name: string;
      keep: (input: {
        backend: ObjectRemoteBackend;
        commit: string;
      }) => Promise<{ roots?: string[] }>;
    }[] = [
      {
        name: "a chat's ref",
        keep: async ({ backend, commit }) => {
          await origin(backend, (o) =>
            o.updateRef({ ref: "refs/sessions/chat", sha: commit }),
          );
          return {};
        },
      },
      {
        name: "a branch",
        keep: async ({ backend, commit }) => {
          await origin(backend, (o) =>
            o.updateRef({ ref: "refs/heads/work/feature", sha: commit }),
          );
          return {};
        },
      },
      {
        name: "a draft",
        keep: async ({ backend, commit }) => {
          await origin(backend, (o) =>
            o.updateRef({ ref: "refs/work/drafts/bob", sha: commit }),
          );
          return {};
        },
      },
      {
        name: "a checkpoint or work ref",
        keep: async ({ backend, commit }) => {
          await origin(backend, (o) =>
            o.updateRef({ ref: "refs/work/checkpoints/turn", sha: commit }),
          );
          return {};
        },
      },
      {
        name: "a record that main stood there",
        keep: async ({ backend, commit }) => {
          await origin(backend, (o) => o.recordMain({ commit }));
          return {};
        },
      },
      {
        name: "a record of a history main left",
        keep: async ({ backend, commit }) => {
          await origin(backend, (o) => o.recordMain({ commit, history: true }));
          return {};
        },
      },
      {
        name: "a commit Work recorded elsewhere",
        keep: async ({ commit }) => ({ roots: [commit] }),
      },
    ];
    for (const kind of kinds)
      it(kind.name, async () => {
        const { store, backend, repo, main } = await project();
        const commit = await repo.commit({
          files: { "kept.md": `kept by ${kind.name}\n` },
          message: "Keep",
          on: main,
        });
        // Saved by a chat that closed since: only the root reaches it.
        await save({
          backend,
          work: repo.work,
          commit,
          ref: "refs/sessions/x",
        });
        await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/x" }));
        const { roots } = await kind.keep({ backend, commit });
        skew += 2 * DAY;

        await compact(backend, { roots: roots ?? [] });

        await readsWhole(replica({ store }), commit);
      });
  });

  it("rewrites nothing when nothing changed, and runs again once a chat closes", async () => {
    const { store, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: { "chat.md": "a chat\n" },
      message: "Chat",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/c",
    });
    skew += 2 * DAY;
    expect((await compact(backend)).skipped).toBe(false);
    const epoch = await store.get(`${TENANT}/${PROJECT}/epoch`);
    skew += 2 * DAY;

    const quiet = await compact(backend);

    expect(quiet.skipped).toBe(true);
    expect((await store.get(`${TENANT}/${PROJECT}/epoch`))?.etag).toBe(
      epoch?.etag,
    );
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/c" }));
    expect((await compact(backend)).skipped).toBe(false);
    expect(await holds(replica({ store }), chat)).toBe(false);
    await readsWhole(replica({ store }), main);
  });

  it("keeps a save in flight, whose ref moves after the compaction", async () => {
    const { store, backend, repo, main } = await project();
    skew += 2 * DAY;
    // The save stored its objects, a pack and single ones, and has not
    // moved its ref yet.
    const large = await repo.commit({
      files: repo.many("inflight"),
      message: "Large",
      on: main,
    });
    const small = await repo.commit({
      files: { "small.md": "small\n" },
      message: "Small",
      on: main,
    });
    await save({ backend, work: repo.work, commit: large });
    await save({ backend, work: repo.work, commit: small });

    await compact(backend);
    await origin(backend, async (o) => {
      await o.updateRef({ ref: "refs/sessions/large", sha: large });
      await o.updateRef({ ref: "refs/sessions/small", sha: small });
    });

    const fresh = replica({ store });
    await readsWhole(fresh, large);
    await readsWhole(fresh, small);
  });

  it("keeps a save made while it runs", async () => {
    const { store, hooks, backend, repo, main } = await project();
    const old = await repo.commit({
      files: { "old.md": "old\n" },
      message: "Old",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: old,
      ref: "refs/sessions/old",
    });
    skew += 2 * DAY;
    const other = replica({ store });
    let during: string | null = null;
    // Another replica saves a chat after this one listed what is stored,
    // as it writes its pack.
    hooks.put = async (key) => {
      if (during || !key.includes("/pack-parts/")) return;
      during = await repo.commit({
        files: repo.many("during"),
        message: "During",
        on: old,
      });
      await save({
        backend: other,
        work: repo.work,
        commit: during,
        ref: "refs/sessions/old",
      });
    };

    await compact(backend);
    hooks.put = undefined;

    expect(during).not.toBeNull();
    await readsWhole(replica({ store }), during ?? "");
  });

  it("keeps an object written again since nothing reached it", async () => {
    const { store, backend, repo, main } = await project();
    const commit = await repo.commit({
      files: { "again.md": "the same bytes\n" },
      message: "Again",
      on: main,
    });
    const blob = await repo.blob(commit, "again.md");
    await save({ backend, work: repo.work, commit, ref: "refs/sessions/one" });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/one" }));
    skew += 2 * DAY;
    // A draft writes the same file again; its ref moves after.
    const data = await fs.readFile(path.join(repo.work, "again.md"));
    await origin(backend, (o) => o.writeObject({ type: "blob", data }));

    await compact(backend);

    expect(await holds(replica({ store }), blob)).toBe(true);
  });

  it("lets a reader on another replica finish an old pack", async () => {
    const { store, hooks, backend, main } = await project();
    skew += 2 * DAY;
    const reader = replica({ store });
    let release: () => void = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => {};
    const atPart = new Promise<void>((resolve) => {
      reached = resolve;
    });
    // The reader has listed the old pack and is about to read its part.
    hooks.get = async (key) => {
      if (!key.includes("/pack-parts/")) return;
      hooks.get = undefined;
      reached();
      await paused;
    };
    const reading = readsWhole(reader, main);
    await atPart;

    const report = await compact(backend, { retireAfterMs: DAY });
    expect(report.packsRetired).toBe(1);
    release();

    await reading;
  });

  it("lets a reader that listed packs before it finds the new one", async () => {
    const { store, hooks, backend, main } = await project();
    skew += 2 * DAY;
    const reader = replica({ store });
    let release: () => void = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => {};
    const atManifest = new Promise<void>((resolve) => {
      reached = resolve;
    });
    // The reader listed the packs, and reads the old description after
    // the compaction took it off the list.
    hooks.get = async (key) => {
      if (!key.includes("/packs/")) return;
      hooks.get = undefined;
      reached();
      await paused;
    };
    const reading = readsWhole(reader, main);
    await atManifest;

    await compact(backend, { retireAfterMs: DAY });
    release();

    await reading;
  });

  it("leaves a readable origin when stopped part way, and the next run finishes", async () => {
    const { store, inner, hooks, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: { "chat.md": "a chat\n" },
      message: "Chat",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/c",
    });
    const closed = await repo.commit({
      files: repo.many("closed"),
      message: "Closed",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: closed,
      ref: "refs/sessions/d",
    });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/d" }));
    skew += 2 * DAY;
    // The process stops after the new pack is listed, as it takes the
    // first old one off.
    hooks.delete = (key) => {
      if (key.includes("/packs/")) throw new Error("stopped");
    };

    await expect(compact(backend)).rejects.toThrow("stopped");
    hooks.delete = undefined;
    const fresh = replica({ store });
    await readsWhole(fresh, main);
    await readsWhole(fresh, chat);

    await compact(backend);

    expect(await packsListed(inner)).toBe(1);
    expect(await inner.list(`${TENANT}/${PROJECT}/retired/`)).toEqual([]);
    const after = replica({ store });
    await readsWhole(after, main);
    await readsWhole(after, chat);
    expect(await holds(after, closed)).toBe(false);
  });

  it("leaves only the live pack for a cold boot to install", async () => {
    const { store, hooks, backend, repo, main } = await project();
    for (const name of ["one", "two"]) {
      const commit = await repo.commit({
        files: repo.many(name),
        message: name,
        on: main,
      });
      await save({
        backend,
        work: repo.work,
        commit,
        ref: `refs/sessions/${name}`,
      });
    }
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/two" }));
    expect(await packsListed(store)).toBe(3);
    skew += 2 * DAY;
    await compact(backend);
    const installed: string[] = [];
    hooks.get = (key) => {
      if (key.includes("/packs/")) installed.push(key);
    };

    await readsWhole(replica({ store }), main);

    expect(installed).toHaveLength(1);
  });

  it("renews a cache made before it, before a save", async () => {
    const { store, backend, repo, main } = await project();
    const gone = await repo.commit({
      files: repo.many("gone"),
      message: "Gone",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: gone,
      ref: "refs/sessions/g",
    });
    const other = replica({ store });
    // Another replica installs the chat's pack, then the chat closes.
    await readsWhole(other, gone);
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/g" }));
    skew += 2 * DAY;
    await compact(backend);
    expect(await holds(other, gone)).toBe(true);

    // Its next save asks the store what it holds, not its old cache.
    const next = await repo.commit({
      files: { "next.md": "next\n" },
      message: "Next",
      on: main,
    });
    await save({
      backend: other,
      work: repo.work,
      commit: next,
      ref: "refs/sessions/n",
    });
    // The save brings the cache up to the store in the background (ADR
    // 0383), never in its way.
    await other.warmed(TENANT, PROJECT);

    expect(await holds(other, gone)).toBe(false);
  });
});

/** A copy of `commit` one commit deep, as a code host's branch is taken. */
async function snapshotOf(input: { work: string; commit: string }) {
  await git(input.work, ["branch", "--force", "snapshot-source", input.commit]);
  const snapshot = await fs.mkdtemp(path.join(temp, "snapshot-"));
  await git(temp, [
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    "snapshot-source",
    `file://${input.work}`,
    snapshot,
  ]);
  const commit = async (file: string, content: string) => {
    await fs.writeFile(path.join(snapshot, file), content);
    await git(snapshot, ["add", "-A"]);
    await git(snapshot, [...person, "commit", "--quiet", "-m", `Add ${file}`]);
    return git(snapshot, ["rev-parse", "HEAD"]);
  };
  return { snapshot, commit };
}

/** A replica and the folder its cache is in. */
function replicaWithCache(store: ObjectStore) {
  const backend = replica({ store });
  return {
    backend,
    folder: path.join(temp, `replica-${replicas}`, TENANT, PROJECT),
  };
}

describe("what a replica's cache may answer after a compaction", () => {
  it("stores the shared files of old standalone snapshots once across refill, restart and compaction", async () => {
    const { store, backend, repo, main } = await project();
    const followed = await repo.commit({
      files: { "tracked.txt": "permanent" },
      message: "Follow",
      on: main,
    });
    const base = await snapshotOf({ work: repo.work, commit: followed });
    await save({
      backend,
      work: base.snapshot,
      commit: followed,
      ref: "refs/heads/main",
    });
    await origin(backend, (o) => o.recordMain({ commit: followed }));
    skew += 2 * DAY;
    await compact(backend);
    expect(await packsListed(store)).toBe(1);
    const blob = await repo.blob(followed, "tracked.txt");
    const heads: string[] = [];
    for (const i of [1, 2, 3]) {
      const commit = await repo.commit({
        files: { "review.txt": String(i) },
        message: "Review",
        on: followed,
      });
      const copy = await snapshotOf({ work: repo.work, commit });
      // A checkout saved a second full pack on top of the snapshot.
      const head = i === 3 ? await copy.commit("note.txt", "later") : commit;
      await save({
        backend,
        work: copy.snapshot,
        commit: head,
        ref: `refs/sessions/r${i}`,
      });
      heads.push(head);
    }
    const manifests = await store.list(`${TENANT}/${PROJECT}/packs/`);
    expect(manifests).toHaveLength(4);
    const { backend: reader, folder } = replicaWithCache(store);
    expect(await reader.readyToLend(TENANT, PROJECT)).toBe(false);
    await reader.warmed(TENANT, PROJECT);
    for (const head of heads) await readsWhole(reader, head);
    const generation = (
      await fs.readFile(path.join(folder, "current"), "utf8")
    ).trim();
    const cache = path.join(folder, `${generation}.git`);
    const packDir = path.join(cache, "objects/pack");
    const indexes = (await fs.readdir(packDir)).filter((file) =>
      file.endsWith(".idx"),
    );
    const records = await Promise.all(
      indexes.map((file) =>
        git(cache, ["verify-pack", "-v", path.join(packDir, file)]),
      ),
    );
    expect(records.filter((record) => record.includes(blob))).toHaveLength(1);
    for (const [index, head] of heads.entries()) {
      expect(await git(cache, ["show", `${head}:tracked.txt`])).toBe(
        "permanent",
      );
      expect(await git(cache, ["show", `${head}:review.txt`])).toBe(
        String(index + 1),
      );
    }
    expect(await store.list(`${TENANT}/${PROJECT}/packs/`)).toEqual(manifests);
    await reader.close();
    const restarted = newOrigin({
      store,
      cachePath: path.dirname(path.dirname(folder)),
    });
    for (const head of heads) await readsWhole(restarted, head);
    skew += 2 * DAY;
    await compact(backend);
    await restarted.readyToLend(TENANT, PROJECT);
    await restarted.warmed(TENANT, PROJECT);
    expect(await packsListed(store)).toBe(1);
    for (const head of heads) await readsWhole(restarted, head);
  }, 60000);

  it("keeps a standalone snapshot intact when the only matching tree is a disposable pin", async () => {
    const { store, backend, repo, main } = await project();
    const old = await repo.commit({
      files: { "shared.txt": "kept by another snapshot" },
      message: "Old pin",
      on: main,
    });
    const oldCopy = await snapshotOf({ work: repo.work, commit: old });
    const ref = "refs/sessions/closed";
    await save({ backend, work: oldCopy.snapshot, commit: old, ref });
    const head = await repo.commit({
      files: { "fresh.txt": "new", "shared.txt": "kept by another snapshot" },
      message: "Next pin",
      on: main,
    });
    const copy = await snapshotOf({ work: repo.work, commit: head });
    await save({
      backend,
      work: copy.snapshot,
      commit: head,
      ref: "refs/sessions/fresh",
    });
    const reader = replicaWithCache(store);
    await readsWhole(reader.backend, head);
    await origin(backend, (o) => o.deleteRef({ ref, expected: old }));
    skew += 2 * DAY;
    await compact(backend);
    await reader.backend.readyToLend(TENANT, PROJECT);
    await reader.backend.warmed(TENANT, PROJECT);
    expect(await holds(reader.backend, old)).toBe(false);
    await readsWhole(reader.backend, head);
    expect(
      await holds(reader.backend, await repo.blob(head, "shared.txt")),
    ).toBe(true);
  }, 60_000);

  it("stores again a snapshot a compaction removed, whatever a replica's cache holds", async () => {
    const watched = watchedStore();
    const backend = replica({ store: watched.store });
    await backend.initRemote(TENANT, PROJECT);
    const repo = await workRepo();
    const main = await repo.commit({
      files: { "README.md": "small\n" },
      message: "Start",
    });
    await save({
      backend,
      work: repo.work,
      commit: main,
      ref: "refs/heads/main",
    });
    await repo.commit({
      files: { "pr.md": "one\n" },
      message: "One",
      on: main,
    });
    const head = await repo.commit({
      files: { "pr.md": "two\n" },
      message: "Two",
    });
    // A review chat took the pull request's head as a snapshot, stored one
    // object at a time; another replica read it.
    const taken = await snapshotOf({ work: repo.work, commit: head });
    await save({
      backend,
      work: taken.snapshot,
      commit: head,
      ref: "refs/sessions/review",
    });
    expect(await origin(backend, (o) => o.isBoundary(head))).toBe(true);
    const other = replica({ store: watched.store });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/review" }));
    skew += 2 * DAY;
    await compact(backend);
    skew += DAY;
    // Another replica reads it as the run that removes it begins, so what
    // it gathered is newer than that run and stays in its cache.
    let gathered = false;
    watched.hooks.delete = async () => {
      if (gathered) return;
      gathered = true;
      await readsWhole(other, head);
    };
    await compact(backend);
    watched.hooks.delete = undefined;
    expect(gathered).toBe(true);
    expect(await holds(replica({ store: watched.store }), head)).toBe(false);

    // A new chat on the same head saves through the replica that read it.
    const next = await taken.commit("review.md", "looks good\n");
    await save({
      backend: other,
      work: taken.snapshot,
      commit: next,
      ref: "refs/sessions/again",
    });

    await readsWhole(replica({ store: watched.store }), next);
  });

  it("stores a save once, however many compactions run while it does", async () => {
    const { store, hooks, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: { "chat.md": "a chat's work\n" },
      message: "Chat",
      on: main,
    });
    // Compactions run while the save writes its objects, up to three.
    let running = false;
    let compactions = 0;
    hooks.put = async (key) => {
      if (running || compactions >= 3 || !key.includes("/objects/")) return;
      running = true;
      try {
        skew += DAY;
        await compact(backend);
        compactions++;
      } finally {
        running = false;
      }
    };
    // A compaction writes no single object: each one written is the save's.
    let objects = 0;
    const counting = hooks.put;
    hooks.put = async (key) => {
      if (key.includes("/objects/")) objects++;
      await counting(key);
    };

    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/c",
    });
    hooks.put = undefined;

    expect(compactions).toBeGreaterThan(0);
    // The commit, its folder and its file: once each.
    expect(objects).toBe(3);
    await readsWhole(replica({ store }), chat);
  });

  it("stores a save again when a compaction removed what it took for stored", async () => {
    const { store, hooks, backend, repo, main } = await project();
    // A chat's large commit, stored with its parents (no mark), read by
    // another replica; then the chat closes.
    const kept = await repo.commit({
      files: repo.many("chat"),
      message: "Chat",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: kept,
      ref: "refs/sessions/h",
    });
    const other = replica({ store });
    await readsWhole(other, kept);
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/h" }));
    skew += 2 * DAY;
    // A pull request on that commit, taken one commit deep, is saved
    // through the replica that holds it, while a compaction runs.
    const taken = await snapshotOf({ work: repo.work, commit: kept });
    const next = await taken.commit("review.md", "on the chat's commit\n");
    let compacted = false;
    hooks.put = async (key) => {
      if (
        compacted ||
        !(key.includes("/objects/") || key.includes("/pack-parts/"))
      )
        return;
      compacted = true;
      await compact(backend);
    };

    await save({
      backend: other,
      work: taken.snapshot,
      commit: next,
      ref: "refs/sessions/review",
    });
    hooks.put = undefined;

    expect(compacted).toBe(true);
    await readsWhole(replica({ store }), next);
  });

  it("keeps a replica's cache where it is, and drops only the packs no longer listed", async () => {
    const { store, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: repo.many("chat"),
      message: "Chat",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/c",
    });
    const other = replicaWithCache(store);
    await readsWhole(other.backend, chat);
    const generation = await fs.readFile(
      path.join(other.folder, "current"),
      "utf8",
    );
    const packs = async () =>
      (
        await fs.readdir(
          path.join(
            other.folder,
            `${generation.trim()}.git`,
            "objects",
            "pack",
          ),
        )
      ).filter((name) => name.endsWith(".pack"));
    const before = await packs();
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/c" }));
    skew += 2 * DAY;
    await compact(backend);

    // The replica's next save brings its cache up to the store, in the
    // background (ADR 0383).
    const small = await repo.commit({
      files: { "small.md": "small\n" },
      message: "Small",
      on: main,
    });
    await save({
      backend: other.backend,
      work: repo.work,
      commit: small,
      ref: "refs/sessions/s",
    });
    await other.backend.warmed(TENANT, PROJECT);

    expect(await fs.readFile(path.join(other.folder, "current"), "utf8")).toBe(
      generation,
    );
    const after = await packs();
    // One pack: the compaction's (which may hold exactly what main's did,
    // and so have its name).
    expect(before.length).toBeGreaterThan(1);
    expect(after).toHaveLength(1);
    expect(await holds(other.backend, chat)).toBe(false);
    await readsWhole(other.backend, main);
  });

  it("lends a copy the cache it made the commit readable in", async () => {
    const { store, main } = await project();
    const other = replicaWithCache(store);
    // The cache is made again between making the commit readable and
    // lending it (its pointer lost), as another call on this machine could.
    const reopen = vi
      .spyOn(ObjectOriginCache.prototype, "reopenBelow")
      .mockImplementationOnce(async () => {
        await fs.rm(path.join(other.folder, "current"));
      });
    try {
      const target = await fs.mkdtemp(path.join(temp, "borrower-"));
      await initManagedRepository({ path: target, bare: true });
      await origin(other.backend, (o) =>
        o.send({ repoPath: target, commit: main, borrow: true }),
      );
      expect(
        await git(target, ["rev-list", "--objects", "--missing=print", main]),
      ).not.toMatch(/^\?/m);
    } finally {
      reopen.mockRestore();
    }
  });
});

describe("what a save in flight takes for stored (ADR 0376)", () => {
  /** A chat's commit on `main`, kept only by another chat's pin, in a pack. */
  async function pinnedOnly() {
    const made = await project();
    const { backend, repo, main } = made;
    const chat = await repo.commit({
      files: { "chat.md": "a chat's work\n" },
      message: "Chat",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/x",
    });
    await origin(backend, async (o) => {
      await o.updateRef({
        ref: `refs/work/pins/y/compared/${chat}`,
        sha: chat,
      });
      await o.deleteRef({ ref: "refs/sessions/x" });
    });
    // Past the grace period, the compaction's pack is all that holds it.
    skew += 2 * DAY;
    await compact(backend);
    expect(await made.store.has(`${TENANT}/${PROJECT}/objects/${chat}`)).toBe(
      false,
    );
    return { ...made, chat };
  }

  const holdings = (store: ObjectStore) =>
    store.list(`${TENANT}/${PROJECT}/holding/`);

  it("keeps a commit a save took for stored when the ref that reached it goes before the save's own moves", async () => {
    const { store, backend, repo, chat } = await pinnedOnly();
    // Another chat pins the same commit from a mirror that holds it alone:
    // the origin takes it for stored, since a pin reaches it.
    const taken = await snapshotOf({ work: repo.work, commit: chat });
    await origin(backend, async (o) => {
      await o.receive({
        repoPath: taken.snapshot,
        commit: chat,
        ref: `refs/work/pins/z/compared/${chat}`,
      });
      expect(await holdings(store)).toHaveLength(1);
      // Before its pin is written, the first chat closes and a compaction
      // runs to the end.
      await o.deleteRef({ ref: `refs/work/pins/y/compared/${chat}` });
      await compact(backend);
      await o.updateRef({
        ref: `refs/work/pins/z/compared/${chat}`,
        sha: chat,
      });
    });

    expect(await holdings(store)).toEqual([]);
    await readsWhole(replica({ store }), chat);
  });

  it("removes what a save that stopped took for stored, a grace period on", async () => {
    const { store, backend, main } = await project();
    const key = `${TENANT}/${PROJECT}/holding/left-by-a-save-that-stopped`;
    await store.put(key, new TextEncoder().encode(main));

    await compact(backend);
    expect(await holdings(store)).toEqual([key]);
    skew += 2 * DAY;
    await compact(backend);

    expect(await holdings(store)).toEqual([]);
  });

  it("gathers what a ref names from a pack taken off the list before that pack goes", async () => {
    const { store, backend, chat } = await pinnedOnly();
    // A compaction takes the pack off the list and keeps its parts, while
    // nothing names the commit; then a ref names it again.
    await origin(backend, (o) =>
      o.deleteRef({ ref: `refs/work/pins/y/compared/${chat}` }),
    );
    await compact(backend, { retireAfterMs: DAY });
    await origin(backend, (o) =>
      o.updateRef({ ref: "refs/sessions/again", sha: chat }),
    );

    // A replica that never held that pack compacts, past the delay.
    skew += 2 * DAY;
    await compact(replica({ store }));

    await readsWhole(replica({ store }), chat);
  });

  it("removes no pack it took off the list while a ref names a commit held only there", async () => {
    const { store, hooks, backend, chat } = await pinnedOnly();
    await origin(backend, (o) =>
      o.deleteRef({ ref: `refs/work/pins/y/compared/${chat}` }),
    );
    // Once the run has read its roots, a ref moves to the commit.
    let moved = false;
    hooks.put = async (key) => {
      if (moved || !key.includes("/retired/")) return;
      moved = true;
      await origin(replica({ store }), (o) =>
        o.updateRef({ ref: "refs/sessions/again", sha: chat }),
      );
    };
    await compact(backend);
    hooks.put = undefined;
    expect(moved).toBe(true);

    // The next run gathers it, and only then removes the pack.
    await compact(replica({ store }));
    await readsWhole(replica({ store }), chat);
  });

  it("stops, removing nothing, when a ref names a commit the origin does not hold", async () => {
    const { store, backend, repo, main } = await project();
    const never = await repo.commit({
      files: { "never.md": "never stored\n" },
      message: "Never",
      on: main,
    });
    await origin(backend, (o) =>
      o.updateRef({ ref: "refs/sessions/lost", sha: never }),
    );
    const before = await store.list(`${TENANT}/${PROJECT}/`);
    skew += 2 * DAY;

    await expect(compact(backend)).rejects.toThrow(
      `does not hold ${never.slice(0, 12)} (refs/sessions/lost)`,
    );
    expect(await store.list(`${TENANT}/${PROJECT}/`)).toEqual(before);
  });

  it("stores again a commit a ref names that the store lost", async () => {
    const { store, inner, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: { "chat.md": "a chat's work\n" },
      message: "Chat",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/x",
    });
    // Lost, as before ADR 0376's fixes could lose it: the ref stays.
    await inner.delete(`${TENANT}/${PROJECT}/objects/${chat}`);
    // A review of it, taken one commit deep, through a replica that never
    // read it.
    const taken = await snapshotOf({ work: repo.work, commit: chat });
    const review = await taken.commit("review.md", "looks good\n");
    await save({
      backend: replica({ store }),
      work: taken.snapshot,
      commit: review,
      ref: "refs/sessions/review",
    });

    await readsWhole(replica({ store }), review);
  });

  it("takes for stored a commit one of hundreds of refs reaches", async () => {
    const { store, backend, repo, main } = await project();
    // A chat's work, and three hundred other refs at other commits.
    const chat = await repo.commit({
      files: { "chat.md": "a chat's work\n" },
      message: "Chat",
      on: main,
    });
    const above = await repo.commit({
      files: { "more.md": "more\n" },
      message: "More",
    });
    await save({
      backend,
      work: repo.work,
      commit: above,
      ref: "refs/sessions/x",
    });
    const others: string[] = [];
    await git(repo.work, ["checkout", "--quiet", "--detach", main]);
    for (let index = 0; index < 300; index++) {
      await git(repo.work, [
        ...person,
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        `Other ${index}`,
      ]);
      others.push(await git(repo.work, ["rev-parse", "HEAD"]));
    }
    const last = others[others.length - 1] ?? main;
    await save({
      backend,
      work: repo.work,
      commit: last,
      ref: "refs/heads/other",
    });
    await origin(backend, async (o) => {
      for (const [index, sha] of others.entries())
        await o.updateRef({ ref: `refs/sessions/other-${index}`, sha });
    });
    // A review of the chat's first commit, one commit deep.
    const taken = await snapshotOf({ work: repo.work, commit: chat });
    const review = await taken.commit("review.md", "looks good\n");
    // A replica whose copy of the origin is filled: one filling answers
    // from the store alone, and stores the commit again (ADR 0383).
    const reviewer = replica({ store });
    expect(await reviewer.readyToLend(TENANT, PROJECT)).toBe(false);
    await reviewer.warmed(TENANT, PROJECT);
    await save({
      backend: reviewer,
      work: taken.snapshot,
      commit: review,
      ref: "refs/sessions/review",
    });

    // Held as stored, with its parents: no mark says its history ends.
    expect(await origin(backend, (o) => o.isBoundary(chat))).toBe(false);
    await readsWhole(replica({ store }), review);
  });
});

describe("a save on a cold copy of the origin (ADR 0383)", () => {
  it("never cuts the history of a commit the origin holds whole, whatever a cold save marks", async () => {
    const { store, backend, repo, main } = await project();
    // On main: X, then S, then D, saved by a chat with its whole history:
    // S is held whole, with no mark.
    const x = await repo.commit({
      files: { "x.md": "x\n" },
      message: "X",
      on: main,
    });
    const s = await repo.commit({ files: { "s.md": "s\n" }, message: "S" });
    const d = await repo.commit({ files: { "d.md": "d\n" }, message: "D" });
    await save({ backend, work: repo.work, commit: d, ref: "refs/sessions/d" });
    expect(await origin(backend, (o) => o.isBoundary(s))).toBe(false);

    // A replica just started keeps S, pinned from a copy one commit deep:
    // its copy is cold, so nothing tells it S is held whole.
    const pinned = await snapshotOf({ work: repo.work, commit: s });
    const cold = replica({ store });
    await origin(cold, async (o) => {
      await o.receive({
        repoPath: pinned.snapshot,
        commit: s,
        ref: "refs/work/pins/z/base",
      });
      await o.updateRef({ ref: "refs/work/pins/z/base", sha: s });
    });
    await cold.warmed(TENANT, PROJECT);
    // It marked S as a snapshot.
    expect(await origin(backend, (o) => o.isBoundary(s))).toBe(true);

    // Compactions, a grace period apart and more.
    skew += 2 * DAY;
    await compact(backend);
    skew += 2 * DAY;
    await compact(backend);

    expect(await origin(backend, (o) => o.isBoundary(s))).toBe(false);
    await readsWhole(replica({ store }), d);
    expect(await holds(replica({ store }), x)).toBe(true);
  });
});

describe("what a compaction deletes", () => {
  it("removes an unreached single object only on the next run, if nobody wrote it since", async () => {
    const { store, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: { "one.md": "one\n", "two.md": "two\n" },
      message: "Chat",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/c",
    });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/c" }));
    const one = await repo.blob(chat, "one.md");
    const two = await repo.blob(chat, "two.md");
    skew += 2 * DAY;

    await compact(backend);
    expect(await store.has(`${TENANT}/${PROJECT}/objects/${one}`)).toBe(true);
    // A draft writes `two` again between the runs.
    skew += DAY;
    await origin(backend, (o) =>
      o.writeObject({ type: "blob", data: new TextEncoder().encode("two\n") }),
    );
    skew += 2 * DAY;
    await compact(backend);

    expect(await store.has(`${TENANT}/${PROJECT}/objects/${one}`)).toBe(false);
    expect(await store.has(`${TENANT}/${PROJECT}/objects/${two}`)).toBe(true);
  });

  it("removes nothing unreached on a second run a moment after the first", async () => {
    const { store, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: { "moment.md": "a moment\n" },
      message: "Chat",
      on: main,
    });
    const blob = await repo.blob(chat, "moment.md");
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/c",
    });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/c" }));
    skew += 2 * DAY;
    await compact(backend);
    // Asked again at once, as an operator might.
    await compact(backend);
    expect(await store.has(`${TENANT}/${PROJECT}/objects/${blob}`)).toBe(true);
    skew += DAY;
    await compact(backend);
    expect(await store.has(`${TENANT}/${PROJECT}/objects/${blob}`)).toBe(false);
  });

  it("keeps a single object a save writes again while it deletes", async () => {
    const { store, hooks, backend, repo, main } = await project();
    const chat = await repo.commit({
      files: { "reused.md": "reused\n" },
      message: "Chat",
      on: main,
    });
    const reused = await repo.blob(chat, "reused.md");
    await save({
      backend,
      work: repo.work,
      commit: chat,
      ref: "refs/sessions/c",
    });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/c" }));
    skew += 2 * DAY;
    await compact(backend);
    skew += DAY;
    // As the next run deletes it, a save writes the same file again.
    hooks.delete = async (key) => {
      if (!key.endsWith(reused)) return;
      hooks.delete = undefined;
      await origin(replica({ store }), (o) =>
        o.writeObject({
          type: "blob",
          data: new TextEncoder().encode("reused\n"),
        }),
      );
    };

    await compact(backend);

    expect(await store.has(`${TENANT}/${PROJECT}/objects/${reused}`)).toBe(
      true,
    );
  });

  it("stores again a commit nobody reaches that a replica gathered once", async () => {
    const { store, hooks, backend, repo, main } = await project();
    // A chat's small commit, stored one object at a time, with its parent.
    const kept = await repo.commit({
      files: { "kept.md": "a chat's commit\n" },
      message: "Kept",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: kept,
      ref: "refs/sessions/k",
    });
    const other = replica({ store });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/k" }));
    skew += 2 * DAY;
    await compact(backend);
    skew += 2 * DAY;
    // Another replica gathers it as the run that removes it begins, so
    // what it gathered is newer than that run and stays in its cache.
    let gathered = false;
    hooks.delete = async () => {
      if (gathered) return;
      gathered = true;
      await readsWhole(other, kept);
    };
    await compact(backend);
    hooks.delete = undefined;
    expect(gathered).toBe(true);
    expect(await holds(replica({ store }), kept)).toBe(false);

    // A review of that commit, taken one commit deep, through the replica
    // that gathered it.
    const taken = await snapshotOf({ work: repo.work, commit: kept });
    const next = await taken.commit("review.md", "on the chat's commit\n");
    await save({
      backend: other,
      work: taken.snapshot,
      commit: next,
      ref: "refs/sessions/review",
    });

    await readsWhole(replica({ store }), next);
  });
});

describe("an origin whose bytes are in a store of their own", () => {
  it("reads what the records store kept, and moves it once", async () => {
    const records = new InMemoryObjectStore({ now });
    const bucket = new InMemoryObjectStore({ now });
    // Written before the bucket was configured: everything in Postgres.
    const before = replica({ store: records });
    await before.initRemote(TENANT, PROJECT);
    const repo = await workRepo();
    const main = await repo.commit({
      files: repo.many("src"),
      message: "Start",
    });
    await save({
      backend: before,
      work: repo.work,
      commit: main,
      ref: "refs/heads/main",
    });
    const small = await repo.commit({
      files: { "small.md": "small\n" },
      message: "Small",
    });
    await save({
      backend: before,
      work: repo.work,
      commit: small,
      ref: "refs/heads/main",
    });

    const after = replica({ store: records, bytes: bucket });
    await readsWhole(after, small);
    const moved = await after.moveBytes({
      tenantId: TENANT,
      projectId: PROJECT,
    });
    const again = await after.moveBytes({
      tenantId: TENANT,
      projectId: PROJECT,
    });

    expect(moved.moved).toBeGreaterThan(0);
    expect(again).toEqual({ moved: 0, bytes: 0 });
    const base = `${TENANT}/${PROJECT}`;
    expect(await records.list(`${base}/objects/`)).toEqual([]);
    expect(await records.list(`${base}/pack-parts/`)).toEqual([]);
    expect(await bucket.list(`${base}/pack-parts/`)).not.toEqual([]);
    expect(await bucket.list(`${base}/refs/`)).toEqual([]);
    await readsWhole(replica({ store: records, bytes: bucket }), small);
  });

  it("writes new bytes to the bucket and refs to the records store", async () => {
    const records = new InMemoryObjectStore({ now });
    const bucket = new InMemoryObjectStore({ now });
    const backend = replica({ store: records, bytes: bucket });
    await backend.initRemote(TENANT, PROJECT);
    const repo = await workRepo();
    const main = await repo.commit({
      files: repo.many("src"),
      message: "Start",
    });
    await save({
      backend,
      work: repo.work,
      commit: main,
      ref: "refs/heads/main",
    });
    const base = `${TENANT}/${PROJECT}`;
    expect(await records.list(`${base}/pack-parts/`)).toEqual([]);
    expect(await records.list(`${base}/objects/`)).toEqual([]);
    expect(await bucket.list(`${base}/pack-parts/`)).not.toEqual([]);
    expect(await records.list(`${base}/refs/`)).toEqual([
      `${base}/refs/heads/main`,
    ]);
    expect(await records.list(`${base}/packs/`)).toHaveLength(1);
    skew += 2 * DAY;
    await compact(backend);
    await readsWhole(replica({ store: records, bytes: bucket }), main);
  });
});

describe("compacting an origin on this machine's disk", () => {
  async function fsProject() {
    const backend = new FsRemoteBackend(path.join(temp, "origins"));
    await backend.initRemote(TENANT, PROJECT);
    const repo = await workRepo();
    const main = await repo.commit({
      files: { ...repo.many("src"), ".work/project.json": "{}\n" },
      message: "Start",
    });
    await save({
      backend,
      work: repo.work,
      commit: main,
      ref: "refs/heads/main",
    });
    return { backend, repo, main };
  }

  it("removes a closed chat's objects and keeps every root", async () => {
    const { backend, repo, main } = await fsProject();
    const closed = await repo.commit({
      files: repo.many("closed"),
      message: "Closed",
      on: main,
    });
    const recorded = await repo.commit({
      files: { "recorded.md": "a turn's checkpoint\n" },
      message: "Recorded",
      on: main,
    });
    const drafted = await repo.commit({
      files: { "draft.md": "a draft\n" },
      message: "Drafted",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: closed,
      ref: "refs/sessions/a",
    });
    await save({
      backend,
      work: repo.work,
      commit: recorded,
      ref: "refs/sessions/b",
    });
    await save({
      backend,
      work: repo.work,
      commit: drafted,
      ref: "refs/work/drafts/carol",
    });
    // A small save arrives as loose objects, not a pack.
    const small = await repo.commit({
      files: { "small.md": "a small closed chat\n" },
      message: "Small",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: small,
      ref: "refs/sessions/c",
    });
    await origin(backend, async (o) => {
      await o.deleteRef({ ref: "refs/sessions/a" });
      await o.deleteRef({ ref: "refs/sessions/b" });
      await o.deleteRef({ ref: "refs/sessions/c" });
    });
    // Git judges age by the files' times: the grace period is over.
    skew += 2 * DAY;

    const report = await compact(backend, { roots: [recorded] });

    expect(report.bytesAfter).toBeLessThan(report.bytesBefore);
    expect(await holds(backend, closed)).toBe(false);
    expect(await holds(backend, small)).toBe(false);
    for (const kept of [main, recorded, drafted]) {
      await readsWhole(backend, kept);
    }
    // The roots it named are refs only while it runs.
    expect(
      await origin(backend, (o) => o.listRefs("refs/work/retained/")),
    ).toEqual([]);
  });

  it("waits for a save from its receive to its ref, which an old object may depend on", async () => {
    const { backend, repo, main } = await fsProject();
    const old = await repo.commit({
      files: { "old.md": "old\n" },
      message: "Old",
      on: main,
    });
    await save({
      backend,
      work: repo.work,
      commit: old,
      ref: "refs/sessions/old",
    });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/old" }));
    skew += 2 * DAY;
    let compaction: Promise<unknown> = Promise.resolve();
    await origin(backend, async (o) => {
      // The origin holds it already: Git fetches nothing and makes
      // nothing new, so only the ref below makes it reachable.
      await o.receive({ repoPath: repo.work, commit: old });
      compaction = compact(backend);
      // Time to finish, were it not waiting for this save.
      await Promise.race([
        compaction,
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      await o.updateRef({ ref: "refs/sessions/again", sha: old });
    });
    await compaction;

    await readsWhole(backend, old);
  });

  /** Make every object of the origin on disk look written `days` ago. */
  async function age(days: number) {
    const objects = path.join(
      temp,
      "origins",
      TENANT,
      `${PROJECT}.git`,
      "objects",
    );
    const then = new Date(Date.now() - days * DAY);
    const walk = async (folder: string): Promise<void> => {
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) await walk(file);
        else await fs.utimes(file, then, then);
      }
    };
    await walk(objects);
  }

  it("keeps an old object a save writes again, before its ref moves", async () => {
    const { backend, repo, main } = await fsProject();
    const gone = await repo.commit({
      files: { "again.md": "the same bytes again\n" },
      message: "Gone",
      on: main,
    });
    const blob = await repo.blob(gone, "again.md");
    await save({
      backend,
      work: repo.work,
      commit: gone,
      ref: "refs/sessions/g",
    });
    await origin(backend, (o) => o.deleteRef({ ref: "refs/sessions/g" }));
    await age(3);
    // A draft writes the same file; nothing reaches it until its ref moves.
    const data = await fs.readFile(path.join(repo.work, "again.md"));
    await origin(backend, (o) => o.writeObject({ type: "blob", data }));

    await backend.compact({
      tenantId: TENANT,
      projectId: PROJECT,
      roots: [],
      graceMs: DAY,
    });

    expect(await holds(backend, blob)).toBe(true);
  });

  it("waits for a save that moved a ref, as for one that received", async () => {
    const { backend, main } = await fsProject();
    let compaction: Promise<unknown> = Promise.resolve();
    let finished = false;
    await origin(backend, async (o) => {
      await o.updateRef({ ref: "refs/sessions/moved", sha: main });
      compaction = compact(backend).then(() => {
        finished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // Until this save ends, no phase of it runs.
      expect(finished).toBe(false);
    });
    await compaction;
    expect(finished).toBe(true);
  });

  it("rewrites nothing when nothing changed, with a pack of what nothing reached", async () => {
    const { backend, repo, main } = await fsProject();
    // Written within the grace period and reached by nothing: a cruft pack.
    const young = await repo.commit({
      files: repo.many("young"),
      message: "Young",
      on: main,
    });
    await save({ backend, work: repo.work, commit: young });
    await backend.compact({
      tenantId: TENANT,
      projectId: PROJECT,
      roots: [],
      graceMs: DAY,
    });
    const again = await backend.compact({
      tenantId: TENANT,
      projectId: PROJECT,
      roots: [],
      graceMs: DAY,
    });
    expect(again.skipped).toBe(true);
    expect(await holds(backend, young)).toBe(true);
  });

  it("rewrites nothing when nothing changed since it last ran", async () => {
    const { backend, main } = await fsProject();
    expect((await compact(backend)).skipped).toBe(false);
    const packs = path.join(
      temp,
      "origins",
      TENANT,
      `${PROJECT}.git`,
      "objects",
      "pack",
    );
    const times = async () =>
      Promise.all(
        (await fs.readdir(packs)).map(
          async (name) =>
            `${name} ${(await fs.stat(path.join(packs, name))).mtimeMs}`,
        ),
      );
    const before = await times();

    expect((await compact(backend)).skipped).toBe(true);
    expect(await times()).toEqual(before);
    // A ref that moved is a change.
    await origin(backend, (o) =>
      o.updateRef({ ref: "refs/sessions/new", sha: main }),
    );
    expect((await compact(backend)).skipped).toBe(false);
  });

  it("keeps where an arriving history ends, before its ref moves", async () => {
    const { backend, repo, main } = await fsProject();
    await repo.commit({ files: { "a.md": "one\n" }, message: "One", on: main });
    const tip = await repo.commit({
      files: { "a.md": "two\n" },
      message: "Two",
    });
    // Taken one commit deep: its history ends at it, and the origin lacks
    // its parent.
    const snapshot = path.join(temp, "snapshot");
    await git(temp, [
      "clone",
      "--quiet",
      "--depth",
      "1",
      `file://${repo.work}`,
      snapshot,
    ]);
    await save({ backend, work: snapshot, commit: tip });

    await compact(backend);
    await origin(backend, (o) =>
      o.updateRef({ ref: "refs/sessions/s", sha: tip }),
    );

    expect(await origin(backend, (o) => o.isBoundary(tip))).toBe(true);
    await readsWhole(backend, tip);
  });

  it("keeps a root of a repository that names its objects with SHA-256", async () => {
    const backend = new FsRemoteBackend(path.join(temp, "origins"));
    const gitdir = path.join(temp, "origins", TENANT, `${PROJECT}.git`);
    await initManagedRepository({
      path: gitdir,
      bare: true,
      objectFormat: "sha256",
    });
    const work = path.join(temp, "sha256-work");
    await initManagedRepository({ path: work, objectFormat: "sha256" });
    await fs.writeFile(path.join(work, "a.md"), "a\n");
    await git(work, ["add", "-A"]);
    await git(work, [...person, "commit", "--quiet", "-m", "A"]);
    const commit = await git(work, ["rev-parse", "HEAD"]);
    expect(commit).toHaveLength(64);
    // Stored by a chat that is gone; a turn's checkpoint still names it.
    await git(gitdir, [
      "fetch",
      "--quiet",
      work,
      `${commit}:refs/sessions/gone`,
    ]);
    await git(gitdir, ["update-ref", "-d", "refs/sessions/gone"]);
    skew += 2 * DAY;

    await compact(backend, { roots: [commit] });

    expect(await git(gitdir, ["cat-file", "-t", commit])).toBe("commit");
  });

  it("leaves a SHA-256 root out of an object store, with a warning, and compacts the rest", async () => {
    const { store, backend, main } = await project();
    skew += 2 * DAY;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const report = await compact(backend, { roots: ["a".repeat(64)] });
      expect(report.skipped).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("SHA-256"));
    } finally {
      warn.mockRestore();
    }
    await readsWhole(replica({ store }), main);
  });

  it("never touches a person's own folder", async () => {
    const repo = await workRepo();
    const kept = await repo.commit({
      files: { "mine.md": "mine\n" },
      message: "Mine",
    });
    await repo.commit({ files: { "later.md": "later\n" }, message: "Later" });
    // Nothing reaches the first commit's file once it is amended away.
    await git(repo.work, ["reset", "--quiet", "--hard", "HEAD~1"]);
    await git(repo.work, [
      ...person,
      "commit",
      "--quiet",
      "--amend",
      "-m",
      "Mine, again",
    ]);
    const backend = new CheckoutRemoteBackend(
      async () => repo.work,
      new FsRemoteBackend(path.join(temp, "origins")),
    );
    const before = await git(repo.work, ["count-objects", "-v"]);
    skew += 2 * DAY;

    const report = await compact(backend);

    expect(report.skipped).toBe(true);
    expect(await git(repo.work, ["count-objects", "-v"])).toBe(before);
    expect(await git(repo.work, ["cat-file", "-t", kept])).toBe("commit");
  });

  it("keeps what nothing reaches yet within the grace period", async () => {
    const { backend, repo, main } = await fsProject();
    const inflight = await repo.commit({
      files: { "inflight.md": "not on a ref yet\n" },
      message: "In flight",
      on: main,
    });
    await save({ backend, work: repo.work, commit: inflight });

    await compact(backend);

    expect(await holds(backend, inflight)).toBe(true);
  });
});
