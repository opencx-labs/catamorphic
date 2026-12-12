import fs from "node:fs/promises";
import { PUBLISHED_REF_PREFIX } from "@catamorphic/workflow/project-layout";
import {
  ObjectNotFoundError,
  objectContent,
  objectHeader,
} from "./git-objects.js";
import { boundaryFileBeside, readBoundary } from "./history-boundary.js";
import {
  hasLocalGit,
  nativeGit,
  nativeGitBytes,
  objectsDirectory,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import { nativeLog } from "./native-project-repo.js";
import {
  nothingCompacted,
  type OriginCompactionInput,
  type OriginCompactionReport,
} from "./origin-compaction.js";
import { assertObjectId, isObjectId, isValidRefName } from "./ref-names.js";
import type {
  CommitInfo,
  OriginOptions,
  OriginRepo,
  ProjectPathResolver,
  RemoteBackend,
} from "./types.js";

/** Local publications reuse the checkout's object database; shared projects keep the host's backend. */
export class CheckoutRemoteBackend implements RemoteBackend {
  constructor(
    private readonly roots: ProjectPathResolver,
    private readonly shared: RemoteBackend,
  ) {}

  async initRemote(tenantId: string, projectId: string): Promise<void> {
    if (!(await this.roots(tenantId, projectId)))
      await this.shared.initRemote(tenantId, projectId);
  }
  async deleteRemote(tenantId: string, projectId: string): Promise<void> {
    // An attached checkout and its retained commits belong to its owner.
    if (!(await this.roots(tenantId, projectId)))
      await this.shared.deleteRemote(tenantId, projectId);
  }
  async exists(tenantId: string, projectId: string): Promise<boolean> {
    return (
      Boolean(await this.roots(tenantId, projectId)) ||
      this.shared.exists(tenantId, projectId)
    );
  }
  async withOrigin<T>(
    tenantId: string,
    projectId: string,
    fn: (origin: OriginRepo) => Promise<T>,
    options?: OriginOptions,
  ): Promise<T> {
    const root = await this.roots(tenantId, projectId);
    return root
      ? fn(new CheckoutOrigin(root))
      : this.shared.withOrigin(tenantId, projectId, fn, options);
  }

  /** A person's own folder is on this disk; any other origin is asked. */
  async readyToLend(tenantId: string, projectId: string): Promise<boolean> {
    if (await this.roots(tenantId, projectId)) return true;
    return (await this.shared.readyToLend?.(tenantId, projectId)) ?? true;
  }

  /**
   * A person's own folder is never compacted: its history and objects are
   * theirs (ADR 0376). Every other project's origin is the shared one's.
   */
  async compact(
    input: OriginCompactionInput & { tenantId: string; projectId: string },
  ): Promise<OriginCompactionReport> {
    if (
      this.shared.compact &&
      !(await this.roots(input.tenantId, input.projectId))
    )
      return this.shared.compact(input);
    return nothingCompacted();
  }
}

class CheckoutOrigin implements OriginRepo {
  readonly gitdir: string;
  constructor(private readonly root: string) {
    this.gitdir = root;
  }
  private publicationRef(ref: string): string {
    if (!ref.startsWith("refs/heads/") || !isValidRefName(ref))
      throw new Error(`Unsupported publication ref: ${ref}`);
    return `${PUBLISHED_REF_PREFIX}/${ref.slice("refs/heads/".length)}`;
  }
  async resolveRef(ref: string): Promise<string | null> {
    return nativeGit(this.root, [
      "rev-parse",
      "--verify",
      this.publicationRef(ref),
    ]).then(
      (s) => s.trim(),
      () => null,
    );
  }
  async listRefs(prefix: string): Promise<Array<{ ref: string; sha: string }>> {
    if (!(await hasLocalGit({ path: this.root }))) return [];
    const output = await nativeGit(this.root, [
      "for-each-ref",
      "--format=%(refname)%09%(objectname)",
      `${PUBLISHED_REF_PREFIX}/`,
    ]);
    return output
      .trim()
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        const [name, sha] = line.split("\t");
        const ref = name?.replace(`${PUBLISHED_REF_PREFIX}/`, "refs/heads/");
        return ref?.startsWith(prefix) && sha ? [{ ref, sha }] : [];
      });
  }
  async updateRef(input: {
    ref: string;
    sha: string;
    expected?: string | null;
  }): Promise<void> {
    assertObjectId(input.sha);
    if (input.expected) assertObjectId(input.expected);
    await nativeGit(this.root, [
      "update-ref",
      "--end-of-options",
      this.publicationRef(input.ref),
      input.sha,
      ...(input.expected !== undefined
        ? [input.expected ?? "0000000000000000000000000000000000000000"]
        : []),
    ]);
  }
  async deleteRef(input: { ref: string; expected?: string }): Promise<void> {
    if (input.expected !== undefined) assertObjectId(input.expected);
    await nativeGit(this.root, [
      "update-ref",
      "-d",
      "--end-of-options",
      this.publicationRef(input.ref),
      ...(input.expected !== undefined ? [input.expected] : []),
    ]);
  }
  async hasObject(sha: string): Promise<boolean> {
    // An id only: the reader would resolve a ref name or `rev:path` too.
    if (!isObjectId(sha)) return false;
    return (await objectHeader({ gitdir: this.root, name: sha })) !== null;
  }
  async readObject(
    sha: string,
    options?: { maxBytes?: number },
  ): Promise<{ type: "blob" | "tree" | "commit" | "tag"; data: Uint8Array }> {
    assertObjectId(sha);
    // From the folder's long-lived reader: a caller walking a tree starts
    // no Git for each object it reads.
    const object = await objectContent({
      gitdir: this.root,
      name: sha,
      ...(options?.maxBytes !== undefined
        ? { maxBytes: options.maxBytes }
        : {}),
    });
    if (!object) throw new ObjectNotFoundError(sha);
    return { type: object.type, data: object.data };
  }
  async writeObject(input: {
    type: "blob" | "tree" | "commit" | "tag";
    data: Uint8Array;
  }): Promise<string> {
    // Explicit authoring (for example, a temporary watcher checkout) can
    // introduce new objects. Retain them in the same database as the project.
    return new TextDecoder()
      .decode(
        await nativeGitBytes(
          this.root,
          ["hash-object", "-w", "--stdin", "-t", input.type],
          input.data,
        ),
      )
      .trim();
  }

  async log(ref: string, maxCount?: number): Promise<CommitInfo[]> {
    return nativeLog({
      repoPath: this.root,
      ref: this.publicationRef(ref),
      maxCount: maxCount ?? 50,
      boundary: await this.boundary(),
    });
  }

  /** A folder its person cloned without history ends where they cut it. */
  private async boundary(): Promise<ReadonlySet<string>> {
    return readBoundary(
      boundaryFileBeside(await objectsDirectory(this.root)),
    ).catch(() => new Set<string>());
  }

  async isBoundary(commit: string): Promise<boolean> {
    return (await this.boundary()).has(commit);
  }

  async isAncestor(input: {
    ancestor: string;
    descendant: string;
  }): Promise<boolean> {
    if (!isObjectId(input.ancestor) || !isObjectId(input.descendant))
      return false;
    if (input.ancestor === input.descendant) return true;
    return nativeGit(this.root, [
      "merge-base",
      "--is-ancestor",
      input.ancestor,
      input.descendant,
    ]).then(
      () => true,
      // Not an ancestor, or a commit this repository does not hold.
      () => false,
    );
  }

  /** A person's folder follows nothing: its history is its own record. */
  async recordMain(): Promise<void> {}

  async wasMain(): Promise<boolean> {
    return false;
  }

  async mainHistories(): Promise<string[]> {
    return [];
  }

  /** The checkout is its own origin: another repository's commits are copied in. */
  async receive(input: { repoPath: string; commit: string }): Promise<void> {
    await this.copy({ from: input.repoPath, to: this.root, ...input });
  }

  /**
   * A person's folder never lends its objects: what is asked for is copied.
   * A folder its person cloned without history gives the copy that
   * boundary; nothing ever ends the folder's own history.
   */
  async send(input: { repoPath: string; commit: string }): Promise<void> {
    await this.copy({
      from: this.root,
      to: input.repoPath,
      commit: input.commit,
      boundary: true,
    });
  }

  private async copy(input: {
    from: string;
    to: string;
    commit: string;
    boundary?: boolean;
  }): Promise<void> {
    const [from, to] = await Promise.all([
      fs.realpath(input.from),
      fs.realpath(input.to),
    ]);
    if (from === to) return;
    assertObjectId(input.commit);
    await nativeGit(
      to,
      [
        "-c",
        "protocol.version=2",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        ...(input.boundary ? ["--update-shallow"] : []),
        "--end-of-options",
        from,
        input.commit,
      ],
      undefined,
      { timeoutMs: TRANSFER_TIMEOUT_MS },
    );
  }
}
