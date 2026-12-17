import { z } from "zod";

const settings = {
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().max(2000),
  everyMinutes: z.literal([5, 10, 15, 30, 60]),
  expiresAt: z.iso.datetime().nullable(),
};
const target = {
  id: z.uuid(),
  revision: z.number().int().positive(),
};
const body = z.string().trim().max(4000);
const check = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const threadId = z.string().min(1).max(200);
const route = z.strictObject({
  source: z.string().regex(/^[CG][A-Z0-9]{2,31}$/),
  destination: z.string().regex(/^[CGD][A-Z0-9]{2,31}$/),
  topic: z.string().trim().min(1).max(500),
});

export const RoutineCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    ...settings,
    check,
    threadId: threadId.optional(),
    route: route.optional(),
  }),
  z.strictObject({ action: z.literal("edit"), ...target, ...settings }),
  z.strictObject({
    action: z.enum(["pause", "resume", "stop", "run", "approve", "reject"]),
    ...target,
  }),
  z.strictObject({ action: z.literal("memory"), ...target, text: body }),
  z.strictObject({
    action: z.literal("propose"),
    ...target,
    text: body.min(1),
  }),
]);

export type RoutineCommand = z.infer<typeof RoutineCommandSchema>;
export const RoutineRecordSchema = z.strictObject({
  ...target,
  ...settings,
  check,
  threadId: threadId.nullable(),
  status: z.enum(["active", "paused", "stopped", "expired"]),
  memory: body,
  skill: body,
  proposedSkill: body.nullable(),
  // No defaults. Earlier signed records omit these fields.
  route: route.optional(),
  createdAt: z.iso.datetime().optional(),
});
export type RoutineRecord = z.infer<typeof RoutineRecordSchema>;

export const RoutineSnapshotSchema = z.strictObject({
  checks: z.array(
    z.strictObject({
      id: check,
      label: z.string(),
      description: z.string(),
      /** This check needs an individually verified source and destination. */
      routed: z.boolean().optional(),
    }),
  ),
  routines: z.array(
    RoutineRecordSchema.extend({
      canReview: z.boolean(),
      nextRunAt: z.iso.datetime().nullable(),
      runs: z.array(
        z.strictObject({
          id: z.string(),
          status: z.enum([
            "queued",
            "running",
            "completed",
            "failed",
            "canceled",
          ]),
          createdAt: z.iso.datetime(),
          startedAt: z.iso.datetime().nullable(),
          completedAt: z.iso.datetime().nullable(),
          summary: z.string().nullable(),
        }),
      ),
    }),
  ),
});
export type RoutineSnapshot = z.infer<typeof RoutineSnapshotSchema>;
export type RoutineCheck = RoutineSnapshot["checks"][number];
export type RoutineRun = RoutineSnapshot["routines"][number]["runs"][number];

/** Read-only presentation of the retained workflow. No source, execution inputs, or host bindings. */
export const RoutineWorkflowSchema = z.strictObject({
  routineId: target.id,
  execution: z.strictObject({
    plan: z.enum(["combined", "separate"]),
    commit: z.string().regex(/^[a-f0-9]{12}$/),
    analysis: z.enum(["completed", "unavailable", "skipped"]).nullable(),
    revision: target.revision.nullable(),
  }),
  revision: target.revision,
  graph: z.strictObject({
    nodes: z.array(
      z.strictObject({
        id: z.string(),
        type: z.enum(["input", "step", "durable-boundary"]),
        label: z.string(),
        sourceRange: z.strictObject({
          start: z.int(),
          end: z.int(),
          startLine: z.int(),
          startColumn: z.int(),
          endLine: z.int(),
          endColumn: z.int(),
        }),
        metadata: z.strictObject({
          operation: z.enum(["trigger", "check", "read", "analyze", "return"]),
        }),
        parentId: z.string().optional(),
        triggerBindings: z
          .array(
            z.strictObject({
              kind: z.literal("schedule"),
              display: z.strictObject({
                label: z.string(),
                icon: z.literal("clock"),
              }),
              config: z.strictObject({
                cron: z.string(),
                timezone: z.string(),
              }),
            }),
          )
          .optional(),
      }),
    ),
    edges: z.array(
      z.strictObject({
        id: z.string(),
        source: z.string(),
        target: z.string(),
        type: z.literal("sequential"),
      }),
    ),
  }),
  runId: z.uuid().nullable(),
  steps: z.array(
    z.strictObject({
      nodeId: z.string(),
      attempt: z.int().nonnegative(),
      status: z.string(),
      startedAt: z.iso.datetime().nullable(),
      completedAt: z.iso.datetime().nullable(),
    }),
  ),
});
export type RoutineWorkflow = z.infer<typeof RoutineWorkflowSchema>;
