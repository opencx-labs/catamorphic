/**
 * Minimal object-storage contract the git origin needs. `S3ObjectStore` is
 * the production implementation; `InMemoryObjectStore` backs unit tests.
 *
 * Semantics implementations must honor:
 * - `put` with `ifNoneMatch: "*"` fails with {@link PreconditionFailedError}
 *   when the key already exists.
 * - `put` and `delete` with `ifMatch` fail with
 *   {@link PreconditionFailedError} when the key is missing or its ETag
 *   differs. ETags are opaque — callers only pass
 *   back values previously returned by `get`.
 */
/** A stored key, how large it is, and when it was last written. */
export interface StoredEntry {
  key: string;
  bytes: number;
  modified: Date;
}

export interface ObjectStore {
  /** Read an object, or null when the key does not exist. */
  get(key: string): Promise<{ data: Uint8Array; etag: string } | null>;
  /** Whether the key exists (no body transfer). */
  has(key: string): Promise<boolean>;
  put(
    key: string,
    data: Uint8Array,
    opts?: { ifMatch?: string; ifNoneMatch?: "*" },
  ): Promise<void>;
  /** List full keys under a prefix. */
  list(prefix: string): Promise<string[]>;
  /**
   * List the keys under a prefix with their sizes and when each was last
   * written. A `put` that overwrites a key, with the same bytes or not,
   * makes it new again: an origin's compaction keeps what was written
   * within its grace period (ADR 0376).
   */
  entries(prefix: string): Promise<StoredEntry[]>;
  /**
   * Delete exactly one key; a missing key is a no-op. With `ifMatch`, fails
   * with {@link PreconditionFailedError} when the key is missing or its ETag
   * differs.
   */
  delete(key: string, opts?: { ifMatch?: string }): Promise<void>;
  /**
   * Delete the key only if it was last written before `before`, checked as
   * it is deleted: a key written again since (a save that needs it) stays.
   * Answers whether it deleted. A compaction deletes only this way (ADR
   * 0376). A store that cannot check and delete in one step checks just
   * before it deletes.
   */
  deleteIfOlder(key: string, before: Date): Promise<boolean>;
  /** Delete every object under a prefix. */
  deletePrefix(prefix: string): Promise<void>;
}

/** A conditional `put` lost the race (HTTP 412 on S3-compatible stores). */
export class PreconditionFailedError extends Error {
  constructor(key: string) {
    super(`Conditional write failed for '${key}'`);
    this.name = "PreconditionFailedError";
  }
}
