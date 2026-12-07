import { createCipheriv, createDecipheriv, hkdfSync } from "node:crypto";

/**
 * A transfer's bytes on the wire (ADR 0375): sealed with a key of its own,
 * which travels only inside the operation that names the transfer, itself
 * sealed to its machine's key (ADR 0207). So a body is as confidential and
 * as untamperable as an operation once was, over plain HTTP too (a `.local`
 * or LAN link): whoever sees the request sees neither the bytes nor a way
 * to put others in their place.
 *
 * AES-256-GCM in frames of at most {@link FRAME_BYTES}, each authenticated
 * on its own as it streams, so neither end holds more than a frame. A frame
 * is its ciphertext's length (4 bytes, big-endian) and the ciphertext with
 * its tag. Its nonce is its index; its additional data names the transfer,
 * the index and whether it is the last. The last frame is empty and says
 * so: a body cut short, reordered, spliced from another transfer or carried
 * on past its end does not open.
 */

/** Plaintext bytes in one frame. */
const FRAME_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const LENGTH_BYTES = 4;

/** A transfer's body did not open: damaged, cut short, or not this transfer's. */
export class TransferSealError extends Error {
  constructor(detail: string) {
    super(`A transfer's bytes did not open: ${detail}`);
    this.name = "TransferSealError";
  }
}

/**
 * One transfer's key: derived from the control plane's secret and the
 * transfer's id, so any replica that serves it has it and no row keeps it.
 */
export function transferKey(args: {
  secret: string;
  transferId: string;
}): string {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(args.secret, "utf8"),
      Buffer.from(args.transferId, "utf8"),
      Buffer.from("work-transfer-body-v1", "utf8"),
      32,
    ),
  ).toString("base64url");
}

function keyBytes(key: string): Buffer {
  const bytes = Buffer.from(key, "base64url");
  if (bytes.byteLength !== 32)
    throw new TransferSealError("its key is not a transfer's key");
  return bytes;
}

function nonce(index: number): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.writeBigUInt64BE(BigInt(index), 4);
  return bytes;
}

function additional(args: {
  transferId: string;
  index: number;
  last: boolean;
}): Buffer {
  return Buffer.from(
    JSON.stringify([args.transferId, args.index, args.last]),
    "utf8",
  );
}

function sealFrame(args: {
  key: Buffer;
  transferId: string;
  index: number;
  last: boolean;
  plaintext: Uint8Array;
}): Buffer {
  const cipher = createCipheriv("aes-256-gcm", args.key, nonce(args.index));
  cipher.setAAD(additional(args));
  const frame = Buffer.allocUnsafe(
    LENGTH_BYTES + args.plaintext.byteLength + TAG_BYTES,
  );
  frame.writeUInt32BE(args.plaintext.byteLength + TAG_BYTES, 0);
  cipher.update(args.plaintext).copy(frame, LENGTH_BYTES);
  cipher.final();
  cipher.getAuthTag().copy(frame, LENGTH_BYTES + args.plaintext.byteLength);
  return frame;
}

/** Seal a transfer's plaintext as it streams. */
export async function* sealTransfer(args: {
  key: string;
  transferId: string;
  plaintext: AsyncIterable<Uint8Array>;
}): AsyncGenerator<Uint8Array> {
  const key = keyBytes(args.key);
  let index = 0;
  let pending = Buffer.alloc(0);
  for await (const chunk of args.plaintext) {
    pending =
      pending.byteLength === 0
        ? Buffer.from(chunk)
        : Buffer.concat([pending, chunk]);
    while (pending.byteLength >= FRAME_BYTES) {
      yield sealFrame({
        key,
        transferId: args.transferId,
        index: index++,
        last: false,
        plaintext: pending.subarray(0, FRAME_BYTES),
      });
      pending = pending.subarray(FRAME_BYTES);
    }
  }
  if (pending.byteLength > 0)
    yield sealFrame({
      key,
      transferId: args.transferId,
      index: index++,
      last: false,
      plaintext: pending,
    });
  yield sealFrame({
    key,
    transferId: args.transferId,
    index,
    last: true,
    plaintext: new Uint8Array(0),
  });
}

/** Open a sealed transfer as it streams; refuses what does not open. */
export async function* openTransfer(args: {
  key: string;
  transferId: string;
  sealed: AsyncIterable<Uint8Array>;
}): AsyncGenerator<Uint8Array> {
  const key = keyBytes(args.key);
  let index = 0;
  let ended = false;
  let pending = Buffer.alloc(0);
  for await (const chunk of args.sealed) {
    if (chunk.byteLength === 0) continue;
    if (ended) throw new TransferSealError("bytes follow its end");
    pending =
      pending.byteLength === 0
        ? Buffer.from(chunk)
        : Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.byteLength < LENGTH_BYTES) break;
      const length = pending.readUInt32BE(0);
      if (length < TAG_BYTES || length > FRAME_BYTES + TAG_BYTES)
        throw new TransferSealError("a frame is not one of its frames");
      if (pending.byteLength < LENGTH_BYTES + length) break;
      const body = pending.subarray(LENGTH_BYTES, LENGTH_BYTES + length);
      pending = pending.subarray(LENGTH_BYTES + length);
      const last = length === TAG_BYTES;
      const decipher = createDecipheriv("aes-256-gcm", key, nonce(index));
      decipher.setAAD(additional({ transferId: args.transferId, index, last }));
      decipher.setAuthTag(body.subarray(length - TAG_BYTES));
      let plaintext: Buffer;
      try {
        // GCM's final adds nothing; it checks the frame before a byte of
        // it is handed on.
        plaintext = decipher.update(body.subarray(0, length - TAG_BYTES));
        decipher.final();
      } catch {
        throw new TransferSealError(
          "a frame was damaged, moved, or sealed for another transfer",
        );
      }
      index += 1;
      if (last) {
        ended = true;
        if (pending.byteLength > 0)
          throw new TransferSealError("bytes follow its end");
        break;
      }
      yield plaintext;
    }
  }
  if (!ended) throw new TransferSealError("it was cut short");
}
