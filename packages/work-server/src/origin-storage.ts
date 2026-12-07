import { randomUUID } from "node:crypto";
import type { DB } from "@catamorphic/db";
import { S3ObjectStore } from "@catamorphic/s3";
import type {
  CatamorphicCore,
  ObjectRemoteBackend,
  ObjectStore,
} from "@catamorphic/server-sdk";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { WorkServerConfig } from "./config.js";
import { verifyWorkOperatorSecret } from "./setup/operator-access.js";

/**
 * Where projects' Git bytes go (ADR 0376): the host's store, else the
 * configured bucket, else nowhere of their own (Postgres keeps them). The
 * store is written, read and removed from once before the server serves, so
 * a bucket that refuses any of them stops the boot instead of a save.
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
  if (!store) return undefined;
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
  return store;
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
  core: () => CatamorphicCore;
  db: Kysely<DB>;
  /** The object-store origin; absent on PGlite. */
  origins: ObjectRemoteBackend | undefined;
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

    const projectsOf = async (projectId?: string) => {
      let query = args.db
        .selectFrom("projects")
        .select(["id as projectId", "tenant_id as tenantId"]);
      if (projectId) query = query.where("id", "=", projectId);
      return query.execute();
    };

    app.post("/_work/operator/origins/compact", async (request, reply) => {
      const parsed = ProjectInput.safeParse(request.body ?? {});
      if (!parsed.success)
        return reply.status(400).send({ error: parsed.error.message });
      const [project] = await projectsOf(parsed.data.projectId);
      if (!project) return reply.status(404).send({ error: "No such project" });
      const report = await args.core().originCompaction.compactProject({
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
