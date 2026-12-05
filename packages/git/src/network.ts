import { getTracer, withSpan } from "@catamorphic/otel";
import { MANAGED_BRANCH_PREFIX } from "@catamorphic/workflow/project-layout";
import {
  gitErrorText,
  type NativeGitAuth,
  nativeGit,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import { isValidRefName } from "./ref-names.js";
import type { GitCredentials } from "./types.js";

const tracer = getTracer("@catamorphic/git");

export interface CloneFromRemoteOptions {
  /**
   * The repository is a copy Work manages, not a person's own folder: one
   * branch arrives, as the local `main`, with no remote of its own.
   */
  managed?: boolean;
  /** Directory that already holds an initialized (empty) git repo. */
  repoPath: string;
  url: string;
  credentials?: GitCredentials;
  /** Branch to clone; defaults to the remote's default branch. */
  branch?: string;
}

function authFor(opts: {
  url: string;
  credentials?: GitCredentials;
}): NativeGitAuth | undefined {
  return opts.credentials ? { ...opts.credentials, url: opts.url } : undefined;
}

/**
 * Populate a freshly-initialized repo from a network git remote (e.g. a
 * GitHub repository), with the Git program: the history arrives as packs,
 * whatever its size. A person's own folder becomes an ordinary clone on the
 * remote's branch. A copy Work manages receives that one branch as its
 * local `main` regardless of the remote's branch name: Work's internal sync
 * (`git-sync`, drafts, checkout seeding) assumes `main` throughout, so the
 * remote branch name is only remembered by the caller for push-back.
 *
 * Returns the checked-out sha and the remote's branch name.
 */
export async function cloneFromRemote(
  opts: CloneFromRemoteOptions,
): Promise<{ sha: string; remoteBranch: string }> {
  return withSpan(
    {
      tracer,
      name: "git.clone",
      attributes: { "catamorphic.git.managed": opts.managed ?? false },
    },
    async () => {
      const auth = authFor(opts);
      const transfer = { timeoutMs: TRANSFER_TIMEOUT_MS };
      if (!opts.managed) {
        await nativeGit(opts.repoPath, [
          "remote",
          "add",
          "--end-of-options",
          "origin",
          opts.url,
        ]);
        await nativeGit(
          opts.repoPath,
          ["fetch", "--tags", "origin"],
          auth,
          transfer,
        );
        const remoteBranch =
          opts.branch ??
          (
            await nativeGit(
              opts.repoPath,
              ["ls-remote", "--symref", "origin", "HEAD"],
              auth,
            )
          ).match(/ref: refs\/heads\/(.+)\tHEAD/)?.[1];
        if (!remoteBranch)
          throw new Error("The repository has no default branch to check out");
        await nativeGit(opts.repoPath, [
          "checkout",
          "-B",
          remoteBranch,
          "--track",
          `origin/${remoteBranch}`,
        ]);
        await nativeGit(opts.repoPath, [
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          `refs/remotes/origin/${remoteBranch}`,
        ]);
        return {
          sha: (await nativeGit(opts.repoPath, ["rev-parse", "HEAD"])).trim(),
          remoteBranch,
        };
      }
      const remoteBranch =
        opts.branch ??
        (
          await nativeGit(
            opts.repoPath,
            ["ls-remote", "--symref", "--end-of-options", opts.url, "HEAD"],
            auth,
          ).catch((error: unknown) => {
            throw new Error(
              `Could not reach the repository to clone it: ${gitErrorText(error)}`,
            );
          })
        ).match(/ref: refs\/heads\/(.+)\tHEAD/)?.[1];
      if (!remoteBranch || !isValidRefName(remoteBranch))
        throw new Error(`Remote '${opts.url}' has no commits to clone`);
      await nativeGit(
        opts.repoPath,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          // The copy is new and empty: its unborn `main` is what arrives.
          "--update-head-ok",
          "--end-of-options",
          opts.url,
          `+refs/heads/${remoteBranch}:refs/heads/main`,
        ],
        auth,
        transfer,
      ).catch((error: unknown) => {
        throw new Error(
          `Could not clone '${remoteBranch}' of the repository: ${gitErrorText(error)}`,
        );
      });
      await nativeGit(
        opts.repoPath,
        ["reset", "--quiet", "--hard", "refs/heads/main"],
        undefined,
        transfer,
      );
      return {
        sha: (await nativeGit(opts.repoPath, ["rev-parse", "HEAD"])).trim(),
        remoteBranch,
      };
    },
  );
}

/**
 * Who created a linked network remote (ADR 0170). `owned`: Work created the
 * repository, so ADR 0044 sync may update its tracked branch. `attached`: the
 * repository existed before Work (an opened folder with an origin, a clone,
 * an imported company repository). Work never updates its default branch or
 * any branch it did not create there.
 */
export type RemoteOwnership = "owned" | "attached";

export class RemotePushRefusedError extends Error {
  constructor(
    readonly remoteBranch: string,
    reason: string,
  ) {
    super(`Work will not push '${remoteBranch}': ${reason}`);
    this.name = "RemotePushRefusedError";
  }
}

/** Whether `branch` is one Work creates: `work/<something>`. */
export function isManagedBranch(branch: string): boolean {
  return (
    branch.startsWith(MANAGED_BRANCH_PREFIX) &&
    branch.length > MANAGED_BRANCH_PREFIX.length
  );
}

/**
 * The one push rule (ADRs 0170, 0345). On an attached remote Work may only
 * create or fast-forward branches under `work/`; the default branch and
 * every other branch belong to the people who share the repository.
 * History there is rewritten in one case only: a chat force-updates its
 * own `work/` branch with a lease on the commit it last pushed, so
 * anything anyone else pushed there refuses the push instead of being
 * overwritten. Owned remotes are unrestricted.
 */
export function assertPushAllowed(input: {
  ownership: RemoteOwnership;
  remoteBranch: string;
  force?: boolean;
  /** The push names the commit it expects to replace. */
  lease?: boolean;
}): void {
  if (input.ownership === "owned") return;
  if (!isManagedBranch(input.remoteBranch)) {
    throw new RemotePushRefusedError(
      input.remoteBranch,
      `this repository is attached, so Work only pushes branches it creates under '${MANAGED_BRANCH_PREFIX}'. Open a pull request instead.`,
    );
  }
  if (input.force && !input.lease) {
    throw new RemotePushRefusedError(
      input.remoteBranch,
      "Work never rewrites history in an attached repository.",
    );
  }
}

/**
 * Push a local ref to a network git remote, bypassing the repo's configured
 * `origin` (which catamorphic points at its internal remote backend). Every
 * network push goes through here, so {@link assertPushAllowed} decides what
 * may reach a remote before anything is sent.
 */
export async function pushToRemote(opts: {
  repoPath: string;
  url: string;
  credentials?: GitCredentials;
  /** Who created the remote: attached remotes only accept Work's branches. */
  ownership: RemoteOwnership;
  /** Local ref to push. */
  ref: string;
  /** Branch name on the remote (a plain name, not `refs/heads/...`). */
  remoteBranch: string;
  force?: boolean;
  /**
   * Replace the branch only while it still holds `expected` (null: only
   * while it does not exist).
   */
  lease?: { expected: string | null };
}): Promise<void> {
  const { ref, remoteBranch } = opts;
  // Plain names only: a `+`, `:` or leading `-` would smuggle a forced or
  // retargeted refspec past the rule below.
  for (const name of [ref, remoteBranch]) {
    if (!name || /[:\s+]|^-|^refs\/heads\//.test(name)) {
      throw new RemotePushRefusedError(name, "not a plain branch or ref name.");
    }
  }
  assertPushAllowed({
    ownership: opts.ownership,
    remoteBranch,
    force: opts.force ?? opts.lease !== undefined,
    lease: opts.lease !== undefined,
  });
  if (opts.lease) {
    const expected = opts.lease.expected ?? "";
    if (expected && !/^[0-9a-f]{40,64}$/.test(expected))
      throw new RemotePushRefusedError(
        remoteBranch,
        "a push with a lease names the commit it replaces.",
      );
    await pushWithLease({
      repoPath: opts.repoPath,
      url: opts.url,
      ref,
      target: `refs/heads/${remoteBranch}`,
      expected,
      auth: opts.credentials
        ? { ...opts.credentials, url: opts.url }
        : undefined,
    });
    return;
  }
  await nativeGit(
    opts.repoPath,
    [
      "push",
      "--quiet",
      // No lease names what a plain force replaces: a remote given by its
      // address has no tracking ref to compare with.
      ...(opts.force ? ["--force"] : []),
      "--end-of-options",
      opts.url,
      `${ref}:refs/heads/${remoteBranch}`,
    ],
    authFor(opts),
  );
}

function pushWithLease(input: {
  repoPath: string;
  url: string;
  ref: string;
  target: string;
  expected: string;
  auth: NativeGitAuth | undefined;
}): Promise<string> {
  return nativeGit(
    input.repoPath,
    [
      // A chat stands on one commit of the repository (ADR 0371), which is
      // seldom where any of the remote's branches stands by now. Git's
      // push leaves out only what the remote's refs name, so it would send
      // that whole snapshot; asked first what the two have in common, the
      // remote says it has the base, and the chat's own commits travel. A
      // remote that cannot answer is pushed to as before.
      "-c",
      "push.negotiate=true",
      "push",
      "--porcelain",
      "--no-follow-tags",
      `--force-with-lease=${input.target}:${input.expected}`,
      "--end-of-options",
      input.url,
      `${input.ref}:${input.target}`,
    ],
    input.auth,
  );
}

/** The branch a chat last pushed to the project's repository (ADR 0345). */
export interface PushedBranch {
  branch: string;
  commit: string;
}

/**
 * Push a chat's branch (ADR 0345): a `work/` branch it creates, moves
 * forward, or, after a rebase, replaces. It replaces only a branch it
 * pushed before, and only while that branch still holds the commit it last
 * pushed there; anything a person or another chat pushed since refuses
 * the push. Never a branch outside `work/`, and never a deletion.
 */
export async function pushOwnBranch(opts: {
  repoPath: string;
  url: string;
  credentials?: GitCredentials;
  ownership: RemoteOwnership;
  /** The local commit to push. */
  commit: string;
  remoteBranch: string;
  /** What this chat last pushed, when it pushed before. */
  pushed?: PushedBranch;
}): Promise<{
  outcome: "created" | "updated" | "replaced" | "unchanged";
  /** This chat created the branch or updated the exact tip it owned. */
  recordOwnership: boolean;
}> {
  const { remoteBranch, commit } = opts;
  if (!isManagedBranch(remoteBranch) || !isValidRefName(remoteBranch))
    throw new RemotePushRefusedError(
      remoteBranch,
      `a chat pushes only its own branch under '${MANAGED_BRANCH_PREFIX}'.`,
    );
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(commit))
    throw new RemotePushRefusedError(remoteBranch, "not a commit to push.");
  assertPushAllowed({
    ownership: opts.ownership,
    remoteBranch,
    force: true,
    lease: true,
  });
  const auth = opts.credentials
    ? { ...opts.credentials, url: opts.url }
    : undefined;
  const target = `refs/heads/${remoteBranch}`;
  const listed = await nativeGit(
    opts.repoPath,
    ["ls-remote", "--symref", "--end-of-options", opts.url, "HEAD", target],
    auth,
  );
  const refs = new Map<string, string>();
  for (const line of listed.split("\n")) {
    const [value, name] = line.split("\t");
    if (name && value && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(value))
      refs.set(name, value);
  }
  const defaultRef = listed.match(/^ref: (refs\/heads\/[^\t\n]+)\tHEAD$/m)?.[1];
  if (!defaultRef || !refs.get("HEAD"))
    throw new RemotePushRefusedError(
      remoteBranch,
      "the remote names no default branch, so Work cannot check this push.",
    );
  if (target === defaultRef)
    throw new RemotePushRefusedError(
      remoteBranch,
      "Work cannot push a chat to the repository's default branch.",
    );

  const remote = refs.get(target);
  const push = async (expected: string) => {
    const output = await pushWithLease({
      repoPath: opts.repoPath,
      url: opts.url,
      ref: commit,
      target,
      expected,
      auth,
    }).catch((error: unknown) => {
      throw isStaleLease(error)
        ? new RemotePushRefusedError(
            remoteBranch,
            "the branch changed in the repository while it was being pushed. Try again.",
          )
        : error;
    });
    // If another caller pushed this exact commit in the meantime, Git can
    // report success without updating the ref, even with a lease.
    const status = output
      .split("\n")
      .find((line) => line.split("\t")[1]?.endsWith(`:${target}`))?.[0];
    if (status === "=") return false;
    if (status === "*" || status === "+" || status === " ") return true;
    throw new Error("Git did not confirm what happened to the pushed branch.");
  };
  const unchanged: Awaited<ReturnType<typeof pushOwnBranch>> = {
    outcome: "unchanged",
    recordOwnership: false,
  };
  if (!remote)
    return (await push(""))
      ? { outcome: "created", recordOwnership: true }
      : unchanged;
  if (remote === commit) return unchanged;

  const ownsTip =
    opts.pushed?.branch === remoteBranch && opts.pushed.commit === remote;
  const forward = await nativeGit(opts.repoPath, [
    "merge-base",
    "--is-ancestor",
    remote,
    commit,
  ]).then(
    () => true,
    () => false,
  );
  if (forward)
    return (await push(remote))
      ? { outcome: "updated", recordOwnership: ownsTip }
      : unchanged;

  if (opts.pushed?.branch !== remoteBranch)
    throw new RemotePushRefusedError(
      remoteBranch,
      "a branch of that name is already in the repository with other commits, and this chat did not create it. Switch to another branch name and try again.",
    );
  if (!ownsTip)
    throw new RemotePushRefusedError(
      remoteBranch,
      "someone else pushed to this branch since this chat last did, so it was not overwritten. Fetch the branch, rebase or merge onto it, and try again.",
    );
  return (await push(remote))
    ? { outcome: "replaced", recordOwnership: true }
    : unchanged;
}

function isStaleLease(error: unknown): boolean {
  const text =
    error && typeof error === "object" && "stderr" in error
      ? String(error.stderr)
      : error instanceof Error
        ? error.message
        : "";
  return /stale info|\[rejected\]|already exists/i.test(text);
}

/**
 * Fetch a branch from a network remote without touching the working tree
 * or any branch. Returns the fetched sha (null when the remote branch does
 * not exist).
 */
export async function fetchFromRemote(opts: {
  repoPath: string;
  url: string;
  credentials?: GitCredentials;
  branch: string;
}): Promise<{ sha: string | null }> {
  if (!isValidRefName(opts.branch) || opts.branch.startsWith("-"))
    throw new Error(`'${opts.branch}' is not a branch name`);
  const auth = authFor(opts);
  const listed = (
    await nativeGit(
      opts.repoPath,
      ["ls-remote", "--end-of-options", opts.url, `refs/heads/${opts.branch}`],
      auth,
    )
  ).trim();
  const sha = listed.split(/\s+/)[0];
  if (!sha || !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(sha)) return { sha: null };
  // Kept under a ref of Work's own, apart from the host's internal origin,
  // so what was fetched stays reachable.
  await nativeGit(
    opts.repoPath,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--end-of-options",
      opts.url,
      `+refs/heads/${opts.branch}:refs/work/network/${opts.branch}`,
    ],
    auth,
    { timeoutMs: TRANSFER_TIMEOUT_MS },
  );
  return {
    sha: (
      await nativeGit(opts.repoPath, [
        "rev-parse",
        "--verify",
        `refs/work/network/${opts.branch}^{commit}`,
      ])
    ).trim(),
  };
}
