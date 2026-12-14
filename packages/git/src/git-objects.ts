import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { deflate } from "node:zlib";
import { type GitObjectType, wrapObject } from "./git-object-codec.js";
import { nativeGitEnvironment } from "./native-git.js";

const deflateBytes = promisify(deflate);

const OBJECT_TYPES: readonly string[] = ["blob", "tree", "commit", "tag"];

function isObjectType(value: string): value is GitObjectType {
  return OBJECT_TYPES.includes(value);
}

/** The first line of an answer that holds an object: its id, type and size. */
const ANSWER = /^([0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag) (\d+)$/;

/** What one `git cat-file --batch` answer says about an object. */
export interface ObjectAnswer {
  oid: string;
  type: GitObjectType;
  size: number;
  /** The object's content; empty when only its header was asked for. */
  data: Uint8Array;
}

/**
 * The most one object may weigh to be read into this process's memory
 * where its reader names no limit of its own: a repository may hold files
 * of any size, and reading one whole must never be what exhausts the host.
 */
export const OBJECT_MAX_BYTES = 64 * 1024 * 1024;

/** An object is larger than its reader may hold in memory. */
export class ObjectTooLargeError extends Error {
  constructor(
    readonly oid: string,
    readonly size: number | null,
    readonly maxBytes: number,
  ) {
    super(
      `Object ${oid.slice(0, 12)} is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MiB that can be read here`,
    );
    this.name = "ObjectTooLargeError";
  }
}

/**
 * The origin holds no such object. Only this says "absent": any other
 * failure of a read (the store, the network, Git) is thrown as itself, so
 * a caller that treats absence as an answer never takes a failed read for
 * one.
 */
export class ObjectNotFoundError extends Error {
  constructor(readonly oid: string) {
    super(`Object not found: ${oid}`);
    this.name = "ObjectNotFoundError";
  }
}

/** How long an idle reader keeps its Git process. */
const IDLE_MS = 5_000;

/**
 * One long-lived `git cat-file` on a repository, answering object lookups
 * in the order they are asked. Reading a tree at a time through a process
 * each would cost more in process starts than in Git. The process sees
 * objects and packs written after it started; it is stopped when idle and
 * never keeps this process alive.
 */
class ObjectReader {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting: Array<{
    resolve: (answer: ObjectAnswer | null) => void;
    reject: (error: Error) => void;
  }> = [];
  private chunks: Buffer[] = [];
  private buffered = 0;
  private header: { oid: string; type: GitObjectType; size: number } | null =
    null;
  private failure: Error | null = null;
  private idle: NodeJS.Timeout | undefined;
  private retired = false;

  constructor(
    gitdir: string,
    private readonly contents: boolean,
    private readonly closed: () => void,
    env: NodeJS.ProcessEnv,
  ) {
    this.child = spawn(
      "git",
      ["-C", gitdir, "cat-file", contents ? "--batch" : "--batch-check"],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    this.child.stderr.on("data", () => {});
    this.child.stdin.on("error", () => {});
    this.child.once("error", (error) => this.fail(error));
    this.child.once("close", () =>
      this.fail(new Error("Git stopped while reading objects")),
    );
    this.hold(false);
    this.touch();
  }

  /**
   * Keep this process alive only while an answer is awaited: an idle
   * reader must never hold a host open.
   */
  private hold(held: boolean): void {
    for (const handle of [
      this.child,
      this.child.stdin,
      this.child.stdout,
      this.child.stderr,
    ]) {
      if (!("ref" in handle && "unref" in handle)) continue;
      if (held) handle.ref();
      else handle.unref();
    }
  }

  private settle(answer: ObjectAnswer | null): void {
    this.waiting.shift()?.resolve(answer);
    if (this.waiting.length === 0) this.hold(false);
  }

  get usable(): boolean {
    return this.failure === null;
  }

  ask(name: string): Promise<ObjectAnswer | null> {
    if (this.retired) return Promise.reject(new ReaderRetired());
    if (this.failure) return Promise.reject(this.failure);
    if (/[\n\0]/.test(name) || !name)
      return Promise.reject(new Error("Invalid object name"));
    this.touch();
    return new Promise((resolve, reject) => {
      if (this.waiting.length === 0) this.hold(true);
      this.waiting.push({ resolve, reject });
      this.child.stdin.write(`${name}\n`);
    });
  }

  private touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.waiting.length > 0) return this.touch();
      this.stop();
    }, IDLE_MS);
    this.idle.unref?.();
  }

  /**
   * Answer what was asked and stop; anyone who asks after reads through a
   * new process (ADR 0383).
   */
  retire(): void {
    this.retired = true;
    if (this.waiting.length === 0) {
      this.stop();
      return;
    }
    clearTimeout(this.idle);
    this.child.stdin.end();
  }

  stop(): void {
    clearTimeout(this.idle);
    this.fail(new Error("The object reader was closed"));
    this.child.stdin.end();
    if (this.child.exitCode === null && this.child.signalCode === null)
      this.child.kill();
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.closed();
    for (const waiter of this.waiting.splice(0)) waiter.reject(error);
  }

  private receive(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.buffered += chunk.byteLength;
    while (this.advance()) {
      // Each pass settles one answer.
    }
  }

  /** Take `length` bytes off the front of what has arrived. */
  private take(length: number): Buffer {
    const all =
      this.chunks.length === 1
        ? (this.chunks[0] ?? Buffer.alloc(0))
        : Buffer.concat(this.chunks);
    const taken = all.subarray(0, length);
    const rest = all.subarray(length);
    this.chunks = rest.byteLength > 0 ? [rest] : [];
    this.buffered = rest.byteLength;
    return taken;
  }

  private advance(): boolean {
    if (!this.header) {
      // A header is short: look for its newline in what has arrived.
      const all =
        this.chunks.length === 1
          ? (this.chunks[0] ?? Buffer.alloc(0))
          : Buffer.concat(this.chunks);
      this.chunks = all.byteLength > 0 ? [all] : [];
      const end = all.indexOf(0x0a);
      if (end < 0) return false;
      const line = this.take(end + 1)
        .subarray(0, end)
        .toString("utf8");
      // An answer is exactly `<id> <type> <size>`. Anything else says the
      // name is not one object (`<name> missing`, `ambiguous`, a
      // submodule), and nothing follows it. The name is the asker's: one
      // such as `<commit>:notes/a blob 12` must never be read as a header
      // whose content is then waited for.
      const [, oid = "", type = "", size = ""] = ANSWER.exec(line) ?? [];
      if (!isObjectType(type)) {
        this.settle(null);
        return true;
      }
      if (!this.contents) {
        this.settle({ oid, type, size: Number(size), data: new Uint8Array() });
        return true;
      }
      this.header = { oid, type, size: Number(size) };
    }
    // The content, then the newline Git ends every answer with.
    if (this.buffered < this.header.size + 1) return false;
    // One copy, off the stream's buffers.
    const data = new Uint8Array(
      this.take(this.header.size + 1).subarray(0, this.header.size),
    );
    const answer = { ...this.header, data };
    this.header = null;
    this.settle(answer);
    return true;
  }
}

/** A reader that stopped taking questions: ask a new one. */
class ReaderRetired extends Error {
  constructor() {
    super("The object reader was retired");
    this.name = "ReaderRetired";
  }
}

const readers = new Map<string, ObjectReader>();
/** Readers being started, so two askers at once share one. */
const starting = new Map<string, Promise<ObjectReader>>();

function reader(gitdir: string, contents: boolean): Promise<ObjectReader> {
  const key = `${contents ? "contents" : "headers"}\0${path.resolve(gitdir)}`;
  const current = readers.get(key);
  if (current?.usable) return Promise.resolve(current);
  const pending = starting.get(key);
  if (pending) return pending;
  const started = nativeGitEnvironment({ cwd: gitdir })
    .then((env) => {
      const created: ObjectReader = new ObjectReader(
        gitdir,
        contents,
        () => {
          if (readers.get(key) === created) readers.delete(key);
        },
        env,
      );
      readers.set(key, created);
      return created;
    })
    .finally(() => starting.delete(key));
  starting.set(key, started);
  return started;
}

/**
 * A reader of its own on a repository, for one piece of work: it sees the
 * repository as it is now (the objects it borrows included), and `stop`
 * ends its Git process.
 */
export async function openObjectReader(input: {
  gitdir: string;
  contents: boolean;
}): Promise<{
  ask(name: string): Promise<ObjectAnswer | null>;
  stop(): void;
}> {
  const opened = new ObjectReader(
    input.gitdir,
    input.contents,
    () => {},
    await nativeGitEnvironment({ cwd: input.gitdir }),
  );
  return {
    ask: (name) => opened.ask(name),
    stop: () => opened.stop(),
  };
}

/** An object's type and size in the repository at `gitdir`, or null when absent. */
export async function objectHeader(input: {
  gitdir: string;
  name: string;
}): Promise<ObjectAnswer | null> {
  return ask({ gitdir: input.gitdir, contents: false, name: input.name });
}

/** Ask the shared reader, or a new one where it was retired meanwhile. */
async function ask(input: {
  gitdir: string;
  contents: boolean;
  name: string;
}): Promise<ObjectAnswer | null> {
  for (;;) {
    const current = await reader(input.gitdir, input.contents);
    try {
      return await current.ask(input.name);
    } catch (error) {
      if (!(error instanceof ReaderRetired)) throw error;
    }
  }
}

/**
 * An object's content in the repository at `gitdir`, or null when absent.
 * Its size is asked first: one over `maxBytes` (see
 * {@link OBJECT_MAX_BYTES}) is refused before a byte of it is read. A
 * caller that already has the size from Git (a tree's listing) passes it
 * as `size`, and it is not asked again.
 */
export async function objectContent(input: {
  gitdir: string;
  name: string;
  maxBytes?: number;
  size?: number;
}): Promise<ObjectAnswer | null> {
  const maxBytes = input.maxBytes ?? OBJECT_MAX_BYTES;
  if (input.size === undefined) {
    const header = await objectHeader(input);
    if (!header) return null;
    if (header.size > maxBytes)
      throw new ObjectTooLargeError(header.oid, header.size, maxBytes);
  } else if (input.size > maxBytes)
    throw new ObjectTooLargeError(input.name, input.size, maxBytes);
  return ask({ gitdir: input.gitdir, contents: true, name: input.name });
}

/**
 * Have the Git processes reading the repository at `folder`, and any under
 * it, answer what they were asked and stop, for a repository whose packs
 * changed under them (ADR 0383): whoever asks next reads through a new
 * process, and nobody waiting is turned away.
 */
export function retireObjectReaders(folder: string): void {
  const resolved = path.resolve(folder);
  for (const [key, entry] of readers) {
    const read = key.slice(key.indexOf("\0") + 1);
    if (read !== resolved && !read.startsWith(`${resolved}${path.sep}`))
      continue;
    readers.delete(key);
    entry.retire();
  }
}

/**
 * Stop the Git processes reading the repository at `folder`, and any under
 * it, when the folder is about to be removed. Whoever is waiting for an
 * answer from one is told it was closed, so this is never for a holder
 * that is merely done with a repository others may be reading: readers are
 * shared by everyone who reads a folder, and an idle one stops by itself.
 */
export function closeObjectReaders(folder: string): void {
  const resolved = path.resolve(folder);
  for (const [key, entry] of readers) {
    const read = key.slice(key.indexOf("\0") + 1);
    if (read === resolved || read.startsWith(`${resolved}${path.sep}`))
      entry.stop();
  }
}

/**
 * Write one object as a loose file under `objects` (a repository's object
 * folder), as Git itself stores a new object: deflated, under its id. One
 * already there is left alone. Returns its id.
 */
export async function writeLooseObject(input: {
  objects: string;
  type: GitObjectType;
  data: Uint8Array;
}): Promise<string> {
  const { wrapped, sha } = wrapObject(input);
  await writeWrappedObject({ objects: input.objects, sha, wrapped });
  return sha;
}

/** Write an object already in wrapped form (`<type> <length>\0<content>`). */
export async function writeWrappedObject(input: {
  objects: string;
  sha: string;
  wrapped: Uint8Array;
}): Promise<void> {
  const directory = path.join(input.objects, input.sha.slice(0, 2));
  const target = path.join(directory, input.sha.slice(2));
  // One already here is made new, as Git does: whoever writes it now may
  // depend on it, and a compaction keeps what was written within its
  // grace period (ADR 0376).
  const now = new Date();
  if (
    await fs.utimes(target, now, now).then(
      () => true,
      () => false,
    )
  )
    return;
  await fs.mkdir(directory, { recursive: true });
  const staged = path.join(directory, `tmp_obj_${randomUUID()}`);
  try {
    await fs.writeFile(staged, await deflateBytes(input.wrapped), {
      mode: 0o444,
    });
    // An object is immutable: whoever wrote this id first wrote these bytes.
    await fs.rename(staged, target);
  } catch (error) {
    await fs.rm(staged, { force: true });
    throw error;
  }
}
