import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  PROJECT_APP_DATA_DIR,
  PROJECT_PERSONAL_DIR,
  publishedRef,
} from "@catamorphic/workflow/project-layout";
import ignore, { type Ignore } from "ignore";
import { type FileReadOptions, readFileSnapshot } from "./file-reads.js";
import { objectContent, objectHeader } from "./git-objects.js";
import { readBoundary } from "./history-boundary.js";
import { hasLocalGit, nativeGit, nativeGitRecords } from "./native-git.js";
import {
  ensurePersonalFilesExcluded,
  isPersonalFile,
} from "./personal-files.js";
import {
  assertNoSymlinks,
  assertSafePath,
  WALK_SKIPPED_DIRS,
  walkDirectory,
} from "./project-paths.js";
import {
  assertObjectId,
  assertResolvableRef,
  assertValidRefName,
  isObjectId,
  revisionThenPaths,
} from "./ref-names.js";
import type {
  BranchInfo,
  CommitInfo,
  DiffEntry,
  ProjectRepo,
  RepoStatus,
} from "./types.js";

/**
 * Walks of folders without Git, by root and folder: the one running and the
 * one queued behind it. A new chat asks for the same listing from several
 * services at once (agents, skills, apps, workflows). A caller never shares
 * a walk that started before it asked, so it sees every file written before
 * its call; callers arriving during a walk share the single next one.
 */
interface UnversionedWalk {
  running: Promise<string[]>;
  queued: Promise<string[]> | null;
}
const unversionedWalks = new Map<string, UnversionedWalk>();

/**
 * Every file under `folder` (relative, `""` for the whole tree, else ending
 * in `/`) of a folder without Git, as a whole-tree walk would list them:
 * nothing under an ignored directory or a nested repository on the way.
 */
function walkUnversioned(root: string, folder: string): Promise<string[]> {
  const key = `${root}\0${folder}`;
  const current = unversionedWalks.get(key);
  if (!current) return startWalk(key, root, folder);
  current.queued ??= current.running
    .catch(() => {})
    .then(() => startWalk(key, root, folder));
  return current.queued;
}

function startWalk(
  key: string,
  root: string,
  folder: string,
): Promise<string[]> {
  const entry: UnversionedWalk = {
    running: walkFolder(root, folder),
    queued: null,
  };
  unversionedWalks.set(key, entry);
  void entry.running
    .finally(() => {
      if (unversionedWalks.get(key) === entry) unversionedWalks.delete(key);
    })
    .catch(() => {});
  return entry.running;
}

async function walkFolder(root: string, folder: string): Promise<string[]> {
  const rules: Array<{ base: string; matcher: Ignore }> = [];
  const options = {
    includeHidden: true,
    excludeNestedRepositories: true,
    tracked: new Set<string>(),
    trackedDirectories: new Set<string>(),
    rules,
  };
  // A missing project folder fails as the whole-tree walk does.
  if (!folder || !(await fs.stat(root)).isDirectory())
    return walkDirectory(root, root, options);
  // What the whole-tree walk would decide on the way down to `folder`:
  // its ignore rules, ignored and private directories, nested repositories.
  // A folder it would never reach, or that does not exist, lists nothing.
  let current = root;
  for (const segment of folder.slice(0, -1).split("/")) {
    if (!segment || segment === "." || segment === "..") return [];
    const content = await fs
      .readFile(path.join(current, ".gitignore"), "utf8")
      .catch(() => "");
    if (content) rules.push({ base: current, matcher: ignore().add(content) });
    const next = path.join(current, segment);
    if (
      WALK_SKIPPED_DIRS.has(segment) ||
      isPersonalFile(path.relative(root, next)) ||
      isIgnoredDirectory(rules, next)
    )
      return [];
    // The whole-tree walk lists a linked folder as an entry, never its files.
    const stat = await fs.lstat(next).catch(() => undefined);
    if (!stat?.isDirectory()) return [];
    current = next;
    if (
      await fs.stat(path.join(current, ".git")).then(
        () => true,
        () => false,
      )
    )
      return [];
  }
  // Errors inside the folder propagate, as from a whole-tree walk.
  return walkDirectory(current, root, options);
}

function isIgnoredDirectory(
  rules: ReadonlyArray<{ base: string; matcher: Ignore }>,
  directory: string,
): boolean {
  let ignored = false;
  for (const rule of rules) {
    const result = rule.matcher.test(`${path.relative(rule.base, directory)}/`);
    if (result.ignored) ignored = true;
    if (result.unignored) ignored = false;
  }
  return ignored;
}

/** The deepest folder a path prefix names entirely: `a/b/` for `a/b/c`. */
function folderOf(prefix: string): string {
  const cut = prefix.lastIndexOf("/");
  return cut < 0 ? "" : prefix.slice(0, cut + 1);
}

/** The folder every glob starts in before its first wildcard, or `""`. */
function literalFolder(globs: readonly string[]): string {
  const folders = globs.map((glob) => {
    const wild = glob.search(/[*?[{]/);
    return folderOf(wild < 0 ? glob : glob.slice(0, wild));
  });
  if (folders.length === 0) return "";
  return folders.reduce((common, folder) => {
    let end = 0;
    for (let i = 0; i < Math.min(common.length, folder.length); i++) {
      if (common[i] !== folder[i]) break;
      if (common[i] === "/") end = i + 1;
    }
    return common.slice(0, end);
  });
}

/** Commits a repository's log lists, newest first. */
export async function nativeLog(input: {
  repoPath: string;
  ref: string;
  maxCount: number;
  /** The commits where the repository's recorded history ends. */
  boundary?: ReadonlySet<string>;
}): Promise<CommitInfo[]> {
  const output = await nativeGit(input.repoPath, [
    "log",
    `--max-count=${input.maxCount}`,
    "--format=%H%x00%an%x00%ae%x00%at%x00%B%x00",
    "--end-of-options",
    input.ref,
    "--",
  ]).catch(() => "");
  const parts = output.split("\0");
  const commits: CommitInfo[] = [];
  for (let i = 0; i + 4 < parts.length; i += 5) {
    const [sha = "", name = "", email = "", timestamp = "0", message = ""] =
      parts.slice(i, i + 5);
    commits.push({
      sha: sha.trim(),
      author: { name, email },
      timestamp: Number(timestamp),
      message,
      ...(input.boundary?.has(sha.trim()) ? { historyEnds: true } : {}),
    });
  }
  return commits;
}

/**
 * A repository on this machine's disk, read and written with the Git
 * program: a person's own folder, or a copy Work manages (a session's, a
 * member's on a host without an origin, the project's own). Git honors the
 * repository's format, ignore rules and tools, and its memory does not grow
 * with the repository.
 *
 * A managed copy never follows a symbolic link, resolves only names that
 * are plainly a ref or a commit, and always records a commit when asked; a
 * person's own folder may hold links of theirs and may have no Git yet.
 */
export class NativeProjectRepo implements ProjectRepo {
  /** A copy Work manages, as opposed to a person's own folder. */
  readonly managed: boolean;

  constructor(
    readonly projectId: string,
    readonly repoPath: string,
    private readonly releaseFn: () => Promise<void>,
    options?: { managed?: boolean },
  ) {
    this.managed = options?.managed ?? false;
  }

  private get followsSymlinks(): boolean {
    return !this.managed;
  }

  async readFile(filePath: string): Promise<string> {
    assertSafePath(filePath);
    if (!this.followsSymlinks) await assertNoSymlinks(this.repoPath, filePath);
    return fs.readFile(path.join(this.repoPath, filePath), "utf-8");
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    assertSafePath(filePath);
    if (!this.followsSymlinks) await assertNoSymlinks(this.repoPath, filePath);
    const fullPath = path.join(this.repoPath, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }

  async deleteFile(filePath: string): Promise<void> {
    assertSafePath(filePath);
    if (!this.followsSymlinks) await assertNoSymlinks(this.repoPath, filePath);
    await fs.unlink(path.join(this.repoPath, filePath));
  }

  private async readSnapshotBytes(
    file: string,
    maxBytes: number,
  ): Promise<Uint8Array> {
    assertSafePath(file);
    const handle = await fs.open(
      path.join(this.repoPath, file),
      this.followsSymlinks
        ? nodeFs.constants.O_RDONLY
        : nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0),
    );
    try {
      const size = (await handle.stat()).size;
      if (size > maxBytes)
        throw new Error(
          `Project file '${file}' exceeds the ${maxBytes}-byte snapshot limit`,
        );
      // A concurrent writer cannot make this read grow beyond its budget.
      const buffer = Buffer.alloc(size + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await handle.read(
          buffer,
          bytesRead,
          buffer.length - bytesRead,
          bytesRead,
        );
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
      if (bytesRead > size)
        throw new Error(
          `Project file '${file}' changed during snapshot; retry the read`,
        );
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async readFileBytes(filePath: string): Promise<Uint8Array | null> {
    assertSafePath(filePath);
    // A managed copy never reads a link, nor through one.
    if (!this.followsSymlinks) await assertNoSymlinks(this.repoPath, filePath);
    const target = path.join(this.repoPath, filePath);
    const stat = await fs.lstat(target).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      )
        return null;
      throw error;
    });
    if (!stat) return null;
    if (stat.isSymbolicLink())
      return new TextEncoder().encode(await fs.readlink(target));
    if (!stat.isFile()) return null;
    if (stat.size > 64 * 1024 * 1024)
      throw new Error(
        "This file exceeds the 64 MB document limit. Open it from its folder.",
      );
    return this.readSnapshotBytes(filePath, 64 * 1024 * 1024);
  }

  async readAllFiles(
    options: FileReadOptions = {},
  ): Promise<Record<string, string>> {
    return this.readSnapshot(
      await this.listFiles(
        options.prefix ? { prefix: options.prefix } : undefined,
      ),
      options,
    );
  }

  private readSnapshot(
    paths: string[],
    options: FileReadOptions,
  ): Promise<Record<string, string>> {
    return readFileSnapshot({
      paths,
      options: { maxFileBytes: 2 * 1024 * 1024, ...options },
      read: async (file, maxBytes) => {
        const stat = await fs.lstat(path.join(this.repoPath, file));
        if (!stat.isFile() || stat.size > maxBytes) return null;
        const bytes = await this.readSnapshotBytes(file, maxBytes);
        if (bytes.includes(0)) return null;
        try {
          return new TextDecoder("utf8", { fatal: true }).decode(bytes);
        } catch {
          return null;
        }
      },
    });
  }

  async listFiles(opts?: { prefix?: string }): Promise<string[]> {
    if (!(await hasLocalGit({ path: this.repoPath }))) {
      if (opts?.prefix) assertSafePath(opts.prefix);
      const prefix = opts?.prefix ?? "";
      const files = await walkUnversioned(this.repoPath, folderOf(prefix));
      return files.filter((file) => file.startsWith(prefix)).sort();
    }
    const pathspec = opts?.prefix ? ["--", opts.prefix] : [];
    // Streamed: a large tree's listing has no cap on its size.
    const [listed, removed] = await Promise.all([
      nativeGitRecords(this.repoPath, [
        "ls-files",
        "--stage",
        "--others",
        "--exclude-standard",
        "-z",
        ...pathspec,
      ]),
      nativeGitRecords(this.repoPath, [
        "ls-files",
        "--deleted",
        "-z",
        ...pathspec,
      ]),
    ]);
    const deleted = new Set(removed);
    const files = new Set<string>();
    for (const record of listed.filter(Boolean)) {
      const tracked = /^(\d{6}) [a-f0-9]+ [0-3]\t(.*)$/s.exec(record);
      if (tracked?.[1] === "160000") continue;
      const file = tracked?.[2] ?? record;
      if (!isPersonalFile(file) && !deleted.has(file)) files.add(file);
    }
    return [...files].sort();
  }

  async findFilesContaining(input: {
    text: string;
    ref?: string;
    globs: readonly string[];
  }): Promise<string[]> {
    if (!input.ref && !(await hasLocalGit({ path: this.repoPath }))) {
      const matches = (file: string, glob: string) =>
        path.matchesGlob(file, glob) ||
        (!glob.includes("/") && path.matchesGlob(path.basename(file), glob));
      const includes = input.globs.filter((glob) => !glob.startsWith(":!"));
      const excludes = input.globs
        .filter((glob) => glob.startsWith(":!"))
        .map((glob) => glob.slice(2));
      const files = await this.readSnapshot(
        await this.listFiles({ prefix: literalFolder(includes) }),
        {
          filter: (file) =>
            includes.some((glob) => matches(file, glob)) &&
            !excludes.some((glob) => matches(file, glob)),
        },
      );
      return Object.entries(files)
        .filter(([, content]) => content.includes(input.text))
        .map(([file]) => file);
    }
    const ref = input.ref ? await this.resolveRef(input.ref) : undefined;
    try {
      const found = await nativeGitRecords(this.repoPath, [
        "grep",
        "-l",
        "-I",
        "-z",
        "-F",
        ...(ref ? [] : ["--untracked", "--exclude-standard"]),
        "-e",
        input.text,
        ...(ref ? [ref] : []),
        "--",
        ...input.globs,
      ]);
      return found
        .filter(Boolean)
        .map((file) => (ref ? file.slice(ref.length + 1) : file))
        .filter((file) => !isPersonalFile(file));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 1)
        return [];
      throw error;
    }
  }

  async resolveRef(ref = "HEAD"): Promise<string> {
    // A managed copy is asked by callers Work does not write: only a name
    // that is plainly a ref or a commit, never a revision expression.
    if (this.managed) assertResolvableRef(ref);
    return (
      await nativeGit(this.repoPath, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        ref,
      ])
    ).trim();
  }

  async currentBranch(): Promise<string> {
    if (!(await hasLocalGit({ path: this.repoPath }))) return "main";
    return (
      (await nativeGit(this.repoPath, ["branch", "--show-current"])).trim() ||
      "HEAD"
    );
  }

  async status(): Promise<RepoStatus> {
    if (!(await hasLocalGit({ path: this.repoPath }))) {
      const modifiedFiles = await this.listFiles();
      return {
        branch: "main",
        dirty: modifiedFiles.length > 0,
        modifiedFiles,
        baseCommit: null,
        remoteHead: null,
        ahead: 0,
        behind: 0,
      };
    }
    const records = await nativeGitRecords(this.repoPath, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    const modifiedFiles: string[] = [];
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (!record) continue;
      modifiedFiles.push(record.slice(3));
      if (/[RC]/.test(record.slice(0, 2))) {
        const previous = records[++i];
        if (record.slice(0, 2).includes("R") && previous)
          modifiedFiles.push(previous);
      }
    }
    const baseCommit = await this.resolveRef().catch(() => null);
    const remoteHead = await this.resolveRef(publishedRef()).catch(() => null);
    const counts =
      baseCommit && remoteHead
        ? (
            await nativeGit(this.repoPath, [
              "rev-list",
              "--left-right",
              "--count",
              `${baseCommit}...${remoteHead}`,
            ])
          )
            .trim()
            .split(/\s+/)
            .map(Number)
        : [0, 0];
    return {
      branch: await this.currentBranch(),
      dirty: modifiedFiles.length > 0,
      modifiedFiles,
      baseCommit,
      remoteHead,
      ahead: counts[0] ?? 0,
      behind: counts[1] ?? 0,
    };
  }

  async commit(
    message: string,
    author: { name: string; email: string },
    opts?: { paths?: readonly string[]; allowEmpty?: boolean },
  ): Promise<string> {
    const paths = opts?.paths;
    for (const file of paths ?? []) assertSafePath(file);
    if (paths?.length === 0) return this.resolveRef();
    if (!(await hasLocalGit({ path: this.repoPath })))
      await nativeGit(this.repoPath, ["init", "--initial-branch=main"]);
    const allIndexed = await nativeGitRecords(this.repoPath, [
      "ls-files",
      "-z",
    ]);
    if (allIndexed.some(isPersonalFile))
      throw new Error(
        "Personal files are tracked. Remove them from the git index before checkpointing or sharing this project.",
      );
    await ensurePersonalFilesExcluded({ repoPath: this.repoPath });
    // --only commits the requested working-tree paths without sweeping the user's existing index.
    if (!paths) await nativeGit(this.repoPath, ["add", "-A"]);
    else {
      const indexed = new Set(
        (
          await nativeGit(this.repoPath, [
            "--literal-pathspecs",
            "ls-files",
            "-z",
            "--",
            ...paths,
          ])
        ).split("\0"),
      );
      const untracked: string[] = [];
      for (const file of paths) {
        if (
          !indexed.has(file) &&
          (await fs.lstat(path.join(this.repoPath, file)).then(
            () => true,
            () => false,
          ))
        )
          untracked.push(file);
      }
      if (untracked.length)
        await nativeGit(this.repoPath, [
          "--literal-pathspecs",
          "add",
          "--intent-to-add",
          "--",
          ...untracked,
        ]);
    }
    await nativeGit(this.repoPath, [
      "--literal-pathspecs",
      "-c",
      `user.name=${author.name}`,
      "-c",
      `user.email=${author.email}`,
      "commit",
      "-m",
      message,
      ...(opts?.allowEmpty || this.managed ? ["--allow-empty"] : []),
      ...(paths ? ["--only", "--", ...paths] : []),
    ]);
    return this.resolveRef();
  }

  async workdirDiff(): Promise<DiffEntry[]> {
    const status = await this.status();
    const entries: DiffEntry[] = [];
    let retainedBytes = 0;
    for (const file of status.modifiedFiles) {
      const beforeBytes = status.baseCommit
        ? await this.readBlobAtRef(status.baseCommit, file)
        : null;
      const afterBytes = await this.readFileBytes(file);
      const decode = (bytes: Uint8Array | null): string | null => {
        if (!bytes) return null;
        if (bytes.length > 1024 * 1024 || bytes.includes(0))
          return "Binary or large file. Open from its folder to inspect.";
        return new TextDecoder().decode(bytes);
      };
      const entry: DiffEntry = {
        path: file,
        kind: !beforeBytes ? "added" : !afterBytes ? "deleted" : "modified",
        before: decode(beforeBytes),
        after: decode(afterBytes),
      };
      retainedBytes += Buffer.byteLength(JSON.stringify(entry));
      if (retainedBytes > 64 * 1024 * 1024)
        throw new Error("Working diff exceeds the 64 MiB snapshot limit");
      entries.push(entry);
    }
    return entries;
  }

  async resetWorkingTree(): Promise<void> {
    await nativeGit(this.repoPath, [
      "restore",
      "--source=HEAD",
      "--staged",
      "--worktree",
      "--",
      ".",
      `:!${PROJECT_PERSONAL_DIR}/`,
    ]);
    await nativeGit(this.repoPath, [
      "clean",
      "-fd",
      "-e",
      `${PROJECT_APP_DATA_DIR}/`,
      "-e",
      `${PROJECT_PERSONAL_DIR}/`,
      "--",
      ".",
    ]);
  }

  async checkout(ref?: string): Promise<void> {
    await nativeGit(this.repoPath, [
      "checkout",
      ...(this.managed ? ["--force"] : []),
      ...revisionThenPaths(ref ?? "main"),
    ]);
  }
  async createBranch(name: string, fromRef?: string): Promise<void> {
    assertValidRefName(name);
    await nativeGit(this.repoPath, [
      "checkout",
      "-b",
      name,
      ...(fromRef ? revisionThenPaths(fromRef) : []),
    ]);
  }
  async deleteBranch(name: string): Promise<void> {
    assertValidRefName(name);
    await nativeGit(this.repoPath, ["branch", "-D", "--end-of-options", name]);
  }
  async hasBranch(name: string): Promise<boolean> {
    return this.resolveRef(`refs/heads/${name}`).then(
      () => true,
      () => false,
    );
  }
  async moveBranch(name: string, sha: string): Promise<void> {
    assertValidRefName(name);
    assertObjectId(sha);
    await nativeGit(this.repoPath, [
      "update-ref",
      "--end-of-options",
      `refs/heads/${name}`,
      sha,
    ]);
  }
  async listBranches(): Promise<BranchInfo[]> {
    if (!(await hasLocalGit({ path: this.repoPath }))) return [];
    const current = await this.currentBranch();
    return (
      await nativeGit(this.repoPath, [
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)",
        "refs/heads/",
      ])
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name = "", commit = "", timestamp] = line.split("\t");
        return {
          name,
          commit,
          isCurrent: current === name,
          createdAt: Number(timestamp) || null,
        };
      });
  }
  async log(options?: {
    maxCount?: number;
    ref?: string;
  }): Promise<CommitInfo[]> {
    if (options?.ref && this.managed) assertResolvableRef(options.ref);
    return nativeLog({
      repoPath: this.repoPath,
      ref: options?.ref ?? "HEAD",
      maxCount: options?.maxCount ?? 50,
      boundary: await readBoundary(path.join(this.repoPath, ".git", "shallow")),
    });
  }
  async listFilesAtRef(
    ref: string,
    opts?: { prefix?: string },
  ): Promise<string[]> {
    return (await this.listBlobsAtRef(ref, opts)).map((entry) => entry.path);
  }
  async listBlobsAtRef(
    ref: string,
    opts?: { prefix?: string },
  ): Promise<Array<{ path: string; oid: string; size: number }>> {
    const sha = await this.resolveRef(ref);
    // One listing names every file, its object and its size: nothing
    // below starts a Git of its own for a file.
    const listed = await nativeGitRecords(this.repoPath, [
      "ls-tree",
      "-r",
      "-z",
      "-l",
      sha,
      ...(opts?.prefix ? ["--", opts.prefix] : []),
    ]);
    return listed.filter(Boolean).flatMap((entry) => {
      // `<mode> <type> <id> <size, padded>`, a tab, then the path as it is.
      const tab = entry.indexOf("\t");
      const [, type, oid, size] = entry.slice(0, tab).split(/ +/);
      return type === "blob" &&
        oid &&
        /^\d+$/.test(size ?? "") &&
        !isPersonalFile(entry.slice(tab + 1))
        ? [{ path: entry.slice(tab + 1), oid, size: Number(size) }]
        : [];
    });
  }
  async readBlobAtRef(
    ref: string,
    filePath: string,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array | null> {
    assertSafePath(filePath);
    // A full id names its commit already; anything else is resolved once.
    // No file's name holds a NUL: Git could not be asked for one.
    if (filePath.includes("\0")) return null;
    const sha = isObjectId(ref) ? ref : await this.resolveRef(ref);
    // Asked of the repository's long-lived reader: a caller that reads
    // many files starts no Git for each. The reader takes one name a
    // line, so a path with a line break in it is turned into its id first.
    const name = filePath.includes("\n")
      ? await nativeGit(this.repoPath, [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${sha}:${filePath}`,
        ]).then(
          (id) => id.trim(),
          () => null,
        )
      : `${sha}:${filePath}`;
    if (!name) return null;
    const found = await objectHeader({ gitdir: this.repoPath, name });
    // A folder or a nested repository at that path is not a file.
    if (found?.type !== "blob") return null;
    if (options?.maxBytes !== undefined && found.size > options.maxBytes)
      throw new Error(
        `Project file '${filePath}' exceeds the ${options.maxBytes}-byte snapshot limit`,
      );
    if (found.size > 64 * 1024 * 1024)
      throw new Error(
        "This file exceeds the 64 MB document limit. Open it from its folder.",
      );
    return this.blob(found.oid, found.size);
  }

  /** A blob's bytes by id, from the repository's long-lived reader. */
  private async blob(oid: string, size: number): Promise<Uint8Array | null> {
    const object = await objectContent({
      gitdir: this.repoPath,
      name: oid,
      size,
      maxBytes: Math.max(size, 1),
    });
    return object?.type === "blob" ? object.data : null;
  }
  async readAllFilesAtRef(
    ref: string,
    options?: FileReadOptions,
  ): Promise<Record<string, string>> {
    return this.readTextSnapshotAtRef(
      ref,
      { prefix: options?.prefix ?? "" },
      options,
    );
  }
  async readFilesAtRef(
    ref: string,
    opts: { prefix: string },
  ): Promise<Record<string, string>> {
    return this.readTextSnapshotAtRef(ref, opts);
  }
  private async readTextSnapshotAtRef(
    ref: string,
    opts: { prefix: string },
    options?: FileReadOptions,
  ): Promise<Record<string, string>> {
    const sha = await this.resolveRef(ref);
    const blobs = await this.listBlobsAtRef(sha, opts);
    const byPath = new Map(blobs.map((entry) => [entry.path, entry]));
    return readFileSnapshot({
      paths: blobs.map((entry) => entry.path),
      options: { maxFileBytes: 2 * 1024 * 1024, ...options },
      read: async (file, maxBytes) => {
        const entry = byPath.get(file);
        if (!entry || entry.size > maxBytes) return null;
        // By the id the listing gave, whatever the file is called.
        const bytes = await this.blob(entry.oid, entry.size);
        if (!bytes || bytes.includes(0)) return null;
        try {
          return new TextDecoder("utf8", { fatal: true }).decode(bytes);
        } catch {
          return null;
        }
      },
    });
  }

  async diff(opts: { base: string; head: string }): Promise<DiffEntry[]> {
    const baseFiles = new Map(
      (await this.listBlobsAtRef(opts.base)).map((entry) => [
        entry.path,
        entry.oid,
      ]),
    );
    const headFiles = new Map(
      (await this.listBlobsAtRef(opts.head)).map((entry) => [
        entry.path,
        entry.oid,
      ]),
    );
    const changed = [
      ...new Set([...baseFiles.keys(), ...headFiles.keys()]),
    ].filter((file) => baseFiles.get(file) !== headFiles.get(file));
    const snapshots = await readFileSnapshot({
      paths: changed.flatMap((file) => [`before/${file}`, `after/${file}`]),
      read: async (key, maxBytes) => {
        const before = key.startsWith("before/");
        const file = key.slice(before ? 7 : 6);
        if (!(before ? baseFiles : headFiles).has(file)) return "";
        const blob = await this.readBlobAtRef(
          before ? opts.base : opts.head,
          file,
          { maxBytes },
        );
        return blob ? new TextDecoder().decode(blob) : "";
      },
    });
    const entries: DiffEntry[] = [];
    for (const filepath of changed) {
      const before = baseFiles.has(filepath)
        ? (snapshots[`before/${filepath}`] ?? "")
        : null;
      const after = headFiles.has(filepath)
        ? (snapshots[`after/${filepath}`] ?? "")
        : null;
      if (before === after) continue;
      if (before == null && after != null) {
        entries.push({ path: filepath, kind: "added", before: null, after });
      } else if (before != null && after == null) {
        entries.push({ path: filepath, kind: "deleted", before, after: null });
      } else {
        entries.push({ path: filepath, kind: "modified", before, after });
      }
    }
    return entries;
  }

  async dispose(): Promise<void> {
    // The folder's reader is not this holder's to close: every holder of
    // the folder reads through it, and another may be waiting on it now.
    // Whoever removes the folder closes it.
    await this.releaseFn();
  }
}
