import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { FsBackend, FsRemoteBackend, ProjectManager } from "@catamorphic/git";
import {
  type CreateSandboxOpts,
  type EnvironmentBinding,
  type EnvironmentRuntimeBinding,
  openTransfer,
  SANDBOX_CAPABILITIES,
  type SandboxCapability,
  type SandboxProvider,
  sealTransfer,
  TransferTooLargeError,
} from "@catamorphic/sandbox";
import { PROJECT_MANIFEST_PATH } from "@catamorphic/workflow/project-layout";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Identity, projectPrincipalIdentity } from "../identity.js";
import { allocationSandboxProvider } from "../services/allocation-sandbox-provider.js";
import {
  CacheFillRefusedError,
  CacheFillsService,
} from "../services/cache-fills.js";
import {
  type CacheArchiveKey,
  CacheArchivesService,
  type CacheStore,
  cacheArchiveLimitBytes,
} from "../services/cache-store.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import {
  admissionPolicy,
  ExecutionEnvironmentsService,
} from "../services/execution-environments-service.js";
import { MachinePreparationsService } from "../services/machine-preparations.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import {
  TransferRefusedError,
  TransfersService,
} from "../services/transfers.js";
import { WorkerNodesService } from "../services/worker-nodes-service.js";

/**
 * A shared cache store and prepared machines (ADR 0360). What a trusted
 * fill wrote on one machine is saved to the host's store; a machine that
 * lacks the cache restores it instead of filling, only when the bytes are
 * the ones Work recorded, and fills otherwise. A machine is prepared for an
 * Environment before a chat needs it: its image, then its caches. With no
 * store, nothing changes.
 */

/** Bytes as a machine sends them: sealed with the transfer's key (ADR 0375). */
const sealedFor = (
  transfer: { id: string; key: string },
  plaintext: AsyncIterable<Uint8Array>,
) =>
  sealTransfer({
    key: transfer.key,
    transferId: transfer.id,
    direction: "upload",
    plaintext,
  });

const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_cache_store_${randomUUID().replaceAll("-", "")}`;
const db = connectionString
  ? createDatabase({ connectionString, schema, poolSize: 4 })
  : undefined;

const tenantId = randomUUID();
const ada: Identity = { tenantId, externalUserId: "ada" };
const FILL = "pnpm fetch --store-dir ~/.pnpm-store";
const IMAGE = "node:22";

const MANIFEST = JSON.stringify({
  environments: {
    review: {
      workloads: ["agent"],
      image: IMAGE,
      caches: {
        pnpm: {
          path: "~/.pnpm-store",
          sizeMb: 4,
          fill: { command: FILL },
        },
      },
    },
  },
  defaultEnvironment: "review",
});

const capabilities: SandboxCapability[] = [
  SANDBOX_CAPABILITIES.images,
  SANDBOX_CAPABILITIES.egressPolicy,
  SANDBOX_CAPABILITIES.setupNetwork,
  SANDBOX_CAPABILITIES.caches,
  SANDBOX_CAPABILITIES.cacheArchives,
];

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

async function* chunks(
  bytes: Uint8Array,
  size = 7,
): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size)
    yield bytes.subarray(offset, offset + size);
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** A host's store in memory, which a test can damage. */
function memoryStore() {
  const kept = new Map<string, Buffer>();
  const calls: Array<{ verb: "save" | "restore"; key: CacheArchiveKey }> = [];
  const behavior = {
    /** What a restore answers with instead of what was saved. */
    tamper: undefined as ((saved: Buffer) => Buffer) | undefined,
    /** A save that fails after reading everything. */
    failSave: false,
  };
  const name = (key: CacheArchiveKey) =>
    [key.project, key.environment, key.cache, key.commit].join("/");
  const store: CacheStore = {
    save: async ({ key, archive }) => {
      calls.push({ verb: "save", key });
      const bytes = await collect(archive);
      if (behavior.failSave) throw new Error("The store is full");
      kept.set(name(key), bytes);
    },
    restore: async ({ key }) => {
      calls.push({ verb: "restore", key });
      const saved = kept.get(name(key));
      if (!saved) return undefined;
      return chunks(behavior.tamper ? behavior.tamper(saved) : saved);
    },
  };
  return { store, kept, calls, behavior, name };
}

describeIf("a shared cache store and prepared machines (ADR 0360)", () => {
  let tmpDir: string;
  let projectId: string;
  let projectManager: ProjectManager;
  let published: string;
  let nodes: WorkerNodesService;
  let archives: CacheArchivesService;
  let transferService: TransfersService;
  let fills: CacheFillsService;
  let plainFills: CacheFillsService;
  /** Fills on a host that says which machines take which project's work. */
  let scopedFills: CacheFillsService;
  /** The machines that host keeps for someone else. */
  const others = new Set<string>();
  let preparations: MachinePreparationsService;
  let environments: ExecutionEnvironmentsService;
  const shared = memoryStore();
  const allocations = () => new ExecutionAllocationsService(db!);

  /**
   * A machine: what its volumes hold, which images it built, and each
   * sandbox and command. It streams a cache generation to and from the
   * control plane as the container backend does, through the transfer it
   * is handed.
   */
  function machine(name: string, offered = capabilities) {
    const volumes = new Map<string, Buffer>();
    const images = new Set<string>();
    const created: Array<{ id: string; opts: CreateSandboxOpts }> = [];
    const commands: Array<{ sandboxId: string; command: string }> = [];
    const destroyed: string[] = [];
    const transfers: string[] = [];
    const behavior = {
      imageBuilds: 0,
      fillExit: 0,
      /** Runs as a sandbox is made, before the machine answers. */
      onCreate: async (_opts: CreateSandboxOpts) => {},
    };
    const mounts = new Map<string, readonly string[]>();
    let sequence = 0;
    const transferOf = (transfer: {
      url: string;
      headers?: Readonly<Record<string, string>>;
    }) => ({
      transferId: transfer.url.split("/").at(-1) ?? "",
      token: (transfer.headers?.authorization ?? "").replace("Bearer ", ""),
    });
    const provider: SandboxProvider = {
      workspaceRoot: "/workspace",
      capabilities: offered,
      createSandbox: async (opts) => {
        await behavior.onCreate(opts);
        sequence += 1;
        const id = `${name}-sandbox-${sequence}`;
        created.push({ id, opts });
        const reference =
          opts.image?.kind === "oci" ? opts.image.reference : undefined;
        if (reference && !images.has(reference)) {
          images.add(reference);
          behavior.imageBuilds += 1;
        }
        const writable = (opts.volumes ?? []).filter(
          (volume) => !volume.readOnly,
        );
        for (const volume of writable)
          if (!volumes.has(volume.key))
            volumes.set(volume.key, Buffer.alloc(0));
        mounts.set(
          id,
          writable.map((volume) => volume.key),
        );
        const skipped = (opts.volumes ?? [])
          .filter((volume) => volume.readOnly && !volumes.has(volume.key))
          .map((volume) => volume.key);
        return {
          id,
          providerId: id,
          sandboxType: "execution",
          status: "started",
          ...(skipped.length > 0 ? { skippedVolumes: skipped } : {}),
        };
      },
      destroySandbox: async (id) => {
        destroyed.push(id);
      },
      startSandbox: async () => {},
      stopSandbox: async () => {},
      getSandboxStatus: async () => "started",
      executeCommand: async (sandboxId, command) => {
        commands.push({ sandboxId, command });
        const writable = mounts.get(sandboxId) ?? [];
        if (command === FILL) {
          // What the trusted fill writes: this machine's own bytes.
          for (const key of writable)
            volumes.set(
              key,
              Buffer.from(`store filled on ${name}\n`.repeat(40)),
            );
          return { exitCode: behavior.fillExit, result: "fetched\n" };
        }
        if (command.includes("du -sk")) return { exitCode: 0, result: "64\n" };
        if (command.includes("-exec rm -rf"))
          for (const key of writable) volumes.set(key, Buffer.alloc(0));
        return { exitCode: 0, result: "" };
      },
      uploadFiles: async () => {},
      downloadFile: async () => "",
      gitClone: async () => {},
      gitCheckout: async () => {},
      saveVolume: async ({ key, to }) => {
        transfers.push(`save ${key}`);
        const bytes = volumes.get(key);
        if (!bytes) throw new Error("This machine has no such generation");
        return transferService.receive({
          ...transferOf(to),
          body: sealedFor(to, chunks(bytes)),
        });
      },
      restoreVolume: async ({ key, from }) => {
        transfers.push(`restore ${key}`);
        const sealed = await transferService.send(transferOf(from));
        if (!sealed) throw new Error("The store has no archive of this cache");
        const stream = openTransfer({
          key: from.key,
          transferId: from.id,
          direction: "download",
          sealed,
        });
        // Unpacked as it arrives, as a machine does: what came before a
        // stream failed is in the generation.
        const parts: Uint8Array[] = [];
        try {
          for await (const part of stream) parts.push(part);
        } finally {
          volumes.set(key, Buffer.concat(parts));
        }
        const bytes = Buffer.concat(parts);
        return { digest: sha256(bytes), sizeBytes: bytes.byteLength };
      },
    };
    return {
      provider,
      volumes,
      images,
      created,
      commands,
      destroyed,
      transfers,
      behavior,
    };
  }

  const machines = new Map<
    string,
    { lease: { id: string; token: string }; fake: ReturnType<typeof machine> }
  >();
  const addMachine = async (name: string, offered = capabilities) => {
    const lease = await nodes.register({
      tenantId,
      authorityId: `cache-store-${name}-${randomUUID()}`,
      // A machine of its own per test: its identity is never reused.
      descriptor: {
        ...descriptor,
        id: `${descriptor.id}-${name}-${randomUUID().slice(0, 8)}`,
      },
    });
    const fake = machine(name, offered);
    machines.set(lease.id, { lease, fake });
    return { lease, fake };
  };

  beforeAll(async () => {
    if (!db) throw new Error("unreachable");
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-store-"));
    await fs.mkdir(path.join(tmpDir, "dev"));
    await fs.mkdir(path.join(tmpDir, "origin"));
    projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "dev")),
      new FsRemoteBackend(path.join(tmpDir, "origin")),
    );
    const projects = new ProjectsService(db, projectManager, [], {
      seedFiles: {},
    });
    projectId = (await projects.create(ada, { name: "Cache store" })).id;
    const done = await projectManager.publishFiles({
      tenantId,
      projectId,
      files: { [PROJECT_MANIFEST_PATH]: MANIFEST },
      message: "Caches",
      author: { name: "Test", email: "test@example.com" },
    });
    if (done.status !== "deployed") throw new Error("not published");
    published = done.commitSha;
    await db
      .insertInto("published_revisions")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        commit_sha: published,
        status: "applied",
      })
      .execute();
    nodes = new WorkerNodesService(db);
    const projectEnvironments = new ProjectEnvironmentsService(
      db,
      projectManager,
    );
    environments = new ExecutionEnvironmentsService(projectEnvironments, {
      get: ({ workerNodeId }) => {
        const chosen = workerNodeId
          ? machines.get(workerNodeId)
          : [...machines.values()][0];
        if (!chosen) return { kind: "absent" };
        const binding: EnvironmentRuntimeBinding = {
          descriptor: {
            ...descriptor,
            id: `${descriptor.id}-${chosen.lease.id}`,
            capabilities: [...(chosen.fake.provider.capabilities ?? [])],
          },
          workerNodeId: chosen.lease.id,
          workerLeaseToken: chosen.lease.token,
          sandboxProvider: chosen.fake.provider,
        };
        return { kind: "placed", binding };
      },
    });
    transferService = new TransfersService({
      db,
      secret: "transfers-test-secret-of-thirty-two-bytes",
      url: ({ transferId }) =>
        `https://work.example.test/api/transfers/${transferId}`,
    });
    archives = new CacheArchivesService({
      db,
      store: shared.store,
      transfers: transferService,
    });
    const fillDeps = {
      db,
      projectManager,
      projectEnvironments,
      executionEnvironments: environments,
      retentionDays: 30,
    };
    fills = new CacheFillsService({ ...fillDeps, archives });
    plainFills = new CacheFillsService(fillDeps);
    scopedFills = new CacheFillsService({
      ...fillDeps,
      archives,
      machineAdmits: ({ machine }) => !others.has(machine),
    });
    preparations = new MachinePreparationsService({
      db,
      cacheFills: fills,
      executionEnvironments: environments,
      executionAllocations: allocations(),
      claimRenewMs: 50,
    });
  }, 120_000);

  beforeEach(async () => {
    await db!.deleteFrom("machine_preparations").execute();
    await db!.deleteFrom("environment_cache_fills").execute();
    await db!.deleteFrom("environment_cache_archives").execute();
    machines.clear();
    others.clear();
    shared.kept.clear();
    shared.calls.length = 0;
    shared.behavior.tamper = undefined;
    shared.behavior.failSave = false;
  });

  afterAll(async () => {
    if (db) {
      await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
      await db.destroy();
    }
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** A review chat's Allocation on a machine. */
  const admitted = async (node: string) => {
    const admission = await environments.admit({
      identity: projectPrincipalIdentity({
        tenantId,
        projectId,
        environment: "review",
      }),
      projectId,
      owner: null,
      environment: "review",
      workerNodeId: node,
      requirements: { workload: "agent", topology: "controller" },
    });
    return allocations().create({
      identity: ada,
      projectId,
      environmentName: "review",
      workloadKind: "agent",
      rootWorkloadId: randomUUID(),
      workerNodeId: node,
      policy: admissionPolicy({ admission, connections: [] }),
    });
  };

  /**
   * A review chat's workspace on a machine, prepared as a chat's is (ADR
   * 0372): its caches' copies made first, then its sandbox.
   */
  const workspace = async (node: string) => {
    const entry = machines.get(node);
    if (!entry) throw new Error("no machine");
    const allocation = await admitted(node);
    const prepared = await fills.prepareCaches({
      allocation,
      reason: "chat",
    });
    const provider = allocationSandboxProvider({
      db: db!,
      allocation,
      provider: entry.fake.provider,
      workerLeaseToken: entry.lease.token,
    });
    await provider.createSandbox({});
    return { allocation, prepared, opts: entry.fake.created.at(-1)?.opts };
  };

  const fillRows = () =>
    db!
      .selectFrom("environment_cache_fills")
      .selectAll()
      .orderBy("created_at")
      .execute();

  const filledOn = (fake: ReturnType<typeof machine>) =>
    fake.commands.filter((entry) => entry.command === FILL).length;

  /** Make the machine's copy as a chat's preparation there would. */
  /**
   * Make the machine's copy as a chat's preparation there would, then let
   * a pass offer what was filled to the store, as it does off the chat's
   * path (ADR 0372).
   */
  const make = async (node: string, service: CacheFillsService = fills) => {
    const allocation = await admitted(node);
    try {
      return await service.prepareCaches({ allocation, reason: "chat" });
    } finally {
      await allocations().release({
        identity: ada,
        allocationId: allocation.id,
        reason: "retired",
      });
      await service.dispatch();
      await service.drain();
    }
  };

  /** Machine A fills and saves; answers what the store keeps. */
  const filledAndSaved = async () => {
    const a = await addMachine("a");
    await make(a.lease.id);
    const saved = [...shared.kept.values()][0];
    if (!saved) throw new Error("nothing was saved");
    return { a, saved };
  };

  it("saves what a trusted fill wrote, under the cache and the revision it ran at, with the digest Work counted", async () => {
    const { a, saved } = await filledAndSaved();
    expect(filledOn(a.fake)).toBe(1);
    expect([...shared.kept.keys()]).toEqual([
      shared.name({
        project: projectId,
        environment: "review",
        cache: "pnpm",
        commit: published,
      }),
    ]);
    // Exactly the published generation's bytes.
    expect(saved.toString()).toContain("store filled on a");
    const [archive] = await db!
      .selectFrom("environment_cache_archives")
      .selectAll()
      .execute();
    expect(archive).toMatchObject({
      status: "saved",
      commit_sha: published,
      digest: sha256(saved),
      size_bytes: String(saved.byteLength),
    });
    // The fill was published before it was offered, and reads as filled.
    const [fill] = await fillRows();
    expect(fill).toMatchObject({ status: "succeeded", restored_from: null });
    // Its transfer is used up.
    expect(await db!.selectFrom("transfers").selectAll().execute()).toEqual([]);
  });

  it("offers what a fill wrote to the store only once the work's preparation answered, off its path (ADR 0372)", async () => {
    const a = await addMachine("a");
    const allocation = await admitted(a.lease.id);
    expect(await fills.prepareCaches({ allocation, reason: "chat" })).toEqual([
      { cache: "pnpm", outcome: "filled" },
    ]);
    // The chat's sandbox may start: nothing was streamed to the store yet.
    expect(shared.calls.filter((call) => call.verb === "save")).toEqual([]);
    expect(a.fake.transfers).toEqual([]);
    await fills.dispatch();
    await fills.drain();
    expect(shared.calls.filter((call) => call.verb === "save")).toHaveLength(1);
    expect(shared.kept.size).toBe(1);
    // Offered once: a later pass finds it saved.
    await fills.dispatch();
    await fills.drain();
    expect(shared.calls.filter((call) => call.verb === "save")).toHaveLength(1);
  });

  it("gives a restored copy the age of the fill that saved it, never the restore's", async () => {
    const { a } = await filledAndSaved();
    await db!
      .updateTable("environment_cache_fills")
      .set({ filled_at: sql<Date>`now() - interval '5 hours'` })
      .where("worker_node_id", "=", a.lease.id)
      .execute();
    const [original] = (await fillRows()).filter(
      (row) => row.worker_node_id === a.lease.id,
    );
    const b = await addMachine("b");
    expect(await make(b.lease.id)).toEqual([
      { cache: "pnpm", outcome: "restored" },
    ]);
    const restored = (await fillRows()).find(
      (row) => row.worker_node_id === b.lease.id,
    );
    expect(restored?.filled_at?.getTime()).toBe(original?.filled_at?.getTime());
    expect(restored?.declaration_digest).toBe(original?.declaration_digest);
  });

  it("fills a machine with no copy rather than restore an archive a day old, or one filled from another declaration", async () => {
    const { a } = await filledAndSaved();
    // A day old: every short-lived machine would restore it, mount it as
    // fresh, and nothing would ever fill a newer one.
    await db!
      .updateTable("environment_cache_fills")
      .set({ filled_at: sql<Date>`now() - interval '25 hours'` })
      .where("worker_node_id", "=", a.lease.id)
      .execute();
    const b = await addMachine("b");
    expect(await make(b.lease.id)).toEqual([
      { cache: "pnpm", outcome: "filled" },
    ]);
    expect(b.fake.transfers.some((entry) => entry.startsWith("restore"))).toBe(
      false,
    );
    // Recent, but filled from another declaration of the cache.
    await db!.deleteFrom("environment_cache_archives").execute();
    shared.kept.clear();
    await make((await addMachine("c")).lease.id);
    await db!
      .updateTable("environment_cache_fills")
      .set({ declaration_digest: "another-declaration" })
      .where("status", "=", "succeeded")
      .execute();
    const d = await addMachine("d");
    expect(await make(d.lease.id)).toEqual([
      { cache: "pnpm", outcome: "filled" },
    ]);
    expect(filledOn(d.fake)).toBe(1);
  });

  it("restores at most on a machine that does not take the project's own work, and never fills or saves there", async () => {
    await filledAndSaved();
    const theirs = await addMachine("theirs");
    others.add(theirs.lease.id);
    expect(await make(theirs.lease.id, scopedFills)).toEqual([
      { cache: "pnpm", outcome: "restored" },
    ]);
    // With nothing in the store, nothing is made there at all.
    await db!.deleteFrom("environment_cache_archives").execute();
    shared.kept.clear();
    shared.calls.length = 0;
    const another = await addMachine("another");
    others.add(another.lease.id);
    const [made] = await make(another.lease.id, scopedFills);
    expect(made).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("does not take the project's own work"),
    });
    expect(filledOn(another.fake)).toBe(0);
    // Neither machine ever streamed a save; what the store keeps came from
    // the machine that takes the project's work.
    for (const machine of [theirs, another])
      expect(
        machine.fake.transfers.filter((entry) => entry.startsWith("save")),
      ).toEqual([]);
  });

  it("restores on a machine that lacks the cache instead of filling, and checks it as a filled one", async () => {
    const { saved } = await filledAndSaved();
    const b = await addMachine("b");
    // The first chat on B: no copy there, so it is restored as the chat is
    // prepared, and the chat's sandbox mounts it.
    const first = await workspace(b.lease.id);
    expect(first.prepared).toEqual([{ cache: "pnpm", outcome: "restored" }]);
    expect(first.opts?.volumes).toMatchObject([
      { path: "~/.pnpm-store", readOnly: true },
    ]);
    // The fill command never ran on B, and no fill sandbox was made.
    expect(filledOn(b.fake)).toBe(0);
    expect(b.fake.transfers).toHaveLength(1);
    expect(b.fake.transfers[0]).toMatch(/^restore cache-pnpm-/);
    expect([...b.fake.volumes.values()].map((bytes) => sha256(bytes))).toEqual([
      sha256(saved),
    ]);
    // The offline helper measured it, as it measures a filled generation.
    expect(
      b.fake.commands.filter((entry) => entry.command.includes("du -sk")),
    ).toHaveLength(1);
    const copy = (await fillRows()).find(
      (row) => row.worker_node_id === b.lease.id,
    );
    expect(copy).toMatchObject({
      status: "succeeded",
      commit_sha: published,
      reason: "chat",
      allocation_id: first.allocation.id,
    });
    expect(copy?.restored_from).not.toBeNull();
    expect(
      (await fills.list({ identity: ada, projectId }))[0]?.fills.find(
        (fill) => fill.machine === b.lease.id,
      ),
    ).toMatchObject({ restored: true, status: "succeeded" });
    // The next workspace mounts the restored copy read only.
    const next = await workspace(b.lease.id);
    expect(next.opts?.volumes).toMatchObject([
      { path: "~/.pnpm-store", readOnly: true },
    ]);
    // What came from the store is not saved back.
    expect(shared.calls.filter((call) => call.verb === "save")).toHaveLength(1);
  });

  it("refuses a corrupted archive, empties what arrived, and fills", async () => {
    await filledAndSaved();
    shared.behavior.tamper = (saved) => {
      const damaged = Buffer.from(saved);
      damaged[10] = (damaged[10] ?? 0) ^ 0xff;
      return damaged;
    };
    const b = await addMachine("b");
    await make(b.lease.id);
    expect(b.fake.transfers.some((entry) => entry.startsWith("restore"))).toBe(
      true,
    );
    // Emptied by an offline helper before the fill wrote.
    expect(
      b.fake.commands.some((entry) => entry.command.includes("-exec rm -rf")),
    ).toBe(true);
    expect(filledOn(b.fake)).toBe(1);
    const copy = (await fillRows()).find(
      (row) => row.worker_node_id === b.lease.id,
    );
    expect(copy).toMatchObject({ status: "succeeded", restored_from: null });
    // The generation holds B's own fill, nothing of the damaged archive.
    expect(
      [...b.fake.volumes.values()].map((bytes) => bytes.toString()),
    ).toEqual([expect.stringContaining("store filled on b")]);
  });

  it("refuses an archive of another size or one cut off, and fills", async () => {
    await filledAndSaved();
    shared.behavior.tamper = (saved) => saved.subarray(0, saved.byteLength - 9);
    const b = await addMachine("b");
    await make(b.lease.id);
    expect(filledOn(b.fake)).toBe(1);
    expect(
      (await fillRows()).find((row) => row.worker_node_id === b.lease.id),
    ).toMatchObject({ status: "succeeded", restored_from: null });
  });

  it("fills when the store lost the archive, forgets it, and saves again", async () => {
    await filledAndSaved();
    shared.kept.clear();
    const b = await addMachine("b");
    await make(b.lease.id);
    expect(filledOn(b.fake)).toBe(1);
    // B's own fill was offered in its place.
    expect([...shared.kept.values()][0]?.toString()).toContain(
      "store filled on b",
    );
    const archive = await db!
      .selectFrom("environment_cache_archives")
      .selectAll()
      .execute();
    expect(archive).toHaveLength(1);
    expect(archive[0]).toMatchObject({ status: "saved" });
  });

  it("keeps the cache when the store fails to save, and records no archive", async () => {
    shared.behavior.failSave = true;
    const a = await addMachine("a");
    await make(a.lease.id);
    expect(await fillRows()).toMatchObject([{ status: "succeeded" }]);
    expect(
      await db!.selectFrom("environment_cache_archives").selectAll().execute(),
    ).toEqual([]);
    // With nothing saved, another machine fills.
    shared.behavior.failSave = false;
    const b = await addMachine("b");
    await make(b.lease.id);
    expect(filledOn(b.fake)).toBe(1);
  });

  it("restores only the revision a fill names: a newer revision fills and saves its own", async () => {
    await filledAndSaved();
    const next = await projectManager.publishFiles({
      tenantId,
      projectId,
      files: { [PROJECT_MANIFEST_PATH]: MANIFEST, "README.md": "newer\n" },
      message: "Newer",
      author: { name: "Test", email: "test@example.com" },
    });
    if (next.status !== "deployed") throw new Error("not published");
    await db!
      .updateTable("published_revisions")
      .set({ status: "superseded" })
      .where("project_id", "=", projectId)
      .execute();
    await db!
      .insertInto("published_revisions")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        commit_sha: next.commitSha,
        status: "applied",
      })
      .execute();
    try {
      // A machine with no copy takes whatever a trusted fill saved last:
      // the older revision's, which is used as it is.
      const b = await addMachine("b");
      expect(await make(b.lease.id)).toEqual([
        { cache: "pnpm", outcome: "restored" },
      ]);
      expect(filledOn(b.fake)).toBe(0);
      expect(
        (await fillRows()).find((row) => row.worker_node_id === b.lease.id),
      ).toMatchObject({ status: "succeeded", commit_sha: published });
      expect(await make(b.lease.id)).toEqual([
        { cache: "pnpm", outcome: "kept" },
      ]);
      // Made again once it is a day old, it restores the live revision's
      // alone: there is none yet, so it fills and saves its own.
      await db!
        .updateTable("environment_cache_fills")
        .set({ finished_at: sql<Date>`now() - interval '25 hours'` })
        .where("worker_node_id", "=", b.lease.id)
        .execute();
      expect(await make(b.lease.id)).toEqual([
        { cache: "pnpm", outcome: "filled" },
      ]);
      expect(filledOn(b.fake)).toBe(1);
      expect(shared.kept.size).toBe(2);
      // The next machine with no copy restores that newest one.
      const c = await addMachine("c");
      await workspace(c.lease.id);
      expect(filledOn(c.fake)).toBe(0);
      expect(
        (await fillRows()).find((row) => row.worker_node_id === c.lease.id),
      ).toMatchObject({ status: "succeeded", commit_sha: next.commitSha });
    } finally {
      await db!
        .deleteFrom("published_revisions")
        .where("commit_sha", "=", next.commitSha)
        .execute();
      await db!
        .updateTable("published_revisions")
        .set({ status: "applied" })
        .where("project_id", "=", projectId)
        .execute();
    }
  });

  it("changes nothing with no store: every machine fills its own and nothing is streamed", async () => {
    const a = await addMachine("a");
    await make(a.lease.id, plainFills);
    const b = await addMachine("b");
    await make(b.lease.id, plainFills);
    expect([filledOn(a.fake), filledOn(b.fake)]).toEqual([1, 1]);
    expect([...a.fake.transfers, ...b.fake.transfers]).toEqual([]);
    expect(shared.calls).toEqual([]);
    expect(
      await db!.selectFrom("environment_cache_archives").selectAll().execute(),
    ).toEqual([]);
  });

  it("asks nothing of a machine that cannot stream an archive", async () => {
    const plain = capabilities.filter(
      (capability) => capability !== SANDBOX_CAPABILITIES.cacheArchives,
    );
    const a = await addMachine("a", plain);
    await make(a.lease.id);
    expect(filledOn(a.fake)).toBe(1);
    expect(a.fake.transfers).toEqual([]);
    expect(shared.calls).toEqual([]);
  });

  it("opens a transfer once, with its own token, in its own direction", async () => {
    const offered = await archives.offer({
      tenantId,
      key: {
        project: projectId,
        environment: "review",
        cache: "pnpm",
        commit: published,
      },
      fillId: randomUUID(),
      maxBytes: 1024,
    });
    if (!offered) throw new Error("not offered");
    const token = (offered.to.headers?.authorization ?? "").replace(
      "Bearer ",
      "",
    );
    const body = () => chunks(Buffer.from("archive"));
    await expect(
      transferService.receive({
        transferId: offered.transferId,
        token: "wrong",
        body: body(),
      }),
    ).rejects.toBeInstanceOf(TransferRefusedError);
    await expect(
      transferService.send({ transferId: offered.transferId, token }),
    ).rejects.toBeInstanceOf(TransferRefusedError);
    await expect(
      transferService.receive({
        transferId: "not-a-transfer",
        token,
        body: body(),
      }),
    ).rejects.toBeInstanceOf(TransferRefusedError);
    await transferService.receive({
      transferId: offered.transferId,
      token,
      body: sealedFor(offered.to, body()),
    });
    // Used up: a second stream under the same token is refused.
    await expect(
      transferService.receive({
        transferId: offered.transferId,
        token,
        body: sealedFor(offered.to, body()),
      }),
    ).rejects.toBeInstanceOf(TransferRefusedError);
    // A second fill of the same cache and revision does not save again.
    expect(
      await archives.offer({
        tenantId,
        key: {
          project: projectId,
          environment: "review",
          cache: "pnpm",
          commit: published,
        },
        fillId: randomUUID(),
        maxBytes: 1024,
      }),
    ).toBeUndefined();
  });

  it("uses a token up as its stream begins: of two streams at once, one reaches the store", async () => {
    const offered = await archives.offer({
      tenantId,
      key: {
        project: projectId,
        environment: "review",
        cache: "pnpm",
        commit: published,
      },
      fillId: randomUUID(),
      maxBytes: 1024,
    });
    if (!offered) throw new Error("not offered");
    const token = (offered.to.headers?.authorization ?? "").replace(
      "Bearer ",
      "",
    );
    // Both begin before either ended: the store is still reading the first.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = (async function* () {
      yield Buffer.from("first ");
      await held;
      yield Buffer.from("stream");
    })();
    const first = transferService.receive({
      transferId: offered.transferId,
      token,
      body: sealedFor(offered.to, slow),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(
      transferService.receive({
        transferId: offered.transferId,
        token,
        body: sealedFor(
          offered.to,
          chunks(Buffer.from("a second stream that would replace it")),
        ),
      }),
    ).rejects.toBeInstanceOf(TransferRefusedError);
    release();
    const kept = await first;
    expect([...shared.kept.values()].map((bytes) => bytes.toString())).toEqual([
      "first stream",
    ]);
    expect(kept.digest).toBe(sha256(Buffer.from("first stream")));
    // After the digest is recorded the token still opens nothing.
    expect(await archives.saved({ ...offered, machine: kept })).toBe(true);
    await expect(
      transferService.receive({
        transferId: offered.transferId,
        token,
        body: sealedFor(offered.to, chunks(Buffer.from("replaced"))),
      }),
    ).rejects.toBeInstanceOf(TransferRefusedError);
    expect([...shared.kept.values()].map((bytes) => bytes.toString())).toEqual([
      "first stream",
    ]);
    expect(shared.calls.filter((call) => call.verb === "save")).toHaveLength(1);
  });

  it("stops a save that passes its cache's limit, and the store keeps nothing of it", async () => {
    // A cache of 4 MiB may send 5 MiB and 64 MiB for the archive's format.
    expect(cacheArchiveLimitBytes(4)).toBe(69 * 1024 * 1024);
    const offered = await archives.offer({
      tenantId,
      key: {
        project: projectId,
        environment: "review",
        cache: "pnpm",
        commit: published,
      },
      fillId: randomUUID(),
      maxBytes: 100,
    });
    if (!offered) throw new Error("not offered");
    const token = (offered.to.headers?.authorization ?? "").replace(
      "Bearer ",
      "",
    );
    let produced = 0;
    const endless = (async function* () {
      for (;;) {
        produced += 1;
        yield Buffer.alloc(40, 1);
      }
    })();
    await expect(
      transferService.receive({
        transferId: offered.transferId,
        token,
        body: sealedFor(offered.to, endless),
      }),
    ).rejects.toBeInstanceOf(TransferTooLargeError);
    // Read no further than a sealed frame past the limit.
    expect(produced * 40).toBeLessThanOrEqual(64 * 1024 + 120);
    expect(shared.kept.size).toBe(0);
    expect(
      await archives.saved({
        ...offered,
        machine: { digest: "0".repeat(64), sizeBytes: 120 },
      }),
    ).toBe(false);
    expect(
      await db!.selectFrom("environment_cache_archives").selectAll().execute(),
    ).toEqual([]);
  });

  it("cuts a restore off at the size Work recorded, so a store cannot make a machine write more", async () => {
    const { saved } = await filledAndSaved();
    // The store answers with the saved archive and then far more.
    shared.behavior.tamper = (kept) =>
      Buffer.concat([kept, Buffer.alloc(50 * kept.byteLength, 7)]);
    const b = await addMachine("b");
    let most = 0;
    const set = b.fake.volumes.set.bind(b.fake.volumes);
    b.fake.volumes.set = (key, bytes) => {
      most = Math.max(most, bytes.byteLength);
      return set(key, bytes);
    };
    await make(b.lease.id);
    // The machine never held more than the recorded size of the archive
    // before the stream failed; then it was emptied and filled.
    expect(most).toBeLessThanOrEqual(saved.byteLength);
    expect(
      b.fake.commands.some((entry) => entry.command.includes("-exec rm -rf")),
    ).toBe(true);
    expect(filledOn(b.fake)).toBe(1);
    expect(
      (await fillRows()).find((row) => row.worker_node_id === b.lease.id),
    ).toMatchObject({ status: "succeeded", restored_from: null });
  });

  it("refuses a machine kept for someone else exactly as one Work does not know, and prepares nothing", async () => {
    const mine = await addMachine("mine");
    const theirs = await addMachine("theirs");
    others.add(theirs.lease.id);
    const scopedPreparations = new MachinePreparationsService({
      db: db!,
      cacheFills: scopedFills,
      executionEnvironments: environments,
      executionAllocations: allocations(),
    });
    const said = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (error) {
        expect(error).toBeInstanceOf(CacheFillRefusedError);
        return error instanceof Error ? error.message : "";
      }
      throw new Error("It was not refused");
    };
    const prepareOn = (machine: string) => () =>
      scopedPreparations.request({
        identity: ada,
        projectId,
        environment: "review",
        machine,
      });
    const unknown = "review-machine-that-never-was";
    // One answer, whichever it is: the caller learns nothing of machines
    // that are not its project's to use.
    expect(await said(prepareOn(theirs.lease.id))).toBe(
      (await said(prepareOn(unknown))).replace(unknown, theirs.lease.id),
    );
    expect(await fillRows()).toEqual([]);
    expect(await scopedPreparations.list({ tenantId })).toEqual([]);
    // Its own machine is taken as before.
    expect(await prepareOn(mine.lease.id)()).toMatchObject({
      status: "queued",
    });
  });

  it("evicts a restored copy nobody mounted for the retention period, as a filled one", async () => {
    await filledAndSaved();
    const b = await addMachine("b");
    await make(b.lease.id);
    await db!
      .updateTable("environment_cache_fills")
      .set({ last_used_at: sql<Date>`now() - interval '31 days'` })
      .where("worker_node_id", "=", b.lease.id)
      .execute();
    await fills.dispatch();
    expect(
      (await fillRows()).find((row) => row.worker_node_id === b.lease.id),
    ).toMatchObject({ status: "evicted" });
    // Never mounted again: the next workspace's preparation makes another.
    const next = await workspace(b.lease.id);
    expect(next.prepared).toEqual([{ cache: "pnpm", outcome: "restored" }]);
    const rows = (await fillRows()).filter(
      (row) => row.worker_node_id === b.lease.id,
    );
    expect(rows.map((row) => row.status)).toEqual(["evicted", "succeeded"]);
  });

  describe("preparing a machine", () => {
    const prepare = (node: string) =>
      preparations.request({
        identity: ada,
        projectId,
        environment: "review",
        machine: node,
      });
    /** One pass, run to its end: the preparation as it then stands. */
    const settle = async (node: string) => {
      await preparations.dispatch();
      await preparations.drain();
      const [state] = (await preparations.list({ tenantId })).filter(
        (entry) => entry.machine === node,
      );
      if (!state) throw new Error("No preparation");
      return state;
    };

    it("builds the image and fills each cache there, so the first chat builds and fills nothing", async () => {
      const c = await addMachine("c");
      expect(await prepare(c.lease.id)).toMatchObject({
        status: "queued",
        machine: c.lease.id,
        environment: "review",
      });
      // Asking again joins it.
      expect((await prepare(c.lease.id)).status).toBe("queued");
      expect(await preparations.list({ tenantId })).toHaveLength(1);
      const state = await settle(c.lease.id);
      expect(state).toMatchObject({
        status: "succeeded",
        commit: published,
        caches: ["pnpm"],
        error: null,
      });
      expect(state.imageAt).not.toBeNull();
      // The cache's copy first, then its own sandbox of the Environment's
      // image, mounting that copy read only, made and removed.
      const own = c.fake.created.find(
        (entry) => entry.opts.labels?.purpose === "machine-prepare",
      );
      const filler = c.fake.created.find(
        (entry) => entry.opts.labels?.purpose === "cache-fill",
      );
      expect(own?.opts).toMatchObject({
        image: { kind: "oci", reference: IMAGE },
      });
      expect(c.fake.created.indexOf(filler ?? c.fake.created[0]!)).toBeLessThan(
        c.fake.created.indexOf(own ?? c.fake.created[0]!),
      );
      expect(own?.opts.volumes).toMatchObject([
        { path: "~/.pnpm-store", readOnly: true },
      ]);
      expect(c.fake.destroyed).toContain(own?.id);
      expect(c.fake.behavior.imageBuilds).toBe(1);
      expect(filledOn(c.fake)).toBe(1);
      expect(
        (await fillRows()).find((row) => row.worker_node_id === c.lease.id),
      ).toMatchObject({ reason: "prepare", status: "succeeded" });
      // Nothing of it holds the machine's capacity afterwards.
      expect(
        await db!
          .selectFrom("execution_allocations")
          .select("id")
          .where("worker_node_id", "=", c.lease.id)
          .where("status", "=", "active")
          .execute(),
      ).toEqual([]);
      // The first chat: no image build, its cache mounted, nothing filled.
      const before = (await fillRows()).length;
      const chat = await workspace(c.lease.id);
      expect(c.fake.behavior.imageBuilds).toBe(1);
      expect(chat.opts?.volumes).toMatchObject([
        { path: "~/.pnpm-store", readOnly: true },
      ]);
      expect((await fillRows()).length).toBe(before);
      expect(filledOn(c.fake)).toBe(1);
      // Asking once more answers the prepared machine as it is.
      expect((await prepare(c.lease.id)).status).toBe("succeeded");
    });

    it("leaves what its successor holds alone when a run that stalled past its claim wakes (ADR 0366)", async () => {
      const c = await addMachine("c");
      const { id } = await prepare(c.lease.id);
      const held = async () =>
        (
          await db!
            .selectFrom("execution_allocations")
            .select("id")
            .where("root_workload_id", "=", id)
            .where("status", "in", ["active", "stopped"])
            .execute()
        ).map((row) => row.id);
      // Each run is held while its machine makes the sandbox.
      const gates = [0, 1].map(() => {
        let open = () => {};
        let entered = () => {};
        const wait = new Promise<void>((resolve) => {
          open = resolve;
        });
        const inside = new Promise<void>((resolve) => {
          entered = resolve;
        });
        return { open, entered, wait, inside };
      });
      let runs = 0;
      c.fake.behavior.onCreate = async (opts) => {
        if (opts.labels?.purpose !== "machine-prepare") return;
        const gate = gates[runs];
        runs += 1;
        gate?.entered();
        await gate?.wait;
      };
      // The first run's replica stalls: it renews nothing in time.
      const stalled = new MachinePreparationsService({
        db: db!,
        cacheFills: fills,
        executionEnvironments: environments,
        executionAllocations: allocations(),
        claimRenewMs: 60 * 60_000,
      });
      await stalled.dispatch();
      await gates[0]?.inside;
      const first = await held();
      expect(first).toHaveLength(1);
      // Its claim lapses and another replica takes the step: what the
      // first run held is given back with the claim, and the second run
      // holds an Allocation of its own.
      await db!
        .updateTable("machine_preparations")
        .set({ claimed_until: sql<Date>`now() - interval '1 minute'` })
        .where("id", "=", id)
        .execute();
      expect(await preparations.dispatch()).toBe(1);
      await gates[1]?.inside;
      const second = await held();
      expect(second).toHaveLength(1);
      expect(second).not.toEqual(first);
      // The first run wakes and ends. It no longer holds the row: it
      // releases nothing of its successor's and records nothing.
      gates[0]?.open();
      await stalled.drain();
      expect(await held()).toEqual(second);
      expect(
        await db!
          .selectFrom("machine_preparations")
          .select(["status", "attempts", "image_at"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "running", attempts: 2, image_at: null });
      // The second run ends as any does, holding nothing after.
      gates[1]?.open();
      await preparations.drain();
      expect(await held()).toEqual([]);
      c.fake.behavior.onCreate = async () => {};
      expect((await settle(c.lease.id)).status).toBe("succeeded");
    });

    it("restores a prepared machine's caches from the store when it holds them", async () => {
      await filledAndSaved();
      const c = await addMachine("c");
      await prepare(c.lease.id);
      expect((await settle(c.lease.id)).status).toBe("succeeded");
      expect(c.fake.behavior.imageBuilds).toBe(1);
      expect(filledOn(c.fake)).toBe(0);
      expect(
        (await fillRows()).find((row) => row.worker_node_id === c.lease.id)
          ?.restored_from,
      ).not.toBeNull();
    });

    it("fails with the cache's error, and starts again when asked, trying the cache again at once", async () => {
      const c = await addMachine("c");
      c.fake.behavior.fillExit = 2;
      await prepare(c.lease.id);
      const failed = await settle(c.lease.id);
      expect(failed.status).toBe("failed");
      expect(failed.error).toContain("Cache 'pnpm' could not be made");
      expect(failed.error).toContain("The fill command exited 2");
      // Asked again, it starts over; a preparation is not held back by a
      // failure at this revision as a chat is (ADR 0372).
      c.fake.behavior.fillExit = 0;
      expect(await prepare(c.lease.id)).toMatchObject({
        status: "queued",
        error: null,
      });
      expect((await settle(c.lease.id)).status).toBe("succeeded");
      expect(filledOn(c.fake)).toBe(2);
    });

    it("makes a lost copy and every copy behind the live revision again as it uses its image again, and forgets a reset machine", async () => {
      const c = await addMachine("c");
      await prepare(c.lease.id);
      expect((await settle(c.lease.id)).status).toBe("succeeded");
      // A pass offers what it filled to the store.
      await fills.dispatch();
      await fills.drain();
      const made = () =>
        c.fake.created.filter(
          (entry) => entry.opts.labels?.purpose === "machine-prepare",
        ).length;
      expect(made()).toBe(1);
      // Nothing due: a pass does nothing.
      await preparations.dispatch();
      await preparations.drain();
      expect(made()).toBe(1);
      // The machine lost its copy; eight hours on, the image is used again
      // and the copy made again.
      await db!
        .updateTable("environment_cache_fills")
        .set({ status: "evicted" })
        .where("worker_node_id", "=", c.lease.id)
        .execute();
      await db!
        .updateTable("machine_preparations")
        .set({ image_at: sql<Date>`now() - interval '9 hours'` })
        .execute();
      const copies = async () =>
        (await fillRows()).filter(
          (row) => row.worker_node_id === c.lease.id && row.status !== "failed",
        );
      expect((await settle(c.lease.id)).status).toBe("succeeded");
      expect(made()).toBe(2);
      // Restored from what the first fill saved in the store.
      expect(await copies()).toMatchObject([
        { status: "evicted", restored_from: null },
        { status: "succeeded", restored_from: expect.any(String) },
      ]);
      // A copy merely behind the live revision is made again there too,
      // where a chat would mount it as it is.
      await db!
        .updateTable("environment_cache_fills")
        .set({ commit_sha: "f".repeat(40) })
        .where("worker_node_id", "=", c.lease.id)
        .where("status", "=", "succeeded")
        .execute();
      await db!
        .updateTable("machine_preparations")
        .set({ image_at: sql<Date>`now() - interval '9 hours'` })
        .execute();
      expect((await settle(c.lease.id)).status).toBe("succeeded");
      expect((await copies()).map((row) => row.status)).toEqual([
        "evicted",
        "succeeded",
        "succeeded",
      ]);
      expect((await copies())[2]?.commit_sha).toBe(published);
      await preparations.forgetMachine({ machine: c.lease.id });
      expect(await preparations.list({ tenantId })).toEqual([]);
    });

    it("gives back what is rooted at a preparation only while no run holds its claim, in the statement that releases it", async () => {
      const c = await addMachine("c");
      const { id } = await prepare(c.lease.id);
      const rooted = await allocations().create({
        identity: ada,
        projectId,
        environmentName: "review",
        workloadKind: "agent",
        rootWorkloadId: id,
        workerNodeId: c.lease.id,
        policy: (await admitted(c.lease.id)).policy,
      });
      const claim = (held: boolean) =>
        db!
          .updateTable("machine_preparations")
          .set({
            claimed_until: held ? sql<Date>`now() + interval '1 minute'` : null,
          })
          .where("id", "=", id)
          .execute();
      const release = () =>
        allocations().releaseRooted({
          tenantId,
          rootWorkloadId: id,
          unlessRootHeld: "machine_preparations",
        });
      await claim(true);
      expect(await release()).toEqual([]);
      await claim(false);
      expect(await release()).toEqual([
        { id: rooted.id, sandboxProviderId: null },
      ]);
    });

    it("refuses an Environment the live revision does not declare, and a machine Work does not know", async () => {
      const c = await addMachine("c");
      await expect(
        preparations.request({
          identity: ada,
          projectId,
          environment: "nowhere",
          machine: c.lease.id,
        }),
      ).rejects.toBeInstanceOf(CacheFillRefusedError);
      await expect(prepare("worker.unknown")).rejects.toBeInstanceOf(
        CacheFillRefusedError,
      );
    });
  });
});
