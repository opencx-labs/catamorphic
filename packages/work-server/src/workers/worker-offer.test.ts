import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContainerSandboxProvider, DockerClient } from "@catamorphic/container";
import { MACHINE_CAPABILITIES } from "@catamorphic/sandbox";
import { afterAll, describe, expect, it } from "vitest";
import { WorkerOfferSchema } from "./worker-registry.js";

/**
 * A worker states what its provider offers when it connects (ADR 0192).
 * The control plane must accept every name a real provider lists, or the
 * machine never connects: a container machine under gVisor with host
 * sockets and raw networking offers all of the container backend's
 * capabilities, separated commands (ADR 0332) and caches (ADR 0334)
 * included.
 */
describe("worker offers", () => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "work-offer-"));
  afterAll(() => fs.rmSync(stateDirectory, { recursive: true, force: true }));

  it("accept every capability the container backend offers", () => {
    const provider = new ContainerSandboxProvider({
      // Nothing is asked of the daemon to list capabilities.
      docker: new DockerClient({
        socketPath: path.join(stateDirectory, "absent.sock"),
      }),
      runtime: {
        kind: "runsc",
        name: "runsc",
        hostSockets: true,
        netRaw: true,
      },
      stateDirectory,
    });
    expect(provider.capabilities).toEqual(
      expect.arrayContaining(["caches", "commands.separate"]),
    );
    const parsed = WorkerOfferSchema.safeParse({
      isolation: provider.isolation,
      resourceLimits: [...provider.resourceLimits],
      workspaceRoot: provider.workspaceRoot,
      processes: true,
      capabilities: [
        ...provider.capabilities,
        ...Object.values(MACHINE_CAPABILITIES),
        "sign-in:codex:ada@example.com",
      ],
      capacity: { workspaces: 4, cpuMillis: 4000, memoryMb: 8192 },
      defaults: { cpuMillis: 1000, memoryMb: 1024 },
    });
    expect(parsed.error?.issues ?? []).toEqual([]);
  });

  it("drop a name this release does not know, and connect with the rest (ADR 0373)", () => {
    // A worker newer than its control plane offers what it has; the
    // control plane takes what it understands and places by that alone.
    const parsed = WorkerOfferSchema.parse({
      isolation: "sandbox",
      workspaceRoot: "/workspace",
      capabilities: [
        "volumes",
        "root.everything",
        "sign-in:codex:ada@example.com",
        "sign-in:other-harness:ada@example.com",
      ],
      capacity: { workspaces: 1 },
    });
    expect(parsed.capabilities).toEqual([
      "volumes",
      "sign-in:codex:ada@example.com",
    ]);
  });
});
