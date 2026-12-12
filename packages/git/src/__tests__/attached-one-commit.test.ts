import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles } from "../bare-commit.js";
import { followRemoteBranch, remoteServesCommit } from "../follow.js";
import { FsBackend } from "../fs-backend.js";
import { FsRemoteBackend } from "../fs-remote-backend.js";
import { fetchRemote, push } from "../git-sync.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { initManagedRepository, nativeGit } from "../native-git.js";
import { NativeProjectRepo } from "../native-project-repo.js";
import { pushOwnBranch } from "../network.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import type { ObjectStore } from "../object-store.js";
import { OriginDraftRepo } from "../origin-draft.js";
import {
  GitObjectCache,
  isPublishedCommit,
  OriginObjects,
} from "../origin-objects.js";
import {
  CommitNotPublishedError,
  PROGRAM_READER_ID,
  ProjectManager,
} from "../project-manager.js";
import type { RemoteBackend } from "../types.js";
import { type BaseHistory, pinInMirror } from "../workspace-mirror.js";
import { inSession, saveSession, sessionFile } from "./session-saves.js";

/** Every origin a test opened: closed, their refills stopped, before its folder goes (ADR 0383). */
const opened: ObjectRemoteBackend[] = [];
function newOrigin(
  opts: ConstructorParameters<typeof ObjectRemoteBackend>[0],
): ObjectRemoteBackend {
  const origin = new ObjectRemoteBackend(opts);
  opened.push(origin);
  return origin;
}
async function closeOrigins(): Promise<void> {
  await Promise.all(opened.splice(0).map((origin) => origin.close()));
}

const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";
const person = [
  "-c",
  "user.name=Person",
  "-c",
  "user.email=person@example.test",
];
const AUTHOR = { name: "Member", email: "member@example.test" };
const SESSION = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
/** A project of the same tenant whose origin has no `main`. */
const EMPTY_PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987655";
const OTHER_SESSION = "0a1b2c3d-4e5f-6789-abcd-ef0123456790";

/** Files in the repository: more than a save stores singly, so it is a pack. */
const FILES = 600;

const git = async (cwd: string, args: readonly string[]) =>
  (await nativeGit(cwd, args)).trim();

/** A store that counts what is written to it. */
function countingStore(): {
  store: ObjectStore;
  puts: () => string[];
  gets: () => string[];
  /** Refuse deleting the keys `refuse` accepts, until it is cleared. */
  refuseDeletes: (refuse: ((key: string) => boolean) | null) => void;
  /** Refuse writing the keys `refuse` accepts, until it is cleared. */
  refusePuts: (refuse: ((key: string) => boolean) | null) => void;
} {
  const inner = new InMemoryObjectStore();
  const written: string[] = [];
  const read: string[] = [];
  let refused: ((key: string) => boolean) | null = null;
  let unwritable: ((key: string) => boolean) | null = null;
  return {
    store: {
      get: (key) => {
        read.push(key);
        return inner.get(key);
      },
      has: (key) => inner.has(key),
      put: (key, data, opts) => {
        if (unwritable?.(key))
          return Promise.reject(new Error(`The store refused writing ${key}`));
        written.push(key);
        return inner.put(key, data, opts);
      },
      list: (prefix) => inner.list(prefix),
      entries: (prefix) => inner.entries(prefix),
      delete: (key, opts) => {
        if (refused?.(key))
          return Promise.reject(new Error(`The store refused deleting ${key}`));
        return inner.delete(key, opts);
      },
      deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
    },
    puts: () => [...written],
    gets: () => [...read],
    refuseDeletes: (refuse) => {
      refused = refuse;
    },
    refusePuts: (refuse) => {
      unwritable = refuse;
    },
  };
}

/**
 * A repository as a company has it on its code host: a `main` with a
 * history of several commits, which moves when someone commits to it.
 */
async function makeCodeHost(directory: string) {
  const work = path.join(directory, "host-work");
  const url = path.join(directory, "host.git");
  await fs.mkdir(work, { recursive: true });
  await git(work, ["init", "--quiet", "--initial-branch=main"]);
  for (let index = 0; index < FILES; index++) {
    const file = path.join(work, `src/group-${index % 20}/file-${index}.ts`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `export const value${index} = ${index};\n`);
  }
  await fs.mkdir(path.join(work, ".work"), { recursive: true });
  await fs.writeFile(path.join(work, ".work/project.json"), "{}\n");
  await git(work, ["add", "-A"]);
  await git(work, [...person, "commit", "--quiet", "-m", "Start"]);
  for (let round = 0; round < 4; round++) {
    await fs.writeFile(path.join(work, "CHANGES.md"), `round ${round}\n`);
    await git(work, ["add", "-A"]);
    await git(work, [...person, "commit", "--quiet", "-m", `Round ${round}`]);
  }
  await git(directory, ["clone", "--quiet", "--bare", work, url]);
  // A code host serves a commit of the repository asked for by its id.
  await git(url, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  const commit = async (file: string, content: string) => {
    // On top of the branch as the code host has it now.
    await git(work, ["fetch", "--quiet", url, "refs/heads/main"]);
    await git(work, ["reset", "--quiet", "--hard", "FETCH_HEAD"]);
    await fs.mkdir(path.dirname(path.join(work, file)), { recursive: true });
    await fs.writeFile(path.join(work, file), content);
    await git(work, ["add", "-A"]);
    await git(work, [...person, "commit", "--quiet", "-m", `Change ${file}`]);
    await git(work, ["push", "--quiet", url, "HEAD:refs/heads/main"]);
    return git(work, ["rev-parse", "HEAD"]);
  };
  /** A pull request's branch: one commit on top of main, main unmoved. */
  const branch = async (name: string, file: string) => {
    await git(work, ["fetch", "--quiet", url, "refs/heads/main"]);
    await git(work, ["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
    await fs.writeFile(path.join(work, file), `${name}\n`);
    await git(work, ["add", "-A"]);
    await git(work, [...person, "commit", "--quiet", "-m", `Add ${file}`]);
    await git(work, ["push", "--quiet", url, `HEAD:refs/heads/${name}`]);
    const sha = await git(work, ["rev-parse", "HEAD"]);
    await git(work, ["checkout", "--quiet", "main"]);
    return sha;
  };
  /** Objects the code host's repository holds. */
  const objects = async () => {
    const counted = await git(url, ["count-objects", "-v"]);
    const field = (key: string) =>
      Number(new RegExp(`^${key}: (\\d+)$`, "m").exec(counted)?.[1] ?? 0);
    return field("count") + field("in-pack");
  };
  return {
    url,
    work,
    commit,
    branch,
    objects,
    main: () => git(url, ["rev-parse", "refs/heads/main"]),
    commits: () => git(url, ["rev-list", "--count", "refs/heads/main"]),
  };
}

type Kind = "filesystem" | "object-store";

interface Fixture {
  temp: string;
  host: Awaited<ReturnType<typeof makeCodeHost>>;
  backend: RemoteBackend;
  manager: ProjectManager;
  /** Another replica of the same origin, with nothing on its own disk. */
  replica(): { backend: RemoteBackend; manager: ProjectManager };
  puts(): string[];
  gets(): string[];
  refuseDeletes(refuse: ((key: string) => boolean) | null): void;
  refusePuts(refuse: ((key: string) => boolean) | null): void;
}

async function makeFixture(kind: Kind): Promise<Fixture> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-attach-"));
  const host = await makeCodeHost(temp);
  const counted = countingStore();
  let replicas = 0;
  const make = (name: string) => {
    const backend: RemoteBackend =
      kind === "filesystem"
        ? new FsRemoteBackend(path.join(temp, "origin"))
        : newOrigin({
            store: counted.store,
            cachePath: path.join(temp, name, "cache"),
          });
    return {
      backend,
      manager: new ProjectManager(
        new FsBackend(path.join(temp, name, "copies")),
        backend,
      ),
    };
  };
  const first = make("replica-0");
  return {
    temp,
    host,
    ...first,
    replica: () => make(`replica-${++replicas}`),
    puts: counted.puts,
    gets: counted.gets,
    refuseDeletes: counted.refuseDeletes,
    refusePuts: counted.refusePuts,
  };
}

const follow = (fixture: Fixture, backend = fixture.backend) =>
  followRemoteBranch({
    remote: backend,
    tenantId: TENANT,
    projectId: PROJECT,
    url: fixture.host.url,
    branch: "main",
  });

const attach = async (fixture: Fixture) => {
  const repo = await fixture.manager.create(TENANT, PROJECT, {
    cloneFrom: { url: fixture.host.url, branch: "main" },
  });
  await repo.dispose();
};

const origin = <T>(
  backend: RemoteBackend,
  fn: Parameters<RemoteBackend["withOrigin"]>[2] extends (
    origin: infer O,
  ) => unknown
    ? (origin: O) => Promise<T>
    : never,
) => backend.withOrigin(TENANT, PROJECT, fn);

/**
 * A chat's copy, as Work keeps one: it borrows the origin, stands on the
 * snapshot `main` is at, and its history ends where the origin's does.
 */
async function chatCopy(input: {
  fixture: Fixture;
  name: string;
  backend?: RemoteBackend;
  branch?: string;
}) {
  const copy = path.join(input.fixture.temp, input.name);
  await initManagedRepository({ path: copy });
  const repo = new NativeProjectRepo(PROJECT, copy, async () => {}, {
    managed: true,
  });
  await fetchRemote({
    dev: repo,
    remote: input.backend ?? input.fixture.backend,
    tenantId: TENANT,
    projectId: PROJECT,
    ...(input.branch ? { remoteBranch: input.branch } : {}),
    borrow: true,
  });
  return { copy, repo };
}

/**
 * A chat that starts on a pull request's head, as a reviewing chat does:
 * the head alone, fetched from the code host, with one commit of its own
 * on it saved to the origin. The head is stored there as a snapshot.
 */
async function reviewOn(input: { fixture: Fixture; head: string }) {
  const copy = path.join(input.fixture.temp, "review");
  await initManagedRepository({ path: copy });
  await git(copy, [
    "fetch",
    "--quiet",
    "--depth=1",
    input.fixture.host.url,
    input.head,
  ]);
  await git(copy, ["reset", "--quiet", "--hard", input.head]);
  const repo = new NativeProjectRepo(PROJECT, copy, async () => {}, {
    managed: true,
  });
  await repo.writeFile("review.md", "Looks right.\n");
  const review = await repo.commit("Review", AUTHOR);
  await push({
    dev: repo,
    remote: input.fixture.backend,
    tenantId: TENANT,
    projectId: PROJECT,
    remoteBranch: "sessions/review",
    localSha: review,
  });
  return review;
}

/** A copy restored from the origin holds `head` with the history named. */
async function expectRestored(input: {
  fixture: Fixture;
  backend: RemoteBackend;
  name: string;
  branch: string;
  history: readonly string[];
  borrow: boolean;
}) {
  const copy = path.join(input.fixture.temp, input.name);
  await initManagedRepository({ path: copy });
  const repo = new NativeProjectRepo(PROJECT, copy, async () => {}, {
    managed: true,
  });
  const { sha } = await fetchRemote({
    dev: repo,
    remote: input.backend,
    tenantId: TENANT,
    projectId: PROJECT,
    remoteBranch: input.branch,
    borrow: input.borrow,
  });
  if (!sha) throw new Error(`${input.branch} is not in the origin`);
  expect((await git(copy, ["rev-list", sha])).split("\n")).toEqual(
    input.history,
  );
}

/** Where a repository records that its history ends. */
async function boundaryOf(repoPath: string): Promise<string[]> {
  const file = path.resolve(
    repoPath,
    await git(repoPath, ["rev-parse", "--git-path", "shallow"]),
  );
  return (await fs.readFile(file, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean);
}

/**
 * An author's chat with two commits on the snapshot `main` is at, the
 * second pushed to the code host as a pull request before the chat saves.
 */
async function authorWithPullRequest(fixture: Fixture) {
  const base = await fixture.host.main();
  const author = await chatCopy({ fixture, name: "author" });
  await git(author.copy, ["reset", "--quiet", "--hard", base]);
  await author.repo.writeFile("one.txt", "one\n");
  const one = await author.repo.commit("One", AUTHOR);
  await author.repo.writeFile("two.txt", "two\n");
  const two = await author.repo.commit("Two", AUTHOR);
  await git(author.copy, [
    "push",
    "--quiet",
    fixture.host.url,
    `${two}:refs/heads/pull`,
  ]);
  return { ...author, base, one, two };
}

describe.each<Kind>(["filesystem", "object-store"])(
  "a project attached to a repository takes one commit of it (%s origin)",
  (kind) => {
    let fixture: Fixture;

    beforeEach(async () => {
      fixture = await makeFixture(kind);
    });

    afterEach(async () => {
      await closeOrigins();
      await fs.rm(fixture.temp, { recursive: true, force: true });
    });

    it("attaches the tip of the branch with no history, and no working tree", async () => {
      await attach(fixture);
      const tip = await fixture.host.main();
      expect(Number(await fixture.host.commits())).toBeGreaterThan(1);
      const log = await origin(fixture.backend, (repo) =>
        repo.log("refs/heads/main"),
      );
      // One commit, and it says its history was not copied.
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ sha: tip, historyEnds: true });
      expect(
        await origin(fixture.backend, async (repo) => ({
          boundary: await repo.isBoundary(tip),
          wasMain: await repo.wasMain(tip),
        })),
      ).toEqual({ boundary: true, wasMain: true });
      // The project's own copy holds no file of the repository.
      const own = await fixture.manager.open(TENANT, PROJECT);
      expect(
        (await fs.readdir(own.repoPath)).filter((name) => name !== ".git"),
      ).toEqual([]);
      await own.dispose();
      // The program is read from the origin.
      const program = await fixture.manager.openDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: PROGRAM_READER_ID,
      });
      expect(await program.readFile(".work/project.json")).toBe("{}\n");
      expect(await program.log()).toMatchObject([
        { sha: tip, historyEnds: true },
      ]);
    }, 120_000);

    it("follows the branch through two moves, storing what changed and keeping what main left", async () => {
      await attach(fixture);
      const first = await fixture.host.main();
      const before = fixture.puts().length;
      // Nothing moved: nothing is fetched and nothing is written.
      expect(await follow(fixture)).toEqual({
        status: "unchanged",
        main: first,
      });
      expect(fixture.puts().length).toBe(before);

      const second = await fixture.host.commit("src/added.ts", "export {};\n");
      expect(await follow(fixture)).toEqual({
        status: "moved",
        main: second,
        previous: first,
      });
      if (kind === "object-store") {
        // The second snapshot is what differs from the first: a commit, the
        // trees on the way to one file, and the file. Not six hundred files.
        const stored = fixture
          .puts()
          .slice(before)
          .filter((key) => key.includes("/objects/"));
        expect(stored.length).toBeGreaterThan(0);
        expect(stored.length).toBeLessThan(10);
        expect(
          fixture
            .puts()
            .slice(before)
            .some((key) => key.includes("/pack-parts/")),
        ).toBe(false);
      }
      await fixture.host.commit("src/between.ts", "export {};\n");
      const third = await fixture.host.commit("src/later.ts", "export {};\n");
      expect(await follow(fixture)).toMatchObject({
        status: "moved",
        main: third,
      });

      // `main` is the last snapshot, and a log of it ends there.
      const log = await origin(fixture.backend, (repo) =>
        repo.log("refs/heads/main"),
      );
      expect(log).toMatchObject([{ sha: third, historyEnds: true }]);
      // A deployment pinned at an earlier followed commit still reads.
      const program = await fixture.manager.openPublished({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      for (const pinned of [first, second, third])
        expect(
          await program.readFilesAtRef(pinned, { prefix: ".work/" }),
        ).toEqual({ ".work/project.json": "{}\n" });
      expect(
        await program.listFilesAtRef(second, { prefix: "src/add" }),
      ).toEqual(["src/added.ts"]);
      expect(
        await program.listFilesAtRef(first, { prefix: "src/add" }),
      ).toEqual([]);
      for (const pinned of [first, second, third])
        expect(
          await origin(fixture.backend, (repo) =>
            isPublishedCommit({ origin: repo, commit: pinned }),
          ),
        ).toBe(true);
    }, 120_000);

    it("says a commit was published when main stood on it, and a draft, an unknown id or an origin with no main never were", async () => {
      await attach(fixture);
      const first = await fixture.host.main();
      const between = await fixture.host.commit("src/between.ts", "{}\n");
      const second = await fixture.host.commit("src/later.ts", "{}\n");
      expect(await follow(fixture)).toMatchObject({ main: second });
      // A member's draft on the tip of main: in the same origin, never main.
      const drafted = await origin(fixture.backend, async (repo) => {
        const objects = new OriginObjects(repo, new GitObjectCache());
        const sha = await objects.writeCommit({
          tree: (await objects.commit(second)).tree,
          parents: [second],
          author: AUTHOR,
          message: "Draft",
        });
        await repo.updateRef({
          ref: "refs/work/drafts/ada",
          sha,
          expected: null,
        });
        return sha;
      });
      const unknown = "e".repeat(40);
      const published = (commit: string) =>
        origin(fixture.backend, (repo) =>
          isPublishedCommit({ origin: repo, commit }),
        );
      // The tip of main, and a tip main was published at before.
      expect(await published(second)).toBe(true);
      expect(await published(first)).toBe(true);
      // A commit of the code host main moved past between two follows was
      // never main here, and its history was not copied.
      expect(await published(between)).toBe(false);
      expect(await published(drafted)).toBe(false);
      expect(await published(unknown)).toBe(false);
      // A project whose origin has no main published nothing.
      expect(
        await fixture.backend.withOrigin(TENANT, EMPTY_PROJECT, (repo) =>
          isPublishedCommit({ origin: repo, commit: second }),
        ),
      ).toBe(false);

      // A published commit is served, from this replica and a cold one;
      // the rest are refused, whatever a caller names.
      const scope = { tenantId: TENANT, projectId: PROJECT };
      for (const manager of [fixture.manager, fixture.replica().manager]) {
        for (const commit of [second, first]) {
          const repo = await manager.openPublishedCommit({ ...scope, commit });
          try {
            expect(
              await git(repo.repoPath, [
                "show",
                `${commit}:.work/project.json`,
              ]),
            ).toBe("{}");
          } finally {
            await repo.dispose();
          }
        }
        for (const commit of [between, drafted, unknown])
          await expect(
            manager.openPublishedCommit({ ...scope, commit }),
          ).rejects.toBeInstanceOf(CommitNotPublishedError);
      }
    }, 120_000);

    it("lets a copy that borrows the origin read to where history ends, on every replica", async () => {
      await attach(fixture);
      const first = await fixture.host.main();
      const second = await fixture.host.commit("docs/guide.md", "# Guide\n");
      await follow(fixture);

      // A second replica, with nothing on its own disk.
      const other = fixture.replica();
      const program = await other.manager.openPublished({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      expect(await program.readFile("docs/guide.md")).toBe("# Guide\n");
      const copy = path.join(fixture.temp, "copy");
      await initManagedRepository({ path: copy });
      const repo = new NativeProjectRepo(PROJECT, copy, async () => {}, {
        managed: true,
      });
      await fetchRemote({
        dev: repo,
        remote: other.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        borrow: true,
      });
      // Git in the copy ends the history at the snapshot instead of failing
      // on a parent that was never copied.
      expect(await git(copy, ["rev-list", "refs/work/published/main"])).toBe(
        second,
      );
      expect(
        await git(copy, ["cat-file", "-t", `${second}:docs/guide.md`]),
      ).toBe("blob");
      expect(
        await git(copy, ["merge-base", "--is-ancestor", first, second]).then(
          () => "ancestor",
          () => "not known",
        ),
      ).toBe("not known");
      // The origin's own readers say the same as Git, though the origin
      // holds both commits: a snapshot has no parents to walk.
      expect(
        await origin(other.backend, (repo) =>
          new OriginObjects(repo, new GitObjectCache()).isReachable({
            sha: first,
            tips: [second],
          }),
        ),
      ).toBe(false);
      // The copy learned the boundary of what it reads, and no more.
      expect(
        (await fs.readFile(path.join(copy, ".git", "shallow"), "utf8")).trim(),
      ).toBe(second);

      // The origin moves again; the copy that already borrows it is told.
      const third = await fixture.host.commit("docs/more.md", "more\n");
      await follow(fixture, other.backend);
      await fetchRemote({
        dev: repo,
        remote: other.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        borrow: true,
      });
      expect(await git(copy, ["rev-list", "refs/work/published/main"])).toBe(
        third,
      );
    }, 120_000);

    it("never cuts the history of a commit it already holds with its parents", async () => {
      await attach(fixture);
      const base = await fixture.host.main();
      // A chat's copy: two commits of its own on the snapshot.
      const copy = path.join(fixture.temp, "chat");
      await initManagedRepository({ path: copy });
      const chat = new NativeProjectRepo(PROJECT, copy, async () => {}, {
        managed: true,
      });
      await fetchRemote({
        dev: chat,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        borrow: true,
      });
      await git(copy, ["reset", "--quiet", "--hard", base]);
      await chat.writeFile("one.txt", "one\n");
      const one = await chat.commit("One", AUTHOR);
      await chat.writeFile("two.txt", "two\n");
      const two = await chat.commit("Two", AUTHOR);
      await push({
        dev: chat,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        remoteBranch: "sessions/first",
        localSha: two,
      });
      // The code host takes the chat's first commit as its main (a branch
      // pushed and merged by fast-forward), and the project follows it.
      await git(copy, [
        "push",
        "--quiet",
        "--force",
        fixture.host.url,
        `${one}:refs/heads/main`,
      ]);
      expect(await follow(fixture)).toMatchObject({
        status: "moved",
        main: one,
      });
      // It is `main` now, and it kept its parent: the first chat's history
      // still reaches its base.
      expect(
        await origin(fixture.backend, async (repo) => ({
          boundary: await repo.isBoundary(one),
          wasMain: await repo.wasMain(one),
        })),
      ).toEqual({ boundary: false, wasMain: true });
      const log = await origin(fixture.backend, (repo) =>
        repo.log("refs/heads/sessions/first"),
      );
      expect(log.map((entry) => entry.sha).sort()).toEqual(
        [base, one, two].sort(),
      );
      // And when main leaves it, what it reaches stays published.
      const next = await fixture.host.commit("after.txt", "after\n");
      expect(await follow(fixture)).toMatchObject({
        status: "moved",
        main: next,
      });
      for (const commit of [one, base])
        expect(
          await origin(fixture.backend, (repo) =>
            isPublishedCommit({ origin: repo, commit }),
          ),
        ).toBe(true);
      // The chat's second commit never was.
      expect(
        await origin(fixture.backend, (repo) =>
          isPublishedCommit({ origin: repo, commit: two }),
        ),
      ).toBe(false);
    }, 120_000);

    it("makes a pull request's head ordinary when its author's checkpoint brings its parents after a review stored it as a snapshot", async () => {
      await attach(fixture);
      const base = await fixture.host.main();
      // The author's chat: two commits on main, pushed to the code host as
      // a pull request before its checkpoint reaches the origin.
      const author = await chatCopy({ fixture, name: "author" });
      await git(author.copy, ["reset", "--quiet", "--hard", base]);
      await author.repo.writeFile("one.txt", "one\n");
      const one = await author.repo.commit("One", AUTHOR);
      await author.repo.writeFile("two.txt", "two\n");
      const two = await author.repo.commit("Two", AUTHOR);
      await git(author.copy, [
        "push",
        "--quiet",
        fixture.host.url,
        `${two}:refs/heads/pull`,
      ]);
      // A reviewing chat starts on the head first: it is a snapshot here.
      const review = await reviewOn({ fixture, head: two });
      expect(
        await origin(fixture.backend, (repo) => repo.isBoundary(two)),
      ).toBe(true);
      // A second replica reads the review while the head is still cut.
      const cold = fixture.replica();
      await expectRestored({
        fixture,
        backend: cold.backend,
        name: "review-on-cold",
        branch: "sessions/review",
        history: [review, two],
        borrow: true,
      });

      await push({
        dev: author.repo,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        remoteBranch: "sessions/author",
        localSha: two,
      });
      // The head arrived with its parents: it is an ordinary commit now.
      expect(
        await origin(fixture.backend, (repo) => repo.isBoundary(two)),
      ).toBe(false);
      const log = await origin(fixture.backend, (repo) =>
        repo.log("refs/heads/sessions/author"),
      );
      expect(log.map((entry) => entry.sha).sort()).toEqual(
        [base, one, two].sort(),
      );
      expect(log.find((entry) => entry.sha === two)?.historyEnds).toBe(
        undefined,
      );
      // The author's chat restored anywhere replays its own two commits on
      // its base, and the review stands on the whole head too.
      for (const [index, backend] of [fixture.backend, cold.backend].entries())
        for (const borrow of [true, false]) {
          // The review first: a replica that gathered it while the head
          // was cut tells no copy that its history ends there now.
          await expectRestored({
            fixture,
            backend,
            name: `review-${index}-${borrow}`,
            branch: "sessions/review",
            history: [review, two, one, base],
            borrow,
          });
          await expectRestored({
            fixture,
            backend,
            name: `author-${index}-${borrow}`,
            branch: "sessions/author",
            history: [two, one, base],
            borrow,
          });
        }
    }, 180_000);

    it("makes a main that followed a chat's commit ordinary when the chat's checkpoint brings its parents", async () => {
      await attach(fixture);
      const base = await fixture.host.main();
      const chat = await chatCopy({ fixture, name: "chat" });
      await git(chat.copy, ["reset", "--quiet", "--hard", base]);
      await chat.repo.writeFile("one.txt", "one\n");
      const one = await chat.repo.commit("One", AUTHOR);
      await chat.repo.writeFile("two.txt", "two\n");
      const two = await chat.repo.commit("Two", AUTHOR);
      // Merged by fast-forward on the code host, and followed, before the
      // chat's checkpoint reaches the origin: a snapshot.
      await git(chat.copy, [
        "push",
        "--quiet",
        fixture.host.url,
        `${two}:refs/heads/main`,
      ]);
      expect(await follow(fixture)).toMatchObject({
        status: "moved",
        main: two,
      });
      expect(
        await origin(fixture.backend, (repo) => repo.isBoundary(two)),
      ).toBe(true);

      await push({
        dev: chat.repo,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        remoteBranch: "sessions/chat",
        localSha: two,
      });
      expect(
        await origin(fixture.backend, (repo) => repo.isBoundary(two)),
      ).toBe(false);
      const log = await origin(fixture.backend, (repo) =>
        repo.log("refs/heads/main"),
      );
      expect(
        log.map((entry) => [entry.sha, entry.historyEnds ?? false]),
      ).toEqual(
        expect.arrayContaining([
          [two, false],
          [one, false],
          [base, true],
        ]),
      );
      await expectRestored({
        fixture,
        backend: fixture.replica().backend,
        name: "main-on-cold",
        branch: "sessions/chat",
        history: [two, one, base],
        borrow: false,
      });
    }, 180_000);

    it("makes ordinary a commit the sending copy was told is a snapshot, when it holds the commit's parents", async () => {
      await attach(fixture);
      const base = await fixture.host.main();
      const chat = await chatCopy({ fixture, name: "chat" });
      await git(chat.copy, ["reset", "--quiet", "--hard", base]);
      await chat.repo.writeFile("one.txt", "one\n");
      const one = await chat.repo.commit("One", AUTHOR);
      await chat.repo.writeFile("two.txt", "two\n");
      const two = await chat.repo.commit("Two", AUTHOR);
      await git(chat.copy, [
        "push",
        "--quiet",
        fixture.host.url,
        `${two}:refs/heads/main`,
      ]);
      expect(await follow(fixture)).toMatchObject({ main: two });
      // The chat's base moves onto main as it is now, before the chat
      // saves: borrowing it, the copy is told main is a snapshot.
      await fetchRemote({
        dev: chat.repo,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        borrow: true,
      });
      expect(await boundaryOf(chat.copy)).toContain(two);

      await push({
        dev: chat.repo,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        remoteBranch: "sessions/chat",
        localSha: two,
      });
      expect(
        await origin(fixture.backend, (repo) => repo.isBoundary(two)),
      ).toBe(false);
      // The copy holds the parents itself: its history goes on past it.
      expect(await boundaryOf(chat.copy)).not.toContain(two);
      expect(await git(chat.copy, ["rev-list", two])).toBe(
        [two, one, base].join("\n"),
      );
      await expectRestored({
        fixture,
        backend: fixture.replica().backend,
        name: "chat-on-cold",
        branch: "sessions/chat",
        history: [two, one, base],
        borrow: false,
      });
    }, 180_000);

    it("keeps the mark when the cure stops after the parents are stored, and a later arrival completes it", async () => {
      await attach(fixture);
      const base = await fixture.host.main();
      const author = await chatCopy({ fixture, name: "author" });
      await git(author.copy, ["reset", "--quiet", "--hard", base]);
      await author.repo.writeFile("one.txt", "one\n");
      const one = await author.repo.commit("One", AUTHOR);
      await author.repo.writeFile("two.txt", "two\n");
      const two = await author.repo.commit("Two", AUTHOR);
      await git(author.copy, [
        "push",
        "--quiet",
        fixture.host.url,
        `${two}:refs/heads/pull`,
      ]);
      const review = await reviewOn({ fixture, head: two });
      // The mark cannot be taken off: the store refuses, or another
      // process holds the boundary file's lock.
      const lock =
        kind === "filesystem"
          ? path.join(
              await origin(fixture.backend, async (repo) => repo.gitdir),
              "shallow.lock",
            )
          : null;
      if (lock) await fs.writeFile(lock, "");
      else fixture.refuseDeletes((key) => key.includes("/shallow/"));
      const save = () =>
        push({
          dev: author.repo,
          remote: fixture.backend,
          tenantId: TENANT,
          projectId: PROJECT,
          remoteBranch: "sessions/author",
          localSha: two,
        });
      await expect(save()).rejects.toThrow();
      // The parents are stored, unreached; the head is still a snapshot,
      // and nothing moved.
      expect(
        await origin(fixture.backend, async (repo) => ({
          parent: await repo.hasObject(one),
          boundary: await repo.isBoundary(two),
          author: await repo.resolveRef("refs/heads/sessions/author"),
        })),
      ).toEqual({ parent: true, boundary: true, author: null });
      await expectRestored({
        fixture,
        backend: fixture.backend,
        name: "review-meanwhile",
        branch: "sessions/review",
        history: [review, two],
        borrow: true,
      });

      // The next save completes it.
      if (lock) await fs.rm(lock);
      else fixture.refuseDeletes(null);
      await save();
      expect(
        await origin(fixture.backend, (repo) => repo.isBoundary(two)),
      ).toBe(false);
      await expectRestored({
        fixture,
        backend: fixture.replica().backend,
        name: "author-after",
        branch: "sessions/author",
        history: [two, one, base],
        borrow: false,
      });
    }, 180_000);

    it("leaves a main the code host does not have where it is, until the code host has it", async () => {
      await attach(fixture);
      const base = await fixture.host.main();
      // Something writes the project's main directly (a host calling the
      // origin itself): a commit the code host never saw.
      const written = await origin(fixture.backend, async (repo) => {
        const objects = new OriginObjects(repo, new GitObjectCache());
        const tree = await objects.writeTree(
          (await objects.commit(base)).tree,
          new Map([
            [
              "direct.txt",
              {
                oid: await objects.write({
                  type: "blob",
                  data: new TextEncoder().encode("direct\n"),
                }),
              },
            ],
          ]),
        );
        const sha = await objects.writeCommit({
          tree,
          parents: [base],
          author: AUTHOR,
          message: "Written here",
        });
        await repo.updateRef({ ref: "refs/heads/main", sha, expected: base });
        return sha;
      });
      const remote = await fixture.host.commit("merged.txt", "merged\n");
      expect(await follow(fixture)).toEqual({
        status: "diverged",
        main: written,
        remote,
      });
      expect(
        await origin(fixture.backend, (repo) =>
          repo.resolveRef("refs/heads/main"),
        ),
      ).toBe(written);

      // The code host was asked for that commit and said it has none such.

      // A code host that could not be asked has said nothing: that is an

      // error, never "diverged".

      expect(
        await remoteServesCommit({ url: fixture.host.url, commit: written }),
      ).toBe(false);

      expect(
        await remoteServesCommit({ url: fixture.host.url, commit: base }),
      ).toBe(true);

      await expect(
        remoteServesCommit({
          url: path.join(fixture.temp, "gone.git"),

          commit: written,
        }),
      ).rejects.toThrow(/Could not ask the repository/);

      // The commit reaches the code host (as a branch someone pushed for a
      // pull request): nothing of it can be lost now, and main follows.
      const copy = path.join(fixture.temp, "share");
      await initManagedRepository({ path: copy, bare: true });
      await origin(fixture.backend, (repo) =>
        repo.send({ repoPath: copy, commit: written, borrow: true }),
      );
      await git(copy, [
        "push",
        "--quiet",
        fixture.host.url,
        `${written}:refs/heads/work/direct`,
      ]);
      expect(await follow(fixture)).toMatchObject({
        status: "moved",
        main: remote,
        previous: written,
      });
    }, 120_000);

    it("reads an origin written with its whole history, before and after it first moves", async () => {
      // As attach stored it before: every commit of the branch.
      const clone = path.join(fixture.temp, "clone");
      await git(fixture.temp, ["clone", "--quiet", fixture.host.url, clone]);
      const old = await git(clone, ["rev-parse", "HEAD"]);
      const older = await git(clone, ["rev-parse", "HEAD~2"]);
      await fixture.backend.initRemote(TENANT, PROJECT);
      await push({
        dev: new NativeProjectRepo(PROJECT, clone, async () => {}),
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        localSha: old,
      });
      const logged = await origin(fixture.backend, (repo) =>
        repo.log("refs/heads/main", 100),
      );
      expect(logged).toHaveLength(Number(await fixture.host.commits()));
      expect(logged.some((entry) => entry.historyEnds)).toBe(false);

      // It follows from there: the new tip is a snapshot.
      const tip = await fixture.host.commit("new.txt", "new\n");
      expect(await follow(fixture)).toEqual({
        status: "moved",
        main: tip,
        previous: old,
      });
      expect(
        await origin(fixture.backend, (repo) => repo.log("refs/heads/main")),
      ).toMatchObject([{ sha: tip, historyEnds: true }]);
      // The tip it left is recorded with its history, and found without
      // starting Git, also once Git has packed the repository's refs.
      expect(
        await origin(fixture.backend, (repo) => repo.mainHistories()),
      ).toEqual([old]);
      if (kind === "filesystem") {
        await git(path.join(fixture.temp, "origin", TENANT, `${PROJECT}.git`), [
          "pack-refs",
          "--all",
        ]);
        expect(
          await origin(fixture.backend, (repo) => repo.mainHistories()),
        ).toEqual([old]);
      }
      // What it held is still the project's: the tip it left, and a commit
      // that only its history reaches.
      const program = await fixture.manager.openPublished({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      for (const pinned of [old, older])
        expect(
          await program.readFilesAtRef(pinned, { prefix: ".work/" }),
        ).toEqual({ ".work/project.json": "{}\n" });
      expect(
        (await program.log({ ref: old, maxCount: 100 })).map(
          (entry) => entry.sha,
        ),
      ).toContain(older);
    }, 120_000);

    it("merges a member's draft with a main that followed to a later snapshot", async () => {
      await attach(fixture);
      const draft = await fixture.manager.openDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: "member-1",
      });
      await draft.writeFile("notes/mine.md", "mine\n");
      await fixture.host.commit("src/theirs.ts", "export {};\n");
      await follow(fixture);
      const again = await fixture.manager.openDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: "member-1",
      });
      // Only the member's own change is the draft's, though the two commits
      // share no history Work holds.
      const status = await again.status();
      expect(status.modifiedFiles).toEqual(["notes/mine.md"]);
      expect(status).toMatchObject({ ahead: 1, behind: 1 });
      if (!("pull" in again)) throw new Error("expected a draft in the origin");
      expect(await again.pull()).toMatchObject({ status: "clean" });
      const merged = await fixture.manager.openDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: "member-1",
      });
      expect(await merged.readFile("notes/mine.md")).toBe("mine\n");
      expect(await merged.readFile("src/theirs.ts")).toBe("export {};\n");
      expect((await merged.status()).modifiedFiles).toEqual(["notes/mine.md"]);
    }, 120_000);

    /** Fetch `ref` of the code host for a chat and put the chat on it. */
    async function start(input: {
      on: ProjectManager;
      sessionId: string;
      ref: string;
      pin?: string;
      history?: BaseHistory;
    }): Promise<{ commit: string; pin: string }> {
      const args = { tenantId: TENANT, projectId: PROJECT };
      const mirrorPath = input.on.mirrorPath(args);
      if (!mirrorPath) throw new Error("no mirror");
      const pin = input.pin ?? `refs/sessions/${input.sessionId}`;
      await input.on.lendToMirror(args);
      const { commit } = await pinInMirror({
        keep: async () => {},
        mirrorPath,
        url: fixture.host.url,
        ref: input.ref,
        pin,
        history: input.history ?? "none",
      });
      return { commit, pin };
    }

    it("runs a chat on one commit: start, save, restore elsewhere, move its base, push its branch", async () => {
      await attach(fixture);
      const args = { tenantId: TENANT, projectId: PROJECT, sessionId: SESSION };
      const { manager } = fixture;
      const started = await start({
        on: manager,
        sessionId: SESSION,
        ref: "main",
      });
      const base = started.commit;
      expect(base).toBe(await fixture.host.main());
      await manager.setSessionBase({
        ...args,
        pin: started.pin,
        commit: base,
        history: "none",
      });

      // The agent's work: one commit of its own, and a file not committed.
      let own = "";
      const saved = await saveSession({
        manager,
        args,
        base,
        message: "Save the workspace",
        author: AUTHOR,
        work: {
          branch: "work/chat",
          files: {
            "src/chat.ts": "export const chat = 1;\n",
            "notes.md": "not committed\n",
          },
          commit: async ({ repoPath, recorded }) => {
            own = await commitFiles({
              repoPath,
              parent: recorded.head,
              changes: [
                { path: "src/chat.ts", content: "export const chat = 1;\n" },
              ],
              message: "The chat's commit",
              author: AUTHOR,
            });
            return own;
          },
        },
      });

      // Another replica has nothing on disk: the chat comes back whole.
      const other = fixture.replica();
      expect(await other.manager.sessionCheckpoint(args)).toBe(saved);
      expect(
        await sessionFile({ manager: other.manager, args, path: "notes.md" }),
      ).toBe("not committed\n");
      expect(
        await sessionFile({
          manager: other.manager,
          args,
          path: "src/chat.ts",
        }),
      ).toContain("chat = 1");
      expect((await other.manager.sessionWork({ ...args, base })).head).toBe(
        own,
      );
      // Its history is its own commits, then the snapshot it stands on.
      await inSession({
        manager: other.manager,
        args,
        run: async ({ git: inChat }) => {
          expect(
            await inChat(["rev-list", "--count", own, "--not", base]),
          ).toBe("1");
          expect(await inChat(["rev-list", "--count", base])).toBe("1");
        },
      });

      // The code host moves on, twice, and the chat opens a pull request:
      // its commit goes up on top of a base the code host already has. What
      // travels is the chat's commit, not six hundred files.
      await fixture.host.commit("src/theirs.ts", "export const theirs = 1;\n");
      const before = await fixture.host.objects();
      expect(
        await inSession({
          manager,
          args,
          run: ({ repoPath }) =>
            pushOwnBranch({
              repoPath,
              url: fixture.host.url,
              ownership: "attached",
              commit: own,
              remoteBranch: "work/chat",
            }),
        }),
      ).toEqual({ outcome: "created", recordOwnership: true });
      expect((await fixture.host.objects()) - before).toBeLessThan(10);
      // On the code host the branch has the repository's whole history.
      expect(
        await git(fixture.host.url, [
          "merge-base",
          "--is-ancestor",
          base,
          "refs/heads/work/chat",
        ]),
      ).toBe("");
      expect(
        Number(
          await git(fixture.host.url, ["rev-list", "--count", "work/chat"]),
        ),
      ).toBeGreaterThan(5);

      // The chat is rebased onto the newer tip: an unrelated snapshot, as
      // far as Work holds history. Its commit and its uncommitted file come
      // along.
      const next = await start({
        on: manager,
        sessionId: SESSION,
        ref: "main",
        pin: `refs/sessions/${SESSION}-move`,
      });
      expect(next.commit).not.toBe(base);
      const moved = await manager.moveSessionBase({
        ...args,
        pin: next.pin,
        from: base,
        to: next.commit,
        update: "rebase",
        author: AUTHOR,
        history: "none",
      });
      expect(moved.status).toBe("moved");
      const read = (file: string) => sessionFile({ manager, args, path: file });
      expect(await read("src/theirs.ts")).toContain("theirs = 1");
      expect(await read("src/chat.ts")).toContain("chat = 1");
      expect(await read("notes.md")).toBe("not committed\n");
      const work = await manager.sessionWork({ ...args, base: next.commit });
      expect(work.head).toBe(moved.head);
      expect(work.branch).toBe("work/chat");
      await inSession({
        manager,
        args,
        run: async ({ git: inChat }) => {
          expect(await inChat(["rev-parse", `${work.head}^`])).toBe(
            next.commit,
          );
          // The uncommitted file stays uncommitted.
          expect(
            await inChat(["ls-tree", "--name-only", work.head]),
          ).not.toContain("notes.md");
        },
      });

      // And reset onto a tip later still: its own work is dropped.
      await fixture.host.commit("src/later.ts", "export const later = 1;\n");
      const last = await start({
        on: manager,
        sessionId: SESSION,
        ref: "main",
        pin: `refs/sessions/${SESSION}-move`,
      });
      expect(
        await manager.moveSessionBase({
          ...args,
          pin: last.pin,
          from: next.commit,
          to: last.commit,
          update: "reset",
          author: AUTHOR,
          history: "none",
        }),
      ).toEqual({ status: "moved", head: last.commit });
      expect(await read("src/later.ts")).toContain("later = 1");
      expect(await read("src/chat.ts")).toBeNull();
      expect(await read("notes.md")).toBeNull();
      // The origin's main never moved by any of this: only following moves it.
      expect(
        await origin(fixture.backend, (repo) =>
          repo.resolveRef("refs/heads/main"),
        ),
      ).toBe(base);
    }, 180_000);

    it("starts a chat at a pull request's head without calling that commit published", async () => {
      await attach(fixture);
      const main = await fixture.host.main();
      const head = await fixture.host.branch("feature", "src/feature.ts");
      const args = {
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: OTHER_SESSION,
      };
      const started = await start({
        on: fixture.manager,
        sessionId: OTHER_SESSION,
        ref: "feature",
      });
      expect(started.commit).toBe(head);
      await fixture.manager.setSessionBase({
        ...args,
        pin: started.pin,
        commit: head,
        history: "none",
      });
      expect(
        await sessionFile({
          manager: fixture.manager,
          args,
          path: "src/feature.ts",
        }),
      ).toBe("feature\n");
      // One commit of the pull request: its parent, main, is not walked.
      expect(
        await inSession({
          manager: fixture.manager,
          args,
          run: ({ git: inChat }) => inChat(["rev-list", "--count", head]),
        }),
      ).toBe("1");
      // The origin holds the head now (the chat's checkpoint stands on it),
      // as a commit whose history ends there.
      expect(
        await origin(fixture.backend, async (repo) => ({
          held: await repo.hasObject(head),
          boundary: await repo.isBoundary(head),
          published: await isPublishedCommit({ origin: repo, commit: head }),
          main: await repo.resolveRef("refs/heads/main"),
        })),
      ).toEqual({ held: true, boundary: true, published: false, main });
      // It is not the program: nobody reads it as a commit of the project.
      const program = await fixture.manager.openPublished({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      await expect(
        program.readFilesAtRef(head, { prefix: "src/" }),
      ).resolves.toEqual({});
      await expect(program.resolveRef(head)).rejects.toThrow(/Unknown ref/);
      // Nor a base for a chat that names no pin of its own.
      await expect(
        fixture.manager.setSessionBase({
          tenantId: TENANT,
          projectId: PROJECT,
          sessionId: SESSION,
          commit: head,
          history: "none",
        }),
      ).rejects.toThrow(/is not in the project's history/);
      // The project's own main is, on any replica, whatever main does next.
      await fixture.host.commit("src/after.ts", "export {};\n");
      await follow(fixture);
      const other = fixture.replica();
      await other.manager.setSessionBase({
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: SESSION,
        commit: main,
        history: "none",
      });
      const onMain = {
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: SESSION,
      };
      expect(
        await sessionFile({
          manager: other.manager,
          args: onMain,
          path: ".work/project.json",
        }),
      ).toBe("{}\n");
      expect(
        await sessionFile({
          manager: other.manager,
          args: onMain,
          path: "src/after.ts",
        }),
      ).toBeNull();
    }, 180_000);

    it("reads the program by walking to its folder, and no other", async () => {
      await attach(fixture);
      const tip = await fixture.host.main();
      /** The objects a read asked the origin for. */
      const reads = async (
        read: (program: OriginDraftRepo) => Promise<Record<string, string>>,
      ) => {
        const asked: string[] = [];
        const counting: RemoteBackend = {
          initRemote: (...args) => fixture.backend.initRemote(...args),
          deleteRemote: (...args) => fixture.backend.deleteRemote(...args),
          exists: (...args) => fixture.backend.exists(...args),
          withOrigin: (tenantId, projectId, fn) =>
            fixture.backend.withOrigin(tenantId, projectId, (repo) =>
              fn(
                new Proxy(repo, {
                  get(target, key, receiver) {
                    if (key !== "readObject")
                      return Reflect.get(target, key, receiver);
                    return (sha: string, options?: { maxBytes?: number }) => {
                      asked.push(sha);
                      return target.readObject(sha, options);
                    };
                  },
                }),
              ),
            ),
        };
        const files = await read(
          new OriginDraftRepo({
            tenantId: TENANT,
            projectId: PROJECT,
            externalUserId: null,
            remote: counting,
            cache: new GitObjectCache(),
          }),
        );
        return { files, asked: asked.length };
      };
      const filter = (file: string) => file.startsWith(".work/");
      const narrow = await reads((program) =>
        program.readAllFilesAtRef(tip, { prefix: ".work/", filter }),
      );
      expect(narrow.files).toEqual({ ".work/project.json": "{}\n" });
      // The commit, the root folder, the program's folder, and its file.
      expect(narrow.asked).toBe(4);
      // The same answer without the prefix opens every folder to find it.
      const wide = await reads((program) =>
        program.readAllFilesAtRef(tip, { filter }),
      );
      expect(wide.files).toEqual(narrow.files);
      expect(wide.asked).toBeGreaterThan(20);
    }, 120_000);

    it.runIf(kind === "object-store")(
      "reads the program on a replica that has not fetched the snapshot's pack",
      async () => {
        await attach(fixture);
        // Six hundred files: the snapshot is a pack.
        expect(fixture.puts().some((key) => key.includes("/pack-parts/"))).toBe(
          true,
        );
        const before = fixture.gets().length;
        const other = fixture.replica();
        const program = await other.manager.openPublished({
          tenantId: TENANT,
          projectId: PROJECT,
        });
        expect(await program.readFile(".work/project.json")).toBe("{}\n");
        expect(
          await program.readAllFilesAtRef("HEAD", { prefix: ".work/" }),
        ).toEqual({ ".work/project.json": "{}\n" });
        expect(await program.log()).toMatchObject([{ historyEnds: true }]);
        // No part of the pack was read, and nothing was written to disk.
        expect(
          fixture
            .gets()
            .slice(before)
            .filter((key) => key.includes("/pack-parts/")),
        ).toEqual([]);
        await expect(
          fs.access(path.join(fixture.temp, "replica-1", "cache")),
        ).rejects.toThrow();
        // A file outside the program is in the pack, which arrives then.
        expect(await program.readFile("CHANGES.md")).toBe("round 3\n");
        expect(
          fixture
            .gets()
            .slice(before)
            .some((key) => key.includes("/pack-parts/")),
        ).toBe(true);
      },
      120_000,
    );

    it("keeps the whole history of a project that follows no repository: one with no remote, and one whose repository Work created", async () => {
      // The project's own history, made here: three commits on main.
      const created = await fixture.manager.create(TENANT, PROJECT, {
        name: "own",
      });
      const first = await created.resolveRef("HEAD");
      await created.dispose();
      for (const file of ["one.md", "two.md"])
        await fixture.manager.publishFiles({
          tenantId: TENANT,
          projectId: PROJECT,
          files: { [file]: `${file}\n` },
          message: `Add ${file}`,
          author: AUTHOR,
        });
      const log = await origin(fixture.backend, (repo) =>
        repo.log("refs/heads/main", 100),
      );
      expect(log).toHaveLength(3);
      expect(log.some((entry) => entry.historyEnds)).toBe(false);
      // A chat stands on an earlier commit of main: published by ancestry,
      // and whole in the chat's copy.
      const args = { tenantId: TENANT, projectId: PROJECT, sessionId: SESSION };
      await fixture.manager.setSessionBase({
        ...args,
        commit: first,
        history: "whole",
      });
      // Its repository on a code host, which Work created: a chat that
      // starts on a branch there is given the branch whole, as main is.
      const started = await start({
        on: fixture.manager,
        sessionId: OTHER_SESSION,
        ref: "main",
        history: "whole",
      });
      const commits = Number(await fixture.host.commits());
      expect(commits).toBeGreaterThan(2);
      await fixture.manager.setSessionBase({
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: OTHER_SESSION,
        pin: started.pin,
        commit: started.commit,
        history: "whole",
      });
      await inSession({
        manager: fixture.manager,
        args: {
          tenantId: TENANT,
          projectId: PROJECT,
          sessionId: OTHER_SESSION,
        },
        run: async ({ repoPath, git: inChat }) => {
          expect(await inChat(["rev-list", "--count", started.commit])).toBe(
            String(commits),
          );
          // Its history ends nowhere.
          expect(await boundaryOf(repoPath)).toEqual([]);
        },
      });
      // Nothing in the origin was recorded without its parents.
      expect(
        await origin(fixture.backend, async (repo) => ({
          base: await repo.isBoundary(started.commit),
          main: await repo.isBoundary(log[0]?.sha ?? ""),
          history: (
            await repo.log(`refs/heads/sessions/${OTHER_SESSION}`, 100)
          ).filter((entry) => !entry.historyEnds).length,
        })),
      ).toEqual({ base: false, main: false, history: commits + 1 });
    }, 180_000);

    it.runIf(kind === "object-store")(
      "opens on another replica a chat that started on a commit another chat made, when that commit's change is the size of a pack",
      async () => {
        await attach(fixture);
        const base = await fixture.host.main();
        const { manager } = fixture;
        const packs = () =>
          fixture.puts().filter((key) => key.includes("/packs/")).length;
        // The first chat: two commits of its own, each saved while small
        // enough to be stored as single objects. Together they change
        // more than a single save may hold.
        const author = {
          tenantId: TENANT,
          projectId: PROJECT,
          sessionId: SESSION,
        };
        const started = await start({
          on: manager,
          sessionId: SESSION,
          ref: "main",
        });
        await manager.setSessionBase({
          ...author,
          pin: started.pin,
          commit: base,
          history: "none",
        });
        const singly = packs();
        let head = base;
        for (const part of ["one", "two"]) {
          const files: Record<string, string> = {};
          for (let index = 0; index < 300; index++)
            files[`${part}/${index % 10}/file-${index}.md`] =
              `${part} ${index}\n`;
          await saveSession({
            manager,
            args: author,
            base,
            message: "Save the workspace",
            author: AUTHOR,
            work: {
              branch: "work/first",
              files,
              commit: async ({ repoPath, recorded }) => {
                head = await commitFiles({
                  repoPath,
                  parent: recorded.head,
                  changes: Object.entries(files).map(([path, content]) => ({
                    path,
                    content,
                  })),
                  message: part,
                  author: AUTHOR,
                });
                return head;
              },
            },
          });
        }
        expect(packs()).toBe(singly);
        await inSession({
          manager,
          args: author,
          run: ({ repoPath }) =>
            pushOwnBranch({
              repoPath,
              url: fixture.host.url,
              ownership: "attached",
              commit: head,
              remoteBranch: "work/first",
            }),
        });

        // A second chat reviews that pull request: it starts on the head,
        // one commit as far as its copy goes. What the head changes
        // against main is more than six hundred files.
        const reviewer = {
          tenantId: TENANT,
          projectId: PROJECT,
          sessionId: OTHER_SESSION,
        };
        const review = await start({
          on: manager,
          sessionId: OTHER_SESSION,
          ref: "work/first",
        });
        expect(review.commit).toBe(head);
        await manager.setSessionBase({
          ...reviewer,
          pin: review.pin,
          commit: head,
          history: "none",
        });
        const saved = await saveSession({
          manager,
          args: reviewer,
          base: head,
          message: "Save the review",
          author: AUTHOR,
          work: { files: { "review.md": "looks right\n" } },
        });
        // The head kept the history it was stored with, and was not
        // stored a second time without it.
        expect(
          await origin(fixture.backend, (repo) => repo.isBoundary(head)),
        ).toBe(false);
        expect(packs()).toBe(singly);

        // Another replica, with nothing on disk, opens both chats.
        const other = fixture.replica();
        expect(await other.manager.sessionCheckpoint(reviewer)).toBe(saved);
        const read = (file: string) =>
          sessionFile({ manager: other.manager, args: reviewer, path: file });
        expect(await read("review.md")).toBe("looks right\n");
        expect(await read("two/7/file-7.md")).toBe("two 7\n");
        await inSession({
          manager: other.manager,
          args: reviewer,
          run: ({ git: inChat }) =>
            inChat(["fsck", "--connectivity-only", "refs/work/checkpoint"]),
        });
        // The first chat's own commits still reach its base there.
        expect(
          await inSession({
            manager: other.manager,
            args: author,
            run: ({ git: inChat }) =>
              inChat(["rev-list", "--count", head, "--not", base]),
          }),
        ).toBe("2");
      },
      180_000,
    );

    it("answers whether a commit was published exactly, whatever the dates of the commits after it", async () => {
      const created = await fixture.manager.create(TENANT, PROJECT, {
        name: "dated",
      });
      await created.dispose();
      // Main gains a commit, then one authored long before it (a rebase
      // keeps the date a commit was first written).
      const copy = path.join(fixture.temp, "dated");
      await initManagedRepository({ path: copy });
      const repo = new NativeProjectRepo(PROJECT, copy, async () => {}, {
        managed: true,
      });
      const fetched = await fetchRemote({
        dev: repo,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
      });
      await git(copy, ["reset", "--quiet", "--hard", fetched.sha ?? ""]);
      await repo.writeFile("recent.md", "recent\n");
      const recent = await repo.commit("Recent", AUTHOR);
      await git(copy, [
        ...person,
        "commit",
        "--quiet",
        "--allow-empty",
        "--date=2020-01-01T00:00:00Z",
        "-m",
        "Written long ago",
      ]);
      const tip = await repo.resolveRef("HEAD");
      await push({
        dev: repo,
        remote: fixture.backend,
        tenantId: TENANT,
        projectId: PROJECT,
        localSha: tip,
      });
      // Git decides, on disk and in an object store's cache alike: the
      // dates of the commits between do not matter.
      expect(
        await origin(fixture.backend, (origin) =>
          isPublishedCommit({ origin, commit: recent }),
        ),
      ).toBe(true);
    }, 120_000);
  },
);

describe("an object-store origin whose save stopped after a mark (ADR 0371)", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await makeFixture("object-store");
  });

  afterEach(async () => {
    await closeOrigins();
    await fs.rm(fixture.temp, { recursive: true, force: true });
  });

  it("stores a commit whose mark was all the store held, with its parents, when its author's save brings them", async () => {
    await attach(fixture);
    const author = await authorWithPullRequest(fixture);
    // A reviewing chat's first save stops once the head's mark is written
    // (after its record of what it would take for stored).
    fixture.refusePuts(
      (key) => !key.includes("/shallow/") && !key.includes("/holding/"),
    );
    await expect(reviewOn({ fixture, head: author.two })).rejects.toThrow();
    fixture.refusePuts(null);
    expect(
      await origin(fixture.backend, async (repo) => ({
        boundary: await repo.isBoundary(author.two),
        held: await repo.hasObject(author.two),
      })),
    ).toEqual({ boundary: true, held: false });

    await push({
      dev: author.repo,
      remote: fixture.backend,
      tenantId: TENANT,
      projectId: PROJECT,
      remoteBranch: "sessions/author",
      localSha: author.two,
    });
    expect(
      await origin(fixture.backend, async (repo) => ({
        boundary: await repo.isBoundary(author.two),
        held: await repo.hasObject(author.two),
      })),
    ).toEqual({ boundary: false, held: true });
    await expectRestored({
      fixture,
      backend: fixture.replica().backend,
      name: "author-on-cold",
      branch: "sessions/author",
      history: [author.two, author.one, author.base],
      borrow: false,
    });
  }, 180_000);
});
