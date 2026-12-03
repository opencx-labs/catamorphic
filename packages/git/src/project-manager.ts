import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  PROJECT_GITIGNORE_PATH,
  PROJECT_MANIFEST_PATH,
} from "@catamorphic/workflow/project-layout";
import { followRemoteBranch, remoteDefaultBranch } from "./follow.js";
import { FsBackend } from "./fs-backend.js";
import { closeObjectReaders } from "./git-objects.js";
import { fetchRemote, push } from "./git-sync.js";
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
import { assertObjectId, revisionThenPaths } from "./ref-names.js";
import {
  currentSessionWork,
  type SessionWork,
  sessionBranchName,
  writeCheckpoint,
} from "./session-checkpoint.js";
import type {
  DraftSupport,
  GitCredentials,
  ProjectPathResolver,
  ProjectRepo,
  RemoteBackend,
  StorageBackend,
} from "./types.js";
import {
  type BaseHistory,
  type BaseMoveOutcome,
  copyFromMirror,
  moveCheckoutBase,
  prepareMirror,
  rebaseInProgress,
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

/** Stands in a copy while it is seeded; a copy still holding it is unfinished. */
const SEEDING_MARKER = ".git/work-seeding";

/**
 * Whether a copy borrows objects from a folder that is gone (an origin's
 * cache that was emptied, a temporary one a restart removed). Such a copy
 * cannot be read; its origin still holds everything it published.
 */
async function borrowsFromMissing(
  repoPath: string,
  layout: "checkout" | "bare" = "checkout",
): Promise<boolean> {
  const objects =
    layout === "bare"
      ? path.join(repoPath, "objects")
      : path.join(repoPath, ".git", "objects");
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

/**
 * Materialize the checkpoint as Git objects describe it. Managed copies
 * may have been initialized with symlinks or executable bits disabled.
 */
async function resetSessionCheckout(repoPath: string, commit: string) {
  assertObjectId(commit);
  await nativeGit(
    repoPath,
    [
      "-c",
      "core.symlinks=true",
      "-c",
      "core.filemode=true",
      "-c",
      "core.autocrlf=false",
      "reset",
      "--hard",
      ...revisionThenPaths(commit),
    ],
    undefined,
    { timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
}

/** How long writing a large repository's files into a copy may take. */
const CHECKOUT_TIMEOUT_MS = 30 * 60_000;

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
  /** Copies whose base this process is moving right now. */
  private readonly moving = new Set<string>();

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
   * Open (creating if needed) this machine's working copy `copyId` of a
   * project, seeded from the origin's `main` when it is new: a session's
   * copy, or a member's copy on a host without an origin.
   */
  private async openCopy(
    tenantId: string,
    projectId: string,
    externalUserId: string,
  ): Promise<ProjectRepo> {
    // Two first opens of one copy in this process share one preparation,
    // so neither reads objects the other has not finished writing.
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

  /**
   * Create a copy seeded from the origin's `main` unless a complete one
   * exists. A marker stands in the copy while it is seeded: a seeding that
   * failed, or a process that stopped part way, leaves a copy the next open
   * starts over instead of treating as ready.
   */
  private async prepareCopy(args: {
    tenantId: string;
    projectId: string;
    externalUserId: string;
  }): Promise<void> {
    const { tenantId, projectId, externalUserId } = args;
    if (await this.storage.exists(tenantId, projectId, externalUserId)) {
      const { repoPath, release } = await this.storage.acquireProject(
        tenantId,
        projectId,
        externalUserId,
      );
      await release();
      const unfinished = await fs
        .access(path.join(repoPath, SEEDING_MARKER))
        .then(
          () => true,
          () => false,
        );
      if (!unfinished) {
        // Only a copy Work made and can make again: never a person's folder.
        if (await this.localPath({ tenantId, projectId })) return;
        // A folder that holds no repository (its creation or its removal
        // stopped half way) is no copy: Git there would otherwise have
        // nothing of its own to act on.
        const whole = await fs.access(path.join(repoPath, ".git", "HEAD")).then(
          () => true,
          () => false,
        );
        if (whole && !(await borrowsFromMissing(repoPath))) return;
      }
      await this.storage.deleteCopy(tenantId, projectId, externalUserId);
      // Storage that would not remove it holds it for someone: leave it.
      if (await this.storage.exists(tenantId, projectId, externalUserId))
        return;
    }
    const repoPath = await this.storage.initProject(tenantId, projectId, {
      externalUserId,
    });
    if (!this.remote) return;
    const marker = path.join(repoPath, SEEDING_MARKER);
    await fs.writeFile(marker, "");
    const { release } = await this.storage.acquireProject(
      tenantId,
      projectId,
      externalUserId,
    );
    const repo = new NativeProjectRepo(projectId, repoPath, release, {
      managed: true,
    });
    try {
      await seedFromOrigin({
        remote: this.remote,
        tenantId,
        projectId,
        dev: repo,
      });
      await fs.rm(marker, { force: true });
    } catch (error) {
      await repo.dispose();
      await this.storage
        .deleteCopy(tenantId, projectId, externalUserId)
        .catch(() => {});
      throw error;
    }
    await repo.dispose();
  }

  /** An isolated origin snapshot, removed on disposal even with host-mapped projects. */
  async openEphemeral(args: {
    tenantId: string;
    projectId: string;
  }): Promise<ProjectRepo> {
    if (!this.remote)
      throw new Error("An ephemeral checkout requires durable project storage");
    const directory = await fs.mkdtemp(
      path.join(tmpdir(), "catamorphic-checkout-"),
    );
    const cleanup = async () => {
      // Only this checkout reads the folder: its reader goes with it.
      closeObjectReaders(directory);
      await fs.rm(directory, { recursive: true, force: true });
    };
    try {
      const storage = new FsBackend(directory);
      const repoPath = await storage.initProject(args.tenantId, args.projectId);
      const repo = new NativeProjectRepo(args.projectId, repoPath, cleanup, {
        managed: true,
      });
      await seedFromOrigin({ remote: this.remote, ...args, dev: repo });
      return repo;
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  /**
   * A repository made for the caller that reads one commit of the project's
   * published `main` and holds no files (ADR 0366): bare, in the temp
   * folder, borrowing the origin's objects where they are on this machine,
   * as a session's copy and the project's mirror do, and removed on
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
    const directory = await fs.mkdtemp(path.join(tmpdir(), "work-published-"));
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

  /** A recoverable session checkout; its branch never publishes project policy. */
  async openSession(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    refresh?: boolean;
  }): Promise<ProjectRepo> {
    const userId = `session-${args.sessionId}`;
    const existed = await this.storage.exists(
      args.tenantId,
      args.projectId,
      userId,
    );
    const repo = await this.openCopy(args.tenantId, args.projectId, userId);
    try {
      // Whoever is about to change the copy first finds it whole: a base
      // move that stopped part way is put back on its checkpoint.
      if (args.refresh) await this.settleInterruptedMove(repo);
      if (this.remote && (!existed || args.refresh)) {
        const fetched = await fetchRemote({
          dev: repo,
          remote: this.remote,
          tenantId: args.tenantId,
          projectId: args.projectId,
          remoteBranch: `sessions/${args.sessionId}`,
          borrow: true,
        });
        if (fetched.sha && fetched.sha !== (await repo.resolveRef("HEAD"))) {
          if ((await repo.status()).dirty)
            throw new Error(
              "Session has uncheckpointed work on this machine. Recover it before moving the session.",
            );
          await resetSessionCheckout(repo.repoPath, fetched.sha);
        }
      }
      return repo;
    } catch (error) {
      await repo.dispose();
      throw error;
    }
  }

  /**
   * Checkpoint a session's copy (ADR 0344): one commit on the session's
   * ref whose tree is the copy's working tree and whose second parent is
   * the agent's HEAD, written when files changed or the agent's branch,
   * HEAD or pushed branch moved. The agent's commits must already be in
   * the copy. Returns the session's checkpoint, new or not.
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
    /** Build the sandbox's validated tree while its copy is open. */
    snapshot?: (input: {
      repoPath: string;
      recorded: SessionWork & { checkpoint: string };
      containLinks: boolean;
    }) => Promise<{ tree?: string; work: { head: string; branch: string } }>;
    /** Check the workspace claim just before publishing. */
    held?: () => void | Promise<void>;
  }): Promise<string> {
    const repo = await this.openSession({ ...args, refresh: true });
    try {
      const sha = await this.checkpointCopy({
        ...args,
        repo,
        publish: async (head, previous) => {
          await args.held?.();
          await this.publishSession({
            ...args,
            repo,
            head,
            force: false,
            ...(args.snapshot ? { expected: previous } : {}),
          });
        },
      });
      return sha;
    } finally {
      await repo.dispose();
    }
  }

  /**
   * Put a copy back on its last checkpoint when a base move left it part
   * way: a rebase still in progress, or HEAD off the session's branch (the
   * process stopped mid-move, or the move's undo failed). Everything the
   * copy held was checkpointed before the move began, so nothing is lost;
   * left as it is, the half-moved files would be saved as the chat's work.
   */
  private async settleInterruptedMove(repo: ProjectRepo): Promise<void> {
    if (!(repo instanceof NativeProjectRepo) || !repo.managed) return;
    if (this.moving.has(repo.repoPath))
      throw new Error(
        "This workspace's base is being moved. Try again when that has finished.",
      );
    const gitdir = path.join(repo.repoPath, ".git");
    const head = (
      await fs.readFile(path.join(gitdir, "HEAD"), "utf8").catch(() => "")
    ).trim();
    if (
      head === "ref: refs/heads/main" &&
      !(await rebaseInProgress(repo.repoPath))
    )
      return;
    const checkpoint = (
      await nativeGit(repo.repoPath, [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/main^{commit}",
      ]).catch(() => "")
    ).trim();
    // A copy with no checkpoint yet has nothing a move could have left.
    if (!checkpoint) return;
    await nativeGit(repo.repoPath, ["rebase", "--abort"]).catch(() => "");
    for (const state of ["rebase-merge", "rebase-apply"])
      await fs.rm(path.join(gitdir, state), { recursive: true, force: true });
    await nativeGit(repo.repoPath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await resetSessionCheckout(repo.repoPath, checkpoint);
    await repo.resetWorkingTree();
  }

  private async checkpointCopy(args: {
    repo: ProjectRepo;
    sessionId: string;
    message: string;
    author: { name: string; email: string };
    base: string;
    work?: { head: string; branch: string };
    pushed?: { branch: string; commit: string };
    snapshot?: Parameters<ProjectManager["checkpointSession"]>[0]["snapshot"];
    publish?: (head: string, previous: string) => Promise<void>;
  }): Promise<string> {
    const { repo } = args;
    // Never a tree a base move left part way.
    await this.settleInterruptedMove(repo);
    const recorded = await currentSessionWork({
      repoPath: repo.repoPath,
      sessionId: args.sessionId,
      base: args.base,
    });
    const snapshot = await args.snapshot?.({
      repoPath: repo.repoPath,
      recorded,
      containLinks: repo instanceof NativeProjectRepo && !repo.managed,
    });
    const saved = snapshot?.work ?? args.work;
    const pushed = args.pushed ?? recorded.pushed;
    const work: SessionWork = {
      head: saved?.head ?? recorded.head,
      branch: saved?.branch ?? recorded.branch,
      ...(pushed ? { pushed } : {}),
    };
    const previousTree = (
      await nativeGit(repo.repoPath, [
        "rev-parse",
        `${recorded.checkpoint}^{tree}`,
      ])
    ).trim();
    const dirty = !snapshot && (await repo.status()).dirty;
    const moved =
      work.head !== recorded.head ||
      work.branch !== recorded.branch ||
      work.pushed?.branch !== recorded.pushed?.branch ||
      work.pushed?.commit !== recorded.pushed?.commit;

    if (
      !dirty &&
      !moved &&
      (!snapshot?.tree || snapshot.tree === previousTree)
    ) {
      await args.publish?.(recorded.checkpoint, recorded.checkpoint);
      return recorded.checkpoint;
    }

    const tree =
      snapshot?.tree ??
      (dirty ? await repo.commit(args.message, args.author) : previousTree);
    const sha = await writeCheckpoint({
      repoPath: repo.repoPath,
      tree,
      previous: recorded.checkpoint,
      message: args.message,
      author: args.author,
      work,
    });
    // Until the origin has accepted the checkpoint, leave the working copy
    // at its previous state so another replica can repeat the same save.
    await args.publish?.(sha, recorded.checkpoint);
    if (snapshot) await resetSessionCheckout(repo.repoPath, sha);
    else await repo.moveBranch("main", sha);
    return sha;
  }

  /**
   * Where a session's work stands (ADR 0344): its checkpoint, its agent's
   * branch and HEAD, and the branch it last pushed.
   */
  async sessionWork(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    base: string;
  }): Promise<SessionWork & { checkpoint: string }> {
    const repo = await this.openSession(args);
    try {
      return await currentSessionWork({
        repoPath: repo.repoPath,
        sessionId: args.sessionId,
        base: args.base,
      });
    } finally {
      await repo.dispose();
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
   */
  async lendToMirror(args: {
    tenantId: string;
    projectId: string;
  }): Promise<void> {
    const mirrorPath = this.mirrorPath(args);
    const remote = this.remote;
    // A person's own folder never lends its objects.
    if (!mirrorPath || !remote || (await this.localPath(args))) return;
    if (!(await remote.exists(args.tenantId, args.projectId))) return;
    if (await borrowsFromMissing(mirrorPath, "bare"))
      await fs.rm(mirrorPath, { recursive: true, force: true });
    await prepareMirror(mirrorPath);
    await remote.withOrigin(args.tenantId, args.projectId, async (origin) => {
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
   * Make sure a session's copy holds its base commit: from the project
   * mirror where `pin` names it there, else from the project's own `main`.
   */
  private async bringBase(args: {
    tenantId: string;
    projectId: string;
    repo: ProjectRepo;
    pin?: string;
    commit: string;
    history: BaseHistory;
  }): Promise<void> {
    const { repo } = args;
    const managed = repo instanceof NativeProjectRepo && repo.managed;
    if (args.pin) {
      const mirrorPath = this.mirrorPath(args);
      if (!mirrorPath) throw new Error("This host keeps no project mirror");
      await copyFromMirror({
        mirrorPath,
        pin: args.pin,
        repoPath: repo.repoPath,
        into: "refs/work/base",
        history: args.history,
      });
    } else if (this.remote && managed) {
      // The project's own published commit: `main` as it is, or a commit
      // it stood on (ADR 0371). The origin also holds other chats'
      // checkpoints and members' drafts, and none of those is a base.
      const objects = this.objects;
      await this.remote.withOrigin(
        args.tenantId,
        args.projectId,
        async (origin) => {
          if (
            !(await isPublishedCommit({
              origin,
              commit: args.commit,
              cache: objects,
            }))
          )
            throw new Error(
              `The workspace's base ${args.commit.slice(0, 12)} is not in the project's history on this host`,
            );
          await origin.send({
            repoPath: repo.repoPath,
            commit: args.commit,
            borrow: true,
          });
        },
      );
      return;
    } else if (this.remote) {
      await fetchRemote({
        dev: repo,
        remote: this.remote,
        tenantId: args.tenantId,
        projectId: args.projectId,
        remoteBranch: "main",
      });
    } else {
      const main = await this.open(args.tenantId, args.projectId);
      try {
        if (path.resolve(main.repoPath) !== path.resolve(repo.repoPath))
          await nativeGit(repo.repoPath, [
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            main.repoPath,
            "+HEAD:refs/work/base",
          ]);
      } finally {
        await main.dispose();
      }
    }
    // The base must be in the history just brought, not merely somewhere
    // in the copy: a copy Work manages borrows its origin's objects, where
    // other chats' checkpoints and members' drafts are too (ADR 0356). A
    // person's own folder borrows nothing, and stands where they put it.
    const within = args.pin || managed ? "refs/work/base" : undefined;
    await nativeGit(
      repo.repoPath,
      within
        ? ["merge-base", "--is-ancestor", args.commit, within]
        : ["cat-file", "-e", `${args.commit}^{commit}`],
    ).catch(() => {
      throw new Error(
        `The workspace's base ${args.commit.slice(0, 12)} is not in the project's history on this host`,
      );
    });
  }

  /**
   * Put a session's copy at its base and publish it as the session's ref
   * (ADRs 0178, 0344): a commit pinned in the project mirror (`pin`), or
   * one the project's own origin holds. Whatever the copy held is replaced.
   */
  async setSessionBase(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    /** The mirror ref that keeps the commit; left out for the origin's own. */
    pin?: string;
    commit: string;
    /**
     * How much of the base's past the copy is given with it (ADR 0371):
     * none only for a project that follows a repository on a code host,
     * which the caller knows and this package does not.
     */
    history: BaseHistory;
  }): Promise<void> {
    const repo = await this.openSession({
      tenantId: args.tenantId,
      projectId: args.projectId,
      sessionId: args.sessionId,
      refresh: true,
    });
    try {
      await this.bringBase({ ...args, repo });
      const checkpoint = await writeCheckpoint({
        repoPath: repo.repoPath,
        tree: args.commit,
        previous: args.commit,
        message: "Start the workspace",
        author: SYSTEM_AUTHOR,
        work: { head: args.commit, branch: sessionBranchName(args.sessionId) },
      });
      await this.publishSession({ ...args, repo, head: checkpoint });
      await resetSessionCheckout(repo.repoPath, checkpoint);
      await repo.resetWorkingTree();
    } finally {
      await repo.dispose();
    }
  }

  /**
   * Give a session that has saved work but no base one (ADR 0344): its
   * checkpoint becomes one on top of `commit`, with the same files, so its
   * sandbox comes back standing on the base with that work uncommitted.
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
  }): Promise<void> {
    const repo = await this.openSession({
      tenantId: args.tenantId,
      projectId: args.projectId,
      sessionId: args.sessionId,
      refresh: true,
    });
    try {
      // Never a tree a base move left part way.
      await this.settleInterruptedMove(repo);
      await this.bringBase({ ...args, repo });
      const previous = await repo.resolveRef("HEAD");
      const snapshot = (await repo.status()).dirty
        ? await repo.commit(args.message, args.author)
        : previous;
      const sha = await writeCheckpoint({
        repoPath: repo.repoPath,
        tree: snapshot,
        previous,
        message: args.message,
        author: args.author,
        work: {
          head: args.commit,
          branch: sessionBranchName(args.sessionId),
        },
      });
      await repo.moveBranch("main", sha);
      await this.publishSession({ ...args, repo, head: sha, force: false });
    } finally {
      await repo.dispose();
    }
  }

  /**
   * Move a session's work to a new base pinned in the mirror (ADRs 0178,
   * 0344). The agent's checkout is rebuilt in the copy, standing on its
   * HEAD with its saved files as one more commit, and moved as any checkout
   * is: `reset` discards its commits and changes, `rebase` replays its
   * commits and then its changes, which come back uncommitted. A rebase
   * that conflicts leaves the copy as it was. What results is the
   * session's next checkpoint, on top of the last.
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
  }): Promise<BaseMoveOutcome> {
    const mirrorPath = this.mirrorPath(args);
    if (!mirrorPath) throw new Error("This host keeps no project mirror");
    const repo = await this.openSession({
      tenantId: args.tenantId,
      projectId: args.projectId,
      sessionId: args.sessionId,
      refresh: true,
    });
    const git = (gitArgs: readonly string[]) =>
      nativeGit(repo.repoPath, gitArgs).then((output) => output.trim());
    try {
      // Whatever the copy holds beyond its last checkpoint is work too.
      await this.checkpointCopy({
        repo,
        sessionId: args.sessionId,
        message: "Save the workspace before moving its base",
        author: args.author,
        base: args.from,
      });
      const work = await currentSessionWork({
        repoPath: repo.repoPath,
        sessionId: args.sessionId,
        base: args.from,
      });
      // The agent's uncommitted changes ride along as one commit on its
      // HEAD, so a rebase replays them and reports their conflicts.
      const uncommitted =
        (await git(["rev-parse", `${work.checkpoint}^{tree}`])) !==
        (await git(["rev-parse", `${work.head}^{tree}`]));
      const marker = `Work: uncommitted changes ${work.checkpoint}`;
      const start = uncommitted
        ? await git([
            "-c",
            `user.name=${args.author.name}`,
            "-c",
            `user.email=${args.author.email}`,
            "commit-tree",
            `${work.checkpoint}^{tree}`,
            "-p",
            work.head,
            "-m",
            marker,
          ])
        : work.head;
      const stand = async (commit: string) => {
        await git(["update-ref", "--no-deref", "HEAD", commit]);
        await git(["reset", "--quiet"]);
      };
      this.moving.add(repo.repoPath);
      let outcome: BaseMoveOutcome;
      let moved: { tip: string; head: string } | undefined;
      try {
        await stand(start);
        outcome = await moveCheckoutBase({
          repoPath: repo.repoPath,
          mirrorPath,
          pin: args.pin,
          from: args.from,
          to: args.to,
          update: args.update,
          history: args.history,
        });
        if (outcome.status === "moved") {
          const tip = outcome.head;
          // The changes' commit is gone when the new base already has them.
          const carried =
            uncommitted &&
            args.update === "rebase" &&
            (await git(["log", "-1", "--format=%s", tip])) === marker;
          moved = {
            tip,
            head: carried ? await git(["rev-parse", `${tip}^`]) : tip,
          };
        }
      } catch (error) {
        // The move stopped part way (it ran too long, or could not be
        // undone): the copy goes back to its checkpoint, which holds
        // everything it had, before anyone reads its files as work.
        this.moving.delete(repo.repoPath);
        await this.settleInterruptedMove(repo).catch(() => {});
        throw error;
      } finally {
        this.moving.delete(repo.repoPath);
      }
      // Back on the session's checkpoints.
      await git(["symbolic-ref", "HEAD", "refs/heads/main"]);
      if (!moved) {
        await git(["reset", "--quiet"]);
        return { ...outcome, head: work.head };
      }
      const sha = await writeCheckpoint({
        repoPath: repo.repoPath,
        tree: moved.tip,
        previous: work.checkpoint,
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
      await repo.moveBranch("main", sha);
      await git(["reset", "--quiet"]);
      await this.publishSession({ ...args, repo, head: sha, force: false });
      return { status: "moved", head: moved.head };
    } finally {
      await repo.dispose();
    }
  }

  private async publishSession(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    repo: ProjectRepo;
    head: string;
    /** False for a checkpoint on top of the last; default true. */
    force?: boolean;
    expected?: string;
  }): Promise<void> {
    if (!this.remote) return;
    await push({
      dev: args.repo,
      remote: this.remote,
      tenantId: args.tenantId,
      projectId: args.projectId,
      remoteBranch: `sessions/${args.sessionId}`,
      localSha: args.head,
      force: args.force ?? true,
      ...(args.expected ? { expected: args.expected } : {}),
    });
  }

  /**
   * Put a session's copy back at one of its own commits, discarding what
   * came after (a rollback, ADR 0197), and publish it as the session's
   * branch so its next sandbox is seeded from there.
   */
  async resetSession(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    commit: string;
  }): Promise<void> {
    const repo = await this.openSession({
      tenantId: args.tenantId,
      projectId: args.projectId,
      sessionId: args.sessionId,
      refresh: true,
    });
    try {
      await this.publishSession({ ...args, repo, head: args.commit });
      await resetSessionCheckout(repo.repoPath, args.commit);
      await repo.resetWorkingTree();
    } finally {
      await repo.dispose();
    }
  }

  /**
   * Forget a closed session's workspace: its `sessions/<id>` branch on the
   * origin and its `session-<id>` copy on this machine. Commits already
   * reachable elsewhere stay; missing pieces are no-ops.
   */
  async deleteSession(args: {
    tenantId: string;
    projectId: string;
    sessionId: string;
  }): Promise<void> {
    if (
      this.remote &&
      (await this.remote.exists(args.tenantId, args.projectId))
    )
      await this.remote.withOrigin(args.tenantId, args.projectId, (origin) =>
        origin.deleteRef({ ref: `refs/heads/sessions/${args.sessionId}` }),
      );
    await this.storage.deleteCopy(
      args.tenantId,
      args.projectId,
      `session-${args.sessionId}`,
    );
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

async function seedFromOrigin(opts: {
  remote: RemoteBackend;
  tenantId: string;
  projectId: string;
  dev: ProjectRepo;
}): Promise<void> {
  // The copy borrows its origin's objects where they are on this machine,
  // so a copy of a large history costs its files, not its history.
  const fetched = await fetchRemote({
    dev: opts.dev,
    remote: opts.remote,
    tenantId: opts.tenantId,
    projectId: opts.projectId,
    remoteBranch: "main",
    borrow: true,
  });
  if (!fetched.sha) return;
  await nativeGit(opts.dev.repoPath, [
    "update-ref",
    "refs/heads/main",
    fetched.sha,
  ]);
  await nativeGit(
    opts.dev.repoPath,
    ["reset", "--quiet", "--hard", "refs/heads/main"],
    undefined,
    { timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
}
