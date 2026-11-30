import { getTracer, withSpan } from "@catamorphic/otel";
import { EXECUTION_TRANSFORM_VERSION } from "@catamorphic/parser";
import type { SandboxResources } from "@catamorphic/sandbox";
import {
  DEPLOYMENT_RUNTIME_VERSION,
  type DeploymentRuntime,
  type DeploymentRuntimeStatus,
  type PreparedDeploymentProvider,
  preparedDeploymentKey,
  type RunPluginPayload,
  removeWorkflowPackageDependency,
  type SandboxProvider,
  uploadPluginPayloads,
  WORKFLOW_PACKAGE_NAME,
} from "@catamorphic/sandbox";
import {
  hasProjectLockfile,
  PROJECT_WORKFLOWS_PACKAGE_PATH,
  PROJECT_WORKSPACE_ROOT,
} from "@catamorphic/workflow/project-layout";
import type {
  DeploymentArtifact,
  DeploymentArtifactsService,
} from "./deployment-artifacts-service.js";
import type {
  DeploymentRuntimeRecord,
  DeploymentRuntimeRecordStatus,
  DeploymentRuntimeStore,
} from "./deployment-runtime-store.js";
import { uploadWorkspace } from "./workspace-upload.js";

const tracer = getTracer("@catamorphic/core");

/**
 * The deployment could not be prepared: its dependencies did not install,
 * or its files could not be protected. Retrying the job cannot fix that,
 * so the step fails with this message (its retry policy still applies).
 */
export class DeploymentPreparationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeploymentPreparationError";
  }
}

export class DeploymentRuntimeNotSupportedError extends Error {
  constructor() {
    super("Sandbox provider does not support deployment runtimes");
    this.name = "DeploymentRuntimeNotSupportedError";
  }
}

export interface DeploymentRuntimeHealthResult {
  examined: number;
  healthy: number;
  starting: number;
  stopped: number;
  failed: number;
  activeInvocations: number;
  queuedInvocations: number;
  maxConcurrency: number;
}

export interface DeploymentRuntimeRetirementResult {
  examined: number;
  retired: number;
  skippedPinned: number;
  failed: number;
}

export interface DeploymentRuntimeCleanupResult {
  examined: number;
  destroyed: number;
  retiredArtifacts: number;
  skippedPinned: number;
  failed: number;
}

/**
 * How a runtime's sandbox came to hold its deployment (ADR 0365):
 * `runtime`, the scope's runtime was found and started again; `installed`,
 * a new sandbox installed the deployment in place; `prepared`, this start
 * prepared the machine's copy and then started from it; `copy`, it started
 * from a copy the machine already held.
 */
export type DeploymentStart = "runtime" | "installed" | "prepared" | "copy";

/**
 * Start a scope's sandboxes from the machine's prepared copy of each
 * deployment (ADR 0365), where the provider keeps them.
 */
export interface PreparedDeploymentScope {
  /** The machine whose copies these are; it names a preparation's claim. */
  machine: string;
  /**
   * What the scope's sandboxes boot (an Environment's image): an install's
   * native builds belong to it, so each has a copy of its own.
   */
  variant?: string;
  /**
   * Remove the scope's sandbox so that its next create makes a new one: a
   * sandbox that prepared a copy runs nothing afterwards.
   */
  replaceSandbox(args: { sandboxId: string }): Promise<void>;
}

export class DeploymentRuntimeService {
  constructor(
    private readonly store: DeploymentRuntimeStore,
    private readonly deps: {
      provider: SandboxProvider;
      resources?: SandboxResources;
      artifacts: Pick<DeploymentArtifactsService, "markStatus" | "verify">;
      maxConcurrency?: number;
      autoStopMinutes?: number;
      now?: () => Date;
      /**
       * Absent, every new sandbox installs its deployment in place, as a
       * scope whose one runtime every run shares does.
       */
      prepared?: PreparedDeploymentScope;
      /** One line per start that made a sandbox, for the machine's log. */
      log?: (line: string) => void;
    },
  ) {}

  async ensure(args: {
    projectId: string;
    artifact: DeploymentArtifact;
    files: Record<string, string>;
    plugins?: readonly RunPluginPayload[];
  }): Promise<DeploymentRuntime> {
    const runtimeProvider = this.deps.provider.deploymentRuntime;
    if (!runtimeProvider) throw new DeploymentRuntimeNotSupportedError();
    if (
      !(await this.deps.artifacts.verify({
        artifact: args.artifact,
        projectId: args.projectId,
        commitSha: args.artifact.commitSha,
        files: args.files,
        plugins: args.plugins,
      })) ||
      args.artifact.transformVersion !== EXECUTION_TRANSFORM_VERSION ||
      args.artifact.runtimeVersion !== DEPLOYMENT_RUNTIME_VERSION
    ) {
      throw new DeploymentPreparationError(
        `Deployment artifact '${args.artifact.id}' uses incompatible transform or runtime versions`,
      );
    }

    return withSpan(
      {
        tracer,
        name: "deployment_runtime.ensure",
        attributes: {
          "catamorphic.project.id": args.projectId,
          "catamorphic.deployment_artifact.id": args.artifact.id,
        },
      },
      async (span) => {
        return this.store.withArtifactLock({
          artifactId: args.artifact.id,
          operation: async ({ signal }) => {
            const existing = await this.store.findReusable({
              artifactId: args.artifact.id,
            });
            const projectDirectory = `${this.deps.provider.workspaceRoot}/deployments/${args.artifact.id}/project`;
            const copies = this.deps.provider.preparedDeployments;
            const scope = this.deps.prepared;
            const beganAt = performance.now();
            // Made here, a sandbox is this call's to remove when it fails.
            let made: { sandboxId: string; start: DeploymentStart } | undefined;

            try {
              if (existing) {
                await this.deps.provider.startSandbox(existing.sandboxId);
              } else {
                await this.deps.artifacts.markStatus({
                  artifactId: args.artifact.id,
                  status: "building",
                });
                made =
                  copies && scope
                    ? await this.startFromCopy({
                        ...args,
                        copies,
                        scope,
                        projectDirectory,
                        signal,
                      })
                    : await this.installInPlace({ ...args, projectDirectory });
              }
              const sandboxId = existing?.sandboxId ?? made?.sandboxId;
              if (!sandboxId)
                throw new Error("The deployment's sandbox was not made");
              const start: DeploymentStart = made?.start ?? "runtime";
              const heldAt = performance.now();

              const runtime = await runtimeProvider.ensureRuntime({
                sandboxId,
                deploymentArtifactId: args.artifact.id,
                artifactDigest: args.artifact.artifactDigest,
                transformVersion: args.artifact.transformVersion,
                runtimeVersion: args.artifact.runtimeVersion,
                workingDirectory: projectDirectory,
                maxConcurrency: this.deps.maxConcurrency ?? 4,
              });
              if (existing) {
                const now = this.now();
                await this.store.update({
                  runtimeId: existing.id,
                  providerId: runtime.runtimeId,
                  status: "ready",
                  heartbeatAt: now,
                  usedAt: now,
                });
              } else {
                // Another replica took over the creation: this sandbox is
                // destroyed below instead of recorded beside its runtime.
                signal.throwIfAborted();
                const replicaIndex = 0;
                await this.store.insert({
                  artifactId: args.artifact.id,
                  sandboxId,
                  providerId: runtime.runtimeId,
                  replicaIndex,
                  generation: await this.store.nextGeneration({
                    artifactId: args.artifact.id,
                    replicaIndex,
                  }),
                  status: "ready",
                  heartbeatAt: this.now(),
                });
              }
              await this.deps.artifacts.markStatus({
                artifactId: args.artifact.id,
                status: "ready",
              });
              span.setAttribute("catamorphic.sandbox.id", sandboxId);
              span.setAttribute("catamorphic.runtime.id", runtime.runtimeId);
              span.setAttribute("catamorphic.deployment.start", start);
              if (made) {
                const sandboxMs = Math.round(heldAt - beganAt);
                const runtimeMs = Math.round(performance.now() - heldAt);
                span.setAttribute(
                  "catamorphic.deployment.sandbox_ms",
                  sandboxMs,
                );
                span.setAttribute(
                  "catamorphic.deployment.runtime_ms",
                  runtimeMs,
                );
                this.deps.log?.(
                  `Deployment ${args.artifact.id} ${START_WORDS[start]} in ${sandboxMs} ms; its runtime started in ${runtimeMs} ms`,
                );
              }
              return runtime;
            } catch (error) {
              const sandboxId = made?.sandboxId;
              // Another replica took over this creation: its outcome is
              // theirs to record. Only this replica's sandbox goes.
              if (signal.aborted) {
                if (sandboxId)
                  await this.deps.provider
                    .destroySandbox(sandboxId)
                    .catch(() => {});
                throw error;
              }
              await this.deps.artifacts.markStatus({
                artifactId: args.artifact.id,
                status: "failed",
              });
              if (existing) {
                await this.store.update({
                  runtimeId: existing.id,
                  status: "failed",
                });
              } else if (sandboxId) {
                await this.deps.provider
                  .destroySandbox(sandboxId)
                  .catch(() => {});
              }
              throw error;
            }
          },
        });
      },
    );
  }

  private createSandbox(args: {
    projectId: string;
    artifact: DeploymentArtifact;
    preparedDeployment?: {
      key: string;
      path: string;
      mode: "prepare" | "start";
    };
  }) {
    return this.deps.provider.createSandbox({
      language: "typescript",
      resources: this.deps.resources,
      autoStopInterval: this.deps.autoStopMinutes ?? 15,
      labels: {
        purpose: "deployment-runtime",
        projectId: args.projectId,
        deploymentArtifactId: args.artifact.id,
        artifactDigest: args.artifact.artifactDigest,
        transformVersion: args.artifact.transformVersion,
        runtimeVersion: args.artifact.runtimeVersion,
      },
      ...(args.preparedDeployment
        ? { preparedDeployment: args.preparedDeployment }
        : {}),
    });
  }

  /** A new sandbox that installs the deployment where it will run. */
  private async installInPlace(args: {
    projectId: string;
    artifact: DeploymentArtifact;
    files: Record<string, string>;
    plugins?: readonly RunPluginPayload[];
    projectDirectory: string;
  }): Promise<{ sandboxId: string; start: DeploymentStart }> {
    const sandboxId = (await this.createSandbox(args)).providerId;
    try {
      await this.materialize({ ...args, sandboxId });
    } catch (error) {
      await this.deps.provider.destroySandbox(sandboxId).catch(() => {});
      throw error;
    }
    return { sandboxId, start: "installed" };
  }

  /**
   * A new sandbox that starts from the machine's prepared copy of the
   * deployment (ADR 0365), preparing it first when the machine has none.
   * One preparation per machine and copy at a time: a second start waits
   * for the first and then finds its copy. The sandbox that installs seals
   * the copy and is replaced, so every run, the first included, executes
   * from the sealed copy in a sandbox where nothing else ran. A
   * preparation that fails seals nothing, and the next start prepares
   * again.
   */
  private async startFromCopy(args: {
    projectId: string;
    artifact: DeploymentArtifact;
    files: Record<string, string>;
    plugins?: readonly RunPluginPayload[];
    projectDirectory: string;
    copies: PreparedDeploymentProvider;
    scope: PreparedDeploymentScope;
    signal: AbortSignal;
  }): Promise<{ sandboxId: string; start: DeploymentStart }> {
    const { copies, scope } = args;
    const key = preparedDeploymentKey({
      deploymentArtifactId: args.artifact.id,
      artifactDigest: args.artifact.artifactDigest,
      transformVersion: args.artifact.transformVersion,
      runtimeVersion: args.artifact.runtimeVersion,
      ...(scope.variant ? { variant: scope.variant } : {}),
    });
    const attributes = {
      "catamorphic.project.id": args.projectId,
      "catamorphic.deployment_artifact.id": args.artifact.id,
      "catamorphic.deployment.prepared_key": key,
      "catamorphic.deployment.machine": scope.machine,
    };
    const start = (): Promise<string | undefined> =>
      withSpan(
        { tracer, name: "deployment_runtime.start_from_copy", attributes },
        async (span) => {
          if (!(await copies.has({ key }))) {
            span.setAttribute("catamorphic.deployment.copy", "absent");
            return undefined;
          }
          const handle = await this.createSandbox({
            ...args,
            preparedDeployment: {
              key,
              path: args.projectDirectory,
              mode: "start",
            },
          });
          if (handle.preparedDeployment === "started") {
            span.setAttribute("catamorphic.deployment.copy", "started");
            return handle.providerId;
          }
          // The machine lost its copy between the look and the create.
          span.setAttribute("catamorphic.deployment.copy", "absent");
          await scope.replaceSandbox({ sandboxId: handle.providerId });
          return undefined;
        },
      );
    const prepare = (lock: { signal: AbortSignal }): Promise<void> =>
      withSpan(
        { tracer, name: "deployment_runtime.prepare", attributes },
        async () => {
          const preparing = await this.createSandbox({
            ...args,
            preparedDeployment: {
              key,
              path: args.projectDirectory,
              mode: "prepare",
            },
          });
          try {
            await this.materialize({
              ...args,
              sandboxId: preparing.providerId,
            });
            // A claim that moved on is another start's to seal.
            lock.signal.throwIfAborted();
            args.signal.throwIfAborted();
            await copies.seal({
              sandboxId: preparing.providerId,
              deploymentArtifactId: args.artifact.id,
            });
          } catch (error) {
            await scope
              .replaceSandbox({ sandboxId: preparing.providerId })
              .catch(() => {});
            throw error;
          }
          await scope.replaceSandbox({ sandboxId: preparing.providerId });
        },
      );
    // The claim covers the install alone. Every start makes its own
    // sandbox outside it, so the starts that waited for one preparation
    // make theirs together, not one after another. A copy that went
    // between its preparation and a start's sandbox is prepared again.
    let prepared = false;
    for (let round = 1; ; round += 1) {
      const sandboxId = await start();
      if (sandboxId)
        return { sandboxId, start: prepared ? "prepared" : "copy" };
      // The last look found nothing either: no install that no start
      // would follow.
      if (round === START_ROUNDS) break;
      const preparedNow = await this.store.withPreparationLock({
        machine: scope.machine,
        key,
        operation: async (lock) => {
          // Another start prepared it while this one waited.
          if (await copies.has({ key })) return false;
          await prepare(lock);
          return true;
        },
      });
      prepared = prepared || preparedNow;
    }
    throw new DeploymentPreparationError(
      "The deployment was prepared on this machine, but no sandbox could start from its copy",
    );
  }

  async cancel(args: {
    artifactId: string;
    invocationId: string;
  }): Promise<void> {
    const runtimeProvider = this.deps.provider.deploymentRuntime;
    if (!runtimeProvider) throw new DeploymentRuntimeNotSupportedError();
    const providerId = await this.store.findReadyProviderId({
      artifactId: args.artifactId,
    });
    if (!providerId) return;
    await runtimeProvider.cancel({
      runtimeId: providerId,
      invocationId: args.invocationId,
    });
  }

  async reconcileHealth(
    args: { limit?: number } = {},
  ): Promise<DeploymentRuntimeHealthResult> {
    const runtimeProvider = this.deps.provider.deploymentRuntime;
    if (!runtimeProvider) throw new DeploymentRuntimeNotSupportedError();
    const limit = boundedLimit(args.limit);

    return withSpan(
      {
        tracer,
        name: "deployment_runtime.reconcile_health",
        attributes: { "catamorphic.runtime.reconcile_limit": limit },
      },
      async (span) => {
        const candidates = await this.store.listHealthCandidates({ limit });
        const outcomes = await Promise.all(
          candidates.map(async (runtime): Promise<HealthOutcome> => {
            try {
              const health = readProviderHealth(
                await runtimeProvider.getHealth({
                  runtimeId: runtime.providerId,
                }),
              );
              const status = runtimeRecordStatus(health.runtimeStatus);
              const now = this.now();
              await this.store.update({
                runtimeId: runtime.id,
                status,
                heartbeatAt: now,
                usedAt:
                  health.activeInvocations + health.queuedInvocations > 0
                    ? now
                    : undefined,
              });
              return {
                status: health.runtimeStatus,
                activeInvocations: health.activeInvocations,
                queuedInvocations: health.queuedInvocations,
                maxConcurrency: health.maxConcurrency,
              };
            } catch {
              await this.store.update({
                runtimeId: runtime.id,
                status: "failed",
              });
              return {
                status: "error",
                activeInvocations: 0,
                queuedInvocations: 0,
                maxConcurrency: 0,
              };
            }
          }),
        );
        const result = outcomes.reduce<DeploymentRuntimeHealthResult>(
          (summary, outcome) => ({
            examined: summary.examined + 1,
            healthy: summary.healthy + (outcome.status === "healthy" ? 1 : 0),
            starting:
              summary.starting + (outcome.status === "starting" ? 1 : 0),
            stopped: summary.stopped + (outcome.status === "stopped" ? 1 : 0),
            failed: summary.failed + (outcome.status === "error" ? 1 : 0),
            activeInvocations:
              summary.activeInvocations + outcome.activeInvocations,
            queuedInvocations:
              summary.queuedInvocations + outcome.queuedInvocations,
            maxConcurrency: summary.maxConcurrency + outcome.maxConcurrency,
          }),
          emptyHealthResult(),
        );
        span.setAttribute(
          "catamorphic.runtime.reconciled_count",
          result.examined,
        );
        span.setAttribute("catamorphic.runtime.healthy_count", result.healthy);
        span.setAttribute(
          "catamorphic.runtime.active_invocations",
          result.activeInvocations,
        );
        span.setAttribute(
          "catamorphic.runtime.queued_invocations",
          result.queuedInvocations,
        );
        span.setAttribute(
          "catamorphic.runtime.max_concurrency",
          result.maxConcurrency,
        );
        return result;
      },
    );
  }

  async retireIdle(args: {
    idleBefore: Date;
    limit?: number;
  }): Promise<DeploymentRuntimeRetirementResult> {
    const limit = boundedLimit(args.limit);
    return withSpan(
      {
        tracer,
        name: "deployment_runtime.retire_idle",
        attributes: {
          "catamorphic.runtime.retire_limit": limit,
          "catamorphic.runtime.idle_before": args.idleBefore.toISOString(),
        },
      },
      async (span) => {
        const candidates = await this.store.listIdleCandidates({
          idleBefore: args.idleBefore,
          limit,
        });
        const outcomes = await Promise.all(
          candidates.map((runtime) => this.retireRuntime({ runtime })),
        );
        const result = outcomes.reduce<DeploymentRuntimeRetirementResult>(
          (summary, outcome) => ({
            examined: summary.examined + 1,
            retired: summary.retired + (outcome === "retired" ? 1 : 0),
            skippedPinned:
              summary.skippedPinned + (outcome === "pinned" ? 1 : 0),
            failed: summary.failed + (outcome === "failed" ? 1 : 0),
          }),
          { examined: 0, retired: 0, skippedPinned: 0, failed: 0 },
        );
        span.setAttribute("catamorphic.runtime.retired_count", result.retired);
        span.setAttribute(
          "catamorphic.runtime.pinned_count",
          result.skippedPinned,
        );
        span.setAttribute("catamorphic.runtime.failed_count", result.failed);
        return result;
      },
    );
  }

  async cleanupOldArtifacts(args: {
    lastUsedBefore: Date;
    limit?: number;
  }): Promise<DeploymentRuntimeCleanupResult> {
    const limit = boundedLimit(args.limit);
    return withSpan(
      {
        tracer,
        name: "deployment_runtime.cleanup_old_artifacts",
        attributes: {
          "catamorphic.runtime.cleanup_limit": limit,
          "catamorphic.deployment_artifact.last_used_before":
            args.lastUsedBefore.toISOString(),
        },
      },
      async (span) => {
        const candidates = await this.store.listOldArtifactCandidates({
          lastUsedBefore: args.lastUsedBefore,
          limit,
        });
        const outcomes = await Promise.all(
          candidates.map((runtime) => this.cleanupRuntime({ runtime })),
        );
        const result = outcomes.reduce<DeploymentRuntimeCleanupResult>(
          (summary, outcome) => ({
            examined: summary.examined + 1,
            destroyed:
              summary.destroyed + (outcome.status === "destroyed" ? 1 : 0),
            retiredArtifacts:
              summary.retiredArtifacts + (outcome.retiredArtifact ? 1 : 0),
            skippedPinned:
              summary.skippedPinned + (outcome.status === "pinned" ? 1 : 0),
            failed: summary.failed + (outcome.status === "failed" ? 1 : 0),
          }),
          {
            examined: 0,
            destroyed: 0,
            retiredArtifacts: 0,
            skippedPinned: 0,
            failed: 0,
          },
        );
        span.setAttribute(
          "catamorphic.runtime.destroyed_count",
          result.destroyed,
        );
        span.setAttribute(
          "catamorphic.deployment_artifact.retired_count",
          result.retiredArtifacts,
        );
        span.setAttribute(
          "catamorphic.runtime.pinned_count",
          result.skippedPinned,
        );
        span.setAttribute("catamorphic.runtime.failed_count", result.failed);
        return result;
      },
    );
  }

  private async retireRuntime(args: {
    runtime: DeploymentRuntimeRecord;
  }): Promise<RetirementOutcome> {
    if (
      await this.store.hasPinnedWork({ artifactId: args.runtime.artifactId })
    ) {
      return "pinned";
    }
    const claimed = await this.store.claim({
      runtimeId: args.runtime.id,
      expectedStatus: args.runtime.status,
    });
    if (!claimed) return "failed";

    try {
      if (
        await this.store.hasPinnedWork({ artifactId: args.runtime.artifactId })
      ) {
        await this.store.update({
          runtimeId: args.runtime.id,
          status: args.runtime.status,
        });
        return "pinned";
      }
      await this.deps.provider.stopSandbox(args.runtime.sandboxId);
      await this.store.update({
        runtimeId: args.runtime.id,
        status: "stopped",
      });
      return "retired";
    } catch {
      await this.store.update({
        runtimeId: args.runtime.id,
        status: "failed",
      });
      return "failed";
    }
  }

  private async cleanupRuntime(args: {
    runtime: DeploymentRuntimeRecord;
  }): Promise<CleanupOutcome> {
    if (
      await this.store.hasPinnedWork({ artifactId: args.runtime.artifactId })
    ) {
      return { status: "pinned", retiredArtifact: false };
    }
    const claimed = await this.store.claim({
      runtimeId: args.runtime.id,
      expectedStatus: args.runtime.status,
    });
    if (!claimed) return { status: "failed", retiredArtifact: false };

    try {
      if (
        await this.store.hasPinnedWork({ artifactId: args.runtime.artifactId })
      ) {
        await this.store.update({
          runtimeId: args.runtime.id,
          status: args.runtime.status,
        });
        return { status: "pinned", retiredArtifact: false };
      }
      await this.deps.provider.destroySandbox(args.runtime.sandboxId);
      const deleted = await this.store.deleteClaimed({
        runtimeId: args.runtime.id,
      });
      if (!deleted) {
        await this.store.update({
          runtimeId: args.runtime.id,
          status: "failed",
        });
        return { status: "failed", retiredArtifact: false };
      }
      const retiredArtifact = await this.store.retireArtifactIfUnused({
        artifactId: args.runtime.artifactId,
      });
      // A retired deployment's copy leaves this machine with it (ADR
      // 0365); other machines' copies go when their cleanup finds them
      // unused.
      if (retiredArtifact)
        await this.deps.provider.preparedDeployments
          ?.remove({ deploymentArtifactId: args.runtime.artifactId })
          .catch(() => {});
      return { status: "destroyed", retiredArtifact };
    } catch {
      await this.store.update({
        runtimeId: args.runtime.id,
        status: "failed",
      });
      return { status: "failed", retiredArtifact: false };
    }
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private async materialize(args: {
    sandboxId: string;
    projectDirectory: string;
    files: Record<string, string>;
    plugins?: readonly RunPluginPayload[];
  }): Promise<void> {
    // Materialize the verified capability snapshot, never the imported repository.
    await uploadWorkspace({
      provider: this.deps.provider,
      sandboxId: args.sandboxId,
      projectDir: args.projectDirectory,
      files: args.files,
    });
    const workflowFallback = args.plugins?.find(
      (plugin) => plugin.packageName === WORKFLOW_PACKAGE_NAME,
    );
    const packageJsonPath = PROJECT_WORKFLOWS_PACKAGE_PATH;
    const packageJson = args.files[packageJsonPath];
    if (workflowFallback && hasProjectLockfile(args.files)) {
      throw new Error(
        "The local @catamorphic/workflow fallback cannot be used with a lockfile",
      );
    }
    if (workflowFallback && !packageJson) {
      throw new Error(
        "The local @catamorphic/workflow fallback requires package.json",
      );
    }
    if (workflowFallback && packageJson) {
      await this.deps.provider.uploadFiles(
        args.sandboxId,
        {
          [packageJsonPath]: removeWorkflowPackageDependency({ packageJson }),
        },
        args.projectDirectory,
      );
    }
    const install = await this.deps.provider.executeCommand(
      args.sandboxId,
      workflowFallback
        ? "bun install --no-save"
        : "if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile --production --filter '!./apps/*'; else bun install --no-save; fi",
      {
        cwd: `${args.projectDirectory}/${PROJECT_WORKSPACE_ROOT}`,
        timeout: 300,
      },
    );
    if (workflowFallback && packageJson) {
      await this.deps.provider.uploadFiles(
        args.sandboxId,
        { [packageJsonPath]: packageJson },
        args.projectDirectory,
      );
    }
    if (install.exitCode !== 0) {
      // bun's own banner line says nothing about what went wrong.
      const output = install.result
        .split("\n")
        .filter((line) => !/^bun install v\S+/.test(line.trim()))
        .join("\n")
        .trim();
      throw new DeploymentPreparationError(
        `Installing the workflow's dependencies failed: ${output}`,
      );
    }
    await uploadPluginPayloads({
      provider: this.deps.provider,
      sandboxId: args.sandboxId,
      projectDir: `${args.projectDirectory}/${PROJECT_WORKSPACE_ROOT}`,
      plugins: args.plugins ? [...args.plugins] : undefined,
    });
    const protect = await this.deps.provider.executeCommand(
      args.sandboxId,
      "chmod -R a-w .",
      { cwd: args.projectDirectory, timeout: 30 },
    );
    if (protect.exitCode !== 0) {
      throw new DeploymentPreparationError(
        `Failed to protect deployment files: ${protect.result.trim()}`,
      );
    }
  }
}

/**
 * How often one start looks for the copy, preparing it between looks: a
 * copy that keeps vanishing is a machine's fault a run reports.
 */
const START_ROUNDS = 3;

const START_WORDS: Record<DeploymentStart, string> = {
  runtime: "found its runtime",
  installed: "installed in a new sandbox",
  prepared: "was prepared on this machine and started from its copy",
  copy: "started from this machine's prepared copy",
};

type RetirementOutcome = "retired" | "pinned" | "failed";

interface CleanupOutcome {
  status: "destroyed" | "pinned" | "failed";
  retiredArtifact: boolean;
}

interface HealthOutcome {
  status: DeploymentRuntimeStatus;
  activeInvocations: number;
  queuedInvocations: number;
  maxConcurrency: number;
}

interface DeploymentRuntimeProviderHealth {
  runtimeStatus: DeploymentRuntimeStatus;
  activeInvocations: number;
  queuedInvocations: number;
  maxConcurrency: number;
}

function readProviderHealth(value: unknown): DeploymentRuntimeProviderHealth {
  if (typeof value !== "object" || value === null) {
    throw new Error("Deployment runtime health is invalid");
  }
  const runtimeStatus = Reflect.get(value, "runtimeStatus");
  const activeInvocations = Reflect.get(value, "activeInvocations");
  const queuedInvocations = Reflect.get(value, "queuedInvocations");
  const maxConcurrency = Reflect.get(value, "maxConcurrency");
  if (
    (runtimeStatus !== "starting" &&
      runtimeStatus !== "healthy" &&
      runtimeStatus !== "stopped" &&
      runtimeStatus !== "error") ||
    typeof activeInvocations !== "number" ||
    typeof queuedInvocations !== "number" ||
    typeof maxConcurrency !== "number"
  ) {
    throw new Error("Deployment runtime health is invalid");
  }
  return {
    runtimeStatus,
    activeInvocations,
    queuedInvocations,
    maxConcurrency,
  };
}

function runtimeRecordStatus(
  status: DeploymentRuntimeStatus,
): DeploymentRuntimeRecordStatus {
  if (status === "healthy") return "ready";
  if (status === "error") return "failed";
  return status;
}

function boundedLimit(limit?: number): number {
  return Math.max(1, Math.min(limit ?? 100, 1_000));
}

function emptyHealthResult(): DeploymentRuntimeHealthResult {
  return {
    examined: 0,
    healthy: 0,
    starting: 0,
    stopped: 0,
    failed: 0,
    activeInvocations: 0,
    queuedInvocations: 0,
    maxConcurrency: 0,
  };
}
