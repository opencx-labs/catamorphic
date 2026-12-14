import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nativeGit } from "../native-git.js";
import {
  advertiseCheckout,
  CHECKOUT_BRANCH,
  openCheckoutSource,
  serveCheckout,
} from "../workspace-checkout.js";
import { buildSeedPack, seedPackInstallScript } from "../workspace-mirror.js";

const execute = promisify(execFile);
const author = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.test",
] as const;

/*
 * A workspace's base as a Git remote (ADR 0353): a throwaway repository
 * serves one commit of the copy that holds it over smart HTTP, and a
 * plain `git fetch` brings it, whole or as much as the fetch asks for.
 */
describe("checkout sources (ADR 0353)", () => {
  let dir: string;
  let copy: string;
  let server: Server | undefined;
  let before: string;
  let base: string;

  const commit = async (files: Record<string, string>, message: string) => {
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(copy, name)), { recursive: true });
      await fs.writeFile(path.join(copy, name), content);
    }
    await nativeGit(copy, ["add", "-A"]);
    await nativeGit(copy, [...author, "commit", "-q", "-m", message]);
    return (await nativeGit(copy, ["rev-parse", "HEAD"])).trim();
  };

  /** Serve `commit` of the copy over smart HTTP, as a gateway route would. */
  const serve = async (commitId: string) => {
    server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://work.test");
        const source = await openCheckoutSource({
          repoPath: copy,
          commit: commitId,
        });
        try {
          const advertise =
            request.method === "GET" && url.pathname.endsWith("/info/refs");
          response.writeHead(200, {
            "content-type": advertise
              ? "application/x-git-upload-pack-advertisement"
              : "application/x-git-upload-pack-result",
          });
          const body = advertise
            ? advertiseCheckout({ directory: source.directory })
            : serveCheckout({
                directory: source.directory,
                commit: source.commit,
                request,
              });
          for await (const chunk of body) response.write(chunk);
        } finally {
          response.end();
          await source.dispose();
        }
      })();
    });
    await new Promise<void>((resolve) =>
      server?.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No test server address");
    return `http://127.0.0.1:${address.port}/checkout`;
  };

  /** An empty repository with the served one as its `work` remote. */
  const sandbox = async (name: string, url: string) => {
    const directory = path.join(dir, name);
    await fs.mkdir(directory);
    await nativeGit(directory, ["init", "-q", "-b", "main"]);
    await nativeGit(directory, ["remote", "add", "work", url]);
    return directory;
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "work-checkout-test-"));
    copy = path.join(dir, "copy");
    await fs.mkdir(copy);
    await nativeGit(copy, ["init", "-q", "-b", "main"]);
    before = await commit({ "app/main.ts": "one\n" }, "Before");
    base = await commit(
      { "app/main.ts": "two\n", "data/big.bin": "x".repeat(200_000) },
      "Base",
    );
  });

  afterEach(async () => {
    await new Promise<void>((resolve) =>
      server ? server.close(() => resolve()) : resolve(),
    );
    server = undefined;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("advertises one branch at the commit, shallow there, borrowing the copy's objects", async () => {
    const source = await openCheckoutSource({ repoPath: copy, commit: base });
    try {
      expect(
        (
          await nativeGit(source.directory, [
            "for-each-ref",
            "--format=%(refname) %(objectname)",
          ])
        ).trim(),
      ).toBe(`refs/heads/${CHECKOUT_BRANCH} ${base}`);
      expect(
        (
          await fs.readFile(path.join(source.directory, "shallow"), "utf8")
        ).trim(),
      ).toBe(base);
      // Nothing of its own: the commit is read from the copy.
      expect(
        await fs.readdir(path.join(source.directory, "objects", "pack")),
      ).toEqual([]);
    } finally {
      await source.dispose();
    }
    await expect(fs.access(source.directory)).rejects.toThrow();
    // The copy is left as it was: no ref, no shallow file.
    await expect(
      fs.access(path.join(copy, ".git", "shallow")),
    ).rejects.toThrow();
    await expect(
      openCheckoutSource({ repoPath: copy, commit: "0".repeat(40) }),
    ).rejects.toThrow();
  });

  it("serves the commit to a plain shallow fetch, and nothing before it", async () => {
    const url = await serve(base);
    const directory = await sandbox("plain", url);
    await nativeGit(directory, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "work",
      base,
    ]);
    await nativeGit(directory, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
    expect((await nativeGit(directory, ["rev-parse", "HEAD"])).trim()).toBe(
      base,
    );
    expect(await fs.readFile(path.join(directory, "app/main.ts"), "utf8")).toBe(
      "two\n",
    );
    expect((await nativeGit(directory, ["log", "--format=%s"])).trim()).toBe(
      "Base",
    );
    // An earlier commit is in the copy, and named by the base itself, but
    // not reachable from what is advertised: refused.
    const other = await sandbox("earlier", url);
    await expect(
      nativeGit(other, [
        "fetch",
        "-q",
        "--no-tags",
        "--depth=1",
        "work",
        before,
      ]),
    ).rejects.toThrow(/not our ref/);
  });

  it("lets the fetch leave blobs out and check out a sparse cone", async () => {
    const url = await serve(base);
    const directory = await sandbox("sparse", url);
    await nativeGit(directory, ["sparse-checkout", "set", "--cone", "app"]);
    await nativeGit(directory, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "--filter=blob:none",
      "work",
      base,
    ]);
    await nativeGit(directory, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
    expect((await nativeGit(directory, ["rev-parse", "HEAD"])).trim()).toBe(
      base,
    );
    expect(await fs.readdir(directory)).toEqual([".git", "app"]);
    // The file outside the cone never travelled.
    const missing = (
      await nativeGit(directory, [
        "rev-list",
        "--objects",
        "--missing=print",
        "HEAD",
      ])
    )
      .split("\n")
      .filter((line) => line.startsWith("?"));
    expect(missing).toHaveLength(1);
  });

  it("serves no blob or tree its commit does not reach, whatever id is asked for", async () => {
    // The copy also holds work the served commit does not reach: another
    // chat's checkpoint, a member's draft. Git's own check of a want is
    // made for commits only, so a tree or a file asked for by its id is
    // refused here, before Git is asked.
    const other = await commit(
      { "private/notes.txt": "another chat's work\n" },
      "Other work",
    );
    const id = async (spec: string) =>
      (await nativeGit(copy, ["rev-parse", "--verify", spec])).trim();
    const unreachable = {
      blob: await id(`${other}:private/notes.txt`),
      tree: await id(`${other}^{tree}`),
      commit: other,
    };
    const url = await serve(base);
    const directory = await sandbox("wants", url);
    const fetch = (...args: string[]) =>
      execute("git", ["-C", directory, "fetch", "--no-tags", ...args], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      }).then(
        () => ({ ok: true, text: "" }),
        (error: { stderr?: string }) => ({
          ok: false,
          text: error.stderr ?? "",
        }),
      );
    const holds = (object: string) =>
      nativeGit(directory, ["cat-file", "-e", object]).then(
        () => true,
        () => false,
      );
    for (const [kind, object] of Object.entries(unreachable)) {
      const refused = await fetch("--depth=1", "work", object);
      expect(refused.ok, kind).toBe(false);
      expect(refused.text, kind).toMatch(/not our ref/);
      expect(await holds(object), kind).toBe(false);
    }
    // Beside a want that is the commit's own, too.
    expect((await fetch("--depth=1", "work", base, unreachable.blob)).ok).toBe(
      false,
    );
    expect(await holds(unreachable.blob)).toBe(false);
    // What the commit reaches is still served by id, which is how a
    // checkout that left blobs out reads one.
    const reachable = await id(`${base}:data/big.bin`);
    expect(await holds(reachable)).toBe(false);
    expect((await fetch("work", reachable)).ok).toBe(true);
    expect(await holds(reachable)).toBe(true);
    // A filter that names an object of the server's own is refused: it
    // would be read from the same borrowed store.
    const sparse = await fetch(
      "--depth=1",
      `--filter=sparse:oid=${unreachable.blob}`,
      "work",
      base,
    );
    expect(sparse.ok).toBe(false);
    expect(sparse.text).toMatch(/sparse:oid/);
  });

  it("sends a receiver that holds an earlier base only what the new one adds", async () => {
    const first = await serve(base);
    const directory = await sandbox("moved", first);
    await nativeGit(directory, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "work",
      base,
    ]);
    // As a seeded checkout marks the base it stands on.
    await nativeGit(directory, ["update-ref", "refs/work/base", base]);
    await new Promise<void>((resolve) =>
      server ? server.close(() => resolve()) : resolve(),
    );
    const next = await commit({ "app/main.ts": "three\n" }, "Next");
    const second = await serve(next);
    await nativeGit(directory, ["remote", "set-url", "work", second]);
    const { stderr } = await execute(
      "git",
      [
        "-C",
        directory,
        "fetch",
        "--no-tags",
        "--depth=1",
        "--progress",
        "work",
        next,
      ],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    );
    // The commit, two trees and one small file: never the large one again.
    const total = /Total (\d+)/.exec(stderr)?.[1];
    expect(Number(total)).toBeLessThanOrEqual(4);
    expect((await nativeGit(directory, ["cat-file", "-t", next])).trim()).toBe(
      "commit",
    );
  });

  it("packs only what a session added when the receiver holds the base", async () => {
    const head = await commit({ "app/main.ts": "session\n" }, "Session work");
    const whole = await buildSeedPack({ repoPath: copy, head, base });
    const added = await buildSeedPack({
      repoPath: copy,
      head,
      base,
      holdsBase: true,
    });
    // The session's commit, its two trees and its one file.
    expect(added.objects).toBe(4);
    expect(added.objects).toBeLessThan(whole.objects);
    expect(added.bytes).toBeLessThan(whole.bytes);
    await whole.dispose();
    // Nothing added: nothing to send, with or without a saved tree.
    const tree = async (commit: string) =>
      (await nativeGit(copy, ["rev-parse", `${commit}^{tree}`])).trim();
    for (const saved of [undefined, await tree(base)]) {
      const nothing = await buildSeedPack({
        repoPath: copy,
        head: base,
        base,
        ...(saved ? { tree: saved } : {}),
        holdsBase: true,
      });
      expect(nothing.objects).toBe(0);
      await nothing.dispose();
    }
    // A head still on its base, with saved work it has not committed:
    // the two trees and the one file that differ, and no commit.
    const uncommitted = await buildSeedPack({
      repoPath: copy,
      head: base,
      base,
      tree: await tree(head),
      holdsBase: true,
    });
    expect(uncommitted.objects).toBe(3);
    await uncommitted.dispose();

    // A checkout that fetched the base takes the rest from the pack.
    const url = await serve(base);
    const directory = await sandbox("delta", url);
    await nativeGit(directory, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "work",
      base,
    ]);
    await fs.copyFile(added.file, path.join(dir, "seed.b64"));
    await added.dispose();
    await execute(
      "bash",
      [
        "-c",
        `${seedPackInstallScript({ packFile: "../seed.b64", shallow: added.shallow })} && git checkout -q -f -B work/abc ${head}`,
      ],
      { cwd: directory },
    );
    expect(await fs.readFile(path.join(directory, "app/main.ts"), "utf8")).toBe(
      "session\n",
    );
    expect((await nativeGit(directory, ["log", "--format=%s"])).trim()).toBe(
      "Session work\nBase",
    );
  });

  it("builds a large pack on disk, installed whole from its file", async () => {
    // Random bytes do not compress: the pack is several MiB.
    const large = randomBytes(7 * 1024 * 1024);
    await fs.writeFile(path.join(copy, "large.bin"), large);
    await nativeGit(copy, ["add", "-A"]);
    await nativeGit(copy, [...author, "commit", "-q", "-m", "Large"]);
    const head = (await nativeGit(copy, ["rev-parse", "HEAD"])).trim();
    const pack = await buildSeedPack({ repoPath: copy, head, base: head });
    expect(pack.bytes).toBeGreaterThan(large.byteLength);
    await fs.copyFile(pack.file, path.join(dir, "seed.pack"));
    const receiver = path.join(dir, "receiver");
    await fs.mkdir(receiver);
    await nativeGit(receiver, ["init", "-q", "-b", "main"]);
    await execute(
      "bash",
      [
        "-c",
        `${seedPackInstallScript({ packFile: "../seed.pack", shallow: pack.shallow })} && git checkout -q -f --detach ${head}`,
      ],
      { cwd: receiver },
    );
    expect(await fs.readFile(path.join(receiver, "large.bin"))).toEqual(large);
    // The installed pack is removed; the built one stays until disposed.
    await expect(fs.access(path.join(dir, "seed.pack"))).rejects.toThrow();
    await pack.dispose();
    await expect(fs.access(pack.file)).rejects.toThrow();
  });
});
