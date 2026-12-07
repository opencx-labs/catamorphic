import { nativeGit, nativeGitBytes } from "./native-git.js";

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

/** How a replay ended. */
export type ReplayOutcome =
  | { status: "moved"; tip: string }
  /** A commit clashed with the new base; nothing was kept. */
  | { status: "conflict"; files: string[] };

/**
 * Replay the commits `start` has beyond `from` onto `to`, oldest first, in
 * the bare repository at `repoPath`, as `git rebase --onto <to> <from>`
 * would: merge commits are left out (their changes arrive with the commits
 * they merged), a commit that the new base already holds is dropped, and
 * one that was empty from the start is kept. Each commit keeps its author
 * and message. Nothing moves when one clashes: the clash is the answer.
 * The repository must hold `start`'s history back to `from`, and `to`.
 */
export async function replayCommits(opts: {
  repoPath: string;
  from: string;
  to: string;
  start: string;
}): Promise<ReplayOutcome> {
  for (const id of [opts.from, opts.to, opts.start])
    if (!COMMIT.test(id))
      throw new Error("A workspace's base is named by a full commit id");
  const git = (args: readonly string[]) =>
    nativeGit(opts.repoPath, args).then((output) => output.trim());
  const commits = (
    await git([
      "rev-list",
      "--reverse",
      "--topo-order",
      "--no-merges",
      opts.start,
      "--not",
      opts.from,
    ])
  )
    .split("\n")
    .filter(Boolean);
  const emptyTree = Buffer.from(
    await nativeGitBytes(
      opts.repoPath,
      ["hash-object", "-t", "tree", "--stdin"],
      new Uint8Array(),
    ),
  )
    .toString("utf8")
    .trim();
  let tip = opts.to;
  for (const commit of commits) {
    const raw = await git(["cat-file", "commit", commit]);
    const parent = /^parent ([0-9a-f]+)$/m.exec(
      raw.slice(0, raw.indexOf("\n\n")),
    )?.[1];
    const before = parent
      ? await git(["rev-parse", `${parent}^{tree}`])
      : emptyTree;
    const after = await git(["rev-parse", `${commit}^{tree}`]);
    const onto = await git(["rev-parse", `${tip}^{tree}`]);
    let tree: string;
    if (before === after) tree = onto;
    else {
      const merged = await mergeTrees({
        repoPath: opts.repoPath,
        base: before,
        ours: onto,
        theirs: after,
      });
      if (merged.status === "conflict") return merged;
      // The new base already holds this change.
      if (merged.tree === onto) continue;
      tree = merged.tree;
    }
    tip = await recommit({ repoPath: opts.repoPath, raw, tree, parent: tip });
  }
  return { status: "moved", tip };
}

/**
 * The three-way merge of two trees over a common one, as Git merges two
 * branches: three commits that stand for them are written so that `base`
 * is the only common history, and `merge-tree` is asked of those.
 */
async function mergeTrees(input: {
  repoPath: string;
  base: string;
  ours: string;
  theirs: string;
}): Promise<
  | { status: "merged"; tree: string }
  | { status: "conflict"; files: string[] }
> {
  const git = (args: readonly string[]) =>
    nativeGit(input.repoPath, args).then((output) => output.trim());
  const stand = (tree: string, parent?: string) =>
    git([
      "commit-tree",
      tree,
      ...(parent ? ["-p", parent] : []),
      "-m",
      "Work: replay",
    ]);
  const base = await stand(input.base);
  const ours = await stand(input.ours, base);
  const theirs = await stand(input.theirs, base);
  const result = await nativeGitBytes(input.repoPath, [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    "--name-only",
    "-z",
    ours,
    theirs,
  ]).then(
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
 * `raw` (a commit's text) again with `tree` on `parent`: its author,
 * encoding and message as they were, with Work as its committer now.
 */
async function recommit(input: {
  repoPath: string;
  raw: string;
  tree: string;
  parent: string;
}): Promise<string> {
  const split = input.raw.indexOf("\n\n");
  const headers = input.raw.slice(0, split < 0 ? input.raw.length : split);
  const message = split < 0 ? "" : input.raw.slice(split + 2);
  const author = /^author (.+)$/m.exec(headers)?.[1];
  if (!author) throw new Error("A commit to replay names no author");
  const encoding = /^encoding (.+)$/m.exec(headers)?.[1];
  const seconds = Math.floor(Date.now() / 1000);
  const text = [
    `tree ${input.tree}`,
    `parent ${input.parent}`,
    `author ${author}`,
    `committer ${COMMITTER} ${seconds} +0000`,
    ...(encoding ? [`encoding ${encoding}`] : []),
    "",
    message.endsWith("\n") || message === "" ? message : `${message}\n`,
  ].join("\n");
  return Buffer.from(
    await nativeGitBytes(
      input.repoPath,
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      new TextEncoder().encode(text),
    ),
  )
    .toString("utf8")
    .trim();
}
