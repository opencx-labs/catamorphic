// A real ACP agent process for the adapter's tests: the official SDK's
// agent side over stdio, with sessions kept in a JSON file (as Hermes keeps
// them in its own database) so a later process reopens them. It answers
// `Echo: <words>` and follows directives in the person's words:
//
//   [[tool <server> <name> <json>]]  call a tool on an MCP server it was given
//   [[permission]]                   ask permission, say the chosen option
//   [[permission always-only]]       the same, offering no "allow once"
//   [[permission no-reject-once]]    the same, offering no "reject once"
//
//   [[hang]]                         work until cancelled
//   [[hang then ask]]                the same, then ask permission once cancelled
//   [[recall]]                       say how many turns the session has seen
//   [[model]]                        ask its model (a Chat Completions API) and
//                                    say what it answered
//   [[where]]                        say where its model is (WORK_MODEL_BASE_URL)
//
// With TEST_AGENT_NO_LOAD=1 it cannot reopen a session, as ACP allows; with
// TEST_AGENT_RESUME=1 it also offers `session/resume`, which replays
// nothing. TEST_AGENT_EXIT_SAVE_MS=<ms> saves its state that long after its
// input closes, as Hermes saves its session on the way out. With
// TEST_AGENT_LOAD picks how `session/load` fails: `hermes` answers nothing
// for a session it lost (no error, nothing replayed), as Hermes does, and
// `hermes-flaky` for any session, as Hermes does when restoring one fails;
// `plain` throws a plain error ("Invalid session identifier", as Gemini CLI
// does), `auth` asks for a sign-in, `busy` errs with a passing internal
// error, `opencode` answers a session it lacks with an internal error, as
// OpenCode does, `bad-cwd` refuses the folder it is given (invalid params,
// naming the session among them),
// `model` throws a plain "model not found", and `crash` exits mid-load.
// TEST_AGENT_LIST=1 offers `session/list`; `paged` lists, a page at a time
// without end, sessions of others only; `throw` fails to list.
// TEST_AGENT_NEW=fail cannot open a
// new session. With
// TEST_AGENT_STUBBORN=1 it ignores a cancel and SIGTERM alike, and starts a
// process of its own (`sleeper` in its state). It notes a cancel it heard
// as `cancelled` in its state. With TEST_AGENT_PROVIDERS=1 it takes its
// providers from its client (ACP's `providers/set`): `main` (OpenAI API)
// and `cloud` (Bedrock), noted in its state as `providers`. With
// TEST_AGENT_MODELS=1 a session offers a model option, `default-model` or
// `deepseek/v4-flash`, and notes the one chosen as the session's `model`.
// Without a provider set, its model is at WORK_MODEL_BASE_URL with
// WORK_MODEL_API_KEY. TEST_AGENT_PROVIDERS=fail advertises providers and
// then fails to list them. TEST_AGENT_EFFORT=<levels> (comma separated)
// offers, while `deepseek/v4-flash` is chosen, an "Effort" thought level
// option of those levels, as OpenCode offers its model variants, noted as
// the session's `effort`. TEST_AGENT_USAGE=1 reports usage: a
// `usage_update` (context and the session's cost so far, a cent a turn,
// also on load) and the turn's tokens in its prompt answer.
//
//   [[model retry]]                  the same as [[model]], asking again
//                                    once after a refused answer
//   [[model retry quiet]]            the same, answering with a tool call only
import { spawn } from "node:child_process";
import fs from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Where sessions are kept: `TEST_AGENT_STATE`, else the first argument.
const stateFile = process.env.TEST_AGENT_STATE ?? process.argv[2];
const read = () =>
  fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, "utf8"))
    : { sessions: {} };
const write = (state) =>
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

let cancel = () => {};

/** The options a session offers with TEST_AGENT_MODELS=1. */
const modelOptions = (currentValue, effort = "default") => [
  ...(process.env.TEST_AGENT_EFFORT && currentValue === "deepseek/v4-flash"
    ? [
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: effort,
          options: [...process.env.TEST_AGENT_EFFORT.split(","), "default"].map(
            (value) => ({
              value,
              name: value[0].toUpperCase() + value.slice(1),
            }),
          ),
        },
      ]
    : []),
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue,
    options: [
      { value: "default-model", name: "Default" },
      { value: "deepseek/v4-flash", name: "DeepSeek V4 Flash" },
    ],
  },
];
if (process.env.TEST_AGENT_STUBBORN === "1") process.on("SIGTERM", () => {});

const exitSave = Number(process.env.TEST_AGENT_EXIT_SAVE_MS ?? 0);
if (exitSave > 0)
  process.stdin.once("end", () =>
    setTimeout(() => {
      write({ ...read(), savedOnExit: true });
      process.exit(0);
    }, exitSave),
  );

let connection;
/** With TEST_AGENT_USAGE=1: context and the session's cost after `turns`. */
const usage = (sessionId, turns) =>
  process.env.TEST_AGENT_USAGE === "1"
    ? connection.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 1_000 * turns,
          size: 200_000,
          cost: { amount: 0.01 * turns, currency: "USD" },
        },
      })
    : Promise.resolve();
/** With TEST_AGENT_USAGE=1: the turn's tokens, for its prompt answer. */
const turnTokens = () =>
  process.env.TEST_AGENT_USAGE === "1"
    ? {
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          totalTokens: 1_150,
          thoughtTokens: 10,
          cachedReadTokens: 900,
          cachedWriteTokens: 100,
        },
      }
    : {};
const handlers = (() => {
  const say = (sessionId, sessionUpdate, text) =>
    connection.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate, content: { type: "text", text } },
    });
  return {
    initialize: async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: "test-agent", version: "1" },
      agentCapabilities: {
        loadSession: process.env.TEST_AGENT_NO_LOAD !== "1",
        promptCapabilities: { image: true },
        sessionCapabilities: {
          ...(process.env.TEST_AGENT_RESUME === "1" ? { resume: {} } : {}),
          ...(process.env.TEST_AGENT_LIST ? { list: {} } : {}),
        },
        ...(process.env.TEST_AGENT_PROVIDERS ? { providers: {} } : {}),
      },
    }),
    unstable_listProviders: async () => {
      if (process.env.TEST_AGENT_PROVIDERS === "fail")
        throw acp.RequestError.methodNotFound("providers/list");
      return {
        providers: [
          { providerId: "main", supported: ["openai"], required: true },
          { providerId: "cloud", supported: ["bedrock"], required: false },
        ],
      };
    },
    unstable_disableProvider: async ({ providerId }) => {
      const state = read();
      state.disabled = [...(state.disabled ?? []), providerId];
      write(state);
      return {};
    },
    unstable_setProvider: async (provider) => {
      const state = read();
      state.providers = {
        ...state.providers,
        [provider.providerId]: provider,
      };
      write(state);
      return {};
    },
    setSessionConfigOption: async ({ sessionId, configId, value }) => {
      const state = read();
      const session = state.sessions[sessionId];
      if (configId === "effort") {
        if (value === "max")
          throw acp.RequestError.invalidParams(undefined, "max is not offered");
        session.effort = value;
      } else session.model = value;
      write(state);
      return {
        configOptions: modelOptions(
          session.model ?? "default-model",
          session.effort,
        ),
      };
    },
    authenticate: async () => {},
    newSession: async ({ cwd, mcpServers }) => {
      if (process.env.TEST_AGENT_NEW === "fail")
        throw acp.RequestError.internalError(undefined, "no room for another");
      const state = read();
      const sessionId = `session-${Object.keys(state.sessions).length + 1}`;
      state.sessions[sessionId] = { cwd, mcpServers, prompts: [] };
      write(state);
      return {
        sessionId,
        ...(process.env.TEST_AGENT_MODELS === "1"
          ? { configOptions: modelOptions("default-model") }
          : {}),
      };
    },
    resumeSession: async ({ sessionId, cwd, mcpServers }) => {
      const state = read();
      const session = state.sessions[sessionId];
      if (!session) throw acp.RequestError.resourceNotFound(sessionId);
      Object.assign(session, { cwd, mcpServers, reopenedWith: "resume" });
      write(state);
      return {};
    },
    loadSession: async ({ sessionId, cwd, mcpServers }) => {
      const failing = process.env.TEST_AGENT_LOAD;
      if (failing === "crash") process.exit(3);
      if (failing === "auth") throw acp.RequestError.authRequired();
      if (failing === "busy")
        throw acp.RequestError.internalError(undefined, "database is locked");
      if (failing === "plain")
        throw new Error(`Invalid session identifier: ${sessionId}`);
      if (failing === "hermes-flaky") return null;
      if (failing === "bad-cwd")
        throw acp.RequestError.invalidParams(
          { sessionId, cwd },
          "cwd must be an absolute path",
        );
      if (failing === "model") throw new Error("model not found: deepseek/v9");
      const state = read();
      const session = state.sessions[sessionId];
      if (!session && failing === "opencode")
        throw acp.RequestError.internalError(
          { service: "session" },
          "OpenCode service failure",
        );
      if (!session && failing === "hermes") return null;
      if (!session) throw acp.RequestError.resourceNotFound(sessionId);
      Object.assign(session, { cwd, mcpServers, reopenedWith: "load" });
      write(state);
      // ACP replays the history before answering.
      for (const prompt of session.prompts) {
        await say(sessionId, "user_message_chunk", prompt.at(-1)?.text ?? "");
        await say(sessionId, "agent_message_chunk", "(replayed)");
      }
      await usage(sessionId, session.prompts.length);
      return {};
    },
    listSessions: async ({ cursor }) => {
      // Noted, so a test can tell the adapter asked.
      const state = read();
      write({ ...state, listed: (state.listed ?? 0) + 1 });
      if (process.env.TEST_AGENT_LIST === "throw")
        throw acp.RequestError.internalError(undefined, "list unavailable");
      if (process.env.TEST_AGENT_LIST === "paged") {
        const page = Number(cursor ?? 0);
        return {
          sessions: [{ sessionId: `other-${page}`, cwd: "/elsewhere" }],
          nextCursor: String(page + 1),
        };
      }
      return {
        sessions: Object.entries(state.sessions).map(
          ([sessionId, session]) => ({
            sessionId,
            cwd: session.cwd,
          }),
        ),
      };
    },
    cancel: async () => {
      write({ ...read(), cancelled: true });
      if (process.env.TEST_AGENT_STUBBORN !== "1") cancel();
    },
    prompt: async ({ sessionId, prompt }) => {
      const state = read();
      const session = state.sessions[sessionId];
      session.prompts.push(prompt);
      write(state);
      const words = prompt.at(-1)?.text ?? "";
      await say(sessionId, "agent_thought_chunk", "Thinking it over.");
      const tool = words.match(/\[\[tool (\S+) (\S+) (.*)\]\]/);
      if (tool) {
        const [, server, name, json] = tool;
        const spec = session.mcpServers.find((entry) => entry.name === server);
        await connection.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-1",
            title: `Calling ${name}`,
            kind: "other",
            status: "in_progress",
            rawInput: JSON.parse(json),
          },
        });
        const client = new Client({ name: "test-agent", version: "1" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(spec.url), {
            requestInit: {
              headers: Object.fromEntries(
                spec.headers.map((header) => [header.name, header.value]),
              ),
            },
          }),
        );
        const result = await client.callTool({
          name,
          arguments: JSON.parse(json),
        });
        await client.close();
        const text = result.content.map((part) => part.text).join("");
        await connection.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-1",
            status: result.isError ? "failed" : "completed",
            content: [{ type: "content", content: { type: "text", text } }],
          },
        });
        // Agents may still say something about a call they finished,
        // even in the middle of a reply.
        await say(sessionId, "agent_message_chunk", "Tool said: ");
        await connection.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-1",
            title: "Called it",
          },
        });
        await say(sessionId, "agent_message_chunk", text);
        return { stopReason: "end_turn" };
      }
      if (words.includes("[[permission")) {
        const alwaysOnly = words.includes("[[permission always-only]]");
        const noRejectOnce = words.includes("[[permission no-reject-once]]");
        const { outcome } = await connection.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId,
            toolCall: {
              toolCallId: "call-2",
              title: "rm -rf build",
              kind: "execute",
              rawInput: { command: "rm -rf build" },
            },
            options: [
              ...(alwaysOnly
                ? []
                : [
                    {
                      optionId: "allow_once",
                      kind: "allow_once",
                      name: "Allow once",
                    },
                  ]),
              {
                optionId: "allow_session",
                kind: "allow_always",
                name: "Allow for session",
              },
              noRejectOnce
                ? {
                    optionId: "deny_always",
                    kind: "reject_always",
                    name: "Always deny",
                  }
                : { optionId: "deny", kind: "reject_once", name: "Deny" },
            ],
          },
        );
        await say(
          sessionId,
          "agent_message_chunk",
          `Permission: ${outcome.outcome === "selected" ? outcome.optionId : "cancelled"}`,
        );
        return { stopReason: "end_turn" };
      }
      if (words.includes("[[hang")) {
        if (process.env.TEST_AGENT_STUBBORN === "1") {
          const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
          write({ ...read(), sleeper: sleeper.pid });
        }
        await say(sessionId, "agent_message_chunk", "Working");
        await new Promise((resolve) => {
          cancel = resolve;
        });
        if (words.includes("[[hang then ask]]")) {
          // Asked after the cancel, as an agent mid-step might.
          const { outcome } = await connection.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId,
              toolCall: { toolCallId: "call-3", title: "one more thing" },
              options: [
                { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              ],
            },
          );
          write({ ...read(), askedAfterCancel: outcome.outcome });
        }
        return { stopReason: "cancelled" };
      }
      if (words.includes("[[model")) {
        const provider = read().providers?.main;
        const base = provider?.baseUrl ?? process.env.WORK_MODEL_BASE_URL;
        const headers = provider?.headers ?? {
          authorization: `Bearer ${process.env.WORK_MODEL_API_KEY}`,
        };
        const ask = () =>
          fetch(`${base}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({
              model: session.model ?? process.env.WORK_MODEL ?? "unset",
              messages: [{ role: "user", content: words }],
            }),
          });
        let answer = await ask();
        if (words.includes("[[model retry]]") && answer.status === 429) {
          await answer.text();
          answer = await ask();
        }
        const json = await answer.json();
        if (words.includes("quiet")) {
          // Answered again, and its output is a tool call, not words.
          await connection.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call-quiet",
              title: "Read a file",
              kind: "read",
              status: "completed",
            },
          });
          return { stopReason: "end_turn" };
        }
        await say(
          sessionId,
          "agent_message_chunk",
          `Model said (${answer.status}): ${json.choices?.[0]?.message?.content ?? JSON.stringify(json)}`,
        );
        return { stopReason: "end_turn" };
      }
      if (words.includes("[[where]]")) {
        await say(
          sessionId,
          "agent_message_chunk",
          process.env.WORK_MODEL_BASE_URL ?? "nowhere",
        );
        return { stopReason: "end_turn" };
      }
      if (words.includes("[[shell]]")) {
        await say(
          sessionId,
          "agent_message_chunk",
          `SHELL=${process.env.SHELL ?? "unset"} PATH=${(process.env.PATH ?? "").split(":")[0]} MARK=${process.env.TEST_AGENT_MARK ?? "unset"}`,
        );
        return { stopReason: "end_turn" };
      }
      if (words.includes("[[harness]]")) {
        await say(
          sessionId,
          "agent_message_chunk",
          `SHELL=${process.env.SHELL ?? "unset"} PATH=${(process.env.PATH ?? "").split(":")[0]} HOME=${process.env.HOME ?? "unset"} CONFIG=${process.env.XDG_CONFIG_HOME ?? "unset"} UID=${process.getuid?.()} STARTED=${process.cwd()} SESSION=${session.cwd}`,
        );
        return { stopReason: "end_turn" };
      }
      if (words.includes("[[recall]]")) {
        await say(
          sessionId,
          "agent_message_chunk",
          `Turn ${session.prompts.length}`,
        );
        return { stopReason: "end_turn" };
      }
      await say(sessionId, "agent_message_chunk", "Echo: ");
      await say(sessionId, "agent_message_chunk", words);
      await usage(sessionId, session.prompts.length);
      return { stopReason: "end_turn", ...turnTokens() };
    },
  };
})();
const app = acp.agent();
for (const [name, method] of Object.entries({
  initialize: acp.methods.agent.initialize,
  authenticate: acp.methods.agent.authenticate,
  unstable_listProviders: acp.methods.agent.providers.list,
  unstable_setProvider: acp.methods.agent.providers.set,
  unstable_disableProvider: acp.methods.agent.providers.disable,
  setSessionConfigOption: acp.methods.agent.session.setConfigOption,
  newSession: acp.methods.agent.session.new,
  resumeSession: acp.methods.agent.session.resume,
  loadSession: acp.methods.agent.session.load,
  listSessions: acp.methods.agent.session.list,
  prompt: acp.methods.agent.session.prompt,
}))
  app.onRequest(method, ({ params }) => handlers[name](params));
app.onNotification(acp.methods.agent.session.cancel, ({ params }) =>
  handlers.cancel(params),
);
connection = app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin),
  ),
).client;
