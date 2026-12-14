import { randomUUID } from "node:crypto";
import { S3ObjectStore } from "@catamorphic/s3";
import {
  type CatamorphicCore,
  type ObjectRemoteBackend,
  type ObjectStore,
  PreconditionFailedError,
} from "@catamorphic/server-sdk";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { WorkServerConfig } from "./config.js";
import { verifyWorkOperatorSecret } from "./setup/operator-access.js";

/** The deployment's record, in Postgres, of where its Git bytes are. */
const BYTES_RECORD = "work/origin-bytes";
/** The mark a bytes store carries that names it to the record. */
const BYTES_MARKER = "origins/bytes-store";

const BytesRecord = z.union([
  z.strictObject({ store: z.literal("postgres") }),
  z.strictObject({ store: z.literal("own"), marker: z.string().uuid() }),
]);

/**
 * Where projects' Git bytes go (ADR 0376): the host's store, else the
 * configured bucket, else nowhere of their own (Postgres keeps them). The
 * store is written, read and removed from once before the server serves, so
 * a bucket that refuses any of them stops the boot instead of a save.
 *
 * Every replica of a deployment keeps its bytes in the same place: the
 * first boot records in Postgres where that is (a store of their own,
 * named by a mark written into it, or Postgres), and a replica configured
 * otherwise refuses to start. A deployment that kept its bytes in Postgres
 * moves to a store of their own when its replicas restart with one;
 * moving back is not supported.
 */
export async function originBytesStore(input: {
  config: Pick<WorkServerConfig, "originBucket">;
  hooks: { originBytes?: ObjectStore };
  /** The records store; absent on PGlite, whose origins are on disk. */
  objectStore: ObjectStore | undefined;
}): Promise<ObjectStore | undefined> {
  const bucket = input.config.originBucket;
  const store =
    input.hooks.originBytes ??
    (bucket
      ? new S3ObjectStore({
          bucket: bucket.bucket,
          ...(bucket.endpoint ? { endpoint: bucket.endpoint } : {}),
          ...(bucket.region ? { region: bucket.region } : {}),
          ...(bucket.forcePathStyle !== undefined
            ? { forcePathStyle: bucket.forcePathStyle }
            : {}),
          credentials: {
            accessKeyId: bucket.accessKeyId,
            secretAccessKey: bucket.secretAccessKey,
          },
        })
      : undefined);
  if (!store) {
    if (input.objectStore)
      await checkBytesStore({ records: input.objectStore, bytes: undefined });
    return undefined;
  }
  if (!input.objectStore)
    throw new Error(
      "A store for origins' Git bytes needs network Postgres (DATABASE_URL): a server on PGlite keeps its origins on its own disk",
    );
  const probe = `origins/probe/${randomUUID()}`;
  const body = new TextEncoder().encode("probe");
  try {
    await store.put(probe, body);
    const read = await store.get(probe);
    if (!read || new TextDecoder().decode(read.data) !== "probe")
      throw new Error("an object written was not read back");
    await store.delete(probe);
  } catch (error) {
    throw new Error(
      `The store for origins' Git bytes cannot be used: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  await checkBytesStore({ records: input.objectStore, bytes: store });
  return store;
}

/**
 * Check, and on first use record, that this replica keeps Git bytes where
 * every other replica of the deployment does (`bytes`, or Postgres when it
 * has none). Called at boot on network Postgres only.
 */
export async function checkBytesStore(input: {
  records: ObjectStore;
  bytes: ObjectStore | undefined;
}): Promise<void> {
  // The record is written only on what was read (it was absent, or it
  // still said Postgres): a replica that lost the race to another reads
  // the winner's record and is checked against it.
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await input.records.get(BYTES_RECORD);
    const record = stored
      ? BytesRecord.parse(JSON.parse(new TextDecoder().decode(stored.data)))
      : null;
    const write = (value: z.infer<typeof BytesRecord>) =>
      input.records
        .put(
          BYTES_RECORD,
          new TextEncoder().encode(JSON.stringify(value)),
          stored ? { ifMatch: stored.etag } : { ifNoneMatch: "*" },
        )
        .then(
          () => true,
          (error: unknown) => {
            if (error instanceof PreconditionFailedError) return false;
            throw error;
          },
        );
    if (!input.bytes) {
      if (record?.store === "own")
        throw new Error(
          "This deployment keeps its projects' Git bytes in a store of their own (WORK_ORIGIN_BUCKET or the originBytes hook), and this replica has none: configure it as on the other replicas",
        );
      if (record || (await write({ store: "postgres" }))) return;
      continue;
    }
    const marked = await input.bytes.get(BYTES_MARKER);
    const marker = marked ? new TextDecoder().decode(marked.data).trim() : null;
    if (record?.store === "own") {
      if (marker !== record.marker)
        throw new Error(
          "This replica's store for Git bytes is not the one this deployment keeps them in: configure the same bucket as on the other replicas",
        );
      return;
    }
    // The first replica with a store of their own: it is marked, then
    // recorded as the deployment's.
    let chosen = marker ?? randomUUID();
    if (!marker)
      await input.bytes
        .put(BYTES_MARKER, new TextEncoder().encode(chosen), {
          ifNoneMatch: "*",
        })
        .catch(async (error: unknown) => {
          // Another replica marked it first: its mark is the store's.
          if (!(error instanceof PreconditionFailedError)) throw error;
          const won = await input.bytes?.get(BYTES_MARKER);
          if (!won) throw error;
          chosen = new TextDecoder().decode(won.data).trim();
        });
    if (await write({ store: "own", marker: chosen })) return;
  }
  throw new Error(
    "Where this deployment keeps its Git bytes changed while this replica started; start it again",
  );
}

const ProjectInput = z.strictObject({ projectId: z.string().uuid() });
const MoveInput = z.strictObject({ projectId: z.string().uuid().optional() });

/**
 * Origin storage on the loopback operator listener (ADRs 0370, 0376):
 * compact one project's origin now, and move projects' Git bytes from
 * Postgres to the bucket. Both are safe to repeat and to run while the
 * server serves.
 */
export function registerOriginSetup(args: {
  app: FastifyInstance;
  operatorSecret: string;
  compaction: () => Pick<CatamorphicCore["originCompaction"], "compactProject">;
  /** The projects of this server, or the one asked for. */
  projects: (input: {
    projectId?: string;
  }) => Promise<{ projectId: string; tenantId: string }[]>;
  /** The object-store origin; absent on PGlite. */
  origins: Pick<ObjectRemoteBackend, "moveBytes"> | undefined;
}): void {
  args.app.register(async (app) => {
    app.addHook("onRequest", async (request, reply) => {
      const value = request.headers.authorization;
      if (
        !verifyWorkOperatorSecret(
          Array.isArray(value) ? value[0] : value,
          args.operatorSecret,
        )
      )
        return reply
          .status(401)
          .send({ error: "Operator credential required" });
    });

    const projectsOf = (projectId?: string) =>
      args.projects(projectId ? { projectId } : {});

    app.post("/_work/operator/origins/compact", async (request, reply) => {
      const parsed = ProjectInput.safeParse(request.body ?? {});
      if (!parsed.success)
        return reply.status(400).send({ error: parsed.error.message });
      const [project] = await projectsOf(parsed.data.projectId);
      if (!project) return reply.status(404).send({ error: "No such project" });
      const report = await args.compaction().compactProject({
        ...project,
        waitMs: 60_000,
      });
      if (!report)
        return reply.status(409).send({
          error:
            "This server's origins cannot be compacted, or the project has none",
        });
      return { projectId: project.projectId, report };
    });

    app.post("/_work/operator/origins/move-bytes", async (request, reply) => {
      const parsed = MoveInput.safeParse(request.body ?? {});
      if (!parsed.success)
        return reply.status(400).send({ error: parsed.error.message });
      const origins = args.origins;
      if (!origins)
        return reply.status(409).send({
          error: "This server keeps its origins on its own disk",
        });
      const projects = await projectsOf(parsed.data.projectId);
      if (parsed.data.projectId && projects.length === 0)
        return reply.status(404).send({ error: "No such project" });
      const moved: { projectId: string; moved: number; bytes: number }[] = [];
      for (const project of projects)
        moved.push({
          projectId: project.projectId,
          ...(await origins.moveBytes(project)),
        });
      return { projects: moved };
    });
  });
}
