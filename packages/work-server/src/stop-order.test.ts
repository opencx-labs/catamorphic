import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createWorkServer } from "./server.js";
import { testServerOptions } from "./test-support.js";

/**
 * A stopping server leaves its turns first (ADR 0367): they are handed
 * back or settled, and the model calls it took finish, while its listener
 * still answers the workers their runners are on and the sandboxes' model
 * calls, and while its database is open. Only then does it stop listening.
 * The order is the server's own, not the order its parts were built in.
 */

it("leaves its turns while it still answers, and only then stops listening", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "work-stop-order-"));
  const server = await createWorkServer(
    testServerOptions({
      dataDir: dir,
      env: {
        WORK_OPERATOR_SECRET: "stop-order-operator-secret-with-32-chars",
        WORK_FAKE_AGENT: "1",
        PATH: process.env.PATH,
      },
    }),
  );
  try {
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    const address = server.app.server.address();
    if (!address || typeof address === "string")
      throw new Error("The server is not listening on a port");
    const health = `http://127.0.0.1:${address.port}/healthz`;
    const { core } = server.catamorphic;
    const sessions = core.agentSessions;
    if (!sessions) throw new Error("The server runs no agent sessions");
    const order: string[] = [];
    /** What a worker's poll or a sandbox's model call would find now. */
    const serving = async () => {
      const answered = await fetch(health);
      await core.db.selectFrom("agent_turns").select("id").limit(1).execute();
      return `listener ${answered.status}, database open`;
    };
    const stopTurns = sessions.stopLocalTurns.bind(sessions);
    vi.spyOn(sessions, "stopLocalTurns").mockImplementation(async (input) => {
      order.push(`turns leave: ${await serving()}`);
      await stopTurns(input);
      order.push(`turns left: ${await serving()}`);
    });
    const gateway = core.modelGateway;
    if (gateway) {
      const stopGateway = gateway.stop.bind(gateway);
      vi.spyOn(gateway, "stop").mockImplementation(async (input) => {
        order.push(`model calls finish: ${await serving()}`);
        await stopGateway(input);
      });
    }
    await server.shutdown();
    expect(order.filter((step) => step.startsWith("turns"))).toEqual([
      "turns leave: listener 200, database open",
      "turns left: listener 200, database open",
    ]);
    if (gateway)
      expect(order).toContain(
        "model calls finish: listener 200, database open",
      );
    // And then it stopped listening.
    await expect(fetch(health)).rejects.toThrow();
  } finally {
    await server.shutdown().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 60_000);
