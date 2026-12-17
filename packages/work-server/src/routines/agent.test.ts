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
  return {
    requests,
    send: (
      message: string,
      call: unknown,
      pending: { prompt: string; reply: string }[] = [],
    ) =>
      handleRoutineTurn({
        message,
        pending,
        eventId: "Ev123",
        threadId,
        dm: "DUSER",
        infer: async () => ({ call }),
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
  await send(
    "Send matches to <#CONCALL>",
    { ...watch, destination: "CONCALL" },
    pending,
  );
  expect(requests).toEqual([
    {
      eventId: "Ev123",
      input: expect.objectContaining({
        action: "create",
        threadId,
        route: {
          source: "GPAY",
          topic: "failed payments",
          destination: "CONCALL",
        },
      }),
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
