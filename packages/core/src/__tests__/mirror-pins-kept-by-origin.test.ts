import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type BaseHistory,
  FsBackend,
  InMemoryObjectStore,
  ObjectRemoteBackend,
  ProjectManager,
} from "@catamorphic/git";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  basePin,
  comparedPin,
  movePin,
  originPin,
  SessionWorkspaces,
} from "../services/session-workspaces.js";
import { saveSession } from "./session-refs.js";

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
const CHAT = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const SUBSESSION = "1b2c3d4e-5f60-7890-abcd-ef0123456789";
const LATER = "2c3d4e5f-6071-8901-bcde-f01234567890";
const DAY = 24 * 60 * 60_000;
const identity = { tenantId: TENANT, externalUserId: "alice" };
const scope = { tenantId: TENANT, projectId: PROJECT };
const SESSION_PINS = [
  "refs/work/base/",
  "refs/work/move/",
  "refs/work/previous/",
  "refs/work/compared/",
];

const git = (cwd: string, args: readonly string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=P", "-c", "user.email=p@example.test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "mirror-pins-"));
});
afterEach(async () => {
  await closeOrigins();
  await fs.rm(temp, { recursive: true, force: true });
});

/**
 * A code host whose pull request `refs/pull/1/head` is pushed and force-
 * pushed, a project that follows it with its origin in an object store,
 * and replicas of the server, each with its own mirror and cache. Time is
 * the store's to skip: a compaction removes whatever no root reaches.
 */
async function world(history: BaseHistory) {
  let skew = 0;
  const now = () => Date.now() + skew;
  const work = path.join(temp, "host-work");
  await fs.mkdir(work);
  git(work, ["init", "--quiet", "--initial-branch=main"]);
  await fs.writeFile(path.join(work, "README.md"), "main\n");
  await fs.writeFile(path.join(work, "shared.txt"), "base\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "Main"]);
  const main = git(work, ["rev-parse", "HEAD"]);
  const host = path.join(temp, "host.git");
  // Its HEAD names `main`: Git's own default is `master` (Apple's Git
  // alone configures `main`), and a one-commit-deep clone of a host whose
  // HEAD names no branch takes nothing.
  git(temp, ["init", "--quiet", "--bare", "--initial-branch=main", host]);
  git(host, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  git(host, ["config", "uploadpack.allowFilter", "true"]);
  git(work, ["push", "--quiet", host, "main"]);
  let pushes = 0;
  /** Push the pull request: `commits` commits on `on`, forced. */
  const push = async (input: {
    on: string;
    commits?: number;
    shared?: string;
  }) => {
    git(work, ["checkout", "--quiet", "--detach", input.on]);
    const commits = input.commits ?? 1;
    for (let index = 0; index < commits; index++) {
      await fs.writeFile(path.join(work, `pr-${++pushes}.txt`), `${pushes}\n`);
      if (input.shared && index === commits - 1)
        await fs.writeFile(path.join(work, "shared.txt"), input.shared);
      git(work, ["add", "-A"]);
      git(work, ["commit", "--quiet", "-m", `Push ${pushes}`]);
    }
    const head = git(work, ["rev-parse", "HEAD"]);
    git(work, ["push", "--quiet", "--force", host, `${head}:refs/pull/1/head`]);
    return head;
  };

  const store = new InMemoryObjectStore({ now });
  const replica = (name: string) => {
    const remote = newOrigin({
      store,
      cachePath: path.join(temp, name, "cache"),
    });
    const manager = new ProjectManager(
      new FsBackend(path.join(temp, name, "projects")),
      remote,
    );
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url: `file://${host}`, branch: "main" }),
      history: async () => history,
    });
    const mirror = manager.mirrorPath(scope);
    if (!mirror) throw new Error("No mirror");
    return { name, remote, manager, workspaces, mirror };
  };
  const first = replica("a");
  await first.remote.initRemote(TENANT, PROJECT);
  // The project's main as attaching takes it: one commit deep when the
  // project follows the repository.
  const taken = path.join(temp, "taken");
  git(temp, [
    "clone",
    "--quiet",
    ...(history === "none" ? ["--depth", "1"] : []),
    `file://${host}`,
    taken,
  ]);
  await first.remote.withOrigin(TENANT, PROJECT, async (origin) => {
    await origin.receive({
      repoPath: taken,
      commit: main,
      ref: "refs/heads/main",
    });
    await origin.updateRef({ ref: "refs/heads/main", sha: main });
  });
  type Replica = ReturnType<typeof replica>;

  /** What Work's database names (ADR 0376): bases, moves, checkpoints. */
  const roots = new Set<string>();
  /** Two days on, a compaction that keeps nothing it need not. */
  const compact = async () => {
    skew += 2 * DAY;
    await first.remote.compact({
      ...scope,
      roots: [...roots],
      graceMs: 0,
      retireAfterMs: 0,
      now,
    });
  };
  /** A save on `on`, which first brings its cache up to the store. */
  const renew = (on: Replica) =>
    on.remote.withOrigin(TENANT, PROJECT, (origin) =>
      origin.receive({ repoPath: taken, commit: main }),
    );
  const fetch = (input: {
    on: Replica;
    sessionId?: string;
    ref: string;
    pin: string;
  }) =>
    input.on.workspaces.fetch({
      identity,
      projectId: PROJECT,
      sessionId: input.sessionId ?? CHAT,
      ref: input.ref,
      pin: input.pin,
    });

  /** The session pins of `on`'s mirror the origin does not keep as named. */
  const unkept = async (on: Replica) => {
    const kept = new Map(
      (
        await on.remote.withOrigin(TENANT, PROJECT, (origin) =>
          origin.listRefs("refs/work/pins/"),
        )
      ).map(({ ref, sha }) => [ref, sha]),
    );
    return git(on.mirror, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      ...SESSION_PINS,
    ])
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        const [pin = "", commit = ""] = line.split(" ");
        const sessionId = pin.slice(pin.lastIndexOf("/") + 1);
        return kept.get(originPin({ sessionId, pin, commit })) === commit
          ? []
          : [pin];
      });
  };
  /** The refs of `on`'s mirror that do not read whole. */
  const unreadable = (on: Replica) =>
    git(on.mirror, ["for-each-ref", "--format=%(refname)", "refs/"])
      .split("\n")
      .filter(Boolean)
      .filter((ref) => {
        try {
          git(on.mirror, ["rev-list", "--objects", "--quiet", ref]);
          return false;
        } catch {
          return true;
        }
      });
  return {
    main,
    push,
    replica,
    first,
    roots,
    compact,
    renew,
    fetch,
    unkept,
    unreadable,
  };
}

describe("a mirror pin is kept by the origin (ADR 0384)", () => {
  for (const history of ["none", "whole"] as const)
    for (const outcome of ["moved", "conflict"] as const)
      it(`through a review chat's moves, compactions and force-pushes (history ${history}, a move that ${outcome === "moved" ? "lands" : "conflicts"})`, async () => {
        const w = await world(history);
        const a = w.first;
        const { workspaces, manager } = a;
        /** After every step, every pin of the mirror is the origin's too. */
        const kept = async (step: string) =>
          expect(await w.unkept(a), step).toEqual([]);

        // A review chat starts on the pull request's head; its agent
        // changes a file.
        const h0 = await w.push({ on: w.main, commits: 2 });
        await w.fetch({ on: a, ref: "refs/pull/1/head", pin: basePin(CHAT) });
        await manager.setSessionBase({
          ...scope,
          sessionId: CHAT,
          pin: basePin(CHAT),
          commit: h0,
          history,
        });
        w.roots.add(h0);
        w.roots.add(
          await saveSession({
            manager,
            args: { ...scope, sessionId: CHAT },
            base: h0,
            work: { files: { "shared.txt": "agent\n" } },
          }),
        );
        await kept("started");

        // A force-push; a delivery asks for it; the next turn moves the
        // chat onto it, as the service does.
        const h1 = await w.push({
          on: w.main,
          commits: 2,
          ...(outcome === "conflict" ? { shared: "theirs\n" } : {}),
        });
        await w.fetch({ on: a, ref: "refs/pull/1/head", pin: movePin(CHAT) });
        w.roots.add(h1);
        await kept("asked to move");
        await w.fetch({ on: a, ref: h1, pin: movePin(CHAT) });
        const moved = await manager.moveSessionBase({
          ...scope,
          sessionId: CHAT,
          pin: movePin(CHAT),
          from: h0,
          to: h1,
          update: "rebase",
          history,
          author: { name: "Work", email: "system@work.software" },
        });
        expect(moved.status).toBe(outcome);
        const base = moved.status === "moved" ? h1 : h0;
        if (moved.status === "moved")
          await w.fetch({ on: a, ref: h1, pin: basePin(CHAT) });
        await workspaces.forgetMove({ ...scope, sessionId: CHAT, commit: h1 });
        w.roots.delete(h1);
        if (base === h1) w.roots.delete(h0);
        w.roots.add(base);
        await kept("moved");

        // Another force-push, asked for; a commit brought for comparison
        // by its id; a subsession started at the chat's base by its id.
        const h2 = await w.push({ on: w.main, commits: 3 });
        await w.fetch({ on: a, ref: "refs/pull/1/head", pin: movePin(CHAT) });
        w.roots.add(h2);
        await w.fetch({ on: a, ref: h0, pin: comparedPin(CHAT) });
        await w.fetch({
          on: a,
          sessionId: SUBSESSION,
          ref: base,
          pin: basePin(SUBSESSION),
        });
        await kept("brought and started at its base");

        // Two compactions, and the cache brought up to the store: every
        // ref of the mirror still reads whole.
        await w.compact();
        await w.compact();
        await w.renew(a);
        expect(w.unreadable(a)).toEqual([]);

        // The next force-push is asked for.
        const h3 = await w.push({ on: w.main });
        expect(
          (
            await w.fetch({
              on: a,
              ref: "refs/pull/1/head",
              pin: movePin(CHAT),
            })
          ).commit,
        ).toBe(h3);
        await kept("asked again");
      }, 120_000);

  for (const history of ["none", "whole"] as const)
    it(`is forgotten, before a fetch, where another replica moved the chat on (history ${history})`, async () => {
      const w = await world(history);
      const a = w.first;
      const b = w.replica("b");
      // Replica B takes a pull request's first commit; after a compaction,
      // replica A's cache holds it.
      const p = await w.push({ on: w.main });
      await w.fetch({ on: b, ref: "refs/pull/1/head", pin: basePin(CHAT) });
      w.roots.add(p);
      await w.compact();
      await w.renew(a);
      // A takes the next push, standing on it, and moves the chat there:
      // the head's parent is one A reads only through its cache.
      const h = await w.push({ on: p });
      await w.fetch({ on: a, ref: "refs/pull/1/head", pin: movePin(CHAT) });
      await w.fetch({ on: a, ref: h, pin: basePin(CHAT) });
      w.roots.add(h);
      // The author rebases; B moves the chat on.
      const r = await w.push({ on: w.main });
      await w.fetch({ on: b, ref: "refs/pull/1/head", pin: movePin(CHAT) });
      await w.fetch({ on: b, ref: r, pin: basePin(CHAT) });
      w.roots.clear();
      w.roots.add(r);
      // What A's pins stood on is nobody's now.
      await w.compact();
      await w.compact();
      await w.renew(a);

      // A takes the next push for this chat, and starts another chat.
      const next = await w.push({ on: w.main });
      expect(
        (await w.fetch({ on: a, ref: "refs/pull/1/head", pin: movePin(CHAT) }))
          .commit,
      ).toBe(next);
      expect(
        (
          await w.fetch({
            on: a,
            sessionId: LATER,
            ref: "refs/pull/1/head",
            pin: basePin(LATER),
          })
        ).commit,
      ).toBe(next);
      expect(await w.unkept(a)).toEqual([]);
      expect(w.unreadable(a)).toEqual([]);
    }, 120_000);

  it("is never written for a commit the origin did not keep", async () => {
    const w = await world("whole");
    const a = w.first;
    /** The origin's store refuses a session's pin, once. */
    const store = { refuse: false };
    class Refusing extends ProjectManager {
      override async keepInOrigin(
        args: Parameters<ProjectManager["keepInOrigin"]>[0],
      ): Promise<void> {
        if (store.refuse) {
          store.refuse = false;
          throw new Error("The store is unavailable");
        }
        return super.keepInOrigin(args);
      }
    }
    const manager = new Refusing(
      new FsBackend(path.join(temp, "a", "projects")),
      a.remote,
    );
    const on = {
      ...a,
      manager,
      workspaces: new SessionWorkspaces({
        projectManager: manager,
        origin: async () => ({
          url: `file://${temp}/host.git`,
          branch: "main",
        }),
        history: async () => "whole",
      }),
    };
    // A head, kept; the next one is stacked on it.
    const h1 = await w.push({ on: w.main });
    await w.fetch({ on, ref: "refs/pull/1/head", pin: movePin(CHAT) });
    w.roots.add(h1);
    await w.push({ on: h1 });
    store.refuse = true;
    await expect(
      w.fetch({ on, ref: "refs/pull/1/head", pin: movePin(CHAT) }),
    ).rejects.toThrow("The store is unavailable");
    // The pin is as it was, and the origin keeps what it names.
    expect(git(a.mirror, ["rev-parse", "--verify", movePin(CHAT)])).toBe(h1);
    expect(await w.unkept(a)).toEqual([]);

    await w.compact();
    await w.renew(a);
    const h3 = await w.push({ on: w.main });
    expect(
      (await w.fetch({ on, ref: "refs/pull/1/head", pin: movePin(CHAT) }))
        .commit,
    ).toBe(h3);
    expect(w.unreadable(a)).toEqual([]);
  }, 120_000);
});
