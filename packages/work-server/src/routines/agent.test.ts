import { expect, it } from "vitest";
import { handleRoutineTurn, matchSlackTopic } from "./agent.js";
import type { RoutineCommand, RoutineSnapshot } from "./contract.js";

const threadId = "1750000000.000001";
const watch = {
  action: "create",
  check: "messages",
  name: "Payment alerts",
  source: "GPAY",
  topic: "failed payments",
};

function turn() {
  const snapshot: RoutineSnapshot = {
    checks: [
      {
        id: "messages",
        label: "Channel",
        description: "Find mentions",
        routed: true,
      },
    ],
    routines: [
      {
        id: "192ac0bf-aed0-44dc-8fc0-449222886622",
        revision: 3,
        name: "Checkout errors",
        check: "messages",
        route: {
          source: "GPAY",
          destination: "DUSER",
          topic: "Checkout errors",
        },
        status: "active",
        threadId,
        instructions: "",
        everyMinutes: 15,
        expiresAt: null,
        nextRunAt: null,
        memory: "",
        skill: "",
        proposedSkill: "Check retries",
        canReview: true,
        runs: [],
      },
    ],
  };
  const requests: { input: RoutineCommand; eventId: string }[] = [];
  const prompts: string[] = [];
  return {
    snapshot,
    requests,
    prompts,
    send: (
      message: string,
      call: unknown,
      pending: { prompt: string; reply: string }[] = [],
      context: { prompt: string; reply: string }[] = [],
    ) =>
      handleRoutineTurn({
        message,
        pending,
        context,
        eventId: "Ev123",
        threadId,
        dm: "DUSER",
        infer: async ({ prompt }) => {
          prompts.push(prompt);
          return { call };
        },
        controls: {
          snapshot: async () => snapshot,
          command: async (input, eventId) => {
            requests.push({ input, eventId });
            return snapshot;
          },
        },
      }),
  };
}

it("requires the sender to mention the destination, even if the model suggested one", async () => {
  const { send, requests } = turn();
  const prompt = "Watch <#GPAY|payments> for failed payments";
  const question = await send(prompt, watch);
  expect(question).toMatchObject({
    pending: true,
    reply: expect.stringContaining("Where"),
  });
  const pending = [{ prompt, reply: "Should I use <#COTHER>?" }];
  expect(
    await send(
      "Use the on-call channel",
      { ...watch, destination: "COTHER" },
      pending,
    ),
  ).toMatchObject({ pending: true });
  expect(requests).toEqual([]);
  const result = await send(
    "Send matches to <#CONCALL|on-call>",
    { ...watch, destination: "CONCALL", everyMinutes: 10 },
    pending,
  );
  expect(result?.pending).toBe(false);
  expect(result?.reply).toContain("#payments (GPAY) → #on-call (CONCALL)");
  expect(result?.reply).toContain(watch.topic);
  expect(result?.proposal).toEqual({
    action: "create",
    check: watch.check,
    name: watch.name,
    instructions: "",
    everyMinutes: 10,
    expiresAt: null,
    threadId,
    route: { source: watch.source, destination: "CONCALL", topic: watch.topic },
  });
  expect(requests).toEqual([]);
});

it("shows a reversed route for review and cannot activate a watch on a text reply", async () => {
  const { send, requests } = turn();
  const prompt = "Watch <#GPAY> for failed payments and report to <#CONCALL>";
  const reversed = { ...watch, source: "CONCALL", destination: "GPAY" };
  const draft = await send(prompt, reversed);
  expect(draft?.proposal).toMatchObject({
    route: { source: "CONCALL", destination: "GPAY", topic: watch.topic },
  });
  expect(draft?.reply).toContain("#CONCALL → #GPAY");
  await send("yes", reversed, [{ prompt, reply: draft?.reply ?? "" }]);
  await expect(send("yes", { action: "confirm" })).rejects.toMatchObject({
    name: "ZodError",
  });
  expect(requests).toEqual([]);
});

it("proposes delivery to the sender's verified DM and keeps a topic from injecting another mention", async () => {
  const { send, requests } = turn();
  const topic = "payment declined <@UOTHER>";
  const before = Date.now();
  const draft = await send("Watch <#GPAY> for declines and DM me for 30m", {
    ...watch,
    topic,
    destination: "dm",
    durationMinutes: 30,
  });
  const proposal = draft?.proposal;
  if (proposal?.action !== "create" || !proposal.expiresAt)
    throw new Error("Missing timed proposal");
  expect(proposal.route).toEqual({
    source: watch.source,
    destination: "DUSER",
    topic,
  });
  expect(Date.parse(proposal.expiresAt)).toBeGreaterThanOrEqual(
    before + 30 * 60_000,
  );
  expect(Date.parse(proposal.expiresAt)).toBeLessThanOrEqual(
    Date.now() + 30 * 60_000,
  );
  expect(draft?.reply).toContain("#GPAY → this DM");
  expect(draft?.reply).toContain("&lt;@UOTHER&gt;");
  expect(requests).toEqual([]);
});

it("uses bounded DM history for context without letting it supply a missing channel", async () => {
  const { requests, send, prompts } = turn();
  const old = Array.from({ length: 12 }, (_, i) => ({
    prompt: i ? "Old topic" : "Old topic omitted",
    reply: "Old reply",
  }));
  const context = [
    ...old,
    { prompt: "Prior <#COTHER>", reply: "Done", metadata: "external data" },
  ];
  const result = await send(
    "Watch <#GPAY> for failed payments",
    { ...watch, destination: "COTHER" },
    [],
    context,
  );
  expect(prompts[0]).toContain("Prior <#COTHER>");
  expect(prompts[0]).not.toContain("Old topic omitted");
  expect(prompts[0]).not.toContain("external data");
  expect(result?.pending).toBe(true);
  expect(result?.proposal).toBeUndefined();
  expect(requests).toEqual([]);
});

it("starts a non-routed health check immediately in the authenticated thread", async () => {
  const { requests, send, snapshot } = turn();
  snapshot.checks.push({
    id: "health",
    label: "Health",
    description: "Check HTTP errors",
  });
  const create = { action: "create", check: "health", name: "Errors" };
  const reply = await send("Watch the error rate", create);
  expect(reply?.proposal).toBeUndefined();
  expect(requests).toEqual([
    {
      eventId: "Ev123",
      input: {
        ...create,
        threadId,
        everyMinutes: 5,
        instructions: "",
        expiresAt: null,
      },
    },
  ]);
});

it("reads status from Work and leaves ordinary chat and approvals to their own handlers", async () => {
  const { send, requests } = turn();
  expect(
    (
      await send("Is this still running?", {
        action: "status",
        target: "192ac0bf",
      })
    )?.reply,
  ).toContain("Checkout errors (192ac0bf) · active · every 15m");
  expect(
    await send("What caused the error?", { action: "chat" }),
  ).toBeUndefined();
  expect(
    (await send("Review my proposed skill", { action: "review" }))?.reply,
  ).toContain("review");
  await expect(
    send("Looks good", { action: "approve", target: "192ac0bf" }),
  ).rejects.toMatchObject({ name: "ZodError" });
  await expect(
    send("Run this now", {
      action: "run",
      target: "192ac0bf",
      command: "other",
    }),
  ).rejects.toMatchObject({ name: "ZodError" });
  expect(requests).toEqual([]);
  await send("Run this now", { action: "run", target: "192ac0bf" });
  expect(requests.map(({ input }) => input)).toEqual([
    { action: "run", id: "192ac0bf-aed0-44dc-8fc0-449222886622", revision: 3 },
  ]);
});

it("returns only original Slack timestamps for valid distinct matches", async () => {
  const messages = [
    { ts: "1750000000.000001", text: "Are payments failing?" },
    { ts: "1750000000.000002", text: "Payment failed." },
  ];
  const select = (output: unknown) =>
    matchSlackTopic(async () => output, "Payment failures", messages);
  expect(await select({ matches: [1, 1] })).toEqual(["1750000000.000002"]);
  await expect(select({ matches: [1, 2] })).rejects.toThrow(
    "Invalid Slack match",
  );
  await expect(
    select({ matches: ["1750000000.000003"] }),
  ).rejects.toMatchObject({ name: "ZodError" });
});

it("describes routes and match counts without disclosing delivery receipts", async () => {
  const { snapshot, send, requests } = turn();
  const watch = snapshot.routines[0];
  if (!watch?.route) throw new Error("Missing channel watch");
  watch.route.topic = "Errors <@UINJECT>\n<!channel>";
  const run = {
    id: "test-run",
    status: "completed",
    createdAt: "2026-12-17T10:00:00Z",
    startedAt: null,
    completedAt: "2026-12-17T10:00:01Z",
    summary: JSON.stringify({ matches: ["1750000000.000123"] }),
  } as const;
  watch.runs = [
    run,
    { ...run, id: "quiet", summary: JSON.stringify({ matches: [] }) },
    { ...run, id: "malformed", summary: "untrusted payload" },
  ];
  const target = watch.id.slice(0, 8);
  const status = await send("Status of <#GPAY|payments>", {
    action: "status",
    target,
  });
  expect(status?.reply).toContain("#payments (GPAY) → this DM");
  expect(status?.reply).toContain("Errors &lt;@UINJECT&gt; &lt;!channel&gt;");
  const list = await send("List my watches", { action: "list" });
  expect(list?.reply).toContain("#GPAY → this DM");
  for (const action of ["history", "run"]) {
    const response = await send(action, { action, target });
    expect(response?.reply).toContain("#GPAY → this DM");
    expect(response?.reply).toContain("1 match");
    expect(response?.reply).toContain("0 matches");
    expect(response?.reply).toContain("No verified result.");
    expect(response?.reply).not.toContain("1750000000.000123");
    expect(response?.reply).not.toContain("untrusted payload");
  }
  expect(requests.map((r) => r.input.action)).toEqual(["run"]);
});

it("does not send a member without review permission to a private review panel", async () => {
  const { snapshot, send } = turn();
  const request = () => send("Review the skill", { action: "review" });
  expect((await request())?.reply).toContain("panel");
  const current = snapshot.routines;
  snapshot.routines = current.map((routine) => ({
    ...routine,
    proposedSkill: null,
  }));
  expect((await request())?.reply).toContain("No skill changes");
  snapshot.routines = current;
  snapshot.routines = snapshot.routines.map((r) => ({
    ...r,
    canReview: false,
  }));
  expect((await request())?.reply).toContain("don't have permission");
});
