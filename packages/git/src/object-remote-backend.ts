import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getTracer, withSpan } from "@catamorphic/otel";
import { PROJECT_WORKSPACE_ROOT } from "@catamorphic/workflow/project-layout";
import { FallbackObjectStore } from "./fallback-object-store.js";
import {
  type GitObjectType,
  parseCommit,
  unwrapObject,
  wrapObject,
} from "./git-object-codec.js";
import {
  closeObjectReaders,
  OBJECT_MAX_BYTES,
  ObjectNotFoundError,
  ObjectTooLargeError,
  openObjectReader,
} from "./git-objects.js";
import { boundaryFileBeside, readBoundary } from "./history-boundary.js";
import {
  borrowObjects,
  forgetBoundary,
  gitErrorText,
  heldParents,
  nativeGit,
  nativeGitLines,
  objectsDirectory,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import {
  cacheWorkSettled,
  newObjects,
  ObjectOriginCache,
  parseManifest,
} from "./object-origin-cache.js";
import { type ObjectStore, PreconditionFailedError } from "./object-store.js";
import {
  compactObjectOrigin,
  type OriginCompactionInput,
  type OriginCompactionReport,
  reachedFrom,
} from "./origin-compaction.js";
import { absentObject, mapLimit } from "./origin-objects.js";
import { RefMovedError } from "./ref-moved-error.js";
import { InvalidRefNameError, isValidRefName } from "./ref-names.js";
import type {
  CommitInfo,
  DraftSupport,
  OriginOptions,
  OriginRepo,
  RemoteBackend,
} from "./types.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string): void {
  if (!UUID_RE.test(value)) {
    throw new Error(`Invalid UUID: ${value}`);
  }
}

const tracer = getTracer("@catamorphic/git");

const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * What a save may hold and still be stored as single objects: beyond
 * either, it is stored as one pack. Single objects need no Git and no disk
 * to read back, which is what drafts and small saves want; a pack is the
 * only form a large history can take.
 */
const SINGLE_OBJECTS_MAX = 512;
const SINGLE_OBJECTS_MAX_BYTES = 16 * 1024 * 1024;

/** Single objects written to the store at once. */
const WRITE_CONCURRENCY = 16;
const REF_RE = /^refs\/[A-Za-z0-9._/-]+$/;

function assertRefName(ref: string): void {
  if (!REF_RE.test(ref) || !isValidRefName(ref))
    throw new InvalidRefNameError(ref);
}

/**
 * Check that a store enforces the preconditions drafts rely on: a put with
 * `ifNoneMatch` on an existing key, and deletes with a stale or the current
 * `ifMatch`. Returns why it does not, or null when it does. The probe key
 * is removed afterwards.
 */
export async function probeConditionalWrites(input: {
  store: ObjectStore;
  key: string;
}): Promise<string | null> {
  const { store, key } = input;
  const refused = async (write: () => Promise<void>) =>
    write().then(
      () => false,
      (error: unknown) => {
        if (error instanceof PreconditionFailedError) return true;
        throw error;
      },
    );
  try {
    // A stale ETag the store itself issued: the one before an overwrite.
    await store.put(key, new TextEncoder().encode(`probe ${randomUUID()}`));
    const stale = await store.get(key);
    await store.put(key, new TextEncoder().encode(`probe ${randomUUID()}`));
    const entry = await store.get(key);
    if (!stale || !entry) return "the store did not keep a written object";
    if (stale.etag === entry.etag)
      return "the store kept an object's ETag when its content changed";
    if (
      !(await refused(() =>
        store.put(key, new TextEncoder().encode("again"), {
          ifNoneMatch: "*",
        }),
      ))
    )
      return "the store ignores If-None-Match on writes";
    if (
      !(await refused(() => store.delete(key, { ifMatch: stale.etag }))) ||
      !(await store.has(key))
    )
      return "the store ignores If-Match on deletes, so a draft could be deleted after another replica moved it";
    await store.delete(key, { ifMatch: entry.etag });
    if (await store.has(key))
      return "the store did not delete an object whose ETag matched";
    return null;
  } finally {
    await store.delete(key).catch(() => {});
  }
}

export interface ObjectRemoteBackendOpts {
  /**
   * Refs, pack descriptions and the records of where histories end: small
   * keys that need compare-and-swap. Git's own bytes are kept here too
   * unless `bytes` is given.
   */
  store: ObjectStore;
  /**
   * Where Git's bytes go (ADR 0376): single objects and the parts of
   * packs, in an S3-compatible bucket, say. A key it lacks is read from
   * `store` as well, where an origin written before this was set keeps
   * its bytes until {@link ObjectRemoteBackend.moveBytes} moves them.
   */
  bytes?: ObjectStore;
  /**
   * Key prefix so multiple catamorphic environments can share a bucket.
   * Project layout: `<keyPrefix><tenantId>/<projectId>/{repo.json,objects/,refs/}`.
   */
  keyPrefix?: string;
  /**
   * A folder on this machine for the packs of large histories (ADR 0356):
   * Git reads them there, and copies on this machine borrow from it. It is
   * a cache the store refills, never the only copy of anything, but it is
   * the host's to place: somewhere nothing else removes files from one by
   * one (not the system's temporary folder, which cleaners prune), and
   * that is deleted whole or not at all. Nothing is written there until an
   * origin holds a pack or lends its history to a copy.
   */
  cachePath: string;
}

/**
 * `RemoteBackend` storing each project's canonical bare repository directly
 * in a host-injected object store. S3 and Postgres backends share the same
 * immutable objects and conditional ref updates.
 *
 * Git objects are immutable and content-addressed, so they map cleanly onto
 * object storage: single objects for drafts and small saves, packs in parts
 * for large histories (ADR 0356). Ref updates use conditional PUTs
 * (`If-Match` / `If-None-Match`) for the compare-and-swap semantics
 * `OriginRepo.updateRef` requires. Buckets don't speak the git protocol, so
 * `getCloneSource` is not implemented and sandboxes receive file uploads
 * (same as `FsRemoteBackend`). See docs/decisions/0012 and 0356.
 */
export class ObjectRemoteBackend implements RemoteBackend {
  private readonly store: ObjectStore;
  /** `store` itself, or the bytes store reading `store` when it lacks a key. */
  private readonly bytes: ObjectStore;
  private readonly keyPrefix: string;
  private draftCheck: Promise<DraftSupport> | undefined;
  private readonly cachePath: string;
  /**
   * Replica memory (a): the refills of this machine's caches that chat
   * starts set going, by project, so each runs once and none is waited
   * for (ADR 0383). Lost with the process, the next start begins another.
   */
  private readonly warming = new Map<string, Promise<void>>();
  /** Aborted by {@link close}: stops this backend's work in its caches. */
  private readonly closing = new AbortController();

  constructor(opts: ObjectRemoteBackendOpts) {
    this.store = opts.store;
    this.bytes =
      opts.bytes && opts.bytes !== opts.store
        ? new FallbackObjectStore({ primary: opts.bytes, previous: opts.store })
        : opts.store;
    this.keyPrefix = opts.keyPrefix ?? "";
    this.cachePath = opts.cachePath;
  }

  /** Where this backend keeps its origins' packs on this machine. */
  private cacheDirectory(tenantId: string, projectId: string): Promise<string> {
    return Promise.resolve(path.join(this.cachePath, tenantId, projectId));
  }

  private cache(
    tenantId: string,
    projectId: string,
    signal?: AbortSignal,
  ): ObjectOriginCache {
    return new ObjectOriginCache({
      store: this.store,
      bytes: this.bytes,
      basePath: this.basePath(tenantId, projectId),
      directory: () => this.cacheDirectory(tenantId, projectId),
      ...(signal ? { signal } : {}),
      stop: this.closing.signal,
    });
  }

  private basePath(tenantId: string, projectId: string): string {
    assertUuid(tenantId);
    assertUuid(projectId);
    return `${this.keyPrefix}${tenantId}/${projectId}`;
  }

  private markerKey(tenantId: string, projectId: string): string {
    return `${this.basePath(tenantId, projectId)}/repo.json`;
  }

  async initRemote(tenantId: string, projectId: string): Promise<void> {
    const marker = new TextEncoder().encode(
      JSON.stringify({ createdAt: new Date().toISOString() }),
    );
    try {
      await this.store.put(this.markerKey(tenantId, projectId), marker, {
        ifNoneMatch: "*",
      });
    } catch (err) {
      // Already initialized — init is idempotent.
      if (!(err instanceof PreconditionFailedError)) throw err;
    }
  }

  async deleteRemote(tenantId: string, projectId: string): Promise<void> {
    if (this.bytes !== this.store)
      await this.bytes.deletePrefix(`${this.basePath(tenantId, projectId)}/`);
    await this.store.deletePrefix(`${this.basePath(tenantId, projectId)}/`);
    await this.cache(tenantId, projectId).remove();
  }

  async exists(tenantId: string, projectId: string): Promise<boolean> {
    return this.store.has(this.markerKey(tenantId, projectId));
  }

  /**
   * Drafts need conditional puts and deletes that the store really
   * enforces (ADR 0191). Some S3-compatible stores ignore `If-Match` on
   * DeleteObject, so the store is probed once per process before any draft
   * is written, and drafts are refused on a store that fails.
   */
  draftSupport(): Promise<DraftSupport> {
    this.draftCheck ??= probeConditionalWrites({
      store: this.store,
      key: `${this.keyPrefix}conformance/${randomUUID()}`,
    }).then(
      (failure): DraftSupport =>
        failure ? { supported: false, reason: failure } : { supported: true },
      (error: unknown) => {
        // A probe that could not run (a transient store error) is not an
        // answer: the next call probes again.
        this.draftCheck = undefined;
        throw error;
      },
    );
    return this.draftCheck;
  }

  async withOrigin<T>(
    tenantId: string,
    projectId: string,
    fn: (origin: OriginRepo) => Promise<T>,
    options?: OriginOptions,
  ): Promise<T> {
    const origin = this.origin(tenantId, projectId, options?.signal);
    try {
      return await fn(origin);
    } finally {
      // Whatever its saves took for stored, their refs have moved by now,
      // or never will.
      await origin.release();
    }
  }

  private origin(
    tenantId: string,
    projectId: string,
    signal?: AbortSignal,
  ): ObjectOriginRepo {
    return new ObjectOriginRepo({
      store: this.store,
      bytes: this.bytes,
      basePath: this.basePath(tenantId, projectId),
      cache: this.cache(tenantId, projectId, signal),
      ready: () => this.cacheReady(tenantId, projectId),
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * Whether this machine's cache holds the project's `main`, so a mirror
   * can borrow it with nothing to bring (ADR 0383). When it does not, or a
   * refill is under way here, one refill starts in the background, at most
   * one per project in this process, and the answer is no at once: a chat
   * start never waits for a cache to fill.
   */
  async readyToLend(tenantId: string, projectId: string): Promise<boolean> {
    const key = this.basePath(tenantId, projectId);
    if (this.warming.has(key)) return false;
    const origin = this.origin(tenantId, projectId);
    const main = await origin.resolveRef("refs/heads/main");
    const cache = this.cache(tenantId, projectId);
    if ((!main || (await cache.has(main))) && (await cache.upToDate()))
      return true;
    this.warm({ key, projectId, cache, main });
    return false;
  }

  /**
   * Whether a save may read this machine's copy of the origin (ADR 0383):
   * it holds `main` and is at the store's last compaction. A copy behind
   * the store is brought up to it in the background. One at the last
   * compaction that lacks `main` (an empty one, or one `main` moved past)
   * is filled by a chat's start ({@link readyToLend}) or a read that
   * misses, never by a save, which answers from the store alone.
   */
  private async cacheReady(
    tenantId: string,
    projectId: string,
  ): Promise<boolean> {
    const key = this.basePath(tenantId, projectId);
    if (this.warming.has(key)) return false;
    const cache = this.cache(tenantId, projectId);
    const main = await this.origin(tenantId, projectId).resolveRef(
      "refs/heads/main",
    );
    if (!(await cache.upToDate())) {
      this.warm({ key, projectId, cache, main });
      return false;
    }
    return !main || (await cache.has(main));
  }

  /**
   * Bring a copy up to the store's last compaction, read every listed
   * pack, and gather `main`: in the background, once per project in this
   * process, never by a chat's start.
   */
  private warm(input: {
    key: string;
    projectId: string;
    cache: ObjectOriginCache;
    main: string | null;
  }): void {
    const { key, cache, main } = input;
    if (this.warming.has(key) || this.closing.signal.aborted) return;
    const warm = (async () => {
      await cache.renew();
      await cache.refreshPacks();
      if (main) await cache.materialize(main);
    })()
      .catch((error: unknown) => {
        // Stopped by close: nothing failed.
        if (this.closing.signal.aborted) return;
        console.warn(
          `[catamorphic] Bringing the origin of project ${input.projectId} to this machine failed; the next chat start tries again`,
          error,
        );
      })
      .finally(() => this.warming.delete(key));
    this.warming.set(key, warm);
  }

  /**
   * Stop the work this backend set going in this machine's caches, and
   * wait until it has stopped (ADR 0383): the refills chat starts and
   * saves began, and every pack being read. A pack read part way is
   * removed, and what a cache holds stays whole. Nothing is written under
   * `cachePath` after this, and no refill starts again. For a host that is
   * shutting down: after it stops taking requests, before its store goes.
   */
  async close(): Promise<void> {
    this.closing.abort(new Error("The project origins were closed"));
    await Promise.allSettled([...this.warming.values()]);
    await cacheWorkSettled(this.cachePath);
    closeObjectReaders(this.cachePath);
  }

  /** The refill {@link readyToLend} started for a project, if one runs. */
  warmed(tenantId: string, projectId: string): Promise<void> {
    return (
      this.warming.get(this.basePath(tenantId, projectId)) ?? Promise.resolve()
    );
  }

  /**
   * Remove from the project's origin what no root reaches (ADR 0376):
   * one pack of everything every ref, every record of `main` and every
   * commit in `roots` reaches is written, the packs it replaces are taken
   * off the list and removed after a delay, and single objects and marks
   * older than the grace period go.
   */
  async compact(
    input: OriginCompactionInput & { tenantId: string; projectId: string },
  ): Promise<OriginCompactionReport> {
    const { tenantId, projectId, ...rest } = input;
    return withSpan(
      {
        tracer,
        name: "git.origin.compact",
        attributes: {
          "catamorphic.git.origin": "object-store",
          "catamorphic.project.id": projectId,
          "catamorphic.tenant.id": tenantId,
        },
      },
      async (span) => {
        const report = await compactObjectOrigin({
          ...rest,
          origin: this.origin(tenantId, projectId),
          cache: this.cache(tenantId, projectId),
          store: this.store,
          bytes: this.bytes,
          basePath: this.basePath(tenantId, projectId),
        });
        span.setAttribute("catamorphic.git.bytes_before", report.bytesBefore);
        span.setAttribute("catamorphic.git.bytes_after", report.bytesAfter);
        return report;
      },
    );
  }

  /**
   * Move the project's Git bytes that are still in `store` to the bytes
   * store (ADR 0376): each single object and pack part is copied, then,
   * once all are, removed from `store`. Run again, it finds what is left
   * and moves that; with no bytes store of its own it moves nothing.
   */
  async moveBytes(input: {
    tenantId: string;
    projectId: string;
  }): Promise<{ moved: number; bytes: number }> {
    const bytes = this.bytes;
    if (!(bytes instanceof FallbackObjectStore)) return { moved: 0, bytes: 0 };
    const base = this.basePath(input.tenantId, input.projectId);
    const left = [
      ...(await this.store.entries(`${base}/objects/`)),
      ...(await this.store.entries(`${base}/pack-parts/`)),
    ];
    let total = 0;
    await mapLimit(left, WRITE_CONCURRENCY, async (entry) => {
      const stored = await this.store.get(entry.key);
      if (!stored) return;
      await bytes.primary.put(entry.key, stored.data);
      total += stored.data.byteLength;
    });
    for (const entry of left) await this.store.delete(entry.key);
    return { moved: left.length, bytes: total };
  }
}

/**
 * `OriginRepo` over a key prefix in an object store:
 * - `objects/<sha>`: single git objects in wrapped form
 *   (`<type> <len>\0<content>`), so `sha1(body) == key` and every object is
 *   self-verifying.
 * - `packs/<pack>.json` and `pack-parts/<pack>/<number>`: packs, which a
 *   large history is stored as (ADR 0356). Git reads them from a cache on
 *   this machine.
 * - `refs/heads/<branch>`: the 40-char commit SHA as the body.
 * - `shallow/<sha>`: a commit recorded without its parents (ADR 0371).
 *   Written before the commit's objects, so whoever can read the commit
 *   can read that its history ends there. Deleted only once the commit's
 *   parents are stored, when a copy that holds them sends them.
 * - `followed/<sha>` and `history/<sha>`: the commits `main` stood on
 *   while it followed a code host. Looked up by id; no listing of refs
 *   reads them, however many there come to be.
 */
export class ObjectOriginRepo implements OriginRepo {
  private readonly store: ObjectStore;
  /** Where single objects are (ADR 0376); `store` unless set apart. */
  private readonly bytes: ObjectStore;
  private readonly basePath: string;
  private readonly cache: ObjectOriginCache;
  /** Synthetic identifier — this origin has no on-disk git directory. */
  readonly gitdir: string;
  /** The records of what this origin's saves took for stored (ADR 0376). */
  private readonly holdings: string[] = [];
  private readonly ready: (() => Promise<boolean>) | undefined;
  /** The caller's: what it stores stops when it aborts (ADR 0383). */
  private readonly signal: AbortSignal | undefined;

  constructor(opts: {
    store: ObjectStore;
    bytes?: ObjectStore;
    basePath: string;
    /** This origin's packs on this machine. */
    cache: ObjectOriginCache;
    /**
     * Whether {@link cache} is filled and up to the store, so a save may
     * read it; when not, it fills in the background (ADR 0383). Left out,
     * a save brings the cache up to the store itself first.
     */
    ready?: () => Promise<boolean>;
    signal?: AbortSignal;
  }) {
    this.store = opts.store;
    this.bytes = opts.bytes ?? opts.store;
    this.basePath = opts.basePath;
    this.gitdir = `objectstore://${opts.basePath}`;
    this.cache = opts.cache;
    this.ready = opts.ready;
    this.signal = opts.signal;
  }

  private refKey(ref: string): string {
    assertRefName(ref);
    return `${this.basePath}/${ref}`;
  }

  private objectKey(sha: string): string {
    if (!SHA_RE.test(sha)) {
      throw new Error(`Invalid object sha: ${sha}`);
    }
    return `${this.basePath}/objects/${sha}`;
  }

  async resolveRef(ref: string): Promise<string | null> {
    const entry = await this.store.get(this.refKey(ref));
    if (!entry) return null;
    const sha = new TextDecoder().decode(entry.data).trim();
    return SHA_RE.test(sha) ? sha : null;
  }

  async listRefs(prefix: string): Promise<{ ref: string; sha: string }[]> {
    const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
    assertRefName(normalized.slice(0, -1));
    const keys = await this.store.list(`${this.basePath}/${normalized}`);
    const entries = await Promise.all(
      keys.map(async (key) => {
        const ref = key.slice(this.basePath.length + 1);
        const sha = await this.resolveRef(ref);
        return sha ? { ref, sha } : null;
      }),
    );
    return entries.filter((entry) => entry !== null);
  }

  async updateRef(opts: {
    ref: string;
    sha: string;
    expected?: string | null;
  }): Promise<void> {
    const key = this.refKey(opts.ref);
    const body = new TextEncoder().encode(opts.sha);

    if (opts.expected === undefined) {
      await this.store.put(key, body);
      return;
    }

    const expected = opts.expected;
    const moved = async (): Promise<never> => {
      throw new RefMovedError({
        ref: opts.ref,
        expected,
        actual: await this.resolveRef(opts.ref),
      });
    };

    if (opts.expected === null) {
      try {
        await this.store.put(key, body, { ifNoneMatch: "*" });
      } catch (err) {
        if (err instanceof PreconditionFailedError) await moved();
        throw err;
      }
      return;
    }

    const currentEntry = await this.store.get(key);
    const currentSha = currentEntry
      ? new TextDecoder().decode(currentEntry.data).trim()
      : null;
    if (!currentEntry || currentSha !== opts.expected) {
      await moved();
      return;
    }
    try {
      await this.store.put(key, body, { ifMatch: currentEntry.etag });
    } catch (err) {
      if (err instanceof PreconditionFailedError) await moved();
      throw err;
    }
  }

  async deleteRef(input: { ref: string; expected?: string }): Promise<void> {
    const key = this.refKey(input.ref);
    if (input.expected === undefined) {
      await this.store.delete(key);
      return;
    }
    const entry = await this.store.get(key);
    const actual = entry ? new TextDecoder().decode(entry.data).trim() : null;
    const moved = () =>
      new RefMovedError({
        ref: input.ref,
        expected: input.expected ?? null,
        actual,
      });
    if (!entry || actual !== input.expected) throw moved();
    try {
      await this.store.delete(key, { ifMatch: entry.etag });
    } catch (err) {
      if (err instanceof PreconditionFailedError) throw moved();
      throw err;
    }
  }

  async isBoundary(commit: string): Promise<boolean> {
    if (!SHA_RE.test(commit)) return false;
    return this.store.has(this.cache.boundaryKey(commit));
  }

  private mainKey(kind: "followed" | "history", commit: string): string {
    if (!SHA_RE.test(commit)) throw new Error(`Invalid object sha: ${commit}`);
    return `${this.basePath}/${kind}/${commit}`;
  }

  async recordMain(input: {
    commit: string;
    history?: boolean;
  }): Promise<void> {
    const body = new TextEncoder().encode(input.commit);
    await this.store.put(this.mainKey("followed", input.commit), body);
    if (input.history)
      await this.store.put(this.mainKey("history", input.commit), body);
  }

  async wasMain(commit: string): Promise<boolean> {
    if (!SHA_RE.test(commit)) return false;
    return this.store.has(this.mainKey("followed", commit));
  }

  async mainHistories(): Promise<string[]> {
    const prefix = `${this.basePath}/history/`;
    return (await this.store.list(prefix))
      .map((key) => key.slice(prefix.length))
      .filter((commit) => SHA_RE.test(commit));
  }

  /**
   * Asked of Git in this machine's cache, once both commits are gathered
   * there: exact, and it ends where the recorded history does. A commit
   * the store does not hold is no one's ancestor.
   */
  async isAncestor(input: {
    ancestor: string;
    descendant: string;
  }): Promise<boolean> {
    if (!SHA_RE.test(input.ancestor) || !SHA_RE.test(input.descendant))
      return false;
    if (input.ancestor === input.descendant) return true;
    for (const sha of [input.descendant, input.ancestor]) {
      const object = await this.readObject(sha).catch(absentObject);
      if (object?.type !== "commit") return false;
    }
    await this.cache.materialize(input.descendant);
    return nativeGit(await this.cache.materialize(input.ancestor), [
      "merge-base",
      "--is-ancestor",
      input.ancestor,
      input.descendant,
    ]).then(
      () => true,
      (error: unknown) => {
        // Git said no; anything else is a failure, never an answer.
        if (error instanceof Error && "code" in error && error.code === 1)
          return false;
        throw error;
      },
    );
  }

  async hasObject(sha: string): Promise<boolean> {
    if (await this.cache.has(sha)) return true;
    if (await this.bytes.has(this.objectKey(sha))) return true;
    // Not a single object: it may be in a pack this machine lacks, or in
    // one another reader brought while this one looked. Whoever brought
    // it, the cache is asked again.
    await this.cache.refreshPacks();
    return this.cache.has(sha);
  }

  async readObject(
    sha: string,
    options?: { maxBytes?: number },
  ): Promise<{
    type: GitObjectType;
    data: Uint8Array;
  }> {
    const maxBytes = options?.maxBytes ?? OBJECT_MAX_BYTES;
    // A packed object's size is asked before it is read.
    const held = await this.cache.read(sha, maxBytes);
    if (held) return { type: held.type, data: held.data };
    const entry = await this.bytes.get(this.objectKey(sha));
    if (entry) {
      // A single object arrives whole: the store names no size first.
      if (entry.data.byteLength > maxBytes + 64)
        throw new ObjectTooLargeError(sha, null, maxBytes);
      return unwrapObject(entry.data);
    }
    // Not a single object: it may be in a pack this machine lacks, or in
    // one another reader brought while this one looked. Whoever brought
    // it, the cache is read again: only then is the object not here.
    await this.cache.refreshPacks();
    const packed = await this.cache.read(sha, maxBytes);
    if (packed) return { type: packed.type, data: packed.data };
    throw new ObjectNotFoundError(sha);
  }

  async writeObject(opts: {
    type: GitObjectType;
    data: Uint8Array;
  }): Promise<string> {
    const { wrapped, sha } = wrapObject(opts);
    // Written even when stored already (an overwrite is byte-identical by
    // construction): the write makes it new, so a compaction that found
    // nothing reaching it keeps it for its grace period, until the ref
    // this write is for moves (ADR 0376).
    await this.bytes.put(this.objectKey(sha), wrapped);
    return sha;
  }

  /**
   * Take `commit` and what it reaches from the repository at `repoPath`.
   * What the origin holds is read off its refs (the one about to move,
   * else `main`), never off single objects: a ref only ever moved to a
   * history stored whole. A few objects are stored one by one; anything
   * larger is one pack, built by Git and written in parts. Where that
   * repository's history ends at a boundary, this origin's does too: the
   * mark is stored first, then the objects.
   */
  async receive(input: {
    repoPath: string;
    commit: string;
    ref?: string;
  }): Promise<void> {
    if (!SHA_RE.test(input.commit))
      throw new Error(`Invalid object sha: ${input.commit}`);
    await withSpan(
      {
        tracer,
        name: "git.origin.receive",
        attributes: { "catamorphic.git.origin": "object-store" },
      },
      async (span) => {
        // What a save takes for stored is decided by the store's refs and
        // held until its ref moves, never by this cache (ADR 0376). A
        // cache that is empty, filling or behind the store is never waited
        // for: this save answers from the store alone, and stores again
        // what it cannot show a root reaches (ADR 0383).
        let cold = false;
        if (this.ready) cold = !(await this.ready());
        else await this.cache.renew();
        if (cold) span.setAttribute("catamorphic.git.cold", 1);
        await this.receiveOnce({ ...input, span, cold });
      },
    );
  }

  /**
   * Whether `commit` may be taken for stored (ADR 0376): a root reaches it.
   * It is held first, by a record every compaction reads after the refs,
   * so that a ref that reached it and goes before this save's own ref
   * moves leaves it kept. The record goes when this origin's `withOrigin`
   * ends, or, left by a save that stopped, with a compaction a grace
   * period on.
   */
  private async reliedOn(commit: string, cold: boolean): Promise<boolean> {
    const key = `${this.cache.holdingPrefix()}${randomUUID()}`;
    await this.store.put(key, new TextEncoder().encode(commit));
    if (await this.rootReaches(commit, cold)) {
      this.holdings.push(key);
      return true;
    }
    await this.store.delete(key);
    return false;
  }

  /** Remove the records of what this origin's saves took for stored. */
  async release(): Promise<void> {
    for (const key of this.holdings.splice(0))
      await this.store
        .delete(key)
        .catch((error: unknown) =>
          console.warn(
            "[catamorphic] A save's record of what it took for stored stays until a compaction removes it",
            error,
          ),
        );
  }

  private async receiveOnce(input: {
    repoPath: string;
    commit: string;
    ref?: string;
    span: { setAttribute(key: string, value: number): unknown };
    /** This machine's cache is not to be read: see {@link rootReaches}. */
    cold: boolean;
  }): Promise<void> {
    const { span } = input;
    const held = async (sha: string | null) =>
      sha !== null &&
      (await nativeGit(input.repoPath, [
        "cat-file",
        "-e",
        `${sha}^{commit}`,
      ]).then(
        () => true,
        () => false,
      ));
    const moving = input.ref ? await this.resolveRef(input.ref) : null;
    if (moving === input.commit) return;
    // What the ref already holds is the nearest thing stored; a ref
    // not stored yet is new work on top of `main`.
    const main =
      moving && (await held(moving))
        ? null
        : await this.resolveRef("refs/heads/main");
    const bases = [moving, main].filter((sha): sha is string => sha !== null);
    for (const sha of [...bases])
      if (!(await held(sha))) bases.splice(bases.indexOf(sha), 1);
    const pin = input.ref?.startsWith("refs/work/pins/") ?? false;
    if (input.cold && main && bases.includes(main) && pin) {
      const ends = await readBoundary(
        boundaryFileBeside(await objectsDirectory(input.repoPath)),
      );
      if (ends.has(main)) {
        const snapshot = await this.isBoundary(main);
        if (snapshot || (await this.wasMain(main)))
          await this.cache.seedSnapshot(input.repoPath, main, snapshot);
      }
    }
    // A commit first stored here as a snapshot that arrives now with
    // its parents stops being one, before anything above it is stored.
    const { cured, lone } = await this.cureBoundaries({
      pin,
      repoPath: input.repoPath,
      commit: input.commit,
      bases,
      cold: input.cold,
    }).catch((error: unknown) => {
      throw new Error(
        `Could not store the history of ${input.commit.slice(0, 12)}: ${gitErrorText(error)}`,
      );
    });
    if (cured.length + lone.length > 0)
      span.setAttribute("catamorphic.git.cured", cured.length + lone.length);
    if (main === input.commit) return;
    const stored = await this.storeRange({
      repoPath: input.repoPath,
      commit: input.commit,
      // A commit just made ordinary is stored with its history: what
      // stands on it is stored on it, as on any base. One whose mark
      // was all the store held is not a base: it is stored here.
      bases: [...bases.filter((sha) => !cured.includes(sha)), ...cured],
      // Even with main cached, another replica may have saved packs we
      // lack. A new mirror pin must never fetch them to prove its tip is
      // absent. Use the non-refilling reachability check (ADR 0383).
      cold: input.cold || pin,
    });
    // Stored now with its parents: its lone mark goes last.
    for (const commit of lone)
      await this.store.delete(this.cache.boundaryKey(commit));
    if (stored.objects > 0)
      span.setAttribute("catamorphic.git.objects", stored.objects);
    if (stored.packBytes === undefined) return;
    span.setAttribute("catamorphic.git.pack_bytes", stored.packBytes);
    if (input.ref === "refs/heads/main")
      await this.storeProgramSingly(input).catch((error: unknown) =>
        console.warn(
          `[catamorphic] Could not store the program of ${input.commit.slice(0, 12)} for reading without its pack`,
          error,
        ),
      );
  }

  /**
   * Whether a root of the origin reaches `commit`: a ref, `main` or a
   * commit `main` stood on (ADR 0371). The only history a save takes for
   * stored without storing it again, since every compaction keeps it (ADR
   * 0376). A commit the store does not hold is no root's, not even when a
   * ref names it. Asked of Git in this machine's cache, once for every
   * root: an ancestry, which no cache can answer wrongly.
   *
   * `cold`: the cache is empty, filling or behind the store, and is not
   * filled for this (ADR 0383). The answer comes from what the store and
   * the cache hold now: a commit held there that a ref names, or that one
   * the cache holds reaches. Anything else is no, and stored again.
   */
  private async rootReaches(commit: string, cold: boolean): Promise<boolean> {
    if (cold) return this.rootReachesCold(commit);
    const held = async (sha: string) =>
      (await this.readObject(sha).catch(absentObject))?.type === "commit";
    if (!(await held(commit))) return false;
    if (await this.wasMain(commit)) return true;
    const tips = await this.rootTips();
    if (tips.has(commit)) return true;
    const gathered: string[] = [];
    for (const tip of tips) {
      if (!(await held(tip))) continue;
      await this.cache.materialize(tip);
      gathered.push(tip);
    }
    if (gathered.length === 0) return false;
    return reachedFrom({
      directory: await this.cache.materialize(commit),
      commit,
      tips: gathered,
    });
  }

  /**
   * {@link rootReaches} on a copy that is empty, filling or behind the
   * store, which is never filled for it (ADR 0383). A commit marked as a
   * snapshot is stored again with its mark, which changes nothing. One
   * `main` stood on, or that a ref names, is reached: a compaction keeps
   * every ref's and record's commit whole, or stops. Otherwise, one that a
   * tip this copy holds reaches. Anything else is stored again, with a
   * mark where its history ends in the repository it comes from. A mark on
   * a commit the origin holds whole cuts nothing: no copy that holds its
   * parents applies it, and a compaction removes it.
   */
  private async rootReachesCold(commit: string): Promise<boolean> {
    if (await this.isBoundary(commit)) return false;
    if (await this.wasMain(commit)) return true;
    // A ref's own commit only where the store is seen to hold it: here, one
    // at a time, or as what a listed pack was built for. A ref that names a
    // commit the store lost is never taken for stored (ADR 0376).
    const here =
      (await this.cache.has(commit)) ||
      (await this.bytes.has(this.objectKey(commit)));
    const tips = await this.rootTips();
    if (tips.has(commit) && (here || (await this.packTip(commit)))) return true;
    if (!(await this.cache.has(commit))) return false;
    const gathered: string[] = [];
    for (const tip of tips) if (await this.cache.has(tip)) gathered.push(tip);
    if (gathered.length === 0) return false;
    return reachedFrom({
      directory: await this.cache.directory(),
      commit,
      tips: gathered,
    });
  }

  /** Whether a listed pack was built for `commit`, which it then holds. */
  private async packTip(commit: string): Promise<boolean> {
    const prefix = `${this.basePath}/packs/`;
    for (const key of await this.store.list(prefix)) {
      if (!key.endsWith(".json")) continue;
      const entry = await this.store.get(key);
      if (entry && parseManifest(entry.data).tip === commit) return true;
    }
    return false;
  }

  /** The commits every compaction keeps whole: refs, `main`, its records. */
  private async rootTips(): Promise<Set<string>> {
    const tips = new Set<string>();
    const main = await this.resolveRef("refs/heads/main");
    if (main) tips.add(main);
    for (const sha of await this.mainHistories()) tips.add(sha);
    for (const prefix of ["refs/heads/", "refs/sessions/", "refs/work/"])
      for (const { sha } of await this.listRefs(prefix)) tips.add(sha);
    return tips;
  }

  /**
   * Store `commit` and what it reaches from the repository at `repoPath`,
   * leaving out what `bases` reach there: marks first, then a few objects
   * one by one, or one pack. Answers how many objects it found to store,
   * and the pack's size when it stored one.
   */
  private async storeRange(input: {
    repoPath: string;
    commit: string;
    bases: readonly string[];
    cold: boolean;
  }): Promise<{ objects: number; packBytes?: number }> {
    const bases = [...input.bases];
    const boundary = await this.recordBoundary({
      repoPath: input.repoPath,
      commit: input.commit,
      bases,
      cold: input.cold,
    }).catch((error: unknown) => {
      throw new Error(
        `Could not read the history of ${input.commit.slice(0, 12)} to publish it: ${gitErrorText(error)}`,
      );
    });
    // A commit that ends the arriving history and that this origin
    // already holds, with its parents or as a snapshot, is a base too: it is left out of
    // what is stored, and a pack built on it says so, so whoever
    // installs the pack gathers that commit's own history first. Sent
    // again, it would sit in the pack without its parents and without
    // a mark.
    bases.push(...boundary.held);
    const range = { repoPath: input.repoPath, commit: input.commit, bases };
    const shallow = boundary.recorded;
    const objects: string[] = [];
    try {
      for await (const line of newObjects(range)) {
        objects.push(line.slice(0, 40));
        if (objects.length > SINGLE_OBJECTS_MAX) break;
      }
    } catch (error) {
      throw new Error(
        `Could not read the history of ${input.commit.slice(0, 12)} to publish it: ${gitErrorText(error)}`,
      );
    }
    if (objects.length === 0) return { objects: 0 };
    if (
      objects.length <= SINGLE_OBJECTS_MAX &&
      (await this.storeSingly({ repoPath: input.repoPath, objects }))
    )
      return { objects: objects.length };
    const { bytes } = await this.cache.uploadPack({ ...range, shallow });
    return { objects: objects.length, packBytes: bytes };
  }

  /**
   * Make ordinary the commits this origin stored as snapshots (with a
   * mark) that arrive now from a repository holding them with their
   * parents (ADR 0371): a pull request's head a reviewing chat stored
   * before its author's checkpoint arrived, or a `main` that followed a
   * chat's commit. Whether the sender holds the parents is asked of the
   * commit itself, not of the sender's `shallow` file, which may list the
   * commit because the sender borrowed that mark; such a line is dropped
   * there first. Each held commit's parents are stored first, as their
   * own range, and only then does its mark go: a stop in between leaves
   * the mark, and the objects already stored unreached and harmless. A
   * mark whose commit the store never received (a save that stopped after
   * its mark) is `lone`: the commit is no base, the arriving range stores
   * it with its parents, and its mark goes after that. Asked only when
   * the sending repository ends a history somewhere: one mark looked up
   * per arriving commit and per base.
   */
  private async cureBoundaries(input: {
    pin: boolean;
    repoPath: string;
    commit: string;
    bases: readonly string[];
    cold: boolean;
  }): Promise<{ cured: string[]; lone: string[] }> {
    const none = { cured: [], lone: [] };
    const ends = await readBoundary(
      boundaryFileBeside(await objectsDirectory(input.repoPath)),
    );
    if (ends.size === 0) return none;
    // A mirror may hold both parents of a merge from separate depth-one
    // fetches. A snapshot pin supplies no history to restore (ADR 0390).
    if (input.pin && ends.has(input.commit)) return none;
    const arriving: string[] = [];
    for await (const line of nativeGitLines({
      cwd: input.repoPath,
      args: ["rev-list", input.commit, "--not", ...input.bases],
    }))
      arriving.push(line.trim());
    // A base may be the commit (`main` taken from a chat by the code
    // host). Oldest first: a deeper one is whole before one on top of it.
    const marked: string[] = [];
    for (const commit of [...input.bases, ...arriving.reverse()])
      if (await this.isBoundary(commit)) marked.push(commit);
    if (marked.length === 0) return none;
    const parents = await heldParents({
      repoPath: input.repoPath,
      commits: marked,
      // A cold checkout can see main through its mirror without holding
      // main's parents. Require the sending copy to prove it has them
      // before removing a boundary that lets the next reader start.
      bases: input.cold
        ? []
        : input.bases.filter((sha) => !marked.includes(sha)),
    });
    if (parents.size === 0) return none;
    await forgetBoundary({
      repoPath: input.repoPath,
      commits: [...parents.keys()],
    });
    // What the walk to each one's parents may leave out: the bases that
    // stay as they are, and what is already made ordinary.
    const bases = input.bases.filter((sha) => !parents.has(sha));
    const cured: string[] = [];
    const lone: string[] = [];
    for (const commit of marked) {
      const of = parents.get(commit);
      if (!of) continue;
      // Only a commit a root reaches (a base is a ref's) is taken for
      // stored (ADR 0376). Any other is stored again, with its parents, by
      // the arriving range, and its mark goes after.
      if (
        !input.bases.includes(commit) &&
        !(await this.reliedOn(commit, input.cold))
      ) {
        lone.push(commit);
        continue;
      }
      for (const parent of of)
        await this.storeRange({
          repoPath: input.repoPath,
          commit: parent,
          bases: [...bases, ...cured],
          cold: input.cold,
        });
      await this.store.delete(this.cache.boundaryKey(commit));
      cured.push(commit);
    }
    return { cured, lone };
  }

  /**
   * Store the program of a commit of `main` that was stored as a pack one
   * object at a time as well: the commit, the root folder, and the
   * program's folder with everything in it. Single objects are read with
   * no pack and no disk, so a replica that has not fetched the pack (a
   * new one, or one just restarted) reads roles, workflows and apps at
   * once, and fetches the pack when a chat needs the repository's files.
   * A program too large to store that way is read from the pack as before.
   */
  private async storeProgramSingly(input: {
    repoPath: string;
    commit: string;
  }): Promise<void> {
    const objects = [
      input.commit,
      (
        await nativeGit(input.repoPath, [
          "rev-parse",
          "--verify",
          `${input.commit}^{tree}`,
        ])
      ).trim(),
    ];
    for await (const line of nativeGitLines({
      cwd: input.repoPath,
      args: [
        "ls-tree",
        "-r",
        "-t",
        "--end-of-options",
        input.commit,
        "--",
        PROJECT_WORKSPACE_ROOT,
      ],
    })) {
      const [, type, oid] = line.split("\t")[0]?.split(" ") ?? [];
      // A nested repository's commit is a link, not an object held here.
      if (oid && SHA_RE.test(oid) && type !== "commit") objects.push(oid);
      if (objects.length > SINGLE_OBJECTS_MAX) return;
    }
    await this.storeSingly({ repoPath: input.repoPath, objects });
  }

  /**
   * Store the marks of the commits about to arrive whose history ends in
   * the repository they come from, before any of their objects. A commit
   * this origin already holds keeps the history it was stored with: it is
   * never cut afterwards (another chat's commits may stand on it). Returns
   * the arriving commits that are boundary commits here and not yet stored
   * (`recorded`), and those this origin already holds, with their parents
   * or as a snapshot (`held`).
   */
  private async recordBoundary(input: {
    repoPath: string;
    commit: string;
    bases: readonly string[];
    cold: boolean;
  }): Promise<{ recorded: string[]; held: string[] }> {
    const ends = await readBoundary(
      boundaryFileBeside(await objectsDirectory(input.repoPath)),
    );
    if (ends.size === 0) return { recorded: [], held: [] };
    const arriving: string[] = [];
    for await (const line of nativeGitLines({
      cwd: input.repoPath,
      args: ["rev-list", input.commit, "--not", ...input.bases],
    }))
      if (ends.has(line.trim())) arriving.push(line.trim());
    const recorded: string[] = [];
    const held: string[] = [];
    for (const commit of arriving) {
      // A snapshot already stored is held as it was stored: a commit found
      // in the store is there with everything it reaches. Whether it is
      // stored is asked of the store; a commit stored with its history
      // (no mark) is asked of the cache, which `receive` keeps current.
      // Held as it was stored when a root reaches it: every compaction
      // keeps it. Otherwise stored again, whatever the store or a
      // replica's cache still holds (ADR 0376); a snapshot's mark is
      // written again, which keeps it until this save's ref has moved.
      if (await this.reliedOn(commit, input.cold)) held.push(commit);
      else {
        await this.store.put(
          this.cache.boundaryKey(commit),
          new TextEncoder().encode(commit),
        );
        recorded.push(commit);
      }
    }
    return { recorded, held };
  }

  /**
   * Store a few objects of the repository at `repoPath` one by one.
   * Returns false, having stored nothing, when together they are too large
   * for that. Commits are stored last, oldest first, each after the files
   * and folders it names: a commit found in the store is there with
   * everything it reaches, whatever stopped a save part way.
   */
  private async storeSingly(input: {
    repoPath: string;
    objects: readonly string[];
  }): Promise<boolean> {
    const commits: string[] = [];
    const others: string[] = [];
    const headers = await openObjectReader({
      gitdir: input.repoPath,
      contents: false,
    });
    try {
      let bytes = 0;
      for (const oid of input.objects) {
        const header = await headers.ask(oid);
        bytes += header?.size ?? 0;
        if (bytes > SINGLE_OBJECTS_MAX_BYTES) return false;
        (header?.type === "commit" ? commits : others).push(oid);
      }
    } finally {
      headers.stop();
    }
    const contents = await openObjectReader({
      gitdir: input.repoPath,
      contents: true,
    });
    const store = async (oid: string) => {
      this.signal?.throwIfAborted();
      const object = await contents.ask(oid);
      if (!object)
        throw new Error(`Object ${oid} is missing from the copy being saved`);
      const { wrapped, sha } = wrapObject(object);
      await this.bytes.put(this.objectKey(sha), wrapped);
    };
    try {
      await mapLimit(others, WRITE_CONCURRENCY, store);
      // Git lists commits newest first.
      for (const oid of commits.reverse()) await store(oid);
    } finally {
      contents.stop();
    }
    return true;
  }

  /**
   * Make `commit` and what it reaches readable in the repository at
   * `repoPath`. The history is first made whole in this machine's cache
   * (packs the store keeps, and single objects gathered into one); the
   * repository then borrows the cache's objects, or is sent what it lacks.
   */
  async send(input: {
    repoPath: string;
    commit: string;
    borrow?: boolean;
  }): Promise<void> {
    if (!SHA_RE.test(input.commit))
      throw new Error(`Invalid object sha: ${input.commit}`);
    await withSpan(
      {
        tracer,
        name: "git.origin.send",
        attributes: {
          "catamorphic.git.origin": "object-store",
          "catamorphic.git.borrow": input.borrow ?? false,
        },
      },
      async () => {
        // Borrowed from, or fetched from, the repository it was made
        // readable in.
        const directory = await this.cache.materialize(input.commit);
        let listed: Promise<string[]> | undefined;
        const whole = () => {
          listed ??= this.mainHistories();
          return listed;
        };
        await this.cache.reopenBelow({ commit: input.commit, whole });
        if (input.borrow) {
          await borrowObjects({
            repoPath: input.repoPath,
            objects: path.join(await fs.realpath(directory), "objects"),
            commits: [input.commit],
            whole,
          });
          return;
        }
        await nativeGit(
          input.repoPath,
          [
            "-c",
            "protocol.version=2",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--update-shallow",
            "--end-of-options",
            directory,
            input.commit,
          ],
          undefined,
          { timeoutMs: TRANSFER_TIMEOUT_MS },
        ).catch((error: unknown) => {
          throw new Error(
            `Could not copy ${input.commit.slice(0, 12)} from the project's origin: ${gitErrorText(error)}`,
          );
        });
      },
    );
  }

  async log(ref: string, maxCount = 50): Promise<CommitInfo[]> {
    const tip = await this.resolveRef(ref);
    if (!tip) return [];

    const commits: CommitInfo[] = [];
    const seen = new Set<string>();
    const queue: string[] = [tip];

    while (queue.length > 0 && commits.length < maxCount) {
      const sha = queue.shift();
      if (!sha || seen.has(sha)) continue;
      seen.add(sha);

      // A history ends where the origin holds no more of it; a read that
      // fails is thrown, never shown as a shorter history.
      const obj = await this.readObject(sha).catch(absentObject);
      if (obj?.type !== "commit") break;

      const commit = parseCommit(obj.data);
      // History recorded as a snapshot ends here: nothing before it was
      // copied, and nothing is looked for.
      const ends = await this.isBoundary(sha);
      commits.push({
        sha,
        message: commit.message,
        author: { name: commit.author.name, email: commit.author.email },
        timestamp: commit.author.timestamp,
        ...(ends ? { historyEnds: true } : {}),
      });
      if (!ends) queue.push(...commit.parents);
    }

    return commits.sort((a, b) => b.timestamp - a.timestamp);
  }
}
