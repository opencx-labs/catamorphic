import { createHash, randomUUID } from "node:crypto";
import type {
  JsonValue,
  NoticeItem,
  ResultItem,
} from "@catamorphic/agent-protocol";
import type { DB, Json } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import { type Kysely, type Selectable, sql, type Transaction } from "kysely";
import { z } from "zod";
import type { ProjectListener } from "../triggers-service.js";
import type {
  WaitedEventOutcome,
  WaitedEventsService,
} from "../waited-events.js";
import {
  type PendingSessionEvent,
  pendingSessionEvent,
} from "../workspace-events.js";
import type { SessionLog } from "./session-log.js";
import {
  resultProvenance,
  SessionResultAttemptError,
} from "./session-results.js";

/*
 * A project checks a typed result before Work records it (ADR 0359). The
 * check is a hook, and a hook is a trigger kind (ADR 0355): when an agent
 * submits a value its schema accepts, Work asks which of the project's own
 * automations listen for `session.result-check`. With none the result is
 * recorded at once, as before. Otherwise the event is recorded as one that
 * is waited for, and the submitting call waits, a bounded time, for the runs
 * it starts. A run decides by an operation, never by what it returns:
 * `refuseResult` with a reason the agent reads. No refusal and every run
 * ended well records the result; a refusal records nothing; a run that
 * failed, was canceled or never started, or a wait that ended first, records
 * nothing either: the check fails closed.
 */

/** The event a result's check is: recorded before the result, and waited for. */
export const RESULT_CHECK_EVENT = "session.result-check";

/**
 * How long a submission waits for its check: under what agents' clients
 * allow one tool call, and the call's own `stopWaiting` ends it sooner where
 * a client allows less (ADRs 0264, 0351).
 */
export const RESULT_CHECK_WAIT_MS = 60_000;

/** Bounds of what a check's runs say. */
export const RESULT_REFUSAL_LIMITS = {
  /** One reason, in characters. */
  reason: 2_000,
  /** Refusals one check keeps: later ones change nothing it answers. */
  perCheck: 16,
} as const;

/**
 * After a check's deadline, how long before a call that finds it still
 * waiting takes it for abandoned (its server stopped): the one that waits
 * ends it at the deadline, within one look at its runs.
 */
const ABANDONED_AFTER_MS = 15_000;

/** How often a call that joined a check under way looks at it. */
const JOIN_POLL_MS = 250;

const NOTICE_REFUSED = "result_refused";
const NOTICE_UNCHECKED = "result_unchecked";

const tracer = getTracer("@catamorphic/core");

/** One run's refusal of a result. */
export interface ResultRefusal {
  runId: string;
  workflowName: string;
  /** Why, in the workflow's words: what the agent reads. */
  reason: string;
  /** ISO timestamp. */
  at: string;
}

/** What a submission's check came to. */
export type ResultCheckOutcome =
  /** No project automation listens: the caller records the result itself. */
  | { status: "unlistened" }
  /** Every run ended well and none refused: the result is this item. */
  | { status: "recorded"; itemId: string }
  /** A run refused: nothing was recorded. */
  | {
      status: "refused";
      refusals: ResultRefusal[];
      /** Why the check did not finish besides, when it did not. */
      unfinished: string | null;
    }
  /** The check did not finish: nothing was recorded. */
  | { status: "unchecked"; reason: string };

/** A run that may not refuse a result, or not any more. */
export class ResultRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResultRefusalError";
  }
}

const RefuseResultInput = z.strictObject({
  reason: z.string().trim().min(1).max(RESULT_REFUSAL_LIMITS.reason),
});

const Refusals = z.array(
  z.object({
    runId: z.string(),
    workflowName: z.string(),
    reason: z.string(),
    at: z.string(),
  }),
);

type CheckRow = Selectable<DB["result_checks"]>;
type Events = Pick<
  WaitedEventsService,
  "bound" | "listeners" | "record" | "settle" | "cancel"
>;

/** What the submitting call brings: the result, and how it is recorded. */
export interface ResultSubmission {
  projectId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  name: string;
  /** The value, accepted by its schema. */
  value: JsonValue;
  /** The commit the turn's agent began on, as `recordResult` takes it. */
  began?: { checkpoint: string; head: string };
  /** The tool call's signal that its wait should end (ADR 0264). */
  stopWaiting: AbortSignal;
  /**
   * Record the result as today, in the check's own transaction, so a result
   * is recorded exactly when its check says so. It throws
   * {@link SessionResultAttemptError} when the attempt no longer runs.
   */
  record: (trx: Transaction<DB>) => Promise<ResultItem>;
}

export class ResultChecksService {
  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      events: Events;
      log: Pick<SessionLog, "lock" | "append">;
      /** The longest a submission waits, for tests. */
      waitMs?: number;
      /** Milliseconds between a joined call's looks, for tests. */
      pollMs?: number;
    },
  ) {}

  /**
   * Check a submitted result with the project's automations, and record it
   * when they let it through. `unlistened` when none listens: nothing was
   * recorded or waited for, and the caller records the result as it did
   * before there were checks.
   */
  async check(input: ResultSubmission): Promise<ResultCheckOutcome> {
    // The cheap question first: most projects bind nothing here.
    const bound = await this.deps.events.bound({
      projectId: input.projectId,
      kind: RESULT_CHECK_EVENT,
    });
    if (!bound) return { status: "unlistened" };
    return withSpan(
      {
        tracer,
        name: "session.result.check",
        attributes: {
          "catamorphic.project.id": input.projectId,
          "catamorphic.session.id": input.sessionId,
          "catamorphic.result.name": input.name,
        },
      },
      async (span) => {
        const outcome = await this.checked(input);
        span.setAttribute("catamorphic.result.check.status", outcome.status);
        return outcome;
      },
    );
  }

  private async checked(input: ResultSubmission): Promise<ResultCheckOutcome> {
    const { db, events } = this.deps;
    const waitMs = this.deps.waitMs ?? RESULT_CHECK_WAIT_MS;
    const until = Date.now() + waitMs;
    const chat = await db
      .selectFrom("agent_sessions as session")
      .innerJoin("projects", "projects.id", "session.project_id")
      .select([
        "session.agent_id",
        "session.parent_session_id",
        "projects.tenant_id",
      ])
      .where("session.id", "=", input.sessionId)
      .where("session.project_id", "=", input.projectId)
      .executeTakeFirstOrThrow();
    const provenance = await resultProvenance(db, input);
    const event = await pendingSessionEvent({
      db,
      sessionId: input.sessionId,
      kind: RESULT_CHECK_EVENT,
      detail: {
        name: input.name,
        value: input.value,
        sessionId: input.sessionId,
        turnId: input.turnId,
        attemptId: input.attemptId,
        agentId: chat.agent_id,
        // The chat that started the submitting one, when it is a subsession.
        parentSessionId: chat.parent_session_id,
        input: provenance.input
          ? {
              itemId: provenance.input.itemId,
              position: provenance.input.position,
              kind: provenance.input.kind,
            }
          : null,
        commit: provenance.commit,
      },
    });
    const listeners = await events.listeners({ event });
    if (listeners.length === 0) return { status: "unlistened" };
    const submission = createHash("sha256")
      .update(
        JSON.stringify([
          input.name,
          input.value,
          provenance.input?.itemId ?? null,
        ]),
      )
      .digest("hex");
    // At most twice: once more after a check its server abandoned.
    for (const _try of [1, 2]) {
      const earlier = await this.open({ input, event, submission, until });
      if (!earlier) {
        return this.run({
          input,
          event,
          listeners,
          until,
          tenantId: chat.tenant_id,
        });
      }
      const joined = await this.join({
        row: earlier,
        until,
        signal: input.stopWaiting,
        tenantId: chat.tenant_id,
      });
      if (joined) return joined;
    }
    return {
      status: "unchecked",
      reason: "an earlier check of the same value could not be ended",
    };
  }

  /**
   * Open this submission's check, unless one of the same submission is under
   * way or already recorded it: that one is answered instead. Under the
   * session's lock, which a check's ending takes too, so two calls with the
   * same value never both open one.
   */
  private async open(input: {
    input: ResultSubmission;
    event: PendingSessionEvent;
    submission: string;
    until: number;
  }): Promise<CheckRow | undefined> {
    const call = input.input;
    return this.deps.db.transaction().execute(async (trx) => {
      await this.deps.log.lock(trx, call.sessionId);
      const earlier = await trx
        .selectFrom("result_checks")
        .selectAll()
        .where("turn_id", "=", call.turnId)
        .where("submission", "=", input.submission)
        .where("status", "in", ["waiting", "recorded"])
        .orderBy("created_at", "desc")
        .limit(1)
        .executeTakeFirst();
      if (earlier) return earlier;
      await trx
        .insertInto("result_checks")
        .values({
          event_id: input.event.id,
          project_id: call.projectId,
          session_id: call.sessionId,
          turn_id: call.turnId,
          attempt_id: call.attemptId,
          name: call.name,
          submission: input.submission,
          deadline_at: new Date(input.until),
        })
        .execute();
      return undefined;
    });
  }

  /** Record the event, wait for its runs, and end the check by how they ended. */
  private async run(input: {
    input: ResultSubmission;
    event: PendingSessionEvent;
    listeners: readonly ProjectListener[];
    until: number;
    tenantId: string;
  }): Promise<ResultCheckOutcome> {
    const { events } = this.deps;
    const { event } = input;
    const waited = await (async (): Promise<
      WaitedEventOutcome | { error: string }
    > => {
      try {
        await events.record({ event });
        return await events.settle({
          event,
          listeners: input.listeners,
          deadlineAt: () => input.until,
          signal: input.input.stopWaiting,
        });
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })();
    const outcome = await this.close({ ...input, waited }).catch(
      async (error: unknown) => {
        // The check could not be ended with its result (the database, or
        // the recording itself): end it plainly, so no run goes on refusing
        // a check nobody waits for, and let the call fail as it would have.
        await this.deps.db
          .updateTable("result_checks")
          .set({
            status: "unchecked",
            reason: "Work could not end the check",
            settled_at: new Date(),
          })
          .where("event_id", "=", event.id)
          .where("status", "=", "waiting")
          .execute()
          .catch(() => undefined);
        await events.cancel({
          tenantId: input.tenantId,
          event,
          reason: "The check of a result could not be ended",
        });
        throw error;
      },
    );
    // Whatever still runs is no longer waited for, and decides nothing.
    if ("error" in waited || waited.status !== "settled")
      await events.cancel({
        tenantId: input.tenantId,
        event,
        reason:
          outcome.status === "refused"
            ? "The result it checks was refused"
            : "The check of a result ended before this run did",
      });
    return outcome;
  }

  /**
   * End a check, once: read its refusals and flip its status under the
   * session's lock, in the transaction that records the result when it
   * passed. From then no run refuses it. What was not recorded leaves a
   * notice in the chat's log saying why.
   */
  private async close(input: {
    input: ResultSubmission;
    event: PendingSessionEvent;
    waited: WaitedEventOutcome | { error: string };
  }): Promise<ResultCheckOutcome> {
    const call = input.input;
    const { db, log } = this.deps;
    return db.transaction().execute(async (trx) => {
      await log.lock(trx, call.sessionId);
      const row = await trx
        .selectFrom("result_checks")
        .selectAll()
        .where("event_id", "=", input.event.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      // Ended already by a call that took it for abandoned.
      if (row.status !== "waiting") return outcomeOf(row);
      const refusals = Refusals.parse(row.refusals);
      const unfinished = whyUnfinished(input.waited);
      const settle = (
        set: Pick<CheckRow, "status"> &
          Partial<Pick<CheckRow, "reason" | "result_item_id">>,
      ) =>
        trx
          .updateTable("result_checks")
          .set({ ...set, settled_at: new Date() })
          .where("event_id", "=", input.event.id)
          .execute();
      const notice = (code: string, text: string) =>
        log.append(trx, {
          sessionId: call.sessionId,
          events: [
            {
              type: "item.added",
              item: noticeItem({
                call,
                code,
                text,
                data: { name: call.name, event: input.event.id },
              }),
            },
          ],
        });
      if (refusals.length > 0) {
        await settle({ status: "refused", reason: unfinished });
        await notice(
          NOTICE_REFUSED,
          `This project's check refused the ${call.name} result, so it was not recorded. ${refusals.map((refusal) => `${refusal.workflowName}: ${refusal.reason}`).join("; ")}`,
        );
        return { status: "refused", refusals, unfinished };
      }
      if (unfinished !== null) {
        await settle({ status: "unchecked", reason: unfinished });
        await notice(
          NOTICE_UNCHECKED,
          `This project's check of the ${call.name} result did not finish, so it was not recorded: ${unfinished}.`,
        );
        return { status: "unchecked", reason: unfinished };
      }
      try {
        const item = await call.record(trx);
        await settle({ status: "recorded", result_item_id: item.id });
        return { status: "recorded", itemId: item.id };
      } catch (error) {
        // The attempt was taken over or its turn ended while it was
        // checked: nothing is recorded, as for any late submission.
        if (!(error instanceof SessionResultAttemptError)) throw error;
        await settle({ status: "unchecked", reason: error.message });
        return { status: "unchecked", reason: error.message };
      }
    });
  }

  /**
   * Answer a call with the check of the same submission it found: at once
   * when that one recorded the result, else when it ends. Undefined when it
   * was abandoned and is now ended, so the caller opens a check of its own.
   */
  private async join(input: {
    row: CheckRow;
    until: number;
    signal: AbortSignal;
    tenantId: string;
  }): Promise<ResultCheckOutcome | undefined> {
    const { db } = this.deps;
    const pollMs = this.deps.pollMs ?? JOIN_POLL_MS;
    for (let row = input.row; ; ) {
      if (row.status !== "waiting") return outcomeOf(row);
      if (Date.now() > row.deadline_at.getTime() + ABANDONED_AFTER_MS) {
        const reason = "the server that waited for it stopped before it ended";
        const ended = await db
          .updateTable("result_checks")
          .set({ status: "unchecked", reason, settled_at: new Date() })
          .where("event_id", "=", row.event_id)
          .where("status", "=", "waiting")
          .executeTakeFirst();
        if (ended.numUpdatedRows > 0n)
          await this.deps.events.cancel({
            tenantId: input.tenantId,
            event: { id: row.event_id, projectId: row.project_id },
            reason: "The check of a result was abandoned",
          });
        return undefined;
      }
      if (input.signal.aborted)
        return {
          status: "unchecked",
          reason:
            "the same value is still being checked for an earlier call, and Work stopped waiting for it",
        };
      if (Date.now() >= input.until)
        return {
          status: "unchecked",
          reason:
            "the same value is still being checked for an earlier call, which has not ended",
        };
      await pause(pollMs, input.signal);
      row = await db
        .selectFrom("result_checks")
        .selectAll()
        .where("event_id", "=", row.event_id)
        .executeTakeFirstOrThrow();
    }
  }

  /**
   * `host["catamorphic.sessions"].refuseResult`: a run refuses the result
   * its event asks about, with a reason for the agent. Only a run that
   * event started for one of the project's own automations may (the stamp
   * `workflow_runs.event_id`, which only the dispatcher writes, as for a
   * command `in: "setup"`, ADR 0355), and only while the submission still
   * waits for its check. Saying the same thing again changes nothing, so a
   * step that runs again is answered alike.
   */
  async refuse(input: {
    projectId: string;
    runId: string;
    args: unknown;
  }): Promise<{ refused: true }> {
    return withSpan(
      {
        tracer,
        name: "session.result.refuse",
        attributes: {
          "catamorphic.project.id": input.projectId,
          "catamorphic.run.id": input.runId,
        },
      },
      async (span) => {
        const { reason } = RefuseResultInput.parse(input.args);
        const { db } = this.deps;
        const run = await db
          .selectFrom("workflow_runs as run")
          .innerJoin(
            "workflow_enablements as enablement",
            "enablement.id",
            "run.workflow_enablement_id",
          )
          .select([
            "run.event_id",
            "run.workflow_name",
            "enablement.owner_kind",
          ])
          .where("run.id", "=", input.runId)
          .where("run.project_id", "=", input.projectId)
          .executeTakeFirst();
        const eventId =
          run?.event_id && run.owner_kind === "project" ? run.event_id : null;
        const check = eventId
          ? await db
              .selectFrom("result_checks")
              .select(["status", "refusals", "name", "session_id"])
              .where("event_id", "=", eventId)
              .where("project_id", "=", input.projectId)
              .executeTakeFirst()
          : undefined;
        if (!run || !eventId || !check)
          throw new ResultRefusalError(
            `Only a run a result's check started refuses it: a project automation's run of a workflow bound to ${RESULT_CHECK_EVENT}, started by that event. This run was not.`,
          );
        span.setAttribute("catamorphic.session.id", check.session_id);
        span.setAttribute("catamorphic.result.name", check.name);
        const said = Refusals.parse(check.refusals);
        const same = (refusal: ResultRefusal) =>
          refusal.runId === input.runId && refusal.reason === reason;
        if (said.some(same)) return { refused: true };
        const entry: ResultRefusal = {
          runId: input.runId,
          workflowName: run.workflow_name,
          reason,
          at: new Date().toISOString(),
        };
        // One statement: a check that ended meanwhile takes nothing.
        const taken = await db
          .updateTable("result_checks")
          .set({
            refusals: sql<Json>`refusals || ${JSON.stringify([entry])}::jsonb`,
          })
          .where("event_id", "=", eventId)
          .where("status", "=", "waiting")
          .where(sql<boolean>`deadline_at > now()`)
          .where(
            sql<boolean>`jsonb_array_length(refusals) < ${RESULT_REFUSAL_LIMITS.perCheck}`,
          )
          .executeTakeFirst();
        if (taken.numUpdatedRows > 0n) return { refused: true };
        const now = await db
          .selectFrom("result_checks")
          .select(["status", "refusals"])
          .where("event_id", "=", eventId)
          .executeTakeFirstOrThrow();
        // Said by another try of this step meanwhile, or the check holds
        // as many refusals as it keeps: the result is refused either way.
        const kept = Refusals.parse(now.refusals);
        if (
          kept.some(same) ||
          (now.status === "waiting" &&
            kept.length >= RESULT_REFUSAL_LIMITS.perCheck)
        )
          return { refused: true };
        throw new ResultRefusalError(
          now.status === "waiting"
            ? `Work no longer waits for this check of the ${check.name} result: its time ran out.`
            : `Work no longer waits for this check of the ${check.name} result: it ended (${now.status}).`,
        );
      },
    );
  }
}

/** A check that ended, as the call it answers reads it. */
function outcomeOf(row: CheckRow): ResultCheckOutcome {
  if (row.status === "recorded" && row.result_item_id)
    return { status: "recorded", itemId: row.result_item_id };
  if (row.status === "refused")
    return {
      status: "refused",
      refusals: Refusals.parse(row.refusals),
      unfinished: row.reason,
    };
  return {
    status: "unchecked",
    reason: row.reason ?? "it ended without saying why",
  };
}

/**
 * Why a wait for a check's runs did not end with every run completed, or
 * null when it did: a run that failed or was canceled, a listener that
 * started no run, the deadline, or the call's own wait ending.
 */
function whyUnfinished(
  waited: WaitedEventOutcome | { error: string },
): string | null {
  if ("error" in waited) return waited.error;
  const running = waited.runs
    .filter((run) => !ENDED.includes(run.status))
    .map((run) => run.workflowName);
  if (waited.status === "timed-out")
    return `its time ran out before ${running.length > 0 ? running.join(", ") : "its workflows"} ended, so ${running.length === 1 ? "it was" : "they were"} canceled`;
  if (waited.status === "aborted")
    return `Work stopped waiting before ${running.length > 0 ? running.join(", ") : "its workflows"} ended, so ${running.length === 1 ? "it was" : "they were"} canceled`;
  const failed = [
    ...waited.runs
      .filter((run) => run.status !== "completed")
      .map(
        (run) =>
          `${run.workflowName} ${run.status === "canceled" ? "was canceled" : "failed"}${run.error ? ` (${run.error})` : ""}`,
      ),
    ...waited.unstarted.map(
      (listener) =>
        `${listener.workflowName} did not start (${listener.reason})`,
    ),
  ];
  return failed.length > 0 ? failed.join("; ") : null;
}

const ENDED: readonly string[] = ["completed", "failed", "canceled"];

/** A line Work writes in the chat's log about a result it did not record. */
function noticeItem(input: {
  call: Pick<ResultSubmission, "sessionId" | "turnId" | "attemptId">;
  code: string;
  text: string;
  data: NoticeItem["data"];
}): NoticeItem {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    sessionId: input.call.sessionId,
    turnId: input.call.turnId,
    attemptId: input.call.attemptId,
    parentItemId: null,
    position: 0,
    status: "completed",
    nativeRef: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    endedAt: now,
    kind: "notice",
    code: input.code,
    text: input.text,
    data: input.data,
  };
}

/**
 * What `submit_result` answers for a check that recorded nothing: the
 * reasons a run gave, or why the check did not finish, and what to do.
 */
export function resultCheckRefusal(input: {
  name: string;
  outcome: Extract<ResultCheckOutcome, { status: "refused" | "unchecked" }>;
}): string {
  const { name, outcome } = input;
  if (outcome.status === "refused")
    return [
      `This project checks the ${name} result before it is recorded, and the check refused it:`,
      ...outcome.refusals.map(
        (refusal) => `- ${refusal.workflowName}: ${refusal.reason}`,
      ),
      "Correct the value and submit it again.",
    ].join("\n");
  return `This project checks the ${name} result before it is recorded, and the check did not finish: ${outcome.reason}. Submit it again. If the check keeps failing, say so in your reply: only the project's people can fix the check or turn it off.`;
}

/** Wait `ms`, or until `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
