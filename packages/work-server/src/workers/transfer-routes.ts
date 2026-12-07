import type { Server } from "node:http";
import os from "node:os";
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

/**
 * Where the other replicas reach this one, by default (ADR 0375): the
 * address `server` listens on, and when that is every address of the
 * machine, its first network address. Undefined before it listens.
 */
export function listeningUrl(server: Server): string | undefined {
  const address = server.address();
  if (!address || typeof address === "string") return undefined;
  const any = address.address === "0.0.0.0" || address.address === "::";
  const host = any
    ? Object.values(os.networkInterfaces())
        .flat()
        .find((entry) => entry && !entry.internal && entry.family === "IPv4")
        ?.address
    : address.address;
  if (!host) return undefined;
  return `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
}

/** Marks a request one replica relayed to another: it is never relayed again. */
const RELAYED_HEADER = "work-transfer-relayed";

/**
 * Relay a request for a transfer another replica holds to that replica
 * (ADR 0375), when it said where it is reached: the machine reaches the
 * control plane by one address, which may be any replica, or always the
 * same one. The request goes on as it came, sealed, its body and its
 * answer piped a chunk at a time with backpressure; this replica opens,
 * claims and keeps nothing. Undefined when the request is not relayed.
 */
async function relay(args: {
  request: FastifyRequest<{ Params: { id: string } }>;
  reply: FastifyReply;
  error: unknown;
  body?: Readable;
}): Promise<FastifyReply | undefined> {
  const { request, reply, error, body } = args;
  if (!(error instanceof TransferMisdirectedError) || !error.holderUrl)
    return undefined;
  if (request.headers[RELAYED_HEADER]) return undefined;
  const target = transferUrl({
    base: error.holderUrl,
    transferId: request.params.id,
  });
  const headers: Record<string, string> = {
    authorization: request.headers.authorization ?? "",
    [RELAYED_HEADER]: "1",
  };
  const contentType = request.headers["content-type"];
  if (contentType) headers["content-type"] = contentType;
  // The machine hanging up ends the holder's side at once, either way.
  const hungUp = new AbortController();
  reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) hungUp.abort();
  });
  // A streamed body is sent while its answer is read (`duplex: "half"`),
  // to the holder's own address alone: never where a redirect points.
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: "error",
    signal: hungUp.signal,
    ...(body ? { body: webStream(body), duplex: "half" } : {}),
  };
  const refused = (status: number, said: unknown) =>
    body
      ? refuseUpload({
          reply,
          body,
          status,
          error:
            typeof said === "object" &&
            said !== null &&
            "error" in said &&
            typeof said.error === "string"
              ? said.error
              : "The transfer was refused",
        })
      : reply.header("connection", "close").status(status).send(said);
  let answer: Response;
  try {
    answer = await fetch(target, init);
  } catch {
    // The holder cannot be reached from here now: the machine asks again.
    return refused(421, { error: error.message });
  }
  // A refusal the holder gave before it read the body: the machine hears
  // its status, then its connection closes, never reset under it.
  if (!answer.ok && body) {
    const said: unknown = await answer.json().catch(() => ({}));
    return refused(answer.status, said);
  }
  reply.status(answer.status);
  const type = answer.headers.get("content-type");
  if (type) reply.header("content-type", type);
  if (!answer.body || answer.status === 204) return reply.send();
  return reply.send(Readable.from(chunksOf(answer.body)));
}

/**
 * A request's body as a stream fetch sends, pulled as it is read. A relay
 * cut off (the holder refused, or cannot be reached) leaves the body to be
 * drained, never destroyed under the machine's request.
 */
function webStream(body: Readable): ReadableStream<Uint8Array> {
  const onData = (chunk: Buffer) => controllerOf?.enqueue(chunk);
  let controllerOf: ReadableStreamDefaultController<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerOf = controller;
      body.pause();
      body.on("data", (chunk: Buffer) => {
        onData(chunk);
        if ((controller.desiredSize ?? 0) <= 0) body.pause();
      });
      // Once cancelled, the body's end and errors are the refusal's.
      body.once("end", () => controllerOf?.close());
      body.once("error", (error) => controllerOf?.error(error));
    },
    pull() {
      body.resume();
    },
    cancel() {
      controllerOf = undefined;
      body.removeAllListeners("data");
      body.pause();
    },
  });
}

async function* chunksOf(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // Ended early (the machine hung up): the holder's stream ends too.
    await reader.cancel().catch(() => {});
  }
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
 * holds is relayed to it, at the address it gave, as it arrived: still
 * sealed, a chunk at a time, every check left to its holder (ADR 0375).
 * Only a transfer whose holder gave none, or one already relayed once, is
 * answered 421 before anything is used up; the machine asks again.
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
          await transfers.receive({
            transferId: request.params.id,
            token: bearerOf(request),
            body,
          });
          // What passed is the machine's to say, in its receipt: no digest
          // of the plaintext leaves here (ADR 0375).
          return reply.status(204).send();
        } catch (error) {
          const relayed = await relay({ request, reply, error, body });
          if (relayed) return relayed;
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
          const relayed = await relay({ request, reply, error });
          if (relayed) return relayed;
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
