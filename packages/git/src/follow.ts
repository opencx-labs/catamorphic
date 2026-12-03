import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getTracer, withSpan } from "@catamorphic/otel";
import { closeObjectReaders } from "./git-objects.js";
import {
  gitErrorText,
  initManagedRepository,
  type NativeGitAuth,
  nativeGit,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import { isValidRefName } from "./ref-names.js";
import type { GitCredentials, OriginRepo, RemoteBackend } from "./types.js";

const tracer = getTracer("@catamorphic/git");

const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const MAIN = "refs/heads/main";

/*
 * A project attached to a repository on a code host follows it (ADR 0371).
 * The code host is the record of the repository's history; Work's origin
 * holds one snapshot of each commit its `main` stood on, and nothing of
 * what came before. `main` is never written by Work there (ADR 0170), so
 * following is not a merge and not a fast-forward: `main` is whatever the
 * code host's branch is, provided the commit `main` leaves is the code
 * host's too.
 */

export type FollowOutcome =
  /** The code host has no such branch. */
  | { status: "missing"; main: string | null }
  /** `main` already stands where the code host's branch does. */
  | { status: "unchanged"; main: string }
  | { status: "moved"; main: string; previous: string | null }
  /**
   * `main` holds a commit the code host does not have, so it was written
   * here and not followed. It stays until the code host has it.
   */
  | { status: "diverged"; main: string; remote: string };

function authFor(opts: {
  url: string;
  credentials?: GitCredentials;
}): NativeGitAuth | undefined {
  return opts.credentials ? { ...opts.credentials, url: opts.url } : undefined;
}

/** A folder that is no repository: Git there asks a remote, and reads nothing. */
function nowhere(): string {
  return tmpdir();
}

/** The commit a branch of a network remote stands on now, or null. */
export async function remoteBranchTip(opts: {
  url: string;
  credentials?: GitCredentials;
  branch: string;
}): Promise<string | null> {
  if (!isValidRefName(opts.branch) || opts.branch.startsWith("-"))
    throw new Error(`'${opts.branch}' is not a branch name`);
  const listed = await nativeGit(
    nowhere(),
    ["ls-remote", "--end-of-options", opts.url, `refs/heads/${opts.branch}`],
    authFor(opts),
    { managed: true },
  ).catch((error: unknown) => {
    throw new Error(
      `Could not reach the repository to read '${opts.branch}': ${gitErrorText(error)}`,
    );
  });
  const sha = listed.trim().split(/\s+/)[0];
  return sha && COMMIT.test(sha) ? sha : null;
}

/** The branch a network remote names as its default, or null. */
export async function remoteDefaultBranch(opts: {
  url: string;
  credentials?: GitCredentials;
}): Promise<string | null> {
  const listed = await nativeGit(
    nowhere(),
    ["ls-remote", "--symref", "--end-of-options", opts.url, "HEAD"],
    authFor(opts),
    { managed: true },
  ).catch((error: unknown) => {
    throw new Error(
      `Could not reach the repository to clone it: ${gitErrorText(error)}`,
    );
  });
  const branch = listed.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1];
  return branch && isValidRefName(branch) ? branch : null;
}

/**
 * What Git says when a remote refuses a commit asked for by id because it
 * does not have it, or does not serve it. Only this is "not served".
 */
const NOT_SERVED =
  /not our ref|unadvertised object|couldn't find remote ref|could not find remote ref/i;

/**
 * Whether a network remote serves `commit` when asked for it by id: the
 * commit alone, into a repository that holds nothing and is thrown away.
 * A commit the remote never had is refused; that is the answer. A fetch
 * that fails any other way (the network, a credential) is thrown: a remote
 * that could not be asked has not said the commit is missing.
 */
export async function remoteServesCommit(opts: {
  url: string;
  credentials?: GitCredentials;
  commit: string;
}): Promise<boolean> {
  if (!COMMIT.test(opts.commit)) return false;
  const probe = await fs.mkdtemp(path.join(tmpdir(), "work-probe-"));
  try {
    await initManagedRepository({
      path: probe,
      bare: true,
      objectFormat: opts.commit.length === 64 ? "sha256" : "sha1",
    });
    return await nativeGit(
      probe,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--depth=1",
        "--filter=tree:0",
        "--end-of-options",
        opts.url,
        opts.commit,
      ],
      authFor(opts),
      { timeoutMs: TRANSFER_TIMEOUT_MS },
    ).then(
      () => true,
      (error: unknown) => {
        const said = gitErrorText(error);
        if (NOT_SERVED.test(said)) return false;
        throw new Error(
          `Could not ask the repository for ${opts.commit.slice(0, 12)}: ${said}`,
        );
      },
    );
  } finally {
    await fs.rm(probe, { recursive: true, force: true });
  }
}

/**
 * Take the commit `branch` of a network remote stands on into `origin`, as
 * a snapshot, and return it. It is fetched with no history into a bare
 * repository of its own that borrows what the origin holds of `have` (the
 * commit the origin's `main` stands on), so only what differs from that
 * snapshot travels, and no working tree is ever written.
 */
async function takeSnapshot(opts: {
  origin: OriginRepo;
  url: string;
  credentials?: GitCredentials;
  branch: string;
  have: string | null;
}): Promise<string> {
  const scratch = await fs.mkdtemp(path.join(tmpdir(), "work-follow-"));
  try {
    await initManagedRepository({
      path: scratch,
      bare: true,
      objectFormat: opts.have?.length === 64 ? "sha256" : "sha1",
    });
    if (opts.have) {
      await opts.origin.send({
        repoPath: scratch,
        commit: opts.have,
        borrow: true,
      });
      // A ref of its own at what it borrows: the remote is told the
      // repository has that snapshot, and sends what differs from it.
      await nativeGit(scratch, ["update-ref", "refs/work/have", opts.have]);
    }
    await nativeGit(
      scratch,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--depth=1",
        "--end-of-options",
        opts.url,
        `+refs/heads/${opts.branch}:refs/work/tip`,
      ],
      authFor(opts),
      { timeoutMs: TRANSFER_TIMEOUT_MS },
    ).catch((error: unknown) => {
      throw new Error(
        `Could not fetch '${opts.branch}' of the repository: ${gitErrorText(error)}`,
      );
    });
    const tip = (
      await nativeGit(scratch, [
        "rev-parse",
        "--verify",
        "refs/work/tip^{commit}",
      ])
    ).trim();
    await opts.origin.receive({ repoPath: scratch, commit: tip, ref: MAIN });
    return tip;
  } finally {
    closeObjectReaders(scratch);
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Move a project's `main` to where `branch` of its code host stands. When
 * nothing moved, this asks the remote one question and reads one ref.
 * When it moved, the new commit is taken as a snapshot, recorded as a
 * commit `main` stood on, and `main` is set to it by compare-and-swap.
 *
 * What replaces a fast-forward check, now that the commits between two
 * tips are not held: the commit `main` leaves must be the code host's own.
 * It is, when this recorded it as followed; otherwise the code host is
 * asked for it by id. A `main` the code host does not have was written
 * here, and is never replaced (`diverged`).
 */
export async function followRemoteBranch(opts: {
  remote: Pick<RemoteBackend, "withOrigin">;
  tenantId: string;
  projectId: string;
  url: string;
  credentials?: GitCredentials;
  branch: string;
}): Promise<FollowOutcome> {
  return withSpan(
    {
      tracer,
      name: "git.follow",
      attributes: {
        "catamorphic.tenant.id": opts.tenantId,
        "catamorphic.project.id": opts.projectId,
        "catamorphic.git.branch": opts.branch,
      },
    },
    async (span) => {
      const remote = await remoteBranchTip(opts);
      return opts.remote.withOrigin(
        opts.tenantId,
        opts.projectId,
        async (origin): Promise<FollowOutcome> => {
          const previous = await origin.resolveRef(MAIN);
          span.setAttribute(
            "catamorphic.git.moved",
            remote !== null && remote !== previous,
          );
          if (!remote) return { status: "missing", main: previous };
          if (remote === previous) return { status: "unchanged", main: remote };
          if (previous) {
            if (
              !(await origin.wasMain(previous)) &&
              !(await remoteServesCommit({ ...opts, commit: previous }))
            )
              return { status: "diverged", main: previous, remote };
            // What `main` leaves stays published: by its record, and with
            // its history where the origin holds one.
            await origin.recordMain({
              commit: previous,
              history: !(await origin.isBoundary(previous)),
            });
          }
          const tip = await takeSnapshot({
            origin,
            url: opts.url,
            ...(opts.credentials ? { credentials: opts.credentials } : {}),
            branch: opts.branch,
            have: previous,
          });
          await origin.recordMain({ commit: tip });
          await origin.updateRef({ ref: MAIN, sha: tip, expected: previous });
          return { status: "moved", main: tip, previous };
        },
      );
    },
  );
}
