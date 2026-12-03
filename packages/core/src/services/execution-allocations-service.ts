import type { DB } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import type {
  EnvironmentBinding,
  EnvironmentLimits,
  EnvironmentRequirements,
  SandboxEgress,
  SandboxImage,
  SandboxResources,
  WorkloadKind,
} from "@catamorphic/sandbox";
import {
  SEPARATE_COMMANDS_DEFAULT_RESOURCES,
  VOLUME_KEY_PATTERN,
  VOLUME_NAME_PATTERN,
} from "@catamorphic/sandbox";
import { type Kysely, type Selectable, sql, type Transaction } from "kysely";
import { z } from "zod";
import type { Identity } from "../identity.js";
import {
  CONNECTION_ALIAS_PATTERN,
  type ResolvedConnectionBinding,
} from "./connection-types.js";
import { PLACEMENT_WAIT_FRESH_SECONDS } from "./placement-waits.js";
import { requireTenantProject } from "./projects-service.js";
import { toJson } from "./run-coordinator.js";
import {
  capacityFits,
  diskFits,
  diskFreshSql,
  EnvironmentCapacityError,
  floorFor,
  machineDiskOf,
  WorkerCapacitySchema,
  WorkerResourceDefaultsSchema,
  workerUsage,
} from "./worker-capacity.js";

const tracer = getTracer("@catamorphic/core");

const EgressSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("open") }),
  z.object({
    mode: z.literal("allowlist"),
    allow: z.array(z.string()),
  }),
]);

const AllocationPolicySchema = z.object({
  binding: z.object({
    id: z.string(),
    label: z.string(),
    description: z.string().optional(),
    trust: z.enum(["local", "managed"]),
    isolation: z.enum(["none", "process", "sandbox"]),
    workloads: z.array(z.enum(["agent", "workflow"])),
    agentTopologies: z.array(
      z.enum(["controller", "contained", "native", "external"]),
    ),
    capabilities: z.array(z.string()),
    resourceLimits: z
      .array(z.enum(["cpuMillis", "memoryMb", "storageMb", "gpu"]))
      .optional(),
    resources: z.record(z.string(), z.union([z.number(), z.boolean()])),
    labels: z.record(z.string(), z.string()).optional(),
    admissionRevision: z.string().uuid().optional(),
  }),
  requirements: z.object({
    workload: z.enum(["agent", "workflow"]),
    topology: z
      .enum(["controller", "contained", "native", "external"])
      .optional(),
    trust: z.enum(["local", "managed"]).optional(),
    isolation: z.enum(["none", "process", "sandbox"]).optional(),
    capabilities: z.array(z.string()).optional(),
    resources: z
      .record(z.string(), z.union([z.number(), z.boolean()]))
      .optional(),
    limits: z
      .object({
        cpuMillis: z.number().int().positive().optional(),
        memoryMb: z.number().int().positive().optional(),
      })
      .optional(),
  }),
  connections: z
    .array(
      z.object({
        connectionId: z.string().uuid(),
        // Names files, Git config sections and helper arguments in sandboxes.
        alias: z.string().regex(CONNECTION_ALIAS_PATTERN),
        providerKind: z.string(),
        principalKind: z.enum(["member", "project_service", "tenant_service"]),
        capabilities: z.array(z.string()),
        git: z
          .object({
            repositories: z.array(z.string()).optional(),
            push: z.array(z.string()).optional(),
          })
          .optional(),
        model: z
          .object({
            allow: z.array(z.string()).optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  workflowEnablementId: z.string().uuid().optional(),
  chatKey: z.string().min(1).max(255).optional(),
  sandbox: z
    .object({
      image: z
        .discriminatedUnion("kind", [
          z.object({ kind: z.literal("oci"), reference: z.string() }),
          z.object({
            kind: z.literal("dockerfile"),
            path: z.string(),
            content: z.string(),
            digest: z.string(),
          }),
        ])
        .optional(),
      containers: z.boolean().optional(),
      egress: EgressSchema.optional(),
      setupEgress: EgressSchema.optional(),
      separateCommands: z
        .object({
          connections: z.array(z.string()).readonly(),
          agentResources: z
            .object({
              cpuMillis: z.number().int().positive(),
              memoryMb: z.number().int().positive(),
            })
            .optional(),
        })
        .optional(),
      volumes: z
        .array(
          z.object({
            name: z.string().regex(VOLUME_NAME_PATTERN),
            key: z.string().regex(VOLUME_KEY_PATTERN),
            path: z.string(),
            exclusive: z.boolean().optional(),
            sizeMb: z.number().int().positive().optional(),
          }),
        )
        .optional(),
      caches: z
        .array(
          z.object({
            name: z.string().regex(VOLUME_NAME_PATTERN),
            path: z.string(),
          }),
        )
        .optional(),
    })
    .optional(),
  approvals: z.object({ waitMinutes: z.number() }).optional(),
});

/** What an Allocation's sandbox is given (ADR 0176), fixed at admission. */
export interface EnvironmentSandbox {
  image?: SandboxImage;
  containers?: boolean;
  egress?: SandboxEgress;
  /**
   * What the sandbox reaches while its Environment's setup runs (ADR
   * 0257): the setup's hosts alone. Present only for a restricted
   * Environment whose setup names a network.
   */
  setupEgress?: SandboxEgress;
  /**
   * The agent's commands run apart from the agent (ADR 0332), reaching
   * through the gateway only these bindings.
   */
  separateCommands?: {
    connections: readonly string[];
    /**
     * The agent container's limits, reserved on top of the command
     * container's (`requirements.resources`). Absent when the work's harness
     * runs outside the sandbox: then there is no agent container, and the
     * command container is the sandbox.
     */
    agentResources?: { cpuMillis: number; memoryMb: number };
  };
  /** The Environment's volumes, keyed for the work's owner (ADR 0208). */
  volumes?: readonly EnvironmentSandboxVolume[];
  /**
   * The Environment's caches (ADR 0334), each mounted read only at the
   * generation its machine holds when the sandbox is made.
   */
  caches?: readonly EnvironmentSandboxCache[];
}

/** One cache an Allocation's sandboxes mount (ADR 0334). */
export interface EnvironmentSandboxCache {
  name: string;
  path: string;
}

/**
 * One volume an Allocation's sandbox mounts (ADR 0208): the Environment's
 * name for it, and the machine-unique key of the owner's copy.
 */
export interface EnvironmentSandboxVolume {
  name: string;
  key: string;
  path: string;
  exclusive?: boolean;
  sizeMb?: number;
}

export interface EnvironmentAllocationPolicy {
  binding: EnvironmentBinding;
  requirements: EnvironmentRequirements;
  connections?: readonly ResolvedConnectionBinding[];
  workflowEnablementId?: string;
  sandbox?: EnvironmentSandbox;
  /** How long unattended escalations wait for a person (ADR 0176). */
  approvals?: { waitMinutes: number };
  /**
   * The chat key the work was admitted with (ADR 0349): what a spare
   * machine is handed to when this Allocation is placed on it (ADR 0360).
   */
  chatKey?: string;
}

/**
 * Host code run as an Allocation is placed on a machine (ADR 0360), inside
 * the transaction that reserves its capacity and under the machine's row
 * lock: what lets a host hand a spare machine to the first chat key placed
 * on it, so no second key is placed there. Throwing
 * {@link EnvironmentCapacityError} refuses the placement; the work is placed
 * again.
 */
export type AllocationPlacedHook = (args: {
  transaction: Transaction<DB>;
  tenantId: string;
  projectId: string;
  workerNodeId: string;
  workloadKind: WorkloadKind;
  rootWorkloadId: string;
  policy: EnvironmentAllocationPolicy;
}) => Promise<void>;

export interface ExecutionAllocation {
  id: string;
  projectId: string;
  environmentName: string;
  bindingId: string;
  workloadKind: WorkloadKind;
  rootWorkloadId: string;
  workerNodeId: string | null;
  policy: EnvironmentAllocationPolicy;
  /**
   * `stopped`: its machine stopped while it was quiet (ADR 0361). Its
   * sandbox is stopped and kept, saved first, and its reservation stays;
   * its chat's next work makes it `active` once the machine serves.
   */
  status: ExecutionAllocationStatus;
  /** Why it was released; see {@link AllocationReleaseReason}. */
  releaseReason: AllocationReleaseReason | null;
  createdAt: string;
  releasedAt: string | null;
}

/**
 * Why an Allocation ended. `idle`: a chat or durable workflow gave its
 * workspace back while waiting (ADRs 0173, 0289). `node_lost`: its machine stopped for good and the
 * workload moved on (ADR 0190). `connection_ended`: a member's machine
 * connected again, and its earlier connection's workspace is gone (ADR
 * 0192). `retired`: the workload ended. A chat is admitted again on its
 * next turn after any release. A parked workflow gets a fresh Allocation
 * when its next compute is runnable; work moved off a lost machine uses
 * the same admission and runtime lifecycle.
 */
export type AllocationReleaseReason =
  | "idle"
  | "node_lost"
  | "connection_ended"
  | "retired"
  /** A rollback gave the workspace back, to be rebuilt at an earlier commit (ADR 0197). */
  | "rollback"
  /**
   * The chat's agent now needs another shape of sandbox (ADR 0332): its
   * harness runs in the sandbox, which was made with no container for it.
   */
  | "replaced";

export type ExecutionAllocationStatus = "active" | "stopped" | "released";

export class ExecutionAllocationConflictError extends Error {
  constructor(readonly rootWorkloadId: string) {
    super(`Workload '${rootWorkloadId}' already has an active Allocation`);
    this.name = "ExecutionAllocationConflictError";
  }
}

/**
 * What an Allocation reserves on its machine (ADR 0100): its sandbox's
 * limits, and where its commands run apart (ADR 0332) the agent
 * container's on top, so admission counts both containers; and its
 * Environment's `storageMb` (ADR 0336), which both share.
 */
export function reservedOf(policy: EnvironmentAllocationPolicy): {
  cpuMillis?: number;
  memoryMb?: number;
  storageMb?: number;
} {
  const own = policy.requirements.resources;
  const agent = policy.sandbox?.separateCommands?.agentResources;
  const sum = (left?: number, right?: number) =>
    left === undefined && right === undefined
      ? undefined
      : (left ?? 0) + (right ?? 0);
  const cpuMillis = sum(own?.cpuMillis, agent?.cpuMillis);
  const memoryMb = sum(own?.memoryMb, agent?.memoryMb);
  const storageMb = own?.storageMb;
  return {
    ...(cpuMillis !== undefined ? { cpuMillis } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(storageMb !== undefined ? { storageMb } : {}),
  };
}

/**
 * What an Allocation's sandboxes are given (ADR 0362): its ceiling where
 * placement set one, else what it reserves. Storage and GPU are as
 * reserved.
 */
export function sandboxResourcesOf(
  policy: EnvironmentAllocationPolicy,
): SandboxResources {
  const { resources, limits } = policy.requirements;
  return {
    cpuMillis: limits?.cpuMillis ?? resources?.cpuMillis,
    memoryMb: limits?.memoryMb ?? resources?.memoryMb,
    storageMb: resources?.storageMb,
    gpu: resources?.gpu,
  };
}

/**
 * The ceiling an Allocation gets on its machine (ADR 0362): the limits
 * admission asked for, each only where the machine enforces it, never
 * above the machine's budget and never below what the work reserves. A
 * microsandbox machine's budget is taken in whole cores. Undefined: the
 * sandbox's ceiling is its reservation.
 */
export function placedLimits(args: {
  policy: EnvironmentAllocationPolicy;
  capacity?: { cpuMillis?: number; memoryMb?: number };
}): EnvironmentLimits | undefined {
  const { binding, requirements } = args.policy;
  const placed: EnvironmentLimits = {};
  for (const key of ["cpuMillis", "memoryMb"] as const) {
    const asked = requirements.limits?.[key];
    if (asked === undefined || !binding.resourceLimits?.includes(key)) continue;
    const budget = args.capacity?.[key];
    const bounded = budget !== undefined ? Math.min(asked, budget) : asked;
    const ceiling =
      key === "cpuMillis" &&
      bounded === budget &&
      binding.backend?.kind === "microsandbox"
        ? Math.floor(bounded / 1000) * 1000
        : bounded;
    const reserved = requirements.resources?.[key];
    placed[key] = Math.max(ceiling, reserved ?? 0);
  }
  return Object.keys(placed).length > 0 ? placed : undefined;
}

export class ExecutionAllocationsService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly options: { placed?: AllocationPlacedHook } = {},
  ) {}

  /**
   * Whether work of this policy would be admitted on a machine now, as
   * {@link create} admits it, with `replacing`'s reservation given back
   * first: a workspace made again in a new shape (ADR 0332) takes the
   * place of the one it replaces. The refusal, if it would not.
   */
  async fits(args: {
    identity: Identity;
    workerNodeId: string;
    workloadKind: WorkloadKind;
    policy: EnvironmentAllocationPolicy;
    replacing?: string;
  }): Promise<true | EnvironmentCapacityError> {
    try {
      await this.admitOnNode({ ...args, db: this.db, lock: false });
      return true;
    } catch (error) {
      if (error instanceof EnvironmentCapacityError) return error;
      throw error;
    }
  }

  /**
   * Admission on one machine (ADRs 0100, 0336): its Environment's defaults
   * filled in, and refused with {@link EnvironmentCapacityError} where the
   * machine has no room. The policy as it will be reserved.
   */
  private async admitOnNode(args: {
    db: Kysely<DB> | Transaction<DB>;
    identity: Identity;
    workerNodeId: string;
    workloadKind: WorkloadKind;
    policy: EnvironmentAllocationPolicy;
    lock: boolean;
    replacing?: string;
  }): Promise<EnvironmentAllocationPolicy> {
    // The node's row lock orders this with a machine being drained before
    // it is removed (ADR 0258): one that is disabled takes nothing new.
    const query = args.db
      .selectFrom("worker_nodes")
      .selectAll()
      .select(diskFreshSql.as("disk_fresh"))
      .where("id", "=", args.workerNodeId)
      .where("tenant_id", "=", args.identity.tenantId)
      .where("enabled", "=", true)
      .where("lease_expires_at", ">", sql<Date>`now()`);
    const node = await (args.lock
      ? query.forUpdate()
      : query
    ).executeTakeFirst();
    if (
      !node ||
      (args.policy.binding.admissionRevision !== undefined &&
        args.policy.binding.admissionRevision !== node.admission_revision)
    )
      throw new EnvironmentCapacityError(args.workerNodeId);
    const machine =
      args.policy.binding.trust === "managed"
        ? WorkerResourceDefaultsSchema.parse(node.default_resources)
        : {};
    // A pair's command side with no limits named anywhere gets the
    // backend's default explicitly, so it is reserved too (ADR 0332).
    const defaults =
      args.policy.binding.trust === "managed" &&
      args.policy.sandbox?.separateCommands
        ? {
            cpuMillis:
              machine.cpuMillis ??
              SEPARATE_COMMANDS_DEFAULT_RESOURCES.cpuMillis,
            memoryMb:
              machine.memoryMb ?? SEPARATE_COMMANDS_DEFAULT_RESOURCES.memoryMb,
          }
        : machine;
    const reserving: EnvironmentAllocationPolicy = {
      ...args.policy,
      requirements: {
        ...args.policy.requirements,
        resources: {
          ...args.policy.requirements.resources,
          cpuMillis:
            args.policy.requirements.resources?.cpuMillis ?? defaults.cpuMillis,
          memoryMb:
            args.policy.requirements.resources?.memoryMb ?? defaults.memoryMb,
        },
      },
    };
    // The ceiling is fixed here, where the machine's budget is known.
    const { limits: _asked, ...requirements } = reserving.requirements;
    const limits = placedLimits({
      policy: reserving,
      ...(node.capacity
        ? { capacity: WorkerCapacitySchema.parse(node.capacity) }
        : {}),
    });
    const policy: EnvironmentAllocationPolicy = {
      ...reserving,
      requirements: { ...requirements, ...(limits ? { limits } : {}) },
    };
    const disk = node.disk_fresh ? machineDiskOf(node.disk) : undefined;
    if (node.capacity || disk) {
      const usage = await workerUsage({
        db: args.db,
        nodeId: node.id,
        ...(args.replacing ? { excluding: args.replacing } : {}),
      });
      const resources =
        args.policy.binding.trust === "managed" ? reservedOf(policy) : {};
      // A machine short of disk takes no new workspace; the work waits
      // (ADR 0336). A workflow run starts down to the lower critical
      // floor, so the workflows that free or replace a machine still run,
      // and every reservation needs its room.
      const workload = { workload: args.workloadKind };
      if (
        !diskFits({
          usage,
          resources,
          ...workload,
          ...(disk ? { disk } : {}),
        })
      )
        throw new EnvironmentCapacityError(
          node.id,
          disk
            ? {
                disk,
                floorBytes: floorFor({ disk, ...workload }),
                ...(resources.storageMb
                  ? { storageMb: resources.storageMb }
                  : {}),
              }
            : undefined,
        );
      if (
        node.capacity &&
        !capacityFits({
          capacity: WorkerCapacitySchema.parse(node.capacity),
          usage,
          resources,
        })
      )
        throw new EnvironmentCapacityError(node.id);
    }
    return policy;
  }

  async create(args: {
    identity: Identity;
    projectId: string;
    environmentName: string;
    workloadKind: WorkloadKind;
    rootWorkloadId: string;
    workerNodeId?: string;
    policy: EnvironmentAllocationPolicy;
    transaction?: Transaction<DB>;
  }): Promise<ExecutionAllocation> {
    if (!args.transaction)
      return this.db
        .transaction()
        .execute((transaction) => this.create({ ...args, transaction }));
    const executor = args.transaction;
    const policy = args.workerNodeId
      ? await this.admitOnNode({
          db: executor,
          identity: args.identity,
          workerNodeId: args.workerNodeId,
          workloadKind: args.workloadKind,
          policy: args.policy,
          lock: true,
        })
      : args.policy;
    const reserved =
      args.policy.binding.trust === "managed" ? reservedOf(policy) : {};
    await requireTenantProject(
      executor,
      args.identity.tenantId,
      args.projectId,
    );
    try {
      const row = await executor
        .insertInto("execution_allocations")
        .values({
          tenant_id: args.identity.tenantId,
          project_id: args.projectId,
          environment_name: args.environmentName,
          binding_id: args.policy.binding.id,
          workload_kind: args.workloadKind,
          root_workload_id: args.rootWorkloadId,
          worker_node_id: args.workerNodeId ?? null,
          policy_snapshot: toJson(policy),
          reserved_cpu_millis: reserved.cpuMillis ?? 0,
          reserved_memory_mb: reserved.memoryMb ?? 0,
          reserved_storage_mb: reserved.storageMb ?? 0,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      // The machine's row is locked: a host hands a spare over here.
      if (args.workerNodeId && this.options.placed)
        await this.options.placed({
          transaction: executor,
          tenantId: args.identity.tenantId,
          projectId: args.projectId,
          workerNodeId: args.workerNodeId,
          workloadKind: args.workloadKind,
          rootWorkloadId: args.rootWorkloadId,
          policy,
        });
      // Placed: the workload no longer waits for a machine (ADR 0258).
      // Since when it waited stays with its Allocation, for the attempt
      // that runs first (ADR 0354); a wait nobody tried for a while was no
      // wait any more.
      const waited = await executor
        .deleteFrom("placement_waits")
        .where("root_workload_id", "=", args.rootWorkloadId)
        .returning(
          sql<Date | null>`CASE WHEN last_tried_at > now() - make_interval(secs => ${PLACEMENT_WAIT_FRESH_SECONDS}) THEN waiting_since END`.as(
            "since",
          ),
        )
        .executeTakeFirst();
      if (waited?.since)
        await executor
          .updateTable("execution_allocations")
          .set({ waited_since: waited.since })
          .where("id", "=", row.id)
          .execute();
      return mapAllocation(row);
    } catch (cause) {
      if (
        cause instanceof Error &&
        cause.message.includes("uq_execution_allocations_active_workload")
      ) {
        throw new ExecutionAllocationConflictError(args.rootWorkloadId);
      }
      throw cause;
    }
  }

  async get(args: {
    identity: Identity;
    allocationId: string;
  }): Promise<ExecutionAllocation | undefined> {
    const row = await this.db
      .selectFrom("execution_allocations")
      .where("tenant_id", "=", args.identity.tenantId)
      .where("id", "=", args.allocationId)
      .selectAll()
      .executeTakeFirst();
    return row ? mapAllocation(row) : undefined;
  }

  async release(args: {
    identity: Identity;
    allocationId: string;
    reason?: AllocationReleaseReason;
    transaction?: Transaction<DB>;
  }): Promise<ExecutionAllocation | undefined> {
    const row = await (args.transaction ?? this.db)
      .updateTable("execution_allocations")
      .set({
        status: "released",
        released_at: new Date(),
        release_reason: args.reason ?? "retired",
      })
      .where("tenant_id", "=", args.identity.tenantId)
      .where("id", "=", args.allocationId)
      // A stopped workspace is the chat's too (ADR 0361): its machine
      // destroys the sandbox once it serves again.
      .where("status", "in", ["active", "stopped"])
      .returningAll()
      .executeTakeFirst();
    return row ? mapAllocation(row) : undefined;
  }

  /**
   * Release every Allocation a workload still holds (ADR 0366): what an
   * attempt of a cache fill or a machine preparation left behind when its
   * replica stopped, or when it ended without giving it back. A workload
   * that has ended, or begins again, holds nothing. Answers what was
   * released with the sandbox each named, which its machine's cleanup
   * destroys. Safe to repeat.
   */
  async releaseRooted(args: {
    tenantId: string;
    rootWorkloadId: string;
    reason?: AllocationReleaseReason;
    transaction?: Transaction<DB>;
    /**
     * Release nothing while the root's row in this table holds a claim
     * (`claimed_until` set): its Allocations are then the run that holds
     * it, decided in the same statement as the release (ADR 0366).
     */
    unlessRootHeld?: "machine_preparations";
  }): Promise<Array<{ id: string; sandboxProviderId: string | null }>> {
    return withSpan(
      {
        tracer,
        name: "execution.allocation.release_rooted",
        attributes: {
          "catamorphic.tenant.id": args.tenantId,
          "catamorphic.workload.id": args.rootWorkloadId,
        },
      },
      async (span) => {
        const rows = await (args.transaction ?? this.db)
          .updateTable("execution_allocations")
          .set({
            status: "released",
            released_at: new Date(),
            release_reason: args.reason ?? "retired",
          })
          .where("tenant_id", "=", args.tenantId)
          .where("root_workload_id", "=", args.rootWorkloadId)
          .where("status", "in", ["active", "stopped"])
          .$if(args.unlessRootHeld === "machine_preparations", (query) =>
            query.where(({ not, exists, selectFrom }) =>
              not(
                exists(
                  selectFrom("machine_preparations")
                    .select("machine_preparations.id")
                    .where(
                      sql<string>`machine_preparations.id::text`,
                      "=",
                      args.rootWorkloadId,
                    )
                    .where(
                      "machine_preparations.claimed_until",
                      "is not",
                      null,
                    ),
                ),
              ),
            ),
          )
          .returning(["id", "sandbox_provider_id"])
          .execute();
        span.setAttribute("catamorphic.allocation.released", rows.length);
        return rows.map((row) => ({
          id: row.id,
          sandboxProviderId: row.sandbox_provider_id,
        }));
      },
    );
  }
}

function allocationStatus(value: string): ExecutionAllocationStatus {
  return value === "stopped" || value === "released" ? value : "active";
}

function releaseReason(value: string | null): AllocationReleaseReason | null {
  return value === "idle" ||
    value === "node_lost" ||
    value === "connection_ended" ||
    value === "retired" ||
    value === "replaced"
    ? value
    : null;
}

function mapAllocation(
  row: Selectable<DB["execution_allocations"]>,
): ExecutionAllocation {
  const policy = AllocationPolicySchema.parse(row.policy_snapshot);
  return {
    id: row.id,
    projectId: row.project_id,
    environmentName: row.environment_name,
    bindingId: row.binding_id,
    workloadKind: row.workload_kind as WorkloadKind,
    rootWorkloadId: row.root_workload_id,
    workerNodeId: row.worker_node_id,
    policy,
    status: allocationStatus(row.status),
    releaseReason: releaseReason(row.release_reason),
    createdAt: row.created_at.toISOString(),
    releasedAt: row.released_at?.toISOString() ?? null,
  };
}
