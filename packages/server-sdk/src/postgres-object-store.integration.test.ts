import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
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
      const part = randomBytes(8 * 1024 * 1024 + 3);
      await store.put("origins/part", part);

      const read = await store.get("origins/part");

      expect(read?.data.byteLength).toBe(part.byteLength);
      expect(Buffer.from(read?.data ?? []).equals(Buffer.from(part))).toBe(
        true,
      );
      expect(read?.etag).toMatch(/^[0-9a-f-]{36}$/);
      expect(await store.get("origins/none")).toBeNull();
    });

    it("reads a random pack part whole under Bun, which the server runs on", async () => {
      // The same store, its module run by Bun against the same database.
      const script = `
        import { createHash, randomBytes } from "node:crypto";
        import { createDatabase } from "@catamorphic/db";
        import { PostgresObjectStore } from ${JSON.stringify(path.join(import.meta.dirname, "postgres-object-store.ts"))};
        const db = createDatabase({ connectionString: process.env.DATABASE_URL, schema: process.env.SCHEMA });
        const store = new PostgresObjectStore(db);
        const part = randomBytes(8 * 1024 * 1024);
        await store.put("origins/bun-part", part);
        const read = await store.get("origins/bun-part");
        const digest = (data) => createHash("sha256").update(data).digest("hex");
        console.log(JSON.stringify({ runtime: typeof Bun, same: digest(read.data) === digest(part), bytes: read.data.byteLength }));
        await db.destroy();
      `;
      const output = execFileSync("bun", ["--eval", script], {
        cwd: path.join(import.meta.dirname, ".."),
        env: { ...process.env, DATABASE_URL: connectionString, SCHEMA: schema },
        encoding: "utf8",
      });
      expect(JSON.parse(output.trim().split("\n").pop() ?? "{}")).toEqual({
        runtime: "object",
        same: true,
        bytes: 8 * 1024 * 1024,
      });
      const read = await store.get("origins/bun-part");
      expect(read?.data.byteLength).toBe(8 * 1024 * 1024);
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
