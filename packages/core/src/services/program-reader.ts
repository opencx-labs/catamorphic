import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  NativeProjectRepo,
  PROGRAM_READER_ID,
  type ProjectDraft,
  type ProjectManager,
  refIfPresent,
} from "@catamorphic/git";
import { publishedRef } from "@catamorphic/workflow/project-layout";

/**
 * Reads of "the program as shared" (ADR 0055): the project's origin `main`
 * when it has a remote, its working tree otherwise (single-machine hosts,
 * where the folder is the truth). Used wherever core reads committed
 * policy or content on behalf of someone who is not necessarily a
 * collaborator with a working copy — role files, the documents surface —
 * so viewers never get a clone of their own.
 *
 * The reader is no member (a reserved id no user can hold): on a host
 * with an origin it reads the published `main` straight from the origin,
 * never a draft (ADR 0191); on `pathResolver` backends (the desktop) it is
 * the project folder itself.
 */
export const PROGRAM_READER = PROGRAM_READER_ID;

/**
 * Replica memory (a), ADR 0193: revision reads in flight, so a burst of
 * requests for one project shares one read of its origin. An entry lives
 * only while its read does; nothing is remembered after.
 */
const revisionReads = new WeakMap<
  ProjectManager,
  Map<string, Promise<string | null>>
>();

/**
 * The commit "the program as shared" stands at now, without reading it:
 * the origin's `main` when the project has a remote (one ref read: an
 * indexed row on a Postgres object store), the local published ref (else
 * `HEAD`) for a project folder, and null for a working tree with neither.
 * Caches of what the program says are keyed by it (ADR 0193), so every
 * replica sees a deploy as soon as it lands and nothing needs
 * invalidating. Concurrent calls for one project share one read.
 */
export function programRevision(
  projectManager: ProjectManager,
  tenantId: string,
  projectId: string,
): Promise<string | null> {
  let reads = revisionReads.get(projectManager);
  if (!reads) {
    reads = new Map();
    revisionReads.set(projectManager, reads);
  }
  const key = `${tenantId}:${projectId}`;
  const inflight = reads.get(key);
  if (inflight) return inflight;
  const read = readProgramRevision(projectManager, tenantId, projectId);
  reads.set(key, read);
  const forget = () => {
    if (reads.get(key) === read) reads.delete(key);
  };
  read.then(forget, forget);
  return read;
}

/**
 * The commit a project folder's program stands at: its published ref, else
 * (unless only what is published counts) its `HEAD`, else null. Null only
 * for a ref the folder does not have: a ref that could not be read is
 * thrown, never taken for "nothing published", which would read the
 * working tree or the default policy in its place.
 */
async function localRevision(input: {
  repoPath: string;
  publishedOnly?: boolean;
}): Promise<string | null> {
  return (
    (await refIfPresent({ repoPath: input.repoPath, ref: publishedRef() })) ??
    (input.publishedOnly
      ? null
      : refIfPresent({ repoPath: input.repoPath, ref: "HEAD" }))
  );
}

async function readProgramRevision(
  projectManager: ProjectManager,
  tenantId: string,
  projectId: string,
): Promise<string | null> {
  if (await projectManager.localPath({ tenantId, projectId })) {
    const repo = await projectManager.open(tenantId, projectId);
    try {
      return await localRevision({ repoPath: repo.repoPath });
    } finally {
      await repo.dispose();
    }
  }
  const remote = projectManager.remoteBackend;
  if (!remote) return null;
  return remote.withOrigin(tenantId, projectId, (origin) =>
    origin.resolveRef("refs/heads/main"),
  );
}

/**
 * Read the program as shared. `fn` receives the commit it reads at (null
 * for a working tree), which is what callers key their caches by.
 */
export async function withProgram<T>(
  projectManager: ProjectManager,
  tenantId: string,
  projectId: string,
  fn: (repo: ProjectDraft, ref: string | null) => Promise<T>,
  options?: { workingTree?: boolean; publishedOnly?: boolean },
): Promise<T> {
  if (await projectManager.localPath({ tenantId, projectId })) {
    const repo = await projectManager.open(tenantId, projectId);
    try {
      if (options?.workingTree) return await fn(repo, null);
      return await fn(
        repo,
        await localRevision({
          repoPath: repo.repoPath,
          ...(options?.publishedOnly ? { publishedOnly: true } : {}),
        }),
      );
    } finally {
      await repo.dispose();
    }
  }
  const remote = projectManager.remoteBackend;
  // With an origin the reader opens the published view: objects read
  // straight from the origin, never a draft and never a copy on this
  // machine (ADR 0191). Without one, this machine's copy is the truth.
  const repo = remote
    ? await projectManager.openPublished({ tenantId, projectId })
    : await projectManager.open(tenantId, projectId);
  try {
    if (!remote) return await fn(repo, null);
    // The origin's `main` as it is now, on every read, so no replica serves
    // a stale tree (ADR 0193); concurrent reads share one ref read.
    return await fn(
      repo,
      await programRevision(projectManager, tenantId, projectId),
    );
  } finally {
    await repo.dispose();
  }
}

/** File paths of the program under a prefix (`""` = whole tree). */
export async function listProgramFiles(
  repo: ProjectDraft,
  ref: string | null,
  prefix: string,
): Promise<string[]> {
  if (ref) return repo.listFilesAtRef(ref, prefix ? { prefix } : {});
  const all = await repo.listFiles();
  return all.filter((file) => file.startsWith(prefix)).sort();
}

/**
 * File paths + content digests of the program under a prefix: git blob
 * ids at a ref, a size/mtime/ctime marker of the local working file otherwise. Digests let
 * a syncing client skip unchanged files without fetching them.
 */
export async function listProgramBlobs(
  repo: ProjectDraft,
  ref: string | null,
  prefix: string,
): Promise<Array<{ path: string; digest: string }>> {
  if (ref) {
    const blobs = await repo.listBlobsAtRef(ref, prefix ? { prefix } : {});
    return blobs.map((blob) => ({
      path: blob.path,
      digest: `git:${blob.oid}`,
    }));
  }
  const files = await listProgramFiles(repo, ref, prefix);
  const entries: Array<{ path: string; digest: string }> = [];
  for (const file of files) {
    // Only a person's own folder is cheap to describe by its files' stats.
    if (!(repo instanceof NativeProjectRepo) || repo.managed) {
      const bytes = await repo.readFileBytes(file);
      if (bytes)
        entries.push({
          path: file,
          digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        });
      continue;
    }
    const stat = await fs
      .lstat(path.join(repo.repoPath, file))
      .catch(() => null);
    if (stat)
      entries.push({
        path: file,
        digest: `stat:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      });
  }
  return entries;
}

/** Contents of the program's files under a prefix. */
export async function readProgramFiles(
  repo: ProjectDraft,
  ref: string | null,
  prefix: string,
): Promise<Record<string, string>> {
  if (ref) {
    return prefix
      ? repo.readFilesAtRef(ref, { prefix })
      : repo.readAllFilesAtRef(ref);
  }
  const files = await listProgramFiles(repo, ref, prefix);
  const result: Record<string, string> = {};
  for (const file of files) {
    const bytes = await repo.readFileBytes(file);
    if (!bytes || bytes.byteLength > 2 * 1024 * 1024 || bytes.includes(0))
      continue;
    try {
      result[file] = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      /* Binary document. */
    }
  }
  return result;
}

/** One program file's raw bytes (binaries intact), or null when absent. */
export async function readProgramBytes(
  repo: ProjectDraft,
  ref: string | null,
  path: string,
): Promise<Uint8Array | null> {
  return ref ? repo.readBlobAtRef(ref, path) : repo.readFileBytes(path);
}

/** One program file, or null when absent. */
export async function readProgramFile(
  repo: ProjectDraft,
  ref: string | null,
  path: string,
): Promise<string | null> {
  if (ref) {
    const files = await repo.readFilesAtRef(ref, { prefix: path });
    return files[path] ?? null;
  }
  // Only "no file there" is absence. A read that fails is thrown, so a
  // manifest that could not be read is never taken for a project without
  // one, which would run on the default Environment policy.
  return repo.readFile(path).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" ||
        error.code === "ENOTDIR" ||
        error.code === "EISDIR")
    )
      return null;
    throw error;
  });
}
