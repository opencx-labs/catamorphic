import type {
  Item,
  SessionMessageAuthor,
  SessionSnapshot,
  Turn,
} from "@catamorphic/agent-protocol";
import type { DB } from "@catamorphic/db";
import type { Kysely, Transaction } from "kysely";
import {
  attemptFromRow,
  endingFromColumn,
  itemFromRow,
  providerThreadFromRow,
  requestFromRow,
  sessionFieldsFromRow,
  turnFromRow,
} from "./session-rows.js";
import { endingLine } from "./turn-endings.js";

type Executor = Kysely<DB> | Transaction<DB>;

/** Turns a snapshot carries; older ones page in by item position. */
export const SNAPSHOT_TURNS = 30;
/** Items one page of history carries. */
export const HISTORY_PAGE_ITEMS = 400;

/**
 * A bounded snapshot at one sequence (ADR 0197): the session's fields, its
 * recent turns with their attempts and items, every turn still waiting or
 * working, and open requests. One repeatable-read transaction, so the
 * sequence describes exactly what it holds.
 */
export async function readSnapshot(input: {
  db: Kysely<DB>;
  sessionId: string;
  turns?: number;
}): Promise<SessionSnapshot> {
  return input.db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const session = await trx
        .selectFrom("agent_sessions")
        .selectAll()
        .where("id", "=", input.sessionId)
        .executeTakeFirstOrThrow();
      const recent = await trx
        .selectFrom("agent_turns")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .orderBy("ordinal", "desc")
        .limit(input.turns ?? SNAPSHOT_TURNS)
        .execute();
      const pending = await trx
        .selectFrom("agent_turns")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .where("status", "in", [
          "queued",
          "held",
          "preparing",
          "running",
          "waiting",
          "finalizing",
        ])
        .execute();
      const turnRows = new Map(
        [...recent, ...pending].map((row) => [row.id, row]),
      );
      const turns = [...turnRows.values()]
        .map(turnFromRow)
        .sort((a, b) => a.ordinal - b.ordinal);
      // Items from the earliest recent turn's first item on, plus inputs of
      // queued turns (and notices) wherever they are. When that turn is the
      // session's first (or it has none), what came before it (a message
      // delivered to read, a notice) is part of the snapshot, up to a page.
      const earliest = turns[0];
      const earlierTurn = earliest
        ? await trx
            .selectFrom("agent_turns")
            .select("id")
            .where("session_id", "=", input.sessionId)
            .where("ordinal", "<", earliest.ordinal)
            .limit(1)
            .executeTakeFirst()
        : undefined;
      const firstOfEarliest = earliest
        ? await firstPosition(trx, input.sessionId, earliest.id)
        : null;
      const from =
        earliest && earlierTurn
          ? firstOfEarliest
          : await leadingPage(trx, {
              sessionId: input.sessionId,
              before: firstOfEarliest,
            });
      const itemRows = await trx
        .selectFrom("agent_items")
        .select("payload")
        .where("session_id", "=", input.sessionId)
        .$if(from !== null, (query) =>
          query.where((eb) =>
            eb.or([
              eb("position", ">=", String(from ?? 0)),
              eb(
                "turn_id",
                "in",
                pending.length > 0
                  ? pending.map((row) => row.id)
                  : ["00000000-0000-0000-0000-000000000000"],
              ),
            ]),
          ),
        )
        .orderBy("position")
        .execute();
      const older =
        from !== null
          ? await trx
              .selectFrom("agent_items")
              .select("position")
              .where("session_id", "=", input.sessionId)
              .where("position", "<", String(from))
              .limit(1)
              .executeTakeFirst()
          : undefined;
      const attempts = turns.length
        ? await trx
            .selectFrom("agent_turn_attempts")
            .selectAll()
            .where(
              "turn_id",
              "in",
              turns.map((turn) => turn.id),
            )
            .execute()
        : [];
      const requests = await trx
        .selectFrom("agent_runtime_requests")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .where((eb) =>
          eb.or([
            eb("status", "=", "pending"),
            eb(
              "turn_id",
              "in",
              turns.length ? turns.map((turn) => turn.id) : [""],
            ),
          ]),
        )
        .execute();
      const threads = await trx
        .selectFrom("agent_provider_threads")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .execute();
      return {
        sequence: Number(session.event_sequence),
        session: sessionFieldsFromRow(session),
        turns,
        attempts: attempts.map(attemptFromRow),
        items: itemRows.map(itemFromRow),
        requests: requests.map(requestFromRow),
        providerThreads: threads.map(providerThreadFromRow),
        olderBefore: older && from !== null ? from : null,
      };
    });
}

async function firstPosition(
  db: Executor,
  sessionId: string,
  turnId: string,
): Promise<number | null> {
  const row = await db
    .selectFrom("agent_items")
    .select((eb) => eb.fn.min("position").as("position"))
    .where("session_id", "=", sessionId)
    .where("turn_id", "=", turnId)
    .executeTakeFirst();
  return row?.position === null || row?.position === undefined
    ? null
    : Number(row.position);
}

/**
 * Where a page of what came before the session's first turn starts, or
 * null when all of it fits in one.
 */
async function leadingPage(
  db: Executor,
  input: { sessionId: string; before: number | null },
): Promise<number | null> {
  const row = await db
    .selectFrom("agent_items")
    .select("position")
    .where("session_id", "=", input.sessionId)
    .$if(input.before !== null, (query) =>
      query.where("position", "<", String(input.before ?? 0)),
    )
    .orderBy("position", "desc")
    .offset(HISTORY_PAGE_ITEMS - 1)
    .limit(1)
    .executeTakeFirst();
  return row ? Number(row.position) : null;
}

/**
 * Every turn, item, request and thread of a session at one sequence: what a
 * mirror sends to start a copy elsewhere (ADR 0197).
 */
export async function readFullSnapshot(input: {
  db: Kysely<DB>;
  sessionId: string;
}): Promise<SessionSnapshot> {
  return input.db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const session = await trx
        .selectFrom("agent_sessions")
        .selectAll()
        .where("id", "=", input.sessionId)
        .executeTakeFirstOrThrow();
      const turns = await trx
        .selectFrom("agent_turns")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .orderBy("ordinal")
        .execute();
      const items = await trx
        .selectFrom("agent_items")
        .select("payload")
        .where("session_id", "=", input.sessionId)
        .orderBy("position")
        .execute();
      const attempts = await trx
        .selectFrom("agent_turn_attempts")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .execute();
      const requests = await trx
        .selectFrom("agent_runtime_requests")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .execute();
      const threads = await trx
        .selectFrom("agent_provider_threads")
        .selectAll()
        .where("session_id", "=", input.sessionId)
        .execute();
      return {
        sequence: Number(session.event_sequence),
        session: sessionFieldsFromRow(session),
        turns: turns.map(turnFromRow),
        attempts: attempts.map(attemptFromRow),
        items: items.map(itemFromRow),
        requests: requests.map(requestFromRow),
        providerThreads: threads.map(providerThreadFromRow),
        olderBefore: null,
      };
    });
}

/** Items before `before`, newest page first, with the next cursor. */
export async function readItemsBefore(input: {
  db: Executor;
  sessionId: string;
  before: number;
  limit?: number;
}): Promise<{ items: Item[]; olderBefore: number | null }> {
  const limit = input.limit ?? HISTORY_PAGE_ITEMS;
  const rows = await input.db
    .selectFrom("agent_items")
    .select(["payload", "position"])
    .where("session_id", "=", input.sessionId)
    .where("position", "<", String(input.before))
    .orderBy("position", "desc")
    .limit(limit + 1)
    .execute();
  const page = rows.slice(0, limit).reverse();
  return {
    items: page.map(itemFromRow),
    olderBefore:
      rows.length > limit && page[0] ? Number(page[0].position) : null,
  };
}

/**
 * The conversation as people read it: user and assistant messages and
 * notices, in order, without work steps. What session tools, workflows'
 * `history`, and peers read.
 */
/**
 * One line of a chat as people read it (ADR 0217): the person's message
 * (`user`), words another agent, an assistant or a workflow sent
 * (`inbound`, with its sender), Work's notification about a task the
 * agent started (`notification`), the agent's reply, or a notice.
 */
export interface TranscriptMessage {
  id: string;
  role: "user" | "inbound" | "notification" | "assistant" | "system";
  content: string;
  turnId: string | null;
  status: Item["status"];
  createdAt: string;
  author: SessionMessageAuthor | null;
}

export async function readTranscript(input: {
  db: Executor;
  sessionId: string;
  /** Up to and including this item. */
  through?: string;
  limit?: number;
}): Promise<TranscriptMessage[]> {
  let throughPosition: number | undefined;
  if (input.through) {
    const row = await input.db
      .selectFrom("agent_items")
      .select("position")
      .where("session_id", "=", input.sessionId)
      .where("id", "=", input.through)
      .executeTakeFirst();
    if (row) throughPosition = Number(row.position);
  }
  const rows = await input.db
    .selectFrom("agent_items")
    .select("payload")
    .where("session_id", "=", input.sessionId)
    .where("kind", "in", [
      "user_message",
      "inbound_message",
      "task_notification",
      "assistant_message",
      "notice",
    ])
    .$if(throughPosition !== undefined, (query) =>
      query.where("position", "<=", String(throughPosition ?? 0)),
    )
    .orderBy("position", "desc")
    .$if(input.limit !== undefined, (query) => query.limit(input.limit ?? 0))
    .execute();
  const messages = rows
    .reverse()
    .map(itemFromRow)
    .flatMap((item): TranscriptMessage[] => {
      if (item.kind === "user_message" || item.kind === "inbound_message")
        return [
          {
            id: item.id,
            role: item.kind === "user_message" ? "user" : "inbound",
            content: item.text,
            turnId: item.turnId,
            status: item.status,
            createdAt: item.createdAt,
            author: item.kind === "user_message" ? item.author : item.from,
          },
        ];
      if (item.kind === "task_notification")
        return [
          {
            id: item.id,
            role: "notification",
            content: item.detail.trim()
              ? `${item.summary}\n${item.detail}`
              : item.summary,
            turnId: item.turnId,
            status: item.status,
            createdAt: item.createdAt,
            author: null,
          },
        ];
      if (item.kind === "assistant_message")
        return item.text.trim() || item.status === "in_progress"
          ? [
              {
                id: item.id,
                role: "assistant",
                content: item.text,
                turnId: item.turnId,
                status: item.status,
                createdAt: item.createdAt,
                author: null,
              },
            ]
          : [];
      if (item.kind === "notice")
        return [
          {
            id: item.id,
            role: "system",
            content: item.text,
            turnId: item.turnId,
            status: item.status,
            createdAt: item.createdAt,
            author: null,
          },
        ];
      return [];
    });
  // A chat read up to one of its items is read as it stood then.
  return input.through
    ? messages
    : withEndings({ db: input.db, sessionId: input.sessionId, messages });
}

/**
 * The transcript with a line after each turn that ended without
 * completing and whose record says why (ADR 0357): who stopped it, or what
 * cut it short when nobody did, and whether it continued by itself. A
 * reader of the chat then never takes an unfinished turn for a person's
 * stop.
 */
async function withEndings(input: {
  db: Executor;
  sessionId: string;
  messages: TranscriptMessage[];
}): Promise<TranscriptMessage[]> {
  const turnIds = [
    ...new Set(input.messages.flatMap((message) => message.turnId ?? [])),
  ];
  if (turnIds.length === 0) return input.messages;
  const ended = await input.db
    .selectFrom("agent_turns")
    .select(["id", "ending", "completed_at", "updated_at"])
    .where("session_id", "=", input.sessionId)
    .where("id", "in", turnIds)
    .where("status", "in", ["interrupted", "failed"])
    .where("ending", "is not", null)
    .execute();
  if (ended.length === 0) return input.messages;
  const continued = new Set(
    (
      await input.db
        .selectFrom("agent_turns")
        .select("continuation_of")
        .where("session_id", "=", input.sessionId)
        .where(
          "continuation_of",
          "in",
          ended.map((turn) => turn.id),
        )
        .execute()
    ).map((turn) => turn.continuation_of),
  );
  const lines = new Map(
    ended.flatMap((turn): Array<[string, TranscriptMessage]> => {
      const ending = endingFromColumn(turn.ending);
      return ending
        ? [
            [
              turn.id,
              {
                id: `${turn.id}:ending`,
                role: "system",
                content: endingLine({
                  ending,
                  continued: continued.has(turn.id),
                }),
                turnId: turn.id,
                status: "completed",
                createdAt: (turn.completed_at ?? turn.updated_at).toISOString(),
                author: null,
              },
            ],
          ]
        : [];
    }),
  );
  // After the last line of its turn.
  const last = new Map<string, number>();
  input.messages.forEach((message, index) => {
    if (message.turnId && lines.has(message.turnId))
      last.set(message.turnId, index);
  });
  return input.messages.flatMap((message, index) => {
    const line =
      message.turnId && last.get(message.turnId) === index
        ? lines.get(message.turnId)
        : undefined;
    return line ? [message, line] : [message];
  });
}

/** The turn's final reply: its last assistant message, if any. */
export async function readReply(input: {
  db: Executor;
  turn: Pick<Turn, "id">;
}): Promise<Item | null> {
  const row = await input.db
    .selectFrom("agent_items")
    .select("payload")
    .where("turn_id", "=", input.turn.id)
    .where("kind", "=", "assistant_message")
    .orderBy("position", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? itemFromRow(row) : null;
}
