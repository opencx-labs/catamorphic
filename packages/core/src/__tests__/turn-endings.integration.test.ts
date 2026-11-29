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
  type RunnerChannel,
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
  MAX_HOST_STOP_CONTINUATIONS,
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
  /**
   * Its runners are on another machine, which is gone by the time anyone
   * looks for them again: each is kept here for the test to end.
   */
  awayMachine?: RunnerChannel[];
}): TurnEngine {
  const host: TurnEngineHost = {
    owner: async () => identity,
    harnessOf: async () => ({
      harness: input.adapter.id,
      agentId: null,
      recovery: input.recovery ?? "continue",
    }),
    prepare: async ({ session }) => {
      const away = input.awayMachine;
      if (away)
        return {
          start: { ...START, harness: input.adapter.id },
          launch: async () => {
            const inner = startInProcessRunner({ adapter: input.adapter });
            away.push(inner);
            return {
              ...inner,
              location: {
                kind: "sandbox_process",
                allocationId: "allocation",
                sandboxId: "machine-that-is-lost",
                processId: randomUUID(),
              },
            };
          },
        };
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
      location.sandboxId === "machine-that-is-lost"
        ? undefined
        : (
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

/** The chat's latest attempt is working: its harness began the turn. */
const latestBegan = (sessionId: string, attempts: number) =>
  until(async () => {
    const all = await attemptsOf(sessionId);
    const runner = all.at(-1)?.runner;
    return (
      all.length === attempts &&
      typeof runner === "object" &&
      runner !== null &&
      !Array.isArray(runner) &&
      runner.started === true
    );
  }, `attempt ${attempts} to begin its turn`);

/**
 * A harness that works on every turn until it is told to stop, as an
 * agent in the middle of a long task does, and answers at once a message
 * that says `[[done]]`. It keeps what each turn was given.
 */
function workingAdapter(): HarnessAdapter & { inputs: string[] } {
  const inputs: string[] = [];
  return {
    id: "working",
    inputs,
    capabilities: () => ({
      ...NO_CAPABILITIES,
      interrupt: true,
      ids: { thread: "strong", turn: "none", item: "none" },
    }),
    start: (attempt, host) => {
      const text = attempt.input?.text ?? "";
      inputs.push(text);
      let stop: () => void = () => {};
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const ref =
        attempt.thread.mode === "resume" || attempt.thread.mode === "restore"
          ? attempt.thread.nativeRef
          : { id: randomUUID(), strength: "strong" as const };
      const finished = (async () => {
        host.emit({ type: "thread", ref });
        host.emit({ type: "turn.started" });
        if (text.includes("[[done]]")) {
          host.emit({ type: "turn.completed", status: "completed" });
          return;
        }
        await stopped;
        host.emit({ type: "turn.completed", status: "interrupted" });
      })();
      return { steer: async () => false, interrupt: () => stop(), finished };
    },
  };
}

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
    expect(turn?.error?.message).toContain("nobody stopped this one");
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
      "Work stopped (it quit, restarted or was ended) while the last turn was running. The agent continues where it left off. To end its work, stop the turn.",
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

  it("continues a turn Work's stops cut short, up to the cap: the stop after that settles and tells the next turn", async () => {
    // A turn that ends Work itself (an agent restarting the app it works
    // on) would otherwise run again at every start, with no end. Two
    // restarts during one long task are ordinary and still continue.
    const adapter = workingAdapter();
    const sessionId = await chat("restart the app and check it");
    for (let stop = 1; stop <= MAX_HOST_STOP_CONTINUATIONS + 1; stop += 1) {
      const made = engine({ name: `loop-${stop}`, adapter });
      const running = made.runNext({ sessionId });
      await latestBegan(sessionId, stop);
      // Every turn after the first is a continuation, told what happened.
      if (stop > 1)
        expect(adapter.inputs.at(-1)).toBe(
          continuationPrompt({ cause: "host_stopped" }),
        );
      await made.stop({ timeoutMs: 10_000, handBack: () => false });
      await running;
      const turns = await turnsOf(sessionId);
      const last = turns.at(-1);
      if (stop <= MAX_HOST_STOP_CONTINUATIONS) {
        // Continued: a queued turn follows the one cut short.
        expect(turns).toHaveLength(stop + 1);
        expect(last).toMatchObject({
          status: "queued",
          continuationOf: turns.at(-2)?.id,
        });
      } else {
        // The stop after the cap settles with the reason.
        expect(turns).toHaveLength(MAX_HOST_STOP_CONTINUATIONS + 1);
        expect(last).toMatchObject({
          status: "interrupted",
          ending: { cause: "host_stopped" },
          error: { message: cutShortMessage({ cause: "host_stopped" }) },
        });
      }
    }
    // Three continuations, then none.
    expect(settledOf(sessionId).map((call) => call.continued)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(await notices(sessionId)).toHaveLength(MAX_HOST_STOP_CONTINUATIONS);

    // Nothing runs by itself at the next start; the person's next message
    // begins with what happened.
    const back = engine({ name: "loop-back", adapter });
    expect(await back.runNext({ sessionId })).toBe(false);
    await fixture.queueTurn({
      sessionId,
      text: "where did it get to? [[done]]",
    });
    expect(await back.runNext({ sessionId })).toBe(true);
    const heard = adapter.inputs.at(-1) ?? "";
    expect(heard.startsWith(cutShortNote({ cause: "host_stopped" }))).toBe(
      true,
    );
    expect(heard).toContain("Nobody asked you to stop");
    expect(heard).toContain("where did it get to?");
    expect((await turnsOf(sessionId)).at(-1)?.status).toBe("completed");

    // A person's message starts the count again: its turn continues.
    await fixture.queueTurn({ sessionId, text: "go on then" });
    const again = engine({ name: "loop-again", adapter });
    const running = again.runNext({ sessionId });
    await latestBegan(sessionId, MAX_HOST_STOP_CONTINUATIONS + 3);
    await again.stop({ timeoutMs: 10_000, handBack: () => false });
    await running;
    expect((await turnsOf(sessionId)).at(-1)).toMatchObject({
      status: "queued",
      continuationOf: expect.any(String),
    });
  }, 60_000);

  it("caps the chain the same way when Work ended without settling its turns", async () => {
    const adapter = workingAdapter();
    const sessionId = await chat("restart the app and check it");
    // Each time, Work goes without settling its turn (handed back, as a
    // crash leaves it) and its runner goes with it; the next start finds
    // the attempt lost, as Work's own stop.
    let previous: TurnEngine | undefined;
    for (let stop = 1; stop <= MAX_HOST_STOP_CONTINUATIONS + 1; stop += 1) {
      const made = engine({ name: `crash-${stop}`, adapter });
      // Find the attempt before lost, and continue its turn.
      if (previous) expect(await made.runNext({ sessionId })).toBe(true);
      const running = made.runNext({ sessionId });
      await latestBegan(sessionId, stop);
      await made.stop({ timeoutMs: 10_000, handBack: () => true });
      await running;
      previous = made;
    }
    const last = engine({ name: "crash-back", adapter });
    // The last continuation is found lost too, and this time settled.
    expect(await last.runNext({ sessionId })).toBe(true);
    const turns = await turnsOf(sessionId);
    expect(turns).toHaveLength(MAX_HOST_STOP_CONTINUATIONS + 1);
    expect(turns.map((turn) => turn.status)).toEqual([
      "interrupted",
      "interrupted",
      "interrupted",
      "interrupted",
    ]);
    expect(turns.every((turn) => turn.ending?.cause === "host_stopped")).toBe(
      true,
    );
    expect((await attemptsOf(sessionId)).map((each) => each.status)).toEqual([
      "lost",
      "lost",
      "lost",
      "lost",
    ]);
    // No fifth turn, at this start or any later one.
    expect(await last.runNext({ sessionId })).toBe(false);
    expect(settledOf(sessionId).map((call) => call.continued)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  }, 60_000);

  it("still continues a lost machine's turn again after a second loss, as before (ADR 0348)", async () => {
    // Losing a machine is not the turn's doing: that chain keeps its rule.
    const adapter = workingAdapter();
    const away: RunnerChannel[] = [];
    const sessionId = await chat("a long task");
    try {
      for (const [index, name] of ["away-1", "away-2"].entries()) {
        const made = engine({ name, adapter, awayMachine: away });
        // Find the attempt before lost, and continue its turn.
        if (index > 0) expect(await made.runNext({ sessionId })).toBe(true);
        const running = made.runNext({ sessionId });
        await latestBegan(sessionId, index + 1);
        // Its holder goes, and its machine with it.
        await made.stop({ timeoutMs: 10_000, handBack: () => true });
        await running;
      }
      const last = engine({ name: "away-3", adapter, awayMachine: away });
      expect(await last.runNext({ sessionId })).toBe(true);
      const turns = await turnsOf(sessionId);
      // Twice lost, twice continued.
      expect(turns.map((turn) => turn.status)).toEqual([
        "interrupted",
        "interrupted",
        "queued",
      ]);
      expect(turns.slice(0, 2).map((turn) => turn.ending)).toEqual([
        { cause: "machine_lost" },
        { cause: "machine_lost" },
      ]);
      expect(turns[2]?.continuationOf).toBe(turns[1]?.id);
      expect(settledOf(sessionId).map((call) => call.continued)).toEqual([
        true,
        true,
      ]);
    } finally {
      for (const channel of away) await channel.kill().catch(() => {});
    }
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
