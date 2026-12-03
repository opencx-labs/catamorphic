import { randomUUID } from "node:crypto";
import { ACTIVE_TURN_STATUSES } from "@catamorphic/agent-protocol";
import type { DB } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  type CreateSandboxOpts,
  SANDBOX_CAPABILITIES,
  type SandboxProvider,
  type SandboxResources,
  type SandboxVolume,
  sameEgress,
} from "@catamorphic/sandbox";
import { type Kysely, type RawBuilder, type SqlBool, sql } from "kysely";
import { cacheMounts } from "./cache-mounts.js";
import {
  type ExecutionAllocation,
  sandboxResourcesOf,
} from "./execution-allocations-service.js";
import { PLACEMENT_FREE_JOB_KINDS } from "./execution-jobs-service.js";
import { retireAllocationWork } from "./node-recovery-service.js";
import { RemoteSandboxUnknownError } from "./remote-operations.js";
import { sandboxProjectDirectory } from "./sandbox-git.js";
import { sandboxEnvFiles } from "./sandbox-secrets.js";
import {
  holdVolumes,
  sweepVolumeHolds,
  volumeHoldNode,
} from "./volume-holds.js";

/**
 * A widening of the Allocation's sandbox for its setup (ADR 0257): only to
 * the setup egress admission fixed, compared by value, so no caller widens
 * a sandbox beyond it.
 */
function allocationWidening(args: {
  allocation: ExecutionAllocation;
  widenEgress: NonNullable<SandboxProvider["widenEgress"]>;
}): NonNullable<SandboxProvider["widenEgress"]> {
  const fixed = args.allocation.policy.sandbox?.setupEgress;
  return async (input) => {
    if (!fixed || !sameEgress(fixed, input.egress))
      throw new Error(
        "A workspace's network widens only to the setup network its Allocation fixed at admission",
      );
    await args.widenEgress(input);
  };
}

/**
 * A narrowing of the Allocation's sandbox (ADR 0257), with no ownership
 * check: returning a sandbox to its own policy is always safe, and must
 * work after the Allocation or its machine's lease has moved on. A sandbox
 * that cannot be narrowed is stopped, unchecked as well.
 */
function allocationNarrowing(
  provider: SandboxProvider,
): SandboxProvider["narrowEgress"] {
  const narrowEgress = provider.narrowEgress?.bind(provider);
  if (!narrowEgress) return undefined;
  return async (input) => {
    try {
      await narrowEgress(input);
    } catch (error) {
      await provider.stopSandbox(input.sandboxId).catch(() => {});
      throw error;
    }
  };
}

/**
 * Mount a cache only where the machine keeps it read only (ADR 0334): a
 * provider without the `caches` capability would mount it writable, so code
 * a pull request controls could write what every review reads.
 */
function requireCacheCapability(args: {
  provider: SandboxProvider;
  volumes: readonly SandboxVolume[];
}): void {
  if (
    args.volumes.length > 0 &&
    !args.provider.capabilities?.includes(SANDBOX_CAPABILITIES.caches)
  )
    throw new Error(
      "This machine cannot keep a cache read only, so it cannot host an Environment with caches",
    );
}

/**
 * What a provider is asked for when the Allocation's commands run apart
 * from its agent (ADR 0332): the checkout is all both sides share, and the
 * agent's commands load the command side's own session files.
 */
function separateCommandsOf(args: {
  allocation: ExecutionAllocation;
  provider: SandboxProvider;
}): Pick<CreateSandboxOpts, "separateCommands"> {
  const separate = args.allocation.policy.sandbox?.separateCommands;
  // No agent container for a harness outside the sandbox: the command
  // container is the whole sandbox.
  if (!separate?.agentResources) return {};
  const workspaceRoot = args.provider.workspaceRoot;
  return {
    separateCommands: {
      shared: [sandboxProjectDirectory({ workspaceRoot })],
      envFiles: sandboxEnvFiles({ workspaceRoot }),
      agentResources: separate.agentResources,
    },
  };
}

/**
 * The Allocation's image, containers and egress (ADR 0176) and volumes (ADR
 * 0208) on a provider that keeps its own sandbox lifecycle, such as a
 * member's computer: the Environment decides what its sandboxes boot,
 * wherever they run, and which networks they switch to (ADR 0257).
 */
export function withAllocationSandboxPolicy(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
  provider: SandboxProvider;
}): SandboxProvider {
  const { provider } = args;
  const sandbox = args.allocation.policy.sandbox;
  // A provider that widens is always wrapped: only admission says how far.
  if (
    !sandbox?.image &&
    !sandbox?.containers &&
    !sandbox?.egress &&
    !sandbox?.volumes?.length &&
    !sandbox?.caches?.length &&
    !sandbox?.separateCommands &&
    !provider.widenEgress
  )
    return provider;
  const createSandbox = async (opts: CreateSandboxOpts) => {
    // The Environment's caches, read only at the machine's generation
    // (ADR 0334).
    const caches = await cacheMounts({
      db: args.db,
      allocation: args.allocation,
    });
    requireCacheCapability({ provider, volumes: caches.volumes });
    const volumes = [
      ...(await holdVolumes({ db: args.db, allocation: args.allocation })),
      ...caches.volumes,
    ];
    const handle = await provider.createSandbox({
      ...opts,
      ...(sandbox?.image ? { image: sandbox.image } : {}),
      ...(sandbox?.containers ? { containers: true } : {}),
      ...(sandbox?.egress ? { egress: sandbox.egress } : {}),
      ...(volumes.length > 0 ? { volumes } : {}),
      ...separateCommandsOf({ allocation: args.allocation, provider }),
    });
    await caches.settle(handle);
    return handle;
  };
  const widenEgress = provider.widenEgress?.bind(provider);
  const widening = widenEgress
    ? allocationWidening({ allocation: args.allocation, widenEgress })
    : undefined;
  const narrowing = allocationNarrowing(provider);
  return new Proxy(provider, {
    get(target, property) {
      if (property === "createSandbox") return createSandbox;
      if (property === "widenEgress") return widening;
      if (property === "narrowEgress") return narrowing;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** One sandbox per Allocation. Never reuse another workload's filesystem or budget. */
export function allocationSandboxProvider(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
  provider: SandboxProvider;
  /**
   * The lease of this process's own local node, read at each check. A
   * remote node's provider fences its own operations (ADR 0192).
   */
  workerLeaseToken?: string | (() => string | undefined);
  /**
   * Make the copies of the Environment's caches the new sandbox mounts
   * (ADR 0372), before it is made: work that makes its sandbox here, as a
   * workflow run does, prepares its caches first. A chat prepares them
   * itself, timed as its attempt's phase.
   */
  prepareCaches?: () => Promise<unknown>;
}): SandboxProvider {
  const { db, allocation, provider } = args;
  const limits = allocation.policy.requirements.resources;
  // Its ceiling, which placement fixed (ADR 0362); its reservation stays
  // on the Allocation for admission.
  const ceiling = sandboxResourcesOf(allocation.policy);
  const resources: SandboxResources = {
    cpuMillis: ceiling.cpuMillis,
    memoryMb: ceiling.memoryMb,
    // A limit only where the machine enforces it (microsandbox's root
    // disk); elsewhere admission reserved it and the machine measures
    // (ADR 0336).
    storageMb: allocation.policy.binding.resourceLimits?.includes("storageMb")
      ? limits?.storageMb
      : undefined,
    gpu: limits?.gpu,
  };
  const requireActive = (sandboxId?: string) =>
    requireActiveAllocation({
      db,
      allocation,
      ...(args.workerLeaseToken
        ? { workerLeaseToken: args.workerLeaseToken }
        : {}),
      ...(sandboxId ? { sandboxId } : {}),
    });
  /**
   * The machine says it holds no such sandbox (ADR 0348): it was replaced,
   * or its disk was. Nothing ran. The Allocation is retired here, wherever
   * the operation came from, so the chat is admitted again and rebuilt
   * from its last save rather than failing every message from now on.
   */
  const healing = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof RemoteSandboxUnknownError)
        await retireAllocationWork({
          db,
          allocationId: allocation.id,
          reason: "sandbox-unknown",
        }).catch((retireError: unknown) =>
          console.warn(
            `[catamorphic] Workspace ${allocation.id} lost its sandbox, and retiring it failed`,
            retireError,
          ),
        );
      throw error;
    }
  };
  const create = async (opts: CreateSandboxOpts) => {
    const row = await requireActive();
    // A sandbox takes its prepared deployment as it is made (ADR 0365).
    // One the Allocation already has cannot be given it: a preparation a
    // restart cut short, whose machine no longer knows what it was made
    // for, would be installed into again and then refused at the seal. It
    // is replaced, and the sandbox asked for is made.
    if (row.sandbox_provider_id && opts.preparedDeployment)
      await replaceAllocationSandbox({
        db,
        allocation,
        provider,
        sandboxId: row.sandbox_provider_id,
        ...(args.workerLeaseToken
          ? { workerLeaseToken: args.workerLeaseToken }
          : {}),
      });
    else if (row.sandbox_provider_id) {
      const sandboxId = row.sandbox_provider_id;
      await healing(() => provider.startSandbox(sandboxId));
      return {
        id: row.sandbox_provider_id,
        providerId: row.sandbox_provider_id,
        sandboxType: "execution" as const,
        status: "started" as const,
      };
    }
    // Its caches' copies are made before it is (ADR 0372).
    await args.prepareCaches?.();
    const claimed = await db
      .updateTable("execution_allocations")
      .set({ sandbox_creation_started: true })
      .where("id", "=", allocation.id)
      .where("status", "=", "active")
      .where("sandbox_creation_started", "=", false)
      .returning("id")
      .executeTakeFirst();
    if (!claimed)
      throw new Error(
        "Workspace creation is already in progress or needs operator recovery",
      );
    // Keep the reservation on an uncertain create. Lease expiry does not prove
    // that the provider failed to allocate a machine.
    // The Environment's image, containers and egress were fixed when the
    // Allocation was admitted; no caller can widen them (ADR 0176). Its
    // exclusive volumes are held for this sandbox on the node (ADR 0208),
    // taken over from released workspaces there that run nothing (a chat
    // readmitted right after it idled).
    const sandbox = allocation.policy.sandbox;
    await retireVolumeHolders({ db, allocation, provider });
    // Its caches are read when it is made (ADR 0334): the generation its
    // machine holds now, read only, made first where it had none (ADR 0372).
    const caches = await cacheMounts({ db, allocation });
    requireCacheCapability({ provider, volumes: caches.volumes });
    const volumes = [
      ...(await holdVolumes({ db, allocation })),
      ...caches.volumes,
    ];
    const handle = await provider.createSandbox({
      ...opts,
      ...(sandbox?.image ? { image: sandbox.image } : {}),
      ...(sandbox?.containers ? { containers: true } : {}),
      ...(sandbox?.egress ? { egress: sandbox.egress } : {}),
      ...(volumes.length > 0 ? { volumes } : {}),
      ...separateCommandsOf({ allocation, provider }),
      resources,
      labels: {
        ...opts.labels,
        allocationId: allocation.id,
        workerNodeId: allocation.workerNodeId ?? "",
      },
    });
    await db
      .updateTable("execution_allocations")
      .set({ sandbox_provider_id: handle.providerId })
      .where("id", "=", allocation.id)
      .execute();
    await caches.settle(handle);
    await requireActive(handle.providerId);
    return handle;
  };
  const guard = async <T>(id: string, action: () => Promise<T>): Promise<T> => {
    await requireActive(id);
    return healing(action);
  };
  const runtime = provider.deploymentRuntime;
  const processes = provider.processes;
  const prepared = provider.preparedDeployments;
  const widenEgress = provider.widenEgress?.bind(provider);
  const widening = widenEgress
    ? allocationWidening({ allocation, widenEgress })
    : undefined;
  const narrowing = allocationNarrowing(provider);
  return {
    workspaceRoot: provider.workspaceRoot,
    resourceLimits: provider.resourceLimits,
    isolation: provider.isolation,
    capabilities: provider.capabilities,
    createSandbox: create,
    startSandbox: (id) => guard(id, () => provider.startSandbox(id)),
    stopSandbox: (id) => guard(id, () => provider.stopSandbox(id)),
    // Runtime eviction stops the workspace; only Allocation cleanup destroys it.
    destroySandbox: (id) => guard(id, () => provider.stopSandbox(id)),
    getSandboxStatus: (id) => guard(id, () => provider.getSandboxStatus(id)),
    executeCommand: (id, command, opts) =>
      guard(id, () =>
        provider.executeCommand(id, command, {
          ...opts,
          ...(limits?.commandTimeoutSeconds
            ? {
                timeout: Math.min(
                  opts?.timeout ?? limits.commandTimeoutSeconds,
                  limits.commandTimeoutSeconds,
                ),
              }
            : {}),
        }),
      ),
    uploadFiles: (id, files, base, opts) =>
      guard(id, () => provider.uploadFiles(id, files, base, opts)),
    downloadFile: (id, file, opts) =>
      guard(id, () => provider.downloadFile(id, file, opts)),
    gitClone: (id, url, path, opts) =>
      guard(id, () => provider.gitClone(id, url, path, opts)),
    gitCheckout: (id, path, ref) =>
      guard(id, () => provider.gitCheckout(id, path, ref)),
    ...(widening
      ? {
          widenEgress: (input: Parameters<typeof widening>[0]) =>
            guard(input.sandboxId, () => widening(input)),
        }
      : {}),
    ...(narrowing ? { narrowEgress: narrowing } : {}),
    // Background processes live in the Allocation's sandbox and end with
    // it; each operation proves the Allocation still owns that sandbox.
    ...(processes
      ? {
          processes: {
            startProcess: (opts) =>
              guard(opts.sandboxId, () => processes.startProcess(opts)),
            readProcessOutput: (opts) =>
              guard(opts.sandboxId, () => processes.readProcessOutput(opts)),
            signalProcess: (opts) =>
              guard(opts.sandboxId, () => processes.signalProcess(opts)),
            listProcesses: (opts) =>
              guard(opts.sandboxId, () => processes.listProcesses(opts)),
            writeProcessInput: (opts) =>
              guard(opts.sandboxId, () => processes.writeProcessInput(opts)),
          },
        }
      : {}),
    // The machine's prepared deployments (ADR 0365): only the Allocation's
    // own sandbox seals one.
    ...(prepared
      ? {
          preparedDeployments: {
            has: (opts) => prepared.has(opts),
            seal: (opts) => guard(opts.sandboxId, () => prepared.seal(opts)),
            remove: (opts) => prepared.remove(opts),
          },
        }
      : {}),
    ...(runtime
      ? {
          deploymentRuntime: {
            ensureRuntime: (opts) =>
              guard(opts.sandboxId, () =>
                runtime.ensureRuntime({
                  ...opts,
                  maxConcurrency: limits?.maxConcurrency ?? opts.maxConcurrency,
                }),
              ),
            invoke: async (opts) => {
              await requireActive();
              return runtime.invoke(opts);
            },
            cancel: (opts) => runtime.cancel(opts),
            getHealth: async (opts) => {
              await requireActive();
              return runtime.getHealth(opts);
            },
          },
        }
      : {}),
  };
}

/**
 * The Allocation's row while it is active, its machine's lease (for a
 * local node) still held, and, given `sandboxId`, its sandbox that one.
 */
/**
 * Fail unless the Allocation is active with its capacity held, and, with
 * `workerLeaseToken`, its local machine still holds its lease; with
 * `sandboxId`, unless that is the Allocation's sandbox.
 */
export async function requireActiveAllocation(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
  workerLeaseToken?: string | (() => string | undefined);
  sandboxId?: string;
}) {
  const { db, allocation } = args;
  if (allocation.workerNodeId && args.workerLeaseToken) {
    const leaseToken =
      typeof args.workerLeaseToken === "function"
        ? args.workerLeaseToken()
        : args.workerLeaseToken;
    if (!leaseToken)
      throw new Error("This machine no longer owns its execution lease");
    const live = await db
      .selectFrom("worker_nodes")
      .select("id")
      .where("id", "=", allocation.workerNodeId)
      .where("lease_token", "=", leaseToken)
      .where("enabled", "=", true)
      .where("lease_expires_at", ">", sql<Date>`now()`)
      .executeTakeFirst();
    if (!live)
      throw new Error("This machine no longer owns its execution lease");
  }
  const row = await db
    .selectFrom("execution_allocations")
    .selectAll()
    .where("id", "=", allocation.id)
    .where("status", "=", "active")
    .where("capacity_released_at", "is", null)
    .executeTakeFirst();
  if (!row || (args.sandboxId && row.sandbox_provider_id !== args.sandboxId)) {
    throw new Error(
      "Workspace Allocation is no longer active or does not own this sandbox",
    );
  }
  return row;
}

/**
 * Destroy an Allocation's sandbox so that its next create makes a new one
 * in the same Allocation (ADR 0257): a setup that must run with its own
 * network again gets a sandbox in which nothing has run. Its volumes and
 * their holds stay. `provider` is the machine's own, whose destroy is real;
 * a sandbox already gone counts as destroyed.
 */
export async function replaceAllocationSandbox(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
  provider: SandboxProvider;
  sandboxId: string;
  /** As for {@link allocationSandboxProvider}. */
  workerLeaseToken?: string | (() => string | undefined);
}): Promise<void> {
  await requireActiveAllocation(args);
  await args.provider.destroySandbox(args.sandboxId);
  await args.db
    .updateTable("execution_allocations")
    .set({ sandbox_provider_id: null, sandbox_creation_started: false })
    .where("id", "=", args.allocation.id)
    .where("status", "=", "active")
    .where("sandbox_provider_id", "=", args.sandboxId)
    .execute();
}

/** A host's claim on an Allocation's maintenance (ADR 0192). */
export interface AllocationMaintenanceClaim {
  allocationId: string;
  token: string;
}

const MAINTENANCE_MINUTES = 5;

/**
 * Claim an Allocation for saving or destroying its workspace (ADR 0192), so
 * two hosts never do it at once. For an idle chat's active workspace, pass
 * its session: the claim locks the session row and is refused while the chat
 * has a queued, held, or running turn, and turns wait while it is held. The
 * claim lapses on its own if the host stops midway; {@link
 * withAllocationMaintenance} renews it while the work runs.
 */
export async function claimAllocationMaintenance(args: {
  db: Kysely<DB>;
  allocationId: string;
  status: "active" | "released";
  sessionId?: string;
  /**
   * Turns that have not started do not refuse the claim: queued ones,
   * messages held for editing, and one whose holder went away before its
   * harness started. They wait for the workspace to be given back and
   * admitted again, reshaped (ADR 0332). Those at work still do.
   */
  waitingTurns?: boolean;
}): Promise<AllocationMaintenanceClaim | undefined> {
  const token = randomUUID();
  return args.db.transaction().execute(async (trx) => {
    if (args.sessionId) {
      const session = await trx
        .selectFrom("agent_sessions")
        .select(["status", "allocation_id"])
        .where("id", "=", args.sessionId)
        .forUpdate()
        .executeTakeFirst();
      if (
        session?.status !== "active" ||
        session.allocation_id !== args.allocationId
      )
        return undefined;
      // Any session working in the workspace keeps it (ADR 0322): its
      // shared subsessions carry its Allocation.
      const busy = await trx
        .selectFrom("agent_turns")
        .innerJoin(
          "agent_sessions",
          "agent_sessions.id",
          "agent_turns.session_id",
        )
        .select("agent_turns.id")
        .where("agent_sessions.allocation_id", "=", args.allocationId)
        .where((eb) =>
          args.waitingTurns
            ? holdsReshape()
            : eb("agent_turns.status", "in", [
                "queued",
                "held",
                ...ACTIVE_TURN_STATUSES,
              ]),
        )
        .executeTakeFirst();
      if (busy) return undefined;
    }
    const claimed = await trx
      .updateTable("execution_allocations")
      .set({
        maintenance_claim: token,
        maintenance_claimed_until: sql`now() + make_interval(mins => ${MAINTENANCE_MINUTES})`,
      })
      .where("id", "=", args.allocationId)
      .where("status", "=", args.status)
      .where("capacity_released_at", "is", null)
      .where((eb) =>
        eb.or([
          eb("maintenance_claimed_until", "is", null),
          eb("maintenance_claimed_until", "<", sql<Date>`now()`),
        ]),
      )
      .returning("id")
      .executeTakeFirst();
    return claimed ? { allocationId: args.allocationId, token } : undefined;
  });
}

/**
 * A turn that keeps a workspace from being reshaped (ADR 0332): one at
 * work, except one still preparing whose holder's lease lapsed (its
 * harness never started; it waits for the new workspace). A message held
 * for editing has not started and puts nothing in the workspace.
 */
export function holdsReshape(): RawBuilder<SqlBool> {
  const status = sql.ref("agent_turns.status");
  return sql<SqlBool>`(${status} in ('running', 'waiting', 'finalizing') or (${status} = 'preparing' and ${sql.ref("agent_turns.lease_expires_at")} > now()))`;
}

/**
 * A chat's turn that waits for its workspace to be reshaped (ADR 0332):
 * one queued and due, or one still preparing whose holder's lease lapsed.
 */
export function pendingForReshape(): RawBuilder<SqlBool> {
  const status = sql.ref("agent_turns.status");
  const lease = sql.ref("agent_turns.lease_expires_at");
  return sql<SqlBool>`((${status} = 'queued' and ${sql.ref("agent_turns.available_at")} <= now()) or (${status} = 'preparing' and (${lease} is null or ${lease} <= now())))`;
}

/** Extend a claim this host still holds; false once it lapsed or moved. */
export async function renewAllocationMaintenance(args: {
  db: Kysely<DB>;
  claim: AllocationMaintenanceClaim;
}): Promise<boolean> {
  const renewed = await args.db
    .updateTable("execution_allocations")
    .set({
      maintenance_claimed_until: sql`now() + make_interval(mins => ${MAINTENANCE_MINUTES})`,
    })
    .where("id", "=", args.claim.allocationId)
    .where("maintenance_claim", "=", args.claim.token)
    .returning("id")
    .executeTakeFirst();
  return Boolean(renewed);
}

/** Give a claim back; a claim another host has since taken is left alone. */
export async function releaseAllocationMaintenance(args: {
  db: Kysely<DB>;
  claim: AllocationMaintenanceClaim;
}): Promise<void> {
  await args.db
    .updateTable("execution_allocations")
    .set({ maintenance_claim: null, maintenance_claimed_until: null })
    .where("id", "=", args.claim.allocationId)
    .where("maintenance_claim", "=", args.claim.token)
    .execute();
}

/** This host's maintenance claim lapsed or moved: its work must stop. */
export class AllocationMaintenanceLostError extends Error {
  constructor() {
    super("The workspace's maintenance claim lapsed; another host may use it");
    this.name = "AllocationMaintenanceLostError";
  }
}

/**
 * Run `work` under a claim, renewing it every 30 seconds. `work` calls
 * `held` before each step that touches the workspace: it renews the claim
 * and throws {@link AllocationMaintenanceLostError} once the claim is gone,
 * so a stalled host never saves or destroys a workspace a turn may already
 * use. The claim is given back afterwards unless it was lost.
 */
export async function withAllocationMaintenance<T>(args: {
  db: Kysely<DB>;
  claim: AllocationMaintenanceClaim;
  work: (held: () => Promise<void>) => Promise<T>;
}): Promise<T> {
  let lost = false;
  const held = async () => {
    if (!lost && !(await renewAllocationMaintenance(args))) lost = true;
    if (lost) throw new AllocationMaintenanceLostError();
  };
  const timer = setInterval(() => {
    void renewAllocationMaintenance(args)
      .then((renewed) => {
        if (!renewed) lost = true;
      })
      .catch(() => {});
  }, 30_000);
  timer.unref();
  try {
    return await args.work(held);
  } finally {
    clearInterval(timer);
    if (!lost) await releaseAllocationMaintenance(args).catch(() => {});
  }
}

/**
 * Destroy the workspaces of a node's released Allocations. Successful
 * destruction is the capacity release fence. A local node is cleaned only by
 * the process holding its lease; a remote node by any host while its
 * executor's lease is live (ADR 0192), each Allocation under a claim.
 */
export async function cleanupWorkerAllocations(args: {
  db: Kysely<DB>;
  workerNode: { id: string; token: string } | { id: string; remote: true };
  provider: SandboxProvider;
  /**
   * Called once when this pass gave any workspace's room back. A host
   * hints its queue here (`core.wakeups.notify("capacity")`), so a run
   * that found no room is tried now and not at its next backoff.
   */
  roomFreed?: () => void;
}): Promise<number> {
  return withSpan(
    {
      tracer: getTracer("@catamorphic/core"),
      name: "worker.cleanup_allocations",
      attributes: { "catamorphic.worker.id": args.workerNode.id },
    },
    async () => {
      const node = args.workerNode;
      if (!(await mayCleanNode({ db: args.db, node }))) return 0;
      const rows = await retirableAllocations({
        db: args.db,
        workerNodeId: node.id,
      })
        .limit(100)
        .execute();
      let cleaned = 0;
      const failures: unknown[] = [];
      for (const row of rows) {
        try {
          if (
            await retireAllocation({
              db: args.db,
              allocation: row,
              provider: args.provider,
            })
          )
            cleaned++;
        } catch (error) {
          failures.push(error);
        }
      }
      // Room is back whatever else this pass still does or fails at.
      if (cleaned > 0) args.roomFreed?.();
      // Workspaces retired while the machine was away (ADR 0348): one that
      // came back with its disk still holds their sandboxes.
      const retired = await args.db
        .selectFrom("execution_allocations")
        .select(["id", "sandbox_provider_id"])
        .where("worker_node_id", "=", node.id)
        .where("status", "=", "released")
        .where("release_reason", "=", "node_lost")
        .where("capacity_released_at", "is not", null)
        .where("sandbox_provider_id", "is not", null)
        .limit(100)
        .execute();
      for (const row of retired) {
        try {
          if (
            row.sandbox_provider_id &&
            (await removeRetiredSandbox({
              db: args.db,
              allocationId: row.id,
              sandboxId: row.sandbox_provider_id,
              provider: args.provider,
            }))
          )
            cleaned++;
        } catch (error) {
          failures.push(error);
        }
      }
      // Holds end with their sandboxes (migration 051's trigger); any whose
      // Allocation is gone some other way are let go here.
      await sweepVolumeHolds({ db: args.db, node: node.id }).catch(
        (error: unknown) => failures.push(error),
      );
      if (failures.length > 0)
        throw new AggregateError(
          failures,
          `Workspace cleanup failed for ${failures.length} allocation(s): ${String(failures[0])}`,
        );

      return cleaned;
    },
  );
}

/**
 * Whether this caller may destroy workspaces on a node: the process holding
 * a local node's lease, or any host while a remote node's executor lease is
 * live (ADR 0192).
 */
async function mayCleanNode(args: {
  db: Kysely<DB>;
  node: { id: string; token: string } | { id: string; remote: true };
}): Promise<boolean> {
  const { node } = args;
  const live = await args.db
    .selectFrom("worker_nodes")
    .select("id")
    .where("id", "=", node.id)
    .where("lease_expires_at", ">", sql<Date>`now()`)
    .$if("token" in node, (query) =>
      query.where("lease_token", "=", "token" in node ? node.token : ""),
    )
    .$if(!("token" in node), (query) =>
      query.where("enabled", "=", true).where("remote", "is not", null),
    )
    .executeTakeFirst();
  return live !== undefined;
}

/**
 * Give back the room of one released Allocation now, as its machine's
 * cleanup would at its next pass: destroy its workspace and release its
 * capacity. For the process that holds the machine's lease and has just
 * settled the work in it, so what is next in line finds the room at once.
 * False when the workspace still runs something, another host is cleaning
 * it, or this process does not hold the lease.
 */
export async function retireReleasedAllocation(args: {
  db: Kysely<DB>;
  allocationId: string;
  workerNode: { id: string; token: string };
  provider: SandboxProvider;
}): Promise<boolean> {
  if (!(await mayCleanNode({ db: args.db, node: args.workerNode })))
    return false;
  const row = await retirableAllocations({
    db: args.db,
    workerNodeId: args.workerNode.id,
  })
    .where("id", "=", args.allocationId)
    .executeTakeFirst();
  if (!row) return false;
  return retireAllocation({
    db: args.db,
    allocation: row,
    provider: args.provider,
  });
}

/**
 * A node's released Allocations whose workspace may be destroyed now:
 * capacity not yet released, and no turn with a live lease or running job
 * still in them. A job that needs no placement is not in the workspace: a
 * parked run's capacity comes back while its host call is followed.
 */
function retirableAllocations(args: { db: Kysely<DB>; workerNodeId: string }) {
  return args.db
    .selectFrom("execution_allocations")
    .select(["id", "sandbox_creation_started", "sandbox_provider_id"])
    .where("worker_node_id", "=", args.workerNodeId)
    .where("status", "=", "released")
    .where("capacity_released_at", "is", null)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("agent_sessions as session")
            .innerJoin("agent_turns as turn", "turn.session_id", "session.id")
            .select("turn.id")
            .whereRef("session.allocation_id", "=", "execution_allocations.id")
            .where("turn.status", "in", [...ACTIVE_TURN_STATUSES])
            .where("turn.lease_expires_at", ">", sql<Date>`now()`),
        ),
      ),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("workflow_runs as run")
            .innerJoin("execution_jobs as job", "job.workflow_run_id", "run.id")
            .select("job.id")
            .whereRef("run.allocation_id", "=", "execution_allocations.id")
            .where("job.status", "=", "running")
            .where("job.kind", "not in", [...PLACEMENT_FREE_JOB_KINDS])
            .where("job.lease_expires_at", ">", sql<Date>`now()`),
        ),
      ),
    );
}

/**
 * Destroy one released Allocation's workspace under a claim and release its
 * capacity; its volume holds end with it (migration 051's trigger). False
 * when another host holds the claim, or its sandbox's creation started and
 * was never recorded.
 */
async function retireAllocation(args: {
  db: Kysely<DB>;
  allocation: {
    id: string;
    sandbox_creation_started: boolean;
    sandbox_provider_id: string | null;
  };
  provider: SandboxProvider;
}): Promise<boolean> {
  const { allocation } = args;
  if (allocation.sandbox_creation_started && !allocation.sandbox_provider_id)
    return false;
  const claim = await claimAllocationMaintenance({
    db: args.db,
    allocationId: allocation.id,
    status: "released",
  });
  if (!claim) return false;
  await withAllocationMaintenance({
    db: args.db,
    claim,
    work: async (held) => {
      // Destroying is idempotent: a sandbox already gone counts.
      await held();
      if (allocation.sandbox_provider_id)
        await args.provider.destroySandbox(allocation.sandbox_provider_id);
      await args.db
        .deleteFrom("deployment_runtimes")
        .where("binding_id", "=", allocation.id)
        .execute();
      await args.db
        .updateTable("execution_allocations")
        .set({ capacity_released_at: sql`now()` })
        .where("id", "=", allocation.id)
        .where("status", "=", "released")
        .where("maintenance_claim", "=", claim.token)
        .execute();
    },
  });
  return true;
}

/**
 * Remove the sandbox of an Allocation retired with its machine (ADR 0348),
 * from a machine that is back with its disk. Its capacity was freed when it
 * was retired; this only clears what the machine still holds. Claimed like
 * any workspace maintenance, so two hosts never do it at once, and the
 * Allocation forgets the sandbox once it is gone: a machine that never had
 * it (a replacement under the same name) answers a destroy as done.
 */
async function removeRetiredSandbox(args: {
  db: Kysely<DB>;
  allocationId: string;
  sandboxId: string;
  provider: SandboxProvider;
}): Promise<boolean> {
  const token = randomUUID();
  const claimed = await args.db
    .updateTable("execution_allocations")
    .set({
      maintenance_claim: token,
      maintenance_claimed_until: sql`now() + make_interval(mins => ${MAINTENANCE_MINUTES})`,
    })
    .where("id", "=", args.allocationId)
    .where("status", "=", "released")
    .where("sandbox_provider_id", "=", args.sandboxId)
    .where((eb) =>
      eb.or([
        eb("maintenance_claimed_until", "is", null),
        eb("maintenance_claimed_until", "<", sql<Date>`now()`),
      ]),
    )
    .returning("id")
    .executeTakeFirst();
  if (!claimed) return false;
  // Destroying is idempotent: a sandbox already gone counts. A failure
  // leaves the claim to lapse, and a later pass tries again.
  await args.provider.destroySandbox(args.sandboxId);
  await args.db
    .updateTable("execution_allocations")
    .set({
      sandbox_provider_id: null,
      maintenance_claim: null,
      maintenance_claimed_until: null,
    })
    .where("id", "=", args.allocationId)
    .where("maintenance_claim", "=", token)
    .execute();
  return true;
}

/**
 * Destroy now, as their cleanup would in the background, the workspaces of
 * released Allocations on this one's node that still hold any of its
 * exclusive volumes and run nothing, so its sandbox takes those volumes
 * over rather than living with empty ones (ADR 0208). Two sandboxes never
 * mount one at once: a holder that could not be destroyed keeps it.
 */
async function retireVolumeHolders(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
  provider: SandboxProvider;
}): Promise<void> {
  const { allocation } = args;
  const keys = (allocation.policy.sandbox?.volumes ?? [])
    .filter((volume) => volume.exclusive)
    .map((volume) => volume.key);
  if (!allocation.workerNodeId || keys.length === 0) return;
  const holders = await retirableAllocations({
    db: args.db,
    workerNodeId: allocation.workerNodeId,
  })
    .where("id", "in", (eb) =>
      eb
        .selectFrom("volume_holds")
        .select("volume_holds.allocation_id")
        .where("volume_holds.node", "=", volumeHoldNode(allocation))
        .where("volume_holds.volume_key", "in", keys),
    )
    .execute();
  for (const holder of holders)
    await retireAllocation({
      db: args.db,
      allocation: holder,
      provider: args.provider,
    }).catch((error: unknown) =>
      console.warn(
        `[catamorphic] Released workspace ${holder.id} keeps its volumes`,
        error,
      ),
    );
}
