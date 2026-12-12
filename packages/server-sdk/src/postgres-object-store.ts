import { randomUUID } from "node:crypto";
import type { DB } from "@catamorphic/db";
import {
  type ObjectStore,
  PreconditionFailedError,
  type StoredEntry,
} from "@catamorphic/git";
import { getTracer, withSpan } from "@catamorphic/otel";
import { type Kysely, sql } from "kysely";

const tracer = getTracer("@catamorphic/server-sdk");

/**
 * `bytes` in memory of its own: Node hands a small decoded buffer out of a
 * pool it shares, whose other bytes are not this object's.
 */
function ownBytes(bytes: Buffer): Uint8Array {
  return bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength
    ? bytes
    : new Uint8Array(bytes);
}

/** Shared binary storage with atomic compare-and-swap, supplied by the host. */
export class PostgresObjectStore implements ObjectStore {
  constructor(private readonly db: Kysely<DB>) {}

  /**
   * One stored object, read as base64 text (ADR 0383): node-postgres reads
   * no binary results, and a part of a pack sent as base64 is a third
   * smaller than as hex, decoded in one native step. Postgres breaks base64
   * into lines, so the runtime sizes its buffer for the text and copies
   * the bytes once into one of their own size: an 8 MiB part holds about
   * 30 MB while it is read (the text, then the two buffers), against about
   * 48 MB as hex.
   */
  async get(key: string): Promise<{ data: Uint8Array; etag: string } | null> {
    const row = await this.db
      .selectFrom("stored_objects")
      .select([sql<string>`encode(data, 'base64')`.as("data"), "etag"])
      .where("key", "=", key)
      .executeTakeFirst();
    return row
      ? { data: ownBytes(Buffer.from(row.data, "base64")), etag: row.etag }
      : null;
  }

  async has(key: string): Promise<boolean> {
    return Boolean(
      await this.db
        .selectFrom("stored_objects")
        .select("key")
        .where("key", "=", key)
        .executeTakeFirst(),
    );
  }

  async put(
    key: string,
    data: Uint8Array,
    opts?: { ifMatch?: string; ifNoneMatch?: "*" },
  ): Promise<void> {
    if (opts?.ifMatch !== undefined && opts.ifNoneMatch !== undefined) {
      throw new Error("Use one object write precondition");
    }
    await withSpan(
      {
        tracer,
        name: "storage.object.put",
        attributes: {
          "catamorphic.storage.bytes": data.byteLength,
        },
      },
      async () => {
        const values = {
          data: Buffer.from(data),
          etag: randomUUID(),
          updated_at: new Date(),
        };
        if (opts?.ifMatch !== undefined) {
          const changed = await this.db
            .updateTable("stored_objects")
            .set(values)
            .where("key", "=", key)
            .where("etag", "=", opts.ifMatch)
            .returning("key")
            .executeTakeFirst();
          if (!changed) throw new PreconditionFailedError(key);
          return;
        }
        const changed = await this.db
          .insertInto("stored_objects")
          .values({ key, ...values })
          .onConflict((oc) =>
            opts?.ifNoneMatch === "*"
              ? oc.column("key").doNothing()
              : oc.column("key").doUpdateSet(values),
          )
          .returning("key")
          .executeTakeFirst();
        if (!changed) throw new PreconditionFailedError(key);
      },
    );
  }

  async list(prefix: string): Promise<string[]> {
    return (
      await this.db
        .selectFrom("stored_objects")
        .select("key")
        .where(sql<boolean>`starts_with(key, ${prefix})`)
        .orderBy("key")
        .execute()
    ).map((row) => row.key);
  }

  async entries(prefix: string): Promise<StoredEntry[]> {
    return (
      await this.db
        .selectFrom("stored_objects")
        .select([
          "key",
          "updated_at",
          sql<number>`octet_length(data)`.as("bytes"),
        ])
        .where(sql<boolean>`starts_with(key, ${prefix})`)
        .orderBy("key")
        .execute()
    ).map((row) => ({
      key: row.key,
      bytes: Number(row.bytes),
      modified: new Date(row.updated_at),
    }));
  }

  async delete(key: string, opts?: { ifMatch?: string }): Promise<void> {
    if (opts?.ifMatch === undefined) {
      await this.db
        .deleteFrom("stored_objects")
        .where("key", "=", key)
        .execute();
      return;
    }
    const deleted = await this.db
      .deleteFrom("stored_objects")
      .where("key", "=", key)
      .where("etag", "=", opts.ifMatch)
      .returning("key")
      .executeTakeFirst();
    if (!deleted) throw new PreconditionFailedError(key);
  }

  async deleteIfOlder(key: string, before: Date): Promise<boolean> {
    const deleted = await this.db
      .deleteFrom("stored_objects")
      .where("key", "=", key)
      .where("updated_at", "<", before)
      .returning("key")
      .executeTakeFirst();
    return Boolean(deleted);
  }

  async deletePrefix(prefix: string): Promise<void> {
    await this.db
      .deleteFrom("stored_objects")
      .where(sql<boolean>`starts_with(key, ${prefix})`)
      .execute();
  }
}
