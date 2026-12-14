import { nativeGit, nativeGitBytes, wasStopped } from "./native-git.js";

/*
 * Moving a chat's work onto a new base on the server (ADR 0374), where a
 * chat keeps no working tree: plumbing in a bare repository. A rebase
 * replays each of the agent's commits as Git's own merge computes it
 * (`git merge-tree --write-tree`, Git 2.38), so renames are followed as a
 * rebase in a checkout follows them, and a commit that clashes is reported
 * with the paths it clashes on, never half applied.
 */

const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** Who records a replayed commit: Work, as a rebase in a checkout did. */
const COMMITTER = "Work <system@work.software>";

/** The most commits one move replays. */
export const MAX_REPLAYED_COMMITS = 1_000;

/** How long one move may take, as a rebase in a checkout was given. */
export const REPLAY_TIMEOUT_MS = 30 * 60_000;

/** A move stopped for running past its time: never a conflict. */
export class ReplayTimeoutError extends Error {
  constructor() {
    super(
      "Moving the workspace onto its new base took too long and was stopped",
    );
    this.name = "ReplayTimeoutError";
  }
}

/** How a replay ended. */
export type ReplayOutcome =
  | { status: "moved"; tip: string }
  /** A commit clashed with the new base; nothing was kept. */
  | { status: "conflict"; files: string[] };

/**
 * Replay the commits `start` has beyond `from` onto `to`, oldest first, in
 * the bare repository at `repoPath`, as `git rebase --onto <to> <from>`
 * would: merge commits are left out (their changes arrive with the commits
 * they merged), a commit the new base already holds (in its history, or
 * as a change it already makes) is dropped, and one that was empty from
 * the start is kept. Each commit keeps its author and message, byte for
 * byte. Nothing moves when one clashes: the clash is the answer. More than
 * `maxCommits` to replay is refused, and a replay that runs past
 * `timeoutMs` stops with {@link ReplayTimeoutError}. The repository must
 * hold `start`'s history back to `from`, and `to`.
 */
export async function replayCommits(opts: {
  repoPath: string;
  from: string;
  to: string;
  start: string;
  maxCommits?: number;
  timeoutMs?: number;
}): Promise<ReplayOutcome> {
  for (const id of [opts.from, opts.to, opts.start])
    if (!COMMIT.test(id))
      throw new Error("A workspace's base is named by a full commit id");
  const deadline = Date.now() + (opts.timeoutMs ?? REPLAY_TIMEOUT_MS);
  const left = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ReplayTimeoutError();
    return remaining;
  };
  const stopped = (error: unknown): never => {
    throw wasStopped(error) ? new ReplayTimeoutError() : error;
  };
  const git = (args: readonly string[]) =>
    nativeGit(opts.repoPath, args, undefined, { timeoutMs: left() }).then(
      (output) => output.trim(),
      stopped,
    );
  const bytes = (args: readonly string[], input?: Uint8Array) =>
    nativeGitBytes(opts.repoPath, args, input, { timeoutMs: left() }).catch(
      stopped,
    );
  const maxCommits = opts.maxCommits ?? MAX_REPLAYED_COMMITS;
  // Newest first and bounded, so a chat that merged a long history is
  // refused before anything is read for it; replayed oldest first.
  const commits = (
    await git([
      "rev-list",
      "--topo-order",
      "--no-merges",
      `--max-count=${maxCommits + 1}`,
      opts.start,
      "--not",
      opts.from,
      opts.to,
    ])
  )
    .split("\n")
    .filter(Boolean)
    .reverse();
  if (commits.length > maxCommits)
    throw new Error(
      `The workspace holds more than ${maxCommits} commits of its own beyond its base, more than a move replays. Squash or drop commits, or move it with update "reset".`,
    );
  const treeOf = async (commit: string | null) =>
    commit
      ? git(["rev-parse", "--verify", `${commit}^{tree}`])
      : Buffer.from(
          await bytes(
            ["hash-object", "-t", "tree", "--stdin"],
            new Uint8Array(),
          ),
        )
          .toString("utf8")
          .trim();
  let tip = opts.to;
  let onto = await treeOf(opts.to);
  for (const commit of commits) {
    const raw = Buffer.from(await bytes(["cat-file", "commit", commit]));
    const header = raw
      .subarray(0, Math.max(0, raw.indexOf("\n\n")))
      .toString("utf8");
    const after = /^tree ([0-9a-f]+)$/m.exec(header)?.[1] ?? "";
    const parent = /^parent ([0-9a-f]+)$/m.exec(header)?.[1] ?? null;
    const before = await treeOf(parent);
    let tree: string;
    if (before === after) tree = onto;
    else {
      const merged = await mergeTrees({
        base: before,
        ours: onto,
        theirs: after,
        git,
        bytes,
      });
      if (merged.status === "conflict") return merged;
      // The new base already makes this change.
      if (merged.tree === onto) continue;
      tree = merged.tree;
    }
    tip = await recommit({ raw, tree, parent: tip, bytes });
    onto = tree;
  }
  return { status: "moved", tip };
}

type Git = (args: readonly string[]) => Promise<string>;
type GitBytes = (
  args: readonly string[],
  input?: Uint8Array,
) => Promise<Uint8Array>;

/**
 * The three-way merge of two trees over a common one, as Git merges two
 * branches: three commits that stand for them are written so that `base`
 * is the only common history, and `merge-tree` is asked of those.
 */
async function mergeTrees(input: {
  base: string;
  ours: string;
  theirs: string;
  git: Git;
  bytes: GitBytes;
}): Promise<
  { status: "merged"; tree: string } | { status: "conflict"; files: string[] }
> {
  const stand = (tree: string, parent?: string) =>
    input.git([
      "commit-tree",
      tree,
      ...(parent ? ["-p", parent] : []),
      "-m",
      "Work: replay",
    ]);
  const base = await stand(input.base);
  const ours = await stand(input.ours, base);
  const theirs = await stand(input.theirs, base);
  const result = await input
    .bytes([
      "merge-tree",
      "--write-tree",
      "--no-messages",
      "--name-only",
      "-z",
      ours,
      theirs,
    ])
    .then(
      (stdout) => ({ clean: true, stdout }),
      (error: unknown) => {
        // Exit status 1 is a merge that clashed; anything else is a failure.
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === 1 &&
          "stdout" in error &&
          error.stdout instanceof Uint8Array
        )
          return { clean: false, stdout: error.stdout };
        throw error;
      },
    );
  // `<tree>\0<path>\0...`: NUL-separated, every name as Git stores it.
  const [tree = "", ...files] = Buffer.from(result.stdout)
    .toString("utf8")
    .split("\0");
  if (!COMMIT.test(tree)) throw new Error("Git did not write a merged tree");
  if (result.clean) return { status: "merged", tree };
  return {
    status: "conflict",
    files: [...new Set(files.filter(Boolean))],
  };
}

/**
 * A commit's own bytes (`raw`) again with `tree` on `parent`: its author,
 * encoding and message exactly as they were, with Work as its committer
 * now.
 */
async function recommit(input: {
  raw: Buffer;
  tree: string;
  parent: string;
  bytes: GitBytes;
}): Promise<string> {
  const split = input.raw.indexOf("\n\n");
  // Latin-1 reads each byte as one character and writes it back as that
  // byte: a name in any encoding comes back as it was.
  const headers = input.raw
    .subarray(0, split < 0 ? input.raw.length : split)
    .toString("latin1");
  const message = split < 0 ? Buffer.alloc(0) : input.raw.subarray(split + 2);
  const author = /^author (.+)$/m.exec(headers)?.[1];
  if (!author) throw new Error("A commit to replay names no author");
  const encoding = /^encoding (.+)$/m.exec(headers)?.[1];
  const seconds = Math.floor(Date.now() / 1000);
  const head = [
    `tree ${input.tree}`,
    `parent ${input.parent}`,
    `author ${author}`,
    `committer ${COMMITTER} ${seconds} +0000`,
    ...(encoding ? [`encoding ${encoding}`] : []),
    "",
    "",
  ].join("\n");
  return Buffer.from(
    await input.bytes(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      new Uint8Array(Buffer.concat([Buffer.from(head, "latin1"), message])),
    ),
  )
    .toString("utf8")
    .trim();
}
