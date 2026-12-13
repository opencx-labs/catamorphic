import type { FileReadOptions } from "./file-reads.js";
import type {
  OriginCompactionInput,
  OriginCompactionReport,
} from "./origin-compaction.js";
export interface CommitInfo {
  sha: string;
  message: string;
  author: { name: string; email: string };
  timestamp: number;
  /**
   * The log ends at this commit because what came before it was never
   * copied from the code host (ADR 0371), not because nothing did.
   */
  historyEnds?: true;
}

export interface GitCredentials {
  username: string;
  password: string;
}

/**
 * Host-provided lookup for projects whose working copy lives at an explicit
 * filesystem location (e.g. a user-visible folder chosen in a desktop app).
 * Returning `null` falls back to the backend's own internal layout.
 */
export type ProjectPathResolver = (
  tenantId: string,
  projectId: string,
) => Promise<string | null>;

export interface InitProjectOptions {
  externalUserId?: string;
  /** Explicit absolute directory to initialize the project in. */
  rootPath?: string;
}

export interface StorageBackend {
  acquireProject(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): Promise<{ repoPath: string; release: () => Promise<void> }>;
  initProject(
    tenantId: string,
    projectId: string,
    opts?: InitProjectOptions,
  ): Promise<string>;
  deleteProject(tenantId: string, projectId: string): Promise<void>;
  /**
   * Remove one member's internal working copy (on a host without an
   * origin). A copy that is a user-visible project folder is never
   * removed.
   * Missing is a no-op.
   */
  deleteCopy(
    tenantId: string,
    projectId: string,
    externalUserId: string,
  ): Promise<void>;
  exists(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): Promise<boolean>;
  /**
   * Remove every chat's copy an earlier version of Work kept on this
   * machine (`session-<id>`); see ProjectManager.removeSessionCopies.
   */
  removeSessionCopies?(): Promise<number>;
  /**
   * Where this host keeps its bare mirror of the project's linked remote
   * (ADR 0178): a cache sessions are seeded from. Backends without local
   * disk omit it, and workspaces at a ref are then unavailable.
   */
  mirrorPath?(tenantId: string, projectId: string): string;
  /**
   * A folder this host may use as a disposable cache for one project (a
   * member's store mirror around agent turns). Losing it loses nothing
   * that is not also elsewhere.
   */
  cachePath?(tenantId: string, projectId: string, name: string): string;
}

export type FileChange =
  | { kind: "added"; path: string; content: string }
  | { kind: "modified"; path: string; before: string; after: string }
  | { kind: "deleted"; path: string; before: string };

export interface RepoStatus {
  branch: string;
  dirty: boolean;
  modifiedFiles: string[];
  ahead: number;
  behind: number;
  baseCommit: string | null;
  remoteHead: string | null;
}

export interface BranchInfo {
  name: string;
  commit: string;
  isCurrent: boolean;
  createdAt: number | null;
}

export interface DiffEntry {
  path: string;
  kind: "added" | "modified" | "deleted";
  before: string | null;
  after: string | null;
}

export interface MergeResult {
  status: "clean" | "conflict" | "up-to-date";
  mergeCommit: string | null;
  conflicts: ConflictEntry[];
}

export interface ConflictEntry {
  path: string;
  /** Text of each side; null when absent there, or when the file is binary. */
  base: string | null;
  ours: string | null;
  theirs: string | null;
  /** A file that is not text: resolved by keeping a side, not by text. */
  binary?: boolean;
}

export interface ProjectRepo {
  readonly projectId: string;
  readonly repoPath: string;

  readFile(filePath: string): Promise<string>;
  writeFile(filePath: string, content: string): Promise<void>;
  deleteFile(filePath: string): Promise<void>;
  listFiles(opts?: { prefix?: string }): Promise<string[]>;
  /** Optional accelerated literal search returning text file paths, without loading their bodies into the host. */
  findFilesContaining?(input: {
    text: string;
    ref?: string;
    globs: readonly string[];
  }): Promise<string[]>;
  readAllFiles(options?: FileReadOptions): Promise<Record<string, string>>;
  readAllFilesAtRef(
    ref: string,
    options?: FileReadOptions,
  ): Promise<Record<string, string>>;
  /**
   * The files under one directory prefix at a ref (e.g. `.work/roles/`), without
   * materializing the whole tree. `prefix` is a directory path with its
   * trailing slash; results are keyed by full path.
   */
  readFilesAtRef(
    ref: string,
    opts: { prefix: string },
  ): Promise<Record<string, string>>;
  /** File paths at a ref, optionally under one directory prefix; no content. */
  listFilesAtRef(ref: string, opts?: { prefix?: string }): Promise<string[]>;
  /** One file's raw bytes at a ref, or null when absent (binaries intact). */
  readBlobAtRef(
    ref: string,
    filePath: string,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array | null>;
  /** One working-tree file's raw bytes, or null when absent. */
  readFileBytes(filePath: string): Promise<Uint8Array | null>;
  /** File paths + blob ids at a ref (content-addressed digests, no content). */
  listBlobsAtRef(
    ref: string,
    opts?: { prefix?: string },
  ): Promise<Array<{ path: string; oid: string }>>;

  /** Commit the working tree — or, with `paths`, only those files (added,
   * modified or deleted), leaving everything else uncommitted. */
  commit(
    message: string,
    author: { name: string; email: string },
    opts?: { paths?: readonly string[]; allowEmpty?: boolean },
  ): Promise<string>;
  log(options?: { maxCount?: number; ref?: string }): Promise<CommitInfo[]>;
  resolveRef(ref?: string): Promise<string>;

  checkout(ref?: string): Promise<void>;

  status(): Promise<RepoStatus>;
  currentBranch(): Promise<string>;
  listBranches(): Promise<BranchInfo[]>;
  createBranch(name: string, fromRef?: string): Promise<void>;
  deleteBranch(name: string): Promise<void>;
  hasBranch(name: string): Promise<boolean>;

  workdirDiff(): Promise<DiffEntry[]>;
  diff(opts: { base: string; head: string }): Promise<DiffEntry[]>;
  resetWorkingTree(): Promise<void>;

  /**
   * Point a branch ref at `sha`, creating it if missing. Unlike
   * {@link createBranch} this does not switch HEAD; use {@link checkout} after
   * if needed.
   */
  moveBranch(name: string, sha: string): Promise<void>;

  dispose(): Promise<void>;
}

/**
 * Everything a git client (sandbox, CI job, local checkout) needs to clone a
 * project directly from the remote backend. Credentials are typically
 * short-lived scoped tokens — treat the value as ephemeral and request a
 * fresh one per operation.
 */
export interface CloneSource {
  url: string;
  username?: string;
  password?: string;
  branch?: string;
}

/**
 * A backend that stores the canonical (shared) bare repository for a project.
 * The "origin" in git terminology — contents are never checked out; only git
 * objects + refs live here. Push/pull is orchestrated by the server using
 * {@link RemoteBackend.withOrigin}.
 */
export interface RemoteBackend {
  initRemote(tenantId: string, projectId: string): Promise<void>;
  deleteRemote(tenantId: string, projectId: string): Promise<void>;
  exists(tenantId: string, projectId: string): Promise<boolean>;
  /**
   * Invoke `fn` with an {@link OriginRepo} scoped to the project's bare repo.
   * Implementations decide whether this is a local FS path or a synced mirror
   * of a network remote (e.g. Cloudflare Artifacts); the interface is always
   * the same.
   */
  withOrigin<T>(
    tenantId: string,
    projectId: string,
    fn: (origin: OriginRepo) => Promise<T>,
    options?: OriginOptions,
  ): Promise<T>;
  /**
   * Whether this machine can lend the project's `main` to a repository
   * here now, with nothing to bring from the origin first (ADR 0383). When
   * it cannot, it starts bringing it in the background and answers at
   * once: lending is a saving, never a wait. Absent means it always can
   * (an origin on this machine's disk).
   */
  readyToLend?(tenantId: string, projectId: string): Promise<boolean>;
  /**
   * Optional capability: backends whose origin is a real network git remote
   * (Cloudflare Artifacts) can hand out a URL + short-lived credentials so
   * sandboxes `git clone` the project directly instead of receiving file
   * uploads from the host. FS-backed origins do not implement this.
   */
  getCloneSource?(
    tenantId: string,
    projectId: string,
    opts?: { scope?: "read" | "write" },
  ): Promise<CloneSource>;
  /**
   * Whether this origin can keep members' drafts (ADR 0191): ref updates
   * and deletes that are atomic across every process using it, and draft
   * refs no sandbox credential can read. Absent means it can.
   */
  draftSupport?(): Promise<DraftSupport>;
  /**
   * Remove from the project's origin what no root reaches (ADR 0376).
   * Every ref and every record of `main` is a root; `roots` adds the
   * commits Work recorded elsewhere. What was written within the grace
   * period is kept whatever reaches it, so a write in flight is never
   * lost; readers on other replicas finish what they began. Backends
   * that cannot do this (a person's own folder as an origin) omit it.
   */
  compact?(
    input: OriginCompactionInput & { tenantId: string; projectId: string },
  ): Promise<OriginCompactionReport>;
}

/** How a caller uses one origin scope. */
export interface OriginOptions {
  /**
   * The caller's: waits for this machine's copy of the origin stop when it
   * aborts (ADR 0383). Work others wait for too runs on.
   */
  signal?: AbortSignal;
}

export type DraftSupport =
  | { supported: true }
  | { supported: false; reason: string };

/**
 * A project's origin: its refs, single objects for work that has no copy on
 * disk (drafts, reads of the published program), and whole histories moved
 * to and from a repository on this machine as packs (ADR 0356).
 */
export interface OriginRepo {
  readonly gitdir: string;
  /** Resolve a ref (e.g. `refs/heads/main`) to a SHA, or null if missing. */
  resolveRef(ref: string): Promise<string | null>;
  /** List refs under a prefix (e.g. `refs/heads/`) with their SHAs. */
  listRefs(prefix: string): Promise<{ ref: string; sha: string }[]>;
  /**
   * Update a ref to a new SHA. With `expected` (`null`: the ref must not
   * exist) the update is a compare-and-swap that throws
   * {@link RefMovedError} when the ref holds something else.
   */
  updateRef(opts: {
    ref: string;
    sha: string;
    expected?: string | null;
  }): Promise<void>;
  /**
   * Remove one ref without deleting its immutable objects. Missing is a
   * no-op; with `expected`, throws {@link RefMovedError} unless the ref
   * still holds that SHA.
   */
  deleteRef(input: { ref: string; expected?: string }): Promise<void>;
  /** Whether the object is present locally. */
  hasObject(sha: string): Promise<boolean>;
  /**
   * Read the raw git object (returns { type, data }) into memory. One
   * larger than `maxBytes` (64 MiB when left out) is refused with
   * `ObjectTooLargeError`, before it is read wherever the origin can know
   * its size first.
   */
  readObject(
    sha: string,
    options?: { maxBytes?: number },
  ): Promise<{
    type: "blob" | "tree" | "commit" | "tag";
    data: Uint8Array;
  }>;
  /** Write a git object with a known type; returns the resolved SHA. */
  writeObject(opts: {
    type: "blob" | "tree" | "commit" | "tag";
    data: Uint8Array;
  }): Promise<string>;
  log(ref: string, maxCount?: number): Promise<CommitInfo[]>;
  /**
   * Whether `commit` is where recorded history ends (ADR 0371): it was
   * read from a code host as a snapshot, and its parents were never
   * copied. Set when the commit first arrives here; it only ever goes, when
   * the commit's parents arrive and are stored with it. A commit held with
   * its parents stays a commit with parents.
   */
  isBoundary(commit: string): Promise<boolean>;
  /**
   * Record that the project's `main` stood on `commit` because the code
   * host's branch did (ADR 0371). A later `main` is a snapshot that does
   * not reach it, so this record is what says the commit was published.
   * With `history`, the commit is one `main` left whose own history is
   * held here (an origin written when whole histories were copied):
   * everything it reaches stays published too.
   */
  recordMain(input: { commit: string; history?: boolean }): Promise<void>;
  /** Whether {@link recordMain} recorded `commit`. One lookup. */
  wasMain(commit: string): Promise<boolean>;
  /** The commits recorded with `history`. Few: one per origin, as a rule. */
  mainHistories(): Promise<string[]>;
  /**
   * Whether `ancestor` is `descendant` or in its recorded history, asked
   * of the Git program: exact, whatever the history's length or its
   * commits' dates. An origin on this machine's disk asks its repository;
   * an object store asks its cache once both commits are gathered there.
   * An origin without it is walked in this process, within bounds.
   */
  isAncestor?(input: {
    ancestor: string;
    descendant: string;
  }): Promise<boolean>;
  /**
   * Take `commit` and everything it reaches from the repository at
   * `repoPath` on this machine. Only what the origin lacks travels, in
   * packs, with memory that does not grow with the history. `ref` names
   * the ref about to move to `commit`, which helps an origin tell what it
   * already holds. The ref itself is moved by {@link updateRef}, after.
   * Where the repository's history ends at a boundary, the origin's ends
   * there too, for the commits it did not already hold.
   */
  receive(input: {
    repoPath: string;
    commit: string;
    ref?: string;
  }): Promise<void>;
  /**
   * Make `commit` and everything it reaches readable in the repository at
   * `repoPath` on this machine. With `borrow`, for a copy Work manages, an
   * origin that keeps its objects on this machine lends them instead of
   * copying them (Git alternates), so a copy of a large history costs only
   * what the copy itself adds; otherwise what the repository lacks is
   * copied, as a pack. Either way the repository learns where the
   * origin's recorded history ends.
   */
  send(input: {
    repoPath: string;
    commit: string;
    borrow?: boolean;
  }): Promise<void>;
}
