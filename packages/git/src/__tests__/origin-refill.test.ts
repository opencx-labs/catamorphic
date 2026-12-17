import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { borrowedObjects, initManagedRepository } from "../native-git.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import type { ObjectStore } from "../object-store.js";
import { ProjectManager } from "../project-manager.js";
import {
  type BaseHistory,
  lockSnapshot,
  pinInMirror,
} from "../workspace-mirror.js";

/*
 * A chat start never waits for this machine's copy of a project's origin to
 * fill (ADR 0383): lending is skipped and the copy fills in the background,
 * a fetch and the waits before it stop when the start does, and a refill
 * reads a few parts at a time.
 */

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";
const args = { tenantId: TENANT, projectId: PROJECT };

const git = (cwd: string, gitArgs: readonly string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=P", "-c", "user.email=p@example.test", ...gitArgs],
    { cwd, encoding: "utf8" },
  ).trim();

let temp: string;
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
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "origin-refill-"));
});
afterEach(async () => {
  await closeOrigins();
  await fs.rm(temp, { recursive: true, force: true });
});

/**
 * Fetch `ref` into the mirror and pin it, keeping nothing in the origin:
 * for tests of the fetch alone, or that keep it themselves after.
 */
function fetchIntoMirror(opts: {
  mirrorPath: string;
  coldMain?: string;
  url: string;
  ref: string;
  pin: string;
  history: BaseHistory;
  signal?: AbortSignal;
}) {
  return pinInMirror({ ...opts, keep: async () => {} });
}

/** Fails when `promise` takes longer than `ms`: it waited for something. */
function within<T>(ms: number, promise: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${what} waited`)), ms).unref(),
    ),
  ]);
}

/**
 * A store whose pack parts are read only once `open()` is called, which
 * counts how many it reads at once.
 */
function gatedStore(
  inner: ObjectStore = new InMemoryObjectStore(),
  /** Which parts wait for the gate; all of them when left out. */
  gated: (key: string) => boolean = () => true,
) {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reading = 0;
  let most = 0;
  let delayMs = 0;
  const store: ObjectStore = {
    get: async (key) => {
      if (!key.includes("/pack-parts/")) return inner.get(key);
      reading++;
      most = Math.max(most, reading);
      try {
        if (gated(key)) await gate;
        if (delayMs > 0)
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await inner.get(key);
      } finally {
        reading--;
      }
    },
    has: (key) => inner.has(key),
    put: (key, data, opts) => inner.put(key, data, opts),
    list: (prefix) => inner.list(prefix),
    entries: (prefix) => inner.entries(prefix),
    delete: (key, opts) => inner.delete(key, opts),
    deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
    deletePrefix: (prefix) => inner.deletePrefix(prefix),
  };
  return {
    store,
    inner,
    open: () => open(),
    slow: (ms: number) => {
      delayMs = ms;
    },
    most: () => most,
  };
}

/**
 * A code host whose main is larger than a save stores one object at a time
 * (so the origin holds it as a pack), and a pull request on it.
 */
async function codeHost() {
  const work = path.join(temp, "host-work");
  await fs.mkdir(work);
  git(work, ["init", "--quiet", "--initial-branch=main"]);
  for (let index = 0; index < 600; index++)
    await fs.writeFile(
      path.join(work, `file-${index}.ts`),
      `export const value${index} = ${index};\n`,
    );
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "Main"]);
  const main = git(work, ["rev-parse", "HEAD"]);
  await fs.writeFile(path.join(work, "change.md"), "a pull request\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "The pull request"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  git(work, ["branch", "pr", head]);
  git(work, ["reset", "--quiet", "--hard", main]);
  const url = path.join(temp, "host.git");
  git(temp, ["clone", "--quiet", "--bare", work, url]);
  return { work, url: `file://${url}`, main, head };
}

/** An origin whose main is a pack, written through a replica of its own. */
async function originOf(input: {
  host: { work: string; main: string };
  inner: ObjectStore;
  project?: string;
}) {
  const project = input.project ?? PROJECT;
  const writer = newOrigin({
    store: input.inner,
    cachePath: path.join(temp, "writer-cache"),
  });
  await writer.initRemote(TENANT, project);
  await writer.withOrigin(TENANT, project, async (origin) => {
    await origin.receive({
      repoPath: input.host.work,
      commit: input.host.main,
      ref: "refs/heads/main",
    });
    await origin.updateRef({ ref: "refs/heads/main", sha: input.host.main });
  });
  expect(
    await input.inner.list(`${TENANT}/${project}/packs/`),
  ).not.toHaveLength(0);
}

/** Cut a project's pack into `parts` small parts, as a large one is cut. */
async function cutPack(input: {
  inner: ObjectStore;
  project: string;
  parts: number;
}) {
  const base = `${TENANT}/${input.project}`;
  const [manifestKey] = await input.inner.list(`${base}/packs/`);
  if (!manifestKey) throw new Error("No pack");
  const id = manifestKey.slice(`${base}/packs/`.length, -".json".length);
  const manifest: unknown = JSON.parse(
    new TextDecoder().decode((await input.inner.get(manifestKey))?.data),
  );
  if (!manifest || typeof manifest !== "object" || !("parts" in manifest))
    throw new Error("No description");
  const chunks: Uint8Array[] = [];
  for (let part = 0; part < Number(manifest.parts); part++) {
    const key = `${base}/pack-parts/${id}/${String(part).padStart(6, "0")}`;
    const stored = await input.inner.get(key);
    if (stored) chunks.push(stored.data);
    await input.inner.delete(key);
  }
  const whole = Buffer.concat(chunks);
  const size = Math.ceil(whole.byteLength / input.parts);
  for (let part = 0; part < input.parts; part++)
    await input.inner.put(
      `${base}/pack-parts/${id}/${String(part).padStart(6, "0")}`,
      whole.subarray(part * size, (part + 1) * size),
    );
  await input.inner.put(
    manifestKey,
    new TextEncoder().encode(
      JSON.stringify({ ...manifest, parts: input.parts }),
    ),
  );
}

/** A replica just deployed: nothing of the origin on its disk. */
function coldReplica(store: ObjectStore) {
  const backend = newOrigin({
    store,
    cachePath: path.join(temp, "cold-cache"),
  });
  const manager = new ProjectManager(
    new FsBackend(path.join(temp, "projects")),
    backend,
  );
  const mirror = manager.mirrorPath(args);
  if (!mirror) throw new Error("This storage keeps no mirror");
  return { backend, manager, mirror };
}

describe("a chat start while this machine's copy of the origin fills (ADR 0383)", () => {
  it("still fetches a shallow review if the remote has no default branch", async () => {
    const host = await codeHost();
    const remote = path.join(temp, "host.git");
    const mirrorPath = path.join(temp, "unborn.git");
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/gone"]);
    const fetch = (ref: string) =>
      fetchIntoMirror({
        mirrorPath,
        coldMain: host.main,
        url: host.url,
        ref,
        pin: "refs/work/base/first",
        history: "none",
      });
    await expect(fetch("pr")).resolves.toEqual({ commit: host.head });
    await expect(fetch("missing")).rejects.toThrow("Could not fetch 'missing'");
    expect(git(mirrorPath, ["rev-parse", "refs/work/base/first"])).toBe(
      host.head,
    );
  });

  it("keeps only the change for each shallow review while the origin is still filling", async () => {
    const host = await codeHost();
    const gated = gatedStore();
    git(host.work, ["commit", "-qm", "Advance main", "--allow-empty"]);
    git(host.work, ["push", "-q", host.url, "main"]);
    const snapshot = path.join(temp, "snapshot");
    git(temp, ["clone", "-q", "--depth=1", host.url, snapshot]);
    const main = git(snapshot, ["rev-parse", "HEAD"]);
    await originOf({ host: { work: snapshot, main }, inner: gated.inner });
    const { backend, manager, mirror } = coldReplica(gated.store);
    const packs = () => gated.inner.list(`${TENANT}/${PROJECT}/packs/`);
    const original = await packs();
    expect(original).toHaveLength(1);
    try {
      for (const session of ["first", "second"]) {
        await fs.writeFile(path.join(host.work, "review.txt"), session);
        git(host.work, ["add", "review.txt"]);
        git(host.work, ["commit", "-qm", session]);
        const head = git(host.work, ["rev-parse", "HEAD"]);
        const ref = `refs/pull/${session}/head`;
        git(host.work, ["push", "-q", host.url, `HEAD:${ref}`]);
        const coldMain = await within(
          5000,
          manager.lendToMirror(args),
          "Lending",
        );
        expect(coldMain).toBe(main);
        const pin = `refs/work/pins/${session}/base`;
        const { commit } = await within(
          10000,
          pinInMirror({
            mirrorPath: mirror,
            coldMain,
            url: host.url,
            ref,
            pin: `refs/work/base/${session}`,
            history: "none",
            keep: (arrived) =>
              manager.keepInOrigin({
                ...args,
                from: mirror,
                commit: arrived,
                ref: pin,
              }),
          }),
          "Starting a review",
        );
        expect(commit).toBe(head);
        expect(git(mirror, ["show", `${commit}:review.txt`])).toBe(session);
        const scope = { ...args, sessionId: session };
        await within(
          10000,
          manager.setSessionBase({
            ...scope,
            pin: `refs/work/base/${session}`,
            commit,
            history: "none",
          }),
          "Pinning the workspace",
        );
        const workspace = await within(
          10000,
          manager.openSessionRepository(scope),
          "Seeding the workspace",
        );
        try {
          expect(
            new TextDecoder().decode(
              (await workspace.readFile("review.txt")) ?? undefined,
            ),
          ).toBe(session);
          expect(
            new TextDecoder().decode(
              (await workspace.readFile("file-0.ts")) ?? undefined,
            ),
          ).toBe("export const value0 = 0;\n");
        } finally {
          await workspace.dispose();
        }
        expect(
          await backend.withOrigin(TENANT, PROJECT, (origin) =>
            origin.resolveRef(pin),
          ),
        ).toBe(head);
        expect(await packs()).toEqual(original);
      }
      expect(git(mirror, ["rev-parse", "refs/work/origin/main"])).toBe(main);
      expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    } finally {
      gated.open();
      await backend.warmed(TENANT, PROJECT);
    }
  }, 60000);

  it.each([
    { history: "whole", moved: false, direct: false },
    { history: "whole", moved: true, direct: false },
    { history: "whole", moved: true, direct: true },
    { history: "shallow", moved: true, direct: false },
  ])(
    "reuses recorded $history main while the cache fills (remote moved: $moved, direct parent: $direct)",
    async ({ history, moved, direct }) => {
      const host = await codeHost();
      const gated = gatedStore();
      const writer = newOrigin({
        store: gated.inner,
        cachePath: path.join(temp, "writer"),
      });
      await writer.initRemote(TENANT, PROJECT);
      // Work followed a main with a parent. GitHub may move on before the
      // replica starts, but neither main is the pull request's head.
      await fs.writeFile(path.join(host.work, "only-on-main"), "not in the PR");
      git(host.work, ["add", "."]);
      git(host.work, ["commit", "-qm", "Recorded main"]);
      git(host.work, ["push", "-q", host.url, "main"]);
      const main = git(host.work, ["rev-parse", "HEAD"]);
      const source = path.join(temp, "source");
      git(temp, [
        "clone",
        "-q",
        ...(history === "whole" ? [] : ["--depth=1"]),
        host.url,
        source,
      ]);
      await writer.withOrigin(TENANT, PROJECT, async (origin) => {
        await origin.receive({
          repoPath: source,
          commit: main,
          ref: "refs/heads/main",
        });
        await origin.recordMain({ commit: main, history: history === "whole" });
        await origin.updateRef({ ref: "refs/heads/main", sha: main });
        expect(await origin.isBoundary(main)).toBe(history === "shallow");
      });
      // A PR based directly on main can see the parent commit through
      // the mirror, but the refill is still holding its ancestors back.
      let head = host.head;
      if (direct) {
        git(host.work, ["switch", "-qc", "direct"]);
        git(host.work, ["rm", "-q", "only-on-main"]);
        await fs.writeFile(
          path.join(host.work, "change.md"),
          "a pull request\n",
        );
        git(host.work, ["add", "."]);
        git(host.work, ["commit", "-qm", "Based directly on main"]);
        head = git(host.work, ["rev-parse", "HEAD"]);
        git(host.work, ["push", "-q", host.url, "HEAD:refs/heads/direct"]);
        git(host.work, ["switch", "-q", "main"]);
      }
      if (moved) {
        await fs.writeFile(
          path.join(host.work, "file-0.ts"),
          "different upstream content",
        );
        git(host.work, ["commit", "-qam", "Newer main"]);
        git(host.work, ["push", "-q", host.url, "main"]);
      }
      const manifests = () => gated.inner.list(`${TENANT}/${PROJECT}/packs/`);
      const before = await manifests();
      expect(before).toHaveLength(1);
      const { manager, mirror, backend } = coldReplica(gated.store);
      const sessionId = "review";
      const pin = "refs/work/base/review";
      const scope = { ...args, sessionId };
      try {
        const coldMain = await manager.lendToMirror(args);
        const { commit } = await within(
          10000,
          pinInMirror({
            mirrorPath: mirror,
            coldMain,
            url: host.url,
            ref: direct ? "direct" : "pr",
            pin,
            history: "none",
            keep: (arrived) =>
              manager.keepInOrigin({
                ...args,
                from: mirror,
                commit: arrived,
                ref: "refs/work/pins/review/base",
              }),
          }),
          "Opening the PR",
        );
        expect(commit).toBe(head);
        expect(git(mirror, ["show", `${pin}:change.md`])).toBe(
          "a pull request",
        );
        expect(
          git(mirror, ["ls-tree", "--name-only", pin, "only-on-main"]),
        ).toBe("");
        await within(
          10000,
          manager.setSessionBase({ ...scope, pin, commit, history: "none" }),
          "Setting the base",
        );
        const workspace = await within(
          10000,
          manager.openSessionRepository(scope),
          "Reading the PR",
        );
        try {
          expect(
            new TextDecoder().decode(
              (await workspace.readFile("file-0.ts")) ?? undefined,
            ),
          ).toBe("export const value0 = 0;\n");
        } finally {
          await workspace.dispose();
        }
        expect(await manifests()).toEqual(before);
        expect(git(mirror, ["rev-parse", "refs/work/origin/main"])).toBe(main);
      } finally {
        gated.open();
        await backend.warmed(TENANT, PROJECT);
      }
      const fresh = newOrigin({
        store: gated.inner,
        cachePath: path.join(temp, "restarted"),
      });
      await fresh.warmed(TENANT, PROJECT);
      await fresh.withOrigin(TENANT, PROJECT, async (origin) => {
        expect(await origin.isBoundary(main)).toBe(history === "shallow");
        expect(await origin.resolveRef("refs/work/pins/review/base")).toBe(
          head,
        );
        if (history === "whole")
          expect(
            await origin.isAncestor?.({
              ancestor: host.main,
              descendant: main,
            }),
          ).toBe(true);
      });
    },
    60000,
  );

  it("keeps a delayed review without uploading both parents of the merge again", async () => {
    const host = await codeHost();
    const gated = gatedStore();
    const { backend, manager, mirror } = coldReplica(gated.store);
    const mainRef = "refs/work/origin/main";
    // The mirror saw main before the merge. The origin followed the merge
    // before the queued review could fetch the other parent.
    await fs.writeFile(path.join(host.work, "only-on-main"), "upstream");
    git(host.work, ["add", "."]);
    git(host.work, ["commit", "-qm", "Advance main"]);
    git(host.work, ["push", "-q", host.url, "main"]);
    const { commit: first } = await fetchIntoMirror({
      mirrorPath: mirror,
      url: host.url,
      ref: "main",
      pin: mainRef,
      history: "none",
    });
    git(host.work, ["merge", "--no-ff", "-qm", "Merge PR", "pr"]);
    git(host.work, ["push", "-q", host.url, "main"]);
    const main = git(host.work, ["rev-parse", "HEAD"]);
    expect(git(host.work, ["show", "-s", "--format=%P", main])).toBe(
      `${first} ${host.head}`,
    );
    const snapshot = path.join(temp, "snapshot");
    git(temp, ["clone", "-q", "--depth=1", host.url, snapshot]);
    await originOf({ host: { work: snapshot, main }, inner: gated.inner });
    const packs = () => gated.inner.list(`${TENANT}/${PROJECT}/packs/`);
    const original = await packs();
    expect(original).toHaveLength(1);
    const ref = "refs/work/pins/review/base";
    try {
      const coldMain = await manager.lendToMirror(args);
      expect(coldMain).toBe(main);
      const { commit } = await pinInMirror({
        mirrorPath: mirror,
        coldMain,
        url: host.url,
        ref: "pr",
        pin: "refs/work/base/review",
        history: "none",
        keep: (arrived) =>
          manager.keepInOrigin({ ...args, from: mirror, commit: arrived, ref }),
      });
      expect(commit).toBe(host.head);
      expect(git(mirror, ["show", `${commit}:change.md`])).toBe(
        "a pull request",
      );
      expect(git(mirror, ["show", `${main}:only-on-main`])).toBe("upstream");
      expect(
        git(mirror, ["ls-tree", "--name-only", commit, "only-on-main"]),
      ).toBe("");
      expect(await packs()).toEqual(original);
    } finally {
      gated.open();
      await backend.warmed(TENANT, PROJECT);
    }
    const fresh = newOrigin({
      store: gated.inner,
      cachePath: path.join(temp, "fresh"),
    });
    await fresh.warmed(TENANT, PROJECT);
    await fresh.withOrigin(TENANT, PROJECT, async (origin) => {
      expect(await origin.resolveRef(ref)).toBe(host.head);
      expect(await origin.resolveRef("refs/heads/main")).toBe(main);
      expect(await origin.isBoundary(main)).toBe(true);
      const blob = git(host.work, ["rev-parse", `${host.head}:change.md`]);
      expect(
        new TextDecoder().decode((await origin.readObject(blob)).data),
      ).toBe("a pull request\n");
    });
  }, 30000);

  it("fetches the requested PR even when the recorded main is no longer served", async () => {
    const host = await codeHost();
    const mirrorPath = path.join(temp, "orphaned.git");
    const ref = "pr";
    const result = await fetchIntoMirror({
      mirrorPath,
      url: host.url,
      coldMain: "f".repeat(40),
      ref,
      history: "none",
      pin: "refs/work/base/pr",
    });
    expect(result.commit).toBe(host.head);
    expect(git(mirrorPath, ["show", "refs/work/base/pr:change.md"])).toBe(
      "a pull request",
    );
    await expect(
      fetchIntoMirror({
        mirrorPath,
        url: host.url,
        coldMain: "f".repeat(40),
        ref: "missing",
        history: "none",
        pin: "refs/work/base/pr",
      }),
    ).rejects.toThrow("Could not fetch 'missing'");
    expect(git(mirrorPath, ["rev-parse", "refs/work/base/pr"])).toBe(host.head);
  });

  it("starts a chat on a pull request, its base kept and its workspace seeded, while the copy cannot fill", async () => {
    const host = await codeHost();
    const gated = gatedStore();
    await originOf({ host, inner: gated.inner });
    const { backend, manager, mirror } = coldReplica(gated.store);
    const session = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
    const pin = `refs/work/base/${session}`;

    // The copy cannot fill: every part of every pack waits. A start lends
    // nothing, fetches its base, keeps it in the origin from the mirror
    // alone, stands the chat on it, and seeds its first turn.
    await within(5_000, manager.lendToMirror(args), "Lending");
    const { commit } = await within(
      20_000,
      pinInMirror({
        mirrorPath: mirror,
        url: host.url,
        ref: "pr",
        pin,
        history: "none",
        keep: (arrived) =>
          manager.keepInOrigin({
            ...args,
            from: mirror,
            commit: arrived,
            ref: `refs/work/pins/${session}/base`,
          }),
      }),
      "The fetch, and keeping the base",
    );
    await within(
      10_000,
      manager.setSessionBase({
        ...args,
        sessionId: session,
        pin,
        commit,
        history: "none",
      }),
      "Standing the chat on it",
    );
    const seed = await within(
      10_000,
      manager.openSessionRepository({ ...args, sessionId: session }),
      "The seed",
    );
    try {
      expect(
        new TextDecoder().decode(
          (await seed.readFile("change.md")) ?? undefined,
        ),
      ).toBe("a pull request\n");
    } finally {
      await seed.dispose();
    }

    expect(commit).toBe(host.head);
    expect(await borrowedObjects(mirror)).toEqual([]);
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    expect(
      await backend.withOrigin(TENANT, PROJECT, (origin) =>
        origin.resolveRef(`refs/work/pins/${session}/base`),
      ),
    ).toBe(commit);
    // Read whole on a replica that holds nothing, from the store alone.
    gated.open();
    await backend.warmed(TENANT, PROJECT);
    const cold = coldReplica(gated.inner);
    const target = path.join(temp, "read-back");
    await initManagedRepository({ path: target, bare: true });
    await cold.backend.withOrigin(TENANT, PROJECT, (origin) =>
      origin.send({ repoPath: target, commit }),
    );
    expect(
      git(target, ["rev-list", "--objects", "--missing=print", commit])
        .split("\n")
        .filter((line) => line.startsWith("?")),
    ).toEqual([]);

    // Filled, a start lends.
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(true);
    await manager.lendToMirror(args);
    expect(await borrowedObjects(mirror)).not.toEqual([]);
  }, 60_000);

  it("keeps reading whole a pin kept while the copy was cold, once it is lent and the origin is compacted elsewhere", async () => {
    const host = await codeHost();
    const gated = gatedStore();
    await originOf({ host, inner: gated.inner });
    const { backend, manager, mirror } = coldReplica(gated.store);
    const pin = "refs/work/base/s1";
    const { commit } = await fetchIntoMirror({
      mirrorPath: mirror,
      url: host.url,
      ref: "pr",
      pin,
      history: "none",
    });
    await manager.keepInOrigin({
      ...args,
      from: mirror,
      commit,
      ref: "refs/work/pins/s1/base",
    });
    // A chat's start sets the copy filling, and a later one lends.
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    gated.open();
    await backend.warmed(TENANT, PROJECT);
    await manager.lendToMirror(args);
    expect(await borrowedObjects(mirror)).not.toEqual([]);

    // Another replica compacts, well past the grace period.
    const elsewhere = newOrigin({
      store: gated.inner,
      cachePath: path.join(temp, "compacting-cache"),
    });
    const later = () => Date.now() + 3 * 24 * 60 * 60_000;
    await elsewhere.compact({
      tenantId: TENANT,
      projectId: PROJECT,
      roots: [],
      retireAfterMs: 0,
      now: later,
    });
    await elsewhere.compact({
      tenantId: TENANT,
      projectId: PROJECT,
      roots: [],
      retireAfterMs: 0,
      now: () => later() + 2 * 24 * 60 * 60_000,
    });

    // This replica's copy comes up to the store: what no pack lists goes.
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    await backend.warmed(TENANT, PROJECT);
    // Work never repacks a mirror: what it fetched before it borrowed
    // anything is its own, and the rest the origin keeps.
    expect(
      git(mirror, ["rev-list", "--objects", "--missing=print", pin])
        .split("\n")
        .filter((line) => line.startsWith("?")),
    ).toEqual([]);
  }, 60_000);

  it("pins a new review without reading an unrelated pack when main is already cached", async () => {
    const host = await codeHost();
    const inner = new InMemoryObjectStore();
    await originOf({ host, inner });
    let reads = 0;
    const counted = gatedStore(inner, () => {
      reads++;
      return false;
    });
    const { manager, backend, mirror } = coldReplica(counted.store);
    await manager.lendToMirror(args);
    await backend.warmed(TENANT, PROJECT);

    // A different replica publishes a pack after this one has gathered main.
    const other = path.join(temp, "other");
    git(temp, ["clone", "-q", host.work, other]);
    for (let i = 0; i < 600; i++)
      await fs.writeFile(path.join(other, `other-${i}.txt`), `other ${i}`);
    git(other, ["add", "."]);
    git(other, ["commit", "-qm", "Another session"]);
    const saved = git(other, ["rev-parse", "HEAD"]);
    const writer = newOrigin({
      store: inner,
      cachePath: path.join(temp, "other-cache"),
    });
    await writer.withOrigin(TENANT, PROJECT, async (origin) => {
      const ref = "refs/sessions/other";
      await origin.receive({ repoPath: other, commit: saved, ref });
      await origin.updateRef({ ref, sha: saved });
    });
    const packs = () => inner.list(`${TENANT}/${PROJECT}/packs/`);
    const original = await packs();
    expect(original).toHaveLength(2);
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(true);
    await manager.lendToMirror(args);
    const before = reads;
    expect(before).toBeGreaterThan(0);
    const sessionId = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
    const pin = `refs/work/base/${sessionId}`;
    const ref = `refs/work/pins/${sessionId}/base`;
    const { commit } = await pinInMirror({
      mirrorPath: mirror,
      url: host.url,
      ref: "pr",
      pin,
      history: "none",
      keep: (tip) =>
        manager.keepInOrigin({ ...args, from: mirror, commit: tip, ref }),
    });
    expect(commit).toBe(host.head);
    await manager.setSessionBase({
      ...args,
      sessionId,
      pin,
      commit,
      history: "none",
    });
    expect(reads).toBe(before);
    expect(await packs()).toEqual(original);
    expect(
      await backend.withOrigin(TENANT, PROJECT, (origin) =>
        origin.resolveRef(ref),
      ),
    ).toBe(host.head);
    const replica = newOrigin({
      store: inner,
      cachePath: path.join(temp, "fresh-cache"),
    });
    const target = path.join(temp, "recovered");
    await initManagedRepository({ path: target, bare: true });
    await replica.withOrigin(TENANT, PROJECT, (origin) =>
      origin.send({ repoPath: target, commit: host.head }),
    );
    expect(git(target, ["show", `${host.head}:change.md`])).toBe(
      "a pull request",
    );
    expect(git(target, ["show", `${host.head}:file-0.ts`])).toBe(
      "export const value0 = 0;",
    );
  }, 60_000);

  it("lends only once the refill under way is over, not when main's pack is in", async () => {
    const host = await codeHost();
    // A second pack, a chat's large save, listed after main's.
    const chat = path.join(temp, "chat-work");
    git(temp, ["clone", "--quiet", host.work, chat]);
    for (let index = 0; index < 600; index++)
      await fs.writeFile(
        path.join(chat, `chat-${index}.ts`),
        `export const chat${index} = ${index};\n`,
      );
    git(chat, ["add", "-A"]);
    git(chat, ["commit", "--quiet", "-m", "A chat's large save"]);
    const saved = git(chat, ["rev-parse", "HEAD"]);
    const inner = new InMemoryObjectStore();
    await originOf({ host, inner });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const writer = newOrigin({
      store: inner,
      cachePath: path.join(temp, "writer-cache"),
    });
    await writer.withOrigin(TENANT, PROJECT, async (origin) => {
      await origin.receive({
        repoPath: chat,
        commit: saved,
        ref: "refs/sessions/c",
      });
      await origin.updateRef({ ref: "refs/sessions/c", sha: saved });
    });
    const packs = await inner.list(`${TENANT}/${PROJECT}/packs/`);
    expect(packs).toHaveLength(2);
    const later = (packs[1] ?? "").split("/").pop()?.replace(".json", "") ?? "";
    // Main's pack comes; the chat's waits.
    const gated = gatedStore(inner, (key) => key.includes(later));
    const { backend } = coldReplica(gated.store);
    try {
      expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
      // Main's pack is installed in the copy; the chat's is being read.
      const holdsMain = async () => {
        const folder = path.join(temp, "cold-cache", TENANT, PROJECT);
        const generation = (
          await fs
            .readFile(path.join(folder, "current"), "utf8")
            .catch(() => "")
        ).trim();
        if (!generation) return false;
        try {
          git(path.join(folder, `${generation}.git`), [
            "cat-file",
            "-e",
            `${host.main}^{commit}`,
          ]);
          return true;
        } catch {
          return false;
        }
      };
      for (let tries = 0; !(await holdsMain()) && tries < 400; tries++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await holdsMain()).toBe(true);

      // Main is here, the refill is not over: a start would wait for it.
      expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    } finally {
      gated.open();
      await backend.warmed(TENANT, PROJECT);
    }
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(true);
  }, 60_000);

  it("saves without waiting for its copy to take in another replica's compaction", async () => {
    const host = await codeHost();
    const inner = new InMemoryObjectStore();
    await originOf({ host, inner });
    // This replica's copy is full and current.
    const before = newOrigin({
      store: inner,
      cachePath: path.join(temp, "cold-cache"),
    });
    expect(await before.readyToLend(TENANT, PROJECT)).toBe(false);
    await before.warmed(TENANT, PROJECT);
    expect(await before.readyToLend(TENANT, PROJECT)).toBe(true);
    // Another replica compacts, a few days on: a new pack, a new epoch.
    const elsewhere = newOrigin({
      store: inner,
      cachePath: path.join(temp, "compacting-cache"),
    });
    await elsewhere.compact({
      tenantId: TENANT,
      projectId: PROJECT,
      roots: [],
      retireAfterMs: 4 * 60 * 60_000,
      now: () => Date.now() + 3 * 24 * 60 * 60_000,
    });
    // Now none of the store's pack parts comes: a chat's work is saved.
    const gated = gatedStore(inner);
    const { backend } = coldReplica(gated.store);
    git(host.work, ["checkout", "--quiet", "--detach", host.main]);
    await fs.writeFile(path.join(host.work, "saved.md"), "a chat's work\n");
    git(host.work, ["add", "-A"]);
    git(host.work, ["commit", "--quiet", "-m", "A chat's save"]);
    const saved = git(host.work, ["rev-parse", "HEAD"]);
    try {
      await within(
        10_000,
        backend.withOrigin(TENANT, PROJECT, async (origin) => {
          await origin.receive({
            repoPath: host.work,
            commit: saved,
            ref: "refs/sessions/c",
          });
          await origin.updateRef({ ref: "refs/sessions/c", sha: saved });
        }),
        "The save",
      );
      expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    } finally {
      gated.open();
      await backend.warmed(TENANT, PROJECT);
    }
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(true);
  }, 60_000);

  it("reads a few parts of a pack at once, and no more", async () => {
    const host = await codeHost();
    const gated = gatedStore();
    await originOf({ host, inner: gated.inner });
    // The pack cut in many small parts, as a large one is in 8 MiB ones.
    const base = `${TENANT}/${PROJECT}`;
    const [manifestKey] = await gated.inner.list(`${base}/packs/`);
    if (!manifestKey) throw new Error("No pack");
    const id = manifestKey.slice(`${base}/packs/`.length, -".json".length);
    const manifest: unknown = JSON.parse(
      new TextDecoder().decode((await gated.inner.get(manifestKey))?.data),
    );
    if (!manifest || typeof manifest !== "object" || !("parts" in manifest))
      throw new Error("No description");
    const chunks: Uint8Array[] = [];
    for (let part = 0; part < Number(manifest.parts); part++) {
      const key = `${base}/pack-parts/${id}/${String(part).padStart(6, "0")}`;
      const stored = await gated.inner.get(key);
      if (stored) chunks.push(stored.data);
      await gated.inner.delete(key);
    }
    const whole = Buffer.concat(chunks);
    const parts = 24;
    const size = Math.ceil(whole.byteLength / parts);
    for (let part = 0; part < parts; part++)
      await gated.inner.put(
        `${base}/pack-parts/${id}/${String(part).padStart(6, "0")}`,
        whole.subarray(part * size, (part + 1) * size),
      );
    await gated.inner.put(
      manifestKey,
      new TextEncoder().encode(JSON.stringify({ ...manifest, parts })),
    );
    const { backend } = coldReplica(gated.store);
    gated.slow(20);
    gated.open();

    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    await backend.warmed(TENANT, PROJECT);

    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(true);
    expect(gated.most()).toBeGreaterThan(1);
    expect(gated.most()).toBeLessThanOrEqual(4);
  }, 60_000);

  it("reads no more than two packs, and four parts, at once, however many projects fill", async () => {
    const host = await codeHost();
    const inner = new InMemoryObjectStore();
    const projects = [
      "b1c2d3e4-f5a6-7890-abcd-ef1234567801",
      "b1c2d3e4-f5a6-7890-abcd-ef1234567802",
      "b1c2d3e4-f5a6-7890-abcd-ef1234567803",
    ];
    for (const project of projects) {
      await originOf({ host, inner, project });
      await cutPack({ inner, project, parts: 12 });
    }
    // Every part read waits a little, and is counted, by pack.
    let reading = 0;
    let most = 0;
    const packs = new Map<string, number>();
    let mostPacks = 0;
    const store: ObjectStore = {
      ...inner,
      get: async (key) => {
        if (!key.includes("/pack-parts/")) return inner.get(key);
        const pack = key.split("/pack-parts/")[1]?.split("/")[0] ?? "";
        reading++;
        most = Math.max(most, reading);
        packs.set(pack, (packs.get(pack) ?? 0) + 1);
        mostPacks = Math.max(mostPacks, packs.size);
        try {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return await inner.get(key);
        } finally {
          reading--;
          const left = (packs.get(pack) ?? 1) - 1;
          if (left === 0) packs.delete(pack);
          else packs.set(pack, left);
        }
      },
      has: (key) => inner.has(key),
      put: (key, data, opts) => inner.put(key, data, opts),
      list: (prefix) => inner.list(prefix),
      entries: (prefix) => inner.entries(prefix),
      delete: (key, opts) => inner.delete(key, opts),
      deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
    };
    const { backend } = coldReplica(store);

    for (const project of projects)
      expect(await backend.readyToLend(TENANT, project)).toBe(false);
    for (const project of projects) await backend.warmed(TENANT, project);

    for (const project of projects)
      expect(await backend.readyToLend(TENANT, project)).toBe(true);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
    expect(mostPacks).toBe(2);
  }, 60_000);

  it("stops a keep's upload when its start stops, and stores none of it", async () => {
    const host = await codeHost();
    const inner = new InMemoryObjectStore();
    await originOf({ host, inner });
    // A pull request of many files: kept as a pack, stored from the mirror.
    const work = path.join(temp, "large-work");
    git(temp, ["clone", "--quiet", host.work, work]);
    for (let index = 0; index < 700; index++)
      await fs.writeFile(
        path.join(work, `large-${index}.ts`),
        `export const large${index} = ${index};\n`,
      );
    git(work, ["add", "-A"]);
    // Background maintenance can remove loose objects as the local bare
    // clone below copies them.
    git(work, [
      "-c",
      "maintenance.auto=false",
      "commit",
      "--quiet",
      "-m",
      "A large pull request",
    ]);
    const large = git(work, ["rev-parse", "HEAD"]);
    git(work, ["branch", "large", large]);
    const url = path.join(temp, "large.git");
    git(temp, ["clone", "--quiet", "--bare", work, url]);
    // The start is stopped while the keep marks where the history ends.
    const stop = new AbortController();
    let marked: () => void = () => {};
    const marking = new Promise<void>((resolve) => {
      marked = resolve;
    });
    const store: ObjectStore = {
      ...inner,
      get: (key) => inner.get(key),
      has: (key) => inner.has(key),
      put: async (key, data, opts) => {
        if (key.includes("/shallow/")) {
          stop.abort(new Error("the start was stopped"));
          marked();
        }
        return inner.put(key, data, opts);
      },
      list: (prefix) => inner.list(prefix),
      entries: (prefix) => inner.entries(prefix),
      delete: (key, opts) => inner.delete(key, opts),
      deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
    };
    const { backend, manager, mirror } = coldReplica(store);
    const { commit } = await fetchIntoMirror({
      mirrorPath: mirror,
      url: `file://${url}`,
      ref: "large",
      pin: "refs/work/base/s1",
      history: "none",
    });
    const packsBefore = await inner.list(`${TENANT}/${PROJECT}/packs/`);

    await expect(
      within(
        10_000,
        manager.keepInOrigin({
          ...args,
          from: mirror,
          commit,
          ref: "refs/work/pins/s1/base",
          signal: stop.signal,
        }),
        "The keep",
      ),
    ).rejects.toThrow("the start was stopped");
    await marking;

    expect(await inner.list(`${TENANT}/${PROJECT}/packs/`)).toEqual(
      packsBefore,
    );
    await backend.warmed(TENANT, PROJECT);
  }, 60_000);

  it("stops waiting for the copy when its caller stops, and the refill runs on", async () => {
    const host = await codeHost();
    const gated = gatedStore();
    await originOf({ host, inner: gated.inner });
    const { backend } = coldReplica(gated.store);
    // A refill holds the copy while it reads parts that do not come.
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    const target = path.join(temp, "reader");
    await initManagedRepository({ path: target, bare: true });
    const stop = new AbortController();

    const reading = backend.withOrigin(
      TENANT,
      PROJECT,
      (origin) =>
        origin.send({ repoPath: target, commit: host.main, borrow: true }),
      { signal: stop.signal },
    );
    stop.abort(new Error("the start was stopped"));

    await expect(within(5_000, reading, "The read")).rejects.toThrow(
      "the start was stopped",
    );
    gated.open();
    await backend.warmed(TENANT, PROJECT);
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(true);
  }, 60_000);
});

describe("a replica's copy of the origin when its server shuts down (ADR 0383)", () => {
  /** Every file under `folder`, with its size: what is written there. */
  async function files(folder: string): Promise<string[]> {
    const found: string[] = [];
    const walk = async (at: string): Promise<void> => {
      for (const entry of await fs
        .readdir(at, { withFileTypes: true })
        .catch(() => [])) {
        const file = path.join(at, entry.name);
        if (entry.isDirectory()) await walk(file);
        else
          found.push(
            `${path.relative(folder, file)} ${(await fs.stat(file).catch(() => null))?.size}`,
          );
      }
    };
    await walk(folder);
    return found.sort();
  }

  it("stops a refill reading a pack, leaves nothing half read, and the next process fills the copy whole", async () => {
    const host = await codeHost();
    // The pack's first part arrives; the rest wait, as Git indexes it.
    const gated = gatedStore(
      new InMemoryObjectStore(),
      (key) => !key.endsWith("/000000"),
    );
    await originOf({ host, inner: gated.inner });
    await cutPack({ inner: gated.inner, project: PROJECT, parts: 3 });
    const { backend } = coldReplica(gated.store);
    const cache = path.join(temp, "cold-cache");
    const scratch = async () =>
      (await files(cache)).filter((file) =>
        /(^|\/)incoming-|tmp_pack|tmp_idx/.test(file),
      );

    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    for (let tries = 0; (await scratch()).length === 0 && tries < 400; tries++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(await scratch()).not.toEqual([]);

    await within(5_000, backend.close(), "The close");

    // Nothing half read is left, and nothing writes there any more.
    expect(await scratch()).toEqual([]);
    const after = await files(cache);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await files(cache)).toEqual(after);
    expect(spawnSync("pgrep", ["-f", cache], { encoding: "utf8" }).stdout).toBe(
      "",
    );
    // A closed origin starts no refill.
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    expect(await scratch()).toEqual([]);

    // The next process on the same disk fills the copy, and reads it whole.
    gated.open();
    const next = coldReplica(gated.store).backend;
    expect(await next.readyToLend(TENANT, PROJECT)).toBe(false);
    await within(20_000, next.warmed(TENANT, PROJECT), "The refill");
    expect(await next.readyToLend(TENANT, PROJECT)).toBe(true);
    const main = await next.withOrigin(TENANT, PROJECT, (origin) =>
      origin.readObject(host.main),
    );
    expect(main.type).toBe("commit");
  }, 60_000);

  it("fails a pack whose bytes Git cannot read at once, and leaves nothing of it", async () => {
    const host = await codeHost();
    const inner = new InMemoryObjectStore();
    await originOf({ host, inner });
    // Every part of every pack is garbage, more than a pipe holds.
    const garbled: ObjectStore = {
      get: async (key) =>
        key.includes("/pack-parts/")
          ? { data: new Uint8Array(8 * 1024 * 1024).fill(7), etag: "garbled" }
          : inner.get(key),
      has: (key) => inner.has(key),
      put: (key, data, opts) => inner.put(key, data, opts),
      list: (prefix) => inner.list(prefix),
      entries: (prefix) => inner.entries(prefix),
      delete: (key, opts) => inner.delete(key, opts),
      deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
    };
    const { backend } = coldReplica(garbled);
    // A file of main's: only its pack holds it.
    const file = git(host.work, ["rev-parse", `${host.main}:file-0.ts`]);
    expect(await inner.has(`${TENANT}/${PROJECT}/objects/${file}`)).toBe(false);

    await expect(
      within(
        10_000,
        backend.withOrigin(TENANT, PROJECT, (origin) =>
          origin.readObject(file),
        ),
        "The read",
      ),
    ).rejects.toThrow("Could not read a pack");

    expect(
      (await files(path.join(temp, "cold-cache"))).filter((file) =>
        /(^|\/)incoming-|tmp_pack|tmp_idx/.test(file),
      ),
    ).toEqual([]);
  }, 60_000);
});

describe("a fetch into the mirror that its start stopped (ADR 0383)", () => {
  /** A code host that takes a request and never answers. */
  async function silentHost() {
    const sockets = new Set<Socket>();
    let closed = 0;
    const server = http.createServer((request) => {
      sockets.add(request.socket);
      request.socket.once("close", () => {
        closed++;
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("The server has no port");
    const { port } = address;
    return {
      url: `http://127.0.0.1:${port}/repository.git`,
      requests: () => sockets.size,
      closed: () => closed,
      stop: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  /**
   * A code host over smart HTTP (protocol v2) that answers a fetch with
   * its refs and where the history it sends ends, then never sends the
   * pack: Git holds the mirror's `shallow.lock` meanwhile.
   */
  async function stallingHost(repository: string) {
    let stalled: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      stalled = resolve;
    });
    const sockets = new Set<Socket>();
    const run = (gitArgs: readonly string[], input: Buffer) =>
      new Promise<Buffer>((resolve, reject) => {
        const child = spawn("git", [...gitArgs], {
          env: { ...process.env, GIT_PROTOCOL: "version=2" },
        });
        const out: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.once("error", reject);
        child.once("close", () => resolve(Buffer.concat(out)));
        // A request that arrives as the test ends finds its repository
        // removed: upload-pack exits before reading, and its answer (none)
        // is what `close` reports.
        child.stdin.once("error", () => {});
        child.stdin.end(input);
      });
    const server = http.createServer((request, response) => {
      sockets.add(request.socket);
      const body: Buffer[] = [];
      request.on("data", (chunk: Buffer) => body.push(chunk));
      request.on("end", async () => {
        const raw = Buffer.concat(body);
        const input =
          request.headers["content-encoding"] === "gzip"
            ? gunzipSync(raw)
            : raw;
        if (request.method === "GET") {
          response.writeHead(200, {
            "content-type": "application/x-git-upload-pack-advertisement",
          });
          response.end(
            await run(
              [
                "upload-pack",
                "--stateless-rpc",
                "--advertise-refs",
                repository,
              ],
              Buffer.alloc(0),
            ),
          );
          return;
        }
        const output = await run(
          ["upload-pack", "--stateless-rpc", repository],
          input,
        );
        response.writeHead(200, {
          "content-type": "application/x-git-upload-pack-result",
        });
        const packfile = output.indexOf("packfile\n");
        if (!input.includes("command=fetch") || packfile < 0) {
          response.end(output);
          return;
        }
        // Where history ends, the pack's header, and then nothing.
        response.write(output.subarray(0, packfile + "packfile\n".length));
        stalled();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("The server has no port");
    return {
      url: `http://127.0.0.1:${address.port}/repository.git`,
      reached,
      stop: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it("leaves no lock behind when a fetch that ends history is stopped while its pack arrives", async () => {
    const host = await codeHost();
    const stalling = await stallingHost(path.join(temp, "host.git"));
    const mirror = path.join(temp, "mirror.git");
    const held = () =>
      fs.access(path.join(mirror, "shallow.lock")).then(
        () => true,
        () => false,
      );
    try {
      await fetchIntoMirror({
        mirrorPath: mirror,
        url: host.url,
        ref: "main",
        pin: "refs/work/base/s0",
        history: "none",
      });
      // Another writer's lock, taken before the fetch: never its to remove.
      const theirs = path.join(mirror, "refs", "work", "theirs.lock");
      await fs.writeFile(theirs, "");
      const stop = new AbortController();
      const fetching = fetchIntoMirror({
        mirrorPath: mirror,
        url: stalling.url,
        ref: "pr",
        pin: "refs/work/base/s1",
        history: "none",
        signal: stop.signal,
      });
      fetching.catch(() => {});
      await within(10_000, stalling.reached, "The host");
      for (let tries = 0; !(await held()) && tries < 200; tries++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await held()).toBe(true);

      stop.abort(new Error("the start was stopped"));
      await expect(within(10_000, fetching, "The fetch")).rejects.toThrow(
        "the start was stopped",
      );

      // Answered once Git, and the helper that talked to the host, are gone.
      expect(
        spawnSync("pgrep", ["-f", stalling.url], { encoding: "utf8" }).stdout,
      ).toBe("");
      expect(await held()).toBe(false);
      expect(
        await fs.access(theirs).then(
          () => true,
          () => false,
        ),
      ).toBe(true);
      await fs.rm(theirs);
      const next = await within(
        10_000,
        fetchIntoMirror({
          mirrorPath: mirror,
          url: host.url,
          ref: "pr",
          pin: "refs/work/base/s2",
          history: "none",
        }),
        "The next fetch",
      );
      expect(next.commit).toBe(host.head);
    } finally {
      await stalling.stop();
    }
  }, 60_000);

  it("removes the locks a Git that had to be killed left, and no others", async () => {
    const host = await codeHost();
    const mirror = path.join(temp, "mirror.git");
    const exists = (file: string) =>
      fs.access(file).then(
        () => true,
        () => false,
      );
    await fetchIntoMirror({
      mirrorPath: mirror,
      url: host.url,
      ref: "main",
      pin: "refs/work/base/s0",
      history: "none",
    });
    // A Git whose fetch takes the mirror's locks and ignores SIGTERM.
    const real = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    const bin = path.join(temp, "bin");
    await fs.mkdir(bin);
    const marker = String(3000 + Math.floor(Math.random() * 1000));
    await fs.writeFile(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'for arg in "$@"; do',
        '  if [ "$arg" = fetch ]; then',
        "    trap '' TERM",
        '    : > "$2/shallow.lock"',
        '    : > "$2/refs/work/fetching.lock"',
        `    exec sleep ${marker}`,
        "  fi",
        "done",
        `exec ${JSON.stringify(real)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // Another writer's lock, taken before the fetch: never its to remove.
    const theirs = path.join(mirror, "refs", "work", "theirs.lock");
    await fs.writeFile(theirs, "");
    const shallow = path.join(mirror, "shallow.lock");
    const inheritedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${inheritedPath ?? ""}`;
    try {
      const stop = new AbortController();
      const fetching = fetchIntoMirror({
        mirrorPath: mirror,
        url: host.url,
        ref: "pr",
        pin: "refs/work/base/s1",
        history: "none",
        signal: stop.signal,
      });
      fetching.catch(() => {});
      for (let tries = 0; !(await exists(shallow)) && tries < 200; tries++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await exists(shallow)).toBe(true);

      const stoppedAt = Date.now();
      stop.abort(new Error("the start was stopped"));
      await expect(within(10_000, fetching, "The fetch")).rejects.toThrow(
        "the start was stopped",
      );

      // Killed once asking it to stop was not enough.
      expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(2_900);
      expect(
        spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" })
          .stdout,
      ).toBe("");
      expect(await exists(shallow)).toBe(false);
      expect(await exists(path.join(mirror, "refs/work/fetching.lock"))).toBe(
        false,
      );
      expect(await exists(theirs)).toBe(true);
    } finally {
      process.env.PATH = inheritedPath;
    }
    await fs.rm(theirs);
    const next = await within(
      10_000,
      fetchIntoMirror({
        mirrorPath: mirror,
        url: host.url,
        ref: "pr",
        pin: "refs/work/base/s2",
        history: "none",
      }),
      "The next fetch",
    );
    expect(next.commit).toBe(host.head);
  }, 60_000);

  it("removes only the lock files that appeared since its snapshot", async () => {
    const mirror = path.join(temp, "locks.git");
    execFileSync("git", [
      "init",
      "--quiet",
      "--bare",
      "--initial-branch=main",
      mirror,
    ]);
    const at = (...parts: string[]) => path.join(mirror, ...parts);
    await fs.mkdir(at("refs", "work", "base"), { recursive: true });
    const before = [at("packed-refs.lock"), at("refs", "work", "theirs.lock")];
    for (const file of before) await fs.writeFile(file, "");
    const locks = await lockSnapshot(mirror);
    const after = [
      at("shallow.lock"),
      at("HEAD.lock"),
      at("refs", "work", "base", "s1.lock"),
    ];
    for (const file of after) await fs.writeFile(file, "");

    const removed = await locks.removeNew();

    expect(removed.sort()).toEqual([...after].sort());
    for (const file of before)
      expect(
        await fs.access(file).then(
          () => true,
          () => false,
        ),
      ).toBe(true);
    for (const file of after)
      expect(
        await fs.access(file).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
  });

  it("stops Git, frees the mirror, and one waiting behind it stops waiting at once", async () => {
    const host = await codeHost();
    const silent = await silentHost();
    const mirror = path.join(temp, "mirror.git");
    try {
      const first = new AbortController();
      const second = new AbortController();
      const hanging = fetchIntoMirror({
        mirrorPath: mirror,
        url: silent.url,
        ref: "main",
        pin: "refs/work/base/s1",
        history: "none",
        signal: first.signal,
      });
      hanging.catch(() => {});
      // Git has asked the code host, which says nothing.
      for (let tries = 0; silent.requests() === 0 && tries < 200; tries++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(silent.requests()).toBe(1);
      const waiting = fetchIntoMirror({
        mirrorPath: mirror,
        url: host.url,
        ref: "main",
        pin: "refs/work/base/s2",
        history: "none",
        signal: second.signal,
      });

      second.abort(new Error("the second start was stopped"));
      await expect(within(2_000, waiting, "The wait")).rejects.toThrow(
        "the second start was stopped",
      );
      first.abort(new Error("the first start was stopped"));
      await expect(within(5_000, hanging, "The fetch")).rejects.toThrow(
        "the first start was stopped",
      );
      // Git is gone: its connection closed.
      for (let tries = 0; silent.closed() === 0 && tries < 200; tries++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(silent.closed()).toBe(1);

      const next = await within(
        10_000,
        fetchIntoMirror({
          mirrorPath: mirror,
          url: host.url,
          ref: "main",
          pin: "refs/work/base/s3",
          history: "none",
        }),
        "The next fetch",
      );
      expect(next.commit).toBe(host.main);
    } finally {
      await silent.stop();
    }
  }, 60_000);
});
