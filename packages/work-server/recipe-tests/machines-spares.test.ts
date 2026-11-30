import { describe, expect, it } from "vitest";
import {
  compose,
  onePerChatKey,
  prepareSpares,
} from "../../registry/src/machines-policies/machines-policies.js";
import type { MachineFacts } from "../src/machines/contract.js";
import { MemoryCloud, machinesHook, SimulatedWork } from "../src/testing.js";

/*
 * Warm spares (ADR 0360) from the `machines-policies` pack, on the
 * simulated Work: a project keeps prepared machines with no key, the next
 * new chat takes one without building an image or filling a cache, two
 * chats never share one, and a new spare takes its place.
 */
const PROJECT = "7e0f7c3e-9a55-4d0b-8a35-0c0f4b1f2a10";
const REVIEW = { prefix: "pr", project: PROJECT, environment: "review" };

function setup(
  options: {
    spares?: number;
    max?: number;
    prepare?: boolean;
    failPreparation?: (args: { machine: string }) => string | undefined;
  } = {},
) {
  const cloud = new MemoryCloud();
  const hook = {
    ...machinesHook({
      plan: compose(
        onePerChatKey({
          ...REVIEW,
          spares: options.spares ?? 1,
          ...(options.max !== undefined ? { max: options.max } : {}),
          // Its quiet rules leave a spare alone: it is idle by design.
          stopWhenQuietMinutes: 5,
          destroyStoppedAfterDays: 1,
        }),
      ),
      provisioner: cloud.provisioner({ stoppable: true }),
    }),
    ...(options.prepare === false
      ? {}
      : { onConnected: prepareSpares(REVIEW) }),
  };
  const sim = new SimulatedWork({
    hook,
    bootSeconds: 60,
    // The image build and the cache fills: what a cold machine's first
    // chat would pay.
    prepareSeconds: 600,
    ...(options.failPreparation
      ? { failPreparation: options.failPreparation }
      : {}),
  });
  const settle = async () => {
    const settled = await sim.settle({ limit: 80 });
    expect(settled.quiet, JSON.stringify(settled.passes.at(-1))).toBe(true);
  };
  const chat = (key: string) =>
    sim.addWork({ project: PROJECT, key, environment: "review" });
  const spares = () => sim.facts().filter((machine) => machine.spare);
  return { cloud, sim, settle, chat, spares };
}

const prepared = (machine: MachineFacts | undefined) =>
  machine?.preparations.map((entry) => [entry.environment, entry.status]);

describe("warm spares (ADR 0360)", () => {
  it("plans a spare, prepares it when it connects, and says in its facts that it is prepared", async () => {
    const { sim, settle, spares } = setup();
    await sim.pass();
    expect(sim.machine("pr-spare-1")).toMatchObject({
      state: "starting",
      spare: true,
      for: [{ project: PROJECT }],
      preparations: [],
    });
    sim.advance({ seconds: 60 });
    await sim.pass();
    // Connected: host code heard it and asked for the preparation.
    expect(
      sim.calls.filter((call) => call.verb === "onConnected"),
    ).toMatchObject([{ name: "pr-spare-1" }]);
    expect(prepared(sim.machine("pr-spare-1"))).toEqual([
      ["review", "preparing"],
    ]);
    // A plan tells a cold spare from a warm one.
    expect(sim.machine("pr-spare-1")?.reason).toContain("being prepared");
    await settle();
    expect(prepared(sim.machine("pr-spare-1"))).toEqual([
      ["review", "prepared"],
    ]);
    expect(sim.machine("pr-spare-1")?.reason).toContain("prepared spare");
    expect(spares().map((machine) => machine.name)).toEqual(["pr-spare-1"]);
    // Heard once: the hook is not called again for the same connection.
    expect(
      sim.calls.filter((call) => call.verb === "onConnected"),
    ).toHaveLength(1);
  });

  it("places the first new chat on the spare with no image build and no fill, and hands it the machine", async () => {
    const { sim, settle, chat } = setup();
    await settle();
    const first = chat("pr-41");
    // Placed at once: it never waited for a machine.
    expect(sim.waiting()).toEqual([]);
    expect(sim.startOf(first.id)).toMatchObject({
      machine: "pr-spare-1",
      imageBuilt: false,
      cachesFilled: false,
    });
    // Handed off in the step that placed it, with no reset.
    expect(sim.machine("pr-spare-1")).toMatchObject({
      spare: false,
      for: [{ project: PROJECT, key: "pr-41" }],
    });
    expect(sim.resetsOf("pr-spare-1")).toBe(0);
    await settle();
    // The machine keeps its name and is that key's; a new spare stands by.
    expect(sim.machine("pr-spare-1")).toMatchObject({
      spare: false,
      reason: "For pr-41",
      for: [{ project: PROJECT, key: "pr-41" }],
    });
    expect(sim.resetsOf("pr-spare-1")).toBe(0);
    expect(sim.machine("pr-spare-2")).toMatchObject({
      spare: true,
      state: "serving",
    });
    expect(prepared(sim.machine("pr-spare-2"))).toEqual([
      ["review", "prepared"],
    ]);
  });

  it("never places a second chat started at the same moment on the same spare", async () => {
    const { sim, settle, chat } = setup();
    await settle();
    const first = chat("pr-41");
    const second = chat("pr-42");
    expect(sim.placedOn(first.id)).toBe("pr-spare-1");
    // The spare is the first key's already: the second waits for a machine.
    expect(sim.placedOn(second.id)).toBeUndefined();
    expect(sim.waiting().map((work) => work.key)).toEqual(["pr-42"]);
    await settle();
    const other = sim.placedOn(second.id);
    expect(other).toBeDefined();
    expect(other).not.toBe("pr-spare-1");
    expect(sim.machine("pr-spare-1")?.for).toEqual([
      { project: PROJECT, key: "pr-41" },
    ]);
    // It had no spare left, so it paid for a cold machine, as without spares.
    expect(sim.startOf(second.id)).toMatchObject({
      imageBuilt: true,
      cachesFilled: true,
    });
    // One spare again, prepared, and neither chat's machine.
    const spares = sim.facts().filter((machine) => machine.spare);
    expect(spares).toHaveLength(1);
    expect(prepared(spares[0])).toEqual([["review", "prepared"]]);
    expect([sim.placedOn(first.id), other]).not.toContain(spares[0]?.name);
  });

  it("gives two chats two spares, a prepared one first", async () => {
    const { sim, settle, chat } = setup({ spares: 2 });
    await settle();
    const first = chat("pr-1");
    const second = chat("pr-2");
    expect(sim.waiting()).toEqual([]);
    expect(new Set([sim.placedOn(first.id), sim.placedOn(second.id)])).toEqual(
      new Set(["pr-spare-1", "pr-spare-2"]),
    );
    for (const work of [first, second])
      expect(sim.startOf(work.id)).toMatchObject({
        imageBuilt: false,
        cachesFilled: false,
      });
    await settle();
    expect(
      sim
        .facts()
        .filter((machine) => machine.spare)
        .map((machine) => machine.name),
    ).toEqual(["pr-spare-3", "pr-spare-4"]);
  });

  it("prefers a prepared spare to one still being prepared", async () => {
    const { sim, chat } = setup({ spares: 1 });
    await sim.settle({ limit: 80 });
    chat("pr-1");
    // The replacement connects and starts preparing.
    await sim.pass();
    sim.advance({ seconds: 90 });
    await sim.pass();
    await sim.pass();
    expect(prepared(sim.machine("pr-spare-2"))).toEqual([
      ["review", "preparing"],
    ]);
    // A chat that arrives now takes it cold rather than wait: it pays what
    // the preparation had not finished.
    const early = chat("pr-2");
    expect(sim.startOf(early.id)).toMatchObject({
      machine: "pr-spare-2",
      imageBuilt: true,
    });
  });

  it("keeps a spare whose preparation failed as a cold one, and prepares it again when asked", async () => {
    let fail = true;
    const { sim, settle, chat } = setup({
      failPreparation: () => (fail ? "The image build failed" : undefined),
    });
    await settle();
    expect(sim.machine("pr-spare-1")).toMatchObject({
      spare: true,
      state: "serving",
      preparations: [{ status: "failed", error: "The image build failed" }],
    });
    // Still the next chat's machine, cold.
    const first = chat("pr-9");
    expect(sim.startOf(first.id)).toMatchObject({
      machine: "pr-spare-1",
      imageBuilt: true,
    });
    fail = false;
    await settle();
    expect(prepared(sim.machine("pr-spare-2"))).toEqual([
      ["review", "prepared"],
    ]);
  });

  it("counts spares in max, and plans none without the option", async () => {
    const capped = setup({ spares: 3, max: 2 });
    await capped.settle();
    expect(capped.sim.facts().map((machine) => machine.name)).toEqual([
      "pr-spare-1",
      "pr-spare-2",
    ]);
    const none = setup({ spares: 0 });
    await none.settle();
    expect(none.sim.facts()).toEqual([]);
    const work = none.chat("pr-7");
    await none.settle();
    expect(none.sim.startOf(work.id)).toMatchObject({
      machine: "pr-pr-7",
      imageBuilt: true,
      cachesFilled: true,
    });
  });

  it("refuses a plan whose spare is for more than one project, and changes nothing", async () => {
    const cloud = new MemoryCloud();
    const sim = new SimulatedWork({
      hook: machinesHook({
        plan: async () => [{ name: "s-1", spare: true }],
        provisioner: cloud.provisioner({ stoppable: true }),
      }),
    });
    const summary = await sim.pass();
    expect(summary.planError).toContain("is a spare");
    expect(sim.facts()).toEqual([]);
  });

  it("keeps a handed-off machine its key's when a plan that read older facts still calls it a spare", async () => {
    const cloud = new MemoryCloud();
    // A plan that never reads the hand-off: it always names one spare.
    const sim = new SimulatedWork({
      hook: machinesHook({
        plan: async () => [
          { name: "s-1", for: [{ project: PROJECT }], spare: true },
        ],
        provisioner: cloud.provisioner({ stoppable: true }),
      }),
    });
    await sim.settle();
    const work = sim.addWork({ project: PROJECT, key: "pr-5" });
    expect(sim.placedOn(work.id)).toBe("s-1");
    await sim.settle();
    expect(sim.machine("s-1")).toMatchObject({
      spare: false,
      for: [{ project: PROJECT, key: "pr-5" }],
      state: "serving",
    });
    // Never widened back, so never reset under the chat.
    expect(sim.resetsOf("s-1")).toBe(0);
    expect(sim.placedOn(work.id)).toBe("s-1");
  });

  it("gives a spare no keyless work of its project", async () => {
    const { sim, settle } = setup();
    await settle();
    const run = sim.addWork({ project: PROJECT, kind: "run" });
    expect(sim.placedOn(run.id)).toBeUndefined();
    expect(sim.machine("pr-spare-1")?.spare).toBe(true);
  });
});
