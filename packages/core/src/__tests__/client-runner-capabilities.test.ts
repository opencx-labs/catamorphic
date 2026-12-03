import { describe, expect, it } from "vitest";
import { memberCapabilities } from "../services/client-runners-service.js";

describe("a member's runner offers capabilities (ADR 0373)", () => {
  it("keeps what this release uses and drops what it does not know, never refusing the runner", () => {
    expect(
      memberCapabilities([
        "images",
        "sandboxes.byLabel",
        "deployments.prepared",
        "a.capability.from.a.later.release",
        "volumes",
      ]),
    ).toEqual(["images", "volumes"]);
  });
});
