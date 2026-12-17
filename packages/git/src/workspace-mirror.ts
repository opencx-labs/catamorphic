import fs from "node:fs/promises";
import path from "node:path";
import {
  addBoundary,
  boundaryFileBeside,
  readBoundary,
  withBoundaryFile,
} from "./history-boundary.js";
import {
  borrowObjects,
  gitErrorText,
  initManagedRepository,
  learnBorrowedBoundary,
  markManagedRepository,
  nativeGit,
  nativeGitStream,
  objectsDirectory,
  TRANSFER_TIMEOUT_MS,
  wasStopped,
} from "./native-git.js";
import { revisionThenPaths } from "./ref-names.js";
import { makeScratch } from "./scratch.js";
import { inTurn } from "./serial-locks.js";
import type { GitCredentials } from "./types.js";

/**
 * A session workspace's base (ADR 0178): the ref a caller asked for on the
 * project's linked remote and the commit it named when fetched.
 */
export interface WorkspaceBase {
  ref: string;
  commit: string;
}

/**
 * How much of a base's past arrives with it. `none`: the commit alone, a
 * snapshot (ADR 0371), for a project whose code host keeps its history and
 * whose copies Work manages. `whole`: the commit with its history, for a
 * project in a person's own folder, which is an ordinary clone and is never
 * given a history that ends short of what the person cloned.
 */
export type BaseHistory = "none" | "whole";

const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/**
 * Validate a ref a caller names: a branch, a tag, a full ref such as
 * `refs/pull/42/head`, or a full commit id. Anything that could be read as
 * an option or a refspec (`-x`, `a:b`, `+a`) is refused.
 */
export function parseWorkspaceRef(value: string): string {
  const ref = value.trim();
  if (COMMIT.test(ref)) return ref;
  if (
    ref.length === 0 ||
    ref.length > 255 ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("@{") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
    /[\s:~^?*[\\\u0000-\u001f\u007f+]/.test(ref)
  ) {
    throw new Error(
      `'${value}' is not a branch, tag, commit, or full ref such as refs/pull/42/head`,
    );
  }
  return ref;
}

/** Whether a ref names a commit id rather than a ref name. */
export function isCommitId(ref: string): boolean {
  return COMMIT.test(ref);
}

/**
 * Replica memory (a), ADR 0193: guards a bare mirror on this process's own
 * disk. The mirror is a cache of commits, and each process has its own.
 */
const mirrorLocks = new Map<string, Promise<unknown>>();

/**
 * One Git operation per mirror at a time, in this process. A caller whose
 * `signal` aborts stops waiting for its turn at once (ADR 0383).
 */
function withMirrorLock<T>(
  mirrorPath: string,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return inTurn({
    locks: mirrorLocks,
    key: mirrorPath,
    work,
    ...(signal ? { signal } : {}),
  });
}

/**
 * Replica memory (a), ADR 0193: one writer of each pin of a mirror at a
 * time, in this process, from the fetch through the origin keeping it to
 * the pin's write (ADR 0384). The mirror is this process's own.
 */
const pinLocks = new Map<string, Promise<unknown>>();

/**
 * One writer of `pin` of the mirror at a time, in this process. Taken
 * before the mirror's lock, never inside it.
 */
function withPinLock<T>(
  mirrorPath: string,
  pin: string,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return inTurn({
    locks: pinLocks,
    key: `${mirrorPath}\0${pin}`,
    work,
    ...(signal ? { signal } : {}),
  });
}

/**
 * Empty the mirror when `gone` says its lender is gone, under the mirror's
 * lock, so no fetch or pin in this process is under way while it goes.
 */
export async function emptyMirrorIf(input: {
  mirrorPath: string;
  gone: () => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<void> {
  const locked = (work: () => Promise<void>) =>
    withMirrorLock(input.mirrorPath, work, input.signal);
  await locked(async () => {
    if (await input.gone())
      await fs.rm(input.mirrorPath, { recursive: true, force: true });
  });
}

/**
 * Make the mirror when it is missing. Callers that then write into it do so
 * under {@link withMirrorLock}.
 */
export function prepareMirror(
  mirrorPath: string,
  signal?: AbortSignal,
): Promise<void> {
  return withMirrorLock(mirrorPath, () => ensureMirror(mirrorPath), signal);
}

/**
 * The file that says a mirror's pins are all ones the project's origin
 * keeps too (ADR 0376): pins made since sessions keep theirs there.
 */
const PINS_KEPT_IN_ORIGIN = "work-pins-kept-in-origin";

/**
 * Where core's session workspaces pin in a mirror: a session's base, a
 * move it was asked for, the base it moved off, and a commit it compared
 * (`refs/work/{base,move,previous,compared}/<session>`).
 */
const SESSION_PINS = [
  "refs/work/base/",
  "refs/work/move/",
  "refs/work/previous/",
  "refs/work/compared/",
];

async function ensureMirror(mirrorPath: string): Promise<void> {
  const exists = await fs.access(path.join(mirrorPath, "HEAD")).then(
    () => true,
    () => false,
  );
  const marker = path.join(mirrorPath, PINS_KEPT_IN_ORIGIN);
  if (exists) {
    // A mirror made before Work marked its repositories is marked now.
    await markManagedRepository(mirrorPath);
    if (await fs.access(marker).then(() => true, missingIsFalse)) return;
    // A mirror from before may pin what its origin never kept: a move that
    // settled, or a history deeper than the origin's. Every session's pin
    // goes, once, and is fetched again, kept, when a session needs it.
    const refs = (
      await nativeGit(mirrorPath, [
        "for-each-ref",
        "--format=%(refname)",
        ...SESSION_PINS,
      ])
    )
      .split("\n")
      .filter(Boolean);
    if (refs.length > 0)
      await nativeGitStream({
        cwd: mirrorPath,
        args: ["update-ref", "--stdin"],
        input: `${refs.map((ref) => `delete ${ref}`).join("\n")}\n`,
      });
  } else {
    // Pinned refs keep what sessions stand on; nothing else is kept, and
    // nothing is ever pruned.
    await initManagedRepository({ path: mirrorPath, bare: true });
  }
  await fs.writeFile(marker, "");
}

/** A file that is not there; any other failure to look is thrown. */
function missingIsFalse(error: unknown): false {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  )
    return false;
  throw error;
}

/**
 * Pin under `pin` (for example `refs/work/base/<session>`) the commit `ref`
 * names on a network remote, in the host's bare mirror of it, once the
 * project's origin keeps it (ADR 0384): the commit arrives in the mirror,
 * `keep` keeps it in the origin, and only then is the pin written, from
 * the value it had when the commit arrived. When anything fails, the pin is
 * as it was. A mirror ref therefore never names what the origin does not
 * keep, with a history that ends where the origin's does: with `history:
 * "none"` only snapshots arrive (ADR 0371), and a commit the mirror already
 * held is a snapshot there too. The fetch is incremental: the mirror keeps
 * what earlier sessions fetched and borrows what the origin holds, so a
 * pull request head costs the files that differ. Credentials are sent as a
 * header for this one command and never written to the mirror's
 * configuration.
 */
export async function pinInMirror(opts: {
  /** The project main when the origin is still filling (ADR 0387). */
  coldMain?: string | undefined;
  mirrorPath: string;
  url: string;
  credentials?: GitCredentials;
  ref: string;
  pin: string;
  history: BaseHistory;
  /**
   * Keep `commit` in the project's origin, under the origin's ref for this
   * pin (ADR 0376). Called before the pin is written.
   */
  keep: (commit: string) => Promise<void>;
  /**
   * The caller's: its waits for the pin and the mirror stop, and the
   * fetch's Git with them, when it aborts (ADR 0383).
   */
  signal?: AbortSignal;
}): Promise<{ commit: string }> {
  const ref = parseWorkspaceRef(opts.ref);
  assertPinRef(opts.pin);
  const { signal } = opts;
  const pinning = <T>(work: () => Promise<T>) =>
    withPinLock(opts.mirrorPath, opts.pin, work, signal);
  const locked = <T>(work: () => Promise<T>) =>
    withMirrorLock(opts.mirrorPath, work, signal);
  return pinning(async () => {
    const arrived = await locked(async () => {
      await ensureMirror(opts.mirrorPath);
      const previous = await refValue(opts.mirrorPath, opts.pin);
      const commit = await arrive({ ...opts, ref });
      return { previous, commit };
    });
    await opts.keep(arrived.commit);
    await locked(() =>
      nativeGit(opts.mirrorPath, [
        "update-ref",
        "--end-of-options",
        opts.pin,
        arrived.commit,
        // Created only where there was none, moved only from where it was.
        arrived.previous ?? "",
      ]),
    );
    return { commit: arrived.commit };
  });
}

/** The commit a ref of the repository names, or null where there is none. */
async function refValue(repoPath: string, ref: string): Promise<string | null> {
  const value = (
    await nativeGit(repoPath, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ]).catch(() => "")
  ).trim();
  return COMMIT.test(value) ? value : null;
}

/**
 * Make the commit `ref` names readable in the mirror, with where its
 * history ends there, and return it. Only the project's confirmed main
 * can be recorded here. The pin waits for the keep. Under the mirror's lock.
 */
async function arrive(opts: {
  /** The project main when the origin is still filling (ADR 0387). */
  coldMain?: string | undefined;
  mirrorPath: string;
  url: string;
  credentials?: GitCredentials;
  ref: string;
  pin: string;
  history: BaseHistory;
  signal?: AbortSignal;
}): Promise<string> {
  const { ref, signal } = opts;
  // A commit id is known only when one of the mirror's own refs holds
  // it. That the object can be read is not enough: the mirror borrows
  // the project's origin (ADR 0356), where other chats' checkpoints and
  // members' drafts are too, and none of those is the repository's.
  const known =
    isCommitId(ref) &&
    (await nativeGit(opts.mirrorPath, [
      "rev-list",
      "--max-count=1",
      ref,
      "--not",
      "--all",
    ]).then(
      (beyond) => beyond.trim() === "",
      () => false,
    ));
  const auth = opts.credentials
    ? { ...opts.credentials, url: opts.url }
    : undefined;
  const refused = async (error: unknown) => {
    await reportMissing({ mirrorPath: opts.mirrorPath, error });
    return new Error(
      `Could not fetch '${ref}' from the project's remote: ${gitErrorText(error)}`,
    );
  };
  // A commit id the mirror can read but none of its refs holds may have
  // come from what it borrows. Fetching it here would ask the remote
  // nothing: Git sends no request for an object it can already read. So
  // the remote is asked from a repository that holds nothing, and only
  // a commit it serves is pinned.
  const readable =
    !known &&
    isCommitId(ref) &&
    (await nativeGit(opts.mirrorPath, [
      "cat-file",
      "-e",
      `${ref}^{commit}`,
    ]).then(
      () => true,
      () => false,
    ));
  if (readable) {
    const probe = await makeScratch("probe");
    try {
      await initManagedRepository({
        path: probe,
        bare: true,
        objectFormat: ref.length === 64 ? "sha256" : "sha1",
      });
      await nativeGit(
        probe,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          // The commit alone where the remote can leave the rest out.
          "--depth=1",
          "--filter=tree:0",
          "--end-of-options",
          opts.url,
          ref,
        ],
        auth,
        { timeoutMs: TRANSFER_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      ).catch(async (error: unknown) => {
        throw signal?.aborted ? signal.reason : await refused(error);
      });
    } finally {
      await fs.rm(probe, { recursive: true, force: true });
    }
  }
  if (known || readable) {
    // A commit read through what the mirror borrows comes without where
    // its history ends: the mirror is told before it keeps a ref to it.
    if (readable)
      await learnBorrowedBoundary({
        repoPath: opts.mirrorPath,
        commits: [ref],
      });
    // A snapshot is a snapshot here too, however the mirror came to hold
    // it: its history ends at it, as the origin's does once it keeps it.
    if (opts.history === "none")
      await addBoundary({
        file: path.join(opts.mirrorPath, "shallow"),
        commits: [ref],
      });
    return ref;
  }
  // What the remote is told the mirror has: the project's main, or
  // nothing in a mirror that lacks it. No pin is read to fetch
  // another, so none can stop a fetch it is not part of.
  const main = await refValue(opts.mirrorPath, "refs/work/origin/main");
  // Ask for the project's recorded base by id. The remote default may
  // have moved since the last follow, even during the first fetch.
  const coldMain = opts.history === "none" ? opts.coldMain : undefined;
  const base =
    coldMain && coldMain !== main && coldMain !== ref && isCommitId(coldMain)
      ? coldMain
      : undefined;
  // Ask for the requested ref first so it remains FETCH_HEAD even when
  // the remote default differs from main. A fetch that ends history at
  // what it fetches rewrites the mirror's record of where its history
  // ends, and so takes its turn with every other writer of it.
  await withBoundaryFile(path.join(opts.mirrorPath, "shallow"), async () => {
    // Only a fetch that can be stopped can leave a lock behind.
    const locks = signal ? await lockSnapshot(opts.mirrorPath) : null;
    let killed = false;
    const fetchRefs = (refs: string[]) =>
      nativeGit(
        opts.mirrorPath,
        [
          // Whether an update would be forced is never asked: no ref is
          // updated, and the walk it takes is one Work never reads.
          "-c",
          "fetch.showForcedUpdates=false",
          ...(main ? [] : ["-c", "fetch.negotiationAlgorithm=noop"]),
          "fetch",
          "--quiet",
          "--no-tags",
          ...(opts.history === "none" ? ["--depth=1"] : []),
          ...(main ? ["--negotiation-tip=refs/work/origin/main"] : []),
          "--end-of-options",
          opts.url,
          ...refs,
        ],
        auth,
        {
          timeoutMs: TRANSFER_TIMEOUT_MS,
          ...(signal
            ? {
                signal,
                onKilled: () => {
                  killed = true;
                },
              }
            : {}),
        },
      );
    try {
      await fetchRefs(base ? [ref, base] : [ref]).catch((error: unknown) => {
        // A remote may refuse an older object by id. The PR itself
        // must still be fetched from that remote, never from a pin.
        if (!base || signal?.aborted) throw error;
        const reason = gitErrorText(error);
        if (
          !reason.includes(base) ||
          !/not our ref|unadvertised object|could(?:n't| not) find remote ref|does not allow request/i.test(
            reason,
          )
        )
          throw error;
        return fetchRefs([ref]);
      });
    } catch (error) {
      // A Git that had to be killed left the lock files it took: this
      // fetch's, still in its turn and under the mirror's lock, where
      // nothing else writes (ADR 0383).
      if (killed) await locks?.removeNew();
      throw error;
    }
  }).catch(async (error: unknown) => {
    throw signal?.aborted ? signal.reason : await refused(error);
  });
  const fetched = await refValue(opts.mirrorPath, "FETCH_HEAD");
  if (!fetched)
    throw new Error(`The project's remote sent no commit for '${ref}'`);
  if (
    coldMain &&
    coldMain !== main &&
    (await readBoundary(path.join(opts.mirrorPath, "shallow"))).has(coldMain)
  )
    await nativeGit(opts.mirrorPath, [
      "update-ref",
      "refs/work/origin/main",
      coldMain,
    ]);
  return fetched;
}

/**
 * The lock files Git has in `mirrorPath` now, its history's and its refs'.
 * `removeNew` removes those that appeared since, and no others, and says
 * which: what a Git that had to be killed left (ADR 0383).
 */
export async function lockSnapshot(
  mirrorPath: string,
): Promise<{ removeNew: () => Promise<string[]> }> {
  const before = await lockFiles(mirrorPath);
  return {
    removeNew: async () => {
      const removed: string[] = [];
      for (const file of await lockFiles(mirrorPath))
        if (!before.has(file)) {
          await fs.rm(file, { force: true });
          removed.push(file);
        }
      return removed;
    },
  };
}

/** The lock files Git has in `mirrorPath` now. */
async function lockFiles(mirrorPath: string): Promise<Set<string>> {
  const found = new Set<string>();
  for (const name of ["shallow.lock", "packed-refs.lock", "HEAD.lock"]) {
    const file = path.join(mirrorPath, name);
    if (
      await fs.access(file).then(
        () => true,
        () => false,
      )
    )
      found.add(file);
  }
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await fs
      .readdir(folder, { withFileTypes: true })
      .catch(() => [])) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.name.endsWith(".lock")) found.add(file);
    }
  };
  await walk(path.join(mirrorPath, "refs"));
  return found;
}

/**
 * Run `work`, which writes into the mirror, with no other Git operation of
 * this process there: lending writes its borrowing and a ref (ADR 0383).
 */
export function inMirror<T>(
  mirrorPath: string,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withMirrorLock(mirrorPath, work, signal);
}

/**
 * Say which of the mirror's refs reach an object that `error` (Git's) says
 * is missing, so a pin that outlived what the origin keeps is named where
 * it fails (ADR 0384). Nothing is repaired: a missing object is a fault.
 */
async function reportMissing(input: {
  mirrorPath: string;
  error: unknown;
}): Promise<void> {
  const text = gitErrorText(input.error);
  const objects = new Set(
    [
      ...text.matchAll(
        /\b(?:read|commit|object) ([0-9a-f]{40}|[0-9a-f]{64})\b/g,
      ),
    ]
      .map((match) => match[1] ?? "")
      .filter(Boolean),
  );
  // Git can repeat the broken ref after the fetch error. Only that line
  // may survive the sanitized tail returned by gitErrorText.
  const named = [
    ...text.matchAll(/bad object (refs\/\S+)/g),
    ...text.matchAll(/(?:^|\s)(refs\/\S+) does not point to a valid object!/g),
  ].map((match) => match[1] ?? "");
  if (objects.size === 0 && named.length === 0) return;
  const holding = new Set(named);
  const refs = await nativeGit(input.mirrorPath, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/",
  ]).then(
    (output) => output.split("\n").filter(Boolean),
    () => [],
  );
  for (const ref of refs) {
    if (holding.has(ref) || objects.size === 0) continue;
    const listed = await nativeGit(input.mirrorPath, [
      "rev-list",
      "--objects",
      "--missing=print",
      "--end-of-options",
      ref,
    ]).catch(() => null);
    if (listed === null) holding.add(ref);
    else if (
      listed
        .split("\n")
        .some((line) => line.startsWith("?") && objects.has(line.slice(1)))
    )
      holding.add(ref);
  }
  console.error(
    `[catamorphic] The project mirror at ${input.mirrorPath} misses ${[...objects].map((sha) => sha.slice(0, 12)).join(", ") || "objects"}, which ${holding.size > 0 ? [...holding].join(", ") : "none of its refs"} reach`,
  );
}

/**
 * Drop a pin of the mirror: only while it names `expected`, when given.
 * Missing is a no-op.
 */
export async function unpinMirrorRef(opts: {
  mirrorPath: string;
  pin: string;
  expected?: string;
  /** Stops the waits for the pin's and the mirror's lock (ADR 0383). */
  signal?: AbortSignal;
}): Promise<void> {
  assertPinRef(opts.pin);
  if (opts.expected !== undefined && !COMMIT.test(opts.expected))
    throw new Error("A pin is dropped from a full commit id");
  const exists = await fs.access(path.join(opts.mirrorPath, "HEAD")).then(
    () => true,
    () => false,
  );
  if (!exists) return;
  await withPinLock(
    opts.mirrorPath,
    opts.pin,
    () =>
      withMirrorLock(
        opts.mirrorPath,
        () =>
          nativeGit(opts.mirrorPath, [
            "update-ref",
            "-d",
            "--end-of-options",
            opts.pin,
            ...(opts.expected ? [opts.expected] : []),
          ]).catch(() => ""),
        opts.signal,
      ),
    opts.signal,
  );
}

/** The mirror's refs under `prefixes`, and the commit each names. */
export async function mirrorPins(opts: {
  mirrorPath: string;
  prefixes: readonly string[];
}): Promise<{ pin: string; commit: string }[]> {
  for (const prefix of opts.prefixes) assertPinRef(prefix.replace(/\/$/, ""));
  return nativeGit(opts.mirrorPath, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    ...opts.prefixes,
  ]).then(
    (output) =>
      output
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          const [pin = "", commit = ""] = line.split(" ");
          return COMMIT.test(commit) ? [{ pin, commit }] : [];
        }),
    () => [],
  );
}

/**
 * Files that differ between two commits of the mirror, at most `limit`, or
 * null when the mirror cannot read one of the two: not known is never
 * answered as "nothing changed".
 */
export async function mirrorChangedFiles(opts: {
  mirrorPath: string;
  from: string;
  to: string;
  limit?: number;
}): Promise<{ files: string[]; total: number } | null> {
  // Commit ids only: never a path, a revision expression, or an option.
  if (!COMMIT.test(opts.from) || !COMMIT.test(opts.to)) return null;
  for (const commit of [opts.from, opts.to])
    if (
      !(await nativeGit(opts.mirrorPath, [
        "cat-file",
        "-e",
        `${commit}^{tree}`,
      ]).then(
        () => true,
        () => false,
      ))
    )
      return null;
  const output = await nativeGit(opts.mirrorPath, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    "--end-of-options",
    opts.from,
    opts.to,
  ]);
  const all = output.split("\0").filter(Boolean);
  return { files: all.slice(0, opts.limit ?? 50), total: all.length };
}

/**
 * Copy a pinned commit from the mirror into a working copy under `into`:
 * with its history, or (`history: "none"`, ADR 0371) the commit alone, as
 * the mirror holds it. Native Git negotiates what the copy already has, so
 * a copy seeded from the project's main receives only the difference. A
 * commit that is already part of the copy's own history (a chat moving
 * onto a commit it made) is never fetched alone: that would end the copy's
 * history there, and it is named as it is.
 */
export async function copyFromMirror(opts: {
  mirrorPath: string;
  pin: string;
  repoPath: string;
  into: string;
  history: BaseHistory;
}): Promise<void> {
  assertPinRef(opts.pin);
  assertPinRef(opts.into);
  await withMirrorLock(opts.mirrorPath, async () => {
    const commit = (
      await nativeGit(opts.mirrorPath, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${opts.pin}^{commit}`,
      ])
    ).trim();
    const own =
      opts.history === "none" &&
      (await nativeGit(opts.repoPath, [
        "rev-list",
        "--max-count=1",
        commit,
        "--not",
        "--all",
      ]).then(
        (beyond) => beyond.trim() === "",
        () => false,
      ));
    if (own) {
      await nativeGit(opts.repoPath, [
        "update-ref",
        "--end-of-options",
        opts.into,
        commit,
      ]);
      return;
    }
    await withBoundaryFile(
      boundaryFileBeside(await objectsDirectory(opts.repoPath)),
      () =>
        nativeGit(
          opts.repoPath,
          [
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            ...(opts.history === "none" ? ["--depth=1"] : []),
            "--end-of-options",
            opts.mirrorPath,
            `+${opts.pin}:${opts.into}`,
          ],
          undefined,
          { timeoutMs: TRANSFER_TIMEOUT_MS },
        ),
    );
  });
}

/**
 * Let the repository at `repoPath` read a commit pinned in the mirror
 * without copying it (ADR 0374): it borrows the mirror's objects, keeps the
 * commit under `into`, and is told where its history ends. With `history:
 * "none"` the commit is a snapshot there (ADR 0371), as a fetch of depth
 * one would leave it. For a bare repository made for one operation, which
 * is gone before the mirror could be emptied. Returns the commit.
 */
export async function borrowFromMirror(opts: {
  mirrorPath: string;
  pin: string;
  repoPath: string;
  into: string;
  history: BaseHistory;
}): Promise<string> {
  assertPinRef(opts.pin);
  assertPinRef(opts.into);
  const commit = (
    await nativeGit(opts.mirrorPath, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${opts.pin}^{commit}`,
    ]).catch(() => "")
  ).trim();
  if (!COMMIT.test(commit))
    throw new Error(`The project mirror holds nothing at ${opts.pin}`);
  await borrowObjects({
    repoPath: opts.repoPath,
    objects: await objectsDirectory(opts.mirrorPath),
    commits: opts.history === "none" ? [] : [commit],
  });
  if (opts.history === "none")
    await addBoundary({
      file: boundaryFileBeside(await objectsDirectory(opts.repoPath)),
      commits: [commit],
    });
  await nativeGit(opts.repoPath, [
    "update-ref",
    "--end-of-options",
    opts.into,
    commit,
  ]);
  return commit;
}

/** How a base move ended (ADR 0178). */
export type BaseMoveOutcome =
  | { status: "moved"; head: string }
  /** The rebase stopped on conflicts and was undone; `head` is unchanged. */
  | { status: "conflict"; head: string; files: string[] };

const MOVE_AUTHOR = [
  "-c",
  "user.name=Work",
  "-c",
  "user.email=system@work.software",
] as const;

/**
 * Move a checkout from base `from` to base `to`, a commit pinned in the
 * mirror. `reset` discards the checkout's own commits and changes; `rebase`
 * replays its commits since `from` onto `to` (keeping uncommitted changes).
 * The two bases are snapshots that need share no history Work holds (ADR
 * 0371): a replay needs the checkout's own commits and the new base, and
 * nothing between the bases. When it conflicts, it puts everything back as it was so the caller
 * can tell the agent instead of losing work. A move that was stopped for
 * running too long, or that could not be undone, is an error and never a
 * conflict: the checkout may then stand part way, and its caller puts it
 * back before anything reads its files as work.
 */
export async function moveCheckoutBase(opts: {
  repoPath: string;
  mirrorPath: string;
  pin: string;
  from: string;
  to: string;
  update: "reset" | "rebase";
  history: BaseHistory;
  /** How long the move's own Git command may run; minutes when left out. */
  timeoutMs?: number;
}): Promise<BaseMoveOutcome> {
  await copyFromMirror({
    mirrorPath: opts.mirrorPath,
    pin: opts.pin,
    repoPath: opts.repoPath,
    into: "refs/work/base",
    history: opts.history,
  });
  for (const id of [opts.from, opts.to])
    if (!COMMIT.test(id))
      throw new Error("A workspace's base is named by a full commit id");
  // The new base is what was just fetched, not any commit the copy can read.
  await nativeGit(opts.repoPath, [
    "merge-base",
    "--is-ancestor",
    opts.to,
    "refs/work/base",
  ]).catch(() => {
    throw new Error(
      `The workspace's new base ${opts.to.slice(0, 12)} is not in what was fetched from the project's remote`,
    );
  });
  const head = async () =>
    (await nativeGit(opts.repoPath, ["rev-parse", "HEAD"])).trim();
  const budget = opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined;
  if (opts.update === "reset") {
    await nativeGit(
      opts.repoPath,
      ["reset", "--quiet", "--hard", ...revisionThenPaths(opts.to)],
      undefined,
      budget,
    );
    await nativeGit(opts.repoPath, ["clean", "-fdq"]);
    return { status: "moved", head: await head() };
  }
  try {
    await nativeGit(
      opts.repoPath,
      [
        ...MOVE_AUTHOR,
        "rebase",
        "--quiet",
        "--autostash",
        "--onto",
        opts.to,
        opts.from,
      ],
      undefined,
      budget,
    );
    return { status: "moved", head: await head() };
  } catch (error) {
    // NUL-separated: Git prints a name as it is, never quoted or escaped.
    const files = (
      await nativeGit(opts.repoPath, [
        "diff",
        "--name-only",
        "-z",
        "--diff-filter=U",
      ]).catch(() => "")
    )
      .split("\0")
      .filter(Boolean);
    const undone = await nativeGit(opts.repoPath, ["rebase", "--abort"]).then(
      () => true,
      () => false,
    );
    // Stopped for taking too long is not a conflict: nothing says the
    // commits clash, and telling the agent so would be false.
    if (wasStopped(error))
      throw new Error(
        "Moving the workspace onto its new base took too long and was stopped",
      );
    if (!undone && (await rebaseInProgress(opts.repoPath)))
      throw new Error(
        `The workspace could not be put back after its move onto a new base failed: ${gitErrorText(error)}`,
      );
    return { status: "conflict", head: await head(), files };
  }
}

/** Whether a rebase stands part way in the checkout at `repoPath`. */
export async function rebaseInProgress(repoPath: string): Promise<boolean> {
  for (const state of ["rebase-merge", "rebase-apply"])
    if (
      await fs.access(path.join(repoPath, ".git", state)).then(
        () => true,
        () => false,
      )
    )
      return true;
  return false;
}

/**
 * A seed pack as it stands on this machine's disk: built once, streamed
 * from its file, and removed by {@link SeedPack.dispose}. Nothing sized by
 * the repository is ever held in this process's memory.
 */
export interface SeedPack {
  /** How many objects the pack holds; an empty one need not travel. */
  objects: number;
  /** The pack's size in bytes. */
  bytes: number;
  /** The commits a receiver must record as shallow. */
  shallow: string[];
  /** The packfile on this machine's disk, until it is disposed. */
  file: string;
  /** Remove the pack from disk. Safe to call again. */
  dispose(): Promise<void>;
}

/**
 * A packfile holding `head` and its history back to `base`, and the
 * commits a receiver must record as shallow. A sandbox seeded from it has
 * the real commits (so `git log`, `diff`, and pushes of new branches work)
 * without the repository's history before the base. With `tree`, the pack
 * also holds that tree whole: a session's working tree as last saved (ADR
 * 0344), which its sandbox puts back on top of `head`. With `holdsBase`
 * the receiver already has the base commit and its tree (it fetched them,
 * ADR 0353), so the pack holds only what the session added: its commits,
 * and the files of the saved tree that differ from the base's. `objects`
 * counts what the pack holds; an empty one need not travel.
 *
 * Git writes the pack to a file in a folder of its own (ADR 0366): it is
 * never collected in this process, so a pack of any size can be built, and
 * its caller reads it back a part at a time and disposes of it.
 */
export async function buildSeedPack(opts: {
  repoPath: string;
  head: string;
  base: string;
  tree?: string;
  holdsBase?: boolean;
}): Promise<SeedPack> {
  for (const id of [opts.head, opts.base, ...(opts.tree ? [opts.tree] : [])])
    if (!COMMIT.test(id)) throw new Error("A seed pack names full object ids");
  const objects = path.resolve(
    opts.repoPath,
    (
      await nativeGit(opts.repoPath, ["rev-parse", "--git-path", "objects"])
    ).trim(),
  );
  if (/[\n"]/.test(objects))
    throw new Error("The repository's path cannot be packed from");
  const folder = await makeScratch("seed");
  const dispose = () => fs.rm(folder, { recursive: true, force: true });
  try {
    // A repository of its own that borrows the copy's objects and ends
    // history at the base, so the walk below stops there without a ref or
    // a shallow file ever being written into the copy itself.
    const directory = path.join(folder, "repository");
    await initManagedRepository({
      path: directory,
      bare: true,
      objectFormat: opts.base.length === 64 ? "sha256" : "sha1",
    });
    await fs.writeFile(
      path.join(directory, "objects", "info", "alternates"),
      `${objects}\n`,
    );
    // The copy's own boundary too: the walk reads the copy's history.
    await fs.writeFile(
      path.join(directory, "shallow"),
      `${[...new Set([opts.base, ...(await readBoundary(boundaryFileBeside(objects)))])].sort().join("\n")}\n`,
    );
    // The base's tree is left out by name as well as its commit: a walk
    // that finds no commit to send (a head still on its base) never
    // reaches the base's tree to leave it out, and would send the saved
    // tree whole.
    const held = opts.holdsBase
      ? [
          `^${opts.base}`,
          `^${(await nativeGit(directory, ["rev-parse", "--verify", `${opts.base}^{tree}`])).trim()}`,
        ]
      : [opts.base];
    const file = path.join(folder, "pack");
    const out = await fs.open(file, "w");
    try {
      await nativeGitStream({
        cwd: directory,
        args: ["pack-objects", "--revs", "--stdout", "--quiet"],
        // The base itself too: a head that left it still needs it as its
        // ref. Left out, with everything it reaches, when the receiver
        // holds it.
        input: `${[...held, opts.head, ...(opts.tree ? [opts.tree] : [])].join("\n")}\n`,
        // Each chunk is on disk before Git is read again.
        onOutput: async (chunk) => {
          await out.writeFile(chunk);
        },
        managed: true,
      });
    } finally {
      await out.close();
    }
    return {
      objects: await packObjectCount(file),
      bytes: (await fs.stat(file)).size,
      shallow: [opts.base],
      file,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** How many objects a packfile says it holds (its header's count). */
async function packObjectCount(file: string): Promise<number> {
  const handle = await fs.open(file, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    return bytesRead < 12 ? 0 : header.readUInt32BE(8);
  } finally {
    await handle.close();
  }
}

/**
 * Shell that installs a seed pack written whole at `packFile` (ADR 0375)
 * into the repository in the current directory, removes the file, and
 * records `shallow` commits. It leaves refs and the working tree to the
 * caller.
 */
export function seedPackInstallScript(opts: {
  packFile: string;
  shallow: readonly string[];
}): string {
  for (const commit of opts.shallow) {
    if (!COMMIT.test(commit)) throw new Error("Invalid shallow commit");
  }
  const gitDir = `"$(git rev-parse --git-dir)"`;
  const pack = shellQuote(opts.packFile);
  return [
    `git index-pack --stdin --fix-thin < ${pack} >/dev/null`,
    `rm -f ${pack}`,
    ...(opts.shallow.length > 0
      ? [
          `touch ${gitDir}/shallow`,
          `printf '%s\\n' ${opts.shallow.join(" ")} >> ${gitDir}/shallow`,
          `sort -u -o ${gitDir}/shallow ${gitDir}/shallow`,
        ]
      : []),
  ].join(" && ");
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function assertPinRef(ref: string): void {
  if (!/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.includes("..")) {
    throw new Error(`Invalid mirror ref '${ref}'`);
  }
}
