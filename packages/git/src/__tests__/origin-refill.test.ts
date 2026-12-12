import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { borrowedObjects, initManagedRepository } from "../native-git.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import type { ObjectStore } from "../object-store.js";
import { ProjectManager } from "../project-manager.js";
import { fetchIntoMirror } from "../workspace-mirror.js";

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
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "origin-refill-"));
});
afterEach(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});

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
}) {
  const writer = new ObjectRemoteBackend({
    store: input.inner,
    cachePath: path.join(temp, "writer-cache"),
  });
  await writer.initRemote(TENANT, PROJECT);
  await writer.withOrigin(TENANT, PROJECT, async (origin) => {
    await origin.receive({
      repoPath: input.host.work,
      commit: input.host.main,
      ref: "refs/heads/main",
    });
    await origin.updateRef({ ref: "refs/heads/main", sha: input.host.main });
  });
  expect(
    await input.inner.list(`${TENANT}/${PROJECT}/packs/`),
  ).not.toHaveLength(0);
}

/** A replica just deployed: nothing of the origin on its disk. */
function coldReplica(store: ObjectStore) {
  const backend = new ObjectRemoteBackend({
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
  it("lends nothing and keeps nothing in the origin while it fills, then lends once it holds main", async () => {
    const host = await codeHost();
    const gated = gatedStore();
    await originOf({ host, inner: gated.inner });
    const { backend, manager, mirror } = coldReplica(gated.store);

    // The copy cannot fill: every part of every pack waits.
    await within(5_000, manager.lendToMirror(args), "Lending");
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(false);
    const { commit } = await within(
      10_000,
      fetchIntoMirror({
        mirrorPath: mirror,
        url: host.url,
        ref: "pr",
        pin: "refs/work/base/s1",
        history: "none",
      }),
      "The fetch",
    );
    await within(
      5_000,
      manager.keepInOrigin({
        ...args,
        from: mirror,
        commit,
        ref: "refs/work/pins/s1/base",
      }),
      "Keeping the pin",
    );

    expect(commit).toBe(host.head);
    // The mirror holds all its pin reaches: the origin need keep none of it.
    expect(await borrowedObjects(mirror)).toEqual([]);
    expect(
      await backend.withOrigin(TENANT, PROJECT, (origin) =>
        origin.resolveRef("refs/work/pins/s1/base"),
      ),
    ).toBeNull();

    // Once filled, a start lends, and a pin is kept in the origin.
    gated.open();
    await backend.warmed(TENANT, PROJECT);
    expect(await backend.readyToLend(TENANT, PROJECT)).toBe(true);
    await manager.lendToMirror(args);
    expect(await borrowedObjects(mirror)).not.toEqual([]);
    await manager.keepInOrigin({
      ...args,
      from: mirror,
      commit,
      ref: "refs/work/pins/s2/base",
    });
    expect(
      await backend.withOrigin(TENANT, PROJECT, (origin) =>
        origin.resolveRef("refs/work/pins/s2/base"),
      ),
    ).toBe(commit);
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
    const writer = new ObjectRemoteBackend({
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
