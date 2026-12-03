import fs from "node:fs/promises";
import path from "node:path";

/*
 * Where recorded history ends (ADR 0371). A commit Work read from a code
 * host is recorded as a snapshot: its tree and files, and not the commits
 * before it. The commits recorded that way are a repository's boundary,
 * kept where Git itself keeps it, in the repository's `shallow` file, so
 * every Git command ends a history there instead of failing on a parent
 * that was never copied.
 *
 * Git reads that file from the repository it runs in and from nowhere
 * else: objects borrowed through alternates come without it. So a
 * repository that borrows another's objects is told where the history of
 * what it borrows ends, every time it borrows (`borrowObjects`).
 */

const OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/**
 * Where a bare origin records the commits its `main` stood on while it
 * followed a code host, one ref per commit: looked up by id, never listed,
 * and a ref so that Git keeps what it names.
 */
export const FOLLOWED_REF_PREFIX = "refs/work/followed/";

/** The few commits `main` left whose own history the origin holds. */
export const HISTORY_REF_PREFIX = "refs/work/history/";

/**
 * How old a lock must be before it is taken for one a stopped process left.
 * A lock is held for the length of a rename, or by a Git command of this
 * process, which waits its turn here and never meets it; one this old has
 * no holder.
 */
const ABANDONED_LOCK_MS = 60_000;

/** One piece of work per boundary file at a time, in this process. */
const turns = new Map<string, Promise<unknown>>();

/**
 * Run `work` while nothing else in this process writes the boundary `file`
 * lists: a write of Work's own, or a Git command that rewrites it (a fetch
 * that ends history at what it fetched holds Git's lock on the file for as
 * long as it runs). The two then never meet at the lock, so a lock found
 * held was left by a process that stopped.
 */
export async function withBoundaryFile<T>(
  file: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(file);
  const previous = turns.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  turns.set(key, settled);
  try {
    return await next;
  } finally {
    if (turns.get(key) === settled) turns.delete(key);
  }
}

/** Boundaries read from disk, kept while their file is unchanged. */
const read = new Map<
  string,
  { mtimeMs: number; size: number; commits: ReadonlySet<string> }
>();

/**
 * The boundary file of the repository whose objects are kept in `objects`:
 * beside them, for a bare repository and for a checkout's `.git` alike.
 */
export function boundaryFileBeside(objects: string): string {
  return path.join(path.dirname(objects), "shallow");
}

/** The commits `file` lists; none when there is no file. */
export async function readBoundary(file: string): Promise<ReadonlySet<string>> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat) {
    read.delete(file);
    return new Set();
  }
  const held = read.get(file);
  if (held && held.mtimeMs === stat.mtimeMs && held.size === stat.size)
    return held.commits;
  const commits = new Set(
    (await fs.readFile(file, "utf8").catch(() => ""))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => OBJECT_ID.test(line)),
  );
  read.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, commits });
  return commits;
}

/**
 * Add `commits` to the boundary `file` lists. The file is replaced whole
 * through Git's own lock (`shallow.lock`), so a Git command reading it
 * sees the old list or the new one, and one updating it at the same moment
 * waits or is waited for. The list is kept sorted, as Git keeps it. Returns
 * whether anything was added.
 */
export async function addBoundary(input: {
  file: string;
  commits: Iterable<string>;
}): Promise<boolean> {
  const wanted = [...new Set(input.commits)];
  for (const commit of wanted)
    if (!OBJECT_ID.test(commit))
      throw new Error(`'${commit}' is not a commit to end a history at`);
  if (wanted.length === 0) return false;
  const present = await readBoundary(input.file);
  if (wanted.every((commit) => present.has(commit))) return false;
  return withBoundaryFile(input.file, () => write(input.file, wanted));
}

/**
 * Take `commits` off the boundary `file` lists: commits whose parents the
 * repository now holds with everything they reach (ADR 0371). Only ever
 * called once those are stored, so a reader that sees the shorter list
 * finds every parent it walks to. Replaced whole through Git's lock, as
 * {@link addBoundary} does. Returns whether anything was taken off.
 */
export async function removeBoundary(input: {
  file: string;
  commits: Iterable<string>;
}): Promise<boolean> {
  const unwanted = new Set(input.commits);
  if (unwanted.size === 0) return false;
  const present = await readBoundary(input.file);
  if (![...unwanted].some((commit) => present.has(commit))) return false;
  return withBoundaryFile(input.file, () =>
    rewrite(input.file, (commits) =>
      commits.filter((commit) => !unwanted.has(commit)),
    ),
  );
}

async function write(file: string, wanted: readonly string[]) {
  return rewrite(file, (present) => {
    const missing = wanted.filter((commit) => !present.includes(commit));
    return missing.length === 0 ? present : [...present, ...missing];
  });
}

/**
 * Replace the boundary `file` with what `change` makes of the commits it
 * lists, under Git's lock. Nothing is written when nothing changed; a list
 * that ends up empty removes the file, as Git does.
 */
async function rewrite(
  file: string,
  change: (present: string[]) => string[],
): Promise<boolean> {
  const lock = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const handle = await takeLock(lock);
  try {
    const present = [...(await readBoundary(file))];
    const next = change(present);
    if (
      next.length === present.length &&
      next.every((commit) => present.includes(commit))
    ) {
      await handle.close();
      await fs.rm(lock, { force: true });
      return false;
    }
    if (next.length === 0) {
      // As Git leaves it: no file, no boundary.
      await handle.close();
      await fs.rm(file, { force: true });
      await fs.rm(lock, { force: true });
      read.delete(file);
      return true;
    }
    await handle.writeFile(`${[...next].sort().join("\n")}\n`);
    await handle.close();
    await fs.rename(lock, file);
    read.delete(file);
    return true;
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(lock, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Create the lock file. One that a stopped process left (it is older than
 * any holder keeps it) is taken over, and said so; a younger one belongs to
 * another process at work in this repository, and the caller is told to
 * try again instead of being kept waiting.
 */
async function takeLock(lock: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fs.open(lock, "wx");
    } catch (error) {
      const held =
        error instanceof Error && "code" in error && error.code === "EEXIST";
      if (!held) throw error;
    }
    const stat = await fs.stat(lock).catch(() => null);
    // Released between the two looks: it is free now.
    if (!stat) continue;
    const age = Date.now() - stat.mtimeMs;
    if (age < ABANDONED_LOCK_MS)
      throw new Error(
        `Another process is recording where this repository's history ends (${lock}). Try again.`,
      );
    console.warn(
      `[catamorphic] Taking over ${lock}: a process that stopped ${Math.round(age / 1000)} seconds ago left it`,
    );
    await fs.rm(lock, { force: true });
  }
  throw new Error(
    `Could not record where a repository's history ends: ${lock} is taken each time it is freed. Try again.`,
  );
}
