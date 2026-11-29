import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TurnEnding } from "@catamorphic/agent-protocol";
import {
  type AttemptStart,
  type HarnessAdapter,
  NO_CAPABILITIES,
} from "@catamorphic/agent-protocol/runner";
import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import {
  cleanupTestResources,
  TestSandboxes,
} from "@catamorphic/sandbox/testing";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../identity.js";
import { modelInputText } from "../services/sessions/input-text.js";
import {
  sandboxChannel,
  startInProcessRunner,
  startSandboxRunner,
} from "../services/sessions/runner-channels.js";
import {
  attemptFromRow,
  itemFromRow,
  turnFromRow,
} from "../services/sessions/session-rows.js";
import {
  continuationPrompt,
  cutShortMessage,
  cutShortNote,
} from "../services/sessions/turn-endings.js";
import {
  TurnEngine,
  type TurnEngineHost,
} from "../services/sessions/turn-engine.js";
import { RecordingAdapter } from "./recording-adapter.js";
import { sessionLogFixture } from "./session-fixtures.js";

/*
 * Why a turn ended (ADR 0357). A turn that did not complete says so on its
 * record: someone stopped it, Work itself stopped, or its process ended.
 * Only the first is somebody's stop. The others are recovered as a turn
 * whose machine was lost is: continued by itself where the agent recovers
 * by continuing, told what happened and that nobody asked it to stop;
 * otherwise settled with the reason, which the next turn's input begins
 * with. The harness is told which it is, so its own transcript never says
 * its user interrupted it when nobody did.
 */

const ownedSandboxes = new TestSandboxes();
const schema = "catamorphic_turn_endings";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({
    pglite: new PGlite({ extensions: { pgcrypto } }),
  }),
  plugins: [new WithSchemaPlugin(schema)],
});
const tenantId = randomUUID();
const projectId = randomUUID();
const identity: Identity = { tenantId, externalUserId: "member" };
const STATE = "/workspace/.work-session";
const fixture = sessionLogFixture(db);
const engines: TurnEngine[] = [];
let root: string;
let provider: LocalProcessSandboxProvider;
/** Each chat's sandbox, for the turns that run in one. */
const sandboxes = new Map<string, string>();

const START: Omit<
  AttemptStart,
  | "protocol"
  | "sessionId"
  | "projectId"
  | "turnId"
  | "attemptId"
  | "reason"
  | "thread"
  | "input"
> = {
  harness: "echo",
  workingDirectory: "/workspace",
  stateDirectory: STATE,
  systemPrompt: "",
  context: "",
  permissions: {},
  modelAccess: { kind: "host" },
  toolPolicies: {},
  toolAnnotations: {},
  mcpServers: {},
  hostTools: [],
  plugins: [],
  env: {},
  options: {},
};

/** What each engine told its host after a turn settled. */
const settledCalls: Array<{
  sessionId: string;
  status: string;
  ending: TurnEnding | null;
  retrying: boolean;
  continued: boolean;
}> = [];

/** An engine whose turns run on `adapter` in this process. */
function engine(input: {
  name: string;
  adapter: HarnessAdapter;
  recovery?: "continue" | "stop";
  /** Run in a sandbox process instead (the bundled echo harness). */
  sandboxed?: boolean;
}): TurnEngine {
  const host: TurnEngineHost = {
    owner: async () => identity,
    harnessOf: async () => ({
      harness: input.adapter.id,
      agentId: null,
      recovery: input.recovery ?? "continue",
    }),
    prepare: async ({ session }) => {
      if (!input.sandboxed)
        return {
          start: { ...START, harness: input.adapter.id },
          launch: async () => startInProcessRunner({ adapter: input.adapter }),
        };
      const sandboxId =
        sandboxes.get(session.id) ?? (await provider.createSandbox({})).id;
      sandboxes.set(session.id, sandboxId);
      return {
        start: START,
        launch: () =>
          startSandboxRunner({
            provider,
            allocationId: "allocation",
            sandboxId,
            stateDirectory: STATE,
          }),
      };
    },
    reattach: async ({ location }) =>
      (
        await provider.processes.listProcesses({
          sandboxId: location.sandboxId,
        })
      ).some((entry) => entry.processId === location.processId)
        ? sandboxChannel({ provider, location })
        : undefined,
    hostTool: async () => {
      throw new Error("No host tools here");
    },
    finalize: async () => ({
      outcome: { changedFiles: [] },
      checkpointAfter: null,
    }),
    authoredByOwner: async () => true,
    settled: async ({ session, turn, retrying, continued }) => {
      settledCalls.push({
        sessionId: session.id,
        status: turn.status,
        ending: turn.ending,
        retrying,
        continued,
      });
    },
  };
  const made = new TurnEngine({
    db,
    log: fixture.log,
    queue: fixture.queue,
    workerId: input.name,
    host,
    inputText: modelInputText,
  });
  engines.push(made);
  return made;
}

async function chat(text: string): Promise<string> {
  const sessionId = randomUUID();
  await db
    .insertInto("agent_sessions")
    .values({
      id: sessionId,
      project_id: projectId,
      external_user_id: "member",
    })
    .execute();
  await fixture.queueTurn({ sessionId, text });
  return sessionId;
}

async function turnsOf(sessionId: string) {
  const rows = await db
    .selectFrom("agent_turns")
    .selectAll()
    .where("session_id", "=", sessionId)
    .orderBy("ordinal")
    .execute();
  return rows.map(turnFromRow);
}

async function attemptsOf(sessionId: string) {
  const rows = await db
    .selectFrom("agent_turn_attempts")
    .selectAll()
    .where("session_id", "=", sessionId)
    .orderBy("created_at")
    .execute();
  return rows.map((row) => ({
    ...attemptFromRow(row),
    diagnostics: JSON.stringify(row.diagnostics ?? ""),
    runner: row.runner,
  }));
}

async function notices(sessionId: string): Promise<string[]> {
  const rows = await db
    .selectFrom("agent_items")
    .select("payload")
    .where("session_id", "=", sessionId)
    .where("kind", "=", "notice")
    .orderBy("position")
    .execute();
  return rows.flatMap((row) => {
    const item = itemFromRow(row);
    return item.kind === "notice" ? [item.text] : [];
  });
}

async function until(check: () => Promise<boolean>, what: string) {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The chat's turn is working: its harness began it. */
const began = (sessionId: string) =>
  until(async () => {
    const [attempt] = await attemptsOf(sessionId);
    const runner = attempt?.runner;
    return (
      typeof runner === "object" &&
      runner !== null &&
      !Array.isArray(runner) &&
      runner.started === true
    );
  }, "the harness to begin the turn");

const settledOf = (sessionId: string) =>
  settledCalls.filter((call) => call.sessionId === sessionId);

/** A harness whose process ends, by a signal, in every turn it begins. */
function dyingAdapter(): HarnessAdapter {
  return {
    id: "dying",
    capabilities: () => ({
      ...NO_CAPABILITIES,
      interrupt: true,
      ids: { thread: "strong", turn: "none", item: "none" },
    }),
    start: (attempt, host) => {
      const ref =
        attempt.thread.mode === "resume" || attempt.thread.mode === "restore"
          ? attempt.thread.nativeRef
          : { id: randomUUID(), strength: "strong" as const };
      const finished = Promise.resolve().then(() => {
        host.emit({ type: "thread", ref });
        host.emit({ type: "turn.started" });
        host.emit({
          type: "turn.completed",
          status: "failed",
          error: { message: "The agent's process was killed." },
          process: { signal: "SIGKILL" },
        });
      });
      return { steer: async () => false, interrupt: () => {}, finished };
    },
  };
}

describe("why a turn ended (ADR 0357)", () => {
  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    await db
      .insertInto("tenants")
      .values({ id: tenantId, name: "T" })
      .execute();
    await db
      .insertInto("projects")
      .values({ id: projectId, tenant_id: tenantId, name: "P" })
      .execute();
    root = await fs.mkdtemp(path.join(os.tmpdir(), "turn-endings-"));
    provider = ownedSandboxes.track(
      new LocalProcessSandboxProvider({ root: path.join(root, "sandboxes") }),
    );
  }, 30_000);

  afterAll(async () => {
    await cleanupTestResources(
      [
        ...engines.map(
          (made) => () =>
            made.stop({ timeoutMs: 1_000, handBack: () => false }),
        ),
        () => ownedSandboxes.cleanup(),
        () => sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db),
        () => db.destroy(),
      ],
      () => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }),
    );
  });

  it("records Work's own stop as nobody's, tells the harness so, and continues the turn", async () => {
    const adapter = new RecordingAdapter();
    const sessionId = await chat("build the thing [[hang]]");
    const first = engine({ name: "stopping", adapter });
    const running = first.runNext({ sessionId });
    await began(sessionId);
    // Work stops while the turn runs. Nobody asked the turn to stop.
    await first.stop({ timeoutMs: 10_000, handBack: () => false });
    await running;

    const [turn, continuation, ...rest] = await turnsOf(sessionId);
    expect(rest).toEqual([]);
    expect(turn).toMatchObject({
      status: "interrupted",
      cancellationRequested: false,
      ending: { cause: "host_stopped" },
      error: { message: cutShortMessage({ cause: "host_stopped" }) },
    });
    expect(turn?.error?.message).toContain("Nobody stopped it");
    const [attempt] = await attemptsOf(sessionId);
    expect(attempt).toMatchObject({
      status: "interrupted",
      ending: { cause: "host_stopped" },
    });
    // The harness was told nobody asked, so it records no user interrupt.
    expect(attempt?.diagnostics).toContain("told to stop (host_stopped)");
    expect(attempt?.diagnostics).not.toContain("told to stop (asked)");
    // It continues by itself, and the chat says why.
    expect(continuation).toMatchObject({
      status: "queued",
      continuationOf: turn?.id,
      ending: null,
    });
    expect(await notices(sessionId)).toEqual([
      "Work stopped while the last turn was running. The agent continues where it left off.",
    ]);
    expect(settledOf(sessionId)).toEqual([
      {
        sessionId,
        status: "interrupted",
        ending: { cause: "host_stopped" },
        retrying: false,
        continued: true,
      },
    ]);

    // Work is back: the continuation tells the agent what happened.
    const second = engine({ name: "back", adapter });
    expect(await second.runNext({ sessionId })).toBe(true);
    const prompt = adapter.attempts.at(-1)?.input?.text ?? "";
    expect(prompt).toBe(continuationPrompt({ cause: "host_stopped" }));
    expect(prompt).toContain("Work itself stopped");
    expect(prompt).toContain("Nobody asked you to stop");
    expect((await turnsOf(sessionId)).map((each) => each.status)).toEqual([
      "interrupted",
      "completed",
    ]);
  }, 60_000);

  it("keeps a person's stop a person's stop: who asked, no continuation", async () => {
    const adapter = new RecordingAdapter();
    const sessionId = await chat("build the thing [[hang]]");
    const made = engine({ name: "person", adapter });
    const running = made.runNext({ sessionId });
    await began(sessionId);
    // A person stops the turn, as the service records it.
    const [turn] = await turnsOf(sessionId);
    if (!turn) throw new Error("No turn");
    await db.transaction().execute(async (trx) => {
      await fixture.log.append(trx, {
        sessionId,
        events: [
          {
            type: "turn.changed",
            turn: {
              ...turn,
              cancellationRequested: true,
              ending: { cause: "stopped", by: "member" },
            },
          },
        ],
      });
      await fixture.queue.enqueueCommand(trx, {
        turnId: turn.id,
        attemptId: turn.activeAttemptId,
        kind: "interrupt",
      });
    });
    await running;
    const turns = await turnsOf(sessionId);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      status: "interrupted",
      ending: { cause: "stopped", by: "member" },
      error: null,
    });
    const [attempt] = await attemptsOf(sessionId);
    expect(attempt).toMatchObject({
      status: "interrupted",
      ending: { cause: "stopped", by: "member" },
    });
    expect(attempt?.diagnostics).toContain("told to stop (asked)");
    expect(await notices(sessionId)).toEqual([]);
    expect(settledOf(sessionId)).toMatchObject([
      { status: "interrupted", retrying: false, continued: false },
    ]);
  }, 60_000);

  it("records a process killed by a signal, with nobody having asked, and continues the turn", async () => {
    const sessionId = await chat("build the thing [[hang]]");
    const made = engine({
      name: "killed",
      adapter: new RecordingAdapter(),
      sandboxed: true,
    });
    const running = made.runNext({ sessionId });
    await began(sessionId);
    // The agent's process is killed from outside: only this one process,
    // by the id its sandbox gave it. No stop was requested of the turn.
    const [working] = await attemptsOf(sessionId);
    const location =
      typeof working?.runner === "object" &&
      working.runner !== null &&
      !Array.isArray(working.runner)
        ? working.runner.location
        : undefined;
    if (
      typeof location !== "object" ||
      location === null ||
      Array.isArray(location) ||
      typeof location.sandboxId !== "string" ||
      typeof location.processId !== "string"
    )
      throw new Error("Expected a sandbox runner");
    await provider.processes.signalProcess({
      sandboxId: location.sandboxId,
      processId: location.processId,
      signal: "SIGKILL",
    });
    await running;

    const [turn, continuation] = await turnsOf(sessionId);
    expect(turn).toMatchObject({
      status: "interrupted",
      cancellationRequested: false,
      ending: { cause: "process_ended", signal: "SIGKILL" },
    });
    expect(turn?.error?.message).toBe(
      "The agent's process ended before this turn finished (signal SIGKILL). Nobody stopped it.",
    );
    const [attempt] = await attemptsOf(sessionId);
    expect(attempt).toMatchObject({
      status: "lost",
      ending: { cause: "process_ended", signal: "SIGKILL" },
    });
    expect(continuation).toMatchObject({
      status: "queued",
      continuationOf: turn?.id,
    });
    expect(await notices(sessionId)).toEqual([
      "The agent's process ended before the last turn finished. The agent continues where it left off.",
    ]);
    expect(settledOf(sessionId)).toMatchObject([
      {
        status: "interrupted",
        ending: { cause: "process_ended", signal: "SIGKILL" },
        continued: true,
      },
    ]);
  }, 60_000);

  it("continues a turn whose harness reports its process ended, once: one that keeps dying stops", async () => {
    const sessionId = await chat("build the thing");
    const made = engine({ name: "dying", adapter: dyingAdapter() });
    expect(await made.runNext({ sessionId })).toBe(true);
    let turns = await turnsOf(sessionId);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      status: "interrupted",
      ending: { cause: "process_ended", signal: "SIGKILL" },
    });
    const [attempt] = await attemptsOf(sessionId);
    // The attempt keeps the harness's own words; its record says why.
    expect(attempt).toMatchObject({
      status: "failed",
      error: { message: "The agent's process was killed." },
      ending: { cause: "process_ended", signal: "SIGKILL" },
    });
    // Its continuation dies the same way, and is not continued again.
    expect(await made.runNext({ sessionId })).toBe(true);
    turns = await turnsOf(sessionId);
    expect(turns).toHaveLength(2);
    expect(turns[1]).toMatchObject({
      status: "interrupted",
      continuationOf: turns[0]?.id,
      ending: { cause: "process_ended", signal: "SIGKILL" },
    });
    expect(settledOf(sessionId).map((call) => call.continued)).toEqual([
      true,
      false,
    ]);
  }, 60_000);

  it("settles with the reason where the agent does not continue, and tells the next turn", async () => {
    const adapter = new RecordingAdapter();
    const sessionId = await chat("build the thing [[hang]]");
    const first = engine({ name: "no-recovery", adapter, recovery: "stop" });
    const running = first.runNext({ sessionId });
    await began(sessionId);
    await first.stop({ timeoutMs: 10_000, handBack: () => false });
    await running;
    const turns = await turnsOf(sessionId);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      status: "interrupted",
      ending: { cause: "host_stopped" },
    });
    expect(await notices(sessionId)).toEqual([]);
    expect(settledOf(sessionId)).toMatchObject([{ continued: false }]);

    // The person writes again. The agent's own transcript ends mid-turn:
    // its input begins with what happened, so it does not read a stop.
    await fixture.queueTurn({ sessionId, text: "how is it going?" });
    const second = engine({ name: "next", adapter, recovery: "stop" });
    expect(await second.runNext({ sessionId })).toBe(true);
    const prompt = adapter.attempts.at(-1)?.input?.text ?? "";
    expect(prompt.startsWith(cutShortNote({ cause: "host_stopped" }))).toBe(
      true,
    );
    expect(prompt).toContain("Nobody asked you to stop");
    expect(prompt).toContain("how is it going?");
    // Said once: the turn after a completed one starts with no note.
    await fixture.queueTurn({ sessionId, text: "and now?" });
    expect(await second.runNext({ sessionId })).toBe(true);
    expect(adapter.attempts.at(-1)?.input?.text ?? "").not.toContain(
      "A note from Work",
    );
  }, 60_000);

  it("runs the same turn again when Work stopped before its harness began it", async () => {
    const adapter = new RecordingAdapter();
    const sessionId = await chat("build the thing [[slow-start 20000]]");
    const first = engine({ name: "early", adapter });
    const running = first.runNext({ sessionId });
    // Its runner has its start; its harness has not begun the turn.
    await until(
      async () => adapter.attempts.length > 0,
      "the harness to get its start",
    );
    await first.stop({ timeoutMs: 10_000, handBack: () => false });
    await running;
    const turns = await turnsOf(sessionId);
    // Nothing of it ran: no continuation, the turn itself is queued again.
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      status: "queued",
      ending: null,
      error: null,
    });
    const [attempt] = await attemptsOf(sessionId);
    expect(attempt).toMatchObject({
      status: "interrupted",
      ending: { cause: "host_stopped" },
    });
    expect(settledOf(sessionId)).toMatchObject([
      { retrying: true, continued: false },
    ]);
    const second = engine({ name: "early-back", adapter });
    expect(await second.runNext({ sessionId })).toBe(true);
    // The person's message, whole, with no word of a stop.
    expect(adapter.attempts.at(-1)?.input?.text).toBe(
      "build the thing [[slow-start 20000]]",
    );
    expect((await turnsOf(sessionId))[0]?.status).toBe("completed");
  }, 60_000);
});
