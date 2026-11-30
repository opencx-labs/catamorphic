import fs from "node:fs/promises";
import path from "node:path";
import type {
  CloneSource,
  DraftSupport,
  NativeGitAuth,
  OriginRepo,
  RemoteBackend,
} from "@catamorphic/git";
import {
  FsOriginRepo,
  gitErrorText,
  initManagedRepository,
  markManagedRepository,
  nativeGit,
  RefMovedError,
} from "@catamorphic/git";
import {
  ArtifactsApiError,
  type ArtifactsClient,
  tokenSecret,
} from "./artifacts-client.js";

/** How long moving a whole history to or from Artifacts may take. */
const TRANSFER_TIMEOUT_MS = 2 * 60 * 60_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string): void {
  if (!UUID_RE.test(value)) {
    throw new Error(`Invalid UUID: ${value}`);
  }
}

export interface ArtifactsRemoteBackendOpts {
  client: ArtifactsClient;
  /**
   * Local directory for bare mirror repos. `withOrigin` syncs the Artifacts
   * repo into a mirror here, runs the callback against it, then pushes any
   * ref changes back. The mirror is a disposable cache — safe to delete.
   */
  cachePath: string;
  /**
   * Prefix for Artifacts repo names, so multiple catamorphic environments
   * can share a namespace. Repo names look like
   * `<prefix>--<tenantId>--<projectId>`.
   */
  repoPrefix?: string;
}

interface CachedToken {
  secret: string;
  expiresAtMs: number;
}

/**
 * `RemoteBackend` storing each project's canonical bare repository in a
 * Cloudflare Artifacts repo (one Artifacts repo per project).
 *
 * Reads and writes go through real git smart-HTTP transport, so the same
 * repo is directly cloneable by sandboxes, CI, and local git clients via
 * {@link getCloneSource}.
 */
export class ArtifactsRemoteBackend implements RemoteBackend {
  private readonly client: ArtifactsClient;
  private readonly cachePath: string;
  private readonly repoPrefix: string;
  private readonly remoteUrls = new Map<string, string>();
  private readonly tokens = new Map<string, CachedToken>();
  private readonly originOperations = new Map<string, Promise<unknown>>();

  constructor(opts: ArtifactsRemoteBackendOpts) {
    this.client = opts.client;
    this.cachePath = opts.cachePath;
    this.repoPrefix = opts.repoPrefix ?? "cat";
  }

  repoName(tenantId: string, projectId: string): string {
    assertUuid(tenantId);
    assertUuid(projectId);
    return `${this.repoPrefix}--${tenantId}--${projectId}`;
  }

  async initRemote(tenantId: string, projectId: string): Promise<void> {
    const name = this.repoName(tenantId, projectId);
    try {
      const created = await this.client.createRepo({
        name,
        defaultBranch: "main",
      });
      this.remoteUrls.set(name, created.remote);
      this.cacheToken(name, "write", created.token);
    } catch (err) {
      // 409 = repo already exists; init is idempotent.
      if (!(err instanceof ArtifactsApiError && err.status === 409)) {
        throw err;
      }
    }
  }

  async deleteRemote(tenantId: string, projectId: string): Promise<void> {
    const name = this.repoName(tenantId, projectId);
    await this.client.deleteRepo(name);
    this.remoteUrls.delete(name);
    this.tokens.delete(this.tokenKey(name, "read"));
    this.tokens.delete(this.tokenKey(name, "write"));
    await fs.rm(this.mirrorPath(tenantId, projectId), {
      recursive: true,
      force: true,
    });
  }

  async exists(tenantId: string, projectId: string): Promise<boolean> {
    const name = this.repoName(tenantId, projectId);
    if (this.remoteUrls.has(name)) return true;
    const repo = await this.client.getRepo(name);
    if (repo) this.remoteUrls.set(name, repo.remote);
    return repo !== null;
  }

  async getCloneSource(
    tenantId: string,
    projectId: string,
    opts?: { scope?: "read" | "write" },
  ): Promise<CloneSource> {
    const name = this.repoName(tenantId, projectId);
    const url = await this.remoteUrl(name);
    const scope = opts?.scope ?? "read";
    const secret = await this.token(name, scope);
    return { url, username: "x", password: secret, branch: "main" };
  }

  async withOrigin<T>(
    tenantId: string,
    projectId: string,
    fn: (origin: OriginRepo) => Promise<T>,
  ): Promise<T> {
    const name = this.repoName(tenantId, projectId);
    // A shared mirror must not mix one callback's ref changes with another's.
    const previous = this.originOperations.get(name) ?? Promise.resolve();
    const operation = previous
      .catch(() => {})
      .then(async () => {
        const url = await this.remoteUrl(name);
        const gitdir = this.mirrorPath(tenantId, projectId);
        await this.ensureMirror(gitdir);
        const remoteRefs = await this.syncMirrorFromRemote({
          gitdir,
          url,
          name,
        });
        const origin = new MirrorOrigin(gitdir);
        const result = await fn(origin);
        await this.pushChangedRefs({
          gitdir,
          url,
          name,
          remoteRefs,
          conditional: origin.conditional,
        });
        return result;
      });
    this.originOperations.set(name, operation);
    try {
      return await operation;
    } finally {
      if (this.originOperations.get(name) === operation)
        this.originOperations.delete(name);
    }
  }

  private mirrorPath(tenantId: string, projectId: string): string {
    assertUuid(tenantId);
    assertUuid(projectId);
    const mirror = path.join(this.cachePath, tenantId, `${projectId}.git`);
    if (!path.resolve(mirror).startsWith(path.resolve(this.cachePath))) {
      throw new Error("Path traversal detected");
    }
    return mirror;
  }

  private async ensureMirror(gitdir: string): Promise<void> {
    try {
      await fs.access(path.join(gitdir, "HEAD"));
      // A mirror made before Work marked its repositories is marked now.
      await markManagedRepository(gitdir);
    } catch {
      await initManagedRepository({ path: gitdir, bare: true });
    }
  }

  private async branches(gitdir: string): Promise<Map<string, string>> {
    const output = await nativeGit(gitdir, [
      "for-each-ref",
      "--format=%(refname)%09%(objectname)",
      "refs/heads/",
    ]);
    const refs = new Map<string, string>();
    for (const line of output.split("\n")) {
      const [ref, sha] = line.split("\t");
      if (ref && sha) refs.set(ref, sha);
    }
    return refs;
  }

  /**
   * Make the mirror's `refs/heads/*` the remote's: every branch fetched,
   * as packs, and every branch the remote no longer has removed (otherwise
   * a later read would push it back as locally created, undoing its
   * retirement). Returns the remote's ref snapshot so `pushChangedRefs`
   * can diff after the callback.
   */
  private async syncMirrorFromRemote(opts: {
    gitdir: string;
    url: string;
    name: string;
  }): Promise<Map<string, string>> {
    await nativeGit(
      opts.gitdir,
      [
        "-c",
        "gc.auto=0",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--prune",
        "--end-of-options",
        opts.url,
        "+refs/heads/*:refs/heads/*",
      ],
      await this.auth(opts.name, "read", opts.url),
      { timeoutMs: TRANSFER_TIMEOUT_MS },
    ).catch((error: unknown) => {
      throw new Error(
        `Could not fetch the project's origin from Artifacts: ${gitErrorText(error)}`,
      );
    });
    return this.branches(opts.gitdir);
  }

  /** Push every `refs/heads/*` ref the callback created, moved, or deleted. */
  private async pushChangedRefs(opts: {
    gitdir: string;
    url: string;
    name: string;
    remoteRefs: Map<string, string>;
    /** Refs the callback moved with a compare-and-swap. */
    conditional: ReadonlySet<string>;
  }): Promise<void> {
    const current = await this.branches(opts.gitdir);
    const changed = [...current].filter(
      ([ref, sha]) => opts.remoteRefs.get(ref) !== sha,
    );
    const deleted = [...opts.remoteRefs.keys()].filter(
      (ref) => !current.has(ref),
    );
    if (changed.length === 0 && deleted.length === 0) return;

    const auth = await this.auth(opts.name, "write", opts.url);
    const push = (args: readonly string[]) =>
      nativeGit(opts.gitdir, ["push", "--quiet", ...args], auth, {
        timeoutMs: TRANSFER_TIMEOUT_MS,
      });
    for (const ref of deleted) {
      await push(["--end-of-options", opts.url, `:${ref}`]).catch(
        (error: unknown) => {
          throw new Error(
            `Artifacts refused to delete ${ref}: ${gitErrorText(error)}`,
          );
        },
      );
    }
    for (const [ref] of changed) {
      // A compare-and-swap in the mirror only holds across replicas when
      // the push names what it replaces: the remote refuses it when
      // another replica moved the ref meanwhile. Unconditional updates
      // (a session branch whose base moved) keep forcing.
      const conditional = opts.conditional.has(ref);
      const expected = opts.remoteRefs.get(ref) ?? null;
      await push([
        conditional ? `--force-with-lease=${ref}:${expected ?? ""}` : "--force",
        "--end-of-options",
        opts.url,
        `${ref}:${ref}`,
      ]).catch((error: unknown) => {
        const reason = gitErrorText(error);
        if (conditional && /stale info|rejected|already exists/i.test(reason))
          throw new RefMovedError({ ref, expected, actual: null });
        throw new Error(`Artifacts refused the update of ${ref}: ${reason}`);
      });
    }
  }

  /**
   * Members' drafts (ADR 0191) are not kept in Artifacts: a sandbox's clone
   * token reads every ref of the repository, so drafts would not stay
   * private, and ref deletes cannot be made conditional across replicas.
   */
  async draftSupport(): Promise<DraftSupport> {
    return {
      supported: false,
      reason:
        "Cloudflare Artifacts repositories are readable by every sandbox given a clone token, so drafts could not stay private. Keep project origins in an object store (Postgres or S3) or bare repositories to let members draft on the server.",
    };
  }

  private async remoteUrl(name: string): Promise<string> {
    const cached = this.remoteUrls.get(name);
    if (cached) return cached;
    const repo = await this.client.getRepo(name);
    if (!repo) {
      throw new Error(`Artifacts repo '${name}' does not exist`);
    }
    this.remoteUrls.set(name, repo.remote);
    return repo.remote;
  }

  private async auth(
    name: string,
    scope: "read" | "write",
    url: string,
  ): Promise<NativeGitAuth> {
    return { url, username: "x", password: await this.token(name, scope) };
  }

  private tokenKey(name: string, scope: "read" | "write"): string {
    return `${name}:${scope}`;
  }

  private cacheToken(
    name: string,
    scope: "read" | "write",
    plaintext: string,
  ): string {
    const secret = tokenSecret(plaintext);
    const expiresMatch = plaintext.match(/\?expires=(\d+)/);
    const expiresAtMs = expiresMatch
      ? Number(expiresMatch[1]) * 1000
      : Date.now() + 3600_000;
    this.tokens.set(this.tokenKey(name, scope), { secret, expiresAtMs });
    return secret;
  }

  private async token(name: string, scope: "read" | "write"): Promise<string> {
    const cached = this.tokens.get(this.tokenKey(name, scope));
    if (cached && cached.expiresAtMs - Date.now() > 60_000) {
      return cached.secret;
    }
    const token = await this.client.createToken({ repo: name, scope });
    return this.cacheToken(name, scope, token.plaintext);
  }
}

/** The mirror's origin, remembering which refs moved by compare-and-swap. */
class MirrorOrigin extends FsOriginRepo {
  readonly conditional = new Set<string>();

  override async updateRef(opts: {
    ref: string;
    sha: string;
    expected?: string | null;
  }): Promise<void> {
    await super.updateRef(opts);
    if (opts.expected !== undefined) this.conditional.add(opts.ref);
  }
}
