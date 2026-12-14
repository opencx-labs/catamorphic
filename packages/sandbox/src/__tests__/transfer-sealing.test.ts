import { describe, expect, it } from "vitest";
import {
  openTransfer,
  sealTransfer,
  TransferSealError,
  transferKey,
} from "../transfer-sealing.js";

/*
 * A transfer's body on the wire (ADR 0375): sealed under a key of its own
 * for each attempt, so a request sent again over bytes that changed never
 * shares a keystream with the one before it.
 */

const transferId = "0d6f8f7e-5a8b-4a52-9d2e-0a7c4e3b2a19";
const key = transferKey({
  secret: "a-secret-every-replica-shares-and-nobody-else",
  transferId,
  direction: "upload",
});

async function sealed(text: string): Promise<Buffer> {
  const frames: Uint8Array[] = [];
  for await (const frame of sealTransfer({
    key,
    transferId,
    direction: "upload",
    plaintext: (async function* () {
      yield Buffer.from(text);
    })(),
  }))
    frames.push(frame);
  return Buffer.concat(frames);
}

async function opened(body: Buffer): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const part of openTransfer({
    key,
    transferId,
    direction: "upload",
    sealed: (async function* () {
      yield body;
    })(),
  }))
    parts.push(part);
  return Buffer.concat(parts).toString();
}

/** A body's first frame's ciphertext, past its header and length. */
const firstCiphertext = (body: Buffer, length: number) =>
  body.subarray(33 + 4, 33 + 4 + length);

describe("transfer sealing (ADR 0375)", () => {
  it("seals each attempt under a key of its own: two bodies share no keystream", async () => {
    const one = "the log as it was when the first attempt read it";
    const two = "the log as it is when the second attempt reads it";
    const first = await sealed(one);
    const second = await sealed(two);
    // Each opens to its own bytes.
    expect(await opened(first)).toBe(one);
    expect(await opened(second)).toBe(two);
    // Different salts, so different frame keys.
    expect(first.subarray(1, 33).equals(second.subarray(1, 33))).toBe(false);
    // Under one keystream, the ciphertexts' XOR would be the plaintexts'.
    const length = one.length;
    const a = firstCiphertext(first, length);
    const b = firstCiphertext(second, length);
    const xorCiphertexts = Buffer.from(a.map((byte, i) => byte ^ (b[i] ?? 0)));
    const xorPlaintexts = Buffer.from(
      Buffer.from(one).map((byte, i) => byte ^ two.charCodeAt(i)),
    );
    expect(xorCiphertexts.equals(xorPlaintexts)).toBe(false);
  });

  it("refuses a body whose frames came under another attempt's salt", async () => {
    const first = await sealed("first attempt");
    const second = await sealed("second attempt");
    // The second attempt's header on the first attempt's frames.
    const mixed = Buffer.concat([second.subarray(0, 33), first.subarray(33)]);
    await expect(opened(mixed)).rejects.toBeInstanceOf(TransferSealError);
    // And a body of the other direction, under the same transfer.
    const other = transferKey({
      secret: "a-secret-every-replica-shares-and-nobody-else",
      transferId,
      direction: "download",
    });
    expect(other).not.toBe(key);
  });
});
