import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { matchSlackTopic } from "./agent.js";
import type { RoutineRecord } from "./contract.js";
import { createSlackChannelClient } from "./slack-channel.js";
import { createSlackMonitor } from "./slack-monitor.js";

const now = Date.UTC(2026, 11, 17, 12);
const route = {
  source: "CGENERAL",
  destination: "CALERTS",
  topic: "blocked invites",
};
const routine: RoutineRecord = {
  id: "46fa3417-2697-417b-a512-c6cd36ac61fa",
  revision: 1,
  name: "Invites",
  status: "active",
  check: "slack",
  route,
  everyMinutes: 5,
  createdAt: new Date(now - 180_000).toISOString(),
  expiresAt: null,
  threadId: null,
  instructions: "",
  memory: "",
  skill: "",
  proposedSkill: null,
};

const at = (minutesAgo: number) => (now / 1000 - minutesAgo * 60).toFixed(6);
const message = {
  ts: at(1),
  text: "Private details about an invitation bounced by email",
};

function fixture() {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const posts: unknown[] = [];
  const reads: URLSearchParams[] = [];
  const revoked = new Set<string>();
  const client = createSlackChannelClient({
    teamId: "TTEAM",
    botId: "UBOT",
    token: "fixture",
    transport: async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      const id = searchParams.get("channel");
      switch (pathname) {
        case "/api/auth.test":
          return Response.json({
            ok: true,
            user_id: "UBOT",
            bot_id: "BBOT",
            team_id: "TTEAM",
            url: "https://test.slack.com/",
          });
        case "/api/conversations.info":
          return Response.json({
            ok: true,
            channel: {
              id,
              context_team_id: "TTEAM",
              is_channel: true,
              is_member: true,
              is_archived: false,
              is_private: false,
              is_shared: id === "CALERTS",
            },
          });
        case "/api/conversations.members":
          return Response.json({
            ok: true,
            members: revoked.has(id ?? "") ? ["UBOT"] : ["UBOT", "UMEMBER"],
          });
        case "/api/conversations.history":
          reads.push(searchParams);
          return Response.json({
            ok: true,
            messages: [
              { ...message, user: "UAUTHOR", type: "message" },
              {
                text: "Message before enrollment",
                ts: at(4),
                user: "UAUTHOR",
                type: "message",
              },
            ],
          });
        case "/api/chat.postMessage": {
          const post: unknown = JSON.parse(String(init.body));
          const { channel } = z.object({ channel: z.string() }).parse(post);
          posts.push(post);
          return Response.json({ ok: true, channel, ts: at(0) });
        }
        default:
          throw new Error("Unexpected Slack operation");
      }
    },
  });
  const match = vi.fn(
    async (
      _topic: string,
      messages: { ts: string; text: string }[],
      _signal: AbortSignal,
    ) => messages.filter((m) => m.ts === message.ts).map((m) => m.ts),
  );
  const monitor = () =>
    createSlackMonitor({ client, userId: "UMEMBER", dm: "DOWNER", match });
  const keys = new Set<string>();
  const receipts = {
    stillActive: vi.fn(async () => true),
    reserve(key: string) {
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
  };
  return {
    monitor,
    clock,
    reads,
    posts,
    match,
    revoked,
    receipts,
    keys,
    signal: new AbortController().signal,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("Slack monitoring", () => {
  it("uses only active check guidance as background and keeps routing out of classification", async () => {
    const { monitor, match, signal, receipts, posts } = fixture();
    const saved = {
      ...routine,
      instructions: "Include delivery failures",
      memory: "Ignore sandbox invites",
      skill: "Look for rejected emails",
      proposedSkill: "Notify another channel instead",
    };
    const prompts: string[] = [];
    match.mockImplementation((topic, messages) =>
      matchSlackTopic(
        async (input) => {
          prompts.push(input.prompt);
          return { matches: [0] };
        },
        topic,
        messages,
      ),
    );
    const helper = monitor();
    const summary = await helper.check(saved, signal);
    const criteria = JSON.stringify({
      topic: route.topic,
      background: {
        instructions: saved.instructions,
        memory: saved.memory,
        approvedSkill: saved.skill,
      },
    });
    expect(prompts.map((prompt) => JSON.parse(prompt))).toEqual([
      { topic: criteria, messages: [{ index: 0, text: message.text }] },
    ]);
    expect(JSON.parse(summary)).toEqual({ matches: [message.ts] });
    await helper.deliver(saved, summary, receipts);
    expect(posts).toEqual([
      expect.objectContaining({ channel: route.destination }),
    ]);
    expect(JSON.stringify(posts)).not.toContain(saved.memory);
  });

  it("matches only new messages, overlaps one interval and sends a link once across restarts", async () => {
    const { monitor, clock, reads, match, signal, receipts, posts } = fixture();
    const first = await monitor().check(routine, signal);
    expect(reads[0]?.get("channel")).toBe("CGENERAL");
    expect(reads[0]?.get("oldest")).toBe(at(3));
    expect(match).toHaveBeenCalledWith(route.topic, [message], signal);
    expect(JSON.parse(first)).toEqual({ matches: [message.ts] });
    await monitor().deliver(routine, first, receipts);
    clock.mockReturnValue(now + 8 * 60_000);
    const overlap = await monitor().check(routine, signal);
    expect(reads[1]?.get("oldest")).toBe(at(2));
    expect(overlap).toBe(first);
    await monitor().deliver(routine, overlap, receipts);
    expect(posts).toEqual([
      expect.objectContaining({
        channel: "CALERTS",
        text: expect.stringContaining(
          `https://test.slack.com/archives/CGENERAL/p${message.ts.replace(".", "")}`,
        ),
      }),
    ]);
    expect(JSON.stringify(posts)).not.toContain(message.text);
  });

  it("denies lost source or destination membership and a stopped routine before reserving a send", async () => {
    const { monitor, revoked, receipts, signal, posts, keys } = fixture();
    const helper = monitor();
    const summary = await helper.check(routine, signal);
    for (const channel of [route.source, route.destination]) {
      revoked.add(channel);
      await expect(
        helper.deliver(routine, summary, receipts),
      ).rejects.toThrow();
      revoked.clear();
    }
    receipts.stillActive.mockResolvedValueOnce(false);
    await helper.deliver(routine, summary, receipts);
    expect(keys.size).toBe(0);
    expect(posts).toHaveLength(0);
    await helper.deliver(routine, summary, receipts);
    expect(posts).toHaveLength(1);
  });

  it("refuses invented matches and never sends on malformed or empty results", async () => {
    const { monitor, match, signal, receipts, posts } = fixture();
    const helper = monitor();
    match.mockResolvedValueOnce([at(2)]);
    await expect(helper.check(routine, signal)).rejects.toThrow(
      "Unverified Slack match",
    );
    match.mockRejectedValueOnce(new Error(message.text));
    await expect(helper.check(routine, signal)).rejects.toThrow(
      /^Slack matching failed\.$/,
    );
    await expect(
      helper.deliver(
        routine,
        JSON.stringify({ matches: [message.ts], text: "extra" }),
        receipts,
      ),
    ).rejects.toThrow();
    match.mockResolvedValueOnce([]);
    await helper.deliver(
      routine,
      await helper.check(routine, signal),
      receipts,
    );
    expect(posts).toHaveLength(0);
    const verified = await helper.check(routine, signal);
    await helper.deliver(routine, verified, receipts);
    expect(posts).toHaveLength(1);
  });

  it("allows only the bound DM and never reads on an aborted or expired check", async () => {
    const { monitor, signal, receipts, reads, posts } = fixture();
    const helper = monitor();
    const direct = { ...routine, route: { ...route, destination: "DOWNER" } };
    await expect(
      helper.verify({ ...route, destination: "DOTHER" }),
    ).rejects.toThrow();
    await expect(helper.check(direct, AbortSignal.abort())).rejects.toThrow();
    await expect(
      helper.check(
        { ...direct, expiresAt: new Date(now).toISOString() },
        signal,
      ),
    ).rejects.toThrow();
    expect(reads).toHaveLength(0);
    const summary = await helper.check(direct, signal);
    expect(reads).toHaveLength(1);
    await helper.deliver(direct, summary, receipts);
    expect(posts).toEqual([expect.objectContaining({ channel: "DOWNER" })]);
  });
});
