import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  orderedTurns,
  sessionStateFromSnapshot,
} from "@catamorphic/agent-protocol";
import type { DB, Json } from "@catamorphic/db";
import { migrateToLatest } from "@catamorphic/db";
import { FsBackend, ProjectManager } from "@catamorphic/git";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import type { EnvironmentRuntimeBinding } from "@catamorphic/sandbox";
import {
  cleanupTestResources,
  TestSandboxes,
} from "@catamorphic/sandbox/testing";
import { PROJECT_MANIFEST_PATH } from "@catamorphic/workflow/project-layout";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Identity, PROJECT_PRINCIPAL_ID } from "../identity.js";
import {
  AgentDelegationDeniedError,
  AgentDelegationSettingsError,
  AgentSessionsService,
  type SetupHooks,
} from "../services/agent-sessions-service.js";
import { projectChatIdentity } from "../services/chat-delivery.js";
import type { RegisteredCodingAgent } from "../services/coding-agent-registry.js";
import { ConnectionAdmissionService } from "../services/connection-admission.js";
import { ConnectionCapabilityGrantsService } from "../services/connection-capability-grants.js";
import type { ResolvedConnectionBinding } from "../services/connection-types.js";
import type { ConnectionsService } from "../services/connections-service.js";
import { MemoryCredentialVault } from "../services/credential-vault.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { ExecutionEnvironmentsService } from "../services/execution-environments-service.js";
import { ProjectEnvironmentsService } from "../services/project-environments-service.js";
import { ProjectsService } from "../services/projects-service.js";
import { SecretsService } from "../services/secrets-service.js";
import { SessionWorkspaces } from "../services/session-workspaces.js";
import { itemFromRow } from "../services/sessions/session-rows.js";

const ownedSandboxes = new TestSandboxes();

/**
 * Subagents of an agent on a Work server (ADR 0322), end to end: the
 * agent's harness runs in its chat's sandbox through the runner bundle, as
 * Claude Code, Codex and ACP agents do there, and reaches its model through
 * the gateway. It is offered Work's subsession tools; a child shares its
 * workspace (no admission, Allocation, sandbox or setup of its own) unless
 * it asks for its own, which starts at the parent's base; the cap refuses
 * an extra child and makes nothing; and a child that settles, wakes later
 * on its own and settles again reaches its working parent both times.
 */

const execFileAsync = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (
    await execFileAsync("git", [
      "-C",
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      ...args,
    ])
  ).stdout.trim();

/** Every try at a replica claim, by the claim's name, as the database saw it. */
const claimsTried: string[] = [];
const db = new Kysely<DB>({
  dialect: new PGliteDialect({
    pglite: new PGlite({ extensions: { pgcrypto } }),
  }),
  plugins: [new WithSchemaPlugin("catamorphic_shared_subsessions")],
  log: (event) => {
    if (event.level !== "query") return;
    if (!/^insert into [^ ]*"replica_claims"/.test(event.query.sql)) return;
    for (const parameter of event.query.parameters)
      if (typeof parameter === "string" && parameter.includes(":"))
        claimsTried.push(parameter);
  },
});
const identity: Identity = {
  tenantId: "33333333-3333-4333-8333-333333333333",
  externalUserId: "ada",
};
const MODEL_CONNECTION = "44444444-4444-4444-8444-444444444444";

/** The agent's model connection, as an Environment binds it. */
class ModelAdmission extends ConnectionAdmissionService {
  override async admit(): Promise<ResolvedConnectionBinding[]> {
    return [
      {
        connectionId: MODEL_CONNECTION,
        alias: "model",
        providerKind: "anthropic",
        principalKind: "project_service",
        capabilities: ["model"],
      },
    ];
  }
}

/** A tool directive the echo harness runs: `[[tool <name> <json>]]`. */
const tool = (name: string, input: unknown) =>
  `[[tool ${name} ${JSON.stringify(input)}]]`;

/** Polls until `check` holds, failing with `what` after `ms`. */
async function until(
  what: string,
  check: () => Promise<boolean>,
  ms = 30_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * A project automation that listens for every setup's event (ADR 0355) and
 * whose runs end at once: `record` sees each event Work records.
 */
/** A stored JSON object's fields, or none when it is not an object. */
function storedRecord(value: Json): { [key: string]: Json | undefined } {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function setupHooks(input: {
  record: SetupHooks["events"]["record"];
}): SetupHooks {
  const listener = {
    activationId: randomUUID(),
    enablementId: randomUUID(),
    workflowName: "prepareReview",
    tenantId: "tenant",
    environment: "prepared",
    permissions: [],
  };
  return {
    events: {
      bound: async () => true,
      listeners: async () => [listener],
      record: input.record,
      settle: async () => ({ status: "settled", runs: [], unstarted: [] }),
      cancel: async () => {},
    },
    end: async () => {},
  };
}

describe("subagents of a server agent (ADR 0322)", () => {
  let tmpDir: string;
  let runs: string;
  /** When each setup run began and ended, in seconds. */
  let stamps: string;
  /** Present: the setup fails. */
  let broken: string;
  /** Present: the setup takes a while longer. */
  let slow: string;
  let projectId: string;
  /** The pull request's head: what a review of it is about. */
  let pullRequestHead: string;
  let sessions: AgentSessionsService;
  let machine: LocalProcessSandboxProvider;
  /**
   * What a test watches of the calls into one sandbox: each is counted by
   * its method, and every call of `hold` waits at a gate until the test
   * opens it, so the test sees who is inside a call at once.
   */
  let watch:
    | {
        sandboxId: string;
        calls: string[];
        hold: string;
        held: Array<() => void>;
        open: boolean;
      }
    | undefined;
  const allocations = new ExecutionAllocationsService(db);
  let sessionDeps: ConstructorParameters<typeof AgentSessionsService>[1];
  /** Services a test made of its own, stopped with the rest. */
  const extraServices: AgentSessionsService[] = [];

  const session = (id: string) =>
    db
      .selectFrom("agent_sessions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  const idle = async (id: string) =>
    !(await db
      .selectFrom("agent_turns")
      .select("id")
      .where("session_id", "=", id)
      .where("status", "in", [
        "queued",
        "held",
        "preparing",
        "running",
        "waiting",
        "finalizing",
      ])
      .executeTakeFirst());

  /** A chat's turn is with its agent: prepared, its harness running. */
  const atWork = async (id: string) =>
    Boolean(
      await db
        .selectFrom("agent_turns")
        .select("id")
        .where("session_id", "=", id)
        .where("status", "=", "running")
        .executeTakeFirst(),
    );

  /**
   * None of these subagents owes its parent a result. A result is told
   * after the subagent's own turn ended, and telling it starts a turn of
   * the parent's (or joins the one it works on): until then the subagent's
   * delegation stays running, with nobody at work for a moment.
   */
  const told = async (...ids: string[]) =>
    !(await db
      .selectFrom("agent_delegations")
      .select("id")
      .where("target_session_id", "in", ids)
      .where("status", "=", "running")
      .executeTakeFirst());

  /**
   * These chats rest and nothing is on its way to wake one: every result
   * among them was told, then none has a turn unfinished. Asked in that
   * order, so the turn a result started is already there to be seen.
   */
  const rested = async (...ids: string[]) => {
    if (!(await told(...ids))) return false;
    for (const id of ids) if (!(await idle(id))) return false;
    return true;
  };

  /** The agent's replies, oldest first. */
  const replies = async (id: string) =>
    (
      await db
        .selectFrom("agent_items")
        .select("payload")
        .where("session_id", "=", id)
        .where("kind", "=", "assistant_message")
        .orderBy("position")
        .execute()
    ).flatMap((row) => {
      const item = itemFromRow(row);
      return item.kind === "assistant_message" ? [item.text] : [];
    });

  /** The machine's id of a chat's sandbox. */
  const sandboxOf = async (id: string) =>
    (
      await db
        .selectFrom("agent_sessions")
        .innerJoin(
          "project_sandboxes",
          "project_sandboxes.id",
          "agent_sessions.sandbox_id",
        )
        .select("project_sandboxes.provider_id")
        .where("agent_sessions.id", "=", id)
        .executeTakeFirstOrThrow()
    ).provider_id;

  const allocationCount = async () =>
    Number(
      (
        await db
          .selectFrom("execution_allocations")
          .select(({ fn }) => fn.countAll<number>().as("count"))
          .where("project_id", "=", projectId)
          .executeTakeFirstOrThrow()
      ).count,
    );

  const setupRuns = async () =>
    (await fs.readFile(runs, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean).length;

  beforeAll(async () => {
    await migrateToLatest({ db, schema: "catamorphic_shared_subsessions" });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "shared-subsessions-"));
    runs = path.join(tmpDir, "setup.log");
    stamps = path.join(tmpDir, "setup-times.log");
    broken = path.join(tmpDir, "setup-broken");
    slow = path.join(tmpDir, "setup-slow");
    // The project's linked remote, with the pull request's code.
    const seed = path.join(tmpDir, "seed");
    await fs.mkdir(seed);
    await git(seed, ["init", "-q", "-b", "main"]);
    await fs.writeFile(path.join(seed, "README.md"), "main\n");
    await git(seed, ["add", "."]);
    await git(seed, ["commit", "-q", "-m", "main"]);
    await git(seed, ["checkout", "-q", "-b", "pr"]);
    await fs.writeFile(path.join(seed, "README.md"), "pull request\n");
    await git(seed, ["commit", "-q", "-am", "change"]);
    pullRequestHead = await git(seed, ["rev-parse", "HEAD"]);
    await git(seed, ["checkout", "-q", "main"]);
    const remote = path.join(tmpDir, "remote.git");
    await execFileAsync("git", ["clone", "-q", "--bare", seed, remote]);

    const projectManager = new ProjectManager(
      new FsBackend(path.join(tmpDir, "projects")),
    );
    const projects = new ProjectsService(db, projectManager, [], {
      seedFiles: {},
    });
    projectId = (await projects.create(identity, { name: "Reviews" })).id;
    await db
      .updateTable("projects")
      .set({ remote_url: remote, remote_ownership: "attached" })
      .where("id", "=", projectId)
      .execute();
    const repo = await projectManager.open(identity.tenantId, projectId);
    try {
      await repo.writeFile(
        PROJECT_MANIFEST_PATH,
        JSON.stringify({
          secrets: { REVIEW_TOKEN: {} },
          environments: {
            review: {
              workloads: ["agent"],
              secrets: ["REVIEW_TOKEN"],
              // Slow enough that a turn starting during it would show.
              setup: {
                command: [
                  `echo setup >> '${runs}'`,
                  `echo "start $(date +%s)" >> '${stamps}'`,
                  "sleep 2",
                  `if [ -f '${slow}' ]; then sleep 6; fi`,
                  `echo "end $(date +%s)" >> '${stamps}'`,
                  `if [ -f '${broken}' ]; then echo "lockfile is stale"; exit 3; fi`,
                ].join("\n"),
              },
            },
            // One whose setup is a command, and whose event a project
            // workflow listens for (ADR 0355).
            prepared: {
              workloads: ["agent"],
              setup: { command: "true" },
            },
          },
          defaultEnvironment: "review",
        }),
      );
      await repo.commit("Environment", {
        name: "Test",
        email: "test@example.com",
      });
    } finally {
      await repo.dispose();
    }
    await db
      .insertInto("connections")
      .values({
        id: MODEL_CONNECTION,
        tenant_id: identity.tenantId,
        project_id: projectId,
        provider_kind: "anthropic",
        principal_kind: "project_service",
        label: "Model",
        name: "model",
      })
      .execute();

    machine = ownedSandboxes.track(
      new LocalProcessSandboxProvider({ root: path.join(tmpDir, "machine") }),
    );
    // The machine as a test watches it (`watch`): nothing changes unless a
    // test asks.
    const sandboxOfCall = (args: unknown[]) => {
      const [first] = args;
      if (typeof first === "string") return first;
      const named: unknown =
        typeof first === "object" && first !== null
          ? Reflect.get(first, "sandboxId")
          : undefined;
      return typeof named === "string" ? named : undefined;
    };
    const watched = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(inner, property, receiver) {
          const value: unknown = Reflect.get(inner, property, receiver);
          if (property === "processes" && value && typeof value === "object")
            return watched(value);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const call = () => Reflect.apply(value, inner, args);
            const watching = watch;
            if (
              !watching ||
              typeof property !== "string" ||
              sandboxOfCall(args) !== watching.sandboxId
            )
              return call();
            watching.calls.push(property);
            if (property !== watching.hold || watching.open) return call();
            return new Promise<void>((resolve) => {
              watching.held.push(resolve);
            }).then(call);
          };
        },
      });
    const binding: EnvironmentRuntimeBinding = {
      descriptor: {
        id: "machine",
        label: "Machine",
        trust: "managed",
        isolation: "sandbox",
        workloads: ["agent"],
        agentTopologies: ["controller"],
        capabilities: [],
        resources: {},
      },
      sandboxProvider: watched(machine),
    };
    const projectEnvironments = new ProjectEnvironmentsService(
      db,
      projectManager,
    );
    const secrets = new SecretsService({
      db,
      vault: new MemoryCredentialVault(),
      environments: projectEnvironments,
    });
    await secrets.upsert({
      identity,
      projectId,
      name: "REVIEW_TOKEN",
      value: "review-token-value",
    });
    // As a Work server serves a committed agent: its harness beside the
    // workspace, in the chat's sandbox, its model through the gateway.
    const agent: RegisteredCodingAgent = {
      id: "reviewer",
      harness: { placement: "sandbox", id: "echo" },
      topology: "controller",
      connectionRequirements: ["model"],
      modelConnection: "model",
      results: {
        vote: {
          type: "object",
          required: ["verdict"],
          additionalProperties: false,
          properties: { verdict: { enum: ["confirmed", "disproved"] } },
        },
      },
      delegation: {
        enabled: true,
        maxConcurrentChildren: 2,
        agents: [
          { agent: "self", model: "any", effort: "any", delegate: true },
          { agent: "publisher", model: "any", effort: "any", delegate: false },
          { agent: "analyst", model: "any", effort: "any", delegate: false },
          { agent: "strict", model: "any", effort: "any", delegate: false },
        ],
      },
    };
    // One that reads the logs when its workspace has them (ADR 0181).
    const analyst: RegisteredCodingAgent = {
      ...agent,
      id: "analyst",
      connectionRequirements: ["model", { alias: "logs", optional: true }],
      delegation: undefined,
    };
    // One that cannot work without them.
    const strict: RegisteredCodingAgent = {
      ...agent,
      id: "strict",
      connectionRequirements: ["model", "logs"],
      delegation: undefined,
    };
    // Another agent, sandboxed to publish what it changes.
    const publisher: RegisteredCodingAgent = {
      ...agent,
      id: "publisher",
      sandboxing: "publish",
      delegation: undefined,
    };
    // One whose changes never leave its sandbox, which may start it.
    const sealed: RegisteredCodingAgent = {
      ...agent,
      id: "sealed",
      sandboxing: "contained",
      delegation: {
        enabled: true,
        maxConcurrentChildren: 2,
        agents: [
          { agent: "publisher", model: "any", effort: "any", delegate: false },
        ],
      },
    };
    // A coordinator that starts a whole panel at once, as a pull request
    // reviewer does.
    const coordinator: RegisteredCodingAgent = {
      ...agent,
      id: "coordinator",
      delegation: {
        enabled: true,
        maxConcurrentChildren: 30,
        agents: [
          { agent: "self", model: "any", effort: "any", delegate: false },
        ],
      },
    };
    const agents = [agent, publisher, sealed, analyst, strict, coordinator];
    sessionDeps = {
      hostId: "shared-subsessions-host",
      // Short, so a claim another replica takes is noticed at once.
      workspaceClaimSeconds: 3,
      projectManager,
      executionEnvironments: new ExecutionEnvironmentsService(
        projectEnvironments,
        {
          get: ({ allocationBindingId }) =>
            !allocationBindingId || allocationBindingId === "machine"
              ? { kind: "placed", binding }
              : { kind: "absent" },
        },
      ),
      executionAllocations: allocations,
      codingAgents: {
        defaultAgentId: () => agent.id,
        get: (id) => agents.find((candidate) => candidate.id === id),
        list: () => agents,
      },
      workspaces: new SessionWorkspaces({
        projectManager,
        origin: async () => ({ url: remote }),
        history: async () => "whole",
      }),
      connectionAdmission: new ModelAdmission(
        undefined as unknown as ConnectionsService,
      ),
      connectionGrants: new ConnectionCapabilityGrantsService(db, allocations),
      sandboxGateway: {
        url: () => "http://work.acme.test/gateway",
        remoteBaseUrls: () => undefined,
        modelApi: () => "anthropic",
        servesHttp: () => false,
      },
      secrets,
    };
    sessions = new AgentSessionsService(db, sessionDeps);
  }, 120_000);

  afterAll(async () => {
    await cleanupTestResources(
      [
        () => sessions?.stopLocalTurns(),
        ...extraServices.map((service) => () => service.stopLocalTurns()),
        () => ownedSandboxes.cleanup(),
        () => db.destroy(),
      ],
      () => fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5 }),
    );
  });

  it("offers a sandboxed agent Work's subsession tools, and its child works in its workspace", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    // It is told about subagents and where they work.
    expect((await session(parent.id)).system_prompt).toContain(
      "Subsessions are your subagents",
    );
    expect((await session(parent.id)).system_prompt).toContain(
      "workspace: own",
    );
    const first = await sessions.sendMessage(
      identity,
      projectId,
      parent.id,
      '[[tool spawn_subsession {"task":"Check the docs","title":"Docs"}]] Started a reviewer.',
    );
    expect(first.turn.status).toBe("completed");
    const parentRow = await session(parent.id);
    expect(await setupRuns()).toBe(1);
    expect(await allocationCount()).toBe(1);

    const [child] = await sessions.listSubsessions(
      identity,
      projectId,
      parent.id,
    );
    if (!child) throw new Error("The tool started no subsession");
    expect(child.workspace).toBe("shared");
    expect(child.session.workspaceSessionId).toBe(parent.id);
    await until("the child's result reaches its parent", async () =>
      (await replies(parent.id)).some((reply) => reply.includes("Docs")),
    );
    await until("both rest", () => rested(parent.id, child.session.id));

    // The parent's Allocation and sandbox: nothing admitted, made or set up.
    const childRow = await session(child.session.id);
    expect(childRow.workspace_session_id).toBe(parent.id);
    expect(childRow.allocation_id).toBe(parentRow.allocation_id);
    expect(childRow.sandbox_id).toBe(parentRow.sandbox_id);
    expect(childRow.workspace).toEqual(parentRow.workspace);
    expect(await allocationCount()).toBe(1);
    expect(await setupRuns()).toBe(1);
    // Its runner ran in that sandbox, its state beside the parent's.
    const parentSandbox = await sandboxOf(parent.id);
    const state = await machine.executeCommand(
      parentSandbox,
      `ls .work-session/subsessions/${child.session.id}`,
      { cwd: "/workspace" },
    );
    expect(state.result).toContain("runner");
    // It reads the parent's checkout, at the pull request's head.
    const readme = await machine.executeCommand(
      parentSandbox,
      "cat README.md",
      { cwd: "/workspace/project" },
    );
    expect(readme.result.trim()).toBe("pull request");
  }, 120_000);

  it("sets a fresh shared workspace up once, before either turn starts, and both hear how it went", async () => {
    await fs.writeFile(broken, "");
    try {
      const before = await setupRuns();
      const parent = await sessions.create(identity, projectId, {
        workspace: { ref: "pr" },
      });
      // A workflow starts the child as the parent's own first turn starts:
      // both reach a workspace nobody has made or set up yet.
      const [child, first] = await Promise.all([
        sessions.createSubsession(identity, projectId, parent.id, {
          task: "Second look",
        }),
        // At work until it hears the child's result, however long that
        // takes: the result joins this turn rather than starting one that
        // would set up again.
        sessions.sendMessage(
          identity,
          projectId,
          parent.id,
          "[[until-heard Second look]] First look",
        ),
      ]);
      expect(first.turn.status).toBe("completed");
      await until("both rest", () => rested(parent.id, child.session.id));
      // One run of setup for this workspace build, not one per session.
      expect(await setupRuns()).toBe(before + 1);
      const times = (await fs.readFile(stamps, "utf8"))
        .trim()
        .split("\n")
        .slice(-2);
      expect(times[0]).toMatch(/^start /);
      expect(times[1]).toMatch(/^end /);
      const ended = Number(times[1]?.split(" ")[1]) * 1000;
      // Each turn's harness started only once setup had ended.
      const started = await db
        .selectFrom("agent_turn_attempts")
        .select(["session_id", "provider_started_at"])
        .where("session_id", "in", [parent.id, child.session.id])
        .execute();
      expect(new Set(started.map((row) => row.session_id))).toEqual(
        new Set([parent.id, child.session.id]),
      );
      for (const row of started)
        expect(row.provider_started_at?.getTime() ?? 0).toBeGreaterThanOrEqual(
          ended,
        );
      // Both were told it failed, the one that waited from the run it
      // waited on.
      for (const id of [parent.id, child.session.id])
        expect((await replies(id))[0]).toContain("exit code 3");
    } finally {
      await fs.rm(broken, { force: true });
    }
  }, 120_000);

  it("stops a setup whose claim another replica took", async () => {
    await fs.writeFile(slow, "");
    const lastStamp = async () =>
      (await fs.readFile(stamps, "utf8").catch(() => ""))
        .trim()
        .split("\n")
        .at(-1) ?? "";
    try {
      const parent = await sessions.create(identity, projectId, {
        workspace: { ref: "pr" },
      });
      const sent = sessions
        .sendMessage(identity, projectId, parent.id, "Set up")
        .catch((error: unknown) => error);
      await until("setup runs", async () =>
        (await lastStamp()).startsWith("start"),
      );
      // Another replica holds the workspace's setup claim now.
      await db
        .updateTable("replica_claims")
        .set({
          holder: "another-replica",
          expires_at: new Date(Date.now() + 3_600_000),
        })
        .where("name", "like", "workspace-setup:%")
        .execute();
      await sent;
      // Longer than the setup would have taken: it never ended.
      await new Promise((resolve) => setTimeout(resolve, 9_000));
      expect(await lastStamp()).toMatch(/^start /);
    } finally {
      await fs.rm(slow, { force: true });
      await db
        .deleteFrom("replica_claims")
        .where("holder", "=", "another-replica")
        .execute();
    }
  }, 120_000);

  it("follows the parent's workspace when it was given back while idle", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    await sessions.sendMessage(identity, projectId, parent.id, "Look around");
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    const before = await session(parent.id);
    await allocations.release({
      identity,
      allocationId: before.allocation_id ?? "",
      reason: "idle",
    });
    // The child wakes on its own: the workspace comes back for its parent.
    await sessions.notify(identity, projectId, child.session.id, {
      task: {
        type: "background_command",
        id: "lint",
        title: "Lint",
        status: "completed",
      },
      summary: "Lint finished",
      idempotencyKey: "lint-finished",
    });
    await until(
      "the child's later turn ran",
      async () => (await replies(child.session.id)).length >= 2,
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    const parentAfter = await session(parent.id);
    const childAfter = await session(child.session.id);
    expect(parentAfter.allocation_id).not.toBe(before.allocation_id);
    expect(childAfter.allocation_id).toBe(parentAfter.allocation_id);
    expect(childAfter.sandbox_id).toBe(parentAfter.sandbox_id);
    const readme = await machine.executeCommand(
      await sandboxOf(parent.id),
      "cat README.md",
      { cwd: "/workspace/project" },
    );
    expect(readme.result.trim()).toBe("pull request");
  }, 120_000);

  it("sets its workspace session's workspace up when a shared child's turn makes it", async () => {
    const calls: Array<{
      /** The chat the setup's event is about. */
      sessionId: string;
      payload: Json;
      /** The chats recording a setup while its event's runs ran. */
      recordedOn: string[];
    }> = [];
    sessions.setSetupHooks(
      setupHooks({
        record: async ({ event }) => {
          const recordedOn = (
            await db
              .selectFrom("agent_sessions")
              .select("id")
              .where("project_id", "=", projectId)
              .where("setup_run", "is not", null)
              .execute()
          ).map((row) => row.id);
          calls.push({
            sessionId: String(storedRecord(event.payload).sessionId),
            payload: event.payload,
            recordedOn,
          });
        },
      }),
    );
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
      environment: "prepared",
    });
    await sessions.sendMessage(identity, projectId, parent.id, "Look around");
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    expect(calls).toHaveLength(1);
    const before = await session(parent.id);
    await allocations.release({
      identity,
      allocationId: before.allocation_id ?? "",
      reason: "idle",
    });
    // The child's turn comes first and makes the workspace again.
    await sessions.notify(identity, projectId, child.session.id, {
      task: {
        type: "background_command",
        id: "typecheck",
        title: "Typecheck",
        status: "completed",
      },
      summary: "Typecheck finished",
      idempotencyKey: "typecheck-finished",
    });
    await until(
      "the child's later turn ran",
      async () => (await replies(child.session.id)).length >= 2,
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    // The setup's event was the parent's workspace's, not the child's.
    expect(calls).toHaveLength(2);
    const again = calls[1];
    expect(again?.sessionId).toBe(parent.id);
    expect(again?.payload).toMatchObject({
      sessionId: parent.id,
      agentId: "reviewer",
      detail: {
        reason: "rebuilt",
        environment: "prepared",
        sandbox: "new",
        previous: null,
      },
    });
    expect(again?.recordedOn).toEqual([parent.id]);
    // The workspace's changes are the parent's: made, then made again.
    const changes = (
      await db
        .selectFrom("project_events")
        .select("payload")
        .where("project_id", "=", projectId)
        .where("kind", "=", "session.workspace-changed")
        .orderBy("sequence")
        .execute()
    ).map(
      (event) =>
        event.payload as { sessionId: string; detail: { change: string } },
    );
    expect(
      changes.filter((payload) => payload.sessionId === child.session.id),
    ).toEqual([]);
    expect(
      changes
        .filter((payload) => payload.sessionId === parent.id)
        .map((payload) => payload.detail.change),
    ).toEqual(["ready", "rebuilt"]);
    expect((await session(parent.id)).workspace_generation).toBe(2);
  }, 120_000);

  it("lets a session wait for its workspace's maker while that maker fills the Environment's caches, which it fills once (ADR 0372)", async () => {
    const filling = { hold: false, opened: Promise.resolve(), calls: 0 };
    let open = () => {};
    const service = new AgentSessionsService(db, {
      ...sessionDeps,
      cacheFills: {
        prepareCaches: async ({ phases }) => {
          filling.calls += 1;
          if (!filling.hold) return [];
          filling.hold = false;
          const end = await phases?.start({
            phase: "cache.fill",
            fields: { cache: "deps" },
          });
          await filling.opened;
          await end?.({ outcome: "filled" });
          return [{ cache: "deps", outcome: "filled" }];
        },
      },
    });
    extraServices.push(service);
    const parent = await service.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    await service.sendMessage(identity, projectId, parent.id, "Look around");
    const child = await service.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    await allocations.release({
      identity,
      allocationId: (await session(parent.id)).allocation_id ?? "",
      reason: "idle",
    });
    // Both need the workspace made again; whichever makes it fills a cache
    // and is held there.
    filling.hold = true;
    filling.calls = 0;
    filling.opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const before = (await replies(child.session.id)).length;
    const sent = service.sendMessage(identity, projectId, parent.id, "Again");
    await service.notify(identity, projectId, child.session.id, {
      task: {
        type: "background_command",
        id: "lint",
        title: "Lint",
        status: "completed",
      },
      summary: "Lint finished",
      idempotencyKey: "lint-finished",
    });
    const attempts = () =>
      db
        .selectFrom("agent_turn_attempts")
        .select(["session_id", "status", "phases"])
        .where("session_id", "in", [parent.id, child.session.id])
        .execute();
    // The other session waits for it (or gives up, which fails the test).
    await until("a session waits for the workspace, or fails", async () =>
      (await attempts()).some(
        (row) =>
          JSON.stringify(row.phases).includes("workspace.wait") ||
          row.status === "failed",
      ),
    );
    const waited = (await attempts()).filter((row) =>
      JSON.stringify(row.phases).includes("workspace.wait"),
    );
    open();
    expect(waited).toHaveLength(1);
    await sent;
    await until(
      "the child's later turn ran",
      async () => (await replies(child.session.id)).length > before,
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    expect((await attempts()).filter((row) => row.status === "failed")).toEqual(
      [],
    );
    // The workspace was made once, and its cache filled once.
    expect(filling.calls).toBe(1);
  }, 120_000);

  it("runs no setup that takes the sandbox's grants while another session's turn runs in it", async () => {
    let calls = 0;
    sessions.setSetupHooks(
      setupHooks({
        record: async () => {
          calls += 1;
        },
      }),
    );
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
      environment: "prepared",
    });
    await sessions.sendMessage(identity, projectId, parent.id, "Look around");
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    expect(calls).toBe(1);
    const childTurn = sessions.sendMessage(
      identity,
      projectId,
      child.session.id,
      "[[wait 5000]] Keep looking",
    );
    await until("the child's turn runs", async () =>
      Boolean(
        await db
          .selectFrom("agent_turns")
          .select("id")
          .where("session_id", "=", child.session.id)
          .where("status", "=", "running")
          .executeTakeFirst(),
      ),
    );
    // The setup is due again, as after an edit to it, while the child
    // works: the sandbox records none, and the workspace is no longer
    // prepared with it (ADR 0358).
    await machine.executeCommand(
      await sandboxOf(parent.id),
      "rm -f .work-session/setup.done",
      { cwd: "/workspace" },
    );
    await db
      .updateTable("execution_allocations")
      .set({ workspace_prepared: null })
      .where("id", "=", (await session(parent.id)).allocation_id ?? "")
      .execute();
    // Its grants stay: the parent's turn sets nothing up meanwhile.
    await sessions.sendMessage(identity, projectId, parent.id, "Next");
    expect(calls).toBe(1);
    expect((await childTurn).turn.status).toBe("completed");
    await until("both rest", () => rested(parent.id, child.session.id));
    // With no other turn there, the next one runs it.
    await sessions.sendMessage(identity, projectId, parent.id, "And now");
    expect(calls).toBe(2);
  }, 120_000);

  it("runs no such setup beside a turn that found the workspace prepared and is about to work in it (ADR 0358)", async () => {
    let calls = 0;
    sessions.setSetupHooks(
      setupHooks({
        record: async () => {
          calls += 1;
        },
      }),
    );
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
      environment: "prepared",
    });
    await sessions.sendMessage(identity, projectId, parent.id, "Look around");
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    expect(calls).toBe(1);
    // The child's next turn joins the prepared workspace and is held there,
    // still preparing: its harness has not started.
    const service = sessions as unknown as {
      keepConnectionGrants(sessionId: string): Promise<void>;
    };
    const held: { release: () => void } = { release: () => {} };
    const holding = new Promise<void>((resolve) => {
      held.release = resolve;
    });
    const original = service.keepConnectionGrants.bind(sessions);
    const grants = vi
      .spyOn(service, "keepConnectionGrants")
      .mockImplementation(async (sessionId) => {
        if (sessionId === child.session.id) await holding;
        return original(sessionId);
      });
    try {
      const childTurn = sessions.sendMessage(
        identity,
        projectId,
        child.session.id,
        "Keep looking",
      );
      await until("the child's turn joined the workspace", async () =>
        Boolean(
          await db
            .selectFrom("agent_turn_attempts")
            .innerJoin(
              "agent_turns",
              "agent_turns.active_attempt_id",
              "agent_turn_attempts.id",
            )
            .select("agent_turn_attempts.id")
            .where("agent_turn_attempts.session_id", "=", child.session.id)
            .where("agent_turns.status", "=", "preparing")
            .where("agent_turn_attempts.workspace_joined_at", "is not", null)
            .executeTakeFirst(),
        ),
      );
      // The setup is due again meanwhile. It would take every grant out of
      // the sandbox the child is about to work in: it waits for a turn with
      // nobody beside it.
      await machine.executeCommand(
        await sandboxOf(parent.id),
        "rm -f .work-session/setup.done",
        { cwd: "/workspace" },
      );
      await db
        .updateTable("execution_allocations")
        .set({ workspace_prepared: null })
        .where("id", "=", (await session(parent.id)).allocation_id ?? "")
        .execute();
      await sessions.sendMessage(identity, projectId, parent.id, "Next");
      expect(calls).toBe(1);
      held.release();
      expect((await childTurn).turn.status).toBe("completed");
    } finally {
      held.release();
      grants.mockRestore();
    }
    await until("both rest", () => rested(parent.id, child.session.id));
    await sessions.sendMessage(identity, projectId, parent.id, "And now");
    expect(calls).toBe(2);
  }, 120_000);

  it("delivers nothing more to a sandbox once its workspace claim could be lost", async () => {
    const service = sessions as unknown as {
      prepareSandboxGit(input: unknown): Promise<unknown>;
      applySandboxSecrets(input: unknown): Promise<unknown>;
    };
    const git = vi
      .spyOn(service, "prepareSandboxGit")
      .mockImplementationOnce(async () => {
        // Another replica takes the workspace's claim meanwhile, and this
        // one's renewal finds it gone.
        await db
          .updateTable("replica_claims")
          .set({
            holder: "another-replica",
            expires_at: sql<Date>`now() + interval '1 hour'`,
          })
          .where("name", "like", "workspace-setup:%")
          .execute();
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        // As for an agent on its own sign-in: no turn-bound grant to stop it.
        return [
          {
            alias: "model",
            api: "anthropic",
            baseUrl: "http://work.acme.test/gateway/model/model",
            grantDirectory: "/workspace/.work-session/model-grants/x/model",
          },
        ];
      });
    const secrets = vi.spyOn(service, "applySandboxSecrets");
    try {
      const parent = await sessions.create(identity, projectId, {
        workspace: { ref: "pr" },
      });
      await sessions
        .sendMessage(identity, projectId, parent.id, "Look around")
        .catch(() => undefined);
      // The abandoned preparation would go on in the background.
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      expect(git).toHaveBeenCalled();
      expect(secrets).not.toHaveBeenCalled();
    } finally {
      git.mockRestore();
      secrets.mockRestore();
      await db
        .deleteFrom("replica_claims")
        .where("holder", "=", "another-replica")
        .execute();
    }
  }, 120_000);

  it("records nothing as prepared for a turn whose claim lapsed and whose workspace another turn has started to change (ADR 0358)", async () => {
    const service = sessions as unknown as {
      recordPrepared(input: { allocationId: string }): Promise<boolean>;
      prepareSandboxGit(input: unknown): Promise<unknown>;
    };
    const stored = async (allocationId: string) =>
      (
        await db
          .selectFrom("execution_allocations")
          .select("workspace_prepared")
          .where("id", "=", allocationId)
          .executeTakeFirstOrThrow()
      ).workspace_prepared;
    const original = service.recordPrepared.bind(sessions);
    const recorded: boolean[] = [];
    const record = vi
      .spyOn(service, "recordPrepared")
      .mockImplementationOnce(async (input) => {
        // Past its last check of the claim, this turn stalls. Its claim
        // lapses, and another turn takes it and starts to change the
        // workspace: it leaves its own mark where the record was.
        await db
          .updateTable("execution_allocations")
          .set({ workspace_prepared: { changing: "another-turn" } })
          .where("id", "=", input.allocationId)
          .execute();
        const written = await original(input);
        recorded.push(written);
        return written;
      });
    try {
      const parent = await sessions.create(identity, projectId, {
        workspace: { ref: "pr" },
      });
      await sessions.sendMessage(identity, projectId, parent.id, "Look around");
      const allocationId = (await session(parent.id)).allocation_id ?? "";
      // It recorded nothing: what the other turn does to the workspace is
      // not what this one prepared.
      expect(recorded).toEqual([false]);
      expect(await stored(allocationId)).toEqual({ changing: "another-turn" });
      // So the next turn finds nothing prepared: it takes the claim and
      // prepares the workspace itself, then records it.
      const git = vi.spyOn(service, "prepareSandboxGit");
      try {
        await sessions.sendMessage(identity, projectId, parent.id, "Again");
        expect(git).toHaveBeenCalled();
      } finally {
        git.mockRestore();
      }
      expect(await stored(allocationId)).toMatchObject({
        build: await sandboxOf(parent.id),
      });
      // And the one after that joins it as it stands.
      const later = vi.spyOn(service, "prepareSandboxGit");
      try {
        await sessions.sendMessage(identity, projectId, parent.id, "Once more");
        expect(later).not.toHaveBeenCalled();
      } finally {
        later.mockRestore();
      }
    } finally {
      record.mockRestore();
    }
  }, 120_000);

  it("keeps a shared workspace someone uses through a subagent from being given back as idle", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    await sessions.sendMessage(identity, projectId, parent.id, "Look around");
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    const allocationId = (await session(parent.id)).allocation_id ?? "";
    // The workspace sits on a remote machine and has idled for two hours,
    // no turn since.
    const nodeId = `node-${randomUUID()}`;
    await db
      .insertInto("worker_nodes")
      .values({
        id: nodeId,
        tenant_id: identity.tenantId,
        authority_id: "test",
        descriptor: JSON.stringify({}),
        lease_token: randomUUID(),
        lease_expires_at: new Date(Date.now() + 3_600_000),
        remote: JSON.stringify({}),
      })
      .execute();
    const longAgo = new Date(Date.now() - 2 * 3_600_000);
    await db
      .updateTable("execution_allocations")
      .set({ worker_node_id: nodeId, created_at: longAgo })
      .where("id", "=", allocationId)
      .execute();
    await db
      .updateTable("agent_turns")
      .set({ updated_at: longAgo })
      .where("session_id", "in", [parent.id, child.session.id])
      .execute();
    // A person's terminal, or a workflow's command, in the subagent's chat
    // a moment ago.
    await db
      .insertInto("session_workspace_use")
      .values({ session_id: child.session.id })
      .execute();
    const status = async () =>
      (
        await db
          .selectFrom("execution_allocations")
          .select("status")
          .where("id", "=", allocationId)
          .executeTakeFirstOrThrow()
      ).status;
    expect(await sessions.releaseIdleWorkspaces()).toBe(0);
    expect(await status()).toBe("active");
    // Unused for two hours too: now it goes.
    await db
      .updateTable("session_workspace_use")
      .set({ used_at: longAgo })
      .where("session_id", "=", child.session.id)
      .execute();
    expect(await sessions.releaseIdleWorkspaces()).toBe(1);
    expect(await status()).toBe("released");
  }, 120_000);

  it("masks what any sharer delivered in a workflow command's output, and finds the sandbox through the workspace", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    // The child arrives first: its turn delivers the Environment's secret
    // into the parent's workspace, and works on until the test stops it.
    // The parent has run nothing, and nothing starts it: a child's result
    // would (a turn of the parent's, holding the secret itself), and this
    // child has none while it works.
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "[[hang]] First look" },
    );
    await until("the child works", () => atWork(child.session.id));
    expect((await session(child.session.id)).secrets_held_at).not.toBeNull();
    expect((await session(parent.id)).secrets_held_at).toBeNull();
    const mask = await sessions.chatSecretMask({
      tenantId: identity.tenantId,
      projectId,
      sessionId: parent.id,
    });
    expect(mask.text("token=review-token-value")).not.toContain(
      "review-token-value",
    );
    // All of that was of a parent no turn had reached: the child works
    // still, and its parent stopping it tells the parent nothing.
    expect(await atWork(child.session.id)).toBe(true);
    expect(await idle(parent.id)).toBe(true);
    await sessions.interruptSubsession(
      identity,
      projectId,
      parent.id,
      child.session.id,
    );
    await until("the child rests", () => rested(child.session.id));
    // The child's own copy of the sandbox record goes stale; its commands
    // still reach the workspace's sandbox.
    await db
      .updateTable("agent_sessions")
      .set({ sandbox_id: null })
      .where("id", "=", child.session.id)
      .execute();
    const reached = await sessions.chatSandbox({
      projectId,
      sessionId: child.session.id,
    });
    expect(reached?.sandboxId).toBe(await sandboxOf(parent.id));
  }, 120_000);

  it("starts a child that asks for its own workspace at the parent's base", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    const parentRow = await session(parent.id);
    const before = await allocationCount();
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      // It works on until the test stops it: its result would start a
      // turn of the parent's, which makes the parent a workspace too.
      { task: "[[hang]] Write the fix", workspace: "own" },
    );
    expect(child.workspace).toBe("own");
    await until("the child works", () => atWork(child.session.id));
    const childRow = await session(child.session.id);
    expect(childRow.workspace_session_id).toBeNull();
    expect(childRow.allocation_id).not.toBe(parentRow.allocation_id);
    expect(await allocationCount()).toBe(before + 1);
    // The parent's base, its ref and commit, not the project default.
    expect(childRow.workspace).toEqual(parentRow.workspace);
    expect(await sandboxOf(child.session.id)).not.toBe(
      await sandboxOf(parent.id).catch(() => "none"),
    );
    const readme = await machine.executeCommand(
      await sandboxOf(child.session.id),
      "cat README.md",
      { cwd: "/workspace/project" },
    );
    expect(readme.result.trim()).toBe("pull request");
    await sessions.interruptSubsession(
      identity,
      projectId,
      parent.id,
      child.session.id,
    );
    await until("the child rests", () => rested(child.session.id));
  }, 120_000);

  it("refuses to share a contained workspace with an agent that publishes, naming own", async () => {
    const parent = await sessions.create(identity, projectId, {
      agentId: "sealed",
    });
    // Its grants name one other agent: nothing it reads suggests a copy of
    // itself, which they would refuse (ADR 0351).
    const prompt = (await session(parent.id)).system_prompt ?? "";
    expect(prompt).toContain("never a copy of yourself");
    expect(prompt).not.toContain("A copy of yourself starts");
    const shared = () =>
      sessions.createSubsession(identity, projectId, parent.id, {
        task: "Publish the fix",
        agentId: "publisher",
      });
    await expect(shared()).rejects.toBeInstanceOf(AgentDelegationSettingsError);
    await expect(shared()).rejects.toThrow(/workspace: "own"/);
    expect(
      await sessions.listSubsessions(identity, projectId, parent.id),
    ).toEqual([]);
  }, 60_000);

  it("stamps a shared child's results with the commit its workspace stands on, as its parent's are", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    const first = await sessions.sendMessage(
      identity,
      projectId,
      parent.id,
      `Review it. ${tool("submit_result", { name: "vote", value: { verdict: "confirmed" } })}`,
    );
    expect(first.turn.status).toBe("completed");
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      {
        task: `Try to disprove it. ${tool("submit_result", { name: "vote", value: { verdict: "disproved" } })}`,
      },
    );
    expect(child.workspace).toBe("shared");
    await until("the child votes", async () => {
      const results = await sessions.results(identity, projectId, parent.id, {
        family: true,
      });
      return results.some((result) => result.sessionId === child.session.id);
    });
    await until("both rest", () => rested(parent.id, child.session.id));
    const results = await sessions.results(identity, projectId, parent.id, {
      family: true,
    });
    // Both are about the pull request's head, never the project's main: a
    // rule over a family's results compares their commits.
    expect(
      results
        .map((result) => ({ from: result.sessionId, commit: result.commit }))
        .sort((a, b) => a.from.localeCompare(b.from)),
    ).toEqual(
      [
        { from: parent.id, commit: pullRequestHead },
        { from: child.session.id, commit: pullRequestHead },
      ].sort((a, b) => a.from.localeCompare(b.from)),
    );
    // The child keeps no copy of its own: its turn read its workspace's.
    const copies = await fs.readdir(path.join(tmpDir, "projects"), {
      recursive: true,
    });
    expect(
      copies.some((entry) => String(entry).includes(child.session.id)),
    ).toBe(false);
  }, 120_000);

  it("shares a workspace with a child whose optional connection it was not given, and refuses one that requires it", async () => {
    const parent = await sessions.create(identity, projectId);
    const first = await sessions.sendMessage(
      identity,
      projectId,
      parent.id,
      "Make the workspace.",
    );
    expect(first.turn.status).toBe("completed");
    // The workspace was admitted with the model alone.
    const allocation = await allocations.get({
      identity,
      allocationId: (await session(parent.id)).allocation_id ?? "",
    });
    expect(
      (allocation?.policy.connections ?? []).map((binding) => binding.alias),
    ).toEqual(["model"]);
    const optional = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "Read what you can", agentId: "analyst" },
    );
    expect(optional.workspace).toBe("shared");
    expect(optional.session.workspaceSessionId).toBe(parent.id);
    await until("the child rests", () => idle(optional.session.id));
    const required = () =>
      sessions.createSubsession(identity, projectId, parent.id, {
        task: "Read the logs",
        agentId: "strict",
      });
    await expect(required()).rejects.toThrow(/needs the connection logs/);
    await expect(required()).rejects.toThrow(/workspace: "own"/);
  }, 120_000);

  it("shares a chat's workspace only with those who may work in it, and the child is that chat's", async () => {
    const chat = await sessions.create(
      projectChatIdentity({ tenantId: identity.tenantId, projectId }),
      projectId,
    );
    // A member who may message the project chat, not work beside its agent.
    const member: Identity = {
      tenantId: identity.tenantId,
      externalUserId: "bob",
      // Its agents, the host's own included (`agents: ["*"]`).
      scope: [{ kind: "agent", projectId, name: "*" }],
    };
    await expect(
      sessions.createSubsession(member, projectId, chat.id, {
        task: "Read the secrets",
      }),
    ).rejects.toThrow(/workspace: "own"/);
    expect(
      await sessions.listSubsessions(identity, projectId, chat.id),
    ).toEqual([]);
    // One who may work there starts a child that is the project chat's too.
    const maintainer: Identity = {
      ...member,
      externalUserId: "carol",
      projectPermissions: [{ projectId, permission: "sessions:write" }],
    };
    const child = await sessions.createSubsession(
      maintainer,
      projectId,
      chat.id,
      { task: "Check the build" },
    );
    expect(child.workspace).toBe("shared");
    expect(child.session.externalUserId).toBe(PROJECT_PRINCIPAL_ID);
    expect(child.session.owner).toBe("project");
    await until("the child rests", () => idle(child.session.id));
  }, 120_000);

  it("archives a busy shared child alone, leaving its parent in the person's chats", async () => {
    const parent = await sessions.create(identity, projectId);
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "Archive me" },
    );
    await until("the child rests", () => idle(child.session.id));
    // Its turn has not stopped when the archive looks (it runs elsewhere).
    const service = sessions as unknown as {
      sessionsWithRunningTurns(input: {
        sessionIds: readonly string[];
        executor?: unknown;
      }): Promise<Set<string>>;
    };
    const original = service.sessionsWithRunningTurns.bind(sessions);
    const running = vi
      .spyOn(service, "sessionsWithRunningTurns")
      .mockImplementation(async (input) =>
        input.executor
          ? new Set(input.sessionIds.filter((id) => id === child.session.id))
          : original(input),
      );
    try {
      await sessions.archive(identity, projectId, child.session.id, {
        confirmStop: true,
      });
    } finally {
      running.mockRestore();
    }
    expect(
      (await sessions.get(identity, projectId, child.session.id)).visibility,
    ).toBe("archived");
    expect(
      (await sessions.get(identity, projectId, parent.id)).visibility,
    ).not.toBe("archived");
  }, 60_000);

  it("keeps a child its parent stopped stopped, even when it wakes on its own", async () => {
    const parent = await sessions.create(identity, projectId);
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "[[hang]] Long check" },
    );
    // Stopped while its turn runs, not while it is still being prepared.
    await until("the child works", async () =>
      Boolean(
        await db
          .selectFrom("agent_turns")
          .select("id")
          .where("session_id", "=", child.session.id)
          .where("status", "=", "running")
          .executeTakeFirst(),
      ),
    );
    await sessions.interruptSubsession(
      identity,
      projectId,
      parent.id,
      child.session.id,
    );
    await until("the child rests", () => idle(child.session.id));
    await sessions.notify(identity, projectId, child.session.id, {
      task: {
        type: "background_command",
        id: "watch",
        title: "Watch the logs",
        status: "completed",
      },
      summary: "Watch the logs finished",
      idempotencyKey: "watch-finished",
    });
    await until("the child's later turn ran", async () =>
      (await replies(child.session.id)).some((reply) =>
        reply.includes("Watch the logs"),
      ),
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    const [stopped] = await sessions.listSubsessions(
      identity,
      projectId,
      parent.id,
    );
    expect(stopped?.status).toBe("interrupted");
  }, 120_000);

  it("holds a shared child's work while its parent rewinds, and refuses a rewind while the child has work waiting", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    await sessions.sendMessage(identity, projectId, parent.id, "One");
    await sessions.sendMessage(identity, projectId, parent.id, "Two");
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    const author = {
      kind: "agent" as const,
      sessionId: parent.id,
      agentId: "reviewer",
    };
    const queuedTurn = async () =>
      db
        .selectFrom("agent_turns")
        .select("status")
        .where("session_id", "=", child.session.id)
        .orderBy("ordinal", "desc")
        .executeTakeFirstOrThrow();
    const rewinding = (id: string, on: boolean) =>
      db
        .updateTable("agent_sessions")
        .set({ rewind_until: on ? new Date(Date.now() + 3_600_000) : null })
        .where("id", "=", id)
        .execute();

    // While the parent's files are rewound, nothing starts on them.
    await rewinding(parent.id, true);
    await sessions.deliver(identity, projectId, child.session.id, {
      content: "Look again",
      author,
      mode: "steer",
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await queuedTurn()).status).toBe("queued");
    await rewinding(parent.id, false);
    await sessions.deliver(identity, projectId, child.session.id, {
      content: "And once more",
      author,
      mode: "queue",
    });
    await until("the child rests", () => idle(child.session.id));

    // A child with work waiting there: the parent's files stay as they are.
    await rewinding(child.session.id, true);
    await sessions.deliver(identity, projectId, child.session.id, {
      content: "Later",
      author,
      mode: "queue",
    });
    expect((await queuedTurn()).status).toBe("queued");
    // The child's reports wake the parent: each is told, then it rests.
    await until(
      "the parent rests",
      async () => (await told(child.session.id)) && (await idle(parent.id)),
    );
    const before = await sessions.get(identity, projectId, parent.id);
    const second = orderedTurns(sessionStateFromSnapshot(before.snapshot))[1];
    const receipt = await sessions.command(identity, projectId, parent.id, {
      type: "rollback",
      commandId: randomUUID(),
      turnId: second?.id ?? "",
    });
    expect(receipt.status).toBe("rejected");
    expect(receipt.error?.message).toContain("have work waiting there");
    await rewinding(child.session.id, false);
    await sessions.notify(identity, projectId, child.session.id, {
      task: {
        type: "background_command",
        id: "nudge",
        title: "Nudge",
        status: "completed",
      },
      summary: "Nudge finished",
      idempotencyKey: "nudge-finished",
    });
    await until("the child rests", () => idle(child.session.id));
  }, 120_000);

  it("keeps the owner's secrets in a shared workspace only while every turn there is the owner's", async () => {
    const parent = await sessions.create(identity, projectId, {
      workspace: { ref: "pr" },
    });
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First look" },
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    const secretsSet = async () =>
      (
        await machine.executeCommand(
          await sandboxOf(parent.id),
          "cat .work-session/env/secrets.sh 2>/dev/null || true",
          { cwd: "/workspace" },
        )
      ).result.includes("REVIEW_TOKEN");
    // The owner's own turn works with the secret, until it is told the
    // secret went.
    const working = sessions.sendMessage(
      identity,
      projectId,
      parent.id,
      "[[until-heard took the owner's secrets]] Working with the token",
    );
    await until("the secret is set", secretsSet);
    // The workspace was prepared with it already (ADR 0358), so the turn
    // works with it as soon as its harness runs.
    await until("the owner's turn works", async () =>
      Boolean(
        await db
          .selectFrom("agent_turns")
          .select("id")
          .where("session_id", "=", parent.id)
          .where("status", "=", "running")
          .executeTakeFirst(),
      ),
    );
    // Someone else writes to the child: a turn the owner did not write.
    const other: Identity = {
      tenantId: identity.tenantId,
      externalUserId: "bob",
      scope: [{ kind: "agent", projectId, name: "*" }],
      projectPermissions: [{ projectId, permission: "sessions:write" }],
    };
    const beside = sessions.sendMessage(
      other,
      projectId,
      child.session.id,
      "[[wait 15000]] Bob here",
    );
    await until("the secret is gone", async () => !(await secretsSet()));
    // The owner's working turn was told.
    expect((await working).turn.status).toBe("completed");
    expect((await replies(parent.id)).at(-1)).toContain(
      "took the owner's secrets and personal files out",
    );
    // Its next turn, beside the other's, runs without them and hears why.
    await sessions.sendMessage(identity, projectId, parent.id, "Again");
    expect((await replies(parent.id)).at(-1)).toContain(
      "runs a turn its owner did not write",
    );
    expect(await secretsSet()).toBe(false);
    await beside;
    await until("both rest", () => rested(parent.id, child.session.id));
  }, 120_000);

  it("refuses a child past the limit, saying so, and makes nothing", async () => {
    const parent = await sessions.create(identity, projectId);
    // Both work on until the test stops them, so the limit stays reached,
    // none reports (which would start a turn of the parent's), and what
    // their turns make is made before anything is counted.
    const children: string[] = [];
    for (const task of ["[[hang]] one", "[[hang]] two"])
      children.push(
        (
          await sessions.createSubsession(identity, projectId, parent.id, {
            task,
          })
        ).session.id,
      );
    await until("both children work", async () => {
      for (const id of children) if (!(await atWork(id))) return false;
      return true;
    });
    const counts = async () => ({
      sessions: Number(
        (
          await db
            .selectFrom("agent_sessions")
            .select(({ fn }) => fn.countAll<number>().as("count"))
            .executeTakeFirstOrThrow()
        ).count,
      ),
      delegations: Number(
        (
          await db
            .selectFrom("agent_delegations")
            .select(({ fn }) => fn.countAll<number>().as("count"))
            .executeTakeFirstOrThrow()
        ).count,
      ),
      allocations: await allocationCount(),
    });
    const before = await counts();
    const refused = sessions.createSubsession(identity, projectId, parent.id, {
      task: "three",
      workspace: "own",
    });
    await expect(refused).rejects.toBeInstanceOf(AgentDelegationDeniedError);
    await expect(refused).rejects.toThrow(
      /already has 2 active subsessions, its limit/,
    );
    expect(await counts()).toEqual(before);
    for (const id of children)
      await sessions.interruptSubsession(identity, projectId, parent.id, id);
    await until("the children rest", () => rested(...children));
  }, 120_000);

  it("brings a child's later result to its working parent, after it woke on its own", async () => {
    const parent = await sessions.create(identity, projectId);
    const child = await sessions.createSubsession(
      identity,
      projectId,
      parent.id,
      { task: "First pass", title: "Verifier" },
    );
    await until("the first result reaches the parent", async () =>
      (await replies(parent.id)).some((reply) => reply.includes("First pass")),
    );
    await until("both rest", () => rested(parent.id, child.session.id));
    // The parent works on until it hears the verdict; meanwhile the
    // child's own background command finishes, its next turn settles with
    // the result the parent waits on. The parent's harness runs by then,
    // so the result is steered into it, not carried in its prompt.
    const working = sessions.sendMessage(
      identity,
      projectId,
      parent.id,
      "[[until-heard Verdict: approve]] Waiting for the verifier",
    );
    await until("the parent works", () => atWork(parent.id));
    await sessions.notify(identity, projectId, child.session.id, {
      task: {
        type: "background_command",
        id: "tests",
        title: "Run the tests",
        status: "completed",
      },
      summary: "Run the tests finished",
      detail: "Verdict: approve",
      idempotencyKey: "tests-finished",
    });
    const settled = await working;
    expect(settled.turn.status).toBe("completed");
    // Heard in that turn, through the steer path (ADR 0278).
    const last = (await replies(parent.id)).at(-1) ?? "";
    expect(last).toContain("Steered:");
    expect(last).toContain("Verdict: approve");
  }, 120_000);
  it("starts a panel of subagents in one prepared workspace together, none waiting behind another", async () => {
    const PANEL = 12;
    // What a start that joins a prepared workspace asks of its sandbox: its
    // status, its attempt's model grant (an upload and a command), and its
    // runner (the bundle's check, its start file, the process, its input).
    // A start that prepares the workspace asks more than twice that.
    // Reading the runner's output goes on for as long as it runs, and is no
    // part of starting it.
    const JOIN_CALLS = 7;
    const parent = await sessions.create(identity, projectId, {
      agentId: "coordinator",
      workspace: { ref: "pr" },
    });
    await sessions.sendMessage(identity, projectId, parent.id, "Look around");
    const watching = {
      sandboxId: await sandboxOf(parent.id),
      calls: [] as string[],
      // The first thing a start asks of its sandbox.
      hold: "getSandboxStatus",
      held: [] as Array<() => void>,
      open: false,
    };
    const open = () => {
      watching.open = true;
      for (const release of watching.held.splice(0)) release();
    };
    claimsTried.length = 0;
    watch = watching;
    const began = Date.now();
    try {
      // Each works on until the test stops it, so none reports to its
      // parent (which would start a turn of the parent's, in this sandbox)
      // while the starts are counted.
      const creating = Promise.all(
        Array.from({ length: PANEL }, (_, index) =>
          sessions.createSubsession(identity, projectId, parent.id, {
            task: `[[hang]] Review part ${index}`,
          }),
        ),
      );
      // The starts overlap: every one of them is inside its own start,
      // waiting for the sandbox's answer, before any is let through. Starts
      // that took the workspace's claim one after another never get here:
      // the second would wait for the first, which waits at this gate.
      await until(
        "every subagent is inside its own start at once",
        async () => watching.held.length === PANEL,
        120_000,
      );
      expect(watching.held).toHaveLength(PANEL);
      open();
      const ids = (await creating).map((child) => child.session.id);
      const attempts = () =>
        db
          .selectFrom("agent_turn_attempts")
          .select(["session_id", "provider_started_at", "phases"])
          .where("session_id", "in", ids)
          .execute();
      await until(
        "every subagent's harness started",
        async () =>
          (await attempts()).filter((row) => row.provider_started_at).length ===
          PANEL,
        120_000,
      );
      const started = await attempts();
      const calls = [...watching.calls];
      const starting = calls.filter((method) => method !== "readProcessOutput");
      const tried = claimsTried.filter((name) =>
        name.startsWith("workspace-setup:"),
      );
      // A logged figure, never asserted: how long it took says nothing
      // certain on a busy machine.
      console.info(
        `[workspace-start] ${PANEL} subagents started in ${
          Math.max(
            ...started.map((row) => row.provider_started_at?.getTime() ?? 0),
          ) - began
        } ms with ${calls.length} sandbox calls: ${JSON.stringify(
          Object.fromEntries(
            [...new Set(calls)].map((method) => [
              method,
              calls.filter((made) => made === method).length,
            ]),
          ),
        )}`,
      );
      // Nothing changed in the workspace: nobody waited for it, and nobody
      // so much as tried for its claim.
      expect(
        started.filter((row) =>
          JSON.stringify(row.phases).includes("workspace.wait"),
        ),
      ).toEqual([]);
      expect(tried).toEqual([]);
      // Each start asked its sandbox for its own few things, however many
      // started with it, and not for what preparing a workspace asks.
      expect(calls.filter((method) => method === watching.hold)).toHaveLength(
        PANEL,
      );
      expect(starting.length).toBeLessThanOrEqual(PANEL * JOIN_CALLS);
      for (const id of ids)
        await sessions.interruptSubsession(identity, projectId, parent.id, id);
      await until("the panel rests", () => rested(parent.id, ...ids), 120_000);
    } finally {
      open();
      watch = undefined;
    }
  }, 300_000);
});
