import { SandboxLabelClosedError } from "@catamorphic/sandbox";
import { expect, it, vi } from "vitest";

const vm = (name: string, labels: Record<string, string>) => ({
  name,
  status: "running",
  config: () => ({ labels }),
});

// The machine's VMs, as the SDK lists them: one page, then the next.
vi.mock("microsandbox", () => ({
  Sandbox: {
    listWith: async (
      configure: (list: { cursor(after: string): unknown }) => unknown,
    ) => {
      let after: string | undefined;
      configure({
        cursor: (cursor: string) => {
          after = cursor;
          return {};
        },
      });
      return after
        ? {
            sandboxes: [
              vm("cata-fill", {
                purpose: "cache-fill",
                fill: "f-1",
                fillFor: "a-1",
              }),
              vm("other-own", { allocationId: "a-1" }),
            ],
          }
        : {
            sandboxes: [vm("cata-own", { allocationId: "a-1" })],
            nextCursor: "page-2",
          };
    },
    builder: () => {
      throw new Error("No VM may be made");
    },
  },
  Image: {},
  Volume: {},
}));

it("names this machine's VMs carrying a label and refuses a create for a label it said none for (ADR 0373)", async () => {
  const { MicrosandboxSandboxProvider } = await import(
    "../sandbox-provider.js"
  );
  const provider = new MicrosandboxSandboxProvider({ setupCommand: "" });
  // Not the cache fill's VM, nor one another prefix's provider made.
  expect(
    await provider.sandboxesByLabel({ key: "allocationId", value: "a-1" }),
  ).toEqual({ kind: "sandboxes", sandboxIds: ["cata-own"] });
  expect(
    await provider.sandboxesByLabel({ key: "allocationId", value: "a-2" }),
  ).toEqual({ kind: "none" });
  await expect(
    provider.createSandbox({ labels: { allocationId: "a-2" } }),
  ).rejects.toBeInstanceOf(SandboxLabelClosedError);
});
