import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { FsBackend, FsRemoteBackend, ProjectManager } from "@catamorphic/git";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import {
  type EnvironmentBinding,
  type EnvironmentRuntimeBinding,
  generateExecutorKeyPair,
  SANDBOX_CAPABILITIES,
} from "@catamorphic/sandbox";
import {
  cleanupTestResources,
  TestSandboxes,
} from "@catamorphic/sandbox/testing";
import { PROJECT_MANIFEST_PATH } from "@catamorphic/workflow/project-layout";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Identity, projectPrincipalIdentity } from "../identity.js";
import { CacheFillsService } from "../services/cache-fills.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import {
  admissionPolicy,
  ExecutionEnvironmentsService,
} from "../services/execution-environments-service.js";
import { inProcessTransferFetch as transferFetch } from "../services/in-process-transfer-fetch.js";
import { executeFileOperation } from "../services/machine-transfers.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import {
  nodeExecutor,
  openRemoteOperation,
  REMOTE_OPERATION_MAX_BYTES,
  type RemoteOperation,
  RemoteOperationQueue,
  registerExecutorKey,
} from "../services/remote-operations.js";
import { TransfersService } from "../services/transfers.js";
import { WorkerNodesService } from "../services/worker-nodes-service.js";
import {
  CHECKOUT_NEEDS_GATEWAY,
  type CheckoutGateway,
} from "../services/workspace-base.js";
import { WorkspaceCheckoutsService } from "../services/workspace-checkouts.js";
import { startCheckoutGateway } from "./test-checkout-gateway.js";

const ownedSandboxes = new TestSandboxes();
const execFileAsync = promisify(execFile);

/*
 * A cache fill's base arrives by Git (ADR 0366), end to end on a remote
 * executor: every operation the fill asks of its machine travels the
 * operations queue, sealed, to an executor that runs it in a real sandbox,
 * and that sandbox really fetches the published revision from a checkout
 * gateway. The base is there, and the grant that let it be fetched has
 * ended, before the sandbox's network widens for the fill command. Where
 * the sandbox cannot fetch, the base is uploaded a part an operation.
 */

// Cache fills take their generations from a sequence of the schema, so
// they run on Postgres, as the other cache tests do.
const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_fill_base_${crypto.randomUUID().replaceAll("-", "")}`;
const db = createDatabase({
  connectionString: connectionString || "postgresql://unused",
  schema,
  poolSize: 4,
});
const identity: Identity = {
  tenantId: "22222222-2222-4222-8222-222222222222",
  externalUserId: "ada",
};
/** What the fill command prints: the commit it stands on and what it sees. */
const FILL =
  'mkdir -p ~/.deps-cache && git rev-parse HEAD && cat package.json && echo "apps: $(ls apps | tr "\\n" " ")"';
/** One cone of the monorepo, as an Environment may check out. */
const SPARSE = [
  "git sparse-checkout set --cone apps/web .work",
  'git fetch --quiet --no-tags --depth=1 work "$WORK_BASE"',
  "git checkout --quiet --detach FETCH_HEAD",
].join("\n");

const capabilities = [
  SANDBOX_CAPABILITIES.images,
  SANDBOX_CAPABILITIES.egressPolicy,
  SANDBOX_CAPABILITIES.setupNetwork,
  SANDBOX_CAPABILITIES.caches,
];

describeIf("a cache fill's base arrives by Git (ADR 0366)", () => {
  let tmpDir: string;
  let projectId: string;
  let projectManager: ProjectManager;
  let local: LocalProcessSandboxProvider;
  let checkouts: WorkspaceCheckoutsService;
  let gateway: Awaited<ReturnType<typeof startCheckoutGateway>>;
  let executor: Awaited<ReturnType<typeof startExecutor>>;
  let fillsWith: (
    gatewayUrl: string | undefined,
    /** Who grants the checkout; the service itself when left out. */
    granting?: CheckoutGateway["checkouts"],
  ) => Promise<{ fills: CacheFillsService; commit: string }>;
  let environments: ExecutionEnvironmentsService;

  /**
   * The remote executor: it takes each operation from the queue, opens it,
   * and runs it in a local sandbox. A sandbox Work makes for its own checks
   * (`internal`) is answered here, since this machine cannot cut one off.
   */
  const startExecutor = async (lease: { id: string; token: string }) => {
    const address = {
      executor: nodeExecutor(lease.id),
      leaseToken: lease.token,
    };
    const keys = generateExecutorKeyPair();
    await registerExecutorKey({
      db,
      executor: address.executor,
      publicKey: keys.publicKey,
    });
    // Files move on transfers this process serves (ADR 0375).
    const transfers = new TransfersService({
      db,
      secret: "transfers-test-secret-of-thirty-two-bytes",
      url: ({ transferId }) =>
        `https://work.example.test/api/transfers/${transferId}`,
    });
    const queue = new RemoteOperationQueue(db, { transfers });
    const provider = queue.provider({
      ...address,
      leaseHeld: async (token) => token === lease.token,
      label: "The worker",
      workspaceRoot: local.workspaceRoot,
      // Commands run to their end in one operation here.
      processes: false,
      capabilities,
    });
    /** Every operation taken, in order, with its size as JSON. */
    const taken: Array<{ operation: RemoteOperation; bytes: number }> = [];
    /** What each command of a real sandbox printed. */
    const outputs: Array<{ command: string; result: string }> = [];
    const helpers = new Set<string>();
    const hooks = { widen: async () => {} };
    const run = async (operation: RemoteOperation): Promise<unknown> => {
      switch (operation.kind) {
        case "create": {
          if (operation.options.internal) {
            const id = `helper-${crypto.randomUUID()}`;
            helpers.add(id);
            return {
              id,
              providerId: id,
              sandboxType: "execution",
              status: "started",
            };
          }
          // The image, network and volume are the machine's to give; this
          // one runs processes, so they are recorded and not applied.
          return local.createSandbox({
            ...(operation.options.labels
              ? { labels: operation.options.labels }
              : {}),
          });
        }
        case "execute": {
          if (helpers.has(operation.sandboxId))
            return {
              exitCode: 0,
              result: operation.command.includes("du -sk") ? "2048\n" : "",
            };
          const result = await local.executeCommand(
            operation.sandboxId,
            operation.command,
            operation.options,
          );
          outputs.push({ command: operation.command, result: result.result });
          return result;
        }
        case "upload":
        case "file.write":
          if (helpers.has(operation.sandboxId)) return null;
          return executeFileOperation({
            provider: local,
            operation,
            fetch: transferFetch(transfers),
          });
        case "egress.widen":
          await hooks.widen();
          return null;
        case "egress.narrow":
          return null;
        case "stop":
          if (!helpers.has(operation.sandboxId))
            await local.stopSandbox(operation.sandboxId);
          return null;
        case "destroy":
          if (!helpers.has(operation.sandboxId))
            await local.destroySandbox(operation.sandboxId);
          return null;
        default:
          throw new Error(`The test executor runs no '${operation.kind}'`);
      }
    };
    const stopping = new AbortController();
    const working = (async () => {
      while (!stopping.signal.aborted) {
        const jobs = await queue.poll({
          ...address,
          pollId: crypto.randomUUID(),
          waitMs: 1_000,
          signal: stopping.signal,
          leaseHeld: async () => true,
        });
        for (const job of jobs) {
          const operation = openRemoteOperation({
            operationId: job.id,
            executor: address.executor,
            envelope: job.operation,
            privateKeys: [keys.privateKey],
          });
          taken.push({
            operation,
            bytes: Buffer.byteLength(JSON.stringify(operation)),
          });
          const receipt = await run(operation).then(
            (response) => ({ response }),
            (error: unknown) => ({
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          await queue.complete({
            ...address,
            operationId: job.id,
            ...receipt,
          });
        }
      }
    })();
    return {
      provider,
      taken,
      outputs,
      hooks,
      stop: async () => {
        stopping.abort();
        await working;
      },
    };
  };

  /** The checkout command's operation, as the executor took it. */
  const checkoutOperation = () =>
    executor.taken
      .map(({ operation }) => operation)
      .find(
        (operation) =>
          operation.kind === "execute" &&
          operation.command.includes("bash -ec"),
      );

  /** What happened on the machine, in order, in a word each. */
  const story = () =>
    executor.taken.flatMap(({ operation }) => {
      if (operation.kind === "execute") {
        if (operation.command === FILL) return ["fill"];
        if (operation.command.includes("git index-pack")) return ["install"];
        if (operation.command.includes("bash -ec")) return ["checkout"];
        return [];
      }
      if (operation.kind === "file.write")
        return operation.path.startsWith("seed-") ? ["upload"] : [];
      if (operation.kind === "egress.widen") return ["widen"];
      if (operation.kind === "egress.narrow") return ["narrow"];
      return [];
    });

  const fillRow = async () =>
    db
      .selectFrom("environment_cache_fills")
      .select(["id", "status", "error", "commit_sha"])
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();

  /** Publish a revision of main that went live, declaring the cache. */
  const publish = async (checkout?: { command: string }) => {
    const done = await projectManager.publishFiles({
      tenantId: identity.tenantId,
      projectId,
      files: {
        [PROJECT_MANIFEST_PATH]: JSON.stringify({
          environments: {
            review: {
              workloads: ["agent"],
              image: "node:22",
              network: { egress: "allowlist", allow: ["api.example.com"] },
              setup: {
                command: "true",
                network: { allow: ["registry.npmjs.org"] },
              },
              ...(checkout ? { checkout } : {}),
              caches: {
                deps: {
                  path: "~/.deps-cache",
                  sizeMb: 4,
                  fill: { command: FILL },
                },
              },
            },
          },
          defaultEnvironment: "review",
          description: `Revision ${crypto.randomUUID()}`,
        }),
      },
      message: "Published",
      author: { name: "Test", email: "test@example.com" },
    });
    if (done.status !== "deployed") throw new Error("not published");
    await db
      .insertInto("published_revisions")
      .values({
        tenant_id: identity.tenantId,
        project_id: projectId,
        commit_sha: done.commitSha,
        status: "applied",
      })
      .execute();
    return done.commitSha;
  };

  /**
   * Prepare a chat's workspace on the machine as a chat's preparation does
   * (ADR 0372): its cache's copy is made under its Allocation, which is
   * given back afterwards.
   */
  const prepare = async (fills: CacheFillsService) => {
    const admission = await environments.admit({
      identity: projectPrincipalIdentity({
        tenantId: identity.tenantId,
        projectId,
        environment: "review",
      }),
      projectId,
      owner: null,
      environment: "review",
      requirements: { workload: "agent", topology: "controller" },
    });
    const allocations = new ExecutionAllocationsService(db);
    const allocation = await allocations.create({
      identity,
      projectId,
      environmentName: "review",
      workloadKind: "agent",
      rootWorkloadId: crypto.randomUUID(),
      workerNodeId: admission.runtime.workerNodeId,
      policy: admissionPolicy({ admission, connections: [] }),
    });
    try {
      return await fills.prepareCaches({ allocation, reason: "chat" });
    } finally {
      await allocations.release({
        identity,
        allocationId: allocation.id,
        reason: "retired",
      });
    }
  };

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cache-fill-base-"));
    projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
      new FsRemoteBackend(path.join(tmpDir, "origins")),
    );
    const projects = new ProjectsService(db, projectManager, [], {
      seedFiles: {},
    });
    projectId = (await projects.create(identity, { name: "Monorepo" })).id;
    const seeded = await projectManager.publishFiles({
      tenantId: identity.tenantId,
      projectId,
      files: {
        "package.json": '{"name":"monorepo"}\n',
        "apps/web/page.txt": "web\n",
        "apps/api/server.txt": "api\n",
      },
      message: "Files",
      author: { name: "Test", email: "test@example.com" },
    });
    if (seeded.status !== "deployed") throw new Error("not published");

    local = ownedSandboxes.track(
      new LocalProcessSandboxProvider({ root: path.join(tmpDir, "machine") }),
    );
    const descriptor: EnvironmentBinding = {
      id: "review-machine",
      label: "Review machine",
      trust: "managed",
      isolation: "sandbox",
      workloads: ["agent"],
      agentTopologies: ["controller"],
      capabilities,
      resources: {},
    };
    const lease = await new WorkerNodesService(db).register({
      tenantId: identity.tenantId,
      authorityId: "cache-fill-base",
      descriptor,
    });
    executor = await startExecutor(lease);
    const binding: EnvironmentRuntimeBinding = {
      descriptor,
      workerNodeId: lease.id,
      workerLeaseToken: lease.token,
      sandboxProvider: executor.provider,
    };
    const projectEnvironments = new ProjectEnvironmentsService(
      db,
      projectManager,
    );
    checkouts = new WorkspaceCheckoutsService(db, { projectManager });
    environments = new ExecutionEnvironmentsService(projectEnvironments, {
      get: () => ({ kind: "placed", binding }),
    });
    gateway = await startCheckoutGateway(() => checkouts);
    fillsWith = async (gatewayUrl, granting) => ({
      commit: await projectManager.mainCommit({
        tenantId: identity.tenantId,
        projectId,
      }),
      fills: new CacheFillsService({
        db,
        projectManager,
        projectEnvironments,
        executionEnvironments: environments,
        retentionDays: 30,
        ...(gatewayUrl
          ? {
              checkoutGateway: () => ({
                checkouts: granting ?? checkouts,
                url: `${gatewayUrl}/checkout`,
              }),
            }
          : {}),
      }),
    });
  }, 60_000);

  beforeEach(async () => {
    await db.deleteFrom("environment_cache_fills").execute();
    await db.deleteFrom("workspace_checkouts").execute();
    executor.taken.length = 0;
    executor.outputs.length = 0;
    executor.hooks.widen = async () => {};
  });

  afterAll(async () => {
    await cleanupTestResources(
      [
        () => executor?.stop(),
        () => ownedSandboxes.cleanup(),
        () => gateway?.close(),
        async () => {
          await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(
            db,
          );
          await db.destroy();
        },
      ],
      () => fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5 }),
    );
  });

  it("fetches the live revision with a grant that has ended before its network widens, and uploads none of it", async () => {
    const published = await publish();
    const { fills } = await fillsWith(gateway.url);
    // The fill is held where its machine is asked to widen the sandbox.
    let reached = () => {};
    const atWiden = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    executor.hooks.widen = async () => {
      reached();
      await gate;
    };
    const served = gateway.served["upload-pack"];
    const preparing = prepare(fills);
    await atWiden;

    // The base is there, fetched from the gateway: nothing was uploaded,
    // and the fill command has not run.
    expect(story()).toEqual(["checkout", "widen"]);
    expect(gateway.served["upload-pack"]).toBeGreaterThan(served);
    const checkout = checkoutOperation();
    if (checkout?.kind !== "execute") throw new Error("no checkout ran");
    const inSandbox = async (command: string) =>
      (
        await local.executeCommand(checkout.sandboxId, command, {
          cwd: "/workspace/project",
        })
      ).result.trim();
    expect(await inSandbox("git rev-parse HEAD")).toBe(published);
    expect(await inSandbox("cat apps/api/server.txt")).toBe("api");
    // The remote went with the token, and the token was written nowhere.
    expect(await inSandbox("git remote")).toBe("");
    // The checkout named the project at that commit, not a session's
    // copy, and it has ended: its token fetches nothing any more.
    const [grant] = await db
      .selectFrom("workspace_checkouts")
      .select(["id", "session_id", "commit_sha", "revoked_at"])
      .execute();
    expect(grant).toMatchObject({ session_id: null, commit_sha: published });
    expect(grant?.revoked_at).not.toBeNull();
    const env = checkout.options?.env ?? {};
    expect(env.GIT_CONFIG_KEY_0).toBe(
      `http.${gateway.url}/checkout/${grant?.id}.extraHeader`,
    );
    const again = await fs.mkdtemp(path.join(tmpDir, "again-"));
    await execFileAsync("git", ["-C", again, "init", "-q"]);
    const refused = await execFileAsync(
      "git",
      [
        "-C",
        again,
        "-c",
        `${env.GIT_CONFIG_KEY_0}=${env.GIT_CONFIG_VALUE_0}`,
        "fetch",
        "--depth=1",
        `${gateway.url}/checkout/${grant?.id}`,
        published,
      ],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    ).then(
      () => "fetched",
      (error: { stderr?: string }) => error.stderr ?? "",
    );
    expect(refused).toContain("This checkout has ended");

    open();
    await preparing;
    expect(await fillRow()).toMatchObject({
      status: "succeeded",
      commit_sha: published,
      error: null,
    });
    // The command ran while the network was wide, on the revision's files.
    expect(story()).toEqual(["checkout", "widen", "fill", "narrow"]);
    const filled = executor.outputs.find((entry) => entry.command === FILL);
    expect(filled?.result).toContain(published);
    expect(filled?.result).toContain('{"name":"monorepo"}');
    expect(filled?.result).toContain("apps: api web");
    // Counted by kind: no upload carried the base, and no operation came
    // near what the queue carries.
    const kinds = executor.taken.map(({ operation }) => operation.kind);
    expect(kinds.filter((kind) => kind === "upload")).toEqual([]);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "create",
        "execute",
        "egress.widen",
        "egress.narrow",
        "destroy",
      ]),
    );
    expect(Math.max(...executor.taken.map(({ bytes }) => bytes))).toBeLessThan(
      64 * 1024,
    );
  });

  it("fails the fill when its grant cannot be ended, and never widens its network", async () => {
    await publish();
    // The base is fetched, and then the grant's revocation fails.
    const { fills } = await fillsWith(gateway.url, {
      issue: (args) => checkouts.issue(args),
      revoke: async () => {
        throw new Error("The database is unavailable");
      },
    });
    await prepare(fills);
    expect(await fillRow()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("could not be ended"),
    });
    // A token that may still read the base is live: the sandbox was not
    // widened, the fill command did not run with its secrets, and nothing
    // was uploaded in the fetch's place.
    expect(story()).toEqual(["checkout"]);
    expect(
      await db.selectFrom("workspace_checkouts").select("revoked_at").execute(),
    ).toEqual([{ revoked_at: null }]);
  });

  it("checks out as the Environment says at that revision", async () => {
    const published = await publish({ command: SPARSE });
    const { fills } = await fillsWith(gateway.url);
    await prepare(fills);
    expect(await fillRow()).toMatchObject({
      status: "succeeded",
      commit_sha: published,
    });
    // The cone the Environment's chats see, and no other app.
    const filled = executor.outputs.find((entry) => entry.command === FILL);
    expect(filled?.result).toContain(published);
    expect(filled?.result).toContain("apps: web");
    expect(filled?.result).not.toContain("api");
    expect(story()).toEqual(["checkout", "widen", "fill", "narrow"]);
  });

  it("uploads the base a part an operation where its sandbox cannot fetch, before the network widens", async () => {
    const published = await publish();
    for (const gatewayUrl of [
      // A host that serves its sandboxes no gateway.
      undefined,
      // A host that names a gateway its sandboxes do not reach.
      "http://127.0.0.1:1/gateway",
    ]) {
      await db.deleteFrom("environment_cache_fills").execute();
      executor.taken.length = 0;
      executor.outputs.length = 0;
      const { fills } = await fillsWith(gatewayUrl);
      await prepare(fills);
      expect(await fillRow()).toMatchObject({
        status: "succeeded",
        commit_sha: published,
      });
      expect(story()).toEqual([
        ...(gatewayUrl ? ["checkout"] : []),
        "upload",
        "install",
        "widen",
        "fill",
        "narrow",
      ]);
      const filled = executor.outputs.find((entry) => entry.command === FILL);
      expect(filled?.result).toContain(published);
      expect(filled?.result).toContain("apps: api web");
      // The pack travelled on its transfer: every operation is a control
      // message, far under what the queue carries (ADR 0375).
      for (const { bytes } of executor.taken)
        expect(bytes).toBeLessThan(REMOTE_OPERATION_MAX_BYTES / 4);
    }
  });

  it("never replaces a checkout command the Environment names by an upload", async () => {
    await publish({ command: SPARSE });
    // No gateway is served: the fill is refused in a chat's words.
    const none = await fillsWith(undefined);
    await prepare(none.fills);
    expect(await fillRow()).toMatchObject({
      status: "failed",
      error: CHECKOUT_NEEDS_GATEWAY,
    });
    // Its command fails: so does the fill, and nothing is uploaded.
    await db.deleteFrom("environment_cache_fills").execute();
    executor.taken.length = 0;
    const unreachable = await fillsWith("http://127.0.0.1:1/gateway");
    await prepare(unreachable.fills);
    expect(await fillRow()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("check out the workspace's base"),
    });
    expect(story()).toEqual(["checkout"]);
    // Whatever failed, the fill left nothing held on its machine.
    expect(
      await db
        .selectFrom("execution_allocations")
        .select("id")
        .where("status", "in", ["active", "stopped"])
        .execute(),
    ).toEqual([]);
  });
});
