/**
 * Origins whose Git bytes are in an S3-compatible bucket, with refs and
 * records in another store (ADR 0376), end to end against a local
 * S3-compatible server:
 *
 *   WORK_TEST_S3_ENDPOINT          e.g. http://127.0.0.1:9000 (MinIO, RustFS)
 *   WORK_TEST_S3_ACCESS_KEY_ID
 *   WORK_TEST_S3_SECRET_ACCESS_KEY
 *
 * Skipped when they are not set. A bucket is made for the run and emptied
 * after it.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  FsBackend,
  InMemoryObjectStore,
  ObjectRemoteBackend,
  ProjectManager,
} from "@catamorphic/git";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S3ObjectStore } from "../s3-object-store.js";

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

const ENDPOINT = process.env.WORK_TEST_S3_ENDPOINT ?? "";
const ACCESS_KEY_ID = process.env.WORK_TEST_S3_ACCESS_KEY_ID ?? "";
const SECRET_ACCESS_KEY = process.env.WORK_TEST_S3_SECRET_ACCESS_KEY ?? "";
const describeIf =
  ENDPOINT && ACCESS_KEY_ID && SECRET_ACCESS_KEY ? describe : describe.skip;

const BUCKET = `work-origins-${crypto.randomUUID().slice(0, 8)}`;
const TENANT = crypto.randomUUID();
const DAY = 24 * 60 * 60_000;
const credentials = {
  accessKeyId: ACCESS_KEY_ID,
  secretAccessKey: SECRET_ACCESS_KEY,
};
const bucket = new S3ObjectStore({
  bucket: BUCKET,
  endpoint: ENDPOINT,
  region: "us-east-1",
  forcePathStyle: true,
  credentials,
});

let temp: string;
const git = (cwd: string, args: readonly string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=P", "-c", "user.email=p@example.test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

/** A repository as a code host has it: more files than a save stores singly. */
async function codeHost(name: string): Promise<string> {
  const work = path.join(temp, `${name}-work`);
  await fs.mkdir(work, { recursive: true });
  git(work, ["init", "--quiet", "--initial-branch=main"]);
  for (let index = 0; index < 600; index++) {
    const file = path.join(work, `src/group-${index % 20}/file-${index}.ts`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `export const value${index} = ${index};\n`);
  }
  await fs.mkdir(path.join(work, ".work"), { recursive: true });
  await fs.writeFile(path.join(work, ".work/project.json"), "{}\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "Start"]);
  const url = path.join(temp, `${name}.git`);
  git(temp, ["clone", "--quiet", "--bare", work, url]);
  git(url, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  return url;
}

/** One replica: its own disk, the shared records store and bucket. */
function replica(input: { records: InMemoryObjectStore; name: string }) {
  const backend = newOrigin({
    store: input.records,
    bytes: bucket,
    keyPrefix: "origins/",
    cachePath: path.join(temp, input.name, "cache"),
  });
  return {
    backend,
    manager: new ProjectManager(
      new FsBackend(path.join(temp, input.name, "copies")),
      backend,
    ),
  };
}

/** Whether `commit` and all it reaches is read on a replica with an empty disk. */
async function readsWhole(input: {
  backend: ObjectRemoteBackend;
  project: string;
  commit: string;
}) {
  const target = await fs.mkdtemp(path.join(temp, "read-"));
  git(target, ["init", "--quiet", "--bare"]);
  await input.backend.withOrigin(TENANT, input.project, (origin) =>
    origin.send({ repoPath: target, commit: input.commit }),
  );
  const missing = git(target, [
    "rev-list",
    "--objects",
    "--missing=print",
    input.commit,
  ])
    .split("\n")
    .filter((line) => line.startsWith("?"));
  expect(missing).toEqual([]);
}

describeIf(
  "origins with Git's bytes in an S3-compatible bucket (ADR 0376)",
  () => {
    beforeAll(async () => {
      temp = await fs.mkdtemp(path.join(os.tmpdir(), "origin-bucket-"));
      await new S3Client({
        endpoint: ENDPOINT,
        region: "us-east-1",
        forcePathStyle: true,
        credentials,
      }).send(new CreateBucketCommand({ Bucket: BUCKET }));
    });

    afterAll(async () => {
      await closeOrigins();
      await bucket.deletePrefix("");
      await new S3Client({
        endpoint: ENDPOINT,
        region: "us-east-1",
        forcePathStyle: true,
        credentials,
      })
        .send(new DeleteBucketCommand({ Bucket: BUCKET }))
        .catch(() => {});
      await fs.rm(temp, { recursive: true, force: true });
    });

    it("lists what it holds with sizes and times, and honors If-None-Match", async () => {
      const key = `probe/${crypto.randomUUID()}`;
      await bucket.put(key, new TextEncoder().encode("12345"));
      const [entry] = await bucket.entries(key);
      expect(entry?.bytes).toBe(5);
      expect(
        Math.abs((entry?.modified.getTime() ?? 0) - Date.now()),
      ).toBeLessThan(60_000);
      await expect(
        bucket.put(key, new TextEncoder().encode("again"), {
          ifNoneMatch: "*",
        }),
      ).rejects.toThrow("Conditional write failed");
      await bucket.delete(key);
    });

    it("attaches a repository, saves a chat and a draft, reads them after a cold boot, and compacts", async () => {
      const project = crypto.randomUUID();
      const records = new InMemoryObjectStore();
      const first = replica({ records, name: "first" });
      const url = await codeHost("attached");
      const repo = await first.manager.create(TENANT, project, {
        cloneFrom: { url, branch: "main" },
      });
      await repo.dispose();
      const main = await first.backend.withOrigin(TENANT, project, (origin) =>
        origin.resolveRef("refs/heads/main"),
      );
      if (!main) throw new Error("The attached repository has no main");
      // A chat's save: a commit on main, stored under the chat's ref.
      const work = path.join(temp, "chat");
      git(temp, ["init", "--quiet", work]);
      await first.backend.withOrigin(TENANT, project, (origin) =>
        origin.send({ repoPath: work, commit: main }),
      );
      git(work, ["checkout", "--quiet", "--detach", main]);
      await fs.writeFile(path.join(work, "chat.md"), "a chat's work\n");
      git(work, ["add", "-A"]);
      git(work, ["commit", "--quiet", "-m", "Chat"]);
      const chat = git(work, ["rev-parse", "HEAD"]);
      await first.backend.withOrigin(TENANT, project, async (origin) => {
        await origin.receive({
          repoPath: work,
          commit: chat,
          ref: "refs/sessions/c",
        });
        await origin.updateRef({ ref: "refs/sessions/c", sha: chat });
      });
      // A member's draft: single objects.
      const draft = await first.manager.openDraft({
        tenantId: TENANT,
        projectId: project,
        externalUserId: "alice",
      });
      await draft.writeFile("notes.md", "a draft\n");
      await draft.dispose();

      const base = `origins/${TENANT}/${project}`;
      expect(await records.list(`${base}/pack-parts/`)).toEqual([]);
      expect(await records.list(`${base}/objects/`)).toEqual([]);
      expect(await bucket.list(`${base}/pack-parts/`)).not.toEqual([]);
      expect(await records.list(`${base}/refs/`)).toContain(
        `${base}/refs/heads/main`,
      );

      // A cold boot: another replica with nothing on its disk.
      const cold = replica({ records, name: "cold" });
      await readsWhole({ backend: cold.backend, project, commit: main });
      await readsWhole({ backend: cold.backend, project, commit: chat });
      const reread = await cold.manager.openDraft({
        tenantId: TENANT,
        projectId: project,
        externalUserId: "alice",
      });
      expect(await reread.readFile("notes.md")).toBe("a draft\n");
      await reread.dispose();

      // The chat closes; a compaction a few days on removes what it alone wrote.
      await first.backend.withOrigin(TENANT, project, (origin) =>
        origin.deleteRef({ ref: "refs/sessions/c" }),
      );
      const compact = (days: number) =>
        first.backend.compact({
          tenantId: TENANT,
          projectId: project,
          roots: [],
          graceMs: DAY,
          retireAfterMs: 0,
          now: () => Date.now() + days * DAY,
        });
      const report = await compact(2);
      // What the chat alone wrote one object at a time goes a run later,
      // still unreached and written at the same time.
      const next = await compact(3);
      expect(next.bytesAfter).toBeLessThan(report.bytesBefore);
      expect(next.objectsRemoved).toBeGreaterThan(0);
      const after = replica({ records, name: "after" });
      await readsWhole({ backend: after.backend, project, commit: main });
      await after.backend.withOrigin(TENANT, project, async (origin) => {
        expect(await origin.hasObject(chat)).toBe(false);
      });
      const kept = await after.manager.openDraft({
        tenantId: TENANT,
        projectId: project,
        externalUserId: "alice",
      });
      expect(await kept.readFile("notes.md")).toBe("a draft\n");
      await kept.dispose();
    });

    it("moves an origin's bytes from the records store to the bucket, once", async () => {
      const project = crypto.randomUUID();
      const records = new InMemoryObjectStore();
      // Written before the bucket was set: everything in the records store.
      const before = newOrigin({
        store: records,
        keyPrefix: "origins/",
        cachePath: path.join(temp, "before", "cache"),
      });
      const manager = new ProjectManager(
        new FsBackend(path.join(temp, "before", "copies")),
        before,
      );
      const url = await codeHost("moved");
      const repo = await manager.create(TENANT, project, {
        cloneFrom: { url, branch: "main" },
      });
      await repo.dispose();
      const main = await before.withOrigin(TENANT, project, (origin) =>
        origin.resolveRef("refs/heads/main"),
      );
      if (!main) throw new Error("The attached repository has no main");

      const now = replica({ records, name: "moving" });
      await readsWhole({ backend: now.backend, project, commit: main });
      const moved = await now.backend.moveBytes({
        tenantId: TENANT,
        projectId: project,
      });
      const again = await now.backend.moveBytes({
        tenantId: TENANT,
        projectId: project,
      });

      expect(moved.moved).toBeGreaterThan(0);
      expect(again).toEqual({ moved: 0, bytes: 0 });
      const base = `origins/${TENANT}/${project}`;
      expect(await records.list(`${base}/pack-parts/`)).toEqual([]);
      expect(await records.list(`${base}/objects/`)).toEqual([]);
      await readsWhole({
        backend: replica({ records, name: "moved" }).backend,
        project,
        commit: main,
      });
    });
  },
);
