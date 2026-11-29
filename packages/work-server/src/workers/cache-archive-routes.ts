import { Readable } from "node:stream";
import {
  type CacheArchivesService,
  CacheTransferRefusedError,
} from "@catamorphic/core";
import type { FastifyInstance, FastifyRequest } from "fastify";

/** Where a machine streams one cache archive to or from (ADR 0360). */
export const CACHE_ARCHIVE_ROUTE = "/api/cache-archives";

/** The URL of one transfer on a control plane at `base`. */
export function cacheArchiveUrl(args: {
  base: string;
  transferId: string;
}): string {
  return `${args.base.replace(/\/+$/, "")}${CACHE_ARCHIVE_ROUTE}/${args.transferId}`;
}

/** No archive is bounded by a request body limit: its cache's size is. */
const NO_BODY_LIMIT = 2 ** 44;

function bearerOf(request: FastifyRequest): string {
  const header = request.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length) : "";
}

/**
 * The streams of a host's cache store (ADR 0360). A machine PUTs the
 * archive of a cache generation a trusted fill wrote, and GETs one to
 * restore, each with the one-time token Work handed it for that transfer.
 * The bytes pass through this process into or out of the host's store one
 * chunk at a time: nothing is buffered, each side waits for the other, and
 * no transaction or lock is held while they move. Any replica serves any
 * transfer; what passed is recorded for the fill's replica to read.
 */
export function registerCacheArchiveRoutes(
  app: FastifyInstance,
  archives: CacheArchivesService,
): void {
  void app.register(async (scope) => {
    // The archive is handed on as it arrives, never parsed or collected.
    scope.addContentTypeParser("application/x-tar", (_request, payload, done) =>
      done(null, payload),
    );
    scope.put<{ Params: { id: string } }>(
      `${CACHE_ARCHIVE_ROUTE}/:id`,
      { bodyLimit: NO_BODY_LIMIT },
      async (request, reply) => {
        const body = request.body;
        if (!(body instanceof Readable))
          return reply
            .status(415)
            .send({ error: "Send the archive as application/x-tar" });
        try {
          return await archives.receive({
            transferId: request.params.id,
            token: bearerOf(request),
            body,
          });
        } catch (error) {
          // What was not read is read and dropped, so the machine hears
          // the answer instead of a reset connection.
          body.resume();
          if (error instanceof CacheTransferRefusedError)
            return reply.status(404).send({ error: error.message });
          throw error;
        }
      },
    );
    scope.get<{ Params: { id: string } }>(
      `${CACHE_ARCHIVE_ROUTE}/:id`,
      async (request, reply) => {
        try {
          const archive = await archives.send({
            transferId: request.params.id,
            token: bearerOf(request),
          });
          if (!archive)
            return reply
              .status(404)
              .send({ error: "The store has no archive of this cache" });
          return reply
            .header("content-type", "application/x-tar")
            .send(Readable.from(archive));
        } catch (error) {
          if (error instanceof CacheTransferRefusedError)
            return reply.status(404).send({ error: error.message });
          throw error;
        }
      },
    );
  });
}
