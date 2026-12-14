import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

/**
 * A transfer's bytes on the wire (ADR 0375): sealed with a key of its own,
 * which travels only inside the operation that names the transfer, itself
 * sealed to its machine's key (ADR 0207). So a body is as confidential and
 * as untamperable as an operation once was, over plain HTTP too (a `.local`
 * or LAN link): whoever sees the request sees neither the bytes nor a way
 * to put others in their place.
 *
 * Every body, every attempt of it, begins with a version byte and a random
 * 32-byte salt of its own; its frames are sealed with a key derived from
 * the transfer's key, that salt and the direction. A request sent again (a
 * 421, a reset connection) is sealed under a key never used before, so two
 * attempts over bytes that changed in between (a log being written) never
 * share a keystream.
 *
 * AES-256-GCM in frames of at most {@link FRAME_BYTES}, each authenticated
 * on its own as it streams, so neither end holds more than a frame. A frame
 * is its ciphertext's length (4 bytes, big-endian) and the ciphertext with
 * its tag. Its nonce is its index; its additional data names the version,
 * the transfer, the direction, the salt, the index and whether it is the
 * last. The last frame is empty and says so: a body cut short, reordered,
 * spliced from another transfer or attempt, or carried on past its end
 * does not open.
 */

/** Plaintext bytes in one frame. */
const FRAME_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const LENGTH_BYTES = 4;
const VERSION = 2;
const SALT_BYTES = 32;
const HEADER_BYTES = 1 + SALT_BYTES;

/** Which way a transfer's body goes, from the machine's side. */
export type TransferBodyDirection = "upload" | "download";

/** A transfer's body did not open: damaged, cut short, or not this transfer's. */
export class TransferSealError extends Error {
  constructor(detail: string) {
    super(`A transfer's bytes did not open: ${detail}`);
    this.name = "TransferSealError";
  }
}

/**
 * One transfer's key: derived from the control plane's secret, the
 * transfer's id and its direction, so any replica that serves it has it
 * and no row keeps it.
 */
export function transferKey(args: {
  secret: string;
  transferId: string;
  direction: TransferBodyDirection;
}): string {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(args.secret, "utf8"),
      Buffer.from("work-transfer-key-v2", "utf8"),
      Buffer.from(JSON.stringify([args.transferId, args.direction]), "utf8"),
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

/** The key one attempt's frames are sealed with. */
function frameKey(args: {
  key: Buffer;
  salt: Buffer;
  direction: TransferBodyDirection;
}): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      args.key,
      args.salt,
      Buffer.from(`work-transfer-v2:${args.direction}`, "utf8"),
      32,
    ),
  );
}

function nonce(index: number): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.writeBigUInt64BE(BigInt(index), 4);
  return bytes;
}

function additional(args: {
  transferId: string;
  direction: TransferBodyDirection;
  salt: Buffer;
  index: number;
  last: boolean;
}): Buffer {
  return Buffer.from(
    JSON.stringify([
      VERSION,
      args.transferId,
      args.direction,
      args.salt.toString("base64url"),
      args.index,
      args.last,
    ]),
    "utf8",
  );
}

function sealFrame(args: {
  key: Buffer;
  transferId: string;
  direction: TransferBodyDirection;
  salt: Buffer;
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

/** Seal a transfer's plaintext as it streams, under a salt of its own. */
export async function* sealTransfer(args: {
  key: string;
  transferId: string;
  direction: TransferBodyDirection;
  plaintext: AsyncIterable<Uint8Array>;
}): AsyncGenerator<Uint8Array> {
  const salt = randomBytes(SALT_BYTES);
  const key = frameKey({
    key: keyBytes(args.key),
    salt,
    direction: args.direction,
  });
  const frame = (index: number, last: boolean, plaintext: Uint8Array) =>
    sealFrame({
      key,
      transferId: args.transferId,
      direction: args.direction,
      salt,
      index,
      last,
      plaintext,
    });
  yield Buffer.concat([Buffer.of(VERSION), salt]);
  let index = 0;
  let pending = Buffer.alloc(0);
  for await (const chunk of args.plaintext) {
    pending =
      pending.byteLength === 0
        ? Buffer.from(chunk)
        : Buffer.concat([pending, chunk]);
    while (pending.byteLength >= FRAME_BYTES) {
      yield frame(index++, false, pending.subarray(0, FRAME_BYTES));
      pending = pending.subarray(FRAME_BYTES);
    }
  }
  if (pending.byteLength > 0) yield frame(index++, false, pending);
  yield frame(index, true, new Uint8Array(0));
}

/** Open a sealed transfer as it streams; refuses what does not open. */
export async function* openTransfer(args: {
  key: string;
  transferId: string;
  direction: TransferBodyDirection;
  sealed: AsyncIterable<Uint8Array>;
}): AsyncGenerator<Uint8Array> {
  const transferKeyBytes = keyBytes(args.key);
  let key: Buffer | undefined;
  let salt: Buffer | undefined;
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
    if (!salt) {
      if (pending.byteLength < HEADER_BYTES) continue;
      if (pending[0] !== VERSION)
        throw new TransferSealError("it is not sealed as this release seals");
      salt = Buffer.from(pending.subarray(1, HEADER_BYTES));
      key = frameKey({
        key: transferKeyBytes,
        salt,
        direction: args.direction,
      });
      pending = pending.subarray(HEADER_BYTES);
    }
    for (;;) {
      if (!key || pending.byteLength < LENGTH_BYTES) break;
      const length = pending.readUInt32BE(0);
      if (length < TAG_BYTES || length > FRAME_BYTES + TAG_BYTES)
        throw new TransferSealError("a frame is not one of its frames");
      if (pending.byteLength < LENGTH_BYTES + length) break;
      const body = pending.subarray(LENGTH_BYTES, LENGTH_BYTES + length);
      pending = pending.subarray(LENGTH_BYTES + length);
      const last = length === TAG_BYTES;
      const decipher = createDecipheriv("aes-256-gcm", key, nonce(index));
      decipher.setAAD(
        additional({
          transferId: args.transferId,
          direction: args.direction,
          salt,
          index,
          last,
        }),
      );
      decipher.setAuthTag(body.subarray(length - TAG_BYTES));
      let plaintext: Buffer;
      try {
        // GCM's final adds nothing; it checks the frame before a byte of
        // it is handed on.
        plaintext = decipher.update(body.subarray(0, length - TAG_BYTES));
        decipher.final();
      } catch {
        throw new TransferSealError(
          "a frame was damaged, moved, or sealed for another transfer or attempt",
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
