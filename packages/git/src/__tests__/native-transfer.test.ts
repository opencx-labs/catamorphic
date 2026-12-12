import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles } from "../bare-commit.js";
import { FsBackend } from "../fs-backend.js";
import { FsRemoteBackend } from "../fs-remote-backend.js";
import { closeObjectReaders, ObjectTooLargeError } from "../git-objects.js";
import { fetchRemote, push } from "../git-sync.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import {
  assertNativeGit,
  NativeGitUnavailableError,
  nativeGit,
  nativeGitBytes,
  nativeGitStream,
  refIfPresent,
} from "../native-git.js";
import { NativeProjectRepo } from "../native-project-repo.js";
import { cloneFromRemote, fetchFromRemote, pushToRemote } from "../network.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import type { ObjectStore } from "../object-store.js";
import { OriginDraftRepo } from "../origin-draft.js";
import { GitObjectCache } from "../origin-objects.js";
import { ProjectManager } from "../project-manager.js";
import { RefMovedError } from "../ref-moved-error.js";
import type { RemoteBackend } from "../types.js";
import {
  moveCheckoutBase,
  pinInMirror,
  rebaseInProgress,
} from "../workspace-mirror.js";
import { saveSession, sessionFile } from "./session-saves.js";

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
const SESSION = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const AUTHOR = { name: "Work", email: "system@work.software" };
const person = [
  "-c",
  "user.name=Person",
  "-c",
  "user.email=person@example.test",
];

/** Files in the repository a test attaches: more than a save stores singly. */
const FILES = 700;

const git = async (cwd: string, args: readonly string[]) =>
  (await nativeGit(cwd, args)).trim();

/** Objects a repository holds itself, not those it borrows. */
async function ownObjects(repoPath: string): Promise<number> {
  const counted = await git(repoPath, ["count-objects", "-v"]);
  const field = (name: string) =>
    Number(new RegExp(`^${name}: (\\d+)$`, "m").exec(counted)?.[1] ?? 0);
  return field("count") + field("in-pack");
}

/**
 * A repository standing in for one a company already has: a history of
 * several commits on `main`, and a branch with a pull request's change.
 */
async function makeUpstream(directory: string): Promise<{
  url: string;
  main: string;
  feature: string;
}> {
  const work = path.join(directory, "upstream-work");
  const url = path.join(directory, "upstream.git");
  await fs.mkdir(work, { recursive: true });
  await git(work, ["init", "--quiet", "--initial-branch=main"]);
  for (let index = 0; index < FILES; index++) {
    const file = path.join(work, `src/group-${index % 20}/file-${index}.ts`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `export const value${index} = ${index};\n`);
  }
  await fs.writeFile(path.join(work, ".gitignore"), "node_modules/\n");
  await git(work, ["add", "-A"]);
  await git(work, [...person, "commit", "--quiet", "-m", "Start"]);
  for (let round = 0; round < 5; round++) {
    await fs.writeFile(path.join(work, "CHANGES.md"), `round ${round}\n`);
    await git(work, ["add", "-A"]);
    await git(work, [...person, "commit", "--quiet", "-m", `Round ${round}`]);
  }
  const main = await git(work, ["rev-parse", "HEAD"]);
  await git(work, ["checkout", "--quiet", "-b", "feature"]);
  await fs.writeFile(path.join(work, "src/feature.ts"), "export {};\n");
  await git(work, ["add", "-A"]);
  await git(work, [...person, "commit", "--quiet", "-m", "A pull request"]);
  const feature = await git(work, ["rev-parse", "HEAD"]);
  await git(work, ["checkout", "--quiet", "main"]);
  await git(directory, ["clone", "--quiet", "--bare", work, url]);
  return { url, main, feature };
}

/** A step a test holds, and learns was reached. */
function gate() {
  let open = () => {};
  const state = {
    done: false,
    opened: new Promise<void>((resolve) => {
      open = resolve;
    }),
    open: () => {
      state.done = true;
      open();
    },
  };
  return state;
}

/** A store whose reads a test can hold and watch. */
function watchedStore(
  inner: ObjectStore,
  hooks: {
    before?: (call: "get" | "has" | "list", key: string) => Promise<void>;
    after?: (call: "get" | "has" | "list", key: string) => void;
  },
): ObjectStore {
  const watched =
    <T>(call: "get" | "has" | "list", read: (key: string) => Promise<T>) =>
    async (key: string) => {
      await hooks.before?.(call, key);
      const answer = await read(key);
      hooks.after?.(call, key);
      return answer;
    };
  return {
    get: watched("get", (key) => inner.get(key)),
    has: watched("has", (key) => inner.has(key)),
    list: watched("list", (prefix) => inner.list(prefix)),
    entries: (prefix) => inner.entries(prefix),
    put: (key, data, opts) => inner.put(key, data, opts),
    delete: (key, opts) => inner.delete(key, opts),
    deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
    deletePrefix: (prefix) => inner.deletePrefix(prefix),
  };
}

describe("the Git program on this machine", () => {
  it("is found and new enough", async () => {
    expect((await assertNativeGit()).version).toMatch(/^\d+\.\d+/);
  });

  it("answers null only for a ref that is not there, and throws one it could not read", async () => {
    const folder = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-ref-")),
    );
    try {
      // A plain folder, then a repository with no commit yet.
      expect(await refIfPresent({ repoPath: folder, ref: "HEAD" })).toBeNull();
      await git(folder, ["init", "--quiet", "--initial-branch=main"]);
      expect(await refIfPresent({ repoPath: folder, ref: "HEAD" })).toBeNull();
      await fs.writeFile(path.join(folder, "a.txt"), "a\n");
      await git(folder, ["add", "-A"]);
      await git(folder, [...person, "commit", "--quiet", "-m", "One"]);
      const head = await git(folder, ["rev-parse", "HEAD"]);
      expect(await refIfPresent({ repoPath: folder, ref: "HEAD" })).toBe(head);
      expect(
        await refIfPresent({
          repoPath: folder,
          ref: "refs/work/published/main",
        }),
      ).toBeNull();
      // Git cannot answer for the folder: that is a failure, not "no ref".
      await fs.writeFile(path.join(folder, ".git", "HEAD"), "not a ref\n");
      await expect(
        refIfPresent({ repoPath: folder, ref: "HEAD" }),
      ).rejects.toThrow();
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  it("says plainly when it is missing", async () => {
    const saved = process.env.PATH;
    process.env.PATH = await fs.mkdtemp(path.join(os.tmpdir(), "no-git-"));
    try {
      await expect(assertNativeGit()).rejects.toBeInstanceOf(
        NativeGitUnavailableError,
      );
      await expect(nativeGit(os.tmpdir(), ["--version"])).rejects.toThrow(
        /Git program, and none was found/,
      );
    } finally {
      await fs.rm(process.env.PATH, { recursive: true, force: true });
      process.env.PATH = saved;
    }
  });

  it("refuses a Git older than the one its commands need, and says which that is", async () => {
    // 2.38 is the first Git that merges two commits into a tree without
    // a working tree, which moving a chat's base on the server relies on
    // (ADR 0374).
    const saved = process.env.PATH;
    const old = await fs.mkdtemp(path.join(os.tmpdir(), "old-git-"));
    await fs.writeFile(
      path.join(old, "git"),
      "#!/bin/sh\necho 'git version 2.37.9'\n",
      { mode: 0o755 },
    );
    process.env.PATH = old;
    try {
      await expect(assertNativeGit()).rejects.toThrow(
        "Work needs Git 2.38 or newer, and this machine has Git 2.37.9",
      );
    } finally {
      process.env.PATH = saved;
      await fs.rm(old, { recursive: true, force: true });
    }
    expect((await assertNativeGit()).version).toMatch(/^\d+\.\d+/);
  });
});

describe("values that reach Git are what they claim to be", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-args-"));
  });

  afterEach(async () => {
    await closeOrigins();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("refuses a ref name that reads as an option, and an id that is not one, in an origin on disk", async () => {
    const remote = new FsRemoteBackend(path.join(directory, "origins"));
    const manager = new ProjectManager(
      new FsBackend(path.join(directory, "projects")),
      remote,
    );
    const repo = await manager.create(TENANT, PROJECT, { name: "checked" });
    const main = await repo.resolveRef("HEAD");
    await remote.withOrigin(TENANT, PROJECT, async (origin) => {
      for (const ref of ["-d", "--stdin", "-refs/heads/x"]) {
        await expect(origin.resolveRef(ref)).rejects.toThrow(/Invalid ref/);
        await expect(origin.updateRef({ ref, sha: main })).rejects.toThrow(
          /Invalid ref/,
        );
        await expect(origin.deleteRef({ ref })).rejects.toThrow(/Invalid ref/);
        await expect(origin.listRefs(ref)).rejects.toThrow(/Invalid ref/);
      }
      for (const sha of ["--stdin", "HEAD", "refs/heads/main", `${main}:x`]) {
        await expect(
          origin.updateRef({ ref: "refs/heads/x", sha }),
        ).rejects.toThrow(/Invalid object id/);
        await expect(
          origin.updateRef({ ref: "refs/heads/x", sha: main, expected: sha }),
        ).rejects.toThrow(/Invalid object id/);
        await expect(origin.readObject(sha)).rejects.toThrow(
          /Invalid object id/,
        );
        expect(await origin.hasObject(sha)).toBe(false);
        await expect(
          origin.receive({ repoPath: repo.repoPath, commit: sha }),
        ).rejects.toThrow(/Invalid object id/);
        await expect(
          origin.send({ repoPath: repo.repoPath, commit: sha }),
        ).rejects.toThrow(/Invalid object id/);
      }
      await expect(
        origin.receive({ repoPath: "--upload-pack=x", commit: main }),
      ).rejects.toThrow(/cannot be passed to Git/);
      expect(await origin.resolveRef("refs/heads/x")).toBeNull();
      expect(await origin.resolveRef("refs/heads/main")).toBe(main);
    });
    // A copy's own branches too.
    await expect(repo.createBranch("-x")).rejects.toThrow(/Invalid ref/);
    await expect(repo.moveBranch("main", "HEAD")).rejects.toThrow(
      /Invalid object id/,
    );
    await expect(repo.checkout("--orphan")).rejects.toThrow(
      /cannot be passed to Git/,
    );
    await repo.dispose();
  });

  it("takes an address that starts with a dash as an address, never as an option", async () => {
    const work = path.join(directory, "copy");
    await fs.mkdir(work);
    await git(work, ["init", "--quiet", "--initial-branch=main"]);
    // `--upload-pack=touch <file>` would run a program were it an option.
    const marker = path.join(directory, "ran");
    const address = `--upload-pack=touch ${marker}`;
    await expect(
      pinInMirror({
        keep: async () => {},
        mirrorPath: path.join(directory, "mirror.git"),
        url: address,
        ref: "main",
        pin: "refs/sessions/x",
        history: "none",
      }),
    ).rejects.toThrow(/Could not fetch/);
    await expect(
      cloneFromRemote({ repoPath: work, managed: true, url: address }),
    ).rejects.toThrow();
    await expect(
      fetchFromRemote({ repoPath: work, url: address, branch: "main" }),
    ).rejects.toThrow();
    await expect(
      pushToRemote({
        repoPath: work,
        url: address,
        ownership: "owned",
        ref: "main",
        remoteBranch: "main",
      }),
    ).rejects.toThrow();
    expect(
      await fs.access(marker).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });
});

describe("nothing in the repository uses a second Git implementation", () => {
  it("no package depends on the JavaScript Git library", async () => {
    const root = path.resolve(import.meta.dirname, "../../../..");
    const offenders: string[] = [];
    for (const group of ["packages", "apps"]) {
      for (const name of await fs.readdir(path.join(root, group))) {
        const manifest = await fs
          .readFile(path.join(root, group, name, "package.json"), "utf8")
          .catch(() => null);
        if (manifest?.includes('"isomorphic-git"'))
          offenders.push(`${group}/${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no module of the Git package imports it", async () => {
    const source = path.resolve(import.meta.dirname, "..");
    const offenders: string[] = [];
    for (const name of await fs.readdir(source)) {
      if (!name.endsWith(".ts")) continue;
      const text = await fs.readFile(path.join(source, name), "utf8");
      if (/from "isomorphic-git|import\("isomorphic-git/.test(text))
        offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });
});

describe.each([
  [
    "bare repositories on disk",
    () => ({ shared: null as InMemoryObjectStore | null }),
  ],
  ["an object store", () => ({ shared: new InMemoryObjectStore() })],
] as const)(
  "a repository attached to a host that keeps origins in %s (ADR 0356)",
  (_name, makeStore) => {
    let directory: string;
    let upstream: { url: string; main: string; feature: string };
    let store: InMemoryObjectStore | null;
    let manager: ProjectManager;
    let remote: RemoteBackend;

    /** One machine's storage: its copies, and its origin or its cache of it. */
    function machine(name: string): {
      manager: ProjectManager;
      remote: RemoteBackend;
    } {
      const made: RemoteBackend = store
        ? newOrigin({
            store,
            keyPrefix: "origins/",
            cachePath: path.join(directory, name, "origin-cache"),
          })
        : new FsRemoteBackend(path.join(directory, "origins"));
      return {
        remote: made,
        manager: new ProjectManager(
          new FsBackend(path.join(directory, name, "projects")),
          made,
        ),
      };
    }

    const packsStored = async () =>
      store
        ? (await store.list("origins/")).filter((key) => /\/packs\//.test(key))
            .length
        : 0;

    beforeEach(async () => {
      directory = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-native-")),
      );
      upstream = await makeUpstream(directory);
      store = makeStore().shared;
      ({ manager, remote } = machine("one"));
      const repo = await manager.create(TENANT, PROJECT, {
        name: "attached",
        cloneFrom: { url: upstream.url },
      });
      await repo.dispose();
    });

    afterEach(async () => {
      await closeOrigins();
      await fs.rm(directory, { recursive: true, force: true });
    });

    /** Start a chat's workspace on the pull request's branch. */
    async function deliver(on: ProjectManager = manager) {
      const mirrorPath = on.mirrorPath({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      if (!mirrorPath) throw new Error("no mirror");
      const pin = `refs/sessions/${SESSION}`;
      // The mirror borrows what the origin holds, as a server's does.
      await on.lendToMirror({ tenantId: TENANT, projectId: PROJECT });
      const { commit } = await pinInMirror({
        keep: async () => {},
        mirrorPath,
        url: upstream.url,
        ref: "feature",
        pin,
        history: "none",
      });
      await on.setSessionBase({
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: SESSION,
        pin,
        commit,
        history: "none",
      });
      return commit;
    }

    it("stores the tip of the branch in the origin, and none of its history (ADR 0371)", async () => {
      await remote.withOrigin(TENANT, PROJECT, async (origin) => {
        expect(await origin.resolveRef("refs/heads/main")).toBe(upstream.main);
        expect(await origin.hasObject(upstream.main)).toBe(true);
        expect((await origin.readObject(upstream.main)).type).toBe("commit");
        // The code host keeps the six commits; the origin holds the last.
        expect(await origin.log("refs/heads/main", 3)).toMatchObject([
          { sha: upstream.main, historyEnds: true },
        ]);
        expect(
          await origin.hasObject(
            await git(upstream.url, ["rev-parse", `${upstream.main}~1`]),
          ),
        ).toBe(false);
      });
      // A large snapshot is stored as a pack, never object by object:
      // one of its seven hundred files is in the pack alone.
      if (store) {
        expect(await packsStored()).toBe(1);
        expect(
          await store.has(
            `origins/${TENANT}/${PROJECT}/objects/${await git(upstream.url, ["rev-parse", `${upstream.main}:src/group-1/file-1.ts`])}`,
          ),
        ).toBe(false);
      }
    });

    it("delivers a chat on a branch for the price of what the origin lacks", async () => {
      const packsBefore = await packsStored();
      const commit = await deliver();
      expect(commit).toBe(upstream.feature);
      const chat = await manager.openSessionRepository({
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: SESSION,
      });
      try {
        const checkpoint = chat.checkpoint ?? "";
        // The chat stands on the branch: its checkpoint holds its files.
        const feature = await chat.readFile("src/feature.ts");
        expect(feature && new TextDecoder().decode(feature)).toBe(
          "export {};\n",
        );
        // Its repository borrows the snapshot instead of holding it: what
        // it keeps itself is not 700 files.
        expect(await ownObjects(chat.repoPath)).toBeLessThan(50);
        // The chat stands on one commit of the repository: its history
        // is its checkpoint, then the pull request's head, and ends there.
        expect(
          (await git(chat.repoPath, ["rev-list", checkpoint])).split("\n"),
        ).toEqual([checkpoint, upstream.feature]);
        await git(chat.repoPath, ["fsck", "--connectivity-only"]);
        await remote.withOrigin(TENANT, PROJECT, async (origin) => {
          expect(
            await origin.resolveRef(`refs/heads/sessions/${SESSION}`),
          ).toBe(checkpoint);
          expect(await origin.hasObject(upstream.feature)).toBe(true);
        });
      } finally {
        await chat.dispose();
      }
      expect(
        await fs.access(chat.repoPath).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      // The mirror of the repository fetched only the pull request: the
      // history that came with the attach was not downloaded again.
      const mirror = manager.mirrorPath({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      expect(await ownObjects(mirror ?? "")).toBeLessThan(50);
      // The pull request reached the origin as a few objects, not a pack
      // of the history again.
      expect(await packsStored()).toBe(packsBefore);
    });

    it("starts no chat on a commit that is another chat's, only on the repository's", async () => {
      await deliver();
      const mirrorPath = manager.mirrorPath({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      if (!mirrorPath) throw new Error("no mirror");
      // Another chat's checkpoint is in the origin the mirror borrows
      // from, so the mirror can read it. It is not the repository's.
      const theirs = await remote.withOrigin(TENANT, PROJECT, (origin) =>
        origin.resolveRef(`refs/heads/sessions/${SESSION}`),
      );
      expect(theirs).toMatch(/^[0-9a-f]{40}$/);
      // On disk the mirror reads it outright; an object store's cache
      // holds it only once this machine has fetched it.
      if (!store)
        await git(mirrorPath, ["cat-file", "-e", `${theirs}^{commit}`]);
      await expect(
        pinInMirror({
          keep: async () => {},
          mirrorPath,
          url: upstream.url,
          ref: theirs ?? "",
          pin: "refs/sessions/other",
          history: "none",
        }),
      ).rejects.toThrow(/Could not fetch/);
      expect(
        await git(mirrorPath, ["for-each-ref", "refs/sessions/other"]),
      ).toBe("");
      // A commit the mirror's own refs hold is known without asking.
      expect(
        await pinInMirror({
          keep: async () => {},
          mirrorPath,
          url: path.join(directory, "gone.git"),
          ref: upstream.feature,
          pin: "refs/sessions/again",
          history: "none",
        }),
      ).toEqual({ commit: upstream.feature });
      // A commit the repository holds and Work never read is asked of the
      // remote by its id, and arrives alone: its history ends at it.
      const older = await git(upstream.url, ["rev-parse", "main~2"]);
      await expect(
        pinInMirror({
          keep: async () => {},
          mirrorPath,
          url: path.join(directory, "gone.git"),
          ref: older,
          pin: "refs/sessions/older",
          history: "none",
        }),
      ).rejects.toThrow(/Could not fetch/);
      expect(
        await pinInMirror({
          keep: async () => {},
          mirrorPath,
          url: upstream.url,
          ref: older,
          pin: "refs/sessions/older",
          history: "none",
        }),
      ).toEqual({ commit: older });
      expect(await git(mirrorPath, ["rev-list", "refs/sessions/older"])).toBe(
        older,
      );
      // And a session is not put on a base that is not in what was fetched.
      await expect(
        manager.setSessionBase({
          tenantId: TENANT,
          projectId: PROJECT,
          sessionId: "0a1b2c3d-4e5f-6789-abcd-ef0123456790",
          pin: "refs/sessions/again",
          commit: theirs ?? "",
          history: "none",
        }),
      ).rejects.toThrow(/is not in the project's history/);
    });

    it("never acts on the project's own repository, and keeps no folder for a chat", async () => {
      const project = path.join(directory, "one", "projects", TENANT, PROJECT);
      // The project's own copy: empty on a host with an origin (ADR 0371),
      // and a repository all the same.
      const state = async () => ({
        head: await fs.readFile(path.join(project, ".git", "HEAD"), "utf8"),
        refs: await git(project, ["for-each-ref"]),
        status: await git(project, ["status", "--porcelain"]),
        files: (await fs.readdir(project)).sort(),
      });
      const before = await state();
      expect(before.refs).toBe("");
      const commit = await deliver();
      await saveSession({
        manager,
        args: { tenantId: TENANT, projectId: PROJECT, sessionId: SESSION },
        base: commit,
        work: { files: { "notes.md": "saved\n" } },
      });
      expect(await state()).toEqual(before);
      // A chat's state is its ref: no copy of it is on this machine.
      expect(
        await fs.access(path.join(project, "dev", `session-${SESSION}`)).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect(
        await sessionFile({
          manager,
          args: { tenantId: TENANT, projectId: PROJECT, sessionId: SESSION },
          path: "src/feature.ts",
        }),
      ).toBe("export {};\n");
    });

    it("calls a checkout's move stopped for running too long by its name, and leaves nothing part way", async () => {
      const base = await deliver();
      // A checkout on this machine (a person's own, ADR 0178) on the base.
      const copyPath = path.join(directory, "checkout");
      await git(directory, ["clone", "--quiet", upstream.url, copyPath]);
      await git(copyPath, ["checkout", "--quiet", "--detach", base]);
      const printed = (bytes: Uint8Array) =>
        new TextDecoder().decode(bytes).trim();
      const blob = printed(
        await nativeGitBytes(
          copyPath,
          ["hash-object", "-w", "--stdin"],
          new TextEncoder().encode("ours\n"),
        ),
      );
      await nativeGitBytes(
        copyPath,
        ["update-index", "--index-info"],
        new TextEncoder().encode(`100644 ${blob}\tCHANGES.md\n`),
      );
      const ours = await git(copyPath, [
        ...person,
        "commit-tree",
        await git(copyPath, ["write-tree"]),
        "-p",
        base,
        "-m",
        "ours",
      ]);
      await git(copyPath, ["update-ref", "--no-deref", "HEAD", ours]);
      await git(copyPath, ["reset", "--hard", "--quiet"]);
      const mirrorPath =
        manager.mirrorPath({ tenantId: TENANT, projectId: PROJECT }) ?? "";
      // The move's own command never ends here, however fast the machine:
      // a Git standing in front of the real one holds a rebase onto a base
      // until it is stopped, and hands every other command on.
      const machinePath = process.env.PATH ?? "";
      const holding = await fs.mkdtemp(path.join(os.tmpdir(), "held-git-"));
      await fs.writeFile(
        path.join(holding, "git"),
        [
          "#!/bin/sh",
          `PATH='${machinePath.replaceAll("'", "'\\''")}'`,
          "export PATH",
          'for word in "$@"; do',
          '  if [ "$word" = "--onto" ]; then exec sleep 600; fi',
          "done",
          'exec git "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      process.env.PATH = `${holding}${path.delimiter}${machinePath}`;
      try {
        await expect(
          moveCheckoutBase({
            repoPath: copyPath,
            mirrorPath,
            pin: `refs/sessions/${SESSION}`,
            from: base,
            to: base,
            update: "rebase",
            timeoutMs: 250,
            history: "none",
          }),
        ).rejects.toThrow(/took too long and was stopped/);
      } finally {
        process.env.PATH = machinePath;
        await fs.rm(holding, { recursive: true, force: true });
      }
      // The stopped move left nothing part way, and the real Git is back.
      expect(await rebaseInProgress(copyPath)).toBe(false);
      expect(await git(copyPath, ["rev-parse", "HEAD"])).toBe(ours);
    });

    it("saves a chat's work and brings it back on another machine", async () => {
      const base = await deliver();
      const checkpoint = await saveSession({
        manager,
        args: { tenantId: TENANT, projectId: PROJECT, sessionId: SESSION },
        base,
        message: "Save the workspace",
        author: AUTHOR,
        work: {
          files: {
            "src/feature.ts": "export const done = true;\n",
            "notes/today.md": "saved\n",
          },
        },
      });
      await remote.withOrigin(TENANT, PROJECT, async (origin) =>
        expect(await origin.resolveRef(`refs/heads/sessions/${SESSION}`)).toBe(
          checkpoint,
        ),
      );

      // Another machine has none of this on disk: only the origin.
      const other = machine("two");
      const restored = await other.manager.openSessionRepository({
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: SESSION,
      });
      try {
        expect(restored.checkpoint).toBe(checkpoint);
        const text = async (file: string) => {
          const bytes = await restored.readFile(file);
          return bytes && new TextDecoder().decode(bytes);
        };
        expect(await text("src/feature.ts")).toBe(
          "export const done = true;\n",
        );
        expect(await text("notes/today.md")).toBe("saved\n");
        expect(await text("src/group-3/file-3.ts")).toBe(
          "export const value3 = 3;\n",
        );
        await git(restored.repoPath, ["fsck", "--connectivity-only"]);
        expect(
          await other.manager.sessionWork({
            tenantId: TENANT,
            projectId: PROJECT,
            sessionId: SESSION,
            base,
          }),
        ).toMatchObject({ checkpoint, head: base });
      } finally {
        await restored.dispose();
      }
    });

    it("follows the repository: a later main is fetched and published as its difference", async () => {
      const packsBefore = await packsStored();
      const main = {
        tenantId: TENANT,
        projectId: PROJECT,
        refs: ["refs/heads/main"],
      };
      const dev = await manager.openOrigin(main);
      try {
        expect(await dev.resolveRef("refs/heads/main")).toBe(upstream.main);
        expect(await ownObjects(dev.repoPath)).toBe(0);
        const later = await commitFiles({
          repoPath: dev.repoPath,
          parent: upstream.main,
          changes: [{ path: "CHANGES.md", content: "later\n" }],
          message: "Later",
          author: AUTHOR,
        });
        await push({
          dev,
          remote,
          tenantId: TENANT,
          projectId: PROJECT,
          localSha: later,
        });
        const fresh = await manager.openOrigin(main);
        try {
          expect(await fresh.resolveRef("refs/heads/main")).toBe(later);
          const changes = await fresh.readBlobAtRef(later, "CHANGES.md");
          expect(changes && new TextDecoder().decode(changes)).toBe("later\n");
          expect(
            (
              await fetchRemote({
                dev: fresh,
                remote,
                tenantId: TENANT,
                projectId: PROJECT,
              })
            ).alreadyUpToDate,
          ).toBe(true);
        } finally {
          await fresh.dispose();
        }
      } finally {
        await dev.dispose();
      }
      expect(await packsStored()).toBe(packsBefore);
    });

    it("moves a ref only from the value its writer saw", async () => {
      await remote.withOrigin(TENANT, PROJECT, async (origin) => {
        const ref = "refs/heads/work/guarded";
        await origin.updateRef({ ref, sha: upstream.main, expected: null });
        await expect(
          origin.updateRef({ ref, sha: upstream.main, expected: null }),
        ).rejects.toBeInstanceOf(RefMovedError);
        // Another commit the origin holds: one written on top of its main.
        const parent = await origin.writeObject({
          type: "commit",
          data: new TextEncoder().encode(
            `tree ${await git(upstream.url, ["rev-parse", `${upstream.main}^{tree}`])}\nparent ${upstream.main}\nauthor A <a@example.test> 1 +0000\ncommitter A <a@example.test> 1 +0000\n\nAnother\n`,
          ),
        });
        await expect(
          origin.updateRef({ ref, sha: parent, expected: parent }),
        ).rejects.toBeInstanceOf(RefMovedError);
        await origin.updateRef({ ref, sha: parent, expected: upstream.main });
        expect(await origin.resolveRef(ref)).toBe(parent);
        expect(
          (await origin.listRefs("refs/heads/work/")).map((entry) => entry.ref),
        ).toEqual([ref]);
        await expect(
          origin.deleteRef({ ref, expected: upstream.main }),
        ).rejects.toBeInstanceOf(RefMovedError);
        await origin.deleteRef({ ref, expected: parent });
        await origin.deleteRef({ ref });
        expect(await origin.resolveRef(ref)).toBeNull();
      });
    });
  },
);

describe("an origin in an object store (ADR 0356)", () => {
  let directory: string;
  let store: InMemoryObjectStore;
  const backend = (name: string) =>
    newOrigin({
      store,
      cachePath: path.join(directory, name),
    });

  beforeEach(async () => {
    directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-origin-")),
    );
    store = new InMemoryObjectStore();
  });

  afterEach(async () => {
    await closeOrigins();
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** A project whose first commits were stored singly, then one large one. */
  async function mixedHistory() {
    const remote = backend("writer");
    const manager = new ProjectManager(
      new FsBackend(path.join(directory, "projects")),
      remote,
    );
    const repo = await manager.create(TENANT, PROJECT, { name: "mixed" });
    await repo.writeFile("README.md", "small\n");
    const small = await repo.commit("Small", AUTHOR);
    await push({ dev: repo, remote, tenantId: TENANT, projectId: PROJECT });
    const keys = await store.list(`${TENANT}/${PROJECT}/`);
    expect(keys.some((key) => key.includes("/packs/"))).toBe(false);
    for (let index = 0; index < FILES; index++)
      await repo.writeFile(`data/${index % 25}/${index}.txt`, `row ${index}\n`);
    const large = await repo.commit("Large", AUTHOR);
    await push({ dev: repo, remote, tenantId: TENANT, projectId: PROJECT });
    // A file of the large commit: only the pack holds it. The commit and
    // the project's program are stored singly as well (ADR 0371).
    const packed = await git(repo.repoPath, [
      "rev-parse",
      `${large}:data/7/7.txt`,
    ]);
    await repo.dispose();
    return { small, large, packed };
  }

  it("stores a small save as single objects and a large one as a pack on top of them", async () => {
    const { small, packed } = await mixedHistory();
    const keys = await store.list(`${TENANT}/${PROJECT}/`);
    expect(keys).toContain(`${TENANT}/${PROJECT}/objects/${small}`);
    expect(keys).not.toContain(`${TENANT}/${PROJECT}/objects/${packed}`);
    expect(keys.filter((key) => key.includes("/packs/"))).toHaveLength(1);
    expect(
      keys.filter((key) => key.includes("/pack-parts/")).length,
    ).toBeGreaterThan(0);
  });

  it("reads single and packed objects on a machine that has neither on disk", async () => {
    const { small, large } = await mixedHistory();
    await backend("reader").withOrigin(TENANT, PROJECT, async (origin) => {
      expect(await origin.resolveRef("refs/heads/main")).toBe(large);
      expect(await origin.hasObject(large)).toBe(true);
      expect((await origin.readObject(large)).type).toBe("commit");
      expect((await origin.readObject(small)).type).toBe("commit");
      expect(await origin.hasObject("0".repeat(40))).toBe(false);
      await expect(origin.readObject("0".repeat(40))).rejects.toThrow(
        "Object not found",
      );
      expect(
        (await origin.log("refs/heads/main", 5)).map((c) => c.message.trim()),
      ).toEqual(["Large", "Small", "Initial commit"]);
    });
  });

  it("gives a reader that waited behind another's refill of a cold cache the object", async () => {
    // A file only the pack holds: a commit of `main` is stored singly too
    // (ADR 0371), and reading it would never reach the pack.
    const { packed } = await mixedHistory();
    const refilling = gate();
    const secondLooked = gate();
    const release = gate();
    const cold = newOrigin({
      store: watchedStore(store, {
        // The first read of a pack's bytes is the first reader's refill,
        // held part way.
        before: async (call, key) => {
          if (call !== "get" || !key.includes("/pack-parts/")) return;
          if (refilling.done) return;
          refilling.open();
          await release.opened;
        },
        // Any listing of the packs after that is the second reader finding
        // the pack missing here.
        after: (call, key) => {
          if (call === "list" && key.endsWith("/packs/") && refilling.done)
            secondLooked.open();
        },
      }),
      cachePath: path.join(directory, "cold"),
    });
    const read = () =>
      cold.withOrigin(TENANT, PROJECT, (origin) => origin.readObject(packed));
    const first = read();
    await refilling.opened;
    // The second reader looks while the pack is still arriving: the cache
    // lacks the object, the store holds no single object of that id, and
    // the pack is listed as missing. It installs nothing itself.
    const second = read();
    await secondLooked.opened;
    release.open();
    const [one, two] = await Promise.all([first, second]);
    expect(one.type).toBe("blob");
    expect(two.type).toBe("blob");
  });

  it("finds an object another reader's refill brought while it looked", async () => {
    const { large } = await mixedHistory();
    const looking = gate();
    const release = gate();
    const cold = newOrigin({
      store: watchedStore(store, {
        // The first question of the store about the object is the waiting
        // reader's, held after it found the cache without it.
        before: async (call, key) => {
          if (call !== "has" || !key.endsWith(`/objects/${large}`)) return;
          if (looking.done) return;
          looking.open();
          await release.opened;
        },
      }),
      cachePath: path.join(directory, "cold"),
    });
    const waiting = cold.withOrigin(TENANT, PROJECT, (origin) =>
      origin.hasObject(large),
    );
    await looking.opened;
    // Another reader brings the pack, start to finish, meanwhile.
    await cold.withOrigin(TENANT, PROJECT, (origin) =>
      origin.readObject(large),
    );
    release.open();
    // Nothing is missing by the time the waiting reader asks for packs.
    expect(await waiting).toBe(true);
    await cold.withOrigin(TENANT, PROJECT, async (origin) => {
      expect(await origin.hasObject("0".repeat(40))).toBe(false);
    });
  });

  it("sends a history made of both to a repository, whole, by copy or by lending", async () => {
    const { large } = await mixedHistory();
    for (const borrow of [false, true]) {
      const target = path.join(directory, borrow ? "borrower" : "copier");
      await fs.mkdir(target);
      await git(target, ["init", "--quiet", "--initial-branch=main"]);
      await backend(`sender-${borrow}`).withOrigin(TENANT, PROJECT, (origin) =>
        origin.send({ repoPath: target, commit: large, borrow }),
      );
      await git(target, ["update-ref", "refs/heads/main", large]);
      await git(target, ["fsck", "--connectivity-only"]);
      expect(Number(await git(target, ["rev-list", "--count", "main"]))).toBe(
        3,
      );
      expect(
        (await git(target, ["ls-tree", "-r", "--name-only", "main"])).split(
          "\n",
        ).length,
      ).toBeGreaterThan(FILES);
      // A lent history is not copied.
      if (borrow) expect(await ownObjects(target)).toBe(0);
      else expect(await ownObjects(target)).toBeGreaterThan(FILES);
    }
  });

  it("refills a cache that was emptied for the next repository that reads it", async () => {
    const { large } = await mixedHistory();
    const cachePath = path.join(directory, "reader-cache");
    const manager = () =>
      new ProjectManager(
        new FsBackend(path.join(directory, "reader-projects")),
        newOrigin({ store, cachePath }),
      );
    const main = {
      tenantId: TENANT,
      projectId: PROJECT,
      refs: ["refs/heads/main"],
    };
    const first = await manager().openOrigin(main);
    expect(await first.resolveRef("refs/heads/main")).toBe(large);
    // It borrows what it reads from the cache, and is gone once disposed.
    expect(await ownObjects(first.repoPath)).toBe(0);
    await first.dispose();
    expect(
      await fs.access(first.repoPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    await fs.rm(cachePath, { recursive: true, force: true });
    const again = await manager().openOrigin(main);
    try {
      expect(await again.resolveRef("refs/heads/main")).toBe(large);
      const row = await again.readBlobAtRef(large, "data/7/7.txt");
      expect(row && new TextDecoder().decode(row)).toBe("row 7\n");
      await git(again.repoPath, ["fsck", "--connectivity-only"]);
    } finally {
      await again.dispose();
    }
  });

  it("never makes its cache again because the cache could not be looked at", async () => {
    // A file only the pack holds, so the read makes the cache: a commit of
    // `main` is stored singly too (ADR 0371) and is read without it.
    const { packed } = await mixedHistory();
    const reader = backend("reader");
    const read = () =>
      reader.withOrigin(TENANT, PROJECT, (origin) => origin.readObject(packed));
    await read();
    const folder = path.join(directory, "reader", TENANT, PROJECT);
    const generations = async () =>
      (await fs.readdir(folder)).filter((name) => name.endsWith(".git"));
    const held = await generations();
    expect(held).toHaveLength(1);
    // What names the cache's repository can no longer be read: a link to
    // itself, which fails for any reader.
    const current = path.join(folder, "current");
    const named = await fs.readFile(current, "utf8");
    await fs.rm(current);
    await fs.symlink("current", current);
    // Before: the failed read was taken for "no cache", a new one was made
    // and the one that held the history was deleted.
    await expect(read()).rejects.toMatchObject({ code: "ELOOP" });
    expect(await generations()).toEqual(held);
    await fs.rm(current);
    await fs.writeFile(current, named);
    expect((await read()).type).toBe("blob");
    expect(await generations()).toEqual(held);
  });

  it("brings a pack again when its file is gone, though its mark says it arrived", async () => {
    const { large, packed } = await mixedHistory();
    const reader = backend("reader");
    await reader.withOrigin(TENANT, PROJECT, (origin) =>
      origin.readObject(packed),
    );
    // Something removed the pack from under the cache: a cleaner, a
    // restore that skipped large files.
    const packs: string[] = [];
    for await (const file of fs.glob(
      path.join(directory, "reader", "**", "objects", "pack", "pack-*"),
    ))
      packs.push(file);
    expect(packs.length).toBeGreaterThan(0);
    for (const file of packs) await fs.rm(file, { force: true });
    // Later: no Git process still holds the removed files open.
    for await (const cache of fs.glob(
      path.join(directory, "reader", "**", "*.git"),
    ))
      closeObjectReaders(cache);
    await reader.withOrigin(TENANT, PROJECT, async (origin) => {
      expect((await origin.readObject(large)).type).toBe("commit");
      const target = path.join(directory, "after");
      await fs.mkdir(target);
      await git(target, ["init", "--quiet"]);
      await origin.send({ repoPath: target, commit: large });
      await git(target, ["update-ref", "refs/heads/main", large]);
      await git(target, ["fsck", "--connectivity-only"]);
    });
  });

  it("refuses to read into memory an object larger than its reader allows, before reading it", async () => {
    const { large } = await mixedHistory();
    for (const origin of ["store", "disk"] as const) {
      const remote: RemoteBackend =
        origin === "store"
          ? backend("reader-cap")
          : new FsRemoteBackend(path.join(directory, "disk-origins"));
      if (origin === "disk") {
        const manager = new ProjectManager(
          new FsBackend(path.join(directory, "disk-projects")),
          remote,
        );
        const repo = await manager.create(TENANT, PROJECT, { name: "disk" });
        await repo.writeFile("big.bin", "x".repeat(300_000));
        await repo.commit("Big", AUTHOR);
        await push({ dev: repo, remote, tenantId: TENANT, projectId: PROJECT });
        await repo.dispose();
      }
      await remote.withOrigin(TENANT, PROJECT, async (held) => {
        const tip = await held.resolveRef("refs/heads/main");
        expect(tip).toMatch(/^[0-9a-f]{40}$/);
        // The commit itself is small and is read; a limit below its size
        // refuses it, by a name its caller can tell apart.
        expect((await held.readObject(tip ?? "")).type).toBe("commit");
        await expect(
          held.readObject(tip ?? "", { maxBytes: 8 }),
        ).rejects.toBeInstanceOf(ObjectTooLargeError);
      });
      // A draft asks before it reads: a file over the limit is refused
      // with the file's name, not after it was loaded.
      const draft = new OriginDraftRepo({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: null,
        remote,
        cache: new GitObjectCache(),
      });
      const file = origin === "store" ? "data/1/1.txt" : "big.bin";
      await expect(
        draft.readBlobAtRef("refs/heads/main", file, { maxBytes: 3 }),
      ).rejects.toThrow(
        `Project file '${file}' exceeds the 3-byte snapshot limit`,
      );
      expect(
        (await draft.readBlobAtRef("refs/heads/main", file))?.byteLength,
      ).toBeGreaterThan(3);
    }
    expect(large).toMatch(/^[0-9a-f]{40}$/);
  });

  it("clears what a stopped process left in the cache and in the store, and nothing in use", async () => {
    const hoursAgo = (hours: number) =>
      new Date(Date.now() - hours * 3_600_000);
    // In the store: parts of two uploads that never got a description,
    // one long abandoned and one that began a moment ago.
    const base = `${TENANT}/${PROJECT}`;
    const id = (began: Date) =>
      `${began.getTime().toString(36)}-11111111-2222-4333-8444-555555555555`;
    const abandoned = `${base}/pack-parts/${id(hoursAgo(9))}/000000`;
    const underWay = `${base}/pack-parts/${id(new Date())}/000000`;
    await store.put(abandoned, new Uint8Array([1]));
    await store.put(underWay, new Uint8Array([1]));
    // The first large save to this origin from this process clears them.
    const { packed } = await mixedHistory();
    expect(await store.has(abandoned)).toBe(false);
    expect(await store.has(underWay)).toBe(true);
    expect((await store.list(`${base}/pack-parts/`)).length).toBeGreaterThan(1);

    // On disk: scratch and a temporary pack from a transfer that died,
    // in a cache this process has not worked in yet.
    const reader = backend("sweeper");
    await reader.withOrigin(TENANT, PROJECT, (origin) =>
      origin.readObject(packed),
    );
    const caches: string[] = [];
    for await (const found of fs.glob(
      path.join(directory, "sweeper", "**", "*.git"),
    ))
      caches.push(found);
    const cache = caches[0] ?? "";
    const leftovers = {
      staleScratch: path.join(cache, "incoming-stale"),
      freshScratch: path.join(cache, "incoming-fresh"),
      stalePack: path.join(cache, "objects", "pack", "tmp_pack_stale"),
      freshPack: path.join(cache, "objects", "pack", "tmp_pack_fresh"),
    };
    await fs.mkdir(leftovers.staleScratch);
    await fs.mkdir(leftovers.freshScratch);
    await fs.writeFile(leftovers.stalePack, "half a pack");
    await fs.writeFile(leftovers.freshPack, "half a pack");
    for (const stale of [leftovers.staleScratch, leftovers.stalePack])
      await fs.utimes(stale, hoursAgo(9), hoursAgo(9));
    // The cache is next asked to lend a history to a copy.
    const manager = new ProjectManager(
      new FsBackend(path.join(directory, "sweeper-projects")),
      reader,
    );
    const repo = await manager.openOrigin({
      tenantId: TENANT,
      projectId: PROJECT,
      refs: ["refs/heads/main"],
    });
    await repo.dispose();
    const present = async (file: string) =>
      fs.access(file).then(
        () => true,
        () => false,
      );
    expect({
      staleScratch: await present(leftovers.staleScratch),
      freshScratch: await present(leftovers.freshScratch),
      stalePack: await present(leftovers.stalePack),
      freshPack: await present(leftovers.freshPack),
    }).toEqual({
      staleScratch: false,
      freshScratch: true,
      stalePack: false,
      freshPack: true,
    });
  });

  it("says which object is missing when the store has lost one", async () => {
    const { small } = await mixedHistory();
    const tree = (
      await backend("writer").withOrigin(TENANT, PROJECT, (origin) =>
        origin.readObject(small),
      )
    ).data;
    const treeId = /^tree ([0-9a-f]{40})/.exec(
      new TextDecoder().decode(tree),
    )?.[1];
    await store.delete(`${TENANT}/${PROJECT}/objects/${treeId}`);
    const target = path.join(directory, "target");
    await fs.mkdir(target);
    await git(target, ["init", "--quiet"]);
    await expect(
      backend("fresh").withOrigin(TENANT, PROJECT, (origin) =>
        origin.send({ repoPath: target, commit: small }),
      ),
    ).rejects.toThrow(`is missing object ${treeId}`);
  });
});

describe("a host that keeps projects without an origin", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-nested-"));
  });

  afterEach(async () => {
    await closeOrigins();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("keeps members' copies and caches out of the project's own copy", async () => {
    const manager = new ProjectManager(new FsBackend(directory));
    const repo = await manager.create(TENANT, PROJECT, { name: "shared" });
    // A member's copy and a cache live under the project's folder.
    const draft = await manager.openDraft({
      tenantId: TENANT,
      projectId: PROJECT,
      externalUserId: "alice",
    });
    await draft.dispose();
    const cache = await manager.draftStoreFolder({
      tenantId: TENANT,
      projectId: PROJECT,
      externalUserId: "alice",
    });
    await fs.writeFile(path.join(cache ?? directory, "note.md"), "cached\n");
    await repo.writeFile("src/index.ts", "export {};\n");
    const sha = await repo.commit("Add a file", AUTHOR);
    const files = await repo.listFilesAtRef(sha);
    expect(files).toContain("src/index.ts");
    expect(files.filter((file) => /^(dev|cache)\//.test(file))).toEqual([]);
    expect((await repo.status()).dirty).toBe(false);
    await repo.dispose();
  });
});

describe("Git in a repository Work manages runs with Work's environment, not the machine's", () => {
  let directory: string;
  let saved: Record<string, string | undefined>;
  const ran = (name: string) =>
    fs.access(path.join(directory, name)).then(
      () => true,
      () => false,
    );

  beforeEach(async () => {
    directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-env-")),
    );
    // The service account's Git: a filter every checkout must run, and a
    // hook on every checkout, as a machine with large-file storage
    // installed for everyone has.
    const hooks = path.join(directory, "hooks");
    await fs.mkdir(hooks);
    await fs.writeFile(
      path.join(hooks, "post-checkout"),
      `#!/bin/sh\ntouch ${JSON.stringify(path.join(directory, "hook-ran"))}\n`,
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(hooks, "reference-transaction"),
      `#!/bin/sh\ntouch ${JSON.stringify(path.join(directory, "hook-ran"))}\n`,
      { mode: 0o755 },
    );
    const filter = path.join(directory, "filter.sh");
    await fs.writeFile(
      filter,
      `#!/bin/sh\ntouch ${JSON.stringify(path.join(directory, "filter-ran"))}\ncat\n`,
      { mode: 0o755 },
    );
    const config = path.join(directory, "gitconfig");
    await fs.writeFile(
      config,
      [
        '[filter "machine"]',
        `\tsmudge = ${filter}`,
        `\tclean = ${filter}`,
        "\trequired = true",
        "[core]",
        `\thooksPath = ${hooks}`,
        "",
      ].join("\n"),
    );
    saved = {
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_DIR: process.env.GIT_DIR,
    };
    process.env.GIT_CONFIG_GLOBAL = config;
  });

  afterEach(async () => {
    await closeOrigins();
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** A repository an agent wrote: every file asks for the machine's filter. */
  const agentRepository = async () => {
    const work = path.join(directory, "agent");
    await fs.mkdir(work);
    // Made with nothing of the machine's, as a sandbox makes it.
    const plain = (args: readonly string[]) =>
      nativeGit(work, [...person, ...args], undefined, { managed: true });
    await plain(["init", "--quiet", "--initial-branch=main"]);
    await fs.writeFile(path.join(work, ".gitattributes"), "* filter=machine\n");
    await fs.writeFile(path.join(work, "data.txt"), "data\n");
    await plain(["add", "-A"]);
    await plain(["commit", "--quiet", "-m", "Ask for the filter"]);
    return work;
  };

  it("runs neither the machine's filter nor its hooks for a checkout", async () => {
    const upstream = await agentRepository();
    expect(await ran("filter-ran")).toBe(false);
    const manager = new ProjectManager(
      new FsBackend(path.join(directory, "projects")),
      new FsRemoteBackend(path.join(directory, "origins")),
    );
    const repo = await manager.create(TENANT, PROJECT, {
      name: "attached",
      cloneFrom: { url: upstream },
    });
    await repo.dispose();
    await manager.setSessionBase({
      tenantId: TENANT,
      projectId: PROJECT,
      sessionId: SESSION,
      commit: await manager.mainCommit({
        tenantId: TENANT,
        projectId: PROJECT,
      }),
      history: "none",
    });
    const args = { tenantId: TENANT, projectId: PROJECT, sessionId: SESSION };
    // Read and saved in the chat's repository: where a filter or a hook
    // would have run.
    expect(await sessionFile({ manager, args, path: "data.txt" })).toBe(
      "data\n",
    );
    await saveSession({
      manager,
      args,
      base: await manager.mainCommit({ tenantId: TENANT, projectId: PROJECT }),
      work: { files: { "data.txt": "changed\n" } },
    });
    expect(await sessionFile({ manager, args, path: "data.txt" })).toBe(
      "changed\n",
    );
    expect({
      filter: await ran("filter-ran"),
      hook: await ran("hook-ran"),
    }).toEqual({ filter: false, hook: false });
  });

  it("leaves a person's own folder its filter and its hooks", async () => {
    const upstream = await agentRepository();
    const own = path.join(directory, "own");
    await fs.mkdir(own);
    await nativeGit(own, ["init", "--quiet", "--initial-branch=main"]);
    await nativeGit(own, ["fetch", "--quiet", upstream, "main"]);
    await nativeGit(own, ["checkout", "--quiet", "FETCH_HEAD"]);
    expect({
      filter: await ran("filter-ran"),
      hook: await ran("hook-ran"),
    }).toEqual({ filter: true, hook: true });
  });

  it("is not pointed at another repository by an inherited variable", async () => {
    const upstream = await agentRepository();
    const backend = new FsBackend(path.join(directory, "projects"));
    const repoPath = await backend.initProject(TENANT, PROJECT);
    process.env.GIT_DIR = path.join(upstream, ".git");
    // In a managed repository the variable is not inherited: the copy is
    // empty, whatever `GIT_DIR` names.
    await expect(
      nativeGit(repoPath, ["rev-parse", "--verify", "HEAD"]),
    ).rejects.toThrow();
    expect(await git(repoPath, ["rev-parse", "--absolute-git-dir"])).toBe(
      path.join(await fs.realpath(repoPath), ".git"),
    );
  });
});

describe("a tree too wide for one buffer", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-wide-"));
  });

  afterEach(async () => {
    await closeOrigins();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("lists more than 32 MiB of paths at a commit", async () => {
    const work = path.join(directory, "repo");
    await fs.mkdir(work);
    await git(work, ["init", "--quiet", "--initial-branch=main"]);
    // 150,000 paths of 240 characters: about 44 MiB as `ls-tree` prints
    // them, past what one buffered command may return.
    const count = 150_000;
    const long = "x".repeat(200);
    async function* stream(): AsyncGenerator<Uint8Array> {
      const encode = (text: string) => new TextEncoder().encode(text);
      yield encode("blob\nmark :1\ndata 5\nsame\n\n");
      yield encode(
        "commit refs/heads/main\ncommitter Person <person@example.test> 1700000000 +0000\ndata 5\nwide\n",
      );
      for (let start = 0; start < count; start += 5_000) {
        const lines: string[] = [];
        for (let index = start; index < Math.min(count, start + 5_000); index++)
          lines.push(
            `M 100644 :1 dir-${String(index % 300).padStart(3, "0")}/${long}-${String(index).padStart(8, "0")}.txt\n`,
          );
        yield encode(lines.join(""));
      }
      yield encode("\n");
    }
    await nativeGitStream({
      cwd: work,
      args: ["fast-import", "--quiet"],
      input: stream(),
    });
    const repo = new NativeProjectRepo("wide", work, async () => {});
    const blobs = await repo.listBlobsAtRef("refs/heads/main");
    expect(blobs).toHaveLength(count);
    expect(
      blobs.reduce((bytes, blob) => bytes + blob.path.length + 54, 0),
    ).toBeGreaterThan(32 * 1024 * 1024);
    expect(
      await repo.listFilesAtRef("refs/heads/main", { prefix: "dir-007/" }),
    ).toHaveLength(count / 300);
  }, 120_000);
});

/**
 * Opt-in, with the large-history test (`WORK_TEST_LARGE_HISTORY=1`): a
 * working tree of 40,000 files through the commands whose cost follows the
 * tree, which a 60-second budget used to stop part way on a large
 * repository.
 */
describe.skipIf(process.env.WORK_TEST_LARGE_HISTORY !== "1")(
  "a working tree of tens of thousands of files",
  () => {
    let directory: string;

    beforeEach(async () => {
      directory = await fs.realpath(
        await fs.mkdtemp(
          path.join(
            process.env.WORK_TEST_LARGE_HISTORY_DIR ?? os.tmpdir(),
            "catamorphic-wide-tree-",
          ),
        ),
      );
    });

    afterEach(async () => {
      await closeOrigins();
      await fs.rm(directory, { recursive: true, force: true });
    });

    it(
      "is checked out, listed, saved and moved to a new base",
      async () => {
        const files = 40_000;
        const upstream = path.join(directory, "upstream.git");
        await fs.mkdir(upstream);
        await git(upstream, [
          "init",
          "--quiet",
          "--bare",
          "--initial-branch=main",
        ]);
        const encode = (text: string) => new TextEncoder().encode(text);
        const who = "committer Person <person@example.test> 1700000000 +0000\n";
        async function* history(): AsyncGenerator<Uint8Array> {
          yield encode(`commit refs/heads/main\nmark :1\n${who}data 5\nwide\n`);
          for (let start = 0; start < files; start += 2_000) {
            const lines: string[] = [];
            for (let index = start; index < start + 2_000; index++) {
              const body = `export const value${index} = ${index};\n`.repeat(
                20,
              );
              lines.push(
                `M 100644 inline src/pkg-${index % 400}/file-${index}.ts\ndata ${body.length}\n${body}\n`,
              );
            }
            yield encode(lines.join(""));
          }
          yield encode("\n");
          // The repository moves on: what the chat is later rebased onto.
          yield encode(
            `commit refs/heads/main\nmark :2\n${who}data 6\nlater\nfrom :1\nM 100644 inline LATER.md\ndata 6\nlater\n\n`,
          );
          yield encode(
            `commit refs/heads/feature\n${who}data 8\nfeature\nfrom :1\nM 100644 inline FEATURE.md\ndata 8\nfeature\n\n`,
          );
        }
        await nativeGitStream({
          cwd: upstream,
          args: ["fast-import", "--quiet"],
          input: history(),
        });
        const first = await git(upstream, ["rev-parse", "main~1"]);
        const later = await git(upstream, ["rev-parse", "main"]);
        await git(upstream, ["update-ref", "refs/heads/main", first]);

        const manager = new ProjectManager(
          new FsBackend(path.join(directory, "projects")),
          new FsRemoteBackend(path.join(directory, "origins")),
        );
        const timed = async <T>(name: string, work: () => Promise<T>) => {
          const started = performance.now();
          const result = await work();
          timings[name] = Math.round(performance.now() - started);
          return result;
        };
        const timings: Record<string, number> = {};
        const args = {
          tenantId: TENANT,
          projectId: PROJECT,
          sessionId: SESSION,
        };
        await timed("attach", async () =>
          (
            await manager.create(TENANT, PROJECT, {
              name: "wide",
              cloneFrom: { url: upstream },
            })
          ).dispose(),
        );
        const mirrorPath = manager.mirrorPath(args) ?? "";
        const pin = `refs/sessions/${SESSION}`;
        const { commit: base } = await pinInMirror({
          keep: async () => {},
          mirrorPath,
          url: upstream,
          ref: "feature",
          pin,
          history: "none",
        });
        await timed("deliver", () =>
          manager.setSessionBase({
            ...args,
            pin,
            commit: base,
            history: "none",
          }),
        );
        const listed = await timed("list", () =>
          manager.openSessionRepository(args).then(async (chat) => {
            try {
              return (
                await git(chat.repoPath, [
                  "ls-tree",
                  "-r",
                  "--name-only",
                  chat.checkpoint ?? "",
                ])
              ).split("\n");
            } finally {
              await chat.dispose();
            }
          }),
        );
        expect(listed.length).toBe(files + 1);
        await timed("save", () =>
          saveSession({
            manager,
            args,
            base,
            message: "Save the workspace",
            author: AUTHOR,
            work: { files: { "src/pkg-7/new.ts": "export {};\n" } },
          }),
        );
        // The repository's main moved; the chat's work is replayed onto it.
        await git(upstream, ["update-ref", "refs/heads/main", later]);
        const { commit: to } = await pinInMirror({
          keep: async () => {},
          mirrorPath,
          url: upstream,
          ref: "main",
          pin: `refs/sessions/${SESSION}-move`,
          history: "none",
        });
        const moved = await timed("move", () =>
          manager.moveSessionBase({
            ...args,
            pin: `refs/sessions/${SESSION}-move`,
            from: base,
            to,
            update: "rebase",
            author: AUTHOR,
            history: "none",
          }),
        );
        expect(moved.status).toBe("moved");
        const read = (file: string) =>
          sessionFile({ manager, args, path: file });
        expect(await read("LATER.md")).toBe("later\n");
        // The old base's own commit is not the chat's work: it stayed behind.
        expect(await read("FEATURE.md")).toBeNull();
        expect(await read("src/pkg-7/new.ts")).toBe("export {};\n");
        console.log(`wide-tree ${JSON.stringify({ files, ms: timings })}`);
      },
      30 * 60_000,
    );
  },
);
