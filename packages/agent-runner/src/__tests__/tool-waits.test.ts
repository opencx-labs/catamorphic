import {
  type AttemptControl,
  type AttemptHost,
  type AttemptStart,
  type HarnessAdapter,
  type HostToolResult,
  type InterruptCause,
  NO_CAPABILITIES,
  RUNNER_PROTOCOL_VERSION,
  type RunnerFrame,
} from "@catamorphic/agent-protocol/runner";
import { STILL_WAITING_NOTE } from "@catamorphic/sandbox";
import { describe, expect, it } from "vitest";
import { AttemptRunner } from "../runner.js";

/*
 * A tool's wait and its agent's client (ADR 0357). The client gives a call
 * up after its own limit, counted from when the agent made the call. The
 * runner sits beside the agent and knows that limit, so it answers a
 * waiting tool's call itself just before then, however long the call and
 * its answer take to cross to the host and back. A tool with effects is
 * never answered here: what it did is only the host's to report.
 */

/** The client's limit in these tests: the runner answers 40 ms before it. */
const LIMIT_MS = 400;

function start(overrides: Partial<AttemptStart> = {}): AttemptStart {
  return {
    protocol: RUNNER_PROTOCOL_VERSION,
    sessionId: "session",
    projectId: "project",
    turnId: "turn",
    attemptId: "attempt",
    reason: "initial",
    harness: "client",
    workingDirectory: "/tmp",
    stateDirectory: "/tmp",
    thread: { mode: "fresh", providerThreadId: "thread" },
    input: { itemId: "input", text: "", attachments: [] },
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
    plugins: [],
    env: {},
    toolTimeoutMs: LIMIT_MS,
    options: {},
    ...overrides,
  };
}

interface Called {
  result?: HostToolResult;
  error?: string;
  /** How long the agent waited for its answer. */
  elapsedMs: number;
}

/**
 * An agent's client: it calls one tool as its turn and notes when the
 * answer came. `madeBeforeMs` is how long before the runner heard of the
 * call the agent made it (its policy was decided first).
 */
function client(input: { tool: string; madeBeforeMs?: number }) {
  const causes: InterruptCause[] = [];
  let resolveCalled: (called: Called) => void = () => {};
  const called = new Promise<Called>((resolve) => {
    resolveCalled = resolve;
  });
  const adapter: HarnessAdapter = {
    id: "client",
    capabilities: () => NO_CAPABILITIES,
    start: (_attempt: AttemptStart, host: AttemptHost): AttemptControl => {
      let stop: () => void = () => {};
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const madeAt = host.now() - (input.madeBeforeMs ?? 0);
      const began = Date.now();
      const finished = host
        .callTool({ name: input.tool, input: {}, calledAt: madeAt })
        .then(
          (result) => resolveCalled({ result, elapsedMs: Date.now() - began }),
          (error: unknown) =>
            resolveCalled({
              error: error instanceof Error ? error.message : String(error),
              elapsedMs: Date.now() - began,
            }),
        )
        .then(() => stopped)
        .then(() => host.emit({ type: "turn.completed", status: "completed" }));
      return {
        steer: async () => false,
        interrupt: ({ cause }) => {
          causes.push(cause);
          stop();
        },
        finished,
      };
    },
  };
  const frames: RunnerFrame[] = [];
  const runner = new AttemptRunner({
    adapters: { client: adapter },
    write: (frame) => frames.push(frame),
    version: "test",
  });
  const call = () => frames.find((frame) => frame.type === "call");
  return { runner, frames, called, causes, call };
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the host's answer to a wait says. */
const HOST_ANSWER = { content: [{ type: "text", text: "still running" }] };

function text(result: HostToolResult | undefined): string {
  return (result?.content ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

describe("a waiting tool and its agent's client", () => {
  it.each([0, LIMIT_MS / 4, LIMIT_MS / 2, LIMIT_MS])(
    "answers within the client's limit when the host's answer takes %i ms to arrive",
    async (transitMs) => {
      const { runner, called, call } = client({ tool: "wait_for_subsessions" });
      runner.handle({
        id: "start",
        command: { kind: "start", attempt: start() },
      });
      const callId = call()?.type === "call" ? call()?.callId : undefined;
      expect(callId).toBe("c1");
      // The host's answer, after the call and the answer crossed to it and back.
      const answered = sleep(transitMs).then(() =>
        runner.handle({
          id: "result",
          command: { kind: "host_result", callId: "c1", result: HOST_ANSWER },
        }),
      );
      const answer = await called;
      // Never past the client's limit, whatever the transit.
      expect(answer.elapsedMs).toBeLessThan(LIMIT_MS);
      expect(answer.error).toBeUndefined();
      // An answer that arrived in time is the host's; one that did not is the
      // runner's own, saying to call again.
      expect(text(answer.result)).toBe(
        transitMs < LIMIT_MS / 2 + 1 ? "still running" : STILL_WAITING_NOTE,
      );
      await answered;
      runner.kill();
    },
  );

  it("answers by itself when no answer ever arrives, and drops the late one without error", async () => {
    const { runner, frames, called } = client({
      tool: "wait_for_subsessions",
    });
    runner.handle({
      id: "start",
      command: { kind: "start", attempt: start() },
    });
    const answer = await called;
    expect(text(answer.result)).toBe(STILL_WAITING_NOTE);
    expect(answer.elapsedMs).toBeLessThan(LIMIT_MS);
    // Its answer leaves 40 ms for the trip to the agent beside it.
    expect(answer.elapsedMs).toBeGreaterThanOrEqual(LIMIT_MS - 40 - 25);
    // The host's answer, long after: acknowledged, so the host stops
    // sending it, and nothing fails.
    runner.handle({
      id: "late",
      command: { kind: "host_result", callId: "c1", result: HOST_ANSWER },
    });
    const ack = frames.find(
      (frame) => frame.type === "ack" && frame.commandId === "late",
    );
    expect(ack).toMatchObject({ type: "ack", commandId: "late" });
    expect(ack && "error" in ack ? ack.error : undefined).toBeUndefined();
    // The same answer sent again (the host resends until acknowledged).
    runner.handle({
      id: "late",
      command: { kind: "host_result", callId: "c1", result: HOST_ANSWER },
    });
    expect(
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "turn.completed",
      ),
    ).toBe(false);
    runner.kill();
  });

  it("never answers a tool with effects itself, however long its host takes", async () => {
    const { runner, called } = client({ tool: "spawn_subsession" });
    runner.handle({
      id: "start",
      command: { kind: "start", attempt: start() },
    });
    const outcome = await Promise.race([
      called.then(() => "answered" as const),
      sleep(LIMIT_MS * 2).then(() => "waiting" as const),
    ]);
    // Past twice its client's limit, and still only its host may answer.
    expect(outcome).toBe("waiting");
    runner.handle({
      id: "result",
      command: {
        kind: "host_result",
        callId: "c1",
        result: { content: [{ type: "text", text: "started child-1" }] },
      },
    });
    expect(text((await called).result)).toBe("started child-1");
    runner.kill();
  });

  it("leaves a waiting tool to its host when the client has no limit", async () => {
    const { runner, called } = client({ tool: "wait_for_subsessions" });
    const { toolTimeoutMs: _none, ...patient } = start();
    runner.handle({
      id: "start",
      command: { kind: "start", attempt: patient },
    });
    const outcome = await Promise.race([
      called.then(() => "answered" as const),
      sleep(LIMIT_MS * 1.5).then(() => "waiting" as const),
    ]);
    expect(outcome).toBe("waiting");
    runner.kill();
  });

  it("counts the limit from when the agent made the call, not from when the runner heard of it", async () => {
    // Its policy took 300 ms to decide before the runner was called.
    const { runner, frames, called, call } = client({
      tool: "wait_for_subsessions",
      madeBeforeMs: 300,
    });
    runner.handle({
      id: "start",
      command: { kind: "start", attempt: start() },
    });
    const answer = await called;
    expect(text(answer.result)).toBe(STILL_WAITING_NOTE);
    // 400 - 40 from the call, of which 300 had passed.
    expect(answer.elapsedMs).toBeLessThan(150);
    // The frame says when the call was made, on the clock every frame is
    // timed on.
    const frame = call();
    expect(frame?.type).toBe("call");
    if (frame?.type !== "call") return;
    expect(frame.at - frame.calledAt).toBeGreaterThanOrEqual(295);
    expect(frames.every((each) => Number.isFinite(each.at))).toBe(true);
    const times = frames.map((each) => each.at);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    runner.kill();
  });
});

describe("telling a harness whether anyone asked for a stop", () => {
  const stopped = async (
    command: { kind: "interrupt"; cause?: InterruptCause } | { kind: "stop" },
  ) => {
    const { runner, causes } = client({ tool: "spawn_subsession" });
    runner.handle({
      id: "start",
      command: { kind: "start", attempt: start() },
    });
    runner.handle({ id: "end", command });
    // What it was told by that command alone, before the test lets go.
    const told = [...causes];
    runner.kill();
    return told;
  };

  it("passes on a person's stop as asked", async () => {
    expect(await stopped({ kind: "interrupt" })).toEqual(["asked"]);
    expect(await stopped({ kind: "interrupt", cause: "asked" })).toEqual([
      "asked",
    ]);
  });

  it("says nobody asked when Work is stopping or lets the runner go", async () => {
    expect(await stopped({ kind: "interrupt", cause: "host_stopped" })).toEqual(
      ["host_stopped"],
    );
    expect(await stopped({ kind: "stop" })).toEqual(["host_stopped"]);
  });
});
