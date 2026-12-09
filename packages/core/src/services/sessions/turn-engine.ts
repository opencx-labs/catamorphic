import { randomUUID } from "node:crypto";
import {
  type Attempt,
  type AttemptReason,
  INPUT_ITEM_KINDS,
  type InputItem,
  type Item,
  isInputItem,
  type JsonObject,
  type JsonValue,
  type NativeRef,
  type ProviderThread,
  type RuntimeRequest,
  type RuntimeRequestResponse,
  type SessionEvent,
  type Turn,
  type TurnEnding,
  type TurnError,
  type TurnOutcome,
} from "@catamorphic/agent-protocol";
import {
  type AttemptStart,
  type HarnessCapabilities,
  type HarnessEvent,
  type HostCall,
  type HostToolResult,
  type InterruptCause,
  RUNNER_PROTOCOL_VERSION,
  type RunnerCommandFrame,
  type RunnerFrame,
  type ThreadBinding,
} from "@catamorphic/agent-protocol/runner";
import { type DB, type Json, jsonbText } from "@catamorphic/db";
import {
  getTracer,
  setSpanCorrelation,
  withSpan,
  withTelemetryContext,
} from "@catamorphic/otel";
import { type Span, trace } from "@opentelemetry/api";
import {
  type Kysely,
  type RawBuilder,
  type Selectable,
  sql,
  type Transaction,
} from "kysely";
import type { Identity } from "../../identity.js";
import {
  type HeldTurnLease,
  type RenewedTurnLease,
  startTurnLeaseRenewal,
} from "../agent-turn-leases.js";
import { outOfDiskFor, withOutOfDisk } from "../out-of-disk.js";
import {
  ExecutorNotConnectedError,
  RemoteSandboxUnknownError,
} from "../remote-operations.js";
import { AttemptPhases, phasesEnded, phasesStarted } from "./attempt-phases.js";
import {
  buildContextHandoff,
  type ContextHandoff,
  newThreadHandoff,
  storedHandoff,
} from "./context-handoff.js";
import { NativeStateStore } from "./native-state.js";
import {
  type RequestEventSession,
  type RequestListeners,
  recordRequestsOpened,
  requestEventInput,
  requestEventSession,
  requestOpenedEvent,
} from "./request-events.js";
import {
  type ApprovalPolicy,
  approvalPolicy,
  governApproval,
} from "./request-policy.js";
import {
  endRunner,
  killProcessGroups,
  type RunnerChannel,
  type RunnerLocation,
  reattachInProcessRunner,
} from "./runner-channels.js";
import { SecretMask } from "./secret-mask.js";
import type { SessionLog } from "./session-log.js";
import {
  attemptFromRow,
  endingFromColumn,
  itemFromRow,
  providerThreadFromRow,
  requestFromRow,
  type SessionRow,
  turnFromRow,
  waitingNotificationTurn,
  waitingNotificationTurns,
} from "./session-rows.js";
import { batchStreamedRead } from "./stream-batch.js";
import {
  continuationPrompt,
  continuedNotice,
  cutShortMessage,
  cutShortNote,
  type UnaskedEnding,
  unaskedEnding,
} from "./turn-endings.js";
import {
  derivedId,
  ingestHarnessEvents,
  replaceable,
  replacementStopped,
} from "./turn-ingest.js";
import type { ClaimedTurn, TurnCommandKind, TurnQueue } from "./turn-queue.js";

const tracer = getTracer("@catamorphic/core");

/** What a runner's attempt row keeps about it (never streamed to clients). */
export interface RunnerState {
  location: RunnerLocation;
  /** Where reading continues: past the last complete frame ingested. */
  cursor: number;
  /** The harness, once its runner said hello: proof the start arrived. */
  hello: { harness: string; capabilities: HarnessCapabilities } | null;
  /**
   * Host calls taken whose result the runner has not acknowledged: answered
   * again after a takeover. Written per call, never as a whole.
   */
  calls: Record<string, HostCall>;
  /** Native state appends already applied: answered again, never applied twice. */
  applied?: Record<string, true>;
  /** Runs on its owner's sign-in or personal files (see {@link PreparedAttempt}). */
  ownerOnly?: boolean;
  /** Why only the owner's input may join it (see {@link PreparedAttempt}). */
  ownerOnlyBecause?: OwnerOnlyCause;
  /** Steered inputs the harness could not take; the attempt restarts with them. */
  restartWith: string[];
  /**
   * Its attempt ended and it was answered until it exited, or ended, or
   * found gone: nobody reattaches it again.
   */
  ended?: boolean;
  /** Steered inputs the harness took in (an accepted one never taken is queued again). */
  consumed: string[];
  /**
   * The harness began the turn on the attempt's input: a restart of an
   * attempt that never did starts that input over (ADR 0240).
   */
  started?: boolean;
  /**
   * The harness reported its first item, or its end: the attempt's
   * `harness.first-output` phase ended (ADR 0354).
   */
  output?: boolean;
  /**
   * Process groups of its own the harness started (ADR 0333): killed with
   * the runner when a restart ends it.
   */
  groups?: number[];
  interruptSentAt: string | null;
  /**
   * What a new thread in place of a lost one is told besides the
   * conversation and the turn's input (ADR 0379): the notes before the
   * input, and what a turn with no input of its own says. Kept for a
   * resumed thread, so the input is built only if it is replaced.
   */
  replacement?: { notes: string[]; continuation: string };
}

/** A host tool's answer, and whether the call's side effects are certain. */
export type HostToolHandler = (input: {
  name: string;
  input: JsonValue;
}) => Promise<HostToolResult>;

/** What preparation hands the engine for one attempt. */
export interface PreparedAttempt {
  /** The attempt's start, without the engine's own fields. */
  start: Omit<
    AttemptStart,
    | "protocol"
    | "sessionId"
    | "projectId"
    | "turnId"
    | "attemptId"
    | "reason"
    | "thread"
    | "input"
  >;
  /** Start the runner (in-process, or a process in the session's sandbox). */
  launch(): Promise<RunnerChannel>;
  /** What the agent is told before the input (a moved workspace, files left out). */
  notes?: string[];
  /** The workspace's commit before the turn, which a rollback restores. */
  checkpointBefore?: string | null;
  /**
   * The attempt runs on its owner's sign-in or personal files: only input
   * the owner wrote may join it (ADR 0199).
   */
  ownerOnly?: boolean;
  /**
   * Why: the owner's own harness sign-in (ADR 0199), or values that are
   * theirs in the workspace (personal files, secrets; ADRs 0184, 0206).
   */
  ownerOnlyBecause?: OwnerOnlyCause;
  /**
   * Every secret value the chat could repeat, by name (ADR 0206): masked
   * wherever the attempt's output is recorded, whoever wrote its input.
   */
  secretValues?: Readonly<Record<string, readonly string[]>>;
}

/** What makes an attempt its owner's alone. */
export type OwnerOnlyCause = "sign-in" | "credentials";

/** What a settled turn's finalization produced. */
export interface FinalizedTurn {
  outcome: TurnOutcome;
  checkpointAfter: string | null;
  /** Finalization itself failed (a checkpoint that could not be saved). */
  failure?: TurnError;
}

export interface TurnEngineHost {
  /** The identity a session's work runs as (its owner, ADR 0173). */
  owner(session: SessionRow): Promise<Identity | null>;
  /**
   * What a failure outside the protocol means, when the host knows (its
   * agent was removed, say); otherwise the turn fails with its message.
   */
  failureOf?(error: unknown): TurnError | undefined;
  /** The harness the session's agent runs on and how its turns recover. */
  harnessOf(input: { identity: Identity; session: SessionRow }): Promise<{
    harness: string;
    agentId: string | null;
    recovery: "continue" | "stop";
    /**
     * How long an attempt may make no progress before a stall is recorded
     * (ADR 0333); absent, never.
     */
    stallMinutes?: number;
    /** Why the agent cannot run now: the turn fails with it. */
    unavailable?: Omit<TurnError, "retrySafe">;
  }>;
  prepare(input: {
    identity: Identity;
    session: SessionRow;
    turn: Turn;
    attempt: Attempt;
    signal: AbortSignal;
  }): Promise<PreparedAttempt>;
  /** Find a sandbox runner again through the session's Allocation. */
  reattach(input: {
    identity: Identity;
    session: SessionRow;
    turn: Turn;
    attempt: Attempt;
    location: Extract<RunnerLocation, { kind: "sandbox_process" }>;
  }): Promise<RunnerChannel | undefined>;
  hostTool(input: {
    identity: Identity;
    session: SessionRow;
    turn: Turn;
    /** The attempt whose runner called the tool. */
    attempt: Attempt;
    name: string;
    input: JsonValue;
    /**
     * When the agent made the call, on this host's clock (ADR 0357): what
     * its client's limit counts from.
     */
    calledAt: number;
    /**
     * How long an answer has lately taken to reach this attempt's runner
     * and be acknowledged, when one was: what a wait ends early by.
     */
    answerTripMs?: number;
    /** Fires when the agent should stop waiting (ADR 0264). */
    stopWaiting: AbortSignal;
  }): Promise<HostToolResult>;
  finalize(input: {
    identity: Identity;
    session: SessionRow;
    turn: Turn;
    inputText: string;
    completion: { status: "completed" | "failed" | "interrupted" };
  }): Promise<FinalizedTurn>;
  /**
   * Whether the chat's owner wrote an input (ADR 0199): only theirs may
   * reach an attempt that runs on their sign-in or files.
   */
  authoredByOwner(input: {
    session: SessionRow;
    item: InputItem;
  }): Promise<boolean>;
  /** After a turn settled, outside its transaction: delegation, notifications, hooks. */
  settled(input: {
    identity: Identity;
    session: SessionRow;
    turn: Turn;
    reply: Item | null;
    /** The same turn runs again by itself: a passing failure, or nothing of it ran. */
    retrying: boolean;
    /**
     * The turn was cut short by nobody's stop and a continuation of it is
     * queued (ADR 0357).
     */
    continued: boolean;
  }): Promise<void>;
  /** This holder stopped working the turn, however it ended: let go of what it kept. */
  released?(input: { sessionId: string; turnId: string }): void;
  /**
   * Why a runner that started cannot be reattached, in words for the chat
   * (ADR 0348): the host knows when its machine was lost and which one.
   * Undefined when it knows no more than that the runner is gone.
   */
  runnerLost?(input: {
    session: SessionRow;
    location: RunnerLocation;
  }): Promise<string | undefined>;
  /**
   * Every secret value a session's sandbox could hold (ADR 0206), for a
   * holder that took a running turn over and so never prepared it.
   */
  secretValues?(input: {
    identity: Identity;
    session: SessionRow;
  }): Promise<Readonly<Record<string, readonly string[]>>>;
  /**
   * Requests that opened and that their agent waits on, after they
   * committed (ADR 0346): what tells the chat's people an agent needs them.
   */
  requestsOpened?(input: {
    session: SessionRow;
    turn: Turn;
    requests: RuntimeRequest[];
  }): Promise<void>;
  /**
   * Whether a project automation listens for a request that opens (ADR
   * 0352): an unattended chat's approval then waits for it.
   */
  requestListeners?: RequestListeners;
  /**
   * A failed attempt nothing ran in, whose failure the engine does not
   * retry by itself: whether the host knows it is passing and asks for one
   * more attempt (ADR 0228). Asked at most once per turn.
   */
  retryFailure?(input: {
    identity: Identity;
    session: SessionRow;
    turn: Turn;
    error: TurnError;
  }): Promise<{ afterMs: number; activity: string } | undefined>;
}

/** The model-facing text of an input item (its envelope included, ADR 0217). */
export type InputText = (item: InputItem) => string;

interface LocalTurn {
  claim: ClaimedTurn;
  /** Fail the turn with this before it starts (see {@link TurnEngine.runNext}). */
  refusal?: string;
  abort: AbortController;
  wake: () => void;
  waiter?: Promise<void>;
  /** The runner of the attempt running now, if any. */
  channel?: RunnerChannel;
  /** Handed back: its runner is the next holder's, never stopped here. */
  handingBack: boolean;
  /**
   * This process is stopping and the turn's runner outlives it (ADR 0367):
   * the turn is served until no call of its agent is in flight, or until
   * this time, and then handed back.
   */
  leaveBy?: number;
  /**
   * This stopping process does not stop the turn: it serves it until it
   * hands it back, and whatever the turn does meanwhile it does as itself.
   */
  served: boolean;
  /** Host calls being answered now: a hand-back waits for them. */
  answering: Set<Promise<void>>;
  /** Its attempt ended and it finalizes: it settles here, never handed back. */
  finalizing: boolean;
  /**
   * Host calls in flight stop waiting when this fires (ADR 0264): the
   * harness was handed something it reads only once they return, or told
   * to stop. Replaced as it fires, for the calls after.
   */
  waits: AbortController;
  /** Host call results sent and not acknowledged yet, by frame id: sent again. */
  results: Map<string, RunnerCommandFrame>;
  resultsSentAt: number;
  /** When each of them was first sent: its acknowledgement times the trip. */
  resultsFirstSentAt: Map<string, number>;
  /** How long the last few answers took to be acknowledged (ADR 0357). */
  answerTrips: number[];
  /**
   * The running attempt's runner clock against this host's (ADR 0357): the
   * smallest difference between when a frame was read here and when its
   * runner wrote it. That is the clocks' offset plus the fastest hand-over
   * seen, so a call's age is how much later than that its frame arrived.
   */
  clock?: { attemptId: string; least: number };
  /**
   * The secret values masked in the running attempt's output (ADR 0206);
   * undefined until this holder prepared or took over the attempt.
   */
  mask?: SecretMask;
}

/**
 * The runner state to save. Calls are added and removed one at a time, so
 * this keeps the recorded ones and adds only `added`: a whole-state write
 * never brings back a call answered meanwhile.
 */
function runnerWrite(
  runner: RunnerState,
  added: ReadonlyArray<[string, HostCall]> = [],
  /** Appends applied with the frames that carried them. */
  applied: readonly string[] = [],
) {
  const { calls: _calls, applied: _applied, ...rest } = runner;
  return sql<Json>`${jsonbText(rest)}::jsonb || jsonb_build_object(
    'calls', coalesce(runner -> 'calls', '{}'::jsonb) || ${jsonbText(Object.fromEntries(added))}::jsonb,
    'applied', coalesce(runner -> 'applied', '{}'::jsonb) || ${jsonbText(Object.fromEntries(applied.map((callId) => [callId, true])))}::jsonb)`;
}

/**
 * What an applied append is recorded as until its result is acknowledged:
 * a holder that takes over answers it again, and its entries are stored
 * already, so they are not kept twice.
 */
const APPLIED_APPEND: HostCall = { kind: "native_state.append", entries: [] };

/** Commands that leave the agent something to read or stop its step. */
const STOPS_WAITING: ReadonlySet<RunnerCommandFrame["command"]["kind"]> =
  new Set(["steer", "interrupt", "stop"]);

/** A restart for messages the stopped attempt read after all: it goes on. */
const STEER_RESTART_CONTINUE =
  "Your previous attempt at this turn was stopped. Carry on where you left off.";

/**
 * The turn a message steered into `turnId` runs as when that turn ends
 * without reading it (ADR 0240): whoever sent the message knows the turn
 * that reads it either way (ADR 0265).
 */
export function steeredTurnId(turnId: string, itemId: string): string {
  return derivedId(turnId, `steer:${itemId}`);
}

/** How a turn settled, on its `agent.turn` span (ADR 0357). */
function recordEnding(input: {
  turn: Pick<Turn, "status" | "ending">;
  continued: boolean;
}): void {
  trace.getActiveSpan()?.setAttributes({
    "catamorphic.agent.turn.status": input.turn.status,
    ...(input.turn.ending
      ? { "catamorphic.agent.turn.ending": input.turn.ending.cause }
      : {}),
    "catamorphic.agent.turn.continued": input.continued,
  });
}

/**
 * How many times in a row a turn Work's own stopping cut short is
 * continued by itself (ADR 0357): the stop after that settles the chat for
 * its person's next message.
 */
export const MAX_HOST_STOP_CONTINUATIONS = 3;

/** How many of an attempt's answers time the trip back (ADR 0357). */
const ANSWER_TRIPS_KEPT = 8;

const BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
/**
 * The longest a host's retry of a failed attempt waits (ADR 0228): the
 * turn holds its lease and reads as active meanwhile.
 */
const HOST_RETRY_MAX_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 5;
const INTERRUPT_GRACE_MS = 30_000;
/** How long a reattached runner that never said hello has to show it got its start. */
const START_GRACE_MS = 15_000;
/** How long a host result waits for the runner's acknowledgement before it is sent again. */
const RESULT_RESEND_MS = 2_000;
/**
 * How long a runner whose attempt ended is answered while its harness
 * winds down, before it is stopped. Longer than a harness's own wait for
 * its process to exit (Claude Code's is 10 s).
 */
const RUNNER_EXIT_GRACE_MS = 15_000;
/** What a stopping process keeps of its stop's time to settle its turns. */
const STOP_SETTLE_MS = 1_000;
/**
 * What a stopping process keeps of its stop's time for the turns it hands
 * back to reach a moment with no call in flight (ADR 0367).
 */
const STOP_LEAVE_MS = 3_000;
/** What a tool call answers when an earlier holder may have run it. */
const TAKEN_OVER_TOOL =
  "The machine running this turn stopped while this tool ran. It may or may not have completed: check its effects before trying again.";
/** What a tool call answers once its attempt ended. */
const ENDED_TOOL = "This turn already ended, so the tool did not run.";
/** The notice a restarted attempt leaves (ADR 0333). */
const RESTARTED_NOTICE = "turn_restarted";
/**
 * How long a restarted attempt's runner has to exit once asked, before its
 * process group is killed (ADR 0333).
 */
const RESTART_EXIT_GRACE_MS = 10_000;
/** What a restarted attempt's error says, before the reason given. */
const RESTARTED_PREFIX = "Restarted: ";
/** How much of a runner's and a harness's own output an attempt keeps (ADR 0333). */
export const DIAGNOSTICS_TAIL_CHARS = 16_000;

/** What the attempt after a restart is told (ADR 0333). */
export function restartedPrompt(reason: string): string {
  return `Your previous attempt at this turn was stopped and restarted (${reason}). Continue where you left off. First check what was already done (files, commands, messages) so you do not repeat anything that had side effects.`;
}

/**
 * Drives claimed turns (ADR 0198): prepares an attempt, starts its runner
 * (or finds it again after a takeover), ingests its frames, answers its
 * host calls, delivers commands, and settles the turn. Every step that
 * matters to another replica is in Postgres; this process's memory holds
 * only the turns it claimed (ADR 0193, rule a).
 */
export class TurnEngine {
  private readonly leases: ReturnType<typeof startTurnLeaseRenewal>;
  /** Replica memory (a): turns this process claimed, by turn id. */
  private readonly local = new Map<string, LocalTurn>();
  private readonly native: NativeStateStore;
  private stopping = false;
  /** When a stop must be done by: an in-process drain ends in time to settle. */
  private stopDeadline: number | undefined;

  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      log: SessionLog;
      queue: TurnQueue;
      workerId: string;
      host: TurnEngineHost;
      inputText: InputText;
    },
  ) {
    this.native = new NativeStateStore(deps.db);
    this.leases = startTurnLeaseRenewal({
      renew: (held) => this.renew(held),
      onError: (error) =>
        console.warn("[catamorphic] Agent lease renewal failed", error),
    });
  }

  private async renew(
    held: readonly HeldTurnLease[],
  ): Promise<readonly RenewedTurnLease[]> {
    return this.deps.queue.renewHeld({
      workerId: this.deps.workerId,
      turns: held.map((turn) => ({
        turnId: turn.turnId,
        leaseToken: turn.leaseToken,
      })),
    });
  }

  /** Turns this process runs now. */
  runningTurnIds(): string[] {
    return [...this.local.keys()];
  }

  /**
   * Stop claiming, and leave every turn held here to its next holder or
   * settled (ADRs 0246, 0357, 0367), within `timeoutMs`:
   *
   * - A turn `handBack` names (its runner survives this process: a sandbox
   *   on a worker or a member's machine; or every turn when the host starts
   *   again) is handed back. With `serve`, where another process can take
   *   it, one whose runner is in a sandbox keeps being served while the
   *   others settle and `serveUntil` is pending, so its agent's tool calls
   *   are answered for as long as this process can; then it is handed back
   *   at its first moment with no call in flight, or when time is up.
   *   Whatever it does meanwhile it does as itself: it may end, retry or
   *   restart as on any other day. One still preparing ran nothing and is
   *   handed back at once to be prepared again, as is one whose runner is
   *   in this process and goes with it. Without `serve` (a single process
   *   that starts again, with nobody to hand to meanwhile, ADR 0246) every
   *   hand-back is at once: a restart never waits on work.
   * - The rest are asked to stop and settle here.
   * - Whatever is still held when time is up is handed back, never left
   *   for its lease to lapse: the next holder takes it at once. A turn
   *   that finalizes always settles here.
   */
  async stop(input: {
    timeoutMs: number;
    handBack: (turn: {
      sessionId: string;
      /** Its runner's location, or none while its attempt prepares. */
      location: RunnerLocation | undefined;
    }) => boolean;
    /**
     * Another process can take a handed-back turn while this one stops (a
     * replica, a server its supervisor starts again): sandbox turns are
     * served until they are handed back.
     */
    serve?: boolean;
    /** Served turns are served at least until this settles. */
    serveUntil?: Promise<unknown>;
  }): Promise<void> {
    this.stopping = true;
    const deadline = Date.now() + input.timeoutMs;
    this.stopDeadline = deadline;
    const pending: Promise<void>[] = [];
    const leaving: LocalTurn[] = [];
    const settling = new Set<LocalTurn>();
    for (const local of this.local.values()) {
      // Left by an earlier stop: it is the next holder's, never
      // interrupted here.
      if (local.handingBack || local.leaveBy !== undefined) continue;
      const location = local.channel?.location;
      if (
        !local.finalizing &&
        input.handBack({ sessionId: local.claim.turn.sessionId, location })
      ) {
        // Only a runner that outlives this process is worth serving on:
        // one in this process goes with it, and one not started ran nothing.
        if (input.serve && location?.kind === "sandbox_process") {
          local.served = true;
          leaving.push(local);
        } else pending.push(this.handBack(local, "stopping"));
      } else {
        settling.add(local);
        // Nobody asked these turns to stop: Work is stopping (ADR 0357).
        pending.push(
          this.requestInterrupt(local.claim.turn.id, "host_stopped").catch(
            () => {},
          ),
        );
        local.wake();
      }
    }
    await Promise.allSettled(pending);
    let served = input.serveUntil === undefined;
    void input.serveUntil?.then(
      () => {
        served = true;
      },
      () => {
        served = true;
      },
    );
    const held = (turns: Iterable<LocalTurn>) =>
      [...turns].some((local) => this.local.get(local.claim.turn.id) === local);
    const leaveAt = deadline - STOP_LEAVE_MS;
    while ((held(settling) || !served) && Date.now() < leaveAt)
      await new Promise((resolve) => setTimeout(resolve, 100));
    for (const local of leaving) {
      local.leaveBy = deadline - STOP_SETTLE_MS;
      // Its agent's waits end now, told to wait again: they would outlast
      // this process, and whoever holds the turn next could not answer them.
      local.waits.abort();
      local.waits = new AbortController();
      local.wake();
    }
    while (this.local.size > 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    // One that finalizes is left to settle here in the moments this
    // process has left: its next holder finds it when its lease lapses.
    await Promise.allSettled(
      [...this.local.values()]
        .filter((local) => !local.finalizing)
        .map((local) => this.handBack(local, "out_of_time")),
    );
    this.leases.stop();
  }

  /**
   * Give a turn held here to its next holder, now. `reason`: this process
   * is stopping and hands it back at once (`stopping`), served it to a
   * moment with no call in flight (`quiet`), or ran out of its stop's time
   * with it still held (`out_of_time`).
   */
  private async handBack(
    local: LocalTurn,
    reason: "stopping" | "quiet" | "out_of_time",
  ): Promise<void> {
    if (local.handingBack) return;
    local.handingBack = true;
    local.abort.abort();
    await withSpan(
      {
        tracer,
        name: "agent.turn.hand_back",
        attributes: {
          "catamorphic.agent.turn.id": local.claim.turn.id,
          "catamorphic.agent.session.id": local.claim.turn.sessionId,
          "catamorphic.agent.turn.hand_back.reason": reason,
          "catamorphic.agent.turn.hand_back.calls_in_flight":
            local.answering.size,
          "catamorphic.agent.turn.hand_back.answers_unacknowledged":
            local.results.size,
        },
      },
      () =>
        this.deps.queue.handBack({
          turnId: local.claim.turn.id,
          leaseToken: local.claim.leaseToken,
        }),
    ).catch(() => {});
  }

  /** Whether this process, stopping, stops the turn (never one it serves). */
  private stops(local: LocalTurn): boolean {
    return this.stopping && !local.served;
  }

  /**
   * A turn this stopping process leaves (ADR 0367) is handed back once no
   * call of its agent is in flight here and every answer sent was
   * acknowledged, so nothing its next holder finds was left half done; or
   * when its time is up. Whether it was.
   */
  private async leftQuiet(local: LocalTurn): Promise<boolean> {
    // A turn that finalizes always settles here: its attempt ended while
    // it was served, and its runner is drained by this holder.
    if (local.leaveBy === undefined || local.finalizing) return false;
    const quiet = local.answering.size === 0 && local.results.size === 0;
    if (!quiet && Date.now() < local.leaveBy) return false;
    await this.handBack(local, quiet ? "quiet" : "out_of_time");
    return true;
  }

  private async requestInterrupt(
    turnId: string,
    cause: InterruptCause,
  ): Promise<void> {
    await this.deps.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("agent_turns")
        .selectAll()
        .where("id", "=", turnId)
        .executeTakeFirst();
      if (!row) return;
      await this.deps.queue.enqueueCommand(trx, {
        turnId,
        attemptId: row.active_attempt_id,
        kind: "interrupt",
        ...(cause === "host_stopped" ? { payload: { cause } } : {}),
      });
    });
  }

  /**
   * Claim the session's next due turn (or one whose holder's lease lapsed)
   * and run it here. False when there was none to take. With `refusal`, a
   * turn that has not started fails with it instead: its chat waited for a
   * machine as long as it may (ADR 0258).
   */
  async runNext(input: {
    sessionId: string;
    localNode?: { id: string; token: string };
    refusal?: string;
  }): Promise<boolean> {
    if (this.stopping) return false;
    const claim = await this.deps.queue.claim({
      workerId: this.deps.workerId,
      sessionId: input.sessionId,
      ...(input.localNode ? { localNode: input.localNode } : {}),
    });
    if (!claim) return false;
    await this.run(claim, input.refusal);
    return true;
  }

  private async run(claim: ClaimedTurn, refusal?: string): Promise<void> {
    let wake = () => {};
    const local: LocalTurn = {
      claim,
      ...(refusal ? { refusal } : {}),
      abort: new AbortController(),
      wake: () => wake(),
      waits: new AbortController(),
      handingBack: false,
      served: false,
      answering: new Set(),
      finalizing: false,
      results: new Map(),
      resultsSentAt: 0,
      resultsFirstSentAt: new Map(),
      answerTrips: [],
    };
    const nextWake = () =>
      new Promise<void>((resolve) => {
        wake = () => {
          wake = () => {};
          resolve();
        };
      });
    local.waiter = nextWake();
    const rearm = () => {
      local.waiter = nextWake();
    };
    this.local.set(claim.turn.id, local);
    const release = this.leases.hold({
      turnId: claim.turn.id,
      leaseToken: claim.leaseToken,
      onLost: () => local.abort.abort(),
      onCancel: () => local.wake(),
      onCommands: () => local.wake(),
    });
    try {
      // A turn is its own operation: nothing of the drainer's (a workflow
      // run, a queue job) carries into it.
      await withTelemetryContext({ attributes: {}, reset: true }, () =>
        withSpan(
          {
            tracer,
            name: "agent.turn",
            attributes: {
              "catamorphic.agent.turn.id": claim.turn.id,
              "catamorphic.agent.session.id": claim.turn.sessionId,
              "catamorphic.agent.turn.recovered": claim.recovered,
            },
          },
          (span) => this.drive(local, rearm, span),
        ),
      );
    } catch (error) {
      // Losing the lease mid-step is losing the turn, not a failure of it.
      if (error instanceof TurnLeaseLostError) local.abort.abort();
      // A disconnected machine is not a failed turn. Leave its attempt
      // and cursor intact for the next holder to reattach when it is back.
      if (error instanceof ExecutorNotConnectedError) {
        local.abort.abort();
        // This claim held nothing: the turn is as unheld as before it.
        await this.deps.queue.handBack({
          turnId: claim.turn.id,
          leaseToken: claim.leaseToken,
          unheldSince: claim.unheldSince,
        });
      }
      // Its machine holds no such sandbox (ADR 0348): the workspace's
      // Allocation was retired where the machine said so. A turn still
      // preparing ran nothing; it waits for the chat to be admitted again
      // and is prepared from the start. One that had started ends failed,
      // saying so in plain words.
      if (
        error instanceof RemoteSandboxUnknownError &&
        (await this.stillPreparing(claim.turn.id))
      ) {
        local.abort.abort();
        await this.deps.queue.handBack({
          turnId: claim.turn.id,
          leaseToken: claim.leaseToken,
        });
      }
      if (!local.abort.signal.aborted)
        console.warn("[catamorphic] A turn failed unexpectedly", error);
      if (!local.abort.signal.aborted)
        await this.failUnexpectedly(local, error).catch((settleError) =>
          console.warn(
            "[catamorphic] Could not settle a failed turn",
            settleError,
          ),
        );
    } finally {
      // A runner in this process cannot be reached by whoever holds the
      // turn next, so it stops with this holder.
      if (
        local.abort.signal.aborted &&
        local.channel?.location.kind === "in_process"
      )
        await local.channel.kill().catch(() => {});
      release();
      this.local.delete(claim.turn.id);
      this.deps.host.released?.({
        sessionId: claim.turn.sessionId,
        turnId: claim.turn.id,
      });
    }
  }

  /** The turn has not started its harness: preparing it again is safe. */
  private async stillPreparing(turnId: string): Promise<boolean> {
    const row = await this.deps.db
      .selectFrom("agent_turns")
      .select("status")
      .where("id", "=", turnId)
      .executeTakeFirst()
      .catch(() => undefined);
    return row?.status === "preparing";
  }

  // -------------------------------------------------------------------------

  private async drive(
    local: LocalTurn,
    rearm: () => void,
    span?: Span,
  ): Promise<void> {
    const { db } = this.deps;
    const turnId = local.claim.turn.id;
    const session = await db
      .selectFrom("agent_sessions")
      .selectAll()
      .where("id", "=", local.claim.turn.sessionId)
      .executeTakeFirstOrThrow();
    const identity = await this.deps.host.owner(session);
    if (!identity) {
      // The owner cannot act now (disabled, unknown): the turn waits, as
      // unheld as before this claim.
      await this.deps.queue.handBack({
        turnId,
        leaseToken: local.claim.leaseToken,
        unheldSince: local.claim.unheldSince,
      });
      return;
    }
    if (span)
      setSpanCorrelation({
        span,
        attributes: {
          "catamorphic.tenant.id": identity.tenantId,
          "user.id": identity.externalUserId,
          "catamorphic.project.id": session.project_id,
          "catamorphic.agent.session.id": session.id,
          "catamorphic.agent.turn.id": turnId,
        },
      });
    let turn = await this.loadTurn(turnId);
    // Taken over while it restarted for a steer: the attempt it superseded
    // may still be storing what it wrote, on a sandbox that outlived its
    // holder. The next attempt resumes that thread, so it comes first.
    if (local.claim.recovered && turn.status === "preparing")
      await this.drainSuperseded(local, { identity, session, turn });
    for (;;) {
      if (local.abort.signal.aborted) return;
      if (turn.status === "finalizing") {
        local.finalizing = true;
        const attempt = await this.activeAttempt(turn);
        const cursor = await this.reattachEnded(local, {
          identity,
          session,
          turn,
          attempt,
        });
        // Taken over while it finalized: what its attempt's record says
        // of its end decides as it did for the holder before (ADR 0357).
        const outcome = attemptOutcome(attempt);
        const unasked =
          attempt.ending && attempt.ending.cause !== "stopped"
            ? attempt.ending
            : // Its last holder went while it settled the stop it made.
              unaskedEnding({ status: outcome }, { hostStopping: true });
        await this.finalize(local, {
          identity,
          session,
          turn,
          attempt,
          completion: { status: outcome },
          ...(unasked ? { ending: unasked } : {}),
          started: attempt.runner?.started === true,
          ...(cursor === undefined ? {} : { cursor }),
        });
        return;
      }
      if (turn.status === "preparing") {
        // Between attempts as this process stops (ADR 0367): nothing of
        // the next one ran, so its next holder prepares it.
        if (local.leaveBy !== undefined) {
          await this.handBack(local, "quiet");
          return;
        }
        const outcome = await this.prepareAndLaunch(local, {
          identity,
          session,
          turn,
        });
        if (outcome.kind === "settled") return;
        turn = outcome.turn;
      }
      if (turn.status === "running" || turn.status === "waiting") {
        const attempt = await this.activeAttempt(turn);
        const result = await this.pump(local, rearm, {
          identity,
          session,
          turn,
          attempt,
        });
        if (result.kind === "aborted") {
          // Lost or handed back: a sandbox runner stays for whoever holds
          // the turn next; one in this process cannot be reached by anyone
          // else, so it stops with this holder.
          if (result.channel?.location.kind === "in_process")
            await result.channel.kill().catch(() => {});
          return;
        }
        if (result.kind === "lost") {
          await this.lose(local, {
            identity,
            session,
            turn: result.turn,
            attempt: result.attempt,
            reason: result.reason,
            ending: result.ending,
          });
          return;
        }
        if (result.kind === "restart") {
          turn = result.turn;
          continue;
        }
        const retried = await this.retryFailure(local, rearm, {
          identity,
          session,
          turn: result.turn,
          attempt: result.attempt,
          completion: result.completion,
          ...(result.cursor === undefined ? {} : { cursor: result.cursor }),
        });
        if (retried.kind === "settled") return;
        if (retried.kind === "retry") {
          turn = retried.turn;
          continue;
        }
        const unasked = unaskedEnding(result.completion, {
          hostStopping: this.stops(local) || result.hostStopped === true,
        });
        await this.finalize(local, {
          identity,
          session,
          turn: result.turn,
          attempt: result.attempt,
          completion: result.completion,
          ...(unasked ? { ending: unasked } : {}),
          started: result.started === true,
          ...(result.cursor === undefined ? {} : { cursor: result.cursor }),
        });
        return;
      }
      // Settled or queued meanwhile (a close, a cancel): nothing to run.
      return;
    }
  }

  /**
   * One more attempt before a failed turn settles, when its host knows the
   * failure is passing (ADR 0228): a sign-in the harness could not refresh
   * in time, though it still can be. Only for a failure nothing ran in that
   * the engine does not retry by itself (rate limits and outages queue
   * their own), and once per turn: never after an earlier attempt of it
   * failed. The turn stays active meanwhile and says so on its activity
   * line; the failed attempt keeps its error. A stop during the pause ends
   * the turn interrupted.
   */
  private async retryFailure(
    local: LocalTurn,
    rearm: () => void,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
      completion: {
        status: "completed" | "failed" | "interrupted";
        error?: TurnError;
      };
      cursor?: number;
    },
  ): Promise<
    { kind: "no" } | { kind: "settled" } | { kind: "retry"; turn: Turn }
  > {
    const { db, log } = this.deps;
    const error = ctx.completion.error;
    if (
      ctx.completion.status !== "failed" ||
      error?.retrySafe !== true ||
      error.kind === "rate_limit" ||
      error.kind === "unavailable" ||
      !this.deps.host.retryFailure ||
      local.abort.signal.aborted ||
      this.stops(local)
    )
      return { kind: "no" };
    const earlier = await db
      .selectFrom("agent_turn_attempts")
      .select("id")
      .where("turn_id", "=", ctx.turn.id)
      .where("id", "!=", ctx.attempt.id)
      .where("status", "=", "failed")
      .limit(1)
      .executeTakeFirst();
    if (earlier) return { kind: "no" };
    const retry = await this.deps.host
      .retryFailure({
        identity: ctx.identity,
        session: ctx.session,
        turn: ctx.turn,
        error,
      })
      .catch((cause: unknown) => {
        console.warn("[catamorphic] Could not judge a failed attempt", cause);
        return undefined;
      });
    if (!retry || local.abort.signal.aborted) return { kind: "no" };
    const now = new Date().toISOString();
    const failed: Attempt = {
      ...ctx.attempt,
      status: "failed",
      completedAt: now,
      error,
    };
    const waiting: Turn = {
      ...ctx.turn,
      status: "preparing",
      activity: retry.activity,
      activityAt: now,
      providerRetry: null,
      updatedAt: now,
    };
    let stopped = false;
    await db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      await log.lock(trx, ctx.turn.sessionId);
      const current = await trx
        .selectFrom("agent_turns")
        .select("cancellation_requested_at")
        .where("id", "=", ctx.turn.id)
        .executeTakeFirstOrThrow();
      // A person's stop stands: the turn ends as it failed.
      if (current.cancellation_requested_at !== null) {
        stopped = true;
        return;
      }
      await log.append(trx, {
        sessionId: ctx.turn.sessionId,
        events: [
          { type: "attempt.changed", attempt: failed },
          { type: "turn.changed", turn: waiting },
        ],
      });
    });
    if (stopped) return { kind: "no" };
    // The failed harness winds down first, storing what it wrote.
    if (local.channel && ctx.cursor !== undefined)
      await this.drainRunner(
        local,
        { ...ctx, turn: waiting, attempt: failed },
        local.channel,
        ctx.cursor,
      );
    local.results.clear();
    local.resultsFirstSentAt.clear();
    const due = Date.now() + hostRetryDelay(retry.afterMs);
    for (;;) {
      if (local.abort.signal.aborted) return { kind: "settled" };
      const current = await this.loadTurn(ctx.turn.id);
      // A person's stop ends it here. So does this process stopping:
      // nothing of the turn ran, so it runs again when Work is back
      // (ADR 0357).
      if (current.cancellationRequested || this.stops(local)) {
        await this.finalize(local, {
          identity: ctx.identity,
          session: ctx.session,
          turn: current,
          attempt: failed,
          completion: { status: "interrupted" },
          ending: { cause: "host_stopped" },
          started: false,
        });
        return { kind: "settled" };
      }
      // Served by a stopping process whose time to serve is over: the
      // attempt that failed is recorded, and the next holder prepares the
      // one after it (at once: the pause is this holder's, not the turn's).
      if (local.leaveBy !== undefined) {
        await this.handBack(local, "quiet");
        return { kind: "settled" };
      }
      const left = due - Date.now();
      if (left <= 0) return { kind: "retry", turn: current };
      // A stop wakes the pause early, and so do commands, which wait for
      // the next attempt; a lost lease ends it.
      await abortableSleep(left, local.abort.signal, local.waiter);
      rearm();
    }
  }

  /**
   * Prepare an attempt again from the start, its runner forgotten: one
   * whose runner never got its start, or went away before its harness
   * began the turn. The turn's input goes to the next runner whole.
   */
  private async prepareAgain(
    local: LocalTurn,
    turn: Turn,
    attempt: Attempt,
  ): Promise<Turn> {
    const preparing: Turn = {
      ...turn,
      status: "preparing",
      updatedAt: new Date().toISOString(),
    };
    await this.deps.db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      await trx
        .updateTable("agent_turn_attempts")
        .set({ runner: null, provider_started_at: null })
        .where("id", "=", attempt.id)
        .execute();
      await this.deps.log.append(trx, {
        sessionId: turn.sessionId,
        events: [
          {
            type: "attempt.changed",
            attempt: { ...attempt, status: "preparing" },
          },
          { type: "turn.changed", turn: preparing },
        ],
      });
    });
    return preparing;
  }

  private async loadTurn(turnId: string): Promise<Turn> {
    const row = await this.deps.db
      .selectFrom("agent_turns")
      .selectAll()
      .where("id", "=", turnId)
      .executeTakeFirstOrThrow();
    return turnFromRow(row);
  }

  private async activeAttempt(
    turn: Turn,
  ): Promise<
    Attempt & { runner: RunnerState | null; providerStartedAt: Date | null }
  > {
    const row = turn.activeAttemptId
      ? await this.deps.db
          .selectFrom("agent_turn_attempts")
          .selectAll()
          .where("id", "=", turn.activeAttemptId)
          .executeTakeFirst()
      : undefined;
    if (!row) throw new Error(`Turn ${turn.id} has no attempt`);
    return withRunner(row);
  }

  /**
   * The sandbox runners of superseded attempts nobody saw end, oldest
   * first, reattached and answered until they exit (see reattachEnded and
   * drainRunner).
   */
  private async drainSuperseded(
    local: LocalTurn,
    ctx: { identity: Identity; session: SessionRow; turn: Turn },
  ): Promise<void> {
    const rows = await this.deps.db
      .selectFrom("agent_turn_attempts")
      .selectAll()
      .where("turn_id", "=", ctx.turn.id)
      .where("status", "=", "superseded")
      .orderBy("ordinal")
      .execute();
    for (const row of rows) {
      if (local.abort.signal.aborted) return;
      const attempt = withRunner(row);
      const cursor = await this.reattachEnded(local, { ...ctx, attempt });
      if (cursor === undefined || !local.channel) continue;
      await this.drainRunner(local, { ...ctx, attempt }, local.channel, cursor);
      local.results.clear();
      local.resultsFirstSentAt.clear();
    }
  }

  /** Why the next attempt of this turn runs. */
  private async nextReason(
    turn: Turn,
  ): Promise<{ reason: AttemptReason; previous: Attempt | null }> {
    const row = await this.deps.db
      .selectFrom("agent_turn_attempts")
      .selectAll()
      .where("turn_id", "=", turn.id)
      .orderBy("ordinal", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!row) return { reason: "initial", previous: null };
    const previous = attemptFromRow(row);
    if (previous.status === "preparing")
      return { reason: previous.reason, previous };
    if (previous.status === "superseded")
      return { reason: "steer_restart", previous };
    if (previous.status === "lost") return { reason: "recovery", previous };
    if (previous.status === "restarted") return { reason: "restart", previous };
    return { reason: "retry", previous };
  }

  // -------------------------------------------------------------------------
  // Preparing and starting an attempt

  private async prepareAndLaunch(
    local: LocalTurn,
    ctx: { identity: Identity; session: SessionRow; turn: Turn },
  ): Promise<{ kind: "settled" } | { kind: "running"; turn: Turn }> {
    const { db, log } = this.deps;
    const now = () => new Date().toISOString();
    const { reason, previous } = await this.nextReason(ctx.turn);
    // A preparation that died is prepared again under the same attempt:
    // the harness was never asked to start.
    let attempt: Attempt =
      previous && previous.status === "preparing"
        ? previous
        : {
            id: randomUUID(),
            turnId: ctx.turn.id,
            sessionId: ctx.turn.sessionId,
            ordinal: (previous?.ordinal ?? 0) + 1,
            reason,
            status: "preparing",
            providerThreadId: null,
            nativeTurnRef: null,
            error: null,
            ending: null,
            createdAt: now(),
            startedAt: now(),
            completedAt: null,
          };
    let turn = ctx.turn;
    if (attempt !== previous) {
      turn = {
        ...turn,
        activeAttemptId: attempt.id,
        providerRetry: null,
        attemptCount: turn.attemptCount + 1,
        updatedAt: now(),
      };
      await db.transaction().execute(async (trx) => {
        await this.assertOwned(local, trx);
        await log.append(trx, {
          sessionId: turn.sessionId,
          events: [
            { type: "attempt.changed", attempt },
            { type: "turn.changed", turn },
          ],
        });
      });
    }
    const harness = await this.deps.host.harnessOf({
      identity: ctx.identity,
      session: ctx.session,
    });
    const { harness: bound } = await db
      .selectFrom("agent_sessions")
      .select("harness")
      .where("id", "=", turn.sessionId)
      .executeTakeFirstOrThrow();
    const refusal = local.refusal
      ? { message: local.refusal }
      : (harness.unavailable ?? null);
    if (refusal !== null) {
      await this.settle(local, {
        identity: ctx.identity,
        session: ctx.session,
        turn,
        attempt: { ...attempt, status: "failed", completedAt: now() },
        status: "failed",
        error: refusal,
        outcome: turn.outcome ?? { changedFiles: [] },
        checkpointAfter: null,
      });
      return { kind: "settled" };
    }
    const binding = await this.bindThread({
      turn,
      attempt,
      harness: harness.harness,
      bound: bound === harness.harness,
      local,
    });
    turn = binding.turn;
    attempt = binding.attempt;

    const prepared = await this.deps.host.prepare({
      identity: ctx.identity,
      session: ctx.session,
      turn,
      attempt,
      signal: local.abort.signal,
    });
    if (local.abort.signal.aborted) return { kind: "settled" };
    const current = await this.loadTurn(turn.id);
    if (current.cancellationRequested) {
      await this.settle(local, {
        identity: ctx.identity,
        session: ctx.session,
        turn: current,
        attempt: { ...attempt, status: "interrupted", completedAt: now() },
        status: "interrupted",
        outcome: { changedFiles: [] },
        checkpointAfter: null,
      });
      return { kind: "settled" };
    }
    const inputItem = turn.inputItemId
      ? await db
          .selectFrom("agent_items")
          .select("payload")
          .where("id", "=", turn.inputItemId)
          .executeTakeFirst()
      : undefined;
    // What was delivered without waking the agent reaches its next turn,
    // as do notifications waiting for a turn (ADR 0240).
    if (reason === "initial")
      await this.absorbWaitingNotifications(local, {
        session: ctx.session,
        turn,
        ownerOnly: prepared.ownerOnly === true,
      });
    const riders =
      reason === "initial"
        ? await this.riders({
            session: ctx.session,
            turn,
            ownerOnly: prepared.ownerOnly === true,
          })
        : [];
    const restartReason =
      reason === "restart" &&
      previous?.error?.message.startsWith(RESTARTED_PREFIX)
        ? previous.error.message.slice(RESTARTED_PREFIX.length)
        : undefined;
    const continuing =
      binding.binding.mode === "resume" || binding.binding.mode === "restore";
    // What cut the turn this one continues short, or the turn before it
    // when nothing continued that one (ADR 0357).
    const continued = turn.continuationOf
      ? await this.endingOf(turn.continuationOf)
      : null;
    const cutShort =
      reason === "initial" && !turn.continuationOf
        ? await this.cutShortBefore(turn)
        : undefined;
    // What a new thread is told before the input: a restart on one starts
    // the turn's input over, told why.
    const notes = (continuing: boolean) =>
      [
        reason === "restart" && !continuing
          ? restartedPrompt(restartReason ?? "asked")
          : null,
        cutShort ? cutShortNote(cutShort) : null,
        ...(prepared.notes ?? []),
      ].filter((note): note is string => Boolean(note));
    const continuation = continuationPrompt(continued);
    const { input, steered, read } = await this.attemptInput({
      turn,
      attempt,
      reason,
      inputItem: inputItem ? itemFromRow(inputItem) : null,
      riders,
      continuation,
      handoff:
        [binding.handoff, ...notes(continuing)].filter(Boolean).join("\n\n") ||
        null,
      continuing,
      ...(restartReason ? { restartReason } : {}),
    });
    if (
      prepared.checkpointBefore !== undefined &&
      turn.checkpoint.before === null
    )
      turn = {
        ...turn,
        checkpoint: { ...turn.checkpoint, before: prepared.checkpointBefore },
      };
    const start: AttemptStart = {
      ...prepared.start,
      protocol: RUNNER_PROTOCOL_VERSION,
      sessionId: turn.sessionId,
      projectId: ctx.session.project_id,
      turnId: turn.id,
      attemptId: attempt.id,
      reason,
      thread: binding.binding,
      input,
    };
    // Starting the runner and its harness is a phase of the attempt (ADR
    // 0354): the runner's hello ends it.
    await new AttemptPhases({ db, attemptId: attempt.id }).start({
      phase: "harness.start",
    });
    const channel = await prepared.launch();
    local.channel = channel;
    local.mask = new SecretMask(prepared.secretValues ?? {});
    const runner: RunnerState = {
      location: channel.location,
      cursor: 0,
      hello: null,
      calls: {},
      restartWith: [],
      // Exactly what the prompt carries: a steer arriving after it was read
      // is sent to the new attempt instead.
      consumed: steered,
      interruptSentAt: null,
      ...(prepared.ownerOnly ? { ownerOnly: true } : {}),
      ...(prepared.ownerOnly && prepared.ownerOnlyBecause
        ? { ownerOnlyBecause: prepared.ownerOnlyBecause }
        : {}),
      ...(continuing
        ? { replacement: { notes: notes(false), continuation } }
        : {}),
    };
    const running: Turn = {
      ...turn,
      status: "running",
      activity: "Working",
      activityAt: now(),
      providerRetry: null,
      updatedAt: now(),
    };
    attempt = { ...attempt, status: "running" };
    await db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      await trx
        .updateTable("agent_turn_attempts")
        .set({
          runner: runner as unknown as Json,
          provider_started_at: new Date(),
          // Its clock starts now (ADR 0333).
          progress_at: sql<Date>`now()`,
          stall_after_seconds: harness.stallMinutes
            ? harness.stallMinutes * 60
            : null,
          stalled_at: null,
        })
        .where("id", "=", attempt.id)
        .execute();
      await log.append(trx, {
        sessionId: turn.sessionId,
        events: [
          { type: "attempt.changed", attempt },
          { type: "turn.changed", turn: running },
          // Read with this turn, and its own from now on: a retry or a
          // handoff of the turn carries them too.
          ...riders.map(
            (item): SessionEvent => ({
              type: "item.changed",
              item: {
                ...item,
                turnId: turn.id,
                status: "completed",
                updatedAt: now(),
              },
            }),
          ),
          // Steered input the prompt carries is read now.
          ...read.map(
            (item): SessionEvent => ({
              type: "item.changed",
              item: { ...item, status: "completed", updatedAt: now() },
            }),
          ),
        ],
      });
    });
    await channel.send([
      { id: `start:${attempt.id}`, command: { kind: "start", attempt: start } },
    ]);
    return { kind: "running", turn: running };
  }

  /**
   * Inputs delivered `message_only` that no turn took in yet (ADR 0217),
   * oldest first. A turn on its owner's sign-in or files takes only what
   * the owner wrote (ADR 0199); the rest waits for one that may.
   */
  private async riders(input: {
    session: SessionRow;
    turn: Turn;
    ownerOnly: boolean;
  }): Promise<InputItem[]> {
    const rows = await this.deps.db
      .selectFrom("agent_items")
      .select("payload")
      .where("session_id", "=", input.turn.sessionId)
      .where("kind", "in", [...INPUT_ITEM_KINDS])
      .where("dispatch", "=", "message_only")
      .where("status", "=", "in_progress")
      .where("turn_id", "is", null)
      .orderBy("position")
      .limit(50)
      .execute();
    const items = rows.map((row) => itemFromRow(row)).filter(isInputItem);
    if (!input.ownerOnly) return items;
    const admitted: InputItem[] = [];
    for (const item of items)
      if (
        await this.deps.host.authoredByOwner({ session: input.session, item })
      )
        admitted.push(item);
    return admitted;
  }

  /**
   * Notifications waiting in a turn of their own become this turn's (ADR
   * 0240): it reads them with its input instead of leaving them queued
   * behind it, and their turn is withdrawn. Under the session's lock, so a
   * notification arriving meanwhile either joins before or waits after. A
   * turn on its owner's sign-in or files takes only what the owner wrote
   * (ADR 0199).
   */
  private async absorbWaitingNotifications(
    local: LocalTurn,
    input: { session: SessionRow; turn: Turn; ownerOnly: boolean },
  ): Promise<void> {
    const { db, log } = this.deps;
    await db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      await log.lock(trx, input.turn.sessionId);
      const now = new Date().toISOString();
      const events: SessionEvent[] = [];
      for (const waiting of await waitingNotificationTurns(
        trx,
        input.turn.sessionId,
      )) {
        if (waiting.id === input.turn.id) continue;
        const items = (
          await trx
            .selectFrom("agent_items")
            .select("payload")
            .where("turn_id", "=", waiting.id)
            .where("kind", "in", [...INPUT_ITEM_KINDS])
            .orderBy("position")
            .execute()
        )
          .map((row) => itemFromRow(row))
          .filter(isInputItem);
        if (items.length === 0) continue;
        let admitted = true;
        if (input.ownerOnly)
          for (const item of items)
            if (
              !(await this.deps.host.authoredByOwner({
                session: input.session,
                item,
              }))
            )
              admitted = false;
        if (!admitted) continue;
        events.push(
          ...items.map(
            (item): SessionEvent => ({
              type: "item.changed",
              item: { ...item, turnId: input.turn.id, updatedAt: now },
            }),
          ),
          {
            type: "turn.changed",
            turn: {
              ...waiting,
              status: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          },
        );
      }
      if (events.length > 0)
        await log.append(trx, { sessionId: input.turn.sessionId, events });
    });
  }

  /**
   * The input the harness receives (ADR 0217): what was delivered without
   * waking the agent since it last worked, the turn's own input, and the
   * inputs that joined the turn while it waited, in the order they came;
   * a handoff before them. Input steered in that no attempt took in yet is
   * read with it (ADR 0240). A restart for steered input carries only
   * what no thread took in, unless no attempt's harness began the turn on
   * the thread this attempt continues: one bound fresh (the earlier
   * attempt never reported its thread) holds nothing of the turn.
   */
  private async attemptInput(input: {
    turn: Turn;
    attempt: Attempt;
    reason: AttemptReason;
    inputItem: Item | null;
    riders: InputItem[];
    /**
     * Only these of the turn's other inputs, when set: what an attempt's
     * start carried (a new thread's input in its place, ADR 0379).
     */
    carried?: ReadonlySet<string>;
    handoff: string | null;
    /** What a turn with no input of its own (a continuation) is told. */
    continuation: string;
    /** The attempt resumes the thread earlier attempts of the turn ran on. */
    continuing: boolean;
    /** Why the attempt before was restarted, for a `restart` (ADR 0333). */
    restartReason?: string;
  }): Promise<{
    input: AttemptStart["input"];
    steered: string[];
    /** Inputs not read before that the prompt carries: read once it starts. */
    read: InputItem[];
  }> {
    const others = (
      await this.deps.db
        .selectFrom("agent_items")
        .select("payload")
        .where("turn_id", "=", input.turn.id)
        .where("kind", "in", [...INPUT_ITEM_KINDS])
        .$if(input.turn.inputItemId !== null, (query) =>
          query.where("id", "!=", input.turn.inputItemId ?? ""),
        )
        .orderBy("position")
        .execute()
    )
      .map((row) => itemFromRow(row))
      .filter(isInputItem)
      .filter((item) => !input.carried || input.carried.has(item.id));
    const earlier = (
      await this.deps.db
        .selectFrom("agent_turn_attempts")
        .select("runner")
        .where("turn_id", "=", input.turn.id)
        .where("id", "!=", input.attempt.id)
        .orderBy("ordinal")
        .execute()
    ).map((row) => row.runner as unknown as RunnerState | null);
    // What an attempt whose harness began the turn took in is on its
    // thread; what one that never began carried is not, nor is anything
    // on a thread this attempt does not continue.
    const began = input.continuing
      ? earlier.filter((runner) => runner?.started === true)
      : [];
    const taken = new Set(began.flatMap((runner) => runner?.consumed ?? []));
    // A restart goes on from where the thread is, unless no attempt ever
    // began the turn: then its input starts over, with what was steered.
    const restart =
      (input.reason === "steer_restart" || input.reason === "restart") &&
      began.length > 0;
    const base =
      input.inputItem && isInputItem(input.inputItem) ? input.inputItem : null;
    if (restart) {
      const steeredItems = others.filter((item) => !taken.has(item.id));
      const steerTexts = steeredItems.map((item) => this.deps.inputText(item));
      const body =
        input.reason === "restart"
          ? [
              restartedPrompt(input.restartReason ?? "asked"),
              ...steerTexts,
            ].join("\n\n")
          : steerTexts.length > 0
            ? `Your previous attempt at this turn was stopped so you can take in these messages that arrived while you worked:\n\n${steerTexts.join("\n\n")}`
            : // Read meanwhile, by the attempt that stopped for them.
              STEER_RESTART_CONTINUE;
      return {
        input: {
          itemId: input.inputItem?.id ?? derivedId(input.attempt.id, "input"),
          text: input.handoff ? `${input.handoff}\n\n---\n\n${body}` : body,
          attachments: steeredItems.flatMap((item) =>
            item.kind === "task_notification" ? [] : item.attachments,
          ),
        },
        // Exactly what the prompt carries: a steer for one of these is not
        // delivered again.
        steered: steeredItems.map((item) => item.id),
        read: steeredItems.filter((item) => item.status === "in_progress"),
      };
    }
    // Inputs that joined the turn while it waited (and, on a retry, what
    // its first attempt read), and steered ones no thread took in yet (an
    // attempt that never began carried them, or nothing read them); ones
    // steered into an attempt that took them reached it on their own.
    const joined = others.filter(
      (item) => item.dispatch !== "steer" || !taken.has(item.id),
    );
    const carried = [...input.riders, ...joined];
    // In the order they came, as the conversation shows them; a turn whose
    // input is gone (a continuation) carries on after what it read.
    const pieces = base
      ? [...carried, base]
          .sort((a, b) => a.position - b.position)
          .map((item) => this.deps.inputText(item))
      : [
          ...input.riders.map((item) => this.deps.inputText(item)),
          input.continuation,
          ...joined.map((item) => this.deps.inputText(item)),
        ];
    const body = pieces.join("\n\n");
    return {
      input: {
        itemId: input.inputItem?.id ?? derivedId(input.attempt.id, "input"),
        text: input.handoff ? `${input.handoff}\n\n---\n\n${body}` : body,
        attachments: [...carried, ...(base ? [base] : [])]
          .sort((a, b) => a.position - b.position)
          .flatMap((item) =>
            item.kind === "task_notification" ? [] : item.attachments,
          ),
      },
      steered: carried.map((item) => item.id),
      read: joined.filter((item) => item.status === "in_progress"),
    };
  }

  /** Why a turn ended without completing, as its record says. */
  private async endingOf(turnId: string): Promise<TurnEnding | null> {
    const row = await this.deps.db
      .selectFrom("agent_turns")
      .select("ending")
      .where("id", "=", turnId)
      .executeTakeFirst();
    return endingFromColumn(row?.ending);
  }

  /**
   * What cut the turn before this one short, when nobody had asked and
   * nothing continued it (ADR 0357): this turn's input then begins with a
   * note saying so, or its agent reads its own unfinished transcript as a
   * stop someone made. A turn withdrawn or undone does not count as the
   * one before.
   */
  private async cutShortBefore(turn: Turn): Promise<UnaskedEnding | undefined> {
    const before = await this.deps.db
      .selectFrom("agent_turns")
      .select(["status", "ending"])
      .where("session_id", "=", turn.sessionId)
      .where("ordinal", "<", turn.ordinal)
      .where("status", "not in", ["cancelled", "rolled_back"])
      .orderBy("ordinal", "desc")
      .limit(1)
      .executeTakeFirst();
    const ending = endingFromColumn(before?.ending);
    return before?.status === "interrupted" &&
      ending &&
      ending.cause !== "stopped"
      ? ending
      : undefined;
  }

  /**
   * The native thread this attempt runs on (ADR 0198): the session's
   * thread for this harness, resumed (or restored from stored state); a
   * fork of a source thread for a forked session's first turn; else a fresh
   * one, told what it missed by a recorded handoff. Each bound turn records the
   * harness it runs on, including when the agent changes harness.
   */
  private async bindThread(input: {
    turn: Turn;
    attempt: Attempt;
    harness: string;
    /** The session's latest bound turn used this harness. */
    bound: boolean;
    local: LocalTurn;
  }): Promise<{
    binding: ThreadBinding;
    turn: Turn;
    attempt: Attempt;
    handoff: string | null;
  }> {
    const { db, log } = this.deps;
    const now = new Date().toISOString();
    const rows = await db
      .selectFrom("agent_provider_threads")
      .selectAll()
      .where("session_id", "=", input.turn.sessionId)
      .orderBy("updated_at", "desc")
      .execute();
    const sameHarness = rows.find(
      (row) => row.harness === input.harness && row.status === "active",
    );
    let thread: ProviderThread;
    let binding: ThreadBinding;
    let handoffFrom: number | null = null;
    let strategy: "delta" | "full" = "full";
    if (sameHarness?.fork_source && !sameHarness.native_ref) {
      const fork = sameHarness.fork_source as unknown as {
        source: NativeRef;
        throughTurnRef?: NativeRef;
        statePath?: string;
      };
      thread = providerThreadFromRow(sameHarness);
      binding = {
        mode: "fork",
        providerThreadId: thread.id,
        source: fork.source,
        ...(fork.throughTurnRef ? { throughTurnRef: fork.throughTurnRef } : {}),
        ...(fork.statePath ? { statePath: fork.statePath } : {}),
      };
      if (
        thread.lastTurnOrdinal !== null &&
        thread.lastTurnOrdinal < input.turn.ordinal - 1
      ) {
        handoffFrom = thread.lastTurnOrdinal + 1;
        strategy = "delta";
      }
    } else if (sameHarness?.native_ref) {
      thread = providerThreadFromRow(sameHarness);
      const nativeRef = sameHarness.native_ref as unknown as NativeRef;
      // Where the thread's history ends, for a harness kept warm since.
      const last = await db
        .selectFrom("agent_turn_attempts")
        .select("native_turn_ref")
        .where("provider_thread_id", "=", thread.id)
        .where("native_turn_ref", "is not", null)
        .orderBy("created_at", "desc")
        .limit(1)
        .executeTakeFirst();
      const lastTurnRef = last?.native_turn_ref as unknown as NativeRef | null;
      binding = {
        mode: (await this.native.has({ threadId: thread.id }))
          ? "restore"
          : "resume",
        providerThreadId: thread.id,
        nativeRef,
        ...(lastTurnRef ? { lastTurnRef } : {}),
        ...(sameHarness.state_path
          ? { statePath: sameHarness.state_path }
          : {}),
      };
      if (
        thread.lastTurnOrdinal !== null &&
        thread.lastTurnOrdinal < input.turn.ordinal - 1
      ) {
        handoffFrom = thread.lastTurnOrdinal + 1;
        strategy = "delta";
      }
    } else {
      thread = sameHarness
        ? providerThreadFromRow(sameHarness)
        : {
            id: randomUUID(),
            sessionId: input.turn.sessionId,
            harness: input.harness,
            nativeRef: null,
            status: "active",
            lastTurnOrdinal: null,
            portable: false,
            createdAt: now,
            updatedAt: now,
          };
      binding = { mode: "fresh", providerThreadId: thread.id };
      // From turn 1: for a first turn, only what an earlier attempt of it
      // submitted (ADR 0328), when it did.
      handoffFrom = 1;
    }
    // A native thread can exist before any turn started on it. Resuming
    // that empty thread still needs all conversation context.
    if (thread.lastTurnOrdinal === null && input.turn.ordinal > 1) {
      handoffFrom = 1;
      strategy = "full";
    }
    const handoff =
      handoffFrom !== null
        ? await buildContextHandoff({
            db,
            sessionId: input.turn.sessionId,
            fromOrdinal: handoffFrom,
            toOrdinal: input.turn.ordinal - 1,
            strategy,
            currentTurn: { id: input.turn.id, ordinal: input.turn.ordinal },
          })
        : null;
    const turn: Turn = {
      ...input.turn,
      providerThreadId: thread.id,
      updatedAt: now,
    };
    const attempt: Attempt = { ...input.attempt, providerThreadId: thread.id };
    const events: SessionEvent[] = [
      {
        type: "provider_thread.changed",
        thread: { ...thread, updatedAt: now },
      },
      { type: "attempt.changed", attempt },
      { type: "turn.changed", turn },
    ];
    if (!input.bound)
      events.push({
        type: "session.changed",
        session: { harness: input.harness, updatedAt: now },
      });
    if (handoff)
      events.push({
        type: "item.added",
        item: {
          id: derivedId(attempt.id, "handoff"),
          sessionId: turn.sessionId,
          turnId: turn.id,
          attemptId: attempt.id,
          parentItemId: null,
          position: 0,
          status: "completed",
          nativeRef: null,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          endedAt: now,
          kind: "context_handoff",
          strategy: handoff.strategy,
          fromProviderThreadIds: handoff.fromProviderThreadIds,
          toProviderThreadId: thread.id,
          coveredTurnOrdinals: handoff.coveredTurnOrdinals,
          text: handoff.text,
        },
      });
    // Other harnesses' threads stay: returning to one later resumes it.
    await db.transaction().execute(async (trx) => {
      await this.assertOwned(input.local, trx);
      const existing = handoff
        ? await trx
            .selectFrom("agent_items")
            .select("id")
            .where("id", "=", derivedId(attempt.id, "handoff"))
            .executeTakeFirst()
        : undefined;
      await log.append(trx, {
        sessionId: turn.sessionId,
        events: existing
          ? events.filter((event) => event.type !== "item.added")
          : events,
      });
    });
    return { binding, turn, attempt, handoff: handoff?.text ?? null };
  }

  // -------------------------------------------------------------------------
  // Pumping a runner

  private async pump(
    local: LocalTurn,
    rearm: () => void,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt & { runner: RunnerState | null };
    },
  ): Promise<
    | { kind: "aborted"; channel: RunnerChannel | undefined }
    | {
        kind: "lost";
        turn: Turn;
        attempt: Attempt;
        reason: string;
        ending: UnaskedEnding;
      }
    | { kind: "restart"; turn: Turn }
    | {
        kind: "completed";
        turn: Turn;
        attempt: Attempt;
        completion: {
          status: "completed" | "failed" | "interrupted";
          error?: TurnError;
          process?: { exitCode?: number; signal?: string };
        };
        /** The harness began the turn on its input. */
        started?: boolean;
        /** This holder told the attempt to stop because Work was stopping. */
        hostStopped?: boolean;
        /** How far the runner, left up while its harness winds down, was read. */
        cursor?: number;
      }
  > {
    const { db, log, queue } = this.deps;
    let runner = ctx.attempt.runner;
    let turn = ctx.turn;
    let attempt: Attempt = ctx.attempt;
    if (!runner)
      return {
        kind: "lost",
        turn,
        attempt,
        reason: "The agent's runner never started.",
        ending: { cause: "machine_lost" },
      };
    let channel = local.channel;
    if (!channel) {
      channel =
        runner.location.kind === "in_process"
          ? await reattachInProcessRunner(runner.location)
          : await this.deps.host.reattach({
              identity: ctx.identity,
              session: ctx.session,
              turn: ctx.turn,
              attempt: ctx.attempt,
              location: runner.location,
            });
      if (!channel) {
        // Gone before its harness began the turn (a host that restarted,
        // ADR 0246): the turn's input never reached the thread, so the
        // same attempt is prepared again with it, never continued
        // without it.
        if (!runner.started)
          return {
            kind: "restart",
            turn: await this.prepareAgain(local, turn, attempt),
          };
        // Someone asked for a restart: the runner is gone, and the turn
        // runs again as asked rather than being lost (ADR 0333).
        const asked = await this.pendingRestart(turn.id, attempt.id);
        if (asked) {
          const restarted = await this.restartAttempt(local, {
            ...ctx,
            turn,
            attempt,
            channel: undefined,
            cursor: runner.cursor,
            groups: runner.groups ?? [],
            inProcess: runner.location.kind === "in_process",
            ...asked,
          });
          if (restarted.kind !== "declined") return restarted;
        }
        // A runner in this process went with it: Work itself stopped.
        const ending: UnaskedEnding =
          runner.location.kind === "in_process"
            ? { cause: "host_stopped" }
            : { cause: "machine_lost" };
        return {
          kind: "lost",
          turn,
          attempt,
          reason:
            (await this.deps.host
              .runnerLost?.({ session: ctx.session, location: runner.location })
              .catch(() => undefined)) ?? cutShortMessage(ending),
          ending,
        };
      }
      local.channel = channel;
      await this.maskTakenOver(local, ctx);
      // A holder can stop between recording the runner and sending its
      // start. A runner that never said hello never got it: stop it and
      // prepare the same attempt again, as for a preparation that died.
      if (runner.hello === null && runner.cursor === 0) {
        const deadline = Date.now() + START_GRACE_MS;
        let heard = false;
        while (!heard && Date.now() < deadline) {
          if (local.abort.signal.aborted) return { kind: "aborted", channel };
          const peek = await channel.read({ cursor: 0, waitMs: 1_000 });
          heard = peek.frames.length > 0 || peek.exited;
        }
        if (!heard) {
          await channel.kill().catch(() => {});
          local.channel = undefined;
          return {
            kind: "restart",
            turn: await this.prepareAgain(local, turn, attempt),
          };
        }
      }
      // Answer again what the previous holder took and did not answer.
      await this.answerCalls(
        local,
        ctx,
        channel,
        Object.entries(runner.calls),
        TAKEN_OVER_TOOL,
      );
    }
    let thread = await this.loadThread(attempt.providerThreadId);
    let completion:
      | {
          status: "completed" | "failed" | "interrupted";
          error?: TurnError;
          ref?: NativeRef;
          process?: { exitCode?: number; signal?: string };
        }
      | undefined;
    let interruptAt = runner.interruptSentAt
      ? Date.parse(runner.interruptSentAt)
      : null;
    /** An interrupt nobody asked for went out: Work is stopping (ADR 0357). */
    let hostStopped = false;
    const agentId = ctx.session.agent_id;

    /** A restart asked of this attempt (ADR 0333): it ends here, unasked. */
    let restart:
      | { commandId: string; reason: string; onlyIfStalled: boolean }
      | undefined;
    const sendCommands = async () => {
      const all = await queue.openCommands({ turnId: turn.id });
      if (all.length === 0) return;
      const commands = all.filter((command) => command.kind !== "restart");
      const moot: string[] = [];
      for (const command of all) {
        if (command.kind !== "restart") continue;
        // Meant for an attempt that already ended: nothing left to restart.
        if (command.attemptId !== attempt.id) moot.push(command.id);
        else restart ??= restartOf(command);
      }
      if (restart) {
        local.wake();
        if (moot.length > 0)
          await queue.markCommands({ ids: moot, status: "dropped" });
        return;
      }
      const frames: RunnerCommandFrame[] = [];
      for (const command of commands) {
        const frame = await this.commandFrame(command, {
          attemptId: attempt.id,
          consumed: runner?.consumed ?? [],
        });
        if (frame) frames.push(frame);
        else moot.push(command.id);
      }
      // A command with nobody left to reach (input this attempt already
      // has, a request of an earlier attempt) is dropped, never resent.
      if (moot.length > 0)
        await queue.markCommands({ ids: moot, status: "dropped" });
      if (frames.length === 0) return;
      await channel?.send(frames);
      // A steer is read at the harness's next step, which a waiting host
      // tool holds back, and a stop ends the step: either way, the agent's
      // waits end now (ADR 0264).
      if (frames.some((frame) => STOPS_WAITING.has(frame.command.kind))) {
        local.waits.abort();
        local.waits = new AbortController();
      }
      await queue.markCommands({
        ids: commands
          .filter(
            (command) =>
              command.status === "pending" && !moot.includes(command.id),
          )
          .map((command) => command.id),
        status: "sent",
      });
      if (
        frames.some(
          (frame) =>
            frame.command.kind === "interrupt" &&
            frame.command.cause === "host_stopped",
        )
      )
        hostStopped = true;
      // Only an interrupt that went out: one dropped as moot stops nothing.
      if (
        frames.some((frame) => frame.command.kind === "interrupt") &&
        interruptAt === null
      )
        interruptAt = Date.now();
    };
    await sendCommands();

    let commandsInFlight: Promise<void> | undefined;
    /** Items whose streamed deltas were recorded already (stream-batch.ts). */
    const streaming = new Set<string>();
    for (;;) {
      if (local.abort.signal.aborted) return { kind: "aborted", channel };
      if (await this.leftQuiet(local)) return { kind: "aborted", channel };
      await this.resendResults(local, attempt.id, channel);
      if (restart) {
        const restarted = await this.restartAttempt(local, {
          ...ctx,
          turn,
          attempt,
          channel,
          cursor: runner.cursor,
          groups: runner.groups ?? [],
          inProcess: runner.location.kind === "in_process",
          ...restart,
        });
        restart = undefined;
        if (restarted.kind !== "declined") return restarted;
      }
      if (!commandsInFlight)
        commandsInFlight = local.waiter?.then(async () => {
          rearm();
          commandsInFlight = undefined;
          if (!local.abort.signal.aborted)
            await sendCommands().catch((error) =>
              console.warn(
                "[catamorphic] Could not deliver turn commands",
                error,
              ),
            );
        });
      const first = await channel.read({
        cursor: runner.cursor,
        waitMs: runner.location.kind === "in_process" ? 500 : 2_000,
      });
      if (local.abort.signal.aborted) return { kind: "aborted", channel };
      // Streamed text or output is recorded in batches, which the ingest
      // folds into one append per item; an item's first words go at once.
      const read = await batchStreamedRead({
        channel,
        read: first,
        streaming,
        signal: local.abort.signal,
      });
      if (!read || local.abort.signal.aborted)
        return { kind: "aborted", channel };
      // When each call in this read was made, on this host's clock.
      const calledAt = this.callTimes(local, attempt.id, read.frames);
      for (const line of read.diagnostics)
        console.warn(
          `[catamorphic] agent runner (turn ${turn.id}): ${local.mask?.text(line) ?? line}`,
        );
      if (read.frames.length > 0 || read.cursor !== runner.cursor) {
        const outcome = await this.applyFrames(local, {
          ...ctx,
          turn,
          attempt,
          thread,
          runner,
          frames: read.frames,
          diagnostics: read.diagnostics,
          cursor: read.cursor,
          agentId,
        });
        turn = outcome.turn;
        attempt = outcome.attempt;
        thread = outcome.thread;
        runner = outcome.runner;
        if (outcome.completion) completion = outcome.completion;
        if (outcome.appended.length > 0)
          await this.sendResults(
            local,
            attempt.id,
            channel,
            outcome.appended.map((callId) => ({ callId, result: null })),
          );
        if (outcome.calls.length > 0) {
          const answering = this.answerCalls(
            local,
            ctx,
            channel,
            outcome.calls,
            outcome.completion ? ENDED_TOOL : undefined,
            calledAt,
          )
            .catch((error) =>
              console.warn("[catamorphic] A host call failed", error),
            )
            .finally(() => local.answering.delete(answering));
          local.answering.add(answering);
        }
        if (outcome.refusedSteers.length > 0) {
          runner = {
            ...runner,
            restartWith: [...runner.restartWith, ...outcome.refusedSteers],
          };
          await this.saveRunner(local, attempt.id, runner);
          // For a person's message: theirs to have asked.
          await this.requestInterrupt(turn.id, "asked");
          local.wake();
        }
      }
      if (completion) {
        if (
          completion.status === "interrupted" &&
          (runner.restartWith.length > 0 ||
            (await this.restartAsked(turn.id, attempt.id)))
        ) {
          // Steered input the harness could not take, or that a person
          // asked it to read now (ADR 0240): a new attempt of the same
          // turn, on the same native thread, with that input.
          const superseded: Attempt = {
            ...attempt,
            status: "superseded",
            completedAt: new Date().toISOString(),
          };
          const preparing: Turn = {
            ...turn,
            status: "preparing",
            activity: "Taking in your message",
            updatedAt: new Date().toISOString(),
          };
          let stopped = false;
          await db.transaction().execute(async (trx) => {
            await this.assertOwned(local, trx);
            // A person's stop (or send now) meanwhile ends the turn instead:
            // its steered messages then run as turns of their own.
            await log.lock(trx, turn.sessionId);
            const current = await trx
              .selectFrom("agent_turns")
              .select("cancellation_requested_at")
              .where("id", "=", turn.id)
              .executeTakeFirstOrThrow();
            if (current.cancellation_requested_at !== null) {
              stopped = true;
              return;
            }
            await this.dropCarriedCommands(trx, turn.id);
            await log.append(trx, {
              sessionId: turn.sessionId,
              events: [
                { type: "attempt.changed", attempt: superseded },
                {
                  type: "turn.changed",
                  turn: { ...preparing, cancellationRequested: false },
                },
              ],
            });
          });
          if (!stopped) {
            // The next attempt resumes this native thread: everything the
            // harness stores on its way out comes first.
            await this.drainRunner(
              local,
              { ...ctx, turn, attempt },
              channel,
              runner.cursor,
            );
            if (local.abort.signal.aborted) return { kind: "aborted", channel };
            local.results.clear();
            local.resultsFirstSentAt.clear();
            return {
              kind: "restart",
              turn: { ...preparing, cancellationRequested: false },
            };
          }
        }
        // The runner stays up while the turn finalizes (see drainRunner).
        return {
          kind: "completed",
          turn,
          attempt,
          completion,
          started: runner.started === true,
          hostStopped,
          cursor: runner.cursor,
        };
      }
      if (read.exited) {
        const asked = await this.pendingRestart(turn.id, attempt.id);
        if (asked) {
          const restarted = await this.restartAttempt(local, {
            ...ctx,
            turn,
            attempt,
            channel,
            cursor: runner.cursor,
            groups: runner.groups ?? [],
            inProcess: runner.location.kind === "in_process",
            ...asked,
          });
          if (restarted.kind !== "declined") return restarted;
        }
        // Its runner's process ended with nobody having asked.
        const ending: UnaskedEnding = {
          cause: "process_ended",
          ...read.exit,
        };
        return {
          kind: "lost",
          turn,
          attempt,
          reason: cutShortMessage(ending),
          ending,
        };
      }
      if (
        interruptAt !== null &&
        Date.now() - interruptAt > INTERRUPT_GRACE_MS
      ) {
        // A harness that ignores its interrupt is stopped by force.
        await channel.kill();
        local.channel = undefined;
        return {
          kind: "completed",
          turn,
          attempt,
          completion: { status: "interrupted" },
          started: runner.started === true,
          hostStopped,
        };
      }
    }
  }

  /**
   * End a running attempt without asking its harness (ADR 0333): the
   * attempt is `restarted` with the reason, its model grants are revoked,
   * what it left open closes, its runner is ended (asked, then its process
   * group killed after {@link RESTART_EXIT_GRACE_MS}), and only then does
   * the same turn prepare its next attempt (`restart`), bound as any
   * attempt is. Nothing is ended by a holder that no longer owns the turn:
   * the command waits for the next. One asked only if stalled is dropped
   * when the attempt made progress since. A person's stop meanwhile ends
   * the turn instead.
   */
  private async restartAttempt(
    local: LocalTurn,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
      /** Its runner, or none when it is already gone. */
      channel: RunnerChannel | undefined;
      cursor: number;
      /** The process groups its harness started, killed with its runner. */
      groups: readonly number[];
      /** Its runner ran in this process: its groups are this machine's. */
      inProcess: boolean;
      commandId: string;
      reason: string;
      onlyIfStalled: boolean;
    },
  ): Promise<
    | { kind: "restart"; turn: Turn }
    | { kind: "declined" }
    | { kind: "aborted"; channel: RunnerChannel | undefined }
    | {
        kind: "completed";
        turn: Turn;
        attempt: Attempt;
        completion: { status: "interrupted" };
      }
  > {
    const { db, log, queue } = this.deps;
    const { turn, attempt } = ctx;
    if (local.abort.signal.aborted)
      return { kind: "aborted", channel: ctx.channel };
    const now = new Date().toISOString();
    const reason = ctx.reason.trim().slice(0, 500) || "asked";
    const restarted: Attempt = {
      ...attempt,
      status: "restarted",
      completedAt: now,
      error: { message: `${RESTARTED_PREFIX}${reason}` },
    };
    const preparing: Turn = {
      ...turn,
      status: "preparing",
      activity: "Restarting the agent",
      activityAt: now,
      providerRetry: null,
      updatedAt: now,
    };
    let stopped = false;
    let declined = false;
    await db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      await log.lock(trx, turn.sessionId);
      const current = await trx
        .selectFrom("agent_turns")
        .select("cancellation_requested_at")
        .where("id", "=", turn.id)
        .executeTakeFirstOrThrow();
      const row = await trx
        .selectFrom("agent_turn_attempts")
        .select("stalled_at")
        .where("id", "=", attempt.id)
        .executeTakeFirstOrThrow();
      // Asked only while stalled, and it made progress since: it runs on.
      if (ctx.onlyIfStalled && row.stalled_at === null) {
        declined = true;
        await queue.markCommands({
          ids: [ctx.commandId],
          status: "dropped",
          executor: trx,
        });
        return;
      }
      await queue.markCommands({
        ids: [ctx.commandId],
        status: "acknowledged",
        executor: trx,
      });
      // Nobody reattaches it, and its model calls end now.
      await trx
        .updateTable("agent_turn_attempts")
        .set({ runner: sql`jsonb_set(runner, '{ended}', 'true'::jsonb)` })
        .where("id", "=", attempt.id)
        .execute();
      await trx
        .updateTable("connection_capability_grants")
        .set({ revoked_at: new Date() })
        .where("model_attempt_id", "=", attempt.id)
        .where("revoked_at", "is", null)
        .execute();
      if (current.cancellation_requested_at !== null) {
        stopped = true;
        return;
      }
      await this.dropCarriedCommands(trx, turn.id);
      await log.append(trx, {
        sessionId: turn.sessionId,
        events: [
          { type: "attempt.changed", attempt: restarted },
          ...(await closeOpenWork(trx, {
            turn,
            attemptId: attempt.id,
            onlyAttempt: true,
            reason: "The agent was restarted before it was answered.",
            now,
          })),
          {
            type: "item.added",
            item: {
              id: derivedId(attempt.id, "restarted"),
              sessionId: turn.sessionId,
              turnId: turn.id,
              attemptId: attempt.id,
              parentItemId: null,
              position: 0,
              status: "completed",
              nativeRef: null,
              createdAt: now,
              updatedAt: now,
              startedAt: now,
              endedAt: now,
              kind: "notice",
              code: RESTARTED_NOTICE,
              text: `The agent was restarted: ${reason}`,
              data: { attemptId: attempt.id, reason },
            },
          },
          { type: "turn.changed", turn: preparing },
        ],
      });
    });
    if (declined) return { kind: "declined" };
    // Gone already: what its harness started in groups of its own may not
    // be, and it never starts beside the next attempt. A sandbox's are
    // reached through a channel only.
    if (!ctx.channel && ctx.inProcess) killProcessGroups(ctx.groups);
    // It is not asked to finish: a stuck harness would never answer. Its
    // process group goes before the next attempt starts on the same
    // workspace and thread.
    if (ctx.channel) {
      const channel = ctx.channel;
      local.channel = undefined;
      local.waits.abort();
      local.waits = new AbortController();
      const ended = await endRunner({
        channel,
        cursor: ctx.cursor,
        graceMs: RESTART_EXIT_GRACE_MS,
        groups: ctx.groups,
      }).catch(() => "unknown" as const);
      if (ended === "unknown" && channel.location.kind !== "in_process")
        console.warn(
          `[catamorphic] agent runner (turn ${turn.id}) was not seen to exit after its restart`,
        );
    }
    local.results.clear();
    local.resultsFirstSentAt.clear();
    // A person's stop stands: the turn ends, as for a harness that ignored it.
    if (stopped)
      return {
        kind: "completed",
        turn,
        attempt,
        completion: { status: "interrupted" },
      };
    return { kind: "restart", turn: preparing };
  }

  /**
   * A new attempt's prompt carries every steered message, so no steer is
   * sent again, and an interrupt meant for the attempt it replaces has done
   * its work: neither may reach the new one.
   */
  private async dropCarriedCommands(
    trx: Transaction<DB>,
    turnId: string,
  ): Promise<void> {
    const { queue } = this.deps;
    await queue.markCommands({
      ids: (await queue.openCommands({ turnId, executor: trx }))
        .filter(
          (command) => command.kind === "interrupt" || command.kind === "steer",
        )
        .map((command) => command.id),
      status: "dropped",
      executor: trx,
    });
  }

  /** A restart asked of this attempt and not yet carried out (ADR 0333). */
  private async pendingRestart(
    turnId: string,
    attemptId: string,
  ): Promise<
    { commandId: string; reason: string; onlyIfStalled: boolean } | undefined
  > {
    const command = (await this.deps.queue.openCommands({ turnId })).find(
      (open) => open.kind === "restart" && open.attemptId === attemptId,
    );
    return command ? restartOf(command) : undefined;
  }

  /** A person stopped this attempt for it to read what they sent (ADR 0240). */
  private async restartAsked(
    turnId: string,
    attemptId: string,
  ): Promise<boolean> {
    const row = await this.deps.db
      .selectFrom("agent_turn_commands")
      .select("id")
      .where("turn_id", "=", turnId)
      .where("attempt_id", "=", attemptId)
      .where("kind", "=", "interrupt")
      .where(sql<string>`payload->>'restart'`, "=", "true")
      // Sent to the harness: one dropped as moot before it went asked
      // nothing of it (one dropped after, the message read meanwhile, did).
      .where("sent_at", "is not", null)
      .executeTakeFirst();
    return row !== undefined;
  }

  private async loadThread(id: string | null): Promise<ProviderThread> {
    if (!id) throw new Error("The attempt has no provider thread");
    const row = await this.deps.db
      .selectFrom("agent_provider_threads")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return providerThreadFromRow(row);
  }

  private async commandFrame(
    command: Awaited<ReturnType<TurnQueue["openCommands"]>>[number],
    attempt: { attemptId: string; consumed: readonly string[] },
  ): Promise<RunnerCommandFrame | null> {
    const { attemptId } = attempt;
    const id = `${command.kind}:${command.id}`;
    switch (command.kind) {
      case "interrupt":
        // A stop for the agent to read a message has nothing left to stop
        // once another attempt runs or it read the message meanwhile.
        if (
          command.payload.restart === true &&
          ((command.attemptId && command.attemptId !== attemptId) ||
            (typeof command.payload.itemId === "string" &&
              attempt.consumed.includes(command.payload.itemId)))
        )
          return null;
        return {
          id,
          command: {
            kind: "interrupt",
            cause:
              command.payload.cause === "host_stopped"
                ? "host_stopped"
                : "asked",
          },
        };
      case "stop":
        return { id, command: { kind: "stop" } };
      case "steer": {
        const itemId =
          typeof command.payload.itemId === "string"
            ? command.payload.itemId
            : "";
        // Input the attempt started with, after a restart, is already in.
        if (attempt.consumed.includes(itemId)) return null;
        const row = await this.deps.db
          .selectFrom("agent_items")
          .select("payload")
          .where("id", "=", itemId)
          .executeTakeFirst();
        const item = row ? itemFromRow(row) : null;
        if (!item || !isInputItem(item)) return null;
        return {
          id,
          command: {
            kind: "steer",
            input: {
              itemId,
              text: this.deps.inputText(item),
              attachments:
                item.kind === "task_notification" ? [] : item.attachments,
            },
          },
        };
      }
      case "respond": {
        const requestKey =
          typeof command.payload.requestKey === "string"
            ? command.payload.requestKey
            : "";
        const response = command.payload.response as unknown as
          | RuntimeRequestResponse
          | undefined;
        if (!requestKey || !response) return null;
        // A response for an earlier attempt's request has nobody to reach.
        if (command.attemptId && command.attemptId !== attemptId) return null;
        return { id, command: { kind: "respond", requestKey, response } };
      }
      case "release": {
        const requestKey =
          typeof command.payload.requestKey === "string"
            ? command.payload.requestKey
            : "";
        const reason =
          typeof command.payload.reason === "string"
            ? command.payload.reason
            : "";
        if (
          !requestKey ||
          (command.attemptId && command.attemptId !== attemptId)
        )
          return null;
        return { id, command: { kind: "release", requestKey, reason } };
      }
      // The lease holder ends the attempt itself; the runner hears nothing.
      case "restart":
        return null;
    }
  }

  private async applyFrames(
    local: LocalTurn,
    input: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
      thread: ProviderThread;
      runner: RunnerState;
      frames: readonly RunnerFrame[];
      /** The runner's own lines that were not frames (ADR 0333). */
      diagnostics?: readonly string[];
      cursor: number;
      agentId: string | null;
    },
  ): Promise<{
    turn: Turn;
    attempt: Attempt;
    thread: ProviderThread;
    runner: RunnerState;
    calls: Array<[string, HostCall]>;
    /** Appends stored with these frames: their results are due now. */
    appended: string[];
    refusedSteers: string[];
    completion?: {
      status: "completed" | "failed" | "interrupted";
      error?: TurnError;
      ref?: NativeRef;
      process?: { exitCode?: number; signal?: string };
    };
  }> {
    const { db, log, queue } = this.deps;
    let policy: ApprovalPolicy | undefined;
    let refused = false;
    const opened: RuntimeRequest[] = [];
    // Approvals refused at once: nobody is asked.
    const refusedIds = new Set<string>();
    // What a mask holds back changes only once this batch is recorded.
    const masking =
      local.mask && !local.mask.empty ? local.mask.begin() : undefined;
    const applied = await db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      // The turn as it stands, under the lock: another replica may have
      // interrupted it, or a reply made it wait, since this holder read it.
      await log.lock(trx, input.turn.sessionId);
      const current = turnFromRow(
        await trx
          .selectFrom("agent_turns")
          .selectAll()
          .where("id", "=", input.turn.id)
          .executeTakeFirstOrThrow(),
      );
      let runner: RunnerState = { ...input.runner, cursor: input.cursor };
      const events = input.frames.flatMap((frame) =>
        frame.type === "event" ? [frame.event] : [],
      );
      const calls: Array<[string, HostCall]> = [];
      // Native state appends are output like events: stored with the
      // cursor that read them, so applied exactly once, and answered as
      // soon as this commits.
      const appends: Array<{
        callId: string;
        subpath?: string;
        entries: JsonValue[];
      }> = [];
      const delivered: string[] = [];
      const acked: string[] = [];
      const refusedSteers: string[] = [];
      for (const frame of input.frames) {
        if (frame.type === "hello")
          runner = {
            ...runner,
            hello: {
              harness: frame.harness.id,
              capabilities: frame.harness.capabilities,
            },
          };
        else if (frame.type === "call") {
          if (frame.callId in runner.calls) continue;
          const call = frame.call;
          // An append names no thread but its own: a fork writes its own.
          if (call.kind === "native_state.append") {
            appends.push({
              callId: frame.callId,
              ...(call.subpath ? { subpath: call.subpath } : {}),
              entries: call.entries,
            });
            runner = {
              ...runner,
              calls: { ...runner.calls, [frame.callId]: APPLIED_APPEND },
            };
            continue;
          }
          runner = {
            ...runner,
            calls: { ...runner.calls, [frame.callId]: call },
          };
          calls.push([frame.callId, call]);
        } else if (frame.type === "ack") {
          // Only queued turn commands are acknowledged in Postgres; the
          // engine's own (start, stop) are not rows, and an acknowledged
          // result lets its call go.
          const [kind, commandId] = splitCommandId(frame.commandId);
          if (
            kind === "result" &&
            commandId?.startsWith(`${input.attempt.id}:`)
          )
            delivered.push(commandId.slice(input.attempt.id.length + 1));
          if (commandId && QUEUED_COMMAND_KINDS.has(kind)) {
            acked.push(commandId);
            if (kind === "steer" && frame.error) refusedSteers.push(commandId);
          }
        }
      }
      const ingested = await ingestHarnessEvents({
        trx,
        state: {
          sessionId: input.turn.sessionId,
          turn: current,
          attempt: input.attempt,
          thread: input.thread,
          agentId: input.agentId,
          started: input.runner.started === true,
        },
        events,
        now: new Date(),
        ...(masking ? { mask: masking } : {}),
      });
      if (ingested.consumed.length > 0)
        runner = {
          ...runner,
          consumed: [...(runner.consumed ?? []), ...ingested.consumed],
        };
      if (ingested.started) runner = { ...runner, started: true };
      // The attempt's last two phases (ADR 0354): its harness has its start
      // once the runner said hello, and its first output is its first item,
      // or its end when it reported none.
      const at = new Date().toISOString();
      let phases: RawBuilder<Json> | undefined;
      if (input.runner.hello === null && runner.hello !== null)
        phases = phasesStarted({
          from: phasesEnded({ phase: "harness.start", at }),
          phase: "harness.first-output",
          at,
        });
      if (
        !runner.output &&
        events.some(
          (event) =>
            event.type.startsWith("item.") || event.type === "turn.completed",
        )
      ) {
        runner = { ...runner, output: true };
        phases = phasesEnded({
          phase: "harness.first-output",
          at,
          ...(phases ? { from: phases } : {}),
        });
      }
      const groups = processGroups(runner.groups, events);
      if (groups !== runner.groups) runner = { ...runner, groups };
      let turn = ingested.turn;
      const extra: SessionEvent[] = [];
      // A chat a person named keeps its name (ADR 0247).
      if (
        ingested.title &&
        !(await this.deps.log.namedByPerson(trx, input.turn.sessionId))
      )
        extra.push({
          type: "session.changed",
          session: { title: ingested.title },
        });
      if (ingested.usage) {
        turn = {
          ...turn,
          outcome: {
            changedFiles: turn.outcome?.changedFiles ?? [],
            ...turn.outcome,
            usage: ingested.usage,
          },
        };
        extra.push({ type: "turn.changed", turn });
      }
      let attempt = ingested.attempt;
      if (ingested.completed) {
        attempt = {
          ...attempt,
          status:
            ingested.completed.status === "completed"
              ? "completed"
              : ingested.completed.status === "interrupted"
                ? "interrupted"
                : "failed",
          ...(ingested.completed.ref
            ? { nativeTurnRef: ingested.completed.ref }
            : {}),
          error: ingested.completed.error ?? null,
          // Its harness's process ended unasked (ADR 0357): the record
          // says so from here, for whoever settles the turn.
          ...(ingested.completed.status === "failed" &&
          ingested.completed.process &&
          ingested.completed.error?.kind === undefined
            ? {
                ending: {
                  cause: "process_ended" as const,
                  ...ingested.completed.process,
                },
              }
            : {}),
          completedAt: new Date().toISOString(),
        };
        extra.push({ type: "attempt.changed", attempt });
      }
      // Approvals open under their chat's policy (ADR 0176): its approvers
      // and wait, or a refusal at once when no one can answer. A project
      // automation that listens for the request is someone who can (ADR
      // 0352).
      const governed: SessionEvent[] = [];
      let chat: RequestEventSession | undefined;
      const listens = async (request: RuntimeRequest) => {
        const listeners = this.deps.host.requestListeners;
        if (!listeners) return false;
        chat ??= await requestEventSession(trx, input.turn.sessionId);
        // A listener that cannot say is one that does not listen: the
        // approval is refused as before, and the turn's frames still land.
        return listeners({
          executor: trx,
          projectId: chat.projectId,
          event: requestEventInput(requestOpenedEvent(chat, request)),
        }).catch((error: unknown) => {
          console.warn(
            "[catamorphic] Could not ask who listens for a request",
            error,
          );
          return false;
        });
      };
      for (const event of ingested.events) {
        if (
          event.type !== "request.changed" ||
          event.request.kind !== "approval" ||
          event.request.status !== "pending" ||
          event.request.expiresAt !== null
        ) {
          governed.push(event);
          continue;
        }
        policy ??= await approvalPolicy(trx, input.turn.sessionId);
        const outcome = governApproval({
          request: event.request,
          policy,
          now: Date.now(),
          automated: policy.unattended && (await listens(event.request)),
        });
        governed.push({ type: "request.changed", request: outcome.request });
        if (outcome.refusal && event.request.runnerKey) {
          refused = true;
          refusedIds.add(outcome.request.id);
          await queue.enqueueCommand(trx, {
            turnId: input.turn.id,
            attemptId: input.attempt.id,
            kind: "respond",
            payload: {
              requestKey: event.request.runnerKey,
              response: {
                kind: "approval",
                decision: "denied",
                reason: outcome.refusal,
              },
            },
          });
        }
      }
      const openedHere: RuntimeRequest[] = [];
      for (const event of governed)
        if (
          event.type === "request.changed" &&
          event.request.status === "pending" &&
          event.request.answerable &&
          event.request.blocking &&
          !refusedIds.has(event.request.id)
        )
          openedHere.push(event.request);
      opened.push(...openedHere);
      // Each is a session event, recorded with it (ADR 0352).
      if (openedHere.length > 0) {
        chat ??= await requestEventSession(trx, input.turn.sessionId);
        const session = chat;
        await recordRequestsOpened(
          trx,
          openedHere.map((request) => requestOpenedEvent(session, request)),
        );
      }
      // A refusal at once may leave nothing to wait on: the turn works on.
      if (refused && turn.status === "waiting") {
        const batch = governed.flatMap((event) =>
          event.type === "request.changed" ? [event.request] : [],
        );
        const waitsHere = batch.some(
          (request) => request.status === "pending" && request.blocking,
        );
        const waitsElsewhere =
          !waitsHere &&
          (await trx
            .selectFrom("agent_runtime_requests")
            .select("request_id")
            .where("session_id", "=", input.turn.sessionId)
            .where("turn_id", "=", turn.id)
            .where("status", "=", "pending")
            .where("blocking", "=", true)
            .$if(batch.length > 0, (query) =>
              query.where(
                "request_id",
                "not in",
                batch.map((request) => request.id),
              ),
            )
            .executeTakeFirst()) !== undefined;
        if (!waitsHere && !waitsElsewhere) {
          turn = {
            ...turn,
            status: "running",
            activity: "Working",
            activityAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          governed.push({ type: "turn.changed", turn });
        }
      }
      await log.append(trx, {
        sessionId: input.turn.sessionId,
        events: [...governed, ...extra],
      });
      if (ingested.statePath)
        await trx
          .updateTable("agent_provider_threads")
          .set({ state_path: ingested.statePath })
          .where("id", "=", ingested.thread.id)
          .execute();
      // After this batch's own thread events: the row turned portable
      // carries the native reference they set.
      for (const append of appends) {
        const turnedPortable = await this.native.append({
          threadId: ingested.thread.id,
          ...(append.subpath ? { subpath: append.subpath } : {}),
          entries: append.entries,
          executor: trx,
        });
        // The projection changes only through the log (ADR 0197).
        if (turnedPortable)
          await log.append(trx, {
            sessionId: input.turn.sessionId,
            events: [
              {
                type: "provider_thread.changed",
                thread: providerThreadFromRow(turnedPortable),
              },
            ],
          });
      }
      // A person's steer the harness refused restarts the attempt with it.
      // Anyone else's (a subagent's result) does not stop the work: it is
      // acknowledged here and runs as a turn of its own when this one ends.
      const restartSteers = await this.fromPeople(trx, refusedSteers);
      const acknowledged = acked.filter((id) => !restartSteers.includes(id));
      await queue.markCommands({
        ids: acknowledged,
        status: "acknowledged",
        executor: trx,
      });
      const appended = appends.map((append) => append.callId);
      // Any frame but a log line is progress (ADR 0333), and clears a stall.
      const progressed = input.frames.some(
        (frame) =>
          !(frame.type === "event" && frame.event.type === "diagnostic"),
      );
      const logged = diagnosticLines(local, input.frames, input.diagnostics);
      await trx
        .updateTable("agent_turn_attempts")
        .set({
          runner: runnerWrite(
            runner,
            [
              ...calls,
              ...appended.map((callId): [string, HostCall] => [
                callId,
                APPLIED_APPEND,
              ]),
            ],
            appended,
          ),
          ...(progressed
            ? { progress_at: sql<Date>`now()`, stalled_at: null }
            : {}),
          ...(logged ? { diagnostics: diagnosticsWrite(logged) } : {}),
          ...(phases ? { phases } : {}),
        })
        .where("id", "=", attempt.id)
        .execute();
      for (const callId of delivered) {
        await this.forgetCall(trx, attempt.id, callId);
        this.answerDelivered(local, `result:${attempt.id}:${callId}`);
        const { [callId]: _done, ...rest } = runner.calls;
        runner = { ...runner, calls: rest };
      }
      return {
        turn,
        attempt,
        thread: ingested.thread,
        runner,
        calls,
        appended,
        refusedSteers: restartSteers,
        ...(ingested.completed ? { completion: ingested.completed } : {}),
      };
    });
    masking?.commit();
    if (refused) local.wake();
    if (opened.length > 0)
      await this.deps.host
        .requestsOpened?.({
          session: input.session,
          turn: applied.turn,
          requests: opened,
        })
        .catch((error) =>
          console.warn(
            "[catamorphic] Could not tell a chat's people it waits on them",
            error,
          ),
        );
    return applied;
  }

  private async saveRunner(
    local: LocalTurn,
    attemptId: string,
    runner: RunnerState,
  ): Promise<void> {
    await this.deps.db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      await trx
        .updateTable("agent_turn_attempts")
        .set({ runner: runnerWrite(runner) })
        .where("id", "=", attemptId)
        .execute();
    });
  }

  /**
   * Answer host calls. Native state is Postgres-only, so it is answered in
   * one transaction with forgetting the call: never applied twice. A host
   * tool runs outside it; one found taken after a takeover is answered
   * with the uncertainty, never run twice (ADR 0198), and one called after
   * its attempt ended never runs.
   */
  private async answerCalls(
    local: LocalTurn,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
    },
    channel: RunnerChannel,
    calls: ReadonlyArray<[string, HostCall]>,
    /**
     * Why a tool call is answered with this error instead of running: an
     * earlier holder may have run it, or its attempt ended.
     */
    refusal: string | undefined,
    /**
     * When the agent made each call, on this host's clock (ADR 0357); a
     * call not named was made, as far as this host knows, as it was read.
     */
    calledAt: ReadonlyMap<string, number> = new Map(),
  ): Promise<void> {
    // One read may bring several calls, and after a takeover every call
    // its agent made while nobody held the turn. Tool calls are answered at
    // once, each on its own (ADR 0367): one behind another would add their
    // times together against a limit the agent's client counts from each
    // call. A wait in any of them ends by what that client allows from when
    // the call was made. Native state is one thread's history, answered in
    // the order it was asked. What a read appended to it was stored with
    // the read's frames, before any of its tool calls starts here, so a
    // tool that reads the thread (a subsession that forks it) finds it.
    // How many run at once is what one answer of the agent's model holds.
    const readAt = Date.now();
    const answer = async ([callId, call]: [string, HostCall]) => {
      if (local.abort.signal.aborted) return;
      let result: JsonValue | undefined;
      let error: string | undefined;
      try {
        const threadId = await this.threadForCall(ctx.attempt, call);
        if (call.kind === "native_state.append") {
          await this.deps.db.transaction().execute(async (trx) => {
            await this.assertOwned(local, trx);
            // The session first, as ingest takes it before the thread and
            // the attempt.
            await this.deps.log.lock(trx, ctx.turn.sessionId);
            const row = await trx
              .selectFrom("agent_turn_attempts")
              .select("runner")
              .where("id", "=", ctx.attempt.id)
              .forUpdate()
              .executeTakeFirst();
            const recorded = row?.runner as unknown as RunnerState | null;
            if (recorded?.applied?.[callId]) return;
            const turnedPortable = await this.native.append({
              threadId,
              ...(call.subpath ? { subpath: call.subpath } : {}),
              entries: call.entries,
              executor: trx,
            });
            // The projection changes only through the log (ADR 0197).
            if (turnedPortable)
              await this.deps.log.append(trx, {
                sessionId: ctx.turn.sessionId,
                events: [
                  {
                    type: "provider_thread.changed",
                    thread: providerThreadFromRow(turnedPortable),
                  },
                ],
              });
            await trx
              .updateTable("agent_turn_attempts")
              .set({
                runner: sql`jsonb_set(runner, '{applied}', coalesce(runner -> 'applied', '{}'::jsonb) || jsonb_build_object(${callId}::text, true))`,
              })
              .where("id", "=", ctx.attempt.id)
              .execute();
          });
          result = null;
        } else if (call.kind === "native_state.load") {
          result =
            (await this.native.load({
              threadId,
              ...(call.subpath ? { subpath: call.subpath } : {}),
            })) ?? null;
        } else if (call.kind === "native_state.subpaths") {
          result = await this.native.subpaths({ threadId });
        } else if (call.kind === "thread.replace") {
          result = await this.replacementInput(local, ctx.attempt.id);
        } else if (refusal) {
          error = refusal;
        } else {
          const answer = await this.deps.host.hostTool({
            identity: ctx.identity,
            session: ctx.session,
            turn: ctx.turn,
            attempt: ctx.attempt,
            name: call.name,
            input: call.input,
            calledAt: Math.min(calledAt.get(callId) ?? readAt, readAt),
            ...(local.answerTrips.length > 0
              ? { answerTripMs: Math.max(...local.answerTrips) }
              : {}),
            stopWaiting: AbortSignal.any([
              local.abort.signal,
              local.waits.signal,
            ]),
          });
          result = answer as unknown as JsonValue;
        }
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }
      await this.sendResults(
        local,
        ctx.attempt.id,
        channel,
        error === undefined
          ? [{ callId, result: result ?? null }]
          : [{ callId, error }],
      );
    };
    const inOrder = async () => {
      for (const entry of calls)
        if (entry[1].kind !== "tool") await answer(entry);
    };
    // Every call is waited for, whatever became of another: the turn is
    // not quiet, to a holder about to hand it back, while one still runs.
    const settled = await Promise.allSettled([
      inOrder(),
      ...calls.filter(([, call]) => call.kind === "tool").map(answer),
    ]);
    const failed = settled.find((outcome) => outcome.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  /**
   * The input a new thread takes in place of the attempt's lost one (ADR
   * 0379), built only now that it is asked for: the turn's input as the
   * attempt's start carried it, after the whole conversation. Null when the
   * attempt may not be replaced (its thread was not reported gone, the turn
   * began, it was replaced once already, or the turn was asked to stop or
   * its chat closed, ADR 0378). The handoff is stored the
   * first time it is asked for, first write wins: an ask answered again
   * after a takeover, and the record made once the new thread is open,
   * carry exactly what was sent. Inputs steered in since the start stay out:
   * the harness took them in already, or a restart carries them. Its item
   * and attachments are the attempt's own.
   */
  private async replacementInput(
    local: LocalTurn,
    attemptId: string,
  ): Promise<{ text: string } | null> {
    const { db } = this.deps;
    const row = await db
      .selectFrom("agent_turn_attempts")
      .selectAll()
      .where("id", "=", attemptId)
      .executeTakeFirst();
    const runner = row?.runner as unknown as RunnerState | null;
    if (!row?.provider_thread_id || !runner?.replacement) return null;
    const attempt = attemptFromRow(row);
    const thread = await this.loadThread(row.provider_thread_id);
    if (
      !replaceable({ attempt, thread, started: runner.started === true }) ||
      (await replacementStopped({ db, turnId: attempt.turnId }))
    )
      return null;
    const turn = await this.loadTurn(attempt.turnId);
    // Of the turn's inputs, only what the start carried.
    const carried = new Set(runner.consumed);
    const stored =
      storedHandoff(row.replacement_handoff) ??
      (await this.storeReplacementHandoff(local, {
        attemptId,
        handoff: await newThreadHandoff({
          db,
          turn,
          inputs: new Set([
            ...carried,
            ...(turn.inputItemId ? [turn.inputItemId] : []),
          ]),
        }),
      }));
    if (!stored) return null;
    const inputItem = turn.inputItemId
      ? await db
          .selectFrom("agent_items")
          .select("payload")
          .where("id", "=", turn.inputItemId)
          .executeTakeFirst()
      : undefined;
    // What joined the turn before it started (riders included) is the
    // turn's own by now: the start carried it, and a new thread holds none.
    const { input } = await this.attemptInput({
      turn,
      attempt,
      reason: attempt.reason,
      inputItem: inputItem ? itemFromRow(inputItem) : null,
      riders: [],
      carried,
      continuation: runner.replacement.continuation,
      handoff:
        [stored.handoff?.text, ...runner.replacement.notes]
          .filter(Boolean)
          .join("\n\n") || null,
      continuing: false,
    });
    return input ? { text: input.text } : null;
  }

  /**
   * Keep a new thread's handoff with its attempt, unless one is kept
   * already (ADR 0379): the kept one, whichever wrote it.
   */
  private async storeReplacementHandoff(
    local: LocalTurn,
    input: { attemptId: string; handoff: ContextHandoff | null },
  ): Promise<{ handoff: ContextHandoff | null } | undefined> {
    return this.deps.db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      await trx
        .updateTable("agent_turn_attempts")
        .set({
          replacement_handoff: sql<Json>`${jsonbText({ handoff: input.handoff })}::jsonb`,
        })
        .where("id", "=", input.attemptId)
        .where("replacement_handoff", "is", null)
        .execute();
      const kept = await trx
        .selectFrom("agent_turn_attempts")
        .select("replacement_handoff")
        .where("id", "=", input.attemptId)
        .executeTakeFirst();
      return storedHandoff(kept?.replacement_handoff);
    });
  }

  /**
   * Send host results. A call is forgotten once the runner acknowledges
   * its result; until then it is sent again (and answered again after a
   * takeover).
   */
  private async sendResults(
    local: LocalTurn,
    attemptId: string,
    channel: RunnerChannel,
    results: ReadonlyArray<
      { callId: string; result: JsonValue } | { callId: string; error: string }
    >,
  ): Promise<void> {
    const frames = results.map(
      (answer): RunnerCommandFrame => ({
        id: `result:${attemptId}:${answer.callId}`,
        command: {
          kind: "host_result",
          callId: answer.callId,
          ...("error" in answer
            ? { error: { message: answer.error } }
            : { result: answer.result }),
        },
      }),
    );
    for (const frame of frames) {
      local.results.set(frame.id, frame);
      if (!local.resultsFirstSentAt.has(frame.id))
        local.resultsFirstSentAt.set(frame.id, Date.now());
    }
    local.resultsSentAt = Date.now();
    await channel
      .send(frames)
      .catch((caught) =>
        console.warn("[catamorphic] Could not send a host result", caught),
      );
  }

  /**
   * A result the runner acknowledged: no longer sent again, and how long
   * it took times the trip an answer makes (ADR 0357). The acknowledgement
   * travels back too, so this is never less than the answer's own trip.
   */
  private answerDelivered(local: LocalTurn, frameId: string): void {
    local.results.delete(frameId);
    const sentAt = local.resultsFirstSentAt.get(frameId);
    if (sentAt === undefined) return;
    local.resultsFirstSentAt.delete(frameId);
    local.answerTrips = [
      ...local.answerTrips.slice(1 - ANSWER_TRIPS_KEPT),
      Date.now() - sentAt,
    ];
  }

  /**
   * When the agent made each call these frames carry, on this host's
   * clock (ADR 0357). A runner times its frames on a clock of its own,
   * which says nothing beside this host's except through what was read:
   * the smallest difference between a frame's reading here and its writing
   * there is the two clocks' offset plus the fastest hand-over seen. A
   * call read later than that by some time was made that long ago. Never
   * in the future, and a runner that times nothing (an older one, still
   * running) is taken as called when read.
   */
  private callTimes(
    local: LocalTurn,
    attemptId: string,
    frames: readonly RunnerFrame[],
  ): Map<string, number> {
    const readAt = Date.now();
    const times = new Map<string, number>();
    const clock =
      local.clock?.attemptId === attemptId
        ? local.clock
        : { attemptId, least: Number.POSITIVE_INFINITY };
    for (const frame of frames)
      if (Number.isFinite(frame.at))
        clock.least = Math.min(clock.least, readAt - frame.at);
    local.clock = clock;
    for (const frame of frames) {
      if (frame.type !== "call" || !Number.isFinite(frame.calledAt)) continue;
      const age = Math.max(0, readAt - frame.calledAt - clock.least);
      times.set(frame.callId, readAt - age);
    }
    return times;
  }

  private async forgetCall(
    trx: Transaction<DB>,
    attemptId: string,
    callId: string,
  ): Promise<void> {
    await trx
      .updateTable("agent_turn_attempts")
      .set({
        runner: sql`runner #- ARRAY['calls', ${callId}::text] #- ARRAY['applied', ${callId}::text]`,
      })
      .where("id", "=", attemptId)
      .execute();
  }

  /** A native state call's thread: the attempt's, or a fork's source. */
  private async threadForCall(
    attempt: Attempt,
    call: HostCall,
  ): Promise<string> {
    const own = attempt.providerThreadId;
    if (!own) throw new Error("The attempt has no provider thread");
    // A fork reads its source, never writes it: appends go to its own thread.
    if (
      call.kind === "tool" ||
      call.kind === "native_state.append" ||
      call.kind === "thread.replace" ||
      !call.thread
    )
      return own;
    const rows = await this.deps.db
      .selectFrom("agent_provider_threads")
      .select(["id", "native_ref", "fork_source", "last_turn_ordinal"])
      .where("session_id", "=", attempt.sessionId)
      .execute();
    const match = rows.find(
      (row) =>
        (row.native_ref as unknown as NativeRef | null)?.id === call.thread,
    );
    if (match) return match.id;
    // A fork reads its source thread, which belongs to the source session,
    // only to begin: once a turn of its own settled (its last turn is no
    // longer the one it was born at), never again.
    const ownRow = rows.find((row) => row.id === own);
    const source =
      (ownRow?.fork_source as unknown as {
        threadId?: string;
        source?: NativeRef;
        bornAtOrdinal?: number | null;
      } | null) ?? null;
    if (
      ownRow?.last_turn_ordinal === (source?.bornAtOrdinal ?? null) &&
      source?.threadId &&
      source.source?.id === call.thread
    )
      return source.threadId;
    return own;
  }

  /** Send again the results the runner has not acknowledged in a while. */
  private async resendResults(
    local: LocalTurn,
    attemptId: string,
    channel: RunnerChannel,
  ): Promise<void> {
    // A send can fail, and the harness waits on every call.
    if (
      local.results.size === 0 ||
      Date.now() - local.resultsSentAt <= RESULT_RESEND_MS
    )
      return;
    local.resultsSentAt = Date.now();
    // Only this attempt's: an earlier attempt's runner is gone, and its
    // call ids mean other calls to this one.
    const own = `result:${attemptId}:`;
    for (const id of local.results.keys())
      if (!id.startsWith(own)) {
        local.results.delete(id);
        local.resultsFirstSentAt.delete(id);
      }
    await channel
      .send([...local.results.values()])
      .catch((error) =>
        console.warn("[catamorphic] Could not send host results", error),
      );
  }

  /**
   * Answer the runner of an attempt that ended until it exits. A harness
   * may still store native state on its way out (Claude Code flushes its
   * transcript after its result, the Codex adapter stores the rollout lines
   * Codex wrote as it shut down), and a thread resumed anywhere else needs
   * all of it. The runner is told to stop at once, which an attempt that
   * ended ignores while it winds down; its events are over, and a tool it
   * still calls is refused. One still up after RUNNER_EXIT_GRACE_MS is
   * ended.
   */
  private async drainRunner(
    local: LocalTurn,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
    },
    channel: RunnerChannel,
    from: number,
  ): Promise<void> {
    if (local.abort.signal.aborted) return;
    await withSpan(
      {
        tracer,
        name: "agent.runner.drain",
        attributes: {
          "catamorphic.agent.turn.id": ctx.turn.id,
          "catamorphic.agent.attempt.id": ctx.attempt.id,
          "catamorphic.agent.runner.location": channel.location.kind,
        },
      },
      async (span) => {
        const exited = await this.answerUntilExit(local, ctx, channel, from);
        span.setAttribute("catamorphic.agent.runner.exited", exited);
      },
    );
  }

  /** drainRunner's reading; whether the runner exited by itself. */
  private async answerUntilExit(
    local: LocalTurn,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
    },
    channel: RunnerChannel,
    from: number,
  ): Promise<boolean> {
    const grace = Date.now() + RUNNER_EXIT_GRACE_MS;
    let cursor = from;
    let exited = false;
    try {
      await channel
        .send([{ id: `stop:${randomUUID()}`, command: { kind: "stop" } }])
        .catch(() => {});
      for (;;) {
        if (local.abort.signal.aborted) return false;
        // This process is stopping and the runner outlives it (ADR 0367):
        // whoever holds the turn next answers it until it exits.
        if (await this.leftQuiet(local)) return false;
        // A runner in this process dies with it: while it stops, the turn
        // settles in time instead.
        const deadline =
          channel.location.kind === "in_process" &&
          this.stopDeadline !== undefined
            ? Math.min(grace, this.stopDeadline - STOP_SETTLE_MS)
            : grace;
        const left = deadline - Date.now();
        if (left <= 0) {
          console.warn(
            `[catamorphic] agent runner (turn ${ctx.turn.id}) was still up when its attempt's wind-down ran out of time; ending it`,
          );
          return false;
        }
        await this.resendResults(local, ctx.attempt.id, channel);
        const read = await channel.read({
          cursor,
          waitMs: Math.min(
            left,
            channel.location.kind === "in_process" ? 500 : 2_000,
          ),
        });
        for (const line of read.diagnostics)
          console.warn(
            `[catamorphic] agent runner (turn ${ctx.turn.id}): ${local.mask?.text(line) ?? line}`,
          );
        // What it says on its way out (a crash trace) stays with the attempt.
        await this.recordDiagnostics(
          ctx.attempt.id,
          diagnosticLines(local, read.frames, read.diagnostics),
        );
        cursor = read.cursor;
        const calls: Array<[string, HostCall]> = [];
        for (const frame of read.frames) {
          if (frame.type === "call") calls.push([frame.callId, frame.call]);
          else if (frame.type === "ack")
            this.answerDelivered(local, frame.commandId);
        }
        if (calls.length > 0)
          await this.answerCalls(local, ctx, channel, calls, ENDED_TOOL);
        // Its exit frame is its last word, whenever its process goes.
        exited =
          read.exited || read.frames.some((frame) => frame.type === "exit");
        if (exited) return true;
      }
    } catch (error) {
      console.warn(
        "[catamorphic] Could not answer an ended attempt's runner",
        error,
      );
      return false;
    } finally {
      // Lost or handed back: as for any runner of an aborted turn.
      if (!local.abort.signal.aborted) {
        if (!exited || channel.location.kind === "in_process")
          await channel
            .kill()
            .catch((error) =>
              console.warn(
                "[catamorphic] Could not end an agent runner",
                error,
              ),
            );
        if (local.channel === channel) local.channel = undefined;
        // Only a runner in a sandbox outlives its holder for another to find.
        if (channel.location.kind === "sandbox_process")
          await this.markEnded(local, ctx.attempt.id);
      }
    }
  }

  /**
   * A failed turn whose machine is short of disk, or whose error or
   * diagnostics say a write found no room, says so (ADR 0336): its error
   * leads with the reason and is `out_of_disk`, and its attempt's
   * diagnostics keep the same line. A failure that already has a kind
   * (a provider's limit or outage, a lost sign-in, a missing agent, a
   * history to repair) keeps it.
   */
  private async withDiskReason(input: {
    session: SessionRow;
    attempt: Attempt;
    status: "completed" | "failed" | "interrupted";
    error?: TurnError | null;
  }): Promise<TurnError | null | undefined> {
    const { error } = input;
    // A failure the harness or Work already named keeps its kind and the
    // actions that come with it (retry, reconnect, choose an agent).
    if (input.status !== "failed" || error?.kind !== undefined) return error;
    const row = await this.deps.db
      .selectFrom("agent_turn_attempts")
      .select("diagnostics")
      .where("id", "=", input.attempt.id)
      .executeTakeFirst()
      .catch(() => undefined);
    const tails = row?.diagnostics;
    const tail = (key: "runner" | "harness") =>
      typeof tails === "object" &&
      tails !== null &&
      !Array.isArray(tails) &&
      typeof tails[key] === "string"
        ? tails[key]
        : undefined;
    const reason = await outOfDiskFor({
      db: this.deps.db,
      sessionId: input.session.id,
      texts: [error?.message, tail("runner"), tail("harness")],
    });
    if (!reason) return error;
    await this.recordDiagnostics(input.attempt.id, {
      runner: `work: ${reason}\n`,
      harness: "",
    });
    return {
      message: withOutOfDisk(error?.message ?? "The turn failed.", reason),
      kind: "out_of_disk",
    };
  }

  /** Append to an attempt's diagnostics tails (ADR 0333). */
  private async recordDiagnostics(
    attemptId: string,
    lines: DiagnosticLines | undefined,
  ): Promise<void> {
    if (!lines) return;
    await this.deps.db
      .updateTable("agent_turn_attempts")
      .set({ diagnostics: diagnosticsWrite(lines) })
      .where("id", "=", attemptId)
      .execute()
      .catch((error) =>
        console.warn("[catamorphic] Could not keep a runner's output", error),
      );
  }

  /** Record that an ended attempt's runner needs nobody any more. */
  private async markEnded(local: LocalTurn, attemptId: string): Promise<void> {
    await this.deps.db
      .transaction()
      .execute(async (trx) => {
        await this.assertOwned(local, trx);
        await trx
          .updateTable("agent_turn_attempts")
          .set({ runner: sql`jsonb_set(runner, '{ended}', 'true'::jsonb)` })
          .where("id", "=", attemptId)
          .execute();
      })
      .catch((error) =>
        console.warn("[catamorphic] Could not record an ended runner", error),
      );
  }

  /**
   * Taken over while it finalized or restarted: a sandbox runner its last
   * holder may still have been answering is reattached, its calls that
   * holder recorded are answered again, and it is read on from the cursor
   * recorded for it. Where it starts reading, when there is one.
   */
  private async reattachEnded(
    local: LocalTurn,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt & { runner: RunnerState | null };
    },
  ): Promise<number | undefined> {
    const runner = ctx.attempt.runner;
    const location = runner?.location;
    if (
      local.channel ||
      !runner ||
      runner.ended ||
      location?.kind !== "sandbox_process"
    )
      return undefined;
    let channel: RunnerChannel | undefined;
    try {
      channel = await this.deps.host.reattach({
        identity: ctx.identity,
        session: ctx.session,
        turn: ctx.turn,
        attempt: ctx.attempt,
        location,
      });
    } catch (error) {
      // Left for whoever takes the turn over next to try again.
      console.warn(
        "[catamorphic] Could not reattach an ended attempt's runner",
        error,
      );
      return undefined;
    }
    if (!channel) {
      // Gone with its process: nothing is left to answer.
      await this.markEnded(local, ctx.attempt.id);
      return undefined;
    }
    try {
      await this.maskTakenOver(local, ctx);
    } catch (error) {
      // Nothing it says could be masked: it is ended unread.
      console.warn("[catamorphic] Could not mask a reattached runner", error);
      await channel.kill().catch(() => {});
      await this.markEnded(local, ctx.attempt.id);
      return undefined;
    }
    local.channel = channel;
    await this.answerCalls(
      local,
      ctx,
      channel,
      Object.entries(runner.calls),
      TAKEN_OVER_TOOL,
    );
    return runner.cursor;
  }

  /** Taken over: every value the chat could repeat is masked, as its preparer masked it (ADR 0206). */
  private async maskTakenOver(
    local: LocalTurn,
    ctx: { identity: Identity; session: SessionRow },
  ): Promise<void> {
    if (local.mask) return;
    local.mask = new SecretMask(
      (await this.deps.host.secretValues?.({
        identity: ctx.identity,
        session: ctx.session,
      })) ?? {},
    );
  }

  private async stopRunner(
    local: LocalTurn,
    channel: RunnerChannel | undefined,
  ): Promise<void> {
    if (!channel) return;
    // A runner handed back is left for the next holder (one in this
    // process stops with it as its run ends).
    if (local.handingBack) return;
    await channel
      .send([{ id: `stop:${randomUUID()}`, command: { kind: "stop" } }])
      .catch(() => {});
    if (channel.location.kind === "in_process") await channel.kill();
  }

  // -------------------------------------------------------------------------
  // Settling

  private async finalize(
    local: LocalTurn,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
      completion: {
        status: "completed" | "failed" | "interrupted";
        error?: TurnError;
      };
      /** Why it ended, when nobody's stop explains it (ADR 0357). */
      ending?: UnaskedEnding;
      /** The attempt's harness began the turn on its input. */
      started?: boolean;
      /** How far the attempt's runner, still up, was read. */
      cursor?: number;
    },
  ): Promise<void> {
    const { db, log } = this.deps;
    local.finalizing = true;
    let turn: Turn = ctx.turn;
    if (turn.status !== "finalizing") {
      turn = {
        ...turn,
        status: "finalizing",
        activity: "Saving changes",
        activityAt: new Date().toISOString(),
        providerRetry: null,
        updatedAt: new Date().toISOString(),
      };
      await db.transaction().execute(async (trx) => {
        await this.assertOwned(local, trx);
        await log.append(trx, {
          sessionId: turn.sessionId,
          events: [{ type: "turn.changed", turn }],
        });
      });
    }
    const inputItem = turn.inputItemId
      ? await db
          .selectFrom("agent_items")
          .select("payload")
          .where("id", "=", turn.inputItemId)
          .executeTakeFirst()
      : undefined;
    const inputText = inputItem
      ? itemText(itemFromRow(inputItem))
      : continuationPrompt(null);
    // Its runner is answered while the host finalizes, so the turn settles
    // with everything its harness stored on the way out.
    const drained =
      local.channel && ctx.cursor !== undefined
        ? this.drainRunner(local, ctx, local.channel, ctx.cursor)
        : undefined;
    let finalized: FinalizedTurn;
    try {
      finalized = await this.deps.host.finalize({
        identity: ctx.identity,
        session: ctx.session,
        turn,
        inputText,
        completion: { status: ctx.completion.status },
      });
    } finally {
      await drained;
    }
    const status = finalized.failure ? "failed" : ctx.completion.status;
    await this.settle(local, {
      identity: ctx.identity,
      session: ctx.session,
      turn,
      attempt: ctx.attempt,
      status,
      error: finalized.failure ?? ctx.completion.error ?? null,
      outcome: { ...turn.outcome, ...finalized.outcome },
      checkpointAfter: finalized.checkpointAfter,
      // A finalization that failed is why the turn failed.
      ...(ctx.ending && !finalized.failure
        ? { ending: ctx.ending, started: ctx.started === true }
        : {}),
    });
  }

  /**
   * Settle a turn. One nobody asked to stop that was cut short all the
   * same (`ending`, ADR 0357) settles as a turn whose machine was lost
   * does: interrupted with the reason, and continued by itself where its
   * agent recovers by continuing. When its harness had not begun it,
   * nothing of it ran: stopped by Work's own stopping, the same turn runs
   * again; ended by its harness's process, it settles as the harness said
   * (one that cannot start fails the turn as before), never continued.
   * Someone's stop, read under the session's lock, always stands.
   */
  private async settle(
    local: LocalTurn,
    given: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
      status: "completed" | "failed" | "interrupted";
      error?: TurnError | null;
      /**
       * What the attempt met, kept on its record when the turn ends for
       * another reason (a stop asked of it): never the turn's error.
       */
      attemptError?: TurnError;
      outcome: TurnOutcome;
      checkpointAfter: string | null;
      ending?: UnaskedEnding;
      started?: boolean;
    },
  ): Promise<void> {
    const { db, log, queue } = this.deps;
    const input = { ...given, error: await this.withDiskReason(given) };
    const now = new Date().toISOString();
    let transient =
      input.status === "failed" &&
      input.error?.retrySafe === true &&
      (input.error.kind === "rate_limit" ||
        input.error.kind === "unavailable") &&
      input.turn.attemptCount < MAX_TRANSIENT_RETRIES;
    const delay =
      BACKOFF_MS[
        Math.min(input.turn.attemptCount - 1, BACKOFF_MS.length - 1)
      ] ?? 60_000;
    let retryAt = transient
      ? new Date(Date.now() + delay + Math.floor(Math.random() * delay * 0.2))
      : null;
    const recovery = input.ending
      ? await this.deps.host
          .harnessOf({ identity: input.identity, session: input.session })
          .then(
            (harness) => harness.recovery,
            () => "stop" as const,
          )
      : ("stop" as const);
    let settled: Turn = {
      ...input.turn,
      status: transient ? "queued" : input.status,
      activity: null,
      activityAt: null,
      providerRetry: null,
      cancellationRequested: false,
      ending: null,
      error: input.status === "completed" ? null : (input.error ?? null),
      outcome: input.outcome,
      checkpoint: {
        ...input.turn.checkpoint,
        after: input.checkpointAfter ?? input.turn.checkpoint.after,
      },
      retryAt: retryAt?.toISOString() ?? null,
      completedAt: transient ? null : now,
      updatedAt: now,
    };
    let reply: Item | null = null;
    let continued = false;
    /** Nothing of the turn ran: the same turn runs again. */
    let rerun = false;
    /** Its harness had begun it: what a continuation carries on from. */
    let cutShort: UnaskedEnding | undefined;
    await db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      // Input delivered while the turn ends either commits before the
      // steered items are read (and runs as a turn of its own) or waits
      // and finds no turn to join: never steered into a settled turn.
      await log.lock(trx, input.turn.sessionId);
      const stop = await trx
        .selectFrom("agent_turns")
        .select(["cancellation_requested_at", "ending"])
        .where("id", "=", input.turn.id)
        .executeTakeFirst();
      const stopped = Boolean(stop?.cancellation_requested_at);
      // A person's stop stands: a turn they stopped is not tried again.
      if (transient && stopped) {
        transient = false;
        retryAt = null;
        settled = {
          ...settled,
          status: "interrupted",
          retryAt: null,
          completedAt: now,
        };
      }
      // Who asked stays on the record of a turn that did not complete.
      if (stopped && settled.status !== "completed")
        settled = { ...settled, ending: endingFromColumn(stop?.ending) };
      const unasked =
        !stopped && input.status !== "completed" ? input.ending : undefined;
      if (unasked) {
        transient = false;
        retryAt = null;
        const began = input.started === true;
        if (unasked.cause === "process_ended" && !began)
          // A harness that ended before it began the turn settles it as it
          // said: one that cannot start fails it with its own words.
          settled = {
            ...settled,
            status: input.status,
            ending: unasked,
            error: input.error ?? { message: cutShortMessage(unasked) },
            retryAt: null,
            completedAt: now,
          };
        else if (
          !began &&
          input.turn.attemptCount < MAX_TRANSIENT_RETRIES &&
          input.session.status === "active"
        ) {
          rerun = true;
          settled = {
            ...settled,
            status: "queued",
            error: null,
            retryAt: null,
            completedAt: null,
          };
        } else {
          cutShort = unasked;
          settled = {
            ...settled,
            status: "interrupted",
            error: { message: cutShortMessage(unasked) },
            ending: unasked,
            retryAt: null,
            completedAt: now,
          };
        }
      }
      const events: SessionEvent[] = [];
      const attemptEnding = rerun ? unasked : settled.ending;
      if (
        input.attempt.status === "preparing" ||
        input.attempt.status === "running"
      )
        events.push({
          type: "attempt.changed",
          attempt: {
            ...input.attempt,
            status:
              input.status === "completed"
                ? "completed"
                : input.status === "interrupted"
                  ? "interrupted"
                  : "failed",
            completedAt: now,
            error: input.error ?? input.attemptError ?? null,
            ending: attemptEnding ?? null,
          },
        });
      // Its harness reported its end already: why it ended joins its record.
      else if (attemptEnding && !input.attempt.ending)
        events.push({
          type: "attempt.changed",
          attempt: { ...input.attempt, ending: attemptEnding },
        });
      // Whatever the attempt left open closes with the turn.
      events.push(
        ...(await closeOpenWork(trx, {
          turn: input.turn,
          attemptId: input.attempt.id,
          reason: "The turn ended before it was answered.",
          now,
        })),
      );
      events.push({ type: "turn.changed", turn: settled });
      const requeued =
        transient || rerun
          ? []
          : await this.requeueSteers(trx, input.turn, now);
      events.push(...requeued);
      if (cutShort) {
        const continuation = await this.continuation(trx, {
          turn: settled,
          providerThreadId: input.attempt.providerThreadId,
          session: input.session,
          recovery,
          requeued: requeued.length,
          ending: cutShort,
          now,
        });
        events.push(...continuation);
        continued = continuation.length > 0;
      }
      // The thread saw the turn once its harness began it there, however
      // it ended: a turn that failed after working (a rate limit, a lost
      // sign-in) is never handed back to the thread that did the work.
      const seen =
        input.attempt.providerThreadId !== null &&
        (input.status === "completed" ||
          (
            await trx
              .selectFrom("agent_turn_attempts")
              .select("runner")
              .where("turn_id", "=", input.turn.id)
              .where("provider_thread_id", "=", input.attempt.providerThreadId)
              .execute()
          ).some(
            (row) =>
              (row.runner as unknown as RunnerState | null)?.started === true,
          ));
      if (input.attempt.providerThreadId && seen) {
        const threadRow = await trx
          .selectFrom("agent_provider_threads")
          .selectAll()
          .where("id", "=", input.attempt.providerThreadId)
          .executeTakeFirst();
        if (threadRow)
          events.push({
            type: "provider_thread.changed",
            thread: {
              ...providerThreadFromRow(threadRow),
              lastTurnOrdinal: input.turn.ordinal,
              updatedAt: now,
            },
          });
      }
      const needsAttention =
        settled.status === "failed" || input.outcome.notification !== undefined;
      if (needsAttention)
        events.push({
          type: "session.changed",
          session: {
            attentionRevision: Number(input.session.attention_revision) + 1,
          },
        });
      await log.append(trx, {
        sessionId: input.turn.sessionId,
        // One continuation per turn, whoever settles it (see `lose`).
        ...(continued ? { commandId: `continue:${input.turn.id}` } : {}),
        events,
      });
      // A completed attempt's output tails are not kept (ADR 0333).
      if (input.status === "completed")
        await trx
          .updateTable("agent_turn_attempts")
          .set({ diagnostics: null })
          .where("id", "=", input.attempt.id)
          .execute();
      await queue.markCommands({
        ids: (
          await queue.openCommands({ turnId: input.turn.id, executor: trx })
        ).map((command) => command.id),
        status: "dropped",
        executor: trx,
      });
      if (retryAt)
        await queue.scheduleRetry(trx, { turnId: input.turn.id, at: retryAt });
      // Due at once: it runs when a holder next looks, here or after Work
      // is back.
      if (rerun)
        await queue.scheduleRetry(trx, {
          turnId: input.turn.id,
          at: new Date(),
        });
      await queue.release(trx, { turnId: input.turn.id });
      const replyRow = await trx
        .selectFrom("agent_items")
        .select("payload")
        .where("turn_id", "=", input.turn.id)
        .where("kind", "=", "assistant_message")
        .orderBy("position", "desc")
        .limit(1)
        .executeTakeFirst();
      reply = replyRow ? itemFromRow(replyRow) : null;
    });
    recordEnding({ turn: settled, continued });
    await this.deps.host
      .settled({
        identity: input.identity,
        session: input.session,
        turn: settled,
        reply,
        retrying: transient || rerun,
        continued,
      })
      .catch((error) =>
        console.warn("[catamorphic] After-turn work failed", error),
      );
  }

  /**
   * The continuation of a turn cut short by nobody's stop (ADRs 0198,
   * 0357): a notice and a queued turn, when its agent recovers by
   * continuing, its native thread can be resumed exactly, nothing newer
   * waits, and it was not continued already. Empty otherwise. A
   * continuation whose own process ended is not continued again, and one
   * Work's stopping cut short is continued only while fewer than
   * {@link MAX_HOST_STOP_CONTINUATIONS} continuations stand between it and
   * the last turn that carried an input: a turn that ends Work itself (an
   * agent restarting the app it works on) would otherwise run again at
   * every start, with no end. A turn not continued settles with the
   * reason, and the next turn's input begins with the note.
   */
  private async continuation(
    trx: Transaction<DB>,
    input: {
      turn: Turn;
      providerThreadId: string | null;
      session: SessionRow;
      recovery: "continue" | "stop";
      /** A person's steered messages that run as turns of their own. */
      requeued: number;
      ending: UnaskedEnding;
      now: string;
    },
  ): Promise<SessionEvent[]> {
    const { turn, now } = input;
    if (
      input.recovery !== "continue" ||
      input.requeued > 0 ||
      input.session.status !== "active" ||
      !input.providerThreadId ||
      // A harness that dies twice in a row is more likely broken than
      // unlucky.
      (input.ending.cause === "process_ended" && turn.continuationOf !== null)
    )
      return [];
    // Work stopping is ordinary (two restarts for updates during one long
    // task), so its chain continues, up to a cap that ends a loop: a turn
    // that ends Work itself would otherwise run again at every start. A
    // lost machine's chain has no cap (ADR 0348).
    if (
      input.ending.cause === "host_stopped" &&
      (await this.continuationsBefore(trx, turn)) >= MAX_HOST_STOP_CONTINUATIONS
    )
      return [];
    const thread = await trx
      .selectFrom("agent_provider_threads")
      .select("native_ref")
      .where("id", "=", input.providerThreadId)
      .executeTakeFirst();
    const strong =
      (thread?.native_ref as unknown as NativeRef | null)?.strength ===
      "strong";
    if (!strong) return [];
    const newer = await trx
      .selectFrom("agent_turns")
      .select("id")
      .where("session_id", "=", turn.sessionId)
      .where("ordinal", ">", turn.ordinal)
      .executeTakeFirst();
    const alreadyContinued = await trx
      .selectFrom("agent_turns")
      .select("id")
      .where("continuation_of", "=", turn.id)
      .executeTakeFirst();
    if (newer || alreadyContinued) return [];
    const noticeId = derivedId(turn.id, "continued");
    const turnId = derivedId(turn.id, "continuation");
    return [
      {
        type: "item.added",
        item: {
          id: noticeId,
          sessionId: turn.sessionId,
          turnId,
          attemptId: null,
          parentItemId: null,
          position: 0,
          status: "completed",
          nativeRef: null,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          endedAt: now,
          kind: "notice",
          code: "turn_continued",
          text: continuedNotice(input.ending),
          data: { continuationOf: turn.id, cause: input.ending.cause },
        },
      },
      {
        type: "turn.changed",
        turn: {
          id: turnId,
          sessionId: turn.sessionId,
          ordinal: turn.ordinal + 1,
          status: "queued",
          inputItemId: noticeId,
          dispatch: "queue",
          priority: 0,
          activity: null,
          activityAt: null,
          providerRetry: null,
          attemptCount: 0,
          activeAttemptId: null,
          providerThreadId: input.providerThreadId,
          retryAt: null,
          cancellationRequested: false,
          ending: null,
          error: null,
          outcome: null,
          checkpoint: { before: null, after: null },
          continuationOf: turn.id,
          createdAt: now,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        },
      },
    ];
  }

  /**
   * An attempt whose runner is gone (ADR 0198): it is lost, its turn is
   * interrupted with the reason, open requests can no longer be answered,
   * and a continuation is queued once when the agent recovers by
   * continuing and its native thread can be resumed exactly.
   */
  private async lose(
    local: LocalTurn,
    ctx: {
      identity: Identity;
      session: SessionRow;
      turn: Turn;
      attempt: Attempt;
      reason: string;
      /** What took the runner away (ADR 0357). */
      ending: UnaskedEnding;
    },
  ): Promise<void> {
    const { db, log, queue } = this.deps;
    const now = new Date().toISOString();
    const harness = await this.deps.host
      .harnessOf({ identity: ctx.identity, session: ctx.session })
      .catch(() => ({ harness: "", agentId: null, recovery: "stop" as const }));
    let continued = false;
    let ending: TurnEnding = ctx.ending;
    await db.transaction().execute(async (trx) => {
      await this.assertOwned(local, trx);
      // Read under the lock: an interrupt made meanwhile means no continuation.
      await log.lock(trx, ctx.turn.sessionId);
      const turn = turnFromRow(
        await trx
          .selectFrom("agent_turns")
          .selectAll()
          .where("id", "=", ctx.turn.id)
          .executeTakeFirstOrThrow(),
      );
      // Someone's stop made meanwhile stands as why the turn ended.
      if (turn.cancellationRequested && turn.ending) ending = turn.ending;
      const lost: Turn = {
        ...turn,
        status: "interrupted",
        activity: null,
        activityAt: null,
        providerRetry: null,
        cancellationRequested: false,
        ending,
        error: { message: ctx.reason },
        completedAt: now,
        updatedAt: now,
      };
      const events: SessionEvent[] = [
        {
          type: "attempt.changed",
          attempt: {
            ...ctx.attempt,
            status: "lost",
            completedAt: now,
            error: { message: ctx.reason },
            ending: ctx.ending,
          },
        },
        ...(await closeOpenWork(trx, {
          turn,
          attemptId: ctx.attempt.id,
          reason: "The agent that asked stopped before it was answered.",
          now,
        })),
        { type: "turn.changed", turn: lost },
      ];
      // A person's steered messages run as turns of their own; then there
      // is newer work, and nothing to continue on its own.
      const requeued = await this.requeueSteers(trx, turn, now);
      events.push(...requeued);
      const thread = ctx.attempt.providerThreadId
        ? await trx
            .selectFrom("agent_provider_threads")
            .selectAll()
            .where("id", "=", ctx.attempt.providerThreadId)
            .executeTakeFirst()
        : undefined;
      // The thread took this turn's input before its runner went away: a
      // continuation on it is not handed the turn again.
      if (thread)
        events.push({
          type: "provider_thread.changed",
          thread: {
            ...providerThreadFromRow(thread),
            lastTurnOrdinal: turn.ordinal,
            updatedAt: now,
          },
        });
      if (!turn.cancellationRequested) {
        const continuation = await this.continuation(trx, {
          turn: lost,
          providerThreadId: ctx.attempt.providerThreadId,
          session: ctx.session,
          recovery: harness.recovery,
          requeued: requeued.length,
          ending: ctx.ending,
          now,
        });
        events.push(...continuation);
        continued = continuation.length > 0;
      }
      await log.append(trx, {
        sessionId: turn.sessionId,
        commandId: `continue:${turn.id}`,
        events,
      });
      await queue.markCommands({
        ids: (await queue.openCommands({ turnId: turn.id, executor: trx })).map(
          (command) => command.id,
        ),
        status: "dropped",
        executor: trx,
      });
      await queue.release(trx, { turnId: turn.id });
    });
    if (local.channel) await local.channel.kill().catch(() => {});
    recordEnding({
      turn: { status: "interrupted", ending },
      continued,
    });
    await this.deps.host
      .settled({
        identity: ctx.identity,
        session: ctx.session,
        turn: {
          ...ctx.turn,
          status: "interrupted",
          ending,
          error: { message: ctx.reason },
        },
        reply: null,
        retrying: false,
        continued,
      })
      .catch((error) =>
        console.warn("[catamorphic] After-turn work failed", error),
      );
  }

  /**
   * How many continuations lead up to and include this turn, since the
   * last turn that carried an input of its own: 0 for a turn a person or
   * a sender started. Counted no further than the cap that asks.
   */
  private async continuationsBefore(
    trx: Transaction<DB>,
    turn: Pick<Turn, "continuationOf">,
  ): Promise<number> {
    let count = 0;
    let of = turn.continuationOf;
    while (of !== null && count < MAX_HOST_STOP_CONTINUATIONS) {
      count += 1;
      const before = await trx
        .selectFrom("agent_turns")
        .select("continuation_of")
        .where("id", "=", of)
        .executeTakeFirst();
      of = before?.continuation_of ?? null;
    }
    return of === null ? count : MAX_HOST_STOP_CONTINUATIONS;
  }

  /** Items steered into a turn after its input, in order. */
  private async steeredItemIds(
    turn: Turn,
    executor: Kysely<DB> | Transaction<DB> = this.deps.db,
  ): Promise<string[]> {
    const rows = await executor
      .selectFrom("agent_items")
      .select("id")
      .where("turn_id", "=", turn.id)
      .where("kind", "in", [...INPUT_ITEM_KINDS])
      .$if(turn.inputItemId !== null, (query) =>
        query.where("id", "!=", turn.inputItemId ?? ""),
      )
      .orderBy("position")
      .execute();
    return rows.map((row) => row.id);
  }

  /** The steer commands among `ids` whose message a person wrote. */
  private async fromPeople(
    trx: Transaction<DB>,
    ids: readonly string[],
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const commands = await trx
      .selectFrom("agent_turn_commands")
      .select(["id", "payload"])
      .where("id", "in", [...ids])
      .execute();
    const itemOf = new Map(
      commands.map((command) => {
        const payload = command.payload as { itemId?: unknown } | null;
        return [
          command.id,
          typeof payload?.itemId === "string" ? payload.itemId : "",
        ];
      }),
    );
    const itemIds = [...new Set(itemOf.values())].filter(Boolean);
    if (itemIds.length === 0) return [];
    const items = await trx
      .selectFrom("agent_items")
      .select(["id", "author_kind"])
      .where("id", "in", itemIds)
      .execute();
    const authors = new Map(items.map((item) => [item.id, item.author_kind]));
    return ids.filter((id) => authors.get(itemOf.get(id) ?? "") === "user");
  }

  /**
   * Input steered into `turn` that no attempt took in, as turns of its own
   * after it (a person's message is never dropped), or joining the turn
   * waiting for notifications. The session row must be locked.
   */
  /**
   * A message steered into a turn that ended without reading it runs as a
   * turn of its own (ADR 0240), with this id: `steeredTurnId`.
   */
  async requeueSteers(
    trx: Transaction<DB>,
    turn: Turn,
    now: string,
  ): Promise<SessionEvent[]> {
    const steered = await this.steeredItemIds(turn, trx);
    if (steered.length === 0) return [];
    const attempts = await trx
      .selectFrom("agent_turn_attempts")
      .select("runner")
      .where("turn_id", "=", turn.id)
      .execute();
    const consumed = new Set(
      attempts.flatMap(
        (row) => (row.runner as unknown as RunnerState | null)?.consumed ?? [],
      ),
    );
    const pending = steered.filter((id) => !consumed.has(id));
    if (pending.length === 0) return [];
    const last = await trx
      .selectFrom("agent_turns")
      .select((eb) => eb.fn.max("ordinal").as("ordinal"))
      .where("session_id", "=", turn.sessionId)
      .executeTakeFirst();
    let ordinal = Number(last?.ordinal ?? turn.ordinal);
    const events: SessionEvent[] = [];
    // Task notifications go on together, in the turn already waiting for
    // them or the first one queued here (ADR 0217), when they are as much
    // the owner's as that turn's input (ADR 0199).
    const session = await trx
      .selectFrom("agent_sessions")
      .selectAll()
      .where("id", "=", turn.sessionId)
      .executeTakeFirstOrThrow();
    const ownersOf = async (item: InputItem) =>
      this.deps.host.authoredByOwner({ session, item });
    const waiting = await waitingNotificationTurn(trx, turn.sessionId);
    const waitingInput = waiting?.inputItemId
      ? await trx
          .selectFrom("agent_items")
          .select("payload")
          .where("id", "=", waiting.inputItemId)
          .executeTakeFirst()
          .then((row) => (row ? itemFromRow(row) : null))
      : null;
    let notifications =
      waiting && waitingInput && isInputItem(waitingInput)
        ? { id: waiting.id, owned: await ownersOf(waitingInput) }
        : undefined;
    for (const itemId of pending) {
      const row = await trx
        .selectFrom("agent_items")
        .select("payload")
        .where("id", "=", itemId)
        .executeTakeFirst();
      if (!row) continue;
      const item = itemFromRow(row);
      if (
        item.kind === "task_notification" &&
        notifications &&
        notifications.owned === (await ownersOf(item))
      ) {
        events.push({
          type: "item.changed",
          item: {
            ...item,
            turnId: notifications.id,
            dispatch: "queue",
            status: "completed",
            updatedAt: now,
          },
        });
        continue;
      }
      ordinal += 1;
      const next: Turn = {
        id: steeredTurnId(turn.id, itemId),
        sessionId: turn.sessionId,
        ordinal,
        status: "queued",
        inputItemId: itemId,
        dispatch: "queue",
        priority: 0,
        activity: null,
        activityAt: null,
        providerRetry: null,
        attemptCount: 0,
        activeAttemptId: null,
        providerThreadId: turn.providerThreadId,
        retryAt: null,
        cancellationRequested: false,
        error: null,
        ending: null,
        outcome: null,
        checkpoint: { before: null, after: null },
        continuationOf: null,
        createdAt: now,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
      };
      if (item.kind === "task_notification")
        notifications = { id: next.id, owned: await ownersOf(item) };
      events.push(
        { type: "turn.changed", turn: next },
        {
          type: "item.changed",
          // The input of a turn of its own now, which reads it as it starts.
          item: isInputItem(item)
            ? {
                ...item,
                turnId: next.id,
                dispatch: "queue",
                status: "completed",
                updatedAt: now,
              }
            : { ...item, turnId: next.id, updatedAt: now },
        },
      );
    }
    return events;
  }

  /** A failure outside the protocol (preparation threw): the turn fails, saying why. */
  private async failUnexpectedly(
    local: LocalTurn,
    error: unknown,
  ): Promise<void> {
    const turn = await this.loadTurn(local.claim.turn.id);
    if (
      !["preparing", "running", "waiting", "finalizing"].includes(turn.status)
    )
      return;
    const session = await this.deps.db
      .selectFrom("agent_sessions")
      .selectAll()
      .where("id", "=", turn.sessionId)
      .executeTakeFirstOrThrow();
    const identity = await this.deps.host.owner(session);
    if (!identity) return;
    const attemptRow = turn.activeAttemptId
      ? await this.deps.db
          .selectFrom("agent_turn_attempts")
          .selectAll()
          .where("id", "=", turn.activeAttemptId)
          .executeTakeFirst()
      : undefined;
    const now = new Date().toISOString();
    const attempt: Attempt = attemptRow
      ? attemptFromRow(attemptRow)
      : {
          id: derivedId(turn.id, "failed"),
          turnId: turn.id,
          sessionId: turn.sessionId,
          ordinal: turn.attemptCount + 1,
          reason: "initial",
          status: "preparing",
          providerThreadId: null,
          nativeTurnRef: null,
          error: null,
          ending: null,
          createdAt: now,
          startedAt: now,
          completedAt: null,
        };
    if (local.channel) await this.stopRunner(local, local.channel);
    const failure = this.deps.host.failureOf?.(error) ?? {
      message: error instanceof Error ? error.message : String(error),
    };
    // A turn asked to stop ends stopped, as it would have once its
    // preparation finished: what its preparation could no longer get (a
    // model grant is never issued to a stopping turn) is not its failure.
    // Its attempt keeps the error, so a setup that broke meanwhile shows.
    if (turn.cancellationRequested) {
      await this.settle(local, {
        identity,
        session,
        turn,
        attempt,
        status: "interrupted",
        attemptError: failure,
        outcome: turn.outcome ?? { changedFiles: [] },
        checkpointAfter: null,
      });
      return;
    }
    await this.settle(local, {
      identity,
      session,
      turn,
      attempt,
      status: "failed",
      error: failure,
      outcome: turn.outcome ?? { changedFiles: [] },
      checkpointAfter: null,
    });
  }

  private async assertOwned(
    local: LocalTurn,
    trx: Transaction<DB>,
  ): Promise<void> {
    const owned = await this.deps.queue.owns({
      turnId: local.claim.turn.id,
      leaseToken: local.claim.leaseToken,
      executor: trx,
    });
    if (!owned) {
      local.abort.abort();
      throw new TurnLeaseLostError(local.claim.turn.id);
    }
  }
}

/** An attempt row with its runner state and when its provider started. */
function withRunner(
  row: Selectable<DB["agent_turn_attempts"]>,
): Attempt & { runner: RunnerState | null; providerStartedAt: Date | null } {
  return {
    ...attemptFromRow(row),
    runner: (row.runner as unknown as RunnerState | null) ?? null,
    providerStartedAt: row.provider_started_at,
  };
}

/** This process no longer holds the turn: another took it over. */
export class TurnLeaseLostError extends Error {
  constructor(readonly turnId: string) {
    super("Execution ownership was lost. Another machine continues this turn.");
    this.name = "TurnLeaseLostError";
  }
}

// Replica memory (c): a constant, the same on every replica.
const QUEUED_COMMAND_KINDS: ReadonlySet<string> = new Set<TurnCommandKind>([
  "steer",
  "interrupt",
  "respond",
  "release",
  "stop",
]);

function splitCommandId(id: string): [string, string | undefined] {
  const index = id.indexOf(":");
  return index < 0
    ? [id, undefined]
    : [id.slice(0, index), id.slice(index + 1)];
}

function attemptOutcome(
  attempt: Attempt,
): "completed" | "failed" | "interrupted" {
  return attempt.status === "completed"
    ? "completed"
    : attempt.status === "interrupted" ||
        attempt.status === "superseded" ||
        attempt.status === "lost" ||
        attempt.status === "restarted"
      ? "interrupted"
      : "failed";
}

/** What a turn was asked: the words it answers, or a notification's summary. */
function itemText(item: Item): string {
  switch (item.kind) {
    case "user_message":
    case "inbound_message":
    case "notice":
      return item.text;
    case "task_notification":
      return item.summary;
    default:
      return "";
  }
}

/**
 * Close what an attempt left open: in-progress items are cancelled and
 * pending requests can no longer be answered. Input the agent never read
 * is not work: it runs as a turn of its own (see requeueSteers).
 */
async function closeOpenWork(
  trx: Transaction<DB>,
  input: {
    turn: Turn;
    attemptId: string;
    /** Only what this attempt opened: the turn goes on (ADR 0333). */
    onlyAttempt?: boolean;
    reason: string;
    now: string;
  },
): Promise<SessionEvent[]> {
  const events: SessionEvent[] = [];
  const requests = await trx
    .selectFrom("agent_runtime_requests")
    .selectAll()
    .where("session_id", "=", input.turn.sessionId)
    .where("turn_id", "=", input.turn.id)
    .where("status", "=", "pending")
    .$if(input.onlyAttempt === true, (query) =>
      query.where("attempt_id", "=", input.attemptId),
    )
    .execute();
  // A non-blocking question outlives its turn: its answer becomes a message.
  const outliving = new Set(
    requests
      .map(requestFromRow)
      .filter((request) => !request.blocking && request.kind === "question")
      .map((request) => request.id),
  );
  const items = await trx
    .selectFrom("agent_items")
    .select("payload")
    .where("turn_id", "=", input.turn.id)
    .where("status", "=", "in_progress")
    .where("kind", "not in", [...INPUT_ITEM_KINDS])
    .$if(input.onlyAttempt === true, (query) =>
      query.where("attempt_id", "=", input.attemptId),
    )
    .execute();
  for (const row of items) {
    const item = itemFromRow(row);
    if (item.kind === "request" && outliving.has(item.requestId)) continue;
    events.push({
      type: "item.changed",
      item: {
        ...item,
        status: "cancelled",
        endedAt: input.now,
        updatedAt: input.now,
      } as Item,
    });
  }
  for (const row of requests) {
    const request: RuntimeRequest = requestFromRow(row);
    if (outliving.has(request.id)) continue;
    events.push({
      type: "request.changed",
      request: {
        ...request,
        status: "expired",
        answerable: false,
        reason: input.reason,
        resolvedAt: input.now,
      },
    });
  }
  return events;
}

export type { JsonObject };

/**
 * The harness's own process groups so far, with those these events report
 * (ADR 0333): whole numbers above 1, at most 16; the same array when none
 * is new.
 */
function processGroups(
  known: number[] | undefined,
  events: readonly HarnessEvent[],
): number[] | undefined {
  let groups = known;
  for (const event of events)
    if (
      event.type === "process.group" &&
      Number.isSafeInteger(event.pgid) &&
      event.pgid > 1 &&
      !(groups ?? []).includes(event.pgid) &&
      (groups ?? []).length < 16
    )
      groups = [...(groups ?? []), event.pgid];
  return groups;
}

/** What a `restart` turn command asks (ADR 0333). */
function restartOf(command: { id: string; payload: JsonObject }): {
  commandId: string;
  reason: string;
  onlyIfStalled: boolean;
} {
  return {
    commandId: command.id,
    reason:
      typeof command.payload.reason === "string"
        ? command.payload.reason
        : "asked",
    onlyIfStalled: command.payload.onlyIfStalled === true,
  };
}

/** New lines for an attempt's diagnostics tails, masked (ADR 0333). */
interface DiagnosticLines {
  runner: string;
  harness: string;
}

/**
 * The runner's own lines and the harness's `diagnostic` events in a read,
 * masked by every secret value the chat received (ADR 0206); undefined
 * when there are none.
 */
function diagnosticLines(
  local: Pick<LocalTurn, "mask">,
  frames: readonly RunnerFrame[],
  lines: readonly string[] = [],
): DiagnosticLines | undefined {
  const mask = (text: string) => local.mask?.text(text) ?? text;
  const runner = lines.map((line) => `${mask(line)}\n`).join("");
  const harness = frames
    .flatMap((frame) =>
      frame.type === "event" && frame.event.type === "diagnostic"
        ? [`[${frame.event.level}] ${mask(frame.event.message)}\n`]
        : [],
    )
    .join("");
  return runner || harness ? { runner, harness } : undefined;
}

/** Each tail keeps its last {@link DIAGNOSTICS_TAIL_CHARS} characters. */
function diagnosticsWrite(lines: DiagnosticLines) {
  return sql<Json>`jsonb_build_object(
    'runner', right(coalesce(diagnostics ->> 'runner', '') || ${lines.runner}::text, ${DIAGNOSTICS_TAIL_CHARS}::int),
    'harness', right(coalesce(diagnostics ->> 'harness', '') || ${lines.harness}::text, ${DIAGNOSTICS_TAIL_CHARS}::int),
    'updatedAt', to_jsonb(now()))`;
}

/** Sleep, ending early when `signal` aborts or `wake` resolves. */
function abortableSleep(
  milliseconds: number,
  signal: AbortSignal,
  wake?: Promise<void>,
) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
    void wake?.then(done);
  });
}

/**
 * How long a host's retry of a failed attempt waits, from its answer
 * (ADR 0228): never less than nothing, never past {@link HOST_RETRY_MAX_MS},
 * and no wait at all for an answer that is not a number.
 */
export function hostRetryDelay(afterMs: number): number {
  if (Number.isNaN(afterMs)) return 0;
  return Math.min(HOST_RETRY_MAX_MS, Math.max(0, afterMs));
}
