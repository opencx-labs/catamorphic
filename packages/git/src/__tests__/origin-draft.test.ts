import nodeFs, { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { draftRef } from "@catamorphic/workflow/project-layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapObject } from "../git-object-codec.js";
import { push } from "../git-sync.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import {
  DraftBinaryResolutionError,
  DraftIgnoredPathError,
  DraftRefNotAllowedError,
  DraftsUnsupportedError,
  FsBackend,
  FsRemoteBackend,
  InvalidBaseError,
  InvalidRefNameError,
  isValidRefName,
  NoDraftError,
  ObjectNotFoundError,
  OriginDraftRepo,
  PROGRAM_READER_ID,
  PreconditionFailedError,
  ProjectManager,
  RefMovedError,
  type RemoteBackend,
  refreshPublished,
} from "../index.js";
import { nativeGit, nativeGitBytes } from "../native-git.js";
import {
  ObjectRemoteBackend,
  probeConditionalWrites,
} from "../object-remote-backend.js";
import type { ObjectStore } from "../object-store.js";
import {
  GitObjectCache,
  OriginObjects,
  parseTree,
  serializeTree,
} from "../origin-objects.js";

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

/** An origin whose read of an object fails with what `fail` answers. */
function failingReads(
  origin: RemoteBackend,
  fail: (sha: string) => Error | null,
): RemoteBackend {
  return new Proxy(origin, {
    get(backend, key) {
      if (key !== "withOrigin") {
        const value = Reflect.get(backend, key, backend);
        return typeof value === "function" ? value.bind(backend) : value;
      }
      const withOrigin: RemoteBackend["withOrigin"] = (
        tenantId,
        projectId,
        fn,
      ) =>
        backend.withOrigin(tenantId, projectId, (repo) =>
          fn(
            new Proxy(repo, {
              get(inner, name) {
                if (name === "readObject") {
                  const readObject: typeof inner.readObject = async (
                    sha,
                    options,
                  ) => {
                    const error = fail(sha);
                    if (error) throw error;
                    return inner.readObject(sha, options);
                  };
                  return readObject;
                }
                const value = Reflect.get(inner, name, inner);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            }),
          ),
        );
      return withOrigin;
    },
  });
}

/** A folder for an object-store origin's packs on this machine. */
const originCache = () => mkdtempSync(join(tmpdir(), "work-origin-cache-"));

const TENANT = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const bytes = (text: string) => new TextEncoder().encode(text);

describe("tree serialization", () => {
  it("orders and encodes entries exactly as git does", async () => {
    const blob = wrapObject({ type: "blob", data: bytes("x") }).sha;
    const tree = wrapObject({ type: "tree", data: new Uint8Array() }).sha;
    const entries = [
      { mode: "100644", name: "a.b", oid: blob },
      { mode: "40000", name: "a", oid: tree },
      { mode: "100755", name: "a-b", oid: blob },
      { mode: "120000", name: "link", oid: blob },
      { mode: "100644", name: "A", oid: blob },
    ];
    const ours = wrapObject({
      type: "tree",
      data: serializeTree(
        entries.map((entry) => ({ ...entry, nameBytes: bytes(entry.name) })),
      ),
    });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tree-order-"));
    try {
      await nativeGit(dir, ["init", "--quiet"]);
      // Git sorts the entries itself: the same tree must come out.
      const theirs = new TextDecoder()
        .decode(
          await nativeGitBytes(
            dir,
            ["mktree", "--missing"],
            new TextEncoder().encode(
              entries
                .map(
                  (entry) =>
                    `${entry.mode === "40000" ? "040000 tree" : `${entry.mode} blob`} ${entry.oid}\t${entry.name}\n`,
                )
                .join(""),
            ),
          ),
        )
        .trim();
      expect(ours.sha).toBe(theirs);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps names that are not UTF-8 byte for byte", () => {
    const blob = wrapObject({ type: "blob", data: bytes("x") }).sha;
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    const data = serializeTree([
      { mode: "100644", name: "ignored", nameBytes: latin1, oid: blob },
    ]);
    const [entry] = parseTree(data);
    expect(entry?.nameBytes).toEqual(latin1);
    expect(serializeTree(parseTree(data))).toEqual(data);
  });
});

describe("ref names", () => {
  it("follows git's rules", () => {
    for (const ok of ["main", "refs/heads/main", "work/a-b_c", "v1.0"])
      expect(isValidRefName(ok), ok).toBe(true);
    for (const bad of [
      "",
      "../work/drafts/bob",
      "refs/heads/../work/drafts/bob",
      "refs//heads",
      ".hidden",
      "refs/heads/.x",
      "a/",
      "a.",
      "main@{1}",
      "@",
      "a b",
      "a~1",
      "a^",
      "a:b",
      "a?",
      "a*",
      "a[",
      "a\\b",
      "x.lock",
      "a\u0001b",
    ])
      expect(isValidRefName(bad), bad).toBe(false);
  });
});

describe("store conformance probe", () => {
  it("passes a store that enforces conditional writes", async () => {
    expect(
      await probeConditionalWrites({
        store: new InMemoryObjectStore(),
        key: "conformance/x",
      }),
    ).toBeNull();
  });

  it("refuses drafts on a store that ignores If-Match on deletes", async () => {
    const inner = new InMemoryObjectStore();
    const lax: ObjectStore = {
      get: (key) => inner.get(key),
      has: (key) => inner.has(key),
      put: (key, data, opts) => inner.put(key, data, opts),
      list: (prefix) => inner.list(prefix),
      entries: (prefix) => inner.entries(prefix),
      delete: (key) => inner.delete(key),
      deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
    };
    expect(
      await probeConditionalWrites({ store: lax, key: "conformance/x" }),
    ).toContain("If-Match on deletes");
    expect(await inner.has("conformance/x")).toBe(false);
    const manager = new ProjectManager(
      new FsBackend(await fs.mkdtemp(path.join(os.tmpdir(), "lax-"))),
      newOrigin({ store: lax, cachePath: originCache() }),
    );
    await expect(
      manager.openDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: "alice",
      }),
    ).rejects.toBeInstanceOf(DraftsUnsupportedError);
  });

  it("probes again after a probe that could not run", async () => {
    const inner = new InMemoryObjectStore();
    let failures = 1;
    const flaky: ObjectStore = {
      get: (key) => inner.get(key),
      has: (key) => inner.has(key),
      put: async (key, data, opts) => {
        if (failures-- > 0) throw new Error("store unreachable");
        return inner.put(key, data, opts);
      },
      list: (prefix) => inner.list(prefix),
      entries: (prefix) => inner.entries(prefix),
      delete: (key, opts) => inner.delete(key, opts),
      deleteIfOlder: (key, before) => inner.deleteIfOlder(key, before),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
    };
    const manager = new ProjectManager(
      new FsBackend(await fs.mkdtemp(path.join(os.tmpdir(), "flaky-"))),
      newOrigin({ store: flaky, cachePath: originCache() }),
    );
    await expect(manager.draftSupport()).rejects.toThrow("store unreachable");
    expect(await manager.draftSupport()).toEqual({ supported: true });
  });

  it("the in-memory store refuses a stale conditional delete", async () => {
    const store = new InMemoryObjectStore();
    await store.put("k", bytes("v"));
    await expect(
      store.delete("k", { ifMatch: '"nope"' }),
    ).rejects.toBeInstanceOf(PreconditionFailedError);
  });
});

for (const [label, makeOrigin] of [
  [
    "object store",
    () =>
      newOrigin({
        store: new InMemoryObjectStore(),
        cachePath: originCache(),
      }),
  ],
  [
    "bare repository",
    (dir: string) => new FsRemoteBackend(path.join(dir, "origin")),
  ],
] as const) {
  describe(`OriginDraftRepo over a ${label}`, () => {
    let dir: string;
    let origin: RemoteBackend;
    let manager: ProjectManager;

    const draft = async (externalUserId = "alice") => {
      const opened = await manager.openDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId,
      });
      if (!(opened instanceof OriginDraftRepo)) throw new Error("Not a draft");
      return opened;
    };
    const publish = async (member: string, message: string) =>
      (await draft(member)).publish({
        message,
        author: { name: member, email: `${member}@test.dev` },
      });

    /** Publish a commit on main that makes `file` executable. */
    const publishExecutable = async (file: string) => {
      const seed = await manager.openOrigin({
        tenantId: TENANT,
        projectId: PROJECT,
        refs: ["refs/heads/main"],
      });
      try {
        const git = (args: readonly string[]) =>
          nativeGit(seed.repoPath, args).then((output) => output.trim());
        await git(["read-tree", "refs/heads/main"]);
        const [, , blob] = (
          await git(["ls-tree", "refs/heads/main", "--", file])
        ).split(/\s+/);
        await nativeGitBytes(
          seed.repoPath,
          ["update-index", "--index-info"],
          new TextEncoder().encode(`100755 ${blob}\t${file}\n`),
        );
        const tree = await git(["write-tree"]);
        const sha = await git([
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@test.dev",
          "commit-tree",
          tree,
          "-p",
          "refs/heads/main",
          "-m",
          "Executable",
        ]);
        await push({
          dev: seed,
          remote: origin,
          tenantId: TENANT,
          projectId: PROJECT,
          localSha: sha,
        });
      } finally {
        await seed.dispose();
      }
    };

    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "origin-draft-"));
      origin = makeOrigin(dir);
      manager = new ProjectManager(
        new FsBackend(path.join(dir, "copies")),
        origin,
      );
      const created = await manager.create(TENANT, PROJECT, {
        name: "drafts",
        initialFiles: {
          "bin/run.sh": "#!/bin/sh\n",
          "docs/a.md": "a",
          "docs/nested/b.md": "b",
          "docs/lines.md": "one\ntwo\nthree\nfour\nfive\n",
        },
      });
      await created.dispose();
    });

    afterEach(async () => {
      await closeOrigins();
      vi.useRealTimers();
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("writes valid git objects a real checkout reads back", async () => {
      const alice = await draft();
      await alice.write({
        changes: [
          { path: "docs/a.md", content: "a2" },
          { path: "docs/nested/deeper/c.md", content: "c" },
          { path: "docs/nested/b.md", delete: true },
          { path: "./src//index.ts", content: "export {};\n" },
        ],
        message: "Edit docs",
      });
      const files = await alice.readAllFiles();
      expect(files["docs/a.md"]).toBe("a2");
      expect(files["docs/nested/deeper/c.md"]).toBe("c");
      expect(files["src/index.ts"]).toBe("export {};\n");
      expect(files["docs/nested/b.md"]).toBeUndefined();
      expect((await publish("alice", "Edit docs")).status).toBe("deployed");
      const published = await manager.openOrigin({
        tenantId: TENANT,
        projectId: PROJECT,
        refs: ["refs/heads/main"],
      });
      try {
        expect(await published.readAllFilesAtRef("refs/heads/main")).toEqual(
          files,
        );
        // The Git program reads every object back, and the commit's message.
        await nativeGit(published.repoPath, ["fsck", "--strict"]);
        expect(
          (
            await nativeGit(published.repoPath, [
              "show",
              "-s",
              "--format=%B",
              "refs/heads/main",
            ])
          ).trim(),
        ).toBe("Edit docs");
      } finally {
        await published.dispose();
      }
    });

    it("keeps a file's mode when its content changes", async () => {
      await publishExecutable("bin/run.sh");
      const alice = await draft();
      await alice.writeFile("bin/run.sh", "#!/bin/sh\necho hi\n");
      const tip = await alice.resolveRef("HEAD");
      const mode = await origin.withOrigin(TENANT, PROJECT, async (repo) => {
        const objects = new OriginObjects(repo, new GitObjectCache());
        return (
          await objects.entry((await objects.commit(tip)).tree, "bin/run.sh")
        )?.mode;
      });
      expect(mode).toBe("100755");
    });

    it("refuses unsafe paths and reports filesystem-like errors", async () => {
      const alice = await draft();
      await expect(alice.writeFile(".git/config", "x")).rejects.toThrow(".git");
      await expect(alice.writeFile("../escape", "x")).rejects.toThrow(
        "traversal",
      );
      await expect(
        alice.writeFile("/.work/roles/admin.json", "{}"),
      ).rejects.toThrow("Absolute paths not allowed");
      await expect(alice.writeFile("docs/a.md/x", "x")).rejects.toMatchObject({
        code: "ENOTDIR",
      });
      await expect(alice.writeFile("docs", "x")).rejects.toMatchObject({
        code: "EISDIR",
      });
      await expect(alice.deleteFile("missing.md")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(alice.readFile("missing.md")).rejects.toMatchObject({
        code: "ENOENT",
      });
      // Nothing above created a draft.
      await origin.withOrigin(TENANT, PROJECT, async (repo) =>
        expect(await repo.resolveRef(draftRef("alice"))).toBeNull(),
      );
    });

    it("keeps ignored paths out of the program, as a checkout commit did", async () => {
      const alice = await draft();
      await expect(
        alice.writeFile(".work/app-data/store/notes.md", "x"),
      ).rejects.toBeInstanceOf(DraftIgnoredPathError);
      await expect(
        alice.writeFile("web/node_modules/x/index.js", "x"),
      ).rejects.toBeInstanceOf(DraftIgnoredPathError);
      await alice.write({
        changes: [
          { path: ".work/app-data/store/notes.md", content: "x" },
          { path: "kept.md", content: "kept" },
          { path: "never-there.md", delete: true },
        ],
        skipIgnored: true,
        skipMissingDeletes: true,
      });
      const files = await alice.readAllFiles();
      expect(files["kept.md"]).toBe("kept");
      expect(files[".work/app-data/store/notes.md"]).toBeUndefined();
    });

    it("keeps a saved workspace's modes and links, and never writes through a link (ADR 0343)", async () => {
      const alice = await draft();
      const binary = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
      const tip = await alice.write({
        changes: [
          { path: "data.bin", content: binary },
          { path: "tool.sh", content: "#!/bin/sh\n", mode: "100755" },
          { path: "link", content: "docs/a.md", mode: "120000" },
          { path: "out", content: "/etc", mode: "120000" },
        ],
        replaceLinks: true,
      });
      if (!tip) throw new Error("expected a draft commit");
      const modes = async (commit: string) =>
        origin.withOrigin(TENANT, PROJECT, async (repo) => {
          const objects = new OriginObjects(repo, new GitObjectCache());
          const files = await objects.files(
            (await objects.commit(commit)).tree,
          );
          return Object.fromEntries(
            [...files].map(([file, entry]) => [file, entry.mode]),
          );
        });
      expect(await modes(tip)).toMatchObject({
        "data.bin": "100644",
        "tool.sh": "100755",
        link: "120000",
        out: "120000",
        "bin/run.sh": "100644",
      });
      expect(await alice.readFileBytes("data.bin")).toEqual(binary);
      expect(
        new TextDecoder().decode(
          (await alice.readBlobAtRef("HEAD", "link")) ?? new Uint8Array(),
        ),
      ).toBe("docs/a.md");
      // Content alone keeps the mode a file had.
      await alice.writeFile("tool.sh", "#!/bin/sh\necho\n");
      expect((await modes(await alice.resolveRef()))["tool.sh"]).toBe("100755");

      // A path through a link is refused whoever asks, and a link itself is
      // changed only by a save.
      for (const replaceLinks of [false, true])
        await expect(
          alice.write({
            changes: [{ path: "out/passwd", content: "x" }],
            replaceLinks,
          }),
        ).rejects.toMatchObject({ code: "ELOOP" });
      await expect(alice.writeFile("link", "x")).rejects.toMatchObject({
        code: "ELOOP",
      });
      await expect(alice.deleteFile("link")).rejects.toMatchObject({
        code: "ELOOP",
      });

      // A save replaces and deletes links as entries, lets a folder take a
      // link's name, and a file an emptied folder's.
      const next = await alice.write({
        changes: [
          { path: "link", content: "now a file", mode: "100644" },
          { path: "out", delete: true },
          { path: "out/inside.md", content: "in" },
          { path: "docs/a.md", delete: true },
          { path: "docs/lines.md", delete: true },
          { path: "docs/nested/b.md", delete: true },
          { path: "docs", content: "a file now" },
        ],
        replaceLinks: true,
        skipMissingDeletes: true,
      });
      if (!next) throw new Error("expected a draft commit");
      expect(await modes(next)).toMatchObject({
        link: "100644",
        "out/inside.md": "100644",
        docs: "100644",
      });
      expect(await alice.readFile("docs")).toBe("a file now");
      expect(await alice.readFile("out/inside.md")).toBe("in");
      // A folder that keeps a file is never replaced.
      await expect(
        alice.write({
          changes: [
            { path: "out/inside.md", delete: true },
            { path: "bin", content: "x" },
          ],
          replaceLinks: true,
        }),
      ).rejects.toMatchObject({ code: "EISDIR" });
    });

    it("never resolves another member's draft or a session branch, however spelled", async () => {
      const bob = await draft("bob");
      await bob.writeFile("secret.md", "bob's");
      await origin.withOrigin(TENANT, PROJECT, (repo) =>
        repo.updateRef({
          ref: "refs/heads/sessions/s1",
          sha: "0".repeat(40),
        }),
      );
      const alice = await draft("alice");
      for (const ref of [
        draftRef("bob"),
        "../work/drafts/bob",
        "refs/heads/../work/drafts/bob",
        "refs/work/published/../../work/drafts/bob",
        "work/drafts/../../../refs/work/drafts/bob",
        "sessions/s1",
        "refs/heads/sessions/s1",
        "refs/work/published/sessions/s1",
        // A case-insensitive disk opens these as the private refs.
        "Sessions/s1",
        "refs/heads/SESSIONS/s1",
        "refs/work/Drafts/bob",
        "main@{1}",
        ".hidden",
        "refs/tags/v1",
      ]) {
        await expect(alice.resolveRef(ref), ref).rejects.toSatisfy(
          (error) =>
            error instanceof DraftRefNotAllowedError ||
            error instanceof InvalidRefNameError,
        );
        await expect(alice.readAllFilesAtRef(ref), ref).rejects.toBeTruthy();
        await expect(
          alice.diff({ base: "main", head: ref }),
          ref,
        ).rejects.toBeTruthy();
        await expect(alice.log({ ref }), ref).rejects.toBeTruthy();
        await expect(
          alice.readBlobAtRef(ref, "secret.md"),
          ref,
        ).rejects.toBeTruthy();
      }
      expect(await alice.readAllFilesAtRef("main")).not.toHaveProperty(
        "secret.md",
      );
    });

    it("reads one snapshot per open, including its own writes", async () => {
      const reader = await draft();
      expect(await reader.readFile("docs/a.md")).toBe("a");
      await (await draft()).writeFile("docs/a.md", "changed elsewhere");
      expect(await reader.readFile("docs/a.md")).toBe("a");
      await reader.writeFile("docs/mine.md", "mine");
      expect(await reader.readFile("docs/a.md")).toBe("changed elsewhere");
      expect(await (await draft()).readFile("docs/a.md")).toBe(
        "changed elsewhere",
      );
    });

    it("merges edits to different lines of one file in memory", async () => {
      await (await draft("alice")).writeFile(
        "docs/lines.md",
        "ONE\ntwo\nthree\nfour\nfive\n",
      );
      await (await draft("bob")).writeFile(
        "docs/lines.md",
        "one\ntwo\nthree\nfour\nFIVE\n",
      );
      expect((await publish("bob", "Bob")).status).toBe("deployed");
      expect((await publish("alice", "Alice")).status).toBe("deployed");
      expect(await (await draft("reader")).readFile("docs/lines.md")).toBe(
        "ONE\ntwo\nthree\nfour\nFIVE\n",
      );
    });

    it("reports a conflict on the same line and publishes nothing", async () => {
      await (await draft("alice")).writeFile("docs/lines.md", "one\nALICE\n");
      await (await draft("bob")).writeFile("docs/lines.md", "one\nBOB\n");
      await publish("bob", "Bob");
      const result = await publish("alice", "Alice");
      expect(result.status).toBe("conflict");
      expect(result.conflicts).toEqual([
        {
          path: "docs/lines.md",
          base: "one\ntwo\nthree\nfour\nfive\n",
          ours: "one\nALICE\n",
          theirs: "one\nBOB\n",
        },
      ]);
      const alice = await draft("alice");
      await expect(
        alice.resolveConflicts({ resolutions: {}, message: "Resolve" }),
      ).rejects.toThrow("docs/lines.md");
      await alice.resolveConflicts({
        resolutions: { "docs/lines.md": "one\nBOTH\n" },
        message: "Resolve",
      });
      expect((await publish("alice", "Alice")).status).toBe("deployed");
      expect(await (await draft("reader")).readFile("docs/lines.md")).toBe(
        "one\nBOTH\n",
      );
    });

    it("publishes nothing when the merge leaves main as it is", async () => {
      await (await draft("alice")).writeFile("docs/a.md", "same");
      await (await draft("bob")).writeFile("docs/a.md", "same");
      await publish("bob", "Bob");
      const before = await (await draft("reader")).resolveRef("main");
      expect((await publish("alice", "Alice")).status).toBe(
        "nothing-to-deploy",
      );
      expect(await (await draft("reader")).resolveRef("main")).toBe(before);
    });

    it("finds the merge base by the commit graph, not by clocks", async () => {
      // Bob's commit carries a clock earlier than its own parent's.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2001-01-01T00:00:00Z"));
      await (await draft("bob")).writeFile("bob.md", "bob");
      await publish("bob", "Bob");
      vi.useRealTimers();
      await (await draft("alice")).writeFile("alice.md", "alice");
      await (await draft("carol")).writeFile("carol.md", "carol");
      await publish("carol", "Carol");
      expect(await (await draft("alice")).status()).toMatchObject({
        modifiedFiles: ["alice.md"],
        ahead: 1,
        behind: 1,
      });
    });

    it("merges files published from an older base, and reports conflicts", async () => {
      const base = await (await draft("reader")).resolveRef("main");
      await (await draft("bob")).writeFile(
        "docs/lines.md",
        "one\ntwo\nthree\nfour\nBOB\n",
      );
      await publish("bob", "Bob");
      const clean = await manager.publishFiles({
        tenantId: TENANT,
        projectId: PROJECT,
        base,
        files: { "docs/lines.md": "DESK\ntwo\nthree\nfour\nfive\n" },
        message: "Desktop",
        author: { name: "d", email: "d@test.dev" },
      });
      expect(clean.status).toBe("deployed");
      expect(await (await draft("reader")).readFile("docs/lines.md")).toBe(
        "DESK\ntwo\nthree\nfour\nBOB\n",
      );
      const conflict = await manager.publishFiles({
        tenantId: TENANT,
        projectId: PROJECT,
        base,
        files: { "docs/lines.md": "one\ntwo\nthree\nfour\nDESK\n" },
        message: "Desktop again",
        author: { name: "d", email: "d@test.dev" },
      });
      expect(conflict).toMatchObject({
        status: "conflict",
        conflicts: [expect.objectContaining({ path: "docs/lines.md" })],
      });
    });

    it("counts what each side lacks since the histories met", async () => {
      const alice = await draft("alice");
      await alice.writeFile("alice-1.md", "1");
      await alice.writeFile("alice-2.md", "2");
      await (await draft("bob")).writeFile("bob.md", "b");
      await publish("bob", "Bob");
      expect(await (await draft("alice")).status()).toMatchObject({
        dirty: true,
        ahead: 2,
        behind: 1,
        modifiedFiles: ["alice-1.md", "alice-2.md"],
      });
      expect((await (await draft("alice")).pull()).status).toBe("clean");
      expect(await (await draft("alice")).status()).toMatchObject({
        behind: 0,
        modifiedFiles: ["alice-1.md", "alice-2.md"],
      });
      expect(await (await draft("alice")).readFile("bob.md")).toBe("b");
    });

    it("never deletes a draft that moved since it was read", async () => {
      const alice = await draft();
      await alice.writeFile("one.md", "1");
      const read = await alice.resolveRef("HEAD");
      await alice.writeFile("two.md", "2");
      await origin.withOrigin(TENANT, PROJECT, async (repo) => {
        await expect(
          repo.deleteRef({ ref: draftRef("alice"), expected: read }),
        ).rejects.toBeInstanceOf(RefMovedError);
        expect(await repo.resolveRef(draftRef("alice"))).not.toBe(read);
      });
    });

    it("moves the draft with compare-and-swap under concurrent writers", async () => {
      const writers = await Promise.all(
        Array.from({ length: 5 }, () => draft()),
      );
      await Promise.all(
        writers.map((writer, i) => writer.writeFile(`w/${i}.md`, `${i}`)),
      );
      expect(await (await draft()).listFiles({ prefix: "w" })).toEqual([
        "w/0.md",
        "w/1.md",
        "w/2.md",
        "w/3.md",
        "w/4.md",
      ]);
    });

    it("reads only commit ids reachable from main or the member's own draft", async () => {
      const bob = await draft("bob");
      await bob.writeFile("secret.md", "bob's");
      const bobTip = await bob.resolveRef("HEAD");
      const alice = await draft("alice");
      await alice.writeFile("mine.md", "alice's");
      const aliceTip = await alice.resolveRef("HEAD");
      const main = await alice.resolveRef("main");
      const reader = await draft("alice");
      await expect(reader.resolveRef(bobTip)).rejects.toThrow("Unknown ref");
      expect(await reader.readAllFilesAtRef(bobTip)).toEqual({});
      expect(await reader.readBlobAtRef(bobTip, "secret.md")).toBeNull();
      expect(await reader.log({ ref: bobTip })).toEqual([]);
      expect(await reader.resolveRef(aliceTip)).toBe(aliceTip);
      expect(await reader.resolveRef(main)).toBe(main);
      // A tree or blob id is not a commit anyone may read.
      const tree = await origin.withOrigin(
        TENANT,
        PROJECT,
        async (repo) =>
          (await new OriginObjects(repo, new GitObjectCache()).commit(main))
            .tree,
      );
      await expect(reader.resolveRef(tree)).rejects.toThrow("Unknown ref");
    });

    it("throws a read that fails instead of answering that a commit is not there", async () => {
      const main = await (await draft()).resolveRef("main");
      // The origin as a replica sees it while a read of it fails: once for
      // the commit `main` names, then as it is.
      let failures = 1;
      const flaky = failingReads(origin, (sha) =>
        sha === main && failures-- > 0
          ? new Error("The store did not answer")
          : null,
      );
      const published = () =>
        new ProjectManager(
          new FsBackend(path.join(dir, "replica")),
          flaky,
        ).openPublished({ tenantId: TENANT, projectId: PROJECT });
      // Before: the failed read made the commit unreachable, so the program
      // at it read as empty and its manifest as absent.
      await expect(
        (await published()).readFilesAtRef(main, { prefix: "docs/a.md" }),
      ).rejects.toThrow("The store did not answer");
      expect(
        await (await published()).readFilesAtRef(main, { prefix: "docs/a.md" }),
      ).toEqual({ "docs/a.md": "a" });
      // A commit the origin does not hold is still an answer, not an error.
      const absent = "0".repeat(40);
      await expect(
        origin.withOrigin(TENANT, PROJECT, (repo) => repo.readObject(absent)),
      ).rejects.toBeInstanceOf(ObjectNotFoundError);
      expect(
        await (await published()).readFilesAtRef(absent, { prefix: "docs/" }),
      ).toEqual({});
    });

    it("reads the commit main names without first asking whether it is reachable", async () => {
      const main = await (await draft()).resolveRef("main");
      // The origin names the commit and cannot produce it.
      const missing = failingReads(origin, (sha) =>
        sha === main ? new ObjectNotFoundError(sha) : null,
      );
      const published = await new ProjectManager(
        new FsBackend(path.join(dir, "replica")),
        missing,
      ).openPublished({ tenantId: TENANT, projectId: PROJECT });
      // Before: the walk answered "not reachable", so the program at main
      // read as empty and its manifest as absent.
      await expect(
        published.readFilesAtRef(main, { prefix: "docs/a.md" }),
      ).rejects.toBeInstanceOf(ObjectNotFoundError);
      await expect(published.resolveRef(main)).resolves.toBe(main);
    });

    it("throws a published branch it could not read back in a checkout, and answers null only for one the origin lacks", async () => {
      const checkout = await manager.open(TENANT, PROJECT);
      try {
        const main = await refreshPublished({
          repo: checkout,
          remote: origin,
          tenantId: TENANT,
          projectId: PROJECT,
        });
        expect(main).toMatch(/^[0-9a-f]{40}$/);
        expect(
          await refreshPublished({
            repo: checkout,
            remote: origin,
            tenantId: TENANT,
            projectId: PROJECT,
            branch: "no-such-branch",
          }),
        ).toBeNull();
        // The checkout as it is when Git cannot answer for it.
        const failing = new Proxy(checkout, {
          get(repo, key) {
            if (key === "resolveRef")
              return async () => {
                throw new Error("Git did not answer");
              };
            const value = Reflect.get(repo, key, repo);
            return typeof value === "function" ? value.bind(repo) : value;
          },
        });
        await expect(
          refreshPublished({
            repo: failing,
            remote: origin,
            tenantId: TENANT,
            projectId: PROJECT,
          }),
        ).rejects.toThrow("Git did not answer");
      } finally {
        await checkout.dispose();
      }
    });

    it("accepts a publish base only from the published history", async () => {
      const bob = await draft("bob");
      await bob.writeFile("secret.md", "bob's");
      const bobTip = await bob.resolveRef("HEAD");
      await (await draft("carol")).writeFile("carol.md", "c");
      await publish("carol", "Carol");
      const main = await (await draft("reader")).resolveRef("main");
      const tree = await origin.withOrigin(
        TENANT,
        PROJECT,
        async (repo) =>
          (await new OriginObjects(repo, new GitObjectCache()).commit(main))
            .tree,
      );
      for (const base of [bobTip, tree, "f".repeat(40)])
        await expect(
          manager.publishFiles({
            tenantId: TENANT,
            projectId: PROJECT,
            base,
            files: { "docs/a.md": "x" },
            message: "Desktop",
            author: { name: "d", email: "d@test.dev" },
          }),
          base,
        ).rejects.toBeInstanceOf(InvalidBaseError);
      await expect(
        manager.publishFiles({
          tenantId: TENANT,
          projectId: PROJECT,
          files: { ".work/app-data/store/x.md": "x" },
          message: "Desktop",
          author: { name: "d", email: "d@test.dev" },
        }),
      ).rejects.toBeInstanceOf(DraftIgnoredPathError);
    });

    it("reports a file against a folder, and binary files, as conflicts", async () => {
      await (await draft("alice")).write({
        changes: [
          { path: "shape", content: "a file" },
          { path: "bin.dat", content: new Uint8Array([0, 1, 2]) },
        ],
      });
      await (await draft("bob")).write({
        changes: [
          { path: "shape/inside.md", content: "a folder" },
          { path: "bin.dat", content: new Uint8Array([0, 9, 9]) },
        ],
      });
      await publish("bob", "Bob");
      const result = await publish("alice", "Alice");
      expect(result.status).toBe("conflict");
      expect(result.conflicts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "shape" }),
          {
            path: "bin.dat",
            base: null,
            ours: null,
            theirs: null,
            binary: true,
          },
        ]),
      );
      await expect(
        (await draft("alice")).resolveConflicts({
          resolutions: { "bin.dat": "text", shape: "kept" },
          message: "Resolve",
        }),
      ).rejects.toBeInstanceOf(DraftBinaryResolutionError);
      await expect(
        (await draft("alice")).resolveConflicts({
          resolutions: { ".work/app-data/store/x.md": "x" },
          message: "Resolve",
        }),
      ).rejects.toBeInstanceOf(DraftIgnoredPathError);
    });

    it("keeps a resolved file's mode", async () => {
      await publishExecutable("bin/run.sh");
      await (await draft("alice")).writeFile("bin/run.sh", "alice\n");
      await (await draft("bob")).writeFile("bin/run.sh", "bob\n");
      await publish("bob", "Bob");
      const alice = await draft("alice");
      const resolved = await alice.resolveConflicts({
        resolutions: { "bin/run.sh": "both\n" },
        message: "Resolve",
      });
      const mode = await origin.withOrigin(TENANT, PROJECT, async (repo) => {
        const objects = new OriginObjects(repo, new GitObjectCache());
        return (
          await objects.entry(
            (
              await objects.commit(resolved)
            ).tree,
            "bin/run.sh",
          )
        )?.mode;
      });
      expect(mode).toBe("100755");
    });

    it("reads the published program for the program reader, never a draft", async () => {
      await (await draft("program-reader")).writeFile("draft-only.md", "x");
      const reader = await manager.openDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: PROGRAM_READER_ID,
      });
      if (!(reader instanceof OriginDraftRepo)) throw new Error("Not a view");
      expect(reader.ref).toBeNull();
      await expect(reader.readFile("draft-only.md")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(reader.writeFile("x.md", "x")).rejects.toBeInstanceOf(
        NoDraftError,
      );
    });

    it("gives concurrent reads of a chat a bare repository each, removed on disposal", async () => {
      const args = {
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: "s-concurrent",
      };
      const main = await origin.withOrigin(TENANT, PROJECT, (repo) =>
        repo.resolveRef("refs/heads/main"),
      );
      if (!main) throw new Error("No main");
      await manager.setSessionBase({ ...args, commit: main, history: "whole" });
      const opens = await Promise.all(
        Array.from({ length: 4 }, () => manager.openSessionRepository(args)),
      );
      expect(new Set(opens.map((repo) => repo.repoPath)).size).toBe(4);
      for (const repo of opens) {
        expect(repo.checkpoint).toMatch(/^[0-9a-f]{40}$/);
        const bytes = await repo.readFile("docs/a.md");
        expect(bytes && new TextDecoder().decode(bytes)).toBe("a");
        expect(
          (
            await nativeGit(repo.repoPath, [
              "rev-parse",
              "--is-bare-repository",
            ])
          ).trim(),
        ).toBe("true");
        await repo.dispose();
        expect(nodeFs.existsSync(repo.repoPath)).toBe(false);
      }
    });

    it("reads a chat again after a read that failed", async () => {
      const args = {
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: "s-flaky",
      };
      const main = await origin.withOrigin(TENANT, PROJECT, (repo) =>
        repo.resolveRef("refs/heads/main"),
      );
      if (!main) throw new Error("No main");
      await manager.setSessionBase({ ...args, commit: main, history: "whole" });
      let failures = 1;
      const flaky: RemoteBackend = {
        initRemote: (t, p) => origin.initRemote(t, p),
        deleteRemote: (t, p) => origin.deleteRemote(t, p),
        exists: (t, p) => origin.exists(t, p),
        withOrigin: (t, p, fn) => {
          if (failures-- > 0) throw new Error("origin unavailable");
          return origin.withOrigin(t, p, fn);
        },
      };
      const flakyManager = new ProjectManager(
        new FsBackend(path.join(dir, "flaky")),
        flaky,
      );
      await expect(flakyManager.openSessionRepository(args)).rejects.toThrow(
        "origin unavailable",
      );
      const repo = await flakyManager.openSessionRepository(args);
      try {
        const bytes = await repo.readFile("docs/a.md");
        expect(bytes && new TextDecoder().decode(bytes)).toBe("a");
      } finally {
        await repo.dispose();
      }
    });

    it("keeps a member's store folder outside any draft", async () => {
      const folder = await manager.draftStoreFolder({
        tenantId: TENANT,
        projectId: PROJECT,
        externalUserId: "alice@example.com",
      });
      expect(folder).toContain(path.join(dir, "copies"));
      expect(nodeFs.existsSync(folder ?? "")).toBe(true);
      // Ids differing only by case keep apart on a case-insensitive disk.
      const [upper, lower] = await Promise.all(
        ["Alice", "alice"].map((externalUserId) =>
          manager.draftStoreFolder({
            tenantId: TENANT,
            projectId: PROJECT,
            externalUserId,
          }),
        ),
      );
      expect(upper?.toLowerCase()).not.toBe(lower?.toLowerCase());
    });
  });
}
