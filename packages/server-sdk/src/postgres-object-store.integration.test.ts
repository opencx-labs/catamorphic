import { randomUUID } from "node:crypto";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresObjectStore } from "./postgres-object-store.js";

const connectionString = process.env.DATABASE_URL ?? "";

/** Every byte value, over and over: what a text round trip could garble. */
function bytes(length: number): Uint8Array {
  const data = new Uint8Array(length);
  for (let index = 0; index < length; index++) data[index] = index % 256;
  return data;
}

describe.skipIf(!connectionString)(
  "stored objects read from Postgres (ADR 0383)",
  () => {
    const schema = `objects_${randomUUID().replaceAll("-", "")}`;
    const db = createDatabase({ connectionString, schema });
    const store = new PostgresObjectStore(db);

    beforeAll(async () => {
      await migrateToLatest({ db, schema });
    });

    afterAll(async () => {
      await db.schema.dropSchema(schema).cascade().execute();
      await db.destroy();
    });

    it("reads a pack part whole, every byte as it was written", async () => {
      const part = bytes(8 * 1024 * 1024 + 3);
      await store.put("origins/part", part);

      const read = await store.get("origins/part");

      expect(read?.data.byteLength).toBe(part.byteLength);
      expect(Buffer.from(read?.data ?? []).equals(Buffer.from(part))).toBe(
        true,
      );
      expect(read?.etag).toMatch(/^[0-9a-f-]{36}$/);
      expect(await store.get("origins/none")).toBeNull();
    });

    it("hands each read memory of its own, small objects too", async () => {
      await store.put("origins/a", bytes(40));
      await store.put("origins/b", new Uint8Array(40).fill(7));

      const first = await store.get("origins/a");
      const second = await store.get("origins/b");
      const again = await store.get("origins/a");

      expect(first?.data.buffer.byteLength).toBe(40);
      expect(second?.data[1]).toBe(7);
      if (first) first.data[1] = 99;
      expect(again?.data[1]).toBe(1);
    });
  },
);
