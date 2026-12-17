import { randomUUID } from "node:crypto";
import {
  AccessDeniedError,
  assertTokenScope,
  type CapabilityProviderRuntime,
  type CatamorphicCore,
  type HostCallContext,
  hasProjectPermission,
  type Identity,
  identityMayUseEnvironment,
  intersectProjectPermissions,
  intersectScope,
  nextScheduledTime,
  type SessionArtifact,
  SessionArtifactNotFoundError,
  withReplicaClaim,
} from "@catamorphic/core";
import { getTracer, withSpan } from "@catamorphic/otel";
import { z } from "zod";
import {
  type RoutineCheck,
  type RoutineCommand,
  RoutineCommandSchema,
  type RoutineRecord,
  type RoutineRun,
  type RoutineSnapshot,
  type RoutineWorkflow,
} from "./contract.js";
import { type RoutineEntry, routineClaim, routineJournal } from "./journal.js";
import {
  analyzed,
  pinnedProgram,
  program,
  reading,
  readWorkflow,
} from "./workflow.js";

export interface RoutineMember {
  identity: Identity;
  projectId: string;
}

export interface RoutineOptions {
  core: () => CatamorphicCore;
  /** A separate persistent secret shared by this host's replicas. */
  signingKey: Uint8Array;
  /** Recheck grants on each request and again when a scheduled run dispatches. */
  authorize: (member: RoutineMember) => Promise<{
    checks: RoutineCheck[];
    canReview: boolean;
  }>;
  /** Reject unless the member and app have access to both ends of this route. */
  verifyRoute?: (
    member: RoutineMember,
    check: string,
    route: NonNullable<RoutineRecord["route"]>,
  ) => Promise<void>;
  /** A trusted, read-only host operation. Text fields are data, never source. */
  check: (
    input: RoutineMember & {
      routine: RoutineRecord;
      runId: string;
      signal: AbortSignal;
    },
  ) => Promise<string>;
  /** Non-routed programs can separate evidence from isolated analysis. Return the full summary, including fallback evidence if analysis is unavailable. */
  analysis?: {
    read: RoutineOptions["check"];
    analyze: (
      input: Parameters<RoutineOptions["check"]>[0] & { evidence: string },
    ) => Promise<z.infer<typeof analyzed>>;
  };
}

const tracer = getTracer("@catamorphic/work-server");
const requestKey = z.string().min(1).max(240);
const summary = z.object({ summary: z.string().max(6000) });

function effectiveStatus(entry: RoutineRecord) {
  if (
    entry.status !== "stopped" &&
    entry.expiresAt &&
    Date.parse(entry.expiresAt) <= Date.now()
  )
    return "expired";
  return entry.status;
}

function change(
  current: RoutineRecord,
  command: Exclude<RoutineCommand, { action: "create" }>,
  canReview: boolean,
) {
  if (current.revision !== command.revision)
    throw new Error("This routine changed. Refresh before trying again.");
  const status = effectiveStatus(current);
  if (status === "stopped" || status === "expired")
    throw new Error("This routine has ended.");
  const next = { ...current, revision: current.revision + 1 };
  switch (command.action) {
    case "edit": {
      const { name, instructions, everyMinutes, expiresAt } = command;
      return { ...next, name, instructions, everyMinutes, expiresAt };
    }
    case "memory":
      return { ...next, memory: command.text };
    case "propose":
      return { ...next, proposedSkill: command.text };
    case "approve":
    case "reject":
      if (!canReview || !current.proposedSkill) throw new AccessDeniedError();
      return {
        ...next,
        skill:
          command.action === "approve" ? current.proposedSkill : current.skill,
        proposedSkill: null,
      };
    case "stop":
      return { ...next, status: "stopped" as const };
    case "pause":
      if (status !== "active")
        throw new Error("Only active routines can be paused.");
      return { ...next, status: "paused" as const };
    case "resume":
      if (status !== "paused")
        throw new Error("Only paused routines can resume.");
      return { ...next, status: "active" as const };
    case "run":
      if (status !== "active") throw new Error("Only active routines can run.");
      return current;
  }
}

async function history(
  core: CatamorphicCore,
  member: RoutineMember,
  id: string,
): Promise<RoutineRun[]> {
  const rows = await core.db
    .selectFrom("workflow_runs")
    .select([
      "id",
      "status",
      "created_at",
      "started_at",
      "completed_at",
      "result",
    ])
    .where("session_artifact_id", "=", id)
    .where("project_id", "=", member.projectId)
    .where("external_user_id", "=", member.identity.externalUserId)
    .where("parent_run_id", "is", null)
    .orderBy("created_at", "desc")
    .limit(20)
    .execute();
  return rows.map((row) => {
    const status = row.status;
    const result = summary.safeParse(row.result);
    return {
      id: row.id,
      status:
        status === "completed" ||
        status === "failed" ||
        status === "canceled" ||
        status === "queued"
          ? status
          : "running",
      createdAt: row.created_at.toISOString(),
      startedAt: row.started_at?.toISOString() ?? null,
      completedAt: row.completed_at?.toISOString() ?? null,
      summary: result.success
        ? result.data.summary
        : status === "failed"
          ? "The check failed. No verified result."
          : null,
    };
  });
}

/** Keep both the calling grant and the current membership restrictions. */
async function currentMember(
  core: CatamorphicCore,
  { identity, projectId }: RoutineMember,
): Promise<RoutineMember> {
  const live = await core.memberships.identityFor({
    projectId,
    tenantId: identity.tenantId,
    externalUserId: identity.externalUserId,
  });
  if (!live?.scope || !identity.scope) throw new AccessDeniedError();
  const executionScope = (identity.executionScope ?? []).flatMap((ref) => {
    if (ref.projectId !== projectId) return [];
    return ref.name === "*"
      ? [...(live.executionScope ?? [])]
      : identityMayUseEnvironment(live, projectId, ref.name)
        ? [ref]
        : [];
  });
  return {
    projectId,
    identity: {
      ...identity,
      scope: intersectScope(identity.scope, live).filter(
        (ref) => ref.kind === "workflow" && ref.projectId === projectId,
      ),
      // These programs have no direct connections or control-plane operations.
      connectionScope: [],
      controlPlanePermissions: [],
      executionScope,
      projectPermissions: intersectProjectPermissions(
        identity.projectPermissions ?? [],
        live,
      ),
    },
  };
}

type RequestedCheck = Pick<RoutineRecord, "check" | "route">;

function permitted(checks: RoutineCheck[], { check, route }: RequestedCheck) {
  const [grant, duplicate] = checks.filter(
    (candidate) => candidate.id === check,
  );
  if (!grant || duplicate) return false;
  return (grant.routed === true) === (route !== undefined);
}

function allowed(checks: RoutineCheck[], request: RequestedCheck) {
  if (!permitted(checks, request)) throw new AccessDeniedError();
}

/** A disabled, suspended or independently changed schedule cannot run here. */
async function statusOf(
  core: CatamorphicCore,
  member: RoutineMember,
  entry: RoutineEntry,
  source: SessionArtifact,
) {
  const status = effectiveStatus(entry.routine);
  if (status !== "active") return status;
  if (!source.workflowEnablementId || source.commitSha !== entry.pin)
    return "paused";
  const enabled = await core.workflowEnablements.get({
    identity: member.identity,
    enablementId: source.workflowEnablementId,
  });
  return enabled.status === "active" &&
    enabled.owner.type === "member" &&
    enabled.owner.externalUserId === member.identity.externalUserId &&
    identityMayUseEnvironment(
      member.identity,
      member.projectId,
      enabled.environment,
    ) &&
    enabled.commitSha === entry.pin &&
    enabled.expiresAt ===
      (entry.routine.expiresAt
        ? new Date(entry.routine.expiresAt).toISOString()
        : null) &&
    enabled.triggers.some(
      (trigger) => trigger.kind === "schedule" && trigger.status === "active",
    )
    ? "active"
    : "paused";
}

function checkDeadline(
  routine: Pick<RoutineRecord, "everyMinutes" | "expiresAt">,
) {
  if (!routine.expiresAt) return;
  const interval = routine.everyMinutes * 60_000;
  const next = (Math.floor(Date.now() / interval) + 1) * interval;
  if (Date.parse(routine.expiresAt) <= next)
    throw new Error("Choose an end time after the next scheduled check.");
}

/**
 * An opt-in controller over member-owned Work workflows. Only the host
 * supplies the verified member and the operations available to that member.
 */
export function createRoutineControls(options: RoutineOptions) {
  const journal = routineJournal(options.signingKey);

  // Only checks crossing a channel boundary need live membership. The
  // owner can still inspect and stop a check after channel access changes.
  async function verify(
    member: RoutineMember,
    { check, route }: RequestedCheck,
  ) {
    if (!route) return;
    if (!options.verifyRoute) throw new AccessDeniedError();
    await options.verifyRoute(member, check, { ...route });
  }

  async function load(caller: RoutineMember) {
    const core = options.core();
    const member = await currentMember(core, caller);
    const access = await options.authorize(member);
    const state = await journal(core, member);
    const canReview =
      access.canReview &&
      hasProjectPermission(
        member.identity,
        member.projectId,
        "private-state:write",
      );
    return { ...access, member, core, state, canReview };
  }

  /** Revalidate the actual immutable run pin, not just its workflow name. */
  type Operation = "check" | "read" | "analyze";
  async function dispatch(context: HostCallContext, operation: Operation) {
    context.signal.throwIfAborted();
    const { core, state, checks, member } = await load({
      identity: context.caller,
      projectId: context.projectId,
    });
    const row = await core.db
      .selectFrom("workflow_runs")
      .innerJoin(
        "workflow_run_states",
        "workflow_run_states.run_id",
        "workflow_runs.id",
      )
      .select([
        "session_artifact_id",
        "provenance",
        "workflow_enablement_id",
        "current_input",
      ])
      .where("current_step_index", "=", operation === "analyze" ? 1 : 0)
      .where("id", "=", context.runId)
      .where("project_id", "=", member.projectId)
      .where("workflow_name", "=", context.workflowName)
      .where("external_user_id", "=", member.identity.externalUserId)
      .where("status", "=", "running")
      .where("cancel_requested_at", "is", null)
      .executeTakeFirst();
    const entry = state.entries.find(
      (item) => item.routine.id === row?.session_artifact_id,
    );
    if (
      !row ||
      !entry ||
      !row.provenance ||
      typeof row.provenance !== "object" ||
      Array.isArray(row.provenance) ||
      row.provenance.commitSha !== entry.pin
    )
      throw new AccessDeniedError();
    allowed(checks, entry.routine);
    const source = await core.sessionArtifacts.get({
      ...member,
      artifactId: entry.routine.id,
    });
    if (
      source.name !== context.workflowName ||
      (row.workflow_enablement_id &&
        row.workflow_enablement_id !== source.workflowEnablementId) ||
      (await statusOf(core, member, entry, source)) !== "active"
    )
      throw new AccessDeniedError();
    const program = await pinnedProgram({ core, member, entry, source });
    if (
      !program ||
      program.plan !== (operation === "check" ? "combined" : "separate")
    )
      throw new AccessDeniedError();
    await verify(member, entry.routine);
    context.signal.throwIfAborted();
    return { member, routine: entry.routine, input: row.current_input };
  }

  async function invoke(
    context: HostCallContext,
    operation: Operation,
    args: unknown,
  ) {
    const { member, routine, input } = await dispatch(context, operation);
    const end = Math.min(
      Date.parse(context.deadlineAt),
      routine.expiresAt ? Date.parse(routine.expiresAt) : Infinity,
    );
    if (!Number.isFinite(end) || end <= Date.now())
      throw new AccessDeniedError();
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(Math.max(0, end - Date.now())),
    ]);
    signal.throwIfAborted();
    const call = { ...member, routine, runId: context.runId, signal };
    const result = await perform(operation, call, input, args);
    signal.throwIfAborted();
    // A cancel can settle the run before its worker sees the lost lease.
    const latest = await dispatch(context, operation);
    signal.throwIfAborted();
    if (latest.routine.revision !== routine.revision || end <= Date.now())
      throw new AccessDeniedError();
    return result;
  }

  async function perform(
    operation: Operation,
    call: Parameters<RoutineOptions["check"]>[0],
    input: unknown,
    args: unknown,
  ) {
    const { routine } = call;
    if (operation === "check")
      return summary.parse({ summary: await options.check(call) });
    if (!options.analysis || routine.route) throw new AccessDeniedError();
    if (operation === "read") {
      return reading.parse({
        evidence: await options.analysis.read(call),
        revision: routine.revision,
      });
    }
    // An analysis accepts only the preceding durable step's recorded sample
    // for this run and revision, never an arbitrary caller-supplied prompt.
    const sample = reading.safeParse(input);
    const supplied = reading.safeParse(args);
    if (
      !sample.success ||
      !supplied.success ||
      sample.data.revision !== routine.revision ||
      supplied.data.revision !== routine.revision ||
      supplied.data.evidence !== sample.data.evidence
    )
      throw new AccessDeniedError();
    const { evidence } = sample.data;
    if (!routine.instructions && !routine.memory && !routine.skill)
      return { summary: evidence, status: "skipped" };
    return analyzed.parse(
      await options.analysis.analyze({ ...call, evidence }),
    );
  }

  const provider: CapabilityProviderRuntime = {
    name: "work.routines",
    calls: {
      check: (context, args) => invoke(context, "check", args),
      read: (context, args) => invoke(context, "read", args),
      analyze: (context, args) => invoke(context, "analyze", args),
    },
  };

  function forMember(caller: RoutineMember) {
    async function snapshot(): Promise<RoutineSnapshot> {
      const { core, member, state, checks, canReview } = await load(caller);
      const routines: RoutineSnapshot["routines"] = [];
      const sources = await core.sessionArtifacts.list({
        ...member,
        lifetime: "member",
      });
      const byId = new Map(sources.map((source) => [source.id, source]));
      for (const entry of state.entries) {
        const { routine } = entry;
        const source = byId.get(routine.id);
        if (source?.status !== "active" || !permitted(checks, routine))
          continue;
        const status = await statusOf(core, member, entry, source);
        const next =
          status === "active"
            ? await nextScheduledTime({
                db: core.db,
                enablementId: source.workflowEnablementId,
              })
            : null;
        routines.push({
          ...routine,
          canReview,
          status,
          nextRunAt:
            next &&
            (!routine.expiresAt ||
              Date.parse(next) < Date.parse(routine.expiresAt))
              ? next
              : null,
          runs: await history(core, member, routine.id),
        });
      }
      return { checks, routines };
    }

    async function workflowSource(id: string) {
      const { core, member, state, checks } = await load(caller);
      const entry = state.entries.find((item) => item.routine.id === id);
      if (!entry || entry.pendingCreate || !permitted(checks, entry.routine))
        return null;
      const check = checks.find((item) => item.id === entry.routine.check);
      const source = await core.sessionArtifacts.get({
        ...member,
        artifactId: id,
      });
      if (
        !check ||
        source.lifetime !== "member" ||
        source.kind !== "workflow" ||
        source.status !== "active" ||
        source.commitSha !== entry.pin
      )
        return null;
      return { core, member, entry, source, check };
    }

    async function workflow(
      id: string,
      runId?: string,
    ): Promise<RoutineWorkflow | null> {
      if (
        !z.uuid().safeParse(id).success ||
        (runId !== undefined && !z.uuid().safeParse(runId).success)
      )
        return null;
      try {
        const current = await workflowSource(id);
        if (!current) return null;
        const result = await readWorkflow(current, runId);
        if (!result) return null;
        // Refresh both the member's grants and the signed source after reading run history.
        const latest = await workflowSource(id);
        if (
          !latest ||
          latest.entry.pin !== current.entry.pin ||
          latest.entry.routine.revision !== result.revision ||
          latest.check.label !== current.check.label
        )
          return null;
        return result;
      } catch (cause) {
        if (
          cause instanceof AccessDeniedError ||
          cause instanceof SessionArtifactNotFoundError
        )
          return null;
        throw cause;
      }
    }

    async function apply(
      input: RoutineCommand,
      requestId: string,
      signal: AbortSignal,
    ) {
      const { core, member, state, checks, canReview } = await load(caller);
      if (input.action === "create") allowed(checks, input);
      if (state.requests.includes(requestId)) return;
      assertTokenScope(member.identity, "documents:write");
      if (
        ["create", "pause", "stop", "edit", "resume", "run"].includes(
          input.action,
        )
      )
        assertTokenScope(member.identity, "sessions:run");
      if (
        !hasProjectPermission(
          member.identity,
          member.projectId,
          "private-state:write",
        )
      )
        throw new AccessDeniedError();

      let source: SessionArtifact;
      let next: RoutineRecord;
      const pending = state.entries.find(
        (item) => item.pendingCreate === requestId,
      );
      if (pending) {
        if (input.action !== "create") throw new AccessDeniedError();
        allowed(checks, pending.routine);
        source = await core.sessionArtifacts.get({
          ...member,
          artifactId: pending.routine.id,
        });
        if (source.commitSha !== pending.pin) throw new AccessDeniedError();
        next = { ...pending.routine, status: "active" };
        checkDeadline(next);
      } else if (input.action === "create") {
        checkDeadline(input);
        await verify(member, input);
        const name = `watch${randomUUID().replaceAll("-", "")}`;
        signal.throwIfAborted();
        source = await core.sessionArtifacts.create({
          ...member,
          lifetime: "member",
          kind: "workflow",
          name,
          title: input.name,
          source: program(
            name,
            input.everyMinutes,
            !!options.analysis && !input.route,
          ),
        });
        next = {
          name: input.name,
          check: input.check,
          instructions: input.instructions,
          expiresAt: input.expiresAt,
          everyMinutes: input.everyMinutes,
          threadId: input.threadId ?? null,
          ...(input.route
            ? { route: input.route, createdAt: source.createdAt }
            : {}),
          id: source.id,
          revision: 1,
          status: "active",
          memory: "",
          skill: "",
          proposedSkill: null,
        };
      } else {
        const entry = state.entries.find(
          (item) => item.routine.id === input.id,
        );
        if (!entry) throw new AccessDeniedError();
        allowed(checks, entry.routine);
        source = await core.sessionArtifacts.get({
          ...member,
          artifactId: input.id,
        });
        // Stopping must still be possible after an out-of-band edit.
        if (input.action !== "stop" && source.commitSha !== entry.pin)
          throw new AccessDeniedError(
            "Not authorized to run an independently edited routine. Stop it and create a new one.",
          );
        const status = await statusOf(core, member, entry, source);
        next = change({ ...entry.routine, status }, input, canReview);
      }

      const address = { ...member, artifactId: source.id };
      signal.throwIfAborted();
      if (input.action === "edit" || input.action === "resume")
        checkDeadline(next);
      if (
        input.action === "stop" ||
        input.action === "pause" ||
        input.action === "edit"
      ) {
        await core.privateWorkflows.stop({ ...address, signal });
      }
      if (input.action === "edit") {
        signal.throwIfAborted();
        source = await core.sessionArtifacts.update({
          ...address,
          revision: source.revision,
          title: next.name,
          files: {
            [source.sourcePath]: program(
              source.name,
              next.everyMinutes,
              !!options.analysis && !next.route,
            ),
          },
        });
      }
      const entry = { routine: next, pin: source.commitSha };
      if (input.action === "run") {
        // Work deduplicates enrollment even on a crash before the receipt.
        await core.runs.triggerAtCommit({
          ...member,
          workflowName: source.name,
          commitSha: source.commitSha,
          remoteBranch: source.remoteBranch,
          input: {},
          deliveryKey: `routine:${requestId}`,
        });
      }
      const activate =
        next.status === "active" &&
        (input.action === "create" ||
          input.action === "edit" ||
          input.action === "resume");
      if (!activate) {
        await state.save(entry, signal, requestId);
        return;
      }

      // Sign the new pin before activation. Until the final receipt lands,
      // dispatch sees a paused routine. A retry can reuse the same artifact.
      if (!pending && input.action !== "resume") {
        try {
          await state.save(
            {
              ...entry,
              routine: { ...next, status: "paused" },
              ...(input.action === "create"
                ? { pendingCreate: requestId }
                : {}),
            },
            signal,
          );
        } catch (error) {
          if (input.action === "create" && !signal.aborted)
            await core.sessionArtifacts.discard(address);
          throw error;
        }
      }
      const target = { ...address, revision: source.revision };
      const preview = await core.privateWorkflows.preview(target);
      if (preview.commitSha !== entry.pin) throw new AccessDeniedError();
      const fresh = await currentMember(core, caller);
      allowed((await options.authorize(fresh)).checks, next);
      await verify(fresh, next);
      if (
        !hasProjectPermission(
          fresh.identity,
          fresh.projectId,
          "private-state:write",
        )
      )
        throw new AccessDeniedError();
      signal.throwIfAborted();
      try {
        const enabled = await core.privateWorkflows.activate({
          ...target,
          ...fresh,
          consentDigest: preview.consentDigest,
          expiresAt: next.expiresAt ? new Date(next.expiresAt) : null,
        });
        if (
          enabled.status !== "active" ||
          enabled.commitSha !== entry.pin ||
          !enabled.triggers.some(
            (t) => t.kind === "schedule" && t.status === "active",
          )
        )
          throw new Error(
            "The schedule did not activate. Check its settings before resuming.",
          );
        await state.save(entry, signal, requestId);
      } catch (error) {
        // The activation may have committed even if its receipt failed.
        signal.throwIfAborted();
        await core.privateWorkflows.stop({ ...address, signal });
        throw error;
      }
    }

    async function command(
      raw: RoutineCommand,
      requestId: string,
    ): Promise<RoutineSnapshot> {
      const input = RoutineCommandSchema.parse(raw);
      requestKey.parse(requestId);
      return withSpan(
        {
          tracer,
          name: "work.routines.command",
          attributes: {
            "catamorphic.project.id": caller.projectId,
            "catamorphic.routine.action": input.action,
          },
        },
        async () => {
          // Serialize the whole lifecycle, including artifact publication,
          // across Slack, the panel and other replicas. Keep CAS for the
          // private document, which can also be written outside this path.
          await withReplicaClaim({
            db: options.core().db,
            name: routineClaim(caller),
            waitMs: 15_000,
            operation: ({ signal }) => apply(input, requestId, signal),
          });
          return snapshot();
        },
      );
    }
    return { snapshot, command, workflow };
  }
  return { provider, forMember };
}
