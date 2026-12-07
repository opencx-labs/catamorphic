import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { FsRemoteBackend } from "../fs-remote-backend.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { initManagedRepository, nativeGit } from "../native-git.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import type { ObjectStore } from "../object-store.js";
import { ProjectManager } from "../project-manager.js";
import type { OriginRepo, RemoteBackend } from "../types.js";

/*
 * Compaction never loses what something reaches (ADR 0376), checked over
 * random, reproducible histories: saves that reuse old content, snapshots
 * of pull requests (old ones again), drafts, pins, moves of main and chats
 * closing, with time passing the grace period and a closed chat's lapse,
 * and compactions that let other work run inside their deletions. After
 * every compaction, and every few steps, every ref and every root must be
 * readable whole from a replica that has nothing on its disk.
 */

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const GRACE = DAY;
/** How long a closed chat's commits stay roots (the database's rule). */
const LAPSE = 7 * DAY;
const MEMBERS = ["alice", "bob"];

/** Seeds this suite runs; a failure names its seed and step. */
const STORE_SEEDS = [1, 2, 3];
const DISK_SEEDS = [11, 12];
const STORE_STEPS = 100;
const DISK_STEPS = 90;

const person = [
  "-c",
  "user.name=Person",
  "-c",
  "user.email=person@example.test",
];
const git = async (cwd: string, args: readonly string[]) =>
  (await nativeGit(cwd, args)).trim();

/** A small, seeded generator: the same seed makes the same history. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]): T => {
      const item = items[Math.floor(next() * items.length)];
      if (item === undefined) throw new Error("Nothing to pick from");
      return item;
    },
    between: (low: number, high: number) =>
      low + Math.floor(next() * (high - low + 1)),
  };
}

/**
 * Contents files are written with: enough that some live only in chats
 * that closed, few enough that later saves write them again.
 */
const POOL = Array.from({ length: 40 }, (_, index) =>
  `content ${index}\n`.repeat((index % 7) + 1),
);

/** Run `body` in a folder of its own, removed after: seeds run at once. */
async function inFolder<T>(body: (temp: string) => Promise<T>): Promise<T> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "compaction-stress-"));
  try {
    return await body(temp);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

interface Chat {
  id: string;
  tip: string | null;
  /** A review's commit is in its snapshot only: it takes no more saves. */
  review?: true;
  /** Every commit it saved: its turns' checkpoints, the database's roots. */
  checkpoints: string[];
  closedAt: number | null;
}

/** The world a history runs in: a work repository and what Work recorded. */
async function world(input: { seed: number; now: () => number; temp: string }) {
  const { temp } = input;
  const rng = random(input.seed);
  const work = path.join(temp, "work");
  await fs.mkdir(work, { recursive: true });
  await git(work, ["init", "--quiet", "--initial-branch=main"]);
  await fs.writeFile(path.join(work, "README.md"), "start\n");
  await git(work, ["add", "-A"]);
  await git(work, [...person, "commit", "--quiet", "-m", "Start"]);
  const start = await git(work, ["rev-parse", "HEAD"]);
  const chats: Chat[] = [];
  let made = 0;
  /** What each commit wrote, so a later one can write it again. */
  const wrote = new Map<string, string[]>();
  /** Contents only closed chats wrote: what a compaction may remove. */
  const closedContents: string[] = [];
  /** A content, often one only closed chats had: old files come back. */
  const content = () =>
    closedContents.length > 0 && rng.chance(0.6)
      ? rng.pick(closedContents)
      : rng.pick(POOL);
  /** A commit on `on`, changing a few files to contents of the pool. */
  const commit = async (on: string, bulk = false) => {
    await git(work, ["checkout", "--quiet", "--detach", on]);
    const files = bulk ? 560 : rng.between(1, 3);
    for (let index = 0; index < files; index++) {
      const file = bulk
        ? `bulk-${made}/file-${index}.md`
        : `f${rng.between(0, 7)}.md`;
      await fs.mkdir(path.dirname(path.join(work, file)), { recursive: true });
      await fs.writeFile(
        path.join(work, file),
        bulk ? `bulk ${made} ${index}\n` : content(),
      );
    }
    await git(work, ["add", "-A"]);
    await git(work, [
      ...person,
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      `Commit ${++made}`,
    ]);
    const sha = await git(work, ["rev-parse", "HEAD"]);
    wrote.set(
      sha,
      await Promise.all(
        (
          await git(work, [
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "-r",
            sha,
          ])
        )
          .split("\n")
          .filter((file) => file && !file.startsWith("bulk-"))
          .map((file) =>
            fs.readFile(path.join(work, file), "utf8").catch(() => ""),
          ),
      ),
    );
    return sha;
  };
  /** A copy of `commit` one commit deep, as a code host's branch is taken. */
  const snapshotOf = async (head: string) => {
    await git(work, ["branch", "--force", "taken", head]);
    const snapshot = await fs.mkdtemp(path.join(temp, "snapshot-"));
    await git(temp, [
      "clone",
      "--quiet",
      "--depth",
      "1",
      "--branch",
      "taken",
      `file://${work}`,
      snapshot,
    ]);
    await fs.writeFile(path.join(snapshot, "review.md"), content());
    await git(snapshot, ["add", "-A"]);
    await git(snapshot, [
      ...person,
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "Review",
    ]);
    return { snapshot, commit: await git(snapshot, ["rev-parse", "HEAD"]) };
  };
  /** Pull requests' heads a code host serves, old ones included. */
  const heads: string[] = [];
  /** A chat closed: what it wrote may now be nobody's. */
  const closed = (chat: Chat) => {
    for (const commit of chat.checkpoints)
      for (const written of wrote.get(commit) ?? [])
        if (written) closedContents.push(written);
  };
  /** A chat, often a closed one: what was written long ago comes back. */
  const someChat = () => {
    const closedOnes = chats.filter((chat) => chat.closedAt !== null);
    return closedOnes.length > 0 && rng.chance(0.6)
      ? rng.pick(closedOnes)
      : rng.pick(chats);
  };
  /** What Work's database names: chats' checkpoints, within their lapse. */
  const roots = () =>
    chats.flatMap((chat) =>
      chat.closedAt === null || input.now() - chat.closedAt < LAPSE
        ? chat.checkpoints
        : [],
    );
  /** The roots to read back: a chat's newest checkpoint reaches the rest. */
  const newestRoots = () =>
    chats.flatMap((chat) =>
      (chat.closedAt === null || input.now() - chat.closedAt < LAPSE) &&
      chat.checkpoints.length > 0
        ? [chat.checkpoints[chat.checkpoints.length - 1] ?? ""]
        : [],
    );
  return {
    rng,
    work,
    start,
    chats,
    commit,
    snapshotOf,
    heads,
    roots,
    newestRoots,
    closed,
    someChat,
  };
}

/** Every ref the origin has, read through `origin`. */
async function allRefs(origin: OriginRepo): Promise<string[]> {
  const tips: string[] = [];
  for (const prefix of ["refs/heads/", "refs/sessions/", "refs/work/"])
    for (const { sha } of await origin.listRefs(prefix)) tips.push(sha);
  return tips;
}

/**
 * Whether every commit in `commits`, and everything it reaches, is read
 * whole through `backend`: lent to an empty repository, with nothing
 * missing there.
 */
async function readsWhole(input: {
  backend: RemoteBackend;
  commits: readonly string[];
  where: string;
  temp: string;
}) {
  const { temp } = input;
  const target = await fs.mkdtemp(path.join(temp, "read-"));
  await initManagedRepository({ path: target, bare: true });
  const unique = [...new Set(input.commits)];
  try {
    await input.backend.withOrigin(TENANT, PROJECT, async (origin) => {
      for (const commit of unique)
        await origin.send({ repoPath: target, commit, borrow: true });
    });
    if (unique.length === 0) return;
    const missing = (
      await git(target, ["rev-list", "--objects", "--missing=print", ...unique])
    )
      .split("\n")
      .filter((line) => line.startsWith("?"));
    expect(missing, input.where).toEqual([]);
  } catch (error) {
    throw new Error(
      `${input.where}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await fs.rm(target, { recursive: true, force: true });
  }
}

describe("compacting an object-store origin, over random histories", () => {
  for (const seed of STORE_SEEDS)
    it.concurrent(
      `never loses what a ref or a root reaches (seed ${seed})`,
      () =>
        inFolder(async (temp) => {
          let skew = 0;
          const now = () => Date.now() + skew;
          const inner = new InMemoryObjectStore({ now });
          // The compaction's own calls, and nothing else, may let other work
          // run before them: inside its deletions, between its steps.
          const compacting = new AsyncLocalStorage<boolean>();
          let interleave: (deleting: boolean) => Promise<void> = async () => {};
          const pause = async (deleting: boolean) => {
            if (compacting.getStore()) await interleave(deleting);
          };
          const store: ObjectStore = {
            get: (key) => inner.get(key),
            has: (key) => inner.has(key),
            put: async (key, data, opts) => {
              await pause(false);
              return inner.put(key, data, opts);
            },
            list: (prefix) => inner.list(prefix),
            entries: (prefix) => inner.entries(prefix),
            delete: async (key, opts) => {
              await pause(true);
              return inner.delete(key, opts);
            },
            deleteIfOlder: async (key, before) => {
              await pause(true);
              return inner.deleteIfOlder(key, before);
            },
            deletePrefix: (prefix) => inner.deletePrefix(prefix),
          };
          let made = 0;
          const replica = () => {
            const name = `replica-${++made}`;
            const backend = new ObjectRemoteBackend({
              store,
              cachePath: path.join(temp, name, "cache"),
            });
            return {
              backend,
              manager: new ProjectManager(
                new FsBackend(path.join(temp, name, "copies")),
                backend,
              ),
            };
          };
          const replicas = [replica(), replica(), replica()];
          const w = await world({ seed, now, temp });
          const first = replicas[0];
          if (!first) throw new Error("No replica");
          await first.backend.initRemote(TENANT, PROJECT);
          await first.backend.withOrigin(TENANT, PROJECT, async (origin) => {
            await origin.receive({ repoPath: w.work, commit: w.start });
            await origin.updateRef({ ref: "refs/heads/main", sha: w.start });
          });
          const resolve = (ref: string) =>
            first.backend.withOrigin(TENANT, PROJECT, (origin) =>
              origin.resolveRef(ref),
            );

          const save = async (input: {
            on: { backend: ObjectRemoteBackend };
            repoPath: string;
            commit: string;
            ref: string;
          }) => {
            const expected = await resolve(input.ref);
            await input.on.backend.withOrigin(
              TENANT,
              PROJECT,
              async (origin) => {
                await origin.receive({
                  repoPath: input.repoPath,
                  commit: input.commit,
                  ref: input.ref,
                });
                await origin.updateRef({
                  ref: input.ref,
                  sha: input.commit,
                  expected,
                });
              },
            );
          };
          const openChats = () =>
            w.chats.filter((chat) => chat.closedAt === null);

          /** One step of work a person or an automation does. */
          const act = async (step: string): Promise<string> => {
            const on = w.rng.pick(replicas);
            const roll = w.rng.between(0, 99);
            if (roll < 30) {
              // A chat's turn: new or open chat, a commit on its tip, saved.
              const saving = openChats().filter((chat) => !chat.review);
              const chat =
                saving.length > 0 && w.rng.chance(0.7)
                  ? w.rng.pick(saving)
                  : (() => {
                      const created: Chat = {
                        id: `chat-${w.chats.length}`,
                        tip: null,
                        checkpoints: [],
                        closedAt: null,
                      };
                      w.chats.push(created);
                      return created;
                    })();
              const main = (await resolve("refs/heads/main")) ?? w.start;
              const commit = await w.commit(
                chat.tip ?? main,
                w.rng.chance(0.04),
              );
              await save({
                on,
                repoPath: w.work,
                commit,
                ref: `refs/sessions/${chat.id}`,
              });
              chat.tip = commit;
              chat.checkpoints.push(commit);
              if (w.rng.chance(0.3)) w.heads.push(commit);
              return `${step} save ${chat.id}`;
            }
            if (roll < 45 && w.heads.length > 0) {
              // A review of a pull request, often an old one: taken one commit
              // deep, saved as a new chat.
              const owner = w.someChat();
              const head =
                owner.checkpoints.length > 0 &&
                !owner.review &&
                w.rng.chance(0.5)
                  ? w.rng.pick(owner.checkpoints)
                  : w.rng.pick(w.heads);
              const taken = await w.snapshotOf(head);
              const chat: Chat = {
                id: `chat-${w.chats.length}`,
                tip: taken.commit,
                checkpoints: [taken.commit],
                closedAt: null,
                review: true,
              };
              w.chats.push(chat);
              await save({
                on,
                repoPath: taken.snapshot,
                commit: taken.commit,
                ref: `refs/sessions/${chat.id}`,
              });
              await fs.rm(taken.snapshot, { recursive: true, force: true });
              return `${step} review ${head.slice(0, 8)} as ${chat.id}`;
            }
            if (roll < 50 && w.chats.length > 0) {
              // A replica reads a chat's commit for an operation, open or long
              // closed: what it gathers stays in its cache.
              const chat = w.someChat();
              const tip = chat.tip;
              if (tip) {
                const target = await fs.mkdtemp(path.join(temp, "operation-"));
                await initManagedRepository({ path: target, bare: true });
                await on.backend
                  .withOrigin(TENANT, PROJECT, (origin) =>
                    origin.send({
                      repoPath: target,
                      commit: tip,
                      borrow: true,
                    }),
                  )
                  .catch(() => {});
                await fs.rm(target, { recursive: true, force: true });
              }
              return `${step} read ${chat.id}`;
            }
            if (roll < 60) {
              // A member's draft, one object at a time.
              const draft = await on.manager.openDraft({
                tenantId: TENANT,
                projectId: PROJECT,
                externalUserId: w.rng.pick(MEMBERS),
              });
              await draft.writeFile(
                `notes/n${w.rng.between(0, 4)}.md`,
                w.rng.pick(POOL),
              );
              await draft.dispose();
              return `${step} draft`;
            }
            if (roll < 66 && openChats().length > 0) {
              // A pin of another open chat's commit, kept by its session.
              const chat = w.rng.pick(openChats());
              const pinning = w.rng.pick(openChats());
              if (chat.tip && !chat.review)
                await on.manager.keepInOrigin({
                  tenantId: TENANT,
                  projectId: PROJECT,
                  from: w.work,
                  commit: chat.tip,
                  ref: `refs/work/pins/${pinning.id}/compared/${chat.tip}`,
                });
              return `${step} pin`;
            }
            if (roll < 72) {
              // Main moves on.
              const main = (await resolve("refs/heads/main")) ?? w.start;
              const commit = await w.commit(main);
              await save({
                on,
                repoPath: w.work,
                commit,
                ref: "refs/heads/main",
              });
              return `${step} main`;
            }
            if (roll < 84 && openChats().length > 0) {
              // A chat closes: its ref and its pins go.
              const chat = w.rng.pick(openChats());
              await on.backend.withOrigin(TENANT, PROJECT, async (origin) => {
                await origin.deleteRef({ ref: `refs/sessions/${chat.id}` });
              });
              await on.manager.dropFromOrigin({
                tenantId: TENANT,
                projectId: PROJECT,
                prefix: `refs/work/pins/${chat.id}/`,
              });
              chat.closedAt = now();
              w.closed(chat);
              return `${step} close ${chat.id}`;
            }
            skew += w.rng.between(1, 40) * HOUR;
            return `${step} time`;
          };

          const check = async (where: string) => {
            const cold = replica();
            const tips = await cold.backend.withOrigin(
              TENANT,
              PROJECT,
              allRefs,
            );
            await readsWhole({
              backend: cold.backend,
              commits: [...tips, ...w.newestRoots()],
              where: `seed ${seed}, ${where}`,
              temp,
            });
          };

          for (let step = 0; step < STORE_STEPS; step++) {
            if (w.rng.chance(0.15)) {
              const compactor = w.rng.pick(replicas);
              // Inside the compaction's deletions, other work runs.
              interleave = async (deleting) => {
                if (!w.rng.chance(deleting ? 0.3 : 0.04)) return;
                await compacting.exit(() => act(`${step} (inside)`));
              };
              await compacting.run(true, () =>
                compactor.backend.compact({
                  tenantId: TENANT,
                  projectId: PROJECT,
                  roots: async () => w.roots(),
                  graceMs: GRACE,
                  retireAfterMs: w.rng.chance(0.5) ? 0 : 4 * HOUR,
                  now,
                }),
              );
              interleave = async () => {};
              await check(`after the compaction at step ${step}`);
            } else {
              await act(`${step}`);
            }
          }
          await check("at the end");
        }),
      600_000,
    );
});

describe("compacting an origin on disk, over random histories", () => {
  for (const seed of DISK_SEEDS)
    it.concurrent(
      `never loses what a ref or a root reaches (seed ${seed})`,
      () =>
        inFolder(async (temp) => {
          // Time passes for the origin's files as for the database's records.
          let skew = 0;
          const now = () => Date.now() + skew;
          const gitdir = path.join(temp, "origins", TENANT, `${PROJECT}.git`);
          const age = async (ms: number) => {
            const walk = async (folder: string): Promise<void> => {
              for (const entry of await fs.readdir(folder, {
                withFileTypes: true,
              })) {
                const file = path.join(folder, entry.name);
                if (entry.isDirectory()) await walk(file);
                else {
                  const stat = await fs.stat(file);
                  const then = new Date(stat.mtimeMs - ms);
                  await fs.utimes(file, then, then);
                }
              }
            };
            await walk(path.join(gitdir, "objects"));
          };
          const backend = new FsRemoteBackend(path.join(temp, "origins"));
          const manager = new ProjectManager(
            new FsBackend(path.join(temp, "copies")),
            backend,
          );
          const w = await world({ seed, now, temp });
          await backend.initRemote(TENANT, PROJECT);
          await backend.withOrigin(TENANT, PROJECT, async (origin) => {
            await origin.receive({ repoPath: w.work, commit: w.start });
            await origin.updateRef({ ref: "refs/heads/main", sha: w.start });
          });
          const resolve = (ref: string) =>
            backend.withOrigin(TENANT, PROJECT, (origin) =>
              origin.resolveRef(ref),
            );
          const openChats = () =>
            w.chats.filter((chat) => chat.closedAt === null);
          const save = (input: {
            repoPath: string;
            commit: string;
            ref: string;
          }) =>
            backend.withOrigin(TENANT, PROJECT, async (origin) => {
              const expected = await origin.resolveRef(input.ref);
              await origin.receive({
                repoPath: input.repoPath,
                commit: input.commit,
              });
              await origin.updateRef({
                ref: input.ref,
                sha: input.commit,
                expected,
              });
            });

          const act = async (step: string): Promise<string> => {
            const roll = w.rng.between(0, 99);
            if (roll < 35) {
              const saving = openChats().filter((chat) => !chat.review);
              const chat =
                saving.length > 0 && w.rng.chance(0.7)
                  ? w.rng.pick(saving)
                  : (() => {
                      const created: Chat = {
                        id: `chat-${w.chats.length}`,
                        tip: null,
                        checkpoints: [],
                        closedAt: null,
                      };
                      w.chats.push(created);
                      return created;
                    })();
              const main = (await resolve("refs/heads/main")) ?? w.start;
              const commit = await w.commit(
                chat.tip ?? main,
                w.rng.chance(0.04),
              );
              await save({
                repoPath: w.work,
                commit,
                ref: `refs/sessions/${chat.id}`,
              });
              chat.tip = commit;
              chat.checkpoints.push(commit);
              if (w.rng.chance(0.3)) w.heads.push(commit);
              return `${step} save ${chat.id}`;
            }
            if (roll < 48 && w.heads.length > 0) {
              const owner = w.someChat();
              const head =
                owner.checkpoints.length > 0 &&
                !owner.review &&
                w.rng.chance(0.5)
                  ? w.rng.pick(owner.checkpoints)
                  : w.rng.pick(w.heads);
              const taken = await w.snapshotOf(head);
              const chat: Chat = {
                id: `chat-${w.chats.length}`,
                tip: taken.commit,
                checkpoints: [taken.commit],
                closedAt: null,
                review: true,
              };
              w.chats.push(chat);
              await save({
                repoPath: taken.snapshot,
                commit: taken.commit,
                ref: `refs/sessions/${chat.id}`,
              });
              await fs.rm(taken.snapshot, { recursive: true, force: true });
              return `${step} review as ${chat.id}`;
            }
            if (roll < 60) {
              const draft = await manager.openDraft({
                tenantId: TENANT,
                projectId: PROJECT,
                externalUserId: w.rng.pick(MEMBERS),
              });
              await draft.writeFile(
                `notes/n${w.rng.between(0, 4)}.md`,
                w.rng.pick(POOL),
              );
              await draft.dispose();
              return `${step} draft`;
            }
            if (roll < 68 && openChats().length > 0) {
              const chat = w.rng.pick(openChats());
              const pinning = w.rng.pick(openChats());
              if (chat.tip && !chat.review)
                await manager.keepInOrigin({
                  tenantId: TENANT,
                  projectId: PROJECT,
                  from: w.work,
                  commit: chat.tip,
                  ref: `refs/work/pins/${pinning.id}/compared/${chat.tip}`,
                });
              return `${step} pin`;
            }
            if (roll < 74) {
              const main = (await resolve("refs/heads/main")) ?? w.start;
              const commit = await w.commit(main);
              await save({ repoPath: w.work, commit, ref: "refs/heads/main" });
              return `${step} main`;
            }
            if (roll < 86 && openChats().length > 0) {
              const chat = w.rng.pick(openChats());
              await backend.withOrigin(TENANT, PROJECT, (origin) =>
                origin.deleteRef({ ref: `refs/sessions/${chat.id}` }),
              );
              await manager.dropFromOrigin({
                tenantId: TENANT,
                projectId: PROJECT,
                prefix: `refs/work/pins/${chat.id}/`,
              });
              chat.closedAt = now();
              w.closed(chat);
              return `${step} close ${chat.id}`;
            }
            const passed = w.rng.between(1, 40) * HOUR;
            skew += passed;
            await age(passed);
            return `${step} time`;
          };

          const check = async (where: string) => {
            const tips = (
              await git(gitdir, ["for-each-ref", "--format=%(objectname)"])
            )
              .split("\n")
              .filter(Boolean);
            const commits = [...new Set([...tips, ...w.newestRoots()])];
            const missing = (
              await git(gitdir, [
                "rev-list",
                "--objects",
                "--missing=print",
                ...commits,
              ]).catch((error: unknown) => {
                throw new Error(
                  `seed ${seed}, ${where}: ${error instanceof Error ? error.message : String(error)}`,
                );
              })
            )
              .split("\n")
              .filter((line) => line.startsWith("?"));
            expect(missing, `seed ${seed}, ${where}`).toEqual([]);
          };

          for (let step = 0; step < DISK_STEPS; step++) {
            if (w.rng.chance(0.15)) {
              // Saves run while the compaction does.
              const compaction = backend.compact({
                tenantId: TENANT,
                projectId: PROJECT,
                roots: async () => w.roots(),
                graceMs: GRACE,
                now: Date.now,
              });
              // One after another: they share the work repository.
              const count = w.rng.between(0, 2);
              const beside = (async () => {
                for (let index = 0; index < count; index++)
                  await act(`${step} (beside)`);
              })();
              await Promise.all([compaction, beside]);
              await check(`after the compaction at step ${step}`);
            } else {
              await act(`${step}`);
            }
          }
          await check("at the end");
        }),
      600_000,
    );
});
