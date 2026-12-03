import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  initManagedRepository,
  nativeGit,
  nativeGitEnvironment,
  nativeGitLines,
} from "./native-git.js";

/*
 * A workspace's base as a Git remote (ADR 0353). A sandbox fetches the
 * commit it stands on with Git's own protocol instead of being handed a
 * pack: the transfer streams, a receiver that already holds some of it
 * (an image, a cache, an earlier base) is sent the rest, and how much
 * arrives (shallow, without blobs, a sparse cone) is the fetching
 * command's to say.
 *
 * The remote is a repository of its own, made for one request and thrown
 * away: it borrows the objects of the copy that holds the commit, ends
 * history at that commit, and advertises one branch at it. Over smart HTTP
 * `git upload-pack` serves a commit only when it is reachable from what is
 * advertised. It makes no such check for a tree or a file asked for by its
 * id, and the borrowed store holds more than the commit (other chats'
 * checkpoints, members' drafts), so {@link serveCheckout} reads what a
 * request wants before Git is asked, and refuses anything the commit does
 * not reach (ADR 0366). The commit, its tree and its files can be fetched
 * and nothing else the copy holds, whatever object id a caller names.
 */

const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** The one branch a checkout source advertises, at its commit. */
export const CHECKOUT_BRANCH = "base";

/** How long one `git upload-pack` may run. */
const UPLOAD_PACK_TIMEOUT_MS = 30 * 60_000;

/**
 * The object filters a fetch may ask for: leave file contents out
 * (`blob:none`, `blob:limit=<n>`) or trees below a depth (`tree:<n>`).
 */
const ALLOWED_FILTERS = ["blob:none", "blob:limit", "tree"] as const;

/**
 * The most a request's list of wants may take before it is checked: about
 * 300,000 objects asked for at once, which a checkout that left blobs out
 * sends when it reads that many files.
 */
const WANTS_MAX_BYTES = 16 * 1024 * 1024;

/** A repository that serves one commit of another, and nothing else. */
export interface CheckoutSource {
  /** The bare repository `git upload-pack` serves. */
  directory: string;
  /** The commit it serves. */
  commit: string;
  /** Remove it. Safe to call again. */
  dispose(): Promise<void>;
}

/**
 * Make a repository that serves `commit` of the repository at `repoPath`:
 * the commit with its tree, shallow there, on the branch
 * {@link CHECKOUT_BRANCH}. Nothing is written into `repoPath`.
 */
export async function openCheckoutSource(opts: {
  repoPath: string;
  commit: string;
}): Promise<CheckoutSource> {
  if (!COMMIT.test(opts.commit))
    throw new Error("A checkout source names a full commit id");
  const objects = path.resolve(
    opts.repoPath,
    (
      await nativeGit(opts.repoPath, ["rev-parse", "--git-path", "objects"])
    ).trim(),
  );
  if (/[\n"]/.test(objects))
    throw new Error("The repository's path cannot be served from");
  // The commit must be there whole before anything is advertised.
  await nativeGit(opts.repoPath, ["cat-file", "-e", `${opts.commit}^{commit}`]);
  const directory = await fs.mkdtemp(path.join(tmpdir(), "work-checkout-"));
  const dispose = () => fs.rm(directory, { recursive: true, force: true });
  try {
    await initManagedRepository({
      path: directory,
      bare: true,
      objectFormat: opts.commit.length === 64 ? "sha256" : "sha1",
    });
    await fs.writeFile(
      path.join(directory, "objects", "info", "alternates"),
      `${objects}\n`,
    );
    // History ends here: nothing before the commit is reachable, so none
    // of it is served.
    await fs.writeFile(path.join(directory, "shallow"), `${opts.commit}\n`);
    await nativeGit(directory, [
      "update-ref",
      `refs/heads/${CHECKOUT_BRANCH}`,
      opts.commit,
    ]);
    await nativeGit(directory, [
      "symbolic-ref",
      "HEAD",
      `refs/heads/${CHECKOUT_BRANCH}`,
    ]);
    // A fetching command may leave blobs or trees out (`--filter`), and
    // ask for one later by its id: served when it is reachable from the
    // branch, which is all that "reachable" can mean in a repository
    // whose history ends at it.
    await nativeGit(directory, ["config", "uploadpack.allowFilter", "true"]);
    await nativeGit(directory, [
      "config",
      "uploadpack.allowReachableSHA1InWant",
      "true",
    ]);
    // Only filters that name nothing of the server's: `sparse:oid=<blob>`
    // would have Git read a blob of the borrowed store as a list of paths.
    await nativeGit(directory, ["config", "uploadpackfilter.allow", "false"]);
    for (const filter of ALLOWED_FILTERS)
      await nativeGit(directory, [
        "config",
        `uploadpackfilter.${filter}.allow`,
        "true",
      ]);
    return { directory, commit: opts.commit, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * Run `git upload-pack` on a checkout source and stream what it writes.
 * Protocol version 0 always: there the server checks that every want is
 * reachable from what it advertised, which version 2 does not. A request
 * the server refuses ends with Git's own error line for the client.
 */
async function* uploadPack(opts: {
  directory: string;
  args: readonly string[];
  request?: AsyncIterable<Uint8Array>;
  signal?: AbortSignal;
}): AsyncGenerator<Uint8Array> {
  // Work's own environment for the source it made: nothing inherited, so
  // no `GIT_PROTOCOL` either.
  const child = spawn(
    "git",
    ["upload-pack", "--stateless-rpc", ...opts.args, opts.directory],
    {
      env: await nativeGitEnvironment({
        cwd: opts.directory,
        managed: true,
      }),
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  };
  const timer = setTimeout(stop, UPLOAD_PACK_TIMEOUT_MS);
  timer.unref?.();
  opts.signal?.addEventListener("abort", stop, { once: true });
  const spawned = new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  // The request is written beside the read: a large negotiation fills
  // both pipes at once.
  const written = (async () => {
    try {
      if (opts.request)
        for await (const chunk of opts.request) {
          if (!child.stdin.write(chunk))
            await new Promise<void>((resolve) =>
              child.stdin.once("drain", () => resolve()),
            );
        }
    } catch {
      // A request that ends early ends the answer: Git says why.
    } finally {
      child.stdin.end();
    }
  })();
  child.stdin.on("error", () => {});
  try {
    await spawned;
    for await (const chunk of child.stdout)
      if (chunk instanceof Uint8Array) yield chunk;
    await written;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", stop);
    stop();
  }
}

/** What a smart HTTP `info/refs?service=git-upload-pack` answers with. */
export async function* advertiseCheckout(opts: {
  directory: string;
  signal?: AbortSignal;
}): AsyncGenerator<Uint8Array> {
  const service = "# service=git-upload-pack\n";
  yield new TextEncoder().encode(
    `${(service.length + 4).toString(16).padStart(4, "0")}${service}0000`,
  );
  yield* uploadPack({ ...opts, args: ["--advertise-refs"] });
}

/** One line as Git's protocol frames it: four hex digits of length, then it. */
function packetLine(text: string): Uint8Array {
  const body = new TextEncoder().encode(text);
  return Buffer.concat([
    Buffer.from((body.byteLength + 4).toString(16).padStart(4, "0"), "latin1"),
    body,
  ]);
}

/**
 * Read a fetch request as far as the end of its wants, and answer the ids
 * it asks for other than `commit`, with what was read, to hand on to Git.
 * A request opens with one `want <id>` line each, then what it holds and
 * how deep it fetches, then a flush. `refusal` is set when the request
 * cannot be judged: a want that is not an id, or a list past its limit.
 */
async function readWants(input: {
  request: AsyncIterator<Uint8Array>;
  commit: string;
}): Promise<{ wanted: Set<string>; read: Uint8Array[]; refusal?: string }> {
  const wanted = new Set<string>();
  const read: Uint8Array[] = [];
  let bytes = 0;
  // What is left of a line that the chunks so far did not finish.
  let rest: Buffer = Buffer.alloc(0);
  for (;;) {
    const next = await input.request.next();
    if (next.done) return { wanted, read };
    read.push(next.value);
    bytes += next.value.byteLength;
    if (bytes > WANTS_MAX_BYTES)
      return { wanted, read, refusal: "too many objects asked for at once" };
    const data = Buffer.concat([rest, next.value]);
    let offset = 0;
    while (offset + 4 <= data.byteLength) {
      const prefix = data.toString("latin1", offset, offset + 4);
      // A flush ends the wants: what follows is what the fetcher holds.
      if (prefix === "0000") return { wanted, read };
      const length = /^[0-9a-f]{4}$/i.test(prefix)
        ? Number.parseInt(prefix, 16)
        : 0;
      if (length < 4) return { wanted, read, refusal: "protocol error" };
      if (offset + length > data.byteLength) break;
      const line = data.toString("latin1", offset + 4, offset + length);
      if (line.startsWith("want")) {
        // Git reads an id in either case: so does this.
        const id = /^want ([0-9a-f]{40}|[0-9a-f]{64})(?:[ \n]|$)/i
          .exec(line)?.[1]
          ?.toLowerCase();
        if (!id) return { wanted, read, refusal: "protocol error" };
        if (id !== input.commit) wanted.add(id);
      }
      offset += length;
    }
    rest = data.subarray(offset);
  }
}

/**
 * The first of `wanted` that `commit` does not reach in the source at
 * `directory`, or undefined when it reaches them all. The commit's objects
 * are listed as Git walks them and ticked off, so nothing sized by the
 * repository is held: only the ids the request asked for.
 */
async function firstUnreachable(input: {
  directory: string;
  commit: string;
  wanted: Set<string>;
}): Promise<string | undefined> {
  const missing = new Set(input.wanted);
  for await (const id of nativeGitLines({
    cwd: input.directory,
    // The source's history ends at the commit: the walk is one commit,
    // its trees and its files.
    args: ["rev-list", "--objects", "--no-object-names", input.commit],
    managed: true,
  })) {
    missing.delete(id);
    if (missing.size === 0) return undefined;
  }
  return missing.values().next().value;
}

/**
 * What a smart HTTP `git-upload-pack` request answers with. The request's
 * wants are read first (ADR 0366): one that asks only for the commit goes
 * to Git as it is; any other object must be one the commit reaches, or the
 * request is answered as Git answers a commit it does not serve.
 */
export async function* serveCheckout(opts: {
  directory: string;
  /** The commit the source serves. */
  commit: string;
  /** The request's body, already decoded when it was compressed. */
  request: AsyncIterable<Uint8Array>;
  signal?: AbortSignal;
}): AsyncGenerator<Uint8Array> {
  const request = opts.request[Symbol.asyncIterator]();
  const { wanted, read, refusal } = await readWants({
    request,
    commit: opts.commit,
  });
  const unreachable =
    refusal === undefined && wanted.size > 0
      ? await firstUnreachable({ ...opts, wanted })
      : undefined;
  if (refusal !== undefined || unreachable !== undefined) {
    await request.return?.();
    yield packetLine(
      `ERR upload-pack: ${refusal ?? `not our ref ${unreachable}`}`,
    );
    return;
  }
  yield* uploadPack({
    directory: opts.directory,
    args: [],
    // What was read to judge it, then the rest as it arrives.
    request: (async function* () {
      yield* read;
      for (;;) {
        const next = await request.next();
        if (next.done) return;
        yield next.value;
      }
    })(),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}
