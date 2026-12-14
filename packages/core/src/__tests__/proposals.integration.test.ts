import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import {
  FsBackend,
  FsRemoteBackend,
  nativeGit,
  ProjectManager,
  prepareScratchRoot,
} from "@catamorphic/git";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatamorphicCore } from "../core.js";
import type { Identity } from "../identity.js";
import { AccessDeniedError } from "../services/artifact-scope.js";
import { MemoryCredentialVault } from "../services/credential-vault.js";
import { DocumentPathError } from "../services/documents-service.js";
import { proposalBranch } from "../services/proposals-service.js";
import {
  connectForgeService,
  fakeForge,
  gitHttpServer,
} from "./code-host-fixture.js";
import { testEnvironmentProvider } from "./test-environment.js";

/**
 * ADR 0055: a member proposes a program change; it lands as a branch from
 * the shared main, authored as the member, on the project origin; with the
 * organization's service connection for a code host, as a pull request
 * (ADR 0177).
 */

const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_proposals_${crypto.randomUUID().replaceAll("-", "")}`;
const root: Identity = {
  tenantId: crypto.randomUUID(),
  externalUserId: "root",
};

/**
 * The folder this file's operations make their repositories in (ADR
 * 0374): its own, so what other test processes make at the same time in
 * the system's temporary folder is never counted as this file's.
 */
let scratch = "";

/**
 * What a proposal could leave behind: a repository an operation made in
 * the scratch folder, or a checkout in the system's temporary folder,
 * which no operation makes any more.
 */
const leftBehind = async () =>
  new Set([
    ...(await fs.readdir(scratch)).filter((entry) => entry.startsWith("work-")),
    ...(await fs.readdir(os.tmpdir())).filter((entry) =>
      entry.startsWith("catamorphic-checkout-"),
    ),
  ]);

/**
 * Run `fn` and return what it left in the temporary folder: a proposal
 * is written in repositories made for it and removed with it (ADR 0374).
 */
async function leavesBehind<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; left: string[] }> {
  const before = await leftBehind();
  const result = await fn();
  const after = await leftBehind();
  return { result, left: [...after].filter((entry) => !before.has(entry)) };
}

describe("proposal branch names (pure)", () => {
  it("are per member, slugged, stamped", () => {
    expect(
      proposalBranch(
        "Fix refund policy!",
        "alice@acme",
        new Date(Date.UTC(2026, 7, 18, 9, 5, 7)),
      ),
    ).toBe("work/proposals/alice-acme/fix-refund-policy-20260818-090507");
  });
});

describeIf("ProposalsService (ADR 0055)", () => {
  let tmpDir: string;
  let db: ReturnType<typeof createDatabase>;
  let core: CatamorphicCore;
  let projectManager: ProjectManager;
  let projectId: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-proposals-"));
    scratch = path.join(tmpDir, "scratch");
    await fs.mkdir(scratch);
    await prepareScratchRoot({ directory: scratch });
    projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "dev")),
      new FsRemoteBackend(path.join(tmpDir, "origin")),
    );
    db = createDatabase({ connectionString, schema, poolSize: 4 });
    await migrateToLatest({ db, schema });
    core = new CatamorphicCore({
      db,
      projectManager,
      environmentProvider: testEnvironmentProvider(),
    });
    const project = await core.projects.create(root, { name: "brain" });
    projectId = project.id;
    await projectManager.publishFiles({
      tenantId: root.tenantId,
      projectId,
      files: { "docs/handbook.md": "# Handbook\n\nRefunds take 5 days.\n" },
      message: "docs",
      author: { name: "root", email: "root@example.com" },
    });
  }, 120_000);

  afterAll(async () => {
    await sql.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).execute(db);
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("a member's proposal lands as a branch from main on the origin, authored as them", async () => {
    const alice: Identity = {
      ...root,
      externalUserId: "alice",
      scope: [{ kind: "document", projectId, path: "docs/**" }],
    };
    const { result, left } = await leavesBehind(() =>
      core.proposals.propose({
        identity: alice,
        projectId,
        title: "Refunds now take 3 days",
        body: "Support confirmed the new SLA.",
        changes: [
          {
            path: "docs/handbook.md",
            content: "# Handbook\n\nRefunds take 3 days.\n",
          },
          { path: "docs/faq.md", content: "# FAQ\n" },
        ],
      }),
    );
    // Written with no working tree, and nothing of it is left behind.
    expect(left).toEqual([]);
    expect(result.branch).toMatch(
      /^work\/proposals\/alice\/refunds-now-take-3-days-/,
    );
    expect(result.pullRequest).toBeUndefined();

    // Read the branch back from the origin.
    const reviewer = await projectManager.openOrigin({
      tenantId: root.tenantId,
      projectId,
      refs: [`refs/heads/${result.branch}`, "refs/heads/main"],
    });
    try {
      const files = await reviewer.readFilesAtRef(
        `refs/heads/${result.branch}`,
        { prefix: "docs/" },
      );
      expect(files["docs/handbook.md"]).toContain("3 days");
      expect(files["docs/faq.md"]).toBe("# FAQ\n");
      // main is untouched.
      const main = await reviewer.readFilesAtRef("refs/heads/main", {
        prefix: "docs/",
      });
      expect(main["docs/handbook.md"]).toContain("5 days");
      expect(main["docs/faq.md"]).toBeUndefined();
      const [name, ...message] = (
        await nativeGit(reviewer.repoPath, [
          "log",
          "-1",
          "--format=%an%n%B",
          `refs/heads/${result.branch}`,
        ])
      ).split("\n");
      expect(name).toBe("alice");
      expect(message.join("\n")).toContain("Proposed by alice via Work");
    } finally {
      await reviewer.dispose();
    }
  });

  it("opens a pull request through the organization's service connection (ADR 0177)", async () => {
    const repositories = path.join(tmpDir, "hosted");
    const bare = path.join(repositories, "hosted.git");
    await fs.mkdir(bare, { recursive: true });
    await nativeGit(bare, ["init", "--bare", "-b", "main"]);
    const published = await projectManager.openOrigin({
      tenantId: root.tenantId,
      projectId,
      refs: ["refs/heads/main"],
    });
    try {
      await nativeGit(published.repoPath, [
        "push",
        "--",
        bare,
        "refs/heads/main:refs/heads/main",
      ]);
    } finally {
      await published.dispose();
    }
    const server = await gitHttpServer(repositories);
    const remoteUrl = `${server.url}/hosted.git`;
    const forge = fakeForge({ remoteBase: `${server.url}/` });
    const vault = new MemoryCredentialVault();
    const hosted = new CatamorphicCore({
      db,
      projectManager,
      environmentProvider: testEnvironmentProvider(),
      credentialVault: vault,
      connectionProviders: [forge.provider],
      codeHosts: [forge.host],
    });
    expect(hosted.proposalsOpenPullRequests).toBe(true);
    await db
      .updateTable("projects")
      .set({ remote_url: remoteUrl, remote_ownership: "attached" })
      .where("id", "=", projectId)
      .execute();
    const alice: Identity = {
      ...root,
      externalUserId: "alice",
      scope: [{ kind: "document", projectId, path: "docs/**" }],
    };
    const propose = () =>
      hosted.proposals.propose({
        identity: alice,
        projectId,
        title: "Refunds take 2 days",
        changes: [
          {
            path: "docs/handbook.md",
            content: "# Handbook\n\nRefunds take 2 days.\n",
          },
        ],
      });
    try {
      // A member's own connection does not act for proposals.
      if (!hosted.connections) throw new Error("expected connections");
      await hosted.connections.savePersonal({
        identity: alice,
        providerKind: "forge",
        authorized: { material: new TextEncoder().encode("alice-token") },
      });
      expect((await propose()).pullRequest).toBeUndefined();
      expect(forge.createPullRequest).not.toHaveBeenCalled();

      await connectForgeService({
        connections: hosted.connections,
        admin: root,
        token: "org-token",
      });
      const { result, left } = await leavesBehind(propose);
      expect(left).toEqual([]);
      expect(result.pullRequest).toEqual({
        url: "https://forge.test/pr/org-token",
        number: 1,
      });
      expect(forge.createPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({ head: result.branch, base: "main" }),
      );
      expect(forge.gitCalls).toContainEqual({
        token: "org-token",
        access: "write",
        remoteUrl,
      });
      expect(
        await nativeGit(bare, ["show", `${result.branch}:docs/handbook.md`]),
      ).toContain("2 days");
    } finally {
      await server.close();
      await db
        .updateTable("projects")
        .set({ remote_url: null, remote_ownership: null })
        .where("id", "=", projectId)
        .execute();
    }
  });

  it("refuses store paths, empty proposals, and outsiders", async () => {
    const alice: Identity = {
      ...root,
      externalUserId: "alice",
      scope: [{ kind: "document", projectId, path: "docs/**" }],
    };
    await expect(
      core.proposals.propose({
        identity: alice,
        projectId,
        title: "x",
        changes: [{ path: "store/customers/acme/notes.md", content: "no" }],
      }),
    ).rejects.toThrow(DocumentPathError);
    await expect(
      core.proposals.propose({
        identity: alice,
        projectId,
        title: "x",
        changes: [],
      }),
    ).rejects.toThrow(DocumentPathError);
    const stranger: Identity = {
      ...root,
      externalUserId: "mallory",
      scope: [],
    };
    await expect(
      core.proposals.propose({
        identity: stranger,
        projectId,
        title: "x",
        changes: [{ path: "docs/handbook.md", content: "pwned" }],
      }),
    ).rejects.toThrow(AccessDeniedError);
  });
});
