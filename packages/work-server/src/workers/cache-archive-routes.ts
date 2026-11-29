import { Readable } from "node:stream";
import {
  type CacheArchivesService,
  CacheArchiveTooLargeError,
  CacheTransferRefusedError,
} from "@catamorphic/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** Where a machine streams one cache archive to or from (ADR 0360). */
export const CACHE_ARCHIVE_ROUTE = "/api/cache-archives";

/** The URL of one transfer on a control plane at `base`. */
export function cacheArchiveUrl(args: {
  base: string;
  transferId: string;
}): string {
  return `${args.base.replace(/\/+$/, "")}${CACHE_ARCHIVE_ROUTE}/${args.transferId}`;
}

/**
 * Answer a machine whose upload is not taken, then drop its connection:
 * what it still sends is not read to its end. Until the answer is out the
 * rest is read and dropped, so the machine hears it instead of a reset.
 */
function refuseUpload(args: {
  reply: FastifyReply;
  body: Readable;
  status: number;
  error: string;
}) {
  const { reply, body } = args;
  body.resume();
  reply.raw.once("finish", () => body.destroy());
  return reply
    .header("connection", "close")
    .status(args.status)
    .send({ error: args.error });
}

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
 * no transaction or lock is held while they move. A token opens one stream,
 * and a stream carries no more than Work set for it: a save its cache's
 * limit with an allowance for the archive's format (answered 413 past it,
 * and the store keeps nothing), a restore the size Work recorded (cut off
 * past it). Any replica serves any transfer; what passed is recorded for
 * the fill's replica to read.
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
          if (error instanceof CacheTransferRefusedError)
            return refuseUpload({
              reply,
              body,
              status: 404,
              error: error.message,
            });
          if (error instanceof CacheArchiveTooLargeError)
            return refuseUpload({
              reply,
              body,
              status: 413,
              error: error.message,
            });
          body.destroy();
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
