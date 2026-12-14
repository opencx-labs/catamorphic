import { createECDH, createHash } from "node:crypto";
import {
  capacityFits,
  cleanupWorkerAllocations,
  diskFits,
  floorFor,
  type TransfersService,
  WORKER_NODE_LEASE_MS,
  type WorkerCapacity,
  WorkerNodeLeaseHeldError,
  WorkerNodesService,
} from "@catamorphic/core";
import type { DB } from "@catamorphic/db";
import type {
  EnvironmentBinding,
  EnvironmentLimits,
  EnvironmentProvider,
  EnvironmentRuntimeBinding,
  MachineDisk,
  SandboxProvider,
} from "@catamorphic/sandbox";
import {
  accessTier,
  closestUnfit,
  describeDisk,
  diskBudgetMb,
  MACHINE_CAPABILITIES,
  notYet,
  placementOrder,
  poolMatches,
  servesOnlyThisOwner,
  takesWorkload,
  unfitReasons,
} from "@catamorphic/sandbox";
import { type Kysely, sql } from "kysely";
import type { MachinePrincipal } from "./machines/contract.js";
import {
  nodeAccess,
  type ScheduledPlacement,
  servesOneOwner,
} from "./workers/placement.js";
import { isWorkerNode, WORKER_WORKLOADS } from "./workers/worker-registry.js";

/** A lease renewal that takes longer than this is abandoned and retried. */
const RENEWAL_TIMEOUT_MS = 10_000;

/** Work server deployment policy. Core only sees leased nodes and runtime bindings. */
export async function registerWorkMachine(args: {
  db: Kysely<DB>;
  tenantId: string;
  authorityId: string;
  nodeId: string;
  /**
   * The node lives as long as this process (ADR 0190): a replica on
   * network Postgres. Stopping releases it for good, and any replica
   * recovers its work once it is gone.
   */
  disposable: boolean;
  label: string;
  sandboxProvider: SandboxProvider;
  /** How files reach workers this machine places work on (ADR 0375). */
  transfers?: TransfersService;
  capacity?: WorkerCapacity;
  defaults?: { cpuMillis?: number; memoryMb?: number };
  isolation?: "process" | "sandbox";
  /** Workloads this control-plane machine accepts (ADR 0164). */
  workloads?: ("agent" | "workflow")[];
  /** Operator labels for this control-plane machine (ADR 0167). */
  labels?: Readonly<Record<string, string>>;
  /** What this machine offers beside its sandbox provider (ADR 0184). */
  capabilities?: readonly string[];
  /** What runs its sandboxes and why (ADR 0204), for operators. */
  backend?: EnvironmentBinding["backend"];
  /**
   * Members' sign-ins on this machine (ADR 0199), read again every few
   * seconds: a sign-in made or removed here reaches placement without a
   * restart.
   */
  signIns?: () => readonly string[];
  /**
   * This machine may hold its members' own sign-ins (ADR 0213): a single
   * person's server whose operator accepted personal credentials on it.
   */
  ownSignIns?: boolean;
  /**
   * This machine's latest disk measurement (ADR 0336), sent with each
   * heartbeat; admission keeps its floor and reserves `storageMb` here.
   */
  disk?: () => MachineDisk | undefined;
  /**
   * Whom each worker's machine is for (ADRs 0167, 0349): users, projects'
   * own work, single chat keys, or anyone.
   */
  placement?: {
    workers(): Promise<Map<string, ScheduledPlacement>>;
  };
  /**
   * This machine gave a workspace's room back: hint the queue, so a run
   * that found no room is tried now.
   */
  roomFreed?: () => void;
  /**
   * The host makes machines for waiting work (a machines hook, ADR 0349):
   * shared machines that are online and cannot run some work do not prove
   * that none will, so such work waits for one that can (ADR 0369). Only
   * for work a made machine takes: a worker's kinds, not a workflow run.
   */
  machinesOnDemand?: boolean;
}) {
  const nodes = new WorkerNodesService(args.db);
  let signIns = args.signIns?.() ?? [];
  const firstDisk = args.disk?.();
  const describe = (): EnvironmentBinding => ({
    id: args.nodeId,
    label: args.label,
    description: `Run on ${args.label}`,
    trust: "managed",
    isolation: args.isolation ?? "process",
    workloads: args.workloads ?? ["agent", "workflow"],
    agentTopologies: ["controller"],
    // What this machine's sandboxes can be given (ADR 0176).
    capabilities: [
      "network.egress",
      ...(args.sandboxProvider.capabilities ?? []),
      ...(args.capabilities ?? []),
      ...(firstDisk
        ? [MACHINE_CAPABILITIES.disk]
        : args.disk
          ? [MACHINE_CAPABILITIES.diskPending]
          : []),
      ...signIns,
    ],
    resources: {
      cpuMillis: args.capacity?.cpuMillis,
      memoryMb: args.capacity?.memoryMb,
      // The most a workspace may reserve here (ADR 0336).
      ...(firstDisk ? { storageMb: diskBudgetMb(firstDisk) } : {}),
    },
    resourceLimits: args.sandboxProvider.resourceLimits,
    labels: { ...args.labels, node: args.nodeId, plane: "control" },
    ...(args.backend ? { backend: args.backend } : {}),
  });
  // A single server that died without releasing its lease restarts into
  // that lease: wait for it to lapse rather than refuse to boot. A
  // disposable node is new at every start, so nothing holds it.
  const deadline = Date.now() + WORKER_NODE_LEASE_MS + 5_000;
  const register = async (): Promise<{ id: string; token: string }> => {
    try {
      return await nodes.register({
        tenantId: args.tenantId,
        authorityId: args.authorityId,
        descriptor: describe(),
        capacity: args.capacity,
        defaults: args.defaults,
        disposable: args.disposable,
        // A single server holds its own lease while disabled, so its
        // operator API can enable it again.
        evenIfDisabled: !args.disposable,
      });
    } catch (error) {
      if (!(error instanceof WorkerNodeLeaseHeldError) || Date.now() > deadline)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return register();
    }
  };
  const lease = await register();
  const environmentProvider: EnvironmentProvider = {
    get: async ({
      tenantId,
      projectId,
      ownerUserId,
      chatKey,
      pool,
      strict,
      workerNodeId,
      allocationBindingId,
      requirements,
      prepare,
      environment,
    }) => {
      const candidates = await nodes.list({
        tenantId,
        authorityId: args.authorityId,
      });
      const workerPlacements =
        (await args.placement?.workers()) ??
        new Map<string, ScheduledPlacement>();
      const owner = ownerUserId ? { userId: ownerUserId } : undefined;
      // Labels are live: the server's own plus the operator's current ones.
      const described = candidates.map((node) => {
        const worker = isWorkerNode(node.id);
        const policy = worker ? workerPlacements.get(node.id) : undefined;
        return {
          node,
          policy,
          worker,
          // A worker's labels are only the operator's current ones, so a
          // removed label stops matching at once.
          labels: {
            ...(worker ? policy?.labels : node.descriptor.labels),
            node: node.id,
            plane: worker ? "worker" : "control",
          },
        };
      });
      // A machine that is not accepting (dropped by the plan, stopping,
      // being reset) takes no new work, and keeps serving an Allocation it
      // already holds (ADRs 0205, 0349): a lookup naming it as both the
      // Allocation's binding and its machine.
      const holdsAllocation = (nodeId: string) =>
        allocationBindingId === nodeId && workerNodeId === nodeId;
      // The project's own keyless work is a preparation only on the machine
      // it names (ADR 0372).
      const preparing = Boolean(prepare && workerNodeId);
      const tierOf = (policy: ScheduledPlacement | undefined) =>
        // A spare waits for its chat key (ADR 0360): until one takes it, it
        // takes only its project's chats that have a key, and preparations.
        policy?.spare && !chatKey && !preparing
          ? undefined
          : accessTier({
              access: policy ? nodeAccess(policy.for) : { everyone: true },
              owner,
              ...(projectId ? { projectId } : {}),
              ...(chatKey ? { chatKey } : {}),
              ...(preparing ? { prepare: true } : {}),
            });
      // Every machine Work knows that is for this work: of the
      // Environment's pool, taking its kind of work, and for its owner.
      // Each is judged against what the work needs. What a machine is does
      // not change while it is that machine, so one with reasons can never
      // run this work.
      const judged = described.flatMap((entry) => {
        const { node, policy, worker, labels } = entry;
        if (
          (worker && !policy) ||
          (allocationBindingId && allocationBindingId !== node.id) ||
          (workerNodeId && workerNodeId !== node.id) ||
          !poolMatches(labels, pool) ||
          !takesWorkload(node.descriptor, requirements)
        )
          return [];
        // Admission decided whom an Allocation's machine is for: it
        // resolves for that Allocation whatever the machine is for now.
        const tier =
          tierOf(policy) ?? (holdsAllocation(node.id) ? 2 : undefined);
        if (tier === undefined) return [];
        const reasons = [
          ...unfitReasons(node.descriptor, requirements),
          // A worker serving several people runs agents in a microVM unless
          // the operator marked those people as trusting each other.
          ...(policy &&
          !policy.trusted &&
          !servesOneOwner(policy.for) &&
          node.descriptor.isolation === "process"
            ? [
                "It serves more than one principal and runs agents as plain processes, so it takes no work until its sandboxes isolate agents or it is marked trusted",
              ]
            : []),
        ];
        // Open to the work now: online and taking work (or holding the
        // Allocation asked about). It takes this work unless it lacks
        // something that comes by itself: its owner's sign-in, where the
        // work runs on one (ADR 0199), or its first disk report.
        const open =
          node.available &&
          (!policy || policy.accepting || holdsAllocation(node.id));
        const takes =
          open &&
          reasons.length === 0 &&
          !notYet(node.descriptor, requirements);
        return [{ ...entry, tier, reasons, open, takes }];
      });
      // Among machines as narrow as each other, one prepared for the
      // Environment first: its image and caches are already there.
      const warm = (policy: ScheduledPlacement | undefined) =>
        Boolean(
          environment &&
            policy?.prepared?.some(
              (entry) =>
                entry.project === projectId &&
                entry.environment === environment,
            ),
        );
      const ordered = placementOrder(
        judged
          .filter((entry) => entry.takes)
          .sort(
            (left, right) =>
              Number(warm(right.policy)) - Number(warm(left.policy)),
          ),
        (entry) => entry.tier,
        { strict },
      );
      // The rule admission applies (ADR 0336): a workflow run down to the
      // critical floor, everything with the storage it reserves, and a
      // machine preparation above the full floor.
      const storageMb = requirements?.resources?.storageMb ?? 0;
      const workload =
        requirements?.workload && !preparing
          ? { workload: requirements.workload }
          : {};
      const roomy = ({ node }: (typeof ordered)[number]) =>
        diskFits({
          usage: node.usage,
          resources: storageMb > 0 ? { storageMb } : {},
          ...workload,
          ...(node.disk && node.diskFresh ? { disk: node.disk } : {}),
        });
      const chosen = ordered.find(
        (entry) =>
          allocationBindingId ||
          (roomy(entry) &&
            (!entry.node.capacity ||
              capacityFits({
                capacity: entry.node.capacity,
                usage: entry.node.usage,
                resources: {
                  ...entry.node.defaults,
                  ...requirements?.resources,
                },
              }))),
      );
      if (!chosen) {
        const full = ordered[0];
        if (full) {
          // Not now: what other work holds is given back. Short of disk
          // is a wait like any other (ADR 0336), said as such.
          const disk = roomy(full) ? undefined : full.node.disk;
          return {
            kind: "full",
            machine: { id: full.node.id },
            ...(disk
              ? {
                  short: {
                    disk,
                    floorBytes: floorFor({ disk, ...workload }),
                    ...(storageMb > 0 ? { storageMb } : {}),
                  },
                }
              : {}),
          };
        }
        // Said of the machine nearest to the work: the narrowest open to
        // it (its own before a shared one), then the fewest reasons.
        const unfitting = judged.filter(
          (entry) => entry.open && entry.reasons.length > 0,
        );
        const narrowest = Math.min(...unfitting.map((entry) => entry.tier));
        const closest = closestUnfit(
          unfitting
            .filter((entry) => entry.tier === narrowest)
            .map((entry) => ({
              machine: {
                id: entry.node.id,
                label: entry.node.descriptor.label,
              },
              reasons: entry.reasons,
            })),
        );
        // Nothing online and open to this work yet, or only machines its
        // owner has not signed in on.
        if (!closest) return { kind: "absent" };
        const unfit = { ...closest, machines: unfitting.length };
        // Never (ADR 0369): every machine online and open to the work
        // cannot run it, and no other will come. Work that waits says why
        // the machines online do not fit.
        //
        // One may come when a machine Work knows could run it and does not
        // take it now (offline, stopped, resuming, being reset, or waiting
        // for its owner's sign-in or its first disk report).
        const returning = judged.some(
          (entry) => entry.reasons.length === 0 && !entry.policy?.leaving,
        );
        // On a server that makes machines for waiting work, another may
        // always be made, sized from the wait this answer lets be written:
        // for a project's pool, a spare, a person's machine beside a
        // shared pool. The one exception is the machine made for this
        // chat's own key: it is the host's answer for that chat, and no
        // other comes for it.
        const keyed = unfitting.some((entry) => entry.tier === 0);
        // On a server that makes none, only machines that enrolled can
        // come. One that was revoked to be enrolled again has no placement
        // until it is (so no one knows whom it will be for): it counts
        // when its last offer could run the work.
        const revoked = described.some(
          ({ node, worker, policy }) =>
            worker &&
            !policy &&
            (!allocationBindingId || allocationBindingId === node.id) &&
            (!workerNodeId || workerNodeId === node.id) &&
            poolMatches(node.descriptor.labels, pool) &&
            takesWorkload(node.descriptor, requirements) &&
            unfitReasons(node.descriptor, requirements).length === 0,
        );
        // A machine the host makes is a worker, and a worker takes only
        // some kinds of work. For any other (a workflow run, which stays
        // on the control plane) the host makes none, whatever its hook.
        const made =
          Boolean(args.machinesOnDemand) &&
          (!requirements ||
            WORKER_WORKLOADS.some(
              (workload) => workload === requirements.workload,
            ));
        const mayCome = returning || (made ? !keyed : revoked);
        return mayCome
          ? { kind: "absent", unfit }
          : { kind: "incompatible", unfit };
      }
      const selected = {
        ...chosen.node,
        descriptor: {
          ...chosen.node.descriptor,
          labels: chosen.labels,
          ...(chosen.policy?.admissionRevision
            ? { admissionRevision: chosen.policy.admissionRevision }
            : {}),
        },
      };
      // A worker that is for this owner alone (a member, or for a
      // project's own work that project or that one chat key) takes no one
      // else's work, so it may hold their personal credentials (ADR 0184)
      // and secrets (ADR 0206).
      const servesOnlyOwner = Boolean(
        chosen.policy && servesOnlyThisOwner(tierOf(chosen.policy)),
      );
      // A member's sign-in only on a machine that holds no one else's
      // (ADR 0213), or a single person's server that accepted them.
      const ownSignIns =
        servesOnlyOwner || (selected.id === lease.id && args.ownSignIns);
      // A machine whose principals name one owner (ADR 0362): what it has
      // is theirs anyway, so a sandbox there may use all of it, while
      // admission still reserves only what the work asks.
      const ceiling = ownerCeiling({
        for: chosen.policy?.for ?? null,
        capacity: chosen.node.capacity,
      });
      const binding: EnvironmentRuntimeBinding = {
        descriptor: selected.descriptor,
        workerNodeId: selected.id,
        ...(servesOnlyOwner ? { servesOnlyOwner } : {}),
        ...(ceiling ? { ceiling } : {}),
        ...(ownSignIns ? { ownSignIns: true } : {}),
        // This process's own machine, or a worker any replica reaches
        // through the operation queue (ADR 0192). Another replica's own
        // machine has no provider here.
        ...(selected.id === lease.id
          ? {
              sandboxProvider: args.sandboxProvider,
              workerLeaseToken: lease.token,
            }
          : selected.remote
            ? {
                sandboxProvider: nodes.remoteProvider({
                  nodeId: selected.id,
                  offer: selected.remote,
                  // Named, so a turn it cuts short says which machine.
                  label: `Worker ${selected.descriptor.label}`,
                  capabilities: selected.descriptor.capabilities,
                  ...(args.transfers ? { transfers: args.transfers } : {}),
                }),
              }
            : {}),
      };
      return { kind: "placed", binding };
    },
  };
  let heartbeat: Promise<void> | undefined;
  // Renewing: the lease is current and the node takes work. False while a
  // renewal fails or hangs, and while the node is disabled.
  // A disabled single server starts idle.
  // When the last renewal that landed was sent: the lease runs from then.
  let renewedFrom = performance.now();
  let ready = await nodes.renew({ lease });
  // A disposable node whose lease lapsed or was disabled never renews: it
  // is lost for good, and the process should stop so its orchestrator
  // starts a fresh one (ADR 0190).
  let markLost = () => {};
  const lost = new Promise<void>((resolve) => {
    markLost = resolve;
  });
  let isLost = false;
  // A renewal that never settles (a dead connection) must not hold the
  // heartbeat forever: give up on it after one interval and try again.
  const renew = () =>
    new Promise<boolean>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Lease renewal timed out")),
        RENEWAL_TIMEOUT_MS,
      );
      nodes
        .renew({ lease })
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(timeout);
        });
    });
  const markNodeLost = () => {
    ready = false;
    isLost = true;
    markLost();
  };
  // The disk is reported under the lease it holds (ADR 0336); an episode
  // under the floor is logged once, where any replica could hear it.
  const reportDisk = async () => {
    const disk = args.disk?.();
    if (!disk) return;
    const episode = await nodes.reportDisk({ lease, disk });
    if (episode.state === "started")
      console.warn(
        `[catamorphic] ${args.label} is short of disk: ${describeDisk(disk)}`,
      );
  };
  const beat = async (): Promise<void> => {
    const sentAt = performance.now();
    if (await renew()) {
      renewedFrom = sentAt;
      ready = true;
      await reportDisk().catch((error: unknown) =>
        console.warn(
          "[catamorphic] Could not report this machine's disk",
          error,
        ),
      );
      return;
    }
    ready = false;
    if (args.disposable) {
      markNodeLost();
      return;
    }
    // A single server's identity outlives a lapse (a sleeping laptop, a
    // database outage): it takes its lease again once the old one lapsed,
    // under a new token every holder of `lease` reads. A disabled server
    // keeps its lease and idles until its operator enables it.
    try {
      const next = await register();
      lease.token = next.token;
      const retakenAt = performance.now();
      ready = await renew();
      if (ready) renewedFrom = retakenAt;
    } catch (error) {
      if (!(error instanceof WorkerNodeLeaseHeldError)) throw error;
    }
  };
  // Admission knows this machine's disk from its first moment.
  if (ready)
    await reportDisk().catch((error: unknown) =>
      console.warn("[catamorphic] Could not report this machine's disk", error),
    );
  const timer = setInterval(() => {
    if (isLost) return;
    // Whatever the database says, a disposable node whose lease could have
    // lapsed is lost: another replica may already be recovering it.
    if (
      args.disposable &&
      performance.now() - renewedFrom > WORKER_NODE_LEASE_MS
    ) {
      markNodeLost();
      return;
    }
    if (heartbeat) {
      // The last renewal has not answered in a whole interval: the
      // database is unreachable or hung.
      ready = false;
      return;
    }
    heartbeat = beat()
      .catch(() => {
        // The database did not answer: not ready until a renewal lands.
        // The lease may still be valid, so this is not a lost node.
        ready = false;
      })
      .finally(() => {
        heartbeat = undefined;
      });
  }, 10_000);
  timer.unref();
  let cleanup: Promise<unknown> | undefined;
  const cleanupTimer = setInterval(() => {
    if (cleanup || !ready) return;
    cleanup = cleanupWorkerAllocations({
      db: args.db,
      workerNode: lease,
      provider: args.sandboxProvider,
      ...(args.roomFreed ? { roomFreed: args.roomFreed } : {}),
    })
      .catch((error) =>
        console.warn("[catamorphic] Workspace cleanup deferred", error),
      )
      .finally(() => {
        cleanup = undefined;
      });
  }, 5_000);
  cleanupTimer.unref();
  // Sign-ins made or removed on this machine update its offer in place,
  // under the lease it holds: every few seconds, and at once when a member
  // signs in from the app.
  let refreshing: Promise<unknown> | undefined;
  let again = false;
  const refreshSignIns = (): void => {
    if (refreshing) {
      again = true;
      return;
    }
    const next = args.signIns?.() ?? [];
    if (JSON.stringify(next) === JSON.stringify(signIns)) return;
    signIns = next;
    refreshing = args.db
      .updateTable("worker_nodes")
      .set({ descriptor: JSON.stringify(describe()), updated_at: sql`now()` })
      .where("id", "=", lease.id)
      .where("lease_token", "=", lease.token)
      .execute()
      .catch((error) =>
        console.warn(
          "[catamorphic] Could not refresh this machine's sign-ins",
          error,
        ),
      )
      .finally(() => {
        refreshing = undefined;
        if (!again) return;
        again = false;
        refreshSignIns();
      });
  };
  const signInTimer = setInterval(refreshSignIns, 5_000);
  signInTimer.unref();
  let stopping: Promise<void> | undefined;
  return {
    lease,
    nodes,
    environmentProvider,
    /** Renewing its lease and taking work (readiness). */
    ready: () => ready,
    /** The lease is gone for good (liveness): the process should stop. */
    isLost: () => isLost,
    /** Resolves when a disposable node's lease can never be renewed. */
    lost,
    /** Tell placement now that this machine's sign-ins changed. */
    refreshSignIns,
    /** Stop renewing and give the lease back; later calls share the first. */
    stop: () =>
      (stopping ??= (async () => {
        clearInterval(timer);
        clearInterval(cleanupTimer);
        clearInterval(signInTimer);
        await Promise.all([heartbeat, cleanup, refreshing]);
        await nodes.release({ lease });
      })()),
  };
}

export function workAuthorityId(publicBase: string): string {
  return `work:${createHash("sha256").update(publicBase).digest("hex").slice(0, 24)}`;
}

/** Derive a separate P-256 signing key without storing private bytes in Postgres. */
export function workPushKeys(secret: string): {
  publicKey: string;
  privateKey: string;
} {
  const ecdh = createECDH("prime256v1");
  for (let counter = 0; counter < 10; counter += 1) {
    const key = createHash("sha256")
      .update(`catamorphic/push/v1/${counter}\0`)
      .update(secret)
      .digest();
    try {
      ecdh.setPrivateKey(key);
      return {
        publicKey: ecdh.getPublicKey().toString("base64url"),
        privateKey: key.toString("base64url"),
      };
    } catch {
      /* Try another derived scalar if it is outside the curve order. */
    }
  }
  throw new Error("Could not derive the deployment's notification signing key");
}

/**
 * The ceiling a machine offers a sandbox whose Environment names no
 * `limits` (ADR 0362): its whole budget when its principals name one
 * owner; otherwise none, and a sandbox's ceiling is its reservation.
 */
export function ownerCeiling(args: {
  for: readonly MachinePrincipal[] | null;
  capacity: { cpuMillis?: number; memoryMb?: number } | null | undefined;
}): EnvironmentLimits | undefined {
  if (!servesOneOwner(args.for) || !args.capacity) return undefined;
  const { cpuMillis, memoryMb } = args.capacity;
  return cpuMillis === undefined && memoryMb === undefined
    ? undefined
    : {
        ...(cpuMillis !== undefined ? { cpuMillis } : {}),
        ...(memoryMb !== undefined ? { memoryMb } : {}),
      };
}
