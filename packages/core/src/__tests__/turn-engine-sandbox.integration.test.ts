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

  it("serves a turn until its call in flight is answered, and only then hands it back (ADR 0367)", async () => {
    const { sessionId } = await chat("[[tool slow {}]] [[wait 300]] after");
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
      // The replica is told to stop with the call in flight.
      const stopping = a.stop({ timeoutMs: 30_000, handBack: () => true });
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
      expect((await turnOf(sessionId)).status).toBe("running");
      expect(await b.runNext({ sessionId })).toBe(true);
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
