import { z } from "zod";
import { hasProjectPermission, type Identity } from "../identity.js";
import { AccessDeniedError } from "./artifact-scope.js";
import {
  CacheFillRefusedError,
  type CacheFillsService,
} from "./cache-fills.js";
import type {
  CapabilityProviderRuntime,
  HostCallContext,
} from "./capability-providers.js";
import type { MachinePreparationsService } from "./machine-preparations.js";
import { requireAttemptTime } from "./run-abortable.js";

/** The host calls on a project's Environments (ADR 0334). */
export const ENVIRONMENTS_CAPABILITY = "catamorphic.environments";

const FillCacheSchema = z.strictObject({
  environment: z.string().min(1).max(200),
  cache: z.string().min(1).max(40),
  /** A revision Work published from main; the current one by default. */
  commit: z.string().min(1).max(64).optional(),
  /** One machine, by its id as a fill's `machine` reads (ADR 0360). */
  machine: z.string().min(1).max(255).optional(),
  idempotencyKey: z.string().min(1).max(200),
});

const PrepareMachineSchema = z.strictObject({
  environment: z.string().min(1).max(200),
  /** The machine, by its id as a fill's `machine` reads. */
  machine: z.string().min(1).max(255),
  /** A revision Work published from main; the current one by default. */
  commit: z.string().min(1).max(64).optional(),
});

function issuesOf(error: z.ZodError): string {
  return error.issues
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.join(".")}: ${issue.message}`
        : issue.message,
    )
    .join("; ");
}

/**
 * `host["catamorphic.environments"]` (ADR 0334): a workflow that declared
 * `caches:write` asks Work to fill an Environment cache. It names the cache
 * and at most a published revision, never a command or a ref: the command
 * is the cache's own, read from the published program.
 */
export function environmentsCapability(deps: {
  /** Read per call: the service is constructed after the registry. */
  cacheFills: () => CacheFillsService | undefined;
  /** Read per call, like `cacheFills`. */
  machinePreparations?: () => MachinePreparationsService | undefined;
  authorize(context: HostCallContext): Promise<Identity>;
}): CapabilityProviderRuntime {
  return {
    name: ENVIRONMENTS_CAPABILITY,
    description:
      "Fill the project's Environment caches, and prepare machines for its Environments, from a revision published from main",
    calls: {
      fillCache: async (context, args) => {
        const parsed = FillCacheSchema.safeParse(args ?? {});
        if (!parsed.success)
          throw new CacheFillRefusedError(
            `${ENVIRONMENTS_CAPABILITY}.fillCache: ${issuesOf(parsed.error)}`,
          );
        const identity = await deps.authorize(context);
        if (!hasProjectPermission(identity, context.projectId, "caches:write"))
          throw new AccessDeniedError(
            "Filling a cache needs caches:write: declare it in the workflow's permissions",
          );
        const service = deps.cacheFills();
        if (!service)
          throw new Error("Environment caches are not configured on this host");
        requireAttemptTime(context);
        return service.request({
          identity,
          projectId: context.projectId,
          environment: parsed.data.environment,
          cache: parsed.data.cache,
          ...(parsed.data.commit ? { commit: parsed.data.commit } : {}),
          ...(parsed.data.machine ? { machine: parsed.data.machine } : {}),
          idempotencyKey: parsed.data.idempotencyKey,
        });
      },
      // Prepare one machine for an Environment before a chat needs it (ADR
      // 0360): its image and every cache it declares. It names no command.
      prepareMachine: async (context, args) => {
        const parsed = PrepareMachineSchema.safeParse(args ?? {});
        if (!parsed.success)
          throw new CacheFillRefusedError(
            `${ENVIRONMENTS_CAPABILITY}.prepareMachine: ${issuesOf(parsed.error)}`,
          );
        const identity = await deps.authorize(context);
        if (!hasProjectPermission(identity, context.projectId, "caches:write"))
          throw new AccessDeniedError(
            "Preparing a machine needs caches:write: declare it in the workflow's permissions",
          );
        const service = deps.machinePreparations?.();
        if (!service)
          throw new Error(
            "Machine preparations are not configured on this host",
          );
        requireAttemptTime(context);
        return {
          preparation: await service.request({
            identity,
            projectId: context.projectId,
            environment: parsed.data.environment,
            machine: parsed.data.machine,
            ...(parsed.data.commit ? { commit: parsed.data.commit } : {}),
          }),
        };
      },
    },
  };
}
