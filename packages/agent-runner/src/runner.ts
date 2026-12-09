import type {
  JsonValue,
  RuntimeRequestResponse,
} from "@catamorphic/agent-protocol";
import {
  ASK_USER_TOOL,
  type AttemptControl,
  type AttemptHost,
  type AttemptStart,
  type HarnessAdapter,
  type HarnessEvent,
  type HostCall,
  type HostToolResult,
  PROJECT_ID_ENV,
  RequestClosedError,
  type RequestDraft,
  RUNNER_LINE_MAX_BYTES,
  RUNNER_PROTOCOL_VERSION,
  type RunnerCommandFrame,
  type RunnerFrame,
  SESSION_ID_ENV,
} from "@catamorphic/agent-protocol/runner";
import {
  localAnswerLeadMs,
  SIGN_IN_SPECS,
  STILL_WAITING_NOTE,
  signInHarness,
  ToolGate,
} from "@catamorphic/sandbox";
import { askUser } from "./ask-user.js";

/** A frame before the runner numbers and times it. */
type UnsequencedFrame = RunnerFrame extends infer F
  ? F extends RunnerFrame
    ? Omit<F, "seq" | "at">
    : never
  : never;

export interface AttemptRunnerOptions {
  adapters: Readonly<Record<string, HarnessAdapter>>;
  /** Receives every frame, in order, numbered from 1. */
  write: (frame: RunnerFrame) => void;
  version: string;
  /** Host objects for in-process adapters (never serialized). */
  local?: Record<string, unknown>;
  /**
   * Reads one of an attempt's environment files (ADRs 0206, 0212) where
   * the runner runs beside the workspace; undefined when the file is
   * missing. Their variables join the harness's environment for that
   * attempt, read again for every attempt. In-process runners leave it
   * out: their harness's commands load the files in the sandbox
   * themselves.
   */
  envFile?: (path: string) => Record<string, string> | undefined;
  /**
   * The runner's clock, in milliseconds, which only moves forward (ADR
   * 0357): what frames and calls are timed on. Tests pass their own.
   */
  now?: () => number;
}

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/**
 * Runs one attempt of a turn on a harness adapter (ADR 0198). Transport
 * free: feed it command frames, and it writes numbered frames. A command
 * id it has seen is acknowledged again and otherwise ignored, so a host
 * that took over may resend whatever it cannot prove arrived.
 */
export class AttemptRunner {
  private seq = 0;
  private readonly seen = new Map<string, string | undefined>();
  /** Commands taken whose acknowledgement waits on the harness. */
  private readonly inFlight = new Set<string>();
  private readonly calls = new Map<string, Pending<JsonValue | undefined>>();
  private readonly requests = new Map<
    string,
    Pending<RuntimeRequestResponse>
  >();
  private readonly abort = new AbortController();
  private control?: AttemptControl;
  private completed = false;
  private exited = false;
  private killed = false;
  private callCounter = 0;
  private readonly now: () => number;
  private resolveDone!: () => void;
  /** Settles after the `exit` frame was written. */
  readonly done = new Promise<void>((resolve) => {
    this.resolveDone = resolve;
  });

  constructor(private readonly options: AttemptRunnerOptions) {
    this.now = options.now ?? (() => Math.round(performance.now()));
  }

  /**
   * Its host is gone: no call can be answered any more. Unlike a normal
   * stop while draining native state, release every wait before ending
   * the harness, and refuse anything it calls while it shuts down.
   */
  kill(): void {
    this.killed = true;
    for (const [callId, pending] of this.calls) {
      this.calls.delete(callId);
      pending.reject(new Error("The runner stopped"));
    }
    for (const [key, pending] of this.requests) {
      this.requests.delete(key);
      pending.reject(new RequestClosedError("The runner stopped"));
    }
    this.stop();
  }

  private emitFrame(frame: UnsequencedFrame): void {
    if (this.exited) return;
    this.seq += 1;
    this.options.write(
      boundFrame({ ...frame, seq: this.seq, at: this.now() } as RunnerFrame),
    );
  }

  private emitEvent(event: HarnessEvent): void {
    if (this.completed) return;
    if (event.type === "turn.completed") this.completed = true;
    // A harness that resolved a request itself withdraws it: whoever waits
    // on it stops waiting.
    if (event.type === "request.closed") {
      const pending = this.requests.get(event.key);
      // Closed already (or released, which leaves it open in Work).
      if (!pending) return;
      this.requests.delete(event.key);
      pending.reject(new RequestClosedError(event.reason));
    }
    this.emitFrame({ type: "event", event });
  }

  /** Close one open request, when it is still open. */
  private withdrawRequest(key: string, reason: string): void {
    if (this.requests.has(key))
      this.emitEvent({ type: "request.closed", key, reason });
  }

  private ack(commandId: string, error?: string): void {
    this.seen.set(commandId, error);
    this.emitFrame({
      type: "ack",
      commandId,
      ...(error === undefined ? {} : { error }),
    });
  }

  /** Take one command. Never throws: a failure is acknowledged with its reason. */
  handle(frame: RunnerCommandFrame): void {
    if (this.inFlight.has(frame.id)) return;
    if (this.seen.has(frame.id)) {
      const error = this.seen.get(frame.id);
      this.emitFrame({
        type: "ack",
        commandId: frame.id,
        ...(error === undefined ? {} : { error }),
      });
      return;
    }
    const command = frame.command;
    try {
      switch (command.kind) {
        case "start":
          this.start(command.attempt);
          this.ack(frame.id);
          return;
        case "steer": {
          const control = this.control;
          if (!control || this.completed) {
            this.ack(frame.id, "not_running");
            return;
          }
          // The acknowledgement waits for the harness's answer: a steer it
          // cannot take now is refused so the host restarts the attempt.
          this.inFlight.add(frame.id);
          void control
            .steer(command.input)
            .then(
              (accepted) => (accepted ? undefined : "not_accepted"),
              (error: unknown) => errorMessage(error),
            )
            .then((error) => {
              this.inFlight.delete(frame.id);
              this.ack(frame.id, error);
            });
          return;
        }
        case "interrupt":
          // Whatever the harness waits on ends with it: an interrupted
          // turn's question or approval has nobody left to answer it.
          this.closeRequests(
            "The turn was interrupted before it was answered.",
          );
          this.control?.interrupt({ cause: command.cause ?? "asked" });
          this.ack(frame.id);
          return;
        case "respond": {
          const pending = this.requests.get(command.requestKey);
          if (!pending) {
            this.ack(frame.id, "unknown_request");
            return;
          }
          this.requests.delete(command.requestKey);
          pending.resolve(command.response);
          this.ack(frame.id);
          return;
        }
        case "release": {
          // No request.closed: the request stays open in Work.
          const pending = this.requests.get(command.requestKey);
          this.requests.delete(command.requestKey);
          pending?.reject(new RequestClosedError(command.reason));
          this.ack(frame.id, pending ? undefined : "unknown_request");
          return;
        }
        case "host_result": {
          const pending = this.calls.get(command.callId);
          this.calls.delete(command.callId);
          if (pending) {
            if (command.error) pending.reject(new Error(command.error.message));
            else pending.resolve(command.result);
          }
          this.ack(frame.id);
          return;
        }
        case "stop":
          this.ack(frame.id);
          this.stop();
          return;
      }
    } catch (error) {
      this.ack(frame.id, errorMessage(error));
    }
  }

  private start(attempt: AttemptStart): void {
    if (this.control)
      throw new Error("This runner already started its attempt");
    if (attempt.protocol !== RUNNER_PROTOCOL_VERSION)
      throw new Error(
        `This runner speaks protocol ${RUNNER_PROTOCOL_VERSION}; the host sent ${String(attempt.protocol)}. Update the agent runner.`,
      );
    // A harness named per agent (`acp:<agent>`, so a chat stays with its
    // agent) runs on its family's adapter.
    const adapters = this.options.adapters;
    const family = attempt.harness.split(":", 1)[0] ?? "";
    const adapter = Object.hasOwn(adapters, attempt.harness)
      ? adapters[attempt.harness]
      : Object.hasOwn(adapters, family)
        ? adapters[family]
        : undefined;
    if (!adapter)
      throw new Error(`This runner has no '${attempt.harness}' harness`);
    this.emitFrame({
      type: "hello",
      protocol: RUNNER_PROTOCOL_VERSION,
      runner: { version: this.options.version },
      harness: { id: adapter.id, capabilities: adapter.capabilities() },
    });
    let control: AttemptControl;
    try {
      const started = withSessionTag(this.withEnvFiles(attempt));
      control = adapter.start(started, this.host(started), this.options.local);
    } catch (error) {
      this.emitEvent({
        type: "turn.completed",
        status: "failed",
        error: { message: errorMessage(error) },
      });
      this.exit();
      return;
    }
    this.control = control;
    void control.finished
      .catch((error: unknown) => {
        this.emitEvent({
          type: "turn.completed",
          status: "failed",
          error: { message: errorMessage(error) },
        });
      })
      .finally(() => {
        if (!this.completed)
          this.emitEvent({
            type: "turn.completed",
            status: this.abort.signal.aborted ? "interrupted" : "failed",
            error: {
              message: "The harness ended without finishing its turn.",
            },
          });
        this.exit();
      });
  }

  /**
   * The attempt with its environment files' variables (ADRs 0206, 0212),
   * a later file's over an earlier's, and `BASH_ENV` naming the last file
   * present so the harness's shells load it too (the session's secrets,
   * which a harness that filters names like `*_KEY` would otherwise
   * drop). The attempt's own variables win.
   *
   * On a member's own sign-in (ADR 0342) the files add no variable that
   * names another credential or endpoint to the harness's own process: a
   * project secret or an Environment variable would otherwise send the
   * chat to another account. The harness's shells still load the files,
   * so the project's own programs keep such a key.
   */
  private withEnvFiles(attempt: AttemptStart): AttemptStart {
    const read = this.options.envFile;
    if (!read) return attempt;
    const found = (attempt.envFiles ?? []).flatMap((file) => {
      const variables = read(file);
      return variables ? [{ file, variables }] : [];
    });
    const last = found.at(-1);
    if (!last) return attempt;
    const signIn =
      attempt.modelAccess.kind === "sign_in"
        ? signInHarness(attempt.harness)
        : undefined;
    const withheld = new Set(
      signIn ? (SIGN_IN_SPECS[signIn].otherCredentials ?? []) : [],
    );
    return {
      ...attempt,
      env: {
        ...Object.fromEntries(
          found.flatMap((entry) =>
            Object.entries(entry.variables).filter(
              ([name]) => !withheld.has(name),
            ),
          ),
        ),
        BASH_ENV: last.file,
        ...attempt.env,
      },
    };
  }

  private stop(): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    this.closeRequests("The turn stopped.");
    // Nobody asked the turn to stop: its host is letting the runner go.
    if (this.control) this.control.interrupt({ cause: "host_stopped" });
    else this.exit();
  }

  private closeRequests(reason: string): void {
    for (const key of [...this.requests.keys()])
      this.withdrawRequest(key, reason);
  }

  private exit(): void {
    if (this.exited) return;
    for (const [callId, pending] of this.calls) {
      this.calls.delete(callId);
      pending.reject(new Error("The runner stopped"));
    }
    this.emitFrame({ type: "exit" });
    this.exited = true;
    this.resolveDone();
  }

  private call(
    call: HostCall,
    /** When the agent made it, when that was before now. */
    calledAt?: number,
  ): Promise<JsonValue | undefined> {
    return this.place(call, calledAt).answer;
  }

  /** Send a host call: its answer, and its id while it waits for one. */
  private place(
    call: HostCall,
    calledAt?: number,
  ): { callId?: string; answer: Promise<JsonValue | undefined> } {
    if (this.killed)
      return { answer: Promise.reject(new Error("The runner stopped")) };
    // A call is never shortened (stored native state would be corrupted).
    const bytes = callLineBytes(call);
    if (bytes > RUNNER_LINE_MAX_BYTES) {
      const message = `${call.kind === "tool" ? `The call to ${call.name}` : "A native state entry"} is ${mebibytes(bytes)} MiB, more than the ${mebibytes(RUNNER_LINE_MAX_BYTES)} MiB an agent runner can send.`;
      // Native state without it would be incomplete, and an adapter may not
      // notice a refused write: the attempt fails, saying why.
      if (call.kind === "native_state.append")
        this.failAttempt(
          `${message} The conversation could not be stored, so the turn stopped.`,
        );
      return { answer: Promise.reject(new Error(message)) };
    }
    this.callCounter += 1;
    const callId = `c${this.callCounter}`;
    const answer = new Promise<JsonValue | undefined>((resolve, reject) => {
      this.calls.set(callId, { resolve, reject });
      this.emitFrame({
        type: "call",
        callId,
        call,
        calledAt: Math.min(calledAt ?? this.now(), this.now()),
      });
    });
    return { callId, answer };
  }

  /**
   * A waiting tool's call (ADR 0357): its host's answer, or the runner's
   * own just before the agent's client would give the call up, whichever
   * comes first. The host's answer, when it arrives after, finds no call
   * waiting and is acknowledged and dropped. Only a tool declared a wait
   * is ever answered here: one with effects waits for its host, however
   * long, so that nothing it did goes unreported.
   */
  private callWaitingTool(
    call: Extract<HostCall, { kind: "tool" }>,
    input: { calledAt: number; timeoutMs: number },
  ): Promise<JsonValue | undefined> {
    const answerAt =
      input.calledAt + input.timeoutMs - localAnswerLeadMs(input.timeoutMs);
    const { callId, answer } = this.place(call, input.calledAt);
    // Refused before it was sent: nothing waits.
    if (callId === undefined) return answer;
    const timer = setTimeout(
      () => {
        const pending = this.calls.get(callId);
        if (!pending) return;
        this.calls.delete(callId);
        pending.resolve({
          content: [{ type: "text", text: STILL_WAITING_NOTE }],
        });
      },
      Math.max(0, answerAt - this.now()),
    );
    timer.unref?.();
    return answer.finally(() => clearTimeout(timer));
  }

  /** End the attempt as failed, for a reason the harness cannot recover from. */
  private failAttempt(message: string): void {
    this.emitEvent({
      type: "turn.completed",
      status: "failed",
      error: { message },
    });
    this.stop();
  }

  private openRequest(
    key: string,
    request: RequestDraft,
    signal?: AbortSignal,
  ): Promise<RuntimeRequestResponse> {
    if (this.abort.signal.aborted)
      return Promise.reject(new RequestClosedError("The turn stopped."));
    if (signal?.aborted)
      return Promise.reject(new RequestClosedError(WITHDRAWN));
    const onAbort = () => this.withdrawRequest(key, WITHDRAWN);
    signal?.addEventListener("abort", onAbort, { once: true });
    return new Promise<RuntimeRequestResponse>((resolve, reject) => {
      this.requests.set(key, { resolve, reject });
      this.emitEvent({ type: "request.opened", key, request });
    }).finally(() => signal?.removeEventListener("abort", onAbort));
  }

  private host(attempt: AttemptStart): AttemptHost {
    let approvals = 0;
    const gate = new ToolGate(async (request, signal) => {
      approvals += 1;
      const key = `approval:${approvals}`;
      const answer = this.openRequest(
        key,
        {
          kind: "approval",
          blocking: true,
          title: `Allow ${request.tool}?`,
          origin: {
            kind: "mcp",
            id: request.server,
            displayName: request.server,
          },
          approval: {
            action: `${request.server} · ${request.tool}`,
            ...(request.description ? { details: request.description } : {}),
            tool: {
              server: request.server,
              name: request.tool,
              input: toJson(request.input),
            },
          },
        },
        signal,
      );
      const response = await answer;
      if (response.kind !== "approval") return { decision: "deny" };
      return response.decision === "approved"
        ? {
            decision: "allow",
            ...(response.remember ? { remember: response.remember } : {}),
          }
        : {
            decision: "deny",
            ...(response.reason ? { reason: response.reason } : {}),
          };
    });
    const api: AttemptHost = {
      emit: (event) => this.emitEvent(event),
      callTool: async (input) => {
        // Work's own question tool is answered here, through the request
        // protocol, whichever harness calls it.
        if (input.name === ASK_USER_TOOL) return askUser(api, input);
        const call: Extract<HostCall, { kind: "tool" }> = {
          kind: "tool",
          name: input.name,
          input: input.input,
          ...(input.itemKey ? { itemKey: input.itemKey } : {}),
        };
        const calledAt = Math.min(input.calledAt ?? this.now(), this.now());
        const waits =
          attempt.toolTimeoutMs !== undefined &&
          attempt.hostTools.some(
            (tool) => tool.name === input.name && tool.wait === true,
          );
        return toolResult(
          waits && attempt.toolTimeoutMs !== undefined
            ? await this.callWaitingTool(call, {
                calledAt,
                timeoutMs: attempt.toolTimeoutMs,
              })
            : await this.call(call, calledAt),
        );
      },
      now: () => this.now(),
      authorize: (input) =>
        gate.decide({
          server: input.server,
          tool: input.tool,
          input:
            input.input &&
            typeof input.input === "object" &&
            !Array.isArray(input.input)
              ? (input.input as Record<string, unknown>)
              : {},
          layers: attempt.toolPolicies[input.server],
          ...((input.annotations ??
          attempt.toolAnnotations[input.server]?.[input.tool])
            ? {
                annotations:
                  input.annotations ??
                  attempt.toolAnnotations[input.server]?.[input.tool],
              }
            : {}),
          ...(input.description ? { description: input.description } : {}),
          sessionId: attempt.sessionId,
          abortSignal: input.signal
            ? AbortSignal.any([this.abort.signal, input.signal])
            : this.abort.signal,
        }),
      request: (key, request, options) =>
        this.openRequest(key, request, options?.signal),
      nativeState: {
        // One append may be several calls, in order, each small enough for
        // a host to read at once: adapters append whatever they have.
        append: async ({ thread, subpath, entries }) => {
          for (const batch of appendBatches(entries))
            await this.call({
              kind: "native_state.append",
              ...(thread ? { thread } : {}),
              ...(subpath ? { subpath } : {}),
              entries: batch,
            });
        },
        load: async ({ thread, subpath }) => {
          const result = await this.call({
            kind: "native_state.load",
            ...(thread ? { thread } : {}),
            ...(subpath ? { subpath } : {}),
          });
          return Array.isArray(result) ? result : null;
        },
        subpaths: async (input) => {
          const result = await this.call({
            kind: "native_state.subpaths",
            ...(input?.thread ? { thread: input.thread } : {}),
          });
          return Array.isArray(result)
            ? result.filter(
                (value): value is string => typeof value === "string",
              )
            : [];
        },
      },
      replaceThread: async () => {
        const result = await this.call({ kind: "thread.replace" });
        return result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          typeof result.text === "string"
          ? { text: result.text }
          : null;
      },
      signal: this.abort.signal,
    };
    return api;
  }
}

const WITHDRAWN = "The harness withdrew the request.";

/**
 * Largest frame other than a call, in UTF-8 bytes of its line: well under
 * one 1 MiB host read, so such a frame arrives whole in one.
 */
export const MAX_FRAME_BYTES = 512 * 1024;
/** Appends are sent in calls of about this many bytes of entries. */
export const APPEND_BATCH_BYTES = 256 * 1024;
/** Ever harsher cuts: characters kept per string, items kept per array. */
const SHORTENINGS: ReadonlyArray<readonly [number, number]> = [
  [16 * 1024, 200],
  [2 * 1024, 50],
  [256, 10],
];

/** A frame's encoded line, in bytes: its mark, its JSON and a newline. */
export function lineBytes(frame: RunnerFrame): number {
  return Buffer.byteLength(JSON.stringify(frame), "utf8") + 2;
}

/** A call's line, in bytes, allowing for its frame's envelope. */
function callLineBytes(call: HostCall): number {
  return Buffer.byteLength(JSON.stringify(call), "utf8") + 128;
}

/**
 * A frame small enough to read in one chunk. A huge tool result or command
 * output is cut, string by string, rather than dropped: the item still
 * completes, and says it was shortened. Calls are never cut.
 */
export function boundFrame(frame: RunnerFrame): RunnerFrame {
  if (frame.type === "call" || lineBytes(frame) <= MAX_FRAME_BYTES)
    return frame;
  let shortened: RunnerFrame = frame;
  for (const [chars, items] of SHORTENINGS) {
    shortened = shorten(frame, chars, items) as RunnerFrame;
    if (lineBytes(shortened) <= MAX_FRAME_BYTES) break;
  }
  return shortened;
}

function shorten(value: unknown, chars: number, items: number): unknown {
  if (typeof value === "string") {
    if (value.length <= chars) return value;
    // Never end on the first half of a surrogate pair.
    const code = value.charCodeAt(chars - 1);
    const end = code >= 0xd800 && code <= 0xdbff ? chars - 1 : chars;
    return `${value.slice(0, end)}\n[Shortened: ${value.length - end} more characters]`;
  }
  if (Array.isArray(value))
    return value.slice(0, items).map((inner) => shorten(inner, chars, items));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        shorten(inner, chars, items),
      ]),
    );
  return value;
}

/**
 * Entries in batches of about {@link APPEND_BATCH_BYTES}, in order. An
 * entry larger than that goes alone; an empty append is one empty batch.
 */
export function* appendBatches(
  entries: readonly JsonValue[],
): Generator<JsonValue[]> {
  let batch: JsonValue[] = [];
  let size = 0;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
    if (batch.length > 0 && size + bytes > APPEND_BATCH_BYTES) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(entry);
    size += bytes;
  }
  if (batch.length > 0 || entries.length === 0) yield batch;
}

function mebibytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function toolResult(value: JsonValue | undefined): HostToolResult {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Array.isArray((value as { content?: unknown }).content)
  )
    return value as unknown as HostToolResult;
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value ?? null),
      },
    ],
  };
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The attempt with its session and project in the harness's environment
 * (ADR 0266).
 */
function withSessionTag(attempt: AttemptStart): AttemptStart {
  return {
    ...attempt,
    env: {
      ...attempt.env,
      [SESSION_ID_ENV]: attempt.sessionId,
      [PROJECT_ID_ENV]: attempt.projectId,
    },
  };
}
