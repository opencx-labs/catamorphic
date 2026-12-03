import { randomUUID } from "node:crypto";
import path from "node:path";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  type GitObjectType,
  parseCommit,
  unwrapObject,
  wrapObject,
} from "./git-object-codec.js";
import {
  OBJECT_MAX_BYTES,
  ObjectNotFoundError,
  ObjectTooLargeError,
  openObjectReader,
} from "./git-objects.js";
import {
  borrowObjects,
  gitErrorText,
  nativeGit,
  nativeGitLines,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import { ObjectOriginCache } from "./object-origin-cache.js";
import { type ObjectStore, PreconditionFailedError } from "./object-store.js";
import { absentObject, mapLimit } from "./origin-objects.js";
import { RefMovedError } from "./ref-moved-error.js";
import { InvalidRefNameError, isValidRefName } from "./ref-names.js";
import type {
  CommitInfo,
  DraftSupport,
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
  store: ObjectStore;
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
  private readonly keyPrefix: string;
  private draftCheck: Promise<DraftSupport> | undefined;
  private readonly cachePath: string;

  constructor(opts: ObjectRemoteBackendOpts) {
    this.store = opts.store;
    this.keyPrefix = opts.keyPrefix ?? "";
    this.cachePath = opts.cachePath;
  }

  /** Where this backend keeps its origins' packs on this machine. */
  private cacheDirectory(tenantId: string, projectId: string): Promise<string> {
    return Promise.resolve(path.join(this.cachePath, tenantId, projectId));
  }

  private cache(tenantId: string, projectId: string): ObjectOriginCache {
    return new ObjectOriginCache({
      store: this.store,
      basePath: this.basePath(tenantId, projectId),
      directory: () => this.cacheDirectory(tenantId, projectId),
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
  ): Promise<T> {
    return fn(
      new ObjectOriginRepo({
        store: this.store,
        basePath: this.basePath(tenantId, projectId),
        cache: this.cache(tenantId, projectId),
      }),
    );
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
 */
export class ObjectOriginRepo implements OriginRepo {
  private readonly store: ObjectStore;
  private readonly basePath: string;
  private readonly cache: ObjectOriginCache;
  /** Synthetic identifier — this origin has no on-disk git directory. */
  readonly gitdir: string;

  constructor(opts: {
    store: ObjectStore;
    basePath: string;
    /** This origin's packs on this machine. */
    cache: ObjectOriginCache;
  }) {
    this.store = opts.store;
    this.basePath = opts.basePath;
    this.gitdir = `objectstore://${opts.basePath}`;
    this.cache = opts.cache;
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

  async hasObject(sha: string): Promise<boolean> {
    if (await this.cache.has(sha)) return true;
    if (await this.store.has(this.objectKey(sha))) return true;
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
    const entry = await this.store.get(this.objectKey(sha));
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
    // Objects are immutable and content-addressed; skip the PUT when the
    // object is already stored, otherwise write unconditionally (an
    // overwrite is byte-identical by construction).
    if (!(await this.store.has(this.objectKey(sha)))) {
      await this.store.put(this.objectKey(sha), wrapped);
    }
    return sha;
  }

  /**
   * Take `commit` and what it reaches from the repository at `repoPath`.
   * What the origin holds is read off its refs (the one about to move, and
   * `main`), never off single objects: a ref only ever moved to a history
   * stored whole. A few objects are stored one by one; anything larger is
   * one pack, built by Git and written in parts.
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
        const stored = [
          ...new Set(
            (
              await Promise.all(
                [...(input.ref ? [input.ref] : []), "refs/heads/main"].map(
                  (ref) => this.resolveRef(ref),
                ),
              )
            ).filter((sha) => sha !== null),
          ),
        ];
        if (stored.includes(input.commit)) return;
        const bases: string[] = [];
        for (const sha of stored)
          if (
            await nativeGit(input.repoPath, [
              "cat-file",
              "-e",
              `${sha}^{commit}`,
            ]).then(
              () => true,
              () => false,
            )
          )
            bases.push(sha);
        const objects: string[] = [];
        try {
          for await (const line of nativeGitLines({
            cwd: input.repoPath,
            args: ["rev-list", "--objects", input.commit, "--not", ...bases],
          })) {
            objects.push(line.slice(0, 40));
            if (objects.length > SINGLE_OBJECTS_MAX) break;
          }
        } catch (error) {
          throw new Error(
            `Could not read the history of ${input.commit.slice(0, 12)} to publish it: ${gitErrorText(error)}`,
          );
        }
        if (objects.length === 0) return;
        if (
          objects.length <= SINGLE_OBJECTS_MAX &&
          (await this.storeSingly({ repoPath: input.repoPath, objects }))
        ) {
          span.setAttribute("catamorphic.git.objects", objects.length);
          return;
        }
        const { bytes } = await this.cache.uploadPack({
          repoPath: input.repoPath,
          commit: input.commit,
          bases,
        });
        span.setAttribute("catamorphic.git.pack_bytes", bytes);
      },
    );
  }

  /**
   * Store a few objects of the repository at `repoPath` one by one.
   * Returns false, having stored nothing, when together they are too large
   * for that.
   */
  private async storeSingly(input: {
    repoPath: string;
    objects: readonly string[];
  }): Promise<boolean> {
    const headers = await openObjectReader({
      gitdir: input.repoPath,
      contents: false,
    });
    try {
      let bytes = 0;
      for (const oid of input.objects) {
        bytes += (await headers.ask(oid))?.size ?? 0;
        if (bytes > SINGLE_OBJECTS_MAX_BYTES) return false;
      }
    } finally {
      headers.stop();
    }
    const contents = await openObjectReader({
      gitdir: input.repoPath,
      contents: true,
    });
    try {
      await mapLimit(input.objects, WRITE_CONCURRENCY, async (oid) => {
        const object = await contents.ask(oid);
        if (!object)
          throw new Error(`Object ${oid} is missing from the copy being saved`);
        const { wrapped, sha } = wrapObject(object);
        await this.store.put(this.objectKey(sha), wrapped);
      });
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
        await this.cache.materialize(input.commit);
        if (input.borrow) {
          await borrowObjects({
            repoPath: input.repoPath,
            objects: await this.cache.objects(),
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
            "--end-of-options",
            await this.cache.directory(),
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
      commits.push({
        sha,
        message: commit.message,
        author: { name: commit.author.name, email: commit.author.email },
        timestamp: commit.author.timestamp,
      });
      queue.push(...commit.parents);
    }

    return commits.sort((a, b) => b.timestamp - a.timestamp);
  }
}
