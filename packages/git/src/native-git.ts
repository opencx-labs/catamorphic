import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export interface NativeGitAuth {
  url: string;
  username: string;
  password: string;
}

/** The oldest Git every command Work runs is known to work with. */
const MINIMUM_GIT = [2, 30] as const;

/** How long a command that moves a whole history may run. */
export const TRANSFER_TIMEOUT_MS = 2 * 60 * 60_000;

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

function gitEnvironment(auth?: NativeGitAuth): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    ...(auth
      ? {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${auth.url}.extraHeader`,
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`,
        }
      : {}),
  };
}

/** Native Git runs outside the host event loop and never refreshes the index on reads. */
export async function nativeGit(
  cwd: string,
  args: readonly string[],
  auth?: NativeGitAuth,
  options?: { timeoutMs?: number },
): Promise<string> {
  // Large repository transfers need a different budget from local reads.
  const networkOperation = ["fetch", "push", "clone", "ls-remote"].includes(
    args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? "",
  );
  return (
    await execute("git", ["-C", cwd, ...args], {
      env: gitEnvironment(auth),
      timeout: options?.timeoutMs ?? (networkOperation ? 15 * 60_000 : 60_000),
      maxBuffer: 32 * 1024 * 1024,
    }).catch((error: unknown) => {
      throw isMissingProgram(error) ? missingGit() : error;
    })
  ).stdout;
}

export async function nativeGitBytes(
  cwd: string,
  args: readonly string[],
  input?: Uint8Array,
): Promise<Uint8Array> {
  const command = execute("git", ["-C", cwd, ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    timeout: 60_000,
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
}): Promise<void> {
  const child = spawn("git", ["-C", opts.cwd, ...opts.args], {
    env: gitEnvironment(opts.auth),
    stdio: ["pipe", "pipe", "pipe"],
  });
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
          if (!child.stdin.write(chunk))
            await new Promise<void>((resolve) =>
              child.stdin.once("drain", () => resolve()),
            );
        }
    } finally {
      child.stdin.end();
    }
  })();
  try {
    for await (const chunk of child.stdout)
      if (chunk instanceof Uint8Array) await opts.onOutput?.(chunk);
    await written;
    const code = await exited;
    if (code !== 0)
      throw Object.assign(
        new Error(
          `git ${opts.args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? ""} failed`,
        ),
        { code, stderr: Buffer.concat(stderr).toString("utf8") },
      );
  } finally {
    clearTimeout(timer);
    stopChild(child);
    // Whatever stopped this early, neither side is left unobserved.
    await Promise.allSettled([written, exited]);
  }
}

/** The lines Git prints, one at a time, however many there are. */
export async function* nativeGitLines(opts: {
  cwd: string;
  args: readonly string[];
  input?: string;
  timeoutMs?: number;
}): AsyncGenerator<string> {
  const child = spawn("git", ["-C", opts.cwd, ...opts.args], {
    env: gitEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
  });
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
        "\n",
      );
      rest = lines.pop() ?? "";
      for (const line of lines) yield line;
    }
    if (rest) yield rest;
    const code = await exited;
    if (code !== 0)
      throw Object.assign(new Error("git failed"), {
        code,
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    finished = true;
  } finally {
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
 * them: Git's own alternates. Safe to repeat.
 */
export async function borrowObjects(opts: {
  repoPath: string;
  objects: string;
}): Promise<void> {
  if (/[\n"]/.test(opts.objects))
    throw new Error("That folder's path cannot be borrowed from");
  const own = await objectsDirectory(opts.repoPath);
  if (path.resolve(own) === path.resolve(opts.objects)) return;
  const file = path.join(own, "info", "alternates");
  const current = await fs.readFile(file, "utf8").catch(() => "");
  const lines = current.split("\n").filter(Boolean);
  if (lines.includes(opts.objects)) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${[...lines, opts.objects].join("\n")}\n`);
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
}): Promise<void> {
  await fs.mkdir(opts.path, { recursive: true });
  await nativeGit(opts.path, [
    "init",
    "--quiet",
    "--initial-branch=main",
    "--object-format=sha1",
    ...(opts.bare ? ["--bare"] : []),
  ]);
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
          await nativeGit(ancestor, [
            "rev-parse",
            "--is-bare-repository",
          ]).catch(() => "")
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
    (await nativeGit(requested, ["rev-parse", "--show-toplevel"])).trim(),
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
