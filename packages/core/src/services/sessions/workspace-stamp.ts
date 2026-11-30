import { createHash, randomUUID } from "node:crypto";
import type { DB, Json } from "@catamorphic/db";
import { type Kysely, sql, type Transaction } from "kysely";

/*
 * What a workspace was last prepared with (ADR 0358), kept on its
 * Allocation (`execution_allocations.workspace_prepared`). Chats that share
 * a workspace (ADR 0322) used to start one after another: every turn start
 * took the workspace's claim and asked the sandbox, call by call, whether
 * anything was left to do. Now a turn works out what it would prepare from
 * what the control plane knows alone, and compares: the same answer means
 * the workspace is prepared for it, and it starts beside the others. Only
 * a turn that changes the workspace takes the claim.
 *
 * The order that keeps this sound: a turn is active before it reads the
 * stamp, and a turn that changes the workspace clears the stamp before it
 * reads who else works there. So either the reader finds no stamp and
 * waits for the change, or the one changing finds the reader.
 *
 * Clearing leaves a mark of its own in the stamp's place (`{ changing }`),
 * and only the turn whose mark still stands may record: a holder whose
 * claim lapsed while it worked, and whose workspace another turn has
 * started to change since, records nothing.
 */

/** What a workspace is prepared with, as fingerprints. */
export interface WorkspaceStamp {
  /** The sandbox, as its machine names it. */
  build: string;
  /** The commit the workspace stands on. */
  base: string;
  /** The Environment's setup command that settled there. */
  environment: string;
  /** What was delivered: secrets, personal files, or that they are withheld. */
  deliveries: string;
}

/**
 * The owner's own setup, as a prepared workspace records it: the command
 * that ran, by fingerprint, or `unknown` when the turn that prepared it
 * could not run it and does not know what an earlier one ran.
 */
export const PERSONAL_SETUP_UNKNOWN = "unknown";

/** What the turn that prepared a workspace leaves for those that find it prepared. */
export interface PreparedWorkspace extends WorkspaceStamp {
  /** The owner's own setup that ran there, or {@link PERSONAL_SETUP_UNKNOWN}. */
  personal: string;
  /** What it placed of the owner's personal files, and what it could not. */
  files: { delivered: boolean; note?: string };
}

/** What a turn would prepare its workspace with. */
export interface WantedWorkspace extends WorkspaceStamp {
  /**
   * The owner's own setup this turn would run; absent for a turn that may
   * not run it (another person wrote it, or its workspace is another
   * session's to set up), which takes the workspace as an earlier turn's
   * setup left it.
   */
  personal?: string;
}

/** A fingerprint of `value`: the same for the same content, whatever its key order. */
export function stampDigest(value: Json): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value)
    .filter((entry): entry is [string, Json] => entry[1] !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}

/** The stored stamp, or null when the column holds none. */
export function parsePreparedWorkspace(
  value: unknown,
): PreparedWorkspace | null {
  if (typeof value !== "object" || value === null) return null;
  const text = (key: string) => {
    const entry: unknown = Reflect.get(value, key);
    return typeof entry === "string" ? entry : undefined;
  };
  const build = text("build");
  const base = text("base");
  const environment = text("environment");
  const personal = text("personal");
  const deliveries = text("deliveries");
  if (!build || !base || !environment || !personal || !deliveries) return null;
  const files: unknown = Reflect.get(value, "files");
  const delivered =
    typeof files === "object" &&
    files !== null &&
    Reflect.get(files, "delivered") === true;
  const note: unknown =
    typeof files === "object" && files !== null
      ? Reflect.get(files, "note")
      : undefined;
  return {
    build,
    base,
    environment,
    personal,
    deliveries,
    files: { delivered, ...(typeof note === "string" ? { note } : {}) },
  };
}

/** Whether a workspace prepared with `prepared` is prepared for `wanted`. */
export function preparedFor(
  prepared: PreparedWorkspace,
  wanted: WantedWorkspace,
): boolean {
  return (
    sameSetup(prepared, wanted) &&
    prepared.deliveries === wanted.deliveries &&
    (wanted.personal === undefined || prepared.personal === wanted.personal)
  );
}

/** Whether two stamps are of one sandbox, base and Environment setup. */
export function sameSetup(
  left: WorkspaceStamp,
  right: WorkspaceStamp,
): boolean {
  return (
    left.build === right.build &&
    left.base === right.base &&
    left.environment === right.environment
  );
}

/**
 * Join a workspace that is prepared with `wanted`: the attempt is marked
 * as working there (`workspace_joined_at`), in one transaction with the
 * comparison and under a share lock on the Allocation, so a turn clearing
 * the stamp to change the workspace either comes first (and this finds no
 * stamp) or finds this attempt joined. Returns what the preparing turn
 * left for it, or undefined when the workspace is not prepared with it.
 */
export async function joinPreparedWorkspace(input: {
  db: Kysely<DB>;
  allocationId: string;
  attemptId: string;
  wanted: WantedWorkspace;
}): Promise<PreparedWorkspace | undefined> {
  return input.db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom("execution_allocations")
      .select("workspace_prepared")
      .where("id", "=", input.allocationId)
      .where("status", "=", "active")
      .forShare()
      .executeTakeFirst();
    const prepared = parsePreparedWorkspace(row?.workspace_prepared ?? null);
    if (!prepared || !preparedFor(prepared, input.wanted)) return undefined;
    await markJoined(trx, input.attemptId);
    return prepared;
  });
}

/** What the workspace is prepared with now; nothing is joined. */
export async function readPreparedWorkspace(input: {
  db: Kysely<DB>;
  allocationId: string;
}): Promise<PreparedWorkspace | null> {
  const row = await input.db
    .selectFrom("execution_allocations")
    .select("workspace_prepared")
    .where("id", "=", input.allocationId)
    .where("status", "=", "active")
    .executeTakeFirst();
  return parsePreparedWorkspace(row?.workspace_prepared ?? null);
}

/**
 * Say the workspace is being changed: no turn finds it prepared until
 * {@link recordPreparedWorkspace}. It waits for every join under way, so
 * whoever joined before it is seen working there by what reads after it.
 * Returns what it was prepared with, and `fence`, the mark it left in the
 * stamp's place: only the one holding the mark that still stands records.
 */
export async function clearPreparedWorkspace(input: {
  db: Kysely<DB>;
  allocationId: string;
}): Promise<{ before: PreparedWorkspace | null; fence: string }> {
  const fence = randomUUID();
  return input.db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom("execution_allocations")
      .select("workspace_prepared")
      .where("id", "=", input.allocationId)
      .forUpdate()
      .executeTakeFirst();
    await trx
      .updateTable("execution_allocations")
      .set({ workspace_prepared: { changing: fence } })
      .where("id", "=", input.allocationId)
      .execute();
    return {
      before: parsePreparedWorkspace(row?.workspace_prepared ?? null),
      fence,
    };
  });
}

/**
 * Record what the workspace is prepared with now, and the attempt that
 * prepared it as working there, if `fence` is still the mark in the
 * stamp's place: nobody started to change the workspace since this turn
 * did. False, and nothing written, when another turn did (this one's claim
 * lapsed while it worked): what that turn does to the workspace is not what
 * this one would record.
 */
export async function recordPreparedWorkspace(input: {
  db: Kysely<DB>;
  allocationId: string;
  attemptId: string;
  fence: string;
  prepared: PreparedWorkspace;
}): Promise<boolean> {
  const stored: Json = {
    build: input.prepared.build,
    base: input.prepared.base,
    environment: input.prepared.environment,
    personal: input.prepared.personal,
    deliveries: input.prepared.deliveries,
    files: {
      delivered: input.prepared.files.delivered,
      ...(input.prepared.files.note ? { note: input.prepared.files.note } : {}),
    },
  };
  return input.db.transaction().execute(async (trx) => {
    const recorded = await trx
      .updateTable("execution_allocations")
      .set({ workspace_prepared: stored })
      .where("id", "=", input.allocationId)
      .where("status", "=", "active")
      .where(sql<boolean>`workspace_prepared->>'changing' = ${input.fence}`)
      .returning("id")
      .executeTakeFirst();
    if (!recorded) return false;
    await markJoined(trx, input.attemptId);
    return true;
  });
}

async function markJoined(
  trx: Transaction<DB>,
  attemptId: string,
): Promise<void> {
  await trx
    .updateTable("agent_turn_attempts")
    .set({ workspace_joined_at: new Date() })
    .where("id", "=", attemptId)
    .execute();
}
