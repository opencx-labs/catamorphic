import fs from "node:fs/promises";
import path from "node:path";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  PROJECT_GITIGNORE_PATH,
  PROJECT_MANIFEST_PATH,
} from "@catamorphic/workflow/project-layout";
import { followRemoteBranch, remoteDefaultBranch } from "./follow.js";
import { FsOriginRepo } from "./fs-remote-backend.js";
import { closeObjectReaders } from "./git-objects.js";
import { push } from "./git-sync.js";
import {
  discoverLocalFolder,
  initManagedRepository,
  nativeGit,
} from "./native-git.js";
import { NativeProjectRepo } from "./native-project-repo.js";
import { cloneFromRemote } from "./network.js";
import {
  type DraftPublishResult,
  DraftsUnsupportedError,
  OriginDraftRepo,
  type ProjectDraft,
  publishFilesToOrigin,
} from "./origin-draft.js";
import { GitObjectCache, isPublishedCommit } from "./origin-objects.js";
import { RefMovedError } from "./ref-moved-error.js";
import { assertObjectId, assertValidRefName, isObjectId } from "./ref-names.js";
import { makeScratch } from "./scratch.js";
import { replayCommits } from "./session-base-move.js";
import {
  checkpointWork,
  parseCheckpointMessage,
  type SessionWork,
  sessionBranchName,
  writeCheckpoint,
} from "./session-checkpoint.js";
import type {
  DraftSupport,
  GitCredentials,
  OriginRepo,
  ProjectPathResolver,
  ProjectRepo,
  RemoteBackend,
  StorageBackend,
} from "./types.js";
import {
  type BaseHistory,
  type BaseMoveOutcome,
  borrowFromMirror,
  emptyMirrorIf,
  inMirror,
  prepareMirror,
} from "./workspace-mirror.js";

/**
 * Seeded into every new project (unless one exists): mirrors the
 * checkpoint walker's WALK_SKIPPED_DIRS so git status and the walker agree on
 * what a project's history never contains.
 */
export const PROJECT_GITIGNORE = `/app-data/
node_modules/
dist/
.turbo/
.DS_Store
`;

const tracer = getTracer("@catamorphic/git");

/**
 * Whether a copy borrows objects from a folder that is gone (an origin's
 * cache that was emptied, a temporary one a restart removed). Such a copy
 * cannot be read; its origin still holds everything it published.
 */
async function borrowsFromMissing(repoPath: string): Promise<boolean> {
  const objects = path.join(repoPath, "objects");
  const listed = await fs
    .readFile(path.join(objects, "info", "alternates"), "utf8")
    .catch(() => "");
  for (const line of listed.split("\n").filter(Boolean)) {
    const exists = await fs.access(path.resolve(objects, line)).then(
      () => true,
      () => false,
    );
    if (!exists) return true;
  }
  return false;
}

/**
 * The identity core reads the published program as when no member reads
 * it (roles, documents, tool rosters). It contains a NUL, which no stored
 * user id can hold, so it never names a member's draft; `openDraft` opens
 * the published program for it.
 */
export const PROGRAM_READER_ID = "\u0000program-reader";

const SYSTEM_AUTHOR = {
  name: "Work",
  email: "system@work.software",
};

/** Where a chat's repository keeps the chat's checkpoint (ADR 0374). */
export const SESSION_CHECKPOINT_REF = "refs/work/checkpoint";
const CHECKPOINT_REF = SESSION_CHECKPOINT_REF;
/** Where a chat's repository keeps the base it is given. */
const BASE_REF = "refs/work/base";

/**
 * A chat's ref moved between reading it and publishing on it: another
 * save, move or rollback of the chat came first. Nothing was published;
 * what was built is on the ref as it was, and may be built again.
 */
export class CheckpointMovedError extends Error {
  constructor() {
    super("The workspace checkpoint changed before it could be published.");
    this.name = "CheckpointMovedError";
  }
}

/** What an operation on a chat with no checkpoint yet is told. */
const NO_CHECKPOINT =
  "This chat's workspace has no checkpoint yet: it gets one when its workspace is given a base.";

/**
 * A repository made for one operation on the server (ADR 0374): bare, in
 * the temporary folder, borrowing what it reads. It is read at commits;
 * it has no working tree to read.
 */
export type BareRepository = Pick<
  ProjectRepo,
  | "projectId"
  | "repoPath"
  | "resolveRef"
  | "listFilesAtRef"
  | "listBlobsAtRef"
  | "readBlobAtRef"
  | "readAllFilesAtRef"
  | "readFilesAtRef"
  | "dispose"
>;

/** A chat's state, read for one operation; see {@link ProjectManager.openSessionRepository}. */
export interface SessionRepository {
  /** The bare repository, on this machine. */
  readonly repoPath: string;
  /** The chat's last checkpoint, or null before its first. */
  readonly checkpoint: string | null;
  /** One file's bytes at the checkpoint, or null when it holds none there. */
  readFile(
    filePath: string,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array | null>;
  /** Remove it. Safe to call again. */
  dispose(): Promise<void>;
}

/** A commit that the project's published `main` does not reach. */
export class CommitNotPublishedError extends Error {
  constructor(commit: string) {
    super(
      `Commit ${commit.slice(0, 12)} is not in the history of this project's main`,
    );
    this.name = "CommitNotPublishedError";
  }
}

/** A repository that reads one published commit; see {@link ProjectManager.openPublishedCommit}. */
export interface PublishedCommit {
  /** The bare repository, on this machine. */
  repoPath: string;
  /** Remove it. Safe to call again. */
  dispose(): Promise<void>;
}

export class ProjectManager {
  /** Origin objects this process has read; safe to lose. */
  private readonly objects = new GitObjectCache();
  private draftCheck: Promise<DraftSupport> | undefined;
  /** First-time copy preparations in flight, by tenant, project, and copy. */
  private readonly preparing = new Map<string, Promise<void>>();

  constructor(
    private readonly storage: StorageBackend,
    private readonly remote?: RemoteBackend,
    private readonly localRoots?: ProjectPathResolver,
  ) {}

  async open(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): Promise<ProjectRepo> {
    const { repoPath, release } = await this.storage.acquireProject(
      tenantId,
      projectId,
      externalUserId,
    );
    // A person's own folder, or a copy Work manages: both are read and
    // written with the Git program (ADR 0356).
    return new NativeProjectRepo(projectId, repoPath, release, {
      managed: !(await this.localPath({ tenantId, projectId })),
    });
  }

  /**
   * A member's draft of the program (ADR 0191). A project in a local folder
   * is its own draft, the folder itself. A project with a durable origin
   * keeps each member's draft as a ref in it (`refs/work/drafts/<member>`),
   * read and written as objects: every replica sees the same draft and none
   * holds it on disk. Only a host without an origin keeps a working copy
   * per member on this machine.
   */
  async openDraft(input: {
    tenantId: string;
    projectId: string;
    externalUserId: string;
  }): Promise<ProjectDraft> {
    if (input.externalUserId === PROGRAM_READER_ID)
      return this.openPublished(input);
    if (await this.localPath(input))
      return this.open(input.tenantId, input.projectId, input.externalUserId);
    if (this.remote) {
      const support = await this.draftSupport();
      if (!support.supported) throw new DraftsUnsupportedError(support.reason);
      return new OriginDraftRepo({
        ...input,
        remote: this.remote,
        cache: this.objects,
      });
    }
    return this.openCopy(input.tenantId, input.projectId, input.externalUserId);
  }

  /**
   * Whether this host's origin can keep members' drafts (ADR 0191), checked
   * once per process: hosts call it at boot to fail fast, and
   * {@link openDraft} refuses drafts on an origin that cannot keep them.
   */
  draftSupport(): Promise<DraftSupport> {
    // A check that could not run (a transient store error) is not an
    // answer: the next call asks again.
    this.draftCheck ??= (
      this.remote?.draftSupport
        ? this.remote.draftSupport()
        : Promise.resolve<DraftSupport>({ supported: true })
    ).catch((error: unknown) => {
      this.draftCheck = undefined;
      throw error;
    });
    return this.draftCheck;
  }

  /**
   * The published program, read by no member: a project's local folder, or
   * a read-only view of its origin's `main` (no draft is ever read or
   * created), or this machine's copy on a host without an origin.
   */
  async openPublished(input: {
    tenantId: string;
    projectId: string;
  }): Promise<ProjectDraft> {
    if (this.remote && !(await this.localPath(input)))
      return new OriginDraftRepo({
        ...input,
        externalUserId: null,
        remote: this.remote,
        cache: this.objects,
      });
    return this.open(input.tenantId, input.projectId);
  }

  /**
   * The folder a member's `store/` view is mirrored in around agent turns
   * when their draft has no folder of its own (a server draft), or null
   * when this storage keeps no local folders. A disposable cache: the
   * store itself lives behind the documents service.
   */
  async draftStoreFolder(input: {
    tenantId: string;
    projectId: string;
    externalUserId: string;
  }): Promise<string | null> {
    const folder = this.storage.cachePath?.(
      input.tenantId,
      input.projectId,
      `store-${input.externalUserId}`,
    );
    if (!folder) return null;
    await fs.mkdir(folder, { recursive: true });
    return folder;
  }

  /**
   * Publish files as one commit on the origin's `main`, never touching a
   * member's draft (ADR 0191). With `base`, the commit the files were
   * edited from, they merge with what was published since and report
   * conflicts instead of overwriting.
   */
  async publishFiles(input: {
    tenantId: string;
    projectId: string;
    files: Record<string, string>;
    base?: string;
    message: string;
    author: { name: string; email: string };
    guard?: (paths: readonly string[]) => void;
  }): Promise<DraftPublishResult> {
    if (!this.remote)
      throw new Error("Publishing requires durable project storage");
    return publishFilesToOrigin({
      ...input,
      remote: this.remote,
      cache: this.objects,
    });
  }

  /**
   * Open (creating if needed) this machine's working copy of a project for
   * one member, on a host without an origin: the only place its program
   * lives, so a new copy starts empty.
   */
  private async openCopy(
    tenantId: string,
    projectId: string,
    externalUserId: string,
  ): Promise<ProjectRepo> {
    // Two first opens of one copy in this process share one preparation.
    const key = JSON.stringify([tenantId, projectId, externalUserId]);
    let pending = this.preparing.get(key);
    if (!pending) {
      pending = this.prepareCopy({
        tenantId,
        projectId,
        externalUserId,
      }).finally(() => this.preparing.delete(key));
      this.preparing.set(key, pending);
    }
    await pending;
    return this.open(tenantId, projectId, externalUserId);
  }

  /** Create a member's copy unless a whole one exists. */
  private async prepareCopy(args: {
    tenantId: string;
    projectId: string;
    externalUserId: string;
  }): Promise<void> {
    const { tenantId, projectId, externalUserId } = args;
    if (await this.storage.exists(tenantId, projectId, externalUserId)) {
      // Only a copy Work made and can make again: never a person's folder.
      if (await this.localPath({ tenantId, projectId })) return;
      const { repoPath, release } = await this.storage.acquireProject(
        tenantId,
        projectId,
        externalUserId,
      );
      await release();
      // A folder that holds no repository (its creation or its removal
      // stopped half way) is no copy: Git there would otherwise have
      // nothing of its own to act on.
      const whole = await fs.access(path.join(repoPath, ".git", "HEAD")).then(
        () => true,
        () => false,
      );
      if (whole) return;
      await this.storage.deleteCopy(tenantId, projectId, externalUserId);
      // Storage that would not remove it holds it for someone: leave it.
      if (await this.storage.exists(tenantId, projectId, externalUserId))
        return;
    }
    await this.storage.initProject(tenantId, projectId, { externalUserId });
  }

  /**
   * A bare repository made for the caller that reads the project's origin
   * (ADR 0374): each of `refs` the origin holds is a ref of its own by the
   * same name, and its objects are borrowed where the origin keeps them on
   * this machine. It holds no working tree and is removed on disposal. A
   * server reads a project's files at a commit through it, writes new
   * commits into it as objects, and publishes them with `push`.
   */
  async openOrigin(args: {
    tenantId: string;
    projectId: string;
    refs: readonly string[];
  }): Promise<BareRepository> {
    const remote = this.remote;
    if (!remote)
      throw new Error(
        "Reading a project's origin requires durable project storage",
      );
    for (const ref of args.refs) assertValidRefName(ref);
    const { repo } = await this.openBare({
      projectId: args.projectId,
      prefix: "origin",
      within: (fn) => remote.withOrigin(args.tenantId, args.projectId, fn),
      refs: args.refs.map((ref) => ({ origin: ref, own: ref })),
    });
    return repo;
  }

  /**
   * A bare repository in the temporary folder that borrows `refs` of the
   * origin `within` opens, each kept under its `own` name. Its format is
   * the format of the first commit found, or of the origin's `main`.
   */
  private async openBare(args: {
    projectId: string;
    prefix: string;
    within: <T>(fn: (origin: OriginRepo) => Promise<T>) => Promise<T>;
    refs: ReadonlyArray<{ origin: string; own: string }>;
  }): Promise<{
    repo: NativeProjectRepo;
    found: ReadonlyMap<string, string>;
  }> {
    const directory = await makeScratch(args.prefix);
    const dispose = async () => {
      // Only this repository reads the folder: its reader goes with it.
      closeObjectReaders(directory);
      await fs.rm(directory, { recursive: true, force: true });
    };
    try {
      const found = new Map<string, string>();
      await args.within(async (origin) => {
        for (const ref of args.refs) {
          const sha = await origin.resolveRef(ref.origin);
          if (sha) found.set(ref.own, sha);
        }
        const any =
          [...found.values()][0] ??
          (await origin.resolveRef("refs/heads/main")) ??
          undefined;
        await initManagedRepository({
          path: directory,
          bare: true,
          objectFormat: any?.length === 64 ? "sha256" : "sha1",
        });
        for (const sha of new Set(found.values()))
          await origin.send({ repoPath: directory, commit: sha, borrow: true });
      });
      for (const [ref, sha] of found)
        await nativeGit(directory, ["update-ref", ref, sha]);
      return {
        repo: new NativeProjectRepo(args.projectId, directory, dispose, {
          managed: true,
        }),
        found,
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  /**
   * A repository made for the caller that reads one commit of the project's
   * published `main` and holds no files (ADR 0366): bare, in the temp
   * folder, borrowing the origin's objects where they are on this machine,
   * as a chat's repository and the project's mirror do, and removed on
   * disposal. A commit is served or packed from it without a working tree
   * ever being checked out. The commit must be published
   * ({@link isPublishedCommit}): the origin also holds other chats'
   * checkpoints and members' drafts, and none of those is the project's to
   * hand out, whatever commit a caller names.
   */
  async openPublishedCommit(args: {
    tenantId: string;
    projectId: string;
    commit: string;
  }): Promise<PublishedCommit> {
    const remote = this.remote;
    if (!remote)
      throw new Error("A published commit requires durable project storage");
    assertObjectId(args.commit);
    const directory = await makeScratch("published");
    const dispose = () => fs.rm(directory, { recursive: true, force: true });
    try {
      await initManagedRepository({
        path: directory,
        bare: true,
        objectFormat: args.commit.length === 64 ? "sha256" : "sha1",
      });
      const objects = this.objects;
      await remote.withOrigin(args.tenantId, args.projectId, async (origin) => {
        if (
          !(await isPublishedCommit({
            origin,
            commit: args.commit,
            cache: objects,
          }))
        )
          throw new CommitNotPublishedError(args.commit);
        await origin.send({
          repoPath: directory,
          commit: args.commit,
          borrow: true,
        });
      });
      return { repoPath: directory, dispose };
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  /**
   * Where a chat's state is kept (ADR 0374): its ref in the project's
   * origin, `refs/heads/sessions/<id>`, or on a host without an origin its
   * ref in the project's own repository, under Work's own namespace there
   * so a person's folder lists no branch of it.
   */
  private sessionRef(sessionId: string): string {
    const ref = this.remote
      ? `refs/heads/sessions/${sessionId}`
      : `refs/work/sessions/${sessionId}`;
    assertValidRefName(ref);
    return ref;
  }

  /** Run `fn` with the repository that keeps a chat's ref, and the ref. */
  private async withSessionOrigin<T>(
    args: {
      tenantId: string;
      projectId: string;
      sessionId: string;
      /** The caller's: its waits for the origin end when it aborts. */
      signal?: AbortSignal;
    },
    fn: (origin: OriginRepo, ref: string) => Promise<T>,
  ): Promise<T> {
    const ref = this.sessionRef(args.sessionId);
    const options = args.signal ? { signal: args.signal } : {};
    if (this.remote)
      return this.remote.withOrigin(
        args.tenantId,
        args.projectId,
        (origin) => fn(origin, ref),
        options,
      );
    const own = await this.open(args.tenantId, args.projectId);
    try {
      const gitdir = path.resolve(
        own.repoPath,
        (
          await nativeGit(own.repoPath, ["rev-parse", "--git-common-dir"])
        ).trim(),
      );
      return await fn(new FsOriginRepo(gitdir), ref);
    } finally {
      await own.dispose();
    }
  }

  /**
   * A chat's state, read for one operation (ADR 0374): a bare repository
   * made for the caller in the temporary folder that borrows the objects
   * of the chat's ref, which it keeps as `refs/work/checkpoint`. It holds
   * no working tree and is removed on disposal. Nothing about a chat is
   * kept on this machine between operations: its ref is its state.
   */
  async openSessionRepository(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    /** The caller's: its waits for the origin end when it aborts (ADR 0383). */
    signal?: AbortSignal;
  }): Promise<SessionRepository> {
    const { repo, found } = await this.openBare({
      projectId: args.projectId,
      prefix: "session",
      within: (fn) => this.withSessionOrigin(args, (origin) => fn(origin)),
      refs: [{ origin: this.sessionRef(args.sessionId), own: CHECKPOINT_REF }],
    });
    const checkpoint = found.get(CHECKPOINT_REF) ?? null;
    return {
      repoPath: repo.repoPath,
      checkpoint,
      readFile: (filePath, options) =>
        checkpoint
          ? repo.readBlobAtRef(checkpoint, filePath, options)
          : Promise.resolve(null),
      dispose: () => repo.dispose(),
    };
  }

  /** A chat's last checkpoint (ADR 0344), or null before its first. */
  async sessionCheckpoint(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
  }): Promise<string | null> {
    return this.withSessionOrigin(args, (origin, ref) =>
      origin.resolveRef(ref),
    );
  }

  /**
   * What a checkpoint of a chat records (ADR 0344), read from the objects
   * of the chat's origin, or null for a commit that is not a checkpoint.
   */
  async readCheckpoint(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    commit: string;
  }): Promise<SessionWork | null> {
    if (!isObjectId(args.commit)) return null;
    return this.withSessionOrigin(args, async (origin) => {
      const object = await origin
        .readObject(args.commit, { maxBytes: 1024 * 1024 })
        .catch(() => null);
      if (object?.type !== "commit") return null;
      const text = new TextDecoder().decode(object.data);
      const split = text.indexOf("\n\n");
      return split < 0 ? null : parseCheckpointMessage(text.slice(split + 2));
    });
  }

  /**
   * Publish a checkpoint written in `repoPath` as the chat's ref (ADRs
   * 0344, 0374): the origin takes what it lacks, then the ref moves by
   * compare-and-swap from `expected`, the checkpoint the new one was made
   * on (null: the chat had none). A chat saved meanwhile from elsewhere
   * is never overwritten.
   */
  private async publishCheckpoint(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    repoPath: string;
    head: string;
    expected: string | null;
    signal?: AbortSignal;
  }): Promise<void> {
    await this.withSessionOrigin(args, async (origin, ref) => {
      if (args.head === args.expected) {
        if ((await origin.resolveRef(ref)) !== args.expected)
          throw new CheckpointMovedError();
        return;
      }
      await origin.receive({ repoPath: args.repoPath, commit: args.head, ref });
      await origin
        .updateRef({ ref, sha: args.head, expected: args.expected })
        .catch((error: unknown) => {
          throw error instanceof RefMovedError
            ? new CheckpointMovedError()
            : error;
        });
    });
  }

  /**
   * Checkpoint a chat's work (ADR 0344): one commit on the chat's ref whose
   * tree is the workspace as `snapshot` built it from a save, and whose
   * second parent is the agent's HEAD, written when files changed or the
   * agent's branch, HEAD or pushed branch moved. Built in a bare
   * repository that borrows the chat's objects (ADR 0374), never in a
   * working tree. Returns the chat's checkpoint, new or not.
   */
  async checkpointSession(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    message: string;
    author: { name: string; email: string };
    /** The workspace's base: the agent's HEAD before its first checkpoint. */
    base: string;
    /** The agent's branch and HEAD as just saved; as recorded when left out. */
    work?: { head: string; branch: string };
    /** The branch this chat just pushed for a pull request (ADR 0345). */
    pushed?: { branch: string; commit: string };
    /**
     * Build the sandbox's validated tree in the repository at `repoPath`,
     * which reads the chat's objects. `containLinks` is always false: a
     * checkpoint's tree is never written into a folder on this machine.
     */
    snapshot?: (input: {
      repoPath: string;
      recorded: SessionWork & { checkpoint: string };
      containLinks: boolean;
    }) => Promise<{ tree?: string; work: { head: string; branch: string } }>;
    /** Check the workspace claim just before publishing. */
    held?: () => void | Promise<void>;
  }): Promise<string> {
    const session = await this.openSessionRepository(args);
    try {
      const checkpoint = session.checkpoint;
      if (!checkpoint) throw new Error(NO_CHECKPOINT);
      const { repoPath } = session;
      const recorded = await checkpointWork({
        repoPath,
        checkpoint,
        sessionId: args.sessionId,
        base: args.base,
      });
      const snapshot = await args.snapshot?.({
        repoPath,
        recorded,
        containLinks: false,
      });
      const saved = snapshot?.work ?? args.work;
      const pushed = args.pushed ?? recorded.pushed;
      const work: SessionWork = {
        head: saved?.head ?? recorded.head,
        branch: saved?.branch ?? recorded.branch,
        ...(pushed ? { pushed } : {}),
      };
      const previousTree = (
        await nativeGit(repoPath, ["rev-parse", `${checkpoint}^{tree}`])
      ).trim();
      const moved =
        work.head !== recorded.head ||
        work.branch !== recorded.branch ||
        work.pushed?.branch !== recorded.pushed?.branch ||
        work.pushed?.commit !== recorded.pushed?.commit;
      const tree = snapshot?.tree ?? previousTree;
      const head =
        !moved && tree === previousTree
          ? checkpoint
          : await writeCheckpoint({
              repoPath,
              tree,
              previous: checkpoint,
              message: args.message,
              author: args.author,
              work,
            });
      await args.held?.();
      await this.publishCheckpoint({
        ...args,
        repoPath,
        head,
        expected: checkpoint,
      });
      return head;
    } finally {
      await session.dispose();
    }
  }

  /**
   * Where a chat's work stands (ADR 0344): its checkpoint, its agent's
   * branch and HEAD, and the branch it last pushed.
   */
  async sessionWork(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    base: string;
  }): Promise<SessionWork & { checkpoint: string }> {
    const session = await this.openSessionRepository(args);
    try {
      if (!session.checkpoint) throw new Error(NO_CHECKPOINT);
      return await checkpointWork({
        repoPath: session.repoPath,
        checkpoint: session.checkpoint,
        sessionId: args.sessionId,
        base: args.base,
      });
    } finally {
      await session.dispose();
    }
  }

  /**
   * The host's bare mirror of the project's linked remote, or null when
   * this storage keeps none (ADR 0178).
   */
  mirrorPath(args: { tenantId: string; projectId: string }): string | null {
    return this.storage.mirrorPath?.(args.tenantId, args.projectId) ?? null;
  }

  /**
   * Let the host's mirror of the project's linked repository borrow what
   * the project's origin already holds on this machine (ADR 0356). The
   * history that arrived when the repository was attached is then not
   * downloaded a second time: fetching a ref into the mirror brings only
   * what the origin lacks. A mirror whose lender is gone is emptied; it is
   * a cache, and the next fetch pins what a chat stands on again.
   * During a refill return the main the mirror can look for in the
   * shallow fetch, without waiting for a loan (ADR 0387).
   */
  async lendToMirror(args: {
    tenantId: string;
    projectId: string;
    /** The caller's: its waits for the mirror stop when it aborts. */
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    const mirrorPath = this.mirrorPath(args);
    const remote = this.remote;
    const { signal } = args;
    // A person's own folder never lends its objects.
    if (!mirrorPath || !remote || (await this.localPath(args))) return;
    if (!(await remote.exists(args.tenantId, args.projectId))) return;
    await emptyMirrorIf({
      mirrorPath,
      gone: () => borrowsFromMissing(mirrorPath),
      ...(signal ? { signal } : {}),
    });
    await prepareMirror(mirrorPath, signal);
    // An origin this machine does not hold yet is brought here in the
    // background; until then the mirror fetches from the code host what it
    // needs (ADR 0383).
    if (
      remote.readyToLend &&
      !(await remote.readyToLend(args.tenantId, args.projectId))
    )
      return remote.withOrigin(
        args.tenantId,
        args.projectId,
        async (origin) => {
          const main = await origin.resolveRef("refs/heads/main");
          // Only a snapshot or a main recorded while following this repository
          // can supply the shared tree. Never negotiate with a private pin.
          return main &&
            ((await origin.isBoundary(main)) || (await origin.wasMain(main)))
            ? main
            : undefined;
        },
        { signal },
      );
    // Its writes into the mirror (where it borrows from, a ref) take the
    // mirror's turn, as a fetch's do.
    const lend = (work: (origin: OriginRepo) => Promise<void>) =>
      inMirror(
        mirrorPath,
        () =>
          remote.withOrigin(args.tenantId, args.projectId, work, { signal }),
        signal,
      );
    await lend(async (origin) => {
      const main = await origin.resolveRef("refs/heads/main");
      if (!main) return;
      await origin.send({ repoPath: mirrorPath, commit: main, borrow: true });
      // A ref of the mirror's own at the project's main: the remote is
      // told the mirror has that history, and a commit of it is known to
      // be the project's. Nothing else the origin holds is.
      await nativeGit(mirrorPath, [
        "update-ref",
        "refs/work/origin/main",
        main,
      ]);
    });
  }

  /**
   * Keep `commit`, which the repository at `from` on this machine holds (the
   * project mirror), in the project's origin as `ref` (ADR 0376): what the
   * origin lacks of it is copied there, and the ref makes everything it
   * reaches a root of every compaction. A mirror pin reads through the
   * origin whatever the origin already held when it was fetched (Git
   * stores no object it can already read, and counts what the mirror's own
   * refs reach as held), so only a ref in the origin keeps it whole. A
   * person's own folder is never written to.
   */
  async keepInOrigin(args: {
    tenantId: string;
    projectId: string;
    from: string;
    commit: string;
    ref: string;
    /** The caller's: its waits for the origin stop when it aborts. */
    signal?: AbortSignal;
  }): Promise<void> {
    const remote = this.remote;
    if (!remote || (await this.localPath(args))) return;
    if (!(await remote.exists(args.tenantId, args.projectId))) return;
    // Kept whatever this machine's copy of the origin holds: while it is
    // empty or filling, what the pin reaches is stored from the mirror
    // alone, never by filling the copy (ADR 0383).
    const keep = (work: (origin: OriginRepo) => Promise<void>) =>
      remote.withOrigin(args.tenantId, args.projectId, work, {
        ...(args.signal ? { signal: args.signal } : {}),
      });
    await keep(async (origin) => {
      if ((await origin.resolveRef(args.ref)) === args.commit) return;
      await origin.receive({
        repoPath: args.from,
        commit: args.commit,
        ref: args.ref,
      });
      await origin.updateRef({ ref: args.ref, sha: args.commit });
    });
  }

  /**
   * The refs {@link keepInOrigin} made under `prefix`, and the commit each
   * names; null for a project whose origin keeps none (a person's own
   * folder, or a host with no origin), where nothing is compared with them.
   */
  async originRefs(args: {
    tenantId: string;
    projectId: string;
    prefix: string;
  }): Promise<ReadonlyMap<string, string> | null> {
    const remote = this.remote;
    if (!remote || (await this.localPath(args))) return null;
    if (!(await remote.exists(args.tenantId, args.projectId))) return null;
    return remote.withOrigin(
      args.tenantId,
      args.projectId,
      async (origin) =>
        new Map(
          (await origin.listRefs(args.prefix)).map(({ ref, sha }) => [
            ref,
            sha,
          ]),
        ),
    );
  }

  /**
   * Remove one ref {@link keepInOrigin} made, while it still names
   * `expected`: one moved since is somebody else's to keep.
   */
  async dropRefFromOrigin(args: {
    tenantId: string;
    projectId: string;
    ref: string;
    expected: string;
  }): Promise<void> {
    const remote = this.remote;
    if (!remote || (await this.localPath(args))) return;
    if (!(await remote.exists(args.tenantId, args.projectId))) return;
    await remote.withOrigin(args.tenantId, args.projectId, (origin) =>
      origin
        .deleteRef({ ref: args.ref, expected: args.expected })
        .catch((error: unknown) => {
          if (!(error instanceof RefMovedError)) throw error;
        }),
    );
  }

  /** Remove the refs {@link keepInOrigin} made under `prefix`. */
  async dropFromOrigin(args: {
    tenantId: string;
    projectId: string;
    prefix: string;
  }): Promise<void> {
    const remote = this.remote;
    if (!remote || (await this.localPath(args))) return;
    if (!(await remote.exists(args.tenantId, args.projectId))) return;
    await remote.withOrigin(args.tenantId, args.projectId, async (origin) => {
      for (const { ref } of await origin.listRefs(args.prefix))
        await origin.deleteRef({ ref });
    });
  }

  /**
   * The commit the project's own `main` stands on: its origin's, or on a
   * host without one this machine's copy's. Where a chat starts when its
   * project has no linked repository (ADR 0344).
   */
  async mainCommit(args: {
    tenantId: string;
    projectId: string;
  }): Promise<string> {
    if (
      this.remote &&
      (await this.remote.exists(args.tenantId, args.projectId))
    ) {
      const sha = await this.remote.withOrigin(
        args.tenantId,
        args.projectId,
        (origin) => origin.resolveRef("refs/heads/main"),
      );
      if (sha) return sha;
    }
    const repo = await this.open(args.tenantId, args.projectId);
    try {
      return await repo.resolveRef("HEAD");
    } finally {
      await repo.dispose();
    }
  }

  /**
   * Make a chat's base readable in its bare repository `repoPath` as
   * `refs/work/base` (ADR 0374): a commit pinned in the project mirror
   * (`pin`), borrowed from there, else one of the project's own `main`,
   * borrowed from its origin. With `history: "none"` the base arrives as
   * a snapshot (ADR 0371) unless the chat's own history already holds it.
   * The base must be in the history brought for it, not merely readable:
   * what is borrowed holds other chats' checkpoints and members' drafts
   * too (ADR 0356).
   */
  private async bringBase(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    session: SessionRepository;
    pin?: string;
    commit: string;
    history: BaseHistory;
    signal?: AbortSignal;
  }): Promise<void> {
    assertObjectId(args.commit);
    const { repoPath } = args.session;
    const git = (gitArgs: readonly string[]) => nativeGit(repoPath, gitArgs);
    const missing = () =>
      new Error(
        `The workspace's base ${args.commit.slice(0, 12)} is not in the project's history on this host`,
      );
    if (args.pin) {
      const mirrorPath = this.mirrorPath(args);
      if (!mirrorPath) throw new Error("This host keeps no project mirror");
      // A commit the chat's own history holds (a chat moving onto a
      // commit it made) is named as it is: its history stays whole.
      const pinned = (
        await nativeGit(mirrorPath, [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${args.pin}^{commit}`,
        ]).catch(() => "")
      ).trim();
      const own =
        isObjectId(pinned) &&
        args.session.checkpoint !== null &&
        (await git([
          "merge-base",
          "--is-ancestor",
          pinned,
          CHECKPOINT_REF,
        ]).then(
          () => true,
          () => false,
        ));
      if (own) await git(["update-ref", BASE_REF, pinned]);
      else
        await borrowFromMirror({
          mirrorPath,
          pin: args.pin,
          repoPath,
          into: BASE_REF,
          history: args.history,
        }).catch(() => {
          throw missing();
        });
      await git(["merge-base", "--is-ancestor", args.commit, BASE_REF]).catch(
        () => {
          throw missing();
        },
      );
      return;
    }
    const folder = await this.localPath(args);
    const objects = this.objects;
    const commit = args.commit;
    await this.withSessionOrigin(args, async (origin) => {
      // The project's own published commit: `main` as it is, or a commit
      // it stood on (ADR 0371). The origin also holds other chats'
      // checkpoints and members' drafts, and none of those is a base. A
      // person's own folder stands where they put it.
      if (this.remote && !folder) {
        if (!(await isPublishedCommit({ origin, commit, cache: objects })))
          throw missing();
      } else if (!this.remote && !folder) {
        const head = await origin.resolveRef("HEAD");
        if (!head) throw missing();
        await origin.send({ repoPath, commit: head, borrow: true });
        await git(["merge-base", "--is-ancestor", commit, head]).catch(() => {
          throw missing();
        });
      }
      await origin.send({ repoPath, commit, borrow: true }).catch(() => {
        throw missing();
      });
    });
    await git(["update-ref", BASE_REF, commit]);
  }

  /**
   * Stand a chat's workspace on its base and publish that as the chat's
   * ref (ADRs 0178, 0344): a commit pinned in the project mirror (`pin`),
   * or one the project's own origin holds. Whatever the chat held is
   * replaced.
   */
  async setSessionBase(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    /** The mirror ref that keeps the commit; left out for the origin's own. */
    pin?: string;
    commit: string;
    /**
     * How much of the base's past the chat is given with it (ADR 0371):
     * none only for a project that follows a repository on a code host,
     * which the caller knows and this package does not.
     */
    history: BaseHistory;
    /** The start's: its waits for the origin end when it aborts (ADR 0383). */
    signal?: AbortSignal;
  }): Promise<void> {
    const session = await this.openSessionRepository(args);
    try {
      await this.bringBase({ ...args, session });
      const checkpoint = await writeCheckpoint({
        repoPath: session.repoPath,
        tree: args.commit,
        previous: args.commit,
        message: "Start the workspace",
        author: SYSTEM_AUTHOR,
        work: { head: args.commit, branch: sessionBranchName(args.sessionId) },
      });
      await this.publishCheckpoint({
        ...args,
        repoPath: session.repoPath,
        head: checkpoint,
        expected: session.checkpoint,
      });
    } finally {
      await session.dispose();
    }
  }

  /**
   * Give a chat that has saved work but no base one (ADR 0344): its
   * checkpoint becomes one on top of `commit`, with the same files, so its
   * sandbox comes back standing on the base with that work uncommitted. A
   * chat that saved nothing simply starts on it.
   */
  async adoptSessionBase(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    pin?: string;
    commit: string;
    history: BaseHistory;
    message: string;
    author: { name: string; email: string };
    signal?: AbortSignal;
  }): Promise<void> {
    const session = await this.openSessionRepository(args);
    try {
      const previous = session.checkpoint;
      if (!previous) {
        await session.dispose();
        return this.setSessionBase(args);
      }
      await this.bringBase({ ...args, session });
      const sha = await writeCheckpoint({
        repoPath: session.repoPath,
        tree: previous,
        previous,
        message: args.message,
        author: args.author,
        work: {
          head: args.commit,
          branch: sessionBranchName(args.sessionId),
        },
      });
      await this.publishCheckpoint({
        ...args,
        repoPath: session.repoPath,
        head: sha,
        expected: previous,
      });
    } finally {
      await session.dispose();
    }
  }

  /**
   * Move a chat's work to a new base pinned in the mirror (ADRs 0178,
   * 0344, 0374), in a bare repository on this machine: the agent's HEAD
   * with its saved files as one more commit, moved as a checkout would be.
   * `reset` discards its commits and changes; `rebase` replays its commits
   * and then its changes, which come back uncommitted, one merge per
   * commit (`git merge-tree`). A rebase that conflicts changes nothing and
   * names the files. What results is the chat's next checkpoint, on top
   * of the last.
   */
  async moveSessionBase(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    pin: string;
    from: string;
    to: string;
    update: "reset" | "rebase";
    history: BaseHistory;
    author: { name: string; email: string };
    signal?: AbortSignal;
  }): Promise<BaseMoveOutcome> {
    for (const id of [args.from, args.to])
      if (!isObjectId(id))
        throw new Error("A workspace's base is named by a full commit id");
    const session = await this.openSessionRepository(args);
    const { repoPath } = session;
    const git = (gitArgs: readonly string[]) =>
      nativeGit(repoPath, gitArgs).then((output) => output.trim());
    try {
      const checkpoint = session.checkpoint;
      if (!checkpoint) throw new Error(NO_CHECKPOINT);
      const work = await checkpointWork({
        repoPath,
        checkpoint,
        sessionId: args.sessionId,
        base: args.from,
      });
      await this.bringBase({
        ...args,
        session,
        commit: args.to,
      }).catch(() => {
        throw new Error(
          `The workspace's new base ${args.to.slice(0, 12)} is not in what was fetched from the project's remote`,
        );
      });
      let moved: { tip: string; head: string };
      if (args.update === "reset") moved = { tip: args.to, head: args.to };
      else {
        // The agent's uncommitted changes ride along as one commit on its
        // HEAD, so they are replayed last and their conflicts reported.
        const uncommitted =
          (await git(["rev-parse", `${checkpoint}^{tree}`])) !==
          (await git(["rev-parse", `${work.head}^{tree}`]));
        const marker = `Work: uncommitted changes ${checkpoint}`;
        const start = uncommitted
          ? await git([
              "-c",
              `user.name=${args.author.name}`,
              "-c",
              `user.email=${args.author.email}`,
              "commit-tree",
              `${checkpoint}^{tree}`,
              "-p",
              work.head,
              "-m",
              marker,
            ])
          : work.head;
        const replayed = await replayCommits({
          repoPath,
          from: args.from,
          to: args.to,
          start,
        });
        if (replayed.status === "conflict")
          return {
            status: "conflict",
            head: work.head,
            files: replayed.files,
          };
        const { tip } = replayed;
        // The changes' commit is gone when the new base already has them.
        const carried =
          uncommitted &&
          (await git(["log", "-1", "--format=%s", tip])) === marker;
        moved = {
          tip,
          head: carried ? await git(["rev-parse", `${tip}^`]) : tip,
        };
      }
      const sha = await writeCheckpoint({
        repoPath,
        tree: moved.tip,
        previous: checkpoint,
        message:
          args.update === "reset"
            ? "Reset the workspace to a new base"
            : "Rebase the workspace onto a new base",
        author: args.author,
        work: {
          head: moved.head,
          branch: work.branch,
          ...(work.pushed ? { pushed: work.pushed } : {}),
        },
      });
      await this.publishCheckpoint({
        ...args,
        repoPath,
        head: sha,
        expected: checkpoint,
      });
      return { status: "moved", head: moved.head };
    } finally {
      await session.dispose();
    }
  }

  /**
   * Put a chat back at one of its own checkpoints, discarding what came
   * after (a rollback, ADR 0197): its ref moves there, so its next sandbox
   * is seeded from there.
   */
  async resetSession(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    commit: string;
  }): Promise<void> {
    assertObjectId(args.commit);
    await this.withSessionOrigin(args, async (origin, ref) => {
      const current = await origin.resolveRef(ref);
      if (current === args.commit) return;
      const object = await origin
        .readObject(args.commit, { maxBytes: 1024 * 1024 })
        .catch(() => null);
      if (object?.type !== "commit")
        throw new Error(
          `This chat cannot go back to ${args.commit.slice(0, 12)}: the project does not hold it`,
        );
      await origin.updateRef({ ref, sha: args.commit, expected: current });
    });
  }

  /**
   * Forget a closed chat's workspace: its ref (ADR 0374). Commits already
   * reachable elsewhere stay. Missing pieces are no-ops.
   */
  async deleteSession(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
  }): Promise<void> {
    if (
      !this.remote ||
      (await this.remote.exists(args.tenantId, args.projectId))
    )
      await this.withSessionOrigin(args, (origin, ref) =>
        origin.deleteRef({ ref }),
      ).catch((error: unknown) => {
        // A project whose own repository is gone has no ref to forget.
        if (this.remote) throw error;
      });
  }

  /**
   * Remove the copies an earlier version of Work kept for chats on this
   * machine (`dev/session-<id>`, ADR 0374): a chat is a ref now, and
   * nothing reads them. A host calls it once at boot. Returns how many.
   */
  async removeSessionCopies(): Promise<number> {
    return (await this.storage.removeSessionCopies?.()) ?? 0;
  }

  async localPath(input: {
    tenantId: string;
    projectId: string;
  }): Promise<string | null> {
    return (await this.localRoots?.(input.tenantId, input.projectId)) ?? null;
  }

  async create(
    tenantId: string,
    projectId: string,
    opts?: {
      name?: string;
      initialFiles?: Record<string, string>;
      externalUserId?: string;
      /** Explicit directory for the working copy (user-visible folder). */
      rootPath?: string;
      /**
       * Attach an existing Git checkout without writing files or history.
       * The host handles explicit initialization of folders without Git.
       */
      importExisting?: boolean;
      /**
       * Start with no files at all: another authority fills the copy (a
       * member's local copy of a server project), so no local manifest or
       * seed may compete with the server's own on the first sync.
       */
      empty?: boolean;
      /**
       * Populate the working copy by cloning a network git remote (e.g. a
       * GitHub repo) instead of scaffolding. Mutually exclusive with
       * `importExisting`; `initialFiles` are skipped so the imported history
       * stays pristine.
       */
      cloneFrom?: {
        url: string;
        credentials?: GitCredentials;
        branch?: string;
      };
    },
  ): Promise<ProjectRepo> {
    if (opts?.importExisting) {
      if (!opts.rootPath)
        throw new Error("Opening a repository requires its folder path");
      const checkout = await discoverLocalFolder({ path: opts.rootPath });
      const local = await this.localPath({ tenantId, projectId });
      if (!local || (await fs.realpath(local)) !== checkout.path)
        throw new Error(
          "Register the checkout's canonical folder with localCheckouts before importing it",
        );
      return new NativeProjectRepo(projectId, checkout.path, async () => {});
    }
    const repoPath = await this.storage.initProject(tenantId, projectId, {
      externalUserId: opts?.externalUserId,
      rootPath: opts?.rootPath,
    });
    const projectName = opts?.name ?? "my-project";
    const local = await this.localPath({ tenantId, projectId });

    if (opts?.cloneFrom) {
      const { cloneFrom } = opts;
      const remote = this.remote;
      return withSpan(
        {
          tracer,
          name: "git.project.attach",
          attributes: {
            "catamorphic.tenant.id": tenantId,
            "catamorphic.project.id": projectId,
          },
        },
        async () => {
          // A project with an origin of Work's own takes one commit of the
          // repository into it (ADR 0371): the tip of the branch, with no
          // history, no clone and no working tree. Everything on such a
          // host reads the origin, so the project's own copy stays empty.
          if (remote && !local) {
            await remote.initRemote(tenantId, projectId);
            const branch =
              cloneFrom.branch ?? (await remoteDefaultBranch(cloneFrom));
            const attached = branch
              ? await followRemoteBranch({
                  remote,
                  tenantId,
                  projectId,
                  url: cloneFrom.url,
                  ...(cloneFrom.credentials
                    ? { credentials: cloneFrom.credentials }
                    : {}),
                  branch,
                })
              : null;
            if (attached?.status !== "moved")
              throw new Error(
                `Remote '${cloneFrom.url}' has no commits to clone`,
              );
            return new NativeProjectRepo(projectId, repoPath, async () => {}, {
              managed: true,
            });
          }
          // A person's own folder is an ordinary clone. A copy on a host
          // with no origin is the only place the project lives, and what
          // syncs it (ADR 0044) merges histories: it keeps the branch whole.
          await cloneFromRemote({
            repoPath,
            managed: !local,
            url: cloneFrom.url,
            credentials: cloneFrom.credentials,
            branch: cloneFrom.branch,
          });
          return new NativeProjectRepo(projectId, repoPath, async () => {}, {
            managed: !local,
          });
        },
      );
    }

    // No eager workspace scaffold (ADR 0043): a blank project is a git repo,
    // a manifest, and whatever `initialFiles` (seed skills or a template's
    // file map) provide. The workflow workspace arrives on demand.
    const manifestPath = path.join(repoPath, PROJECT_MANIFEST_PATH);
    const manifestExists = await fs.access(manifestPath).then(
      () => true,
      () => false,
    );
    if (!manifestExists && !opts?.empty) {
      await fs.mkdir(path.dirname(manifestPath), { recursive: true });
      await fs.writeFile(
        manifestPath,
        `${JSON.stringify(
          {
            name: projectName,
            environments: {
              default: {
                description: "Run where this host places work",
                workloads: ["agent", "workflow"],
              },
            },
            defaultEnvironment: "default",
          },
          null,
          2,
        )}\n`,
      );
    }

    // Every project gets ignore rules from birth: without them the first
    // `bun install` floods git status (and every changes UI) with the
    // whole node_modules tree. Never overwrite one the user already has.
    const gitignorePath = path.join(repoPath, PROJECT_GITIGNORE_PATH);
    const gitignoreExists = await fs.access(gitignorePath).then(
      () => true,
      () => false,
    );
    if (!gitignoreExists && !opts?.empty) {
      await fs.writeFile(gitignorePath, PROJECT_GITIGNORE);
    }

    if (opts?.initialFiles && !opts.empty) {
      for (const [filePath, content] of Object.entries(opts.initialFiles)) {
        const fullPath = path.join(repoPath, filePath);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, content);
      }
    }

    // Use the path initProject returned rather than re-acquiring: when the
    // host supplies an explicit rootPath, that path is the initialized checkout.
    const repo = new NativeProjectRepo(projectId, repoPath, async () => {}, {
      managed: !local,
    });

    const hasHead = await repo.resolveRef("HEAD").then(
      () => true,
      () => false,
    );
    if (!hasHead) {
      // An empty copy (another authority fills it) still starts a history.
      await repo.commit("Initial commit", SYSTEM_AUTHOR, { allowEmpty: true });
    }

    if (this.remote) {
      await this.remote.initRemote(tenantId, projectId);
      await push({
        dev: repo,
        remote: this.remote,
        tenantId,
        projectId,
        remoteBranch: "main",
      });
    }

    return repo;
  }

  async delete(tenantId: string, projectId: string): Promise<void> {
    await this.storage.deleteProject(tenantId, projectId);
    if (this.remote) {
      await this.remote.deleteRemote(tenantId, projectId).catch(() => {});
    }
  }

  async exists(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): Promise<boolean> {
    return this.storage.exists(tenantId, projectId, externalUserId);
  }

  get remoteBackend(): RemoteBackend | undefined {
    return this.remote;
  }
}
