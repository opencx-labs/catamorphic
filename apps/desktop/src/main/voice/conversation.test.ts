import type { SessionSnapshot } from "@catamorphic/agent-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type VoiceChat,
  VoiceConversation,
  type VoiceMessage,
  voiceChatOf,
} from "./conversation.js";

const ref = { projectId: "p1", sessionId: "s1" };

function message(
  id: string,
  text: string,
  options: { writing?: boolean; role?: VoiceMessage["role"] } = {},
): VoiceMessage {
  return {
    id,
    text,
    role: options.role ?? "assistant",
    writing: options.writing ?? false,
  };
}

function detail(
  messages: VoiceMessage[],
  extra: Partial<VoiceChat> = {},
): VoiceChat {
  return { messages, busy: false, questions: [], ...extra };
}

function harness(initial: VoiceChat, heardThrough?: string) {
  let current = initial;
  const spoken: string[] = [];
  const sent: string[] = [];
  const dispatched: string[] = [];
  const calls: string[] = [];
  const busy: boolean[] = [];
  const heard: string[] = [];
  const conversation = new VoiceConversation(ref, {
    sessions: {
      get: async () => current,
      send: async (_ref, { text, dispatch }) => {
        sent.push(text);
        dispatched.push(dispatch);
        return { itemId: "item", turnId: "turn", mode: "steer" };
      },
      interrupt: async () => {
        calls.push("interrupt");
      },
    },
    speech: {
      speak: (_id, text) => spoken.push(text),
      cue: () => calls.push("cue"),
      stopSpeaking: () => calls.push("stop-speaking"),
    },
    onBusy: (value) => busy.push(value),
    onError: (error) => calls.push(`error:${error}`),
    heardThrough: heardThrough ?? null,
    onHeard: (id) => heard.push(id),
  });
  return {
    conversation,
    spoken,
    sent,
    dispatched,
    calls,
    busy,
    heard,
    set: (next: VoiceChat) => {
      current = next;
    },
    poll: async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("VoiceConversation", () => {
  it.each([false, true])(
    "keeps an old idle read from settling a new delivery (arrives after commit=%s)",
    async (afterCommit) => {
      vi.useFakeTimers();
      let stale!: (chat: VoiceChat) => void;
      let delivered!: (value: {
        itemId: string;
        turnId: string;
        mode: string;
      }) => void;
      const busy: boolean[] = [];
      const get = vi.fn(async () => detail([], { busy: true }));
      get.mockResolvedValueOnce(detail([])).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            stale = resolve;
          }),
      );
      const conversation = new VoiceConversation(ref, {
        sessions: {
          get,
          send: () =>
            new Promise((resolve) => {
              delivered = resolve;
            }),
          interrupt: async () => {},
        },
        speech: { speak: () => {}, cue: () => {}, stopSpeaking: () => {} },
        onBusy: (value) => busy.push(value),
        onError: () => {},
      });
      await conversation.start();
      await vi.advanceTimersByTimeAsync(1000);
      const sending = conversation.heard("Keep every word.");
      if (afterCommit) {
        delivered({ itemId: "item", turnId: "turn", mode: "steer" });
        await sending;
      }
      stale(detail([]));
      await vi.advanceTimersByTimeAsync(0);
      expect(busy).toEqual([true]);
      if (!afterCommit) {
        delivered({ itemId: "item", turnId: "turn", mode: "steer" });
        await sending;
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(busy).toEqual([true]);
      get.mockResolvedValue(detail([message("reply", "All done.")]));
      await vi.advanceTimersByTimeAsync(1000);
      expect(busy).toEqual([true, false]);
      conversation.stop();
    },
  );

  it("waits for delivery and a fresh chat read when the agent finishes during a send", async () => {
    vi.useFakeTimers();
    let delivered!: (value: {
      itemId: string;
      turnId: string;
      mode: string;
    }) => void;
    const get = vi.fn(async () => detail([]));
    const finished = vi.fn();
    const conversation = new VoiceConversation(ref, {
      sessions: {
        get,
        send: () =>
          new Promise((resolve) => {
            delivered = resolve;
          }),
        interrupt: async () => {},
      },
      speech: { speak: () => {}, cue: () => {}, stopSpeaking: () => {} },
      onBusy: () => {},
      onError: () => {},
    });
    await conversation.start();
    const sending = conversation.heard("Keep the final sentence.");
    conversation.finish(finished);
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).not.toHaveBeenCalled();
    get.mockResolvedValue(detail([], { busy: true }));
    delivered({ itemId: "item", turnId: "turn", mode: "steer" });
    await sending;
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).not.toHaveBeenCalled();
    get.mockResolvedValue(detail([]));
    await vi.advanceTimersByTimeAsync(1000);
    expect(finished).toHaveBeenCalledOnce();
  });

  it("speaks replies that land after listening began, never the history", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([message("old", "An earlier answer.")]));
    await voice.conversation.start();
    expect(voice.spoken).toEqual([]);
    voice.set(
      detail([
        message("old", "An earlier answer."),
        message("new", "**Done.** The tests pass."),
      ]),
    );
    await voice.poll();
    expect(voice.spoken).toEqual(["Done. The tests pass."]);
    await voice.poll();
    expect(voice.spoken).toHaveLength(1);
    voice.conversation.stop();
  });

  it("catches up first on replies that came while voice was off", async () => {
    vi.useFakeTimers();
    const voice = harness(
      detail([
        message("a", "Heard before."),
        message("u", "The docs session finished.", { role: "user" }),
        message("b", "The docs are tidy now."),
        message("c", "It also asks whether to keep the old pages."),
      ]),
      "a",
    );
    await voice.conversation.start();
    expect(voice.spoken).toEqual([
      "The docs are tidy now.",
      "It also asks whether to keep the old pages.",
    ]);
    expect(voice.heard).toEqual(["c"]);
    voice.conversation.stop();
  });

  it("keeps what was heard moving forward, never back to the person's words", async () => {
    vi.useFakeTimers();
    const voice = harness(
      detail([message("u0", "Hi.", { role: "user" }), message("a0", "Hello.")]),
      "a0",
    );
    await voice.conversation.start();
    expect(voice.heard).toEqual(["a0"]);
    voice.set(
      detail([
        message("u0", "Hi.", { role: "user" }),
        message("a0", "Hello."),
        message("u1", "Another one.", { role: "user" }),
        message("a1", "A user walks into a bar.", { writing: true }),
      ]),
    );
    await voice.poll();
    // The reply is still being written: heard up to the person's words.
    expect(voice.heard).toEqual(["a0", "u1"]);
    const settled = detail([
      message("u0", "Hi.", { role: "user" }),
      message("a0", "Hello."),
      message("u1", "Another one.", { role: "user" }),
      message("a1", "A user walks into a bar."),
    ]);
    voice.set(settled);
    await voice.poll();
    await voice.poll();
    expect(voice.heard).toEqual(["a0", "u1", "a1"]);
    voice.conversation.stop();
  });

  it("speaks a reply once it is finished, whole", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([]));
    await voice.conversation.start();
    voice.set(
      detail(
        [
          message("live", "Let me check what's running. Two", {
            writing: true,
          }),
        ],
        { busy: true },
      ),
    );
    await voice.poll();
    // Nothing is said while the reply is still being written.
    expect(voice.spoken).toEqual([]);
    expect(voice.busy).toEqual([true]);
    voice.set(
      detail([message("live", "Let me check what's running. Two are.")]),
    );
    await voice.poll();
    expect(voice.spoken).toEqual(["Let me check what's running. Two are."]);
    expect(voice.busy).toEqual([true, false]);
    await voice.poll();
    expect(voice.spoken).toHaveLength(1);
    voice.conversation.stop();
  });

  it("sends what the person said with a heard-you cue", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([]));
    await voice.conversation.start();
    await voice.conversation.heard("start a session to fix the build");
    expect(voice.sent).toEqual(["start a session to fix the build"]);
    expect(voice.calls).toEqual(["cue"]);
    voice.conversation.stop();
  });

  it("reaches an agent at work at its next step, not after its turn", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([], { busy: true }));
    await voice.conversation.start();
    expect(await voice.conversation.heard("what PR do you mean")).toEqual({
      itemId: "item",
      turnId: "turn",
      mode: "steer",
    });
    expect(voice.sent).toEqual(["what PR do you mean"]);
    expect(voice.dispatched).toEqual(["steer"]);
    voice.conversation.stop();
  });

  it("treats stop as a command: silence, and the turn interrupted", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([], { busy: true }));
    await voice.conversation.start();
    await voice.conversation.heard("Stop.");
    expect(voice.sent).toEqual([]);
    expect(voice.calls).toEqual(["stop-speaking", "interrupt"]);
    voice.conversation.stop();
  });

  it("reads out a question the chat asks, with its options", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([]));
    await voice.conversation.start();
    voice.set(
      detail([], {
        questions: [
          { id: "q1", prompt: "Which branch?", options: ["main", "release"] },
        ],
      }),
    );
    await voice.poll();
    expect(voice.spoken).toEqual(["Which branch? main, or release?"]);
    voice.conversation.stop();
  });

  it("once its agent stops listening, hears nothing and finishes after the turn is said", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([], { busy: true }));
    await voice.conversation.start();
    const finished: string[][] = [];
    voice.conversation.finish(() => finished.push([...voice.spoken]));
    await voice.conversation.heard("one more thing");
    expect(voice.sent).toEqual([]);
    expect(voice.calls).toEqual([]);
    voice.set(
      detail([message("a", "Okay, I'll stop listening.")], { busy: true }),
    );
    await voice.poll();
    expect(voice.spoken).toEqual(["Okay, I'll stop listening."]);
    voice.conversation.said("a");
    expect(finished).toEqual([]);
    // The turn ends with one more reply: it goes to speech first.
    voice.set(
      detail([
        message("a", "Okay, I'll stop listening."),
        message("b", "Talk soon."),
      ]),
    );
    await voice.poll();
    expect(voice.spoken).toEqual(["Okay, I'll stop listening.", "Talk soon."]);
    // Over, but not yet said.
    expect(finished).toEqual([]);
    voice.conversation.said("b");
    expect(finished).toEqual([["Okay, I'll stop listening.", "Talk soon."]]);
    // Finished, it reads the chat no more and finishes once.
    voice.set(detail([message("c", "Later news.")]));
    await voice.poll();
    voice.conversation.said("c");
    expect(voice.spoken).toHaveLength(2);
    expect(finished).toHaveLength(1);
  });

  it.each(["speech", "turn"] as const)(
    "finishes immediately after both speech and turn end, with %s ending first",
    async (first) => {
      vi.useFakeTimers();
      const reply = message("a", "Done.");
      const voice = harness(detail([], { busy: true }));
      await voice.conversation.start();
      const finished = vi.fn();
      voice.conversation.finish(finished);
      voice.set(detail([reply], { busy: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(voice.spoken).toEqual(["Done."]);
      if (first === "speech") voice.conversation.said("a");
      else {
        voice.set(detail([reply]));
        await vi.advanceTimersByTimeAsync(250);
      }
      // Either prerequisite can legitimately outlast an end-to-end latency
      // budget. Neither one alone may finish voice early.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(finished).not.toHaveBeenCalled();
      if (first === "speech") {
        voice.set(detail([reply]));
        await vi.advanceTimersByTimeAsync(250);
      } else voice.conversation.said("a");
      // No extra timer or poll after the second prerequisite is observed.
      expect(finished).toHaveBeenCalledOnce();
      voice.conversation.stop();
    },
  );

  it("finishes at once when the turn ends with nothing left to say", async () => {
    vi.useFakeTimers();
    const voice = harness(detail([message("a", "Done.")], { busy: true }));
    await voice.conversation.start();
    let finished = 0;
    voice.conversation.finish(() => {
      finished += 1;
    });
    voice.set(detail([message("a", "Done.")]));
    await voice.poll();
    expect(finished).toBe(1);
  });

  it("does not finish on its first read when that began before the agent stopped listening", async () => {
    vi.useFakeTimers();
    let current = detail([]);
    const reads: Array<() => void> = [];
    let finished = 0;
    const conversation = new VoiceConversation(ref, {
      sessions: {
        get: () => {
          const seen = current;
          return new Promise((resolve) => reads.push(() => resolve(seen)));
        },
        send: async () => ({ itemId: null, turnId: null, mode: null }),
        interrupt: async () => {},
      },
      speech: { speak: () => {}, cue: () => {}, stopSpeaking: () => {} },
      onBusy: () => {},
      onError: () => {},
    });
    // The first read sees an idle chat, then a turn starts and its agent
    // stops listening before that read lands.
    const start = conversation.start();
    const stale = reads.shift();
    current = detail([], { busy: true });
    conversation.finish(() => {
      finished += 1;
    });
    stale?.();
    await start;
    expect(finished).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    for (const read of reads.splice(0)) read();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(0);
    current = detail([]);
    await vi.advanceTimersByTimeAsync(1_000);
    for (const read of reads.splice(0)) read();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(1);
  });

  it("finishes only on a read of the chat begun after its agent stopped listening", async () => {
    vi.useFakeTimers();
    let current = detail([]);
    const reads: Array<() => void> = [];
    let finished = 0;
    const conversation = new VoiceConversation(ref, {
      sessions: {
        // Each read holds the chat as it was when the read began.
        get: () => {
          const seen = current;
          return new Promise((resolve) => reads.push(() => resolve(seen)));
        },
        send: async () => ({ itemId: null, turnId: null, mode: null }),
        interrupt: async () => {},
      },
      speech: { speak: () => {}, cue: () => {}, stopSpeaking: () => {} },
      onBusy: () => {},
      onError: () => {},
    });
    const start = conversation.start();
    reads.shift()?.();
    await start;
    // A read begins while the chat is idle, and lands after a turn began
    // and its agent stopped listening.
    await vi.advanceTimersByTimeAsync(1_000);
    const stale = reads.shift();
    current = detail([], { busy: true });
    conversation.finish(() => {
      finished += 1;
    });
    stale?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(0);
    current = detail([]);
    await vi.advanceTimersByTimeAsync(1_000);
    for (const read of reads.splice(0)) read();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(1);
  });
});

describe("voiceChatOf", () => {
  const common = {
    sessionId: "s1",
    turnId: "t1",
    attemptId: null,
    parentItemId: null,
    nativeRef: null,
    createdAt: "",
    updatedAt: "",
    startedAt: null,
    endedAt: null,
  };
  const snapshot: SessionSnapshot = {
    sequence: 9,
    session: {} as SessionSnapshot["session"],
    turns: [
      {
        id: "t1",
        sessionId: "s1",
        ordinal: 1,
        status: "running",
        inputItemId: "u",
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
        createdAt: "",
        startedAt: null,
        completedAt: null,
        updatedAt: "",
      },
    ],
    attempts: [],
    items: [
      {
        ...common,
        id: "a",
        kind: "assistant_message",
        position: 3,
        status: "in_progress",
        text: "Let me",
        agentId: null,
      },
      {
        ...common,
        id: "u",
        kind: "user_message",
        position: 1,
        status: "completed",
        text: "Hi",
        author: { kind: "user", externalUserId: "me" },
        attachments: [],
        dispatch: "queue",
        attention: null,
        idempotencyKey: null,
        deliveredBy: null,
        causation: [],
      },
    ],
    requests: [],
    providerThreads: [],
    olderBefore: null,
  };

  it("reads the messages in order, what is still being written, and a running turn", () => {
    expect(voiceChatOf(snapshot)).toEqual({
      messages: [
        { id: "u", role: "user", text: "Hi", writing: false },
        { id: "a", role: "assistant", text: "Let me", writing: true },
      ],
      busy: true,
      questions: [],
    });
  });
});
