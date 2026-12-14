import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  FsBackend,
  InMemoryObjectStore,
  mirrorPins,
  ObjectRemoteBackend,
  type ObjectStore,
  ProjectManager,
  pinInMirror,
} from "@catamorphic/git";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  basePin,
  originPin,
  SessionWorkspaces,
} from "../services/session-workspaces.js";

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

/*
 * A chat start on a replica that has just started, whose copy of a large
 * origin is empty, never waits for it to fill (ADR 0383).
 */

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";
const SESSION = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const identity = { tenantId: TENANT, externalUserId: "alice" };

const git = (cwd: string, args: readonly string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=P", "-c", "user.email=p@example.test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-refill-"));
});
afterEach(async () => {
  await closeOrigins();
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

/** A store none of whose pack parts can be read until `open()`. */
function closedStore(inner: ObjectStore) {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const store: ObjectStore = {
    get: async (key) => {
      if (key.includes("/pack-parts/")) await gate;
      return inner.get(key);
    },
    has: (key) => inner.has(key),
    put: (key, data, opts) => inner.put(key, data, opts),
    list: (prefix) => inner.list(prefix),
    entries: (prefix) => inner.entries(prefix),
    delete: (key, opts) => inner.delete(key, opts),
    deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
    deletePrefix: (prefix) => inner.deletePrefix(prefix),
  };
  return { store, open: () => open() };
}

/** A code host that takes a fetch's request and never answers it. */
async function silentHost() {
  const sockets = new Set<Socket>();
  const server = http.createServer((request) => {
    sockets.add(request.socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("The server has no port");
  return {
    url: `http://127.0.0.1:${address.port}/repository.git`,
    requests: () => sockets.size,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A code host whose main is large enough to be a pack in the origin, a
 * pull request on it, and an origin holding main.
 */
async function projectOnCodeHost(inner: ObjectStore) {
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
  await fs.writeFile(path.join(work, "other.md"), "another pull request\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "Another pull request"]);
  const other = git(work, ["rev-parse", "HEAD"]);
  git(work, ["branch", "other", other]);
  git(work, ["reset", "--quiet", "--hard", main]);
  const url = path.join(temp, "host.git");
  git(temp, ["clone", "--quiet", "--bare", work, url]);
  const writer = newOrigin({
    store: inner,
    cachePath: path.join(temp, "writer-cache"),
  });
  await writer.initRemote(TENANT, PROJECT);
  await writer.withOrigin(TENANT, PROJECT, async (origin) => {
    await origin.receive({
      repoPath: work,
      commit: main,
      ref: "refs/heads/main",
    });
    await origin.updateRef({ ref: "refs/heads/main", sha: main });
  });
  return { url: `file://${url}`, main, head, other };
}

describe("a chat start on a replica whose copy of the origin is empty (ADR 0383)", () => {
  it("fetches its base and keeps it in the origin while the copy cannot fill at all", async () => {
    const inner = new InMemoryObjectStore();
    const host = await projectOnCodeHost(inner);
    const closed = closedStore(inner);
    const backend = newOrigin({
      store: closed.store,
      cachePath: path.join(temp, "cold-cache"),
    });
    const workspaces = new SessionWorkspaces({
      projectManager: new ProjectManager(
        new FsBackend(path.join(temp, "projects")),
        backend,
      ),
      origin: async () => ({ url: host.url, branch: "main" }),
      history: async () => "none",
    });
    try {
      const base = await within(
        15_000,
        workspaces.fetch({
          identity,
          projectId: PROJECT,
          sessionId: SESSION,
          ref: "pr",
          pin: basePin(SESSION),
        }),
        "The chat start",
      );

      expect(base.commit).toBe(host.head);
      // Kept in the origin all the same, from the mirror alone.
      expect(
        await backend.withOrigin(TENANT, PROJECT, (origin) =>
          origin.resolveRef(
            originPin({
              sessionId: SESSION,
              pin: basePin(SESSION),
              commit: host.head,
            }),
          ),
        ),
      ).toBe(host.head);
    } finally {
      closed.open();
      await backend.warmed(TENANT, PROJECT);
    }
  }, 60_000);

  it("keeps the bases of two starts made at once, whose pins outlive the next fetch's cleanup", async () => {
    const inner = new InMemoryObjectStore();
    const host = await projectOnCodeHost(inner);
    const closed = closedStore(inner);
    const backend = newOrigin({
      store: closed.store,
      cachePath: path.join(temp, "cold-cache"),
    });
    const manager = new ProjectManager(
      new FsBackend(path.join(temp, "projects")),
      backend,
    );
    const first = "1a2b3c4d-5e6f-4789-abcd-ef0123456789";
    const second = "2b3c4d5e-6f70-4890-abcd-ef0123456789";
    const third = "3c4d5e6f-7081-4901-abcd-ef0123456789";
    // Recorded once their starts end.
    const recorded = new Set<string>();
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url: host.url, branch: "main" }),
      history: async () => "none",
      recordedSessions: async ({ sessionIds }) =>
        new Map(
          sessionIds.flatMap((id) =>
            recorded.has(id) ? [[id, "open" as const]] : [],
          ),
        ),
    });
    const start = async (sessionId: string, ref: string) => {
      workspaces.beginStart({ sessionId });
      try {
        return await workspaces.fetch({
          identity,
          projectId: PROJECT,
          sessionId,
          ref,
          pin: basePin(sessionId),
        });
      } finally {
        recorded.add(sessionId);
        workspaces.endStart({ sessionId });
      }
    };
    try {
      // Two chats start at once on two pull requests, the copy cold.
      const [one, two] = await within(
        30_000,
        Promise.all([start(first, "pr"), start(second, "other")]),
        "The starts",
      );
      // A third start's fetch forgets every pin the origin does not keep.
      await within(30_000, start(third, "pr"), "The third start");

      expect([one.commit, two.commit]).toEqual([host.head, host.other]);
      const mirror = workspaces.mirrorPath({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      const pins = new Map(
        (
          await mirrorPins({
            mirrorPath: mirror,
            prefixes: ["refs/work/base/"],
          })
        ).map(({ pin, commit }) => [pin, commit]),
      );
      expect(pins.get(basePin(first))).toBe(host.head);
      expect(pins.get(basePin(second))).toBe(host.other);
      for (const [session, commit] of [
        [first, host.head],
        [second, host.other],
      ] as const)
        expect(
          await backend.withOrigin(TENANT, PROJECT, (origin) =>
            origin.resolveRef(
              originPin({ sessionId: session, pin: basePin(session), commit }),
            ),
          ),
        ).toBe(commit);
    } finally {
      closed.open();
      await backend.warmed(TENANT, PROJECT);
    }
  }, 90_000);

  it("stops while another holder keeps the mirror, the pins it forgets included", async () => {
    const inner = new InMemoryObjectStore();
    const host = await projectOnCodeHost(inner);
    const closed = closedStore(inner);
    const silent = await silentHost();
    const backend = newOrigin({
      store: closed.store,
      cachePath: path.join(temp, "cold-cache"),
    });
    const closedChat = "4d5e6f70-8192-4a01-abcd-ef0123456789";
    const holderChat = "5e6f7081-92a3-4b12-abcd-ef0123456789";
    let holding: Promise<unknown> = Promise.resolve();
    let asked = 0;
    let records: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      records = resolve;
    });
    const workspaces = new SessionWorkspaces({
      projectManager: new ProjectManager(
        new FsBackend(path.join(temp, "projects")),
        backend,
      ),
      origin: async () => ({ url: host.url, branch: "main" }),
      history: async () => "none",
      // The closed chat's pin is to be forgotten. Just before, another
      // fetch takes the mirror, and its code host never answers.
      recordedSessions: async () => {
        asked++;
        if (asked === 1) {
          holding = pinInMirror({
            mirrorPath: workspaces.mirrorPath({
              tenantId: TENANT,
              projectId: PROJECT,
            }),
            url: silent.url,
            ref: "main",
            pin: basePin(holderChat),
            history: "none",
            keep: async () => {},
          }).catch(() => {});
          for (let tries = 0; silent.requests() === 0 && tries < 400; tries++)
            await new Promise((resolve) => setTimeout(resolve, 25));
          records();
        }
        return new Map([[closedChat, "closed" as const]]);
      },
    });
    const start = (sessionId: string, signal?: AbortSignal) =>
      workspaces.fetch({
        identity,
        projectId: PROJECT,
        sessionId,
        ref: "pr",
        pin: basePin(sessionId),
        ...(signal ? { signal } : {}),
      });
    const ended = (promise: Promise<unknown>) =>
      promise.then(
        () => new Error("The start went on"),
        (error: unknown) => error,
      );
    try {
      // The closed chat started here before, and its pin is in the mirror.
      await within(30_000, start(closedChat), "The first start");
      const mirror = workspaces.mirrorPath({
        tenantId: TENANT,
        projectId: PROJECT,
      });

      // Stopped while it waits to forget that pin.
      const stop = new AbortController();
      const stopped = ended(start(SESSION, stop.signal));
      await within(15_000, answered, "The records");
      expect(silent.requests()).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      stop.abort(new Error("the start was stopped"));
      expect(
        String(await within(2_000, stopped, "The stopped start")),
      ).toContain("the start was stopped");

      // Stopped while lending waits for the mirror: it goes no further.
      const again = new AbortController();
      const waiting = ended(start(SESSION, again.signal));
      await new Promise((resolve) => setTimeout(resolve, 200));
      again.abort(new Error("the second start was stopped"));
      expect(
        String(await within(2_000, waiting, "The second start")),
      ).toContain("the second start was stopped");
      expect(asked).toBe(1);
      const pins = await mirrorPins({
        mirrorPath: mirror,
        prefixes: ["refs/work/base/"],
      });
      expect(pins.map(({ pin }) => pin)).toEqual([basePin(closedChat)]);
    } finally {
      await silent.stop();
      await holding;
      closed.open();
      await backend.warmed(TENANT, PROJECT);
    }
  }, 90_000);

  it("stands on nothing when the start was stopped, never on the project's own main", async () => {
    const inner = new InMemoryObjectStore();
    const host = await projectOnCodeHost(inner);
    const workspaces = new SessionWorkspaces({
      projectManager: new ProjectManager(
        new FsBackend(path.join(temp, "projects")),
        newOrigin({
          store: inner,
          cachePath: path.join(temp, "cache"),
        }),
      ),
      origin: async () => ({ url: host.url, branch: "main" }),
      history: async () => "none",
    });
    const stop = new AbortController();
    stop.abort(new Error("the start was stopped"));

    await expect(
      workspaces.defaultBase({
        identity,
        projectId: PROJECT,
        sessionId: SESSION,
        signal: stop.signal,
      }),
    ).rejects.toThrow("the start was stopped");
  }, 60_000);
});
