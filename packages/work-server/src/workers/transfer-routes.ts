import { Readable } from "node:stream";
import {
  TransferMisdirectedError,
  TransferRefusedError,
  type TransfersService,
} from "@catamorphic/core";
import { TransferTooLargeError } from "@catamorphic/sandbox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** Where a machine streams one transfer's bytes (ADRs 0360, 0375). */
export const TRANSFER_ROUTE = "/api/transfers";

/** The URL of one transfer on a control plane at `base`. */
export function transferUrl(args: {
  base: string;
  transferId: string;
}): string {
  return `${args.base.replace(/\/+$/, "")}${TRANSFER_ROUTE}/${args.transferId}`;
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

/** A refusal's status: 421 for another replica's, 413 past the most, 404 else. */
function statusOf(error: unknown): number | undefined {
  if (error instanceof TransferMisdirectedError) return 421;
  if (error instanceof TransferTooLargeError) return 413;
  if (error instanceof TransferRefusedError) return 404;
  return undefined;
}

/**
 * One-time transfers (ADRs 0360, 0375). A machine PUTs the bytes an
 * operation asked it to send (a save's pack, a downloaded file, a cache
 * archive) and GETs those it is to receive (a seed pack, an upload's
 * files, a cache archive), each with the one-time token Work sealed into
 * that operation. The bytes pass through this process a chunk at a time,
 * between the request and this process's disk or the host's store:
 * nothing is buffered, each side waits for the other, and no transaction
 * or lock is held while they move. A token opens one stream, while its
 * operation runs on the machine it was sent to, and a stream carries no
 * more than Work set for it (413 past it). A transfer another replica
 * holds is answered 421 before anything is used up; the machine asks
 * again.
 */
export function registerTransferRoutes(
  app: FastifyInstance,
  transfers: TransfersService,
): void {
  void app.register(async (scope) => {
    // The bytes are handed on as they arrive, never parsed or collected.
    for (const type of ["application/octet-stream", "application/x-tar"])
      scope.addContentTypeParser(type, (_request, payload, done) =>
        done(null, payload),
      );
    scope.put<{ Params: { id: string } }>(
      `${TRANSFER_ROUTE}/:id`,
      async (request, reply) => {
        const body = request.body;
        if (!(body instanceof Readable))
          return reply
            .status(415)
            .send({ error: "Send the bytes as application/octet-stream" });
        try {
          return await transfers.receive({
            transferId: request.params.id,
            token: bearerOf(request),
            body,
          });
        } catch (error) {
          const status = statusOf(error);
          if (status !== undefined && error instanceof Error)
            return refuseUpload({ reply, body, status, error: error.message });
          body.destroy();
          throw error;
        }
      },
    );
    scope.get<{ Params: { id: string } }>(
      `${TRANSFER_ROUTE}/:id`,
      async (request, reply) => {
        try {
          const bytes = await transfers.send({
            transferId: request.params.id,
            token: bearerOf(request),
          });
          if (!bytes)
            return reply
              .status(404)
              .send({ error: "The store has no archive of this cache" });
          return reply
            .header("content-type", "application/octet-stream")
            .send(Readable.from(bytes));
        } catch (error) {
          const status = statusOf(error);
          if (status !== undefined && error instanceof Error)
            return reply
              .header("connection", "close")
              .status(status)
              .send({ error: error.message });
          throw error;
        }
      },
    );
  });
}
