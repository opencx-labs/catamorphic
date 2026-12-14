import { createHash } from "node:crypto";
import {
  type ObjectStore,
  PreconditionFailedError,
  type StoredEntry,
} from "./object-store.js";

/**
 * In-memory `ObjectStore` mirroring S3 conditional-write semantics. Intended
 * for unit tests (both catamorphic's and host apps'). `now` sets the time
 * a write is recorded at, so a test can age what it wrote.
 */
export class InMemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<
    string,
    { data: Uint8Array; etag: string; modified: number }
  >();
  private readonly now: () => number;

  constructor(opts?: { now?: () => number }) {
    this.now = opts?.now ?? Date.now;
  }

  async get(key: string): Promise<{ data: Uint8Array; etag: string } | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    return { data: entry.data.slice(), etag: entry.etag };
  }

  async has(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async put(
    key: string,
    data: Uint8Array,
    opts?: { ifMatch?: string; ifNoneMatch?: "*" },
  ): Promise<void> {
    const current = this.objects.get(key);
    if (opts?.ifNoneMatch === "*" && current) {
      throw new PreconditionFailedError(key);
    }
    if (opts?.ifMatch !== undefined) {
      if (!current || current.etag !== opts.ifMatch) {
        throw new PreconditionFailedError(key);
      }
    }
    const etag = `"${createHash("md5").update(data).digest("hex")}"`;
    this.objects.set(key, { data: data.slice(), etag, modified: this.now() });
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }

  async entries(prefix: string): Promise<StoredEntry[]> {
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, entry]) => ({
        key,
        bytes: entry.data.byteLength,
        modified: new Date(entry.modified),
      }));
  }

  async delete(key: string, opts?: { ifMatch?: string }): Promise<void> {
    if (
      opts?.ifMatch !== undefined &&
      this.objects.get(key)?.etag !== opts.ifMatch
    )
      throw new PreconditionFailedError(key);
    this.objects.delete(key);
  }

  async deleteIfOlder(key: string, before: Date): Promise<boolean> {
    const entry = this.objects.get(key);
    if (!entry || entry.modified >= before.getTime()) return false;
    this.objects.delete(key);
    return true;
  }

  async deletePrefix(prefix: string): Promise<void> {
    for (const key of await this.list(prefix)) {
      this.objects.delete(key);
    }
  }
}
