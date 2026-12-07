import type { DB } from "@catamorphic/db";
import { type Kysely, sql } from "kysely";

/**
 * How long a closed chat's own commits stay roots after it closed (ADR
 * 0376). Closing ends a chat (ADR 0173): its ref goes, nothing
 * continues it, and its transcript stays readable as text. What it
 * published is on `main`.
 */
export const CLOSED_CHAT_RETENTION_MS = 7 * 24 * 60 * 60_000;

const OBJECT_ID = /^[0-9a-f]{40}$/;

/**
 * The commits Work recorded in its database for one project that it may
 * read from the project's origin later: the roots of a compaction besides
 * the origin's own refs (ADR 0376, which lists each and why). This is the
 * one place they are named; a column that comes to name a commit is added
 * here.
 *
 * Every root is kept for as long as its row lives, except a chat's own
 * commits (its base, its workspace and a move of it, its turns'
 * checkpoints, the commits its results name, its workspace copies and
 * sandboxes), which lapse {@link CLOSED_CHAT_RETENTION_MS} after the chat
 * closed.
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
    UNION SELECT item.payload->>'commit' FROM agent_items AS item
      JOIN chats ON chats.id = item.session_id
      WHERE item.kind = 'result'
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
