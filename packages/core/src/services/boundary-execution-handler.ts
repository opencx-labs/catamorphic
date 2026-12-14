import type { DB, Json } from "@catamorphic/db";
import type {
  WorkflowCapabilities,
  WorkflowExecutionDescriptor,
} from "@catamorphic/parser";
import type { RuntimeInvocationReceipt } from "@catamorphic/sandbox";
import { MAX_CARRIED_STATE_BYTES } from "@catamorphic/workflow";
import type { Kysely } from "kysely";
import type { Identity } from "../identity.js";
import { ConnectionUnavailableError } from "./connections-service.js";
import type { ExecutionJob } from "./execution-jobs-service.js";
import {
  ExecutionJobDeferredError,
  type ExecutionWorkerService,
} from "./execution-worker-service.js";
import {
  type HostCallFollowers,
  HostCallParkedError,
} from "./host-call-waits.js";
import type {
  RateBucketKey,
  RateLimit,
  RateReservationsService,
} from "./rate-reservations-service.js";
import {
  BoundaryAttemptTimeoutError,
  requireAttemptTime,
  runAbortable,
} from "./run-abortable.js";
import {
  jsonColumn,
  jsonRecord,
  type RunCoordinator,
  stringValue,
  toJson,
} from "./run-coordinator.js";
import type { TenantPoliciesService } from "./tenant-policies-service.js";

/** Backstop only: `resume` wakes parked jobs explicitly. */
const PAUSED_RUN_PARK_MS = 60 * 60 * 1_000;

/** How long one claim of a `host_call_wait` job follows its work. */
const HOST_CALL_FOLLOW_SLICE_MS = 120_000;

interface BoundaryRuntimeContext {
  identity: Identity;
  /**
   * The run's caller (ADR 0055): the identity that triggered it — the
   * run's user with the scope stamped at trigger time. What host calls
   * and the documents surface act as; `identity` stays the run's
   * mechanics identity (tenant, user).
   */
  caller: Identity;
  runId: string;
  allocationId: string | null;
  workflowStepAttemptId: string;
  projectId: string;
  workflowName: string;
  commitSha: string;
  artifactId: string;
  modulePath: string;
  exportName: string;
  stepIndex: number;
  input: Json | null;
  attempt: number;
  status: string;
  rateLimits: readonly RateLimit[];
}

export class BoundaryExecutionHandler {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly deps: {
      coordinator: RunCoordinator;
      worker: ExecutionWorkerService;
      rateReservations: RateReservationsService;
      tenantPolicies: TenantPoliciesService;
      invokeRuntime(args: {
        identity: Identity;
        projectId: string;
        workflowName: string;
        commitSha: string;
        artifactId: string;
        allocationId: string | null;
        invocationId: string;
        kind: "durable-boundary";
        modulePath: string;
        exportName: string;
        stepIndex: number;
        input: unknown;
        attempt: number;
        signal?: AbortSignal;
        deadlineAt: string;
      }): Promise<RuntimeInvocationReceipt>;
      resolveChild(args: {
        identity: Identity;
        projectId: string;
        commitSha: string;
        workflowName: string;
      }): Promise<{
        capabilities: WorkflowCapabilities;
        execution: WorkflowExecutionDescriptor;
        permissions: readonly string[];
        documents: ReadonlyArray<{ path: string; access: "read" | "write" }>;
        displayName?: string;
      }>;
      /**
       * Execute a host call transition (ADR 0055) as the run's caller. The
       * documents capability and the registry's `calls` both live here.
       */
      callHost(args: {
        signal: AbortSignal;
        deadlineAt: string;
        caller: Identity;
        projectId: string;
        runId: string;
        workflowName: string;
        capability: string;
        fn: string;
        args: unknown;
      }): Promise<unknown>;
      callConnection?(args: {
        signal: AbortSignal;
        deadlineAt: string;
        caller: Identity;
        allocationId: string;
        alias: string;
        action: string;
        input: Json;
      }): Promise<Json>;
      /** Follow host calls that outlive their attempt (ADR 0324). */
      hostCallFollowers?: HostCallFollowers;
      parkConnectionCall?(args: {
        caller: Identity;
        projectId: string;
        workflowRunId: string;
        workflowStepAttemptId: string;
        executionJobId: string;
        allocationId: string;
        alias: string;
        connectionId: string;
      }): Promise<string>;
    },
  ) {
    deps.worker.registerHandler({
      kind: "durable_boundary",
      handler: ({ job, signal }) => this.execute({ job, signal }),
    });
    deps.worker.registerHandler({
      kind: "durable_pause_timeout",
      handler: ({ job, signal }) => {
        signal.throwIfAborted();
        return deps.coordinator.resolvePauseTimeout({ job });
      },
    });
    deps.worker.registerHandler({
      kind: "host_call_wait",
      handler: ({ job, signal }) => this.followHostCall({ job, signal }),
    });
  }

  /**
   * One slice of following a host call that outlived its attempt (ADR
   * 0324): its result resolves the step as the call's own; a failure fails
   * the step, whose retry policy applies; anything else follows on.
   */
  private async followHostCall(args: {
    job: ExecutionJob;
    signal: AbortSignal;
  }): Promise<void> {
    const payload = jsonRecord(args.job.payload);
    const pauseId = stringValue(payload.pauseId);
    const waitKey = stringValue(payload.waitKey);
    if (!pauseId || !waitKey) throw new Error("Host call wait job is invalid");
    if (!(await this.deps.coordinator.hostCallWaitOpen({ pauseId }))) return;
    const followers = this.deps.hostCallFollowers;
    const outcome = followers
      ? await followers.follow({
          waitKey,
          signal: args.signal,
          sliceMs: HOST_CALL_FOLLOW_SLICE_MS,
        })
      : {
          status: "failed" as const,
          error: "Nothing on this host follows host calls",
        };
    args.signal.throwIfAborted();
    if (outcome.status === "pending")
      throw new ExecutionJobDeferredError(
        new Date(Date.now() + (outcome.retryAfterMs ?? 0)),
      );
    if (outcome.status === "done") {
      await this.deps.coordinator.resolveHostCallWait({
        job: args.job,
        pauseId,
        output: outcome.output,
      });
      return;
    }
    await this.deps.coordinator.failHostCallWait({
      job: args.job,
      pauseId,
      error: outcome.error,
    });
  }

  private async execute(args: {
    job: ExecutionJob;
    signal: AbortSignal;
  }): Promise<void> {
    const context = await this.loadContext(args.job);
    if (!context || args.signal.aborted) return;
    if (context.status === "paused") {
      // Park rather than poll. A 100ms retry made every job on a paused run
      // spin through claim+release forever — at ~3ms a cycle, 10k paused jobs
      // demanded more database time than exists. `resume` wakes these jobs
      // explicitly, and release re-checks the run for a resume that landed
      // while this job was still leased; the interval is only a backstop.
      throw new ExecutionJobDeferredError(
        new Date(Date.now() + PAUSED_RUN_PARK_MS),
        { parkedForPausedRunId: context.runId },
      );
    }
    const invocationId = `${context.runId}:step:${context.stepIndex}:attempt:${context.attempt}`;
    // Reserved before the sandbox is touched, so a throttled boundary occupies
    // no compute while it waits and consumes no retry attempt.
    await this.reserveRateCapacity({ context, job: args.job });
    if (
      !(await this.deps.coordinator.beginAttempt({
        job: args.job,
        phase: "boundary",
      }))
    ) {
      return;
    }
    // The run has started, or goes on: whoever waits for it looks now.
    this.deps.worker.hintRunMoved();

    const deadlineAt = await this.deps.coordinator.boundaryDeadline({
      job: args.job,
    });
    if (!deadlineAt) return;
    const deadline = new AbortController();
    const timeoutError = new BoundaryAttemptTimeoutError();
    const remaining = Date.parse(deadlineAt) - Date.now();
    if (remaining <= 0) deadline.abort(timeoutError);
    const timer = setTimeout(
      () => deadline.abort(timeoutError),
      Math.max(0, remaining),
    );
    const signal = AbortSignal.any([args.signal, deadline.signal]);
    try {
      signal.throwIfAborted();
      await this.executeAttempt({
        ...args,
        context,
        invocationId,
        deadlineAt,
        signal,
      });
    } catch (error) {
      if (
        signal.reason !== timeoutError &&
        !(error instanceof BoundaryAttemptTimeoutError)
      )
        throw error;
      deadline.abort(timeoutError);
      await this.deps.coordinator.failStep({
        workflowStepAttemptId: context.workflowStepAttemptId,
        job: args.job,
        error: timeoutError.message,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async requireDispatch(args: {
    job: ExecutionJob;
    signal: AbortSignal;
    deadlineAt: string;
  }): Promise<void> {
    requireAttemptTime(args);
    if (!(await this.deps.coordinator.boundaryDeadline({ job: args.job }))) {
      throw new Error(
        "Boundary call lost its active attempt or execution lease",
      );
    }
    requireAttemptTime(args);
  }

  private async executeAttempt(args: {
    job: ExecutionJob;
    signal: AbortSignal;
    context: BoundaryRuntimeContext;
    invocationId: string;
    deadlineAt: string;
  }): Promise<void> {
    const { context, invocationId } = args;
    const receipt: RuntimeInvocationReceipt =
      await this.deps.coordinator.invokeRuntime({
        job: args.job,
        invocationId,
        invoke: () =>
          runAbortable({
            signal: args.signal,
            deadlineAt: args.deadlineAt,
            operation: () =>
              this.deps.invokeRuntime({
                ...context,
                invocationId,
                kind: "durable-boundary",
                // The caller rides beside the input (never inside it — input is
                // author-typed) so the boundary can read `context.caller`.
                input: {
                  value: context.input,
                  caller: {
                    externalUserId: context.caller.externalUserId,
                    ...(context.caller.scope
                      ? { scope: toJson(context.caller.scope) }
                      : {}),
                  },
                },
                signal: args.signal,
                deadlineAt: args.deadlineAt,
              }),
          }),
      });
    requireAttemptTime(args);
    if (receipt.terminal.status === "rate_limited") {
      // The provider is the authority on its own limits, so its answer blocks
      // every workflow sharing these buckets, not just this run.
      const retryAt = await this.applyRemoteBackpressure({
        context,
        retryAfterMs: receipt.terminal.retryAfterMs,
      });
      // The attempt row stays 'running', which beginAttempt re-accepts when the
      // job is redelivered, so the boundary resumes without burning an attempt.
      throw new ExecutionJobDeferredError(retryAt);
    }
    if (receipt.terminal.status !== "completed") {
      await this.deps.coordinator.failStep({
        workflowStepAttemptId: context.workflowStepAttemptId,
        job: args.job,
        error:
          "error" in receipt.terminal
            ? receipt.terminal.error
            : "Boundary invocation did not complete",
      });
      return;
    }
    const result = jsonRecord(receipt.terminal.result);
    // State rides with the call (ADR 0260); refuse it before the call runs,
    // so nothing is done that its step could not then record.
    const carriedBytes = stateBytes(jsonRecord(result.transition));
    if (carriedBytes > MAX_CARRIED_STATE_BYTES) {
      await this.deps.coordinator.failStep({
        workflowStepAttemptId: context.workflowStepAttemptId,
        job: args.job,
        error: `A call's state is ${carriedBytes} bytes; at most ${MAX_CARRIED_STATE_BYTES} ride with it`,
        retryRefused: "a call's state is too large to carry",
      });
      return;
    }
    if (result.type === "completed") {
      await this.deps.coordinator.completeStep({
        workflowStepAttemptId: context.workflowStepAttemptId,
        job: args.job,
        output: toJson(result.output),
      });
      return;
    }
    if (result.type === "pause") {
      await this.deps.coordinator.suspendForPause({
        workflowStepAttemptId: context.workflowStepAttemptId,
        job: args.job,
        transition: jsonRecord(result.transition),
      });
      return;
    }
    if (result.type === "child_workflow") {
      const transition = jsonRecord(result.transition);
      const workflow = jsonRecord(transition.workflow);
      const workflowName =
        stringValue(workflow.exportName) ?? stringValue(workflow.workflowName);
      if (!workflowName) {
        await this.deps.coordinator.failStep({
          workflowStepAttemptId: context.workflowStepAttemptId,
          job: args.job,
          error: "Child workflow target metadata is missing",
        });
        return;
      }
      const child = await this.deps.resolveChild({
        identity: context.identity,
        projectId: context.projectId,
        commitSha: context.commitSha,
        workflowName,
      });
      requireAttemptTime(args);
      await this.deps.coordinator.suspendForChild({
        workflowStepAttemptId: context.workflowStepAttemptId,
        job: args.job,
        child: {
          workflowName,
          capabilities: child.capabilities,
          execution: child.execution,
          permissions: child.permissions,
          documents: child.documents,
          ...(child.displayName ? { displayName: child.displayName } : {}),
          input: toJson(transition.input),
        },
        ...(transition.statePresent === true
          ? { state: { value: toJson(transition.state ?? null) } }
          : {}),
      });
      return;
    }
    if (result.type === "host_call") {
      const transition = jsonRecord(result.transition);
      const capability = stringValue(transition.capability);
      const fn = stringValue(transition.fn);
      if (!capability || !fn) {
        await this.deps.coordinator.failStep({
          workflowStepAttemptId: context.workflowStepAttemptId,
          job: args.job,
          error: "Host call transition is missing its capability or function",
        });
        return;
      }
      // Executed here, as the caller, and recorded as this step's output —
      // the next step receives it as input, like a child workflow's result.
      // A throw fails the step; the step's retry policy re-runs the call.
      let output: unknown;
      try {
        await this.requireDispatch(args);
        output = await runAbortable({
          signal: args.signal,
          deadlineAt: args.deadlineAt,
          operation: () =>
            this.deps.callHost({
              signal: args.signal,
              deadlineAt: args.deadlineAt,
              caller: context.caller,
              projectId: context.projectId,
              runId: context.runId,
              workflowName: context.workflowName,
              capability,
              fn,
              args: transition.args,
            }),
        });
      } catch (error) {
        requireAttemptTime(args);
        // Work that outlives the attempt: the step waits for it, holding
        // none of the run's capacity (ADR 0324).
        if (error instanceof HostCallParkedError) {
          await this.deps.coordinator.suspendForHostCall({
            workflowStepAttemptId: context.workflowStepAttemptId,
            job: args.job,
            transition,
            waitKey: error.waitKey,
          });
          return;
        }
        await this.deps.coordinator.failStep({
          workflowStepAttemptId: context.workflowStepAttemptId,
          job: args.job,
          error: `Host call ${capability}.${fn} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
        return;
      }
      requireAttemptTime(args);
      await this.deps.coordinator.completeStep({
        workflowStepAttemptId: context.workflowStepAttemptId,
        job: args.job,
        output: carried({
          transition,
          output: toJson(output === undefined ? null : output),
        }),
      });
      return;
    }
    if (result.type === "connection_call") {
      const transition = jsonRecord(result.transition);
      const alias = stringValue(transition.alias);
      const action = stringValue(transition.action);
      if (
        !alias ||
        !action ||
        !context.allocationId ||
        !this.deps.callConnection
      ) {
        await this.deps.coordinator.failStep({
          workflowStepAttemptId: context.workflowStepAttemptId,
          job: args.job,
          error: "Connection call is unavailable or malformed",
        });
        return;
      }
      const allocationId = context.allocationId;
      const callConnection = this.deps.callConnection;
      try {
        await this.requireDispatch(args);
        const output = await runAbortable({
          signal: args.signal,
          deadlineAt: args.deadlineAt,
          operation: () =>
            callConnection({
              signal: args.signal,
              deadlineAt: args.deadlineAt,
              caller: context.caller,
              allocationId,
              alias,
              action,
              input: toJson(transition.args),
            }),
        });
        requireAttemptTime(args);
        await this.deps.coordinator.completeStep({
          workflowStepAttemptId: context.workflowStepAttemptId,
          job: args.job,
          output: carried({ transition, output }),
        });
      } catch (error) {
        requireAttemptTime(args);
        if (
          error instanceof ConnectionUnavailableError &&
          error.connectionId &&
          this.deps.parkConnectionCall
        ) {
          const requirementId = await this.deps.parkConnectionCall({
            caller: context.caller,
            projectId: context.projectId,
            workflowRunId: context.runId,
            workflowStepAttemptId: context.workflowStepAttemptId,
            executionJobId: args.job.id,
            allocationId: context.allocationId,
            alias,
            connectionId: error.connectionId,
          });
          throw new ExecutionJobDeferredError(
            new Date(Date.now() + PAUSED_RUN_PARK_MS),
            { parkedForConnectionRequirementId: requirementId },
          );
        }
        await this.deps.coordinator.failStep({
          workflowStepAttemptId: context.workflowStepAttemptId,
          job: args.job,
          error: `Connection call ${alias}.${action} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      }
      return;
    }
    await this.deps.coordinator.failStep({
      workflowStepAttemptId: context.workflowStepAttemptId,
      job: args.job,
      error: "Boundary returned an invalid result",
    });
  }

  private async reserveRateCapacity(args: {
    context: BoundaryRuntimeContext;
    job: ExecutionJob;
  }): Promise<void> {
    if (args.context.rateLimits.length === 0) return;
    const limits = await this.deps.tenantPolicies.applyRateOverrides({
      tenantId: args.context.identity.tenantId,
      limits: args.context.rateLimits,
    });
    const reservation = await this.deps.rateReservations.reserve({
      tenantId: args.context.identity.tenantId,
      limits,
    });
    if (!reservation.reserved) {
      await this.recordRateBlock({
        workflowStepAttemptId: args.context.workflowStepAttemptId,
        blockedUntil: reservation.retryAt,
        keys: reservation.blockedBy,
      });
      throw new ExecutionJobDeferredError(reservation.retryAt);
    }
    await this.recordRateBlock({
      workflowStepAttemptId: args.context.workflowStepAttemptId,
      blockedUntil: null,
      keys: null,
    });
  }

  private async applyRemoteBackpressure(args: {
    context: BoundaryRuntimeContext;
    retryAfterMs: number;
  }): Promise<Date> {
    const keys = args.context.rateLimits.map((limit) => limit.key);
    if (keys.length === 0) {
      return new Date(Date.now() + args.retryAfterMs);
    }
    const blockedUntil = await this.deps.rateReservations.applyRetryAfter({
      tenantId: args.context.identity.tenantId,
      keys,
      retryAfterMs: args.retryAfterMs,
    });
    await this.recordRateBlock({
      workflowStepAttemptId: args.context.workflowStepAttemptId,
      blockedUntil,
      keys,
    });
    return blockedUntil;
  }

  private async recordRateBlock(args: {
    workflowStepAttemptId: string;
    blockedUntil: Date | null;
    keys: readonly RateBucketKey[] | null;
  }): Promise<void> {
    await this.db
      .updateTable("workflow_step_attempts")
      .set({
        rate_blocked_until: args.blockedUntil,
        rate_blocked_keys: args.keys ? jsonColumn(toJson(args.keys)) : null,
        updated_at: new Date(),
      })
      .where("id", "=", args.workflowStepAttemptId)
      .execute();
  }

  private async loadContext(
    job: ExecutionJob,
  ): Promise<BoundaryRuntimeContext | null> {
    if (!job.workflowStepAttemptId) return null;
    const row = await this.db
      .selectFrom("workflow_step_attempts")
      .innerJoin(
        "workflow_runs",
        "workflow_runs.id",
        "workflow_step_attempts.run_id",
      )
      .innerJoin("projects", "projects.id", "workflow_runs.project_id")
      .innerJoin(
        "deployment_artifacts",
        "deployment_artifacts.id",
        "workflow_runs.deployment_artifact_id",
      )
      .innerJoin(
        "workflow_run_states",
        "workflow_run_states.run_id",
        "workflow_runs.id",
      )
      .where("workflow_step_attempts.id", "=", job.workflowStepAttemptId)
      .where("workflow_runs.id", "=", job.workflowRunId)
      .where("projects.tenant_id", "=", job.tenantId)
      .select([
        "workflow_runs.id as run_id",
        "workflow_runs.project_id",
        "workflow_runs.workflow_name",
        "workflow_runs.external_user_id",
        "workflow_runs.caller_scope",
        "workflow_runs.caller_execution_scope",
        "workflow_runs.caller_connection_scope",
        "workflow_runs.caller_project_permissions",
        "workflow_runs.allocation_id",
        "workflow_runs.status",
        "workflow_runs.deployment_artifact_id",
        "deployment_artifacts.commit_sha",
        "projects.tenant_id",
        "workflow_step_attempts.id as workflow_step_attempt_id",
        "workflow_step_attempts.step_index",
        "workflow_step_attempts.input",
        "workflow_step_attempts.attempt",
        "workflow_step_attempts.policy",
        "workflow_run_states.execution_plan",
      ])
      .executeTakeFirst();
    if (!row?.external_user_id || !row.deployment_artifact_id) return null;
    const plan = jsonRecord(row.execution_plan);
    const target = jsonRecord(plan.exportTarget);
    const modulePath = stringValue(target.modulePath);
    const exportName = stringValue(target.exportName);
    if (!modulePath || !exportName)
      throw new Error("Execution target is invalid");
    const identity: Identity = {
      tenantId: row.tenant_id,
      externalUserId: row.external_user_id,
    };
    return {
      identity,
      caller: {
        ...identity,
        ...(Array.isArray(row.caller_scope)
          ? { scope: row.caller_scope as unknown as Identity["scope"] }
          : {}),
        ...(Array.isArray(row.caller_execution_scope)
          ? {
              executionScope:
                row.caller_execution_scope as unknown as Identity["executionScope"],
            }
          : {}),
        ...(Array.isArray(row.caller_connection_scope)
          ? {
              connectionScope:
                row.caller_connection_scope as unknown as Identity["connectionScope"],
            }
          : {}),
        // What the caller held of the workflow's declared permissions.
        ...(Array.isArray(row.caller_project_permissions)
          ? {
              projectPermissions:
                row.caller_project_permissions as unknown as Identity["projectPermissions"],
            }
          : {}),
      },
      runId: row.run_id,
      allocationId: row.allocation_id,
      workflowStepAttemptId: row.workflow_step_attempt_id,
      projectId: row.project_id,
      workflowName: row.workflow_name,
      commitSha: row.commit_sha,
      artifactId: row.deployment_artifact_id,
      modulePath,
      exportName,
      stepIndex: row.step_index,
      input: row.input,
      attempt: row.attempt,
      status: row.status,
      rateLimits: readRateLimits(row.policy),
    };
  }
}

function readRateLimits(policy: Json): readonly RateLimit[] {
  const value = jsonRecord(policy).rateLimits;
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const limit = jsonRecord(entry);
    const globalKey = stringValue(limit.globalKey);
    if (
      !globalKey ||
      typeof limit.capacity !== "number" ||
      typeof limit.refillRatePerSecond !== "number"
    ) {
      return [];
    }
    const partitionKey = stringValue(limit.partitionKey);
    return [
      {
        key: {
          globalKey,
          ...(partitionKey ? { partitionKey } : {}),
        },
        capacity: limit.capacity,
        refillRatePerSecond: limit.refillRatePerSecond,
        ...(typeof limit.cost === "number" ? { cost: limit.cost } : {}),
      },
    ];
  });
}

/**
 * A call's result as the next step receives it (ADR 0260): beside the
 * state the boundary handed the call, or alone when it handed none.
 */
function carried(args: {
  transition: Record<string, unknown>;
  output: Json;
}): Json {
  return args.transition.statePresent === true
    ? toJson({ result: args.output, state: args.transition.state ?? null })
    : args.output;
}

/** The size of the state a transition carries, serialized; 0 without. */
function stateBytes(transition: Record<string, unknown>): number {
  return transition.statePresent === true
    ? Buffer.byteLength(JSON.stringify(transition.state ?? null) ?? "null")
    : 0;
}
