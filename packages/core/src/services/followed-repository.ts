import type { DB } from "@catamorphic/db";
import type { BaseHistory, ProjectManager } from "@catamorphic/git";
import type { Kysely } from "kysely";

/**
 * The one definition of a project that follows a repository (ADRs 0170,
 * 0371): it is linked to a repository on a code host (`remote_url`), Work
 * did not create that repository (`remote_ownership` is not `owned`), and
 * its copies are Work's to manage (it is not a person's own folder). Such
 * a project's `main` is the code host's branch, taken one commit at a
 * time; nothing publishes onto it here, and its chats stand on snapshots.
 *
 * Every other project keeps its whole history: one with no remote, one
 * whose repository Work created (its `main` is written here and merged),
 * and a person's own folder, which is an ordinary clone.
 *
 * Returns the repository's address, or null.
 */
export async function followedRepository(input: {
  db: Kysely<DB>;
  projectManager: Pick<ProjectManager, "localPath">;
  tenantId: string;
  projectId: string;
}): Promise<string | null> {
  const project = await input.db
    .selectFrom("projects")
    .where("id", "=", input.projectId)
    .where("tenant_id", "=", input.tenantId)
    .select(["remote_url", "remote_ownership"])
    .executeTakeFirst();
  if (!project?.remote_url || project.remote_ownership === "owned") return null;
  if (
    await input.projectManager.localPath({
      tenantId: input.tenantId,
      projectId: input.projectId,
    })
  )
    return null;
  return project.remote_url;
}

/**
 * How much of a base's past a copy of the project is given with it: none
 * for a project that follows a repository, all of it otherwise.
 */
export async function baseHistoryOf(
  input: Parameters<typeof followedRepository>[0],
): Promise<BaseHistory> {
  return (await followedRepository(input)) ? "none" : "whole";
}
