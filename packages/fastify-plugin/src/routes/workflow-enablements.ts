import {
  AccessDeniedError,
  AuthenticationRequiredError,
  ConnectionPermissionDeniedError,
  ConnectionUnavailableError,
  EnvironmentAccessDeniedError,
  EnvironmentBindingUnavailableError,
  EnvironmentIncompatibleError,
  EnvironmentNotFoundError,
  EnvironmentPolicyInvalidError,
  ProductionDeploymentNotFoundError,
  PublishedRevisionNotRetryableError,
  WorkflowEnablementConflictError,
  WorkflowEnablementConsentRequiredError,
  WorkflowEnablementFollowUnavailableError,
  WorkflowEnablementNotFoundError,
  WorkflowEnablementSuspendedError,
  WorkflowNotFoundError,
} from "@catamorphic/core";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { RouteContext } from "../app.js";
import { PersonRequiredError } from "../callers.js";
import { resolveIdentity } from "../http-identity.js";
import {
  AuthenticationRequiredSchema,
  EnablementRunSchema,
  ErrorSchema,
  ProjectIdParamsSchema,
  PublishedRevisionSchema,
  RunEnablementSchema,
  WorkflowEnablementOwnerSchema,
  WorkflowEnablementPreviewSchema,
  WorkflowEnablementSchema,
} from "../schemas.js";
import { replyForTriggerError } from "./run-errors.js";

const EnablementParamsSchema = ProjectIdParamsSchema.extend({
  enablementId: z.string().uuid(),
});
/**
 * Enabling uses the project's published version; a workflow that is only
 * saved (or changed since publishing) is not there yet.
 */
const NotPublishedErrorSchema = z.object({
  error: z.string(),
  reason: z.literal("not_published"),
});
/**
 * The automation is suspended or turned off (ADR 0368). `reason` is why
 * its last check refused it (`environment_not_found`, `workflow_denied`,
 * `connection_unavailable` and the rest), or `disabled`.
 */
const SuspendedErrorSchema = z.object({
  error: z.string(),
  reason: z.string(),
});
const PreviewConflictSchema = z.union([
  NotPublishedErrorSchema,
  SuspendedErrorSchema,
  ErrorSchema,
]);

const SelectionSchema = z.record(z.string(), z.string().uuid()).optional();
const PreviewBodySchema = z.object({
  workflowName: z.string().min(1),
  environment: z.string().min(1).optional(),
  owner: WorkflowEnablementOwnerSchema.optional(),
  connectionSelections: SelectionSchema,
});

export function registerWorkflowEnablementRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const service = () => ctx.core?.workflowEnablements;
  // The owner defaults to the caller as a member; the setup identity is
  // nobody, so what it enables is the project's (ADR 0370).
  const requireOwner = (owner: { type: string } | undefined) => {
    if (ctx.callers === "setup" && owner?.type !== "project")
      throw new PersonRequiredError(
        'The setup identity is nobody, so it owns no automations. Pass "owner": { "type": "project" }: the automation then runs as the project.',
      );
  };

  typed.route({
    method: "GET",
    url: "/projects/:projectId/workflow-enablements",
    config: { setup: true },
    schema: {
      params: ProjectIdParamsSchema,
      querystring: z.object({ workflowName: z.string().optional() }),
      response: {
        200: z.object({
          items: z.array(WorkflowEnablementSchema),
          /** Whether the caller may enable and manage project automations. */
          canManageProjectAutomations: z.boolean(),
        }),
        503: ErrorSchema,
      },
    },
    handler: async (request, reply) => {
      const workflowEnablements = service();
      if (!workflowEnablements) {
        return reply
          .status(503)
          .send({ error: "Workflow enablements unavailable" });
      }
      const identity = resolveIdentity(request);
      const { projectId } = request.params;
      return reply.send({
        items: await workflowEnablements.list({
          identity,
          projectId,
          workflowName: request.query.workflowName,
        }),
        canManageProjectAutomations:
          workflowEnablements.mayManageProjectAutomations({
            identity,
            projectId,
          }),
      });
    },
  });

  typed.route({
    method: "POST",
    url: "/projects/:projectId/workflow-enablement-preview",
    config: { setup: true },
    schema: {
      params: ProjectIdParamsSchema,
      body: PreviewBodySchema,
      response: {
        200: WorkflowEnablementPreviewSchema,
        403: ErrorSchema,
        409: PreviewConflictSchema,
        428: AuthenticationRequiredSchema,
        503: ErrorSchema,
      },
    },
    handler: async (request, reply) => {
      const workflowEnablements = service();
      if (!workflowEnablements) {
        return reply
          .status(503)
          .send({ error: "Workflow enablements unavailable" });
      }
      requireOwner(request.body.owner);
      try {
        return reply.send(
          await workflowEnablements.preview({
            identity: resolveIdentity(request),
            projectId: request.params.projectId,
            ...request.body,
          }),
        );
      } catch (error) {
        return handleEnablementError(error, reply);
      }
    },
  });

  typed.route({
    method: "POST",
    url: "/projects/:projectId/workflow-enablements",
    config: { setup: true },
    schema: {
      params: ProjectIdParamsSchema,
      body: PreviewBodySchema.extend({
        consentDigest: z.string().length(64),
        /**
         * Move to each newly published revision (ADR 0330). Defaults to
         * true for an enablement of main.
         */
        follow: z.boolean().optional(),
      }),
      response: {
        201: WorkflowEnablementSchema,
        403: ErrorSchema,
        409: PreviewConflictSchema,
        428: AuthenticationRequiredSchema,
        503: ErrorSchema,
      },
    },
    handler: async (request, reply) => {
      const workflowEnablements = service();
      if (!workflowEnablements) {
        return reply
          .status(503)
          .send({ error: "Workflow enablements unavailable" });
      }
      requireOwner(request.body.owner);
      try {
        return reply.status(201).send(
          await workflowEnablements.create({
            identity: resolveIdentity(request),
            projectId: request.params.projectId,
            ...request.body,
          }),
        );
      } catch (error) {
        return handleEnablementError(error, reply);
      }
    },
  });

  typed.route({
    method: "GET",
    url: "/projects/:projectId/workflow-enablements/:enablementId",
    config: { setup: true },
    schema: {
      params: EnablementParamsSchema,
      response: {
        200: WorkflowEnablementSchema,
        403: ErrorSchema,
        404: ErrorSchema,
      },
    },
    handler: async (request, reply) => {
      const workflowEnablements = service();
      if (!workflowEnablements) {
        return reply
          .status(404)
          .send({ error: "Workflow enablement not found" });
      }
      try {
        const result = await workflowEnablements.get({
          identity: resolveIdentity(request),
          enablementId: request.params.enablementId,
        });
        return result.projectId === request.params.projectId
          ? reply.send(result)
          : reply.status(404).send({ error: "Workflow enablement not found" });
      } catch (error) {
        return handleEnablementError(error, reply);
      }
    },
  });

  for (const action of ["disable", "reenable"] as const) {
    typed.route({
      method: "POST",
      url: `/projects/:projectId/workflow-enablements/:enablementId/${action}`,
      config: { setup: true },
      schema: {
        params: EnablementParamsSchema,
        response: {
          200: WorkflowEnablementSchema,
          403: ErrorSchema,
          404: ErrorSchema,
          409: PreviewConflictSchema,
        },
      },
      handler: async (request, reply) => {
        const workflowEnablements = service();
        if (!workflowEnablements) {
          return reply
            .status(404)
            .send({ error: "Workflow enablement not found" });
        }
        try {
          const identity = resolveIdentity(request);
          const current = await workflowEnablements.get({
            identity,
            enablementId: request.params.enablementId,
          });
          if (current.projectId !== request.params.projectId) {
            return reply
              .status(404)
              .send({ error: "Workflow enablement not found" });
          }
          const result = await workflowEnablements[action]({
            identity,
            enablementId: request.params.enablementId,
          });
          return reply.send(result);
        } catch (error) {
          return handleEnablementError(error, reply);
        }
      },
    });
  }

  typed.route({
    method: "POST",
    url: "/projects/:projectId/workflow-enablements/:enablementId/runs",
    config: { setup: true },
    schema: {
      description:
        "Start a run of an enabled automation now, without waiting for its schedule or event. Use it to run one by hand: a first run after setup, a missed occurrence, a check that it works. The run is the automation's own, exactly as a firing would start it: it runs as the automation's owner (the project for a project automation), unattended, at the commit and Environment it was enabled with, whoever asked. Allowed to a member for their own automation and, for the project's, to whoever manages project automations (automations:write). Returns the run's id and status with the automation's workflow name and owner; read the run with GET /runs/{runId}. A suspended automation is checked again here: while its denial stands the answer is 409 with the reason, and once the cause is gone it resumes and the run starts. One a person turned off always answers 409 with reason disabled. To deliver an event to every automation bound to a trigger kind, use the trigger's fire route instead.",
      params: EnablementParamsSchema,
      body: RunEnablementSchema,
      response: {
        201: EnablementRunSchema,
        400: ErrorSchema,
        403: ErrorSchema,
        404: ErrorSchema,
        409: PreviewConflictSchema,
        422: ErrorSchema,
        428: AuthenticationRequiredSchema,
        429: ErrorSchema,
        503: ErrorSchema,
      },
    },
    handler: async (request, reply) => {
      if (!ctx.core?.workflowEnablements) {
        return reply
          .status(503)
          .send({ error: "Workflow enablements unavailable" });
      }
      try {
        const identity = resolveIdentity(request);
        // The setup identity is nobody: it never runs a member's own
        // automation, not even one an older setup script left in its name.
        if (ctx.callers === "setup") {
          const { owner } = await ctx.core.workflowEnablements.get({
            identity,
            enablementId: request.params.enablementId,
          });
          if (owner.type !== "project")
            throw new PersonRequiredError(
              'This automation is a member\'s own, and the setup identity is nobody: only that member runs it. If an older setup script enabled it, disable it and enable the workflow again with "owner": { "type": "project" }.',
            );
        }
        const { run, enablement } = await ctx.core.runs.runEnablement({
          identity,
          projectId: request.params.projectId,
          enablementId: request.params.enablementId,
          ...(request.body.input === undefined
            ? {}
            : { input: request.body.input }),
        });
        return reply.status(201).send({
          runId: run.id,
          status: run.status,
          workflowName: enablement.workflowName,
          enablementId: enablement.id,
          owner: enablement.owner,
        });
      } catch (error) {
        return (
          replyForTriggerError(error, reply) ??
          handleEnablementError(error, reply)
        );
      }
    },
  });

  typed.route({
    method: "POST",
    url: "/projects/:projectId/workflow-enablements/:enablementId/update-deployment",
    config: { setup: true },
    schema: {
      params: EnablementParamsSchema,
      body: z.object({ consentDigest: z.string().length(64) }),
      response: {
        200: WorkflowEnablementSchema,
        403: ErrorSchema,
        404: ErrorSchema,
        409: PreviewConflictSchema,
        428: AuthenticationRequiredSchema,
      },
    },
    handler: async (request, reply) => {
      const workflowEnablements = service();
      if (!workflowEnablements) {
        return reply
          .status(404)
          .send({ error: "Workflow enablement not found" });
      }
      try {
        const identity = resolveIdentity(request);
        const current = await workflowEnablements.get({
          identity,
          enablementId: request.params.enablementId,
        });
        if (current.projectId !== request.params.projectId) {
          return reply
            .status(404)
            .send({ error: "Workflow enablement not found" });
        }
        const result = await workflowEnablements.updateDeployment({
          identity,
          enablementId: request.params.enablementId,
          consentDigest: request.body.consentDigest,
        });
        return reply.send(result);
      } catch (error) {
        return handleEnablementError(error, reply);
      }
    },
  });

  typed.route({
    method: "POST",
    url: "/projects/:projectId/workflow-enablements/:enablementId/follow",
    schema: {
      params: EnablementParamsSchema,
      body: z.object({ follow: z.boolean() }),
      response: {
        200: WorkflowEnablementSchema,
        403: ErrorSchema,
        404: ErrorSchema,
        409: PreviewConflictSchema,
      },
    },
    handler: async (request, reply) => {
      const workflowEnablements = service();
      if (!workflowEnablements) {
        return reply
          .status(404)
          .send({ error: "Workflow enablement not found" });
      }
      try {
        const identity = resolveIdentity(request);
        const current = await workflowEnablements.get({
          identity,
          enablementId: request.params.enablementId,
        });
        if (current.projectId !== request.params.projectId) {
          return reply
            .status(404)
            .send({ error: "Workflow enablement not found" });
        }
        return reply.send(
          await workflowEnablements.setFollow({
            identity,
            enablementId: request.params.enablementId,
            follow: request.body.follow,
          }),
        );
      } catch (error) {
        return handleEnablementError(error, reply);
      }
    },
  });

  typed.route({
    method: "GET",
    url: "/projects/:projectId/published-revisions",
    config: { setup: true },
    schema: {
      params: ProjectIdParamsSchema,
      querystring: z.object({
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }),
      response: {
        200: z.object({ items: z.array(PublishedRevisionSchema) }),
        403: ErrorSchema,
        503: ErrorSchema,
      },
    },
    handler: async (request, reply) => {
      const revisions = ctx.core?.publishedRevisions;
      if (!revisions) {
        return reply
          .status(503)
          .send({ error: "Published revisions unavailable" });
      }
      try {
        return reply.send({
          items: await revisions.list({
            identity: resolveIdentity(request),
            projectId: request.params.projectId,
            ...(request.query.limit ? { limit: request.query.limit } : {}),
          }),
        });
      } catch (error) {
        return handleEnablementError(error, reply);
      }
    },
  });

  registerPublishedRevisionRetryRoute(app, ctx);
}

function registerPublishedRevisionRetryRoute(
  app: FastifyInstance,
  ctx: RouteContext,
): void {
  app.withTypeProvider<ZodTypeProvider>().route({
    method: "POST",
    url: "/projects/:projectId/published-revisions/retry",
    schema: {
      params: ProjectIdParamsSchema,
      response: {
        200: PublishedRevisionSchema,
        403: ErrorSchema,
        409: ErrorSchema,
        503: ErrorSchema,
      },
    },
    handler: async (request, reply) => {
      const revisions = ctx.core?.publishedRevisions;
      if (!revisions) {
        return reply
          .status(503)
          .send({ error: "Published revisions unavailable" });
      }
      try {
        return reply.send(
          await revisions.retry({
            identity: resolveIdentity(request),
            projectId: request.params.projectId,
          }),
        );
      } catch (error) {
        if (error instanceof PublishedRevisionNotRetryableError)
          return reply.status(409).send({ error: error.message });
        return handleEnablementError(error, reply);
      }
    },
  });
}

export function handleEnablementError(error: unknown, reply: FastifyReply) {
  if (error instanceof AuthenticationRequiredError) {
    return reply.status(428).send({
      error: error.message,
      code: "authentication_required",
      environment: error.environment,
      requirements: error.requirements,
    });
  }
  if (error instanceof WorkflowEnablementNotFoundError) {
    return reply.status(404).send({ error: error.message });
  }
  if (
    error instanceof WorkflowNotFoundError ||
    error instanceof ProductionDeploymentNotFoundError
  ) {
    return reply.status(409).send({
      error:
        "This workflow isn't in the project's published version yet. Publish the project's changes, then turn it on.",
      reason: "not_published",
    });
  }
  if (
    error instanceof AccessDeniedError ||
    error instanceof ConnectionPermissionDeniedError ||
    error instanceof EnvironmentAccessDeniedError
  ) {
    return reply.status(403).send({ error: error.message });
  }
  if (
    error instanceof WorkflowEnablementConsentRequiredError ||
    error instanceof WorkflowEnablementConflictError ||
    error instanceof WorkflowEnablementFollowUnavailableError ||
    error instanceof ConnectionUnavailableError ||
    error instanceof EnvironmentNotFoundError ||
    error instanceof EnvironmentPolicyInvalidError ||
    error instanceof EnvironmentIncompatibleError ||
    error instanceof EnvironmentBindingUnavailableError
  ) {
    return reply.status(409).send({ error: error.message });
  }
  if (error instanceof WorkflowEnablementSuspendedError) {
    return reply
      .status(409)
      .send({ error: error.message, reason: error.reason });
  }
  throw error;
}
