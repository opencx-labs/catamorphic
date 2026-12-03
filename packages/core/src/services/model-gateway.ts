import type { DB, Json, JsonObject } from "@catamorphic/db";
import {
  getTracer,
  markSpanError,
  setSpanCorrelation,
  withSpan,
} from "@catamorphic/otel";
import {
  type AgentTurnUsage,
  GATEWAY_STOPPING_HEADER,
} from "@catamorphic/sandbox";
import { type Attributes, type Span, SpanKind } from "@opentelemetry/api";
import { type Kysely, sql } from "kysely";
import type { Identity } from "../identity.js";
import {
  ConnectionActionDeniedError,
  ConnectionActionRefusedError,
  type ConnectionBroker,
} from "./connection-broker.js";
import {
  DEFAULT_GUARD_TIMEOUT_MS,
  type ModelRequestRewrite,
} from "./connection-guards.js";
import type {
  ConnectionModelEndpoint,
  ModelApi,
} from "./connection-providers.js";
import {
  type ConnectionModelPolicy,
  MODEL_CAPABILITY,
} from "./connection-types.js";
import {
  ConnectionUnavailableError,
  hashBearer,
} from "./connections-service.js";
import { UNHELD_SECONDS } from "./sessions/turn-queue.js";
import { touchProgress } from "./sessions/turn-stalls.js";

const tracer = getTracer("@catamorphic/core");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Largest request body the gateway reads (it may read the model id). */
export const MODEL_REQUEST_MAX_BYTES = 32 * 1024 * 1024;
/** Largest non-streamed answer the gateway reads for its usage. */
const USAGE_SCAN_MAX_BYTES = 8 * 1024 * 1024;

/** One HTTP request a sandbox harness sent to `/gateway/model/<alias>/…`. */
export interface ModelGatewayRequest {
  alias: string;
  /** Path below the connection's base URL as sent, e.g. `v1/messages`. */
  path: string;
  /** The raw query string, without `?`. */
  query?: string;
  method: string;
  headers: Readonly<Record<string, string | undefined>>;
  body?: Uint8Array;
}

export interface ModelGatewayResponse {
  status: number;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array> | Uint8Array;
}

/**
 * Whether one path segment is a dot segment to some server: `.` or `..`,
 * plain or percent-encoded, alone or followed by path parameters
 * (`..;x`, `%2e%2e%3b`), which servlet containers strip before they
 * resolve the dots.
 */
export function dotPathSegment(segment: string): boolean {
  const decoded = (() => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return undefined;
    }
  })();
  // What cannot be decoded is refused as if it were one.
  if (decoded === undefined) return true;
  const head = decoded.split(";", 1)[0] ?? "";
  return head === "." || head === "..";
}

/**
 * A request path below a model API's base URL, unchanged, or null when it
 * could leave the base: dot segments (plain or percent-encoded, with or
 * without path parameters), encoded slashes or backslashes, empty
 * segments, or characters a path never holds.
 */
export function modelRequestPath(value: string): string | null {
  const path = value.replace(/^\/+/, "");
  if (!path) return null;
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    // A trailing slash is the provider's business; an empty segment elsewhere is not.
    if (!segment && index < segments.length - 1) return null;
    if (!/^[A-Za-z0-9._~!$&'()*+,;=:@%-]*$/.test(segment)) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      dotPathSegment(segment) ||
      /[/\\]/.test(decoded) ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them
      /[\u0000-\u001f\u007f]/.test(decoded)
    )
      return null;
  }
  return path;
}

/**
 * Whether `model` matches one of the binding's patterns (`claude-*`). A
 * `*` never crosses a `:` or `@`, so `deepseek/*` does not reach an
 * aggregator's variants or presets (`deepseek/v4:online`,
 * `@preset/name`); a pattern names those to allow them (ADR 0256).
 */
export function modelAllowed(
  model: string,
  patterns: readonly string[] | undefined,
): boolean {
  if (!patterns) return true;
  return patterns.some((pattern) =>
    new RegExp(
      `^${pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^:@]*")}$`,
    ).test(model),
  );
}

// --- headers ---

/**
 * Hop-by-hop headers (RFC 9110 7.6.1): they describe one connection.
 * Replica memory (c): a constant.
 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Request headers that stay here: the caller's grant (the stored key
 * replaces it), its host and cookies, and what the transport recomputes
 * (length, and the encodings `fetch` itself negotiates and decodes).
 * Replica memory (c): a constant.
 */
const DENIED_REQUEST_HEADERS = new Set([
  "x-api-key",
  "authorization",
  "host",
  "cookie",
  "content-length",
  "accept-encoding",
  "expect",
  "forwarded",
]);

/**
 * Response headers that stay upstream: cookies, and what no longer holds
 * once `fetch` decoded the body (its encoding and length) or names the
 * provider's own origin (`alt-svc`). Replica memory (c): a constant.
 */
const DENIED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "content-length",
  "content-encoding",
  "alt-svc",
  "forwarded",
  // The gateway's own word that it took no call (ADR 0367): a provider's
  // answer never carries it, or the sandbox would send its call again.
  GATEWAY_STOPPING_HEADER,
]);

/** Headers a `Connection` header names are hop-by-hop too. */
function connectionTokens(value: string | null | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
}

function hopByHop(name: string, named: ReadonlySet<string>): boolean {
  return (
    HOP_BY_HOP.has(name) ||
    named.has(name) ||
    name.startsWith("proxy-") ||
    name.startsWith("x-forwarded-")
  );
}

/** Every request header but the denied ones, then the stored key's. */
export function upstreamRequestHeaders(
  incoming: Readonly<Record<string, string | undefined>>,
  key: Readonly<Record<string, string>>,
): Headers {
  const named = connectionTokens(incoming.connection);
  const headers = new Headers();
  for (const [raw, value] of Object.entries(incoming)) {
    const name = raw.toLowerCase();
    if (value === undefined || DENIED_REQUEST_HEADERS.has(name)) continue;
    if (hopByHop(name, named)) continue;
    headers.set(name, value);
  }
  for (const [name, value] of Object.entries(key)) headers.set(name, value);
  return headers;
}

/** Every response header but the denied ones. */
export function downstreamResponseHeaders(
  upstream: Headers,
): Record<string, string> {
  const named = connectionTokens(upstream.get("connection"));
  const out: Record<string, string> = {};
  upstream.forEach((value, raw) => {
    const name = raw.toLowerCase();
    if (DENIED_RESPONSE_HEADERS.has(name) || hopByHop(name, named)) return;
    out[name] = value;
  });
  return out;
}

// --- usage ---

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

/** Token counts in ADR 0057's shape; `inputTokens` excludes the cached part. */
export interface ModelCallUsage {
  model?: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /**
   * What the provider said this call cost, in US dollars: the answer's
   * `usage.cost` (OpenRouter's). Absent when it said nothing; never an
   * estimate (ADR 0329).
   */
  costUsd?: number;
  /**
   * Whether the answer's final usage was read. False for a Chat Completions
   * stream without `stream_options.include_usage`, a stream that ended
   * before its usage, or an answer too large to scan: its zeros are not a
   * measurement (ADR 0329).
   */
  metered: boolean;
}

/** A provider-reported cost: a finite, non-negative number, or nothing. */
function reportedCost(raw: Record<string, unknown>): number | undefined {
  const cost = raw.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? cost
    : undefined;
}

function emptyUsage(): ModelCallUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    metered: false,
  };
}

/** Anthropic `usage` objects (message, message_start, message_delta). */
function mergeAnthropicUsage(
  usage: ModelCallUsage,
  raw: Record<string, unknown>,
): void {
  if ("input_tokens" in raw) usage.inputTokens = count(raw.input_tokens);
  if ("cache_read_input_tokens" in raw)
    usage.cachedInputTokens = count(raw.cache_read_input_tokens);
  if ("cache_creation_input_tokens" in raw)
    usage.cacheCreationTokens = count(raw.cache_creation_input_tokens);
  // message_delta carries the cumulative output count.
  if ("output_tokens" in raw) usage.outputTokens = count(raw.output_tokens);
  const cost = reportedCost(raw);
  if (cost !== undefined) usage.costUsd = cost;
}

/** OpenAI Responses (`input_tokens`) and Chat Completions (`prompt_tokens`). */
function openAiUsage(raw: Record<string, unknown>): ModelCallUsage {
  const usage = emptyUsage();
  const responses = "input_tokens" in raw || "output_tokens" in raw;
  const input = count(responses ? raw.input_tokens : raw.prompt_tokens);
  const cached = count(
    record(responses ? raw.input_tokens_details : raw.prompt_tokens_details)
      .cached_tokens,
  );
  usage.cachedInputTokens = cached;
  usage.inputTokens = Math.max(0, input - cached);
  usage.outputTokens = count(
    responses ? raw.output_tokens : raw.completion_tokens,
  );
  usage.reasoningTokens = count(
    record(
      responses ? raw.output_tokens_details : raw.completion_tokens_details,
    ).reasoning_tokens,
  );
  const cost = reportedCost(raw);
  if (cost !== undefined) usage.costUsd = cost;
  // Called only with an answer's final usage object.
  usage.metered = Object.keys(raw).length > 0;
  return usage;
}

/** Usage of a complete (non-streamed) JSON answer; zero when it has none. */
export function usageFromJson(api: ModelApi, body: unknown): ModelCallUsage {
  const answer = record(body);
  const model = typeof answer.model === "string" ? answer.model : undefined;
  if (api === "anthropic") {
    const usage = emptyUsage();
    const reported = record(answer.usage);
    mergeAnthropicUsage(usage, reported);
    // A complete message's usage holds its output count.
    usage.metered = "output_tokens" in reported;
    return { ...usage, ...(model ? { model } : {}) };
  }
  return { ...openAiUsage(record(answer.usage)), ...(model ? { model } : {}) };
}

/** Reads an answer's usage from its bytes as they pass, never changing them. */
interface UsageTap {
  push(chunk: Uint8Array): void;
  /** The usage read so far; zero when the answer's format was not recognized. */
  finish(): ModelCallUsage;
}

/**
 * Follows a streamed answer's server-sent events for its usage: Anthropic's
 * `message_start` and `message_delta`, OpenAI Responses' `response.completed`
 * and Chat Completions' final `usage` chunk (sent only when the caller asked
 * for it with `stream_options.include_usage`). Parses only events that can
 * carry usage.
 */
export class SseUsageReader implements UsageTap {
  readonly usage: ModelCallUsage = emptyUsage();
  private pending = "";

  constructor(private readonly api: ModelApi) {}

  push(chunk: Uint8Array): void {
    this.pending += decoder.decode(chunk, { stream: true });
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) this.line(line.replace(/\r$/, ""));
  }

  end(): void {
    if (this.pending) this.line(this.pending);
    this.pending = "";
  }

  finish(): ModelCallUsage {
    this.end();
    return this.usage;
  }

  private line(line: string): void {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    // Most events are deltas: skip them without parsing.
    if (
      this.api === "anthropic"
        ? !data.includes("message_start") && !data.includes("message_delta")
        : !data.includes('"usage"')
    )
      return;
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(data));
    } catch {
      return;
    }
    if (this.api === "anthropic") {
      if (event.type === "message_start") {
        const message = record(event.message);
        if (typeof message.model === "string") this.usage.model = message.model;
        mergeAnthropicUsage(this.usage, record(message.usage));
      } else if (event.type === "message_delta") {
        const reported = record(event.usage);
        mergeAnthropicUsage(this.usage, reported);
        // The final count; message_start's is only the first token.
        if ("output_tokens" in reported) this.usage.metered = true;
      }
      return;
    }
    const response = record(event.response);
    const usage =
      event.type === "response.completed" ||
      event.type === "response.incomplete"
        ? record(response.usage)
        : event.usage
          ? record(event.usage)
          : undefined;
    const model =
      typeof response.model === "string"
        ? response.model
        : typeof event.model === "string"
          ? event.model
          : undefined;
    if (usage && Object.keys(usage).length > 0)
      Object.assign(this.usage, openAiUsage(usage), model ? { model } : {});
  }
}

/** Keeps a JSON answer (up to a bound) to read its usage once it ends. */
class JsonUsageReader implements UsageTap {
  private chunks: Uint8Array[] = [];
  private size = 0;

  constructor(private readonly api: ModelApi) {}

  push(chunk: Uint8Array): void {
    if (this.size > USAGE_SCAN_MAX_BYTES) return;
    this.size += chunk.length;
    if (this.size > USAGE_SCAN_MAX_BYTES) this.chunks = [];
    else this.chunks.push(chunk);
  }

  finish(): ModelCallUsage {
    if (this.size > USAGE_SCAN_MAX_BYTES) return emptyUsage();
    try {
      return usageFromJson(
        this.api,
        JSON.parse(decoder.decode(Buffer.concat(this.chunks))),
      );
    } catch {
      return emptyUsage();
    } finally {
      this.chunks = [];
    }
  }
}

// --- the gateway ---

/** A refusal in the calling API's own error shape. */
export class ModelGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly kind:
      | "authentication_error"
      | "permission_error"
      | "not_found_error"
      | "invalid_request_error"
      | "api_error",
    message: string,
  ) {
    super(message);
    this.name = "ModelGatewayError";
  }
}

/** The model call a usage row belongs to. */
export interface ModelUsageRecord {
  tenantId: string;
  projectId: string;
  sessionId: string | null;
  turnId: string | null;
  allocationId: string;
  connectionId: string;
  alias: string;
  /** The path called below the base URL, e.g. `v1/messages`. */
  endpoint: string;
  model?: string;
}

/**
 * A grant while it, its Allocation, its session (if any) and its
 * connection are live, read in one indexed query per call.
 */
export interface LiveModelGrant {
  id: string;
  tenantId: string;
  allocationId: string;
  agentSessionId: string | null;
  /** The exact turn authorized by this grant, also used for accounting. */
  turnId: string;
  /** The attempt it was issued to: a call admitted on it is progress (ADR 0333). */
  attemptId?: string;
  alias: string;
  /** The grant's session: its owner, whether it is open, and its agent. */
  session?: { ownerId: string; active: boolean; agentId?: string };
  /** The connection behind the alias: a new revision means a new key. */
  connection: {
    id: string;
    revision: number;
    status: string;
    expiresAt: Date | null;
  };
}

/**
 * The longest a model call's answer streams. A usage row still open after
 * this belongs to a call whose replica died mid-stream (ADR 0193).
 */
export const MAX_OPEN_CALL_MINUTES = 30;

/** What the model gateway reads and writes (ADR 0180). */
export interface ModelGatewayStore {
  /** The live grant a bearer names, or undefined. */
  liveGrant(args: { token: string }): Promise<LiveModelGrant | undefined>;
  /** Record that the attempt made progress: a call was admitted (ADR 0333). */
  progress?(args: { attemptId: string }): Promise<void>;
  /**
   * Open a session's call before its answer ends (ADR 0193): its usage
   * row, settled by `recordUsage`, so totals read on any replica wait for
   * it. Returns the row's id.
   */
  openUsage(args: { record: ModelUsageRecord }): Promise<string>;
  /** One call's usage, once its answer ended: settles `openId` if given. */
  recordUsage(args: {
    record: ModelUsageRecord;
    usage: ModelCallUsage;
    openId?: string;
  }): Promise<void>;
  /**
   * How many of a session's (or turn's) calls are still open, leaving out
   * those open longer than {@link MAX_OPEN_CALL_MINUTES}.
   */
  openCalls(args: { sessionId: string; turnId?: string }): Promise<number>;
  /** Token totals of a session's settled calls, or of one of its turns. */
  usage(args: {
    sessionId: string;
    turnId?: string;
  }): Promise<AgentTurnUsage | undefined>;
}

/** The gateway's store in the host's database (`model_usage`). */
export function dbModelGatewayStore(db: Kysely<DB>): ModelGatewayStore {
  return {
    liveGrant: async ({ token }) => {
      // A grant is only as live as its Allocation: a released one ends
      // every grant bound to it, even one issued in a race with the release.
      const row = await db
        .selectFrom("connection_capability_grants as grant")
        .innerJoin(
          "execution_allocations as allocation",
          "allocation.id",
          "grant.allocation_id",
        )
        .innerJoin("connections as connection", (join) =>
          join
            .onRef("connection.id", "=", "grant.connection_id")
            .onRef("connection.tenant_id", "=", "grant.tenant_id"),
        )
        .innerJoin(
          "agent_sessions as session",
          "session.id",
          "grant.agent_session_id",
        )
        .innerJoin("agent_turns as turn", (join) =>
          join
            .onRef("turn.id", "=", "grant.model_turn_id")
            .onRef("turn.session_id", "=", "grant.agent_session_id")
            .onRef("turn.active_attempt_id", "=", "grant.model_attempt_id"),
        )
        .innerJoin("agent_turn_attempts as attempt", (join) =>
          join
            .onRef("attempt.id", "=", "grant.model_attempt_id")
            .onRef("attempt.turn_id", "=", "turn.id")
            .onRef("attempt.session_id", "=", "session.id"),
        )
        .whereRef("session.allocation_id", "=", "allocation.id")
        .where("session.status", "=", "active")
        .where("turn.status", "in", ["preparing", "running", "waiting"])
        .where("turn.cancellation_requested_at", "is", null)
        // Fenced by the attempt, never by who holds the turn (ADR 0367): a
        // hand-back, a stop and a boot change the holder and leave the
        // attempt's runner calling its model. A turn nobody came back to
        // loses it.
        .where(
          "turn.lease_expires_at",
          ">",
          sql<Date>`clock_timestamp() - make_interval(secs => ${UNHELD_SECONDS})`,
        )
        .where("attempt.status", "in", ["preparing", "running"])
        .where((eb) =>
          eb("grant.capabilities", "@>", eb.val([MODEL_CAPABILITY])),
        )
        .where("grant.token_hash", "=", hashBearer(token))
        .where("grant.revoked_at", "is", null)
        .where("grant.expires_at", ">", new Date())
        .where("allocation.status", "=", "active")
        .select([
          "grant.id as id",
          "grant.tenant_id as tenantId",
          "grant.allocation_id as allocationId",
          "grant.agent_session_id as agentSessionId",
          "turn.id as turnId",
          "attempt.id as attemptId",
          "grant.alias as alias",
          "connection.id as connectionId",
          "connection.revision as revision",
          "connection.status as connectionStatus",
          "connection.expires_at as connectionExpiresAt",
          "session.external_user_id as sessionOwnerId",
          "session.status as sessionStatus",
          "session.agent_id as sessionAgentId",
        ])
        .executeTakeFirst();
      if (!row?.alias) return undefined;
      return {
        id: row.id,
        tenantId: row.tenantId,
        allocationId: row.allocationId,
        agentSessionId: row.agentSessionId,
        turnId: row.turnId,
        attemptId: row.attemptId,
        alias: row.alias,
        ...(row.sessionOwnerId
          ? {
              session: {
                ownerId: row.sessionOwnerId,
                active: row.sessionStatus === "active",
                ...(row.sessionAgentId ? { agentId: row.sessionAgentId } : {}),
              },
            }
          : {}),
        connection: {
          id: row.connectionId,
          revision: row.revision,
          status: row.connectionStatus,
          expiresAt: row.connectionExpiresAt,
        },
      };
    },
    progress: ({ attemptId }) => touchProgress({ db, attemptId }),
    openUsage: async ({ record }) =>
      (
        await db
          .insertInto("model_usage")
          .values({
            tenant_id: record.tenantId,
            project_id: record.projectId,
            agent_session_id: record.sessionId,
            turn_id: record.turnId,
            allocation_id: record.allocationId,
            connection_id: record.connectionId,
            alias: record.alias,
            endpoint: record.endpoint,
            model: record.model ?? null,
            settled_at: null,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    recordUsage: async ({ record, usage, openId }) => {
      if (openId) {
        await db
          .updateTable("model_usage")
          .set({
            model: usage.model ?? record.model ?? null,
            metered: usage.metered,
            input_tokens: usage.inputTokens,
            cached_input_tokens: usage.cachedInputTokens,
            cache_creation_tokens: usage.cacheCreationTokens,
            output_tokens: usage.outputTokens,
            reasoning_tokens: usage.reasoningTokens,
            cost_usd: usage.costUsd ?? null,
            settled_at: sql<Date>`now()`,
          })
          .where("id", "=", openId)
          .execute();
        return;
      }
      await db
        .insertInto("model_usage")
        .values({
          tenant_id: record.tenantId,
          project_id: record.projectId,
          agent_session_id: record.sessionId,
          turn_id: record.turnId,
          allocation_id: record.allocationId,
          connection_id: record.connectionId,
          alias: record.alias,
          endpoint: record.endpoint,
          model: usage.model ?? record.model ?? null,
          metered: usage.metered,
          input_tokens: usage.inputTokens,
          cached_input_tokens: usage.cachedInputTokens,
          cache_creation_tokens: usage.cacheCreationTokens,
          output_tokens: usage.outputTokens,
          reasoning_tokens: usage.reasoningTokens,
          cost_usd: usage.costUsd ?? null,
          settled_at: sql<Date>`now()`,
        })
        .execute();
    },
    openCalls: async (args) => {
      const row = await db
        .selectFrom("model_usage")
        .select(sql<string>`count(*)`.as("open"))
        .where("agent_session_id", "=", args.sessionId)
        .$if(args.turnId !== undefined, (query) =>
          query.where("turn_id", "=", args.turnId ?? ""),
        )
        .where("settled_at", "is", null)
        // A call open longer than any call streams was lost with its
        // replica: it never settles, and nothing waits for it.
        .where(
          "created_at",
          ">",
          sql<Date>`now() - (${MAX_OPEN_CALL_MINUTES} * interval '1 minute')`,
        )
        .executeTakeFirst();
      return Number(row?.open ?? 0);
    },
    usage: async (args) => {
      let query = db
        .selectFrom("model_usage")
        .where("agent_session_id", "=", args.sessionId)
        .where("settled_at", "is not", null);
      if (args.turnId) query = query.where("turn_id", "=", args.turnId);
      const row = await query
        .select([
          sql<string>`count(*)`.as("calls"),
          sql<string>`coalesce(sum(input_tokens), 0)`.as("input"),
          sql<string>`coalesce(sum(cached_input_tokens), 0)`.as("cached"),
          sql<string>`coalesce(sum(cache_creation_tokens), 0)`.as("creation"),
          sql<string>`coalesce(sum(output_tokens), 0)`.as("output"),
          sql<string>`coalesce(sum(reasoning_tokens), 0)`.as("reasoning"),
          sql<string | null>`max(model)`.as("model"),
          sql<string>`count(cost_usd)`.as("priced"),
          sql<string | null>`sum(cost_usd)`.as("cost"),
        ])
        .executeTakeFirst();
      if (!row || Number(row.calls) === 0) return undefined;
      return {
        ...(row.model ? { model: row.model } : {}),
        // A cost only when every call reported one: a partial sum would
        // read as the whole (ADR 0329).
        ...(Number(row.priced) === Number(row.calls) && row.cost !== null
          ? { costUsd: Number(row.cost) }
          : {}),
        inputTokens: Number(row.input),
        cachedInputTokens: Number(row.cached),
        cacheCreationTokens: Number(row.creation),
        outputTokens: Number(row.output),
        reasoningTokens: Number(row.reasoning),
      };
    },
  };
}

/** A grant resolved to its alias's upstream for one call; every call reads the grant again. */
interface ModelAccess {
  identity: Identity;
  projectId: string;
  allocationId: string;
  sessionId: string | null;
  turnId: string;
  /** The grant's attempt, whose progress an admitted call is (ADR 0333). */
  attemptId?: string;
  /** The session's agent, when it has one. */
  agentId?: string;
  alias: string;
  connectionId: string;
  api: ModelApi;
  providerKind: string;
  policy: ConnectionModelPolicy | undefined;
  baseUrl: string;
  /** The stored key's headers: they never leave the control plane. */
  headers: Readonly<Record<string, string>>;
  /** Whose key it is: a service connection's or a member's own. */
  principalKind: string;
  /** The paths the connection serves, when it names them (ADR 0256). */
  paths: ConnectionModelEndpoint["paths"];
}

/** What `admit` decided: a refusal to send, or an admission. */
export type ModelGatewayAdmitResult =
  | { refused: ModelGatewayResponse }
  | { admitted: true };

/**
 * Models through the gateway (ADR 0180). A harness in a sandbox sends its
 * provider's HTTP API to `/gateway/model/<alias>/…` with its session grant
 * as the API key. The gateway checks the grant, the binding's model
 * allowlist and the guards, then forwards any method and path below the
 * connection's base URL with the stored key: the body byte for byte, the
 * answer streamed back unchanged, its usage read on the way.
 *
 * Every call resolves current authority and its binding before forwarding;
 * audit and usage writes happen off the response.
 */
export class ModelGatewayService {
  private readonly fetch: typeof fetch;
  /** Calls this process has taken and not finished answering. */
  private open = 0;
  private stopping = false;
  /**
   * Replica memory (a): who waits, while this process stops, for the calls
   * it took to finish. Each is a call this process is serving; another
   * replica neither sees nor needs them, and a crash loses only the wait.
   */
  private readonly idle = new Set<() => void>();

  constructor(
    private readonly deps: {
      store: ModelGatewayStore;
      broker: Pick<
        ConnectionBroker,
        "modelEndpoint" | "reviewModelCall" | "reviews" | "auditModelRefusal"
      >;
      /** The host's rewrites of request bodies, in order (ADR 0256). */
      rewrites?: readonly ModelRequestRewrite[];
      /** How long one rewrite may take before the call is refused. */
      rewriteTimeoutMs?: number;
      fetch?: typeof fetch;
    },
  ) {
    this.fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  }

  /**
   * Check a request's grant before its body is read, so an unauthenticated
   * caller cannot make the host buffer a large body. `handle` always
   * rechecks current authority after the body is read.
   */
  async admit(
    request: Pick<ModelGatewayRequest, "alias" | "path" | "headers">,
  ): Promise<ModelGatewayAdmitResult> {
    if (this.stopping)
      return { refused: stoppingResponse(requestApi(request)) };
    try {
      await this.authorize(request);
      return { admitted: true };
    } catch (error) {
      return { refused: refusalResponse(requestApi(request), error) };
    }
  }

  async handle(request: ModelGatewayRequest): Promise<ModelGatewayResponse> {
    const api = requestApi(request);
    if (this.stopping) return stoppingResponse(api);
    this.open += 1;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.open -= 1;
      if (this.open > 0) return;
      for (const resolve of this.idle) resolve();
      this.idle.clear();
    };
    try {
      const response = await withSpan(
        {
          tracer,
          name: "gateway.model",
          attributes: {
            "catamorphic.connection.alias": request.alias,
            "catamorphic.model.path": request.path,
          },
        },
        (span) => this.handleUninstrumented(request, span),
      );
      if (response.body instanceof Uint8Array) {
        close();
        return response;
      }
      // Open until its answer ends, however it ends.
      return { ...response, body: untilEnd(response.body, close) };
    } catch (error) {
      close();
      return refusalResponse(api, error);
    }
  }

  /**
   * This process is stopping (ADR 0367): it takes no more calls, answering
   * each with {@link GATEWAY_STOPPING_HEADER} so the caller's own endpoint
   * sends it again to the process that serves next, and the calls it has
   * taken finish. Resolves once none is open, or after `timeoutMs`; those
   * still streaming then end with the process.
   */
  async stop(input: { timeoutMs: number }): Promise<void> {
    this.stopping = true;
    await withSpan(
      {
        tracer,
        name: "gateway.model.stop",
        attributes: {
          "catamorphic.gateway.model.open_calls": this.open,
          "catamorphic.gateway.model.stop.timeout_ms": input.timeoutMs,
        },
      },
      async (span) => {
        if (this.open > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let settle: () => void = () => {};
          await new Promise<void>((resolve) => {
            settle = resolve;
            this.idle.add(resolve);
            timer = setTimeout(resolve, input.timeoutMs);
          });
          this.idle.delete(settle);
          clearTimeout(timer);
        }
        // Calls still streaming when its time ran out end with the process.
        span.setAttribute(
          "catamorphic.gateway.model.stop.calls_cut",
          this.open,
        );
      },
    );
  }

  /**
   * Token totals of a session's model calls, or of one of its turns, once
   * every call already answered has settled, through whichever replica it
   * streamed (ADR 0193). A call whose replica died stops being waited for
   * after `waitMs` (default 10 seconds).
   */
  async sessionUsage(args: {
    sessionId: string;
    turnId?: string;
    waitMs?: number;
  }): Promise<AgentTurnUsage | undefined> {
    const { waitMs, ...scope } = args;
    const deadline = Date.now() + (waitMs ?? 10_000);
    while (
      Date.now() < deadline &&
      (await this.deps.store.openCalls(scope)) > 0
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    return this.deps.store.usage(scope);
  }

  private async handleUninstrumented(
    request: ModelGatewayRequest,
    span: Span,
  ): Promise<ModelGatewayResponse> {
    const access = await this.authorize(request);
    // Whose call this is, inherited by the call's own span (ADR 0329).
    setSpanCorrelation({ span, attributes: callCorrelation(access) });
    if (access.agentId)
      span.setAttribute("catamorphic.agent.id", access.agentId);
    const path = modelRequestPath(request.path);
    const url = path ? upstreamUrl(access.baseUrl, path, request.query) : null;
    if (!path || !url)
      throw new ModelGatewayError(
        404,
        "not_found_error",
        `The gateway serves only paths below '${request.alias}''s base URL`,
      );
    const method = request.method.toUpperCase();
    const action = `${method} ${path}`;
    // Refusals before the guards are audited like a guard's denial.
    let reviewed: Awaited<ReturnType<typeof this.policy>>;
    try {
      reviewed = await this.policy({ access, request, method, path });
    } catch (error) {
      const reason =
        error instanceof ModelGatewayError ||
        error instanceof ConnectionActionRefusedError
          ? error.message
          : "refused";
      this.deps.broker
        .auditModelRefusal({
          identity: access.identity,
          projectId: access.projectId,
          allocationId: access.allocationId,
          connectionId: access.connectionId,
          action,
          reason,
          ...(access.sessionId ? { agentSessionId: access.sessionId } : {}),
        })
        .catch(() =>
          console.warn("[catamorphic] Could not audit a model refusal", {
            errorType: "Error",
          }),
        );
      throw error;
    }
    const { body, rewritten, fields } = reviewed;
    if (fields.model) span.setAttribute("gen_ai.request.model", fields.model);
    const post = method === "POST";
    const input: JsonObject = {
      provider: access.providerKind,
      ...(fields.model ? { model: fields.model } : {}),
      ...(fields.stream !== undefined ? { stream: fields.stream } : {}),
    };
    const auditCall = await this.deps.broker.reviewModelCall({
      identity: access.identity,
      projectId: access.projectId,
      allocationId: access.allocationId,
      connectionId: access.connectionId,
      alias: request.alias,
      action,
      input,
      ...(access.sessionId ? { agentSessionId: access.sessionId } : {}),
    });
    const audit = (outcome: "allowed" | "error", metadata: Json) => {
      auditCall(outcome, metadata).catch(() =>
        console.warn("[catamorphic] Could not audit a model call", {
          errorType: "Error",
        }),
      );
    };
    const current = await this.authorize(request);
    if (JSON.stringify(current) !== JSON.stringify(access))
      throw new ModelGatewayError(
        403,
        "permission_error",
        "Connection authorization changed; retry the request",
      );
    // A call past every check is the attempt's progress (ADR 0333), once,
    // never its delay: a harness looping on refused calls is not working.
    if (access.attemptId)
      void this.deps.store
        .progress?.({ attemptId: access.attemptId })
        .catch(() =>
          console.warn("[catamorphic] Could not record a turn's progress"),
        );
    // Authority and usage refer to the grant's attempt, never a newer turn.
    const outgoing = upstreamRequestHeaders(request.headers, access.headers);
    if (rewritten) outgoing.set("content-type", "application/json");
    // The upstream call, until its answer ends: it carries the usage.
    const call = startModelCall({ access, path, fields });
    let upstream: Response;
    try {
      upstream = await this.fetch(url, {
        method,
        headers: outgoing,
        redirect: "manual",
        ...(body ? { body } : {}),
      });
    } catch {
      audit("error", { error: "upstream unreachable" });
      endModelCall({ span: call, failure: "provider.unreachable" });
      throw new ModelGatewayError(
        502,
        "api_error",
        "The model provider could not be reached",
      );
    }
    const headers = downstreamResponseHeaders(upstream.headers);
    const refusal = upstream.ok ? undefined : providerRefusal(upstream.status);
    const answered = {
      status: upstream.status,
      ...(refusal ? { refusal } : {}),
    };
    if (!upstream.body) {
      audit(upstream.ok ? "allowed" : "error", answered);
      endModelCall({ span: call, status: upstream.status });
      return { status: upstream.status, headers, body: new Uint8Array() };
    }
    if (!upstream.ok || !post) {
      // The provider's own errors travel unchanged: clients know them.
      const outcome = upstream.ok ? "allowed" : "error";
      return {
        status: upstream.status,
        headers,
        body: relay({
          source: upstream.body,
          onEnd: (finished) => {
            audit(outcome, {
              ...answered,
              ...(finished ? {} : { interrupted: true }),
            });
            endModelCall({
              span: call,
              status: upstream.status,
              interrupted: !finished,
            });
          },
        }),
      };
    }
    const contentType = upstream.headers.get("content-type") ?? "";
    const tap: UsageTap | undefined = contentType.includes("text/event-stream")
      ? new SseUsageReader(access.api)
      : contentType.includes("json")
        ? new JsonUsageReader(access.api)
        : undefined;
    // A session's call is open in the database before its answer ends, so
    // the turn's totals, read on any replica, wait for it.
    const opened = access.sessionId
      ? this.openUsage({ access, path, fields })
      : undefined;
    return {
      status: upstream.status,
      headers,
      body: relay({
        source: upstream.body,
        ...(tap ? { tap } : {}),
        ...(opened ? { beforeEnd: opened } : {}),
        // After the answer ended, off its critical path.
        onEnd: (finished) =>
          setImmediate(() => {
            const usage = tap?.finish() ?? emptyUsage();
            endModelCall({
              span: call,
              status: upstream.status,
              interrupted: !finished,
              usage,
            });
            this.recordUsage({ access, path, fields, usage, opened });
            audit("allowed", {
              status: upstream.status,
              usage: { ...usage },
              ...(finished ? {} : { interrupted: true }),
            });
          }),
      }),
    };
  }

  /**
   * What goes upstream, and what policy reads from it (ADRs 0180, 0256):
   * the paths the connection serves, the host's rewrites (once, on our own
   * serialization, so no field a second parser reads differently), then the
   * binding's model allowlist.
   */
  private async policy(args: {
    access: ModelAccess;
    request: ModelGatewayRequest;
    method: string;
    path: string;
  }): Promise<{
    body: Uint8Array | undefined;
    rewritten: boolean;
    fields: RequestFields;
  }> {
    const { access, request, method, path } = args;
    if (access.paths && !pathWithin(path, access.paths))
      throw new ModelGatewayError(
        404,
        "not_found_error",
        `'${request.alias}' serves only ${access.paths.join(", ")}`,
      );
    const original =
      request.body && method !== "GET" && method !== "HEAD"
        ? request.body
        : undefined;
    const rewrites = (this.deps.rewrites ?? []).filter(
      (rewrite) =>
        !rewrite.kinds || rewrite.kinds.includes(access.providerKind),
    );
    const rewriting =
      original !== undefined && original.length > 0 && rewrites.length > 0;
    let parsed: JsonObject | undefined;
    if (rewriting) {
      let body = parseJsonObject({ request, body: original });
      for (const rewrite of rewrites)
        body = await this.rewriteWith({
          rewrite,
          access,
          request,
          method,
          path,
          body,
        });
      parsed = body;
    }
    const body = parsed ? encoder.encode(JSON.stringify(parsed)) : original;
    // A POST may generate: it names its model when the binding has an
    // allowlist, and every model it may fall back to must be allowed too.
    const post = method === "POST";
    const allow = access.policy?.allow;
    const fields =
      post && (allow || this.deps.broker.reviews(MODEL_CAPABILITY))
        ? parsed
          ? fieldsOf(parsed)
          : requestFields(body)
        : {};
    if (allow && post) {
      if (!fields.model)
        throw new ModelGatewayError(
          400,
          "invalid_request_error",
          `'${request.alias}' serves only ${allow.join(", ")}; name the model`,
        );
      for (const model of [fields.model, ...(fields.fallbacks ?? [])])
        if (!modelAllowed(model, allow))
          throw new ModelGatewayError(
            403,
            "permission_error",
            `'${request.alias}' serves only ${allow.join(", ")}; '${model}' is not allowed`,
          );
    }
    return { body, rewritten: parsed !== undefined, fields };
  }

  /** One host rewrite, bounded like a guard: a slow or broken one refuses. */
  private async rewriteWith(args: {
    rewrite: ModelRequestRewrite;
    access: ModelAccess;
    request: ModelGatewayRequest;
    method: string;
    path: string;
    body: JsonObject;
  }): Promise<JsonObject> {
    const { rewrite, access, request } = args;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result: unknown = await Promise.race([
        rewrite.rewrite({
          method: args.method,
          path: args.path,
          query: request.query ?? "",
          headers: request.headers,
          body: args.body,
          context: {
            tenantId: access.identity.tenantId,
            projectId: access.projectId,
            alias: access.alias,
            providerKind: access.providerKind,
            connectionId: access.connectionId,
            principalKind: access.principalKind,
            sessionId: access.sessionId,
          },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new RewriteTimeoutError()),
            this.deps.rewriteTimeoutMs ?? DEFAULT_GUARD_TIMEOUT_MS,
          );
        }),
      ]);
      if (!isJsonObject(result)) throw new Error("returned no JSON object");
      return result;
    } catch (error) {
      if (error instanceof ConnectionActionRefusedError) throw error;
      if (!(error instanceof RewriteTimeoutError))
        console.warn(
          `[catamorphic] The model request rewrite ${rewrite.name} failed`,
          { errorType: "Error" },
        );
      throw new ModelGatewayError(
        403,
        "permission_error",
        error instanceof RewriteTimeoutError
          ? `'${request.alias}' could not review this request in time`
          : `'${request.alias}' could not review this request`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** The row a call's usage lands in, opened while it streams. */
  private openUsage(args: {
    access: ModelAccess;
    path: string;
    fields: RequestFields;
  }): Promise<string | undefined> {
    return (async () =>
      this.deps.store.openUsage({
        record: await usageRecord(args),
      }))().catch(() => {
      console.warn("[catamorphic] Could not open model usage", {
        errorType: "Error",
      });
      return undefined;
    });
  }

  /** Write a call's usage without anyone waiting on it. */
  private recordUsage(args: {
    access: ModelAccess;
    path: string;
    fields: RequestFields;
    usage: ModelCallUsage;
    opened?: Promise<string | undefined>;
  }): void {
    void (async () => {
      const openId = await args.opened;
      await this.deps.store.recordUsage({
        record: await usageRecord(args),
        usage: args.usage,
        ...(openId ? { openId } : {}),
      });
    })().catch(() =>
      console.warn("[catamorphic] Could not record model usage", {
        errorType: "Error",
      }),
    );
  }

  /** The live grant and current alias authority for this call. */
  private async authorize(
    request: Pick<ModelGatewayRequest, "alias" | "headers">,
  ): Promise<ModelAccess> {
    const token = grantFrom(request.headers);
    if (!token)
      throw new ModelGatewayError(
        401,
        "authentication_error",
        "Send this session's grant as the API key",
      );
    const grant = await this.deps.store.liveGrant({ token });
    if (!grant || grant.alias !== request.alias)
      throw new ModelGatewayError(
        401,
        "authentication_error",
        "This session's grant has expired or was revoked",
      );
    if (grant.agentSessionId && !grant.session?.active)
      throw new ModelGatewayError(
        401,
        "authentication_error",
        "This session is closed",
      );
    const identity: Identity = {
      tenantId: grant.tenantId,
      externalUserId:
        grant.session?.ownerId ?? `connection-grant:${grant.allocationId}`,
    };
    const resolved = await this.deps.broker.modelEndpoint({
      identity,
      allocationId: grant.allocationId,
      alias: grant.alias,
      ...(grant.agentSessionId ? { agentSessionId: grant.agentSessionId } : {}),
    });
    const access: ModelAccess = {
      identity,
      projectId: resolved.projectId,
      allocationId: grant.allocationId,
      sessionId: grant.agentSessionId,
      turnId: grant.turnId,
      ...(grant.attemptId ? { attemptId: grant.attemptId } : {}),
      ...(grant.session?.agentId ? { agentId: grant.session.agentId } : {}),
      alias: grant.alias,
      connectionId: resolved.binding.connectionId,
      api: resolved.endpoint.api,
      providerKind: resolved.binding.providerKind,
      policy: resolved.binding.model,
      baseUrl: resolved.endpoint.baseUrl,
      headers: resolved.headers,
      principalKind: resolved.binding.principalKind,
      paths: resolved.endpoint.paths,
    };
    return access;
  }
}

/** `base` joined with a checked path; null if the result left the base. */
function upstreamUrl(
  base: string,
  path: string,
  query: string | undefined,
): string | null {
  const root = base.replace(/\/+$/, "");
  const url = `${root}/${path}${query ? `?${query}` : ""}`;
  try {
    const parsed = new URL(url);
    const prefix = new URL(`${root}/`);
    return parsed.origin === prefix.origin &&
      parsed.pathname.startsWith(prefix.pathname)
      ? url
      : null;
  } catch {
    return null;
  }
}

/** What the gateway reads from a request body: never more than this. */
interface RequestFields {
  model?: string;
  /** Models an aggregator may fall back to (OpenRouter's `models`). */
  fallbacks?: string[];
  stream?: boolean;
}

function requestFields(body: Uint8Array | undefined): RequestFields {
  if (!body || body.length === 0) return {};
  let parsed: Record<string, unknown>;
  try {
    parsed = record(JSON.parse(decoder.decode(body)));
  } catch {
    return {};
  }
  return fieldsOf(parsed);
}

function fieldsOf(parsed: Readonly<Record<string, unknown>>): RequestFields {
  const fallbacks = Array.isArray(parsed.models)
    ? parsed.models.filter(
        (model): model is string => typeof model === "string" && model !== "",
      )
    : undefined;
  return {
    ...(fallbacks?.length ? { fallbacks } : {}),
    ...(typeof parsed.model === "string" && parsed.model
      ? { model: parsed.model }
      : {}),
    ...(typeof parsed.stream === "boolean" ? { stream: parsed.stream } : {}),
  };
}

/** Strict decoding: bytes that are not UTF-8 are refused, never replaced. */
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * A body a rewrite governs, as one JSON object; anything else
 * (content-encoded, not UTF-8, not one object) is refused rather than
 * forwarded unrewritten (ADR 0256).
 */
function parseJsonObject(args: {
  request: Pick<ModelGatewayRequest, "alias" | "headers">;
  body: Uint8Array;
}): JsonObject {
  const { request } = args;
  const encoding = request.headers["content-encoding"]?.trim().toLowerCase();
  if (encoding && encoding !== "identity")
    throw new ModelGatewayError(
      400,
      "invalid_request_error",
      `'${request.alias}' reviews its requests; send them without content-encoding`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(strictDecoder.decode(args.body));
  } catch {
    parsed = undefined;
  }
  if (!isJsonObject(parsed))
    throw new ModelGatewayError(
      400,
      "invalid_request_error",
      `'${request.alias}' reviews its requests; send one JSON object`,
    );
  return parsed;
}

/** Whether `path` is one of `prefixes` or below one, by whole segments. */
function pathWithin(path: string, prefixes: readonly string[]): boolean {
  const at = `/${path.replace(/\/+$/, "")}`;
  return prefixes.some((prefix) => {
    const base = prefix.replace(/\/+$/, "");
    return at === base || at.startsWith(`${base}/`);
  });
}

class RewriteTimeoutError extends Error {}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- telemetry (ADR 0329) ---

/** Whose call this is: the correlation every span of the call inherits. */
function callCorrelation(access: ModelAccess): Attributes {
  return {
    "catamorphic.tenant.id": access.identity.tenantId,
    "catamorphic.project.id": access.projectId,
    ...(access.sessionId
      ? {
          "catamorphic.agent.session.id": access.sessionId,
          "gen_ai.conversation.id": access.sessionId,
          "catamorphic.agent.turn.id": access.turnId,
        }
      : {}),
  };
}

/**
 * What a provider's refusal means for whoever pays for the call: its own
 * error still travels unchanged, this only names it on the span and in the
 * audit, so a host can alert on it.
 */
export function providerRefusal(status: number): string | undefined {
  return status === 401
    ? "provider.authentication"
    : status === 402
      ? "provider.billing"
      : status === 403
        ? "provider.permission"
        : status === 429
          ? "provider.rate_limit"
          : undefined;
}

/** The span of one upstream call (GenAI client conventions, no content). */
function startModelCall(args: {
  access: ModelAccess;
  path: string;
  fields: RequestFields;
}): Span {
  const { access, fields } = args;
  return tracer.startSpan(fields.model ? `chat ${fields.model}` : "chat", {
    kind: SpanKind.CLIENT,
    attributes: {
      ...callCorrelation(access),
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": access.providerKind,
      ...(fields.model ? { "gen_ai.request.model": fields.model } : {}),
      ...(access.agentId ? { "catamorphic.agent.id": access.agentId } : {}),
      "catamorphic.connection.alias": access.alias,
      "catamorphic.model.path": args.path,
    },
  });
}

/**
 * End a call's span with what its answer said: its status, a refusal's
 * kind, and its usage. `gen_ai.usage.input_tokens` counts all input, cached
 * included, as the convention says; `model_usage` keeps them apart.
 */
function endModelCall(args: {
  span: Span;
  status?: number;
  usage?: ModelCallUsage;
  interrupted?: boolean;
  failure?: string;
}): void {
  const { span, status, usage } = args;
  try {
    if (status !== undefined)
      span.setAttribute("http.response.status_code", status);
    if (args.interrupted)
      span.setAttribute("catamorphic.model.interrupted", true);
    if (usage) span.setAttribute("catamorphic.model.metered", usage.metered);
    // Zeros that measured nothing stay off the span.
    if (usage?.metered)
      span.setAttributes({
        ...(usage.model ? { "gen_ai.response.model": usage.model } : {}),
        "gen_ai.usage.input_tokens":
          usage.inputTokens +
          usage.cachedInputTokens +
          usage.cacheCreationTokens,
        "gen_ai.usage.output_tokens": usage.outputTokens,
        "gen_ai.usage.cache_read.input_tokens": usage.cachedInputTokens,
        "gen_ai.usage.cache_write.input_tokens": usage.cacheCreationTokens,
        "gen_ai.usage.reasoning.output_tokens": usage.reasoningTokens,
        ...(usage.costUsd !== undefined
          ? { "catamorphic.model.cost_usd": usage.costUsd }
          : {}),
      });
    const failure =
      args.failure ??
      (status !== undefined && status >= 400
        ? (providerRefusal(status) ?? String(status))
        : undefined);
    if (failure) markSpanError({ span, errorType: failure });
  } finally {
    span.end();
  }
}

/** A call's usage row: its session, and the turn running when it began. */
async function usageRecord(args: {
  access: ModelAccess;
  path: string;
  fields: RequestFields;
}): Promise<ModelUsageRecord> {
  const { access } = args;
  return {
    tenantId: access.identity.tenantId,
    projectId: access.projectId,
    sessionId: access.sessionId,
    turnId: access.turnId,
    allocationId: access.allocationId,
    connectionId: access.connectionId,
    alias: access.alias,
    endpoint: args.path,
    ...(args.fields.model ? { model: args.fields.model } : {}),
  };
}

/**
 * Pass an answer through unchanged, feeding `tap`; `onEnd` hears once,
 * when it ended (`finished`) or the caller stopped reading, and is never
 * awaited. The answer does not end before `beforeEnd` settles.
 */
async function* relay(args: {
  source: ReadableStream<Uint8Array>;
  tap?: UsageTap;
  beforeEnd?: Promise<unknown>;
  onEnd: (finished: boolean) => void;
}): AsyncIterable<Uint8Array> {
  const reader = args.source.getReader();
  let finished = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        await args.beforeEnd;
        finished = true;
        break;
      }
      args.tap?.push(next.value);
      yield next.value;
    }
  } finally {
    if (!finished) reader.cancel().catch(() => {});
    reader.releaseLock();
    try {
      args.onEnd(finished);
    } catch {
      console.warn("[catamorphic] Could not settle a model call", {
        errorType: "Error",
      });
    }
  }
}

/**
 * `source`, telling `onEnd` when it ends, fails, or its reader leaves it,
 * even one that leaves before its first read.
 */
function untilEnd(
  source: AsyncIterable<Uint8Array>,
  onEnd: () => void,
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      const inner = source[Symbol.asyncIterator]();
      return {
        async next() {
          try {
            const step = await inner.next();
            if (step.done) onEnd();
            return step;
          } catch (error) {
            onEnd();
            throw error;
          }
        },
        async return() {
          onEnd();
          await inner.return?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function stoppingResponse(api: ModelApi): ModelGatewayResponse {
  const response = refusalResponse(
    api,
    new ModelGatewayError(503, "api_error", "Work is restarting; try again"),
  );
  return {
    ...response,
    headers: {
      ...response.headers,
      [GATEWAY_STOPPING_HEADER]: "1",
      "retry-after": "1",
    },
  };
}

/** The API family a request speaks, for the shape of its refusals. */
function requestApi(
  request: Pick<ModelGatewayRequest, "path" | "headers">,
): ModelApi {
  return request.path.replace(/^\/+/, "").startsWith("v1/") ||
    request.headers["x-api-key"]
    ? "anthropic"
    : "openai";
}

/** The grant a harness sends as its API key. */
function grantFrom(
  headers: Readonly<Record<string, string | undefined>>,
): string | null {
  const key = headers["x-api-key"]?.trim();
  if (key) return key;
  const authorization = headers.authorization ?? "";
  const match = /^bearer\s+(\S+)$/i.exec(authorization.trim());
  return match?.[1] ?? null;
}

function refusalResponse(api: ModelApi, error: unknown): ModelGatewayResponse {
  const refusal =
    error instanceof ModelGatewayError
      ? error
      : error instanceof ConnectionActionDeniedError
        ? new ModelGatewayError(
            403,
            "permission_error",
            `Refused: ${error.reason}`,
          )
        : error instanceof ConnectionActionRefusedError
          ? new ModelGatewayError(403, "permission_error", error.message)
          : error instanceof ConnectionUnavailableError
            ? new ModelGatewayError(
                403,
                "permission_error",
                `The connection behind this alias is unavailable until an administrator reconnects it: ${error.message}`,
              )
            : undefined;
  if (!refusal)
    console.warn("[catamorphic] Model gateway request failed", {
      errorType: "Error",
    });
  // Refusals never carry a retryable status: a harness would only retry
  // into the same answer (ADR 0180). Only an unreachable provider is 502.
  const status = refusal?.status ?? 403;
  const kind = refusal?.kind ?? "permission_error";
  const message =
    refusal?.message ?? "The model gateway could not complete this request";
  const body =
    api === "anthropic"
      ? { type: "error", error: { type: kind, message } }
      : {
          error: {
            message,
            type: kind === "api_error" ? "server_error" : kind,
            code: kind === "authentication_error" ? "invalid_api_key" : kind,
          },
        };
  return {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-cache",
    },
    body: encoder.encode(JSON.stringify(body)),
  };
}
