import { FsOriginRepo } from "./fs-remote-backend.js";
import { nativeGit, nativeGitBytes } from "./native-git.js";
import {
  DraftIgnoredPathError,
  DraftPathError,
  GitObjectCache,
  type IgnoreRules,
  OriginObjects,
  SYMLINK_MODE,
} from "./origin-objects.js";
import { isPersonalFile } from "./personal-files.js";
import { assertObjectId } from "./ref-names.js";

/** A nested repository's entry in a tree. */
const GITLINK_MODE = "160000";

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
 * working tree, so a server writes a project's files as objects. As a
 * commit of a checkout would: a file the parent holds keeps its mode (an
 * executable stays one), a new file is a regular file, and a new path the
 * project's ignore rules keep out is refused with the rules' own message
 * ({@link DraftIgnoredPathError}), as drafts refuse it. A path that is, or
 * passes through, a link or a nested repository is refused: neither is
 * written by a commit of files. A path removed that the parent does not
 * hold is left as it is. Returns the commit; nothing moves a ref.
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
  // The parent's tree as drafts read one: its entries, and its ignore rules.
  const objects = new OriginObjects(
    new FsOriginRepo(input.repoPath),
    new GitObjectCache(),
  );
  const parentTree = input.parent
    ? await git(["rev-parse", "--verify", `${input.parent}^{tree}`])
    : null;
  const rules: IgnoreRules = new Map();
  const ignored: string[] = [];
  const modes = new Map<string, string>();
  for (const change of input.changes) {
    const segments = change.path.split("/");
    let existing: { mode: string } | null = null;
    for (let depth = 1; parentTree && depth <= segments.length; depth++) {
      const along = segments.slice(0, depth).join("/");
      existing = await objects.entry(parentTree, along);
      if (existing?.mode === SYMLINK_MODE)
        throw new DraftPathError({ code: "ELOOP", path: change.path });
      // A nested repository is a folder of another repository's: neither
      // it nor anything in it is a file of this one.
      if (existing?.mode === GITLINK_MODE)
        throw new DraftPathError({
          code: depth === segments.length ? "EISDIR" : "ENOTDIR",
          path: change.path,
        });
      if (!existing) break;
    }
    if (existing?.mode === "100755") modes.set(change.path, "100755");
    if (
      !existing &&
      change.content !== null &&
      (await objects.isIgnored(parentTree, change.path, rules))
    )
      ignored.push(change.path);
  }
  if (ignored.length > 0) throw new DraftIgnoredPathError(ignored);
  await git(parentTree ? ["read-tree", parentTree] : ["read-tree", "--empty"]);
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
    records.push(
      `${modes.get(change.path) ?? "100644"} ${oid}\t${change.path}\0`,
    );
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
