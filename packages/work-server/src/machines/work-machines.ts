import { randomUUID } from "node:crypto";
import {
  PlacementWaitsService,
  PollPacer,
  releaseReplicaClaim,
  renewReplicaClaim,
  takeReplicaClaim,
  type WorkWakeups,
} from "@catamorphic/core";
import type { DB } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import type { Kysely } from "kysely";
import {
  WORKER_NODE_PREFIX,
  type WorkWorkerRegistry,
} from "../workers/worker-registry.js";
import type {
  MachineEvent,
  MachinePreparation,
  MachinesHook,
  PersonFacts,
} from "./contract.js";
import {
  emptySummary,
  MachinePassFencedError,
  type MachinePassSummary,
  type MachineWorld,
  runMachinePass,
} from "./sequencer.js";

const tracer = getTracer("@catamorphic/work-server");

/** How long a pass waits for one machine's reset; a slower one finishes later. */
const RESET_WAIT_MS = 3 * 60_000;

/** How often a replica looks for change a plan reads (see `check`). */
export const MACHINE_CHECK_INTERVAL_MS = 10_000;
/** How often it looks for a while after work began waiting on it. */
export const MACHINE_CHECK_QUICK_MS = 500;

/**
 * The sequencer's world on the Work server (ADR 0349): machines, their
 * workers and what they hold in Postgres, by the database's clock.
 */
export function workMachineWorld(deps: {
  db: Kysely<DB>;
  tenantId: string;
  workers: WorkWorkerRegistry;
  controlPlaneUrl: string;
  people: () => Promise<PersonFacts[]>;
  event: (event: MachineEvent) => Promise<void>;
  /** Prepare a machine for an Environment of a project (ADR 0360). */
  prepare: (args: {
    name: string;
    project: string;
    environment: string;
    commit?: string;
  }) => Promise<MachinePreparation>;
  /**
   * Stop a machine's quiet workspaces before it stops (ADR 0361): core's
   * `stopQuietWorkspaces`. Without it, a machine stops only once it holds
   * no workspace at all.
   */
  stopQuietWorkspaces?: (args: {
    workerNodeId: string;
  }) => Promise<{ stopped: number; busy: number }>;
  resetWaitMs?: number;
}): MachineWorld {
  const { workers } = deps;
  const machines = workers.machines;
  const waits = new PlacementWaitsService(deps.db);
  return {
    controlPlaneUrl: deps.controlPlaneUrl,
    now: () => machines.now(),
    records: () => machines.records(),
    work: () => machines.work(),
    people: () => deps.people(),
    intend: (args) => machines.intend(args),
    enrollment: (args) => machines.enrollment(args),
    reissue: (args) => machines.reissue(args),
    created: (args) => machines.created(args),
    refused: (args) => machines.refused(args),
    configure: (args) => machines.configure(args),
    prepare: (args) => deps.prepare(args),
    heardConnected: (args) => machines.heardConnected(args),
    setFor: (args) => machines.setFor(args),
    beginReset: (args) => machines.beginReset(args),
    reset: ({ name }) =>
      workers.resetPlacement({
        name,
        timeoutMs: deps.resetWaitMs ?? RESET_WAIT_MS,
      }),
    drop: ({ name }) => machines.setDropped({ name, dropped: true }),
    undrop: ({ name }) => machines.setDropped({ name, dropped: false }),
    retire: (args) => workers.retireMachine(args),
    declareLost: (args) => workers.declareLost(args),
    beginStop: async (args) => {
      await deps.stopQuietWorkspaces?.({
        workerNodeId: `${WORKER_NODE_PREFIX}${args.name}`,
      });
      return workers.beginStop(args);
    },
    stopped: async ({ name }) => {
      await machines.setPhase({ name, phase: "stopped", from: ["stopping"] });
    },
    beginResume: (args) => workers.beginResume(args),
    resumeStopped: (args) => workers.resumeStoppedOutside(args),
    startAsked: (args) => machines.startAsked(args),
    forget: (args) => machines.forget(args),
    note: (args) => machines.note(args),
    notedUnconnected: (args) => machines.notedUnconnected(args),
    failed: (args) => machines.failed(args),
    succeeded: (args) => machines.succeeded(args),
    event: (event) => deps.event(event),
    planned: (args) => machines.planned(args),
    waiting: ({ machines: byWork }) =>
      waits.setMachines({ tenantId: deps.tenantId, machines: byWork }),
  };
}

/**
 * Keeps machines in step with the host's plan (ADR 0349). A pass runs only
 * while this replica holds the tenant's sequencer claim (ADR 0193),
 * renewed as it goes and checked before every change and every call into
 * host code, so replicas take turns and no machine is made twice.
 */
export class WorkMachines {
  private running: Promise<MachinePassSummary> | undefined;
  private readonly holder = randomUUID();
  /** What the latest pass of this replica saw; see {@link check}. */
  private seen: string | undefined;

  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      tenantId: string;
      hook: MachinesHook;
      world: MachineWorld;
      workers: WorkWorkerRegistry;
      /** How long a pass holds its claim without renewing (default 2 minutes). */
      leaseMs?: number;
      planTimeoutMs?: number;
      verbTimeoutMs?: number;
      log?: (line: string) => void;
    },
  ) {}

  /** One pass; concurrent callers on this replica share it. */
  pass(): Promise<MachinePassSummary> {
    this.running ??= withSpan(
      {
        tracer,
        name: "machines.pass",
        attributes: { "catamorphic.tenant.id": this.deps.tenantId },
      },
      () => this.guardedPass(),
    ).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Start a pass without waiting for it; its outcome reaches the listing and the log. */
  passSoon(): void {
    void this.pass().catch((error: unknown) =>
      this.deps.log?.(`Machine pass failed: ${message(error)}`),
    );
  }

  /** Waits for a pass in progress (shutdown); starts none. */
  async settle(): Promise<void> {
    await this.running?.catch(() => undefined);
  }

  /**
   * Whether anything a plan reads changed since a pass of this replica
   * last looked: waiting work, what machines hold, a machine connecting,
   * becoming unreachable or lost, accounts and roles. One cheap look every
   * few seconds; a full pass only when it changed. What it remembers is
   * this replica's own shortcut (ADR 0193): the pass runs under the
   * tenant's claim either way.
   */
  async check(): Promise<void> {
    const seen = await this.deps.workers.machines.signature();
    if (seen === this.seen) return;
    this.passSoon();
  }

  /**
   * {@link check} until `signal` aborts: every 10 seconds, and at once
   * when work begins waiting for a machine on this replica, which a
   * `placement` hint says (ADR 0229). The wait may not be committed when
   * its hint arrives, so the looks stay half a second apart for a while
   * after one; waits that begin together share those looks. Work that
   * began waiting on another replica is seen at that replica's hint, or
   * here within 10 seconds.
   */
  async watch(args: {
    signal: AbortSignal;
    wakeups: WorkWakeups;
    intervalMs?: number;
    quickMs?: number;
  }): Promise<void> {
    const pacer = new PollPacer({
      quickMs: args.quickMs ?? MACHINE_CHECK_QUICK_MS,
      idleMs: args.intervalMs ?? MACHINE_CHECK_INTERVAL_MS,
      signal: args.signal,
      wakeups: args.wakeups,
      topic: "placement",
    });
    while (!args.signal.aborted) {
      await pacer.wait();
      if (args.signal.aborted) return;
      await this.check().catch((error: unknown) =>
        this.deps.log?.(`Machine check failed: ${message(error)}`),
      );
    }
  }

  private get leaseMs(): number {
    return this.deps.leaseMs ?? 120_000;
  }

  private async guardedPass(): Promise<MachinePassSummary> {
    const claim = {
      db: this.deps.db,
      name: `machine-reconciler:${this.deps.tenantId}`,
      holder: this.holder,
    };
    const ttlSeconds = Math.max(1, Math.ceil(this.leaseMs / 1000));
    if (!(await takeReplicaClaim({ ...claim, ttlSeconds }))) {
      // Another replica is sequencing; its pass covers this one.
      return { ...emptySummary(), busy: true };
    }
    // What this pass sees; a change after this starts another.
    this.seen = await this.deps.workers.machines
      .signature()
      .catch(() => this.seen);
    const lease = { lost: false };
    // A call into host code can outlast the claim; keep it while the pass runs.
    const heartbeat = setInterval(
      () => {
        void renewReplicaClaim({ ...claim, ttlSeconds })
          .then((held) => {
            if (!held) lease.lost = true;
          })
          .catch(() => undefined);
      },
      Math.max(1_000, this.leaseMs / 4),
    );
    heartbeat.unref();
    const fence = async () => {
      if (lease.lost || !(await renewReplicaClaim({ ...claim, ttlSeconds }))) {
        lease.lost = true;
        throw new MachinePassFencedError();
      }
    };
    let summary = emptySummary();
    try {
      summary = await runMachinePass({
        hook: this.deps.hook,
        world: this.deps.world,
        fence,
        defaultLostAfterMinutes: this.deps.workers.machines.defaultLostMinutes,
        ...(this.deps.planTimeoutMs !== undefined
          ? { planTimeoutMs: this.deps.planTimeoutMs }
          : {}),
        ...(this.deps.verbTimeoutMs !== undefined
          ? { verbTimeoutMs: this.deps.verbTimeoutMs }
          : {}),
        ...(this.deps.log ? { log: this.deps.log } : {}),
      });
    } catch (error) {
      if (!(error instanceof MachinePassFencedError)) throw error;
      this.deps.log?.(
        "Machine pass stopped: another replica took over the sequencer",
      );
    } finally {
      clearInterval(heartbeat);
      await releaseReplicaClaim(claim).catch(() => undefined);
    }
    const changed =
      summary.created.length +
      summary.updated.length +
      summary.reset.length +
      summary.released.length +
      summary.lost.length +
      summary.stopped.length +
      summary.resumed.length +
      summary.destroyed.length;
    if (changed > 0 || summary.failed.length > 0)
      this.deps.log?.(
        `Machines: ${summary.created.length} created, ${summary.updated.length} updated, ${summary.reset.length} reset, ${summary.released.length} released, ${summary.lost.length} lost, ${summary.stopped.length} stopped, ${summary.resumed.length} resumed, ${summary.destroyed.length} destroyed, ${summary.failed.length} failed`,
      );
    return summary;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
