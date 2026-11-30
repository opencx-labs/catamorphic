import { knownPoolSize } from "@catamorphic/db";
import {
  emitLog,
  getTracer,
  markSpanError,
  SeverityNumber,
  type SpanAttributes,
  withSpan,
  withTelemetryContext,
} from "@catamorphic/otel";
import type {
  ExecutionJob,
  ExecutionJobKind,
  ExecutionJobsService,
} from "./execution-jobs-service.js";
import type { RetentionService } from "./retention-service.js";
import { PollPacer, type WorkWakeups } from "./work-wakeups.js";

const tracer = getTracer("@catamorphic/core");

export type ExecutionJobHandler = (args: {
  job: ExecutionJob;
  signal: AbortSignal;
}) => Promise<void>;

export interface ExecutionWorkerOptions {
  name?: string;
  concurrency?: number;
  claimLimit?: number;
  leaseSeconds?: number;
  pollIntervalMs?: number;
  /**
   * How long a loop with nothing to do waits after a poll when no job is
   * due sooner and no hint from this process came (ADR 0229). Defaults to
   * the host's `idlePollMs`; without either it waits `pollIntervalMs`.
   */
  idlePollIntervalMs?: number;
  /**
   * How often each loop runs upkeep: reclaiming expired leases, draining
   * exhausted jobs, and the maintenance pass. Defaults to 5 seconds.
   */
  maintenanceSweepMs?: number;
  kinds?: readonly ExecutionJobKind[];
}

export interface ExecutionWorkerHandle {
  readonly id: string;
  readonly name?: string;
  readonly done: Promise<void>;
  stop(): Promise<void>;
}

const ALL_JOB_KINDS: readonly ExecutionJobKind[] = [
  "durable_boundary",
  "durable_pause_timeout",
  "host_call_wait",
  "batch_source",
  "batch_item",
  "batch_step",
  "batch_sink",
];

/**
 * How often a process reclaims expired leases and drains exhausted jobs.
 *
 * Both are recovery paths, not hot paths — the delay before an abandoned lease
 * is noticed is bounded by this plus the lease itself, which is well inside the
 * tolerance for a worker that has already crashed.
 */
const MAINTENANCE_SWEEP_INTERVAL_MS = 5_000;

export class ExecutionJobDeferredError extends Error {
  /**
   * Set when the deferral parks the job for a paused run. Release then
   * re-checks the run's status under lock: a resume that landed while this
   * job was still leased would otherwise never wake it, because resume only
   * pulls forward jobs that are already `pending`.
   */
  readonly parkedForPausedRunId?: string;
  readonly parkedForConnectionRequirementId?: string;

  constructor(
    readonly availableAt: Date,
    options?: {
      parkedForPausedRunId?: string;
      parkedForConnectionRequirementId?: string;
    },
  ) {
    super(`Execution job deferred until ${availableAt.toISOString()}`);
    this.name = "ExecutionJobDeferredError";
    this.parkedForPausedRunId = options?.parkedForPausedRunId;
    this.parkedForConnectionRequirementId =
      options?.parkedForConnectionRequirementId;
  }
}

interface WorkerGroup {
  controller: AbortController;
  done: Promise<void>;
}

/** How {@link ExecutionWorkerService.runClaimedJob} settled the claim. */
export type ClaimedJobDisposition =
  | { outcome: "completed" }
  | { outcome: "lease_lost" }
  | { outcome: "released" }
  | { outcome: "deferred"; availableAt: Date }
  | { outcome: "failed"; error: string; exhausted: boolean };

export class ExecutionWorkerService {
  /** Replica memory (c): job handlers the host registers at boot. */
  private readonly handlers = new Map<ExecutionJobKind, ExecutionJobHandler>();
  /**
   * Replica memory (a): the poll loops this process runs; each job is
   * claimed in Postgres.
   */
  private readonly workers = new Map<string, WorkerGroup>();
  // Shared across loops so N concurrent loops still sweep once per interval.
  private lastRetentionSweepAt = 0;
  private allocationMaintenance?: (args: { runId?: string }) => Promise<void>;

  private exhaustedHandler?: (args: {
    job: ExecutionJob;
    error: string;
  }) => Promise<void>;

  constructor(
    private readonly jobs: ExecutionJobsService,
    private readonly retention?: RetentionService,
    /** The Kysely instance behind {@link jobs}, for the pool-size check. */
    private readonly db?: object,
    /** Idle pacing and this process's job hints (ADR 0229). */
    private readonly pacing: {
      wakeups?: WorkWakeups;
      idlePollMs?: number;
    } = {},
  ) {}

  registerHandler(args: {
    kind: ExecutionJobKind;
    handler: ExecutionJobHandler;
  }): void {
    this.handlers.set(args.kind, args.handler);
  }

  registerAllocationMaintenance(args: {
    handler: (args: { runId?: string }) => Promise<void>;
  }): void {
    this.allocationMaintenance = args.handler;
  }

  registerExhaustedHandler(
    handler: (args: { job: ExecutionJob; error: string }) => Promise<void>,
  ): void {
    this.exhaustedHandler = handler;
  }

  start(options: ExecutionWorkerOptions = {}): ExecutionWorkerHandle {
    const name = options.name;
    const id = `${name ?? "execution"}-${crypto.randomUUID()}`;
    const controller = new AbortController();
    const concurrency = boundedInteger({
      value: options.concurrency ?? 1,
      name: "concurrency",
      minimum: 1,
      maximum: 32,
    });
    // A loop holds a connection per transaction and each in-flight job also
    // heartbeats from a timer, so a worker sized past the pool turns into
    // acquire timeouts that read as database trouble. The pool size is only
    // knowable for databases built by createDatabase; hosts that bring their
    // own Kysely instance are on their own.
    const poolSize = this.db ? knownPoolSize(this.db) : undefined;
    if (poolSize !== undefined && concurrency * 2 > poolSize) {
      console.warn(
        `[catamorphic] worker concurrency ${concurrency} needs up to ${concurrency * 2} connections (job + heartbeat), but the pool holds ${poolSize}; raise poolSize or lower concurrency to avoid acquire timeouts`,
      );
    }
    const claimLimit = boundedInteger({
      value: options.claimLimit ?? 1,
      name: "claimLimit",
      minimum: 1,
      maximum: 100,
    });
    const loops = Array.from({ length: concurrency }, (_, index) =>
      this.runLoop({
        workerId: `${id}:${index}`,
        controller,
        claimLimit,
        leaseSeconds: options.leaseSeconds ?? 60,
        pollIntervalMs: options.pollIntervalMs ?? 500,
        idlePollIntervalMs:
          options.idlePollIntervalMs ?? this.pacing.idlePollMs,
        maintenanceSweepMs:
          options.maintenanceSweepMs ?? MAINTENANCE_SWEEP_INTERVAL_MS,
        kinds: options.kinds ?? ALL_JOB_KINDS,
      }),
    );
    const done = Promise.all(loops)
      .then(() => undefined)
      .finally(() => this.workers.delete(id));
    this.workers.set(id, { controller, done });
    let stopped: Promise<void> | undefined;
    return {
      id,
      name,
      done,
      stop: () => {
        if (!stopped) {
          controller.abort();
          stopped = done;
        }
        return stopped;
      },
    };
  }

  async stopAll(): Promise<void> {
    const groups = [...this.workers.values()];
    for (const group of groups) group.controller.abort();
    await Promise.allSettled(groups.map((group) => group.done));
  }

  private async runLoop(args: {
    workerId: string;
    controller: AbortController;
    claimLimit: number;
    leaseSeconds: number;
    pollIntervalMs: number;
    idlePollIntervalMs?: number;
    maintenanceSweepMs: number;
    kinds: readonly ExecutionJobKind[];
  }): Promise<void> {
    const { signal } = args.controller;
    const swept = { at: 0 };
    const pacer = new PollPacer({
      quickMs: args.pollIntervalMs,
      idleMs: args.idlePollIntervalMs,
      signal,
      wakeups: this.pacing.wakeups,
      topic: "execution",
      // A job somebody is blocked on (a waited event's run, ADR 0358) is
      // claimed at once, not at the end of a quick wait.
      urgentTopic: "waited",
    });
    let consecutiveFailures = 0;
    while (!signal.aborted) {
      try {
        await this.pollOnce({ ...args, swept, pacer });
        consecutiveFailures = 0;
      } catch (error) {
        // The database is reachable only intermittently during a failover or
        // pool exhaustion. Letting the loop exit would silently retire this
        // concurrency slot for the lifetime of the process, so back off and
        // keep polling instead.
        consecutiveFailures += 1;
        this.reportLoopError({ workerId: args.workerId, error });
        await abortableDelay({
          milliseconds: Math.min(
            args.pollIntervalMs * 2 ** Math.min(consecutiveFailures, 6),
            30_000,
          ),
          signal,
        });
      }
    }
  }

  /**
   * Run periodic upkeep, throttled per loop.
   *
   * Upkeep rides the poll loop rather than owning a timer, so it inherits the
   * loop's error handling and shutdown, and never competes with job execution
   * for more than one statement at a time. Bounded batches mean a large backlog
   * drains over successive sweeps instead of in one long transaction.
   *
   * Throttling matters: this used to run on every poll, so a host with 10
   * instances at concurrency 8 issued ~480 maintenance queries a second against
   * an idle database. It is cheap when there is nothing to do, but not free,
   * and it scales with instances × loops.
   *
   * The interval is per loop rather than shared. A shared clock means a loop
   * that starts just after another one swept waits out the remainder before
   * reclaiming anything, so how fast an abandoned lease is recovered depends on
   * unrelated loops' timing — which is exactly the latency this is meant to
   * bound.
   */
  private async sweepMaintenance(args: {
    swept: { at: number };
    maintenanceSweepMs: number;
  }): Promise<void> {
    const now = Date.now();
    if (now - args.swept.at >= args.maintenanceSweepMs) {
      args.swept.at = now;
      await this.jobs.requeueExpired({ limit: 100 });
      await this.drainExhausted();
      await this.allocationMaintenance?.({});
    }
    await this.sweepRetention(now);
  }

  private async sweepRetention(now: number): Promise<void> {
    const retention = this.retention;
    if (!retention?.isEnabled) return;
    if (now - this.lastRetentionSweepAt < retention.sweepIntervalMs) return;
    this.lastRetentionSweepAt = now;
    await retention.purgeExpiredRuns();
  }

  /**
   * Runs the terminal handler for jobs that exhausted their attempts.
   *
   * The claim is exclusive while it is fresh, so a job is handled once across
   * every loop and every process. A handler that throws releases its claim,
   * which requeues the job for a later sweep rather than stranding it as
   * permanently handled; a claimer that crashes outright leaves a stamp that
   * expires, so the job is reclaimed instead of stranded. Only the confirmed
   * receipt retires it for good.
   */
  private async drainExhausted(): Promise<void> {
    if (!this.exhaustedHandler) return;
    const claimed = await this.jobs.claimExhausted({ limit: 100 });
    await Promise.allSettled(
      claimed.map(async (job) => {
        try {
          await this.handleExhausted({
            job,
            error: job.lastError ?? "Execution job attempts exhausted",
          });
          await this.jobs.confirmExhaustionHandled({ jobId: job.id });
        } catch (error) {
          await this.jobs
            .releaseExhaustionClaim({ jobId: job.id })
            .catch(() => undefined);
          throw error;
        }
      }),
    );
  }

  private reportLoopError(args: { workerId: string; error: unknown }): void {
    const message =
      args.error instanceof Error ? args.error.message : String(args.error);
    console.error(
      `[catamorphic] execution worker '${args.workerId}' poll failed: ${message}`,
    );
  }

  private async pollOnce(args: {
    workerId: string;
    controller: AbortController;
    claimLimit: number;
    leaseSeconds: number;
    pollIntervalMs: number;
    maintenanceSweepMs: number;
    kinds: readonly ExecutionJobKind[];
    swept: { at: number };
    pacer: PollPacer;
  }): Promise<void> {
    const { signal } = args.controller;
    await this.sweepMaintenance({
      swept: args.swept,
      maintenanceSweepMs: args.maintenanceSweepMs,
    });
    const claimedAt = performance.now();
    const claimed = await this.jobs.claim({
      workerId: args.workerId,
      kinds: args.kinds,
      limit: args.claimLimit,
      leaseSeconds: args.leaseSeconds,
    });
    if (claimed.length === 0) {
      // Idle: sleep until the soonest job is due (or its lease lapses), a
      // hint from this process, or the idle poll, whichever comes first.
      const due = args.pacer.quick
        ? undefined
        : await this.jobs
            .nextDueAt({ kinds: args.kinds })
            .catch(() => undefined);
      await args.pacer.wait({ until: due?.getTime() });
      return;
    }
    args.pacer.busy();
    for (const job of claimed) {
      if (signal.aborted) {
        await this.jobs.release({
          jobId: job.id,
          workerId: args.workerId,
          leaseToken: requireLeaseToken(job),
          leaseGeneration: job.leaseGeneration,
          availableAt: new Date(),
        });
        continue;
      }
      await this.processJob({
        job,
        workerId: args.workerId,
        leaseSeconds: args.leaseSeconds,
        claimedAt,
        signal,
      });
    }
  }

  private async processJob(args: {
    job: ExecutionJob;
    workerId: string;
    leaseSeconds: number;
    claimedAt: number;
    signal: AbortSignal;
  }): Promise<void> {
    await this.runClaimedJob(args).catch(() => undefined);
    this.hintRunMoved();
  }

  /**
   * Tell whoever in this process waits for a run (a waited event's
   * emitter, ADR 0358) that one moved on: a step of it began, or a job of
   * it was processed. A hint, never the record: the waiter reads Postgres.
   */
  hintRunMoved(): void {
    this.pacing.wakeups?.notify("runs");
  }

  /**
   * Runs a job this caller has already claimed, under the same heartbeat,
   * deferral, and exhaustion semantics as the poll loop. Public so a sync
   * trigger firing can drive a run's jobs inline in the caller's request and
   * detach — by simply not claiming the next job — at the first wait.
   */
  async runClaimedJob(args: {
    job: ExecutionJob;
    workerId: string;
    leaseSeconds: number;
    /**
     * `performance.now()` when the claim was sent: the lease runs from
     * then, not from when this job's turn in a claimed batch came.
     */
    claimedAt?: number;
    signal: AbortSignal;
  }): Promise<ClaimedJobDisposition> {
    // A telemetry lookup failure must not prevent execution or leak a caller's scope.
    const persisted = await this.jobs
      .correlationForJob({ job: args.job })
      .catch(() => ({}));
    const attributes = { ...persisted, ...executionJobAttributes(args) };
    return withTelemetryContext({ attributes, reset: true }, () =>
      withSpan({ tracer, name: "queue.process", attributes }, async (span) => {
        const disposition = await this.runClaimedJobInner(args);
        // The handler and its lease have settled before idle capacity may go.
        // A failed reconciliation is retried by maintenance and cannot turn a
        // committed job outcome into a second execution.
        await this.allocationMaintenance?.({
          runId: args.job.workflowRunId,
        }).catch((error: unknown) =>
          console.warn(
            "[catamorphic] Workflow capacity reconciliation failed",
            error,
          ),
        );
        span.setAttribute("catamorphic.queue.job.outcome", disposition.outcome);
        if (disposition.outcome === "failed") {
          markSpanError({ span, errorType: "job_failed" });
          span.setAttribute(
            "catamorphic.queue.job.exhausted",
            disposition.exhausted,
          );
          emitLog({
            scope: "@catamorphic/core",
            body: "Execution job failed",
            severity: SeverityNumber.ERROR,
            attributes: {
              "catamorphic.queue.job.exhausted": disposition.exhausted,
            },
          });
        }
        return disposition;
      }),
    );
  }

  private async runClaimedJobInner(args: {
    job: ExecutionJob;
    workerId: string;
    leaseSeconds: number;
    claimedAt?: number;
    signal: AbortSignal;
  }): Promise<ClaimedJobDisposition> {
    const handler = this.handlers.get(args.job.kind);
    if (!handler) {
      const error = `No handler registered for '${args.job.kind}'`;
      const status = await this.jobs.fail({
        jobId: args.job.id,
        workerId: args.workerId,
        error,
        leaseToken: requireLeaseToken(args.job),
        leaseGeneration: args.job.leaseGeneration,
      });
      if (status === "failed") {
        await this.handleExhaustedInline({ job: args.job, error });
      }
      return { outcome: "failed", error, exhausted: status === "failed" };
    }
    const jobController = new AbortController();
    const abortJob = () => jobController.abort();
    if (args.signal.aborted) abortJob();
    args.signal.addEventListener("abort", abortJob, { once: true });
    // Stop the step before its lease could have lapsed, measured from when
    // the last renewal that landed was sent. A process frozen past its lease
    // (a paused VM, a stalled host) wakes to this deadline before it can act
    // on the sandbox again, since another worker may own the job by then.
    const leaseMs = args.leaseSeconds * 1_000;
    const safeLeaseMs = leaseMs - Math.max(1_000, Math.floor(leaseMs / 6));
    let fence = setTimeout(
      abortJob,
      Math.max(
        0,
        safeLeaseMs -
          (performance.now() - (args.claimedAt ?? performance.now())),
      ),
    );
    const heartbeat = setInterval(
      () => {
        const sentAt = performance.now();
        void this.jobs
          .heartbeat({
            jobId: args.job.id,
            workerId: args.workerId,
            leaseToken: requireLeaseToken(args.job),
            leaseGeneration: args.job.leaseGeneration,
            leaseSeconds: args.leaseSeconds,
          })
          .then((owned) => {
            if (!owned) {
              jobController.abort();
              return;
            }
            clearTimeout(fence);
            fence = setTimeout(
              abortJob,
              Math.max(0, safeLeaseMs - (performance.now() - sentAt)),
            );
          })
          .catch(() => jobController.abort());
      },
      Math.max(1_000, Math.floor(leaseMs / 3)),
    );
    try {
      jobController.signal.throwIfAborted();
      await handler({ job: args.job, signal: jobController.signal });
      if (jobController.signal.aborted) {
        await this.jobs.release({
          jobId: args.job.id,
          workerId: args.workerId,
          leaseToken: requireLeaseToken(args.job),
          leaseGeneration: args.job.leaseGeneration,
          availableAt: new Date(),
        });
        return { outcome: "released" };
      }
      const completed = await this.jobs.complete({
        jobId: args.job.id,
        workerId: args.workerId,
        leaseToken: requireLeaseToken(args.job),
        leaseGeneration: args.job.leaseGeneration,
      });
      return { outcome: completed ? "completed" : "lease_lost" };
    } catch (error) {
      if (jobController.signal.aborted) {
        await this.jobs.release({
          jobId: args.job.id,
          workerId: args.workerId,
          leaseToken: requireLeaseToken(args.job),
          leaseGeneration: args.job.leaseGeneration,
          availableAt: new Date(),
        });
        return { outcome: "released" };
      }
      if (error instanceof ExecutionJobDeferredError) {
        await this.jobs.release({
          jobId: args.job.id,
          workerId: args.workerId,
          leaseToken: requireLeaseToken(args.job),
          leaseGeneration: args.job.leaseGeneration,
          availableAt: error.availableAt,
          parkedForPausedRunId: error.parkedForPausedRunId,
          parkedForConnectionRequirementId:
            error.parkedForConnectionRequirementId,
        });
        return { outcome: "deferred", availableAt: error.availableAt };
      }
      const message = error instanceof Error ? error.message : String(error);
      const status = await this.jobs.fail({
        jobId: args.job.id,
        workerId: args.workerId,
        leaseToken: requireLeaseToken(args.job),
        leaseGeneration: args.job.leaseGeneration,
        error: message,
      });
      if (status === "failed") {
        await this.handleExhaustedInline({ job: args.job, error: message });
      }
      return {
        outcome: "failed",
        error: message,
        exhausted: status === "failed",
      };
    } finally {
      clearInterval(heartbeat);
      clearTimeout(fence);
      args.signal.removeEventListener("abort", abortJob);
    }
  }

  private async handleExhausted(args: {
    job: ExecutionJob;
    error: string;
  }): Promise<void> {
    await this.exhaustedHandler?.(args);
  }

  /**
   * Handles a job this worker just exhausted, without double-handling it.
   *
   * The sweep claims from the same pool, so the claim decides ownership; losing
   * it means a sweep got there first and has already run the handler.
   */
  private async handleExhaustedInline(args: {
    job: ExecutionJob;
    error: string;
  }): Promise<void> {
    if (!this.exhaustedHandler) return;
    if (!(await this.jobs.claimExhaustionFor({ jobId: args.job.id }))) return;
    try {
      await this.handleExhausted(args);
      await this.jobs.confirmExhaustionHandled({ jobId: args.job.id });
    } catch (error) {
      await this.jobs
        .releaseExhaustionClaim({ jobId: args.job.id })
        .catch(() => undefined);
      throw error;
    }
  }
}

function boundedInteger(args: {
  value: number;
  name: string;
  minimum: number;
  maximum: number;
}): number {
  if (
    !Number.isInteger(args.value) ||
    args.value < args.minimum ||
    args.value > args.maximum
  ) {
    throw new Error(
      `Execution worker ${args.name} must be an integer from ${args.minimum} to ${args.maximum}`,
    );
  }
  return args.value;
}

function executionJobAttributes(args: {
  job: ExecutionJob;
  workerId: string;
}): SpanAttributes {
  return {
    "catamorphic.tenant.id": args.job.tenantId,
    "catamorphic.queue.worker_id": args.workerId,
    "catamorphic.queue.job.id": args.job.id,
    "catamorphic.queue.job.kind": args.job.kind,
    "catamorphic.queue.job.attempt": args.job.attempt,
    "catamorphic.run.id": args.job.workflowRunId,
    "catamorphic.workflow.step.attempt.id":
      args.job.workflowStepAttemptId ?? undefined,
  };
}

function requireLeaseToken(job: ExecutionJob): string {
  if (!job.leaseToken)
    throw new Error(`Execution job '${job.id}' has no lease token`);
  return job.leaseToken;
}

async function abortableDelay(args: {
  milliseconds: number;
  signal: AbortSignal;
}): Promise<void> {
  if (args.signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(() => {
      args.signal.removeEventListener("abort", onAbort);
      resolve();
    }, args.milliseconds);
    args.signal.addEventListener("abort", onAbort, { once: true });
  });
}
