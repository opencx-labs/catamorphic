import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import {
  FsBackend,
  InMemoryObjectStore,
  ObjectRemoteBackend,
  ProjectManager,
} from "@catamorphic/git";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OriginCompactionService } from "../services/origin-compaction-service.js";
import {
  NOT_COMMIT_COLUMNS,
  ORIGIN_ROOT_COLUMNS,
  ORIGIN_ROOT_JSON_PATHS,
  originRootsInDatabase,
} from "../services/origin-roots.js";

/** Every origin a test opened: closed, their refills stopped, before its folder goes (ADR 0383). */
const opened: ObjectRemoteBackend[] = [];
function newOrigin(
  opts: ConstructorParameters<typeof ObjectRemoteBackend>[0],
): ObjectRemoteBackend {
  const origin = new ObjectRemoteBackend(opts);
  opened.push(origin);
  return origin;
}
async function closeOrigins(): Promise<void> {
  await Promise.all(opened.splice(0).map((origin) => origin.close()));
}

const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_roots_${crypto.randomUUID().replaceAll("-", "")}`;
const db = createDatabase({ connectionString, schema, poolSize: 4 });

const tenantId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const sha = () => crypto.randomBytes(20).toString("hex");
const DAY = 24 * 60 * 60_000;

/** A chat of the project: open, or closed `closedDaysAgo` days ago. */
async function chat(input: { closedDaysAgo?: number } = {}): Promise<string> {
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO agent_sessions (id, project_id, external_user_id, status, updated_at)
    VALUES (${id}, ${projectId}, 'alice',
      ${input.closedDaysAgo === undefined ? "active" : "closed"},
      now() - ${`${input.closedDaysAgo ?? 0} days`}::interval)
  `.execute(db);
  return id;
}

/** Each place Work records a commit, and a row that records one there. */
const kinds: {
  /** `table.column`, or `table.column->key` for a commit in JSON. */
  column: string;
  /** A chat's own commit, which lapses after the chat closed. */
  chat?: true;
  record: (input: { commit: string; session: string }) => Promise<void>;
}[] = [
  {
    column: "agent_sessions.base_commit_sha",
    chat: true,
    record: ({ commit, session }) =>
      sql`UPDATE agent_sessions SET base_commit_sha = ${commit} WHERE id = ${session}`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "agent_sessions.workspace->commit",
    chat: true,
    record: ({ commit, session }) =>
      sql`UPDATE agent_sessions SET workspace = ${JSON.stringify({ ref: "refs/heads/main", commit })}::jsonb WHERE id = ${session}`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "agent_sessions.workspace_move->commit",
    chat: true,
    record: ({ commit, session }) =>
      sql`UPDATE agent_sessions SET workspace_move = ${JSON.stringify({ ref: "refs/heads/main", commit, update: "rebase" })}::jsonb WHERE id = ${session}`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "agent_turns.checkpoint_before",
    chat: true,
    record: ({ commit, session }) =>
      sql`INSERT INTO agent_turns (session_id, ordinal, checkpoint_before) VALUES (${session}, 1, ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "agent_turns.checkpoint_after",
    chat: true,
    record: ({ commit, session }) =>
      sql`INSERT INTO agent_turns (session_id, ordinal, checkpoint_after) VALUES (${session}, 2, ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "agent_turns.workspace_before->commit",
    chat: true,
    record: ({ commit, session }) =>
      sql`INSERT INTO agent_turns (session_id, ordinal, workspace_before)
        VALUES (${session}, 3, ${JSON.stringify({ ref: "main", commit })}::jsonb)`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "agent_items.payload->commit",
    record: ({ commit, session }) =>
      sql`INSERT INTO agent_items (id, session_id, position, kind, status, payload)
        VALUES (${crypto.randomUUID()}, ${session}, 1, 'result', 'completed',
          ${JSON.stringify({ kind: "result", name: "review", commit })}::jsonb)`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "workspace_checkouts.commit_sha",
    chat: true,
    record: ({ commit, session }) =>
      sql`INSERT INTO workspace_checkouts (tenant_id, project_id, session_id, commit_sha, token_hash, expires_at)
        VALUES (${tenantId}, ${projectId}, ${session}, ${commit}, ${crypto.randomUUID()}, now() + interval '1 day')`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "project_sandboxes.commit_sha",
    record: ({ commit }) =>
      sql`INSERT INTO project_sandboxes (project_id, provider_id, sandbox_type, commit_sha)
        VALUES (${projectId}, ${crypto.randomUUID()}, 'execution', ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "deployment_artifacts.commit_sha",
    record: ({ commit }) => deployment(commit).then(() => {}),
  },
  {
    column: "workflow_runs.provenance->commitSha",
    record: ({ commit }) =>
      sql`INSERT INTO workflow_runs (project_id, workflow_name, provenance)
        VALUES (${projectId}, 'audit', ${JSON.stringify({ commitSha: commit })}::jsonb)`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "workflow_enablements.commit_sha",
    record: async ({ commit }) => {
      await enablement(commit);
    },
  },
  {
    column: "watchers.commit_sha",
    record: async ({ commit, session }) => {
      const artifact = await deployment(sha());
      await sql`INSERT INTO watchers (project_id, session_id, owner_external_user_id, owner_identity,
          workflow_name, source_path, remote_branch, commit_sha, deployment_artifact_id)
        VALUES (${projectId}, ${session}, 'alice', '{}'::jsonb, 'watch', 'w.ts', 'main', ${commit}, ${artifact})`.execute(
        db,
      );
    },
  },
  {
    column: "trigger_definition_scans.commit_sha",
    record: ({ commit }) =>
      sql`INSERT INTO trigger_definition_scans (project_id, commit_sha) VALUES (${projectId}, ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "trigger_definitions.commit_sha",
    record: async ({ commit }) => {
      await sql`INSERT INTO trigger_definition_scans (project_id, commit_sha) VALUES (${projectId}, ${commit})`.execute(
        db,
      );
      await sql`INSERT INTO trigger_definitions (project_id, commit_sha, trigger_kind, workflow_name, config, can_suspend, input_parameters)
        VALUES (${projectId}, ${commit}, 'schedule', 'w', '{}'::jsonb, false, '[]'::jsonb)`.execute(
        db,
      );
    },
  },
  {
    column: "published_revisions.commit_sha",
    record: ({ commit }) =>
      sql`INSERT INTO published_revisions (tenant_id, project_id, commit_sha) VALUES (${tenantId}, ${projectId}, ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "published_revisions.previous_commit_sha",
    record: ({ commit }) =>
      sql`INSERT INTO published_revisions (tenant_id, project_id, commit_sha, previous_commit_sha)
        VALUES (${tenantId}, ${projectId}, ${sha()}, ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "app_versions.commit_sha",
    record: async ({ commit }) => {
      const app = crypto.randomUUID();
      await sql`INSERT INTO apps (id, project_id, name) VALUES (${app}, ${projectId}, ${`app-${app.slice(0, 8)}`})`.execute(
        db,
      );
      await sql`INSERT INTO app_versions (app_id, kind, built_by_external_user_id, commit_sha)
        VALUES (${app}, 'preview', 'alice', ${commit})`.execute(db);
    },
  },
  {
    column: "session_artifacts.commit_sha",
    record: async ({ commit, session }) => {
      await artifact({ commit, session });
    },
  },
  {
    column: "session_artifact_revisions.commit_sha",
    record: async ({ commit, session }) => {
      const id = await artifact({ commit: sha(), session });
      await sql`INSERT INTO session_artifact_revisions (artifact_id, commit_sha, source_paths)
        VALUES (${id}, ${commit}, '[]'::jsonb)`.execute(db);
    },
  },
  {
    column: "project_events.at_commit",
    record: ({ commit }) =>
      sql`INSERT INTO project_events (project_id, source, kind, external_id, occurred_at, payload, at_commit)
        VALUES (${projectId}, 'test', 'test', ${crypto.randomUUID()}, now(), '{}'::jsonb, ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "environment_cache_archives.commit_sha",
    record: ({ commit }) =>
      sql`INSERT INTO environment_cache_archives (tenant_id, project_id, environment_name, cache_name, commit_sha)
        VALUES (${tenantId}, ${projectId}, 'default', ${crypto.randomUUID()}, ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "environment_cache_fills.commit_sha",
    record: ({ commit }) =>
      sql`INSERT INTO environment_cache_fills (tenant_id, project_id, environment_name, cache_name, worker_node_id, reason, commit_sha)
        VALUES (${tenantId}, ${projectId}, 'default', ${crypto.randomUUID()}, 'node-1', 'chat', ${commit})`
        .execute(db)
        .then(() => {}),
  },
  {
    column: "machine_preparations.commit_sha",
    record: ({ commit }) =>
      sql`INSERT INTO machine_preparations (tenant_id, project_id, environment_name, worker_node_id, commit_sha)
        VALUES (${tenantId}, ${projectId}, 'default', 'node-1', ${commit})`
        .execute(db)
        .then(() => {}),
  },
];

async function deployment(commit: string): Promise<string> {
  const id = crypto.randomUUID();
  await sql`INSERT INTO deployment_artifacts (id, project_id, commit_sha, artifact_digest, plugin_digest, transform_version, runtime_version)
    VALUES (${id}, ${projectId}, ${commit}, ${crypto.randomBytes(32).toString("hex")}, ${"b".repeat(64)}, '1', '1')`.execute(
    db,
  );
  return id;
}

async function enablement(commit: string): Promise<string> {
  const id = crypto.randomUUID();
  await sql`INSERT INTO workflow_enablements (id, tenant_id, project_id, workflow_name, deployment_artifact_id,
      commit_sha, environment_name, owner_kind, owner_identity, consent_digest, created_by_external_user_id)
    VALUES (${id}, ${tenantId}, ${projectId}, ${`w-${id}`}, ${await deployment(sha())}, ${commit}, 'default',
      'project', '{}'::jsonb, ${"c".repeat(64)}, 'alice')`.execute(db);
  return id;
}

async function artifact(input: {
  commit: string;
  session: string;
}): Promise<string> {
  const id = crypto.randomUUID();
  await sql`INSERT INTO session_artifacts (id, project_id, session_id, owner_external_user_id, kind, name, title,
      source_path, remote_branch, commit_sha)
    VALUES (${id}, ${projectId}, ${input.session}, 'alice', 'app', ${`a-${id}`}, 'A', 'a', ${`work/${id}`}, ${input.commit})`.execute(
    db,
  );
  return id;
}

const roots = () => originRootsInDatabase({ db, projectId });

describeIf("the commits a compaction keeps (ADR 0376)", () => {
  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    await sql`INSERT INTO tenants (id, name) VALUES (${tenantId}, 'Tenant')`.execute(
      db,
    );
    await sql`INSERT INTO projects (id, tenant_id, name) VALUES (${projectId}, ${tenantId}, 'Project')`.execute(
      db,
    );
    await sql`INSERT INTO worker_nodes (id, tenant_id, authority_id, descriptor, lease_token, lease_expires_at)
      VALUES ('node-1', ${tenantId}, 'authority', '{}'::jsonb, ${crypto.randomUUID()}, now())`.execute(
      db,
    );
  });

  afterAll(async () => {
    await closeOrigins();
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(db);
    await db.destroy();
  });

  it("names every column of the schema shaped like a commit, or says what it holds", async () => {
    const columns = await sql<{ table_name: string; column_name: string }>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = ${schema}
        AND (column_name LIKE '%commit%'
          OR column_name LIKE 'checkpoint%'
          OR column_name ~ '(^|_)sha(1|256)?($|_)'
          OR (data_type IN ('character', 'character varying')
            AND character_maximum_length IN (40, 64)))
    `.execute(db);
    const named = columns.rows.map(
      (row) => `${row.table_name}.${row.column_name}`,
    );
    const roots = new Set<string>([
      ...ORIGIN_ROOT_COLUMNS,
      ...ORIGIN_ROOT_JSON_PATHS.map(
        (jsonPath) => jsonPath.split("->")[0] ?? "",
      ),
    ]);
    expect(
      named.filter(
        (column) => !roots.has(column) && !NOT_COMMIT_COLUMNS[column],
      ),
    ).toEqual([]);
  });

  it("tests every column and JSON path the query reads", () => {
    expect(new Set(kinds.map((kind) => kind.column))).toEqual(
      new Set([...ORIGIN_ROOT_COLUMNS, ...ORIGIN_ROOT_JSON_PATHS]),
    );
  });

  it("keeps the commits a closed chat's results name, however long ago it closed", async () => {
    const old = await chat({ closedDaysAgo: 30 });
    const commit = sha();
    const result = kinds.find(
      (kind) => kind.column === "agent_items.payload->commit",
    );
    await result?.record({ commit, session: old });
    expect(await roots()).toContain(commit);
  });

  it("keeps a commit of a repository that names its objects with SHA-256", async () => {
    const commit = crypto.randomBytes(32).toString("hex");
    await deployment(commit);
    try {
      expect(await roots()).toContain(commit);
    } finally {
      // This project's origin is an object store, which holds SHA-1 only
      // and refuses to compact with such a root.
      await sql`DELETE FROM deployment_artifacts WHERE commit_sha = ${commit}`.execute(
        db,
      );
    }
  });

  for (const kind of kinds)
    it(`keeps ${kind.column}`, async () => {
      const session = await chat();
      const commit = sha();
      await kind.record({ commit, session });
      expect(await roots()).toContain(commit);
    });

  for (const kind of kinds.filter((each) => each.chat))
    it(`lets ${kind.column} lapse a week after its chat closed`, async () => {
      const recent = await chat({ closedDaysAgo: 1 });
      const old = await chat({ closedDaysAgo: 8 });
      const kept = sha();
      const lapsed = sha();
      await kind.record({ commit: kept, session: recent });
      await kind.record({ commit: lapsed, session: old });
      const found = await roots();
      expect(found).toContain(kept);
      expect(found).not.toContain(lapsed);
    });

  it("compacts an origin keeping what the database names", async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "origin-roots-"));
    try {
      const store = new InMemoryObjectStore({
        now: () => Date.now() - 2 * DAY,
      });
      const backend = (name: string) =>
        newOrigin({ store, cachePath: path.join(temp, name) });
      const manager = new ProjectManager(
        new FsBackend(path.join(temp, "copies")),
        backend("cache"),
      );
      const origin = backend("writer");
      await origin.initRemote(tenantId, projectId);
      const work = path.join(temp, "work");
      await fs.mkdir(work);
      const git = async (args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=P", "-c", "user.email=p@example.test", ...args],
          { cwd: work, encoding: "utf8" },
        ).trim();
      await git(["init", "--quiet", "--initial-branch=main"]);
      const commitFile = async (name: string) => {
        await git(["checkout", "--quiet", "--orphan", name]);
        await fs.writeFile(path.join(work, `${name}.md`), `${name}\n`);
        await git(["add", "-A"]);
        await git(["commit", "--quiet", "-m", name]);
        return git(["rev-parse", "HEAD"]);
      };
      const deployed = await commitFile("deployed");
      const closedChat = await commitFile("closed");
      // Both saved by chats whose refs are gone.
      await origin.withOrigin(tenantId, projectId, async (repo) => {
        for (const commit of [deployed, closedChat])
          await repo.receive({ repoPath: work, commit });
      });
      await deployment(deployed);
      const old = await chat({ closedDaysAgo: 30 });
      await sql`INSERT INTO agent_turns (session_id, ordinal, checkpoint_after) VALUES (${old}, 1, ${closedChat})`.execute(
        db,
      );

      const service = new OriginCompactionService(db, {
        projectManager: manager,
        config: { graceMs: DAY },
      });
      const reports: { roots: number }[] = [];
      expect(
        await service.compactDue({
          limit: 10,
          onCompacted: (report) => reports.push(report),
        }),
      ).toBe(1);

      expect(reports[0]?.roots).toBeGreaterThan(0);
      // What the closed chat alone wrote goes on a run a day later.
      await manager.remoteBackend?.compact?.({
        tenantId,
        projectId,
        roots: () => originRootsInDatabase({ db, projectId }),
        graceMs: DAY,
        now: () => Date.now() + 2 * DAY,
      });
      const fresh = backend("fresh");
      await fresh.withOrigin(tenantId, projectId, async (repo) => {
        expect(await repo.hasObject(deployed)).toBe(true);
        expect(await repo.hasObject(closedChat)).toBe(false);
      });
      // Due once per interval, across replicas.
      expect(await service.compactDue({ limit: 10 })).toBe(0);
    } finally {
      await closeOrigins();
      await fs.rm(temp, { recursive: true, force: true });
    }
  });
});
