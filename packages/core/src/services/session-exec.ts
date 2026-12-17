import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  ACTIVE_TURN_STATUSES,
  type SessionMessageAuthor,
  sessionMessageAuthorSchema,
} from "@catamorphic/agent-protocol";
import type { DB, Json, JsonObject } from "@catamorphic/db";
import { shellQuote } from "@catamorphic/git";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  commandSideProcesses,
  followProcess,
  type SandboxEgress,
  type SandboxProcessProvider,
  type SandboxSide,
} from "@catamorphic/sandbox";
import {
  PROJECT_APP_DATA_DIR,
  PROJECT_WORKSPACE_ROOT,
} from "@catamorphic/workflow/project-layout";
import {
  type Expression,
  type Kysely,
  type Selectable,
  sql,
  type Transaction,
} from "kysely";
import { z } from "zod";
import type { Identity } from "../identity.js";
import { assertSessionWorkspaceAccess } from "./agent-session-access.js";
import {
  type AgentSessionsService,
  isCurrentSetupRun,
  parseSetupRun,
  type SetupRunFact,
  SetupSandboxPendingError,
} from "./agent-sessions-service.js";
import {
  ChatAudienceSchema,
  ChatKeySchema,
  keyedChatOwnerId,
} from "./chat-delivery.js";
import type { HostCallFollowOutcome } from "./host-call-waits.js";
import { HostCallParkedError } from "./host-call-waits.js";
import { outOfDiskFor, withOutOfDisk } from "./out-of-disk.js";
import { withProgram } from "./program-reader.js";
import { ReplicaClaimBusyError, withReplicaClaim } from "./replica-claims.js";
import { sandboxSecretsPrelude } from "./sandbox-secrets.js";
import {
  actionKey,
  canonical,
  json,
  namesOneChat,
  SessionKeyNotFoundError,
} from "./session-operations.js";
import {
  markWorkspaceUsed,
  type SessionWorkspaceHandle,
  SessionWorkspaceUnavailableError,
} from "./session-workspace.js";
import { EnvironmentCapacityError } from "./worker-capacity.js";
import { WORKSPACE_SETUP_EVENT } from "./workspace-events.js";
import {
  endSetupProcesses,
  narrowSandboxEgress,
  SETUP_RUN_VARIABLE,
  setupRunMarker,
} from "./workspace-setup.js";

const tracer = getTracer("@catamorphic/core");

/*
 * `host["catamorphic.sessions"].exec` (ADR 0324): a workflow's command in
 * a chat's workspace. Each execution is a session action, recorded in the
 * chat's log and answered once per idempotency key. It runs as a
 * background process whose streams go to files in the session directory;
 * a command that outlives its boundary attempt parks the step, and the
 * `session-exec:` follower reads it to its end from any replica.
 */

/** The prefix of the keys a parked execution waits by. */
export const SESSION_EXEC_WAIT_PREFIX = "session-exec:";

/** Characters of each stream the result keeps, from its end. */
export const EXEC_OUTPUT_LIMIT = 16_000;

/** Where `$WORK_PROGRAM` is, relative to the workspace root. */
export const PROGRAM_DIRECTORY = ".work-program";

const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 14_400;
/** How long past its own timeout a command's network may stay wide. */
const WIDENING_GRACE_MS = 60_000;
/**
 * How long the network lock is held without a renewal before another
 * replica may take it, and how long a start or an end waits for it.
 */
const NETWORK_LOCK_SECONDS = 60;
const NETWORK_LOCK_WAIT_MS = 5 * 60_000;
/** A start that left no process behind this long ago did not happen. */
const STALE_START_MS = 5 * 60_000;
/** How soon a command waiting for its workspace looks again. */
const WORKSPACE_RETRY_MS = 5_000;
/** How soon one waiting for its setup's new sandbox does (ADR 0355). */
const SETUP_SANDBOX_RETRY_MS = 1_000;
/** Time left in the boundary attempt for recording what was followed. */
const ATTEMPT_MARGIN_MS = 20_000;

const ENV_NAME = /^(?!WORK_PROGRAM$)[A-Za-z_][A-Za-z0-9_]*$/;

/** A path beneath the checkout: relative, no `..`. */
const RelativePath = z
  .string()
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.split("/").includes("..") &&
      !/[\0\n]/.test(value),
    { message: "cwd is a path beneath the checkout" },
  );

export const SESSION_EXEC_SCHEMA = z
  .strictObject({
    sessionId: z.string().uuid().optional(),
    key: ChatKeySchema.optional(),
    audience: ChatAudienceSchema.optional(),
    expectedStateRevision: z.number().int().nonnegative().optional(),
    idempotencyKey: z.string().min(1).max(300),
    command: z.string().min(1).max(64_000),
    in: z.enum(["session", "setup"]),
    cwd: RelativePath.optional(),
    env: z
      .record(
        z.string().regex(ENV_NAME, "env names are shell variable names"),
        z.string().max(64_000),
      )
      .optional(),
    timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).optional(),
  })
  .superRefine(namesOneChat);

export type SessionExecInput = z.infer<typeof SESSION_EXEC_SCHEMA>;

/** What a finished execution answers (`SessionExecResult` to workflows). */
export interface SessionExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** How long the command itself ran. */
  durationMs: number;
  /**
   * How long the call waited before its command started (ADR 0358): for
   * the chat's workspace or a new sandbox (ADR 0355), the program's copy
   * and the workspace's network. With `durationMs`, where a step's time in
   * a workspace went.
   */
  waitedMs: number;
  timedOut: boolean;
  /**
   * Why it failed when the disk is to blame (ADR 0336): its machine is
   * short of disk, or its output says a write found no room.
   */
  outOfDisk?: string;
}

/** Where a started execution is, as `session_actions.progress` holds it. */
interface ExecProgress {
  phase: "starting" | "running";
  at: string;
  /** The sandbox and process it runs as. */
  sandboxId?: string;
  processId?: string;
  /** An adopted start whose process is gone but recorded its exit. */
  exited?: boolean;
  startedAt?: string;
  /** When it is stopped: its timeout, or its setup's time (ADR 0324). */
  deadlineAt?: string;
  in?: "session" | "setup";
  /** The setup event whose run started it; that setup's end stops it. */
  event?: string;
  /** The widening of a command `in: "setup"` (ADR 0257). */
  widening?: string;
  /** The program commit its `$WORK_PROGRAM` copy is of, kept while it runs. */
  program?: string;
}

/** Why a command could not run here at all. */
export class SessionExecRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionExecRefusedError";
  }
}

/**
 * A run of a chat's setup event asked for a command `in: "setup"` after
 * that setup ended (ADR 0381). Said before any permission is checked: a
 * setup's run reaches the chat through its setup alone, which is over. It
 * grants nothing.
 */
export class SetupEndedError extends SessionExecRefusedError {
  constructor() {
    super(
      'The workspace setup that started this run has ended, so its commands no longer run `in: "setup"`. The workspace\'s next setup starts its runs again.',
    );
    this.name = "SetupEndedError";
  }
}

type ActionRow = Selectable<DB["session_actions"]>;

/**
 * A parked command waiting for its chat's first workspace (ADR 0394).
 * Follow the open pause to the action by primary key. A canceled workflow
 * can leave a running action behind, and a process that did start can
 * outlive its workspace. Neither should make another machine.
 */
export function waitingSessionExecs({
  db,
  tenantId,
}: {
  db: Kysely<DB>;
  tenantId: string;
}): Expression<{ id: string }> {
  const key = `^${SESSION_EXEC_WAIT_PREFIX}([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`;
  return db
    .selectFrom("workflow_pauses as pause")
    .innerJoin("session_actions as action", (join) =>
      join.on(
        "action.id",
        "=",
        sql<string>`substring(pause.wait_key from ${key})::uuid`,
      ),
    )
    .innerJoin("workflow_runs as run", "run.id", "pause.run_id")
    .innerJoin("agent_sessions as chat", "chat.id", "action.session_id")
    .innerJoin("projects as project", "project.id", "chat.project_id")
    .select("chat.id")
    .where("project.tenant_id", "=", tenantId)
    .where("pause.status", "=", "open")
    .where("pause.wait_key", "is not", null)
    .where("run.status", "=", "waiting")
    .whereRef("run.project_id", "=", "chat.project_id")
    .where("chat.status", "=", "active")
    .where("chat.allocation_id", "is", null)
    .where("action.operation", "=", "exec")
    .where("action.status", "=", "running")
    .where(sql<boolean>`action.input->>'in' = 'session'`)
    .where(sql<boolean>`action.progress->>'phase' IS DISTINCT FROM 'running'`)
    .where(
      sql<boolean>`action.created_at + make_interval(
        secs => coalesce((action.input->>'timeoutSeconds')::int, ${DEFAULT_TIMEOUT_SECONDS})
      ) > now()`,
    );
}

export class SessionExecService {
  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      sessions: AgentSessionsService;
      projectManager: import("@catamorphic/git").ProjectManager;
    },
  ) {}

  /**
   * Run, or answer for, one execution as a workflow's host call. Returns
   * the result when the command ends within the attempt; otherwise throws
   * {@link HostCallParkedError} and the step waits for it.
   */
  async execute(input: {
    caller: Identity;
    projectId: string;
    runId: string;
    author: SessionMessageAuthor;
    causation: string[];
    signal: AbortSignal;
    deadlineAt: string;
    args: unknown;
  }): Promise<Json> {
    const parsed = SESSION_EXEC_SCHEMA.parse(input.args);
    return withSpan(
      {
        tracer,
        name: "session.exec",
        attributes: {
          "catamorphic.project.id": input.projectId,
          "catamorphic.run.id": input.runId,
          "catamorphic.exec.in": parsed.in,
        },
      },
      async () => {
        const sessionId =
          parsed.sessionId ??
          (await this.deps.sessions.keyedChatId({
            projectId: input.projectId,
            key: parsed.key ?? "",
            ownerId: keyedChatOwnerId({
              caller: input.caller,
              audience: parsed.audience,
            }),
          }));
        if (!sessionId) throw new SessionKeyNotFoundError(parsed.key ?? "");
        const session = await this.deps.db
          .selectFrom("agent_sessions")
          .select([
            "id",
            "external_user_id",
            "agent_id",
            "status",
            "setup_run",
            "state_revision",
          ])
          .where("id", "=", sessionId)
          .where("project_id", "=", input.projectId)
          .executeTakeFirst();
        if (!session) throw new SessionKeyNotFoundError(parsed.key ?? "");
        // Only a run the dispatcher stamped with the event this chat is
        // setting up with now is one of its setup's runs (ADR 0355): never
        // a caller's label.
        const run = await this.setupFactOfRun(input.runId);
        const fromSetup = isCurrentSetupRun({
          setupRun: parseSetupRun(session.setup_run),
          run,
        });
        // A setup's run whose setup is over is told so (ADR 0381), not
        // that it holds no permission it never needed.
        if (
          !fromSetup &&
          parsed.in === "setup" &&
          run &&
          (await this.isSetupEvent(run.event))
        )
          throw new SetupEndedError();
        // Whom a person's terminal is for (ADR 0209): a project chat for
        // project automations holding sessions:write, a member's chat for
        // that member's workflows. A run of the chat's setup reaches it.
        if (!fromSetup)
          assertSessionWorkspaceAccess({
            identity: input.caller,
            projectId: input.projectId,
            externalUserId: session.external_user_id,
            agentId: session.agent_id,
          });
        if (session.status !== "active")
          throw new SessionExecRefusedError("This chat is closed.");
        if (
          parsed.expectedStateRevision !== undefined &&
          parsed.expectedStateRevision !== Number(session.state_revision)
        )
          throw new Error(
            "Session state changed; inspect it before retrying this action",
          );
        const key = actionKey({
          author: input.author,
          idempotencyKey: parsed.idempotencyKey,
        });
        const recorded = json(parsed);
        await this.deps.db
          .insertInto("session_actions")
          .values({
            project_id: input.projectId,
            session_id: sessionId,
            operation: "exec",
            actor: json({ ...input.author, causation: input.causation }),
            input: recorded,
            idempotency_key: key,
          })
          .onConflict((conflict) =>
            conflict.columns(["project_id", "idempotency_key"]).doNothing(),
          )
          .execute();
        const action = await this.deps.db
          .selectFrom("session_actions")
          .selectAll()
          .where("project_id", "=", input.projectId)
          .where("idempotency_key", "=", key)
          .executeTakeFirstOrThrow();
        if (
          action.operation !== "exec" ||
          canonical(action.input) !== canonical(recorded)
        )
          throw new Error(
            "This idempotency key was already used for another action",
          );
        if (action.status === "completed") return action.result;
        // A failed execution runs again when retried, as any action does.
        if (action.status === "failed")
          await this.deps.db
            .updateTable("session_actions")
            .set({ status: "pending", error: null, progress: null })
            .where("id", "=", action.id)
            .where("status", "=", "failed")
            .execute();
        const budget =
          Date.parse(input.deadlineAt) - Date.now() - ATTEMPT_MARGIN_MS;
        const outcome = await this.advance({
          actionId: action.id,
          sliceMs: Math.max(0, Math.min(budget, 60_000)),
          signal: input.signal,
        });
        if (outcome.status === "done") return outcome.output;
        if (outcome.status === "failed") throw new Error(outcome.error);
        throw new HostCallParkedError(
          `${SESSION_EXEC_WAIT_PREFIX}${action.id}`,
        );
      },
    );
  }

  /** The follower of parked executions (ADR 0324). */
  follow(args: {
    waitKey: string;
    signal: AbortSignal;
    sliceMs: number;
  }): Promise<HostCallFollowOutcome> {
    const actionId = args.waitKey.slice(SESSION_EXEC_WAIT_PREFIX.length);
    return this.advance({
      actionId,
      sliceMs: args.sliceMs,
      signal: args.signal,
    });
  }

  /**
   * Move one execution on for at most `sliceMs`: start it when it has not
   * started (waiting for the workspace as a turn would), follow it, and
   * record its end. Safe to call from any replica, again and again.
   */
  private async advance(input: {
    actionId: string;
    sliceMs: number;
    signal: AbortSignal;
  }): Promise<HostCallFollowOutcome> {
    const action = await this.deps.db
      .selectFrom("session_actions")
      .selectAll()
      .where("id", "=", input.actionId)
      .executeTakeFirst();
    if (!action)
      return { status: "failed", error: "The command's record is gone" };
    if (action.status === "completed")
      return { status: "done", output: action.result };
    if (action.status === "failed")
      return {
        status: "failed",
        error: action.error ?? "The command failed",
      };
    const args = SESSION_EXEC_SCHEMA.parse(action.input);
    const timeoutMs = (args.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
    const progress = parseProgress(action.progress);
    if (!progress || (progress.phase === "starting" && isStale(progress))) {
      const started = await this.start({
        action,
        args,
        timeoutMs,
        claimed: progress,
      }).catch(async (error: unknown) => {
        // The setup's new sandbox is being made (ADR 0355): tried again
        // shortly, within the setup's time rather than the command's.
        if (error instanceof SetupSandboxPendingError)
          return this.unclaim(action).then(() => "replacing" as const);
        // Starting, waiting for a machine (ADR 0258), or behind another
        // command's network change for longer than a start waits: tried
        // again each slice, within the command's own timeout.
        if (
          (error instanceof SessionWorkspaceUnavailableError &&
            error.reason === "starting") ||
          error instanceof EnvironmentCapacityError ||
          error instanceof ReplicaClaimBusyError
        )
          return this.unclaim(action).then(() => "waiting" as const);
        return this.fail({
          action,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      if (started === "replacing")
        return { status: "pending", retryAfterMs: SETUP_SANDBOX_RETRY_MS };
      // Waiting for the workspace: look again in a few seconds. That wait
      // counts against the command's timeout.
      if (started === "waiting")
        return Date.now() - action.created_at.getTime() > timeoutMs
          ? this.fail({
              action,
              error:
                "The chat's workspace did not start within the command's timeout",
            })
          : { status: "pending", retryAfterMs: WORKSPACE_RETRY_MS };
      if (started === "lost") return { status: "pending" };
      if ("status" in started) return started;
      return this.followRunning({ action, args, timeoutMs, ...started, input });
    }
    if (progress.phase === "starting")
      return { status: "pending", retryAfterMs: WORKSPACE_RETRY_MS };
    return this.followRunning({
      action,
      args,
      timeoutMs,
      progress,
      input,
    });
  }

  /** Start the command once: the first caller to claim it does. */
  private async start(input: {
    action: ActionRow;
    args: SessionExecInput;
    timeoutMs: number;
    claimed: ExecProgress | null;
  }): Promise<{ progress: ExecProgress } | "lost"> {
    const { action, args } = input;
    const claim: ExecProgress = {
      phase: "starting",
      at: new Date().toISOString(),
    };
    const claimed = await this.deps.db
      .updateTable("session_actions")
      .set({
        status: "running",
        progress: progressJson(claim),
        updated_at: new Date(),
      })
      .where("id", "=", action.id)
      .where("status", "in", ["pending", "running"])
      .where((eb) =>
        input.claimed
          ? eb(sql`progress->>'at'`, "=", input.claimed.at)
          : eb("progress", "is", null),
      )
      .returning("id")
      .executeTakeFirst();
    if (!claimed) return "lost";
    const setupFor = await this.setupFactOf(action);
    const tenantId = await this.tenantOf(action.project_id);
    const caller = await this.callerOf(action);
    const workspace = await this.deps.sessions.commandWorkspace({
      tenantId,
      projectId: action.project_id,
      sessionId: action.session_id,
      setupFor,
      in: args.in,
      start: true,
      firstAttempt: action.status === "pending",
      ...(caller ? { caller } : {}),
    });
    const { handle, setup } = workspace;
    const processes = processesOf(handle);
    await markWorkspaceUsed({ db: this.deps.db, sessionId: action.session_id });
    // A setup's commands end with its time (ADR 0324).
    const deadline = Math.min(
      Date.now() + input.timeoutMs,
      setup ? Date.parse(setup.deadline) : Number.POSITIVE_INFINITY,
    );
    const base: Omit<ExecProgress, "phase" | "at"> = {
      sandboxId: handle.sandboxId,
      in: args.in,
      deadlineAt: new Date(deadline).toISOString(),
      ...(setup ? { event: setup.event } : {}),
    };
    // A start that stopped after its process began, on this replica or
    // another, left that process or its exit behind: adopt it.
    const adopted = await this.adopt({ handle, action });
    if (adopted) {
      const progress: ExecProgress = {
        phase: "running",
        at: new Date().toISOString(),
        startedAt: action.updated_at.toISOString(),
        ...base,
        ...adopted,
      };
      await this.writeProgress({ action, claim, progress });
      return { progress };
    }
    if (deadline <= Date.now())
      throw new SessionExecRefusedError(
        "The setup's time is up, so the command did not start",
      );
    const commit = await this.programCommitOf(action);
    // Named from the start, so a cleanup another start runs meanwhile
    // keeps this commit's copy (ADR 0336).
    if (commit)
      await this.deps.db
        .updateTable("session_actions")
        .set({ progress: progressJson({ ...claim, program: commit }) })
        .where("id", "=", action.id)
        .where(sql<boolean>`progress->>'at' = ${claim.at}`)
        .execute();
    const program = commit
      ? await this.copyProgram({
          handle,
          tenantId,
          projectId: action.project_id,
          commit,
          keep: await this.programsInUse({ action }),
        })
      : undefined;
    const network = args.in === "setup" ? setup?.network : undefined;
    await handle.provider.uploadFiles(
      handle.sandboxId,
      {
        "command.sh": `${args.command}\n`,
        "run.sh": execScript({
          ...(args.cwd ? { cwd: args.cwd } : {}),
          ...(program ? { program } : {}),
          // A command in setup has no grants or secrets file (ADR 0257).
          loadSecrets: args.in === "session",
        }),
      },
      `${handle.sessionDirectory}/exec/${action.id}`,
    );
    // Network changes and starts are ordered per workspace (its sharers'
    // commands run in one sandbox, ADR 0322): a command never starts on a
    // sandbox another's widening holds, nor widens one a session command
    // runs in, and a narrowing waits for the last widening.
    const shared = await this.workspaceOf(action);
    const db = this.deps.db;
    return this.withNetworkLock(shared.key, async () => {
      const running = await runningExecs(db, {
        sessionIds: shared.sessionIds,
        except: action.id,
        sandboxId: handle.sandboxId,
      });
      // A command of a setup's run starts only while that setup is the
      // chat's current one: one that ended, or ran out of time, already
      // stopped its commands and narrowed the sandbox (ADR 0324).
      if (setup) {
        const chat = await db
          .selectFrom("agent_sessions")
          .select("setup_run")
          .where("id", "=", action.session_id)
          .executeTakeFirst();
        const live = parseSetupRun(chat?.setup_run ?? null);
        if (
          live?.event !== setup.event ||
          Date.parse(live.deadline) <= Date.now()
        )
          throw new SessionExecRefusedError(
            "The setup ended before the command started",
          );
        // Its sandbox is being made again since this start reached it
        // (ADR 0355): it starts in the new one.
        if (live.kept && live.requested) throw new SetupSandboxPendingError();
      }
      // Nor while the Environment's own setup has it on the setup's
      // network (ADR 0257), unless it is a run of that setup's own event.
      if (
        args.in === "session" &&
        (running.some((other) => other.widening) ||
          (!setup && (await setupWidened(db, shared.key))))
      )
        throw new SessionExecRefusedError(
          "The chat's workspace is on its setup's network for a setup command; a command in the session runs once it is narrow again",
        );
      if (network && running.some((other) => other.in === "session"))
        throw new SessionExecRefusedError(
          "A command in the session is running in this workspace, so it cannot be given the setup's network",
        );
      const current = await db
        .selectFrom("session_actions")
        .select("progress")
        .where("id", "=", action.id)
        .executeTakeFirstOrThrow();
      if (parseProgress(current.progress)?.at !== claim.at) return "lost";
      const widening = network
        ? await this.widen({ handle, network, until: deadline })
        : undefined;
      const started = await processes.startProcess({
        sandboxId: handle.sandboxId,
        command: `bash ${shellQuote(`${execDirectory(action.id)}/run.sh`)}`,
        cwd: handle.projectDirectory,
        name: processName(action.id),
        env: {
          ...(setup && args.in === "setup" ? setup.env : {}),
          ...(args.env ?? {}),
          // Marked, so what it starts is found again when its setup ends
          // (ADR 0358): nothing holding the setup's secrets runs on.
          ...(args.in === "setup"
            ? {
                [SETUP_RUN_VARIABLE]: setupRunMarker({
                  sandboxId: handle.sandboxId,
                  part: action.id,
                }),
              }
            : {}),
        },
      });
      const progress: ExecProgress = {
        phase: "running",
        at: new Date().toISOString(),
        processId: started.processId,
        startedAt: new Date().toISOString(),
        ...base,
        ...(widening ? { widening } : {}),
        ...(commit ? { program: commit } : {}),
      };
      await db
        .updateTable("session_actions")
        .set({ progress: progressJson(progress), updated_at: new Date() })
        .where("id", "=", action.id)
        .execute();
      return { progress };
    });
  }

  /**
   * The process an earlier start of this execution left, found by its
   * name, or the exit it recorded: never started twice.
   */
  private async adopt(input: {
    handle: SessionWorkspaceHandle;
    action: ActionRow;
  }): Promise<Pick<ExecProgress, "processId" | "exited"> | undefined> {
    const { handle, action } = input;
    const processes = processesOf(handle);
    const found = (
      await processes.listProcesses({ sandboxId: handle.sandboxId })
    ).find((process) => process.name === processName(action.id));
    if (found) return { processId: found.processId };
    const exit = await handle.provider.executeCommand(
      handle.sandboxId,
      `cat ${shellQuote(`${execDirectory(action.id)}/exit`)} 2>/dev/null || true`,
      { cwd: handle.projectDirectory, timeout: 60 },
    );
    return exit.result.trim() ? { exited: true } : undefined;
  }

  private async writeProgress(input: {
    action: ActionRow;
    claim: ExecProgress;
    progress: ExecProgress;
  }): Promise<void> {
    await this.deps.db
      .updateTable("session_actions")
      .set({ progress: progressJson(input.progress), updated_at: new Date() })
      .where("id", "=", input.action.id)
      .where(sql<boolean>`progress->>'at' = ${input.claim.at}`)
      .execute();
  }

  private async widen(args: {
    handle: SessionWorkspaceHandle;
    network: { egress: SandboxEgress };
    until: number;
  }): Promise<string> {
    const { provider, sandboxId } = args.handle;
    if (!provider.widenEgress)
      throw new SessionExecRefusedError(
        "This machine cannot widen a sandbox's network, so the setup's network cannot be given",
      );
    const id = randomUUID();
    await provider.widenEgress({
      sandboxId,
      egress: args.network.egress,
      id,
      // The machine narrows by itself soon after the setup's time is up.
      until: new Date(args.until + WIDENING_GRACE_MS).toISOString(),
    });
    return id;
  }

  /**
   * Run `work` holding the workspace's network lock, so widenings,
   * narrowings and starts in one sandbox happen one at a time on every
   * replica. It is a claim in Postgres (ADR 0193), renewed while the work
   * runs, and not a transaction: what it guards talks to the machine, and a
   * worker's operations travel through the database, which a
   * single-connection one (PGlite) cannot answer while a transaction is
   * open. One that stays held past the wait fails the caller, which tries
   * again.
   */
  private withNetworkLock<T>(
    workspaceSessionId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return withReplicaClaim({
      db: this.deps.db,
      name: `work-exec-network:${workspaceSessionId}`,
      ttlSeconds: NETWORK_LOCK_SECONDS,
      waitMs: NETWORK_LOCK_WAIT_MS,
      pollMs: 50,
      operation: () => work(),
    });
  }

  /**
   * The workspace a chat's commands run in (ADR 0322): its workspace
   * session, which keys the network lock, and every session sharing it.
   */
  private async workspaceOf(action: {
    session_id: string;
  }): Promise<{ key: string; sessionIds: string[] }> {
    const chat = await this.deps.db
      .selectFrom("agent_sessions")
      .select("workspace_session_id")
      .where("id", "=", action.session_id)
      .executeTakeFirst();
    const key = chat?.workspace_session_id ?? action.session_id;
    const sharers = await this.deps.db
      .selectFrom("agent_sessions")
      .select("id")
      .where((eb) =>
        eb.or([eb("id", "=", key), eb("workspace_session_id", "=", key)]),
      )
      .execute();
    return {
      key,
      sessionIds: [
        ...new Set([action.session_id, ...sharers.map((row) => row.id)]),
      ],
    };
  }

  /** Follow a started command for one slice; record its end. */
  private async followRunning(args: {
    action: ActionRow;
    args: SessionExecInput;
    timeoutMs: number;
    progress: ExecProgress;
    input: { sliceMs: number; signal: AbortSignal };
  }): Promise<HostCallFollowOutcome> {
    const { action, progress } = args;
    const startedAt = Date.parse(progress.startedAt ?? progress.at);
    const deadline = progress.deadlineAt
      ? Date.parse(progress.deadlineAt)
      : startedAt + args.timeoutMs;
    const caller = await this.callerOf(action);
    const reached = await this.deps.sessions
      .commandWorkspace({
        tenantId: await this.tenantOf(action.project_id),
        projectId: action.project_id,
        sessionId: action.session_id,
        setupFor: await this.setupFactOf(action),
        in: "session",
        start: false,
        ...(caller ? { caller } : {}),
      })
      .then(
        (workspace) => workspace.handle,
        () => undefined,
      );
    const stopped = (stderr: string) =>
      this.finish({
        action,
        args: args.args,
        progress,
        result: {
          exitCode: null,
          stdout: "",
          stderr,
          durationMs: Date.now() - startedAt,
          timedOut: false,
        },
      });
    if (!reached || reached.sandboxId !== progress.sandboxId) {
      // The caller lost the chat, or the sandbox is another: whatever it
      // started there stops, and its widening ends (finish narrows).
      await this.kill({ action, progress });
      return stopped(
        reached
          ? "The chat's workspace went away while the command ran (given back, replaced, or lost with its machine)."
          : "The run can no longer reach this chat's workspace, so its command was stopped.",
      );
    }
    const handle = reached;
    const processes = processesOf(handle);
    await markWorkspaceUsed({ db: this.deps.db, sessionId: action.session_id });
    const followed = progress.processId
      ? await followProcess({
          processes,
          sandboxId: handle.sandboxId,
          processId: progress.processId,
          // Its streams go to files; only its end is read here.
          cursor: 0,
          timeoutMs: Math.max(
            0,
            Math.min(args.input.sliceMs, deadline - Date.now()),
          ),
          signal: args.input.signal,
        })
      : undefined;
    if (followed?.aborted) return { status: "pending" };
    const ended = followed ? !followed.timedOut : true;
    const overdue = !ended && Date.now() >= deadline;
    if (!ended && !overdue) return { status: "pending" };
    if (overdue) await this.kill({ action, progress });
    const read = async (file: "stdout" | "stderr" | "exit") =>
      handle.provider
        .executeCommand(
          handle.sandboxId,
          `tail -c ${EXEC_OUTPUT_LIMIT} ${shellQuote(`${execDirectory(action.id)}/${file}`)} 2>/dev/null || true`,
          { cwd: handle.projectDirectory, timeout: 60 },
        )
        .then(
          (result) => result.result,
          () => "",
        );
    const recorded = followed
      ? undefined
      : Number.parseInt(await read("exit"), 10);
    return this.finish({
      action,
      args: args.args,
      progress,
      handle,
      result: {
        exitCode: overdue
          ? null
          : followed
            ? followed.exitCode
            : Number.isNaN(recorded) || recorded === undefined
              ? null
              : recorded,
        stdout: await read("stdout"),
        stderr: await read("stderr"),
        durationMs: Date.now() - startedAt,
        timedOut: overdue,
      },
    });
  }

  /** Stop an execution's process, wherever its sandbox is now. */
  private async kill(input: {
    action: ActionRow;
    progress: ExecProgress;
  }): Promise<void> {
    if (!input.progress.processId || !input.progress.sandboxId) return;
    const sandbox = await this.deps.sessions.chatSandbox({
      projectId: input.action.project_id,
      sessionId: input.action.session_id,
    });
    if (sandbox?.sandboxId !== input.progress.sandboxId) return;
    await processesOf(sandbox)
      .signalProcess({
        sandboxId: sandbox.sandboxId,
        processId: input.progress.processId,
        signal: "SIGKILL",
      })
      .catch(() => {});
  }

  /**
   * After the runs of a chat's setup event ended however they ended (ADRs
   * 0324, 0355): every command they started is stopped and recorded, and a
   * sandbox they widened is narrowed, failing closed: a sandbox that cannot
   * be narrowed is stopped and this throws, so preparation never goes on
   * with it wide.
   */
  async endSetup(input: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    event: string;
    network: boolean;
  }): Promise<void> {
    // The setup is no longer the chat's current one, so no command of it
    // starts from now (the start checks under the lock); one that started
    // already has recorded its process once the lock is free.
    const shared = await this.workspaceOf({
      session_id: input.sessionId,
    });
    await this.withNetworkLock(shared.key, async () => {});
    const actions = await this.deps.db
      .selectFrom("session_actions")
      .selectAll()
      .where("session_id", "=", input.sessionId)
      .where("operation", "=", "exec")
      .where("status", "in", ["pending", "running"])
      .where(sql<boolean>`progress->>'event' = ${input.event}`)
      .execute();
    for (const action of actions) {
      const progress = parseProgress(action.progress);
      if (!progress) continue;
      await this.kill({ action, progress });
      await this.finish({
        action,
        args: SESSION_EXEC_SCHEMA.parse(action.input),
        progress,
        result: {
          exitCode: null,
          stdout: "",
          stderr:
            "The setup ended before the command did, so the command was stopped.",
          durationMs:
            Date.now() - Date.parse(progress.startedAt ?? progress.at),
          timedOut: false,
        },
      });
    }
    const sandbox = await this.deps.sessions.chatSandbox({
      projectId: input.projectId,
      sessionId: input.sessionId,
    });
    if (!sandbox) return;
    // Nothing any part of the setup started runs on once it ended (ADR
    // 0358): the chat's credentials and the agent arrive next. A failure
    // fails the preparation, as a sandbox left wide does.
    await endSetupProcesses({
      provider: sandbox.provider,
      sandboxId: sandbox.sandboxId,
      projectDir: sandbox.projectDirectory,
    });
    if (!input.network) return;
    await this.withNetworkLock(shared.key, () =>
      narrowSandboxEgress({
        provider: sandbox.provider,
        sandboxId: sandbox.sandboxId,
        id: randomUUID(),
      }),
    );
  }

  /**
   * Record the execution's end in its action and the chat's log, its
   * output masked by every secret value the chat received (ADR 0206). Its
   * widening ends; the sandbox narrows once no other holds one.
   */
  private async finish(args: {
    action: ActionRow;
    args: SessionExecInput;
    progress: ExecProgress;
    result: Omit<SessionExecResult, "waitedMs">;
    /** The workspace it ran in, when it was reached. */
    handle?: SessionWorkspaceHandle;
  }): Promise<HostCallFollowOutcome> {
    const { action } = args;
    // What a command in setup left running holds the setup's secrets in its
    // environment (ADR 0358): ended with it, before its network narrows.
    if (args.progress.in === "setup" && args.progress.sandboxId)
      await this.endLeftovers({
        action,
        sandboxId: args.progress.sandboxId,
      }).catch((error: unknown) =>
        console.warn(
          `[catamorphic] Could not end what a setup command left running in session ${action.session_id}`,
          error,
        ),
      );
    if (args.progress.widening) await this.endWidening(args);
    const mask = await this.deps.sessions.chatSecretMask({
      tenantId: await this.tenantOf(action.project_id),
      projectId: action.project_id,
      sessionId: action.session_id,
    });
    const failed = args.result.exitCode !== 0 || args.result.timedOut;
    const outOfDisk = failed
      ? await outOfDiskFor({
          db: this.deps.db,
          sessionId: action.session_id,
          texts: [args.result.stderr, args.result.stdout],
        })
      : undefined;
    const result: SessionExecResult = {
      ...args.result,
      // From the call to the command's start: what it waited for.
      waitedMs: Math.max(
        0,
        Date.parse(args.progress.startedAt ?? args.progress.at) -
          action.created_at.getTime(),
      ),
      stdout: mask.text(args.result.stdout),
      stderr: mask.text(args.result.stderr),
      ...(outOfDisk ? { outOfDisk } : {}),
    };
    const output = json(result);
    const actor = actorOf(action);
    await this.deps.db.transaction().execute(async (trx) => {
      const owned = await trx
        .updateTable("session_actions")
        .set({
          status: "completed",
          result: output,
          error: null,
          lease_expires_at: null,
          lease_owner: null,
          updated_at: new Date(),
        })
        .where("id", "=", action.id)
        .where("status", "in", ["pending", "running"])
        .returning("id")
        .executeTakeFirst();
      if (!owned) return;
      await this.deps.sessions.recordActionWithin(trx, {
        sessionId: action.session_id,
        actionId: action.id,
        status: "completed",
        actor: actor.author,
        text: execLabel({ args: args.args, result }),
        data: {
          sessionAction: {
            id: action.id,
            operation: "exec",
            status: "completed",
            result: {
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              durationMs: result.durationMs,
              waitedMs: result.waitedMs,
            },
          },
          causation: actor.causation,
        } satisfies JsonObject,
      });
    });
    const final = await this.deps.db
      .selectFrom("session_actions")
      .select(["result", "status", "error"])
      .where("id", "=", action.id)
      .executeTakeFirstOrThrow();
    // Its result is kept; its streams' files leave the workspace (ADR 0336).
    if (final.status === "completed")
      await this.removeOutput(action, args.handle);
    return final.status === "completed"
      ? { status: "done", output: final.result }
      : { status: "failed", error: final.error ?? "The command failed" };
  }

  /**
   * End what one command in setup left running in its sandbox, where the
   * chat still works in that sandbox.
   */
  private async endLeftovers(input: {
    action: ActionRow;
    sandboxId: string;
  }): Promise<void> {
    const sandbox = await this.deps.sessions.chatSandbox({
      projectId: input.action.project_id,
      sessionId: input.action.session_id,
    });
    if (sandbox?.sandboxId !== input.sandboxId) return;
    await endSetupProcesses({
      provider: sandbox.provider,
      sandboxId: sandbox.sandboxId,
      projectDir: sandbox.projectDirectory,
      part: input.action.id,
    });
  }

  /**
   * Remove an execution's folder from the chat's workspace once its result
   * is recorded: a test run's output would otherwise stay there for the
   * life of the workspace. Best effort; a workspace that went away took it.
   */
  private async removeOutput(
    action: ActionRow,
    reached?: SessionWorkspaceHandle,
  ): Promise<void> {
    const handle =
      reached ??
      (await this.deps.sessions
        .chatSandbox({
          projectId: action.project_id,
          sessionId: action.session_id,
        })
        .catch(() => undefined));
    if (!handle) return;
    await handle.provider
      .executeCommand(
        handle.sandboxId,
        `rm -rf ${shellQuote(execDirectory(action.id))}`,
        { cwd: handle.projectDirectory, timeout: 60 },
      )
      .catch(() => {});
  }

  /**
   * End one command's widening: the sandbox narrows when no other running
   * command holds one, so parallel setup commands never cut each other.
   * A sandbox that cannot be narrowed is stopped (ADR 0257).
   */
  private async endWidening(args: {
    action: ActionRow;
    progress: ExecProgress;
  }): Promise<void> {
    const { action, progress } = args;
    const shared = await this.workspaceOf(action);
    const db = this.deps.db;
    await this.withNetworkLock(shared.key, async () => {
      await db
        .updateTable("session_actions")
        .set({ progress: sql<Json>`progress - 'widening'` })
        .where("id", "=", action.id)
        .execute();
      const others = await runningExecs(db, {
        sessionIds: shared.sessionIds,
        except: action.id,
        ...(progress.sandboxId ? { sandboxId: progress.sandboxId } : {}),
      });
      if (others.some((other) => other.widening)) return;
      const sandbox = await this.deps.sessions.chatSandbox({
        projectId: action.project_id,
        sessionId: action.session_id,
      });
      if (!sandbox || sandbox.sandboxId !== progress.sandboxId) return;
      await narrowSandboxEgress({
        provider: sandbox.provider,
        sandboxId: sandbox.sandboxId,
        id: progress.widening ?? randomUUID(),
      }).catch(() => {
        // Stopped by narrowSandboxEgress: closed, as ADR 0257 wants.
      });
    });
  }

  /** Give a start back that found no workspace yet, for the next slice. */
  private async unclaim(action: ActionRow): Promise<void> {
    await this.deps.db
      .updateTable("session_actions")
      .set({ progress: null, updated_at: new Date() })
      .where("id", "=", action.id)
      .where(sql<boolean>`progress->>'phase' = 'starting'`)
      .execute();
  }

  private async fail(given: {
    action: ActionRow;
    error: string;
  }): Promise<HostCallFollowOutcome> {
    const { action } = given;
    // A start that found no room says so (ADR 0336).
    const args = {
      ...given,
      error: withOutOfDisk(
        given.error,
        await outOfDiskFor({
          db: this.deps.db,
          sessionId: action.session_id,
          texts: [given.error],
        }),
      ),
    };
    const actor = actorOf(action);
    await this.deps.db.transaction().execute(async (trx) => {
      const failed = await trx
        .updateTable("session_actions")
        .set({
          status: "failed",
          error: args.error,
          progress: null,
          updated_at: new Date(),
        })
        .where("id", "=", action.id)
        .where("status", "in", ["pending", "running"])
        .returning("id")
        .executeTakeFirst();
      if (!failed) return;
      await this.deps.sessions.recordActionWithin(trx, {
        sessionId: action.session_id,
        actionId: action.id,
        status: "failed",
        actor: actor.author,
        text: `A workflow's command could not run: ${args.error.slice(0, 500)}`,
        data: {
          sessionAction: {
            id: action.id,
            operation: "exec",
            status: "failed",
          },
          causation: actor.causation,
        },
      });
    });
    return { status: "failed", error: args.error };
  }

  /**
   * Copy the program the run executes (its `.work/` at its deployed
   * commit) into its own folder, `.work-program/<commit>`, outside the
   * checkout, once per commit per sandbox, write bits removed. It appears
   * whole or not at all: uploaded beside it, then renamed into place.
   * Returns its path from the project folder, for `$WORK_PROGRAM`.
   */
  private async copyProgram(args: {
    handle: SessionWorkspaceHandle;
    tenantId: string;
    projectId: string;
    commit: string;
    /** Commits whose copies other running executions use. */
    keep: readonly string[];
  }): Promise<string> {
    const folder = `../${PROGRAM_DIRECTORY}/${args.commit}`;
    let program: Record<string, string> | undefined;
    // Where the command runs, and beside the agent: in a sandbox that runs
    // commands apart (ADR 0332) the agent's copy is the one its commands
    // cannot change. One container is asked twice otherwise.
    for (const side of ["commands", "agent"] as const) {
      program = await this.copyProgramTo({ ...args, side, folder, program });
    }
    return folder;
  }

  /** Program commits of the other executions running in this workspace. */
  /**
   * The program commits a workspace's chats may still read (ADR 0336): those
   * of its executions still running or starting, of any that ran within the
   * retention, and of any that ran since the oldest turn still queued or
   * working there began (at most a week back), since a workflow hands the
   * path to a turn.
   */
  private async programsInUse(args: { action: ActionRow }): Promise<string[]> {
    const shared = await this.workspaceOf(args.action);
    const turn = await this.deps.db
      .selectFrom("agent_turns")
      .select(sql<Date | null>`min(created_at)`.as("since"))
      .where("session_id", "in", shared.sessionIds)
      .where("status", "in", ["queued", ...ACTIVE_TURN_STATUSES])
      .executeTakeFirst();
    const retention = new Date(
      Date.now() - PROGRAM_COPY_RETENTION_MINUTES * 60_000,
    );
    // A turn waiting for days keeps no more than a week back.
    const cap = new Date(Date.now() - PROGRAM_COPY_TURN_CAP_DAYS * 86_400_000);
    const since =
      turn?.since && turn.since < retention
        ? turn.since < cap
          ? cap
          : turn.since
        : retention;
    const rows = await this.deps.db
      .selectFrom("session_actions")
      .select("progress")
      .where("session_id", "in", shared.sessionIds)
      .where("operation", "=", "exec")
      .where("id", "!=", args.action.id)
      .where((eb) =>
        eb.or([eb("status", "=", "running"), eb("updated_at", ">=", since)]),
      )
      .execute();
    return [
      ...new Set(
        rows.flatMap((row) => parseProgress(row.progress)?.program ?? []),
      ),
    ];
  }

  /** One side's copy; returns the program's files once they were read. */
  private async copyProgramTo(args: {
    handle: SessionWorkspaceHandle;
    tenantId: string;
    projectId: string;
    commit: string;
    keep: readonly string[];
    side: SandboxSide;
    folder: string;
    program: Record<string, string> | undefined;
  }): Promise<Record<string, string> | undefined> {
    const { handle, folder, side } = args;
    // A copy used again is used now: its time is what a cleanup reads for
    // a copy Work has no record of (ADR 0336).
    const present = await handle.provider.executeCommand(
      handle.sandboxId,
      `test -d ${shellQuote(folder)} && { touch -c ${shellQuote(folder)} 2>/dev/null; echo present; } || true`,
      { cwd: handle.projectDirectory, timeout: 60, side },
    );
    if (present.result.trim() === "present") return args.program;
    const program = args.program ?? (await this.programFiles(args));
    const root = path.posix.dirname(handle.projectDirectory);
    const staging = `${PROGRAM_DIRECTORY}/.staging-${randomUUID()}`;
    await handle.provider.uploadFiles(
      handle.sandboxId,
      { ...program, ".work-program-commit": args.commit },
      `${root}/${staging}`,
      { side },
    );
    // Renamed whole into place; a copy another start put there first wins.
    // A start that lost the race between its look and its rename moved its
    // copy into the winner's folder (permissions do not stop root), so it
    // takes that copy out again: `mv -T` would refuse, but not every
    // sandbox's `mv` has it.
    const nested = `${folder}/${path.posix.basename(staging)}`;
    const placed = await handle.provider.executeCommand(
      handle.sandboxId,
      [
        `chmod -R a-w ${shellQuote(`../${staging}`)}`,
        `if [ -d ${shellQuote(folder)} ]; then chmod -R u+w ${shellQuote(`../${staging}`)} && rm -rf ${shellQuote(`../${staging}`)}; else mv ${shellQuote(`../${staging}`)} ${shellQuote(folder)} || { test -d ${shellQuote(folder)} && chmod -R u+w ${shellQuote(`../${staging}`)} 2>/dev/null; rm -rf ${shellQuote(`../${staging}`)}; }; fi`,
        `if [ -e ${shellQuote(nested)} ]; then chmod -R u+w ${shellQuote(nested)} 2>/dev/null; rm -rf ${shellQuote(nested)}; fi`,
        `test -d ${shellQuote(folder)}`,
      ].join(" && "),
      { cwd: handle.projectDirectory, timeout: 120, side },
    );
    if (placed.exitCode !== 0)
      throw new Error(
        `Could not copy the program into the workspace: ${placed.result.trim().slice(-500)}`,
      );
    // A new copy per main commit would otherwise pile up for the life of
    // the workspace (ADR 0336): copies of other commits made over a day
    // ago go, and staging a start left, unless a running execution uses
    // them. A turn handed a path within the day keeps reading it.
    await handle.provider
      .executeCommand(
        handle.sandboxId,
        programCleanup({ keep: [args.commit, ...args.keep] }),
        {
          cwd: path.posix.dirname(handle.projectDirectory),
          timeout: 120,
          side,
        },
      )
      .catch(() => {});
    return program;
  }

  /** The program's files at a commit: its `.work/` less dependencies and data. */
  private async programFiles(args: {
    tenantId: string;
    projectId: string;
    commit: string;
  }): Promise<Record<string, string>> {
    const prefix = `${PROJECT_WORKSPACE_ROOT}/`;
    const appData = `${PROJECT_APP_DATA_DIR.slice(prefix.length)}/`;
    const files = await withProgram(
      this.deps.projectManager,
      args.tenantId,
      args.projectId,
      (repo) => repo.readFilesAtRef(args.commit, { prefix }),
    );
    return Object.fromEntries(
      Object.entries(files)
        .map(([file, content]) => [file.slice(prefix.length), content])
        .filter(
          (entry): entry is [string, string] =>
            entry[0] !== undefined &&
            !entry[0].split("/").includes("node_modules") &&
            !entry[0].startsWith(appData),
        ),
    );
  }

  private async programCommitOf(action: ActionRow): Promise<string | null> {
    const runId = runIdOf(action);
    if (!runId) return null;
    const row = await this.deps.db
      .selectFrom("workflow_runs")
      .innerJoin(
        "deployment_artifacts",
        "deployment_artifacts.id",
        "workflow_runs.deployment_artifact_id",
      )
      .select("deployment_artifacts.commit_sha")
      .where("workflow_runs.id", "=", runId)
      .executeTakeFirst();
    return row?.commit_sha ?? null;
  }

  /**
   * The calling run's caller, as its host calls act (ADR 0055): stamped
   * on the run at trigger time, so a follower on any replica has it.
   */
  private async callerOf(action: ActionRow): Promise<Identity | undefined> {
    const runId = runIdOf(action);
    if (!runId) return undefined;
    const row = await this.deps.db
      .selectFrom("workflow_runs")
      .innerJoin("projects", "projects.id", "workflow_runs.project_id")
      .select([
        "projects.tenant_id",
        "workflow_runs.external_user_id",
        "workflow_runs.caller_scope",
        "workflow_runs.caller_execution_scope",
        "workflow_runs.caller_connection_scope",
        "workflow_runs.caller_project_permissions",
      ])
      .where("workflow_runs.id", "=", runId)
      .executeTakeFirst();
    if (!row?.external_user_id) return undefined;
    return identityOfRun({ ...row, external_user_id: row.external_user_id });
  }

  /** The setup event the calling run was started by, if one. */
  private async setupFactOf(action: ActionRow): Promise<SetupRunFact | null> {
    const runId = runIdOf(action);
    return runId ? this.setupFactOfRun(runId) : null;
  }

  /**
   * The Project Event a run was started by (ADR 0355), when it is a run of
   * one of the project's own automations: the stamp only the dispatcher
   * writes. A member's own automation hears a chat's setup event too, and
   * never runs commands in that setup.
   */
  private async setupFactOfRun(runId: string): Promise<SetupRunFact | null> {
    const row = await this.deps.db
      .selectFrom("workflow_runs")
      .innerJoin(
        "workflow_enablements as enablement",
        "enablement.id",
        "workflow_runs.workflow_enablement_id",
      )
      .select(["workflow_runs.event_id", "enablement.owner_kind"])
      .where("workflow_runs.id", "=", runId)
      .executeTakeFirst();
    return row?.event_id && row.owner_kind === "project"
      ? { event: row.event_id }
      : null;
  }

  /** Whether `eventId` is a workspace's setup event (ADR 0355). */
  private async isSetupEvent(eventId: string): Promise<boolean> {
    const row = await this.deps.db
      .selectFrom("project_events")
      .select("kind")
      .where("id", "=", eventId)
      .executeTakeFirst();
    return row?.kind === WORKSPACE_SETUP_EVENT;
  }

  private async tenantOf(projectId: string): Promise<string> {
    const row = await this.deps.db
      .selectFrom("projects")
      .select("tenant_id")
      .where("id", "=", projectId)
      .executeTakeFirstOrThrow();
    return row.tenant_id;
  }
}

/** Minutes a copy of another commit's program stays in a workspace. */
const PROGRAM_COPY_RETENTION_MINUTES = 24 * 60;
/** The furthest back a working turn keeps program copies, in days. */
const PROGRAM_COPY_TURN_CAP_DAYS = 7;

/**
 * The script that removes old program copies from a workspace root (ADR
 * 0336): every `.work-program/<commit>` and leftover staging folder
 * modified over a day ago, except the commits named. It runs with any
 * POSIX `sh` and busybox `find`.
 */
export function programCleanup(input: { keep: readonly string[] }): string {
  const keep = [...new Set(input.keep)].map(shellQuote).join(" ");
  return [
    `for d in ${PROGRAM_DIRECTORY}/* ${PROGRAM_DIRECTORY}/.staging-*; do`,
    '  [ -d "$d" ] || continue',
    '  name=$(basename "$d")',
    "  kept=",
    `  for k in ${keep}; do [ "$name" = "$k" ] && kept=1; done`,
    '  [ -n "$kept" ] && continue',
    `  [ -n "$(find "$d" -maxdepth 0 -mmin +${PROGRAM_COPY_RETENTION_MINUTES})" ] || continue`,
    '  chmod -R u+w "$d" 2>/dev/null; rm -rf "$d"',
    "done",
    "exit 0",
  ].join("\n");
}

/** The execution's directory, from the project folder. */
function execDirectory(actionId: string): string {
  return `../.work-session/exec/${actionId}`;
}

/**
 * The script an execution runs from the project folder: the session's
 * environment files unless it runs on the setup's own network, then
 * `$WORK_PROGRAM`, the command from `cwd`, its streams to files.
 */
export function execScript(input: {
  cwd?: string;
  /** The program's folder from the project folder, for `$WORK_PROGRAM`. */
  program?: string;
  loadSecrets: boolean;
}): string {
  return [
    'work_exec=$(cd "$(dirname "$0")" && pwd -P) || exit 1',
    ...(input.loadSecrets ? [sandboxSecretsPrelude()] : []),
    ...(input.program
      ? [
          `WORK_PROGRAM=$(cd ${shellQuote(input.program)} && pwd -P) || exit 1`,
          "export WORK_PROGRAM",
        ]
      : []),
    ...(input.cwd ? [`cd -- ${shellQuote(input.cwd)} || exit 1`] : []),
    'bash "$work_exec/command.sh" >"$work_exec/stdout" 2>"$work_exec/stderr" </dev/null',
    "work_status=$?",
    'printf \'%s\' "$work_status" > "$work_exec/exit"',
    'exit "$work_status"',
    "",
  ].join("\n");
}

function processesOf(handle: SessionWorkspaceHandle): SandboxProcessProvider {
  const processes = handle.provider.processes;
  if (!processes)
    throw new SessionExecRefusedError(
      "This machine cannot run a workflow's commands in a chat's workspace",
    );
  // A workflow's commands live on the command side alone (ADR 0332).
  return commandSideProcesses(processes);
}

function progressJson(progress: ExecProgress): Json {
  return json(progress);
}

/** The process an execution runs as, found again by its name. */
function processName(actionId: string): string {
  return `work-exec-${actionId}`;
}

/** Other executions running in a chat's sandbox, and what they hold. */
async function runningExecs(
  db: Kysely<DB> | Transaction<DB>,
  input: { sessionIds: readonly string[]; except: string; sandboxId?: string },
): Promise<ExecProgress[]> {
  const rows = await db
    .selectFrom("session_actions")
    .select("progress")
    .where("session_id", "in", [...input.sessionIds])
    .where("operation", "=", "exec")
    .where("status", "=", "running")
    .where("id", "!=", input.except)
    .execute();
  return rows
    .map((row) => parseProgress(row.progress))
    .filter(
      (progress): progress is ExecProgress =>
        progress !== null &&
        (!input.sandboxId ||
          !progress.sandboxId ||
          progress.sandboxId === input.sandboxId),
    );
}

/**
 * Whether the Environment's own setup has the workspace's sandbox on its
 * network now (ADR 0257): only its commands run there meanwhile.
 */
async function setupWidened(
  db: Kysely<DB> | Transaction<DB>,
  workspaceSessionId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("agent_sessions")
    .select("id")
    .where("id", "=", workspaceSessionId)
    .where("setup_widened_until", ">", sql<Date>`now()`)
    .executeTakeFirst();
  return row !== undefined;
}

function parseProgress(value: Json | null): ExecProgress | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const phase = value.phase;
  const at = value.at;
  if ((phase !== "starting" && phase !== "running") || typeof at !== "string")
    return null;
  const text = (field: string) => {
    const entry = value[field];
    return typeof entry === "string" ? entry : undefined;
  };
  return {
    phase,
    at,
    ...(text("sandboxId") ? { sandboxId: text("sandboxId") } : {}),
    ...(text("processId") ? { processId: text("processId") } : {}),
    ...(text("startedAt") ? { startedAt: text("startedAt") } : {}),
    ...(text("deadlineAt") ? { deadlineAt: text("deadlineAt") } : {}),
    ...(text("event") ? { event: text("event") } : {}),
    ...(text("widening") ? { widening: text("widening") } : {}),
    ...(text("program") ? { program: text("program") } : {}),
    ...(value.in === "session" || value.in === "setup" ? { in: value.in } : {}),
    ...(value.exited === true ? { exited: true } : {}),
  };
}

function isStale(progress: ExecProgress): boolean {
  return Date.now() - Date.parse(progress.at) > STALE_START_MS;
}

function runIdOf(action: ActionRow): string | null {
  const actor = action.actor;
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return null;
  return typeof actor.runId === "string" ? actor.runId : null;
}

function actorOf(action: ActionRow): {
  author: SessionMessageAuthor;
  causation: string[];
} {
  const actor =
    action.actor &&
    typeof action.actor === "object" &&
    !Array.isArray(action.actor)
      ? action.actor
      : {};
  const { causation, ...author } = actor;
  return {
    author: sessionMessageAuthorSchema.parse(author),
    causation: Array.isArray(causation)
      ? causation.filter((id): id is string => typeof id === "string")
      : [],
  };
}

/** The chat log's line for an execution: what ran, where, how it ended. */
function execLabel(input: {
  args: SessionExecInput;
  result: SessionExecResult;
}): string {
  const line = input.args.command.split("\n")[0] ?? "";
  const shown = line.length > 120 ? `${line.slice(0, 117)}...` : line;
  const more = input.args.command.includes("\n") ? " (and more lines)" : "";
  const how = input.result.timedOut
    ? "stopped at its timeout"
    : input.result.exitCode === null
      ? "stopped"
      : `exit ${input.result.exitCode}`;
  return `A workflow ran \`${shown}\`${more} in this chat's workspace${input.args.in === "setup" ? " as setup" : ""}: ${how}.`;
}

/** A run's caller from its row, as the boundary handler builds it. */
function identityOfRun(row: {
  tenant_id: string;
  external_user_id: string;
  caller_scope: Json | null;
  caller_execution_scope: Json | null;
  caller_connection_scope: Json | null;
  caller_project_permissions: Json | null;
}): Identity {
  return {
    tenantId: row.tenant_id,
    externalUserId: row.external_user_id,
    ...(Array.isArray(row.caller_scope)
      ? { scope: row.caller_scope as unknown as Identity["scope"] }
      : {}),
    ...(Array.isArray(row.caller_execution_scope)
      ? {
          executionScope:
            row.caller_execution_scope as unknown as Identity["executionScope"],
        }
      : {}),
    ...(Array.isArray(row.caller_connection_scope)
      ? {
          connectionScope:
            row.caller_connection_scope as unknown as Identity["connectionScope"],
        }
      : {}),
    ...(Array.isArray(row.caller_project_permissions)
      ? {
          projectPermissions:
            row.caller_project_permissions as unknown as Identity["projectPermissions"],
        }
      : {}),
  };
}
