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

/** How long a writer waits for another to finish with the file. */
const LOCK_WAIT_MS = 30_000;

/** One writer per boundary file at a time, in this process. */
const writers = new Map<string, Promise<unknown>>();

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
  const previous = writers.get(input.file) ?? Promise.resolve();
  const next = previous.then(
    () => write(input.file, wanted),
    () => write(input.file, wanted),
  );
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  writers.set(input.file, settled);
  try {
    return await next;
  } finally {
    if (writers.get(input.file) === settled) writers.delete(input.file);
  }
}

async function write(file: string, wanted: readonly string[]) {
  const lock = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const handle = await takeLock(lock);
  try {
    const present = await readBoundary(file);
    const missing = wanted.filter((commit) => !present.has(commit));
    if (missing.length === 0) {
      await handle.close();
      await fs.rm(lock, { force: true });
      return false;
    }
    await handle.writeFile(`${[...present, ...missing].sort().join("\n")}\n`);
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

/** Create the lock file, waiting while Git or another process holds it. */
async function takeLock(lock: string) {
  const started = Date.now();
  for (let wait = 5; ; wait = Math.min(wait * 2, 200)) {
    try {
      return await fs.open(lock, "wx");
    } catch (error) {
      const held =
        error instanceof Error && "code" in error && error.code === "EEXIST";
      if (!held) throw error;
      if (Date.now() - started > LOCK_WAIT_MS)
        throw new Error(
          `Could not record where a repository's history ends: ${lock} has been held for ${Math.round(LOCK_WAIT_MS / 1000)} seconds. Remove it if no Git command is running there.`,
        );
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}
