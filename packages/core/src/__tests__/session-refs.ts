import { execFile } from "node:child_process";
import {
  commitFiles,
  nativeGit,
  type ProjectManager,
  type SessionWork,
} from "@catamorphic/git";

/*
 * Test helpers for a chat whose state is its ref (ADR 0374): its work
 * arrives as a sandbox's save does, a tree built on its checkpoint in the
 * bare repository the save is given, and its files are read at its
 * checkpoint. No working tree of the chat exists to write into.
 */

type SessionArgs = { tenantId: string; projectId: string; sessionId: string };

/** What the agent did since the last save. */
export interface AgentWork {
  /** Files written (text) or removed (null) in the agent's working tree. */
  files?: Record<string, string | null>;
  /**
   * Commits the agent made, written in the save's repository: returns the
   * agent's new HEAD. `git` runs in that repository.
   */
  commit?: (input: {
    repoPath: string;
    recorded: SessionWork & { checkpoint: string };
    git: (args: readonly string[]) => Promise<string>;
  }) => Promise<string>;
  /** The branch the agent is on now. */
  branch?: string;
}

/** Save a chat as its sandbox's save would; returns its checkpoint. */
export function saveSession(input: {
  manager: ProjectManager;
  args: SessionArgs;
  base: string;
  work?: AgentWork;
  message?: string;
  author?: { name: string; email: string };
  pushed?: { branch: string; commit: string };
}): Promise<string> {
  const work = input.work ?? {};
  return input.manager.checkpointSession({
    ...input.args,
    base: input.base,
    message: input.message ?? "Turn",
    author: input.author ?? { name: "Work", email: "system@work.software" },
    ...(input.pushed ? { pushed: input.pushed } : {}),
    snapshot: async ({ repoPath, recorded }) => {
      const git = (args: readonly string[]) =>
        nativeGit(repoPath, args).then((output) => output.trim());
      const head = work.commit
        ? await work.commit({ repoPath, recorded, git })
        : recorded.head;
      const changes = Object.entries(work.files ?? {}).map(
        ([path, content]) => ({ path, content }),
      );
      const tree =
        changes.length > 0
          ? await git([
              "rev-parse",
              `${await commitFiles({
                repoPath,
                parent: recorded.checkpoint,
                changes,
                message: "saved",
                author: { name: "Agent", email: "agent@example.test" },
              })}^{tree}`,
            ])
          : undefined;
      return {
        ...(tree ? { tree } : {}),
        work: { head, branch: work.branch ?? recorded.branch },
      };
    },
  });
}

/** One file of a chat at its checkpoint, or null where it holds none. */
export async function sessionFile(input: {
  manager: ProjectManager;
  args: SessionArgs;
  path: string;
}): Promise<string | null> {
  const repo = await input.manager.openSessionRepository(input.args);
  try {
    const bytes = await repo.readFile(input.path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  } finally {
    await repo.dispose();
  }
}

/** Run Git in a bare repository that reads a chat's ref. */
export async function inSession<T>(input: {
  manager: ProjectManager;
  args: SessionArgs;
  run: (repo: {
    repoPath: string;
    checkpoint: string | null;
    git: (args: readonly string[]) => Promise<string>;
  }) => Promise<T>;
}): Promise<T> {
  const repo = await input.manager.openSessionRepository(input.args);
  try {
    return await input.run({
      repoPath: repo.repoPath,
      checkpoint: repo.checkpoint,
      git: (args) =>
        nativeGit(repo.repoPath, args).then((output) => output.trim()),
    });
  } finally {
    await repo.dispose();
  }
}

/** One entry of a tree: its mode and object id. */
export interface TreeEntry {
  mode: string;
  oid: string;
}

/** Every file of a commit, by path, as Git records it. */
export async function treeEntries(input: {
  repoPath: string;
  commit: string;
}): Promise<Map<string, TreeEntry>> {
  return new Map(
    (await nativeGit(input.repoPath, ["ls-tree", "-r", "-z", input.commit]))
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode = "", , oid = ""] = entry.slice(0, tab).split(" ");
        return [entry.slice(tab + 1), { mode, oid }] as const;
      }),
  );
}

/** An object's bytes, read by Git in the repository at `repoPath`. */
export function blobBytes(input: {
  repoPath: string;
  oid: string;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", input.repoPath, "cat-file", "blob", input.oid],
      { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
