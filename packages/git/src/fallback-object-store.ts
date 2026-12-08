import type { ObjectStore, StoredEntry } from "./object-store.js";

/**
 * Where an object-store origin keeps Git's bytes once they have a store of
 * their own (ADR 0376): written to `primary`, and read from `previous` too
 * when `primary` lacks them, where an origin written before the bytes store
 * was configured keeps its bytes until they are moved. Deletes reach both.
 * Only immutable, content-addressed keys go through it, so it needs none of
 * the conditional writes refs do.
 */
export class FallbackObjectStore implements ObjectStore {
  readonly primary: ObjectStore;
  readonly previous: ObjectStore;

  constructor(opts: { primary: ObjectStore; previous: ObjectStore }) {
    this.primary = opts.primary;
    this.previous = opts.previous;
  }

  async get(key: string): Promise<{ data: Uint8Array; etag: string } | null> {
    return (await this.primary.get(key)) ?? this.previous.get(key);
  }

  async has(key: string): Promise<boolean> {
    return (await this.primary.has(key)) || this.previous.has(key);
  }

  put(
    key: string,
    data: Uint8Array,
    opts?: { ifMatch?: string; ifNoneMatch?: "*" },
  ): Promise<void> {
    return this.primary.put(key, data, opts);
  }

  async list(prefix: string): Promise<string[]> {
    const [primary, previous] = await Promise.all([
      this.primary.list(prefix),
      this.previous.list(prefix),
    ]);
    return [...new Set([...primary, ...previous])].sort();
  }

  async entries(prefix: string): Promise<StoredEntry[]> {
    const [primary, previous] = await Promise.all([
      this.primary.entries(prefix),
      this.previous.entries(prefix),
    ]);
    // A key in both is as new as its newest write.
    const newest = new Map<string, StoredEntry>();
    for (const entry of [...previous, ...primary]) {
      const known = newest.get(entry.key);
      if (!known || known.modified < entry.modified)
        newest.set(entry.key, entry);
    }
    return [...newest.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  async delete(key: string): Promise<void> {
    await this.primary.delete(key);
    await this.previous.delete(key);
  }

  async deleteIfOlder(key: string, before: Date): Promise<boolean> {
    const primary = await this.primary.deleteIfOlder(key, before);
    const previous = await this.previous.deleteIfOlder(key, before);
    return primary || previous;
  }

  async deletePrefix(prefix: string): Promise<void> {
    await this.primary.deletePrefix(prefix);
    await this.previous.deletePrefix(prefix);
  }
}
