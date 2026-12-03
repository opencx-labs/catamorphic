import { describe, expect, it } from "vitest";
import {
  accessTier,
  awaitsDiskReport,
  awaitsSignIn,
  describeUnfit,
  type EnvironmentBinding,
  environmentSatisfies,
  MACHINE_CAPABILITIES,
  type NodeAccess,
  notYet,
  placeAmong,
  placementOrder,
  poolMatches,
  servesOnlyThisOwner,
  unfitReasons,
} from "../execution-environment.js";
import { signInCapability } from "../types.js";

const binding: EnvironmentBinding = {
  id: "managed-standard",
  label: "Managed standard",
  trust: "managed",
  isolation: "sandbox",
  workloads: ["agent", "workflow"],
  agentTopologies: ["controller", "contained"],
  capabilities: ["network.egress", "browser"],
  resourceLimits: ["cpuMillis", "memoryMb", "storageMb", "gpu"],
  resources: {
    cpuMillis: 4000,
    memoryMb: 8192,
    storageMb: 20_000,
    gpu: false,
    commandTimeoutSeconds: 3600,
    maxConcurrency: 8,
  },
};

describe("environmentSatisfies", () => {
  it("takes storageMb where the machine enforces it or reports its disk (ADR 0336)", () => {
    const container = {
      ...binding,
      resourceLimits: ["cpuMillis", "memoryMb"] as const,
      resources: { cpuMillis: 4000, memoryMb: 8192 },
    };
    const requirements = {
      workload: "agent" as const,
      resources: { storageMb: 10_000 },
    };
    expect(environmentSatisfies(binding, requirements)).toEqual({
      compatible: true,
    });
    expect(environmentSatisfies(container, requirements)).toEqual({
      compatible: false,
      reasons: [
        "It asks for 10,000 MB of storage, which this machine can neither limit nor reserve (it reports no disk)",
      ],
    });
    const reporting = {
      ...container,
      capabilities: [...container.capabilities, "disk"],
      resources: { ...container.resources, storageMb: 90_000 },
    };
    expect(environmentSatisfies(reporting, requirements)).toEqual({
      compatible: true,
    });
    // More than the machine's whole disk less its floor never fits.
    expect(
      environmentSatisfies(reporting, {
        workload: "agent",
        resources: { storageMb: 100_000 },
      }),
    ).toEqual({
      compatible: false,
      reasons: [
        "It asks for 100,000 MB of storage and this machine can reserve 90,000 MB",
      ],
    });
  });

  it("accepts requirements inside a binding ceiling", () => {
    expect(
      environmentSatisfies(binding, {
        workload: "agent",
        topology: "contained",
        trust: "managed",
        isolation: "process",
        capabilities: ["network.egress", "browser"],
        resources: { memoryMb: 8192 },
      }),
    ).toEqual({ compatible: true });
  });

  it("reports every incompatible requirement", () => {
    expect(
      environmentSatisfies(binding, {
        workload: "agent",
        topology: "native",
        capabilities: ["private-network"],
        resources: { memoryMb: 16_384, gpu: true },
      }),
    ).toEqual({
      compatible: false,
      reasons: [
        "Native agent execution does not enforce sandbox resource limits; choose a controller agent",
        "Agent topology 'native' is not supported",
        "Capability 'private-network' is not available",
        "It asks for 16,384 MB of memory and this machine offers 8,192 MB",
        "A GPU is required but unavailable",
      ],
    });
  });

  it("requires the requested workload, trust, and isolation", () => {
    expect(
      environmentSatisfies(
        { ...binding, trust: "local", isolation: "process" },
        {
          workload: "workflow",
          trust: "managed",
          isolation: "sandbox",
        },
      ),
    ).toEqual({
      compatible: false,
      reasons: [
        "Trust level 'managed' is required",
        "Isolation level 'sandbox' is required",
      ],
    });
  });
});

describe("placement (ADRs 0167, 0349)", () => {
  const alice = { userId: "alice" };
  const only = (access: {
    users?: string[];
    projects?: string[];
    keys?: { project: string; key: string }[];
  }): NodeAccess => ({
    users: access.users ?? [],
    projects: access.projects ?? [],
    keys: access.keys ?? [],
  });

  it("matches every pool label", () => {
    expect(poolMatches({ class: "gpu", plane: "worker" }, {})).toBe(true);
    expect(poolMatches({ class: "gpu" }, { class: "gpu" })).toBe(true);
    expect(poolMatches({ class: "gpu" }, { class: "gpu", zone: "a" })).toBe(
      false,
    );
    expect(poolMatches(undefined, { class: "gpu" })).toBe(false);
  });

  it("ranks a person's own node before a shared one before anyone's", () => {
    const tier = (access: NodeAccess, owner = alice) =>
      accessTier({ access, owner });
    expect(tier(only({ users: ["alice"] }))).toBe(1);
    expect(tier(only({ users: ["alice", "bob"] }))).toBe(2);
    expect(tier(only({ users: ["alice"], projects: ["p1"] }))).toBe(2);
    expect(tier({ everyone: true })).toBe(3);
    expect(tier(only({ users: ["bob"] }))).toBeUndefined();
    // A node for nobody takes nothing.
    expect(tier(only({}))).toBeUndefined();
    expect(accessTier({ access: { everyone: true }, owner: undefined })).toBe(
      3,
    );
  });

  it("opens a node to one project's own work without opening it to its members", () => {
    const reviewPool = only({ projects: ["p1"] });
    expect(
      accessTier({ access: reviewPool, owner: undefined, projectId: "p1" }),
    ).toBe(1);
    expect(
      accessTier({ access: reviewPool, owner: undefined, projectId: "p2" }),
    ).toBeUndefined();
    expect(
      accessTier({
        access: only({ projects: ["p1", "p2"] }),
        owner: undefined,
        projectId: "p1",
      }),
    ).toBe(2);
    // A member's own chat in that project does not reach the pool.
    expect(
      accessTier({ access: reviewPool, owner: alice, projectId: "p1" }),
    ).toBeUndefined();
  });

  it("gives one chat key a node of its own, narrower than its project's", () => {
    const keyed = only({ keys: [{ project: "p1", key: "pr-7" }] });
    const work = { owner: undefined, projectId: "p1" };
    expect(accessTier({ access: keyed, ...work, chatKey: "pr-7" })).toBe(0);
    // Another key, a chat with no key, another project and a member's own
    // chat never land there.
    expect(
      accessTier({ access: keyed, ...work, chatKey: "pr-8" }),
    ).toBeUndefined();
    expect(accessTier({ access: keyed, ...work })).toBeUndefined();
    expect(
      accessTier({
        access: keyed,
        owner: undefined,
        projectId: "p2",
        chatKey: "pr-7",
      }),
    ).toBeUndefined();
    expect(
      accessTier({
        access: keyed,
        owner: alice,
        projectId: "p1",
        chatKey: "pr-7",
      }),
    ).toBeUndefined();
    // A node for two keys is shared between them.
    expect(
      accessTier({
        access: only({
          keys: [
            { project: "p1", key: "pr-7" },
            { project: "p1", key: "pr-8" },
          ],
        }),
        ...work,
        chatKey: "pr-7",
      }),
    ).toBe(2);
    expect(servesOnlyThisOwner(0)).toBe(true);
    expect(servesOnlyThisOwner(1)).toBe(true);
    expect(servesOnlyThisOwner(2)).toBe(false);
    expect(servesOnlyThisOwner(undefined)).toBe(false);
  });

  it("gives a project's machine preparation, which has no key, a node kept for one of its chat keys (ADRs 0360, 0372)", () => {
    const keyed = only({ keys: [{ project: "p1", key: "pr-7" }] });
    const fill = { owner: undefined, projectId: "p1", prepare: true };
    // It prepares what that key's sandboxes use, on a node no one else's
    // work reaches.
    expect(accessTier({ access: keyed, ...fill })).toBe(1);
    // Never another project's preparation, nor a member's work that says so.
    expect(
      accessTier({ access: keyed, ...fill, projectId: "p2" }),
    ).toBeUndefined();
    expect(
      accessTier({ access: keyed, ...fill, owner: alice }),
    ).toBeUndefined();
    // A node shared by two keys is shared for the preparation too.
    expect(
      accessTier({
        access: only({
          keys: [
            { project: "p1", key: "pr-7" },
            { project: "p1", key: "pr-8" },
          ],
        }),
        ...fill,
      }),
    ).toBe(2);
  });

  it("orders narrowest first and stays there when strict", () => {
    const tiers: Record<string, 0 | 1 | 2 | 3 | undefined> = {
      shared: 3,
      team: 2,
      desk: 1,
      keyed: 0,
      bobs: undefined,
    };
    const nodes = ["shared", "bobs", "team", "desk", "keyed"];
    expect(placementOrder(nodes, (node) => tiers[node])).toEqual([
      "keyed",
      "desk",
      "team",
      "shared",
    ]);
    expect(
      placementOrder(nodes, (node) => tiers[node], { strict: true }),
    ).toEqual(["keyed"]);
  });
});

describe("a fixed set of machines answers where work runs (ADR 0369)", () => {
  const small: EnvironmentBinding = {
    ...binding,
    id: "small",
    label: "Small",
    resourceLimits: ["cpuMillis", "memoryMb"],
    resources: { cpuMillis: 8000, memoryMb: 47_442 },
  };
  const large: EnvironmentBinding = {
    ...small,
    id: "large",
    label: "Large",
    resources: { cpuMillis: 8000, memoryMb: 65_536 },
  };
  const asks = {
    workload: "agent" as const,
    resources: { memoryMb: 57_344, storageMb: 81_920 },
  };

  it("places on the first machine that can run the work", () => {
    expect(
      placeAmong({
        candidates: [{ descriptor: small }, { descriptor: large }],
        requirements: { workload: "agent", resources: { memoryMb: 57_344 } },
      }),
    ).toEqual({ kind: "placed", binding: { descriptor: large } });
  });

  it("has no machine to judge: the work may wait for one", () => {
    expect(placeAmong({ candidates: [], requirements: asks })).toEqual({
      kind: "absent",
    });
  });

  it("names the machine and each requirement it does not meet when none can ever run it", () => {
    const answer = placeAmong({
      candidates: [{ descriptor: small }],
      requirements: asks,
    });
    expect(answer).toEqual({
      kind: "incompatible",
      unfit: {
        machine: { id: "small", label: "Small" },
        machines: 1,
        reasons: [
          "It asks for 81,920 MB of storage, which this machine can neither limit nor reserve (it reports no disk)",
          "It asks for 57,344 MB of memory and this machine offers 47,442 MB",
        ],
      },
    });
    if (answer.kind !== "incompatible") throw new Error("not judged");
    expect(describeUnfit(answer.unfit)).toBe(
      "'Small', the only machine online and open to this work, cannot run it: It asks for 81,920 MB of storage, which this machine can neither limit nor reserve (it reports no disk); It asks for 57,344 MB of memory and this machine offers 47,442 MB",
    );
  });

  it("judges against the machine closest to fitting", () => {
    const answer = placeAmong({
      candidates: [{ descriptor: small }, { descriptor: large }],
      requirements: asks,
    });
    expect(answer).toMatchObject({
      kind: "incompatible",
      unfit: { machine: { id: "large" }, machines: 2 },
    });
    if (answer.kind !== "incompatible") throw new Error("not judged");
    expect(describeUnfit(answer.unfit)).toBe(
      "none of the 2 machines online and open to this work can run it. The closest, 'Large': It asks for 81,920 MB of storage, which this machine can neither limit nor reserve (it reports no disk)",
    );
  });

  it("waits for a sign-in rather than calling the machine unfit", () => {
    const signedIn = signInCapability({ harness: "codex", member: "ada" });
    const requirements = {
      workload: "agent" as const,
      capabilities: [signedIn],
    };
    // A sign-in comes and goes; what a machine is does not.
    expect(awaitsSignIn(small, requirements)).toBe(true);
    expect(unfitReasons(small, requirements)).toEqual([]);
    expect(
      placeAmong({ candidates: [{ descriptor: small }], requirements }),
    ).toEqual({ kind: "absent" });
    const hers = { ...small, capabilities: [...small.capabilities, signedIn] };
    expect(
      placeAmong({ candidates: [{ descriptor: hers }], requirements }).kind,
    ).toBe("placed");
    // Signed in or not, a machine too small for the work stays unfit.
    expect(
      placeAmong({
        candidates: [{ descriptor: small }],
        requirements: { ...requirements, resources: { memoryMb: 57_344 } },
      }),
    ).toMatchObject({ kind: "incompatible", unfit: { machines: 1 } });
  });
  it("waits for a machine's first disk report rather than calling it unable to reserve storage", () => {
    const requirements = {
      workload: "agent" as const,
      resources: { storageMb: 81_920 },
    };
    // It measures its disk and has not reported yet.
    const pending = {
      ...small,
      capabilities: [...small.capabilities, MACHINE_CAPABILITIES.diskPending],
    };
    expect(awaitsDiskReport(pending, requirements)).toBe(true);
    expect(notYet(pending, requirements)).toBe(true);
    expect(unfitReasons(pending, requirements)).toEqual([]);
    expect(
      placeAmong({ candidates: [{ descriptor: pending }], requirements }),
    ).toEqual({ kind: "absent" });
    // Work that reserves no storage does not wait for the report.
    expect(notYet(pending, { workload: "agent" })).toBe(false);
    // One that measures no disk at all never reserves storage.
    expect(awaitsDiskReport(small, requirements)).toBe(false);
    expect(unfitReasons(small, requirements)).toEqual([
      "It asks for 81,920 MB of storage, which this machine can neither limit nor reserve (it reports no disk)",
    ]);
  });
});
