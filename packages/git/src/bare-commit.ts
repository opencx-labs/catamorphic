import { nativeGit, nativeGitBytes } from "./native-git.js";
import { isPersonalFile } from "./personal-files.js";
import { assertObjectId } from "./ref-names.js";

/** One file a bare commit writes (`content`) or removes (`null`). */
export interface BareFileChange {
  path: string;
  content: string | Uint8Array | null;
}

/**
 * A tree path as Git stores it: relative, with no empty, `.` or `..`
 * segment, never inside a Git directory, and never a personal file.
 */
function assertTreePath(filePath: string): void {
  const segments = filePath.split("/");
  if (
    filePath.length === 0 ||
    filePath.includes("\0") ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        segment.toLowerCase() === ".git",
    )
  )
    throw new Error(
      `'${filePath.slice(0, 200)}' is not a path a project can hold`,
    );
  if (isPersonalFile(filePath))
    throw new Error(
      "Personal files are local-only and cannot be accessed through project APIs",
    );
}

/**
 * Write a commit on `parent` with `changes` applied, in the bare repository
 * at `repoPath` (ADR 0374): through that repository's own index, with no
 * working tree, so a server writes a project's files as objects. A path
 * removed that the parent does not hold is left as it is. Every file is a
 * regular file. Returns the commit; nothing moves a ref.
 */
export async function commitFiles(input: {
  repoPath: string;
  /** The commit the changes apply to; none for a first commit. */
  parent: string | null;
  changes: readonly BareFileChange[];
  message: string;
  author: { name: string; email: string };
}): Promise<string> {
  if (input.parent) assertObjectId(input.parent);
  for (const change of input.changes) assertTreePath(change.path);
  const git = (args: readonly string[]) =>
    nativeGit(input.repoPath, args).then((output) => output.trim());
  await git(
    input.parent
      ? ["read-tree", `${input.parent}^{tree}`]
      : ["read-tree", "--empty"],
  );
  const zeros = "0".repeat(input.parent?.length ?? 40);
  const records: string[] = [];
  for (const change of input.changes) {
    if (change.content === null) {
      records.push(`0 ${zeros}\t${change.path}\0`);
      continue;
    }
    const oid = Buffer.from(
      await nativeGitBytes(
        input.repoPath,
        ["hash-object", "-w", "--stdin"],
        typeof change.content === "string"
          ? new TextEncoder().encode(change.content)
          : change.content,
      ),
    )
      .toString("utf8")
      .trim();
    records.push(`100644 ${oid}\t${change.path}\0`);
  }
  if (records.length > 0)
    await nativeGitBytes(
      input.repoPath,
      ["update-index", "-z", "--index-info"],
      new TextEncoder().encode(records.join("")),
    );
  const tree = await git(["write-tree"]);
  return git([
    "-c",
    `user.name=${input.author.name}`,
    "-c",
    `user.email=${input.author.email}`,
    "commit-tree",
    tree,
    ...(input.parent ? ["-p", input.parent] : []),
    "-m",
    input.message,
  ]);
}
