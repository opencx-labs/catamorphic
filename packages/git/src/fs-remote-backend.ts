import fs from "node:fs/promises";
import path from "node:path";
import { getTracer, withSpan } from "@catamorphic/otel";
import type { GitObjectType } from "./git-object-codec.js";
import {
  closeObjectReaders,
  ObjectNotFoundError,
  objectContent,
  objectHeader,
  writeLooseObject,
} from "./git-objects.js";
import {
  boundaryFileBeside,
  FOLLOWED_REF_PREFIX,
  HISTORY_REF_PREFIX,
  readBoundary,
  removeBoundary,
  withBoundaryFile,
} from "./history-boundary.js";
import {
  borrowObjects,
  forgetBoundary,
  gitErrorText,
  heldParents,
  initManagedRepository,
  markManagedRepository,
  nativeGit,
  nativeGitLines,
  objectsDirectory,
  TRANSFER_TIMEOUT_MS,
} from "./native-git.js";
import { nativeLog } from "./native-project-repo.js";
import {
  compactRepositoryOrigin,
  type OriginCompactionInput,
  type OriginCompactionReport,
} from "./origin-compaction.js";
import { RefMovedError } from "./ref-moved-error.js";
import {
  assertNotOption,
  assertObjectId,
  assertResolvableRef,
  assertValidRefName,
  isObjectId,
} from "./ref-names.js";
import type { CommitInfo, OriginRepo, RemoteBackend } from "./types.js";

const tracer = getTracer("@catamorphic/git");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string): void {
  if (!UUID_RE.test(value)) {
    throw new Error(`Invalid UUID: ${value}`);
  }
}

const NO_COMMIT = "0000000000000000000000000000000000000000";

/**
 * Ref updates in flight per ref, in this process. Git's own lock makes a
 * compare-and-swap atomic across processes; this only keeps one process
 * from contending with itself for that lock.
 */
const refLocks = new Map<string, Promise<unknown>>();

async function withRefLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = refLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  refLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (refLocks.get(key) === run) refLocks.delete(key);
  }
}

/**
 * Saves and compactions of one origin on this machine, in this process
 * (ADR 0376). A save holds it shared from its `receive` until its
 * `withOrigin` ends, which covers the ref it moves after: Git fetches
 * nothing for an object the origin already holds, so an object nothing
 * reached until that ref moves is safe only if no compaction runs in
 * between. A compaction holds it alone, one phase at a time, and waits for
 * the saves under way; a save waits for a phase under way. Reads take
 * nothing. A host on one process (the desktop, a server on PGlite) is the
 * only one that writes its origins on disk.
 */
class OriginLock {
  private shared = 0;
  private active: Promise<void> | null = null;
  private turn: Promise<unknown> = Promise.resolve();
  private drained: Array<() => void> = [];

  async acquireShared(): Promise<() => void> {
    while (this.active) await this.active;
    this.shared++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.shared--;
      if (this.shared === 0) for (const wake of this.drained.splice(0)) wake();
    };
  }

  /** Run `work` alone, after the saves under way. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(async () => {
      // A save that began while this waited goes first; one that comes
      // once this runs waits.
      while (this.shared > 0)
        await new Promise<void>((resolve) => this.drained.push(resolve));
      let done = () => {};
      this.active = new Promise<void>((resolve) => {
        done = resolve;
      });
      try {
        return await work();
      } finally {
        this.active = null;
        done();
      }
    });
    this.turn = run.catch(() => {});
    return run;
  }
}

const originLocks = new Map<string, OriginLock>();

function originLock(gitdir: string): OriginLock {
  const key = path.resolve(gitdir);
  let lock = originLocks.get(key);
  if (!lock) {
    lock = new OriginLock();
    originLocks.set(key, lock);
  }
  return lock;
}

export class FsRemoteBackend implements RemoteBackend {
  constructor(private readonly basePath: string) {}

  private resolveBarePath(tenantId: string, projectId: string): string {
    assertUuid(tenantId);
    assertUuid(projectId);
    const barePath = path.join(this.basePath, tenantId, `${projectId}.git`);
    if (!path.resolve(barePath).startsWith(path.resolve(this.basePath))) {
      throw new Error("Path traversal detected");
    }
    return barePath;
  }

  async initRemote(tenantId: string, projectId: string): Promise<void> {
    const barePath = this.resolveBarePath(tenantId, projectId);
    if (
      await fs.access(path.join(barePath, "HEAD")).then(
        () => true,
        () => false,
      )
    )
      return;
    closeObjectReaders(barePath);
    await initManagedRepository({ path: barePath, bare: true });
  }

  async deleteRemote(tenantId: string, projectId: string): Promise<void> {
    const barePath = this.resolveBarePath(tenantId, projectId);
    closeObjectReaders(barePath);
    await fs.rm(barePath, { recursive: true, force: true });
  }

  async exists(tenantId: string, projectId: string): Promise<boolean> {
    const barePath = this.resolveBarePath(tenantId, projectId);
    try {
      await fs.access(barePath);
      return true;
    } catch {
      return false;
    }
  }

  async withOrigin<T>(
    tenantId: string,
    projectId: string,
    fn: (origin: OriginRepo) => Promise<T>,
  ): Promise<T> {
    const barePath = this.resolveBarePath(tenantId, projectId);
    // An origin made before Work marked its repositories is marked now.
    await markManagedRepository(barePath);
    let held: Promise<() => void> | undefined;
    const origin = new FsOriginRepo(barePath, {
      // A save holds the origin from its receive until this ends.
      writing: async () => {
        held ??= originLock(barePath).acquireShared();
        await held;
      },
    });
    try {
      return await fn(origin);
    } finally {
      if (held) (await held)();
    }
  }

  /**
   * Remove what no root reaches (ADR 0376): Git repacks the origin, its
   * refs and `roots` kept, and drops what nothing reached for longer than
   * the grace period. Readers of this process reopen it after.
   */
  async compact(
    input: OriginCompactionInput & { tenantId: string; projectId: string },
  ): Promise<OriginCompactionReport> {
    const { tenantId, projectId, ...rest } = input;
    const gitdir = this.resolveBarePath(tenantId, projectId);
    return withSpan(
      {
        tracer,
        name: "git.origin.compact",
        attributes: {
          "catamorphic.git.origin": "filesystem",
          "catamorphic.project.id": projectId,
          "catamorphic.tenant.id": tenantId,
        },
      },
      async () => {
        await markManagedRepository(gitdir);
        try {
          return await compactRepositoryOrigin({
            ...rest,
            gitdir,
            // Each phase runs alone, after the saves under way; Git
            // rewrites the boundary file as it prunes.
            phase: (work) =>
              originLock(gitdir).exclusive(() =>
                withBoundaryFile(path.join(gitdir, "shallow"), work),
              ),
          });
        } finally {
          closeObjectReaders(gitdir);
        }
      },
    );
  }
}

/**
 * OriginRepo over a bare repository on this machine's disk, read and
 * written with the Git program. Used directly by `FsRemoteBackend` and
 * reused by network-remote backends (e.g. Cloudflare Artifacts) that
 * maintain a local bare mirror.
 */
export class FsOriginRepo implements OriginRepo {
  constructor(
    readonly gitdir: string,
    private readonly hooks?: {
      /** Called before a save writes into the origin. */
      writing?: () => Promise<void>;
    },
  ) {}

  /**
   * The id a ref names now, or null when there is no such ref. Asked of the
   * repository's long-lived reader, so a lookup starts no Git: every
   * workflow invocation makes several (which draft, which `main`), and a
   * process for each cost a batch four starts an item. The reader resolves
   * the name when it is asked, as `git rev-parse` would, so it sees a ref
   * that moved, was packed, was deleted or was made after it started.
   *
   * Git answers by itself, as before, where the reader cannot say the
   * same: a full id (named back whether or not its object is here), and a
   * lookup the reader failed (it was closed, or its Git stopped). What the
   * reader calls missing is a ref that is not there: Git writes no ref to
   * an object the repository lacks.
   */
  async resolveRef(ref: string): Promise<string | null> {
    assertResolvableRef(ref);
    if (!isObjectId(ref)) {
      const asked = await objectHeader({ gitdir: this.gitdir, name: ref }).then(
        (answer) => ({ oid: answer?.oid ?? null }),
        () => null,
      );
      if (asked) return asked.oid;
    }
    return nativeGit(this.gitdir, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      ref,
    ]).then(
      (output) => output.trim() || null,
      () => null,
    );
  }

  async listRefs(prefix: string): Promise<{ ref: string; sha: string }[]> {
    const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
    assertValidRefName(normalized.slice(0, -1));
    const output = await nativeGit(this.gitdir, [
      "for-each-ref",
      "--format=%(refname)%09%(objectname)",
      "--end-of-options",
      normalized,
    ]);
    return output
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        const [ref, sha] = line.split("\t");
        return ref && sha ? [{ ref, sha }] : [];
      });
  }

  async updateRef(opts: {
    ref: string;
    sha: string;
    expected?: string | null;
  }): Promise<void> {
    // A ref moved onto what the origin holds may be all that reaches it.
    await this.hooks?.writing?.();
    assertValidRefName(opts.ref);
    assertObjectId(opts.sha);
    if (opts.expected) assertObjectId(opts.expected);
    await withRefLock(`${this.gitdir}\0${opts.ref}`, async () => {
      await nativeGit(this.gitdir, [
        "update-ref",
        "--end-of-options",
        opts.ref,
        opts.sha,
        ...(opts.expected !== undefined ? [opts.expected ?? NO_COMMIT] : []),
      ]).catch(async (error: unknown) => {
        // Git refuses a swap whose expected value no longer holds.
        if (opts.expected !== undefined) {
          const actual = await this.resolveRef(opts.ref);
          if (actual !== opts.expected)
            throw new RefMovedError({
              ref: opts.ref,
              expected: opts.expected,
              actual,
            });
        }
        throw new Error(
          `Could not update ${opts.ref} in the project's origin: ${gitErrorText(error)}`,
        );
      });
    });
  }

  async deleteRef(input: { ref: string; expected?: string }): Promise<void> {
    assertValidRefName(input.ref);
    if (input.expected !== undefined) assertObjectId(input.expected);
    await withRefLock(`${this.gitdir}\0${input.ref}`, async () => {
      await nativeGit(this.gitdir, [
        "update-ref",
        "-d",
        "--end-of-options",
        input.ref,
        ...(input.expected !== undefined ? [input.expected] : []),
      ]).catch(async (error: unknown) => {
        if (input.expected !== undefined) {
          const actual = await this.resolveRef(input.ref);
          if (actual !== input.expected)
            throw new RefMovedError({
              ref: input.ref,
              expected: input.expected,
              actual,
            });
        }
        throw new Error(
          `Could not delete ${input.ref} in the project's origin: ${gitErrorText(error)}`,
        );
      });
    });
  }

  async hasObject(sha: string): Promise<boolean> {
    // An id only: the reader would resolve a ref name or `rev:path` too.
    if (!isObjectId(sha)) return false;
    return (await objectHeader({ gitdir: this.gitdir, name: sha })) !== null;
  }

  async readObject(
    sha: string,
    options?: { maxBytes?: number },
  ): Promise<{
    type: GitObjectType;
    data: Uint8Array;
  }> {
    assertObjectId(sha);
    const object = await objectContent({
      gitdir: this.gitdir,
      name: sha,
      ...(options?.maxBytes !== undefined
        ? { maxBytes: options.maxBytes }
        : {}),
    });
    if (!object) throw new ObjectNotFoundError(sha);
    return { type: object.type, data: object.data };
  }

  async writeObject(opts: {
    type: GitObjectType;
    data: Uint8Array;
  }): Promise<string> {
    await this.hooks?.writing?.();
    return writeLooseObject({
      objects: path.join(this.gitdir, "objects"),
      type: opts.type,
      data: opts.data,
    });
  }

  async log(ref: string, maxCount = 50): Promise<CommitInfo[]> {
    assertResolvableRef(ref);
    return nativeLog({
      repoPath: this.gitdir,
      ref,
      maxCount,
      boundary: await this.boundary(),
    });
  }

  /** The repository's own `shallow` file: where Git ends its history. */
  private boundary(): Promise<ReadonlySet<string>> {
    return readBoundary(path.join(this.gitdir, "shallow"));
  }

  async isBoundary(commit: string): Promise<boolean> {
    return (await this.boundary()).has(commit);
  }

  async recordMain(input: {
    commit: string;
    history?: boolean;
  }): Promise<void> {
    assertObjectId(input.commit);
    for (const prefix of [
      FOLLOWED_REF_PREFIX,
      ...(input.history ? [HISTORY_REF_PREFIX] : []),
    ])
      await this.updateRef({
        ref: `${prefix}${input.commit}`,
        sha: input.commit,
      });
  }

  async wasMain(commit: string): Promise<boolean> {
    if (!isObjectId(commit)) return false;
    return (
      (await this.resolveRef(`${FOLLOWED_REF_PREFIX}${commit}`)) === commit
    );
  }

  async isAncestor(input: {
    ancestor: string;
    descendant: string;
  }): Promise<boolean> {
    if (!isObjectId(input.ancestor) || !isObjectId(input.descendant))
      return false;
    if (input.ancestor === input.descendant) return true;
    return nativeGit(this.gitdir, [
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

  /**
   * Read off the repository's files, with no Git started: this is asked
   * on the way to reading a commit by its id, which every workflow
   * invocation does. A ref of this kind is named by the commit it holds,
   * as a file of its own or as a line of `packed-refs`. A repository that
   * keeps its refs any other way (`extensions.refStorage`) is asked
   * through Git.
   */
  async mainHistories(): Promise<string[]> {
    const config = await fs
      .readFile(path.join(this.gitdir, "config"), "utf8")
      .catch(() => "");
    const storage = /^\s*refstorage\s*=\s*(\S+)/im.exec(config)?.[1];
    if (storage && storage.toLowerCase() !== "files")
      return (await this.listRefs(HISTORY_REF_PREFIX)).map(
        (entry) => entry.sha,
      );
    const loose = await fs
      .readdir(path.join(this.gitdir, HISTORY_REF_PREFIX))
      .catch(() => []);
    const packed = (
      await fs
        .readFile(path.join(this.gitdir, "packed-refs"), "utf8")
        .catch(() => "")
    )
      .split("\n")
      .flatMap((line) => {
        const [sha, ref] = line.split(" ");
        return sha && ref?.startsWith(HISTORY_REF_PREFIX) ? [sha] : [];
      });
    return [...new Set([...loose, ...packed])].filter(isObjectId);
  }

  /**
   * Take `commit` and what it reaches from the repository at `repoPath`.
   * Git negotiates against every ref this origin holds, so only what it
   * lacks travels, as one pack. Where that repository's history ends at a
   * boundary, Git ends this one's there too (`--update-shallow`), leaving
   * alone every commit this origin's refs already reach with its parents.
   * A commit this origin first stored as a snapshot, which arrives now with
   * its parents, stops being one ({@link cureBoundaries}).
   */
  async receive(input: { repoPath: string; commit: string }): Promise<void> {
    await this.hooks?.writing?.();
    assertObjectId(input.commit);
    assertNotOption(input.repoPath);
    await withSpan(
      {
        tracer,
        name: "git.origin.receive",
        attributes: { "catamorphic.git.origin": "filesystem" },
      },
      async (span) => {
        const cured = await this.cureBoundaries(input).catch(
          (error: unknown) => {
            throw new Error(
              `Could not copy the history of ${input.commit.slice(0, 12)} into the project's origin: ${gitErrorText(error)}`,
            );
          },
        );
        if (cured > 0) span.setAttribute("catamorphic.git.cured", cured);
        // Git rewrites the boundary file as it fetches: it takes its turn
        // with every other write of the file in this process.
        await withBoundaryFile(path.join(this.gitdir, "shallow"), () =>
          this.fetchFrom({ repoPath: input.repoPath, ids: [input.commit] }),
        );
      },
    );
  }

  /** Fetch `ids` from the repository at `repoPath`, ending history where it does. */
  private async fetchFrom(input: {
    repoPath: string;
    ids: readonly string[];
  }): Promise<void> {
    await nativeGit(
      this.gitdir,
      [
        // Version 2 serves a commit by its id; nothing is repacked
        // behind the copies that borrow from this origin.
        "-c",
        "protocol.version=2",
        "-c",
        "gc.auto=0",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--update-shallow",
        "--end-of-options",
        input.repoPath,
        ...input.ids,
      ],
      undefined,
      { timeoutMs: TRANSFER_TIMEOUT_MS },
    ).catch((error: unknown) => {
      throw new Error(
        `Could not copy ${input.ids.map((id) => id.slice(0, 12)).join(", ")} into the project's origin: ${gitErrorText(error)}`,
      );
    });
  }

  /**
   * Make ordinary the commits this origin recorded as snapshots that the
   * arriving `commit` reaches and the sending repository holds with their
   * parents (ADR 0371): a pull request's head a reviewing chat stored
   * before its author's checkpoint arrived, or a `main` that followed a
   * chat's commit. Each one's parents are fetched first, as their own
   * range (Git does not send what lies behind a commit this origin says
   * it holds), and only then is it taken off the boundary: a stop in
   * between leaves the mark, and the objects already fetched unreferenced
   * and harmless. Asked only when both repositories end a history
   * somewhere; the walk costs the sending copy's own commits. Returns how
   * many were made ordinary.
   */
  private async cureBoundaries(input: {
    repoPath: string;
    commit: string;
  }): Promise<number> {
    const marked = await this.boundary();
    if (marked.size === 0) return 0;
    const ends = await readBoundary(
      boundaryFileBeside(await objectsDirectory(input.repoPath)),
    );
    if (ends.size === 0) return 0;
    const main = await this.resolveRef("refs/heads/main");
    const whole = await this.mainHistories();
    const candidates: string[] = [];
    // `main` itself may be the commit, taken from a chat by the code host;
    // what it reaches is left out of the walk below.
    if (main && marked.has(main)) candidates.push(main);
    const arriving: string[] = [];
    for await (const line of nativeGitLines({
      cwd: input.repoPath,
      args: [
        "rev-list",
        "--ignore-missing",
        input.commit,
        "--not",
        ...(main ? [main] : []),
        ...whole,
      ],
    })) {
      const commit = line.trim();
      if (marked.has(commit)) arriving.push(commit);
    }
    // Oldest first: a deeper one is whole before one that stands on it.
    candidates.push(...arriving.reverse());
    // Asked of each commit's own parents: the sender may list one in its
    // own `shallow` file because it borrowed that line, and hold the
    // parents all the same. Such a line is dropped there first, so Git
    // does not send it back as a boundary.
    const parents = await heldParents({
      repoPath: input.repoPath,
      commits: candidates,
      bases: [...(main && !marked.has(main) ? [main] : []), ...whole],
    });
    if (parents.size === 0) return 0;
    await forgetBoundary({
      repoPath: input.repoPath,
      commits: [...parents.keys()],
    });
    let cured = 0;
    const file = path.join(this.gitdir, "shallow");
    for (const commit of candidates) {
      const of = parents.get(commit);
      if (!of) continue;
      await withBoundaryFile(file, () =>
        this.fetchFrom({ repoPath: input.repoPath, ids: of }),
      );
      if (await removeBoundary({ file, commits: [commit] })) cured++;
    }
    return cured;
  }

  /**
   * Make `commit` and what it reaches readable in the repository at
   * `repoPath`: by lending it this origin's objects (`borrow`, for a copy
   * Work manages on this machine), or by copying what it lacks as a pack.
   */
  async send(input: {
    repoPath: string;
    commit: string;
    borrow?: boolean;
  }): Promise<void> {
    assertObjectId(input.commit);
    assertNotOption(input.repoPath);
    await withSpan(
      {
        tracer,
        name: "git.origin.send",
        attributes: {
          "catamorphic.git.origin": "filesystem",
          "catamorphic.git.borrow": input.borrow ?? false,
        },
      },
      async () => {
        if (input.borrow) {
          await borrowObjects({
            repoPath: input.repoPath,
            objects: path.join(await fs.realpath(this.gitdir), "objects"),
            commits: [input.commit],
            whole: () => this.mainHistories(),
          });
          return;
        }
        await nativeGit(
          input.repoPath,
          [
            "-c",
            "protocol.version=2",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--update-shallow",
            "--end-of-options",
            this.gitdir,
            input.commit,
          ],
          undefined,
          { timeoutMs: TRANSFER_TIMEOUT_MS },
        ).catch((error: unknown) => {
          throw new Error(
            `Could not copy ${input.commit.slice(0, 12)} from the project's origin: ${gitErrorText(error)}`,
          );
        });
      },
    );
  }
}
