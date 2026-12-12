import { describe, expect, it } from "vitest";
import {
  compose,
  onDemand,
  onePerChatKey,
  onePerPerson,
  replaceNeverEnrolled,
} from "../../registry/src/machines-policies/machines-policies.js";
import type { MachineFacts, PersonFacts } from "../src/machines/contract.js";
import { MemoryCloud, machinesHook, SimulatedWork } from "../src/testing.js";

/*
 * Each policy of the `machines-policies` pack owns its machines' lifecycle
 * (ADR 0364), on the simulated Work: a person's machine stops when quiet
 * and is never destroyed for being stopped, review machines composed
 * beside it stop and are destroyed after their days, and work that must
 * run on one machine starts that machine and no other.
 */
const PROJECT = "7e0f7c3e-9a55-4d0b-8a35-0c0f4b1f2a10";

const ada = (roles: readonly string[]): PersonFacts => ({
  id: "ada",
  email: "ada@example.com",
  name: "Ada",
  active: true,
  administrator: false,
  roles: { [PROJECT]: roles },
});

/** The pack's header example, as written there. */
function headerExample(project: string) {
  return compose(
    onePerPerson({
      prefix: "desk",
      role: { project, role: "engineer" },
      stopWhenQuietMinutes: 60,
    }),
    onDemand({
      prefix: "ci",
      max: 4,
      serves: (work) => work.pool.pool === "ci",
    }),
    onePerChatKey({
      prefix: "pr",
      project,
      spares: 2,
      environment: "review",
      stopWhenQuietMinutes: 30,
      destroyStoppedAfterDays: 3,
    }),
    replaceNeverEnrolled({ minutes: 20 }),
  );
}

function setup(plan: ReturnType<typeof compose>) {
  const cloud = new MemoryCloud();
  const sim = new SimulatedWork({
    hook: machinesHook({
      plan,
      provisioner: cloud.provisioner({ stoppable: true }),
    }),
    people: [ada(["engineer"])],
  });
  const settle = async () => {
    const settled = await sim.settle({ limit: 80 });
    expect(settled.quiet, JSON.stringify(settled.passes.at(-1))).toBe(true);
  };
  /** Days pass, a few at a time, with a settled plan after each. */
  const days = async (count: number) => {
    for (let day = 0; day < count; day += 1) {
      sim.advance({ minutes: 24 * 60 });
      await settle();
    }
  };
  return { cloud, sim, settle, days };
}

describe("machine policies own their lifecycle (ADR 0364)", () => {
  it("keeps a person's machine stopped for 60 days while they hold the role, and stops and destroys review machines beside it after their days", async () => {
    const { cloud, sim, settle, days } = setup(headerExample(PROJECT));
    await settle();
    expect(sim.machine("desk-ada")).toMatchObject({
      state: "serving",
      for: [{ user: "ada" }],
      project: PROJECT,
    });
    expect(
      sim
        .facts()
        .filter((machine) => machine.spare)
        .map((machine) => machine.project),
    ).toEqual([PROJECT, PROJECT]);

    // A review arrives: it takes a spare, which is that key's from then on.
    const review = sim.addWork({
      project: PROJECT,
      key: "pr-7",
      environment: "review",
    });
    await settle();
    const reviewer = sim.placedOn(review.id);
    expect(reviewer).toMatch(/^pr-spare-/);
    sim.finishWork(review.id);

    // An hour of quiet: both stop, their disks kept.
    sim.advance({ minutes: 61 });
    await settle();
    expect(sim.machine("desk-ada")).toMatchObject({
      state: "stopped",
      reason: expect.stringContaining("Stopped after 60 quiet minutes"),
    });
    expect(sim.machine(reviewer ?? "")).toMatchObject({
      state: "stopped",
      for: [{ project: PROJECT, key: "pr-7" }],
    });
    // The person's machine's events name the project that accounts for it.
    expect(
      sim.events
        .filter((event) => event.machine.name === "desk-ada")
        .map((event) => [event.kind, event.machine.project]),
    ).toEqual(
      expect.arrayContaining([
        ["machine.created", PROJECT],
        ["machine.stopped", PROJECT],
      ]),
    );

    // Three stopped days: the review machine is destroyed, the person's is not.
    await days(3);
    expect(sim.machine(reviewer ?? "")).toBeUndefined();
    expect(sim.machine("desk-ada")).toMatchObject({ state: "stopped" });

    // Sixty stopped days: still Ada's, still on its disk.
    await days(57);
    const desk = sim.machine("desk-ada");
    expect(desk).toMatchObject({ state: "stopped" });
    expect(
      Date.parse(sim.now) - Date.parse(desk?.since ?? sim.now),
    ).toBeGreaterThanOrEqual(60 * 24 * 60 * 60_000);
    expect(
      cloud.alive().filter((machine) => machine.name === "desk-ada"),
    ).toHaveLength(1);
    // The spares are idle by design: neither rule touched them.
    expect(
      sim
        .facts()
        .filter((machine) => machine.spare)
        .map((machine) => machine.state),
    ).toEqual(["serving", "serving"]);

    // Ada leaves the role: now her machine goes.
    sim.people = [ada([])];
    await settle();
    expect(sim.machine("desk-ada")).toBeUndefined();
    expect(
      cloud.alive().filter((machine) => machine.name === "desk-ada"),
    ).toHaveLength(0);
    expect(sim.events.map((event) => event.kind)).toContain(
      "machine.destroyed",
    );
  }, 60_000);

  it("starts the stopped machine waiting work must run on, and makes no other for it", async () => {
    const { sim, settle } = setup(
      compose(
        onePerPerson({
          prefix: "desk",
          role: { project: PROJECT, role: "engineer" },
          stopWhenQuietMinutes: 60,
        }),
        // A pool for anyone's work, which would otherwise make a machine.
        onDemand({ prefix: "any", max: 2 }),
      ),
    );
    await settle();
    // Her chat's workspace is on her machine, quiet; the machine stops
    // with it kept (ADR 0361).
    const pinned = sim.addWork({ project: PROJECT, user: "ada" });
    expect(sim.placedOn(pinned.id)).toBe("desk-ada");
    sim.quietWork(pinned.id);
    sim.advance({ minutes: 61 });
    await settle();
    expect(sim.machine("desk-ada")).toMatchObject({
      state: "stopped",
      holding: { stopped: 1 },
    });

    // Her chat works again: it must run on that machine.
    sim.workAgain(pinned.id);
    expect(sim.waiting()).toEqual([
      expect.objectContaining({ id: pinned.id, machine: "desk-ada" }),
    ]);
    await sim.pass();
    expect(sim.startingFor(pinned.id)).toEqual({
      name: "desk-ada",
      state: "resuming",
    });
    await settle();
    expect(sim.placedOn(pinned.id)).toBe("desk-ada");
    expect(sim.facts().map((machine) => machine.name)).toEqual(["desk-ada"]);
  });

  it("plans no machine for waiting work that names another one", async () => {
    const plan = headerExample(PROJECT);
    const machines = await plan({
      now: "2026-01-01T00:00:00.000Z",
      people: [],
      machines: [],
      work: [
        {
          id: "w1",
          kind: "chat",
          project: PROJECT,
          user: null,
          key: "pr-9",
          environment: "review",
          pool: { pool: "ci" },
          requirements: { resources: {}, capabilities: [] },
          reason: "unavailable",
          machine: "desk-ada",
          waitingSince: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    // Only the two spares: no `pr-pr-9`, no `ci-1`.
    expect(machines.map((machine) => machine.name)).toEqual([
      "pr-spare-1",
      "pr-spare-2",
    ]);
  });
});

describe("replaceNeverEnrolled stops when replacing does not help (ADR 0369)", () => {
  const plan = (attempts?: number) =>
    compose(
      onePerChatKey({ prefix: "pr", project: PROJECT }),
      replaceNeverEnrolled({
        minutes: 20,
        ...(attempts === undefined ? {} : { attempts }),
      }),
    );
  const calls = (sim: SimulatedWork, verb: string) =>
    sim.calls.filter((call) => call.verb === verb && call.name === "pr-pr-7");

  it("replaces a machine that never connected once, then keeps its replacement and says what to check", async () => {
    const { sim, cloud } = setup(plan());
    // Machines made this way have no route to the server: none connects.
    sim.neverConnects("pr-pr-7");
    sim.addWork({ project: PROJECT, key: "pr-7" });
    await sim.pass();
    expect(sim.machine("pr-pr-7")).toMatchObject({
      state: "starting",
      ref: "memory-1",
      replacedUnconnected: 0,
    });
    // Twenty minutes on, it is replaced: destroyed and made again.
    for (let minute = 0; minute < 21; minute += 1) {
      sim.advance({ minutes: 1 });
      await sim.pass();
    }
    expect(calls(sim, "create")).toHaveLength(2);
    expect(calls(sim, "destroy")).toHaveLength(1);
    expect(sim.machine("pr-pr-7")).toMatchObject({
      state: "starting",
      ref: "memory-2",
      replacedUnconnected: 1,
    });
    // Its replacement does not connect either: it is kept, however long.
    for (let minute = 0; minute < 90; minute += 1) {
      sim.advance({ minutes: 1 });
      await sim.pass();
    }
    expect(calls(sim, "create")).toHaveLength(2);
    expect(calls(sim, "destroy")).toHaveLength(1);
    expect(cloud.alive()).toHaveLength(1);
    expect(sim.machine("pr-pr-7")).toMatchObject({
      state: "starting",
      ref: "memory-2",
      replacedUnconnected: 1,
    });
    const notice = sim.machine("pr-pr-7")?.notice ?? "";
    expect(notice).toContain("its worker has not connected");
    expect(notice).toContain(
      "The machine made before it under this name never connected either, so one made the same way would fail the same way.",
    );
    expect(notice).toContain(
      "Once the cause is fixed, revoke this machine and Work makes it again.",
    );

    // The operator fixes the route and revokes it: one more is made, and
    // it connects. The count starts over.
    sim.mayConnect("pr-pr-7");
    sim.revoke("pr-pr-7");
    await sim.pass();
    expect(calls(sim, "create")).toHaveLength(3);
    sim.advance({ minutes: 2 });
    await sim.pass();
    expect(sim.machine("pr-pr-7")).toMatchObject({
      state: "serving",
      ref: "memory-3",
      replacedUnconnected: 0,
      notice: null,
    });
  });

  it("stops after one replacement however soon the plan replaces, before any notice is due", async () => {
    // One minute: sooner than the five after which Work says a machine
    // has not connected.
    const { sim } = setup(
      compose(
        onePerChatKey({ prefix: "pr", project: PROJECT }),
        replaceNeverEnrolled({ minutes: 1 }),
      ),
    );
    sim.neverConnects("pr-pr-7");
    sim.addWork({ project: PROJECT, key: "pr-7" });
    await sim.pass();
    sim.advance({ minutes: 2 });
    await sim.pass();
    await sim.pass();
    // Replaced once, with nothing said yet, and the count carried.
    expect(calls(sim, "create")).toHaveLength(2);
    expect(sim.machine("pr-pr-7")).toMatchObject({
      state: "starting",
      ref: "memory-2",
      replacedUnconnected: 1,
      notice: null,
    });
    // Its replacement does not connect either: kept, and then said.
    for (let minute = 0; minute < 30; minute += 1) {
      sim.advance({ minutes: 1 });
      await sim.pass();
    }
    expect(calls(sim, "create")).toHaveLength(2);
    expect(calls(sim, "destroy")).toHaveLength(1);
    expect(sim.machine("pr-pr-7")).toMatchObject({
      ref: "memory-2",
      replacedUnconnected: 1,
    });
    expect(sim.machine("pr-pr-7")?.notice).toContain(
      "The machine made before it under this name never connected either",
    );
  });

  it("replaces as often as `attempts` says", async () => {
    const { sim } = setup(plan(2));
    sim.neverConnects("pr-pr-7");
    sim.addWork({ project: PROJECT, key: "pr-7" });
    for (let minute = 0; minute < 120; minute += 1) {
      await sim.pass();
      sim.advance({ minutes: 1 });
    }
    expect(calls(sim, "create")).toHaveLength(3);
    expect(sim.machine("pr-pr-7")?.replacedUnconnected).toBe(2);
  });
});

describe("onePerChatKey at its max gives a new chat the longest stopped machine's place", () => {
  /** Review machines as a team ran them: stopped when quiet, kept 3 days. */
  const capped = (max: number) =>
    setup(
      compose(
        onePerChatKey({
          prefix: "pr",
          project: PROJECT,
          max,
          stopWhenQuietMinutes: 20,
          destroyStoppedAfterDays: 3,
        }),
      ),
    );
  const review = (sim: SimulatedWork, key: string) =>
    sim.addWork({ project: PROJECT, key, environment: "review" });

  it("destroys the longest stopped machine for a new chat, one per chat, and never a running one", async () => {
    const { sim, settle } = capped(3);
    const first = review(sim, "pr-1");
    const second = review(sim, "pr-2");
    const third = review(sim, "pr-3");
    await settle();
    expect(sim.placedOn(first.id)).toBe("pr-pr-1");
    expect(sim.placedOn(second.id)).toBe("pr-pr-2");
    expect(sim.placedOn(third.id)).toBe("pr-pr-3");

    // The first two go quiet an hour apart and stop with their workspaces
    // kept; the third keeps working.
    sim.quietWork(first.id);
    sim.advance({ minutes: 21 });
    await settle();
    sim.advance({ minutes: 60 });
    sim.quietWork(second.id);
    sim.advance({ minutes: 21 });
    await settle();
    expect(sim.machine("pr-pr-1")).toMatchObject({
      state: "stopped",
      holding: { workspaces: 0, stopped: 1 },
    });
    expect(sim.machine("pr-pr-2")).toMatchObject({ state: "stopped" });
    expect(sim.machine("pr-pr-3")).toMatchObject({
      state: "serving",
      holding: { workspaces: 1 },
    });

    // A new pull request at the cap: the machine stopped longest goes.
    const fourth = review(sim, "pr-4");
    await settle();
    expect(sim.placedOn(fourth.id)).toBe("pr-pr-4");
    expect(sim.machine("pr-pr-1")).toBeUndefined();
    expect(sim.machine("pr-pr-2")).toMatchObject({ state: "stopped" });

    // The other stopped only minutes ago: the next chat waits rather than
    // take the place of a machine whose chat may be about to work again.
    expect(
      Date.parse(sim.now) - Date.parse(sim.machine("pr-pr-2")?.since ?? ""),
    ).toBeLessThan(10 * 60_000);
    const fifth = review(sim, "pr-5");
    await settle();
    expect(sim.placedOn(fifth.id)).toBeUndefined();
    expect(sim.machine("pr-pr-2")).toMatchObject({ state: "stopped" });
    // Ten minutes after it stopped, it gives up its place.
    sim.advance({ minutes: 10 });
    await settle();
    expect(sim.placedOn(fifth.id)).toBe("pr-pr-5");
    expect(sim.machine("pr-pr-2")).toBeUndefined();

    // Nothing is stopped now: a further one waits, and no running machine
    // or machine holding a workspace is given up for it.
    const sixth = review(sim, "pr-6");
    await settle();
    expect(sim.placedOn(sixth.id)).toBeUndefined();
    expect(
      sim
        .facts()
        .map((machine) => [machine.name, machine.state])
        .sort(),
    ).toEqual([
      ["pr-pr-3", "serving"],
      ["pr-pr-4", "serving"],
      ["pr-pr-5", "serving"],
    ]);
  });

  it("keeps a stopped machine whose chat works again, and gives up the next longest stopped one", async () => {
    const { sim, settle } = capped(2);
    const first = review(sim, "pr-1");
    const second = review(sim, "pr-2");
    await settle();
    sim.quietWork(first.id);
    sim.advance({ minutes: 21 });
    await settle();
    sim.advance({ minutes: 60 });
    sim.quietWork(second.id);
    sim.advance({ minutes: 21 });
    await settle();
    expect(sim.machine("pr-pr-1")).toMatchObject({ state: "stopped" });
    expect(sim.machine("pr-pr-2")).toMatchObject({ state: "stopped" });
    sim.advance({ minutes: 10 });
    await settle();

    // The first chat works again as a new pull request arrives: its machine
    // is wanted, so the other stopped one gives up its place.
    sim.workAgain(first.id);
    const third = review(sim, "pr-3");
    await settle();
    expect(sim.placedOn(first.id)).toBe("pr-pr-1");
    expect(sim.machine("pr-pr-1")).toMatchObject({ state: "serving" });
    expect(sim.placedOn(third.id)).toBe("pr-pr-3");
    expect(sim.machine("pr-pr-2")).toBeUndefined();
  });

  it("never gives up a stopped machine that still holds a live workspace, or a spare", async () => {
    const at = "2026-01-02T00:00:00.000Z";
    const machine = (
      name: string,
      fields: Partial<MachineFacts>,
    ): MachineFacts => ({
      name,
      ref: name,
      managed: true,
      state: "stopped",
      since: "2026-01-01T00:00:00.000Z",
      labels: {},
      for: [{ project: PROJECT, key: name }],
      spare: false,
      project: PROJECT,
      preparations: [],
      trusted: false,
      options: {},
      reason: null,
      holding: { workspaces: 0, stopped: 0, for: [] },
      quietSince: null,
      lastSeenAt: null,
      capacity: null,
      usage: null,
      disk: null,
      isolation: null,
      signedIn: [],
      replacedUnconnected: 0,
      notice: null,
      lastError: null,
      ...fields,
    });
    const plan = compose(
      onePerChatKey({ prefix: "pr", project: PROJECT, max: 2, spares: 1 }),
    );
    const machines = await plan({
      now: at,
      people: [],
      machines: [
        machine("pr-held", {
          holding: { workspaces: 1, stopped: 0, for: [] },
        }),
        machine("pr-spare-1", {
          state: "serving",
          for: [{ project: PROJECT }],
          spare: true,
        }),
      ],
      work: ["pr-8", "pr-9"].map((key) => ({
        id: key,
        kind: "chat",
        project: PROJECT,
        user: null,
        key,
        environment: "review",
        pool: {},
        requirements: { resources: {}, capabilities: [] },
        reason: "unavailable",
        machine: null,
        waitingSince: at,
      })),
    });
    // The first chat lands on the spare; the second waits.
    expect(machines.map((entry) => entry.name).sort()).toEqual([
      "pr-held",
      "pr-spare-1",
    ]);
  });
});
