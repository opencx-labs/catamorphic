import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { readConnectionGrant } from "./connection-grants.js";

/** A model connection reached through the gateway with a grant file (ADR 0180). */
export interface GatewayModelAccess {
  /** As a runner attempt's `modelAccess` names it. */
  kind?: "gateway";
  api: "anthropic" | "openai";
  baseUrl: string;
  grantDirectory: string;
}

/** Largest request body the endpoint takes, as the gateway does. */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

/**
 * Request headers that stay here: the agent's key (the grant replaces it),
 * its host, and what the transport recomputes. Hop-by-hop headers (RFC
 * 9110 7.6.1) describe this connection only.
 */
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "host",
  "content-length",
  "accept-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

/** Response headers `fetch` already undid (encoding, length) or that describe this hop. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-length",
  "content-encoding",
  "connection",
  "keep-alive",
  "transfer-encoding",
]);

/**
 * A model answer that refused the call for a reason that passes (rate
 * limited, overloaded, unavailable), or a gateway that could not be
 * reached: the agent's provider is not answering (ADR 0328).
 */
export interface ModelRefusal {
  status: number;
  /** The provider's own words, from its error body when it sent one. */
  message: string;
  /** When the provider said to try again (`Retry-After`), if it did. */
  retryAt: string | null;
}

/**
 * Answers that refuse a call for now, not for good (ADR 0328): a timeout,
 * too early, rate limited, an internal error, a bad or unavailable gateway
 * or upstream timeout, overloaded. Not 501 or 505, which do not pass.
 */
const PASSING_STATUSES: ReadonlySet<number> = new Set([
  408, 425, 429, 500, 502, 503, 504, 529,
]);

export function passingRefusal(status: number): boolean {
  return PASSING_STATUSES.has(status);
}

/**
 * On an answer the gateway gives while its process stops (ADR 0367): the
 * call was not taken, and the same call sent again reaches the process that
 * serves next. No provider's answer carries it.
 */
export const GATEWAY_STOPPING_HEADER = "x-work-gateway-stopping";

/**
 * How long a call the gateway did not take is sent again (ADR 0367): the
 * 25 seconds a Work server has to stop, its boot, and no more. A gateway
 * away longer than this is one the agent hears about.
 */
const GATEWAY_RETRY_MS = 60_000;
/** The waits between tries; the last one repeats. */
const GATEWAY_RETRY_PAUSES_MS = [250, 500, 1_000, 2_000];

/** Largest part of a refusal's body read for its message. */
const MAX_REFUSAL_BYTES = 64 * 1024;

/** The gateway's model API, served to an ACP agent on this sandbox's loopback. */
export interface LoopbackModel {
  /** The API family behind it. */
  api: "anthropic" | "openai";
  /** Where the agent sends the API's paths, e.g. `http://127.0.0.1:41234`. */
  baseUrl: string;
  /** The key the agent sends; it opens only this endpoint, for this attempt. */
  apiKey: string;
  close(): void;
}

/**
 * The gateway's model API for one attempt on this sandbox's loopback (ADR
 * 0255). An ACP agent holds its key for its lifetime, while the session's
 * grant is renewed every 20 minutes: so the agent gets a key of its own for
 * this endpoint, and every request goes on to the gateway with the grant
 * read from its file just before, once more after a refusal in case it was
 * renewed in between. Paths and answers pass unchanged, answers streamed;
 * a request body is read whole first, so the retry can send it again. An
 * agent that stops waiting stops the call, and closing the endpoint ends
 * every call still running. Each passing refusal is told to `onRefused`
 * as it passes back to the agent, which may retry it.
 *
 * A call that got no answer is sent again here, for up to a minute (ADR
 * 0367): no response header arrived (the gateway could not be reached, or
 * the connection was reset), or the gateway said its process is stopping.
 * A Work server that restarts is then a pause in the agent's call, never
 * an error. Only before a response header: an answer that began and was
 * cut still fails its call, and a provider's own refusal is the agent's to
 * retry, never this endpoint's. A connection reset after the gateway had
 * sent the call on is resent too, so a call can reach the provider twice:
 * its cost twice, its answer to the agent once. A call given up leaves a
 * line in this process's log.
 */
export async function serveLoopbackModel(input: {
  access: GatewayModelAccess;
  fetch?: typeof fetch;
  onRefused?: (refusal: ModelRefusal) => void;
  /** A call the model answered (below 400): its provider answers again. */
  onAnswered?: () => void;
  /** How a call the gateway did not take is sent again; tests hold these. */
  retry?: {
    /** How long, from the call's first try. */
    forMs?: number;
    now?: () => number;
    /** Wait `ms`, ending early (by throwing or not) once `signal` aborts. */
    pause?: (ms: number, signal: AbortSignal) => Promise<void>;
  };
  /** Where a call given up is logged (this process's log by default). */
  log?: (line: string) => void;
}): Promise<LoopbackModel> {
  const { access } = input;
  const send = input.fetch ?? ((url, init) => fetch(url, init));
  const retryForMs = input.retry?.forMs ?? GATEWAY_RETRY_MS;
  // A clock that only moves forward: the minute is not a wall clock's.
  const now = input.retry?.now ?? (() => performance.now());
  const pause = input.retry?.pause ?? abortablePause;
  const log = input.log ?? ((line) => console.warn(line));
  const apiKey = `work-${randomBytes(24).toString("hex")}`;
  const upstream = access.baseUrl.replace(/\/+$/, "");
  /** Calls still running, so closing the endpoint ends them. */
  const running = new Set<AbortController>();
  const grant = async () => {
    try {
      return await readConnectionGrant({ directory: access.grantDirectory });
    } catch (error) {
      throw new UnreadableGrantError(error);
    }
  };

  const forward = async (
    request: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal,
  ) => {
    if (!authorized(request, apiKey)) {
      refuse({
        response,
        api: access.api,
        status: 401,
        message: "This endpoint takes the key Work gave this agent",
      });
      return;
    }
    const body = await readBody(request);
    if (body === "too large") {
      refuse({
        response,
        api: access.api,
        status: 413,
        message: "The request is larger than the gateway takes",
      });
      return;
    }
    const url = `${upstream}${request.url ?? "/"}`;
    const call = async (key: string) =>
      send(url, {
        method: request.method ?? "GET",
        headers: upstreamHeaders({ request, api: access.api, key }),
        redirect: "manual",
        signal,
        ...(body.length > 0 ? { body } : {}),
      });
    let key = await grant();
    /** The gateway's answer to this call, once it takes it (see above). */
    const taken = async (): Promise<Response> => {
      const startedAt = now();
      for (let tries = 0; ; tries += 1) {
        let reason: string;
        try {
          const answer = await call(key);
          if (!answer.headers.has(GATEWAY_STOPPING_HEADER)) return answer;
          await answer.body?.cancel();
          reason = "Work is restarting";
        } catch (error) {
          if (signal.aborted) throw error;
          reason = error instanceof Error ? error.message : String(error);
        }
        const wait =
          GATEWAY_RETRY_PAUSES_MS[
            Math.min(tries, GATEWAY_RETRY_PAUSES_MS.length - 1)
          ] ?? 0;
        if (now() + wait - startedAt > retryForMs) {
          log(
            `[work] The gateway took no model call for ${Math.round((now() - startedAt) / 1000)} s; giving this one up: ${reason}`,
          );
          throw new Error(reason);
        }
        await pause(wait, signal);
        if (signal.aborted) throw new Error("The agent stopped waiting");
        // A grant renewed while this waited is the one the next try sends.
        key = await grant();
      }
    };
    let answer = await taken();
    // A grant renewed between reading it and the gateway checking it.
    if (answer.status === 401) {
      const renewed = await grant();
      if (renewed !== key) {
        await answer.body?.cancel();
        key = renewed;
        answer = await taken();
      }
    }
    if (response.destroyed) {
      await answer.body?.cancel();
      return;
    }
    const headers: Record<string, string> = {};
    answer.headers.forEach((value, name) => {
      if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase()))
        headers[name] = value;
    });
    if (passingRefusal(answer.status)) {
      // The provider's words from its first bytes; the body goes on whole.
      const reader = answer.body?.getReader();
      const head: Uint8Array[] = [];
      let size = 0;
      let ended = !reader;
      while (reader && size < MAX_REFUSAL_BYTES) {
        const chunk = await reader.read();
        if (chunk.done) {
          ended = true;
          break;
        }
        head.push(chunk.value);
        size += chunk.value.length;
      }
      const read = Buffer.concat(head);
      input.onRefused?.({
        status: answer.status,
        message: refusalMessage({
          status: answer.status,
          text: read.subarray(0, MAX_REFUSAL_BYTES).toString("utf8"),
        }),
        retryAt: retryAt(answer.headers.get("retry-after")),
      });
      if (response.destroyed) {
        await reader?.cancel();
        return;
      }
      response.writeHead(answer.status, headers);
      response.write(read);
      while (reader && !ended) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (response.destroyed) {
          await reader.cancel();
          return;
        }
        response.write(chunk.value);
      }
      response.end();
      return;
    }
    if (answer.status < 400) input.onAnswered?.();
    response.writeHead(answer.status, headers);
    if (!answer.body) {
      response.end();
      return;
    }
    const stream = Readable.fromWeb(answer.body);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  };

  const server: Server = createServer((request, response) => {
    const call = new AbortController();
    running.add(call);
    // Registered before the call starts: an agent that stops waiting, even
    // before the answer's headers, stops the call upstream.
    response.once("close", () => {
      call.abort();
      running.delete(call);
    });
    forward(request, response, call.signal).catch((error: unknown) => {
      if (response.headersSent || response.destroyed) response.destroy();
      else {
        if (!(error instanceof UnreadableGrantError) && !call.signal.aborted)
          input.onRefused?.({
            status: 502,
            message: `The gateway could not be reached: ${error instanceof Error ? error.message : String(error)}`,
            retryAt: null,
          });
        refuse({
          response,
          api: access.api,
          status: error instanceof UnreadableGrantError ? 500 : 502,
          message:
            error instanceof UnreadableGrantError
              ? error.message
              : `The gateway could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    api: access.api,
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey,
    close: () => {
      for (const call of running) call.abort();
      running.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function abortablePause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** The session's grant file could not be read. */
class UnreadableGrantError extends Error {
  constructor(cause: unknown) {
    super(
      `The session's model grant could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "UnreadableGrantError";
  }
}

/**
 * The environment an agent finds its model in: Work's own names, which an
 * agent's configuration can point at (`{env:WORK_MODEL_BASE_URL}`), and
 * the API family's conventional ones, which most agents read unasked.
 */
export function loopbackModelEnv(input: {
  model: LoopbackModel;
  modelId?: string;
}): Record<string, string> {
  const { model } = input;
  return {
    WORK_MODEL_API: model.api,
    WORK_MODEL_BASE_URL: model.baseUrl,
    WORK_MODEL_API_KEY: model.apiKey,
    ...(input.modelId ? { WORK_MODEL: input.modelId } : {}),
    ...(model.api === "anthropic"
      ? { ANTHROPIC_BASE_URL: model.baseUrl, ANTHROPIC_API_KEY: model.apiKey }
      : { OPENAI_BASE_URL: model.baseUrl, OPENAI_API_KEY: model.apiKey }),
  };
}

/** The headers an agent sends its key in: either API family's. */
export function loopbackModelHeaders(
  model: LoopbackModel,
): Record<string, string> {
  return model.api === "anthropic"
    ? { "x-api-key": model.apiKey }
    : { authorization: `Bearer ${model.apiKey}` };
}

/** The provider's words in a refusal, in either API's error shape. */
function refusalMessage(input: { status: number; text: string }): string {
  try {
    const body: unknown = JSON.parse(input.text);
    const error =
      body && typeof body === "object" && "error" in body
        ? body.error
        : undefined;
    const message =
      error && typeof error === "object" && "message" in error
        ? error.message
        : typeof error === "string"
          ? error
          : undefined;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    // Not JSON: the text itself, when there is some.
  }
  const text = input.text.trim().slice(0, 500);
  return text || `The model answered ${input.status}.`;
}

/** `Retry-After` (seconds or a date) as the time it names, from now. */
function retryAt(header: string | null): string | null {
  if (!header) return null;
  const seconds = Number(header);
  const at = Number.isFinite(seconds)
    ? Date.now() + Math.max(0, seconds) * 1000
    : Date.parse(header);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function authorized(request: IncomingMessage, apiKey: string): boolean {
  const key = request.headers["x-api-key"];
  if (typeof key === "string" && key.trim() === apiKey) return true;
  const match = /^bearer\s+(\S+)$/i.exec(
    (request.headers.authorization ?? "").trim(),
  );
  return match?.[1] === apiKey;
}

function upstreamHeaders(input: {
  request: IncomingMessage;
  api: "anthropic" | "openai";
  key: string;
}): Headers {
  const named = new Set(
    String(input.request.headers.connection ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
  const headers = new Headers();
  for (const [raw, value] of Object.entries(input.request.headers)) {
    const name = raw.toLowerCase();
    if (value === undefined || DROPPED_REQUEST_HEADERS.has(name)) continue;
    if (named.has(name) || name.startsWith("proxy-")) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  if (input.api === "anthropic") headers.set("x-api-key", input.key);
  else headers.set("authorization", `Bearer ${input.key}`);
  return headers;
}

async function readBody(
  request: IncomingMessage,
): Promise<Uint8Array | "too large"> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) return "too large";
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** A refusal in the calling API's own error shape, as the gateway's are. */
function refuse(input: {
  response: ServerResponse;
  api: "anthropic" | "openai";
  status: number;
  message: string;
}): void {
  const type = input.status === 401 ? "authentication_error" : "api_error";
  input.response.writeHead(input.status, {
    "content-type": "application/json",
  });
  input.response.end(
    JSON.stringify(
      input.api === "anthropic"
        ? { type: "error", error: { type, message: input.message } }
        : { error: { message: input.message, type } },
    ),
  );
}
