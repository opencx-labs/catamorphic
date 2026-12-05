import { z } from "zod";
import { hasProjectPermission, type Identity } from "../identity.js";
import { AccessDeniedError } from "./artifact-scope.js";
import { CacheFillRefusedError } from "./cache-fills.js";
import type {
  CapabilityProviderRuntime,
  HostCallContext,
} from "./capability-providers.js";
import type { MachinePreparationsService } from "./machine-preparations.js";
import { requireAttemptTime } from "./run-abortable.js";

/** The host calls on a project's Environments (ADR 0334). */
export const ENVIRONMENTS_CAPABILITY = "catamorphic.environments";

const PrepareMachineSchema = z.strictObject({
  environment: z.string().min(1).max(200),
  /** The machine, by its id as a cache fill's `machine` reads. */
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
 * `host["catamorphic.environments"]` (ADRs 0334, 0360, 0372): a workflow
 * that declared `caches:write` asks Work to prepare a machine for an
 * Environment, making each cache's copy there from a published revision.
 * It names the machine and at most a published revision, never a command
 * or a ref: each command is the cache's own, read from the published
 * program. Work that needs a cache makes its copy as it is prepared, so
 * there is no fill to ask for.
 */
export function environmentsCapability(deps: {
  /** Read per call: the service is constructed after the registry. */
  machinePreparations: () => MachinePreparationsService | undefined;
  authorize(context: HostCallContext): Promise<Identity>;
}): CapabilityProviderRuntime {
  return {
    name: ENVIRONMENTS_CAPABILITY,
    description:
      "Prepare machines for the project's Environments, their images and caches, from a revision published from main",
    calls: {
      // Prepare one machine for an Environment before a chat needs it (ADR
      // 0360): its image and every cache it declares, each copy behind the
      // live revision made again (ADR 0372). It names no command.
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
        const service = deps.machinePreparations();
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
