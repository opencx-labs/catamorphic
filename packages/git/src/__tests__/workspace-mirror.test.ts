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
  fetchIntoMirror,
  mirrorChangedFiles,
  parseWorkspaceRef,
  seedPackInstallScript,
} from "../workspace-mirror.js";
import { saveSession, sessionFile } from "./session-saves.js";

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

    const remote = new ObjectRemoteBackend({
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
    const fetched = await fetchIntoMirror({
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
    const refetched = await fetchIntoMirror({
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
    const remote = new ObjectRemoteBackend({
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
    await fetchIntoMirror({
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
    await fetchIntoMirror({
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
    await fetchIntoMirror({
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

  it("drops, once, the pins a mirror made before its origin kept them", async () => {
    const mirror = path.join(dir, "mirror.git");
    const fetch = (pin: string) =>
      fetchIntoMirror({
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
    await fs.rm(path.join(mirror, "work-pins-kept-in-origin"));
    await fetch("refs/sessions/two");
    expect(await listed()).toEqual(
      [`refs/work/base/${session}`, `refs/work/move/${session}`].sort(),
    );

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
