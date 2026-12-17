import {
  type CatamorphicCore,
  parseWorkflowFromProject,
  type SessionArtifact,
} from "@catamorphic/core";
import { z } from "zod";
import {
  type RoutineCheck,
  type RoutineRecord,
  type RoutineWorkflow,
  RoutineWorkflowSchema,
} from "./contract.js";
import type { RoutineMember } from "./controls.js";
import type { RoutineEntry } from "./journal.js";

/** The only variable code is a generated export name and a validated cadence. */
export function program(
  name: string,
  minutes: RoutineRecord["everyMinutes"],
  separate = false,
) {
  if (!/^watch[a-f0-9]{32}$/.test(name))
    throw new Error("Unknown routine source");
  const cron = minutes === 60 ? "0 * * * *" : `*/${minutes} * * * *`;
  const steps = separate
    ? `    /** @displayname Read evidence */
    defineBoundary({ run: ({ host }: BoundaryContext) => host["work.routines"].read({}) }),
    /** @displayname Agent analysis */
    defineBoundary({ run: ({ host, input }: BoundaryContext<{ evidence: string; revision: number }>) => host["work.routines"].analyze(input) }),
    /** @displayname Return the result */
    defineBoundary({ run: ({ input }: BoundaryContext<{ summary: string }>) => ({ summary: input.summary }) }),`
    : `    /** @displayname Read evidence */
    defineBoundary({ run: ({ host }: BoundaryContext) => host["work.routines"].check({}) }),
    /** @displayname Return the result */
    defineBoundary({ run: ({ input }: BoundaryContext<{ summary: string }>) => input }),`;
  return `import { defineWorkflow, trigger, type BoundaryContext } from "@catamorphic/workflow";
/** @displayname Run an approved check */
export const ${name} = defineWorkflow(({ defineBoundary }) => ({
  permissions: ["private-state:read"],
  triggers: [trigger("schedule", { cron: "${cron}", timezone: "UTC" })],
  steps: [
${steps}
  ],
}));`;
}

interface WorkflowSource {
  core: CatamorphicCore;
  member: RoutineMember;
  entry: RoutineEntry;
  source: SessionArtifact;
  check: RoutineCheck;
}

export const reading = z.strictObject({
  evidence: z.string().max(6000),
  revision: z.int().positive(),
});
export const analyzed = z.strictObject({
  summary: z.string().max(6000),
  status: z.enum(["completed", "unavailable"]),
});
const outcome = analyzed.extend({
  status: analyzed.shape.status.or(z.literal("skipped")),
});

/** Both display and dispatch recognize only the exact retained templates. */
export async function pinnedProgram({
  core,
  member,
  entry,
  source,
}: Omit<WorkflowSource, "check">) {
  const files = await core.sessionArtifacts.files({
    ...member,
    artifactId: entry.routine.id,
    commitSha: entry.pin,
  });
  const code = files[source.sourcePath];
  if (code === program(source.name, entry.routine.everyMinutes))
    return { code, plan: "combined" as const };
  if (
    !entry.routine.route &&
    code === program(source.name, entry.routine.everyMinutes, true)
  )
    return { code, plan: "separate" as const };
  return null;
}

async function overlay(
  { core, member, entry, source }: WorkflowSource,
  runId: string,
) {
  // Never load an unrelated run by a caller-supplied ID.
  const owned = await core.db
    .selectFrom("workflow_runs")
    .select("id")
    .where("id", "=", runId)
    .where("project_id", "=", member.projectId)
    .where("external_user_id", "=", member.identity.externalUserId)
    .where("session_artifact_id", "=", source.id)
    .where("workflow_name", "=", source.name)
    .where("parent_run_id", "is", null)
    .executeTakeFirst();
  if (!owned) return null;
  const run = await core.runs.get({ identity: member.identity, runId });
  if (run.provenance.commitSha !== entry.pin) return null;
  const latest = new Map<string, RoutineWorkflow["steps"][number]>();
  for (const { nodeId, attempt, status, startedAt, completedAt } of [
    ...run.workflowStepAttempts,
    ...run.steps,
  ]) {
    if ((latest.get(nodeId)?.attempt ?? -1) <= attempt)
      latest.set(nodeId, { nodeId, attempt, status, startedAt, completedAt });
  }
  const completed = run.workflowStepAttempts.filter(
    (step) => step.status === "completed",
  );
  const sample = reading.safeParse(
    completed.find((step) => step.stepIndex === 0)?.output,
  );
  const analysis = outcome.safeParse(
    completed.find((step) => step.stepIndex === 1)?.output,
  );
  return {
    latest,
    revision: sample.data?.revision ?? null,
    analysis: sample.success ? (analysis.data?.status ?? null) : null,
  };
}

export async function readWorkflow(
  context: WorkflowSource,
  runId?: string,
): Promise<RoutineWorkflow | null> {
  const { entry, source, check } = context;
  const { routine } = entry;
  // Stopping an edited artifact does not authorize displaying foreign source.
  const pinned = await pinnedProgram(context);
  if (!pinned) return null;
  const { plan, code } = pinned;
  const graph = parseWorkflowFromProject(
    { [source.sourcePath]: code },
    source.name,
  );
  if (!graph) return null;
  const recorded = runId ? await overlay(context, runId) : null;
  if (runId && !recorded) return null;

  // Only present fields used by the read-only canvas. The parser's complete
  // result also contains source code, host names, arguments and permissions.
  return RoutineWorkflowSchema.parse({
    routineId: routine.id,
    execution: {
      plan,
      commit: entry.pin.slice(0, 12),
      analysis: recorded?.analysis ?? null,
      revision: recorded?.revision ?? null,
    },
    revision: routine.revision,
    runId: runId ?? null,
    graph: {
      nodes: graph.nodes.map(
        ({ id, type, label, sourceRange, parentId, triggerBindings }) => {
          const { start, end, startLine, startColumn, endLine, endColumn } =
            sourceRange;
          const boundary = parentId
            ? graph.nodes.find((node) => node.id === parentId)?.label
            : label;
          const operation =
            type === "input"
              ? "trigger"
              : boundary === "Return the result"
                ? "return"
                : boundary === "Agent analysis"
                  ? "analyze"
                  : plan === "separate"
                    ? "read"
                    : "check";
          return {
            id,
            type,
            label:
              type === "input"
                ? routine.name
                : type === "step"
                  ? operation === "analyze"
                    ? "Summarize evidence"
                    : check.label
                  : label,
            sourceRange: {
              start,
              end,
              startLine,
              startColumn,
              endLine,
              endColumn,
            },
            metadata: { operation },
            ...(parentId ? { parentId } : {}),
            ...(triggerBindings
              ? {
                  triggerBindings: triggerBindings.map(({ kind, config }) => ({
                    kind,
                    config,
                    display: {
                      label:
                        routine.everyMinutes === 60
                          ? "Hourly"
                          : `Every ${routine.everyMinutes} min`,
                      icon: "clock",
                    },
                  })),
                }
              : {}),
          };
        },
      ),
      edges: graph.edges.map(({ id, source, target, type }) => ({
        id,
        source,
        target,
        type,
      })),
    },
    steps: graph.nodes.flatMap(({ id }) => {
      const step = recorded?.latest.get(id);
      return step ? [step] : [];
    }),
  });
}
