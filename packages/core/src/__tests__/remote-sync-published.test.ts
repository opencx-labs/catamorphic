import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type DB, DEFAULT_SCHEMA, migrateToLatest } from "@catamorphic/db";
import {
  FsBackend,
  FsRemoteBackend,
  nativeGit,
  ProjectManager,
} from "@catamorphic/git";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeploymentService } from "../services/deployment-service.js";
import {
  baseHistoryOf,
  followedRepository,
} from "../services/followed-repository.js";
import { ProjectsService } from "../services/projects-service.js";
import { RemoteSyncService } from "../services/remote-sync-service.js";
import { basePin, SessionWorkspaces } from "../services/session-workspaces.js";
import { changedPaths } from "../services/sessions/changed-paths.js";
import { fakeCodeHost, gitHttpServer } from "./code-host-fixture.js";

const db = new Kysely<DB>({
  dialect: new PGliteDialect({
    pglite: new PGlite({ extensions: { pgcrypto } }),
  }),
  plugins: [new WithSchemaPlugin(DEFAULT_SCHEMA)],
});
const identity = { tenantId: crypto.randomUUID(), externalUserId: "server" };
const projectId = crypto.randomUUID();
const scope = { tenantId: identity.tenantId, projectId };
const author = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];

describe("published sync of an attached project (ADR 0170)", () => {
  let temp: string;
  let origin: string;
  let codeHost: string;
  let server: Awaited<ReturnType<typeof gitHttpServer>>;
  let sync: RemoteSyncService;
  let manager: ProjectManager;
  let projects: ProjectsService;
  /** What the sync told following enablements about (ADR 0330). */
  const published: Array<{ projectId: string; commitSha: string }> = [];

  /** Commit a file on top of `branch` of a bare repository. */
  async function commitTo(repo: string, file: string, from = repo) {
    const work = await fs.mkdtemp(path.join(temp, "work-"));
    await nativeGit(temp, ["clone", "-q", from, work]);
    await fs.writeFile(path.join(work, file), file);
    await nativeGit(work, ["add", "."]);
    await nativeGit(work, [...author, "commit", "-qm", file]);
    await nativeGit(work, ["push", "-q", repo, "HEAD:main"]);
  }

  const divergedAt = async () =>
    (await projects.get(identity, projectId)).remoteDivergedAt;

  beforeAll(async () => {
    await migrateToLatest({ db });
    temp = await fs.mkdtemp(path.join(os.tmpdir(), "published-sync-"));
    manager = new ProjectManager(
      new FsBackend(path.join(temp, "dev")),
      new FsRemoteBackend(path.join(temp, "origin")),
    );
    await db
      .insertInto("tenants")
      .values({ id: identity.tenantId, name: "test" })
      .execute();
    await manager.create(identity.tenantId, projectId, {
      name: "Company",
      externalUserId: identity.externalUserId,
    });
    origin = path.join(temp, "origin", identity.tenantId, `${projectId}.git`);
    // The company's repository on its code host, as the project was imported.
    const hosted = path.join(temp, "hosted");
    await fs.mkdir(hosted);
    codeHost = path.join(hosted, "company.git");
    await nativeGit(temp, ["clone", "-q", "--bare", origin, codeHost]);
    // A code host serves a commit of the repository asked for by its id:
    // how following learns that a main it did not record is the code
    // host's own (ADR 0371).
    for (const key of ["allowReachableSHA1InWant", "allowFilter"])
      await nativeGit(codeHost, ["config", `uploadpack.${key}`, "true"]);
    server = await gitHttpServer(hosted);
    await db
      .insertInto("projects")
      .values({
        id: projectId,
        tenant_id: identity.tenantId,
        name: "Company",
        remote_url: `${server.url}/company.git`,
        remote_ownership: "attached",
        remote_branch: "main",
        default_branch: "main",
      })
      .execute();
    projects = new ProjectsService(db, manager);
    const forge = fakeCodeHost({
      db,
      projectManager: manager,
      remoteBase: server.url,
    });
    sync = new RemoteSyncService(
      db,
      manager,
      forge.codeHosts,
      async (input) => {
        published.push(input);
      },
    );
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await db.destroy();
    if (temp) await fs.rm(temp, { recursive: true, force: true });
  });

  it("publishes what it receives, so following enablements move", async () => {
    await commitTo(codeHost, "agents.md");
    const pulled = await sync.syncPublished({ identity, projectId });
    expect(pulled.status).toBe("pulled");
    expect(published).toEqual([
      {
        projectId,
        commitSha: pulled.status === "pulled" ? pulled.remoteSha : "",
      },
    ]);
    expect((await sync.syncPublished({ identity, projectId })).status).toBe(
      "up-to-date",
    );
    expect(published).toHaveLength(1);
    published.length = 0;
    // What arrived is the commit the code host's branch stands on, and
    // not the commits before it (ADR 0371): the code host keeps those.
    expect(await nativeGit(origin, ["rev-list", "--count", "main"])).toBe(
      "1\n",
    );
    expect((await nativeGit(codeHost, ["rev-parse", "main"])).trim()).toBe(
      pulled.status === "pulled" ? pulled.remoteSha : "",
    );
  }, 60_000);

  it("refuses a deploy onto the main it follows, on every surface", async () => {
    const deployment = new DeploymentService(
      manager,
      undefined,
      async () => `${server.url}/company.git`,
    );
    await expect(
      deployment.deploy(identity.tenantId, projectId, "member-1", {
        message: "Straight onto main",
        files: { "direct.md": "direct\n" },
      }),
    ).rejects.toThrow(/published from .*Open a pull request/);
    expect((await sync.syncPublished({ identity, projectId })).status).toBe(
      "up-to-date",
    );
  }, 60_000);

  it("records since when main diverged, and clears it once they converge", async () => {
    await commitTo(codeHost, "roles.json");
    expect((await sync.syncPublished({ identity, projectId })).status).toBe(
      "pulled",
    );
    expect(await divergedAt()).toBeNull();

    // A direct deploy on the server, then a merge on the code host.
    await commitTo(origin, "deployed.md");
    await commitTo(codeHost, "merged.md");
    expect((await sync.syncPublished({ identity, projectId })).status).toBe(
      "diverged",
    );
    const since = await divergedAt();
    expect(since).not.toBeNull();
    // Still diverged: the first moment is kept.
    await sync.syncPublished({ identity, projectId });
    expect(await divergedAt()).toBe(since);

    // Someone reconciles: the code host merges the server's commit.
    const work = await fs.mkdtemp(path.join(temp, "reconcile-"));
    await nativeGit(temp, ["clone", "-q", codeHost, work]);
    await nativeGit(work, [...author, "pull", "-q", "--no-rebase", origin]);
    await nativeGit(work, ["push", "-q", codeHost, "HEAD:main"]);
    expect((await sync.syncPublished({ identity, projectId })).status).toBe(
      "pulled",
    );
    expect(await divergedAt()).toBeNull();
  }, 60_000);
  it("gives a chat one commit only on a project that follows the repository", async () => {
    await commitTo(codeHost, "history.md");
    const url = `${server.url}/company.git`;
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url, branch: "main" }),
      history: (input) =>
        baseHistoryOf({ db, projectManager: manager, ...input }),
    });
    /** How many commits a chat's base brings into the project's mirror. */
    const fetched = async (project: string) => {
      const mirror = manager.mirrorPath({
        tenantId: identity.tenantId,
        projectId: project,
      });
      if (!mirror) throw new Error("no mirror");
      const base = await workspaces.fetch({
        identity,
        projectId: project,
        sessionId: crypto.randomUUID(),
        ref: "main",
        pin: "refs/sessions/base",
      });
      return Number(
        (await nativeGit(mirror, ["rev-list", "--count", base.commit])).trim(),
      );
    };
    const all = Number(
      (await nativeGit(codeHost, ["rev-list", "--count", "main"])).trim(),
    );
    expect(all).toBeGreaterThan(2);
    // It follows the repository: the code host keeps the history.
    expect(
      await followedRepository({ db, projectManager: manager, ...scope }),
    ).toBe(url);
    expect(await fetched(projectId)).toBe(1);

    // A repository Work created: its main is written and merged here, so
    // its chats, like its main, keep every commit.
    const owned = crypto.randomUUID();
    await manager.create(identity.tenantId, owned, { name: "Owned" });
    await db
      .insertInto("projects")
      .values({
        id: owned,
        tenant_id: identity.tenantId,
        name: "Owned",
        remote_url: url,
        remote_ownership: "owned",
        remote_branch: "main",
        default_branch: "main",
      })
      .execute();
    expect(
      await followedRepository({
        db,
        projectManager: manager,
        tenantId: identity.tenantId,
        projectId: owned,
      }),
    ).toBeNull();
    expect(await fetched(owned)).toBe(all);

    // A project with no repository at all, and a person's own folder.
    const unlinked = crypto.randomUUID();
    await db
      .insertInto("projects")
      .values({ id: unlinked, tenant_id: identity.tenantId, name: "Own" })
      .execute();
    expect(
      await baseHistoryOf({
        db,
        projectManager: manager,
        tenantId: identity.tenantId,
        projectId: unlinked,
      }),
    ).toBe("whole");
    expect(
      await baseHistoryOf({
        db,
        projectManager: { localPath: async () => "/Users/someone/company" },
        ...scope,
      }),
    ).toBe("whole");
  }, 60_000);
  it("says what changed between two bases on a replica that never held the old one, or that it is not known", async () => {
    const url = `${server.url}/company.git`;
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url, branch: "main" }),
      history: (input) =>
        baseHistoryOf({ db, projectManager: manager, ...input }),
    });
    const sessionId = crypto.randomUUID();
    const mirror = manager.mirrorPath(scope);
    if (!mirror) throw new Error("no mirror");
    const old = (await nativeGit(codeHost, ["rev-parse", "main"])).trim();
    await commitTo(codeHost, "moved.md");
    // This replica's mirror was made after the chat last moved: it holds
    // the new base, which it has just fetched, and not the old one.
    await fs.rm(mirror, { recursive: true, force: true });
    const to = await workspaces.fetch({
      identity,
      projectId,
      sessionId,
      ref: "main",
      pin: "refs/work/move/next",
    });
    expect(
      await workspaces.changedFiles({
        identity,
        projectId,
        sessionId,
        from: old,
        to: to.commit,
      }),
    ).toEqual({ files: ["moved.md"], total: 1 });
    // A base the code host no longer has cannot be compared.
    expect(
      await workspaces.changedFiles({
        identity,
        projectId,
        sessionId,
        from: "1".repeat(40),
        to: to.commit,
      }),
    ).toBe("unknown");
  }, 60_000);
  it("compares a chat's commit with a commit of the repository the chat does not stand on", async () => {
    const url = `${server.url}/company.git`;
    const workspaces = new SessionWorkspaces({
      projectManager: manager,
      origin: async () => ({ url, branch: "main" }),
      history: (input) =>
        baseHistoryOf({ db, projectManager: manager, ...input }),
    });
    // A pull request: one commit on a branch of the code host's main, a
    // main no earlier chat pinned (a pin keeps its commit in the origin,
    // ADR 0376, where this chat's repository could read it).
    await commitTo(codeHost, "unpinned.md");
    const base = (await nativeGit(codeHost, ["rev-parse", "main"])).trim();
    const work = await fs.mkdtemp(path.join(temp, "feature-"));
    await nativeGit(temp, ["clone", "-q", codeHost, work]);
    await fs.writeFile(path.join(work, "feature.ts"), "export {};\n");
    await nativeGit(work, ["add", "."]);
    await nativeGit(work, [...author, "commit", "-qm", "A pull request"]);
    await nativeGit(work, ["push", "-q", codeHost, "HEAD:refs/heads/feature"]);
    const sessionId = crypto.randomUUID();
    const head = await workspaces.fetch({
      identity,
      projectId,
      sessionId,
      ref: "feature",
      pin: basePin(sessionId),
    });
    await manager.setSessionBase({
      ...scope,
      sessionId,
      pin: basePin(sessionId),
      commit: head.commit,
      history: await workspaces.history(scope),
    });
    const copy = await manager.openSessionRepository({ ...scope, sessionId });
    try {
      // The chat stands on the head alone: the pull request's base is a
      // commit of the repository its ref never held.
      const compare = () =>
        changedPaths({ repoPath: copy.repoPath, from: base, to: head.commit });
      expect(await compare()).toMatchObject({ complete: false, paths: [] });
      await workspaces.bring({
        identity,
        projectId,
        sessionId,
        commit: base,
        repoPath: copy.repoPath,
      });
      expect(await compare()).toEqual({
        paths: ["feature.ts"],
        truncated: false,
        complete: true,
      });
      // The chat's own history is as it was: its checkpoint, on the head.
      expect(copy.checkpoint).not.toBeNull();
      expect(
        (
          await nativeGit(copy.repoPath, [
            "rev-list",
            "--count",
            copy.checkpoint ?? "",
          ])
        ).trim(),
      ).toBe("2");
      // A commit the code host does not have is not brought.
      await expect(
        workspaces.bring({
          identity,
          projectId,
          sessionId,
          commit: "1".repeat(40),
          repoPath: copy.repoPath,
        }),
      ).rejects.toThrow(/Could not fetch/);
    } finally {
      await copy.dispose();
    }
  }, 60_000);

  it("fetches such a commit as the project's following does, and with a member's connection only where the project has none, as that member", async () => {
    const url = `${server.url}/company.git`;
    const base = (await nativeGit(codeHost, ["rev-parse", "main"])).trim();
    const member = {
      identity: { tenantId: identity.tenantId, externalUserId: "owner" },
      bindings: [
        {
          connectionId: crypto.randomUUID(),
          alias: "code-host",
          providerKind: "github",
          principalKind: "member" as const,
          capabilities: ["git"],
        },
      ],
    };
    // Someone other than the chat's owner asks (a project's workflow).
    const caller = { tenantId: identity.tenantId, externalUserId: "workflow" };
    const resolvedAs: string[] = [];
    const workspacesWith = (projectCredentials: boolean) =>
      new SessionWorkspaces({
        projectManager: manager,
        origin: async () => ({
          url,
          branch: "main",
          ...(projectCredentials
            ? { credentials: { username: "project", password: "secret" } }
            : {}),
        }),
        history: (input) =>
          baseHistoryOf({ db, projectManager: manager, ...input }),
        bindingCredentials: async (input) => {
          resolvedAs.push(input.identity.externalUserId);
          return { username: "member", password: "secret" };
        },
      });
    for (const projectCredentials of [true, false]) {
      const workspaces = workspacesWith(projectCredentials);
      const sessionId = crypto.randomUUID();
      const head = await workspaces.fetch({
        identity,
        projectId,
        sessionId,
        ref: "main",
        pin: basePin(sessionId),
      });
      await manager.setSessionBase({
        ...scope,
        sessionId,
        pin: basePin(sessionId),
        commit: head.commit,
        history: await workspaces.history(scope),
      });
      const copy = await manager.openSessionRepository({ ...scope, sessionId });
      try {
        resolvedAs.length = 0;
        await workspaces.bring({
          identity: caller,
          projectId,
          sessionId,
          commit: base,
          repoPath: copy.repoPath,
          member,
        });
        // The project's own credentials sign it; only a project with none
        // uses the member's connection, resolved as the member.
        expect(resolvedAs).toEqual(projectCredentials ? [] : ["owner"]);
      } finally {
        await copy.dispose();
      }
    }
  }, 60_000);
});
