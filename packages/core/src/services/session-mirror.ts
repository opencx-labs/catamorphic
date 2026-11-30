import {
  type AgentTodo,
  assertSessionMetadata,
  type Item,
  type ResultItem,
  type SessionSnapshot,
  type StoredSessionEvent,
} from "@catamorphic/agent-protocol";
import {
  type DB,
  type Json,
  type JsonObject,
  jsonbText,
} from "@catamorphic/db";
import { type Kysely, type Selectable, sql } from "kysely";
import type { Identity } from "../identity.js";
import type { AgentSessionSource } from "./agent-sessions-service.js";
import { AccessDeniedError } from "./artifact-scope.js";
import type { ConnectionAdmissionService } from "./connection-admission.js";
import type { ExecutionAllocationsService } from "./execution-allocations-service.js";
import {
  admissionPolicy,
  type ExecutionEnvironmentsService,
} from "./execution-environments-service.js";
import { RESULT_CHECK_EVENT } from "./sessions/result-checks.js";
import { type SessionLog, SessionLogGapError } from "./sessions/session-log.js";
import { itemFromRow } from "./sessions/session-rows.js";

/**
 * The session was continued on THIS backend: its authority moved here, so
 * the mirror source must stop pushing (the conversation forked; this side
 * owns it now).
 */
export class SessionMirrorDivergedError extends Error {
  constructor(readonly sessionId: string) {
    super(
      `Agent session '${sessionId}' was continued on this server; the mirror source must stop pushing`,
    );
    this.name = "SessionMirrorDivergedError";
  }
}

/**
 * The mirror's copy ends at `sequence`, not where the push began: the
 * source resends from there (or a base when this side has no copy).
 */
export class SessionMirrorBehindError extends Error {
  constructor(
    readonly sessionId: string,
    readonly sequence: number,
  ) {
    super(`The mirror of session '${sessionId}' is at event ${sequence}`);
    this.name = "SessionMirrorBehindError";
  }
}

/**
 * One mirror push (ADR 0197): the source's log after this copy's last
 * sequence, or, for a copy that does not exist yet, a full snapshot to
 * start from and the events after it.
 */
export type SessionMirrorInput = {
  authority: { hostId: string; revision: number };
  title?: string | null;
  icon?: string | null;
  source?: AgentSessionSource;
  /**
   * The source session's PROJECT-agent slug, when it ran one: project
   * agent definitions are committed files that sync between backends,
   * so when this side has the same slug (and the caller's scope covers
   * it), the copy continues on the SAME agent instead of the default.
   */
  agentSlug?: string;
  todos?: AgentTodo[];
  workStatus?: "open" | "completed";
  /** Every turn, item, request and thread at `base.sequence`, for a new copy. */
  base?: SessionSnapshot;
  events: StoredSessionEvent[];
  /** The source's workflow-facing session events, so automations here see them. */
  projectEvents?: Array<{
    id: string;
    kind: string;
    occurredAt: string;
    payload: JsonObject;
  }>;
};

/** Persist a mirror push atomically against local authority and the log. */
export async function writeSessionMirror({
  db,
  log,
  executionAllocations,
  identity,
  projectId,
  sessionId,
  input,
  agentId,
  acceptsResult,
  mirrorAdmission,
  mirrorConnections,
}: {
  db: Kysely<DB>;
  log: SessionLog;
  executionAllocations: ExecutionAllocationsService;
  identity: Identity;
  projectId: string;
  sessionId: string;
  input: SessionMirrorInput;
  agentId: string | null;
  /**
   * Whether this side's definition of the chat's agent accepts a pushed
   * result (ADR 0323). One it does not is kept as `failed`: readers skip it.
   */
  acceptsResult: (item: ResultItem) => boolean;
  mirrorAdmission?: Awaited<ReturnType<ExecutionEnvironmentsService["admit"]>>;
  mirrorConnections?: Awaited<ReturnType<ConnectionAdmissionService["admit"]>>;
}): Promise<{ session: Selectable<DB["agent_sessions"]>; sequence: number }> {
  return db.transaction().execute(async (trx) => {
    // The source's history is not new activity here: no workflow fires on it.
    await sql`select set_config('catamorphic.suppress_session_events', 'true', true)`.execute(
      trx,
    );
    const current = await trx
      .selectFrom("agent_sessions")
      .selectAll()
      .where("id", "=", sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (
      current &&
      (current.project_id !== projectId ||
        current.external_user_id !== identity.externalUserId)
    )
      throw new AccessDeniedError();
    if (
      current &&
      current.authority_host_id !== "unassigned" &&
      (current.authority_host_id !== input.authority.hostId ||
        Number(current.authority_revision) > input.authority.revision)
    )
      throw new SessionMirrorDivergedError(sessionId);
    if (!current && !input.base)
      throw new SessionMirrorBehindError(sessionId, 0);
    // A mirror that logged nothing holds only a base, or the history it
    // had before the log (a chat converted by migration 045, whose
    // sequence means nothing to the source). Its source's base replaces it
    // whole; a copy with a log of its own never is (that is `diverged`).
    const unlogged =
      current !== undefined &&
      Number(current.mirror_sequence) > 0 &&
      !(await log.hasLogged(trx, sessionId));
    // This copy logged events of its own past what was mirrored to it: the
    // source's next events would land on them, so the copies diverged.
    if (
      current &&
      !unlogged &&
      Number(current.mirror_sequence) > 0 &&
      Number(current.event_sequence) > Number(current.mirror_sequence)
    )
      throw new SessionMirrorDivergedError(sessionId);
    const allocation =
      !current && mirrorAdmission
        ? await executionAllocations.create({
            identity,
            projectId,
            environmentName: mirrorAdmission.environmentName,
            workloadKind: "agent",
            rootWorkloadId: sessionId,
            workerNodeId: mirrorAdmission.runtime.workerNodeId,
            policy: admissionPolicy({
              admission: mirrorAdmission,
              connections: mirrorConnections ?? [],
            }),
            transaction: trx,
          })
        : undefined;
    if (!current) {
      if (!allocation || !mirrorAdmission)
        throw new Error("A new mirror needs an admitted Environment");
      await trx
        .insertInto("agent_sessions")
        .values({
          id: sessionId,
          project_id: projectId,
          external_user_id: identity.externalUserId,
          source: input.source ?? "api",
          agent_id: agentId,
          model: null,
          model_effort: null,
          system_prompt: null,
          sandbox_id: null,
          allocation_id: allocation.id,
          environment_name: mirrorAdmission.environmentName,
          status: "active",
          base_commit_sha: null,
          title: input.title ?? null,
          icon: input.icon ?? null,
          work_status: input.workStatus ?? "open",
          todos: sql<Json>`${jsonbText(input.todos ?? [])}::jsonb`,
          authority_host_id: input.authority.hostId,
          authority_revision: input.authority.revision,
          authority_seen_at: new Date(),
        })
        .execute();
    }
    // The source's native threads live on its machine: the copy keeps them
    // for the turns that name them, as unavailable, so a turn here starts a
    // thread of its own and is handed the history (ADR 0198).
    // A pushed result is the pusher's word: it counts only if this side's
    // schema accepts it.
    const checked = (item: Item): Item =>
      item.kind === "result" &&
      item.status === "completed" &&
      !acceptsResult(item)
        ? { ...item, status: "failed" }
        : item;
    const away = <T extends { status: string }>(thread: T): T => ({
      ...thread,
      status: "unavailable",
    });
    if (
      input.base &&
      (!current || Number(current.event_sequence) === 0 || unlogged)
    ) {
      if (unlogged) await log.clearUnlogged(trx, { sessionId });
      await log.importSnapshot(trx, {
        sessionId,
        snapshot: {
          ...input.base,
          items: input.base.items.map(checked),
          providerThreads: input.base.providerThreads.map(away),
        },
      });
      // What was set on the session before this copy existed (ADR 0226),
      // held to a write's limits; later changes arrive as its events.
      assertSessionMetadata(input.base.session.metadata);
      await trx
        .updateTable("agent_sessions")
        .set({
          metadata: sql<Json>`${jsonbText(input.base.session.metadata)}::jsonb`,
        })
        .where("id", "=", sessionId)
        .execute();
    }
    const events = input.events.map((stored) =>
      stored.event.type === "provider_thread.changed"
        ? {
            ...stored,
            event: { ...stored.event, thread: away(stored.event.thread) },
          }
        : stored.event.type === "item.added" ||
            stored.event.type === "item.changed"
          ? {
              ...stored,
              event: { ...stored.event, item: checked(stored.event.item) },
            }
          : stored,
    );
    let sequence: number;
    try {
      sequence = await log.replicate(trx, { sessionId, events });
    } catch (error) {
      if (error instanceof SessionLogGapError)
        throw new SessionMirrorBehindError(sessionId, error.expected - 1);
      throw error;
    }
    const session = await trx
      .updateTable("agent_sessions")
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.workStatus ? { work_status: input.workStatus } : {}),
        ...(input.todos
          ? { todos: sql<Json>`${jsonbText(input.todos)}::jsonb` }
          : {}),
        updated_at: new Date(),
        authority_host_id: input.authority.hostId,
        authority_revision: input.authority.revision,
        authority_seen_at: new Date(),
        mirror_sequence: sequence,
      })
      .where("id", "=", sessionId)
      .returningAll()
      .executeTakeFirstOrThrow();
    for (const event of input.projectEvents ?? []) {
      if (
        event.payload.sessionId !== sessionId ||
        !event.kind.startsWith("session.")
      )
        throw new AccessDeniedError();
      // A result's check is asked and answered where the agent submitted
      // it (ADR 0359): nobody here waits for this one.
      if (event.kind === RESULT_CHECK_EVENT) continue;
      const snapshot = event.payload.session;
      // A recorded result is announced only for an item this side accepted,
      // with that item's own fields, and as the pusher's doing.
      let detail = event.payload.detail;
      if (event.kind === "session.result-recorded") {
        const resultId =
          detail && typeof detail === "object" && !Array.isArray(detail)
            ? detail.resultId
            : undefined;
        const stored =
          typeof resultId === "string"
            ? await trx
                .selectFrom("agent_items")
                .select("payload")
                .where("session_id", "=", sessionId)
                .where("id", "=", resultId)
                .where("kind", "=", "result")
                .where("status", "=", "completed")
                .executeTakeFirst()
            : undefined;
        const item = stored ? itemFromRow(stored) : undefined;
        if (item?.kind !== "result") continue;
        detail = {
          resultId: item.id,
          name: item.name,
          value: item.value,
          turnId: item.turnId,
          attemptId: item.attemptId,
          input: item.input,
          commit: item.commit,
          recordedAt: item.createdAt,
        };
      }
      await trx
        .insertInto("project_events")
        .values({
          id: event.id,
          project_id: projectId,
          source: "session",
          kind: event.kind,
          external_id: `${input.authority.hostId}:${event.id}`,
          occurred_at: new Date(event.occurredAt),
          payload: {
            ...event.payload,
            // Automations act on who did it: only the pusher, this chat's
            // own agent or Work may be named; anyone else is the pusher.
            ...(detail === undefined ? {} : { detail }),
            actor:
              event.kind === "session.result-recorded"
                ? { kind: "user", externalUserId: identity.externalUserId }
                : mirroredActor(event.payload.actor, {
                    sessionId,
                    externalUserId: identity.externalUserId,
                  }),
            sessionId,
            externalUserId: identity.externalUserId,
            agentId: session.agent_id,
            session:
              snapshot &&
              typeof snapshot === "object" &&
              !Array.isArray(snapshot)
                ? { ...snapshot, id: sessionId }
                : {},
          },
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
    return { session, sequence };
  });
}

/** A mirrored event's actor, as far as the pushing copy may claim it. */
function mirroredActor(
  actor: unknown,
  own: { sessionId: string; externalUserId: string },
): JsonObject {
  const pusher: JsonObject = {
    kind: "user",
    externalUserId: own.externalUserId,
  };
  if (!actor || typeof actor !== "object" || Array.isArray(actor))
    return pusher;
  const claimed = actor as JsonObject;
  if (claimed.kind === "system") return claimed;
  if (claimed.kind === "user" && claimed.externalUserId === own.externalUserId)
    return claimed;
  if (claimed.kind === "agent" && claimed.sessionId === own.sessionId)
    return claimed;
  return pusher;
}
