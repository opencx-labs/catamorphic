import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import {
  type GitObjectType,
  parseCommit,
  unwrapObject,
} from "./git-object-codec.js";
import {
  closeObjectReaders,
  type ObjectAnswer,
  objectContent,
  objectHeader,
  retireObjectReaders,
  writeWrappedObject,
} from "./git-objects.js";
import {
  addBoundary,
  readBoundary,
  removeBoundary,
} from "./history-boundary.js";
import {
  borrowObjects,
  gitErrorText,
  initManagedRepository,
  nativeGit,
  nativeGitLines,
  nativeGitStream,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import type { ObjectStore } from "./object-store.js";
import { mapLimit, parseTree } from "./origin-objects.js";
import { inTurn, Slots } from "./serial-locks.js";

/** Bytes of a pack one stored part holds. */
export const PACK_PART_BYTES = 8 * 1024 * 1024;

/**
 * Parts of one pack written, or read while it is installed, at once: enough
 * to keep Git busy, few enough that an install holds only this many parts
 * and as many of the database's connections (ADR 0383).
 */
const PART_CONCURRENCY = 4;

/**
 * Replica memory (a): the packs this process reads from stores at once,
 * and the parts it reads at once, across every project's cache (ADR
 * 0383). After a deploy, or another replica's compaction, many caches fill
 * together; they share these, and the database connections and cores the
 * server's requests and lease renewals need stay free.
 */
const packReads = new Slots(2);
const partReads = new Slots(PART_CONCURRENCY);

/**
 * Threads Git indexes an installed pack with: a cache filling shares the
 * machine with requests and lease renewals (ADR 0383).
 */
const INDEX_THREADS = Math.max(
  1,
  Math.min(4, Math.floor(availableParallelism() / 2)),
);

/** Single objects read from the store at once. */
const OBJECT_CONCURRENCY = 16;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * A stored pack's id: when its upload began (milliseconds, base 36), then
 * a random part. The time tells an upload still under way from one that a
 * stopped process left behind.
 */
const PACK_ID =
  /^([0-9a-z]{7,11})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * How long parts with no description, or scratch on disk, are left alone:
 * longer than any upload or download may run, so what is removed belongs
 * to nothing that is still working.
 */
const ABANDONED_AFTER_MS = 2 * TRANSFER_TIMEOUT_MS;

/** Cache folders this process has already cleared of leftovers. */
const swept = new Set<string>();
/** Origins whose abandoned parts this process has already removed. */
const sweptStores = new WeakMap<ObjectStore, Set<string>>();
const OBJECT_ID = /^[0-9a-f]{40}$/;

/**
 * What a stored pack is: how many parts hold it, its size, and the commits
 * whose histories it was built on top of. A pack holds what its tip reaches
 * and those commits do not, so it is whole once they are.
 */
export interface PackManifest {
  version: 1;
  parts: number;
  bytes: number;
  bases: string[];
  /** The commit the pack was built for. */
  tip?: string;
  /**
   * The commits in the pack where recorded history ends (ADR 0371): a
   * replica that installs the pack learns them from here, with no listing
   * of the origin's marks.
   */
  shallow?: string[];
  /**
   * Written by a compaction (ADR 0376): everything the origin's roots
   * reached then, and no write in flight, so the next compaction may
   * retire it whatever its age.
   */
  compacted?: true;
  /** For a compaction's pack: a digest of the roots it kept, sorted. */
  rootsDigest?: string;
  /** For a compaction's pack: when that compaction began. */
  startedAt?: number;
}

export function parseManifest(data: Uint8Array): PackManifest {
  const value: unknown = JSON.parse(new TextDecoder().decode(data));
  if (!value || typeof value !== "object")
    throw new Error("A stored pack's description is not readable");
  const parts = "parts" in value ? value.parts : undefined;
  const bytes = "bytes" in value ? value.bytes : undefined;
  const bases = "bases" in value ? value.bases : undefined;
  const tip = "tip" in value ? value.tip : undefined;
  const shallow = "shallow" in value ? value.shallow : undefined;
  const compacted = "compacted" in value && value.compacted === true;
  const rootsDigest = "rootsDigest" in value ? value.rootsDigest : undefined;
  const startedAt = "startedAt" in value ? value.startedAt : undefined;
  if (
    typeof parts !== "number" ||
    !Number.isSafeInteger(parts) ||
    parts < 1 ||
    typeof bytes !== "number" ||
    !Array.isArray(bases)
  )
    throw new Error("A stored pack's description is not readable");
  return {
    version: 1,
    parts,
    bytes,
    bases: bases.filter(
      (base): base is string =>
        typeof base === "string" && OBJECT_ID.test(base),
    ),
    ...(typeof tip === "string" && OBJECT_ID.test(tip) ? { tip } : {}),
    ...(Array.isArray(shallow)
      ? {
          shallow: shallow.filter(
            (commit): commit is string =>
              typeof commit === "string" && OBJECT_ID.test(commit),
          ),
        }
      : {}),
    ...(compacted ? { compacted: true } : {}),
    ...(typeof rootsDigest === "string" ? { rootsDigest } : {}),
    ...(typeof startedAt === "number" && Number.isFinite(startedAt)
      ? { startedAt }
      : {}),
  };
}

/**
 * The record that a compaction took a pack off the list (ADR 0376): when,
 * and the description the pack was listed with, so its parts can still be
 * read until they go.
 */
export function retiredRecord(input: {
  at: number;
  manifest: PackManifest;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ at: input.at, manifest: input.manifest }),
  );
}

/** A retired pack's record: when it was taken off, and its description. */
export function parseRetired(data: Uint8Array): {
  at: number;
  manifest?: PackManifest;
} {
  const text = new TextDecoder().decode(data).trim();
  if (/^\d+$/.test(text)) return { at: Number(text) };
  const value: unknown = JSON.parse(text);
  const at =
    value && typeof value === "object" && "at" in value ? value.at : undefined;
  const manifest =
    value && typeof value === "object" && "manifest" in value
      ? value.manifest
      : undefined;
  return {
    at: typeof at === "number" ? at : Number.NaN,
    ...(manifest && typeof manifest === "object"
      ? {
          manifest: parseManifest(
            new TextEncoder().encode(JSON.stringify(manifest)),
          ),
        }
      : {}),
  };
}

/** When a stored pack's upload began, read off its id; null for none. */
export function packStartedAt(id: string): number | null {
  const began = Number.parseInt(PACK_ID.exec(id)?.[1] ?? "", 36);
  return Number.isFinite(began) ? began : null;
}

/** A new stored pack's id: its upload's start, then a random part. */
export function newPackId(now = Date.now()): string {
  return `${now.toString(36)}-${randomUUID()}`;
}

/** The files Git keeps for one pack. */
const PACK_FILES = ["pack", "idx", "rev", "keep", "bitmap", "mtimes"];

/** What a cache generation's `work-epoch` holds when nothing compacted it. */
const NEVER_COMPACTED = "none";

/** What an object names: the objects a reader must also hold to use it. */
function referencedObjects(object: {
  type: GitObjectType;
  data: Uint8Array;
}): string[] {
  if (object.type === "commit") {
    const commit = parseCommit(object.data);
    return [commit.tree, ...commit.parents].filter((oid) =>
      OBJECT_ID.test(oid),
    );
  }
  if (object.type === "tree")
    return parseTree(object.data)
      .filter((entry) => entry.mode !== "160000")
      .map((entry) => entry.oid);
  if (object.type === "tag") {
    const target = /^object ([0-9a-f]{40})$/m.exec(
      new TextDecoder().decode(object.data),
    )?.[1];
    return target ? [target] : [];
  }
  return [];
}

/** Null for a file that is not there; any other failure is thrown. */
function missingFile(error: unknown): null {
  if (error instanceof Error && "code" in error && error.code === "ENOENT")
    return null;
  throw error;
}

/**
 * Of `commits`, those the repository at `directory` holds with every
 * parent: whole there, whatever a record says about where their history
 * ends (ADR 0383).
 */
export async function wholeHere(input: {
  directory: string;
  commits: readonly string[];
}): Promise<string[]> {
  const whole: string[] = [];
  for (const commit of input.commits) {
    const object = await objectContent({
      gitdir: input.directory,
      name: commit,
    });
    if (object?.type !== "commit") continue;
    const { parents } = parseCommit(object.data);
    if (parents.length === 0) continue;
    let all = true;
    for (const parent of parents)
      if (!(await objectHeader({ gitdir: input.directory, name: parent }))) {
        all = false;
        break;
      }
    if (all) whole.push(commit);
  }
  return whole;
}

/** One piece of work per cache folder at a time, in this process. */
const cacheLocks = new Map<string, Promise<unknown>>();

/**
 * Replica memory (a): the stored packs this process is reading into a
 * cache folder, by folder and pack. A pack is read once however many wait
 * for it, and it is read with no lock on the folder held (ADR 0383): what
 * is already here stays readable, and a short write (a pack a save placed,
 * one gathered from single objects) waits only for another short one.
 */
const installs = new Map<string, Promise<"installed" | "vanished">>();

/** `read` a pack into a cache folder, or wait for the read already under way. */
function once(input: {
  directory: string;
  id: string;
  read: () => Promise<"installed" | "vanished">;
}): Promise<"installed" | "vanished"> {
  const key = `${input.directory}\0${input.id}`;
  const under = installs.get(key);
  if (under) return under;
  const started = input.read();
  installs.set(key, started);
  void started
    .catch(() => "vanished")
    .then(() => {
      if (installs.get(key) === started) installs.delete(key);
    });
  return started;
}

/**
 * Run `work` alone in a cache folder. A caller whose `signal` aborts stops
 * waiting for its turn at once (ADR 0383).
 */
function withCacheLock<T>(
  directory: string,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return inTurn({
    locks: cacheLocks,
    key: directory,
    work,
    ...(signal ? { signal } : {}),
  });
}

/** `work`, or the reason `stop` gives once it aborts, whichever is first. */
function unlessStopped<T>(work: Promise<T>, stop?: AbortSignal): Promise<T> {
  if (!stop) return work;
  if (stop.aborted) {
    work.catch(() => {});
    return Promise.reject(stop.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      work.catch(() => {});
      reject(stop.reason);
    };
    stop.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        stop.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        stop.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/**
 * Wait until no work of this process is under way in a cache folder under
 * `folder`: no pack being read into one, nothing holding one's turn. For a
 * backend that has stopped its work there ({@link ObjectOriginCache}'s
 * `stop`) and must not return while any of it still writes.
 */
export async function cacheWorkSettled(folder: string): Promise<void> {
  const root = path.resolve(folder);
  const under = (directory: string) =>
    directory === root || directory.startsWith(`${root}${path.sep}`);
  for (;;) {
    const running = [
      ...[...installs].flatMap(([key, work]) =>
        under(key.slice(0, key.indexOf("\0"))) ? [work] : [],
      ),
      ...[...cacheLocks].flatMap(([key, work]) =>
        under(key.split("\0")[0] ?? "") ? [work] : [],
      ),
    ];
    if (running.length === 0) return;
    await Promise.allSettled(running);
  }
}

/**
 * This machine's copy of the packs an object-store origin keeps (ADR 0356):
 * a bare repository Git reads them from, and that copies on this machine
 * borrow from. It is a cache. Everything in it came from the store, and the
 * store refills it; what it holds is always whole, so an object found here
 * can be used with everything it reaches.
 *
 * The store keeps an origin's objects two ways: single objects under
 * `objects/<id>` (what drafts and small saves write), and packs under
 * `packs/<pack>.json` with their bytes in `pack-parts/<pack>/<number>`
 * (what a large history arrives as).
 *
 * Where the origin's recorded history ends (ADR 0371) is kept in the store
 * as one mark per commit, `shallow/<id>`, written before the commit's
 * objects. The cache writes those of the commits it installs into its own
 * `shallow` file before it places them, so Git here never finds a commit
 * whose parents are missing without knowing they were never copied, and a
 * repository that borrows from the cache learns the same from that file. A
 * commit listed there whose mark the store no longer has had its parents
 * stored since: gathering through it brings them, and the line goes.
 */
export class ObjectOriginCache {
  private readonly store: ObjectStore;
  /** Where single objects and pack parts are (ADR 0376). */
  readonly bytes: ObjectStore;
  private readonly basePath: string;
  private readonly locate: () => Promise<string>;
  private readonly signal: AbortSignal | undefined;
  private readonly stop: AbortSignal | undefined;
  /**
   * What ends this user's waits: its own signal (a request's, which a host
   * stops before it closes), else the cache's stop.
   */
  private readonly waits: AbortSignal | undefined;

  constructor(opts: {
    store: ObjectStore;
    /** Where Git's bytes are kept, when not in `store` (ADR 0376). */
    bytes?: ObjectStore;
    basePath: string;
    /** The folder on this machine that holds this origin's cache. */
    directory: () => Promise<string>;
    /**
     * Whoever uses this cache stops waiting for its turn when this aborts
     * (ADR 0383). Work under way (a pack being installed, which others
     * may be waiting for) runs on.
     */
    signal?: AbortSignal;
    /**
     * Stops the work under way here, a pack being read for others too:
     * the backend that made this cache is closing (ADR 0383). A pack read
     * part way is removed, never placed.
     */
    stop?: AbortSignal;
  }) {
    this.store = opts.store;
    this.bytes = opts.bytes ?? opts.store;
    this.basePath = opts.basePath;
    this.locate = opts.directory;
    this.signal = opts.signal;
    this.stop = opts.stop;
    this.waits = opts.signal ?? opts.stop;
  }

  /** Run `work` alone in a cache folder, waiting no longer than {@link waits}. */
  private locked<T>(directory: string, work: () => Promise<T>): Promise<T> {
    return withCacheLock(directory, work, this.waits);
  }

  /**
   * Wait for work others may wait for too (a pack being read), no longer
   * than {@link waits}: the work runs on.
   */
  private waitFor<T>(work: Promise<T>): Promise<T> {
    const signal = this.waits;
    if (!signal) return work;
    // Not waited for, its failure is nobody's to hear.
    work.catch(() => {});
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
  }

  /**
   * The record a compaction rewrites once it has removed what nothing
   * reaches (ADR 0376): a cache made before it may hold objects the store
   * no longer does.
   */
  epochKey(): string {
    return `${this.basePath}/epoch`;
  }

  /** The store's epoch now; {@link NEVER_COMPACTED} before any compaction. */
  private async storeEpoch(): Promise<string> {
    const entry = await this.store.get(this.epochKey());
    const epoch = entry ? new TextDecoder().decode(entry.data).trim() : "";
    return UUID.test(epoch.split(" ")[0] ?? "") ? epoch : NEVER_COMPACTED;
  }

  objectKey(sha: string): string {
    if (!OBJECT_ID.test(sha)) throw new Error(`Invalid object sha: ${sha}`);
    return `${this.basePath}/objects/${sha}`;
  }

  /** The mark that says `sha` was recorded without its parents. */
  boundaryKey(sha: string): string {
    if (!OBJECT_ID.test(sha)) throw new Error(`Invalid object sha: ${sha}`);
    return `${this.basePath}/shallow/${sha}`;
  }

  /** Record in this cache's repository that history ends at `commits`. */
  private async endHistoryAt(
    directory: string,
    commits: readonly string[],
  ): Promise<void> {
    // Never where this cache holds the commit whole already: a mark a save
    // wrote that could not tell (ADR 0383) cuts nothing here.
    const whole = new Set(await wholeHere({ directory, commits }));
    await addBoundary({
      file: path.join(directory, "shallow"),
      commits: commits.filter((commit) => !whole.has(commit)),
    });
  }

  /**
   * Stop ending a history at `commits`, which this cache holds whole (ADR
   * 0383): a compaction found the origin holds their parents.
   */
  async forgetEnds(commits: readonly string[]): Promise<void> {
    if (commits.length === 0) return;
    const directory = await this.exists();
    if (!directory) return;
    await withCacheLock(directory, () =>
      removeBoundary({ file: path.join(directory, "shallow"), commits }),
    );
    retireObjectReaders(directory);
  }

  manifestKey(id: string): string {
    return `${this.basePath}/packs/${id}.json`;
  }

  /** The record that a compaction took a pack off the list, and when. */
  retiredKey(id: string): string {
    return `${this.basePath}/retired/${id}`;
  }

  /**
   * Where saves record what they took for stored until their refs move
   * (ADR 0376): a compaction reads these after the refs.
   */
  holdingPrefix(): string {
    return `${this.basePath}/holding/`;
  }

  partsPrefix(id: string): string {
    return `${this.basePath}/pack-parts/${id}/`;
  }

  private partKey(id: string, part: number): string {
    return `${this.basePath}/pack-parts/${id}/${String(part).padStart(6, "0")}`;
  }

  /** The folder copies borrow from; made when missing. */
  async objects(): Promise<string> {
    const directory = await this.ensure();
    return path.join(await fs.realpath(directory), "objects");
  }

  async directory(): Promise<string> {
    return this.ensure();
  }

  /**
   * The cache's repository, named by the folder's `current`, or null when
   * there is none. Only a file that is not there says so: a read that
   * fails is thrown, so a cache that could not be looked at is never taken
   * for a missing one and made again over what it holds.
   */
  private async exists(): Promise<string | null> {
    const folder = await this.locate();
    const generation = (
      (await fs
        .readFile(path.join(folder, "current"), "utf8")
        .catch(missingFile)) ?? ""
    ).trim();
    if (!UUID.test(generation)) return null;
    const directory = path.join(folder, `${generation}.git`);
    return fs
      .access(path.join(directory, "HEAD"))
      .then(() => directory, missingFile);
  }

  private async ensure(): Promise<string> {
    const existing = await this.exists();
    if (existing) return existing;
    const folder = await this.locate();
    return this.locked(`${folder}\0create`, async () => {
      const made = await this.exists();
      if (made) return made;
      // A cache made again is a new folder, never the old one refilled: a
      // copy that borrowed from the one before finds it gone and is
      // rebuilt, instead of reading from a cache that no longer holds
      // what it lent.
      const directory = await this.makeGeneration(folder);
      for (const name of await fs.readdir(folder)) {
        if (!name.endsWith(".git") || name === path.basename(directory))
          continue;
        closeObjectReaders(path.join(folder, name));
        await fs.rm(path.join(folder, name), { recursive: true, force: true });
      }
      return directory;
    });
  }

  /**
   * A new, empty generation of the cache, named by `current` from now on.
   * It records the store's epoch first, before anything is listed: a
   * generation whose epoch is the store's never installed what a
   * compaction removed.
   */
  private async makeGeneration(folder: string): Promise<string> {
    const epoch = await this.storeEpoch();
    const generation = randomUUID();
    const directory = path.join(folder, `${generation}.git`);
    await initManagedRepository({ path: directory, bare: true });
    await fs.writeFile(path.join(directory, "work-epoch"), `${epoch}\n`);
    const staged = path.join(folder, `current-${generation}`);
    await fs.writeFile(staged, `${generation}\n`);
    await fs.rename(staged, path.join(folder, "current"));
    return directory;
  }

  /**
   * Bring this cache up to the store after a compaction (ADR 0376), in
   * place: the packs the store lists that this cache lacks (the
   * compaction's own) are installed first, then the files of the packs it
   * no longer lists are removed. Everything a root reaches is in the
   * compaction's pack, so a repository borrowing from this cache (the
   * project mirror, a chat's repository for one operation) loses only what
   * nothing reaches. Packs gathered here from single objects before the
   * compaction began go too. No save decides what is stored by what this
   * cache holds. Returns the store's epoch this cache now matches.
   */
  async renew(): Promise<string> {
    const epoch = await this.storeEpoch();
    const present = await this.exists();
    if (!present) return epoch;
    const held = (
      (await fs
        .readFile(path.join(present, "work-epoch"), "utf8")
        .catch(missingFile)) ?? NEVER_COMPACTED
    ).trim();
    if (held === epoch) return epoch;
    // When the compaction began: a pack this cache gathered from single
    // objects before then may hold what it removed.
    const began = Number(epoch.split(" ")[1]);
    // The packs the store lists come first, read with no lock held.
    await this.waitFor(
      this.installMissing({ directory: present, installing: new Set() }),
    );
    await this.locked(present, async () => {
      const listed = new Set(await this.listedPacks());
      const marks = path.join(present, "work-packs");
      const keep = new Set<string>();
      for (const id of await fs.readdir(marks).catch(() => [])) {
        const name = (
          await fs.readFile(path.join(marks, id), "utf8").catch(() => "")
        ).trim();
        if (listed.has(id)) {
          keep.add(name);
          continue;
        }
        await nativeGit(present, [
          "update-ref",
          "-d",
          `refs/work/packs/${id}`,
        ]).catch(() => "");
        await fs.rm(path.join(marks, id), { force: true });
      }
      // The files of the packs the store no longer lists, and of packs
      // gathered here from single objects before the compaction began.
      // Everything a root reached is in the pack just installed.
      const packs = path.join(present, "objects", "pack");
      for (const file of await fs.readdir(packs).catch(() => [])) {
        const name = /^(pack-[0-9a-f]{40,64})\.pack$/.exec(file)?.[1];
        if (!name || keep.has(name)) continue;
        const written = await fs
          .stat(path.join(packs, file))
          .then((stat) => stat.mtimeMs, missingFile);
        if (written === null) continue;
        if (Number.isFinite(began) && written >= began) continue;
        for (const extension of PACK_FILES)
          await fs.rm(path.join(packs, `${name}.${extension}`), {
            force: true,
          });
      }
      await fs.writeFile(path.join(present, "work-epoch"), `${epoch}\n`);
    });
    // Readers this process keeps open reopen what is there now, once they
    // have answered what they were asked.
    retireObjectReaders(present);
    return epoch;
  }

  /** The store's epoch now, for a save that checks it did not change. */
  epoch(): Promise<string> {
    return this.storeEpoch();
  }

  /**
   * Whether this cache is as the store's last compaction left it: no
   * {@link renew} is due. A cache not made yet is.
   */
  async upToDate(): Promise<boolean> {
    const present = await this.exists();
    if (!present) return true;
    const held = (
      (await fs
        .readFile(path.join(present, "work-epoch"), "utf8")
        .catch(missingFile)) ?? NEVER_COMPACTED
    ).trim();
    return held === (await this.storeEpoch());
  }

  /** The ids of the packs the store lists now. */
  private async listedPacks(): Promise<string[]> {
    const prefix = `${this.basePath}/packs/`;
    return (await this.store.list(prefix)).flatMap((key) => {
      const name = key.slice(prefix.length);
      const id = name.endsWith(".json") ? name.slice(0, -5) : "";
      return PACK_ID.test(id) ? [id] : [];
    });
  }

  /** An object held here, with its content, or null. Never asks the store. */
  async read(sha: string, maxBytes?: number): Promise<ObjectAnswer | null> {
    const directory = await this.exists();
    return directory
      ? objectContent({
          gitdir: directory,
          name: sha,
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        })
      : null;
  }

  /** Whether an object is held here. Never asks the store. */
  async has(sha: string): Promise<boolean> {
    const directory = await this.exists();
    return directory
      ? (await objectHeader({ gitdir: directory, name: sha })) !== null
      : false;
  }

  /** Remove the cache; the store refills it. */
  async remove(): Promise<void> {
    const directory = await this.exists();
    if (directory) closeObjectReaders(directory);
    await fs.rm(await this.locate(), { recursive: true, force: true });
  }

  /**
   * Bring every pack the store keeps that this machine lacks. A store
   * without packs is never given a cache.
   *
   * It says nothing of who brought them: a caller that waited here behind
   * another's refill installed nothing itself, and one that came just after
   * found nothing missing, yet both now hold what they came for. So a
   * caller reads the cache again after this, whatever it did.
   */
  async refreshPacks(): Promise<void> {
    const pending = await this.missingPacks(new Set());
    if (pending.length === 0) return;
    const directory = await this.ensure();
    await this.waitFor(
      this.installMissing({ directory, installing: new Set() }),
    );
  }

  /**
   * Make `commit` and everything it reaches readable here. Returns the
   * cache's repository it is readable in, which a caller borrows from:
   * asked again, the cache could name another one.
   */
  async materialize(commit: string): Promise<string> {
    // The first time this process works in the cache, what a stopped one
    // left behind goes first.
    const present = await this.exists();
    if (present) await this.sweepScratch(present);
    if (
      present &&
      (await this.has(commit)) &&
      !(await this.reopened({ directory: present, commit }))
    )
      return present;
    const directory = await this.ensure();
    await this.waitFor(
      this.gather({ directory, commit, installing: new Set() }),
    );
    return directory;
  }

  /**
   * Remove what a stopped process left in the cache, once per process:
   * scratch folders of a transfer that never finished, and the temporary
   * packs of a Git that was killed while indexing. Only what has not been
   * touched for longer than any transfer runs, so nothing in use goes.
   */
  private async sweepScratch(directory: string): Promise<void> {
    if (swept.has(directory)) return;
    swept.add(directory);
    const stale = async (file: string) => {
      const stat = await fs.stat(file).catch(() => null);
      return stat !== null && Date.now() - stat.mtimeMs > ABANDONED_AFTER_MS;
    };
    for (const name of await fs.readdir(directory).catch(() => [])) {
      if (!/^(incoming|outgoing)-/.test(name)) continue;
      const scratch = path.join(directory, name);
      if (await stale(scratch))
        await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
    const packs = path.join(directory, "objects", "pack");
    for (const name of await fs.readdir(packs).catch(() => [])) {
      if (!/^(tmp_|\.tmp-)/.test(name)) continue;
      const leftover = path.join(packs, name);
      if (await stale(leftover))
        await fs.rm(leftover, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Remove from the store the parts of uploads that never got their
   * description, once per process: a pack is listed only by it, so parts
   * without one are read by nothing. An upload still under way is told by
   * the time in its id and left alone.
   */
  private async sweepAbandonedParts(): Promise<void> {
    const done = sweptStores.get(this.store) ?? new Set<string>();
    sweptStores.set(this.store, done);
    if (done.has(this.basePath)) return;
    done.add(this.basePath);
    const prefix = `${this.basePath}/pack-parts/`;
    const ids = new Set(
      (await this.bytes.list(prefix)).map(
        (key) => key.slice(prefix.length).split("/")[0] ?? "",
      ),
    );
    for (const id of ids) {
      const began = packStartedAt(id);
      // An id that names no time is from no upload this code makes.
      if (began !== null && Date.now() - began < ABANDONED_AFTER_MS) continue;
      if (await this.store.has(this.manifestKey(id))) continue;
      // A pack a compaction retired is read until its delay passes; the
      // compaction removes it then (ADR 0376).
      if (await this.store.has(this.retiredKey(id))) continue;
      await this.bytes.deletePrefix(this.partsPrefix(id));
    }
  }

  /**
   * The stored packs this cache holds. A pack counts only while its file
   * is still there: its mark alone says it once arrived, and a pack that
   * went missing since is brought again.
   */
  private async installedPacks(directory: string): Promise<Set<string>> {
    const marks = path.join(directory, "work-packs");
    const held = new Set<string>();
    for (const id of await fs.readdir(marks).catch(() => [])) {
      const name = (
        await fs.readFile(path.join(marks, id), "utf8").catch(() => "")
      ).trim();
      const present =
        /^pack-[0-9a-f]{40,64}$/.test(name) &&
        (await fs
          .access(path.join(directory, "objects", "pack", `${name}.pack`))
          .then(
            () => true,
            () => false,
          )) &&
        (await fs
          .access(path.join(directory, "objects", "pack", `${name}.idx`))
          .then(
            () => true,
            () => false,
          ));
      if (present) held.add(id);
    }
    return held;
  }

  private async missingPacks(installing: ReadonlySet<string>) {
    const ids = await this.listedPacks();
    if (ids.length === 0) return [];
    const directory = await this.exists();
    const installed = directory
      ? await this.installedPacks(directory)
      : new Set<string>();
    return ids.filter((id) => !installed.has(id) && !installing.has(id));
  }

  /**
   * Only main snapshots whose record survives every compaction may
   * supply shared objects (ADR 0388). A closed session can lose its pin.
   * On a fresh machine bring the compacted pack with that base first.
   */
  private async snapshotBase(directory: string, pending: string[]) {
    if (pending.length === 0) return;
    const prefix = `${this.basePath}/followed/`;
    const followed = new Set(
      (await this.store.list(prefix))
        .map((key) => key.slice(prefix.length))
        .filter((sha) => OBJECT_ID.test(sha)),
    );
    if (!followed.size) return;
    const current = await this.store.get(`${this.basePath}/refs/heads/main`);
    const main = current && new TextDecoder().decode(current.data).trim();
    if (main && followed.has(main) && (await this.has(main))) return main;
    for (const commit of await readBoundary(path.join(directory, "shallow"))) {
      if (followed.has(commit) && (await this.has(commit))) return commit;
    }
    for (const [index, id] of pending.entries()) {
      this.stop?.throwIfAborted();
      const entry = await this.store.get(this.manifestKey(id));
      if (!entry) continue;
      const manifest = parseManifest(entry.data);
      // Before the first compaction a recorded snapshot may still be
      // in the self-contained pack that first published it.
      const base = manifest.compacted
        ? (manifest.shallow?.find((sha) => followed.has(sha)) ??
          (main && followed.has(main) ? main : undefined))
        : manifest.tip && !manifest.bases.length && followed.has(manifest.tip)
          ? manifest.tip
          : undefined;
      if (!base) continue;
      pending.splice(index, 1);
      pending.unshift(id);
      return base;
    }
  }

  /**
   * Read every pack the store lists that this cache lacks, each once in
   * this process whoever asks: one being read is waited for. `installing`
   * names those this chain of installs is reading already, whose bases
   * it may be gathering.
   */
  private async installMissing(input: {
    directory: string;
    installing: Set<string>;
    /** Stop once this holds: the newest packs are read first. */
    until?: () => Promise<boolean>;
  }): Promise<void> {
    const { directory, installing, until } = input;
    const listed = await this.missingPacks(installing);
    if (until && (await until())) return;
    const pending = until ? listed.reverse() : listed;
    const base = await this.snapshotBase(directory, pending);
    let vanished = false;
    for (const id of pending) {
      this.stop?.throwIfAborted();
      if (until && (await until())) return;
      installing.add(id);
      const install = once({
        directory,
        id,
        read: () => this.installListed({ directory, id, installing, base }),
      });
      if ((await install) === "vanished") vanished = true;
    }
    if (vanished) await this.installMissing(input);
  }

  /** Read one listed pack here, after the histories it was built on. */
  private async installListed(input: {
    directory: string;
    id: string;
    installing: Set<string>;
    base: string | undefined;
  }): Promise<"installed" | "vanished"> {
    const { directory, id, installing } = input;
    const entry = await this.store.get(this.manifestKey(id));
    // A manifest is written last, and goes only when a compaction has
    // listed the pack that holds what this one did (ADR 0376): the list
    // is read again, which names that pack.
    if (!entry) return "vanished";
    const manifest = parseManifest(entry.data);
    // A pack is whole once the histories it was built on are: they come
    // first, so nothing here is ever found without what it reaches.
    for (const base of manifest.bases)
      await this.gather({ directory, commit: base, installing });
    await this.installPack({ directory, id, manifest, base: input.base });
    return "installed";
  }

  /**
   * Read a stored pack's parts into this cache, as Git indexes them, in
   * one of this process's few slots for that.
   */
  private installPack(input: {
    directory: string;
    id: string;
    manifest: PackManifest;
    base?: string | undefined;
  }): Promise<void> {
    return packReads.run(() => this.readPack(input));
  }

  private async readPack(input: {
    directory: string;
    id: string;
    manifest: PackManifest;
    base?: string | undefined;
  }): Promise<void> {
    const { directory, id, manifest } = input;
    const { stop } = this;
    stop?.throwIfAborted();
    // Where the pack's history ends is known here before the pack is. The
    // pack itself is read with no lock held, into a folder of its own, and
    // placed whole (ADR 0383).
    await withCacheLock(directory, () =>
      this.endHistoryAt(directory, manifest.shallow ?? []),
    );
    const store = this.bytes;
    const partKey = (part: number) => this.partKey(id, part);
    const read = async (part: number) => {
      stop?.throwIfAborted();
      // Stopped, the part is not waited for: a read under way ends by
      // itself, and nothing is written with it.
      const stored = await unlessStopped(
        partReads.run(() => store.get(partKey(part))),
        stop,
      );
      if (!stored)
        throw new Error(
          `The project's origin store has lost part ${part + 1} of ${manifest.parts} of a pack`,
        );
      return stored.data;
    };
    // A few parts read ahead, in order: Git is never kept waiting on one
    // read, and no more than these are held at once (ADR 0383).
    async function* parts(): AsyncGenerator<Uint8Array> {
      const ahead: Promise<Uint8Array>[] = [];
      let next = 0;
      // A part read ahead may fail (or be stopped) while Git still takes
      // the one before: its failure is heard when its turn comes, or never
      // when the pack stops first.
      const readAhead = () => {
        const reading = read(next++);
        reading.catch(() => {});
        ahead.push(reading);
      };
      while (next < manifest.parts && ahead.length < PART_CONCURRENCY)
        readAhead();
      for (let reading = ahead.shift(); reading; reading = ahead.shift()) {
        const data = await reading;
        if (next < manifest.parts) readAhead();
        yield data;
      }
    }
    const printed: string[] = [];
    const decoder = new TextDecoder();
    // Written where nothing else is: a pack read part way, or stopped, goes
    // with its folder, and Git leaves no temporary pack in the cache.
    const scratch = await fs.mkdtemp(path.join(directory, "incoming-"));
    try {
      const written = {
        pack: path.join(scratch, "incoming.pack"),
        index: path.join(scratch, "incoming.idx"),
      };
      await nativeGitStream({
        cwd: directory,
        // Indexed below this process's priority, on a few threads: a cache
        // filling never starves requests or lease renewals (ADR 0383).
        args: [
          "index-pack",
          `--threads=${INDEX_THREADS}`,
          "--stdin",
          written.pack,
        ],
        background: true,
        input: parts(),
        ...(stop ? { signal: stop } : {}),
        onOutput: (chunk) => {
          printed.push(decoder.decode(chunk, { stream: true }));
        },
      }).catch((error: unknown) => {
        if (stop?.aborted) throw stop.reason;
        throw new Error(
          `Could not read a pack from the project's origin store: ${gitErrorText(error)}`,
        );
      });
      // Git names the pack it wrote: `pack` or `keep`, then its hash.
      const hash = /^(?:pack|keep)\t([0-9a-f]{40,64})$/m.exec(
        printed.join(""),
      )?.[1];
      if (!hash) throw new Error("Git did not say which pack it indexed");
      let local = written;
      let name = `pack-${hash}`;
      const { base } = input;
      if (
        base &&
        manifest.tip &&
        manifest.tip !== base &&
        manifest.shallow?.length &&
        !manifest.compacted &&
        manifest.bases.length === 0 &&
        (await this.has(base))
      ) {
        // Standalone snapshots have no other bases. Walk only the incoming
        // history and the recorded main tree in an isolated bare repository.
        await initManagedRepository({ path: scratch, bare: true });
        await placePack({ directory: scratch, pack: written, name });
        await borrowObjects({
          repoPath: scratch,
          objects: path.join(directory, "objects"),
          commits: [],
        });
        await addBoundary({
          file: path.join(scratch, "shallow"),
          commits: [base, ...manifest.shallow],
        });
        local = await writePack({
          repoPath: scratch,
          args: ["--delta-base-offset", `--threads=${INDEX_THREADS}`],
          input: objectLines({
            repoPath: scratch,
            commit: manifest.tip,
            bases: [base],
            ...(stop ? { signal: stop } : {}),
          }),
          into: scratch,
          background: true,
          ...(stop ? { signal: stop } : {}),
        });
        name = path.basename(local.pack, ".pack");
      }
      await withCacheLock(directory, async () => {
        await placePack({ directory, pack: local, name });
        await this.markInstalled({
          directory,
          id,
          pack: name,
          tip: manifest.tip,
        });
      });
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Install here the packs a compaction took off the list whose parts are
   * still kept (ADR 0376), which this cache lacks: a compaction looks
   * there for what a ref names before it says the origin lost it. Answers
   * the ids installed, which {@link dropPacks} removes again.
   */
  async installRetired(): Promise<string[]> {
    const prefix = `${this.basePath}/retired/`;
    const keys = await this.store.list(prefix);
    if (keys.length === 0) return [];
    const directory = await this.ensure();
    const installed: string[] = [];
    const held = await this.installedPacks(directory);
    for (const key of keys) {
      const id = key.slice(prefix.length);
      if (!PACK_ID.test(id) || held.has(id)) continue;
      const entry = await this.store.get(key);
      const manifest = entry ? parseRetired(entry.data).manifest : undefined;
      if (!manifest) continue;
      // Its parts may be going: a pack read part way is never placed.
      const read = await once({
        directory,
        id,
        read: async () => {
          await this.installPack({ directory, id, manifest });
          return "installed" as const;
        },
      }).then(
        (outcome) => outcome === "installed",
        () => false,
      );
      if (read) installed.push(id);
    }
    return installed;
  }

  /** Remove packs installed here by {@link installRetired}. */
  async dropPacks(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const directory = await this.exists();
    if (!directory) return;
    await this.locked(directory, async () => {
      const marks = path.join(directory, "work-packs");
      for (const id of ids) {
        const name = (
          await fs.readFile(path.join(marks, id), "utf8").catch(() => "")
        ).trim();
        await nativeGit(directory, [
          "update-ref",
          "-d",
          `refs/work/packs/${id}`,
        ]).catch(() => "");
        await fs.rm(path.join(marks, id), { force: true });
        if (!/^pack-[0-9a-f]{40,64}$/.test(name)) continue;
        for (const extension of PACK_FILES)
          await fs.rm(
            path.join(directory, "objects", "pack", `${name}.${extension}`),
            { force: true },
          );
      }
    });
    retireObjectReaders(directory);
  }

  private async markInstalled(input: {
    directory: string;
    id: string;
    /** The pack's file name here, without its extension. */
    pack: string;
    tip?: string;
  }): Promise<void> {
    // A ref at what a pack brought, so that Git here keeps it. It tells
    // no borrower anything: a repository that borrows from this cache
    // knows only its own refs (ADR 0371), and names what it already has
    // to a remote with a ref of its own.
    if (input.tip)
      await nativeGit(input.directory, [
        "update-ref",
        `refs/work/packs/${input.id}`,
        input.tip,
      ]).catch(() => "");
    const folder = path.join(input.directory, "work-packs");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, input.id), `${input.pack}\n`);
  }

  /**
   * Whether `commit`, which this cache holds and records as where a
   * history ends, has had its parents stored since (ADR 0371): its mark is
   * gone from the store, so this cache gathers them and stops ending the
   * history there. One look at the store, and only for a commit this
   * cache lists.
   */
  private async reopened(input: {
    directory: string;
    commit: string;
  }): Promise<boolean> {
    const cut = await readBoundary(path.join(input.directory, "shallow"));
    return (
      cut.has(input.commit) &&
      !(await this.store.has(this.boundaryKey(input.commit)))
    );
  }

  /**
   * Gather the parents of the commits this cache ends a history at, below
   * `commit`, whose marks the store no longer has (ADR 0371): what a
   * repository fetching or borrowing `commit` from here is about to be
   * told. A cache that already held what stands on such a commit (it
   * gathered that before the commit was made ordinary, or a pack written
   * before then said so) would tell it a history ends there. The walk
   * stops at `whole`, histories held whole; one mark is looked up per line
   * it meets.
   */
  async reopenBelow(input: {
    commit: string;
    /** Asked only when a walk is needed. */
    whole: () => Promise<readonly string[]>;
  }): Promise<void> {
    const directory = await this.exists();
    if (!directory) return;
    const cut = await readBoundary(path.join(directory, "shallow"));
    if (cut.size === 0) return;
    const whole = await input.whole();
    const lifted: string[] = [];
    for await (const line of nativeGitLines({
      cwd: directory,
      args: [
        "rev-list",
        "--ignore-missing",
        input.commit,
        ...(whole.length > 0 ? ["--not", ...whole] : []),
      ],
    })) {
      const commit = line.trim();
      if (
        commit !== input.commit &&
        cut.has(commit) &&
        !(await this.store.has(this.boundaryKey(commit)))
      )
        lifted.push(commit);
    }
    for (const commit of lifted) await this.materialize(commit);
  }

  /** The parents a commit this cache holds names, whatever its `shallow` says. */
  private async namedParents(input: {
    directory: string;
    commit: string;
  }): Promise<string[]> {
    const object = await objectContent({
      gitdir: input.directory,
      name: input.commit,
    });
    if (object?.type !== "commit") return [];
    return parseCommit(object.data).parents.filter((oid) =>
      OBJECT_ID.test(oid),
    );
  }

  /**
   * Make `commit` and what it reaches readable here: what single objects
   * hold is gathered into a scratch repository, and packs this cache
   * lacks are read, with no lock held; only the pack gathered is placed
   * under the folder's lock (ADR 0383).
   */
  private async gather(input: {
    directory: string;
    commit: string;
    installing: Set<string>;
  }): Promise<void> {
    const { directory, commit } = input;
    const held = async (oid: string) =>
      (await objectHeader({ gitdir: directory, name: oid })) !== null;
    /** Held commits this cache ended a history at, whose parents are stored now. */
    const reopened: string[] = [];
    /**
     * What a held object leads the walk to: nothing, unless it is a
     * commit whose history this cache ended and the store no longer does.
     */
    const beyond = async (oid: string): Promise<string[]> => {
      if (!(await this.reopened({ directory, commit: oid }))) return [];
      reopened.push(oid);
      return this.namedParents({ directory, commit: oid });
    };
    if ((await held(commit)) && !(await this.reopened({ directory, commit })))
      return;
    const scratch = await fs.mkdtemp(path.join(directory, "incoming-"));
    try {
      await initManagedRepository({ path: scratch, bare: true });
      const objects = path.join(scratch, "objects");
      const fetched: string[] = [];
      /** The gathered commits whose parents were never copied. */
      const ends: string[] = [];
      const seen = new Set<string>([commit]);
      let targeted: Promise<void> | undefined;
      let refreshed: Promise<void> | undefined;
      let frontier = [commit];
      while (frontier.length > 0) {
        this.stop?.throwIfAborted();
        const found = await mapLimit(
          frontier,
          OBJECT_CONCURRENCY,
          async (oid) => {
            if (await held(oid)) return beyond(oid);
            const stored = await this.bytes.get(this.objectKey(oid));
            if (!stored) {
              // Not a single object: it is in a pack this machine lacks.
              // The newest come first, until the first object missing is
              // here (ADR 0383); then, if this one is not, every pack. One
              // pass of each for the whole walk: they share what this
              // chain is installing.
              targeted ??= this.installMissing({
                directory,
                installing: input.installing,
                until: () => held(oid),
              });
              await targeted;
              if (await held(oid)) return beyond(oid);
              refreshed ??= this.installMissing({
                directory,
                installing: input.installing,
              });
              await refreshed;
              if (await held(oid)) return beyond(oid);
              throw new Error(
                `The project's origin store is missing object ${oid}, which ${commit.slice(0, 12)} needs`,
              );
            }
            if (createHash("sha1").update(stored.data).digest("hex") !== oid)
              throw new Error(
                `The project's origin store returned different content for object ${oid}`,
              );
            await writeWrappedObject({
              objects,
              sha: oid,
              wrapped: stored.data,
            });
            fetched.push(oid);
            const object = unwrapObject(stored.data);
            // A commit recorded as a snapshot names parents nobody
            // holds: its mark was stored before it was, so it is found.
            if (
              object.type === "commit" &&
              (await this.store.has(this.boundaryKey(oid)))
            ) {
              ends.push(oid);
              const { tree } = parseCommit(object.data);
              return OBJECT_ID.test(tree) ? [tree] : [];
            }
            return referencedObjects(object);
          },
        );
        frontier = [];
        for (const oid of found.flat()) {
          if (seen.has(oid)) continue;
          seen.add(oid);
          frontier.push(oid);
        }
      }
      const file = path.join(directory, "shallow");
      if (fetched.length === 0) {
        await withCacheLock(directory, () =>
          removeBoundary({ file, commits: reopened }),
        );
        return;
      }
      // One pack, placed whole: an object is never here without what it
      // reaches, whatever stops this part way.
      const pack = await writePack({
        repoPath: scratch,
        args: [],
        input: `${fetched.join("\n")}\n`,
        into: scratch,
      });
      await withCacheLock(directory, async () => {
        await this.endHistoryAt(directory, ends);
        await placePack({ directory, pack });
        // Their parents are here now, with what they reach.
        await removeBoundary({ file, commits: reopened });
      });
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * A cold mirror fetched main together with its review (ADR 0387). Keep
   * the base here once so the first workspace can read the delta without
   * waiting for the store. No remote pack is uploaded or marked installed.
   */
  async seedSnapshot(
    repoPath: string,
    commit: string,
    snapshot: boolean,
  ): Promise<void> {
    // A depth-one fetch does not have a whole main's parents. Cache its
    // tree alone so a commit lookup cannot report incomplete history.
    const root = snapshot
      ? commit
      : (
          await nativeGit(repoPath, [
            "rev-parse",
            "--verify",
            `${commit}^{tree}`,
          ])
        ).trim();
    const directory = await this.ensure();
    await this.locked(path.join(directory, "seed"), async () => {
      if (await this.has(root)) return;
      const scratch = await fs.mkdtemp(path.join(directory, "incoming-"));
      try {
        const pack = await writePack({
          repoPath,
          args: ["--delta-base-offset"],
          input: objectLines({ repoPath, commit: root, bases: [] }),
          into: scratch,
          ...(this.waits ? { signal: this.waits } : {}),
        });
        await this.locked(directory, async () => {
          if (snapshot) await this.endHistoryAt(directory, [commit]);
          await placePack({ directory, pack });
        });
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    });
  }

  /**
   * Store what `commit` reaches beyond `bases` as one pack, built by Git in
   * the repository at `repoPath` and written in parts, so neither side
   * ever holds it in memory. The pack is kept here too. `shallow` names
   * the commits in it where recorded history ends.
   */
  async uploadPack(input: {
    repoPath: string;
    commit: string;
    bases: readonly string[];
    shallow?: readonly string[];
  }): Promise<{ bytes: number }> {
    const directory = await this.ensure();
    await this.sweepScratch(directory);
    await this.sweepAbandonedParts().catch(() => {});
    const scratch = await fs.mkdtemp(path.join(directory, "outgoing-"));
    try {
      // The caller's own upload: it stops when the caller does.
      const pack = await writePack({
        repoPath: input.repoPath,
        args: ["--delta-base-offset"],
        input: objectLines(input),
        into: scratch,
        ...(this.signal ? { signal: this.signal } : {}),
      });
      const { id, bytes } = await this.storePack({
        file: pack.pack,
        manifest: {
          bases: [...input.bases],
          tip: input.commit,
          ...(input.shallow?.length ? { shallow: [...input.shallow] } : {}),
        },
      });
      // Kept here too when the histories it was built on are here: never
      // without them, and never by waiting for this cache to fill (ADR
      // 0383). One not kept is read from the store when it is needed.
      let whole = true;
      for (const base of input.bases)
        whole &&=
          (await this.has(base)) &&
          !(await this.reopened({ directory, commit: base }));
      if (whole)
        await withCacheLock(directory, async () => {
          await this.endHistoryAt(directory, input.shallow ?? []);
          await placePack({ directory, pack });
          await this.markInstalled({
            directory,
            id,
            pack: path.basename(pack.pack, ".pack"),
            tip: input.commit,
          });
        });
      return { bytes };
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Store the objects `lines` lists (`<id>` or `<id> <path>`, as `git
   * rev-list --objects` prints them), which this cache holds, as one pack
   * a compaction wrote (ADR 0376). Nothing is placed here: what it holds
   * is here already. Returns its id and size.
   */
  async storeCompactedPack(input: {
    lines: AsyncIterable<Uint8Array>;
    /** The commits in it where history ends, asked once it is written. */
    shallow: () => readonly string[];
    now: number;
    rootsDigest: string;
  }): Promise<{ id: string; bytes: number }> {
    const directory = await this.ensure();
    const scratch = await fs.mkdtemp(path.join(directory, "outgoing-"));
    try {
      const pack = await writePack({
        repoPath: directory,
        args: ["--delta-base-offset"],
        input: input.lines,
        into: scratch,
      });
      const shallow = input.shallow();
      const stored = await this.storePack({
        file: pack.pack,
        id: newPackId(input.now),
        manifest: {
          bases: [],
          ...(shallow.length > 0 ? { shallow: [...shallow] } : {}),
          compacted: true,
          rootsDigest: input.rootsDigest,
          startedAt: input.now,
        },
      });
      // Kept here as written: this cache need not fetch it back.
      await this.locked(directory, async () => {
        await placePack({ directory, pack });
        await this.markInstalled({
          directory,
          id: stored.id,
          pack: path.basename(pack.pack, ".pack"),
        });
      });
      return stored;
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Write the pack file at `file` to the store in parts, then its
   * description, which lists it: a pack is listed only when whole. Parts
   * written by a write that failed are removed.
   */
  private async storePack(input: {
    file: string;
    id?: string;
    manifest: Omit<PackManifest, "version" | "parts" | "bytes">;
  }): Promise<{ id: string; bytes: number }> {
    const id = input.id ?? newPackId();
    try {
      const { size } = await fs.stat(input.file);
      const parts = Math.max(1, Math.ceil(size / PACK_PART_BYTES));
      const handle = await fs.open(input.file, "r");
      try {
        await mapLimit(
          Array.from({ length: parts }, (_, part) => part),
          PART_CONCURRENCY,
          async (part) => {
            this.signal?.throwIfAborted();
            const start = part * PACK_PART_BYTES;
            const length = Math.min(PACK_PART_BYTES, size - start);
            const buffer = new Uint8Array(length);
            let read = 0;
            while (read < length) {
              const chunk = await handle.read(
                buffer,
                read,
                length - read,
                start + read,
              );
              if (chunk.bytesRead === 0)
                throw new Error("The pack ended before its size");
              read += chunk.bytesRead;
            }
            await this.bytes.put(this.partKey(id, part), buffer);
          },
        );
      } finally {
        await handle.close();
      }
      const manifest: PackManifest = {
        version: 1,
        parts,
        bytes: size,
        ...input.manifest,
      };
      await this.store.put(
        this.manifestKey(id),
        new TextEncoder().encode(JSON.stringify(manifest)),
      );
      return { id, bytes: size };
    } catch (error) {
      // Parts no description names are never read; remove what was written.
      await this.store
        .has(this.manifestKey(id))
        .then((listed) =>
          listed ? undefined : this.bytes.deletePrefix(this.partsPrefix(id)),
        )
        .catch(() => {});
      throw error;
    }
  }
}

/**
 * The objects `commit` reaches that `bases` do not, as `git rev-list`
 * lists them (`<id> <path>`), one line at a time. A base's tree and files
 * are left out even when no parent of the walked commits leads to it
 * (`--objects-edge-aggressive`, as Git's own server lists for a client
 * whose history is cut): a commit recorded as a snapshot has no parents to
 * walk, and without this its whole tree would be listed, and stored, each
 * time the branch it follows moves.
 */
export async function* newObjects(input: {
  repoPath: string;
  commit: string;
  bases: readonly string[];
  signal?: AbortSignal;
}): AsyncGenerator<string> {
  for (const id of [input.commit, ...input.bases])
    if (!OBJECT_ID.test(id)) throw new Error(`Invalid object sha: ${id}`);
  for await (const line of nativeGitLines({
    cwd: input.repoPath,
    ...(input.signal ? { signal: input.signal } : {}),
    args: [
      "rev-list",
      "--objects-edge-aggressive",
      input.commit,
      "--not",
      ...input.bases,
    ],
  })) {
    // An edge (`-<id>`) names a commit the receiver already holds.
    if (line && !line.startsWith("-")) yield line;
  }
}

/** {@link newObjects} as what `git pack-objects` reads. */
async function* objectLines(input: {
  repoPath: string;
  commit: string;
  bases: readonly string[];
  signal?: AbortSignal;
}): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  let pending = "";
  for await (const line of newObjects(input)) {
    pending += `${line}\n`;
    if (pending.length > 64 * 1024) {
      yield encoder.encode(pending);
      pending = "";
    }
  }
  if (pending) yield encoder.encode(pending);
}

interface WrittenPack {
  pack: string;
  index: string;
}

/** Have Git write a pack and its index into `into`; returns their paths. */
async function writePack(input: {
  repoPath: string;
  args: readonly string[];
  /** What `git pack-objects` reads: object ids, each on a line. */
  input: string | AsyncIterable<Uint8Array>;
  into: string;
  background?: boolean;
  /** The caller's, for a pack only it waits for. */
  signal?: AbortSignal;
}): Promise<WrittenPack> {
  const printed: string[] = [];
  const decoder = new TextDecoder();
  await nativeGitStream({
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.background ? { background: true } : {}),
    cwd: input.repoPath,
    args: [
      "pack-objects",
      "--quiet",
      ...input.args,
      path.join(input.into, "pack"),
    ],
    input: input.input,
    onOutput: (chunk) => {
      printed.push(decoder.decode(chunk, { stream: true }));
    },
  }).catch((error: unknown) => {
    throw new Error(`Git could not pack the history: ${gitErrorText(error)}`);
  });
  const name = printed.join("").trim();
  if (!/^[0-9a-f]{40,64}$/.test(name))
    throw new Error("Git did not say which pack it wrote");
  return {
    pack: path.join(input.into, `pack-${name}.pack`),
    index: path.join(input.into, `pack-${name}.idx`),
  };
}

/**
 * Move a written pack into a repository, as `name` or under the name it
 * has: the pack, its reverse index where Git wrote one, and its index
 * last, which lists it.
 */
async function placePack(input: {
  directory: string;
  pack: WrittenPack;
  name?: string;
}): Promise<void> {
  const folder = path.join(input.directory, "objects", "pack");
  const name = input.name ?? path.basename(input.pack.pack, ".pack");
  await fs.mkdir(folder, { recursive: true });
  await fs.rename(input.pack.pack, path.join(folder, `${name}.pack`));
  const reverse = input.pack.pack.replace(/\.pack$/, ".rev");
  await fs
    .rename(reverse, path.join(folder, `${name}.rev`))
    .catch((error: unknown) => {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
    });
  await fs.rename(input.pack.index, path.join(folder, `${name}.idx`));
}
