import {
  type CatamorphicCore,
  parseWorkflowFromProject,
  type SessionArtifact,
} from "@catamorphic/core";
import {
  type RoutineCheck,
  type RoutineRecord,
  type RoutineWorkflow,
  RoutineWorkflowSchema,
} from "./contract.js";
import type { RoutineMember } from "./controls.js";
import type { RoutineEntry } from "./journal.js";

/** The only variable code is a generated export name and a validated cadence. */
export function program(name: string, minutes: RoutineRecord["everyMinutes"]) {
  if (!/^watch[a-f0-9]{32}$/.test(name))
    throw new Error("Unknown routine source");
  const cron = minutes === 60 ? "0 * * * *" : `*/${minutes} * * * *`;
  return `import { defineWorkflow, trigger, type BoundaryContext } from "@catamorphic/workflow";
/** @displayname Run an approved check */
export const ${name} = defineWorkflow(({ defineBoundary }) => ({
  permissions: ["private-state:read"],
  triggers: [trigger("schedule", { cron: "${cron}", timezone: "UTC" })],
  steps: [
    /** @displayname Read evidence */
    defineBoundary({ run: ({ host }: BoundaryContext) => host["work.routines"].check({}) }),
    /** @displayname Return the result */
    defineBoundary({ run: ({ input }: BoundaryContext<{ summary: string }>) => input }),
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
  return latest;
}

export async function readWorkflow(
  context: WorkflowSource,
  runId?: string,
): Promise<RoutineWorkflow | null> {
  const { core, member, entry, source, check } = context;
  const { routine } = entry;
  const files = await core.sessionArtifacts.files({
    ...member,
    artifactId: routine.id,
    commitSha: entry.pin,
  });
  // Stop also works on independently edited artifacts. A signed stop receipt
  // alone cannot make the edited code safe to display.
  const code = files[source.sourcePath];
  if (code !== program(source.name, routine.everyMinutes)) return null;
  const graph = parseWorkflowFromProject(
    { [source.sourcePath]: code },
    source.name,
  );
  if (!graph) return null;
  const attempts = runId
    ? await overlay(context, runId)
    : new Map<string, RoutineWorkflow["steps"][number]>();
  if (!attempts) return null;

  // Only present fields used by the read-only canvas. The parser's complete
  // result also contains source code, host names, arguments and permissions.
  return RoutineWorkflowSchema.parse({
    routineId: routine.id,
    revision: routine.revision,
    runId: runId ?? null,
    graph: {
      nodes: graph.nodes.map(
        ({ id, type, label, sourceRange, parentId, triggerBindings }) => {
          const { start, end, startLine, startColumn, endLine, endColumn } =
            sourceRange;
          return {
            id,
            type,
            label:
              type === "input"
                ? routine.name
                : type === "step"
                  ? check.label
                  : label,
            sourceRange: {
              start,
              end,
              startLine,
              startColumn,
              endLine,
              endColumn,
            },
            metadata: {},
            ...(parentId ? { parentId } : {}),
            ...(triggerBindings
              ? {
                  triggerBindings: triggerBindings.map(({ kind, config }) => ({
                    kind,
                    config,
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
      const step = attempts.get(id);
      return step ? [step] : [];
    }),
  });
}
