import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { SandboxFileAt, SandboxProvider, VolumeArchive } from "./types.js";

/**
 * Files of a sandbox as streams (ADR 0375). A provider that streams them
 * itself (`readFile`, `writeFile`) is used as it is; any other is read
 * and written through its commands and uploads, a part at a time, so
 * nothing sized by the file is ever collected. On a remote machine these
 * run on the machine, never through the operations queue.
 */

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * What a member's runner offers when it moves files on transfer URLs (ADR
 * 0375): a server refuses a runner that does not, since no file could
 * reach it.
 */
export const RUNNER_FILE_TRANSFERS = "files.transfer";

/**
 * A transfer's URL on the control plane a machine already talks to (ADR
 * 0375): the control plane builds its URLs from its public origin, which a
 * machine may reach by another address. Only the path is the transfer's.
 */
export function transferUrlAt(args: { url: string; base: string }): string {
  const transfer = new URL(args.url);
  return `${args.base.replace(/\/+$/, "")}${transfer.pathname}${transfer.search}`;
}

/** What a part read through commands stands between. */
const PART_MARK = "<work-part>";

/** Raw bytes of a file one command reads, or one upload carries. */
const PART_BYTES = 3 * 1024 * 1024;
/** Seconds one part's command may take. */
const PART_TIMEOUT_SECONDS = 600;

/** The bytes of one sandbox file, streamed out as they are read. */
export function readSandboxFile(
  provider: SandboxProvider,
  at: SandboxFileAt,
): AsyncIterable<Uint8Array> {
  if (provider.readFile) return provider.readFile(at);
  return readThroughCommands(provider, at);
}

/** Write one sandbox file from a file on this process's disk. */
export async function writeSandboxFile(
  provider: SandboxProvider,
  at: SandboxFileAt & { source: string },
): Promise<void> {
  if (provider.writeFile) return provider.writeFile(at);
  await writeThroughUploads(provider, at);
}

async function* readThroughCommands(
  provider: SandboxProvider,
  at: SandboxFileAt,
): AsyncGenerator<Uint8Array> {
  const exec = {
    cwd: at.cwd,
    timeout: PART_TIMEOUT_SECONDS,
    ...(at.side ? { side: at.side } : {}),
  };
  const file = shellQuote(at.path);
  // What the command printed between its two marks: a provider that merges
  // the error stream into the output (local-process), or a shell that
  // prints a warning as it starts, adds nothing that is read.
  const marked = async (command: string): Promise<string> => {
    const answer = await provider.executeCommand(
      at.sandboxId,
      `[ -f ${file} ] && { printf '${PART_MARK}'; ${command}; printf '${PART_MARK}'; }`,
      exec,
    );
    const parts = answer.result.split(PART_MARK);
    if (answer.exitCode !== 0 || parts.length !== 3)
      throw new Error(`${at.path} could not be read in the sandbox`);
    return parts[1] ?? "";
  };
  // A length is digits and nothing else: a file `wc` could not read
  // prints none, and is never taken for an empty one.
  const measured = async (): Promise<number> => {
    const text = (await marked(`wc -c < ${file} 2>/dev/null`)).trim();
    const size = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isSafeInteger(size))
      throw new Error(`${at.path} could not be measured in the sandbox`);
    return size;
  };
  // Its length first, then exactly that many bytes, a part at a time: a
  // stage that fails prints less, and is never taken for the file's end.
  const size = await measured();
  for (let offset = 0; offset < size; offset += PART_BYTES) {
    const length = Math.min(PART_BYTES, size - offset);
    const text = (
      await marked(
        `tail -c +${offset + 1} ${file} 2>/dev/null | head -c ${length} 2>/dev/null | base64 2>/dev/null | tr -d '\\n' 2>/dev/null`,
      )
    ).trim();
    if (
      text.length !== Math.ceil(length / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(text)
    )
      throw new Error(`Part of ${at.path} could not be read in the sandbox`);
    yield Buffer.from(text, "base64");
  }
  // A file that changed while it was read is not one file: refused. One
  // read as it grows (a log being written) is read as it was measured,
  // and refused only when it shrank.
  const after = await measured();
  if (at.growing ? after < size : after !== size)
    throw new Error(`${at.path} changed while it was read`);
}

async function writeThroughUploads(
  provider: SandboxProvider,
  at: SandboxFileAt & { source: string },
): Promise<void> {
  const exec = {
    cwd: at.cwd,
    timeout: PART_TIMEOUT_SECONDS,
    ...(at.side ? { side: at.side } : {}),
  };
  // Parts are named apart from every other write, beside the command's
  // folder, and joined into the file in one command.
  const parts = `.work-write-${randomUUID()}`;
  const handle = await fs.open(at.source, "r");
  let count = 0;
  // A write that fails leaves none of its parts behind.
  const removeParts = () =>
    provider
      .executeCommand(
        at.sandboxId,
        `rm -f ${parts}.[0-9][0-9][0-9][0-9][0-9][0-9] ${shellQuote(at.path)}.work-tmp`,
        exec,
      )
      .catch(() => undefined);
  try {
    try {
      const buffer = Buffer.allocUnsafe(PART_BYTES);
      for (;;) {
        let filled = 0;
        while (filled < PART_BYTES) {
          const { bytesRead } = await handle.read(
            buffer,
            filled,
            PART_BYTES - filled,
            null,
          );
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (filled === 0) break;
        await provider.uploadFiles(
          at.sandboxId,
          {
            [`${parts}.${String(count).padStart(6, "0")}`]: buffer.toString(
              "base64",
              0,
              filled,
            ),
          },
          at.cwd,
          at.side ? { side: at.side } : undefined,
        );
        count++;
        if (filled < PART_BYTES) break;
      }
    } finally {
      await handle.close();
    }
    const file = shellQuote(at.path);
    const written = await provider.executeCommand(
      at.sandboxId,
      count === 0
        ? `: > ${file}`
        : `cat ${parts}.[0-9][0-9][0-9][0-9][0-9][0-9] | base64 -d > ${file}.work-tmp && mv -f ${file}.work-tmp ${file}; status=$?; rm -f ${parts}.[0-9]* ${file}.work-tmp; exit $status`,
      exec,
    );
    if (written.exitCode !== 0)
      throw new Error(
        `${at.path} could not be written in the sandbox: ${written.result.trim().slice(-500)}`,
      );
  } catch (error) {
    await removeParts();
    throw error;
  }
}

/**
 * Bytes passed more than a transfer carries: more than the sender said it
 * would send, or more than the receiver takes.
 */
export class TransferTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(
      `The stream passed ${limitBytes} bytes, the most this transfer carries`,
    );
    this.name = "TransferTooLargeError";
  }
}

/**
 * A stream that counts and hashes what passes through it, and fails with
 * {@link TransferTooLargeError} before handing on a chunk that would take
 * it past `maxBytes`. `result` is the sha256 and length of every byte that
 * passed, once the stream ended.
 */
export function countedStream(
  source: AsyncIterable<Uint8Array>,
  maxBytes: number,
): {
  stream: AsyncIterable<Uint8Array>;
  result: () => VolumeArchive;
} {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let digest: string | undefined;
  return {
    stream: (async function* () {
      for await (const chunk of source) {
        if (sizeBytes + chunk.byteLength > maxBytes)
          throw new TransferTooLargeError(maxBytes);
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        yield chunk;
      }
      digest = hash.digest("hex");
    })(),
    result: () => {
      if (digest === undefined)
        throw new Error("The stream ended before its last byte");
      return { digest, sizeBytes };
    },
  };
}

/** The sha256 and length of a file on this process's disk. */
export async function fileDigest(file: string): Promise<VolumeArchive> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const handle = await fs.open(file, "r");
  try {
    for await (const chunk of handle.createReadStream()) {
      const bytes: Uint8Array = chunk;
      hash.update(bytes);
      sizeBytes += bytes.byteLength;
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return { digest: hash.digest("hex"), sizeBytes };
}

/**
 * A set of files as one stream (ADR 0375): for each, its path's length
 * (4 bytes), its path in UTF-8, its content's length (8 bytes) and its
 * content in UTF-8. Both ends are one release of Work, so the format is
 * Work's own: no name or size limit, nothing but paths and contents.
 */
export function fileSetStream(
  files: Readonly<Record<string, string>>,
): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const [name, content] of Object.entries(files)) {
      const path = Buffer.from(name, "utf8");
      const body = Buffer.from(content, "utf8");
      const header = Buffer.alloc(12);
      header.writeUInt32BE(path.byteLength, 0);
      header.writeUInt32BE(Math.floor(body.byteLength / 2 ** 32), 4);
      header.writeUInt32BE(body.byteLength % 2 ** 32, 8);
      yield header;
      yield path;
      if (body.byteLength > 0) yield body;
    }
  })();
}

/** The most one path in a file set may take, in bytes. */
const FILE_SET_PATH_MAX_BYTES = 4096;

/**
 * Read a file set ({@link fileSetStream}) back, from a file on this
 * process's disk, in batches of whole files holding about `batchBytes`
 * between them. One file larger than that is a batch of its own.
 */
export async function* readFileSet(args: {
  file: string;
  batchBytes: number;
}): AsyncGenerator<Record<string, string>> {
  const handle = await fs.open(args.file, "r");
  try {
    const exactly = async (length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(
          buffer,
          filled,
          length - filled,
          null,
        );
        if (bytesRead === 0) throw new Error("The file set was cut short");
        filled += bytesRead;
      }
      return buffer;
    };
    let batch: Record<string, string> = {};
    let batched = 0;
    for (;;) {
      const first = Buffer.alloc(12);
      const { bytesRead } = await handle.read(first, 0, 12, null);
      if (bytesRead === 0) break;
      const header =
        bytesRead === 12
          ? first
          : Buffer.concat([
              first.subarray(0, bytesRead),
              await exactly(12 - bytesRead),
            ]);
      const pathBytes = header.readUInt32BE(0);
      const bodyBytes =
        header.readUInt32BE(4) * 2 ** 32 + header.readUInt32BE(8);
      if (pathBytes === 0 || pathBytes > FILE_SET_PATH_MAX_BYTES)
        throw new Error("The file set names a file it cannot hold");
      const name = (await exactly(pathBytes)).toString("utf8");
      const content =
        bodyBytes === 0 ? "" : (await exactly(bodyBytes)).toString("utf8");
      if (batched > 0 && batched + bodyBytes > args.batchBytes) {
        yield batch;
        batch = {};
        batched = 0;
      }
      batch[name] = content;
      batched += bodyBytes;
    }
    if (Object.keys(batch).length > 0) yield batch;
  } finally {
    await handle.close();
  }
}
