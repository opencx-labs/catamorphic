import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PROJECT_WORKSPACE_ROOT } from "@catamorphic/workflow/project-layout";
import { parseCommit, unwrapObject } from "./git-object-codec.js";
import {
  nativeGit,
  nativeGitLines,
  nativeGitStream,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import {
  type ObjectOriginCache,
  type PackManifest,
  parseManifest,
  parseRetired,
  retiredRecord,
} from "./object-origin-cache.js";
import type { ObjectStore } from "./object-store.js";
import type { OriginRepo } from "./types.js";

/**
 * How long anything written to an origin is kept, whether or not something
 * reaches it (ADR 0376): longer than any save takes between writing its
 * objects and moving its ref, so a write in flight is never lost.
 */
export const COMPACTION_GRACE_MS = 24 * 60 * 60_000;

/**
 * How long a pack a compaction took off the list is still kept: longer
 * than any reader that listed it before may take to read it.
 */
export const RETIRED_PACK_DELAY_MS = 2 * TRANSFER_TIMEOUT_MS;

const OBJECT_ID = /^[0-9a-f]{40}$/;
/** A commit of a repository that names its objects with SHA-256. */
const SHA256_ID = /^[0-9a-f]{64}$/;

/**
 * A root an object-store origin, which holds SHA-1 objects only, cannot
 * hold: it names nothing the origin keeps, so it is left out, never
 * without a word.
 */
function skipSha256(sha: string, basePath: string): boolean {
  if (!SHA256_ID.test(sha)) return false;
  console.warn(
    `[catamorphic] A root of the origin at ${basePath} names a SHA-256 commit (${sha.slice(0, 12)}), which an object-store origin does not hold; it is left out`,
  );
  return true;
}

/** How long a mark outlives the commit it marks (ADR 0376). */
export const MARK_OUTLIVES_MS = 7 * 24 * 60 * 60_000;

/** A mark's body once a compaction found its commit gone, then the time. */
export const REMOVED_MARK = "removed ";

export interface OriginCompactionInput {
  /**
   * Commits Work recorded outside the origin that it may read from it
   * later (ADR 0376 lists them). Every ref and every record of `main` is a
   * root without being named here. One the origin does not hold is left
   * out. A function is asked after the origin's own roots are read, so a
   * commit that moves from a ref to a record between the two is seen.
   */
  roots: readonly string[] | (() => Promise<readonly string[]>);
  /** Defaults to {@link COMPACTION_GRACE_MS}. */
  graceMs?: number;
  /** Defaults to {@link RETIRED_PACK_DELAY_MS}. */
  retireAfterMs?: number;
  /** The clock; `Date.now` when left out. */
  now?: () => number;
  /**
   * Aborted when whoever runs the compaction may no longer be the only
   * one (its lease lapsed): it stops before its next removal.
   */
  signal?: AbortSignal;
}

export interface OriginCompactionReport {
  /**
   * Nothing changed since the last compaction: the same roots, its pack
   * the only one listed, nothing written since. Nothing was rewritten.
   */
  skipped: boolean;
  /** Roots the origin holds, refs and records included. */
  roots: number;
  /** Roots named that the origin does not hold. */
  absentRoots: number;
  /** Objects in the pack written, all that the roots reach. */
  reachable: number;
  /** That pack's size; 0 when nothing was reachable. */
  packBytes: number;
  /** Packs taken off the list now. */
  packsRetired: number;
  /** Packs taken off before, whose parts went now. */
  packsRemoved: number;
  objectsRemoved: number;
  marksRemoved: number;
  /** What the origin's keys held before and after, in bytes. */
  bytesBefore: number;
  bytesAfter: number;
}

/** The report of a compaction that had nothing it may compact. */
export function nothingCompacted(): OriginCompactionReport {
  return {
    skipped: true,
    roots: 0,
    absentRoots: 0,
    reachable: 0,
    packBytes: 0,
    packsRetired: 0,
    packsRemoved: 0,
    objectsRemoved: 0,
    marksRemoved: 0,
    bytesBefore: 0,
    bytesAfter: 0,
  };
}

/** The single objects the last compaction found unreached, and when each was written. */
async function readCandidates(
  entry: { data: Uint8Array } | null,
): Promise<{ at: number; candidates: Map<string, number> }> {
  const found = new Map<string, number>();
  if (!entry) return { at: Number.POSITIVE_INFINITY, candidates: found };
  const value: unknown = JSON.parse(new TextDecoder().decode(entry.data));
  const at =
    value && typeof value === "object" && "at" in value ? value.at : undefined;
  const listed =
    value && typeof value === "object" && "candidates" in value
      ? value.candidates
      : undefined;
  if (listed && typeof listed === "object")
    for (const [sha, written] of Object.entries(listed))
      if (OBJECT_ID.test(sha) && typeof written === "number")
        found.set(sha, written);
  return {
    at: typeof at === "number" ? at : Number.POSITIVE_INFINITY,
    candidates: found,
  };
}

const rootsOf = (input: OriginCompactionInput) =>
  typeof input.roots === "function"
    ? input.roots()
    : Promise.resolve(input.roots);

/** Bytes an origin's keys hold, each key counted once. */
async function storedBytes(input: {
  store: ObjectStore;
  bytes: ObjectStore;
  prefix: string;
}): Promise<number> {
  const sizes = new Map<string, number>();
  for (const entry of await input.store.entries(input.prefix))
    sizes.set(entry.key, entry.bytes);
  if (input.bytes !== input.store)
    for (const entry of await input.bytes.entries(input.prefix))
      sizes.set(entry.key, entry.bytes);
  let total = 0;
  for (const size of sizes.values()) total += size;
  return total;
}

/**
 * Compact one object-store origin (ADR 0376), in an order that leaves it
 * readable wherever it stops:
 *
 * 1. List what is stored: single objects, packs, marks. Anything written
 *    after this is not looked at.
 * 2. Gather every root in this machine's cache: every ref, every record of
 *    `main`, the tip and bases of every pack younger than the grace period
 *    (a save in flight), `roots`, and last what saves in flight took for
 *    stored. A ref or record whose commit cannot be gathered, from the
 *    listed packs or those taken off the list, stops the run.
 * 3. Write one pack of everything they reach, listed like any other.
 * 4. Take older packs off the list, recording when; their parts outlive
 *    any reader that listed them, and a later run removes them, once
 *    nothing a ref names is held only there.
 * 5. Remove single objects and marks older than the grace period: what a
 *    root reaches is in the new pack, the rest nothing reaches. The
 *    program of `main` stays single, for replicas that read it without a
 *    pack.
 * 6. Write a new epoch, so caches made before drop what is gone.
 */
export async function compactObjectOrigin(
  input: OriginCompactionInput & {
    origin: OriginRepo;
    cache: ObjectOriginCache;
    store: ObjectStore;
    bytes: ObjectStore;
    basePath: string;
  },
): Promise<OriginCompactionReport> {
  const { cache, store, bytes, basePath } = input;
  const clock = input.now ?? Date.now;
  const started = clock();
  const graceMs = input.graceMs ?? COMPACTION_GRACE_MS;
  const keepAfter = started - graceMs;
  const retireAfterMs = input.retireAfterMs ?? RETIRED_PACK_DELAY_MS;
  const bytesBefore = await storedBytes({
    store,
    bytes,
    prefix: `${basePath}/`,
  });

  // 1. What is stored now.
  const objectsPrefix = `${basePath}/objects/`;
  const marksPrefix = `${basePath}/shallow/`;
  const objectEntries = await bytes.entries(objectsPrefix);
  const markEntries = await store.entries(marksPrefix);
  const packsPrefix = `${basePath}/packs/`;
  const listed: { id: string; manifest: PackManifest; young: boolean }[] = [];
  for (const { key, modified } of await store.entries(packsPrefix)) {
    if (!key.endsWith(".json")) continue;
    const entry = await store.get(key);
    // Gone since it was listed: another compaction took it off.
    if (!entry) continue;
    const manifest = parseManifest(entry.data);
    listed.push({
      id: key.slice(packsPrefix.length, -".json".length),
      manifest,
      // Listed within the grace period by a save whose ref may not have
      // moved yet. One a compaction wrote holds only what was reached.
      young: !manifest.compacted && modified.getTime() >= keepAfter,
    });
  }

  // 2. The roots. What a ref or a record of `main` names the origin must
  // hold: each one is kept with what names it, for when it does not.
  const named = new Set<string>();
  const required = await requiredRoots({ store, basePath });
  for (const sha of required.keys()) named.add(sha);
  for (const { manifest } of listed.filter((pack) => pack.young))
    for (const sha of [
      ...(manifest.tip ? [manifest.tip] : []),
      ...manifest.bases,
    ])
      named.add(sha);
  for (const sha of await rootsOf(input)) {
    if (skipSha256(sha, basePath)) continue;
    if (OBJECT_ID.test(sha)) named.add(sha);
  }
  // What saves in flight took for stored, read after every ref: a ref
  // that reached such a commit and went since leaves it held here.
  const holdingEntries = await store.entries(cache.holdingPrefix());
  const holding = new Set<string>();
  for (const { key } of holdingEntries) {
    const entry = await store.get(key);
    const sha = entry ? new TextDecoder().decode(entry.data).trim() : "";
    if (OBJECT_ID.test(sha)) holding.add(sha);
  }
  for (const sha of holding) named.add(sha);
  const rootsDigest = createHash("sha256")
    .update([...named].sort().join("\n"))
    .digest("hex");

  // Single objects the last run found unreached: this one removes those
  // it still finds so, written at the same time.
  const candidatesKey = `${basePath}/compaction/candidates`;
  const earlier = await readCandidates(await store.get(candidatesKey));

  // Nothing to do when the last compaction's pack is all that is listed,
  // its roots are these, nothing waits to be removed, and nothing was
  // written since that was not already old then: rewriting it would only
  // make every replica refill.
  const last = listed.length === 1 ? listed[0]?.manifest : undefined;
  if (
    earlier.candidates.size === 0 &&
    last?.compacted &&
    last.rootsDigest === rootsDigest &&
    last.startedAt !== undefined &&
    ![...objectEntries, ...markEntries].some(
      (entry) => entry.modified.getTime() > (last.startedAt ?? 0) - graceMs,
    )
  ) {
    const packsRemoved = await removeRetiredPacks({
      cache,
      store,
      bytes,
      basePath,
      before: clock() - retireAfterMs,
      kept: named,
      directory: null,
    });
    return {
      skipped: true,
      roots: named.size,
      absentRoots: 0,
      reachable: 0,
      packBytes: 0,
      packsRetired: 0,
      packsRemoved,
      objectsRemoved: 0,
      marksRemoved: 0,
      bytesBefore,
      bytesAfter: await storedBytes({ store, bytes, prefix: `${basePath}/` }),
    };
  }

  await cache.refreshPacks();
  const found = new Set<string>();
  const look = async (sha: string) => {
    if ((await cache.has(sha)) || (await bytes.has(cache.objectKey(sha))))
      found.add(sha);
  };
  for (const sha of named) await look(sha);
  // What a ref or a save names that the listed packs lack may be in a pack
  // taken off the list whose parts are kept a while: it is looked for
  // there before the origin is said to have lost it.
  const lacking = () =>
    [...required.keys(), ...holding].filter((sha) => !found.has(sha));
  const fromRetired = lacking().length > 0 ? await cache.installRetired() : [];
  try {
    for (const sha of lacking()) await look(sha);
    // A ref the origin cannot read is never compacted around: nothing is
    // rewritten or removed until it is repaired or removed.
    const lost = [...required.keys()].filter((sha) => !found.has(sha));
    if (lost.length > 0)
      throw new Error(
        `The project's origin does not hold ${lost
          .map((sha) => `${sha.slice(0, 12)} (${required.get(sha)})`)
          .join(", ")}: nothing was compacted or removed`,
      );
    return await compactFound({
      ...input,
      present: [...named].filter((sha) => found.has(sha)),
      named,
      started,
      keepAfter,
      graceMs,
      retireAfterMs,
      bytesBefore,
      listed,
      objectEntries,
      markEntries,
      holdingEntries,
      rootsDigest,
      earlier,
      candidatesKey,
    });
  } finally {
    await cache.dropPacks(fromRetired);
  }
}

/**
 * Of `commits`, those the origin holds with every parent (in a pack this
 * cache installed, or one at a time), with their parents: whole, whatever
 * a mark says about where their history ends (ADR 0383).
 */
async function wholeInOrigin(input: {
  cache: ObjectOriginCache;
  bytes: ObjectStore;
  commits: readonly string[];
}): Promise<Map<string, string[]>> {
  const { cache, bytes } = input;
  const stored = async (sha: string) =>
    (await cache.has(sha)) || (await bytes.has(cache.objectKey(sha)));
  const whole = new Map<string, string[]>();
  for (const commit of input.commits) {
    const packed = await cache.read(commit);
    const single = packed ? null : await bytes.get(cache.objectKey(commit));
    const object = packed ?? (single ? unwrapObject(single.data) : null);
    if (object?.type !== "commit") continue;
    const { parents } = parseCommit(object.data);
    if (parents.length === 0) continue;
    let all = true;
    for (const parent of parents)
      if (!(await stored(parent))) {
        all = false;
        break;
      }
    if (all) whole.set(commit, parents);
  }
  return whole;
}

/** Every commit a ref or a record of `main` names, with what names it. */
async function requiredRoots(input: {
  store: ObjectStore;
  basePath: string;
}): Promise<Map<string, string>> {
  const { store, basePath } = input;
  const required = new Map<string, string>();
  const refsPrefix = `${basePath}/refs/`;
  for (const key of await store.list(refsPrefix)) {
    const entry = await store.get(key);
    const sha = entry ? new TextDecoder().decode(entry.data).trim() : "";
    if (skipSha256(sha, basePath)) continue;
    if (OBJECT_ID.test(sha) && !required.has(sha))
      required.set(sha, key.slice(basePath.length + 1));
  }
  for (const kind of ["followed", "history"]) {
    const prefix = `${basePath}/${kind}/`;
    for (const key of await store.list(prefix)) {
      const sha = key.slice(prefix.length);
      if (OBJECT_ID.test(sha) && !required.has(sha))
        required.set(sha, `the record ${kind}/${sha.slice(0, 12)}`);
    }
  }
  return required;
}

/** Steps 3 to 6, once every root that must be is gathered here. */
async function compactFound(
  input: OriginCompactionInput & {
    origin: OriginRepo;
    cache: ObjectOriginCache;
    store: ObjectStore;
    bytes: ObjectStore;
    basePath: string;
    present: string[];
    named: ReadonlySet<string>;
    started: number;
    keepAfter: number;
    graceMs: number;
    retireAfterMs: number;
    bytesBefore: number;
    listed: { id: string; manifest: PackManifest; young: boolean }[];
    objectEntries: { key: string; modified: Date }[];
    markEntries: { key: string; modified: Date }[];
    holdingEntries: { key: string; modified: Date }[];
    rootsDigest: string;
    earlier: { at: number; candidates: Map<string, number> };
    candidatesKey: string;
  },
): Promise<OriginCompactionReport> {
  const { cache, store, bytes, basePath, present, named } = input;
  const { started, keepAfter, graceMs, retireAfterMs, bytesBefore } = input;
  const { listed, objectEntries, markEntries, rootsDigest } = input;
  const { earlier, candidatesKey } = input;
  const clock = input.now ?? Date.now;
  const objectsPrefix = `${basePath}/objects/`;
  const marksPrefix = `${basePath}/shallow/`;
  // Everything they reach, gathered here; a root that cannot be gathered
  // stops the compaction before anything is removed.
  for (const sha of present) await cache.materialize(sha);
  const directory = await cache.directory();
  const commits: string[] = [];
  if (present.length > 0)
    for await (const line of nativeGitLines({
      cwd: directory,
      args: ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      input: `${present.join("\n")}\n`,
    })) {
      const [sha, type] = line.split(" ");
      if (sha && type === "commit") commits.push(sha);
    }
  let whole: Promise<string[]> | undefined;
  for (const commit of commits)
    await cache.reopenBelow({
      commit,
      whole: () => {
        whole ??= input.origin.mainHistories();
        return whole;
      },
    });

  // 3. One pack of what they reach.
  const marked = new Set(
    markEntries.map((entry) => entry.key.slice(marksPrefix.length)),
  );
  // A mark never cuts a commit the origin holds whole (ADR 0383): a save on
  // a cold copy, which could not tell, may have written one for a commit
  // whose parents are stored. Its history is gathered and goes into this
  // pack, and its mark goes once the pack is listed.
  const heldWhole = await wholeInOrigin({
    cache,
    bytes,
    commits: [...marked],
  });
  const cured = [...heldWhole.keys()];
  for (const [sha, parents] of heldWhole) {
    marked.delete(sha);
    for (const parent of parents) await cache.materialize(parent);
  }
  await cache.forgetEnds(cured);
  const live = new Set<string>();
  const singles = new Set(
    objectEntries.map((entry) => entry.key.slice(objectsPrefix.length)),
  );
  /** Single objects a root reaches: the new pack holds them too. */
  const reachedSingles = new Set<string>();
  let reachable = 0;
  let written: { id: string; bytes: number } | null = null;
  if (present.length > 0) {
    async function* lines(): AsyncGenerator<Uint8Array> {
      const encoder = new TextEncoder();
      let pending = "";
      for await (const line of nativeGitLines({
        cwd: directory,
        args: ["rev-list", "--objects", "--stdin"],
        input: `${present.join("\n")}\n`,
        timeoutMs: TRANSFER_TIMEOUT_MS,
      })) {
        if (!line) continue;
        reachable++;
        const id = line.slice(0, 40);
        if (marked.has(id)) live.add(id);
        if (singles.has(id)) reachedSingles.add(id);
        pending += `${line}\n`;
        if (pending.length > 64 * 1024) {
          yield encoder.encode(pending);
          pending = "";
        }
      }
      if (pending) yield encoder.encode(pending);
    }
    written = await cache.storeCompactedPack({
      lines: lines(),
      shallow: () => [...live],
      now: started,
      rootsDigest,
    });
  }
  for (const sha of cured) {
    input.signal?.throwIfAborted();
    await store.delete(cache.boundaryKey(sha));
  }

  // 4. Older packs off the list: the record first, with the description
  // the pack's parts are read by until they go, then the description.
  let packsRetired = 0;
  for (const { id, young, manifest } of listed) {
    if (id === written?.id || young) continue;
    input.signal?.throwIfAborted();
    await store.put(
      cache.retiredKey(id),
      retiredRecord({ at: started, manifest }),
    );
    await store.delete(cache.manifestKey(id));
    packsRetired++;
  }

  // 5. Single objects older than the grace period. One a root reaches is
  // in the new pack, and goes. One nothing reaches goes only when the last
  // compaction found it unreached too, written at the same time: it has
  // been nobody's for a whole interval. Every deletion checks the key's
  // write time as it deletes, so one a save wrote again since stays.
  const program = await programObjects({ store, basePath, directory });
  const candidates: Record<string, number> = {};
  let objectsRemoved = 0;
  for (const entry of objectEntries) {
    const sha = entry.key.slice(objectsPrefix.length);
    const written = entry.modified.getTime();
    if (written >= keepAfter || program.has(sha)) continue;
    input.signal?.throwIfAborted();
    if (reachedSingles.has(sha)) {
      if (await bytes.deleteIfOlder(entry.key, new Date(keepAfter)))
        objectsRemoved++;
      continue;
    }
    if (
      // Found unreached a grace period ago at least, and not written since.
      started - earlier.at >= graceMs &&
      earlier.candidates.get(sha) === written &&
      (await bytes.deleteIfOlder(entry.key, new Date(written + 1)))
    ) {
      objectsRemoved++;
      continue;
    }
    candidates[sha] = written;
  }
  await store.put(
    candidatesKey,
    new TextEncoder().encode(JSON.stringify({ at: started, candidates })),
  );
  // A mark outlives its commit by a week: a save that finds the mark and
  // not the commit stores the commit again, whatever a replica's cache
  // still holds. The first compaction that finds its commit gone notes
  // when; a later one removes it.
  let marksRemoved = 0;
  for (const entry of markEntries) {
    const commit = entry.key.slice(marksPrefix.length);
    if (cured.includes(commit)) continue;
    const body = async () => {
      const stored = await store.get(entry.key);
      return stored ? new TextDecoder().decode(stored.data).trim() : null;
    };
    if (live.has(commit)) {
      // Stored again since it was noted gone: an ordinary mark once more.
      if ((await body())?.startsWith(REMOVED_MARK))
        await store.put(entry.key, new TextEncoder().encode(commit));
      continue;
    }
    if (entry.modified.getTime() >= keepAfter) continue;
    const noted = await body();
    if (noted === null) continue;
    input.signal?.throwIfAborted();
    if (!noted.startsWith(REMOVED_MARK)) {
      await store.put(
        entry.key,
        new TextEncoder().encode(`${REMOVED_MARK}${started}`),
      );
      continue;
    }
    const at = Number(noted.slice(REMOVED_MARK.length));
    if (Number.isFinite(at) && at > started - MARK_OUTLIVES_MS) continue;
    // A save that stores the commit again writes its mark again first.
    if (await store.deleteIfOlder(entry.key, new Date(keepAfter)))
      marksRemoved++;
  }

  // What a save that stopped before its ref moved left: it took nothing
  // for stored a whole grace period ago that a save in flight still does.
  for (const entry of input.holdingEntries)
    if (entry.modified.getTime() < keepAfter) {
      input.signal?.throwIfAborted();
      await store.deleteIfOlder(entry.key, new Date(keepAfter));
    }

  // 6. A cache made before this may hold what is gone now: it drops what
  // the store no longer lists when it sees the epoch move. The epoch says,
  // in this machine's time, when the run began: a cache keeps what it
  // gathered after that.
  const began = Date.now() - (clock() - started);
  await store.put(
    cache.epochKey(),
    new TextEncoder().encode(`${randomUUID()} ${began}`),
  );

  input.signal?.throwIfAborted();
  const packsRemoved = await removeRetiredPacks({
    cache,
    store,
    bytes,
    basePath,
    before: clock() - retireAfterMs,
    kept: new Set(present),
    directory,
  });
  return {
    skipped: false,
    roots: present.length,
    absentRoots: named.size - present.length,
    reachable,
    packBytes: written?.bytes ?? 0,
    packsRetired,
    packsRemoved,
    objectsRemoved,
    marksRemoved,
    bytesBefore,
    bytesAfter: await storedBytes({ store, bytes, prefix: `${basePath}/` }),
  };
}

/**
 * Remove the parts of packs taken off the list before `before`, then their
 * records. A pack listed again (a compaction that stopped between its
 * record and its description) is left for the next one to take off. None
 * goes while a ref, a record of `main` or a save in flight names a commit
 * that may be held only there: the next run gathers it from them first.
 */
async function removeRetiredPacks(input: {
  cache: ObjectOriginCache;
  store: ObjectStore;
  bytes: ObjectStore;
  basePath: string;
  before: number;
  /** Commits this run's pack (or, skipped, the last one's) was built from. */
  kept: ReadonlySet<string>;
  /** The cache's repository they were gathered in, if they were. */
  directory: string | null;
}): Promise<number> {
  const prefix = `${input.basePath}/retired/`;
  const due: { key: string; id: string }[] = [];
  for (const key of await input.store.list(prefix)) {
    const id = key.slice(prefix.length);
    const entry = await input.store.get(key);
    const at = entry ? parseRetired(entry.data).at : Number.NaN;
    if (!Number.isFinite(at) || at > input.before) continue;
    if (await input.store.has(input.cache.manifestKey(id))) continue;
    due.push({ key, id });
  }
  if (due.length === 0) return 0;
  const unsure = await namedOutsideKept(input);
  if (unsure.length > 0) {
    console.warn(
      `[catamorphic] Packs taken off the list of the origin at ${input.basePath} are kept: ${unsure.map((sha) => sha.slice(0, 12)).join(", ")} may be held only there until the next compaction`,
    );
    return 0;
  }
  for (const { key, id } of due) {
    await input.bytes.deletePrefix(input.cache.partsPrefix(id));
    await input.store.delete(key);
  }
  return due.length;
}

/**
 * What a ref, a record of `main` or a save in flight names now that may be
 * held only in packs taken off the list: not a commit a run's pack was
 * built from or one it reaches, not a single object, not the commit a
 * listed pack was built for.
 */
async function namedOutsideKept(input: {
  cache: ObjectOriginCache;
  store: ObjectStore;
  bytes: ObjectStore;
  basePath: string;
  kept: ReadonlySet<string>;
  directory: string | null;
}): Promise<string[]> {
  const { cache, store, bytes, basePath, kept } = input;
  const now = new Set((await requiredRoots({ store, basePath })).keys());
  for (const key of await store.list(cache.holdingPrefix())) {
    const entry = await store.get(key);
    const sha = entry ? new TextDecoder().decode(entry.data).trim() : "";
    if (OBJECT_ID.test(sha)) now.add(sha);
  }
  const outside = [...now].filter((sha) => !kept.has(sha));
  if (outside.length === 0) return [];
  const tips = new Set<string>();
  const packsPrefix = `${basePath}/packs/`;
  for (const key of await store.list(packsPrefix)) {
    const entry = key.endsWith(".json") ? await store.get(key) : null;
    const tip = entry ? parseManifest(entry.data).tip : undefined;
    if (tip) tips.add(tip);
  }
  const unsure: string[] = [];
  for (const sha of outside) {
    if (tips.has(sha) || (await bytes.has(cache.objectKey(sha)))) continue;
    if (
      input.directory &&
      kept.size > 0 &&
      (await reachedFrom({
        directory: input.directory,
        commit: sha,
        tips: [...kept],
      }))
    )
      continue;
    unsure.push(sha);
  }
  return unsure;
}

/**
 * Whether one of `tips` reaches `commit`, asked of Git in `directory` in one
 * process: nothing `commit` reaches is left once what they reach is taken
 * away. False when Git cannot tell (a commit it does not hold).
 */
export async function reachedFrom(input: {
  directory: string;
  commit: string;
  tips: readonly string[];
}): Promise<boolean> {
  if (input.tips.includes(input.commit)) return true;
  let beyond = "";
  try {
    for await (const line of nativeGitLines({
      cwd: input.directory,
      args: ["rev-list", "--max-count=1", "--stdin"],
      input: `${input.commit}\n--not\n${input.tips.join("\n")}\n`,
    }))
      beyond ||= line.trim();
  } catch {
    return false;
  }
  return beyond === "";
}

async function commitHeld(input: {
  directory: string;
  commit: string;
}): Promise<boolean> {
  return nativeGit(input.directory, [
    "cat-file",
    "-e",
    `${input.commit}^{commit}`,
  ]).then(
    () => true,
    () => false,
  );
}

/**
 * The objects of `main`'s program, which a save of `main` also stores one
 * by one so a replica reads roles, workflows and apps with no pack: its
 * commit, root folder, and the program's folder with what is in it.
 */
async function programObjects(input: {
  store: ObjectStore;
  basePath: string;
  directory: string;
}): Promise<Set<string>> {
  const entry = await input.store.get(`${input.basePath}/refs/heads/main`);
  const main = entry ? new TextDecoder().decode(entry.data).trim() : "";
  const kept = new Set<string>();
  if (!OBJECT_ID.test(main)) return kept;
  kept.add(main);
  // A `main` the cache does not hold (an origin with no objects for it)
  // has no program to keep.
  if (!(await commitHeld({ directory: input.directory, commit: main })))
    return kept;
  const tree = await nativeGit(input.directory, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${main}^{tree}`,
  ]).catch(() => "");
  if (OBJECT_ID.test(tree.trim())) kept.add(tree.trim());
  else return kept;
  for await (const line of nativeGitLines({
    cwd: input.directory,
    args: [
      "ls-tree",
      "-r",
      "-t",
      "--end-of-options",
      main,
      "--",
      PROJECT_WORKSPACE_ROOT,
    ],
  })) {
    const oid = line.split("\t")[0]?.split(" ")[2];
    if (oid && OBJECT_ID.test(oid)) kept.add(oid);
  }
  return kept;
}

/** Where a compaction of a repository on disk names its extra roots. */
const RETAINED_REF_PREFIX = "refs/work/retained/";

/**
 * Compact an origin that is a bare repository on this machine (ADR 0376):
 * Git repacks what its refs reach into one pack and removes what nothing
 * reached for longer than the grace period. `roots` the repository holds
 * are refs under {@link RETAINED_REF_PREFIX} while it runs, so the roots
 * are the same as for an object store: every ref (records of `main`
 * included) and every commit Work recorded elsewhere. Git keeps an
 * unreachable object younger than the grace period, as a fetch in flight
 * writes it: packed in a pack of its own, loose where it is; older ones
 * go from packs with the repack and loose ones with `git prune`.
 */
export async function compactRepositoryOrigin(
  input: OriginCompactionInput & {
    gitdir: string;
    /**
     * Run one phase (a repack, a prune) with no save under way. Each phase
     * reads the refs again as it starts.
     */
    phase?: <T>(work: () => Promise<T>) => Promise<T>;
  },
): Promise<OriginCompactionReport> {
  const phase =
    input.phase ?? (<T>(work: () => Promise<T>): Promise<T> => work());
  const { gitdir } = input;
  const clock = input.now ?? Date.now;
  const graceMs = input.graceMs ?? COMPACTION_GRACE_MS;
  const expire = Math.floor((clock() - graceMs) / 1000);
  const size = async () => {
    const counted = await nativeGit(gitdir, ["count-objects", "-v"]);
    const field = (key: string) =>
      Number(new RegExp(`^${key}: (\\d+)$`, "m").exec(counted)?.[1] ?? 0);
    return (field("size") + field("size-pack") + field("size-garbage")) * 1024;
  };
  const bytesBefore = await size();
  const named = [
    // A repository on disk may name its objects with SHA-256.
    ...new Set(
      (await rootsOf(input)).filter(
        (sha) => OBJECT_ID.test(sha) || SHA256_ID.test(sha),
      ),
    ),
  ];
  const present: string[] = [];
  if (named.length > 0)
    for await (const line of nativeGitLines({
      cwd: gitdir,
      args: ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      input: `${named.join("\n")}\n`,
    })) {
      const [sha, type] = line.split(" ");
      if (sha && type && type !== "missing") present.push(sha);
    }
  // Nothing to do when the refs and roots are the last run's, nothing
  // arrived loose, and the packs are the ones it left: a repack would
  // write the same ones again. A pack of what nothing reached (Git's cruft
  // pack) keeps objects written within the grace period; once the period
  // has passed since it was written, they have expired and a run is due.
  const digest = createHash("sha256")
    .update(
      (
        await nativeGit(gitdir, [
          "for-each-ref",
          "--format=%(objectname) %(refname)",
        ])
      )
        .split("\n")
        .filter((line) => line && !line.includes(` ${RETAINED_REF_PREFIX}`))
        .sort()
        .join("\n"),
    )
    .update("\0")
    .update([...present].sort().join("\n"))
    .digest("hex");
  const record = path.join(gitdir, "work-compacted");
  const packsHere = async () => {
    const folder = path.join(gitdir, "objects", "pack");
    const names = (await fs.readdir(folder).catch(() => [])).sort();
    const expired = await Promise.all(
      names
        .filter((name) => name.endsWith(".mtimes"))
        .map(async (name) => {
          const stat = await fs.stat(path.join(folder, name)).catch(() => null);
          return stat !== null && stat.mtimeMs < clock() - graceMs;
        }),
    );
    return {
      list: names.filter((name) => name.endsWith(".pack")).join(" "),
      expired: expired.some(Boolean),
    };
  };
  {
    const counted = await nativeGit(gitdir, ["count-objects", "-v"]);
    const field = (key: string) =>
      Number(new RegExp(`^${key}: (\\d+)$`, "m").exec(counted)?.[1] ?? -1);
    const last = (await fs.readFile(record, "utf8").catch(() => "")).trim();
    const packs = await packsHere();
    if (
      field("count") === 0 &&
      !packs.expired &&
      last === `${digest}\n${packs.list}`
    )
      return {
        ...nothingCompacted(),
        roots: present.length,
        bytesBefore,
        bytesAfter: bytesBefore,
      };
  }
  const retained = async () =>
    (
      await nativeGit(gitdir, [
        "for-each-ref",
        "--format=%(refname)",
        RETAINED_REF_PREFIX,
      ])
    )
      .split("\n")
      .filter(Boolean);
  const updates = async (lines: readonly string[]) => {
    if (lines.length > 0)
      await nativeGitStream({
        cwd: gitdir,
        args: ["update-ref", "--stdin"],
        input: `${lines.join("\n")}\n`,
      });
  };
  try {
    await updates(
      present.map((sha) => `update ${RETAINED_REF_PREFIX}${sha} ${sha}`),
    );
    input.signal?.throwIfAborted();
    await phase(() =>
      nativeGit(
        gitdir,
        [
          "-c",
          "repack.writeBitmaps=false",
          "-c",
          "gc.auto=0",
          "repack",
          "-q",
          "-d",
          "--cruft",
          `--cruft-expiration=@${expire}`,
        ],
        undefined,
        { timeoutMs: TRANSFER_TIMEOUT_MS },
      ),
    );
    // A small save arrives as loose objects, which a repack leaves where
    // they are: Git's own prune removes those nothing reaches, past the
    // same expiry, as `git gc` does after it repacks. It forgets where a
    // commit's history ends (its `shallow` line) only with the commit,
    // so a save in flight keeps both.
    input.signal?.throwIfAborted();
    await phase(() =>
      nativeGit(gitdir, ["prune", `--expire=@${expire}`], undefined, {
        timeoutMs: TRANSFER_TIMEOUT_MS,
      }),
    );
    await fs.writeFile(record, `${digest}\n${(await packsHere()).list}\n`);
  } finally {
    // Every one goes, a stopped run's included: they are roots only while
    // Git repacks.
    await updates((await retained()).map((ref) => `delete ${ref}`));
  }
  return {
    skipped: false,
    roots: present.length,
    absentRoots: named.length - present.length,
    reachable: 0,
    packBytes: 0,
    packsRetired: 0,
    packsRemoved: 0,
    objectsRemoved: 0,
    marksRemoved: 0,
    bytesBefore,
    bytesAfter: await size(),
  };
}
