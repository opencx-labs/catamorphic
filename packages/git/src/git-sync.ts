import { getTracer, withSpan } from "@catamorphic/otel";
import { publishedRef } from "@catamorphic/workflow/project-layout";
import { nativeGit } from "./native-git.js";
import type { RemoteBackend } from "./types.js";

const tracer = getTracer("@catamorphic/git");

/**
 * Server-orchestrated Git transport between a repository on this machine's
 * disk (a checkout, a bare repository made for one operation) and a
 * project's origin (ADRs 0356, 0374).
 * Histories move as packs, built and read by the Git program: only what
 * the receiving side lacks travels, and nothing here walks a history or
 * holds its objects in memory.
 */

/** A repository on this machine's disk: a checkout, or a bare one (ADR 0374). */
export interface LocalRepository {
  readonly repoPath: string;
}

export interface PushOpts {
  dev: LocalRepository;
  remote: Pick<RemoteBackend, "withOrigin">;
  tenantId: string;
  projectId: string;
  /** Branch on the remote to push to. Defaults to `main`. */
  remoteBranch?: string;
  /** SHA on the dev side to push. Defaults to the tip of the current branch. */
  localSha?: string;
  /** The published ref from which this update was prepared, when known. */
  expected?: string;
  /**
   * Move the branch even when it is not a fast-forward. Only for branches
   * Work owns outright, such as a session's `sessions/<id>` whose base moved.
   */
  force?: boolean;
}

export interface FetchOpts {
  dev: LocalRepository;
  remote: Pick<RemoteBackend, "withOrigin">;
  tenantId: string;
  projectId: string;
  remoteBranch?: string;
  /**
   * `dev` is a copy Work manages on this machine: an origin that keeps its
   * objects here lends them to it instead of copying them.
   */
  borrow?: boolean;
}

/**
 * Publish a commit of the dev repository as a branch of the origin: the
 * origin takes what it lacks, then the branch moves by compare-and-swap.
 * Throws if the push would not be a fast-forward (caller should pull first).
 */
export async function push(opts: PushOpts): Promise<{ sha: string }> {
  const branch = opts.remoteBranch ?? "main";
  const localSha =
    opts.localSha ??
    (
      await nativeGit(opts.dev.repoPath, ["rev-parse", "--verify", "HEAD"])
    ).trim();

  return withSpan(
    {
      tracer,
      name: "git.publish",
      attributes: {
        "catamorphic.tenant.id": opts.tenantId,
        "catamorphic.project.id": opts.projectId,
        "catamorphic.git.branch": branch,
      },
    },
    () =>
      opts.remote.withOrigin(opts.tenantId, opts.projectId, async (origin) => {
        const ref = `refs/heads/${branch}`;
        const currentRemote = await origin.resolveRef(ref);

        if (currentRemote === localSha) {
          return { sha: localSha };
        }

        if (opts.expected !== undefined && currentRemote !== opts.expected)
          throw new Error(
            "The workspace checkpoint changed before it could be published.",
          );

        if (currentRemote && !opts.force) {
          const fastForward = await isAncestor({
            repoPath: opts.dev.repoPath,
            ancestor: currentRemote,
            descendant: localSha,
          });
          if (!fastForward) {
            throw new PushNotFastForwardError({
              localSha,
              remoteSha: currentRemote,
            });
          }
        }

        await origin.receive({
          repoPath: opts.dev.repoPath,
          commit: localSha,
          ref,
        });

        await origin.updateRef({
          ref,
          sha: localSha,
          expected: currentRemote,
        });

        await syncRemoteTrackingRef({
          repoPath: opts.dev.repoPath,
          branch,
          sha: localSha,
        });

        return { sha: localSha };
      }),
  );
}

/**
 * Make the tip of the remote branch readable in the dev repo and update the
 * `refs/work/published/<branch>` tracking ref. Does not touch the working tree.
 */
export async function fetchRemote(opts: FetchOpts): Promise<{
  sha: string | null;
  alreadyUpToDate: boolean;
}> {
  const branch = opts.remoteBranch ?? "main";

  return withSpan(
    {
      tracer,
      name: "git.fetch",
      attributes: {
        "catamorphic.tenant.id": opts.tenantId,
        "catamorphic.project.id": opts.projectId,
        "catamorphic.git.branch": branch,
      },
    },
    () =>
      opts.remote.withOrigin(opts.tenantId, opts.projectId, async (origin) => {
        const ref = `refs/heads/${branch}`;
        const remoteSha = await origin.resolveRef(ref);
        if (!remoteSha) return { sha: null, alreadyUpToDate: true };

        const alreadyUpToDate = await hasCommit({
          repoPath: opts.dev.repoPath,
          sha: remoteSha,
        });

        // A copy that borrows reads a new commit the moment its origin
        // holds it, and not yet where that commit's history ends: it is
        // told every time (ADR 0371), which costs a file's comparison.
        if (!alreadyUpToDate || opts.borrow)
          await origin.send({
            repoPath: opts.dev.repoPath,
            commit: remoteSha,
            ...(opts.borrow ? { borrow: true } : {}),
          });

        await syncRemoteTrackingRef({
          repoPath: opts.dev.repoPath,
          branch,
          sha: remoteSha,
        });

        return { sha: remoteSha, alreadyUpToDate };
      }),
  );
}

export class PushNotFastForwardError extends Error {
  readonly localSha: string;
  readonly remoteSha: string;
  constructor(opts: { localSha: string; remoteSha: string }) {
    super(
      `Push is not a fast-forward (local ${opts.localSha.slice(0, 8)} vs remote ${opts.remoteSha.slice(0, 8)})`,
    );
    this.name = "PushNotFastForwardError";
    this.localSha = opts.localSha;
    this.remoteSha = opts.remoteSha;
  }
}

function isAncestor(opts: {
  repoPath: string;
  ancestor: string;
  descendant: string;
}): Promise<boolean> {
  if (opts.ancestor === opts.descendant) return Promise.resolve(true);
  return nativeGit(opts.repoPath, [
    "merge-base",
    "--is-ancestor",
    opts.ancestor,
    opts.descendant,
  ]).then(
    () => true,
    () => false,
  );
}

function hasCommit(opts: { repoPath: string; sha: string }): Promise<boolean> {
  return nativeGit(opts.repoPath, [
    "cat-file",
    "-e",
    `${opts.sha}^{commit}`,
  ]).then(
    () => true,
    () => false,
  );
}

async function syncRemoteTrackingRef(opts: {
  repoPath: string;
  branch: string;
  sha: string;
}): Promise<void> {
  await nativeGit(opts.repoPath, [
    "update-ref",
    publishedRef(opts.branch),
    opts.sha,
  ]);
}
