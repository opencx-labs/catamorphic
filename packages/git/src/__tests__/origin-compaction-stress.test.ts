import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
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
import {
  type BaseHistory,
  mirrorPins,
  pinInMirror,
  unpinMirrorRef,
} from "../workspace-mirror.js";

/**
 * Every origin a seed opened, by where its cache is: closed, their refills
 * stopped, before the seed's folder goes (ADR 0383). Seeds run at once, so
 * each closes only its own.
 */
const opened = new Map<ObjectRemoteBackend, string>();
function newOrigin(
  opts: ConstructorParameters<typeof ObjectRemoteBackend>[0],
): ObjectRemoteBackend {
  const origin = new ObjectRemoteBackend(opts);
  opened.set(origin, opts.cachePath);
  return origin;
}
async function closeOrigins(folder: string): Promise<void> {
  const under = [...opened].filter(([, cachePath]) =>
    cachePath.startsWith(`${folder}${path.sep}`),
  );
  for (const [origin] of under) opened.delete(origin);
  await Promise.all(under.map(([origin]) => origin.close()));
}

/*
 * Compaction never loses what something reaches (ADR 0376), checked over
 * random, reproducible histories: saves that reuse old content, snapshots
 * of pull requests (old ones again), drafts, pins, moves of main and chats
 * closing, with time passing the grace period and a closed chat's lapse,
 * and compactions that let other work run inside their deletions: often,
 * just before a compaction deletes an object, a save writes that very
 * object again. After every compaction, and at the end, every ref and every
 * root must be readable whole from a replica that has nothing on its disk.
 * Replicas pin pull requests' heads in their project mirrors as chats do,
 * through what they borrow from the origin; after every compaction, once
 * a mirror forgets what the origin no longer keeps for it, every ref of
 * every mirror must be readable whole (ADR 0384).
 */

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const GRACE = DAY;
/**
 * How long a closed chat's commits stay roots: shorter than the database's
 * week, so that chats lapse within a run.
 */
const LAPSE = 2 * DAY;
const MEMBERS = ["alice", "bob"];

/** Seeds this suite runs; a failure names its seed and step. */
const STORE_SEEDS = [1, 2, 3];
const DISK_SEEDS = [11, 12];
const STORE_STEPS = 80;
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
/** The blob each content of the pool is stored as. */
const POOL_BLOBS = new Map(
  POOL.map((content) => [
    crypto
      .createHash("sha1")
      .update(`blob ${Buffer.byteLength(content)}\0${content}`)
      .digest("hex"),
    content,
  ]),
);

/** Run `body` in a folder of its own, removed after: seeds run at once. */
async function inFolder<T>(body: (temp: string) => Promise<T>): Promise<T> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "compaction-stress-"));
  try {
    return await body(temp);
  } finally {
    await closeOrigins(temp);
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
  /** Each commit made here by its tree: a tree names the commit to save. */
  const byTree = new Map<string, string>();
  /**
   * A commit on `on`, changing a few files to contents of the pool, or to
   * `contents` when given.
   */
  const commit = async (
    on: string,
    options: { bulk?: boolean; contents?: readonly string[] } = {},
  ) => {
    const { bulk = false } = options;
    await git(work, ["checkout", "--quiet", "--detach", on]);
    const files = bulk ? 560 : (options.contents?.length ?? rng.between(1, 3));
    for (let index = 0; index < files; index++) {
      const file = bulk
        ? `bulk-${made}/file-${index}.md`
        : `f${rng.between(0, 7)}.md`;
      await fs.mkdir(path.dirname(path.join(work, file)), { recursive: true });
      await fs.writeFile(
        path.join(work, file),
        bulk
          ? `bulk ${made} ${index}\n`
          : (options.contents?.[index] ?? content()),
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
    byTree.set(await git(work, ["rev-parse", "HEAD^{tree}"]), sha);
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
  /** A copy of `head` one commit deep, as a mirror fetches it. */
  const takenOf = async (head: string) => {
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
    return snapshot;
  };
  /** A review of `head`, taken one commit deep as a code host's branch is. */
  const snapshotOf = async (head: string) => {
    const snapshot = await takenOf(head);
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
  /**
   * What a save may write again to store `sha`: the content of a blob of
   * the pool, or a commit made here, named by itself or by its tree.
   */
  const toWriteAgain = async (
    sha: string,
  ): Promise<{ content: string } | { commit: string } | null> => {
    const content = POOL_BLOBS.get(sha);
    if (content !== undefined) return { content };
    const commit = byTree.get(sha) ?? (wrote.has(sha) ? sha : undefined);
    return commit ? { commit } : null;
  };
  /**
   * Of `commits`, those no other one made here descends from: the rest
   * reach nothing they do not, so reading these whole reads all whole.
   */
  const independent = async (commits: readonly string[]) => {
    const unique = [...new Set(commits)];
    const here = unique.filter((sha) => sha === start || wrote.has(sha));
    if (here.length < 2) return unique;
    const kept = new Set(
      (await git(work, ["merge-base", "--independent", ...here]))
        .split("\n")
        .filter(Boolean),
    );
    return unique.filter((sha) => !here.includes(sha) || kept.has(sha));
  };
  /** Every object `commits` reach, of those made here. */
  const reachable = async (commits: readonly string[]) => {
    const here = [
      ...new Set(commits.filter((sha) => sha === start || wrote.has(sha))),
    ];
    if (here.length === 0) return new Set<string>();
    return new Set(
      (await git(work, ["rev-list", "--objects", ...here]))
        .split("\n")
        .map((line) => line.slice(0, 40)),
    );
  };
  /** Whether a chat's commits stopped being roots: closed past its lapse. */
  const lapsed = (chat: Chat) =>
    chat.closedAt !== null && input.now() - chat.closedAt >= LAPSE;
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
    takenOf,
    snapshotOf,
    heads,
    roots,
    newestRoots,
    closed,
    someChat,
    toWriteAgain,
    lapsed,
    independent,
    reachable,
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
          let interleave: (deleting: string | null) => Promise<void> =
            async () => {};
          /** Before a compaction's write, or its deletion of `deleting`. */
          const pause = async (deleting: string | null) => {
            if (compacting.getStore()) await interleave(deleting);
          };
          /** Work to run just before a key is written, once. */
          const beforeWrite = new Map<string, () => Promise<void>>();
          const store: ObjectStore = {
            get: (key) => inner.get(key),
            has: (key) => inner.has(key),
            put: async (key, data, opts) => {
              const before = beforeWrite.get(key);
              if (before) {
                beforeWrite.delete(key);
                await before();
              }
              await pause(null);
              return inner.put(key, data, opts);
            },
            list: (prefix) => inner.list(prefix),
            entries: (prefix) => inner.entries(prefix),
            delete: async (key, opts) => {
              await pause(key);
              return inner.delete(key, opts);
            },
            deleteIfOlder: async (key, before) => {
              await pause(key);
              return inner.deleteIfOlder(key, before);
            },
            deletePrefix: (prefix) => inner.deletePrefix(prefix),
          };
          let made = 0;
          const replica = () => {
            const name = `replica-${++made}`;
            const backend = newOrigin({
              store,
              cachePath: path.join(temp, name, "cache"),
            });
            return {
              folder: path.join(temp, name),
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
          /** Each replica's reads: the commits it gathered into its cache. */
          const readBy = replicas.map(
            () => [] as { chat: Chat; tip: string }[],
          );

          /** A chat's turn: new or open chat, a commit on its tip, saved. */
          const chatTurn = async (
            on: (typeof replicas)[number],
            contents?: readonly string[],
            fresh = false,
          ) => {
            const saving = openChats().filter((chat) => !chat.review);
            const chat =
              !fresh && saving.length > 0 && w.rng.chance(0.7)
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
            const commit = await w.commit(chat.tip ?? main, {
              bulk: !contents && w.rng.chance(0.04),
              contents,
            });
            await save({
              on,
              repoPath: w.work,
              commit,
              ref: `refs/sessions/${chat.id}`,
            });
            chat.tip = commit;
            chat.checkpoints.push(commit);
            if (w.rng.chance(0.3)) w.heads.push(commit);
            return chat;
          };

          /**
           * Work that writes `sha` again, just before a compaction deletes
           * it: a draft or a chat's turn writing the same content, or a chat
           * resumed from the old checkpoint. Answers whether it could.
           */
          const writeAgain = async (sha: string): Promise<boolean> => {
            const again = await w.toWriteAgain(sha);
            if (!again) return false;
            const on = w.rng.pick(replicas);
            if ("content" in again) {
              if (w.rng.chance(0.5)) {
                const draft = await on.manager.openDraft({
                  tenantId: TENANT,
                  projectId: PROJECT,
                  externalUserId: w.rng.pick(MEMBERS),
                });
                await draft.writeFile(
                  `notes/n${w.rng.between(0, 4)}.md`,
                  again.content,
                );
                await draft.dispose();
              } else await chatTurn(on, [again.content]);
              return true;
            }
            const chat: Chat = {
              id: `chat-${w.chats.length}`,
              tip: again.commit,
              checkpoints: [again.commit],
              closedAt: null,
            };
            w.chats.push(chat);
            await save({
              on,
              repoPath: w.work,
              commit: again.commit,
              ref: `refs/sessions/${chat.id}`,
            });
            return true;
          };

          /** One step of work a person or an automation does. */
          const act = async (step: string): Promise<string> => {
            let on = w.rng.pick(replicas);
            const roll = w.rng.between(0, 99);
            if (roll < 30) {
              const chat = await chatTurn(on);
              return `${step} save ${chat.id}`;
            }
            if (roll < 45 && w.heads.length > 0) {
              // A review of a pull request, often an old one: taken one commit
              // deep, saved as a new chat. Often on a replica that read the
              // pull request's chat, long closed, into its cache.
              const reread = replicas.flatMap((replica, index) =>
                (readBy[index] ?? [])
                  .filter(({ chat }) => w.lapsed(chat))
                  .map(({ tip }) => ({ replica, tip })),
              );
              const owner = w.someChat();
              let head =
                owner.checkpoints.length > 0 &&
                !owner.review &&
                w.rng.chance(0.5)
                  ? w.rng.pick(owner.checkpoints)
                  : w.rng.pick(w.heads);
              if (reread.length > 0 && w.rng.chance(0.8)) {
                const pick = w.rng.pick(reread);
                on = pick.replica;
                head = pick.tip;
              }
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
            if (roll < 55 && w.chats.length > 0) {
              // A replica reads a chat's commit for an operation, open or long
              // closed: what it gathers stays in its cache.
              const chat = w.someChat();
              const tip = chat.tip;
              if (tip) {
                const target = await fs.mkdtemp(path.join(temp, "operation-"));
                await initManagedRepository({ path: target, bare: true });
                const read = await on.backend
                  .withOrigin(TENANT, PROJECT, (origin) =>
                    origin.send({
                      repoPath: target,
                      commit: tip,
                      borrow: true,
                    }),
                  )
                  .then(
                    () => true,
                    () => false,
                  );
                if (read && !chat.review)
                  readBy[replicas.indexOf(on)]?.push({ chat, tip });
                await fs.rm(target, { recursive: true, force: true });
              }
              return `${step} read ${chat.id}`;
            }
            if (roll < 63) {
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
            if (roll < 68 && openChats().length > 0 && w.rng.chance(0.5)) {
              // A pull request's head, pinned in a replica's mirror for an
              // open chat as a chat's start or a comparison pins it.
              const pinning = w.rng.pick(openChats());
              const head = w.rng.pick([...w.heads, w.start]);
              await git(w.work, ["branch", "--force", "pull", head]);
              const history: BaseHistory = w.rng.chance(0.5) ? "none" : "whole";
              await pinMirror({
                on,
                chat: pinning,
                ref: "refs/heads/pull",
                history,
              });
              return `${step} mirror pin ${head.slice(0, 8)} ${history}`;
            }
            if (roll < 68 && openChats().length > 0) {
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
            if (roll < 74) {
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
            if (roll < 86 && openChats().length > 0) {
              const chat = w.rng.pick(openChats());
              await close(on, chat);
              return `${step} close ${chat.id}`;
            }
            skew += w.rng.between(1, 40) * HOUR;
            return `${step} time`;
          };

          /** A replica's project mirror. */
          const mirrorOf = (on: (typeof replicas)[number]) => {
            const mirror = on.manager.mirrorPath({
              tenantId: TENANT,
              projectId: PROJECT,
            });
            if (!mirror) throw new Error("No mirror");
            return mirror;
          };
          /** Where a chat's comparisons are pinned, in a mirror and the origin. */
          const comparedPin = (chat: Chat) => `refs/work/compared/${chat.id}`;
          const keptPin = (chat: string, commit: string) =>
            `refs/work/pins/${chat}/compared/${commit}`;
          /**
           * Forget the mirror's pins the origin no longer keeps, as a chat's
           * fetch does first (ADR 0384).
           */
          const forgetUnkept = async (on: (typeof replicas)[number]) => {
            const mirror = mirrorOf(on);
            if (
              !(await fs.access(mirror).then(
                () => true,
                () => false,
              ))
            )
              return;
            const pins = await mirrorPins({
              mirrorPath: mirror,
              prefixes: ["refs/work/compared/"],
            });
            const kept = await on.manager.originRefs({
              tenantId: TENANT,
              projectId: PROJECT,
              prefix: "refs/work/pins/",
            });
            for (const { pin, commit } of pins) {
              const chat = pin.slice("refs/work/compared/".length);
              if (kept?.get(keptPin(chat, commit)) !== commit)
                await unpinMirrorRef({
                  mirrorPath: mirror,
                  pin,
                  expected: commit,
                });
            }
          };
          /** A chat pins what `ref` of the work repository names, in a mirror. */
          const pinMirror = async (input: {
            on: (typeof replicas)[number];
            chat: Chat;
            ref: string;
            history: BaseHistory;
          }) => {
            await input.on.manager.lendToMirror({
              tenantId: TENANT,
              projectId: PROJECT,
            });
            const mirror = mirrorOf(input.on);
            await forgetUnkept(input.on);
            await pinInMirror({
              mirrorPath: mirror,
              url: `file://${w.work}`,
              ref: input.ref,
              pin: comparedPin(input.chat),
              history: input.history,
              keep: (commit) =>
                input.on.manager.keepInOrigin({
                  tenantId: TENANT,
                  projectId: PROJECT,
                  from: mirror,
                  commit,
                  ref: keptPin(input.chat.id, commit),
                }),
            });
          };
          /**
           * Every ref of every replica's mirror reads whole, once its cache
           * is brought up to the store and the mirror forgot what the
           * origin no longer keeps for it (ADR 0384).
           */
          const checkMirrors = async (where: string) => {
            for (const on of replicas) {
              const mirror = mirrorOf(on);
              if (
                !(await fs.access(mirror).then(
                  () => true,
                  () => false,
                ))
              )
                continue;
              // Any save brings a replica's cache up to the store first.
              await on.backend.withOrigin(TENANT, PROJECT, (origin) =>
                origin.receive({ repoPath: w.work, commit: w.start }),
              );
              await forgetUnkept(on);
              const refs = (
                await git(mirror, [
                  "for-each-ref",
                  "--format=%(refname)",
                  "refs/",
                ])
              )
                .split("\n")
                .filter(Boolean);
              for (const ref of refs)
                await git(mirror, [
                  "rev-list",
                  "--objects",
                  "--quiet",
                  ref,
                ]).catch((error: unknown) => {
                  throw new Error(
                    `seed ${seed}, ${where}: the mirror of ${on.folder} cannot read ${ref} whole: ${error instanceof Error ? error.message : String(error)}`,
                  );
                });
            }
          };

          /** A chat closes: its ref and its pins go. */
          const close = async (on: (typeof replicas)[number], chat: Chat) => {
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
          };

          /** A compaction on any replica, with nothing run inside it. */
          const compactNow = (retireAfterMs: number) =>
            compacting.run(true, () =>
              w.rng.pick(replicas).backend.compact({
                tenantId: TENANT,
                projectId: PROJECT,
                roots: async () => w.roots(),
                graceMs: GRACE,
                retireAfterMs,
                now,
              }),
            );

          /**
           * A chat pins, from a mirror that holds it one commit deep, a
           * commit that only another chat's pin keeps, in a pack; before
           * its pin is written, that chat closes and a compaction runs to
           * the end (ADR 0376). The pin must name a commit the origin holds.
           */
          const pinAcross = async (step: string): Promise<string> => {
            const on = w.rng.pick(replicas);
            const owner = await chatTurn(on, undefined, true);
            const commit = owner.tip ?? w.start;
            const pin = async (chat: Chat, by: (typeof replicas)[number]) => {
              const taken = await w.takenOf(commit);
              await by.manager.keepInOrigin({
                tenantId: TENANT,
                projectId: PROJECT,
                from: taken,
                commit,
                ref: `refs/work/pins/${chat.id}/compared/${commit}`,
              });
              await fs.rm(taken, { recursive: true, force: true });
            };
            const chat = (): Chat => {
              const made: Chat = {
                id: `chat-${w.chats.length}`,
                tip: null,
                checkpoints: [],
                closedAt: null,
              };
              w.chats.push(made);
              return made;
            };
            const first = chat();
            await pin(first, on);
            await close(on, owner);
            // Past its lapse and the grace period: the commit is in the
            // compaction's pack alone, and the first chat's pin keeps it.
            skew += LAPSE + GRACE + HOUR;
            await compactNow(0);
            const second = chat();
            beforeWrite.set(
              `${TENANT}/${PROJECT}/refs/work/pins/${second.id}/compared/${commit}`,
              async () => {
                await close(w.rng.pick(replicas), first);
                await compactNow(w.rng.chance(0.5) ? 0 : 4 * HOUR);
              },
            );
            await pin(second, w.rng.pick(replicas));
            return `${step} pin ${commit.slice(0, 8)} across a compaction`;
          };

          /**
           * A chat pins, in a replica's mirror, a commit the mirror reads
           * only through what it borrows (its cache holds it after a
           * compaction); then the chat closes on another replica and a
           * compaction removes the commit. The mirror forgets the pin
           * before anything reads it (ADR 0384).
           */
          const mirrorAcross = async (step: string): Promise<string> => {
            const on = w.rng.pick(replicas);
            const owner = await chatTurn(on, undefined, true);
            const commit = owner.tip ?? w.start;
            skew += GRACE + HOUR;
            await compactNow(0);
            await on.backend.withOrigin(TENANT, PROJECT, (origin) =>
              origin.receive({ repoPath: w.work, commit: w.start }),
            );
            const pinning: Chat = {
              id: `chat-${w.chats.length}`,
              tip: null,
              checkpoints: [],
              closedAt: null,
            };
            w.chats.push(pinning);
            await git(w.work, ["branch", "--force", "pull", commit]);
            await pinMirror({
              on,
              chat: pinning,
              ref: "refs/heads/pull",
              history: "whole",
            });
            const elsewhere = w.rng.pick(replicas);
            await close(elsewhere, pinning);
            await close(elsewhere, owner);
            skew += LAPSE + GRACE + HOUR;
            await compactNow(0);
            await checkMirrors(`${step}, a pin's commit gone from the origin`);
            return `${step} mirror pin ${commit.slice(0, 8)} across a compaction`;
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
              commits: await w.independent([...tips, ...w.newestRoots()]),
              where: `seed ${seed}, ${where}`,
              temp,
            });
            // The replica goes, its refills stopped first.
            await closeOrigins(cold.folder);
            await fs.rm(cold.folder, { recursive: true, force: true });
          };

          for (let step = 0; step < STORE_STEPS; step++) {
            if (w.rng.chance(0.15)) {
              const compactor = w.rng.pick(replicas);
              // Inside the compaction's deletions, other work runs: often
              // work that writes again the very object about to go, when
              // nothing reaches it any more.
              let writtenAgain = 0;
              let reached: Promise<Set<string>> | undefined;
              interleave = async (deleting) => {
                const sha = /\/objects\/([0-9a-f]{40})$/.exec(
                  deleting ?? "",
                )?.[1];
                reached ??= sha
                  ? compacting.exit(async () =>
                      w.reachable([
                        ...(await first.backend.withOrigin(
                          TENANT,
                          PROJECT,
                          allRefs,
                        )),
                        ...w.roots(),
                      ]),
                    )
                  : undefined;
                if (
                  sha &&
                  writtenAgain < 3 &&
                  !(await reached)?.has(sha) &&
                  w.rng.chance(0.7)
                )
                  if (await compacting.exit(() => writeAgain(sha))) {
                    writtenAgain++;
                    return;
                  }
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
              await checkMirrors(`after the compaction at step ${step}`);
            } else {
              const did = w.rng.chance(0.04)
                ? await pinAcross(`${step}`)
                : w.rng.chance(0.05)
                  ? await mirrorAcross(`${step}`)
                  : await act(`${step}`);
              // Reading, closing a chat and time passing store nothing:
              // what was read whole is still.
              if (!/ (read|close|time)\b/.test(did))
                await check(`after ${did}`);
            }
          }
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
              const commit = await w.commit(chat.tip ?? main, {
                bulk: w.rng.chance(0.04),
              });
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
              const did = await act(`${step}`);
              await check(`after ${did}`);
            }
          }
        }),
      600_000,
    );
});
