import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql } from "kysely";
import { afterAll, describe, expect, it } from "vitest";
import { migrateToLatest } from "../migrate.js";

/*
 * Migration 110 (ADR 0372): a cache fill is no longer work of its own. What
 * the old queue held never runs, and the Allocations its fills held are
 * given back, so each machine's cleanup destroys their sandboxes and frees
 * their reservations.
 */

const schema = "fills_while_preparing_migration";
const FROM_110 = fs
  .readdirSync(path.join(import.meta.dirname, "../../migrations"))
  .filter((name) => name.endsWith(".sql") && name >= "110")
  .sort();
const pglite = new PGlite({ extensions: { pgcrypto } });
const db = new Kysely<unknown>({ dialect: new PGliteDialect({ pglite }) });

afterAll(async () => {
  await db.destroy();
});

const tenantId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const fills = {
  running: "33333333-3333-4333-8333-333333333331",
  queued: "33333333-3333-4333-8333-333333333332",
  done: "33333333-3333-4333-8333-333333333333",
};
const allocations = {
  running: "44444444-4444-4444-8444-444444444441",
  queued: "44444444-4444-4444-8444-444444444442",
  chat: "44444444-4444-4444-8444-444444444443",
};

describe("migration 110", () => {
  it("gives back what the old fill queue's Allocations held, and nothing else", {
    timeout: 120_000,
  }, async () => {
    await sql.raw(`CREATE SCHEMA IF NOT EXISTS ${schema}`).execute(db);
    await pglite.exec(
      `CREATE TABLE ${schema}._migrations (id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());
       INSERT INTO ${schema}._migrations (name) VALUES ${FROM_110.map((name) => `('${name}')`).join(", ")};`,
    );
    await migrateToLatest({ db, schema });
    const run = async (statement: string) => {
      await pglite.exec(`SET search_path TO ${schema}`);
      return pglite.query(statement);
    };
    await run(`INSERT INTO tenants (id, name) VALUES ('${tenantId}', 'T')`);
    await run(
      `INSERT INTO projects (id, tenant_id, name) VALUES ('${projectId}', '${tenantId}', 'P')`,
    );
    await run(`INSERT INTO worker_nodes (id, tenant_id, authority_id, descriptor, lease_token, lease_expires_at)
               VALUES ('worker.review-1', '${tenantId}', 'a', '{}', gen_random_uuid(), now())`);
    await run(`INSERT INTO environment_cache_fills (id, tenant_id, project_id, environment_name, cache_name, worker_node_id, reason, status, generation)
               VALUES ('${fills.running}', '${tenantId}', '${projectId}', 'review', 'pnpm', 'worker.review-1', 'first-use', 'running', 1),
                      ('${fills.queued}', '${tenantId}', '${projectId}', 'review', 'pnpm', 'worker.review-1', 'requested', 'queued', NULL),
                      ('${fills.done}', '${tenantId}', '${projectId}', 'review', 'pnpm', 'worker.review-1', 'first-use', 'succeeded', 2)`);
    const allocation = (id: string, root: string) =>
      `('${id}', '${tenantId}', '${projectId}', 'review', 'worker.review-1', 'agent', '${root}', 'worker.review-1', '{}')`;
    await run(`INSERT INTO execution_allocations (id, tenant_id, project_id, environment_name, binding_id, workload_kind, root_workload_id, worker_node_id, policy_snapshot)
               VALUES ${allocation(allocations.running, fills.running)},
                      ${allocation(allocations.queued, fills.queued)},
                      ${allocation(allocations.chat, "55555555-5555-4555-8555-555555555555")}`);

    await run(`DELETE FROM _migrations WHERE name >= '110'`);
    await migrateToLatest({ db, schema });

    const held = await run(
      "SELECT id, status, release_reason FROM execution_allocations ORDER BY id",
    );
    expect(held.rows).toEqual([
      {
        id: allocations.running,
        status: "released",
        release_reason: "retired",
      },
      { id: allocations.queued, status: "released", release_reason: "retired" },
      { id: allocations.chat, status: "active", release_reason: null },
    ]);
    const rows = await run(
      "SELECT id, status, reason, filled_at IS NOT NULL AS filled FROM environment_cache_fills ORDER BY id",
    );
    expect(rows.rows).toEqual([
      { id: fills.running, status: "failed", reason: "chat", filled: false },
      { id: fills.done, status: "succeeded", reason: "chat", filled: false },
    ]);
  });
});
