import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CacheArchivesService,
  type CacheStore,
  TransfersService,
} from "@catamorphic/core";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import {
  openTransfer,
  sealTransfer,
  type VolumeTransfer,
} from "@catamorphic/sandbox";
import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { directoryCacheStore } from "../../registry/src/machines-cache-store/machines-cache-store.js";
import {
  registerTransferRoutes,
  transferUrl,
} from "../src/workers/transfer-routes.js";

/*
 * The `machines-cache-store` recipe (ADR 0360): a cache store in a
 * directory, and the streams a machine sends an archive through. No
 * machine, cloud or object store is involved: the "machine" here is this
 * test's own `fetch`, streaming as the container backend does.
 */
const COMMIT = "a".repeat(40);
const OTHER = "b".repeat(40);
const MIB = 1024 * 1024;

const directories: string[] = [];
const temporary = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "work-cache-store-"));
  directories.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

async function* bytes(parts: readonly string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield Buffer.from(part);
}

async function text(
  stream: AsyncIterable<Uint8Array> | undefined,
): Promise<string | undefined> {
  if (!stream) return undefined;
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts).toString();
}

const key = (commit = COMMIT, project: string = randomUUID()) => ({
  project,
  environment: "review",
  cache: "pnpm",
  commit,
});

describe("a cache store in a directory (ADR 0360)", () => {
  it("keeps one archive per cache and revision, and answers nothing it does not have", async () => {
    const root = temporary();
    const store = directoryCacheStore({ root });
    const first = key();
    expect(await store.restore({ key: first })).toBeUndefined();
    await store.save({ key: first, archive: bytes(["one ", "archive"]) });
    expect(await text(await store.restore({ key: first }))).toBe("one archive");
    // Another revision, and another project, are other archives.
    expect(
      await store.restore({ key: { ...first, commit: OTHER } }),
    ).toBeUndefined();
    expect(
      await store.restore({ key: key(COMMIT, randomUUID()) }),
    ).toBeUndefined();
    // Saved again, it is replaced whole.
    await store.save({ key: first, archive: bytes(["two"]) });
    expect(await text(await store.restore({ key: first }))).toBe("two");
  });

  it("keeps nothing of a save that failed on its way", async () => {
    const root = temporary();
    const store = directoryCacheStore({ root });
    const target = key();
    await expect(
      store.save({
        key: target,
        archive: (async function* () {
          yield Buffer.from("half of it");
          throw new Error("the machine went away");
        })(),
      }),
    ).rejects.toThrow("the machine went away");
    expect(await store.restore({ key: target })).toBeUndefined();
    // No temporary file is left behind either.
    const left = fs.readdirSync(root, { recursive: true, withFileTypes: true });
    expect(left.filter((entry) => entry.isFile())).toEqual([]);
  });

  it("never writes outside its root, whatever a key says", async () => {
    const root = temporary();
    const outside = path.join(root, "outside");
    const store = directoryCacheStore({ root: path.join(root, "store") });
    const hostile = {
      project: "../../outside",
      environment: "../..",
      cache: "..",
      commit: COMMIT,
    };
    await store.save({ key: hostile, archive: bytes(["x"]) });
    expect(fs.existsSync(outside)).toBe(false);
    expect(await text(await store.restore({ key: hostile }))).toBe("x");
    await expect(
      store.save({
        key: { ...hostile, commit: "../escape" },
        archive: bytes(["x"]),
      }),
    ).rejects.toThrow("is not a commit");
  });

  it("keeps the newest archives of a cache and removes older ones as a save lands", async () => {
    const root = temporary();
    const store = directoryCacheStore({ root, keep: 2 });
    const project = randomUUID();
    const commits = ["1", "2", "3"].map((digit) => digit.repeat(40));
    for (const [index, commit] of commits.entries()) {
      await store.save({ key: key(commit, project), archive: bytes([commit]) });
      // Their order is their age.
      const file = path.join(root, project, "review", "pnpm", `${commit}.tar`);
      const at = new Date(Date.now() - (commits.length - index) * 60_000);
      fs.utimesSync(file, at, at);
    }
    await store.save({
      key: key("4".repeat(40), project),
      archive: bytes(["4"]),
    });
    const kept = fs
      .readdirSync(path.join(root, project, "review", "pnpm"))
      .sort();
    expect(kept).toEqual([`${"3".repeat(40)}.tar`, `${"4".repeat(40)}.tar`]);
  });
});

const schema = `cache_routes_${randomUUID().replaceAll("-", "")}`;
const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL })
  : undefined;
const db = pool ? createDatabase({ pool, schema }) : undefined;

describe.skipIf(!db)(
  "streaming a cache archive through the control plane",
  () => {
    const tenantId = randomUUID();
    const projectId = randomUUID();
    let app: FastifyInstance | undefined;
    let base = "";
    let root = "";
    let archives: CacheArchivesService | undefined;
    /** What the store saw of the latest save, as it arrived. */
    const seen = { firstChunkAfterProduced: -1 };
    let produced = 0;

    beforeAll(async () => {
      if (!db) return;
      await migrateToLatest({ db, schema });
      await db
        .insertInto("tenants")
        .values({ id: tenantId, name: "Cache routes" })
        .execute();
      await db
        .insertInto("projects")
        .values({ id: projectId, tenant_id: tenantId, name: "Caches" })
        .execute();
      for (const commit of [COMMIT, OTHER])
        await db
          .insertInto("published_revisions")
          .values({
            tenant_id: tenantId,
            project_id: projectId,
            commit_sha: commit,
            status: "applied",
          })
          .execute();
      root = fs.mkdtempSync(path.join(os.tmpdir(), "work-cache-routes-"));
      const directory = directoryCacheStore({ root });
      // The pack's store, slowed down, noting when its first bytes arrive.
      const store: CacheStore = {
        restore: (args) => directory.restore(args),
        save: ({ key: target, archive }) =>
          directory.save({
            key: target,
            archive: (async function* () {
              let first = true;
              for await (const chunk of archive) {
                if (first) seen.firstChunkAfterProduced = produced;
                first = false;
                await new Promise((resolve) => setTimeout(resolve, 2));
                yield chunk;
              }
            })(),
          }),
      };
      app = Fastify();
      const transfers = new TransfersService({
        db,
        secret: "transfers-test-secret-of-thirty-two-bytes",
        url: ({ transferId }) => transferUrl({ base, transferId }),
      });
      archives = new CacheArchivesService({ db, store, transfers });
      registerTransferRoutes(app, transfers);
      base = await app.listen({ host: "127.0.0.1", port: 0 });
    }, 60_000);

    afterAll(async () => {
      await app?.close();
      await db?.schema.dropSchema(schema).cascade().execute();
      await db?.destroy();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    const target = (commit = COMMIT) => ({
      project: projectId,
      environment: "review",
      cache: "pnpm",
      commit,
    });

    /** A machine's PUT of an archive it reads as it sends. */
    const put = async (to: VolumeTransfer, chunks: number) => {
      const hash = createHash("sha256");
      produced = 0;
      // Sealed with the transfer's key, as a machine sends it (ADR 0375).
      const sealed = sealTransfer({
        key: to.key,
        transferId: to.id,
        direction: "upload",
        plaintext: (async function* () {
          while (produced < chunks) {
            const chunk = Buffer.alloc(MIB, produced % 251);
            produced += 1;
            hash.update(chunk);
            yield chunk;
          }
        })(),
      });
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await sealed.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
      });
      const response = await fetch(to.url, {
        method: "PUT",
        headers: { ...to.headers, "content-type": "application/x-tar" },
        body,
        duplex: "half",
      });
      return { response, digest: () => hash.digest("hex") };
    };

    it("pipes a save into the store as it arrives, and a restore out of it, with the digest Work recorded", async () => {
      if (!archives) throw new Error("not set up");
      const offered = await archives.offer({
        tenantId,
        key: target(),
        fillId: randomUUID(),
        maxBytes: 64 * MIB,
      });
      if (!offered) throw new Error("not offered");
      expect(offered.to.url).toBe(
        `${base}/api/transfers/${offered.transferId}`,
      );
      const CHUNKS = 48;
      const sent = await put(offered.to, CHUNKS);
      // Taken, saying nothing of what it holds: a digest of the plaintext
      // would let anyone on the way confirm a guess (ADR 0375).
      expect(sent.response.status).toBe(204);
      expect(await sent.response.text()).toBe("");
      const digest = sent.digest();
      // The store read its first bytes long before the machine had produced
      // its last: nothing collected the archive on the way, and the slow
      // store held the machine back.
      expect(seen.firstChunkAfterProduced).toBeGreaterThan(0);
      expect(seen.firstChunkAfterProduced).toBeLessThan(CHUNKS / 2);
      expect(
        await archives.saved({
          ...offered,
          machine: { digest, sizeBytes: CHUNKS * MIB },
        }),
      ).toBe(true);
      const archive = await archives.find({
        projectId,
        environment: "review",
        cache: "pnpm",
        commit: COMMIT,
      });
      expect(archive).toMatchObject({ digest, sizeBytes: CHUNKS * MIB });
      if (!archive) throw new Error("not saved");
      // The same bytes come back, read a chunk at a time.
      const opened = await archives.open({ archive });
      const response = await fetch(opened.from.url, {
        headers: { ...opened.from.headers },
      });
      expect(response.status).toBe(200);
      const hash = createHash("sha256");
      let sizeBytes = 0;
      const reader = response.body?.getReader();
      for await (const chunk of openTransfer({
        key: opened.from.key,
        transferId: opened.from.id,
        direction: "download",
        sealed: (async function* () {
          for (;;) {
            const next = await reader?.read();
            if (!next || next.done) return;
            yield next.value;
          }
        })(),
      })) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
      }
      const received = { digest: hash.digest("hex"), sizeBytes };
      expect(received).toEqual({ digest, sizeBytes: CHUNKS * MIB });
      expect(
        await archives.restored({
          archive,
          transferId: opened.transferId,
          machine: received,
        }),
      ).toBe("verified");
    }, 120_000);

    it("serves a transfer to its token alone, once, and says when the store has nothing", async () => {
      if (!archives) throw new Error("not set up");
      const offered = await archives.offer({
        tenantId,
        key: target(OTHER),
        fillId: randomUUID(),
        maxBytes: 4 * MIB,
      });
      if (!offered) throw new Error("not offered");
      const wrong = await put(
        { ...offered.to, headers: { authorization: "Bearer nope" } },
        1,
      );
      expect(wrong.response.status).toBe(404);
      const none = await fetch(offered.to.url, { method: "PUT", body: "{}" });
      expect([404, 415]).toContain(none.status);
      const first = await put(offered.to, 2);
      expect(first.response.status).toBe(204);
      const again = await put(offered.to, 2);
      expect(again.response.status).toBe(404);
      // What the machine says it sent is not what passed: nothing is saved.
      expect(
        await archives.saved({
          ...offered,
          machine: { digest: "0".repeat(64), sizeBytes: 2 * MIB },
        }),
      ).toBe(false);
      expect(
        await archives.find({
          projectId,
          environment: "review",
          cache: "pnpm",
          commit: OTHER,
        }),
      ).toBeUndefined();
      // A save past the most its cache may hold is answered 413 after the
      // chunk that passed it, and the store keeps nothing of it.
      const large = await archives.offer({
        tenantId,
        key: target(OTHER),
        fillId: randomUUID(),
        maxBytes: 3 * MIB,
      });
      if (!large) throw new Error("not offered");
      const over = await put(large.to, 40).then(
        (sent) => sent.response.status,
        // A machine cut off mid-upload may see the reset before the answer.
        () => 413,
      );
      expect(over).toBe(413);
      expect(produced).toBeLessThan(40);
      // The store still holds the two chunks sent above, not a byte of
      // the save that was stopped.
      expect(
        fs.statSync(
          path.join(root, projectId, "review", "pnpm", `${OTHER}.tar`),
        ).size,
      ).toBe(2 * MIB);
      expect(
        fs
          .readdirSync(path.join(root, projectId, "review", "pnpm"))
          .filter((entry) => entry.startsWith(".saving-")),
      ).toEqual([]);
      expect(
        await archives.saved({
          ...large,
          machine: { digest: "0".repeat(64), sizeBytes: 40 * MIB },
        }),
      ).toBe(false);
      // A store whose archive grew since Work recorded it: the machine is
      // sent no more than the recorded size before the stream is cut.
      const recorded = await archives.find({
        projectId,
        environment: "review",
        cache: "pnpm",
        commit: COMMIT,
      });
      if (!recorded) throw new Error("the first test saved one");
      const file = path.join(
        root,
        projectId,
        "review",
        "pnpm",
        `${COMMIT}.tar`,
      );
      fs.appendFileSync(file, Buffer.alloc(8 * MIB, 9));
      const grown = await archives.open({ archive: recorded });
      const stream = await fetch(grown.from.url, {
        headers: { ...grown.from.headers },
      });
      let got = 0;
      const cut = await (async () => {
        const reader = stream.body?.getReader();
        for (;;) {
          const next = await reader?.read();
          if (!next || next.done) return false;
          got += next.value.byteLength;
        }
      })().catch(() => true);
      expect(cut).toBe(true);
      // What arrived, sealed: no more than the recorded size, the body's
      // 33-byte header and each frame's 20 bytes of length and tag (ADR
      // 0375).
      expect(got).toBeLessThanOrEqual(
        33 +
          recorded.sizeBytes +
          Math.ceil(recorded.sizeBytes / 65536 + 1) * 20,
      );
      expect(
        await archives.restored({
          archive: recorded,
          transferId: grown.transferId,
          machine: { digest: recorded.digest, sizeBytes: got },
        }),
      ).toBe("mismatch");
      // An archive Work recorded that the store no longer has.
      const saved = await archives.find({
        projectId,
        environment: "review",
        cache: "pnpm",
        commit: COMMIT,
      });
      if (!saved) throw new Error("the first test saved one");
      fs.rmSync(root, { recursive: true, force: true });
      const opened = await archives.open({ archive: saved });
      const missing = await fetch(opened.from.url, {
        headers: { ...opened.from.headers },
      });
      expect(missing.status).toBe(404);
      expect(
        await archives.restored({
          archive: saved,
          transferId: opened.transferId,
          machine: undefined,
        }),
      ).toBe("missing");
    }, 60_000);
  },
);
