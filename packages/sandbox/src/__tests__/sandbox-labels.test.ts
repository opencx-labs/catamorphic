import { describe, expect, it } from "vitest";
import {
  isSandboxLookupKey,
  type SandboxLabel,
  SandboxLabelClosedError,
  SandboxLabelLedger,
} from "../sandbox-labels.js";

const label: SandboxLabel = { key: "allocationId", value: "a-1" };

describe("SandboxLabelLedger (ADR 0373)", () => {
  it("answers creating while a create with the label runs, and does not close it", async () => {
    const ledger = new SandboxLabelLedger();
    const end = ledger.begin({
      labels: { allocationId: "a-1", purpose: "agent" },
    });
    const find = async () => [];
    expect(await ledger.answer({ label, find })).toEqual({ kind: "creating" });
    end();
    // The create that ran was never refused, and one after it is not.
    ledger.begin({ labels: { allocationId: "a-1" } })();
  });

  it("answers the sandboxes found under the label once no create runs", async () => {
    const ledger = new SandboxLabelLedger();
    ledger.begin({ labels: { allocationId: "a-1" } })();
    expect(
      await ledger.answer({ label, find: async () => ["sandbox-1"] }),
    ).toEqual({ kind: "sandboxes", sandboxIds: ["sandbox-1"] });
  });

  it("refuses a create that begins after none, even one that began reading before the lookup ended", async () => {
    const ledger = new SandboxLabelLedger();
    let release = () => {};
    const looking = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answered = ledger.answer({
      label,
      find: async () => {
        await looking;
        return [];
      },
    });
    // The lookup is still reading the backend: a create starting now
    // would land after it, so it is refused.
    expect(() => ledger.begin({ labels: { allocationId: "a-1" } })).toThrow(
      SandboxLabelClosedError,
    );
    release();
    expect(await answered).toEqual({ kind: "none" });
    expect(() => ledger.begin({ labels: { allocationId: "a-1" } })).toThrow(
      SandboxLabelClosedError,
    );
  });

  it("closes only the pair asked about", async () => {
    const ledger = new SandboxLabelLedger();
    await ledger.answer({ label, find: async () => [] });
    // Another Allocation, and a cache fill's sandbox made for this one,
    // carry other pairs.
    ledger.begin({ labels: { allocationId: "a-2" } })();
    ledger.begin({
      labels: { purpose: "cache-fill", fill: "f-1", fillFor: "a-1" },
    })();
    // The next attempt of an active Allocation is its own pair.
    const next = new SandboxLabelLedger();
    await next.answer({
      label: { key: "allocationCreate", value: "a-1/1" },
      find: async () => [],
    });
    next.begin({
      labels: { allocationId: "a-1", allocationCreate: "a-1/2" },
    })();
    expect(() =>
      next.begin({
        labels: { allocationId: "a-1", allocationCreate: "a-1/1" },
      }),
    ).toThrow(SandboxLabelClosedError);
  });

  it("forgets a closed label after a day", async () => {
    let now = 0;
    const ledger = new SandboxLabelLedger({ now: () => now });
    await ledger.answer({ label, find: async () => [] });
    now = 23 * 60 * 60_000;
    expect(() => ledger.begin({ labels: { allocationId: "a-1" } })).toThrow(
      SandboxLabelClosedError,
    );
    now = 25 * 60 * 60_000;
    ledger.begin({ labels: { allocationId: "a-1" } })();
  });

  it("is asked only about labels that name one sandbox's maker", () => {
    // Shared labels are never lookup keys: closing one would refuse every
    // create on the machine.
    for (const shared of ["projectId", "purpose", "workerNodeId", "fillFor"])
      expect(isSandboxLookupKey(shared)).toBe(false);
    for (const own of ["allocationId", "allocationCreate", "fill"])
      expect(isSandboxLookupKey(own)).toBe(true);
  });
});
