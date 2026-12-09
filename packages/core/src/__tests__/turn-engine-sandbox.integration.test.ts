import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessAdapter } from "@catamorphic/agent-protocol/runner";
import { EchoAdapter } from "@catamorphic/agent-runner";
import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import { generateExecutorKeyPair } from "@catamorphic/sandbox";
import {
  cleanupTestResources,
  TestSandboxes,
} from "@catamorphic/sandbox/testing";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Identity } from "../identity.js";
import {
  RemoteOperationQueue,
  registerExecutorKey,
} from "../services/remote-operations.js";
import { modelInputText } from "../services/sessions/input-text.js";
import {
  type RunnerLocation,
  sandboxChannel,
  startInProcessRunner,
  startSandboxRunner,
} from "../services/sessions/runner-channels.js";
import { itemFromRow } from "../services/sessions/session-rows.js";
import {
  TurnEngine,
  type TurnEngineHost,
} from "../services/sessions/turn-engine.js";
import { sessionLogFixture } from "./session-fixtures.js";

const ownedSandboxes = new TestSandboxes();

/*
 * The turn engine over runners in a sandbox (ADR 0198), as on a worker:
 * the runner bundle's echo harness runs as a sandbox process, and two
 * engines stand for two replicas. A runner whose attempt ended is answered
 * until it exits, by its holder or by whichever replica takes the turn
 * over, so a thread resumes with everything its harness stored.
 */

const schema = "catamorphic_turn_engine_sandbox";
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

let root: string;
let provider: LocalProcessSandboxProvider;
/** Each chat's sandbox, made by its first attempt. */
const sandboxes = new Map<string, string>();
const engines: TurnEngine[] = [];

/** What the service would do around the engine, for the echo harness. */
const host: TurnEngineHost = {
  owner: async () => identity,
  harnessOf: async () => ({
    harness: "echo",
    agentId: null,
    recovery: "continue",
  }),
  prepare: async ({ session }) => {
    let sandboxId = sandboxes.get(session.id);
    if (!sandboxId) {
      sandboxId = (await provider.createSandbox({})).id;
      sandboxes.set(session.id, sandboxId);
    }
    const sandbox = sandboxId;
    return {
      start: {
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
      },
      launch: () =>
        startSandboxRunner({
          provider,
          allocationId: "allocation",
          sandboxId: sandbox,
          stateDirectory: STATE,
        }),
    };
  },
  // As the service finds one: only a process its sandbox still lists.
  reattach: async ({ location }) =>
    (
      await provider.processes.listProcesses({ sandboxId: location.sandboxId })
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
  settled: async () => {},
};

function replica(
  name: string,
  overrides: Partial<TurnEngineHost> = {},
): TurnEngine {
  const engine = new TurnEngine({
    db,
    log: fixture.log,
    queue: fixture.queue,
    workerId: name,
    host: { ...host, ...overrides },
    inputText: modelInputText,
  });
  engines.push(engine);
  return engine;
}

/** A chat with a person's message queued as its first turn. */
async function chat(text: string): Promise<{ sessionId: string }> {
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
  return { sessionId };
}

const turnOf = (sessionId: string) =>
  db
    .selectFrom("agent_turns")
    .selectAll()
    .where("session_id", "=", sessionId)
    .orderBy("ordinal")
    .executeTakeFirstOrThrow();

const attemptsOf = (sessionId: string) =>
  db
    .selectFrom("agent_turn_attempts")
    .select(["reason", "status", "runner"])
    .where("session_id", "=", sessionId)
    .orderBy("ordinal")
    .execute();

/** The thread's stored native state, in order. */
async function stored(sessionId: string): Promise<unknown[]> {
  const rows = await db
    .selectFrom("agent_provider_thread_entries as entry")
    .innerJoin(
      "agent_provider_threads as thread",
      "thread.id",
      "entry.thread_id",
    )
    .select("entry.entry")
    .where("thread.session_id", "=", sessionId)
    .orderBy("entry.seq")
    .execute();
  return rows.map((row) => row.entry);
}

async function replies(sessionId: string): Promise<string[]> {
  const rows = await db
    .selectFrom("agent_items")
    .select("payload")
    .where("session_id", "=", sessionId)
    .where("kind", "=", "assistant_message")
    .orderBy("position")
    .execute();
  return rows.flatMap((row) => {
    const item = itemFromRow(row);
    return item.kind === "assistant_message" ? [item.text] : [];
  });
}

async function until(check: () => Promise<boolean>, what: string) {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A runner's process as its sandbox lists it: running, exited, or gone. */
async function processStatus(location: RunnerLocation): Promise<string> {
  if (location.kind !== "sandbox_process") return "not in a sandbox";
  const listed = await provider.processes.listProcesses({
    sandboxId: location.sandboxId,
  });
  return (
    listed.find((entry) => entry.processId === location.processId)?.status ??
    "gone"
  );
}

/** The runner's process exits (its exit frame comes a moment before). */
const exits = (location: RunnerLocation) =>
  until(
    async () => (await processStatus(location)) === "exited",
    "the runner to exit",
  );

function runnerLocation(runner: unknown): RunnerLocation {
  if (
    runner &&
    typeof runner === "object" &&
    "location" in runner &&
    runner.location &&
    typeof runner.location === "object" &&
    "kind" in runner.location &&
    runner.location.kind === "sandbox_process" &&
    "allocationId" in runner.location &&
    "sandboxId" in runner.location &&
    "processId" in runner.location &&
    typeof runner.location.allocationId === "string" &&
    typeof runner.location.sandboxId === "string" &&
    typeof runner.location.processId === "string"
  )
    return {
      kind: "sandbox_process",
      allocationId: runner.location.allocationId,
      sandboxId: runner.location.sandboxId,
      processId: runner.location.processId,
    };
  throw new Error("Expected a sandbox runner");
}

describe("the turn engine over sandbox runners", () => {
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
    root = await fs.mkdtemp(path.join(os.tmpdir(), "turn-engine-sandbox-"));
    provider = ownedSandboxes.track(
      new LocalProcessSandboxProvider({
        root: path.join(root, "sandboxes"),
      }),
    );
  }, 30_000);

  afterAll(async () => {
    await cleanupTestResources(
      [
        ...engines.map(
          (engine) => () =>
            engine.stop({ timeoutMs: 1_000, handBack: () => false }),
        ),
        () => ownedSandboxes.cleanup(),
        () => sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db),
        () => db.destroy(),
      ],
      () => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }),
    );
  });

  it("settles a turn with what its harness stored on the way out", async () => {
    const { sessionId } = await chat("remember this [[late]]");
    expect(await replica("replica-a").runNext({ sessionId })).toBe(true);
    expect((await turnOf(sessionId)).status).toBe("completed");
    expect(await stored(sessionId)).toEqual([
      { turn: 1, text: "remember this [[late]]" },
    ]);
    const [attempt] = await attemptsOf(sessionId);
    await exits(runnerLocation(attempt?.runner));
  }, 60_000);

  it("reattaches the same attempt after its machine disconnects", async () => {
    const { sessionId } = await chat("remember this [[wait 300]]");
    const lease = {
      executor: `node:${randomUUID()}`,
      leaseToken: randomUUID(),
    };
    const keys = generateExecutorKeyPair();
    await registerExecutorKey({ db, ...lease, publicKey: keys.publicKey });
    let connected = true;
    const remote = new RemoteOperationQueue(db).provider({
      executor: lease.executor,
      leaseToken: async () => (connected ? lease.leaseToken : undefined),
      leaseHeld: async () => connected,
      label: "This machine",
      workspaceRoot: "/workspace",
      processes: true,
    });
    let started = false;
    const a = replica("disconnecting", {
      prepare: async (input) => {
        const prepared = await host.prepare(input);
        return {
          ...prepared,
          launch: async () => {
            const channel = await prepared.launch();
            return {
              ...channel,
              read: async (readInput) => {
                if (started && channel.location.kind === "sandbox_process") {
                  const pending = remote.processes!.readProcessOutput({
                    sandboxId: channel.location.sandboxId,
                    processId: channel.location.processId,
                    cursor: readInput.cursor,
                  });
                  await vi.waitFor(async () => {
                    const queued = await db
                      .selectFrom("remote_operations")
                      .select("id")
                      .where("executor", "=", lease.executor)
                      .execute();
                    expect(queued).toHaveLength(1);
                  });
                  connected = false;
                  await pending;
                }
                const read = await channel.read(readInput);
                started = read.frames.some(
                  (frame) =>
                    frame.type === "event" &&
                    frame.event.type === "turn.started",
                );
                return read;
              },
            };
          },
        };
      },
    });
    await a.runNext({ sessionId });
    expect(started).toBe(true);
    const disconnected = await turnOf(sessionId);
    expect(disconnected.status).toBe("running");
    expect(disconnected.error).toBeNull();
    expect(disconnected.lease_owner).toBeNull();
    await replica("still-disconnected", {
      reattach: async ({ location }) => {
        await remote.processes!.listProcesses({
          sandboxId: location.sandboxId,
        });
        return undefined;
      },
    }).runNext({ sessionId });
    expect((await turnOf(sessionId)).status).toBe("running");
    await replica("reconnected").runNext({ sessionId });
    expect((await turnOf(sessionId)).status).toBe("completed");
    expect(await attemptsOf(sessionId)).toHaveLength(1);
    expect(await stored(sessionId)).toEqual([
      { turn: 1, text: "remember this [[wait 300]]" },
    ]);
  }, 60_000);

  it("continues again after a second machine stop without resending the person's input", async () => {
    const { sessionId } = await chat("do this once");
    const echo = new EchoAdapter();
    let starts = 0;
    const adapter: HarnessAdapter = {
      id: "echo",
      capabilities: () => echo.capabilities(),
      start: (attempt, attemptHost) => {
        starts += 1;
        return echo.start(
          {
            ...attempt,
            ...(starts < 3 && attempt.input
              ? {
                  input: {
                    ...attempt.input,
                    text: `${attempt.input.text} [[hang]]`,
                  },
                }
              : {}),
          },
          attemptHost,
        );
      },
    };
    const overrides: Partial<TurnEngineHost> = {
      prepare: async (input) => ({
        ...(await host.prepare(input)),
        launch: async () => startInProcessRunner({ adapter }),
      }),
    };
    const turns = () =>
      db
        .selectFrom("agent_turns")
        .selectAll()
        .where("session_id", "=", sessionId)
        .orderBy("ordinal")
        .execute();
    for (let stop = 0; stop < 2; stop += 1) {
      const engine = replica(`stopped-${stop}`, overrides);
      if (stop > 0) await engine.runNext({ sessionId }); // Recover the lost runner.
      const running = engine.runNext({ sessionId });
      await until(
        async () => (await turns()).at(-1)?.status === "running",
        "the continuation to start",
      );
      await engine.stop({ timeoutMs: 2_000, handBack: () => true });
      await running;
    }
    const returned = replica("returned", overrides);
    await returned.runNext({ sessionId }); // Recover the second lost runner.
    await returned.runNext({ sessionId });
    const completed = await turns();
    expect(completed.map((turn) => turn.status)).toEqual([
      "interrupted",
      "interrupted",
      "completed",
    ]);
    expect(completed[1]?.continuation_of).toBe(completed[0]?.id);
    expect(completed[2]?.continuation_of).toBe(completed[1]?.id);
    const inputs = await db
      .selectFrom("agent_items")
      .select("id")
      .where("session_id", "=", sessionId)
      .where("kind", "=", "user_message")
      .execute();
    expect(inputs).toHaveLength(1);
  }, 60_000);

  it("settles a finalizing turn on a replica that stops, never handing it back", async () => {
    const { sessionId } = await chat("remember this [[late 1500]]");
    const a = replica("replica-a");
    const working = a.runNext({ sessionId });
    await until(
      async () => (await turnOf(sessionId)).status === "finalizing",
      "the turn to finalize",
    );
    await a.stop({
      timeoutMs: 10_000,
      handBack: ({ location }) => location !== undefined,
    });
    expect(await working).toBe(true);
    expect((await turnOf(sessionId)).status).toBe("completed");
    expect(await stored(sessionId)).toEqual([
      { turn: 1, text: "remember this [[late 1500]]" },
    ]);
  }, 60_000);

  it("answers a finalizing turn's runner on the replica that takes it over", async () => {
    const { sessionId } = await chat("remember this [[late 3000]]");
    const a = replica("replica-a");
    const working = a.runNext({ sessionId });
    await until(
      async () => (await turnOf(sessionId)).status === "finalizing",
      "the turn to finalize",
    );
    // Replica a's lease lapses while its runner still winds down.
    const turn = await turnOf(sessionId);
    await fixture.queue.handBack({
      turnId: turn.id,
      leaseToken: turn.lease_token ?? "",
    });
    await working;
    // Replica a left the runner winding down with nothing stored yet.
    const [left] = await attemptsOf(sessionId);
    expect(await processStatus(runnerLocation(left?.runner))).toBe("running");
    expect(await stored(sessionId)).toEqual([]);
    expect(await replica("replica-b").runNext({ sessionId })).toBe(true);
    expect((await turnOf(sessionId)).status).toBe("completed");
    expect(await stored(sessionId)).toEqual([
      { turn: 1, text: "remember this [[late 3000]]" },
    ]);
    await exits(runnerLocation(left?.runner));
  }, 60_000);

  it("drains a superseded runner before a steer restart that changed hands", async () => {
    const { sessionId } = await chat(
      "[[hang]] [[late 3000]] [[refuse-steers]]",
    );
    const a = replica("replica-a");
    const working = a.runNext({ sessionId });
    await until(async () => {
      const [attempt] = await attemptsOf(sessionId);
      return (
        (await turnOf(sessionId)).status === "running" &&
        attempt?.runner !== null &&
        typeof attempt?.runner === "object" &&
        "hello" in attempt.runner &&
        attempt.runner.hello !== null
      );
    }, "the harness to work");
    await fixture.steer({
      sessionId,
      turnId: (await turnOf(sessionId)).id,
      text: "also this",
    });
    // The harness refused the steer: the attempt is superseded, and its
    // runner stores what it saw a while after it ended.
    await until(
      async () => (await attemptsOf(sessionId))[0]?.status === "superseded",
      "the attempt to be superseded",
    );
    // Replica a stops meanwhile and hands the restart back.
    await a.stop({
      timeoutMs: 5_000,
      handBack: ({ location }) => location !== undefined,
    });
    await working;
    // Replica a left the superseded runner winding down, nothing stored.
    const [superseded] = await attemptsOf(sessionId);
    expect(await processStatus(runnerLocation(superseded?.runner))).toBe(
      "running",
    );
    expect(await stored(sessionId)).toEqual([]);
    expect(await replica("replica-b").runNext({ sessionId })).toBe(true);
    expect((await turnOf(sessionId)).status).toBe("completed");
    const attempts = await attemptsOf(sessionId);
    expect(attempts.map(({ reason, status }) => ({ reason, status }))).toEqual([
      { reason: "initial", status: "superseded" },
      { reason: "steer_restart", status: "completed" },
    ]);
    // The new attempt resumed the thread with the superseded one in it.
    expect((await replies(sessionId)).at(-1)).toContain("(turn 2)");
    await exits(runnerLocation(attempts[0]?.runner));
    // Nobody reattaches it again.
    expect(attempts[0]?.runner).toMatchObject({ ended: true });
  }, 60_000);

  /** A tool call's item as the chat records it. */
  async function toolCalls(sessionId: string) {
    const rows = await db
      .selectFrom("agent_items")
      .select("payload")
      .where("session_id", "=", sessionId)
      .where("kind", "=", "tool_call")
      .orderBy("position")
      .execute();
    return rows.flatMap((row) => {
      const item = itemFromRow(row);
      return item.kind === "tool_call"
        ? [{ tool: item.tool, status: item.status, result: item.result }]
        : [];
    });
  }

  const said = (text: string) => ({
    kind: "agent-tool-result" as const,
    content: [{ type: "text" as const, text }],
  });

  it("answers the tool calls of one read each on its own, never one behind another (ADR 0367)", async () => {
    const { sessionId } = await chat("[[tool pair {}]] done");
    const echo = new EchoAdapter();
    // An agent that makes two calls at once: both reach the host in one read.
    const adapter: HarnessAdapter = {
      id: "echo",
      capabilities: () => echo.capabilities(),
      start: (attempt, attemptHost) =>
        echo.start(attempt, {
          ...attemptHost,
          callTool: async (input) => {
            if (input.name !== "pair") return attemptHost.callTool(input);
            const [, second] = await Promise.all([
              attemptHost.callTool({ name: "first", input: {} }),
              attemptHost.callTool({ name: "second", input: {} }),
            ]);
            return second;
          },
        }),
    };
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = replica("concurrent", {
      prepare: async (input) => ({
        ...(await host.prepare(input)),
        launch: async () => startInProcessRunner({ adapter }),
      }),
      hostTool: async ({ name }) => {
        order.push(`${name}:start`);
        if (name === "first") await held;
        order.push(`${name}:end`);
        return said(name);
      },
    });
    const working = engine.runNext({ sessionId });
    // The second is answered while the first is still held.
    await until(
      async () => order.includes("second:end"),
      "the second call to be answered while the first is held",
    );
    expect(order).toEqual(["first:start", "second:start", "second:end"]);
    release();
    expect(await working).toBe(true);
    expect((await turnOf(sessionId)).status).toBe("completed");
    expect(order.at(-1)).toBe("first:end");
  }, 60_000);

  it("answers once, on the next holder, a call its agent made while nobody held the turn (ADR 0367)", async () => {
    const { sessionId } = await chat('[[tool note {"n":1}]] noted');
    const calls: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first holder never reads its runner: it stops before it could.
    const a = replica("stops-before-reading", {
      prepare: async (input) => {
        const prepared = await host.prepare(input);
        return {
          ...prepared,
          launch: async () => {
            const channel = await prepared.launch();
            return {
              ...channel,
              read: async (readInput) => {
                await held;
                return channel.read(readInput);
              },
            };
          },
        };
      },
      hostTool: async ({ name }) => {
        calls.push(`a:${name}`);
        return said("from a");
      },
    });
    const working = a.runNext({ sessionId });
    await until(
      async () => (await attemptsOf(sessionId))[0]?.runner != null,
      "the runner to start",
    );
    const [attempt] = await attemptsOf(sessionId);
    const location = runnerLocation(attempt?.runner);
    if (location.kind !== "sandbox_process") throw new Error("not a sandbox");
    // Its agent calls the tool with nobody reading: the call waits in the
    // runner's own output.
    await until(async () => {
      const output = await provider.processes.readProcessOutput({
        sandboxId: location.sandboxId,
        processId: location.processId,
        cursor: 0,
      });
      return output.chunk.includes('"type":"call"');
    }, "the agent to make its call");
    const turn = await turnOf(sessionId);
    await fixture.queue.handBack({
      turnId: turn.id,
      leaseToken: turn.lease_token ?? "",
    });
    release();
    await working;
    expect((await turnOf(sessionId)).status).toBe("running");
    expect(calls).toEqual([]);
    // The next holder reads from where the last one stood and answers it.
    const b = replica("takes-over", {
      hostTool: async ({ name }) => {
        calls.push(`b:${name}`);
        return said("from b");
      },
    });
    expect(await b.runNext({ sessionId })).toBe(true);
    expect((await turnOf(sessionId)).status).toBe("completed");
    expect(calls).toEqual(["b:note"]);
    expect(await toolCalls(sessionId)).toEqual([
      { tool: "note", status: "completed", result: said("from b") },
    ]);
    expect(await attemptsOf(sessionId)).toHaveLength(1);
  }, 60_000);

  /** A chat whose first turn ran, and whose second finds its thread gone. */
  async function forgetful(): Promise<{ sessionId: string }> {
    const { sessionId } = await chat("first words");
    expect(await replica("first-turn").runNext({ sessionId })).toBe(true);
    await fixture.queueTurn({ sessionId, text: "[[forgot]] second words" });
    return { sessionId };
  }

  const latestTurnOf = (sessionId: string) =>
    db
      .selectFrom("agent_turns")
      .selectAll()
      .where("session_id", "=", sessionId)
      .orderBy("ordinal", "desc")
      .executeTakeFirstOrThrow();

  /** The new thread is the turn's, said and handed over, in one attempt. */
  async function replacedInOneAttempt(sessionId: string) {
    const turn = await latestTurnOf(sessionId);
    expect(turn.status).toBe("completed");
    expect(
      (await attemptsOf(sessionId)).map(({ reason, status }) => ({
        reason,
        status,
      })),
    ).toEqual([
      { reason: "initial", status: "completed" },
      { reason: "initial", status: "completed" },
    ]);
    const threads = await db
      .selectFrom("agent_provider_threads")
      .select(["id", "status"])
      .where("session_id", "=", sessionId)
      .orderBy("created_at")
      .execute();
    expect(threads.map((thread) => thread.status)).toEqual([
      "unavailable",
      "active",
    ]);
    expect(turn.provider_thread_id).toBe(threads[1]?.id);
    const kinds = (
      await db
        .selectFrom("agent_items")
        .select("payload")
        .where("turn_id", "=", turn.id)
        .execute()
    ).map((row) => itemFromRow(row).kind);
    // Once each, whoever recorded them.
    expect(kinds.filter((kind) => kind === "notice")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "context_handoff")).toHaveLength(1);
    const said = (await replies(sessionId)).at(-1) ?? "";
    expect(said).toContain("This conversation started before you joined it");
    expect(said).toContain("Person: first words");
    expect(said).toMatch(/---\s*second words$/);
  }

  it("answers on the next holder a new thread's input its agent asked for while nobody held the turn (ADR 0379)", async () => {
    const { sessionId } = await forgetful();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The holder never reads its runner: it stops before it could.
    const a = replica("stops-before-answering", {
      prepare: async (input) => {
        const prepared = await host.prepare(input);
        return {
          ...prepared,
          launch: async () => {
            const channel = await prepared.launch();
            return {
              ...channel,
              read: async (readInput) => {
                await held;
                return channel.read(readInput);
              },
            };
          },
        };
      },
    });
    const working = a.runNext({ sessionId });
    await until(
      async () => (await attemptsOf(sessionId))[1]?.runner != null,
      "the runner to start",
    );
    const location = runnerLocation((await attemptsOf(sessionId))[1]?.runner);
    if (location.kind !== "sandbox_process") throw new Error("not a sandbox");
    await until(async () => {
      const output = await provider.processes.readProcessOutput({
        sandboxId: location.sandboxId,
        processId: location.processId,
        cursor: 0,
      });
      return output.chunk.includes('"kind":"thread.replace"');
    }, "the agent to ask for a new thread's input");
    const turn = await latestTurnOf(sessionId);
    await fixture.queue.handBack({
      turnId: turn.id,
      leaseToken: turn.lease_token ?? "",
    });
    release();
    await working;
    expect((await latestTurnOf(sessionId)).status).toBe("running");
    // The next holder answers it from the chat alone, and records it.
    expect(await replica("takes-over").runNext({ sessionId })).toBe(true);
    await replacedInOneAttempt(sessionId);
  }, 60_000);

  it("records on the next holder a new thread its agent opened as the turn changed hands (ADR 0379)", async () => {
    const { sessionId } = await forgetful();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opened = () => {};
    const seen = new Promise<void>((resolve) => {
      opened = resolve;
    });
    // The holder answers the call, then stops reading where the agent says
    // it opened the new thread.
    const a = replica("stops-after-answering", {
      prepare: async (input) => {
        const prepared = await host.prepare(input);
        return {
          ...prepared,
          launch: async () => {
            const channel = await prepared.launch();
            return {
              ...channel,
              read: async (readInput) => {
                const read = await channel.read(readInput);
                if (
                  read.frames.some(
                    (frame) =>
                      frame.type === "event" &&
                      frame.event.type === "thread.replaced",
                  )
                ) {
                  opened();
                  await held;
                }
                return read;
              },
            };
          },
        };
      },
    });
    const working = a.runNext({ sessionId });
    await seen;
    const turn = await latestTurnOf(sessionId);
    await fixture.queue.handBack({
      turnId: turn.id,
      leaseToken: turn.lease_token ?? "",
    });
    release();
    await working;
    // Nothing recorded yet: the holder that answered never confirmed it.
    expect(
      await db
        .selectFrom("agent_provider_threads")
        .select("status")
        .where("session_id", "=", sessionId)
        .execute(),
    ).toEqual([{ status: "unavailable" }]);
    expect(await replica("records").runNext({ sessionId })).toBe(true);
    await replacedInOneAttempt(sessionId);
  }, 60_000);

  it("serves a turn until its call in flight is answered, and only then hands it back (ADR 0367)", async () => {
    // Its agent calls a tool, then works until it hears "proceed".
    const { sessionId } = await chat(
      "[[tool slow {}]] [[until-heard proceed]] after",
    );
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = fixture.queue.handBack.bind(fixture.queue);
    const handBack = vi.spyOn(fixture.queue, "handBack");
    try {
      const a = replica("stops-mid-call", {
        hostTool: async ({ name }) => {
          order.push(`a:${name}:start`);
          await held;
          order.push(`a:${name}:end`);
          return said("from a");
        },
      });
      handBack.mockImplementation(async (input) => {
        order.push("handed back");
        await original(input);
      });
      const working = a.runNext({ sessionId });
      await until(
        async () => order.includes("a:slow:start"),
        "the tool to be running",
      );
      // The replica is told to stop with the call in flight, where
      // another process can take its turns.
      const stopping = a.stop({
        timeoutMs: 30_000,
        handBack: () => true,
        serve: true,
      });
      expect(order).toEqual(["a:slow:start"]);
      // Another replica cannot take the turn: it is still held and served.
      const b = replica("takes-over", {
        hostTool: async ({ name }) => {
          order.push(`b:${name}`);
          return said("from b");
        },
      });
      expect(await b.runNext({ sessionId })).toBe(false);
      release();
      await stopping;
      await working;
      expect(order).toEqual(["a:slow:start", "a:slow:end", "handed back"]);
      // Handed back while its agent still works: the next holder goes on,
      // and the call the last one answered is not answered again.
      const left = await turnOf(sessionId);
      expect(left.status).toBe("running");
      const finishing = b.runNext({ sessionId });
      await fixture.steer({ sessionId, turnId: left.id, text: "proceed" });
      expect(await finishing).toBe(true);
      expect((await turnOf(sessionId)).status).toBe("completed");
      expect(order).toEqual(["a:slow:start", "a:slow:end", "handed back"]);
      expect(await toolCalls(sessionId)).toEqual([
        { tool: "slow", status: "completed", result: said("from a") },
      ]);
      expect(await attemptsOf(sessionId)).toHaveLength(1);
    } finally {
      handBack.mockRestore();
    }
  }, 60_000);

  it("hands a turn back at once, call in flight or not, where nobody could take it meanwhile (ADR 0246)", async () => {
    const { sessionId } = await chat("[[tool slow {}]] after");
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = fixture.queue.handBack.bind(fixture.queue);
    const handBack = vi.spyOn(fixture.queue, "handBack");
    try {
      handBack.mockImplementation(async (input) => {
        order.push("handed back");
        await original(input);
      });
      const a = replica("restarts", {
        hostTool: async ({ name }) => {
          order.push(`${name}:start`);
          await held;
          order.push(`${name}:end`);
          return said("late");
        },
      });
      const working = a.runNext({ sessionId });
      await until(
        async () => order.includes("slow:start"),
        "the tool to be running",
      );
      // A single process that starts again: no time is served.
      const stopping = a.stop({ timeoutMs: 30_000, handBack: () => true });
      expect(order).toEqual(["slow:start", "handed back"]);
      // The restart does not wait for the call.
      await stopping;
      await working;
      expect(order).toEqual(["slow:start", "handed back"]);
      expect((await turnOf(sessionId)).lease_owner).toBeNull();
    } finally {
      release();
      handBack.mockRestore();
    }
  }, 60_000);

  it("settles here, once, a served turn whose attempt ends before it is handed back (ADR 0367)", async () => {
    // Its agent calls a tool, ends, and stores the turn a while after.
    const { sessionId } = await chat("[[tool hold {}]] [[late 3000]] done");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let served = () => {};
    const serving = new Promise<void>((resolve) => {
      served = resolve;
    });
    let running = false;
    let settled = 0;
    const handBack = vi.spyOn(fixture.queue, "handBack");
    try {
      const a = replica("serves-to-the-end", {
        hostTool: async () => {
          running = true;
          await held;
          return said("held");
        },
        settled: async () => {
          settled += 1;
        },
      });
      const working = a.runNext({ sessionId });
      await until(async () => running, "the tool to be running");
      // Told to stop while the turn works: it is served, and its time to
      // be served is held open.
      const stopping = a.stop({
        timeoutMs: 30_000,
        handBack: () => true,
        serve: true,
        serveUntil: serving,
      });
      release();
      // Its attempt ends by itself; its runner is still winding down.
      await until(
        async () => (await turnOf(sessionId)).status === "finalizing",
        "the turn to finalize",
      );
      // Now the stop would hand its turns back: this one finalizes here.
      served();
      await stopping;
      expect(await working).toBe(true);
      expect(handBack).not.toHaveBeenCalled();
      const ended = await turnOf(sessionId);
      expect(ended.status).toBe("completed");
      // As itself: nobody stopped it, and Work's stopping is not why it ended.
      expect(ended.ending).toBeNull();
      expect(settled).toBe(1);
      expect(await stored(sessionId)).toEqual([
        { turn: 1, text: "[[tool hold {}]] [[late 3000]] done" },
      ]);
      // Nothing is left for another holder.
      expect(await replica("finds-nothing").runNext({ sessionId })).toBe(false);
      expect(settled).toBe(1);
    } finally {
      release();
      served();
      handBack.mockRestore();
    }
  }, 60_000);

  /**
   * An agent of the test's own, in this process, standing where a sandbox
   * runner stands: a stopping holder serves its turn (ADR 0367).
   */
  const servedLaunch = (adapter: HarnessAdapter) => async () => ({
    ...startInProcessRunner({ adapter }),
    location: {
      kind: "sandbox_process" as const,
      allocationId: "allocation",
      sandboxId: `in-test-${randomUUID()}`,
      processId: "runner",
    },
  });

  /** An echo harness whose `pair` tool is `calls` made at once. */
  const pairing = (
    calls: (
      attemptHost: Parameters<HarnessAdapter["start"]>[1],
    ) => Promise<
      Awaited<ReturnType<Parameters<HarnessAdapter["start"]>[1]["callTool"]>>
    >,
  ): HarnessAdapter => {
    const echo = new EchoAdapter();
    return {
      id: "echo",
      capabilities: () => echo.capabilities(),
      start: (attempt, attemptHost) =>
        echo.start(attempt, {
          ...attemptHost,
          callTool: async (input) =>
            input.name === "pair"
              ? calls(attemptHost)
              : attemptHost.callTool(input),
        }),
    };
  };

  it("does not take a turn for quiet because one of its calls failed while another runs (ADR 0367)", async () => {
    const { sessionId } = await chat("[[tool pair {}]] done");
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = pairing(async (attemptHost) => {
      const broken = attemptHost.callTool({ name: "broken", input: {} }).then(
        () => order.push("broken answered"),
        () => order.push("broken rejected"),
      );
      const second = attemptHost.callTool({ name: "second", input: {} });
      await broken;
      return second;
    });
    const original = fixture.queue.handBack.bind(fixture.queue);
    const handBack = vi.spyOn(fixture.queue, "handBack");
    try {
      handBack.mockImplementation(async (input) => {
        order.push("handed back");
        await original(input);
      });
      const a = replica("one-call-fails", {
        prepare: async (input) => ({
          ...(await host.prepare(input)),
          launch: servedLaunch(adapter),
        }),
        hostTool: async ({ name }) => {
          order.push(`${name}:start`);
          await held;
          order.push(`${name}:end`);
          return said(name);
        },
      });
      // The first call's thread cannot be found: that call fails.
      const engine = a as unknown as {
        threadForCall(
          attempt: unknown,
          call: { kind: string; name?: string },
        ): Promise<string>;
      };
      const threadForCall = engine.threadForCall.bind(a);
      vi.spyOn(engine, "threadForCall").mockImplementation(
        async (attempt, call) => {
          if (call.kind === "tool" && call.name === "broken")
            throw new Error("No thread for this call");
          return threadForCall(attempt, call);
        },
      );
      const working = a.runNext({ sessionId });
      await until(
        async () => order.includes("second:start"),
        "the second call to be running",
      );
      const stopping = a.stop({
        timeoutMs: 30_000,
        handBack: () => true,
        serve: true,
      });
      // The failed call was answered with its failure; the other still
      // runs, so the turn is not handed back.
      await until(
        async () => order.includes("broken rejected"),
        "the failed call to be answered",
      );
      const before = ["broken rejected", "second:start"];
      expect([...order].sort()).toEqual(before);
      release();
      await stopping;
      await working;
      // Whatever came after, the other call ended first.
      expect(order.slice(0, 2).sort()).toEqual(before);
      expect(order[2]).toBe("second:end");
    } finally {
      release();
      handBack.mockRestore();
    }
  }, 60_000);

  it("stores what a read appended to the thread before a tool call of the same read starts (ADR 0367)", async () => {
    const { sessionId } = await chat("[[tool pair {}]] done");
    // What a subsession that forks the thread would do: write the thread,
    // then call a tool that reads it, without waiting in between.
    const adapter = pairing(async (attemptHost) => {
      const appended = attemptHost.nativeState.append({
        entries: [{ marker: "before the fork" }],
      });
      const forked = attemptHost.callTool({ name: "fork", input: {} });
      await appended;
      return forked;
    });
    const seen: unknown[][] = [];
    const engine = replica("append-then-fork", {
      prepare: async (input) => ({
        ...(await host.prepare(input)),
        launch: async () => startInProcessRunner({ adapter }),
      }),
      hostTool: async () => {
        seen.push(await stored(sessionId));
        return said("forked");
      },
    });
    expect(await engine.runNext({ sessionId })).toBe(true);
    expect((await turnOf(sessionId)).status).toBe("completed");
    expect(seen).toEqual([[{ marker: "before the fork" }]]);
  }, 60_000);

  it("retries here a served turn's passing failure, as on any other day (ADR 0367)", async () => {
    const { sessionId } = await chat("say this");
    const echo = new EchoAdapter();
    let fail = () => {};
    const failing = new Promise<void>((resolve) => {
      fail = resolve;
    });
    let starts = 0;
    // Its first attempt fails on a sign-in that can be refreshed, before
    // anything of the turn ran; its second answers.
    const adapter: HarnessAdapter = {
      id: "echo",
      capabilities: () => echo.capabilities(),
      start: (attempt, attemptHost) => {
        starts += 1;
        if (starts > 1) return echo.start(attempt, attemptHost);
        const finished = failing.then(() => {
          attemptHost.emit({
            type: "turn.completed",
            status: "failed",
            error: {
              message: "The sign-in expired",
              kind: "auth",
              retrySafe: true,
            },
          });
        });
        return { steer: async () => false, interrupt: () => {}, finished };
      },
    };
    let asked = 0;
    let served = () => {};
    const serving = new Promise<void>((resolve) => {
      served = resolve;
    });
    try {
      const a = replica("retries-while-served", {
        prepare: async (input) => ({
          ...(await host.prepare(input)),
          launch: servedLaunch(adapter),
        }),
        retryFailure: async () => {
          asked += 1;
          return { afterMs: 0, activity: "Signing in again" };
        },
      });
      const working = a.runNext({ sessionId });
      await until(async () => starts === 1, "the first attempt to start");
      await until(
        async () => (await turnOf(sessionId)).status === "running",
        "the turn to run",
      );
      const stopping = a.stop({
        timeoutMs: 30_000,
        handBack: () => true,
        serve: true,
        serveUntil: serving,
      });
      fail();
      // Not ended as stopped: asked whether the failure passes, and run again.
      await until(
        async () => (await turnOf(sessionId)).status === "completed",
        "the retried turn to complete",
      );
      served();
      await stopping;
      expect(await working).toBe(true);
      expect(asked).toBe(1);
      expect((await attemptsOf(sessionId)).map(({ status }) => status)).toEqual(
        ["failed", "completed"],
      );
      expect((await turnOf(sessionId)).ending).toBeNull();
    } finally {
      fail();
      served();
    }
  }, 60_000);

  it("hands back what it still holds when its stop runs out of time, never leaving a lease to lapse (ADR 0367)", async () => {
    const { sessionId } = await chat("[[tool stuck {}]] never");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = false;
    const a = replica("out-of-time", {
      hostTool: async () => {
        running = true;
        await held;
        return said("late");
      },
    });
    const working = a.runNext({ sessionId });
    await until(async () => running, "the tool to be running");
    // Asked to settle here, with a call that will not return in time.
    await a.stop({ timeoutMs: 0, handBack: () => false });
    const left = await turnOf(sessionId);
    expect(left.lease_owner).toBeNull();
    expect(new Date(left.lease_expires_at ?? 0).getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
    release();
    await working;
  }, 60_000);
});
