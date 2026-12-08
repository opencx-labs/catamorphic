import crypto from "node:crypto";
import {
  type ObjectStore,
  type OriginCompactionReport,
  PreconditionFailedError,
} from "@catamorphic/server-sdk";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { originBytesStore, registerOriginSetup } from "./origin-storage.js";

const SECRET = "s".repeat(40);
const TENANT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();

/** A store in memory; `refuse` makes every call fail. */
function memoryStore(refuse = false): ObjectStore & {
  keys: Map<string, Uint8Array>;
} {
  const keys = new Map<string, Uint8Array>();
  const check = () => {
    if (refuse) throw new Error("Access Denied");
  };
  return {
    keys,
    get: async (key) => {
      check();
      const data = keys.get(key);
      return data ? { data, etag: "e" } : null;
    },
    has: async (key) => {
      check();
      return keys.has(key);
    },
    put: async (key, data) => {
      check();
      keys.set(key, data);
    },
    list: async (prefix) =>
      [...keys.keys()].filter((k) => k.startsWith(prefix)),
    entries: async () => [],
    delete: async (key) => {
      check();
      keys.delete(key);
    },
    deleteIfOlder: async () => false,
    deletePrefix: async () => {},
  };
}

/**
 * A records store that honors conditional writes and lets each read wait
 * a turn, as two boots at once would read the same absent record.
 */
function conditionalStore(): ObjectStore {
  const keys = new Map<string, { data: Uint8Array; etag: string }>();
  let versions = 0;
  return {
    get: async (key) => {
      // Read now, answered a turn later: both boots read the same state.
      const read = keys.get(key) ?? null;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return read;
    },
    has: async (key) => keys.has(key),
    put: async (key, data, opts) => {
      const current = keys.get(key);
      if (opts?.ifNoneMatch === "*" && current)
        throw new PreconditionFailedError(key);
      if (opts?.ifMatch !== undefined && current?.etag !== opts.ifMatch)
        throw new PreconditionFailedError(key);
      keys.set(key, { data, etag: `v${++versions}` });
    },
    list: async (prefix) =>
      [...keys.keys()].filter((key) => key.startsWith(prefix)),
    entries: async () => [],
    delete: async (key) => {
      keys.delete(key);
    },
    deleteIfOlder: async () => false,
    deletePrefix: async () => {},
  };
}

const report: OriginCompactionReport = {
  skipped: false,
  roots: 3,
  absentRoots: 0,
  reachable: 120,
  packBytes: 4096,
  packsRetired: 2,
  packsRemoved: 0,
  objectsRemoved: 10,
  marksRemoved: 0,
  bytesBefore: 9000,
  bytesAfter: 5000,
};

function operator(input: { origins?: boolean } = {}) {
  const app = Fastify();
  const compacted: string[] = [];
  // Bytes left in Postgres, moved to the bucket once.
  const left = new Map<string, number>([[PROJECT, 7]]);
  registerOriginSetup({
    app,
    operatorSecret: SECRET,
    compaction: () => ({
      compactProject: async ({ projectId }) => {
        compacted.push(projectId);
        return report;
      },
    }),
    projects: async ({ projectId }) =>
      [{ projectId: PROJECT, tenantId: TENANT }].filter(
        (project) => !projectId || project.projectId === projectId,
      ),
    origins:
      input.origins === false
        ? undefined
        : {
            moveBytes: async ({ projectId }) => {
              const moved = left.get(projectId) ?? 0;
              left.set(projectId, 0);
              return { moved, bytes: moved * 100 };
            },
          },
  });
  const call = (url: string, payload: unknown, secret = SECRET) =>
    app.inject({
      method: "POST",
      url,
      payload: payload as Record<string, unknown>,
      headers: { authorization: `Bearer ${secret}` },
    });
  return { app, call, compacted };
}

describe("origin storage on the operator listener (ADR 0376)", () => {
  it("answers only the operator credential", async () => {
    const { call } = operator();
    const response = await call(
      "/_work/operator/origins/compact",
      { projectId: PROJECT },
      "x".repeat(40),
    );
    expect(response.statusCode).toBe(401);
  });

  it("compacts one project's origin now and says what it did", async () => {
    const { call, compacted } = operator();
    const response = await call("/_work/operator/origins/compact", {
      projectId: PROJECT,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ projectId: PROJECT, report });
    expect(compacted).toEqual([PROJECT]);
    const missing = await call("/_work/operator/origins/compact", {
      projectId: crypto.randomUUID(),
    });
    expect(missing.statusCode).toBe(404);
  });

  it("moves Git's bytes to the bucket, and moving again moves nothing", async () => {
    const { call } = operator();
    const first = await call("/_work/operator/origins/move-bytes", {});
    expect(first.json()).toEqual({
      projects: [{ projectId: PROJECT, moved: 7, bytes: 700 }],
    });
    const again = await call("/_work/operator/origins/move-bytes", {
      projectId: PROJECT,
    });
    expect(again.json()).toEqual({
      projects: [{ projectId: PROJECT, moved: 0, bytes: 0 }],
    });
  });

  it("says a server on its own disk has no bytes to move", async () => {
    const { call } = operator({ origins: false });
    const response = await call("/_work/operator/origins/move-bytes", {});
    expect(response.statusCode).toBe(409);
  });
});

describe("the store for origins' Git bytes", () => {
  it("is the host's when it supplies one, and is tried before the server serves", async () => {
    const hook = memoryStore();
    const store = await originBytesStore({
      config: {},
      hooks: { originBytes: hook },
      objectStore: memoryStore(),
    });
    expect(store).toBe(hook);
    // The probe left nothing behind but the store's mark.
    expect([...hook.keys.keys()]).toEqual(["origins/bytes-store"]);
  });

  it("is none without a hook or a bucket", async () => {
    expect(
      await originBytesStore({
        config: {},
        hooks: {},
        objectStore: memoryStore(),
      }),
    ).toBeUndefined();
  });

  it("stops the boot when it refuses the probe, or when there is no Postgres", async () => {
    await expect(
      originBytesStore({
        config: {},
        hooks: { originBytes: memoryStore(true) },
        objectStore: memoryStore(),
      }),
    ).rejects.toThrow("Access Denied");
    await expect(
      originBytesStore({
        config: {},
        hooks: { originBytes: memoryStore() },
        objectStore: undefined,
      }),
    ).rejects.toThrow("network Postgres");
  });

  it("is the same on every replica: one with another store, or none, refuses to start", async () => {
    const postgres = memoryStore();
    const bucket = memoryStore();
    const boot = (originBytes?: ObjectStore) =>
      originBytesStore({
        config: {},
        hooks: originBytes ? { originBytes } : {},
        objectStore: postgres,
      });
    // Postgres kept the bytes first; a restart with a bucket moves them on.
    await boot();
    await boot(bucket);
    await boot(bucket);

    await expect(boot()).rejects.toThrow("this replica has none");
    await expect(boot(memoryStore())).rejects.toThrow(
      "not the one this deployment keeps them in",
    );
  });

  it("lets one of two first boots with different buckets win, and refuses the other", async () => {
    const postgres = conditionalStore();
    const boot = (originBytes: ObjectStore) =>
      originBytesStore({
        config: {},
        hooks: { originBytes },
        objectStore: postgres,
      });
    const results = await Promise.allSettled([
      boot(memoryStore()),
      boot(memoryStore()),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
  });
});
