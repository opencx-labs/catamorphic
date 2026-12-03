import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DB } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { FsBackend, ProjectManager } from "@catamorphic/git";
import type {
  EnvironmentProvider,
  EnvironmentRuntimeBinding,
  EnvironmentUnfit,
} from "@catamorphic/sandbox";
import { PROJECT_MANIFEST_PATH } from "@catamorphic/workflow/project-layout";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Identity } from "../identity.js";
import {
  AgentSessionsService,
  AgentTurnUnsettledError,
} from "../services/agent-sessions-service.js";
import { projectChatIdentity } from "../services/chat-delivery.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import {
  EnvironmentIncompatibleError,
  ExecutionEnvironmentsService,
  NoCompatibleEnvironmentError,
} from "../services/execution-environments-service.js";
import { PlacementWaitsService } from "../services/placement-waits.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import { WorkWakeups } from "../services/work-wakeups.js";
import { EnvironmentCapacityError } from "../services/worker-capacity.js";
import { RecordingAdapter } from "./recording-adapter.js";

const pglite = new PGlite({ extensions: { pgcrypto } });
const schema = "catamorphic_placement_waits";
const db = new Kysely<DB>({
  dialect: new PGliteDialect({ pglite }),
  plugins: [new WithSchemaPlugin(schema)],
});
const tenantId = "11111111-1111-4111-8111-111111111111";
const alice: Identity = { tenantId, externalUserId: "alice" };

const binding: EnvironmentRuntimeBinding = {
  descriptor: {
    id: "machine",
    label: "Machine",
    trust: "local",
    isolation: "sandbox",
    workloads: ["agent"],
    agentTopologies: ["native"],
    capabilities: ["review.tools"],
    resources: {},
  },
};

/** Why the machine online cannot run the work, as a host judged it. */
const unfit: EnvironmentUnfit = {
  machine: { id: "worker.review-1", label: "review-1" },
  machines: 1,
  reasons: [
    "It asks for 57,344 MB of memory and this machine offers 47,442 MB",
  ],
};

/**
 * The deployment's machines: one with room, all full, none online, one
 * online that can never run the work (`unfit`), or such a one on a host
 * that may still make one that fits (`unfit-for-now`).
 */
const machines = {
  state: "free" as "free" | "full" | "none" | "unfit" | "unfit-for-now",
};
const environmentProvider: EnvironmentProvider = {
  get: () => {
    if (machines.state === "full")
      return { kind: "full", machine: { id: "worker.review-1" } };
    if (machines.state === "none") return { kind: "absent" };
    if (machines.state === "unfit") return { kind: "incompatible", unfit };
    if (machines.state === "unfit-for-now") return { kind: "absent", unfit };
    return { kind: "placed", binding };
  },
};

/**
 * Work waits for a machine (ADR 0258): a chat no machine can take yet
 * waits where its Environment lets it, is admitted once one has room, and
 * its turn fails once it waited as long as it may.
 */
describe("chats waiting for a machine (ADR 0258)", () => {
  let tmpDir: string;
  let projectId: string;
  let projectManager: ProjectManager;
  let sessions: AgentSessionsService;
  let worker: { stop(): Promise<void> };
  const adapter = new RecordingAdapter();
  const allocations = new ExecutionAllocationsService(db);
  const wakeups = new WorkWakeups();
  let placementHints = 0;
  wakeups.subscribe("placement", () => {
    placementHints += 1;
  });

  const waitOf = (sessionId: string) =>
    db
      .selectFrom("placement_waits")
      .selectAll()
      .where("root_workload_id", "=", sessionId)
      .executeTakeFirst();
  const allocationOf = async (sessionId: string) =>
    (
      await db
        .selectFrom("agent_sessions")
        .select("allocation_id")
        .where("id", "=", sessionId)
        .executeTakeFirstOrThrow()
    ).allocation_id;
  const turnsOf = (sessionId: string) =>
    db
      .selectFrom("agent_turns")
      .select(["status", "error"])
      .where("session_id", "=", sessionId)
      .orderBy("ordinal")
      .execute();
  /** Its backoff over: the worker tries it at its next poll. */
  const retryNow = (sessionId: string) =>
    db
      .updateTable("placement_waits")
      .set({ retry_at: sql`now()` })
      .where("root_workload_id", "=", sessionId)
      .execute();
  /** The project's Environments: some let work wait, one may be gone. */
  async function setManifest(args: {
    withWaiting: boolean;
    withSpare?: boolean;
  }) {
    const waiting = { waitMinutes: args.withWaiting ? 30 : 0 };
    const repo = await projectManager.open(tenantId, projectId);
    try {
      await repo.writeFile(
        PROJECT_MANIFEST_PATH,
        JSON.stringify({
          environments: {
            default: { workloads: ["agent"] },
            review: {
              workloads: ["agent"],
              pool: { pool: "review" },
              requirements: { capabilities: ["review.tools"] },
              ...waiting,
            },
            ...(args.withSpare === false
              ? {}
              : { spare: { workloads: ["agent"], ...waiting } }),
          },
          defaultEnvironment: "default",
        }),
      );
      await repo.commit("Environments", {
        name: "Test",
        email: "test@example.com",
      });
    } finally {
      await repo.dispose();
    }
  }
  const send = (identity: Identity, sessionId: string, content: string) =>
    sessions.deliver(identity, projectId, sessionId, {
      content,
      author: { kind: "user", externalUserId: "alice" },
      mode: "queue",
    });

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "placement-waits-"));
    projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
    );
    const projects = new ProjectsService(db, projectManager, [], {
      seedFiles: {},
    });
    projectId = (await projects.create(alice, { name: "Reviews" })).id;
    await setManifest({ withWaiting: true });
    const agent = {
      id: "reviewer",
      harness: { placement: "host" as const, adapter, local: () => ({}) },
      topology: "native" as const,
    };
    sessions = new AgentSessionsService(db, {
      hostId: "placement-waits-host",
      projectManager,
      executionEnvironments: new ExecutionEnvironmentsService(
        new ProjectEnvironmentsService(db, projectManager),
        environmentProvider,
      ),
      executionAllocations: allocations,
      codingAgents: {
        defaultAgentId: () => agent.id,
        get: (id) => (id === agent.id ? agent : undefined),
        list: () => [agent],
      },
      nativeAgentCheckout: { resolve: () => ({ path: tmpDir, owned: false }) },
      wakeups,
    });
    worker = sessions.startWorker({
      resolveIdentity: async (args) =>
        args.externalUserId === "alice"
          ? alice
          : projectChatIdentity({ tenantId, projectId }),
      pollIntervalMs: 50,
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await sessions?.stopLocalTurns();
    await db.destroy();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("starts a project chat without a machine, and runs it once one has room", async () => {
    machines.state = "full";
    const project = projectChatIdentity({ tenantId, projectId });
    const chat = await sessions.chatForKey(project, projectId, {
      key: "pr-1",
      environment: "review",
    });
    expect(chat.sessionCreated).toBe(true);
    expect(await allocationOf(chat.sessionId)).toBeNull();
    // What a host scaling machines with demand reads.
    expect(await waitOf(chat.sessionId)).toMatchObject({
      project_id: projectId,
      workload_kind: "agent",
      environment_name: "review",
      pool: { pool: "review" },
      owner: null,
      requirements: { resources: {}, capabilities: ["review.tools"] },
      reason: "capacity",
    });
    await send(project, chat.sessionId, "Review it");
    await retryNow(chat.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await turnsOf(chat.sessionId)).map((turn) => turn.status)).toEqual([
      "queued",
    ]);
    // Tried again, it still waits, and backs off.
    const tried = await waitOf(chat.sessionId);
    expect(tried?.retry_at.getTime()).toBeGreaterThan(Date.now());

    machines.state = "free";
    await retryNow(chat.sessionId);
    await vi.waitFor(
      async () =>
        expect(
          (await turnsOf(chat.sessionId)).map((turn) => turn.status),
        ).toEqual(["completed"]),
      { timeout: 10_000 },
    );
    expect(await allocationOf(chat.sessionId)).not.toBeNull();
    expect(await waitOf(chat.sessionId)).toBeUndefined();
  }, 30_000);

  it("fails a new chat at once in an Environment that does not let work wait, and waits in the first that does", async () => {
    machines.state = "full";
    await expect(
      sessions.chatForKey(alice, projectId, {
        key: "pr-2",
        environment: "default",
      }),
    ).rejects.toBeInstanceOf(EnvironmentCapacityError);
    expect(
      await db
        .selectFrom("agent_sessions")
        .select("id")
        .where("chat_key", "=", "pr-2")
        .execute(),
    ).toEqual([]);
    // Named by none, it is placed in admission order: the default lets no
    // work wait, so it waits in the next that does.
    const chat = await sessions.chatForKey(alice, projectId, { key: "pr-2" });
    expect(await waitOf(chat.sessionId)).toMatchObject({
      environment_name: "review",
    });
    await sessions.close(alice, projectId, chat.sessionId);
    // With no Environment that lets work wait, it still fails.
    await setManifest({ withWaiting: false });
    try {
      await expect(
        sessions.chatForKey(alice, projectId, { key: "pr-2b" }),
      ).rejects.toBeInstanceOf(NoCompatibleEnvironmentError);
    } finally {
      await setManifest({ withWaiting: true });
    }
  });

  it("answers a message to a waiting chat at once with where it stands", async () => {
    machines.state = "full";
    const chat = await sessions.chatForKey(alice, projectId, {
      key: "pr-ask",
      environment: "review",
    });
    const started = Date.now();
    await expect(
      sessions.sendMessage(alice, projectId, chat.sessionId, "Are you there?"),
    ).rejects.toMatchObject({
      name: AgentTurnUnsettledError.name,
      state: "waiting",
    });
    expect(Date.now() - started).toBeLessThan(4_000);
    // The chat says why it is not running yet, to every surface (ADR 0346).
    const [state] = await sessions.states(alice, {
      sessions: [{ projectId, sessionId: chat.sessionId }],
      detail: true,
    });
    expect(state).toMatchObject({
      state: "working",
      turn: null,
      waiting: {
        reason: "capacity",
        message: "Waiting for a machine with room",
        environment: "review",
      },
    });
    expect(Date.parse(state?.waiting?.since ?? "")).toBeGreaterThan(0);
    await new PlacementWaitsService(db).setMachines({
      tenantId: alice.tenantId,
      machines: new Map([
        [chat.sessionId, { name: "review-1", state: "resuming" }],
      ]),
    });
    expect(
      await sessions.states(alice, {
        sessions: [{ projectId, sessionId: chat.sessionId }],
        detail: true,
      }),
    ).toEqual([
      expect.objectContaining({
        waiting: expect.objectContaining({
          machine: { name: "review-1", state: "resuming" },
          message: "Resuming machine review-1",
        }),
      }),
    ]);
    // Archived, its queued work is withdrawn and nothing of it waits.
    await sessions.archive(alice, projectId, chat.sessionId, {
      confirmStop: true,
    });
    expect(await waitOf(chat.sessionId)).toBeUndefined();
    expect((await turnsOf(chat.sessionId)).map((turn) => turn.status)).toEqual([
      "cancelled",
    ]);
  }, 30_000);

  it("hints that work began waiting, and not each time the wait is tried again", async () => {
    const wakeups = new WorkWakeups();
    let heard = 0;
    wakeups.subscribe("placement", () => {
      heard += 1;
    });
    const waits = new PlacementWaitsService(db, wakeups);
    const rootWorkloadId = "22222222-2222-4222-8222-222222222222";
    const record = () =>
      waits.record({
        tenantId,
        projectId,
        workloadKind: "workflow",
        rootWorkloadId,
        target: {
          environmentName: "review",
          reason: "capacity",
          pool: {},
          owner: null,
          key: null,
          requirements: { resources: {}, capabilities: [] },
          waitMinutes: 30,
        },
        limitMinutes: 30,
      });
    await record();
    expect(heard).toBe(1);
    // A retry refreshes the wait: nothing a plan reads changed.
    await record();
    await record();
    expect(heard).toBe(1);
    // A wait nobody tried for a while starts over, and is demand again.
    await db
      .updateTable("placement_waits")
      .set({ last_tried_at: sql`now() - interval '5 minutes'` })
      .where("root_workload_id", "=", rootWorkloadId)
      .execute();
    await record();
    expect(heard).toBe(2);
    // The hint comes with the write, inside the caller's transaction too.
    await waits.clear({ rootWorkloadIds: [rootWorkloadId] });
    await db.transaction().execute(async (transaction) => {
      await waits.record({
        tenantId,
        projectId,
        workloadKind: "workflow",
        rootWorkloadId,
        target: {
          environmentName: "review",
          reason: "unavailable",
          pool: {},
          owner: null,
          key: null,
          requirements: { resources: {}, capabilities: [] },
          waitMinutes: 30,
        },
        limitMinutes: null,
        transaction,
      });
      expect(heard).toBe(3);
    });
    await waits.clear({ rootWorkloadIds: [rootWorkloadId] });
  });

  it("hints that a chat began waiting, when it is created and when its turn finds no machine", async () => {
    machines.state = "full";
    const before = placementHints;
    const chat = await sessions.chatForKey(alice, projectId, {
      key: "pr-hint",
      environment: "review",
    });
    // Created with no machine: its wait is recorded with it.
    expect(placementHints).toBe(before + 1);
    await send(alice, chat.sessionId, "Review this");
    await retryNow(chat.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Its retries refresh the wait: no more hints.
    expect(placementHints).toBe(before + 1);
    // Forgotten and found waiting again by its queued turn: a hint.
    await db
      .deleteFrom("placement_waits")
      .where("root_workload_id", "=", chat.sessionId)
      .execute();
    await vi.waitFor(() => expect(placementHints).toBe(before + 2), {
      timeout: 5_000,
    });
    await sessions.archive(alice, projectId, chat.sessionId, {
      confirmStop: true,
    });
  }, 30_000);

  it("fails a waiting chat's turn when its Environment can no longer take it", async () => {
    machines.state = "full";
    const chat = await sessions.chatForKey(alice, projectId, {
      key: "pr-gone",
      environment: "spare",
    });
    await setManifest({ withWaiting: true, withSpare: false });
    try {
      await send(alice, chat.sessionId, "Still there?");
      await retryNow(chat.sessionId);
      await vi.waitFor(
        async () =>
          expect(
            (await turnsOf(chat.sessionId)).map((turn) => turn.status),
          ).toEqual(["failed"]),
        { timeout: 10_000 },
      );
      const [turn] = await turnsOf(chat.sessionId);
      expect(JSON.stringify(turn?.error)).toContain(
        "Environment 'spare' is not declared",
      );
      expect(await waitOf(chat.sessionId)).toBeUndefined();
    } finally {
      await setManifest({ withWaiting: true });
    }
  }, 30_000);

  it("fails the turn once the chat waited as long as its Environment allows", async () => {
    machines.state = "none";
    const chat = await sessions.chatForKey(alice, projectId, {
      key: "pr-3",
      environment: "review",
    });
    expect(await waitOf(chat.sessionId)).toMatchObject({
      owner: "alice",
      reason: "unavailable",
    });
    const limit = await waitOf(chat.sessionId);
    expect(
      (limit?.expires_at?.getTime() ?? 0) -
        (limit?.waiting_since.getTime() ?? 0),
    ).toBe(30 * 60_000);
    await send(alice, chat.sessionId, "First");
    await send(alice, chat.sessionId, "Second");
    await db
      .updateTable("placement_waits")
      .set({
        waiting_since: sql`now() - interval '31 minutes'`,
        expires_at: sql`now() - interval '1 minute'`,
        retry_at: sql`now()`,
      })
      .where("root_workload_id", "=", chat.sessionId)
      .execute();
    await vi.waitFor(
      async () =>
        expect(
          (await turnsOf(chat.sessionId)).map((turn) => turn.status),
        ).toEqual(["failed", "failed"]),
      { timeout: 10_000 },
    );
    const [turn] = await turnsOf(chat.sessionId);
    expect(JSON.stringify(turn?.error)).toContain(
      "No machine for Environment 'review' came online for this chat within 30 minutes",
    );
    // Nothing of it is queued, so nothing of it waits.
    await vi.waitFor(async () =>
      expect(await waitOf(chat.sessionId)).toBeUndefined(),
    );
    expect(
      adapter.attempts.some((attempt) => attempt.sessionId === chat.sessionId),
    ).toBe(false);

    // The next message waits again, from now.
    await send(alice, chat.sessionId, "Third");
    await vi.waitFor(async () =>
      expect(await waitOf(chat.sessionId)).toMatchObject({
        reason: "unavailable",
      }),
    );
    const again = await waitOf(chat.sessionId);
    expect(again?.waiting_since.getTime()).toBeGreaterThan(Date.now() - 60_000);
    await sessions.close(alice, projectId, chat.sessionId);
    expect(await waitOf(chat.sessionId)).toBeUndefined();
  }, 30_000);

  it("keeps a chat whose workspace was given back waiting, and fails it after the wait", async () => {
    machines.state = "free";
    const chat = await sessions.chatForKey(alice, projectId, {
      key: "pr-4",
      environment: "review",
    });
    const allocationId = (await allocationOf(chat.sessionId)) ?? "";
    await allocations.release({
      identity: alice,
      allocationId,
      reason: "idle",
    });
    machines.state = "full";
    await send(alice, chat.sessionId, "Again");
    await vi.waitFor(async () =>
      expect(await waitOf(chat.sessionId)).toMatchObject({
        reason: "capacity",
        environment_name: "review",
      }),
    );
    expect(await allocationOf(chat.sessionId)).toBe(allocationId);
    await db
      .updateTable("placement_waits")
      .set({ expires_at: sql`now()`, retry_at: sql`now()` })
      .where("root_workload_id", "=", chat.sessionId)
      .execute();
    await vi.waitFor(
      async () =>
        expect(
          (await turnsOf(chat.sessionId)).map((turn) => turn.status),
        ).toEqual(["failed"]),
      { timeout: 10_000 },
    );
    const [turn] = await turnsOf(chat.sessionId);
    expect(JSON.stringify(turn?.error)).toContain("had room for this chat");
  }, 30_000);

  it("keeps a released chat in an Environment without a wait limit waiting as long as it is queued", async () => {
    machines.state = "free";
    const chat = await sessions.create(alice, projectId);
    await allocations.release({
      identity: alice,
      allocationId: chat.allocationId ?? "",
      reason: "idle",
    });
    machines.state = "full";
    await send(alice, chat.id, "Later");
    await vi.waitFor(async () =>
      expect(await waitOf(chat.id)).toMatchObject({
        environment_name: "default",
        expires_at: null,
      }),
    );
    machines.state = "free";
    await retryNow(chat.id);
    await vi.waitFor(
      async () =>
        expect((await turnsOf(chat.id)).map((turn) => turn.status)).toEqual([
          "completed",
        ]),
      { timeout: 10_000 },
    );
    expect(await waitOf(chat.id)).toBeUndefined();
  }, 30_000);

  /** What the judged machine lacks, as every refusal and wait says it. */
  const WHY =
    "'review-1', the only machine online and open to this work, cannot run it: It asks for 57,344 MB of memory and this machine offers 47,442 MB";

  it("fails work no online machine can ever run at once, saying why, and writes no wait (ADR 0369)", async () => {
    machines.state = "unfit";
    const waitsBefore = await db
      .selectFrom("placement_waits")
      .select("root_workload_id")
      .execute();
    // `review` lets work wait 30 minutes: there is nothing to wait for.
    const refused = await sessions
      .chatForKey(alice, projectId, { key: "pr-unfit", environment: "review" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(EnvironmentIncompatibleError);
    expect(refused).toMatchObject({
      message: `Environment 'review' cannot be placed: ${WHY}`,
      unfit: { machine: { id: "worker.review-1", label: "review-1" } },
    });
    expect(
      await db
        .selectFrom("agent_sessions")
        .select("id")
        .where("chat_key", "=", "pr-unfit")
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom("placement_waits")
        .select("root_workload_id")
        .execute(),
    ).toEqual(waitsBefore);
  });

  it("ends a wait with the reason once the machine that came cannot run the work (ADR 0369)", async () => {
    // No machine yet: a chat's own machine is made for its wait.
    machines.state = "none";
    const chat = await sessions.chatForKey(alice, projectId, {
      key: "pr-own-machine",
      environment: "review",
    });
    expect(await waitOf(chat.sessionId)).toMatchObject({
      reason: "unavailable",
      unfit: null,
    });
    await send(alice, chat.sessionId, "Review it");
    // Its machine enrolled, and is too small for it: the answer is known.
    machines.state = "unfit";
    await retryNow(chat.sessionId);
    await vi.waitFor(
      async () =>
        expect(
          (await turnsOf(chat.sessionId)).map((turn) => turn.status),
        ).toEqual(["failed"]),
      { timeout: 10_000 },
    );
    const [turn] = await turnsOf(chat.sessionId);
    expect(JSON.stringify(turn?.error)).toContain(
      `Environment 'review' cannot be placed: ${WHY}`,
    );
    expect(await waitOf(chat.sessionId)).toBeUndefined();
    await sessions.close(alice, projectId, chat.sessionId);
  }, 30_000);

  it("waits where a machine that fits may still come, saying why those online do not (ADR 0369)", async () => {
    machines.state = "unfit-for-now";
    const chat = await sessions.chatForKey(alice, projectId, {
      key: "pr-sized",
      environment: "review",
    });
    // What a host that sizes machines from waiting work reads is all
    // there, and why the machines online do not fit beside it.
    expect(await waitOf(chat.sessionId)).toMatchObject({
      environment_name: "review",
      pool: { pool: "review" },
      owner: "alice",
      requirements: { resources: {}, capabilities: ["review.tools"] },
      reason: "unavailable",
      unfit: WHY,
    });
    await send(alice, chat.sessionId, "Review it");
    const [state] = await sessions.states(alice, {
      sessions: [{ projectId, sessionId: chat.sessionId }],
      detail: true,
    });
    expect(state?.waiting).toMatchObject({
      reason: "unavailable",
      message: `Waiting for a machine that can run it: ${WHY}`,
    });
    // None came: the turn's failure says why, not only that none did.
    await db
      .updateTable("placement_waits")
      .set({
        waiting_since: sql`now() - interval '31 minutes'`,
        expires_at: sql`now() - interval '1 minute'`,
        retry_at: sql`now()`,
      })
      .where("root_workload_id", "=", chat.sessionId)
      .execute();
    await vi.waitFor(
      async () =>
        expect(
          (await turnsOf(chat.sessionId)).map((turn) => turn.status),
        ).toEqual(["failed"]),
      { timeout: 10_000 },
    );
    const [turn] = await turnsOf(chat.sessionId);
    expect(JSON.stringify(turn?.error)).toContain(
      `No machine that can run Environment 'review' came online for this chat within 30 minutes, so this turn did not run: ${WHY}.`,
    );
    await sessions.close(alice, projectId, chat.sessionId);
  }, 30_000);
});
