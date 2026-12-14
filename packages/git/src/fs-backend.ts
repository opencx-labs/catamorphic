import fs from "node:fs/promises";
import path from "node:path";
import { closeObjectReaders } from "./git-objects.js";
import {
  initManagedRepository,
  markManagedRepository,
  nativeGit,
} from "./native-git.js";
import { ensurePersonalFilesExcluded } from "./personal-files.js";
import type {
  InitProjectOptions,
  ProjectPathResolver,
  StorageBackend,
} from "./types.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string): void {
  if (!UUID_RE.test(value)) {
    throw new Error(`Invalid UUID: ${value}`);
  }
}

/**
 * Filesystem-backed project storage. When a `pathResolver` maps a project to
 * an explicit root directory (a user-visible folder), that folder IS the
 * working copy — shared by all users of this single-machine backend.
 * Otherwise dev working copies live under the internal layout:
 *   <basePath>/<tenantId>/<projectId>/dev/<externalUserId>/
 * When `externalUserId` is omitted, falls back to the legacy layout
 *   <basePath>/<tenantId>/<projectId>/
 * so older tests and single-user usage remain compatible.
 */
export class FsBackend implements StorageBackend {
  // initProject(rootPath) establishes the working copy immediately. The host's
  // durable resolver may publish that mapping after creation/provisioning hooks;
  // requests during that interval must never write into an internal fallback.
  private readonly initializedRoots = new Map<string, string>();
  constructor(
    private readonly basePath: string,
    private readonly pathResolver?: ProjectPathResolver,
  ) {}

  private resolveInternalPath(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): string {
    assertUuid(tenantId);
    assertUuid(projectId);
    const base = path.join(this.basePath, tenantId, projectId);
    const dir = externalUserId
      ? path.join(base, "dev", sanitizeUserId(externalUserId))
      : base;
    if (!path.resolve(dir).startsWith(path.resolve(this.basePath))) {
      throw new Error("Path traversal detected");
    }
    return dir;
  }

  private async resolveProjectPath(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): Promise<string> {
    const rootPath = await this.pathResolver?.(tenantId, projectId);
    if (rootPath) return rootPath;
    const initializedRoot = this.initializedRoots.get(
      `${tenantId}:${projectId}`,
    );
    if (initializedRoot) return initializedRoot;
    return this.resolveInternalPath(tenantId, projectId, externalUserId);
  }

  async acquireProject(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): Promise<{ repoPath: string; release: () => Promise<void> }> {
    const projectPath = await this.resolveProjectPath(
      tenantId,
      projectId,
      externalUserId,
    );
    try {
      await fs.access(projectPath);
    } catch {
      throw new Error(`Project not found: ${projectId}`);
    }
    await ensurePersonalFilesExcluded({ repoPath: projectPath });
    await this.excludeOwnStorage({ tenantId, projectId, projectPath });
    // A copy in Work's own storage runs Git with Work's environment
    // (ADR 0356); one made before copies were marked is marked now.
    if (
      projectPath ===
      this.resolveInternalPath(tenantId, projectId, externalUserId)
    )
      await markManagedRepository(projectPath);
    return {
      repoPath: projectPath,
      release: async () => {},
    };
  }

  async initProject(
    tenantId: string,
    projectId: string,
    opts?: InitProjectOptions,
  ): Promise<string> {
    const projectPath =
      opts?.rootPath ??
      (await this.resolveProjectPath(
        tenantId,
        projectId,
        opts?.externalUserId,
      ));
    if (opts?.rootPath)
      this.initializedRoots.set(`${tenantId}:${projectId}`, projectPath);
    await fs.mkdir(projectPath, { recursive: true });
    const gitDir = path.join(projectPath, ".git");
    const hasRepo = await fs.access(gitDir).then(
      () => true,
      () => false,
    );
    if (!hasRepo) {
      // A folder a person chose keeps Git's own defaults; a copy Work
      // manages is never repacked behind a borrower's back.
      if (
        opts?.rootPath ||
        projectPath !==
          this.resolveInternalPath(tenantId, projectId, opts?.externalUserId)
      )
        await nativeGit(projectPath, [
          "init",
          "--quiet",
          "--initial-branch=main",
        ]);
      else await initManagedRepository({ path: projectPath });
    }
    await ensurePersonalFilesExcluded({ repoPath: projectPath });
    await this.excludeOwnStorage({ tenantId, projectId, projectPath });
    if (
      projectPath ===
      this.resolveInternalPath(tenantId, projectId, opts?.externalUserId)
    )
      await markManagedRepository(projectPath);
    return projectPath;
  }

  /**
   * In the internal layout the project's own copy shares its folder with
   * Work's storage for it: members' and chats' copies under `dev/`, caches
   * under `cache/`. Git must never read those as the project's files (a
   * copy being made is a repository with no commit yet, which stops every
   * `git add`), so the project's copy excludes them.
   */
  private async excludeOwnStorage(input: {
    tenantId: string;
    projectId: string;
    projectPath: string;
  }): Promise<void> {
    if (
      input.projectPath !==
      this.resolveInternalPath(input.tenantId, input.projectId)
    )
      return;
    const excludePath = path.join(input.projectPath, ".git", "info", "exclude");
    const current = await fs.readFile(excludePath, "utf8").catch(() => null);
    // No Git here yet: nothing reads the folder as a repository.
    if (current === null) return;
    const lines = current.split(/\r?\n/);
    const missing = ["/dev/", "/cache/"].filter(
      (rule) => !lines.includes(rule),
    );
    if (missing.length === 0) return;
    await fs.appendFile(
      excludePath,
      `${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`,
    );
  }

  mirrorPath(tenantId: string, projectId: string): string {
    assertUuid(tenantId);
    assertUuid(projectId);
    return path.join(this.basePath, ".mirrors", tenantId, `${projectId}.git`);
  }

  cachePath(tenantId: string, projectId: string, name: string): string {
    assertUuid(tenantId);
    assertUuid(projectId);
    return path.join(
      this.basePath,
      tenantId,
      projectId,
      "cache",
      sanitizeUserId(name),
    );
  }

  async deleteProject(tenantId: string, projectId: string): Promise<void> {
    // Only internal storage is removed. Explicitly-rooted folders belong to
    // the user; the host decides separately whether to trash them.
    const projectRoot = path.join(this.basePath, tenantId, projectId);
    closeObjectReaders(projectRoot);
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(this.mirrorPath(tenantId, projectId), {
      recursive: true,
      force: true,
    });
    this.initializedRoots.delete(`${tenantId}:${projectId}`);
  }

  async deleteCopy(
    tenantId: string,
    projectId: string,
    externalUserId: string,
  ): Promise<void> {
    // A mapped project folder is every user's copy; it belongs to the user.
    if (
      (await this.pathResolver?.(tenantId, projectId)) ||
      this.initializedRoots.has(`${tenantId}:${projectId}`)
    )
      return;
    const copy = this.resolveInternalPath(tenantId, projectId, externalUserId);
    closeObjectReaders(copy);
    await fs.rm(copy, { recursive: true, force: true });
  }

  /**
   * Remove every chat's copy an earlier version of Work kept in the
   * internal layout (`<tenant>/<project>/dev/session-<id>`): nothing reads
   * one since a chat is a ref (ADR 0374). A person's own folder is never
   * looked into. Returns how many were removed.
   */
  async removeSessionCopies(): Promise<number> {
    const list = (folder: string) =>
      fs.readdir(folder).catch((): string[] => []);
    let removed = 0;
    for (const tenant of await list(this.basePath)) {
      if (!UUID_RE.test(tenant)) continue;
      for (const project of await list(path.join(this.basePath, tenant))) {
        if (!UUID_RE.test(project)) continue;
        const dev = path.join(this.basePath, tenant, project, "dev");
        for (const name of await list(dev)) {
          if (!name.startsWith("session-")) continue;
          const copy = path.join(dev, name);
          closeObjectReaders(copy);
          await fs.rm(copy, { recursive: true, force: true });
          removed++;
        }
        // Left empty, the folder goes too; one a member's copy is in stays.
        await fs.rmdir(dev).catch(() => {});
      }
    }
    return removed;
  }

  async exists(
    tenantId: string,
    projectId: string,
    externalUserId?: string,
  ): Promise<boolean> {
    const projectPath = await this.resolveProjectPath(
      tenantId,
      projectId,
      externalUserId,
    );
    try {
      await fs.access(projectPath);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * One directory name per identity. Principals such as the project's own
 * (`catamorphic:project`, ADR 0156) carry characters that are not safe in
 * every filesystem, so they are percent-encoded.
 */
function sanitizeUserId(value: string): string {
  // Ids that differ only by case must not share a folder on a
  // case-insensitive disk: every byte outside `[a-z0-9._-]`, upper-case
  // letters included, becomes `%xx` (lower-case hex), one to one.
  let encoded = "";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    encoded += /[a-z0-9._-]/.test(char)
      ? char
      : `%${byte.toString(16).padStart(2, "0")}`;
  }
  if (!encoded || encoded === "." || encoded === "..")
    throw new Error(`Invalid externalUserId: ${value}`);
  return encoded;
}
