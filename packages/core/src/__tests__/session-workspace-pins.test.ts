import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FsBackend,
  FsRemoteBackend,
  InMemoryObjectStore,
  ObjectRemoteBackend,
  ProjectManager,
  type RemoteBackend,
} from "@catamorphic/git";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  basePin,
  comparedPin,
  originPin,
  originPins,
  SessionWorkspaces,
} from "../services/session-workspaces.js";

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
const DAY = 24 * 60 * 60_000;
const identity = { tenantId: TENANT, externalUserId: "alice" };

const git = (cwd: string, args: readonly string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=P", "-c", "user.email=p@example.test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-pins-"));
});
afterEach(async () => {
  await closeOrigins();
  await fs.rm(temp, { recursive: true, force: true });
});

/**
 * A code host with a pull request whose head a chat of the project already
 * saved: the mirror, which borrows the origin's objects, pins that head
 * by its id and holds none of its objects itself.
 */
async function hostWithPullRequest() {
  const work = path.join(temp, "host-work");
  await fs.mkdir(work);
  git(work, ["init", "--quiet", "--initial-branch=main"]);
  await fs.writeFile(path.join(work, "README.md"), "main\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "Main"]);
  const main = git(work, ["rev-parse", "HEAD"]);
  // More files than a save stores one by one: it is stored as a pack.
  for (let index = 0; index < 600; index++)
    await fs.writeFile(
      path.join(work, `chat-${index}.ts`),
      `export const chat${index} = ${index};\n`,
    );
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "The pull request"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  git(work, ["branch", "pr", head]);
  git(work, ["reset", "--quiet", "--hard", main]);
  const url = path.join(temp, "host.git");
  git(temp, ["clone", "--quiet", "--bare", work, url]);
  // A code host serves a commit by its id, alone.
  git(url, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  git(url, ["config", "uploadpack.allowFilter", "true"]);
  return { work, url, main, head };
}

const kinds: { name: string; remote: () => RemoteBackend }[] = [
  {
    name: "on this machine's disk",
    remote: () => new FsRemoteBackend(path.join(temp, "origins")),
  },
  {
    name: "in an object store",
    remote: () =>
      newOrigin({
        store: new InMemoryObjectStore({ now: () => Date.now() - 2 * DAY }),
        cachePath: path.join(temp, "origin-cache"),
      }),
  },
];

describe("a session's pins in the project mirror (ADR 0376)", () => {
  for (const kind of kinds)
    it(`stay readable after the chat they stand on closes and its origin is compacted, ${kind.name}`, async () => {
      const host = await hostWithPullRequest();
      const remote = kind.remote();
      const manager = new ProjectManager(
        new FsBackend(path.join(temp, "projects")),
        remote,
      );
      await remote.initRemote(TENANT, PROJECT);
      await remote.withOrigin(TENANT, PROJECT, async (origin) => {
        await origin.receive({ repoPath: host.work, commit: host.main });
        await origin.updateRef({ ref: "refs/heads/main", sha: host.main });
        // Another chat saved the pull request's head.
        await origin.receive({ repoPath: host.work, commit: host.head });
        await origin.updateRef({
          ref: "refs/heads/sessions/other",
          sha: host.head,
        });
      });
      const workspaces = new SessionWorkspaces({
        projectManager: manager,
        origin: async () => ({ url: `file://${host.url}`, branch: "main" }),
        history: async () => "whole",
      });

      const pinned = await workspaces.fetch({
        identity,
        projectId: PROJECT,
        sessionId: SESSION,
        ref: host.head,
        pin: comparedPin(SESSION),
      });
      expect(pinned.commit).toBe(host.head);
      // Each commit compared has a ref of its own, named by the session.
      expect(
        await remote.withOrigin(TENANT, PROJECT, (origin) =>
          origin.resolveRef(
            originPin({
              sessionId: SESSION,
              pin: comparedPin(SESSION),
              commit: host.head,
            }),
          ),
        ),
      ).toBe(host.head);
      // The other chat closes; a compaction days later runs.
      await remote.withOrigin(TENANT, PROJECT, (origin) =>
        origin.deleteRef({ ref: "refs/heads/sessions/other" }),
      );
      const compact = remote.compact?.bind(remote);
      if (!compact) throw new Error("This origin cannot be compacted");
      await compact({
        tenantId: TENANT,
        projectId: PROJECT,
        roots: [],
        graceMs: DAY,
        retireAfterMs: 0,
        now: () => Date.now() + 2 * DAY,
      });
      // The mirror's lender is brought up to the store, as at a save.
      await manager.lendToMirror({ tenantId: TENANT, projectId: PROJECT });
      await remote.withOrigin(TENANT, PROJECT, (origin) =>
        origin.receive({ repoPath: host.work, commit: host.main }),
      );

      const mirror = manager.mirrorPath({
        tenantId: TENANT,
        projectId: PROJECT,
      });
      if (!mirror) throw new Error("No mirror");
      const missing = git(mirror, [
        "rev-list",
        "--objects",
        "--missing=print",
        comparedPin(SESSION),
      ])
        .split("\n")
        .filter((line) => line.startsWith("?"));
      expect(missing).toEqual([]);

      // Released with the chat: the origin's ref goes too.
      await workspaces.release({
        tenantId: TENANT,
        projectId: PROJECT,
        sessionId: SESSION,
      });
      expect(
        await remote.withOrigin(TENANT, PROJECT, (origin) =>
          origin.listRefs(originPins(SESSION)),
        ),
      ).toEqual([]);
    });

  it("are forgotten from a replica's mirror once their chat closed, before it fetches", async () => {
    const host = await hostWithPullRequest();
    const remote = new FsRemoteBackend(path.join(temp, "origins"));
    const manager = new ProjectManager(
      new FsBackend(path.join(temp, "projects")),
      remote,
    );
    await remote.initRemote(TENANT, PROJECT);
    await remote.withOrigin(TENANT, PROJECT, async (origin) => {
      await origin.receive({ repoPath: host.work, commit: host.main });
      await origin.updateRef({ ref: "refs/heads/main", sha: host.main });
    });
    const records = new Map<string, "open" | "closed">([[SESSION, "open"]]);
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url: `file://${host.url}`, branch: "main" }),
      history: async () => "whole",
      recordedSessions: async ({ sessionIds }) =>
        new Map(
          sessionIds.flatMap((id) => {
            const record = records.get(id);
            return record ? [[id, record] as const] : [];
          }),
        ),
    });
    await workspaces.fetch({
      identity,
      projectId: PROJECT,
      sessionId: SESSION,
      ref: "pr",
      pin: comparedPin(SESSION),
    });
    const mirror = manager.mirrorPath({ tenantId: TENANT, projectId: PROJECT });
    if (!mirror) throw new Error("No mirror");
    // The chat closed on another replica: this mirror still pins for it.
    records.set(SESSION, "closed");
    const other = "1b2c3d4e-5f60-7890-abcd-ef0123456789";
    records.set(other, "open");

    await workspaces.fetch({
      identity,
      projectId: PROJECT,
      sessionId: other,
      ref: "main",
      pin: comparedPin(other),
    });

    expect(git(mirror, ["for-each-ref", "--format=%(refname)"])).not.toContain(
      SESSION,
    );
  });

  it("of a chat with no record are kept while a start here holds them, and forgotten after", async () => {
    const host = await hostWithPullRequest();
    const remote = new FsRemoteBackend(path.join(temp, "origins"));
    const manager = new ProjectManager(
      new FsBackend(path.join(temp, "projects")),
      remote,
    );
    await remote.initRemote(TENANT, PROJECT);
    await remote.withOrigin(TENANT, PROJECT, async (origin) => {
      await origin.receive({ repoPath: host.work, commit: host.main });
      await origin.updateRef({ ref: "refs/heads/main", sha: host.main });
    });
    // No chat has a record: each is being started, or its start stopped.
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url: `file://${host.url}`, branch: "main" }),
      history: async () => "whole",
      recordedSessions: async () => new Map(),
    });
    const mirror = manager.mirrorPath({ tenantId: TENANT, projectId: PROJECT });
    if (!mirror) throw new Error("No mirror");
    const pinned = () =>
      git(mirror, ["for-each-ref", "--format=%(refname)", "refs/work/base/"])
        .split("\n")
        .filter(Boolean);
    const fetchFor = (sessionId: string) =>
      workspaces.fetch({
        identity,
        projectId: PROJECT,
        sessionId,
        ref: "pr",
        pin: basePin(sessionId),
      });
    workspaces.beginStart({ sessionId: SESSION });
    await fetchFor(SESSION);

    const other = "1b2c3d4e-5f60-7890-abcd-ef0123456789";
    await fetchFor(other);
    expect(pinned()).toContain(basePin(SESSION));

    // Its start ended with no record, as one that failed or stopped.
    workspaces.endStart({ sessionId: SESSION });
    const third = "2c3d4e5f-6071-8901-bcde-f01234567890";
    workspaces.beginStart({ sessionId: third });
    await fetchFor(third);
    expect(pinned()).toEqual([basePin(third)]);
  });

  it("is not left in the mirror when the origin could not keep it", async () => {
    const host = await hostWithPullRequest();
    const remote = new FsRemoteBackend(path.join(temp, "origins"));
    /** An origin whose store refuses the session's ref. */
    class Refusing extends ProjectManager {
      override async keepInOrigin(): Promise<void> {
        throw new Error("The store is unavailable");
      }
    }
    const manager = new Refusing(
      new FsBackend(path.join(temp, "projects")),
      remote,
    );
    await remote.initRemote(TENANT, PROJECT);
    await remote.withOrigin(TENANT, PROJECT, async (origin) => {
      await origin.receive({ repoPath: host.work, commit: host.main });
      await origin.updateRef({ ref: "refs/heads/main", sha: host.main });
    });
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url: `file://${host.url}`, branch: "main" }),
      history: async () => "whole",
    });

    await expect(
      workspaces.fetch({
        identity,
        projectId: PROJECT,
        sessionId: SESSION,
        ref: "pr",
        pin: basePin(SESSION),
      }),
    ).rejects.toThrow("The store is unavailable");

    const mirror = manager.mirrorPath({ tenantId: TENANT, projectId: PROJECT });
    if (!mirror) throw new Error("No mirror");
    expect(git(mirror, ["for-each-ref", "--format=%(refname)"])).not.toContain(
      SESSION,
    );
  });

  it("keep a pin whole that stands on another chat's pin, after that chat closes", async () => {
    // The code host: main, a pull request P, and one on top of it, C2.
    const work = path.join(temp, "stack");
    await fs.mkdir(work);
    git(work, ["init", "--quiet", "--initial-branch=main"]);
    await fs.writeFile(path.join(work, "README.md"), "main\n");
    git(work, ["add", "-A"]);
    git(work, ["commit", "--quiet", "-m", "Main"]);
    const main = git(work, ["rev-parse", "HEAD"]);
    for (let index = 0; index < 20; index++)
      await fs.writeFile(path.join(work, `p-${index}.md`), `${index}\n`);
    git(work, ["add", "-A"]);
    git(work, ["commit", "--quiet", "-m", "P"]);
    const p = git(work, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(work, "c2.md"), "on P\n");
    git(work, ["add", "-A"]);
    git(work, ["commit", "--quiet", "-m", "C2"]);
    git(work, ["branch", "c2"]);
    git(work, ["reset", "--quiet", "--hard", main]);
    const url = path.join(temp, "stack.git");
    git(temp, ["clone", "--quiet", "--bare", work, url]);
    git(url, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    git(url, ["config", "uploadpack.allowFilter", "true"]);

    const remote = new FsRemoteBackend(path.join(temp, "origins"));
    const manager = new ProjectManager(
      new FsBackend(path.join(temp, "projects")),
      remote,
    );
    await remote.initRemote(TENANT, PROJECT);
    await remote.withOrigin(TENANT, PROJECT, async (origin) => {
      await origin.receive({ repoPath: work, commit: main });
      await origin.updateRef({ ref: "refs/heads/main", sha: main });
      // A chat saved P: the mirror reads it through the origin.
      await origin.receive({ repoPath: url, commit: p });
      await origin.updateRef({ ref: "refs/heads/sessions/saved", sha: p });
    });
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url: `file://${url}`, branch: "main" }),
      history: async () => "whole",
    });
    const y = "1b2c3d4e-5f60-7890-abcd-ef0123456789";
    await workspaces.fetch({
      identity,
      projectId: PROJECT,
      sessionId: y,
      ref: p,
      pin: comparedPin(y),
    });
    // Z compares against C2: the mirror counts Y's pin as held.
    await workspaces.fetch({
      identity,
      projectId: PROJECT,
      sessionId: SESSION,
      ref: "c2",
      pin: comparedPin(SESSION),
    });
    // Y and the chat that saved P close; a compaction days later runs.
    await workspaces.release({
      tenantId: TENANT,
      projectId: PROJECT,
      sessionId: y,
    });
    await remote.withOrigin(TENANT, PROJECT, (origin) =>
      origin.deleteRef({ ref: "refs/heads/sessions/saved" }),
    );
    await remote.compact({
      tenantId: TENANT,
      projectId: PROJECT,
      roots: [],
      graceMs: DAY,
      now: () => Date.now() + 2 * DAY,
    });

    const mirror = manager.mirrorPath({ tenantId: TENANT, projectId: PROJECT });
    if (!mirror) throw new Error("No mirror");
    const missing = git(mirror, [
      "rev-list",
      "--objects",
      "--missing=print",
      comparedPin(SESSION),
    ])
      .split("\n")
      .filter((line) => line.startsWith("?"));
    expect(missing).toEqual([]);
  });
});
