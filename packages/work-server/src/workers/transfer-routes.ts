import http, { type Server } from "node:http";
import https from "node:https";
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
 * Asks whether an upload would be taken, using nothing up: a relay asks
 * before it sends a body (ADR 0375).
 */
const CHECK_HEADER = "work-transfer-check";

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
  const target = new URL(
    transferUrl({ base: error.holderUrl, transferId: request.params.id }),
  );
  const headers: Record<string, string> = {
    authorization: request.headers.authorization ?? "",
    [RELAYED_HEADER]: "1",
  };
  const contentType = request.headers["content-type"];
  if (contentType) headers["content-type"] = contentType;
  /** A refusal the machine hears with its status, never as a reset. */
  const refused = (status: number, message: string) =>
    body
      ? refuseUpload({ reply, body, status, error: message })
      : reply
          .header("connection", "close")
          .status(status)
          .send({ error: message });
  const requester = target.protocol === "https:" ? https : http;
  // The machine hanging up ends every request to the holder at once,
  // the check as well as the transfer, whichever is still open.
  const open = new Set<http.ClientRequest>();
  reply.raw.once("close", () => {
    if (reply.raw.writableFinished) return;
    for (const pending of open) pending.destroy();
  });
  // An upload's holder is asked first whether it takes it, with no body:
  // a refusal comes back with its status before a byte is sent, never as
  // a connection the holder dropped under a body still on its way.
  if (body) {
    const asked = await new Promise<
      { status: number; text: string } | undefined
    >((resolve) => {
      const check = requester.request(target, {
        method: "PUT",
        headers: {
          ...headers,
          [CHECK_HEADER]: "1",
          "content-type": "application/octet-stream",
          "content-length": "0",
        },
      });
      open.add(check);
      // A holder that takes the check and never answers it is given up.
      check.setTimeout(CHECK_TIMEOUT_MS, () =>
        check.destroy(new Error("The holder did not answer in time")),
      );
      check.once("close", () => open.delete(check));
      check.once("error", () => resolve(undefined));
      check.once("response", (answer) => {
        void textOf(answer)
          .catch(() => "")
          .then((text) => resolve({ status: answer.statusCode ?? 502, text }));
      });
      check.end();
    });
    if (!asked) return refused(421, error.message);
    if (asked.status !== 204)
      return refused(
        asked.status,
        errorOf(asked.text) ?? "The transfer was refused",
      );
  }
  // Plain HTTP, not fetch, and no redirect followed: only the holder's own
  // address is ever reached. A refusal that still comes as the body goes
  // (it was used up meanwhile) is heard when it can be, and answered 421
  // when the holder dropped the connection first: the machine asks again,
  // and is told why.
  const outgoing = requester.request(target, {
    method: request.method,
    headers,
  });
  open.add(outgoing);
  outgoing.once("close", () => open.delete(outgoing));
  // Bytes that stop moving either way for this long end the relay.
  outgoing.setTimeout(RELAY_IDLE_MS, () =>
    outgoing.destroy(new Error("The relay stalled")),
  );
  const answered = new Promise<http.IncomingMessage | undefined>((resolve) => {
    outgoing.once("response", resolve);
    outgoing.once("error", () => resolve(undefined));
  });
  if (body) body.pipe(outgoing);
  else outgoing.end();
  const incoming = await answered;
  if (!incoming) {
    // The holder cannot be reached from here now: the machine asks again.
    body?.unpipe(outgoing);
    return refused(421, error.message);
  }
  const status = incoming.statusCode ?? 502;
  if (body && (status < 200 || status >= 300)) {
    // Refused before it read the body: the rest of the body is drained
    // here, and the machine hears the holder's status and words.
    body.unpipe(outgoing);
    outgoing.destroy();
    const said = await textOf(incoming).catch(() => "");
    return refused(status, errorOf(said) ?? "The transfer was refused");
  }
  reply.status(status);
  const type = incoming.headers["content-type"];
  if (type) reply.header("content-type", type);
  if (status === 204) {
    incoming.resume();
    return reply.send();
  }
  return reply.send(incoming);
}

/** How long a holder has to answer whether it takes an upload. */
const CHECK_TIMEOUT_MS = 10_000;
/** How long a relayed transfer's bytes may stand still, either way. */
const RELAY_IDLE_MS = 120_000;

/** A small answer's text, a refusal's. */
async function textOf(incoming: Readable): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    const part = Buffer.from(chunk);
    size += part.byteLength;
    if (size > 64 * 1024) break;
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The `error` a refusal's JSON names, if it does. */
function errorOf(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof parsed.error === "string"
      ? parsed.error
      : undefined;
  } catch {
    return undefined;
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
        if (request.headers[CHECK_HEADER]) {
          // Would it be taken? Nothing is used up, and a check carries no
          // body: one that says it does is refused before anything else,
          // and its connection closed, so it cannot keep this reading.
          if (
            request.headers["transfer-encoding"] !== undefined ||
            (request.headers["content-length"] ?? "0") !== "0"
          )
            return refuseUpload({
              reply,
              body,
              status: 400,
              error: "A check carries no body",
            });
          body.resume();
          try {
            await transfers.check({
              transferId: request.params.id,
              token: bearerOf(request),
              direction: "upload",
            });
            return reply.status(204).send();
          } catch (error) {
            const status = statusOf(error);
            if (status !== undefined && error instanceof Error)
              return reply.status(status).send({ error: error.message });
            throw error;
          }
        }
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
