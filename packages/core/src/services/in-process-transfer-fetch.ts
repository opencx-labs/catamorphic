import { TransferTooLargeError } from "@catamorphic/sandbox";
import type { TransferFetch } from "./machine-transfers.js";
import {
  TransferMisdirectedError,
  TransferRefusedError,
  type TransfersService,
} from "./transfers.js";

/**
 * A machine's fetch for transfers served in this process (ADR 0375), for a
 * host or a test that runs a machine beside its control plane: what
 * the Work server's `/api/transfers/:id` route does, without HTTP. The
 * request body streams into `receive` and `send` streams back, chunk by
 * chunk, so backpressure holds as it does over a socket. `serving` picks
 * which replica's service answers each request.
 */
export function inProcessTransferFetch(
  serving: TransfersService | (() => TransfersService),
): TransferFetch {
  const service = () => (typeof serving === "function" ? serving() : serving);
  return async (input, init) => {
    const transferId = new URL(input).pathname.split("/").at(-1) ?? "";
    const authorization = new Headers(init?.headers).get("authorization");
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : "";
    const answer = (status: number, error: unknown) =>
      new Response(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
        { status },
      );
    const status = (error: unknown) =>
      error instanceof TransferMisdirectedError
        ? 421
        : error instanceof TransferTooLargeError
          ? 413
          : error instanceof TransferRefusedError
            ? 404
            : 500;
    try {
      if (init?.method === "PUT") {
        const body = init.body;
        if (!(body instanceof ReadableStream))
          throw new Error("A transfer's PUT streams its body");
        await service().receive({
          transferId,
          token,
          body: chunksOf(body),
        });
        // As the route answers: no digest of the plaintext (ADR 0375).
        return new Response(null, { status: 204 });
      }
      const bytes = await service().send({ transferId, token });
      if (!bytes) return answer(404, "The store has no archive of this cache");
      const iterator = bytes[Symbol.asyncIterator]();
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await iterator.next();
              if (next.done) controller.close();
              else controller.enqueue(next.value);
            } catch (error) {
              controller.error(error);
            }
          },
        }),
        { status: 200 },
      );
    } catch (error) {
      return answer(status(error), error);
    }
  };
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
    await reader.cancel().catch(() => {});
  }
}
