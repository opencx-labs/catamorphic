import type { SandboxProvider } from "@catamorphic/sandbox";
import { describe, expect, it } from "vitest";
import {
  executeFileOperation,
  MISDIRECTED_ATTEMPTS,
} from "../services/machine-transfers.js";

/*
 * A machine's side of a transfer (ADR 0375): a replica that does not hold
 * the transfer answers 421, and the machine asks again a number of times,
 * not for as long as a clock allows, then stops with the control plane's
 * words.
 */

const provider: SandboxProvider = {
  workspaceRoot: "/workspace",
  createSandbox: async () => {
    throw new Error("unused");
  },
  startSandbox: async () => {},
  stopSandbox: async () => {},
  destroySandbox: async () => {},
  getSandboxStatus: async () => "started",
  executeCommand: async () => ({ exitCode: 0, result: "" }),
  uploadFiles: async () => {},
  downloadFile: async () => "",
  gitClone: async () => {},
  gitCheckout: async () => {},
  readFile: () =>
    (async function* () {
      yield Buffer.from("the file");
    })(),
};

describe("a machine's transfer requests (ADR 0375)", () => {
  it("asks a replica that does not hold its transfer again a number of times, then stops", async () => {
    let asked = 0;
    const started = Date.now();
    const failure = await executeFileOperation({
      provider,
      operation: {
        kind: "file.read",
        sandboxId: "sandbox-1",
        cwd: "/workspace",
        path: "pack",
        to: {
          id: crypto.randomUUID(),
          key: Buffer.alloc(32, 1).toString("base64url"),
          url: "https://work.example.test/api/transfers/one",
        },
      },
      fetch: async () => {
        asked += 1;
        return new Response(
          JSON.stringify({ error: "Another replica serves this transfer" }),
          { status: 421 },
        );
      },
    }).catch((error: unknown) => error);
    expect(asked).toBe(MISDIRECTED_ATTEMPTS);
    expect(String(failure)).toContain("answered 421");
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);

  it("stops at once when the control plane says its replica is gone", async () => {
    let asked = 0;
    const failure = await executeFileOperation({
      provider,
      operation: {
        kind: "file.read",
        sandboxId: "sandbox-1",
        cwd: "/workspace",
        path: "pack",
        to: {
          id: crypto.randomUUID(),
          key: Buffer.alloc(32, 1).toString("base64url"),
          url: "https://work.example.test/api/transfers/one",
        },
      },
      fetch: async () => {
        asked += 1;
        return new Response(
          JSON.stringify({
            error:
              "The replica that held this transfer is gone; its operation ended with it",
          }),
          { status: 404 },
        );
      },
    }).catch((error: unknown) => error);
    expect(asked).toBe(1);
    expect(String(failure)).toContain("held this transfer is gone");
  });
});
