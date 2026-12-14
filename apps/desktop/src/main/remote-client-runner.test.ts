import { createPublicKey, type KeyObject } from "node:crypto";
import {
  generateExecutorKeyPair,
  RUNNER_FILE_TRANSFERS,
  SANDBOX_CAPABILITIES,
  type SandboxCapability,
  type SandboxProvider,
} from "@catamorphic/sandbox";
import {
  type ClientRunnerKeys,
  type ClientRunnerTransport,
  ReceiptRefusedError,
  ResultRejectedError,
  RunnerSessionEndedError,
} from "@catamorphic/server-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProfileConfigManager } from "./profile-config.js";
import { RemoteClientRunners } from "./remote-client-runner.js";

const started = vi.hoisted(
  () =>
    [] as Array<{
      onError?: (error: unknown) => void;
      transport: ClientRunnerTransport;
      keys: ClientRunnerKeys;
    }>,
);
vi.mock("@catamorphic/server-sdk", () => ({
  startClientRunner: (args: {
    onError?: (error: unknown) => void;
    transport: ClientRunnerTransport;
    keys: ClientRunnerKeys;
  }) => {
    started.push(args);
    return { stop: async () => {} };
  },
  ReceiptRefusedError: class extends Error {},
  ResultRejectedError: class extends Error {},
  RunnerSessionEndedError: class extends Error {},
}));

const link = {
  connectionId: "7d1c3f0e-4c1b-4a4e-9a51-2f6c9c1b0a11",
  serverUrl: "https://work.example.test/api",
  remoteProjectId: "remote-project",
};

/** The profile's runner key (ADR 0207). */
const KEYS = generateExecutorKeyPair();

function runners(
  linked: { current: boolean },
  capabilities: readonly SandboxCapability[] = [],
) {
  const profiles = {
    forProject: () => ({
      remoteProjects: {
        inspect: () => (linked.current ? { link } : null),
        accessToken: async () => "token",
      },
      runnerKey: { keyPair: () => KEYS },
    }),
  } as unknown as ProfileConfigManager;
  const provider = {
    workspaceRoot: "/workspace",
    processes: {},
    capabilities,
  } as unknown as SandboxProvider;
  return new RemoteClientRunners(profiles, provider);
}

describe("RemoteClientRunners", () => {
  const registrations: string[] = [];
  const bodies: unknown[] = [];
  let refuse = false;
  beforeEach(() => {
    refuse = false;
    vi.useFakeTimers();
    started.length = 0;
    registrations.length = 0;
    bodies.length = 0;
    vi.stubGlobal("fetch", async (request: Request) => {
      registrations.push(new URL(request.url).pathname);
      bodies.push(await request.clone().json());
      if (refuse)
        return Response.json({ error: "Not a member" }, { status: 403 });
      return Response.json({
        id: "5b3a0d8e-1f2c-4d3b-8e4f-6a7b8c9d0e1f",
        token: "0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
      });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("registers the profile's public key and opens operations with its private key", async () => {
    const machine = runners({ current: true });
    await machine.connect({ projectId: "local", environment: "laptop" });
    expect(bodies[0]).toMatchObject({
      id: link.connectionId,
      publicKey: KEYS.publicKey,
    });
    const keys = started[0]?.keys;
    expect(keys?.executor).toBe(`client:${link.connectionId}`);
    const [privateKey] = keys?.privateKeys() ?? [];
    const publicHalf = (key: KeyObject | string | undefined) =>
      key === undefined
        ? undefined
        : createPublicKey(key).export({ type: "spki", format: "der" });
    expect(publicHalf(privateKey)).toEqual(publicHalf(KEYS.privateKey));
    await machine.stop();
  });

  it("never offers to say which sandboxes carry a label, which a server of an earlier release refuses (ADR 0373)", async () => {
    const machine = runners({ current: true }, [
      SANDBOX_CAPABILITIES.volumes,
      SANDBOX_CAPABILITIES.sandboxesByLabel,
      SANDBOX_CAPABILITIES.preparedDeployments,
    ]);
    await machine.connect({ projectId: "local", environment: "laptop" });
    // And says its files move on transfer URLs (ADR 0375): a server
    // refuses a runner that does not.
    expect(bodies[0]).toMatchObject({
      capabilities: ["volumes", RUNNER_FILE_TRANSFERS],
    });
    await machine.stop();
  });

  it("reconnects this machine after the connection drops, until stopped", async () => {
    const linked = { current: true };
    const machine = runners(linked);
    await machine.connect({ projectId: "local", environment: "laptop" });
    expect(registrations).toEqual([
      "/api/projects/remote-project/client-runners",
    ]);

    started[0]?.onError?.(new Error("fetch failed"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(registrations).toHaveLength(2);
    expect(started).toHaveLength(2);

    await machine.stop();
    started[1]?.onError?.(new Error("fetch failed"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registrations).toHaveLength(2);
  });

  it("stops trying once the project is no longer linked", async () => {
    const linked = { current: true };
    const machine = runners(linked);
    await machine.connect({ projectId: "local", environment: "laptop" });
    linked.current = false;
    started[0]?.onError?.(new Error("fetch failed"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registrations).toHaveLength(1);
  });

  it("serves again after the computer wakes", async () => {
    const machine = runners({ current: true });
    await machine.connect({ projectId: "local", environment: "laptop" });
    await machine.stop();
    started[0]?.onError?.(new Error("fetch failed"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registrations).toHaveLength(1);
    machine.resume();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(registrations).toHaveLength(2);
  });

  it("ignores a runner's second failure once a newer runner took over", async () => {
    const machine = runners({ current: true });
    await machine.connect({ projectId: "local", environment: "laptop" });
    started[0]?.onError?.(new Error("renew failed"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(started).toHaveLength(2);
    started[0]?.onError?.(new Error("poll failed"));
    await vi.advanceTimersByTimeAsync(60_000);
    // The newer runner stays tracked: no further registration.
    expect(registrations).toHaveLength(2);
  });

  it("stops retrying once the server confirms it refuses this machine", async () => {
    const machine = runners({ current: true });
    await machine.connect({ projectId: "local", environment: "laptop" });
    refuse = true;
    started[0]?.onError?.(new Error("fetch failed"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(registrations).toHaveLength(2);
    // A replica's cached roles may be stale: the refusal is asked once more.
    await vi.advanceTimersByTimeAsync(16_001);
    expect(registrations).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(registrations).toHaveLength(3);
  });

  it("connects when a refusal clears once replicas' caches catch up", async () => {
    const machine = runners({ current: true });
    refuse = true;
    const connecting = machine.connect({
      projectId: "local",
      environment: "laptop",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(registrations).toHaveLength(1);
    refuse = false;
    await vi.advanceTimersByTimeAsync(16_001);
    await expect(connecting).resolves.toEqual({
      id: "7d1c3f0e-4c1b-4a4e-9a51-2f6c9c1b0a11",
    });
    expect(registrations).toHaveLength(2);
    expect(started).toHaveLength(1);
    await machine.stop();
  });

  it("stops waiting to confirm a refusal when the computer sleeps", async () => {
    const machine = runners({ current: true });
    refuse = true;
    const connecting = machine
      .connect({ projectId: "local", environment: "laptop" })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(registrations).toHaveLength(1);
    // Sleep does not wait out the confirmation window.
    await machine.stop();
    await expect(connecting).resolves.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registrations).toHaveLength(1);
    expect(started).toHaveLength(0);
  });

  it("serves the Environment asked for last, not one whose refusal it was confirming", async () => {
    const machine = runners({ current: true });
    refuse = true;
    const first = machine
      .connect({ projectId: "local", environment: "laptop" })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    refuse = false;
    const second = machine.connect({
      projectId: "local",
      environment: "desktop",
    });
    await vi.advanceTimersByTimeAsync(16_001);
    await expect(second).resolves.toEqual({
      id: "7d1c3f0e-4c1b-4a4e-9a51-2f6c9c1b0a11",
    });
    await expect(first).resolves.toBeInstanceOf(Error);
    // One refused registration for laptop, then desktop's; the laptop
    // confirmation never registers again.
    expect(registrations).toHaveLength(2);
    expect(started).toHaveLength(1);
    await machine.stop();
  });

  it("tells the runner which answers end its session and which to retry", async () => {
    const machine = runners({ current: true });
    await machine.connect({ projectId: "local", environment: "laptop" });
    const transport = started[0]?.transport;
    if (!transport) throw new Error("No runner started");
    const answer = (status: number) =>
      vi.stubGlobal("fetch", async () =>
        Response.json({ error: `answered ${status}` }, { status }),
      );
    const poll = () =>
      transport.poll({
        pollId: "8f0c7c1e-2b1a-4e5d-9c3f-0a1b2c3d4e5f",
        max: 1,
        signal: new AbortController().signal,
      });
    const receipt = () => transport.complete({ jobId: "job", response: null });

    answer(502);
    await expect(poll()).rejects.not.toBeInstanceOf(RunnerSessionEndedError);
    answer(409);
    await expect(poll()).rejects.toBeInstanceOf(RunnerSessionEndedError);
    answer(403);
    await expect(poll()).rejects.toBeInstanceOf(RunnerSessionEndedError);
    answer(503);
    await expect(receipt()).rejects.not.toBeInstanceOf(ReceiptRefusedError);
    answer(409);
    await expect(receipt()).rejects.toBeInstanceOf(ReceiptRefusedError);
    answer(413);
    await expect(receipt()).rejects.toBeInstanceOf(ResultRejectedError);
    await machine.stop();
  });
});
