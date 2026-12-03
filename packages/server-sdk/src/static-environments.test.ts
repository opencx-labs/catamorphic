import { describe, expect, it } from "vitest";
import { defineStaticEnvironments } from "./static-environments.js";

const binding = {
  descriptor: {
    id: "local",
    label: "Local",
    trust: "local" as const,
    isolation: "sandbox" as const,
    workloads: ["agent", "workflow"] as const,
    agentTopologies: ["controller"] as const,
    capabilities: [] as const,
    resources: {},
  },
};

describe("defineStaticEnvironments", () => {
  it("validates ids and places by pool labels", async () => {
    expect(() => defineStaticEnvironments([binding, binding])).toThrow(
      "Duplicate",
    );
    const gpu = {
      descriptor: {
        ...binding.descriptor,
        id: "gpu",
        labels: { class: "gpu" },
      },
    };
    const provider = defineStaticEnvironments([binding, gpu]);
    const placedOn = async (args: Parameters<typeof provider.get>[0]) => {
      const answer = await provider.get(args);
      return answer.kind === "placed" ? answer.binding.descriptor.id : answer;
    };
    expect(await placedOn({ tenantId: "a", pool: {} })).toBe("local");
    expect(await placedOn({ tenantId: "a", pool: { class: "gpu" } })).toBe(
      "gpu",
    );
    expect(await placedOn({ tenantId: "a", pool: { class: "tpu" } })).toEqual({
      kind: "absent",
    });
    expect(
      await placedOn({ tenantId: "a", pool: {}, allocationBindingId: "gpu" }),
    ).toBe("gpu");
  });

  it("says why when its bindings for the pool can never run the work (ADR 0369)", async () => {
    const small = {
      descriptor: {
        ...binding.descriptor,
        id: "small",
        label: "Small",
        resourceLimits: ["memoryMb"] as const,
        resources: { memoryMb: 47_442 },
      },
    };
    const provider = defineStaticEnvironments([small]);
    const requirements = {
      workload: "agent" as const,
      resources: { memoryMb: 57_344, storageMb: 81_920 },
    };
    // These bindings are all there will ever be: it is an answer, not a wait.
    expect(
      await provider.get({ tenantId: "a", pool: {}, requirements }),
    ).toEqual({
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
    // What it needs within the binding's ceiling is placed.
    expect(
      (
        await provider.get({
          tenantId: "a",
          pool: {},
          requirements: { workload: "agent", resources: { memoryMb: 45_056 } },
        })
      ).kind,
    ).toBe("placed");
    // An Allocation's binding resolves whatever it was admitted with.
    expect(
      (
        await provider.get({
          tenantId: "a",
          pool: {},
          allocationBindingId: "small",
          requirements,
        })
      ).kind,
    ).toBe("placed");
  });
});
