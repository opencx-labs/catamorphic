import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type Identity,
  releaseReplicaClaim,
  takeReplicaClaim,
} from "@catamorphic/core";
import { WORKFLOW_PACKAGE_VERSION } from "@catamorphic/workflow";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import type {
  DesiredMachine,
  MachinePlanFacts,
  MachinesHook,
} from "../machines/contract.js";
import {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "../server.js";
import {
  createTestDatabase,
  enqueue as enqueueMessage,
  oauthAccessToken,
  testExecutionSettings,
  testServerOptions,
} from "../test-support.js";
import { MachineStore } from "./machine-store.js";
import { SignInStore } from "./sign-in-store.js";
import { startWorkWorker } from "./worker-runtime.js";

/*
 * Every lost machine recovers (ADRs 0348, 0349), and machines stop and
 * resume (ADR 0350), end to end on network Postgres with real workers
 * running local processes, a machines hook whose plan a test writes, and a
 * fake platform. Nothing here asks the server to act: its own timers plan,
 * detect a loss, retire the machine's work, replace it and continue its
 * chats. The operator API is used to set up, to read status, and where a
 * test is about an operator's own action (a revoke, a disable).
 */

/** The runner's internal words, which no chat may ever show. */
const SANDBOX_UNKNOWN_ERROR =
  "Sandbox does not belong to this runner connection";

const OPERATOR_SECRET = "loss-test-operator-secret-with-32-characters";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type Plan = (
  facts: MachinePlanFacts,
) => readonly DesiredMachine[] | Promise<readonly DesiredMachine[]>;
type Worker = Awaited<ReturnType<typeof startWorkWorker>>;

interface PlatformEvent {
  kind: "create" | "destroy" | "stop" | "start";
  name: string;
  /** A create's enrollment code and idempotency key. */
  code?: string;
  key?: string;
}

/** A server, a member with a project, and a platform that records calls. */
async function fleet(run: (fleet: Fleet) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "work-loss-"));
  const database = await createTestDatabase("work_loss");
  const workers: Worker[] = [];
  const platform: PlatformEvent[] = [];
  // The host's policy is code: each test writes the plan it is about.
  const policy: { plan: Plan } = { plan: () => [] };
  const refs = new Map<string, string>();
  // What the platform says of a machine, where a test says; else unknown.
  const states = new Map<string, "running" | "stopped" | "gone">();
  const hook: MachinesHook = {
    plan: async (facts) => policy.plan(facts),
    create: async ({ name, enrollment }) => {
      // Idempotent by key, as a platform's idempotency token makes it.
      const known = refs.get(enrollment.idempotencyKey);
      if (known) return { ref: known };
      platform.push({
        kind: "create",
        name,
        code: enrollment.code,
        key: enrollment.idempotencyKey,
      });
      const ref = `vm-${name}-${platform.length}`;
      refs.set(enrollment.idempotencyKey, ref);
      return { ref };
    },
    destroy: async ({ name }) => {
      platform.push({ kind: "destroy", name });
      return { done: true };
    },
    stop: async ({ name }) => {
      platform.push({ kind: "stop", name });
      return { done: true };
    },
    start: async ({ name }) => {
      platform.push({ kind: "start", name });
      return { done: true };
    },
    describe: async ({ name }) => ({ state: states.get(name) ?? "unknown" }),
  };
  let server: WorkServer | undefined;
  try {
    server = await createWorkServer({
      ...testServerOptions({
        dataDir: path.join(root, "control-plane"),
        publicBases: ["https://loss.example.test"],
        env: {
          DATABASE_URL: database.url,
          WORK_SECRET: "loss-test-secret-with-at-least-32-characters-ok",
          WORK_OPERATOR_SECRET: OPERATOR_SECRET,
          WORK_VAULT_KEY: Buffer.alloc(32, 9).toString("base64"),
          WORK_CONTROL_PLANE_WORKLOADS: "workflow",
          WORK_FAKE_AGENT: "1",
          PATH: process.env.PATH,
        },
      }),
      hooks: { machines: hook },
    });
    const live = server;
    await live.app.listen({ port: 0, host: "127.0.0.1" });
    const address = live.app.server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    const origin = `http://127.0.0.1:${address.port}`;
    const core = live.catamorphic.core;
    const db = core.db;
    const sessions = core.agentSessions;
    if (!sessions) throw new Error("Agent sessions are not configured");

    const account = await live.workAuth.createLocalUser({
      username: "ada",
      name: "Ada",
      password: "correct horse battery staple",
      email: "ada@example.com",
    });
    const owner: Identity = {
      tenantId: SERVER_TENANT_ID,
      externalUserId: account.id,
    };
    const project = await core.projects.create(owner, { name: "Loss" });
    const environment = (pool: Record<string, string>) => ({
      pool,
      workloads: ["agent"],
    });
    const deployed = await core.deployment.deploy(
      SERVER_TENANT_ID,
      project.id,
      owner.externalUserId,
      {
        message: "Run agents on machines of each kind",
        files: {
          ".work/project.json": JSON.stringify({
            environments: {
              desk: environment({ class: "desk" }),
              burst: environment({ class: "burst" }),
              bench: environment({ pool: "bench" }),
              // A desk whose workspaces have a setup to run (ADR 0361).
              kept: {
                ...environment({ class: "desk" }),
                setup: { command: "echo set up" },
              },
              // Where a member's own sign-in may be made (ADR 0363).
              own: {
                ...environment({ class: "desk" }),
                personalCredentials: true,
              },
              // More than a desk offers: memory its sandboxes cannot limit.
              big: {
                ...environment({ class: "desk" }),
                requirements: { resources: { memoryMb: 57_344 } },
              },
            },
            defaultEnvironment: "desk",
          }),
          ".work/roles/member.json": JSON.stringify({
            version: 1,
            name: "Member",
            agents: ["*"],
            environments: ["desk", "burst", "bench", "kept", "own", "big"],
          }),
        },
      },
    );
    expect(deployed.status, JSON.stringify(deployed)).toBe("deployed");
    await core.memberships.grant({
      identity: owner,
      projectId: project.id,
      externalUserId: owner.externalUserId,
      roles: ["member"],
    });
    const member = await core.memberships.identityFor({
      ...owner,
      projectId: project.id,
    });
    if (!member) throw new Error("Membership missing");

    const operator = async (
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: string,
      payload?: unknown,
    ) => {
      const response = await live.operatorApp.inject({
        method,
        url: `/_work/operator${url}`,
        headers: {
          authorization: `Bearer ${OPERATOR_SECRET}`,
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
      expect(response.statusCode, response.body).toBeLessThan(300);
      return response.json();
    };

    await run({
      root,
      server: live,
      db,
      platform,
      states,
      projectId: project.id,
      userId: account.id,
      plan: async (next) => {
        policy.plan = next;
        await operator("POST", "/machines/plan");
      },
      operator,
      worker: async ({ name, code, dir, path: searchPath }) => {
        const state = { down: false };
        const log: string[] = [];
        const fetchThrough: Fetch = async (input, init) => {
          if (state.down) throw new TypeError("fetch failed: host is down");
          return globalThis.fetch(input, init);
        };
        const dataDir = dir ?? path.join(root, `${name}-${workers.length}`);
        const worker = await startWorkWorker({
          controlPlaneUrl: origin,
          dataDir,
          ...(code ? { enrollmentCode: code } : {}),
          execution: testExecutionSettings({
            PATH: searchPath ?? process.env.PATH,
            WORK_MAX_WORKSPACES: "4",
          }),
          fetch: fetchThrough,
          log: (line) => log.push(line),
        });
        workers.push(worker);
        // Until the listing says it serves. A connecting worker's lease is
        // written before its machine leaves `starting`, in separate
        // statements, so a live lease does not yet mean a serving machine.
        await expect
          .poll(async () => listed(await operator("GET", "/workers"), name), {
            timeout: 30_000,
            interval: 100,
          })
          .toMatchObject({ connected: true });
        return {
          dataDir,
          log,
          unplug: () => {
            state.down = true;
          },
          plug: () => {
            state.down = false;
          },
          /** The machine is gone: its process, and its disk with it. */
          terminate: async () => {
            state.down = true;
            await worker.stop();
            await fs.rm(dataDir, { recursive: true, force: true });
          },
          stop: () => worker.stop(),
        };
      },
      unseen: async ({ name, minutes }) => {
        await sql`
          UPDATE worker_nodes SET lease_expires_at = now() - interval '1 second'
          WHERE id = ${`worker.${name}`}
        `.execute(db);
        await sql`
          UPDATE work_workers
          SET last_seen_at = now() - make_interval(secs => ${minutes * 60})
          WHERE name = ${name}
        `.execute(db);
      },
      chat: async (environmentName) =>
        (
          await sessions.create(member, project.id, {
            environment: environmentName,
          })
        ).id,
      send: (sessionId, text) =>
        enqueueMessage({
          sessions,
          identity: member,
          projectId: project.id,
          sessionId,
          text,
        }),
      settled: async (turnId, timeout = 90_000) => {
        await expect
          .poll(
            async () =>
              (
                await db
                  .selectFrom("agent_turns")
                  .select("status")
                  .where("id", "=", turnId)
                  .executeTakeFirstOrThrow()
              ).status,
            { timeout, interval: 250 },
          )
          .toMatch(/^(completed|failed|interrupted)$/);
        const turn = await db
          .selectFrom("agent_turns")
          .select(["status", sql<string | null>`error->>'message'`.as("error")])
          .where("id", "=", turnId)
          .executeTakeFirstOrThrow();
        const reply = await db
          .selectFrom("agent_items")
          .select("text")
          .where("turn_id", "=", turnId)
          .where("kind", "=", "assistant_message")
          .orderBy("position", "desc")
          .executeTakeFirst();
        return {
          status: turn.status,
          content: reply?.text ?? turn.error ?? "",
        };
      },
      releaseIdle: () =>
        sessions.releaseIdleWorkspaces({
          now: new Date(Date.now() + 60 * 60_000),
        }),
      close: async (sessionId) => {
        await sessions.close(member, project.id, sessionId);
      },
      phases: async (turnId) => {
        const attempts = await db
          .selectFrom("agent_turn_attempts")
          .select("phases")
          .where("turn_id", "=", turnId)
          .execute();
        return attempts.flatMap((attempt) =>
          Array.isArray(attempt.phases)
            ? attempt.phases.flatMap((entry: unknown) =>
                typeof entry === "object" &&
                entry !== null &&
                "phase" in entry &&
                typeof entry.phase === "string"
                  ? [entry.phase]
                  : [],
              )
            : [],
        );
      },
      allocations: (sessionId) =>
        db
          .selectFrom("execution_allocations")
          .select([
            "id",
            "status",
            "release_reason",
            "worker_node_id",
            "sandbox_provider_id",
            sql<boolean>`capacity_released_at IS NOT NULL`.as("freed"),
          ])
          .where("root_workload_id", "=", sessionId)
          .orderBy("created_at")
          .execute(),
      record: async (sessionId) => {
        const [items, turns] = await Promise.all([
          db
            .selectFrom("agent_items")
            .select(["kind", "text"])
            .where("session_id", "=", sessionId)
            .execute(),
          db
            .selectFrom("agent_turns")
            .select(sql<string | null>`error->>'message'`.as("error"))
            .where("session_id", "=", sessionId)
            .execute(),
        ]);
        return {
          notices: items
            .filter((item) => item.kind === "notice")
            .map((item) => item.text),
          // Everything a person could read in the chat.
          words: [
            ...items.map((item) => item.text),
            ...turns.map((turn) => turn.error ?? ""),
          ].join("\n"),
        };
      },
    });
  } finally {
    for (const worker of workers.reverse()) await worker.stop().catch(() => {});
    await server?.shutdown();
    await fs.rm(root, { recursive: true, force: true });
    await database.drop();
  }
}

interface Fleet {
  root: string;
  server: WorkServer;
  db: WorkServer["catamorphic"]["core"]["db"];
  /** Every call the platform received, in order. */
  platform: PlatformEvent[];
  /** What the platform reports of a machine, by name; unknown when unset. */
  states: Map<string, "running" | "stopped" | "gone">;
  projectId: string;
  /** The member's account id: what `{ user }` names. */
  userId: string;
  /** Deploy the host's plan, and plan now. */
  plan(next: Plan): Promise<void>;
  operator(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
  ): Promise<Record<string, unknown>>;
  /** Start a worker process and wait until it serves. */
  worker(args: {
    name: string;
    code?: string;
    dir?: string;
    /** The machine's own `PATH`, where its CLIs are. */
    path?: string;
  }): Promise<{
    dataDir: string;
    log: string[];
    unplug(): void;
    plug(): void;
    terminate(): Promise<void>;
    stop(): Promise<void>;
  }>;
  /** Move the clock: the machine's lease lapsed, unseen for `minutes`. */
  unseen(args: { name: string; minutes: number }): Promise<void>;
  chat(environment: string): Promise<string>;
  send(sessionId: string, text: string): Promise<string>;
  settled(
    turnId: string,
    timeout?: number,
  ): Promise<{ status: string; content: string }>;
  releaseIdle(): Promise<number>;
  /** The member closes the chat. */
  close(sessionId: string): Promise<void>;
  /** The phases every attempt of a turn recorded (ADR 0354). */
  phases(turnId: string): Promise<string[]>;
  allocations(sessionId: string): Promise<
    Array<{
      id: string;
      status: string;
      release_reason: string | null;
      worker_node_id: string | null;
      sandbox_provider_id: string | null;
      freed: boolean;
    }>
  >;
  record(sessionId: string): Promise<{ notices: string[]; words: string }>;
}

const REBUILT =
  /was lost\. This chat's workspace was rebuilt from its last save\. Work done after that save is gone\./;

/** The platform's creates so far. */
const creates = (platform: readonly PlatformEvent[]) =>
  platform.filter((event) => event.kind === "create");

/** One worker's row in the operator's listing. */
async function workerRow(fleet: Fleet, name: string) {
  return listed(await fleet.operator("GET", "/workers"), name);
}

/** One worker's row in the operator's listing. */
function listed(listing: Record<string, unknown>, name: string) {
  const rows = Array.isArray(listing.workers) ? listing.workers : [];
  return rows.find(
    (
      row,
    ): row is {
      name: string;
      state: string;
      connected: boolean;
      managed: boolean;
      reason: string | null;
      notice: string | null;
    } => typeof row === "object" && row !== null && row.name === name,
  );
}

/** A chat's workspace Allocations, newest last, as the database has them. */
type AllocationRow = Awaited<ReturnType<Fleet["allocations"]>>[number];

it.skipIf(!process.env.DATABASE_URL)(
  "a connecting worker holds a live lease before its machine is listed as serving, and a started worker is one that serves",
  () =>
    fleet(async (fleet) => {
      const name = "desk-ada";
      await fleet.plan(() => [
        { name, for: [{ user: fleet.userId }], labels: { class: "desk" } },
      ]);
      const [create] = creates(fleet.platform);
      if (!create?.code) throw new Error("No worker enrollment");
      // Hold the machine at `starting` after its worker's lease is written.
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const setPhase = MachineStore.prototype.setPhase;
      const moved = vi
        .spyOn(MachineStore.prototype, "setPhase")
        .mockImplementation(async function (this: MachineStore, args) {
          if (args.phase === "running" && args.from?.includes("starting"))
            await held;
          return setPhase.call(this, args);
        });
      try {
        const started = fleet.worker({ name, code: create.code });
        await expect
          .poll(
            async () =>
              (
                await fleet.db
                  .selectFrom("worker_nodes")
                  .select("id")
                  .where("id", "=", `worker.${name}`)
                  .where("enabled", "=", true)
                  .where("lease_expires_at", ">", sql<Date>`now()`)
                  .executeTakeFirst()
              )?.id,
            { timeout: 30_000, interval: 100 },
          )
          .toBe(`worker.${name}`);
        // The lease is live and the machine has not left `starting`: what
        // a single read of the listing after the lease could see.
        expect(await workerRow(fleet, name)).toMatchObject({
          state: "starting",
          connected: false,
        });
        release();
        await started;
        expect(await workerRow(fleet, name)).toMatchObject({
          state: "serving",
          connected: true,
        });
      } finally {
        release();
        moved.mockRestore();
      }
    }),
  120_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "stops with a quiet chat's workspace saved and kept, and the next turn wakes it on the same machine and sandbox without checkout or setup",
  () =>
    fleet(async (fleet) => {
      const name = "desk-ada";
      const desk = {
        name,
        for: [{ user: fleet.userId }],
        labels: { class: "desk" },
      };
      const seen: { work: MachinePlanFacts["work"] } = { work: [] };
      await fleet.plan(() => [desk]);
      const [create] = creates(fleet.platform);
      if (!create?.code) throw new Error("No worker enrollment");
      const worker = await fleet.worker({ name, code: create.code });
      const credential = await fs.readFile(
        path.join(worker.dataDir, "worker-credential"),
      );
      const chat = await fleet.chat("kept");
      const first = await fleet.send(chat, "write-file note.txt kept-at-stop");
      expect((await fleet.settled(first)).status).toBe("completed");
      // A new workspace: made, checked out, set up.
      expect(await fleet.phases(first)).toEqual(
        expect.arrayContaining([
          "sandbox.create",
          "workspace.checkout",
          "setup.environment",
        ]),
      );
      const [placed] = await fleet.allocations(chat);
      if (!placed?.sandbox_provider_id) throw new Error("No sandbox");

      // A turn at work keeps the machine running, whatever the plan wants.
      const busy = await fleet.send(chat, "run sleep 6");
      await expect
        .poll(
          async () =>
            (
              await fleet.db
                .selectFrom("agent_turns")
                .select("status")
                .where("id", "=", busy)
                .executeTakeFirstOrThrow()
            ).status,
          { timeout: 30_000, interval: 100 },
        )
        .toBe("running");
      await fleet.plan((facts) => {
        seen.work = facts.work;
        return [
          {
            ...desk,
            state: facts.work.some((entry) => entry.user === fleet.userId)
              ? "running"
              : "stopped",
          },
        ];
      });
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "serving",
        quietSince: null,
        holding: { workspaces: 1, stopped: 0 },
        notice: expect.stringContaining("quiet"),
      });
      expect(fleet.platform.some((event) => event.kind === "stop")).toBe(false);
      expect((await fleet.settled(busy)).status).toBe("completed");

      // Quiet now: the machine stops with the workspace saved and kept.
      // Idle release is not what gave anything back.
      await expect
        .poll(async () => (await workerRow(fleet, name))?.state, {
          timeout: 60_000,
        })
        .toBe("stopped");
      expect(fleet.platform.filter((event) => event.kind === "stop")).toEqual([
        { kind: "stop", name },
      ]);
      expect(await fleet.allocations(chat)).toEqual([
        expect.objectContaining<Partial<AllocationRow>>({
          id: placed.id,
          status: "stopped",
          sandbox_provider_id: placed.sandbox_provider_id,
          freed: false,
        }),
      ]);
      expect(await workerRow(fleet, name)).toMatchObject({
        holding: { workspaces: 0, stopped: 1 },
        notice: null,
      });
      expect(await fleet.releaseIdle()).toBe(0);
      await worker.stop();

      // The next message waits for that machine by name, and the plan
      // resumes it.
      const waiting = await fleet.send(chat, "run cat note.txt");
      await expect
        .poll(
          async () =>
            await fleet.db
              .selectFrom("placement_waits")
              .select(["machine", "worker_node_id", "reason"])
              .where("root_workload_id", "=", chat)
              .executeTakeFirst(),
          { timeout: 30_000 },
        )
        .toEqual({
          machine: { name, state: "resuming" },
          worker_node_id: `worker.${name}`,
          reason: "unavailable",
        });
      expect(seen.work).toEqual([
        expect.objectContaining({
          id: chat,
          machine: name,
          reason: "unavailable",
          user: fleet.userId,
        }),
      ]);
      // The waiting turn has started the machine. From here the plan keeps it
      // running: once that turn settles the plan above would stop the machine
      // again, and the workspace read below could already be stopped anew.
      await fleet.plan(() => [desk]);

      const resumed = await fleet.worker({ name, dir: worker.dataDir });
      expect(
        await fs.readFile(path.join(resumed.dataDir, "worker-credential")),
      ).toEqual(credential);
      expect(await fleet.settled(waiting)).toEqual({
        status: "completed",
        content: expect.stringContaining("kept-at-stop"),
      });
      // The same workspace, woken: no new Allocation or sandbox, no
      // checkout, no restore, no setup.
      expect(await fleet.allocations(chat)).toEqual([
        expect.objectContaining<Partial<AllocationRow>>({
          id: placed.id,
          status: "active",
          sandbox_provider_id: placed.sandbox_provider_id,
        }),
      ]);
      const phases = await fleet.phases(waiting);
      for (const phase of [
        "sandbox.create",
        "workspace.checkout",
        "workspace.restore",
        "setup.environment",
      ])
        expect(phases).not.toContain(phase);
      expect(creates(fleet.platform)).toHaveLength(1);
      expect(fleet.platform.filter((event) => event.kind === "stop")).toEqual([
        { kind: "stop", name },
      ]);
      expect(
        await fleet.db
          .selectFrom("placement_waits")
          .select("root_workload_id")
          .where("root_workload_id", "=", chat)
          .executeTakeFirst(),
      ).toBeUndefined();
    }),
  180_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a stopped workspace is released when its chat closes and retired with its machine, and its chat continues from the save made at the stop",
  () =>
    fleet(async (fleet) => {
      const name = "desk-ada";
      const plan: { desk: "running" | "stopped" | "gone" } = {
        desk: "running",
      };
      const machines = () => [
        ...(plan.desk === "gone"
          ? []
          : [
              {
                name,
                for: [{ user: fleet.userId }],
                labels: { class: "desk" },
                state: plan.desk,
              },
            ]),
        ...(plan.desk === "gone"
          ? [
              {
                name: "desk-ada-next",
                for: [{ user: fleet.userId }],
                labels: { class: "desk" },
              },
            ]
          : []),
      ];
      await fleet.plan(machines);
      const [create] = creates(fleet.platform);
      if (!create?.code) throw new Error("No worker enrollment");
      const worker = await fleet.worker({ name, code: create.code });
      const closing = await fleet.chat("desk");
      const kept = await fleet.chat("desk");
      for (const [chat, text] of [
        [closing, "write-file a.txt closing"],
        [kept, "write-file b.txt saved-at-stop"],
      ] as const)
        expect((await fleet.settled(await fleet.send(chat, text))).status).toBe(
          "completed",
        );

      plan.desk = "stopped";
      await fleet.plan(machines);
      await expect
        .poll(async () => (await workerRow(fleet, name))?.state, {
          timeout: 60_000,
        })
        .toBe("stopped");
      await worker.stop();
      for (const chat of [closing, kept])
        expect(await fleet.allocations(chat)).toEqual([
          expect.objectContaining({ status: "stopped", freed: false }),
        ]);
      // Idle release leaves stopped workspaces alone.
      expect(await fleet.releaseIdle()).toBe(0);

      // Closing a chat releases its stopped workspace; its machine
      // destroys the sandbox when it serves again, or goes with it.
      await fleet.close(closing);
      expect(await fleet.allocations(closing)).toEqual([
        expect.objectContaining({ status: "released", freed: false }),
      ]);

      // The plan destroys the stopped machine: what it kept is retired.
      plan.desk = "gone";
      await fleet.plan(machines);
      await expect
        .poll(
          async () =>
            fleet.platform.some(
              (event) => event.kind === "destroy" && event.name === name,
            ),
          { timeout: 60_000 },
        )
        .toBe(true);
      expect(await fleet.allocations(kept)).toEqual([
        expect.objectContaining({
          status: "released",
          release_reason: "node_lost",
          freed: true,
        }),
      ]);
      expect(await fleet.allocations(closing)).toEqual([
        expect.objectContaining({ status: "released", freed: true }),
      ]);

      // Its chat continues from the save made when the machine stopped.
      const next = creates(fleet.platform).find(
        (event) => event.name === "desk-ada-next",
      );
      if (!next?.code) throw new Error("No replacement enrollment");
      await fleet.worker({ name: "desk-ada-next", code: next.code });
      expect(
        await fleet.settled(await fleet.send(kept, "run cat b.txt")),
      ).toEqual({
        status: "completed",
        content: expect.stringContaining("saved-at-stop"),
      });
    }),
  180_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a member's kept machine that is lost is retired, replaced under its name, and its chats continue from their last save",
  () =>
    fleet(async (fleet) => {
      const { platform } = fleet;
      // The host's whole policy: the member has a machine of their own.
      await fleet.plan(() => [
        {
          name: "desk-ada",
          for: [{ user: fleet.userId }],
          labels: { class: "desk" },
        },
      ]);
      await expect
        .poll(() => creates(platform).length, { timeout: 30_000 })
        .toBe(1);
      const [made] = creates(platform);
      if (!made?.code) throw new Error("No machine was created");
      const { name } = made;
      const first = await fleet.worker({ name, code: made.code });
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "serving",
        connected: true,
        managed: true,
      });

      // Two chats with saved work on the machine: one idle, one in the
      // middle of a turn with a message queued behind it.
      const idle = await fleet.chat("desk");
      const busy = await fleet.chat("desk");
      for (const [chat, text] of [
        [idle, "saved-idle"],
        [busy, "saved-busy"],
      ] as const) {
        const reply = await fleet.settled(
          await fleet.send(chat, `write-file note.txt ${text}`),
        );
        expect(reply.status, reply.content).toBe("completed");
      }
      const running = await fleet.send(busy, "run sleep 600");
      await expect
        .poll(
          async () =>
            (
              await fleet.db
                .selectFrom("agent_turns")
                .select("status")
                .where("id", "=", running)
                .executeTakeFirstOrThrow()
            ).status,
          { timeout: 30_000, interval: 100 },
        )
        .toBe("running");
      const queued = await fleet.send(busy, "run cat note.txt");
      const before = [
        ...(await fleet.allocations(idle)),
        ...(await fleet.allocations(busy)),
      ];
      expect(before).toHaveLength(2);
      for (const allocation of before)
        expect(allocation).toMatchObject({
          status: "active",
          worker_node_id: `worker.${name}`,
        });

      // The sequencer is held off, so each state can be read before the
      // server acts on it: what any replica does without a pass is seen
      // first, then the pass.
      const claim = {
        db: fleet.db,
        name: `machine-reconciler:${SERVER_TENANT_ID}`,
        holder: "machine-loss-test",
      };
      await expect
        .poll(() => takeReplicaClaim({ ...claim, ttlSeconds: 600 }), {
          timeout: 60_000,
        })
        .toBe(true);

      // The instance is terminated: no call, no disk.
      await first.terminate();
      await fleet.unseen({ name, minutes: 1 });
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "unreachable",
        connected: false,
      });

      // Past its loss limit (five minutes unless the plan says otherwise).
      await fleet.unseen({ name, minutes: 6 });
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "lost",
        connected: false,
      });

      // Its work is retired by the server's own maintenance: both
      // Allocations released as a lost machine's, their capacity freed.
      await expect
        .poll(
          async () => [
            ...(await fleet.allocations(idle)),
            ...(await fleet.allocations(busy)),
          ],
          { timeout: 60_000, interval: 500 },
        )
        .toEqual(
          before.map((allocation) =>
            expect.objectContaining({
              id: allocation.id,
              status: "released",
              release_reason: "node_lost",
              freed: true,
            }),
          ),
        );
      // The turn that was running ends saying which machine went, never
      // with the runner's internal words.
      const cut = await fleet.settled(running, 120_000);
      expect(cut.status, cut.content).toMatch(/^(failed|interrupted)$/);
      expect(cut.content).toContain(name);
      expect(cut.content).not.toContain(SANDBOX_UNKNOWN_ERROR);
      expect(platform.map((event) => event.kind)).toEqual(["create"]);

      // The pass: destroyed on its platform, then made again under a new
      // enrollment and idempotency key. Nobody asked for it.
      await releaseReplicaClaim(claim);
      await expect
        .poll(() => platform.map((event) => event.kind), {
          timeout: 120_000,
          interval: 500,
        })
        .toEqual(["create", "destroy", "create"]);
      const [, destroyed, remade] = platform;
      expect(destroyed).toMatchObject({ kind: "destroy", name });
      expect(remade).toMatchObject({ kind: "create", name });
      expect(remade?.key).not.toBe(made.key);
      expect(remade?.code).not.toBe(made.code);
      if (!remade?.code) throw new Error("No replacement was created");

      // The replacement enrolls under the same name and node, with nothing
      // of the old machine's on it.
      await fleet.worker({ name, code: remade.code });
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "serving",
        connected: true,
      });

      // The queued message runs there by itself, and a new one too, with
      // the saved work present.
      const resumed = await fleet.settled(queued, 120_000);
      expect(resumed.status, resumed.content).toBe("completed");
      expect(resumed.content).toContain("saved-busy");
      const next = await fleet.settled(
        await fleet.send(idle, "run cat note.txt"),
        120_000,
      );
      expect(next.status, next.content).toBe("completed");
      expect(next.content).toContain("saved-idle");
      for (const chat of [idle, busy]) {
        const allocations = await fleet.allocations(chat);
        expect(allocations.at(-1)).toMatchObject({
          status: "active",
          worker_node_id: `worker.${name}`,
        });
        expect(allocations).toHaveLength(2);
        const record = await fleet.record(chat);
        expect(
          record.notices.filter((text) => REBUILT.test(text)),
        ).toHaveLength(1);
        expect(record.notices.join("\n")).toContain(name);
        expect(record.words).not.toContain(SANDBOX_UNKNOWN_ERROR);
      }
      // One machine was ever asked of the platform at a time.
      expect(platform).toHaveLength(3);
    }),
  600_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a machine on demand that is lost is retired and destroyed, and waiting work gets a new one",
  () =>
    fleet(async (fleet) => {
      const { platform } = fleet;
      // A machine while work waits for one, kept while it serves work.
      await fleet.plan(({ work, machines }) => {
        const machine = machines.find((entry) => entry.name === "burst-1");
        const busy =
          machine !== undefined &&
          (machine.state === "starting" ||
            (machine.state === "serving" && machine.holding.workspaces > 0));
        const waiting = work.some((entry) => entry.pool.class === "burst");
        return busy || waiting
          ? [
              {
                name: "burst-1",
                for: [{ user: fleet.userId }],
                labels: { class: "burst" },
              },
            ]
          : [];
      });
      // Work waits, so a machine is made for it.
      const chat = await fleet.chat("burst");
      const saved = await fleet.send(chat, "write-file note.txt saved-burst");
      await expect
        .poll(() => creates(platform).length, { timeout: 60_000 })
        .toBe(1);
      const [made] = creates(platform);
      if (!made?.code) throw new Error("No machine was created");
      const { name } = made;
      const first = await fleet.worker({ name, code: made.code });
      const reply = await fleet.settled(saved, 120_000);
      expect(reply.status, reply.content).toBe("completed");
      const [held] = await fleet.allocations(chat);
      expect(held).toMatchObject({
        status: "active",
        worker_node_id: `worker.${name}`,
      });

      await first.terminate();
      await fleet.unseen({ name, minutes: 6 });
      await expect
        .poll(() => platform.map((event) => event.kind), {
          timeout: 120_000,
          interval: 500,
        })
        .toEqual(["create", "destroy"]);
      expect((await fleet.allocations(chat))[0]).toMatchObject({
        id: held?.id,
        status: "released",
        release_reason: "node_lost",
        freed: true,
      });

      // The next message waits for a machine, and gets a new one.
      const next = await fleet.send(chat, "run cat note.txt");
      await expect
        .poll(() => creates(platform).length, { timeout: 120_000 })
        .toBe(2);
      const remade = creates(platform)[1];
      if (!remade?.code) throw new Error("No replacement was created");
      expect(remade.name).toBe(name);
      expect(remade.key).not.toBe(made.key);
      await fleet.worker({ name, code: remade.code });
      const resumed = await fleet.settled(next, 120_000);
      expect(resumed.status, resumed.content).toBe("completed");
      expect(resumed.content).toContain("saved-burst");
      const record = await fleet.record(chat);
      expect(record.notices.filter((text) => REBUILT.test(text))).toHaveLength(
        1,
      );
      expect(record.words).not.toContain(SANDBOX_UNKNOWN_ERROR);
    }),
  600_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a worker revoked and enrolled again under its name starts with nothing of the old one, and its chats continue",
  () =>
    fleet(async (fleet) => {
      const enroll = async () => {
        const enrollment = await fleet.operator("POST", "/workers", {
          name: "bench",
          labels: { pool: "bench" },
          trusted: true,
        });
        if (typeof enrollment.code !== "string") throw new Error("No code");
        return enrollment.code;
      };
      const first = await fleet.worker({ name: "bench", code: await enroll() });
      const chat = await fleet.chat("bench");
      const saved = await fleet.settled(
        await fleet.send(chat, "write-file note.txt saved-bench"),
      );
      expect(saved.status, saved.content).toBe("completed");
      const [held] = await fleet.allocations(chat);
      expect(held).toMatchObject({
        status: "active",
        worker_node_id: "worker.bench",
      });

      // The operator revokes it: what it held is retired at once.
      await fleet.operator("DELETE", "/workers/bench");
      expect((await fleet.allocations(chat))[0]).toMatchObject({
        id: held?.id,
        status: "released",
        release_reason: "node_lost",
        freed: true,
      });
      await first.terminate();

      // A message sent meanwhile waits for a machine open to its owner.
      const next = await fleet.send(chat, "run cat note.txt");
      await fleet.worker({ name: "bench", code: await enroll() });
      const resumed = await fleet.settled(next, 120_000);
      expect(resumed.status, resumed.content).toBe("completed");
      expect(resumed.content).toContain("saved-bench");
      const allocations = await fleet.allocations(chat);
      expect(allocations).toHaveLength(2);
      expect(allocations[1]).toMatchObject({
        status: "active",
        worker_node_id: "worker.bench",
      });
      // The new machine holds one workspace, not the old one's too.
      const machines = await fleet.operator("GET", "/machines");
      const node = (Array.isArray(machines.machines) ? machines.machines : [])
        .filter(
          (row): row is { id: string; usage: { workspaces: number } } =>
            typeof row === "object" && row !== null && "usage" in row,
        )
        .find((row) => row.id === "worker.bench");
      expect(node?.usage.workspaces).toBe(1);
      const record = await fleet.record(chat);
      expect(record.notices.filter((text) => REBUILT.test(text))).toHaveLength(
        1,
      );
      expect(record.words).not.toContain(SANDBOX_UNKNOWN_ERROR);
    }),
  300_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a runner that no longer holds a chat's sandbox costs one retired Allocation, and the message runs",
  () =>
    fleet(async (fleet) => {
      const enrollment = await fleet.operator("POST", "/workers", {
        name: "bench",
        labels: { pool: "bench" },
        trusted: true,
      });
      if (typeof enrollment.code !== "string") throw new Error("No code");
      const first = await fleet.worker({
        name: "bench",
        code: enrollment.code,
      });
      const chat = await fleet.chat("bench");
      const saved = await fleet.settled(
        await fleet.send(chat, "write-file note.txt saved-typed"),
      );
      expect(saved.status, saved.content).toBe("completed");
      const [held] = await fleet.allocations(chat);

      // Its disk is replaced under it: the worker comes back with its
      // credential and no record of the sandboxes it made.
      await first.stop();
      await fs.rm(path.join(first.dataDir, "sandboxes.json"), { force: true });
      await fleet.worker({ name: "bench", dir: first.dataDir });

      const reply = await fleet.settled(
        await fleet.send(chat, "run cat note.txt"),
        120_000,
      );
      expect(reply.status, reply.content).toBe("completed");
      expect(reply.content).toContain("saved-typed");
      const allocations = await fleet.allocations(chat);
      expect(allocations).toHaveLength(2);
      expect(allocations[0]).toMatchObject({
        id: held?.id,
        status: "released",
        release_reason: "node_lost",
        freed: true,
      });
      expect(allocations[1]).toMatchObject({
        status: "active",
        worker_node_id: "worker.bench",
      });
      const record = await fleet.record(chat);
      expect(record.notices.filter((text) => REBUILT.test(text))).toHaveLength(
        1,
      );
      expect(record.words).not.toContain(SANDBOX_UNKNOWN_ERROR);
    }),
  300_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a hand-enrolled worker's long outage retires its work; back, it takes its chats again and drops the old sandboxes",
  () =>
    fleet(async (fleet) => {
      const enrollment = await fleet.operator("POST", "/workers", {
        name: "bench",
        labels: { pool: "bench" },
        trusted: true,
      });
      if (typeof enrollment.code !== "string") throw new Error("No code");
      const worker = await fleet.worker({
        name: "bench",
        code: enrollment.code,
      });
      const chat = await fleet.chat("bench");
      const saved = await fleet.settled(
        await fleet.send(chat, "write-file note.txt saved-outage"),
      );
      expect(saved.status, saved.content).toBe("completed");
      const [held] = await fleet.allocations(chat);
      if (!held?.sandbox_provider_id) throw new Error("No sandbox was made");
      const ownedSandboxes = async () =>
        JSON.parse(
          await fs.readFile(
            path.join(worker.dataDir, "sandboxes.json"),
            "utf8",
          ),
        ) as unknown;
      expect(await ownedSandboxes()).toContain(held.sandbox_provider_id);

      // The network between them goes for longer than the loss limit.
      worker.unplug();
      await fleet.unseen({ name: "bench", minutes: 6 });
      await expect
        .poll(async () => (await fleet.allocations(chat))[0], {
          timeout: 60_000,
          interval: 500,
        })
        .toMatchObject({
          id: held.id,
          status: "released",
          release_reason: "node_lost",
          freed: true,
        });
      // Nobody replaces a machine the hook did not make: it stays enrolled, lost.
      expect(await workerRow(fleet, "bench")).toMatchObject({
        state: "lost",
        connected: false,
        managed: false,
      });
      expect(fleet.platform).toEqual([]);

      // A message sent meanwhile waits: no machine open to its owner is up.
      const next = await fleet.send(chat, "run cat note.txt");
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(
        (
          await fleet.db
            .selectFrom("agent_turns")
            .select("status")
            .where("id", "=", next)
            .executeTakeFirstOrThrow()
        ).status,
      ).toMatch(/^(queued|preparing)$/);

      // It comes back with its disk: the chat runs there again from its
      // last save, and the sandbox whose Allocation is gone is removed.
      worker.plug();
      const resumed = await fleet.settled(next, 180_000);
      expect(resumed.status, resumed.content).toBe("completed");
      expect(resumed.content).toContain("saved-outage");
      await expect
        .poll(async () => (await fleet.allocations(chat))[0], {
          timeout: 60_000,
          interval: 500,
        })
        .toMatchObject({ id: held.id, sandbox_provider_id: null });
      expect(await ownedSandboxes()).not.toContain(held.sandbox_provider_id);
      expect(await workerRow(fleet, "bench")).toMatchObject({
        state: "serving",
        connected: true,
      });
      const record = await fleet.record(chat);
      expect(record.notices.filter((text) => REBUILT.test(text))).toHaveLength(
        1,
      );
      expect(record.words).not.toContain(SANDBOX_UNKNOWN_ERROR);
    }),
  300_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a sign-in begun on a member's stopped machine starts it, and begins there once it serves (ADR 0363)",
  () =>
    fleet(async (fleet) => {
      const name = "desk-ada";
      const desk = {
        name,
        for: [{ user: fleet.userId }],
        labels: { class: "desk" },
      };
      // The host's plan: the desk runs while its owner has waiting work.
      await fleet.plan(({ work }) => [
        {
          ...desk,
          state:
            work.length === 0 ||
            work.some((entry) => entry.user === fleet.userId)
              ? "running"
              : "stopped",
        },
      ]);
      const [create] = creates(fleet.platform);
      if (!create?.code) throw new Error("No worker enrollment");
      // The machine's own Codex: a login there runs it (no image).
      const bin = path.join(fleet.root, "bin");
      await fs.mkdir(bin, { recursive: true });
      await fs.copyFile(
        path.join(import.meta.dirname, "fake-codex-cli.ts"),
        path.join(bin, "codex"),
      );
      await fs.chmod(path.join(bin, "codex"), 0o755);
      const searchPath = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
      const worker = await fleet.worker({
        name,
        code: create.code,
        path: searchPath,
      });

      // Nothing waits for it: it stops.
      await fleet.plan(({ work }) => [
        {
          ...desk,
          state: work.some((entry) => entry.user === fleet.userId)
            ? "running"
            : "stopped",
        },
      ]);
      await expect
        .poll(async () => (await workerRow(fleet, name))?.state, {
          timeout: 30_000,
        })
        .toBe("stopped");
      await worker.stop();

      const token = await oauthAccessToken({
        app: fleet.server.app,
        username: "ada",
        password: "correct horse battery staple",
      });
      const begin = () =>
        fleet.server.app.inject({
          method: "POST",
          url: `/api/work/me/machines/worker.${name}/codex/sign-in`,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          payload: JSON.stringify({
            project: fleet.projectId,
            environment: "own",
          }),
        });
      const listed = await fleet.server.app.inject({
        method: "GET",
        url: `/api/work/me/machines?project=${fleet.projectId}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(listed.json().machines).toEqual([
        expect.objectContaining({
          id: `worker.${name}`,
          state: "stopped",
          environments: [{ name: "own", image: null }],
        }),
      ]);

      // Stopped: the sign-in waits for exactly this machine, which starts.
      const starting = await begin();
      expect(starting.statusCode, starting.body).toBe(202);
      expect(starting.json()).toEqual({ state: "starting" });
      const waits = await fleet.db
        .selectFrom("sign_in_waits")
        .select([
          "machine",
          "member",
          "harness",
          "environment_name",
          sql<boolean>`expires_at > now() + interval '9 minutes' AND expires_at <= now() + interval '10 minutes'`.as(
            "ten_minutes",
          ),
        ])
        .execute();
      expect(waits).toEqual([
        {
          machine: name,
          member: fleet.userId,
          harness: "codex",
          environment_name: "own",
          ten_minutes: true,
        },
      ]);
      // As the plan reads it: work for exactly that machine.
      const waiting = await new SignInStore({
        db: fleet.db,
        tenantId: SERVER_TENANT_ID,
      }).waiting();
      expect(waiting).toEqual([
        expect.objectContaining({
          kind: "sign-in",
          machine: name,
          user: fleet.userId,
          project: fleet.projectId,
          environment: "own",
        }),
      ]);
      await fleet.operator("POST", "/machines/plan");
      await expect
        .poll(
          () => fleet.platform.filter((event) => event.kind === "start").length,
          { timeout: 30_000 },
        )
        .toBe(1);

      // Serving again: the app begins once more, and the machine signs in.
      await fleet.worker({ name, dir: worker.dataDir, path: searchPath });
      const started = await begin();
      expect(started.statusCode, started.body).toBe(201);
      expect(started.json()).toMatchObject({ userCode: "TEST-12345" });
      expect(
        await fleet.db.selectFrom("sign_in_waits").select("id").execute(),
      ).toEqual([]);
      const cancelled = await fleet.server.app.inject({
        method: "DELETE",
        url: `/api/work/me/machines/worker.${name}/codex/sign-in/${started.json().attempt}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(cancelled.statusCode).toBe(200);
    }),
  150_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a machine someone stopped on its platform is started with its chat's workspace, not lost and made again (ADR 0369)",
  () =>
    fleet(async (fleet) => {
      const name = "desk-ada";
      const desk = {
        name,
        for: [{ user: fleet.userId }],
        labels: { class: "desk" },
      };
      await fleet.plan(() => [desk]);
      const [create] = creates(fleet.platform);
      if (!create?.code) throw new Error("No worker enrollment");
      const worker = await fleet.worker({ name, code: create.code });
      const chat = await fleet.chat("desk");
      const written = await fleet.settled(
        await fleet.send(chat, "write-file note.txt before-the-stop"),
      );
      expect(written.status, written.content).toBe("completed");
      const [placed] = await fleet.allocations(chat);
      if (!placed) throw new Error("No workspace");

      // Stopped by hand on the platform: its worker stops with it, its
      // disk stays, and Work did not ask for any of it.
      fleet.states.set(name, "stopped");
      await worker.stop();
      await fleet.unseen({ name, minutes: 1 });
      await fleet.operator("POST", "/machines/plan");
      // Not lost: its platform says stopped and the plan wants it running.
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "resuming",
        managed: true,
      });
      await expect
        .poll(() => fleet.platform.filter((event) => event.kind === "start"), {
          timeout: 30_000,
        })
        .toEqual([{ kind: "start", name }]);
      // Its chat's workspace is where it was, as after a reboot.
      expect(await fleet.allocations(chat)).toEqual([
        expect.objectContaining<Partial<AllocationRow>>({
          id: placed.id,
          status: "active",
          worker_node_id: `worker.${name}`,
        }),
      ]);

      // The platform starts it: the same worker connects from its disk.
      fleet.states.set(name, "running");
      await fleet.worker({ name, dir: worker.dataDir });
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "serving",
        connected: true,
      });
      expect(
        await fleet.settled(await fleet.send(chat, "run cat note.txt")),
      ).toEqual({
        status: "completed",
        content: expect.stringContaining("before-the-stop"),
      });
      expect(await fleet.allocations(chat)).toEqual([
        expect.objectContaining<Partial<AllocationRow>>({
          id: placed.id,
          status: "active",
        }),
      ]);
      // One machine, from first to last.
      expect(creates(fleet.platform)).toHaveLength(1);
      expect(
        fleet.platform.filter((event) => event.kind === "destroy"),
      ).toEqual([]);
    }),
  180_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a machine whose worker never connects is noticed with what to check, by its hello, and an operator's revoke makes it again (ADR 0369)",
  () =>
    fleet(async (fleet) => {
      const name = "desk-ada";
      const desk = {
        name,
        for: [{ user: fleet.userId }],
        labels: { class: "desk" },
      };
      const machine = () =>
        fleet.db
          .selectFrom("work_machines")
          .select([
            "phase",
            "notice",
            "hello_at",
            "unconnected_noted_at",
            "replaced_unconnected",
          ])
          .where("name", "=", name)
          .executeTakeFirstOrThrow();
      const hello = (code: string) =>
        fleet.server.app.inject({
          method: "POST",
          url: "/api/workers/hello",
          payload: { code },
        });
      /** Its platform made it this long ago. */
      const created = (minutes: number) =>
        sql`
          UPDATE work_machines
          SET phase_since = now() - make_interval(mins => ${minutes})
          WHERE name = ${name}
        `.execute(fleet.db);
      fleet.states.set(name, "running");
      await fleet.plan(() => [desk]);
      const [create] = creates(fleet.platform);
      if (!create?.code) throw new Error("No worker enrollment");

      // A code that is no machine's answers the same and records nothing.
      const stranger = await hello("wke_not-a-code-of-this-server");
      expect(stranger.statusCode).toBe(204);
      expect(stranger.body).toBe("");
      expect(await machine()).toMatchObject({ hello_at: null, notice: null });

      // Four minutes on, nothing is said: a healthy machine is this slow.
      await created(4);
      await fleet.operator("POST", "/machines/plan");
      expect(await machine()).toMatchObject({
        notice: null,
        unconnected_noted_at: null,
      });
      // Past five, with nothing from the machine: most likely no route.
      await created(6);
      await fleet.operator("POST", "/machines/plan");
      const silent = await machine();
      expect(silent.notice).toContain(
        "its worker has not connected. Nothing from it has reached this server.",
      );
      expect(silent.notice).toContain(
        "https://loss.example.test/api/workers/hello",
      );
      expect(silent.notice).toContain("Its platform reports it running.");
      expect(silent.unconnected_noted_at).not.toBeNull();
      // Said once: the next pass changes nothing.
      await fleet.operator("POST", "/machines/plan");
      expect(await machine()).toEqual(silent);

      // Its install's hello arrives: the route works, so the install is
      // what to look at. The code is not consumed.
      expect((await hello(create.code)).statusCode).toBe(204);
      const heard = await machine();
      expect(heard.hello_at).not.toBeNull();
      expect((await hello(create.code)).statusCode).toBe(204);
      expect((await machine()).hello_at).toEqual(heard.hello_at);
      await fleet.operator("POST", "/machines/plan");
      expect((await machine()).notice).toContain(
        "Its install reached this server at",
      );
      expect((await machine()).notice).toContain("the install is slow");
      expect(await workerRow(fleet, name)).toMatchObject({
        state: "starting",
        notice: expect.stringContaining("its worker has not connected"),
      });

      // The operator revokes it: it is destroyed and made again, and the
      // new one knows the one before it never connected.
      await fleet.operator("DELETE", `/workers/${name}`);
      await expect
        .poll(
          async () => {
            await fleet.operator("POST", "/machines/plan");
            return creates(fleet.platform).length;
          },
          { timeout: 30_000, interval: 250 },
        )
        .toBe(2);
      expect(
        fleet.platform.filter((event) => event.kind === "destroy"),
      ).toEqual([{ kind: "destroy", name }]);
      expect(await machine()).toMatchObject({
        phase: "starting",
        notice: null,
        hello_at: null,
        unconnected_noted_at: null,
        replaced_unconnected: 1,
      });
      // The old code enrolls nothing now; the new machine's connects, and
      // the count starts over.
      const next = creates(fleet.platform)[1];
      if (!next?.code) throw new Error("No second enrollment");
      expect(next.code).not.toBe(create.code);
      await fleet.worker({ name, code: next.code });
      expect(await machine()).toMatchObject({
        phase: "running",
        replaced_unconnected: 0,
      });
    }),
  180_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a chat its person's own machine can never run waits on a server that makes machines, and the plan's next pass reads what it needs (ADR 0369)",
  () =>
    fleet(async (fleet) => {
      const name = "desk-ada";
      const desk = {
        name,
        for: [{ user: fleet.userId }],
        labels: { class: "desk" },
      };
      const seen: { work: MachinePlanFacts["work"] } = { work: [] };
      await fleet.plan(() => [desk]);
      const [create] = creates(fleet.platform);
      if (!create?.code) throw new Error("No worker enrollment");
      await fleet.worker({ name, code: create.code });

      // Her desk is online and can never run `big`. It is her own machine,
      // not one made for this chat: the plan may make one that fits, so
      // the chat starts waiting instead of failing.
      const chat = await fleet.chat("big");
      const wait = await fleet.db
        .selectFrom("placement_waits")
        .select([
          "environment_name",
          "owner",
          "reason",
          "requirements",
          "unfit",
        ])
        .where("root_workload_id", "=", chat)
        .executeTakeFirstOrThrow();
      // The demand a plan sizes a machine from, and why the desk does not do.
      expect(wait).toMatchObject({
        environment_name: "big",
        owner: fleet.userId,
        reason: "unavailable",
        requirements: { resources: { memoryMb: 57_344 } },
      });
      expect(wait.unfit).toBe(
        `'${name}', the only machine online and open to this work, cannot run it: It sets memory (memoryMb), which this machine's sandboxes cannot limit`,
      );
      // A message for it is work with no machine: a pass that starts after
      // it waits reads it. A request for a pass joins one already running
      // on this replica (`WorkMachines.pass`), so a pass that read the facts
      // before the message was queued answers without the chat. Hold one
      // such pass to force that order, then ask until a pass begun after
      // the message has answered.
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      const before = fleet.plan(async (facts) => {
        seen.work = facts.work;
        entered = true;
        await held;
        return [desk];
      });
      await expect.poll(() => entered).toBe(true);
      expect(seen.work).toEqual([]);
      await fleet.send(chat, "run true");
      release();
      await before;
      await expect
        .poll(
          async () => {
            await fleet.plan((facts) => {
              seen.work = facts.work;
              return [desk];
            });
            return seen.work.map((work) => work.id);
          },
          { timeout: 30_000, interval: 250 },
        )
        .toEqual([chat]);
      expect(seen.work).toEqual([
        expect.objectContaining({
          id: chat,
          kind: "chat",
          user: fleet.userId,
          environment: "big",
          pool: { class: "desk" },
          reason: "unavailable",
          requirements: expect.objectContaining({
            resources: { memoryMb: 57_344 },
          }),
        }),
      ]);
      await fleet.close(chat);
    }),
  120_000,
);

it.skipIf(!process.env.DATABASE_URL)(
  "a workflow command waiting for a full worker asks for another before the first agent turn, until canceled",
  () =>
    fleet(async (fleet) => {
      const { core } = fleet.server.catamorphic;
      const identity = {
        tenantId: SERVER_TENANT_ID,
        externalUserId: fleet.userId,
      };
      const deployed = await core.deployment.deploy(
        SERVER_TENANT_ID,
        fleet.projectId,
        fleet.userId,
        {
          message: "Prepare a chat before its first turn",
          files: {
            ".work/project.json": JSON.stringify({
              defaultEnvironment: "main",
              environments: {
                main: { workloads: ["workflow"] },
                burst: { pool: { class: "burst" }, workloads: ["agent"] },
              },
            }),
            ".work/roles/member.json": JSON.stringify({
              version: 1,
              name: "Member",
              agents: ["*"],
              environments: ["main", "burst"],
            }),
            ".work/package.json": JSON.stringify({
              name: "prepare-test",
              private: true,
              workspaces: ["workflows"],
            }),
            ".work/workflows/package.json": JSON.stringify({
              name: "@prepare/workflows",
              private: true,
              type: "module",
              dependencies: {
                "@catamorphic/workflow": WORKFLOW_PACKAGE_VERSION,
              },
            }),
            ".work/workflows/src/prepare.ts": `import { defineWorkflow, type BoundaryContext } from "@catamorphic/workflow";
              /** @displayname Prepare a workspace */
              export const prepare = defineWorkflow(({ defineBoundary }) => ({
                controls: { cancel: true },
                steps: [
                  /** @displayname Prepare the checkout */
                  defineBoundary({
                    run: ({ input, host }: BoundaryContext<{ sessionId: string }>) =>
                      host["catamorphic.sessions"].exec({
                        sessionId: input.sessionId, in: "session", command: "git status",
                        idempotencyKey: "prepare",
                      }),
                  }),
                ],
              }));`,
          },
        },
      );
      expect(deployed.status, JSON.stringify(deployed)).toBe("deployed");
      const machine = (name: string) => ({
        name,
        for: [{ user: fleet.userId }],
        labels: { class: "burst" },
      });
      const first = machine("burst-1");
      const next = machine("burst-2");
      const seen: { work: MachinePlanFacts["work"] } = { work: [] };
      const plan = ({ work }: MachinePlanFacts) => {
        seen.work = work;
        return work.length ? [first, next] : [first];
      };
      await fleet.plan(plan);
      const [made] = creates(fleet.platform);
      if (!made?.code) throw new Error("No first worker enrollment");
      await fleet.worker({ name: first.name, code: made.code });
      // All four workspaces are occupied. Opening a fifth chat alone
      // requires no more machines. Its first command does.
      for (let held = 0; held < 4; held++) await fleet.chat("burst");
      const chat = await fleet.chat("burst");
      expect(await fleet.allocations(chat)).toEqual([]);
      const wait = await fleet.db
        .selectFrom("placement_waits")
        .select(["reason", "last_tried_at"])
        .where("root_workload_id", "=", chat)
        .executeTakeFirstOrThrow();
      expect(wait.reason).toBe("capacity");
      await fleet.plan(plan);
      expect(seen.work).toEqual([]);
      // The chat's wait still exists. Its command has to refresh that
      // same wait and wake the planner, even though this is no new row.
      const onPlacement = vi.fn();
      const unsubscribe = core.wakeups.subscribe("placement", onPlacement);
      const run = await core.runs.triggerProduction({
        identity,
        projectId: fleet.projectId,
        workflowName: "prepare",
        input: { sessionId: chat },
      });
      const status = () => core.runs.get({ identity, runId: run.id });
      await expect
        .poll(status, { timeout: 30_000 })
        .toMatchObject({ status: "waiting" });
      const refreshed = await fleet.db
        .selectFrom("placement_waits")
        .select("last_tried_at")
        .where("root_workload_id", "=", chat)
        .executeTakeFirstOrThrow();
      expect(refreshed.last_tried_at.getTime()).toBeGreaterThan(
        wait.last_tried_at.getTime(),
      );
      unsubscribe();
      expect(onPlacement).toHaveBeenCalled();
      expect(
        await fleet.db
          .selectFrom("agent_turns")
          .select("id")
          .where("session_id", "=", chat)
          .execute(),
      ).toEqual([]);
      await expect
        .poll(() => seen.work, { timeout: 5_000 })
        .toMatchObject([
          {
            id: chat,
            kind: "chat",
            user: fleet.userId,
            environment: "burst",
            pool: { class: "burst" },
            reason: "capacity",
          },
        ]);
      await expect
        .poll(() => creates(fleet.platform).map((e) => e.name), {
          timeout: 5_000,
        })
        .toEqual([first.name, next.name]);
      await core.runs.cancel({ identity, runId: run.id });
      await expect
        .poll(async () => {
          await fleet.plan(plan);
          return seen.work;
        })
        .toEqual([]);
    }),
  120_000,
);
