/**
 * The agent runner protocol (ADR 0198): how the control plane drives one
 * attempt of a turn on a harness adapter running beside its workspace.
 *
 * The runner writes NDJSON frames, each with a gapless `seq`, and reads
 * NDJSON commands, each with an id it acknowledges once. A sandbox
 * runner's output is addressed by byte cursor, so any replica can read on
 * from where the last one stopped and resend unacknowledged commands; the
 * runner ignores a command id it has already taken.
 */
import type {
  AgentAttachment,
  AgentEffort,
  AgentErrorKind,
  AgentQuestion,
  AgentTurnUsage,
  AttemptReason,
  ItemPayload,
  JsonObject,
  JsonValue,
  NativeRef,
  ProviderRetry,
  RefStrength,
  RuntimeRequestResponse,
  TurnError,
} from "./model.js";

/** Bumped on any incompatible change to frames, commands or {@link AttemptStart}. */
export const RUNNER_PROTOCOL_VERSION = 5;

/**
 * The session an attempt's harness process works for, and its project, in
 * its environment (ADR 0266): the runner adds them, and a harness hands its
 * environment to what it runs, so a host can tell which chat a process
 * belongs to. Labels only; nothing authorizes on them.
 */
export const SESSION_ID_ENV = "CATAMORPHIC_SESSION_ID";
export const PROJECT_ID_ENV = "CATAMORPHIC_PROJECT_ID";

export {
  formatEnvFile,
  parseEnvFile,
  shellSingleQuote,
} from "./env-file.js";

// ---------------------------------------------------------------------------
// Capabilities

/**
 * What a harness can do natively. Core picks the fallback for anything
 * missing by these flags, never by harness name (ADR 0198).
 */
export interface HarnessCapabilities {
  /** Add input to a running turn without restarting it. */
  steer: boolean;
  /** Stop a running turn and keep the thread usable. */
  interrupt: boolean;
  /** Re-run the last turn without a new user message. */
  retry: boolean;
  /** Fork a native thread, optionally through a given turn. */
  fork: boolean;
  /** Drop the last turns from a native thread. */
  rollback: boolean;
  /** Ask the person structured questions and wait for the answer. */
  questions: boolean;
  /** Ask the person to approve a tool call. */
  approvals: boolean;
  /** Pass MCP elicitations through. */
  elicitations: boolean;
  /**
   * Loads MCP tools on demand by searching them, so a host may mount every
   * connector as its own MCP server without loading every tool's schema
   * up front (ADR 0225).
   */
  toolSearch: boolean;
  /** Run private subagents whose activity it reports. */
  subagents: boolean;
  /** Stream assistant text as it is written. */
  streamsText: boolean;
  streamsReasoning: boolean;
  /**
   * How the native thread's state can be stored with Work so it resumes
   * anywhere: `store` (entries through host calls), `file` (an append-only
   * file the runner mirrors), `none` (it stays where it was made).
   */
  nativeState: "store" | "file" | "none";
  ids: { thread: RefStrength; turn: RefStrength; item: RefStrength };
}

export const NO_CAPABILITIES: HarnessCapabilities = {
  steer: false,
  interrupt: false,
  retry: false,
  fork: false,
  rollback: false,
  questions: false,
  approvals: false,
  elicitations: false,
  toolSearch: false,
  subagents: false,
  streamsText: false,
  streamsReasoning: false,
  nativeState: "none",
  ids: { thread: "none", turn: "none", item: "none" },
};

// ---------------------------------------------------------------------------
// Starting an attempt

/** A tool the host serves; the runner offers it and calls the host to run it. */
/**
 * Work's question tool (ADR 0195): offered among an attempt's host tools,
 * and answered by the runner itself through the request protocol.
 */
export const ASK_USER_TOOL = "ask_user";

export interface HostToolDescriptor {
  name: string;
  description: string;
  /** JSON Schema of the tool's input object. */
  inputSchema: JsonObject;
  /** Server key the tool is offered under (`workspace` unless set). */
  server?: string;
  /**
   * The tool only waits and reads, and keeps no place between calls: a
   * call made again after its answer was lost repeats nothing and misses
   * nothing. The runner answers such a call itself just before the
   * agent's client would give it up (ADR 0357). Never set for a tool with
   * effects.
   */
  wait?: boolean;
}

/** Per-tool permission rules for one MCP server; see `@catamorphic/sandbox`. */
export interface PolicyLayer {
  default?: "allow" | "ask" | "deny" | "auto";
  tools?: Record<string, "allow" | "ask" | "deny">;
}

export type McpServerSpec =
  | {
      transport: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
      defaultToolsApprovalMode?: "auto" | "prompt" | "writes" | "approve";
      /** How long to wait for the server's tools, and for one call (ADR 0225). */
      timeouts?: { startupSeconds?: number; callSeconds?: number };
    }
  | {
      transport: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
    };

/** How the harness reaches its model. */
export type ModelAccess =
  /** Through the gateway with the session's grant, read from `grantDirectory` (ADR 0180). */
  | {
      kind: "gateway";
      api: "anthropic" | "openai";
      baseUrl: string;
      grantDirectory: string;
    }
  /**
   * The chat owner's own sign-in on this machine, in the harness's own
   * home (ADR 0199). Work never reads it.
   */
  | { kind: "sign_in"; home: string }
  /** The harness's own configuration on the host (desktop, single-tenant hosts). */
  | { kind: "host" };

/**
 * Which native thread an attempt runs on. `fresh` starts one; `resume`
 * continues the thread where its state already is; `restore` writes its
 * stored state first (a new sandbox or machine) and then resumes.
 */
export type ThreadBinding =
  | { mode: "fresh"; providerThreadId: string }
  | {
      mode: "resume" | "restore";
      providerThreadId: string;
      nativeRef: NativeRef;
      /**
       * The native turn the thread's history ends with, as Work recorded
       * it: a harness kept warm since then serves this attempt only when
       * its own last turn is this one (ADR 0222).
       */
      lastTurnRef?: NativeRef;
      /** For `file` state: where the native file lives, relative to the harness home. */
      statePath?: string;
    }
  | {
      /** Fork the source thread natively, through `throughTurnRef` when set. */
      mode: "fork";
      providerThreadId: string;
      source: NativeRef;
      throughTurnRef?: NativeRef;
      statePath?: string;
    };

/** The harness's own user and folders beside a runner (ADR 0332). */
export interface CommandsHarness {
  uid: number;
  gid: number;
  /** Its home: its own, a cache. */
  home: string;
  /** Its temporary folder, where commands' working-directory files return. */
  temporary: string;
  /** The shim's folder: `bin/bash` its shell, `path/` first on its PATH. */
  shim: string;
  /** The runner's folder for pasted media, which the harness's group reads. */
  media: string;
  /**
   * Its configuration home (`XDG_CONFIG_HOME`): the runner's, empty, which
   * it reads and cannot write, so nothing it is led to write there loads.
   */
  config: string;
}

export interface AttemptStart {
  protocol: typeof RUNNER_PROTOCOL_VERSION;
  sessionId: string;
  projectId: string;
  turnId: string;
  attemptId: string;
  reason: AttemptReason;
  /** The adapter to run, e.g. `claude-code`, `codex`. */
  harness: string;
  workingDirectory: string;
  /**
   * Directory the runner may use for its own and the harness's state:
   * beside the runner, never inside `workingDirectory`.
   */
  stateDirectory: string;
  thread: ThreadBinding;
  /**
   * The input. Null for a native retry of the thread's last turn
   * (requires `capabilities.retry`).
   */
  input: {
    itemId: string;
    text: string;
    attachments: AgentAttachment[];
  } | null;
  /** Instructions appended to the harness's own system prompt. */
  systemPrompt: string;
  /** Fresh facts for this turn, already rendered (ADR 0152). */
  context: string;
  model?: string;
  effort?: AgentEffort;
  /** Harness-native permission settings (ADR 0182). */
  permissions: JsonObject;
  modelAccess: ModelAccess;
  /** Tool policy per MCP server key, decided in the runner; only `ask` leaves it. */
  toolPolicies: Record<string, PolicyLayer[]>;
  /** Tool annotations per server, for `auto` policies. */
  toolAnnotations: Record<
    string,
    Record<string, { readOnlyHint?: boolean; destructiveHint?: boolean }>
  >;
  mcpServers: Record<string, McpServerSpec>;
  hostTools: HostToolDescriptor[];
  /**
   * How long the harness's own client waits for a host tool's answer
   * before it gives the call up, in milliseconds (ADR 0351). The runner
   * answers a waiting tool ({@link HostToolDescriptor.wait}) itself just
   * before then (ADR 0357). Absent: the client waits as long as it takes.
   */
  toolTimeoutMs?: number;
  /** Locally installed plugin directories the harness may load natively. */
  plugins: Array<{ name: string; path: string }>;
  /** Extra environment for the harness process (no credentials unless the host's own). */
  env: Record<string, string>;
  /**
   * The session's environment files in the sandbox (ADRs 0206, 0212), in
   * order, absolute in the sandbox's own paths: a runner beside the
   * workspace reads each as the attempt starts and adds its variables to
   * the harness's environment (a later file's over an earlier's), with
   * `BASH_ENV` pointing at the last one present. A missing file adds
   * nothing.
   */
  envFiles?: string[];
  /**
   * The harness's shell commands run apart from it (ADR 0332): on the
   * command side of its sandbox, reached through this socket. An adapter
   * points its harness's shell at the shim `writeCommandShell` makes, and
   * refuses the attempt when it cannot redirect that harness's commands,
   * rather than running them beside the agent.
   */
  commands?: {
    socket: string;
    /**
     * Who the harness runs as beside the runner, and where (ADR 0332): its
     * own user, which can read neither the session's grants nor the
     * runner's state and write none of the shim, its home and temporary
     * folder its own, and the shim the provider made. Absent, the harness
     * runs as the runner and the adapter writes the shim itself.
     */
    harness?: CommandsHarness;
  };
  /** Adapter-specific settings the host configured for this agent. */
  options: JsonObject;
}

// ---------------------------------------------------------------------------
// Commands (host → runner)

export type RunnerCommand =
  | { kind: "start"; attempt: AttemptStart }
  | {
      kind: "steer";
      input: { itemId: string; text: string; attachments: AgentAttachment[] };
    }
  /**
   * Stop the turn. `cause` says whether someone asked (ADR 0357); absent,
   * someone did.
   */
  | { kind: "interrupt"; cause?: InterruptCause }
  | { kind: "respond"; requestKey: string; response: RuntimeRequestResponse }
  /**
   * End the call waiting on a request without an answer, leaving the
   * request open in Work: the person replied in the chat instead (ADR
   * 0195), and the answer, if it comes, arrives as a message.
   */
  | { kind: "release"; requestKey: string; reason: string }
  | {
      kind: "host_result";
      callId: string;
      result?: JsonValue;
      error?: { message: string };
    }
  /** End the runner: interrupt what runs, then exit. */
  | { kind: "stop" };

/**
 * Why a running turn is told to stop (ADR 0357). `asked`: a person, or
 * work on a person's behalf, asked for it, and the harness may record it
 * as its user's interrupt. `host_stopped`: nobody asked; Work is stopping
 * or letting the runner go. The harness then ends the turn without
 * writing into its own transcript that its user interrupted it, since the
 * agent reads that transcript when the thread resumes.
 */
export type InterruptCause = "asked" | "host_stopped";

export interface RunnerCommandFrame {
  id: string;
  command: RunnerCommand;
}

// ---------------------------------------------------------------------------
// Harness events (runner → host, inside `event` frames)

/** An item as an adapter first describes it. `parentKey` nests it under a subagent. */
export type ItemDraft = ItemPayload & { parentKey?: string };

export type HarnessEvent =
  /** The native thread's identity, as soon as the harness knows it. */
  | { type: "thread"; ref: NativeRef; statePath?: string }
  /**
   * The native thread this attempt was bound to resume is gone: the harness
   * cannot reopen it (deleted, pruned, expired, or left behind in a sandbox
   * since replaced). Work never resumes it again (ADR 0245). Before the turn
   * begins, the harness may ask for a new thread's input
   * (`AttemptHost.replaceThread`) and go on in a new thread (ADR 0379);
   * otherwise the attempt ends as it does, and the next turn starts a new
   * thread handed the conversation.
   */
  | { type: "thread.lost"; reason: string }
  /**
   * The harness opened a new native thread in place of the lost one, told
   * the input `AttemptHost.replaceThread` answered, before the turn began
   * (ADR 0379). Work records the new thread in the lost one's place, a
   * notice with `reason`, and the handoff it was told. Its `thread` event
   * follows as usual.
   */
  | { type: "thread.replaced"; reason: string }
  | { type: "turn.started"; ref?: NativeRef }
  | {
      type: "item.started";
      /** Adapter-stable key, unique within the attempt (a native item id). */
      key: string;
      ref?: NativeRef;
      item: ItemDraft;
      /** Already finished when first reported. */
      status?: "in_progress" | "completed" | "failed";
      /**
       * The harness's own words for the work this item is part of (its
       * latest reasoning title): the turn's live line keeps them through
       * that work instead of what Work would derive from the item.
       */
      activity?: string;
    }
  | { type: "item.delta"; key: string; field: "text" | "output"; text: string }
  | { type: "item.updated"; key: string; item: Partial<ItemPayload> }
  | {
      type: "item.completed";
      key: string;
      status: "completed" | "failed" | "cancelled";
      item?: Partial<ItemPayload>;
    }
  | {
      type: "request.opened";
      key: string;
      request: {
        kind: "question" | "approval" | "elicitation";
        blocking: boolean;
        title: string;
        description?: string;
        origin: {
          kind: "tool" | "provider" | "mcp" | "host";
          id: string;
          displayName?: string;
        };
        questions?: AgentQuestion[];
        approval?: {
          action: string;
          details?: string;
          tool?: { server: string | null; name: string; input: JsonValue };
        };
        elicitation?: {
          server: string;
          message: string;
          schema?: JsonObject;
          url?: string;
        };
      };
    }
  | { type: "request.closed"; key: string; reason: string }
  /** Steered inputs the harness has taken into its context. */
  | { type: "input.consumed"; itemIds: string[] }
  /** The agent's live line ("Reviewing migrations"), never transcript. */
  | { type: "status"; text: string }
  /** A provider request is retrying, without restarting this attempt. */
  | ({ type: "provider.retrying" } & ProviderRetry)
  | { type: "provider.resumed" }
  /**
   * A setting the attempt asked for that the harness could not apply (an
   * effort or model its agent does not offer, or refused): the turn runs
   * without it, and Work tells the chat in a notice (ADR 0328).
   */
  | {
      type: "setting.unapplied";
      setting: "model" | "effort";
      requested: string;
      /** The harness's words, e.g. which values the agent offers instead. */
      reason: string;
    }
  | { type: "title"; text: string }
  /**
   * The harness started a process in a process group of its own (an ACP
   * agent): when the runner must be ended for a restart, Work kills this
   * group with the runner's, so nothing of the old attempt outlives it
   * (ADR 0333). The group id is its leader's pid, as the runner sees it.
   */
  | { type: "process.group"; pgid: number }
  | { type: "usage"; usage: AgentTurnUsage }
  | { type: "diagnostic"; level: "info" | "warn" | "error"; message: string }
  | {
      type: "turn.completed";
      status: "completed" | "failed" | "interrupted";
      error?: TurnError;
      /**
       * Where the native thread stood at the end of the turn (Codex's turn
       * id, Claude Code's last message id): a later fork or rollback
       * through this turn names it.
       */
      ref?: NativeRef;
      /**
       * The harness's own process ended before the turn did and nobody
       * had asked it to stop (ADR 0357): its exit code or signal where
       * known. Reported with `failed`.
       */
      process?: { exitCode?: number; signal?: string };
    };

/**
 * A harness process's exit as `turn.completed` reports it (ADR 0357): its
 * code or the signal that ended it, whichever is known.
 */
export function processExit(input: {
  code?: number | null;
  signal?: string | null;
}): { exitCode?: number; signal?: string } {
  return {
    ...(typeof input.code === "number" ? { exitCode: input.code } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  };
}

// ---------------------------------------------------------------------------
// Host calls (runner → host, answered by `host_result`)

export type HostCall =
  | { kind: "tool"; name: string; input: JsonValue; itemKey?: string }
  /**
   * Append native state entries (Claude SessionStore, a rollout file's
   * lines). `thread` names the native thread by its native id; absent, the
   * attempt's own. A fork may read its source thread's.
   */
  | {
      kind: "native_state.append";
      thread?: string;
      subpath?: string;
      entries: JsonValue[];
    }
  | { kind: "native_state.load"; thread?: string; subpath?: string }
  | { kind: "native_state.subpaths"; thread?: string }
  /**
   * The input a new thread takes in place of the attempt's lost one (ADR
   * 0379), answered `{ text }`, or null when Work will not replace it now.
   */
  | { kind: "thread.replace" };

// ---------------------------------------------------------------------------
// Frames (runner → host)

/**
 * `at` is when the runner wrote the frame, in milliseconds on a clock of
 * its own that only moves forward (ADR 0357): it means nothing beside
 * another machine's clock, only beside this runner's other frames. A host
 * tells how old a call is from the frame that reached it soonest.
 */
export type RunnerFrame = { seq: number; at: number } & (
  | {
      type: "hello";
      protocol: number;
      runner: { version: string };
      harness: { id: string; capabilities: HarnessCapabilities };
    }
  | { type: "ack"; commandId: string; error?: string }
  | { type: "event"; event: HarnessEvent }
  | {
      type: "call";
      callId: string;
      call: HostCall;
      /**
       * When the agent made the call, on the clock of `at`: earlier than
       * `at` when the runner decided the call's policy first.
       */
      calledAt: number;
    }
  | {
      type: "exit";
      /** Present when the attempt ended normally; absent on a crash report. */
      error?: { message: string; kind?: AgentErrorKind };
    }
);

/**
 * Frames start with an ASCII record separator: a sandbox process's output
 * combines stdout and stderr, so anything else on it (a harness's warning,
 * a crash trace) is a diagnostic line, never mistaken for a frame.
 */
export const FRAME_MARK = "\u001e";

/**
 * The longest frame line a runner writes, in UTF-8 bytes with its mark and
 * newline: a host reads lines up to this, across as many reads as it takes.
 * A host call is never shortened, so one this large is sent whole (or the
 * runner refuses it); every other frame is shortened far below it.
 */
export const RUNNER_LINE_MAX_BYTES = 8 * 1024 * 1024;

/** Encode a frame or command as one marked NDJSON line. */
export function encodeLine(value: RunnerFrame | RunnerCommandFrame): string {
  return `${FRAME_MARK}${JSON.stringify(value)}\n`;
}

/**
 * Split NDJSON into complete lines and the incomplete rest. Bytes after the
 * last newline are a partial line: callers keep them for the next chunk and
 * never advance a persisted cursor past them.
 */
export function splitLines(buffer: string): { lines: string[]; rest: string } {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const end = buffer.indexOf("\n", start);
    if (end < 0) break;
    lines.push(buffer.slice(start, end));
    start = end + 1;
  }
  return { lines, rest: buffer.slice(start) };
}

/** A line that carries a frame, without its mark; undefined for diagnostics. */
export function framePayload(line: string): string | undefined {
  const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
  return trimmed.startsWith(FRAME_MARK) ? trimmed.slice(1) : undefined;
}

export function parseFrame(payload: string): RunnerFrame {
  const value: unknown = JSON.parse(payload);
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as { seq?: unknown }).seq !== "number" ||
    typeof (value as { type?: unknown }).type !== "string"
  )
    throw new Error("Malformed runner frame");
  return value as RunnerFrame;
}

export function parseCommandFrame(payload: string): RunnerCommandFrame {
  const value: unknown = JSON.parse(payload);
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as { id?: unknown }).id !== "string" ||
    typeof (value as { command?: { kind?: unknown } }).command?.kind !==
      "string"
  )
    throw new Error("Malformed runner command");
  return value as RunnerCommandFrame;
}

// ---------------------------------------------------------------------------
// Harness adapters (implemented by @catamorphic/claude-code, codex, ai-sdk)

/** What a host tool call returned, as MCP content the harness passes on. */
export interface HostToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  /** Structured result, for MCP Apps views and tools that return data. */
  structured?: JsonValue;
  isError?: boolean;
}

export type AuthorizeResult =
  | { allowed: true }
  | { allowed: false; message: string };

/** A request the person answers; resolves with their response. */
export type RequestDraft = Extract<
  HarnessEvent,
  { type: "request.opened" }
>["request"];

/** Raised by {@link AttemptHost.request} when the request ends unanswered. */
export class RequestClosedError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "RequestClosedError";
  }
}

/**
 * What the runner gives an adapter for one attempt. Every method is safe
 * to call from harness callbacks; events are sequenced in call order.
 */
export interface AttemptHost {
  emit(event: HarnessEvent): void;
  /** Run a tool the host serves (see {@link AttemptStart.hostTools}). */
  callTool(input: {
    name: string;
    input: JsonValue;
    itemKey?: string;
    /**
     * When the agent made the call, from {@link AttemptHost.now}, when
     * that was before this (the call's policy was decided first): what its
     * client's limit counts from (ADR 0357).
     */
    calledAt?: number;
  }): Promise<HostToolResult>;
  /** The runner's clock, for {@link AttemptHost.callTool}'s `calledAt`. */
  now(): number;
  /**
   * Decide a tool call by the attempt's policy (ADR 0054): allow and deny
   * answer at once; ask opens an approval and waits for the person.
   */
  authorize(input: {
    server: string;
    tool: string;
    input: JsonValue;
    itemKey?: string;
    /** What the server says about the tool, for `auto` policies. */
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    description?: string;
    /** Aborting withdraws an approval still waiting for its person. */
    signal?: AbortSignal;
  }): Promise<AuthorizeResult>;
  /**
   * Open a question, approval or elicitation and wait for its answer.
   * Aborting `signal`, or emitting `request.closed` for the key, withdraws
   * it; the promise then rejects with a {@link RequestClosedError}.
   */
  request(
    key: string,
    request: RequestDraft,
    options?: { signal?: AbortSignal },
  ): Promise<RuntimeRequestResponse>;
  /** The native thread's state, stored with Work (capabilities.nativeState). */
  nativeState: {
    append(input: {
      thread?: string;
      subpath?: string;
      entries: JsonValue[];
    }): Promise<void>;
    load(input: {
      thread?: string;
      subpath?: string;
    }): Promise<JsonValue[] | null>;
    subpaths(input?: { thread?: string }): Promise<string[]>;
  };
  /**
   * The input for a new native thread in place of the one this attempt
   * resumes, which the harness found gone and reported with `thread.lost`
   * (ADR 0379): the turn's input after a handoff of the whole conversation,
   * built only now. Null when Work will not replace the thread in this
   * attempt (the turn began, or it was replaced once already): the attempt
   * then ends. Once the new thread is open, report `thread.replaced`.
   */
  replaceThread(): Promise<{ text: string } | null>;
  /** Aborted when the runner stops: end the harness promptly. */
  signal: AbortSignal;
}

export interface AttemptControl {
  /**
   * Add input to the running turn. Resolves false when the harness cannot
   * take it now; the host then restarts the attempt with it.
   */
  steer(input: {
    itemId: string;
    text: string;
    attachments: AgentAttachment[];
  }): Promise<boolean>;
  /**
   * Ask the harness to stop; it still reports `turn.completed`. When
   * nobody asked for the stop (`host_stopped`), it ends the turn without
   * recording a user's interrupt in its own transcript (ADR 0357).
   */
  interrupt(input: { cause: InterruptCause }): void;
  /** Settles once `turn.completed` was emitted and the harness has let go. */
  finished: Promise<void>;
}

export interface HarnessAdapter {
  readonly id: string;
  capabilities(): HarnessCapabilities;
  /**
   * Start one attempt. The adapter emits `thread` as soon as it knows the
   * native thread, items as they happen, and exactly one `turn.completed`.
   * `local` carries host objects for in-process runners (never serialized).
   */
  start(
    attempt: AttemptStart,
    host: AttemptHost,
    local?: Record<string, unknown>,
  ): AttemptControl;
  /**
   * End every harness the adapter kept warm between attempts (ADR 0222).
   * Hosts that keep adapters for their lifetime call it as they stop.
   */
  dispose?(): Promise<void>;
}

/**
 * A harness's own log (a CLI's stderr) as `diagnostic` events, while it is
 * written (ADR 0333): Work keeps their tail with the attempt, so a hung or
 * crashed harness leaves its last words. Lines are sent at most once a
 * second. Work masks secrets after this, so nothing here is cut inside a
 * line, where part of a secret could survive the cut: a line longer than
 * `maxLineChars`, or one never finished when the stream ends, is left out
 * whole (and said so), and a burst keeps its newest whole lines up to
 * `maxBytes`. Nothing reaches the transcript.
 */
export function diagnosticStream(input: {
  emit: (event: Extract<HarnessEvent, { type: "diagnostic" }>) => void;
  /** Prefixed to each line, e.g. `opencode: `. */
  prefix?: string;
  level?: "info" | "warn" | "error";
  intervalMs?: number;
  maxBytes?: number;
  maxLineChars?: number;
}): { write(chunk: string): void; flush(): void } {
  const intervalMs = input.intervalMs ?? 1_000;
  const maxBytes = input.maxBytes ?? 8_000;
  const maxLineChars = Math.min(input.maxLineChars ?? 2_000, maxBytes);
  const prefix = input.prefix ?? "";
  let partial = "";
  /** The unfinished line grew past the limit: it is left out when it ends. */
  let partialDropped = 0;
  let lines: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kept = (line: string, length = line.length) =>
    length > maxLineChars
      ? `${prefix}[a ${length}-character line was left out]`
      : `${prefix}${line}`;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    // The newest whole lines that fit; never part of one.
    const out: string[] = [];
    let size = 0;
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index] ?? "";
      if (size + line.length + 1 > maxBytes) break;
      out.unshift(line);
      size += line.length + 1;
    }
    const left = lines.length - out.length;
    lines = [];
    if (out.length === 0) return;
    if (left > 0) out.unshift(`${prefix}[${left} earlier lines were left out]`);
    input.emit({
      type: "diagnostic",
      level: input.level ?? "info",
      message: out.join("\n"),
    });
  };
  const push = (line: string) => {
    lines.push(line);
    if (lines.length > 200) lines = lines.slice(-200);
    if (!timer) {
      timer = setTimeout(flush, intervalMs);
      timer.unref?.();
    }
  };
  return {
    write(chunk) {
      if (partialDropped > 0) {
        // Inside a line already too long: only where it ends matters.
        const end = chunk.indexOf("\n");
        if (end < 0) {
          partialDropped += chunk.length;
          return;
        }
        push(kept("", partialDropped + end));
        partialDropped = 0;
        chunk = chunk.slice(end + 1);
      }
      const split = splitLines(partial + chunk);
      partial = split.rest;
      if (partial.length > maxLineChars) {
        partialDropped = partial.length;
        partial = "";
      }
      for (const line of split.lines) if (line.trim()) push(kept(line));
    },
    flush() {
      // A line the harness never finished may stop inside a secret: it is
      // left out whole like any line that cannot be kept.
      const unfinished = partialDropped > 0 ? partialDropped : partial.length;
      if (partialDropped > 0 || partial.trim())
        push(
          `${prefix}[an unfinished ${unfinished}-character line was left out]`,
        );
      partial = "";
      partialDropped = 0;
      flush();
    },
  };
}
