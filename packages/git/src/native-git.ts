import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os, { devNull } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import {
  addBoundary,
  boundaryFileBeside,
  readBoundary,
  removeBoundary,
} from "./history-boundary.js";

const execute = promisify(execFile);

export interface NativeGitAuth {
  url: string;
  username: string;
  password: string;
}

/**
 * The oldest Git every command Work runs is known to work with: 2.38 for
 * `merge-tree --write-tree`, which moves a chat's base on the server
 * without a working tree (ADR 0374).
 */
const MINIMUM_GIT = [2, 38] as const;

/** How long a command that moves a whole history may run. */
export const TRANSFER_TIMEOUT_MS = 2 * 60 * 60_000;

/**
 * How long a command that writes or reads a whole working tree may run: a
 * large repository's files take minutes to write out, and a command killed
 * part way leaves the tree half written.
 */
export const CHECKOUT_TIMEOUT_MS = 30 * 60_000;

/** The commands whose cost follows the size of the working tree. */
const WORKING_TREE_COMMANDS: ReadonlySet<string> = new Set([
  "add",
  "checkout",
  "clean",
  "commit",
  "diff",
  "grep",
  "ls-files",
  "merge",
  "read-tree",
  "rebase",
  "reset",
  "restore",
  "stash",
  "status",
]);

const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
  "fetch",
  "push",
  "clone",
  "ls-remote",
]);

/** The Git command an argument list runs: the first that is not an option. */
function commandOf(args: readonly string[]): string {
  return args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? "";
}

/** How long a command may run when its caller names no budget. */
function budgetFor(args: readonly string[]): number {
  const command = commandOf(args);
  return NETWORK_COMMANDS.has(command)
    ? 15 * 60_000
    : WORKING_TREE_COMMANDS.has(command)
      ? CHECKOUT_TIMEOUT_MS
      : 60_000;
}

/** Whether Git was stopped for running past its budget, not by its own error. */
export function wasStopped(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    (("killed" in error && error.killed === true) ||
      ("signal" in error &&
        (error.signal === "SIGTERM" || error.signal === "SIGKILL")))
  );
}

/** The Git program is missing on this machine, or too old for Work. */
export class NativeGitUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeGitUnavailableError";
  }
}

function missingGit(): NativeGitUnavailableError {
  return new NativeGitUnavailableError(
    `Work keeps projects with the Git program, and none was found on this machine. Install Git ${MINIMUM_GIT.join(".")} or newer where Work runs, then try again.`,
  );
}

function isMissingProgram(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "ENOENT" &&
    "syscall" in error &&
    String(error.syscall).startsWith("spawn")
  );
}

/**
 * Check that this machine has a Git that Work can use, and say which. A
 * host calls it once at startup so a missing or old Git stops the start
 * with a plain reason instead of failing the first project operation.
 */
export async function assertNativeGit(): Promise<{ version: string }> {
  const output = await execute("git", ["--version"], { timeout: 30_000 }).then(
    (result) => result.stdout,
    (error: unknown) => {
      throw isMissingProgram(error) ? missingGit() : error;
    },
  );
  const found = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  const version = found?.[0] ?? output.trim();
  const major = Number(found?.[1] ?? 0);
  const minor = Number(found?.[2] ?? 0);
  if (
    major < MINIMUM_GIT[0] ||
    (major === MINIMUM_GIT[0] && minor < MINIMUM_GIT[1])
  )
    throw new NativeGitUnavailableError(
      `Work needs Git ${MINIMUM_GIT.join(".")} or newer, and this machine has Git ${version}. Update Git where Work runs, then try again.`,
    );
  return { version };
}

/**
 * The file that marks a repository as one Work made and manages: a chat's
 * copy, a project's own copy, a bare origin, a mirror, a cache, a scratch
 * repository. It sits in the Git directory, which no sandbox mounts.
 */
const MANAGED_MARKER = "work-managed";

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

/** Whether the repository at `repoPath` is one Work manages. */
export async function isManagedRepository(repoPath: string): Promise<boolean> {
  return (
    (await exists(path.join(repoPath, ".git", MANAGED_MARKER))) ||
    (await exists(path.join(repoPath, MANAGED_MARKER)))
  );
}

/**
 * Mark the repository at `repoPath` as one Work manages, so every Git
 * command there runs with the environment Work builds for it and none of
 * the service account's. Nothing is written where there is no repository.
 * Never call it on a person's own folder.
 */
export async function markManagedRepository(repoPath: string): Promise<void> {
  const worktree = path.join(repoPath, ".git");
  const gitdir = (await fs.stat(worktree).catch(() => null))?.isDirectory()
    ? worktree
    : (await exists(path.join(repoPath, "HEAD"))) &&
        (await exists(path.join(repoPath, "objects")))
      ? repoPath
      : null;
  if (!gitdir) return;
  const marker = path.join(gitdir, MANAGED_MARKER);
  if (!(await exists(marker))) await fs.writeFile(marker, "");
}

/**
 * What a managed repository's Git may inherit from the process that runs
 * Work: where programs and temporary files are, the locale, and how to
 * reach the network. Nothing named `GIT_*` beyond the two that only name
 * certificate files, so no inherited variable can point Git at another
 * repository, configuration, editor, or helper.
 */
const INHERITED = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "all_proxy",
] as const;

/**
 * The configuration every command in a managed repository runs with, over
 * whatever the repository's own configuration says. What an agent commits
 * (`.gitattributes`, `.lfsconfig`, hooks it names) is data there: no
 * filter, hook, signing program, or credential helper of the machine runs
 * for it, and Git speaks only the transports Work itself uses.
 */
const MANAGED_CONFIG: ReadonlyArray<readonly [string, string]> = [
  // Who Work is when a command names no author of its own (`-c` on the
  // command still wins): never whoever the service account is.
  ["user.name", "Work"],
  ["user.email", "system@work.software"],
  ["core.hooksPath", devNull],
  ["core.attributesFile", devNull],
  ["core.excludesFile", devNull],
  ["core.fsmonitor", "false"],
  ["credential.helper", ""],
  ["commit.gpgSign", "false"],
  ["tag.gpgSign", "false"],
  // Large-file storage is the filter machines most often have installed
  // for every repository; it would fetch from an address the files name.
  ["filter.lfs.smudge", ""],
  ["filter.lfs.clean", ""],
  ["filter.lfs.process", ""],
  ["filter.lfs.required", "false"],
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
  // Copies borrow from one another: nothing is repacked or pruned.
  ["gc.auto", "0"],
  // A repository that borrows objects knows only its own refs. Git would
  // otherwise also walk from every ref of the repository it borrows from
  // (to skip what it holds, when it fetches), and that one's history ends
  // at commits the borrower was never told of (ADR 0371): it is told
  // where the histories it reads end, not where all of them do. No ref
  // lives under this prefix.
  ["core.alternateRefsPrefixes", "refs/work/unlisted/"],
  // A code host over HTTPS (or HTTP, on a private network or a test), and
  // the local paths Work passes between its own repositories. Nothing
  // else: no `ext::`, `ssh://`, `git://` or helper of any other name.
  ["protocol.allow", "never"],
  ["protocol.https.allow", "always"],
  ["protocol.http.allow", "always"],
  ["protocol.file.allow", "always"],
  // Work made these repositories under its own data folder; who owns the
  // folder on disk (a restored volume) decides nothing here.
  ["safe.directory", "*"],
];

export interface NativeGitOptions {
  timeoutMs?: number;
  /** Stops Git when it aborts: the command fails with the signal's reason. */
  signal?: AbortSignal;
  /**
   * Told when Git stopped by {@link signal} had to be killed, not having
   * ended when asked: what it was writing, lock files included, is left.
   */
  onKilled?: () => void;
  /**
   * Whether the repository is one Work manages. Left out, the repository
   * says so itself (see {@link markManagedRepository}); a person's own
   * folder keeps the person's configuration.
   */
  managed?: boolean;
  /**
   * Let Git look for a repository above `cwd`, as it does on a command
   * line. Only for finding out what a folder a person chose is part of.
   */
  discover?: boolean;
}

/**
 * The environment one Git command runs in. Git never looks above `cwd`
 * for a repository unless asked to: a folder that should be a repository
 * and is not (a copy whose creation stopped half way) fails there instead
 * of acting on whatever repository encloses it.
 */
export async function nativeGitEnvironment(input: {
  cwd: string;
  auth?: NativeGitAuth;
  managed?: boolean;
  discover?: boolean;
}): Promise<NodeJS.ProcessEnv> {
  const managed = input.managed ?? (await isManagedRepository(input.cwd));
  const config: Array<readonly [string, string]> = [
    ...(managed ? MANAGED_CONFIG : []),
    ...(input.auth
      ? [
          [
            `http.${input.auth.url}.extraHeader`,
            `Authorization: Basic ${Buffer.from(`${input.auth.username}:${input.auth.password}`).toString("base64")}`,
          ] as const,
        ]
      : []),
  ];
  const inherited: NodeJS.ProcessEnv = {};
  if (managed)
    for (const name of INHERITED) {
      const value = process.env[name];
      if (value !== undefined) inherited[name] = value;
    }
  const env: NodeJS.ProcessEnv = {
    ...(managed ? inherited : process.env),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    ...(managed
      ? {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_SYSTEM: devNull,
          GIT_CONFIG_GLOBAL: devNull,
          GIT_ATTR_NOSYSTEM: "1",
        }
      : {}),
    ...(input.discover
      ? {}
      : {
          GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(input.cwd)),
        }),
  };
  if (config.length > 0) {
    env.GIT_CONFIG_COUNT = String(config.length);
    for (const [index, [key, value]] of config.entries()) {
      env[`GIT_CONFIG_KEY_${index}`] = key;
      env[`GIT_CONFIG_VALUE_${index}`] = value;
    }
  }
  return env;
}

/** Native Git runs outside the host event loop and never refreshes the index on reads. */
export async function nativeGit(
  cwd: string,
  args: readonly string[],
  auth?: NativeGitAuth,
  options?: NativeGitOptions,
): Promise<string> {
  // A transfer, and a command over a whole working tree, need a different
  // budget from a local read.
  const env = await nativeGitEnvironment({
    cwd,
    auth,
    managed: options?.managed,
    discover: options?.discover,
  });
  const timeoutMs = options?.timeoutMs ?? budgetFor(args);
  if (options?.signal)
    return stoppableGit({
      cwd,
      args,
      env,
      timeoutMs,
      signal: options.signal,
      ...(options.onKilled ? { onKilled: options.onKilled } : {}),
    });
  return (
    await execute("git", ["-C", cwd, ...args], {
      env,
      timeout: timeoutMs,
      maxBuffer: OUTPUT_MAX_BYTES,
    }).catch((error: unknown) => {
      throw isMissingProgram(error) ? missingGit() : error;
    })
  ).stdout;
}

/** What one Git command may print before it is stopped. */
const OUTPUT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * How long Git stopped by {@link stoppableGit} has to clean up (its lock
 * files: a depth fetch holds `shallow.lock` while the pack arrives) before
 * it is killed.
 */
const STOP_GRACE_MS = 3_000;

/**
 * Run Git so that `signal` stops it, and everything it started: a fetch
 * talks to the code host through a helper of its own (`git-remote-http`),
 * which outlives Git stopped alone and keeps the connection open. So Git
 * leads a process group of its own, and the group goes (ADR 0383): asked
 * first, so Git removes its lock files, then killed if it is still there
 * after {@link STOP_GRACE_MS}. Fails as `execFile` does, or with the
 * signal's reason.
 */
async function stoppableGit(input: {
  cwd: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  onKilled?: () => void;
}): Promise<string> {
  const { signal } = input;
  signal.throwIfAborted();
  const group = process.platform !== "win32";
  const child = spawn("git", ["-C", input.cwd, ...input.args], {
    env: input.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: group,
  });
  let killed = false;
  const send = (sent: NodeJS.Signals | 0): boolean => {
    if (child.pid === undefined) return false;
    try {
      if (group) process.kill(-child.pid, sent);
      else if (sent === 0)
        return child.exitCode === null && child.signalCode === null;
      else child.kill(sent);
      return true;
    } catch {
      // The whole group is gone.
      return false;
    }
  };
  // The group, not Git alone: a helper Git started may outlive it.
  const stop = () => {
    if (killed) return;
    killed = true;
    if (!send("SIGTERM")) return;
    setTimeout(() => {
      if (send(0) && send("SIGKILL")) input.onKilled?.();
    }, STOP_GRACE_MS).unref?.();
  };
  const timer = setTimeout(stop, input.timeoutMs);
  timer.unref?.();
  signal.addEventListener("abort", stop, { once: true });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let printed = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    printed += chunk.byteLength;
    if (printed > OUTPUT_MAX_BYTES) stop();
    else stdout.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64) stderr.push(chunk);
  });
  try {
    const [code, ended] = await new Promise<
      [number | null, NodeJS.Signals | null]
    >((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exit, by) => resolve([exit, by]));
    });
    signal.throwIfAborted();
    const output = Buffer.concat(stdout).toString("utf8");
    if (code !== 0)
      throw Object.assign(
        new Error(`Command failed: git ${input.args.join(" ")}`),
        {
          code,
          killed,
          signal: ended,
          stdout: output,
          stderr: Buffer.concat(stderr).toString("utf8"),
        },
      );
    return output;
  } catch (error) {
    throw isMissingProgram(error) ? missingGit() : error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

export async function nativeGitBytes(
  cwd: string,
  args: readonly string[],
  input?: Uint8Array,
  options?: NativeGitOptions,
): Promise<Uint8Array> {
  const command = execute("git", ["-C", cwd, ...args], {
    env: await nativeGitEnvironment({ cwd, ...options }),
    timeout: options?.timeoutMs ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "buffer",
  });
  if (input) command.child.stdin?.end(input);
  return new Uint8Array((await command).stdout);
}

/** What Git said went wrong, without anything that could carry a credential. */
export function gitErrorText(error: unknown): string {
  const stderr =
    error && typeof error === "object" && "stderr" in error
      ? String(error.stderr)
      : "";
  const text = (stderr || (error instanceof Error ? error.message : ""))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/authorization/i.test(line))
    .slice(-2)
    .join(" ");
  return text || "Git gave no reason";
}

function stopChild(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null)
    child.kill("SIGKILL");
}

/**
 * Stop `child` when `signal` aborts; returns what forgets the signal. A
 * signal already aborted stops it at once.
 */
function stopOnAbort(
  child: ChildProcess,
  signal: AbortSignal | undefined,
): () => void {
  if (!signal) return () => {};
  const stop = () => stopChild(child);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return () => signal.removeEventListener("abort", stop);
}

/**
 * Run `child` below this process's priority, so work it can wait for (a
 * cache filling from the store) never starves what cannot (requests, lease
 * renewals). Where the system refuses, it runs as it is. On Linux this
 * renices one thread, the process's first: it works for Git because the
 * threads it starts later (`index-pack` resolves deltas on them once the
 * pack has arrived) take their priority from that one.
 */
function yieldPriority(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    os.setPriority(child.pid, 10);
  } catch {
    // Not permitted here: it keeps this process's priority.
  }
}

/**
 * Run Git with a stream on each side, so neither what it reads nor what it
 * writes is ever held whole in this process: a list of a history's objects,
 * or a pack. Resolves once Git exits cleanly; `onOutput` sees every chunk
 * of what it prints as it arrives.
 */
export async function nativeGitStream(opts: {
  cwd: string;
  args: readonly string[];
  /** Written to Git's standard input, then closed. */
  input?: string | AsyncIterable<Uint8Array>;
  /** Called with each chunk of standard output, in order. */
  onOutput?: (chunk: Uint8Array) => void | Promise<void>;
  auth?: NativeGitAuth;
  timeoutMs?: number;
  managed?: boolean;
  /** Stops Git when it aborts: the command fails with the signal's reason. */
  signal?: AbortSignal;
  /** Run below this process's priority: work nothing urgent waits for. */
  background?: boolean;
}): Promise<void> {
  opts.signal?.throwIfAborted();
  const child = spawn("git", ["-C", opts.cwd, ...opts.args], {
    env: await nativeGitEnvironment({
      cwd: opts.cwd,
      auth: opts.auth,
      managed: opts.managed,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (opts.background) yieldPriority(child);
  const forget = stopOnAbort(child, opts.signal);
  const timer = setTimeout(
    () => stopChild(child),
    opts.timeoutMs ?? TRANSFER_TIMEOUT_MS,
  );
  timer.unref?.();
  const stderr: Buffer[] = [];
  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes > 64 * 1024) return;
    stderr.push(chunk);
    stderrBytes += chunk.byteLength;
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) =>
      reject(isMissingProgram(error) ? missingGit() : error),
    );
    child.once("close", (code) => resolve(code));
  });
  child.stdin.on("error", () => {});
  const written = (async () => {
    try {
      if (typeof opts.input === "string") child.stdin.write(opts.input);
      else if (opts.input)
        for await (const chunk of opts.input) {
          // Git stopped reading (it failed, or was stopped): nothing more
          // is written, and no wait for room it will never make.
          if (child.stdin.destroyed) break;
          if (!child.stdin.write(chunk)) await room(child.stdin);
        }
    } finally {
      child.stdin.end();
    }
  })();
  // Its failure (the input's, such as a part that could not be read) is
  // heard below, once Git's output has ended.
  written.catch(() => {});
  try {
    for await (const chunk of child.stdout)
      if (chunk instanceof Uint8Array) await opts.onOutput?.(chunk);
    await written;
    const code = await exited;
    opts.signal?.throwIfAborted();
    if (code !== 0)
      throw Object.assign(
        new Error(
          `git ${opts.args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? ""} failed`,
        ),
        { code, stderr: Buffer.concat(stderr).toString("utf8") },
      );
  } finally {
    forget();
    clearTimeout(timer);
    stopChild(child);
    // Whatever stopped this early, neither side is left unobserved.
    await Promise.allSettled([written, exited]);
  }
}

/** Until `stream` takes more, or is closed. */
function room(stream: Writable): Promise<void> {
  if (stream.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off("drain", done);
      stream.off("close", done);
      resolve();
    };
    stream.once("drain", done);
    stream.once("close", done);
  });
}

/**
 * Everything Git prints as records ended by NUL (`-z`), however many there
 * are: a listing of a large tree is read as it comes and never held as one
 * buffer with a cap on its size.
 */
export async function nativeGitRecords(
  cwd: string,
  args: readonly string[],
): Promise<string[]> {
  const records: string[] = [];
  for await (const record of nativeGitLines({
    cwd,
    args,
    separator: "\0",
    timeoutMs: CHECKOUT_TIMEOUT_MS,
  }))
    records.push(record);
  return records;
}

/** The lines Git prints, one at a time, however many there are. */
export async function* nativeGitLines(opts: {
  cwd: string;
  args: readonly string[];
  input?: string;
  timeoutMs?: number;
  managed?: boolean;
  /** What ends a record; a line break when left out. */
  separator?: string;
  /** Stops Git when it aborts: the walk fails with the signal's reason. */
  signal?: AbortSignal;
}): AsyncGenerator<string> {
  opts.signal?.throwIfAborted();
  const child = spawn("git", ["-C", opts.cwd, ...opts.args], {
    env: await nativeGitEnvironment({ cwd: opts.cwd, managed: opts.managed }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const forget = stopOnAbort(child, opts.signal);
  const timer = setTimeout(
    () => stopChild(child),
    opts.timeoutMs ?? TRANSFER_TIMEOUT_MS,
  );
  timer.unref?.();
  const stderr: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64) stderr.push(chunk);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) =>
      reject(isMissingProgram(error) ? missingGit() : error),
    );
    child.once("close", (code) => resolve(code));
  });
  // A caller that stops reading early leaves nothing to reject later.
  exited.catch(() => {});
  child.stdin.on("error", () => {});
  child.stdin.end(opts.input ?? "");
  let finished = false;
  try {
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      if (!(chunk instanceof Uint8Array)) continue;
      const lines = (rest + decoder.decode(chunk, { stream: true })).split(
        opts.separator ?? "\n",
      );
      rest = lines.pop() ?? "";
      for (const line of lines) yield line;
    }
    if (rest) yield rest;
    const code = await exited;
    opts.signal?.throwIfAborted();
    if (code !== 0)
      throw Object.assign(new Error("git failed"), {
        code,
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    finished = true;
  } finally {
    forget();
    clearTimeout(timer);
    if (!finished) stopChild(child);
  }
}

/** Where a repository keeps its objects: a bare one, a checkout, a worktree. */
export async function objectsDirectory(repoPath: string): Promise<string> {
  return path.resolve(
    repoPath,
    (await nativeGit(repoPath, ["rev-parse", "--git-path", "objects"])).trim(),
  );
}

/**
 * Let the repository at `repoPath` read every object kept in `objects`
 * (another repository's object folder on this machine) without copying
 * them: Git's own alternates. Borrowed objects come without the lender's
 * record of where its history ends (ADR 0371), and Git reads that record
 * only from the repository it runs in, so the borrower is told: where the
 * histories of `commits` end, or, with none named, everywhere the lender's
 * does. Safe to repeat, and repeated whenever the repository takes
 * something new from its lender.
 */
export async function borrowObjects(opts: {
  repoPath: string;
  objects: string;
  /** What the repository is about to read from its lender. */
  commits?: readonly string[];
  /**
   * Commits of the lender whose own histories are whole: nothing they
   * reach is where a history ends, so the walk that looks for such
   * commits stops at them. Asked only when a walk is needed.
   */
  whole?: () => Promise<readonly string[]>;
}): Promise<void> {
  if (/[\n"]/.test(opts.objects))
    throw new Error("That folder's path cannot be borrowed from");
  const own = await objectsDirectory(opts.repoPath);
  if (path.resolve(own) === path.resolve(opts.objects)) return;
  const file = path.join(own, "info", "alternates");
  const current = await fs.readFile(file, "utf8").catch(() => "");
  const lines = current.split("\n").filter(Boolean);
  if (!lines.includes(opts.objects)) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${[...lines, opts.objects].join("\n")}\n`);
  }
  await learnBoundary({
    objects: own,
    lender: opts.objects,
    ...(opts.commits ? { commits: opts.commits } : {}),
    ...(opts.whole ? { whole: opts.whole } : {}),
  });
}

/**
 * Tell the repository whose objects are in `objects` where history ends in
 * the one it borrows from (`lender`, an object folder too): for the
 * histories of `commits`, which the lender walks, or for all of it.
 */
async function learnBoundary(input: {
  objects: string;
  lender: string;
  commits?: readonly string[];
  whole?: () => Promise<readonly string[]>;
}): Promise<void> {
  const known = await readBoundary(boundaryFileBeside(input.lender));
  if (known.size === 0) return;
  const file = boundaryFileBeside(input.objects);
  if (!input.commits) {
    await addBoundary({ file, commits: known });
    return;
  }
  const ends = new Set<string>();
  // A commit that is itself where history ends needs no walk.
  const walked = input.commits.filter((commit) => {
    if (known.has(commit)) ends.add(commit);
    return !known.has(commit);
  });
  if (walked.length > 0) {
    // The walk costs the commits between what is read and where its
    // history ends, or where a history known to be whole begins: a chat
    // standing in a history of many thousand commits costs its own.
    const whole = (await input.whole?.()) ?? [];
    for (const id of [...walked, ...whole])
      if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(id))
        throw new Error(`'${id}' is not a commit to read a history from`);
    for await (const line of nativeGitLines({
      cwd: path.dirname(input.lender),
      args: [
        "rev-list",
        // A whole history this lender has not gathered is not one the
        // walk can enter.
        "--ignore-missing",
        ...walked,
        ...(whole.length > 0 ? ["--not", ...whole] : []),
      ],
    }))
      if (known.has(line.trim())) ends.add(line.trim());
  }
  await addBoundary({ file, commits: ends });
}

/**
 * Make sure the repository at `repoPath` knows where the histories of
 * `commits` end, from every repository it borrows from. For a commit it
 * can read only because a lender holds it, and is about to keep a ref to.
 */
export async function learnBorrowedBoundary(opts: {
  repoPath: string;
  commits: readonly string[];
}): Promise<void> {
  const own = await objectsDirectory(opts.repoPath);
  for (const lender of await borrowedObjects(opts.repoPath))
    await learnBoundary({
      objects: own,
      lender,
      commits: opts.commits,
    }).catch(() => {});
}

/**
 * The parents of each of `commits` that the repository at `repoPath` holds
 * with their history (ADR 0371): every parent the commit's own text names
 * is there, and each one's history, walked to where this repository's
 * history ends or to `bases`, is whole. Asked of the commit itself, not of
 * whether this repository's `shallow` file lists it: a copy may have been
 * told that a commit is a snapshot (by what it borrows) while it holds the
 * commit's parents itself. A commit with no parents, or one that falls
 * short, is not in the answer.
 */
export async function heldParents(opts: {
  repoPath: string;
  commits: readonly string[];
  bases?: readonly string[];
}): Promise<Map<string, string[]>> {
  const held = new Map<string, string[]>();
  const id = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
  const bases = (opts.bases ?? []).filter((base) => id.test(base));
  for (const commit of opts.commits) {
    if (!id.test(commit)) continue;
    const text = await nativeGit(opts.repoPath, [
      "cat-file",
      "commit",
      commit,
    ]).catch(() => null);
    if (text === null) continue;
    const header = text.slice(0, Math.max(0, text.indexOf("\n\n")));
    const parents = header
      .split("\n")
      .filter((line) => line.startsWith("parent "))
      .map((line) => line.slice(7).trim())
      .filter((parent) => id.test(parent));
    if (parents.length === 0) continue;
    const whole = await nativeGit(opts.repoPath, [
      "rev-list",
      "--objects",
      "--quiet",
      ...parents,
      ...(bases.length > 0 ? ["--not", ...bases] : []),
    ]).then(
      () => true,
      () => false,
    );
    if (whole) held.set(commit, parents);
  }
  return held;
}

/**
 * Stop ending the history of the repository at `repoPath` at `commits`: it
 * holds their parents with their history (see {@link heldParents}).
 */
export async function forgetBoundary(opts: {
  repoPath: string;
  commits: readonly string[];
}): Promise<void> {
  await removeBoundary({
    file: boundaryFileBeside(await objectsDirectory(opts.repoPath)),
    commits: opts.commits,
  });
}

/** The object folders a repository borrows from, as its alternates name them. */
export async function borrowedObjects(repoPath: string): Promise<string[]> {
  const own = await objectsDirectory(repoPath);
  const current = await fs
    .readFile(path.join(own, "info", "alternates"), "utf8")
    .catch(() => "");
  return current
    .split("\n")
    .filter(Boolean)
    .map((line) => path.resolve(own, line));
}

/** Create an empty repository Work manages; one already there is left alone. */
export async function initManagedRepository(opts: {
  path: string;
  bare?: boolean;
  /** The format of its object ids; `sha1` when left out. */
  objectFormat?: "sha1" | "sha256";
}): Promise<void> {
  await fs.mkdir(opts.path, { recursive: true });
  await nativeGit(
    opts.path,
    [
      "init",
      "--quiet",
      "--initial-branch=main",
      `--object-format=${opts.objectFormat ?? "sha1"}`,
      ...(opts.bare ? ["--bare"] : []),
    ],
    undefined,
    { managed: true },
  );
  await markManagedRepository(opts.path);
  // Copies borrow from one another, so nothing may ever be pruned behind
  // a borrower's back: Work repacks nothing on its own.
  await nativeGit(opts.path, ["config", "gc.auto", "0"]);
}

export interface LocalFolder {
  path: string;
  commonDirectory: string | null;
  branch: string | null;
  defaultBranch: string | null;
  remoteUrl: string | null;
  remoteBranch: string | null;
}

/** A .git directory or worktree pointer belongs to this folder, not an ancestor. */
export async function hasLocalGit({
  path: root,
}: {
  path: string;
}): Promise<boolean> {
  return fs.lstat(path.join(root, ".git")).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return false;
      throw error;
    },
  );
}

/**
 * The commit a ref names in the repository at `repoPath`, or null when it
 * has no such ref (or is a plain folder with no Git at all). Only that is
 * absence: Git says it by exiting 1 with nothing to print. Any other
 * failure is thrown, so a ref that could not be read is never taken for
 * one that does not exist.
 */
export async function refIfPresent(input: {
  repoPath: string;
  ref: string;
}): Promise<string | null> {
  if (!(await hasLocalGit({ path: input.repoPath }))) return null;
  return nativeGit(input.repoPath, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    input.ref,
  ]).then(
    (output) => output.trim() || null,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === 1)
        return null;
      throw error;
    },
  );
}

/** Resolve subfolders, symlink aliases and linked worktrees without modifying the checkout. */
export async function discoverLocalFolder(input: {
  path: string;
}): Promise<LocalFolder> {
  const requested = await fs.realpath(input.path);
  if (!(await fs.stat(requested)).isDirectory())
    throw new Error("Choose a folder to open as a project");
  // Check ancestors too: a subfolder of a damaged checkout must not be
  // accepted as a new plain folder, nor later initialized as a nested repo.
  let ancestor = requested;
  while (!(await hasLocalGit({ path: ancestor }))) {
    if (
      await fs.stat(path.join(ancestor, "HEAD")).then(
        () => true,
        () => false,
      )
    ) {
      if (
        (
          await nativeGit(
            ancestor,
            ["rev-parse", "--is-bare-repository"],
            undefined,
            { discover: true },
          ).catch(() => "")
        ).trim() === "true"
      )
        throw new Error("Choose a working folder, not a bare Git repository");
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor)
      return {
        path: requested,
        commonDirectory: null,
        branch: null,
        defaultBranch: null,
        remoteUrl: null,
        remoteBranch: null,
      };
    ancestor = parent;
  }
  const root = await fs.realpath(
    (
      await nativeGit(requested, ["rev-parse", "--show-toplevel"], undefined, {
        discover: true,
      })
    ).trim(),
  );
  const common = (
    await nativeGit(root, ["rev-parse", "--git-common-dir"])
  ).trim();
  const branch =
    (await nativeGit(root, ["branch", "--show-current"])).trim() || null;
  const remoteName = branch
    ? (
        await nativeGit(root, [
          "config",
          "--get",
          `branch.${branch}.remote`,
        ]).catch(() => "")
      ).trim() || "origin"
    : "origin";
  const remoteUrl =
    remoteName === "."
      ? null
      : (
          await nativeGit(root, ["remote", "get-url", remoteName]).catch(
            () => "",
          )
        ).trim() || null;
  const remoteBranch = branch
    ? (
        await nativeGit(root, [
          "config",
          "--get",
          `branch.${branch}.merge`,
        ]).catch(() => "")
      )
        .trim()
        .replace(/^refs\/heads\//, "") || null
    : null;
  const defaultBranch =
    (
      await nativeGit(root, [
        "symbolic-ref",
        "--short",
        `refs/remotes/${remoteName}/HEAD`,
      ]).catch(() => "")
    )
      .trim()
      .replace(`${remoteName}/`, "") || null;
  return {
    path: root,
    commonDirectory: await fs.realpath(path.resolve(root, common)),
    branch,
    defaultBranch,
    remoteUrl,
    remoteBranch,
  };
}
