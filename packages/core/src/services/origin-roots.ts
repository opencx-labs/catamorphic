import type { DB } from "@catamorphic/db";
import { type Kysely, sql } from "kysely";

/**
 * How long a closed chat's own commits stay roots after it closed (ADR
 * 0376). Closing ends a chat (ADR 0173): its ref goes, nothing
 * continues it, and its transcript stays readable as text. What it
 * published is on `main`.
 */
export const CLOSED_CHAT_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** A commit id: SHA-1, or SHA-256 for a repository that names its objects so. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Every column {@link originRootsInDatabase} reads a commit from, as
 * `table.column`. A test inserts a row for each and finds its commit, and
 * fails when the schema gains a column shaped like a commit id that is
 * neither here nor in {@link NOT_COMMIT_COLUMNS}.
 */
export const ORIGIN_ROOT_COLUMNS = [
  "agent_sessions.base_commit_sha",
  "agent_turns.checkpoint_before",
  "agent_turns.checkpoint_after",
  "workspace_checkouts.commit_sha",
  "project_sandboxes.commit_sha",
  "deployment_artifacts.commit_sha",
  "workflow_enablements.commit_sha",
  "watchers.commit_sha",
  "trigger_definitions.commit_sha",
  "trigger_definition_scans.commit_sha",
  "published_revisions.commit_sha",
  "published_revisions.previous_commit_sha",
  "app_versions.commit_sha",
  "session_artifacts.commit_sha",
  "session_artifact_revisions.commit_sha",
  "project_events.at_commit",
  "environment_cache_archives.commit_sha",
  "environment_cache_fills.commit_sha",
  "machine_preparations.commit_sha",
] as const;

/**
 * Every commit {@link originRootsInDatabase} reads from inside a JSON
 * column, as `table.column->key`. A test inserts a row for each.
 */
export const ORIGIN_ROOT_JSON_PATHS = [
  "agent_sessions.workspace->commit",
  "agent_sessions.workspace_move->commit",
  "agent_turns.workspace_before->commit",
  "agent_items.payload->commit",
  "workflow_runs.provenance->commitSha",
] as const;

/**
 * Columns shaped like a commit id (a `sha` in the name, or 40 or 64
 * characters wide) that hold something else, with what they hold.
 */
export const NOT_COMMIT_COLUMNS: Readonly<Record<string, string>> = {
  "batch_step_invocations.compatibility_key": "a digest of a step's inputs",
  "deployment_artifacts.artifact_digest": "a digest of a built artifact",
  "deployment_artifacts.plugin_digest": "a digest of the plugins it ran with",
  "push_subscriptions.endpoint_hash": "a digest of a push endpoint",
  "session_terminals.process_id": "a terminal's process",
  "session_terminals.terminal_key": "a terminal's key",
  "workflow_enablements.authority_digest": "a digest of who enabled it",
  "workflow_enablements.consent_digest": "a digest of what was consented to",
  "workflow_pauses.resume_payload_hash": "a digest of a resume payload",
  "workflow_signals.payload_hash": "a digest of a signal's payload",
};

/**
 * The commits Work recorded in its database for one project that it may
 * read from the project's origin later: the roots of a compaction besides
 * the origin's own refs (ADR 0376, which lists each and why). This is the
 * one place they are named; a column that comes to name a commit is added
 * here.
 *
 * Every root is kept for as long as its row lives, except a chat's own
 * commits (its base, its workspace and a move of it, its turns'
 * checkpoints and the bases they began on, its workspace checkouts), which
 * lapse
 * {@link CLOSED_CHAT_RETENTION_MS} after the chat closed. The commits its
 * results name are kept as long as the results are: workflows, the project
 * MCP and parent agents read results after a chat ends (ADR 0323).
 *
 * The project mirror (`ProjectManager.mirrorPath`, a bare repository at
 * `<projects>/.mirrors/<tenant>/<project>.git` on each replica) borrows the
 * origin's objects (ADR 0356) and pins what chats stand on: a chat's base
 * at `refs/work/base/<session>` and a move it was asked for at
 * `refs/work/move/<session>` (here as `workspace` and `workspace_move`),
 * the base it last moved off at `refs/work/previous/<session>` and a
 * commit it compared at `refs/work/compared/<session>` (neither recorded
 * here; `basePin`, `movePin`, `previousPin` and `comparedPin` in
 * session-workspaces.ts), and the origin's main at `refs/work/origin/main`
 * (`lendToMirror`). A pin whose objects came only from the origin reads
 * them there.
 */
export async function originRootsInDatabase(input: {
  db: Kysely<DB>;
  projectId: string;
  closedChatRetentionMs?: number;
}): Promise<string[]> {
  const projectId = input.projectId;
  const retention = `${Math.max(0, Math.floor((input.closedChatRetentionMs ?? CLOSED_CHAT_RETENTION_MS) / 1000))} seconds`;
  const result = await sql<{ sha: string | null }>`
    WITH chats AS (
      SELECT id, base_commit_sha, workspace, workspace_move
      FROM agent_sessions
      WHERE project_id = ${projectId}
        AND (status <> 'closed'
          OR updated_at > now() - ${retention}::interval)
    )
    SELECT base_commit_sha AS sha FROM chats
    UNION SELECT workspace->>'commit' FROM chats
    UNION SELECT workspace_move->>'commit' FROM chats
    UNION SELECT turn.checkpoint_before FROM agent_turns AS turn
      JOIN chats ON chats.id = turn.session_id
    UNION SELECT turn.checkpoint_after FROM agent_turns AS turn
      JOIN chats ON chats.id = turn.session_id
    UNION SELECT turn.workspace_before->>'commit' FROM agent_turns AS turn
      JOIN chats ON chats.id = turn.session_id
    UNION SELECT item.payload->>'commit' FROM agent_items AS item
      JOIN agent_sessions AS chat ON chat.id = item.session_id
      WHERE chat.project_id = ${projectId} AND item.kind = 'result'
    UNION SELECT commit_sha FROM workspace_checkouts
      WHERE project_id = ${projectId}
        AND (session_id IS NULL OR session_id IN (SELECT id FROM chats))
    UNION SELECT commit_sha FROM project_sandboxes
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM deployment_artifacts
      WHERE project_id = ${projectId}
    UNION SELECT provenance->>'commitSha' FROM workflow_runs
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM workflow_enablements
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM watchers
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM trigger_definitions
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM trigger_definition_scans
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM published_revisions
      WHERE project_id = ${projectId}
    UNION SELECT previous_commit_sha FROM published_revisions
      WHERE project_id = ${projectId}
    UNION SELECT version.commit_sha FROM app_versions AS version
      JOIN apps ON apps.id = version.app_id
      WHERE apps.project_id = ${projectId}
    UNION SELECT commit_sha FROM session_artifacts
      WHERE project_id = ${projectId}
    UNION SELECT revision.commit_sha FROM session_artifact_revisions AS revision
      JOIN session_artifacts AS artifact ON artifact.id = revision.artifact_id
      WHERE artifact.project_id = ${projectId}
    UNION SELECT at_commit FROM project_events
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM environment_cache_archives
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM environment_cache_fills
      WHERE project_id = ${projectId}
    UNION SELECT commit_sha FROM machine_preparations
      WHERE project_id = ${projectId}
  `.execute(input.db);
  const roots = new Set<string>();
  for (const row of result.rows) {
    const sha = row.sha?.trim().toLowerCase() ?? "";
    if (OBJECT_ID.test(sha)) roots.add(sha);
  }
  return [...roots];
}
