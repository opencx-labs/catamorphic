import { describe, expect, it } from "vitest";
import type { RoutineCommand, RoutineSnapshot } from "./contract.js";
import { handleRoutineMessage } from "./slack.js";

type Routine = RoutineSnapshot["routines"][number];
const check = {
  id: "health",
  label: "Service health",
  description: "HTTP errors",
};
const threadId = "D123:10.01";
const target = { id: "192ac0bf-aed0-44dc-8fc0-449222886622", revision: 2 };
const routine: Routine = {
  ...target,
  check: check.id,
  name: "Payment latency",
  instructions: "Only alert on a change.",
  status: "active",
  everyMinutes: 15,
  threadId,
  expiresAt: "2026-12-17T11:00:00.000Z",
  nextRunAt: "2026-12-17T10:15:00.000Z",
  memory: "Ignore synthetic traffic.",
  skill: "Report p95.",
  proposedSkill: "Report p99.",
  canReview: true,
  runs: [],
};

// Capture the request at the service boundary. No schedule executes here.
function messages(...routines: Routine[]) {
  const snapshot = { checks: [check], routines };
  const requests: { input: RoutineCommand; requestId: string }[] = [];
  return {
    requests,
    send: (text: string) =>
      handleRoutineMessage({
        text,
        eventId: "Ev123",
        threadId,
        now: new Date("2026-12-17T10:00:00Z"),
        controls: {
          snapshot: async () => snapshot,
          command: async (input, requestId) => {
            requests.push({ input, requestId });
            return snapshot;
          },
        },
      }),
  };
}

describe("Slack routine requests", () => {
  it("binds a temporary check to the authenticated thread and uses the event ID for retries", async () => {
    const { send, requests } = messages();
    const request =
      "Watch service health every 5 minutes for 2 hours: Check 5xx.";
    await send(request);
    await send(request);
    const command = {
      requestId: "Ev123",
      input: {
        action: "create",
        name: check.label,
        check: check.id,
        everyMinutes: 5,
        instructions: "Check 5xx.",
        threadId,
        expiresAt: "2026-12-17T12:00:00.000Z",
      },
    };
    expect(requests).toEqual([command, command]);
  });

  it("ignores quoted, forwarded, multiline and unrelated text and rejects unsafe schedules", async () => {
    const { send, requests } = messages({ ...routine, name: "the tests" });
    for (const text of [
      "“stop this routine”",
      "> stop",
      "&gt; stop",
      "`stop`",
      "stop\n",
      "stop\r\npause",
      "Forwarded: stop",
      "run the tests",
      "stop this response",
    ]) {
      expect(await send(text)).toBeUndefined();
    }
    for (const text of [
      "watch health every 1m",
      "watch health every 15m for ever",
      "monitor unknown every 15m",
      "watch health every 5m and deploy",
      `watch health every 15m: ${"x".repeat(2001)}`,
    ]) {
      expect(await send(text)).toBeDefined();
    }
    await send("run routine the tests now");
    await send("monitor health every 15m");
    expect(requests.map((r) => r.input)).toEqual([
      { ...target, action: "run" },
      expect.objectContaining({ action: "create", expiresAt: null }),
    ]);
  });

  it("only resolves implicit commands in a single matching thread", async () => {
    const other = { ...routine, id: "9df2efbc-be00-41e8-a2bd-b33b0297eeea" };
    const { send, requests } = messages(routine, other);
    expect(await send("stop this routine")).toContain("ID");
    expect(await send("pause routine Payment latency")).toContain("ID");
    await send("pause 192ac0bf");
    expect(requests.map((r) => r.input)).toEqual([
      { ...target, action: "pause" },
    ]);
    const separate = messages({ ...other, threadId: "another" });
    expect(await separate.send("note: Local evidence.")).toBeUndefined();
    expect(await separate.send("propose skill: Review this.")).toBeUndefined();
    expect(await separate.send("stop this routine")).toContain("ID");
    expect(separate.requests).toHaveLength(0);
  });

  it("keeps the expiry on edits and prevents paused checks running manually", async () => {
    const { send, requests } = messages(routine);
    await send("edit 192ac0bf every 30m");
    await send("run now");
    await send("stop this routine");
    expect(requests.map((r) => r.input)).toEqual([
      {
        ...target,
        action: "edit",
        everyMinutes: 30,
        name: routine.name,
        instructions: routine.instructions,
        expiresAt: routine.expiresAt,
      },
      { ...target, action: "run" },
      { ...target, action: "stop" },
    ]);
    const paused = messages({ ...routine, status: "paused" });
    await paused.send("run 192ac0bf now");
    await paused.send("resume");
    expect(paused.requests.map((r) => r.input)).toEqual([
      { ...target, action: "resume" },
    ]);
  });

  it("appends notes separately from skill drafts and requires approval of the reviewed revision", async () => {
    const { send, requests } = messages(routine);
    await send("note: New deploy.");
    await send("propose skill: Include p90.");
    expect(await send("review skill")).toContain("approve skill 192ac0bf v2");
    await send("approve skill 192ac0bf v1");
    await send("approve skill 192ac0bf v2");
    expect(requests.map((r) => r.input)).toEqual([
      {
        ...target,
        action: "memory",
        text: "Ignore synthetic traffic.\nNew deploy.",
      },
      { ...target, action: "propose", text: "Include p90." },
      { ...target, action: "approve" },
    ]);
    const member = messages({ ...routine, canReview: false });
    await member.send("approve skill 192ac0bf v2");
    expect(member.requests).toHaveLength(0);
  });

  it("shows saved results without mentioning Slack users or running the check again", async () => {
    const { send, requests } = messages({
      ...routine,
      runs: [
        {
          id: "check1",
          status: "failed",
          createdAt: "2026-12-17T09:55:00Z",
          startedAt: null,
          completedAt: null,
          summary: "Missing data <!here>",
        },
      ],
    });
    expect(await send("list routines")).toContain("Payment latency");
    expect(await send("status 192ac0bf")).toContain(routine.memory);
    expect(await send("history")).toContain(
      "failed · Missing data &lt;!here&gt;",
    );
    expect(requests).toHaveLength(0);
  });
});
