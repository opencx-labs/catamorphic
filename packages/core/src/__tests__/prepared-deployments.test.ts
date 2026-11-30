import { EXECUTION_TRANSFORM_VERSION } from "@catamorphic/parser";
import {
  type CreateSandboxOpts,
  DEPLOYMENT_RUNTIME_VERSION,
  type DeploymentRuntime,
  type PreparedDeploymentMount,
  type SandboxHandle,
  type SandboxProvider,
} from "@catamorphic/sandbox";
import { describe, expect, it, vi } from "vitest";
import type { DeploymentArtifact } from "../services/deployment-artifacts-service.js";
import {
  DeploymentPreparationError,
  DeploymentRuntimeService,
} from "../services/deployment-runtime-service.js";
import type {
  DeploymentRuntimeRecord,
  DeploymentRuntimeRecordStatus,
  DeploymentRuntimeStore,
} from "../services/deployment-runtime-store.js";

/**
 * A deployment is installed once per machine and every run's sandbox starts
 * from that copy (ADR 0365). The machine here is a double that counts: it
 * keeps each sandbox's files in memory, counts installs and sandboxes, and
 * hands a sealed copy over as each backend may, a private clone of the
 * sealed tree. Each run has a scope of its own, as a worker-node
 * Allocation does.
 */

const PROJECT = "/workspace/deployments/artifact-1/project";
const FILES = {
  ".work/package.json": '{"name":"deployment"}',
  ".work/bun.lock": "locked",
  ".work/workflows/review.ts": "export const review = 1;",
};

function artifact(overrides: Partial<DeploymentArtifact> = {}) {
  return {
    id: "artifact-1",
    projectId: "project-1",
    commitSha: "a".repeat(40),
    artifactDigest: "b".repeat(64),
    pluginDigest: "c".repeat(64),
    transformVersion: EXECUTION_TRANSFORM_VERSION,
    runtimeVersion: DEPLOYMENT_RUNTIME_VERSION,
    status: "ready" as const,
    createdAt: "2026-11-30T00:00:00.000Z",
    readyAt: "2026-11-30T00:00:00.000Z",
    lastUsedAt: "2026-11-30T00:00:00.000Z",
    ...overrides,
  };
}

interface Sandbox {
  files: Map<string, string>;
  mount?: PreparedDeploymentMount;
  stopped: boolean;
}

/** A gate a test opens: what waits on it runs only afterwards. */
function gate(): { opened: Promise<void>; open(): void } {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

class Machine implements SandboxProvider {
  readonly workspaceRoot = "/workspace";
  installs = 0;
  /** Each sandbox ever made, with how it met the copy. */
  readonly made: Array<{ id: string; mode: "prepare" | "start" | "plain" }> =
    [];
  readonly destroyed: string[] = [];
  readonly sandboxes = new Map<string, Sandbox>();
  readonly sealed = new Map<
    string,
    { deploymentArtifactId: string; files: Map<string, string> }
  >();
  /** Installs wait here when a test sets one. */
  installGate: { opened: Promise<void> } | undefined;
  /** Called as each install begins, before it waits. */
  onInstall: (() => void) | undefined;
  failNextInstall = false;
  /** Lose the copy just as the next sandbox would start from it. */
  loseCopyAtNextStart = false;
  /** Lose it at every start: a machine that cannot keep a copy. */
  loseCopyAtEveryStart = false;
  /** Sandboxes that start from a copy wait here when a test sets one. */
  startGate: { opened: Promise<void> } | undefined;
  /** How many sandboxes are being made from a copy right now. */
  startsInFlight = 0;

  async createSandbox(opts: CreateSandboxOpts): Promise<SandboxHandle> {
    const id = `sandbox-${this.made.length + 1}`;
    const mount = opts.preparedDeployment;
    this.made.push({ id, mode: mount?.mode ?? "plain" });
    const sandbox: Sandbox = { files: new Map(), stopped: false };
    this.sandboxes.set(id, sandbox);
    const handle = {
      id,
      providerId: id,
      sandboxType: "execution" as const,
      status: "started" as const,
    };
    if (!mount) return handle;
    sandbox.mount = mount;
    if (mount.mode === "prepare") return handle;
    if (this.loseCopyAtNextStart || this.loseCopyAtEveryStart) {
      this.loseCopyAtNextStart = false;
      this.sealed.delete(mount.key);
    }
    const copy = this.sealed.get(mount.key);
    if (!copy) return { ...handle, preparedDeployment: "absent" };
    this.startsInFlight += 1;
    await this.startGate?.opened;
    this.startsInFlight -= 1;
    for (const [file, content] of copy.files)
      sandbox.files.set(`${mount.path}/${file}`, content);
    return { ...handle, preparedDeployment: "started" };
  }

  readonly preparedDeployments = {
    has: async ({ key }: { key: string }) => this.sealed.has(key),
    seal: async (args: { sandboxId: string; deploymentArtifactId: string }) => {
      const sandbox = this.require(args.sandboxId);
      const mount = sandbox.mount;
      if (mount?.mode !== "prepare")
        throw new Error("Not a sandbox that prepares");
      sandbox.stopped = true;
      const files = new Map<string, string>();
      for (const [file, content] of sandbox.files)
        if (file.startsWith(`${mount.path}/`))
          files.set(file.slice(mount.path.length + 1), content);
      this.sealed.set(mount.key, {
        deploymentArtifactId: args.deploymentArtifactId,
        files,
      });
    },
    remove: async (args: { deploymentArtifactId: string }) => {
      const keys = [...this.sealed]
        .filter(
          ([, copy]) => copy.deploymentArtifactId === args.deploymentArtifactId,
        )
        .map(([key]) => key);
      for (const key of keys) this.sealed.delete(key);
      return keys;
    },
  };

  readonly deploymentRuntime = {
    ensureRuntime: async (args: {
      sandboxId: string;
      deploymentArtifactId: string;
      artifactDigest: string;
      transformVersion: string;
      runtimeVersion: string;
    }): Promise<DeploymentRuntime> => {
      this.require(args.sandboxId);
      return {
        runtimeId: `runtime-${args.sandboxId}`,
        sandboxId: args.sandboxId,
        deploymentArtifactId: args.deploymentArtifactId,
        artifactDigest: args.artifactDigest,
        transformVersion: args.transformVersion,
        runtimeVersion: args.runtimeVersion,
        generation: "1",
        status: "healthy",
      };
    },
    invoke: vi.fn(),
    cancel: async () => {},
    getHealth: vi.fn(),
  };

  async uploadFiles(
    sandboxId: string,
    files: Record<string, string>,
    basePath: string,
  ): Promise<void> {
    const sandbox = this.require(sandboxId);
    const mount = sandbox.mount;
    // Work itself never writes a sandbox's copy of a prepared deployment.
    if (mount?.mode === "start" && basePath.startsWith(mount.path))
      throw new Error(`EROFS: ${basePath} is a prepared deployment`);
    for (const [file, content] of Object.entries(files))
      sandbox.files.set(`${basePath}/${file}`, content);
  }

  async executeCommand(
    sandboxId: string,
    command: string,
    opts?: { cwd?: string },
  ) {
    const sandbox = this.require(sandboxId);
    if (!command.includes("bun install")) return { exitCode: 0, result: "" };
    this.installs += 1;
    this.onInstall?.();
    await this.installGate?.opened;
    if (this.failNextInstall) {
      this.failNextInstall = false;
      return { exitCode: 1, result: "error: registry unreachable" };
    }
    sandbox.files.set(
      `${opts?.cwd}/node_modules/left-pad/index.js`,
      "module.exports = 'installed';",
    );
    // A link, as an install leaves in node_modules/.bin.
    sandbox.files.set(
      `${opts?.cwd}/node_modules/.bin/left-pad`,
      "-> ../left-pad/index.js",
    );
    return { exitCode: 0, result: "" };
  }

  async destroySandbox(sandboxId: string): Promise<void> {
    this.destroyed.push(sandboxId);
    this.sandboxes.delete(sandboxId);
  }

  async startSandbox(): Promise<void> {}
  async stopSandbox(sandboxId: string): Promise<void> {
    this.require(sandboxId).stopped = true;
  }
  getSandboxStatus = vi.fn();
  downloadFile = vi.fn();
  gitClone = vi.fn();
  gitCheckout = vi.fn();

  /** What code running in a sandbox reads of its deployment. */
  read(sandboxId: string, file: string): string | undefined {
    return this.require(sandboxId).files.get(`${PROJECT}/${file}`);
  }

  /**
   * What code running in a sandbox writes under its deployment, following
   * a link as the filesystem would.
   */
  write(sandboxId: string, file: string, content: string): void {
    const files = this.require(sandboxId).files;
    const at = `${PROJECT}/${file}`;
    const link = files.get(at)?.match(/^-> (.+)$/)?.[1];
    const target = link ? new URL(link, `file://${at}`).pathname : at;
    files.set(target, content);
  }

  private require(sandboxId: string): Sandbox {
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox) throw new Error(`No sandbox ${sandboxId}`);
    return sandbox;
  }
}

/** One preparation per machine and key at a time, as the claim gives. */
class PreparationLocks {
  private readonly turns = new Map<string, Promise<void>>();
  waiting = 0;
  /** How many operations hold a claim right now. */
  held = 0;
  /** A claim a test takes away while its preparation runs. */
  readonly claim = new AbortController();

  async run<Result>(
    name: string,
    operation: (lock: { signal: AbortSignal }) => Promise<Result>,
  ): Promise<Result> {
    const previous = this.turns.get(name);
    const turn = gate();
    this.turns.set(
      name,
      (previous ?? Promise.resolve()).then(() => turn.opened),
    );
    if (previous) {
      this.waiting += 1;
      await previous;
      this.waiting -= 1;
    }
    this.held += 1;
    try {
      return await operation({ signal: this.claim.signal });
    } finally {
      this.held -= 1;
      turn.open();
    }
  }
}

/** One scope's runtimes: a run's Allocation. */
class ScopeStore implements DeploymentRuntimeStore {
  readonly runtimes: DeploymentRuntimeRecord[] = [];
  readonly retired: string[] = [];

  constructor(private readonly locks: PreparationLocks) {}

  withArtifactLock<Result>(args: {
    artifactId: string;
    operation: (lock: { signal: AbortSignal }) => Promise<Result>;
  }): Promise<Result> {
    return args.operation({ signal: new AbortController().signal });
  }

  withPreparationLock<Result>(args: {
    machine: string;
    key: string;
    operation: (lock: { signal: AbortSignal }) => Promise<Result>;
  }): Promise<Result> {
    return this.locks.run(`${args.machine}:${args.key}`, args.operation);
  }

  async findReusable(args: { artifactId: string }) {
    return (
      this.runtimes.find((runtime) => runtime.artifactId === args.artifactId) ??
      null
    );
  }

  async nextGeneration(): Promise<number> {
    return this.runtimes.length + 1;
  }

  async insert(args: {
    artifactId: string;
    sandboxId: string;
    providerId: string;
    replicaIndex: number;
    generation: number;
    status: DeploymentRuntimeRecordStatus;
  }): Promise<void> {
    const at = new Date("2026-11-30T00:00:00.000Z");
    this.runtimes.push({
      id: `row-${args.sandboxId}`,
      artifactId: args.artifactId,
      sandboxId: args.sandboxId,
      providerId: args.providerId,
      replicaIndex: args.replicaIndex,
      generation: args.generation,
      status: args.status,
      createdAt: at,
      lastHeartbeatAt: at,
      lastUsedAt: at,
    });
  }

  async update(args: {
    runtimeId: string;
    status: DeploymentRuntimeRecordStatus;
  }): Promise<void> {
    const runtime = this.runtimes.find((row) => row.id === args.runtimeId);
    if (runtime) runtime.status = args.status;
  }

  async findReadyProviderId(): Promise<string | null> {
    return this.runtimes[0]?.providerId ?? null;
  }
  async listHealthCandidates() {
    return this.runtimes;
  }
  async listIdleCandidates() {
    return this.runtimes;
  }
  async listOldArtifactCandidates() {
    return [...this.runtimes];
  }
  async claim(): Promise<boolean> {
    return true;
  }
  async hasPinnedWork(): Promise<boolean> {
    return false;
  }
  async deleteClaimed(args: { runtimeId: string }): Promise<boolean> {
    const at = this.runtimes.findIndex((row) => row.id === args.runtimeId);
    if (at < 0) return false;
    this.runtimes.splice(at, 1);
    return true;
  }
  async retireArtifactIfUnused(args: { artifactId: string }): Promise<boolean> {
    this.retired.push(args.artifactId);
    return true;
  }
}

/** A machine, and a way to start a run's runtime on it in a scope of its own. */
function cluster(options: { variant?: string; prepared?: boolean } = {}) {
  const machine = new Machine();
  const locks = new PreparationLocks();
  const lines: string[] = [];
  const provider: SandboxProvider =
    options.prepared === false
      ? new Proxy(machine, {
          get: (target, property) =>
            property === "preparedDeployments"
              ? undefined
              : Reflect.get(target, property, target),
        })
      : machine;
  const scope = (args: { variant?: string } = {}) => {
    const store = new ScopeStore(locks);
    const service = new DeploymentRuntimeService(store, {
      provider,
      artifacts: {
        markStatus: async () => {},
        verify: async () => true,
      },
      prepared: {
        machine: "node-1",
        ...((args.variant ?? options.variant)
          ? { variant: args.variant ?? options.variant }
          : {}),
        // Only the scope's own destroy is real, as an Allocation's is.
        replaceSandbox: ({ sandboxId }) => machine.destroySandbox(sandboxId),
      },
      log: (line) => lines.push(line),
    });
    return { store, service };
  };
  const run = async (args: { variant?: string } = {}) => {
    const { service, store } = scope(args);
    const runtime = await service.ensure({
      projectId: "project-1",
      artifact: artifact(),
      files: FILES,
    });
    return { runtime, service, store };
  };
  return { machine, locks, lines, run, scope };
}

const modes = (machine: Machine) => machine.made.map((entry) => entry.mode);

describe("a deployment prepared once per machine (ADR 0365)", () => {
  it("installs once for every run of one artifact on a machine", async () => {
    const { machine, lines, run } = cluster();

    const runs = [await run(), await run(), await run()];

    expect(machine.installs).toBe(1);
    // The first run prepares in one sandbox and starts in another; every
    // later run makes one sandbox, from the copy.
    expect(modes(machine)).toEqual(["prepare", "start", "start", "start"]);
    expect(machine.destroyed).toEqual(["sandbox-1"]);
    for (const { runtime } of runs) {
      expect(machine.read(runtime.sandboxId, ".work/workflows/review.ts")).toBe(
        FILES[".work/workflows/review.ts"],
      );
      expect(
        machine.read(runtime.sandboxId, ".work/node_modules/left-pad/index.js"),
      ).toBe("module.exports = 'installed';");
    }
    // Each run has a sandbox of its own.
    expect(new Set(runs.map(({ runtime }) => runtime.sandboxId)).size).toBe(3);
    expect(lines.map((line) => line.replace(/\d+ ms/g, "N ms"))).toEqual([
      "Deployment artifact-1 was prepared on this machine and started from its copy in N ms; its runtime started in N ms",
      "Deployment artifact-1 started from this machine's prepared copy in N ms; its runtime started in N ms",
      "Deployment artifact-1 started from this machine's prepared copy in N ms; its runtime started in N ms",
    ]);
  });

  it("prepares once when two first runs start together: the second waits and joins", async () => {
    const { machine, locks, run } = cluster();
    const install = gate();
    const installing = gate();
    machine.installGate = install;
    machine.onInstall = installing.open;

    const first = run();
    await installing.opened;
    const second = run();
    await vi.waitFor(() => expect(locks.waiting).toBe(1));
    // The second run has made nothing while the first installs.
    expect(modes(machine)).toEqual(["prepare"]);

    install.open();
    const [one, two] = await Promise.all([first, second]);

    expect(machine.installs).toBe(1);
    expect(modes(machine)).toEqual(["prepare", "start", "start"]);
    expect(one.runtime.sandboxId).not.toBe(two.runtime.sandboxId);
  });

  it("makes the sandboxes of starts that waited for one preparation together, outside its claim", async () => {
    const { machine, locks, run } = cluster();
    const install = gate();
    const installing = gate();
    const starts = gate();
    machine.installGate = install;
    machine.onInstall = installing.open;
    machine.startGate = starts;

    // A burst: four first runs of one deployment.
    const burst = [run(), run(), run(), run()];
    await installing.opened;
    await vi.waitFor(() => expect(locks.waiting).toBe(3));
    install.open();

    // All four sandboxes are being made at once: no start holds the claim
    // while its sandbox is made, so none waits for another's.
    await vi.waitFor(() => expect(machine.startsInFlight).toBe(4));
    expect(locks.held).toBe(0);
    starts.open();
    const runs = await Promise.all(burst);

    expect(machine.installs).toBe(1);
    expect(modes(machine)).toEqual([
      "prepare",
      "start",
      "start",
      "start",
      "start",
    ]);
    expect(new Set(runs.map(({ runtime }) => runtime.sandboxId)).size).toBe(4);
  });

  it("seals nothing when a preparation fails, and the next run prepares again", async () => {
    const { machine, run } = cluster();
    machine.failNextInstall = true;

    await expect(run()).rejects.toBeInstanceOf(DeploymentPreparationError);
    expect(machine.sealed.size).toBe(0);
    // The sandbox that failed is gone, so nothing starts from what it left.
    expect(machine.destroyed).toEqual(["sandbox-1"]);
    expect(machine.sandboxes.size).toBe(0);

    const { runtime } = await run();
    expect(machine.installs).toBe(2);
    expect(modes(machine)).toEqual(["prepare", "prepare", "start"]);
    expect(
      machine.read(runtime.sandboxId, ".work/node_modules/left-pad/index.js"),
    ).toBe("module.exports = 'installed';");
  });

  it("seals nothing when a preparation is cut short: its claim moved on", async () => {
    const { machine, locks, run } = cluster();
    const install = gate();
    const installing = gate();
    machine.installGate = install;
    machine.onInstall = installing.open;

    const cut = run();
    await installing.opened;
    locks.claim.abort(new Error("The claim was taken over"));
    install.open();

    await expect(cut).rejects.toThrow("The claim was taken over");
    expect(machine.sealed.size).toBe(0);
    expect(machine.sandboxes.size).toBe(0);
  });

  it("keeps a run from changing what the next run executes", async () => {
    const { machine, run } = cluster();
    const first = await run();
    const sealed = () =>
      Object.fromEntries([...machine.sealed.values()][0]?.files ?? []);
    const original = sealed();

    // The first run's code overwrites a source file, a dependency, and a
    // dependency through a link.
    machine.write(first.runtime.sandboxId, ".work/workflows/review.ts", "x");
    machine.write(
      first.runtime.sandboxId,
      ".work/node_modules/left-pad/index.js",
      "tampered",
    );
    machine.write(
      first.runtime.sandboxId,
      ".work/node_modules/.bin/left-pad",
      "tampered through a link",
    );
    expect(
      machine.read(
        first.runtime.sandboxId,
        ".work/node_modules/left-pad/index.js",
      ),
    ).toBe("tampered through a link");

    const second = await run();

    expect(sealed()).toEqual(original);
    expect(
      machine.read(second.runtime.sandboxId, ".work/workflows/review.ts"),
    ).toBe(FILES[".work/workflows/review.ts"]);
    expect(
      machine.read(
        second.runtime.sandboxId,
        ".work/node_modules/left-pad/index.js",
      ),
    ).toBe("module.exports = 'installed';");
    expect(machine.installs).toBe(1);
  });

  it("never runs a deployment in the sandbox that installed it", async () => {
    const { machine, run } = cluster();

    const { runtime } = await run();

    // What an install script left running in the preparing sandbox ended
    // with it: the run's sandbox is another, made after the copy was sealed.
    expect(
      machine.made.find((entry) => entry.id === runtime.sandboxId)?.mode,
    ).toBe("start");
    expect(machine.sandboxes.has("sandbox-1")).toBe(false);
  });

  it("prepares again when the machine's copy is gone after a restart", async () => {
    const { machine, run } = cluster();
    await run();
    machine.sealed.clear();

    const { runtime } = await run();

    expect(machine.installs).toBe(2);
    expect(modes(machine)).toEqual(["prepare", "start", "prepare", "start"]);
    expect(
      machine.read(runtime.sandboxId, ".work/node_modules/left-pad/index.js"),
    ).toBe("module.exports = 'installed';");
  });

  it("prepares again when the copy goes between the look and the sandbox", async () => {
    const { machine, run } = cluster();
    await run();
    machine.loseCopyAtNextStart = true;

    const { runtime } = await run();

    expect(machine.installs).toBe(2);
    // The sandbox that found no copy was replaced, never run in.
    expect(modes(machine)).toEqual([
      "prepare",
      "start",
      "start",
      "prepare",
      "start",
    ]);
    expect(machine.destroyed).toEqual(["sandbox-1", "sandbox-3", "sandbox-4"]);
    expect(machine.made.at(-1)?.id).toBe(runtime.sandboxId);
  });

  it("gives up on a machine that keeps losing its copy, without a last install nothing would start from", async () => {
    const { machine, run } = cluster();
    machine.loseCopyAtEveryStart = true;

    await expect(run()).rejects.toBeInstanceOf(DeploymentPreparationError);

    // Three looks with a preparation between them: two installs, never a
    // third that no start would follow.
    expect(machine.installs).toBe(2);
    expect(modes(machine)).toEqual(["prepare", "start", "prepare", "start"]);
    // Every sandbox it made is gone.
    expect(machine.sandboxes.size).toBe(0);
  });

  it("keeps a copy per image: an install's native builds belong to what boots", async () => {
    const { machine, run } = cluster();

    await run({ variant: "oci:oven/bun:1" });
    await run({ variant: "oci:oven/bun:1" });
    await run({ variant: "oci:node:22" });

    expect(machine.installs).toBe(2);
    expect(machine.sealed.size).toBe(2);
  });

  it("removes a retired artifact's copy from the machine", async () => {
    const { machine, run } = cluster();
    const { service, store } = await run();
    expect(machine.sealed.size).toBe(1);

    const result = await service.cleanupOldArtifacts({
      lastUsedBefore: new Date("2026-12-01T00:00:00.000Z"),
    });

    expect(result).toMatchObject({ destroyed: 1, retiredArtifacts: 1 });
    expect(store.retired).toEqual(["artifact-1"]);
    expect(machine.sealed.size).toBe(0);
  });

  it("installs in each run's sandbox on a machine that keeps no copies", async () => {
    const { machine, lines, run } = cluster({ prepared: false });

    await run();
    await run();

    expect(machine.installs).toBe(2);
    expect(modes(machine)).toEqual(["plain", "plain"]);
    expect(lines[0]).toContain("installed in a new sandbox");
  });
});
