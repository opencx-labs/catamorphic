import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsBackend } from "../fs-backend.js";
import { InMemoryObjectStore } from "../in-memory-object-store.js";
import { nativeGit } from "../native-git.js";
import { ObjectRemoteBackend } from "../object-remote-backend.js";
import { ProjectManager } from "../project-manager.js";
import {
  buildSeedPack,
  mirrorChangedFiles,
  parseWorkspaceRef,
  pinInMirror,
  seedPackInstallScript,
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

/** A folder for an object-store origin's packs on this machine. */
const originCache = () => mkdtempSync(join(tmpdir(), "work-origin-cache-"));

const execute = promisify(execFile);
const TENANT = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const PROJECT = "f1e2d3c4-b5a6-7890-dcba-fedcba987654";
const author = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.test",
] as const;

describe("workspace refs (ADR 0178)", () => {
  let dir: string;
  let upstream: string;
  let work: string;

  const commit = async (files: Record<string, string>, message: string) => {
    for (const [name, content] of Object.entries(files))
      await fs.writeFile(path.join(work, name), content);
    await nativeGit(work, ["add", "-A"]);
    await nativeGit(work, [...author, "commit", "-q", "-m", message]);
    return (await nativeGit(work, ["rev-parse", "HEAD"])).trim();
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "work-mirror-"));
    upstream = path.join(dir, "upstream.git");
    work = path.join(dir, "work");
    await fs.mkdir(upstream);
    await nativeGit(upstream, ["init", "--bare", "-q", "-b", "main"]);
    await fs.mkdir(work);
    await nativeGit(work, ["init", "-q", "-b", "main"]);
    await commit({ "readme.md": "hello\n", "app.ts": "one\n" }, "Initial");
    await nativeGit(work, ["push", "-q", upstream, "main"]);
  });

  afterEach(async () => {
    await closeOrigins();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("accepts branches, tags, full refs, and commits, never options or refspecs", () => {
    for (const ref of ["main", "v1.2", "refs/pull/42/head", "a".repeat(40)])
      expect(parseWorkspaceRef(ref)).toBe(ref);
    for (const ref of ["-x", "a:b", "+main", "a..b", "a b", "x\u0001"])
      expect(() => parseWorkspaceRef(ref)).toThrow(/not a branch/);
  });

  it("fetches a pull request head into the mirror and stands a chat's ref on it", async () => {
    await nativeGit(work, ["checkout", "-q", "-b", "feature"]);
    const head = await commit({ "app.ts": "two\n" }, "Change app");
    await nativeGit(work, ["push", "-q", upstream, "HEAD:refs/pull/42/head"]);

    const remote = newOrigin({
      cachePath: originCache(),
      store: new InMemoryObjectStore(),
    });
    const manager = new ProjectManager(
      new FsBackend(path.join(dir, "a")),
      remote,
    );
    const created = await manager.create(TENANT, PROJECT);
    await created.dispose();
    const mirrorPath = manager.mirrorPath({
      tenantId: TENANT,
      projectId: PROJECT,
    });
    if (!mirrorPath) throw new Error("expected a mirror");
    const pin = "refs/sessions/s1";
    const fetched = await pinInMirror({
      keep: async () => {},
      mirrorPath,
      url: upstream,
      ref: "refs/pull/42/head",
      pin,
      history: "whole",
    });
    expect(fetched.commit).toBe(head);

    const args = { tenantId: TENANT, projectId: PROJECT, sessionId: "s1" };
    await manager.setSessionBase({
      ...args,
      pin,
      commit: head,
      history: "whole",
    });
    const checkpoint = await manager.sessionCheckpoint(args);
    expect(checkpoint).toMatch(/^[0-9a-f]{40}$/);
    expect(checkpoint).not.toBe(head);
    expect(await manager.sessionWork({ ...args, base: head })).toMatchObject({
      checkpoint,
      head,
    });
    expect(await sessionFile({ manager, args, path: "app.ts" })).toBe("two\n");
    // Nothing of the project's own main is in a chat at another base.
    expect(
      await sessionFile({ manager, args, path: ".work/.gitignore" }),
    ).toBeNull();

    // Another machine reads the same base from the chat's ref.
    const other = new ProjectManager(
      new FsBackend(path.join(dir, "b")),
      remote,
    );
    expect(await other.sessionCheckpoint(args)).toBe(checkpoint);
    expect(await sessionFile({ manager: other, args, path: "app.ts" })).toBe(
      "two\n",
    );

    // A force-pushed head moves the base, and the change is summarized.
    await nativeGit(work, ["checkout", "-q", "main"]);
    await nativeGit(work, ["checkout", "-q", "-b", "rewritten"]);
    const next = await commit(
      { "app.ts": "three\n", "new.ts": "x\n" },
      "Rewrite",
    );
    await nativeGit(work, [
      "push",
      "-q",
      "--force",
      upstream,
      "HEAD:refs/pull/42/head",
    ]);
    const refetched = await pinInMirror({
      keep: async () => {},
      mirrorPath,
      url: upstream,
      ref: "refs/pull/42/head",
      pin,
      history: "whole",
    });
    expect(refetched.commit).toBe(next);
    expect(
      await mirrorChangedFiles({ mirrorPath, from: head, to: next }),
    ).toEqual({ files: ["app.ts", "new.ts"], total: 2 });
    // A commit the mirror does not hold: not known, never "no difference".
    expect(
      await mirrorChangedFiles({ mirrorPath, from: "1".repeat(40), to: next }),
    ).toBeNull();
    expect(
      await mirrorChangedFiles({ mirrorPath, from: next, to: next }),
    ).toEqual({ files: [], total: 0 });
    await manager.setSessionBase({
      ...args,
      pin,
      commit: next,
      history: "whole",
    });
    expect(await sessionFile({ manager, args, path: "app.ts" })).toBe(
      "three\n",
    );
    expect(await sessionFile({ manager, args, path: "new.ts" })).toBe("x\n");
  });

  it("rebases a session's checkpoints onto a new base, and undoes a conflicting rebase", async () => {
    // A name Git would quote and escape where it prints names in lines.
    const readme = 'read "me" \uFFFD.md';
    await nativeGit(work, ["checkout", "-q", "-b", "feature"]);
    const first = await commit({ "app.ts": "two\n" }, "First push");
    await nativeGit(work, ["push", "-q", upstream, "HEAD:refs/pull/7/head"]);
    const remote = newOrigin({
      cachePath: originCache(),
      store: new InMemoryObjectStore(),
    });
    const manager = new ProjectManager(
      new FsBackend(path.join(dir, "a")),
      remote,
    );
    (await manager.create(TENANT, PROJECT)).dispose();
    const mirrorPath = manager.mirrorPath({
      tenantId: TENANT,
      projectId: PROJECT,
    });
    if (!mirrorPath) throw new Error("expected a mirror");
    const pin = "refs/work/base/s2";
    const args = { tenantId: TENANT, projectId: PROJECT, sessionId: "s2" };
    await pinInMirror({
      keep: async () => {},
      mirrorPath,
      url: upstream,
      ref: "refs/pull/7/head",
      pin,
      history: "whole",
    });
    await manager.setSessionBase({
      ...args,
      pin,
      commit: first,
      history: "whole",
    });
    await saveSession({
      manager,
      args,
      base: first,
      work: { files: { "notes.md": "review notes\n" } },
    });

    const second = await commit({ [readme]: "hello again\n" }, "Second");
    await nativeGit(work, ["push", "-q", upstream, "HEAD:refs/pull/7/head"]);
    await pinInMirror({
      keep: async () => {},
      mirrorPath,
      url: upstream,
      ref: "refs/pull/7/head",
      pin,
      history: "whole",
    });
    const rebased = await manager.moveSessionBase({
      ...args,
      pin,
      from: first,
      to: second,
      update: "rebase",
      author: { name: "Work", email: "system@work.software" },
      history: "whole",
    });
    // No commit of the agent's: its HEAD is the new base, its file kept.
    expect(rebased).toEqual({ status: "moved", head: second });
    expect(await sessionFile({ manager, args, path: "notes.md" })).toBe(
      "review notes\n",
    );
    expect(await sessionFile({ manager, args, path: readme })).toBe(
      "hello again\n",
    );
    expect(await manager.sessionWork({ ...args, base: second })).toMatchObject({
      head: second,
    });
    await saveSession({
      manager,
      args,
      base: second,
      message: "Edit readme",
      work: { files: { [readme]: "session edit\n" } },
    });

    const third = await commit({ [readme]: "upstream edit\n" }, "Third");
    await nativeGit(work, ["push", "-q", upstream, "HEAD:refs/pull/7/head"]);
    await pinInMirror({
      keep: async () => {},
      mirrorPath,
      url: upstream,
      ref: "refs/pull/7/head",
      pin,
      history: "whole",
    });
    const headBefore = await manager.sessionCheckpoint(args);
    const conflict = await manager.moveSessionBase({
      ...args,
      pin,
      from: second,
      to: third,
      update: "rebase",
      author: { name: "Work", email: "system@work.software" },
      history: "whole",
    });
    // The agent's uncommitted edit conflicts: nothing moved, nothing lost.
    expect(conflict).toEqual({
      status: "conflict",
      head: second,
      files: [readme],
    });
    expect(await manager.sessionCheckpoint(args)).toBe(headBefore);
    expect(await sessionFile({ manager, args, path: readme })).toBe(
      "session edit\n",
    );
    expect(await sessionFile({ manager, args, path: "notes.md" })).toBe(
      "review notes\n",
    );
    expect(await manager.sessionWork({ ...args, base: second })).toMatchObject({
      head: second,
    });

    // A reset onto the same base discards the agent's work.
    const reset = await manager.moveSessionBase({
      ...args,
      pin,
      from: second,
      to: third,
      update: "reset",
      author: { name: "Work", email: "system@work.software" },
      history: "whole",
    });
    expect(reset).toEqual({ status: "moved", head: third });
    expect(await manager.sessionCheckpoint(args)).not.toBe(headBefore);
    expect(await sessionFile({ manager, args, path: readme })).toBe(
      "upstream edit\n",
    );
    expect(await sessionFile({ manager, args, path: "notes.md" })).toBeNull();
  });

  it("writes a pin only once the origin keeps its commit, and leaves it as it was when that fails (ADR 0384)", async () => {
    const mirror = path.join(dir, "mirror.git");
    const pin = "refs/work/base/one";
    const read = async (ref: string) =>
      (
        await nativeGit(mirror, [
          "rev-parse",
          "--verify",
          "--quiet",
          ref,
        ]).catch(() => "")
      ).trim();
    const kept: string[] = [];
    const first = await pinInMirror({
      mirrorPath: mirror,
      url: upstream,
      ref: "main",
      pin,
      history: "whole",
      keep: async (commit) => {
        // Asked before the pin exists.
        expect(await read(pin)).toBe("");
        kept.push(commit);
      },
    });
    expect(kept).toEqual([first.commit]);
    expect(await read(pin)).toBe(first.commit);

    const next = await commit({ "app.ts": "two\n" }, "Next");
    await nativeGit(work, ["push", "-q", upstream, "main"]);
    await expect(
      pinInMirror({
        mirrorPath: mirror,
        url: upstream,
        ref: "main",
        pin,
        history: "whole",
        keep: async () => {
          throw new Error("The origin is unavailable");
        },
      }),
    ).rejects.toThrow("The origin is unavailable");
    // As it was; and no other ref names the commit that arrived.
    expect(await read(pin)).toBe(first.commit);
    expect(
      await nativeGit(mirror, ["for-each-ref", "--contains", next, "refs/"]),
    ).toBe("");
  });

  it("ends a snapshot's history at the pinned commit, however the mirror came to hold it (ADR 0384)", async () => {
    const mirror = path.join(dir, "mirror.git");
    const parent = (await nativeGit(work, ["rev-parse", "HEAD"])).trim();
    await commit({ "app.ts": "two\n" }, "Next");
    await nativeGit(work, ["push", "-q", upstream, "main"]);
    // A pin with the whole history: the parent is known to the mirror.
    await pinInMirror({
      mirrorPath: mirror,
      url: upstream,
      ref: "main",
      pin: "refs/work/base/whole",
      history: "whole",
      keep: async () => {},
    });
    const shallow = path.join(mirror, "shallow");
    expect(await fs.readFile(shallow, "utf8").catch(() => "")).toBe("");
    // A chat on a followed repository pins that parent by its id.
    const pinned = await pinInMirror({
      mirrorPath: mirror,
      url: upstream,
      ref: parent,
      pin: "refs/work/base/snapshot",
      history: "none",
      keep: async () => {},
    });
    expect(pinned.commit).toBe(parent);
    expect((await fs.readFile(shallow, "utf8")).split("\n")).toContain(parent);
  });

  it("never reads a pin's earlier commit to fetch its next one (ADR 0384)", async () => {
    // The mirror borrows a lender's objects, as it borrows the origin's.
    const lender = path.join(dir, "lender.git");
    await execute("git", ["clone", "-q", "--bare", upstream, lender]);
    const mirror = path.join(dir, "mirror.git");
    await pinInMirror({
      mirrorPath: mirror,
      url: upstream,
      ref: "main",
      pin: "refs/work/base/other",
      history: "whole",
      keep: async () => {},
    });
    await fs.writeFile(
      path.join(mirror, "objects", "info", "alternates"),
      `${path.join(lender, "objects")}\n`,
    );
    // A pull request's head on a parent only the lender holds.
    const parent = await commit({ "app.ts": "parent\n" }, "Parent");
    await nativeGit(work, ["push", "-q", lender, "HEAD:refs/heads/parent"]);
    const head = await commit({ "app.ts": "head\n" }, "Head");
    await nativeGit(work, ["push", "-q", upstream, "HEAD:refs/pull/1/head"]);
    const pin = "refs/work/move/one";
    const pinned = await pinInMirror({
      mirrorPath: mirror,
      url: upstream,
      ref: "refs/pull/1/head",
      pin,
      history: "whole",
      keep: async () => {},
    });
    expect(pinned.commit).toBe(head);
    // The lender lets the parent go (a compaction, a cache renewed).
    await fs.rm(lender, { recursive: true, force: true });
    await fs.mkdir(path.join(lender, "objects"), { recursive: true });
    await expect(
      nativeGit(mirror, ["cat-file", "-e", `${parent}^{commit}`]),
    ).rejects.toThrow();
    // The author force-pushes.
    await nativeGit(work, ["checkout", "-q", "--orphan", "rewritten"]);
    const rewritten = await commit({ "app.ts": "rewritten\n" }, "Rewritten");
    await nativeGit(work, [
      "push",
      "-q",
      "--force",
      upstream,
      "rewritten:refs/pull/1/head",
    ]);

    const { commit: next } = await pinInMirror({
      mirrorPath: mirror,
      url: upstream,
      ref: "refs/pull/1/head",
      pin,
      history: "whole",
      keep: async () => {},
    });
    expect(next).toBe(rewritten);
  });

  it("names the pin that reaches an object it misses, and repairs nothing (ADR 0384)", async () => {
    const lender = path.join(dir, "lender.git");
    await execute("git", ["init", "-q", "--bare", lender]);
    const mirror = path.join(dir, "mirror.git");
    await pinInMirror({
      mirrorPath: mirror,
      url: upstream,
      ref: "main",
      pin: "refs/work/base/one",
      history: "whole",
      keep: async () => {},
    });
    await fs.writeFile(
      path.join(mirror, "objects", "info", "alternates"),
      `${path.join(lender, "objects")}\n`,
    );
    // A pin whose commit only the lender held, and the lender lost.
    await nativeGit(work, ["checkout", "-q", "--orphan", "elsewhere"]);
    const gone = await commit({ "app.ts": "elsewhere\n" }, "Elsewhere");
    await nativeGit(work, ["push", "-q", lender, "elsewhere"]);
    await nativeGit(mirror, ["update-ref", "refs/work/move/left", gone]);
    await fs.rm(lender, { recursive: true, force: true });
    await fs.mkdir(path.join(lender, "objects"), { recursive: true });
    await nativeGit(work, ["checkout", "-q", "main"]);
    await commit({ "app.ts": "next\n" }, "Next");
    await nativeGit(work, ["push", "-q", upstream, "main"]);

    const logged: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      await expect(
        pinInMirror({
          mirrorPath: mirror,
          url: upstream,
          ref: "main",
          pin: "refs/work/base/two",
          history: "whole",
          keep: async () => {},
        }),
      ).rejects.toThrow(/Could not fetch 'main'/);
    } finally {
      console.error = error;
    }
    expect(logged.join("\n")).toContain("refs/work/move/left");
    // Nothing repaired: the pin is where it was.
    expect(
      (await nativeGit(mirror, ["rev-parse", "refs/work/move/left"])).trim(),
    ).toBe(gone);
  });

  it("drops, once, the pins a mirror made before its origin kept them", async () => {
    const mirror = path.join(dir, "mirror.git");
    const fetch = (pin: string) =>
      pinInMirror({
        keep: async () => {},
        mirrorPath: mirror,
        url: upstream,
        ref: "main",
        pin,
        history: "whole",
      });
    const session = "0b6a7c1e-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
    const pins = [
      `refs/work/base/${session}`,
      `refs/work/move/${session}`,
      `refs/work/previous/${session}`,
      `refs/work/compared/${session}`,
    ];
    for (const pin of pins) await fetch(pin);
    const listed = async () =>
      (
        await nativeGit(mirror, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/work/",
        ])
      )
        .split("\n")
        .filter(Boolean)
        .sort();
    expect(await listed()).toEqual([...pins].sort());
    // Made by this version: nothing goes.
    await fetch("refs/sessions/one");
    expect(await listed()).toEqual([...pins].sort());

    // A mirror from before: no mark that its pins are kept in the origin.
    // Every session's pin goes, a base and a move too: a move that settled
    // is no root in the database, and none was kept in the origin then.
    await fs.rm(path.join(mirror, "work-pins-kept-in-origin"));
    await fetch("refs/sessions/two");
    expect(await listed()).toEqual([]);

    // Once: a pin made since stays.
    await fetch(`refs/work/compared/${session}`);
    await fetch("refs/sessions/three");
    expect(await listed()).toContain(`refs/work/compared/${session}`);
  });

  it("builds a shallow seed pack a fresh repository can check out", async () => {
    const base = await commit({ "app.ts": "two\n" }, "Base");
    const head = await commit({ "app.ts": "three\n" }, "Session work");
    const pack = await buildSeedPack({
      repoPath: work,
      head,
      base,
    });
    const { shallow } = pack;
    expect(shallow).toHaveLength(1);

    const sandbox = path.join(dir, "sandbox");
    await fs.mkdir(sandbox);
    await nativeGit(sandbox, ["init", "-q", "-b", "main"]);
    await fs.copyFile(pack.file, path.join(dir, "seed.b64"));
    await pack.dispose();
    await execute(
      "bash",
      [
        "-c",
        `${seedPackInstallScript({ packFile: "../seed.b64", shallow })} && git update-ref refs/heads/main ${head} && git reset -q --hard main`,
      ],
      { cwd: sandbox },
    );
    expect((await nativeGit(sandbox, ["rev-parse", "HEAD"])).trim()).toBe(head);
    expect(await fs.readFile(path.join(sandbox, "app.ts"), "utf8")).toBe(
      "three\n",
    );
    const log = await nativeGit(sandbox, ["log", "--format=%s"]);
    expect(log.trim().split("\n")).toEqual(["Session work", "Base"]);
    await expect(
      fs.access(path.join(dir, "seed.b64.000000")),
    ).rejects.toThrow();
  });
});
