import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  countedStream,
  openTransfer,
  readFileSet,
  readSandboxFile,
  type SandboxProvider,
  sealTransfer,
  type VolumeArchive,
  type VolumeTransfer,
  writeSandboxFile,
} from "@catamorphic/sandbox";
import type { RemoteOperation } from "./remote-operations.js";

/**
 * The machine's side of the operations that move files (ADR 0375): a
 * worker's or a member's runner makes each transfer's request itself, to
 * the one-time URL its operation carries, with bounded memory. What
 * arrives is kept on the machine's own disk and checked against the
 * digest the operation named before any of it reaches the sandbox; what
 * leaves is counted and hashed, and the receipt says what was sent.
 */
export async function executeFileOperation(args: {
  provider: SandboxProvider;
  operation: Extract<
    RemoteOperation,
    { kind: "upload" | "download" | "file.read" | "file.write" }
  >;
  fetch: TransferFetch;
}): Promise<VolumeArchive | null> {
  const { provider, operation } = args;
  switch (operation.kind) {
    case "upload":
      await received({
        fetch: args.fetch,
        from: operation.from,
        content: operation.content,
        use: async (file) => {
          for await (const files of readFileSet({
            file,
            batchBytes: UPLOAD_BATCH_BYTES,
          }))
            await provider.uploadFiles(
              operation.sandboxId,
              files,
              operation.basePath,
              operation.side ? { side: operation.side } : undefined,
            );
        },
      });
      return null;
    case "download":
      // Streamed from the sandbox and no further than asked (ADR 0375):
      // a part of a large file is never read whole here either.
      return sent({
        fetch: args.fetch,
        to: operation.to,
        body: () =>
          leading(
            readSandboxFile(provider, {
              sandboxId: operation.sandboxId,
              cwd: path.posix.dirname(operation.path),
              path: path.posix.basename(operation.path),
              ...(operation.side ? { side: operation.side } : {}),
              ...(operation.growing ? { growing: true } : {}),
            }),
            operation.maxBytes,
          ),
      });
    case "file.read":
      return sent({
        fetch: args.fetch,
        to: operation.to,
        body: () =>
          readSandboxFile(provider, {
            sandboxId: operation.sandboxId,
            cwd: operation.cwd,
            path: operation.path,
            ...(operation.side ? { side: operation.side } : {}),
          }),
      });
    case "file.write":
      await received({
        fetch: args.fetch,
        from: operation.from,
        content: operation.content,
        use: (source) =>
          writeSandboxFile(provider, {
            sandboxId: operation.sandboxId,
            cwd: operation.cwd,
            path: operation.path,
            ...(operation.side ? { side: operation.side } : {}),
            source,
          }),
      });
      return null;
  }
}

/** At most the first `maxBytes` of a stream; the rest is never read. */
async function* leading(
  stream: AsyncIterable<Uint8Array>,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  let left = maxBytes;
  for await (const chunk of stream) {
    if (chunk.byteLength >= left) {
      yield chunk.subarray(0, left);
      return;
    }
    left -= chunk.byteLength;
    yield chunk;
  }
}

/** How a machine makes a transfer's request. */
export type TransferFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/** A request whose body streams: one half sends, then the other answers. */
type StreamingInit = RequestInit & { duplex?: "half" };

/** Bytes of files one upload into a sandbox carries at once. */
const UPLOAD_BATCH_BYTES = 4 * 1024 * 1024;

/**
 * How a transfer's request is made again (ADR 0375). A replica that does
 * not hold the transfer answers 421 having used nothing up: a balancer
 * that spreads requests brings it to its holder within a few tries, so it
 * is asked again a number of times, quickly, each on a connection of its
 * own. A balancer or a restarting replica that answers nothing, or 502 to
 * 504, is ridden out for a while (ADR 0187). A request made again after
 * the first one claimed its transfer is refused, so nothing is done twice.
 */
export const MISDIRECTED_ATTEMPTS = 120;
const TRANSIENT_GIVE_UP_MS = 2 * 60_000;
/**
 * Replica memory (c), ADR 0193: a constant, the same on every process:
 * the answers a balancer or a restarting replica gives for a moment.
 */
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

/**
 * Make one transfer's request, again while it is answered by a replica
 * that does not hold it or not answered at all. Any other answer is the
 * transfer's.
 */
async function transferRequest(args: {
  fetch: TransferFetch;
  transfer: VolumeTransfer;
  init: () => StreamingInit;
  /**
   * What made the body itself fail, if it did (a file gone, a part that
   * could not be read): asking again would only fail the same way.
   */
  bodyFailed?: () => unknown;
}): Promise<Response> {
  const giveUpAt = Date.now() + TRANSIENT_GIVE_UP_MS;
  let misdirected = 0;
  for (let attempt = 0; ; attempt++) {
    const init = args.init();
    const response = await args
      .fetch(args.transfer.url, {
        ...init,
        headers: {
          ...args.transfer.headers,
          ...Object.fromEntries(new Headers(init.headers).entries()),
          connection: "close",
        },
      })
      .catch((error: unknown) => {
        const failed = args.bodyFailed?.();
        if (failed !== undefined) throw failed;
        if (Date.now() >= giveUpAt) throw error;
        return undefined;
      });
    if (response?.status === 421) {
      misdirected += 1;
      if (misdirected >= MISDIRECTED_ATTEMPTS) return response;
    } else if (
      response &&
      (!TRANSIENT_STATUSES.has(response.status) || Date.now() >= giveUpAt)
    )
      return response;
    await response?.body?.cancel().catch(() => {});
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        response?.status === 421
          ? Math.min(200, 20 * misdirected)
          : Math.min(1_000, 50 * 2 ** Math.min(attempt, 5)),
      ),
    );
  }
}

/** The control plane's refusal, in its words. */
async function refusal(response: Response, what: string): Promise<Error> {
  const said = await response.text().catch(() => "");
  let message = said;
  try {
    const parsed: unknown = JSON.parse(said);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof parsed.error === "string"
    )
      message = parsed.error;
  } catch {}
  return new Error(
    `The control plane answered ${response.status} to ${what}: ${message.slice(0, 500)}`,
  );
}

/**
 * Send `body` on a transfer (a PUT), counting and hashing it; answers what
 * was sent, for the control plane to check against what arrived.
 */
async function sent(args: {
  fetch: TransferFetch;
  to: VolumeTransfer;
  body: () => AsyncIterable<Uint8Array>;
}): Promise<VolumeArchive> {
  let counted: ReturnType<typeof countedStream> | undefined;
  // Each attempt's body fails on its own: an abandoned attempt that fails
  // late is never blamed on the one after it.
  let attempt: { error?: unknown } = {};
  const response = await transferRequest({
    fetch: args.fetch,
    transfer: args.to,
    bodyFailed: () => attempt.error,
    init: () => {
      const current: { error?: unknown } = {};
      attempt = current;
      // Read again for each attempt, and sealed under a salt of its own
      // each time (ADR 0375): bytes that changed meanwhile never share a
      // keystream with those sent before.
      counted = countedStream(
        (async function* () {
          try {
            yield* args.body();
          } catch (error) {
            current.error = error;
            throw error;
          }
        })(),
        Number.POSITIVE_INFINITY,
      );
      return {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        // Sealed with the transfer's own key (ADR 0375).
        body: readable(
          sealTransfer({
            key: args.to.key,
            transferId: args.to.id,
            direction: "upload",
            plaintext: counted.stream,
          }),
        ),
        duplex: "half",
      };
    },
  });
  // A body that failed says why, whatever the control plane answered to
  // what it cut short.
  if (attempt.error !== undefined) {
    await response.body?.cancel().catch(() => {});
    throw attempt.error;
  }
  if (!response.ok) throw await refusal(response, "a file it was sent");
  await response.body?.cancel().catch(() => {});
  if (!counted) throw new Error("The file was never sent");
  return counted.result();
}

/**
 * Receive a transfer (a GET) into a file of this machine's own, checked
 * against `content`, then `use` it; the file goes afterwards.
 */
async function received(args: {
  fetch: TransferFetch;
  from: VolumeTransfer;
  content: VolumeArchive;
  use: (file: string) => Promise<void>;
}): Promise<void> {
  const response = await transferRequest({
    fetch: args.fetch,
    transfer: args.from,
    init: () => ({}),
  });
  if (!response.ok || !response.body)
    throw await refusal(response, "a file it sends");
  const folder = await fs.mkdtemp(path.join(tmpdir(), "work-transfer-"));
  try {
    const file = path.join(folder, "content");
    const counted = countedStream(
      openTransfer({
        key: args.from.key,
        transferId: args.from.id,
        direction: "download",
        sealed: chunksOf(response.body),
      }),
      args.content.sizeBytes,
    );
    await pipeline(counted.stream, createWriteStream(file));
    const arrived = counted.result();
    if (
      arrived.digest !== args.content.digest ||
      arrived.sizeBytes !== args.content.sizeBytes
    )
      throw new Error(
        "What arrived is not what the control plane sent: it changed on its way",
      );
    await args.use(file);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

function readable(
  stream: AsyncIterable<Uint8Array>,
): ReadableStream<Uint8Array> {
  const iterator = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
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
    reader.releaseLock();
  }
}
