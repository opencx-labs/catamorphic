import { randomUUID } from "node:crypto";
import {
  type AttemptStart,
  type HarnessAdapter,
  type HostToolResult,
  NO_CAPABILITIES,
} from "@catamorphic/agent-protocol/runner";
import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { STILL_WAITING_NOTE, waitUntil } from "@catamorphic/sandbox";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../identity.js";
import { toolAnswerMs } from "../services/agent-sessions-service.js";
import { modelInputText } from "../services/sessions/input-text.js";
import {
  type RunnerChannel,
  startInProcessRunner,
} from "../services/sessions/runner-channels.js";
import {
  TurnEngine,
  type TurnEngineHost,
} from "../services/sessions/turn-engine.js";
import { sessionLogFixture } from "./session-fixtures.js";

/*
 * A tool's wait across a slow path (ADR 0357). On a worker the runner's
 * output is pulled, and an answer is pushed back, through a machine that
 * may be far away: each takes time the agent's client does not wait for.
 * Here a real runner sits behind a channel that delays what the host reads
 * and what it sends, and an agent's client notes how long each call took.
 * No wait outlasts the client's limit, whatever the path takes.
 */

/** The client's limit: the host holds a wait 900 ms, the runner answers at 1080. */
const LIMIT_MS = 1_200;
const HOST_ANSWER = "host: the children still run";

const schema = "catamorphic_tool_wait_transit";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({
    pglite: new PGlite({ extensions: { pgcrypto } }),
  }),
  plugins: [new WithSchemaPlugin(schema)],
});
const tenantId = randomUUID();
const projectId = randomUUID();
const identity: Identity = { tenantId, externalUserId: "member" };
const fixture = sessionLogFixture(db);
const engines: TurnEngine[] = [];

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Call {
  tool: string;
  /** How long the agent's client waited for the answer. */
  elapsedMs: number;
  text: string;
}

function text(result: HostToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

/**
 * An agent's client: its turn's input names the tools it calls, and it
 * notes how long each answer took.
 */
function client(calls: Call[]): HarnessAdapter {
  return {
    id: "client",
    capabilities: () => ({
      ...NO_CAPABILITIES,
      interrupt: true,
      ids: { thread: "strong", turn: "none", item: "none" },
    }),
    start: (attempt, host) => {
      // Steps in order (`a > b`), each step's tools at once (`a a`).
      const steps = (attempt.input?.text ?? "")
        .split(">")
        .map((step) => step.split(" ").filter(Boolean));
      const finished = (async () => {
        host.emit({
          type: "thread",
          ref: { id: randomUUID(), strength: "strong" },
        });
        host.emit({ type: "turn.started" });
        for (const tools of steps)
          await Promise.all(
            tools.map(async (tool) => {
              // A moment's work before its next call.
              if (tool === "pause") return sleep(200);
              const began = Date.now();
              const outcome = await host
                .callTool({ name: tool, input: {} })
                .then(
                  (result) => text(result),
                  (error: unknown) =>
                    `error: ${error instanceof Error ? error.message : String(error)}`,
                );
              calls.push({
                tool,
                elapsedMs: Date.now() - began,
                text: outcome,
              });
            }),
          );
        host.emit({ type: "turn.completed", status: "completed" });
      })();
      return { steer: async () => false, interrupt: () => {}, finished };
    },
  };
}

/** A runner's channel through a machine that takes its time, each way. */
function slowChannel(
  inner: RunnerChannel,
  delay: {
    /** How long what the runner wrote takes to reach the host. */
    readMs: (frames: readonly { type: string }[]) => number;
    /** How long what the host sends takes to reach the runner. */
    sendMs: number;
  },
): RunnerChannel {
  return {
    location: inner.location,
    read: async (input) => {
      const read = await inner.read(input);
      const ms = read.frames.length > 0 ? delay.readMs(read.frames) : 0;
      if (ms > 0) await sleep(ms);
      return read;
    },
    send: async (frames) => {
      if (delay.sendMs > 0) await sleep(delay.sendMs);
      await inner.send(frames);
    },
    kill: (input) => inner.kill(input),
    killGroups: (groups) => inner.killGroups(groups),
  };
}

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
  harness: "client",
  workingDirectory: "/workspace",
  stateDirectory: "/workspace/.state",
  systemPrompt: "",
  context: "",
  permissions: {},
  modelAccess: { kind: "host" },
  toolPolicies: {},
  toolAnnotations: {},
  mcpServers: {},
  hostTools: [
    {
      name: "wait_for_subsessions",
      description: "Waits",
      inputSchema: {},
      wait: true,
    },
    { name: "spawn_subsession", description: "Starts", inputSchema: {} },
  ],
  toolTimeoutMs: LIMIT_MS,
  plugins: [],
  env: {},
  options: {},
};

/** What the host was told about each call it ran. */
interface Served {
  tool: string;
  /** How long before the host read the call the agent had made it. */
  ageMs: number;
  answerTripMs: number | undefined;
}

/** One turn of the client through a slow channel: its calls, and the host's. */
async function turn(input: {
  tools: string;
  readMs: (frames: readonly { type: string }[]) => number;
  sendMs: number;
}): Promise<{ calls: Call[]; served: Served[]; status: string }> {
  const calls: Call[] = [];
  const served: Served[] = [];
  const adapter = client(calls);
  const host: TurnEngineHost = {
    owner: async () => identity,
    harnessOf: async () => ({
      harness: "client",
      agentId: null,
      recovery: "stop",
    }),
    prepare: async () => ({
      start: START,
      launch: async () =>
        slowChannel(startInProcessRunner({ adapter }), {
          readMs: input.readMs,
          sendMs: input.sendMs,
        }),
    }),
    reattach: async () => undefined,
    // As the service answers a host tool: every wait ends by the client's
    // limit, counted from the call, less what the answer needs to travel.
    hostTool: async ({ name, calledAt, answerTripMs, stopWaiting }) => {
      served.push({ tool: name, ageMs: Date.now() - calledAt, answerTripMs });
      if (name === "spawn_subsession")
        return { content: [{ type: "text", text: "host: started child-1" }] };
      const answerBy =
        calledAt +
        toolAnswerMs({
          timeoutMs: LIMIT_MS,
          ...(answerTripMs === undefined ? {} : { answerTripMs }),
        });
      await waitUntil({
        ready: () => false,
        timeoutMs: 60_000,
        stopWaiting: AbortSignal.any([
          stopWaiting,
          AbortSignal.timeout(Math.max(0, answerBy - Date.now())),
        ]),
        pollMs: 20,
      });
      return { content: [{ type: "text", text: HOST_ANSWER }] };
    },
    finalize: async () => ({
      outcome: { changedFiles: [] },
      checkpointAfter: null,
    }),
    authoredByOwner: async () => true,
    settled: async () => {},
  };
  const engine = new TurnEngine({
    db,
    log: fixture.log,
    queue: fixture.queue,
    workerId: `transit-${randomUUID()}`,
    host,
    inputText: modelInputText,
  });
  engines.push(engine);
  const sessionId = randomUUID();
  await db
    .insertInto("agent_sessions")
    .values({
      id: sessionId,
      project_id: projectId,
      external_user_id: "member",
    })
    .execute();
  await fixture.queueTurn({ sessionId, text: input.tools });
  expect(await engine.runNext({ sessionId })).toBe(true);
  const row = await db
    .selectFrom("agent_turns")
    .select("status")
    .where("session_id", "=", sessionId)
    .executeTakeFirstOrThrow();
  return { calls, served, status: row.status };
}

describe("a tool's wait across a slow path (ADR 0357)", () => {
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
  }, 30_000);

  afterAll(async () => {
    for (const engine of engines)
      await engine.stop({ timeoutMs: 1_000, handBack: () => false });
    await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
    await db.destroy();
  });

  it.each([0, LIMIT_MS / 4, LIMIT_MS / 2, LIMIT_MS])(
    "never holds a wait past the client's limit when each way takes %i ms",
    async (transitMs) => {
      const { calls, status } = await turn({
        tools: "wait_for_subsessions",
        readMs: () => transitMs,
        sendMs: transitMs,
      });
      expect(calls).toHaveLength(1);
      // The client never gave the call up.
      expect(calls[0]?.elapsedMs).toBeLessThan(LIMIT_MS);
      // On a quick path the host's own answer arrives, ended in time; on a
      // slow one the runner answers, and the host's late answer is dropped
      // with nothing failing.
      expect(calls[0]?.text).toBe(
        transitMs === 0 ? HOST_ANSWER : STILL_WAITING_NOTE,
      );
      expect(status).toBe("completed");
    },
    60_000,
  );

  it("times a wait from when the agent made the call, not from when the host read it", async () => {
    // Everything arrives at once but the read that carries the call,
    // which takes 500 ms: the path the first frames showed is the clock.
    const { calls, served } = await turn({
      tools: "pause > wait_for_subsessions",
      readMs: (frames) =>
        frames.some((frame) => frame.type === "call") ? 500 : 0,
      sendMs: 0,
    });
    // The host knows the call is half a second old as it reads it.
    expect(served[0]?.ageMs).toBeGreaterThanOrEqual(400);
    expect(served[0]?.ageMs).toBeLessThan(800);
    // So its wait ended 900 ms after the call, not 900 after the read:
    // the host's own answer reached the client before the runner's would.
    expect(calls[0]?.text).toBe(HOST_ANSWER);
    expect(calls[0]?.elapsedMs).toBeLessThan(1_080);
  }, 60_000);

  it("answers every call of one read before its own limit", async () => {
    // Two waits made together arrive in one read and are answered in turn.
    const { calls, served } = await turn({
      tools: "wait_for_subsessions wait_for_subsessions",
      readMs: () => 0,
      sendMs: 0,
    });
    expect(served).toHaveLength(2);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.elapsedMs).toBeLessThan(LIMIT_MS);
      expect(call.text).toBe(HOST_ANSWER);
    }
  }, 60_000);

  it("leaves a tool with effects to its host, however slow the path", async () => {
    const { calls, status } = await turn({
      tools: "spawn_subsession",
      readMs: () => LIMIT_MS,
      sendMs: LIMIT_MS,
    });
    // Past the client's limit, and still only the host's answer: what the
    // tool did is never reported as a wait to make again.
    expect(calls[0]?.elapsedMs).toBeGreaterThan(LIMIT_MS);
    expect(calls[0]?.text).toBe("host: started child-1");
    expect(status).toBe("completed");
  }, 60_000);

  it("ends a wait earlier once answers are seen to take long to travel back", async () => {
    // What the host sends takes 200 ms to reach the runner. A lone wait
    // held the usual 900 ms would arrive 20 ms after the runner answered.
    const alone = await turn({
      tools: "wait_for_subsessions",
      readMs: () => 0,
      sendMs: 200,
    });
    expect(alone.served[0]?.answerTripMs).toBeUndefined();
    expect(alone.calls[0]?.text).toBe(STILL_WAITING_NOTE);
    // After an answer was seen to take that long, the next wait ends
    // early enough for the host's own answer to arrive.
    const after = await turn({
      tools: "spawn_subsession > wait_for_subsessions",
      readMs: () => 0,
      sendMs: 200,
    });
    expect(after.served[1]?.answerTripMs).toBeGreaterThanOrEqual(190);
    expect(after.calls[1]).toMatchObject({
      tool: "wait_for_subsessions",
      text: HOST_ANSWER,
    });
    expect(after.calls[1]?.elapsedMs).toBeLessThan(1_080);
  }, 60_000);
});
