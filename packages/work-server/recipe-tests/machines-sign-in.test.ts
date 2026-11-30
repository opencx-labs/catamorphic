import { describe, expect, it } from "vitest";
import {
  compose,
  onePerPerson,
  stopWhenIdle,
} from "../../registry/src/machines-policies/machines-policies.js";
import { SIGN_IN_WAIT_MINUTES } from "../src/machines/contract.js";
import { MemoryCloud, machinesHook, SimulatedWork } from "../src/testing.js";

/*
 * A sign-in begun on a member's stopped machine (ADR 0363) is waiting work
 * for exactly that machine: the plan starts it, it holds no workspace, and
 * after ten minutes it is no reason for the machine any more.
 */

const PROJECT = "7e0f7c3e-9a55-4d0b-8a35-0c0f4b1f2a10";

function desks() {
  const cloud = new MemoryCloud();
  const person = (id: string) => ({
    id,
    email: `${id}@example.com`,
    name: id,
    active: true,
    administrator: false,
    roles: {},
  });
  const sim = new SimulatedWork({
    hook: machinesHook({
      plan: compose(
        onePerPerson({
          prefix: "desk",
          people: ({ people }) => people,
        }),
        stopWhenIdle({ minutes: 30 }),
      ),
      provisioner: cloud.provisioner(),
    }),
    people: [person("ada"), person("grace")],
  });
  const step = async (minutes: number) => {
    sim.advance({ minutes });
    await sim.pass();
  };
  return { sim, cloud, step };
}

/** Both desks made, serving, then stopped after their idle half hour. */
async function stoppedDesks() {
  const desk = desks();
  await desk.sim.pass();
  for (let index = 0; index < 4; index += 1) await desk.step(1);
  await desk.step(31);
  await desk.step(1);
  await desk.step(1);
  expect(desk.sim.machine("desk-ada")).toMatchObject({ state: "stopped" });
  expect(desk.sim.machine("desk-grace")).toMatchObject({ state: "stopped" });
  return desk;
}

describe("a sign-in on a stopped machine (ADR 0363)", () => {
  it("starts exactly that machine, which takes it without a workspace", async () => {
    const { sim, cloud, step } = await stoppedDesks();
    const signIn = sim.beginSignIn({
      machine: "desk-ada",
      member: "ada",
      project: PROJECT,
    });
    expect(signIn).toMatchObject({
      kind: "sign-in",
      machine: "desk-ada",
      user: "ada",
    });
    await sim.pass();
    expect(sim.startingFor(signIn.id)).toEqual({
      name: "desk-ada",
      state: "resuming",
    });
    for (let index = 0; index < 3; index += 1) await step(1);
    expect(sim.machine("desk-ada")).toMatchObject({ state: "serving" });
    expect(sim.startOf(signIn.id)).toMatchObject({ machine: "desk-ada" });
    expect(sim.waiting()).toEqual([]);
    // It holds no workspace there, and no other machine started for it.
    expect(sim.machine("desk-ada")?.holding.workspaces).toBe(0);
    expect(sim.machine("desk-grace")).toMatchObject({ state: "stopped" });
    expect(cloud.alive().map((machine) => machine.state)).toEqual([
      "running",
      "stopped",
    ]);
  });

  it("is no reason for the machine once ten minutes pass", async () => {
    const { sim, step } = await stoppedDesks();
    // The machine starts but never connects, so the sign-in never begins.
    sim.neverConnects("desk-grace");
    const signIn = sim.beginSignIn({
      machine: "desk-grace",
      member: "grace",
      project: PROJECT,
    });
    await sim.pass();
    expect(sim.machine("desk-grace")).toMatchObject({ state: "resuming" });
    await step(SIGN_IN_WAIT_MINUTES - 1);
    expect(sim.waiting().map((work) => work.id)).toEqual([signIn.id]);
    await step(2);
    expect(sim.waiting()).toEqual([]);
    expect(sim.startOf(signIn.id)).toBeUndefined();
  });

  it("is taken by no other machine, even one open to the same member", async () => {
    const { sim } = await stoppedDesks();
    const signIn = sim.beginSignIn({
      machine: "desk-ada",
      member: "grace",
      project: PROJECT,
    });
    await sim.pass();
    // desk-ada is not Grace's, and desk-grace is not the machine named.
    expect(sim.startingFor(signIn.id)).toBeUndefined();
    expect(sim.machine("desk-grace")).toMatchObject({ state: "stopped" });
  });
});
