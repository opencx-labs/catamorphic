import type {
  AssistantMessageItem,
  Item,
  SessionEvent,
  Turn,
} from "@catamorphic/agent-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionNotes } from "./session-notes.js";

const AT = "2026-10-10T10:00:00.000Z";

function common(id: string, turnId: string) {
  return {
    id,
    sessionId: "s",
    turnId,
    attemptId: null,
    parentItemId: null,
    position: 1,
    status: "completed" as const,
    nativeRef: null,
    createdAt: AT,
    updatedAt: AT,
    startedAt: AT,
    endedAt: AT,
  };
}

function turn(id: string, ordinal: number, overrides: Partial<Turn>): Turn {
  return {
    id,
    sessionId: "s",
    ordinal,
    status: "running",
    inputItemId: `${id}:input`,
    dispatch: "queue",
    priority: 0,
    activity: null,
    activityAt: null,
    providerRetry: null,
    attemptCount: 1,
    activeAttemptId: null,
    providerThreadId: null,
    retryAt: null,
    cancellationRequested: false,
    ending: null,
    error: null,
    outcome: null,
    checkpoint: { before: null, after: null },
    continuationOf: null,
    createdAt: AT,
    startedAt: AT,
    completedAt: null,
    updatedAt: AT,
    ...overrides,
  };
}

function reply(
  id: string,
  turnId: string,
  text: string,
  overrides: Partial<AssistantMessageItem> = {},
): AssistantMessageItem {
  return {
    ...common(id, turnId),
    kind: "assistant_message",
    text,
    agentId: null,
    ...overrides,
  };
}

function toolCall(id: string, turnId: string): Item {
  return {
    ...common(id, turnId),
    kind: "tool_call",
    tool: "Read",
    server: null,
    description: null,
    input: {},
    result: null,
    error: null,
  };
}

const FOLLOWER = { projectId: "p", sessionId: "assistant" };
const FOLLOWED = { projectId: "p", sessionId: "build" };

function harness() {
  const delivered: { content: string; notice: string }[] = [];
  const statuses: string[] = [];
  let send: ((events: SessionEvent[]) => void) | undefined;
  let stopped = 0;
  let sequence = 0;
  const notes = new SessionNotes({
    sequence: async () => 7,
    subscribe: async (_ref, input) => {
      expect(input.after).toBe(7);
      send = (events) =>
        input.send({
          type: "events",
          events: events.map((event) => ({
            sessionId: FOLLOWED.sessionId,
            sequence: ++sequence,
            at: "2026-10-10T10:00:00.000Z",
            commandId: null,
            event,
          })),
        });
      return () => {
        stopped++;
      };
    },
    deliver: async (_follower, input) => {
      // A task notification (ADR 0217): the notes for the agent, one line
      // for the person, about the chat it follows.
      expect(input.followed).toMatchObject({ ...FOLLOWED });
      statuses.push(input.status);
      delivered.push({ content: input.detail, notice: input.summary });
    },
  });
  return {
    notes,
    delivered,
    statuses,
    stopped: () => stopped,
    emit: (...events: SessionEvent[]) => send?.(events),
  };
}

describe("following a session's notes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("passes on what it writes along the way, a few notes at a time", async () => {
    const session = harness();
    await session.notes.follow({
      follower: FOLLOWER,
      followed: FOLLOWED,
      title: "Build",
      reportsResults: false,
    });
    session.emit(
      { type: "item.added", item: reply("m1", "t1", "Reading the config.") },
      { type: "item.added", item: toolCall("c1", "t1") },
      { type: "item.added", item: reply("m2", "t1", "Found the bug.") },
      { type: "item.added", item: toolCall("c2", "t1") },
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(session.delivered).toEqual([
      {
        content:
          "Build, while it works:\n- Reading the config.\n- Found the bug.",
        notice: "Build: 2 updates",
      },
    ]);
  });

  it("keeps a turn's last message to itself: that is the result", async () => {
    const session = harness();
    await session.notes.follow({
      follower: FOLLOWER,
      followed: FOLLOWED,
      title: "Build",
      reportsResults: false,
    });
    session.emit(
      { type: "item.added", item: reply("m1", "t1", "All fixed.") },
      { type: "turn.changed", turn: turn("t1", 1, { status: "completed" }) },
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.delivered).toEqual([]);
  });

  it("tells a follower how a chat it did not start turned out", async () => {
    const session = harness();
    await session.notes.follow({
      follower: FOLLOWER,
      followed: FOLLOWED,
      title: "Build",
      reportsResults: true,
    });
    // A message still being written is no note until it is finished.
    const writing = reply("m1", "t1", "Running the tests.", {
      status: "in_progress",
    });
    session.emit(
      { type: "item.added", item: writing },
      { type: "item.changed", item: { ...writing, status: "completed" } },
      { type: "item.added", item: toolCall("c1", "t1") },
      { type: "item.added", item: reply("m2", "t1", "All green.") },
      { type: "turn.changed", turn: turn("t1", 1, { status: "completed" }) },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.delivered).toEqual([
      {
        content:
          "Build finished. Along the way:\n- Running the tests.\n\nIts answer:\nAll green.",
        notice: "Build: finished",
      },
    ]);
    expect(session.statuses).toEqual(["completed"]);
  });

  it("follows no more once the follower takes no messages", async () => {
    const stopped: string[] = [];
    const notes = new SessionNotes({
      sequence: async () => 0,
      subscribe: async (_ref, input) => {
        input.send({
          type: "events",
          events: [
            { type: "item.added", item: reply("m1", "t1", "Done.") } as const,
            {
              type: "turn.changed",
              turn: turn("t1", 1, { status: "completed" }),
            } as const,
          ].map((event, index) => ({
            sessionId: FOLLOWED.sessionId,
            sequence: index + 1,
            at: "2026-10-10T10:00:00.000Z",
            commandId: null,
            event,
          })),
        });
        return () => stopped.push("stopped");
      },
      deliver: async () => {
        throw new Error("closed");
      },
    });
    await notes.follow({
      follower: FOLLOWER,
      followed: FOLLOWED,
      title: "Build",
      reportsResults: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(notes.followerOf(FOLLOWED.sessionId)).toBeUndefined();
    expect(stopped).toEqual(["stopped"]);
  });

  it("leaves nothing behind when following fails", async () => {
    const notes = new SessionNotes({
      sequence: async () => {
        throw new Error("gone");
      },
      subscribe: async () => () => {},
      deliver: async () => null,
    });
    await expect(
      notes.follow({
        follower: FOLLOWER,
        followed: FOLLOWED,
        title: "Build",
        reportsResults: true,
      }),
    ).rejects.toThrow("gone");
    expect(notes.followerOf(FOLLOWED.sessionId)).toBeUndefined();
  });

  it("passes on a question at once, after the notes before it", async () => {
    const session = harness();
    await session.notes.follow({
      follower: FOLLOWER,
      followed: FOLLOWED,
      title: "Layout",
      reportsResults: false,
    });
    const question = {
      id: "q1",
      sessionId: FOLLOWED.sessionId,
      turnId: "t1",
      attemptId: null,
      itemId: null,
      kind: "question" as const,
      status: "pending" as const,
      answerable: true,
      blocking: true,
      title: "Question",
      description: null,
      origin: { kind: "tool" as const, id: "ask_user" },
      questions: [
        {
          question: "Which layout should I use?",
          header: "Layout",
          multiSelect: false,
          options: [
            { label: "Wide", description: "" },
            { label: "Narrow", description: "" },
          ],
        },
      ],
      approval: null,
      elicitation: null,
      approvers: [],
      expiresAt: null,
      response: null,
      resolvedBy: null,
      reason: null,
      createdAt: "2026-10-10T10:00:00.000Z",
      resolvedAt: null,
    };
    session.emit(
      { type: "item.added", item: reply("m1", "t1", "Sketching both.") },
      { type: "item.added", item: toolCall("c1", "t1") },
      { type: "request.changed", request: question },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.delivered).toEqual([
      {
        content: `Layout, while it works:\n- Sketching both.\n\nLayout asks the person:\n- Which layout should I use? (one of: Wide, Narrow; or their own words)\n\nIt waits for the answer. answer_question passes on what the person says (session ${FOLLOWED.sessionId}, request q1); they can also answer in that chat.`,
        notice: "Layout: a question",
      },
    ]);
    // Answered, it is not news again.
    session.emit({
      type: "request.changed",
      request: { ...question, status: "resolved" },
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.delivered).toHaveLength(1);
  });

  it("says an approval waits, and leaves it to the person", async () => {
    const session = harness();
    await session.notes.follow({
      follower: FOLLOWER,
      followed: FOLLOWED,
      title: "Build",
      reportsResults: true,
    });
    session.emit({
      type: "request.changed",
      request: {
        id: "a1",
        sessionId: FOLLOWED.sessionId,
        turnId: "t1",
        attemptId: null,
        itemId: null,
        kind: "approval",
        status: "pending",
        answerable: true,
        blocking: true,
        title: "Bash",
        description: null,
        origin: { kind: "tool", id: "Bash" },
        questions: null,
        approval: { action: "Run rm -rf build" },
        elicitation: null,
        approvers: [],
        expiresAt: null,
        response: null,
        resolvedBy: null,
        reason: null,
        createdAt: "2026-10-10T10:00:00.000Z",
        resolvedAt: null,
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.delivered).toEqual([
      {
        content:
          "Build waits for the person's approval: Run rm -rf build. Approvals are theirs to give, in that chat.",
        notice: "Build: waiting for approval",
      },
    ]);
  });

  it("waits between messages, and stops when unfollowed", async () => {
    const session = harness();
    await session.notes.follow({
      follower: FOLLOWER,
      followed: FOLLOWED,
      title: "Build",
      reportsResults: false,
    });
    session.emit(
      { type: "item.added", item: reply("m1", "t1", "First.") },
      { type: "item.added", item: toolCall("c1", "t1") },
    );
    await vi.advanceTimersByTimeAsync(3_000);
    session.emit(
      { type: "item.added", item: reply("m2", "t1", "Second.") },
      { type: "item.added", item: toolCall("c2", "t1") },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.delivered).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session.delivered.at(-1)?.notice).toBe("Build: an update");
    session.notes.unfollow(FOLLOWED.sessionId);
    expect(session.stopped()).toBe(1);
    expect(session.notes.followerOf(FOLLOWED.sessionId)).toBeUndefined();
  });
});
