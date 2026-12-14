import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_SCHEMA } from "../config.js";
import type { DB } from "../generated/db.js";
import { migrateToLatest } from "../migrate.js";
import { splitSqlStatements } from "../split-sql.js";

/**
 * Guards PGlite compatibility for embedded hosts (the desktop app): every
 * migration must apply on PGlite, not just full Postgres. PGlite is
 * single-connection and speaks the extended protocol, so multi-command
 * strings and unavailable extensions surface here first.
 */

// One shared wasm instance for the whole file: booting PGlite is expensive
// and doing it per-test starves sibling packages' timing-sensitive tests
// when the monorepo suite runs in parallel.
const pglite = new PGlite({ extensions: { pgcrypto } });
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(DEFAULT_SCHEMA)],
});

afterAll(async () => {
  await db.destroy();
});

// PGlite is wasm: instance boot plus the full schema baseline can exceed the
// default 5s timeout when the whole monorepo suite runs in parallel.
const PGLITE_TIMEOUT = 60_000;

describe("PGlite migrations", () => {
  it("refuses a plaintext secret upgrade without discarding the value", async () => {
    await sql.raw("CREATE SCHEMA secret_storage_upgrade").execute(db);
    await sql
      .raw(`CREATE TABLE secret_storage_upgrade.project_secrets (
      value text,
      credential_ref text,
      CONSTRAINT chk_project_secret_storage CHECK ((value IS NULL) <> (credential_ref IS NULL))
    )`)
      .execute(db);
    await sql`INSERT INTO secret_storage_upgrade.project_secrets (value) VALUES (${"plaintext-before-upgrade"})`.execute(
      db,
    );
    const migration = fs.readFileSync(
      path.join(
        import.meta.dirname,
        "../../migrations/069_encrypted_project_secrets_only.sql",
      ),
      "utf8",
    );
    const apply = () =>
      db.transaction().execute(async (trx) => {
        await sql
          .raw("SET LOCAL search_path TO secret_storage_upgrade")
          .execute(trx);
        for (const statement of splitSqlStatements(migration))
          await sql.raw(statement).execute(trx);
      });
    await expect(apply()).rejects.toThrow();
    const preserved = await sql<{
      value: string;
    }>`SELECT value FROM secret_storage_upgrade.project_secrets`.execute(db);
    expect(preserved.rows).toEqual([{ value: "plaintext-before-upgrade" }]);
    await sql`UPDATE secret_storage_upgrade.project_secrets SET value = null, credential_ref = ${"sealed-reference"}`.execute(
      db,
    );
    await apply();
    const sealed = await sql<{
      credential_ref: string;
    }>`SELECT * FROM secret_storage_upgrade.project_secrets`.execute(db);
    expect(sealed.rows).toEqual([{ credential_ref: "sealed-reference" }]);
  });
  it("applies the schema baseline on an in-memory PGlite", {
    timeout: PGLITE_TIMEOUT,
  }, async () => {
    const result = await migrateToLatest({ db });
    expect(result.schema).toBe(DEFAULT_SCHEMA);
    expect(result.applied).toEqual([
      "001_initial.sql",
      "002_workflow_enablements.sql",
      "003_agent_session_attention.sql",
      "004_agent_session_source.sql",
      "005_agent_subsessions.sql",
      "006_agent_session_model.sql",
      "007_agent_execution_progress.sql",
      "008_allocation_workspaces.sql",
      "009_worker_nodes.sql",
      "010_object_storage.sql",
      "011_client_runners.sql",
      "012_client_runner_workspace.sql",
      "013_workspace_capacity.sql",
      "014_watcher_retirement.sql",
      "015_session_artifacts.sql",
      "016_app_icons.sql",
      "017_session_workflow_events.sql",
      "018_session_actions.sql",
      "019_project_automations.sql",
      "020_single_secret_stage.sql",
      "021_work_host_tables.sql",
      "022_work_company_identity.sql",
      "023_sealed_project_secrets.sql",
      "024_remote_workers.sql",
      "025_work_shares.sql",
      "026_remote_ownership.sql",
      "027_committed_connection_bindings.sql",
      "028_keyed_chat_lifecycle.sql",
      "029_trigger_filters.sql",
      "030_client_runner_processes.sql",
      "031_session_approvers.sql",
      "032_personal_connections.sql",
      "033_session_workspaces_and_sandbox_grants.sql",
      "034_session_event_keys.sql",
      "035_model_usage.sql",
      "036_project_remote_divergence.sql",
      "037_work_github_app_registrations.sql",
      "038_personal_environments.sql",
      "039_client_runner_capabilities.sql",
      "040_remote_operations.sql",
      "041_disposable_worker_nodes.sql",
      "043_worker_owned_leases.sql",
      "044_no_replica_memory_state.sql",
      "045_agent_session_log.sql",
      "046_session_rewind.sql",
      "047_session_log_reference_indexes.sql",
      "048_machine_classes_and_pools.sql",
      "049_member_secret_values.sql",
      "050_executor_keys.sql",
      "051_workspace_setup_and_volumes.sql",
      "052_session_terminals.sql",
      "053_directory_events.sql",
      "054_directory_announcements.sql",
      "055_session_secrets_held.sql",
      "056_session_workspace_use.sql",
      "057_worker_rotation_order.sql",
      "058_machine_teardown_and_rule_failures.sql",
      "059_sealed_receipts.sql",
      "060_session_harness.sql",
      "061_session_input_kinds.sql",
      "062_typed_deliveries.sql",
      "063_native_state_verbatim.sql",
      "064_session_metadata.sql",
      "065_imported_sessions.sql",
      "066_placement_waits.sql",
      "067_step_call_state.sql",
      "068_subsession_grants.sql",
      "069_encrypted_project_secrets_only.sql",
      "072_workflow_signal_inbox.sql",
      "074_turn_bound_model_grants.sql",
      "075_provider_retry_state.sql",
      "076_private_artifact_lifetimes.sql",
      "077_retained_source_revisions.sql",
      "080_model_usage_cost.sql",
      "081_typed_results.sql",
      "082_workflow_exec.sql",
      "083_scan_project_kinds.sql",
      "084_enablements_follow_published.sql",
      "085_queued_runs.sql",
      "086_shared_subsession_workspaces.sql",
      "088_stalled_turns.sql",
      "089_environment_caches.sql",
      "090_reshape_waits.sql",
      "091_workflow_documents.sql",
      "092_machine_disk.sql",
      "093_coalesced_runs_and_result_submissions.sql",
      "094_session_waits.sql",
      "095_machines_as_host_code.sql",
      "096_workspace_checkouts.sql",
      "097_attempt_phases.sql",
      "098_waited_events.sql",
      "099_turn_endings.sql",
      "100_workspace_prepared.sql",
      "101_result_checks.sql",
      "102_warm_spares_and_cache_store.sql",
      "103_stopped_workspaces.sql",
      "104_machine_project.sql",
      "106_sign_in_waits.sql",
      "107_project_checkouts.sql",
      "108_attempt_fenced_model_grants.sql",
      "110_fills_while_preparing.sql",
      "111_placement_says_why.sql",
      "112_suspension_checked_sequence.sql",
      "113_uncertain_create_attempts.sql",
      "114_turn_workspace_before.sql",
      "115_transfers.sql",
      "116_attempt_replacement_handoff.sql",
      "117_waited_event_end.sql",
    ]);

    const rerun = await migrateToLatest({ db });
    expect(rerun.applied).toEqual([]);
  });

  it("accepts a fully migrated pre-baseline ledger", {
    timeout: PGLITE_TIMEOUT,
  }, async () => {
    await migrateToLatest({ db });
    await sql`
      INSERT INTO catamorphic._migrations (name)
      VALUES ('070_agent_session_todos.sql')
      ON CONFLICT (name) DO NOTHING
    `.execute(db);

    const result = await migrateToLatest({ db });
    expect(result.applied).toEqual([]);

    const tables = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count
      FROM information_schema.tables
      WHERE table_schema = ${DEFAULT_SCHEMA}
        AND table_type = 'BASE TABLE'
    `.execute(db);
    expect(tables.rows[0]?.count).toBe(116);
  });

  // Development profiles applied them under earlier numbers: 090 and 091
  // before the reshape waits took 090, then 091 and 092 before the
  // workflow documents took 091.
  it.each([
    ["090_machine_disk.sql", "091_coalesced_runs_and_result_submissions.sql"],
    ["091_machine_disk.sql", "092_coalesced_runs_and_result_submissions.sql"],
  ])(
    "applies the disk and coalesced-run migrations again over a profile that ran them as %s and %s",
    async (disk, coalesced) => {
      const schema = `historical_disk_${disk.slice(0, 3)}`;
      const directory = path.join(import.meta.dirname, "../../migrations");
      const files = fs
        .readdirSync(directory)
        .filter((name) => name.endsWith(".sql") && name.slice(0, 3) <= "093")
        .sort();

      // Build the historical schema first. Migration 095 removes its rule
      // table, so rewriting the ledger of a current schema cannot model
      // an upgrade from a profile that still has that table.
      await db.transaction().execute(async (trx) => {
        await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(trx);
        await sql`SET LOCAL search_path TO ${sql.id(schema)}`.execute(trx);
        await sql`CREATE TABLE _migrations (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL UNIQUE,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`.execute(trx);
        for (const file of files) {
          const content = fs.readFileSync(path.join(directory, file), "utf8");
          for (const statement of splitSqlStatements(content))
            await sql.raw(statement).execute(trx);
          const name = file.startsWith("092_")
            ? disk
            : file.startsWith("093_")
              ? coalesced
              : file;
          await sql`INSERT INTO _migrations (name) VALUES (${name})`.execute(
            trx,
          );
        }
      });

      const result = await migrateToLatest({ db, schema });
      expect(result.applied).toEqual([
        "092_machine_disk.sql",
        "093_coalesced_runs_and_result_submissions.sql",
        "094_session_waits.sql",
        "095_machines_as_host_code.sql",
        "096_workspace_checkouts.sql",
        "097_attempt_phases.sql",
        "098_waited_events.sql",
        "099_turn_endings.sql",
        "100_workspace_prepared.sql",
        "101_result_checks.sql",
        "102_warm_spares_and_cache_store.sql",
        "103_stopped_workspaces.sql",
        "104_machine_project.sql",
        "106_sign_in_waits.sql",
        "107_project_checkouts.sql",
        "108_attempt_fenced_model_grants.sql",
        "110_fills_while_preparing.sql",
        "111_placement_says_why.sql",
        "112_suspension_checked_sequence.sql",
        "113_uncertain_create_attempts.sql",
        "114_turn_workspace_before.sql",
        "115_transfers.sql",
        "116_attempt_replacement_handoff.sql",
        "117_waited_event_end.sql",
      ]);
      const columns = await sql<{ count: number }>`
        SELECT COUNT(*)::int AS count
        FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'execution_allocations'
          AND column_name = 'reserved_storage_mb'
      `.execute(db);
      expect(columns.rows[0]?.count).toBe(1);
    },
    PGLITE_TIMEOUT,
  );

  it("ends every member runner's lease as transfers arrive, so one of an earlier release registers again (ADR 0375)", {
    timeout: PGLITE_TIMEOUT,
  }, async () => {
    const pglite = new PGlite({ extensions: { pgcrypto } });
    const schema = "catamorphic_runner_leases";
    const db = new Kysely<DB>({
      dialect: new PGliteDialect({ pglite }),
      plugins: [new WithSchemaPlugin(schema)],
    });
    try {
      await migrateToLatest({ db, schema });
      const tenant = await db
        .insertInto("tenants")
        .values({ name: "Tenant" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const project = await db
        .insertInto("projects")
        .values({ name: "Project", tenant_id: tenant.id })
        .returning("id")
        .executeTakeFirstOrThrow();
      // A runner of the release before, leased for another minute.
      const runner = crypto.randomUUID();
      await db
        .insertInto("client_runners")
        .values({
          id: runner,
          tenant_id: tenant.id,
          project_id: project.id,
          external_user_id: "member",
          environment_name: "laptop",
          label: "Laptop",
          lease_token: crypto.randomUUID(),
          lease_expires_at: new Date(Date.now() + 60_000),
        })
        .execute();
      // The upgrade arrives.
      await sql`DELETE FROM ${sql.id(schema, "_migrations")} WHERE name = '115_transfers.sql'`.execute(
        db,
      );
      expect((await migrateToLatest({ db, schema })).applied).toEqual([
        "115_transfers.sql",
      ]);
      const after = await db
        .selectFrom("client_runners")
        .select(sql<boolean>`lease_expires_at <= now()`.as("ended"))
        .where("id", "=", runner)
        .executeTakeFirstOrThrow();
      expect(after.ended).toBe(true);
    } finally {
      await db.destroy();
    }
  });

  it("supports the runtime primitives core relies on", {
    timeout: PGLITE_TIMEOUT,
  }, async () => {
    await migrateToLatest({ db });

    const uuid = await sql<{ id: string }>`
      SELECT gen_random_uuid()::text AS id
    `.execute(db);
    expect(uuid.rows[0]?.id).toHaveLength(36);

    await db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('pglite-test'))`.execute(
        trx,
      );
      const locked = await sql<{ id: string }>`
        SELECT id FROM catamorphic.tenants FOR UPDATE SKIP LOCKED
      `.execute(trx);
      expect(locked.rows).toEqual([]);
    });

    const hash = await sql<{ h: string }>`
      SELECT hashtextextended('pglite-test', 0)::text AS h
    `.execute(db);
    expect(hash.rows[0]?.h).toBeDefined();
  });

  it("round-trips writes through the schema-scoped Kysely instance", {
    timeout: PGLITE_TIMEOUT,
  }, async () => {
    await migrateToLatest({ db });

    const tenant = await db
      .insertInto("tenants")
      .values({ name: "pglite-smoke" })
      .returning(["id", "name"])
      .executeTakeFirstOrThrow();
    expect(tenant.name).toBe("pglite-smoke");

    const read = await db
      .selectFrom("tenants")
      .select(["id", "name"])
      .where("id", "=", tenant.id)
      .executeTakeFirstOrThrow();
    expect(read.id).toBe(tenant.id);
  });
});

describe("splitSqlStatements", () => {
  it("splits on semicolons outside strings and comments", () => {
    const statements = splitSqlStatements(`
      -- leading comment; not a split
      CREATE TABLE a (x text DEFAULT 'semi;colon');
      /* block; comment */
      UPDATE a SET x = 'done';
    `);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("'semi;colon'");
    expect(statements[1]).toContain("block; comment");
  });

  it("keeps dollar-quoted bodies intact", () => {
    const statements = splitSqlStatements(
      `CREATE FUNCTION f() RETURNS void AS $$ BEGIN PERFORM 1; END $$ LANGUAGE plpgsql; SELECT 1;`,
    );
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("PERFORM 1; END");
  });

  it("handles escaped quotes", () => {
    const statements = splitSqlStatements(
      `INSERT INTO t VALUES ('it''s; fine'); SELECT 1;`,
    );
    expect(statements).toHaveLength(2);
  });
});
