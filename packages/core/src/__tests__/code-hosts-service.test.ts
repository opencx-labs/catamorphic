import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { type DB, DEFAULT_SCHEMA, migrateToLatest } from "@catamorphic/db";
import {
  FsBackend,
  InMemoryObjectStore,
  nativeGit,
  ObjectRemoteBackend,
  ProjectManager,
} from "@catamorphic/git";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../identity.js";
import {
  CodeHostNotConnectedError,
  ProjectAlreadyLinkedError,
  ProjectNotDeployedError,
} from "../services/code-hosts-service.js";
import { MemoryCredentialVault } from "../services/credential-vault.js";
import { fakeCodeHost, gitHttpServer } from "./code-host-fixture.js";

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

/** ADR 0177: every code-host operation acts through one connection. */
const database = new PGlite({ extensions: { pgcrypto } });
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite: database }),
  plugins: [new WithSchemaPlugin(DEFAULT_SCHEMA)],
});
const tenantId = crypto.randomUUID();
const admin: Identity = { tenantId, externalUserId: "admin" };
const alice: Identity = { tenantId, externalUserId: "alice" };
const bob: Identity = { tenantId, externalUserId: "bob" };
const author = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.invalid",
];
let temp: string;
let manager: ProjectManager;
const checkout = (projectId: string) => path.join(temp, "checkouts", projectId);

async function bareRepository(name: string, files: Record<string, string>) {
  const bare = path.join(temp, "remotes", `${name}.git`);
  const seed = path.join(temp, "seeds", name);
  await fs.mkdir(bare, { recursive: true });
  await fs.mkdir(seed, { recursive: true });
  await nativeGit(bare, ["init", "--bare", "-b", "trunk"]);
  if (Object.keys(files).length === 0) return bare;
  await nativeGit(seed, ["init", "-b", "trunk"]);
  for (const [file, content] of Object.entries(files))
    await fs.writeFile(path.join(seed, file), content);
  await nativeGit(seed, ["add", "."]);
  await nativeGit(seed, [...author, "commit", "-m", "seed"]);
  await nativeGit(seed, ["push", bare, "trunk"]);
  return bare;
}

async function linkedProject(remoteUrl: string) {
  const id = crypto.randomUUID();
  await db
    .insertInto("projects")
    .values({
      id,
      tenant_id: tenantId,
      name: id,
      remote_url: remoteUrl,
      remote_ownership: "attached",
      remote_branch: "trunk",
      default_branch: "trunk",
    })
    .execute();
  return id;
}

beforeAll(async () => {
  await migrateToLatest({ db });
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "code-hosts-"));
  await db.insertInto("tenants").values({ id: tenantId, name: "t" }).execute();
  const resolve = async (_tenant: string, projectId: string) => {
    const dir = checkout(projectId);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  };
  manager = new ProjectManager(
    new FsBackend(path.join(temp, "internal"), resolve),
    undefined,
    resolve,
  );
}, 30_000);

afterAll(async () => {
  await closeOrigins();
  await db.destroy();
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

describe("CodeHostsService", () => {
  it("acts as the caller's own connection, else the organization's service connection", async () => {
    const forge = fakeCodeHost({
      db,
      projectManager: manager,
      remoteBase: temp,
    });
    const remoteUrl = path.join(temp, "remotes", "shared.git");
    const projectId = await linkedProject(remoteUrl);
    const credentials = (
      identity: Identity,
      principal?: "member" | "service",
    ) =>
      forge.codeHosts.gitCredentials({
        identity,
        projectId,
        remoteUrl,
        access: "read",
        ...(principal ? { principal } : {}),
      });

    expect(await credentials(alice)).toBeUndefined();
    await forge.connectService(admin, "org-token");
    expect((await credentials(alice))?.password).toBe("org-token");

    await forge.connectPersonal(alice, "alice-token");
    expect((await credentials(alice))?.password).toBe("alice-token");
    expect((await credentials(alice, "service"))?.password).toBe("org-token");
    expect(await credentials(bob, "member")).toBeUndefined();
    expect((await credentials(bob))?.password).toBe("org-token");

    // A project's own service connection of that name wins over the tenant's.
    await forge.connectService(admin, "project-token", projectId);
    expect((await credentials(bob))?.password).toBe("project-token");

    // Remotes no provider serves get no credentials at all.
    expect(
      await forge.codeHosts.gitCredentials({
        identity: alice,
        projectId,
        remoteUrl: "https://elsewhere.test/repo.git",
        access: "read",
      }),
    ).toBeUndefined();
  });

  it("reads a pull request by its address with the caller's own connection only", async () => {
    const forge = fakeCodeHost({
      db,
      projectManager: manager,
      remoteBase: temp,
    });
    // The tenant's service connection (from above) reads for no one.
    const carol: Identity = { tenantId, externalUserId: "carol" };
    const url = `${temp}/remotes/shared/pull/7`;
    await expect(
      forge.codeHosts.pullRequestStatus({ identity: carol, url }),
    ).rejects.toBeInstanceOf(CodeHostNotConnectedError);
    await forge.connectPersonal(carol, "carol-token");
    expect(
      await forge.codeHosts.pullRequestStatus({ identity: carol, url }),
    ).toMatchObject({ number: 7, author: "carol-token", state: "open" });
    // An address its host takes for no pull request, or no host serves.
    expect(
      await forge.codeHosts.pullRequestStatus({
        identity: carol,
        url: `${temp}/remotes/shared`,
      }),
    ).toBeNull();
    expect(
      await forge.codeHosts.pullRequestStatus({
        identity: carol,
        url: "https://elsewhere.test/a/b/pull/1",
      }),
    ).toBeNull();
  });

  it("refreshes a lapsed personal token before acting", async () => {
    const forge = fakeCodeHost({
      db,
      projectManager: manager,
      remoteBase: temp,
    });
    const frank: Identity = { tenantId, externalUserId: "frank" };
    forge.provider.refresh = async () => ({
      material: new TextEncoder().encode("frank-fresh"),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await forge.connections.savePersonal({
      identity: frank,
      providerKind: "forge",
      authorized: {
        material: new TextEncoder().encode("frank-stale"),
        expiresAt: new Date(Date.now() - 1_000),
      },
    });
    const remoteUrl = path.join(temp, "remotes", "shared.git");
    const projectId = await linkedProject(remoteUrl);
    expect(
      (
        await forge.codeHosts.gitCredentials({
          identity: frank,
          projectId,
          remoteUrl,
          access: "read",
          principal: "member",
        })
      )?.password,
    ).toBe("frank-fresh");
  });

  it("personal authorization runs the provider's challenge and re-authorizing rotates it", async () => {
    const forge = fakeCodeHost({
      db,
      projectManager: manager,
      remoteBase: temp,
    });
    const carol: Identity = { tenantId, externalUserId: "carol" };
    const authorize = async (token: string) => {
      const started = await forge.connections.beginPersonalAuthorization({
        identity: carol,
        providerKind: "forge",
        redirectUri: "https://work.test/callback",
      });
      expect(started.challenge.kind).toBe("form");
      return forge.connections.completeAuthorization({
        identity: carol,
        state: started.authorizationId,
        callback: { token },
      });
    };
    const first = await authorize("carol-1");
    expect(first).toMatchObject({
      principalKind: "member",
      projectId: null,
      ownerExternalUserId: "carol",
      account: { login: "carol-1" },
    });
    const second = await authorize("carol-2");
    expect(second.id).toBe(first.id);
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(
      await forge.codeHosts.personalConnection({
        identity: carol,
        provider: "forge",
      }),
    ).toMatchObject({ id: first.id, account: { login: "carol-2" } });
  });

  it("imports a repository as an attached project through the caller's connection", async () => {
    const forge = fakeCodeHost({
      db,
      projectManager: manager,
      remoteBase: temp,
    });
    const dave: Identity = { tenantId, externalUserId: "dave" };
    const bare = await bareRepository("imported", { "README.md": "hello" });
    forge.host.repository = async ({ fullName }) => ({
      fullName,
      name: "imported",
      owner: "acme",
      private: true,
      defaultBranch: "trunk",
      cloneUrl: bare,
      description: null,
      pushedAt: null,
    });
    await expect(
      forge.codeHosts.importRepository({
        identity: dave,
        provider: "forge",
        fullName: "acme/imported",
      }),
    ).rejects.toThrow(CodeHostNotConnectedError);
    await forge.connectPersonal(dave, "dave-token");
    const project = await forge.codeHosts.importRepository({
      identity: dave,
      provider: "forge",
      fullName: "acme/imported",
    });
    expect(project).toMatchObject({
      name: "imported",
      remoteUrl: bare,
      remoteOwnership: "attached",
      defaultBranch: "trunk",
    });
    expect(forge.gitCalls).toContainEqual({
      token: "dave-token",
      access: "read",
      remoteUrl: bare,
    });
    expect(
      await fs.readFile(path.join(checkout(project.id), "README.md"), "utf8"),
    ).toBe("hello");
  });

  it("publishes an unlinked project to a new repository it owns, once", async () => {
    const forge = fakeCodeHost({
      db,
      projectManager: manager,
      remoteBase: temp,
    });
    const erin: Identity = { tenantId, externalUserId: "erin" };
    await forge.connectPersonal(erin, "erin-token");
    const bare = await bareRepository("published", {});
    forge.host.createRepository = async ({ name }) => ({
      fullName: `erin/${name}`,
      name,
      owner: "erin",
      private: true,
      defaultBranch: "trunk",
      cloneUrl: bare,
      description: null,
      pushedAt: null,
    });
    const created = await db
      .insertInto("projects")
      .values({ id: crypto.randomUUID(), tenant_id: tenantId, name: "notes" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const dir = checkout(created.id);
    await fs.mkdir(dir, { recursive: true });
    await nativeGit(dir, ["init", "-b", "main"]);
    await fs.writeFile(path.join(dir, "notes.md"), "mine");
    await nativeGit(dir, ["add", "."]);
    await nativeGit(dir, [...author, "commit", "-m", "notes"]);

    const published = await forge.codeHosts.publishProject({
      identity: erin,
      projectId: created.id,
      provider: "forge",
      name: "notes",
    });
    expect(published).toEqual({ fullName: "erin/notes", remoteUrl: bare });
    expect(
      await db
        .selectFrom("projects")
        .select(["remote_url", "remote_ownership"])
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ remote_url: bare, remote_ownership: "owned" });
    expect((await nativeGit(bare, ["show", "trunk:notes.md"])).trim()).toBe(
      "mine",
    );
    expect(forge.gitCalls).toContainEqual({
      token: "erin-token",
      access: "write",
      remoteUrl: bare,
    });
    await expect(
      forge.codeHosts.publishProject({
        identity: erin,
        projectId: created.id,
        provider: "forge",
        name: "notes",
      }),
    ).rejects.toThrow(ProjectAlreadyLinkedError);
  });

  it("publishes a server project's published program, and refuses one with nothing published before creating anything", async () => {
    // A server project: no folder of its own, its program in an origin.
    const server = new ProjectManager(
      new FsBackend(path.join(temp, "server")),
      newOrigin({
        store: new InMemoryObjectStore(),
        cachePath: originCache(),
      }),
    );
    // A bare repository that reads the origin pushes over HTTP, as it would
    // to a code host: nothing is checked out (ADR 0374).
    const bare = await bareRepository("server-published", {});
    const http = await gitHttpServer(path.join(temp, "remotes"));
    const cloneUrl = `${http.url}/server-published.git`;
    const forge = fakeCodeHost({
      db,
      projectManager: server,
      remoteBase: http.url,
    });
    const gail: Identity = { tenantId, externalUserId: "gail" };
    await forge.connectPersonal(gail, "gail-token");
    const created: string[] = [];
    forge.host.createRepository = async ({ name }) => {
      created.push(name);
      return {
        fullName: `gail/${name}`,
        name,
        owner: "gail",
        private: true,
        defaultBranch: "trunk",
        cloneUrl,
        description: null,
        pushedAt: null,
      };
    };
    const project = await db
      .insertInto("projects")
      .values({ id: crypto.randomUUID(), tenant_id: tenantId, name: "plan" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const publish = () =>
      forge.codeHosts.publishProject({
        identity: gail,
        projectId: project.id,
        provider: "forge",
        name: "plan",
      });

    try {
      await expect(publish()).rejects.toThrow(ProjectNotDeployedError);
      expect(created).toEqual([]);
      expect(
        await db
          .selectFrom("projects")
          .select("remote_url")
          .where("id", "=", project.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ remote_url: null });

      await server.publishFiles({
        tenantId,
        projectId: project.id,
        files: { "plan.md": "ship it" },
        message: "Plan",
        author: { name: "Gail", email: "gail@example.invalid" },
      });
      expect(await publish()).toEqual({
        fullName: "gail/plan",
        remoteUrl: cloneUrl,
      });
      expect(created).toEqual(["plan"]);
      expect((await nativeGit(bare, ["show", "trunk:plan.md"])).trim()).toBe(
        "ship it",
      );
    } finally {
      await http.close();
    }
  });

  it("links one repository when publishes race, here or on another replica", async () => {
    const frank: Identity = { tenantId, externalUserId: "frank" };
    // Replicas share the organization's vault, as they would in production.
    const vault = new MemoryCredentialVault();
    const replica = async (name: string) => {
      const forge = fakeCodeHost({
        db,
        projectManager: manager,
        remoteBase: temp,
        vault,
      });
      await forge.connectPersonal(frank, "frank-token");
      const bare = await bareRepository(name, {});
      const created: string[] = [];
      forge.host.createRepository = async ({ name: repo }) => {
        created.push(repo);
        return {
          fullName: `frank/${repo}`,
          name: repo,
          owner: "frank",
          private: true,
          defaultBranch: "main",
          cloneUrl: bare,
          description: null,
          pushedAt: null,
        };
      };
      return { forge, bare, created };
    };
    const project = await db
      .insertInto("projects")
      .values({ id: crypto.randomUUID(), tenant_id: tenantId, name: "race" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const dir = checkout(project.id);
    await fs.mkdir(dir, { recursive: true });
    await nativeGit(dir, ["init", "-b", "main"]);
    await fs.writeFile(path.join(dir, "race.md"), "race");
    await nativeGit(dir, ["add", "."]);
    await nativeGit(dir, [...author, "commit", "-m", "race"]);
    const publish = (forge: Awaited<ReturnType<typeof replica>>["forge"]) =>
      forge.codeHosts.publishProject({
        identity: frank,
        projectId: project.id,
        provider: "forge",
        name: "race",
      });

    // A double submit on one replica creates one repository.
    const here = await replica("race-here");
    const [first, second] = await Promise.allSettled([
      publish(here.forge),
      publish(here.forge),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({
      status: "rejected",
      reason: expect.any(ProjectAlreadyLinkedError),
    });
    expect(here.created).toEqual(["race"]);

    // Two replicas publishing at once create one repository between them:
    // the claim in Postgres makes the second wait, and it then finds the
    // project linked (ADR 0193).
    await db
      .updateTable("projects")
      .set({ remote_url: null, remote_ownership: null })
      .where("id", "=", project.id)
      .execute();
    const there = await replica("race-there");
    const elsewhere = await replica("race-elsewhere");
    for (const side of [there, elsewhere]) {
      const create = side.forge.host.createRepository;
      if (!create) throw new Error("No repository creation");
      side.forge.host.createRepository = async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return create(input);
      };
    }
    const raced = await Promise.allSettled([
      publish(there.forge),
      publish(elsewhere.forge),
    ]);
    expect(
      raced.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(raced.find((result) => result.status === "rejected")).toMatchObject({
      reason: expect.any(ProjectAlreadyLinkedError),
    });
    expect([...there.created, ...elsewhere.created]).toEqual(["race"]);
    const linked = there.created.length > 0 ? there : elsewhere;
    expect(
      await db
        .selectFrom("projects")
        .select("remote_url")
        .where("id", "=", project.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ remote_url: linked.bare });
  });
});
