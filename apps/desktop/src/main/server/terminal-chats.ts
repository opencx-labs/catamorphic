import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import {
  type ExtraTool,
  type ExtraToolContext,
  extraToolResult,
} from "@catamorphic/sandbox";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ClaudeCodePermissionMode } from "../../shared/agent-permissions.js";
import { TERMINAL_CHAT_TMUX_SOCKET } from "../../shared/chat.js";
import { readConfigObject, writeConfigFile } from "../config-file.js";

/**
 * Terminal chats (ADR 0391): Work chats whose turns run in Claude Code's own
 * interface, in a terminal in the chat's place. The engine keeps which chats
 * a terminal holds, says how to launch each one, and serves what the CLI
 * reaches Work through: the chat's workspace tools as an MCP server, and its
 * hooks. Both sit on a loopback port kept across launches, because the CLI
 * outlives Work in tmux.
 */

/**
 * The MCP server's name in the CLI: tools read `mcp__work__<name>`. Not
 * `workspace`, the name in Work's own chats: Claude Code reserves it and
 * skips a configured server of that name.
 */
export const TERMINAL_CHAT_MCP_SERVER = "work";

/** One chat a terminal holds. */
export interface TerminalChatRecord {
  projectId: string;
  /** The Claude Code agent whose sign-in and install the CLI runs on. */
  agentId: string;
  /** Claude Code's own id for the session: `--session-id`, its file's name. */
  nativeSessionId: string;
}

/** A held chat as the importer reads it: where its transcript is kept. */
export interface HeldTerminalChat extends TerminalChatRecord {
  sessionId: string;
  /** `<config dir>/projects`: the CLI keeps its transcripts under it. */
  root: string;
}

/** How the agent's Claude Code runs. */
export interface TerminalChatAgent {
  executablePath: string;
  /** Sign-in and PATH the CLI needs over the terminal's own. */
  environment: Record<string, string>;
  /** Where this sign-in keeps its settings and transcripts. */
  configDir: string;
  model?: string;
  /** The agent's Claude Code permission mode, as Work's own turns use it. */
  permissionMode?: ClaudeCodePermissionMode;
  /**
   * What Work appends to the CLI's system prompt in its own chats: the
   * agent's instructions and Work's playbook.
   */
  instructions?: string;
}

/** What the main process spawns in the chat's terminal. */
export interface TerminalChatLaunch {
  file: string;
  args: string[];
  cwd: string;
  /** Set over the terminal's environment. */
  env: Record<string, string>;
  /**
   * The tmux session that keeps the CLI, when tmux does: closing the
   * terminal detaches from it instead of ending the CLI.
   */
  tmuxSession?: string;
  /**
   * Under tmux, a script that sets the sign-in and runs the CLI: tmux
   * starts it, so a key never shows in a process list. Written 0700.
   */
  script?: { file: string; content: string };
}

/** A tool the chat's MCP server lists and calls. */
export interface TerminalChatTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Listed up front instead of behind the CLI's tool search. */
  alwaysLoad: boolean;
  call(
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CallToolResult>;
}

/**
 * Workspace tools a terminal chat goes without: what only a Work turn can
 * answer (subsessions, background commands that wake a turn, voice), and
 * todos, which Claude Code keeps itself.
 */
export const TERMINAL_CHAT_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "spawn_subsession",
  "wait_for_subsessions",
  "interrupt_subsession",
  "run_background_command",
  "read_background_output",
  "stop_background_command",
  "watch_command",
  "read_todo_list",
  "update_todo_list",
  "stop_listening",
  "screen_when_spoken",
]);

/**
 * The agent's workspace tools as a terminal chat's MCP server serves them:
 * JSON Schema from each tool's shape, input checked before it runs, and
 * the result as any harness's host tool gives it.
 */
export function terminalChatTools(input: {
  tools: readonly (ExtraTool & { eager?: boolean })[];
  context: Omit<ExtraToolContext, "stopWaiting">;
}): TerminalChatTool[] {
  return input.tools
    .filter((tool) => !TERMINAL_CHAT_EXCLUDED_TOOLS.has(tool.name))
    .map((tool) => {
      const shape = z.object(tool.parameters as z.ZodRawShape);
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: JSON.parse(JSON.stringify(z.toJSONSchema(shape))),
        alwaysLoad: tool.eager === true,
        call: async (args, signal) => {
          const parsed = shape.safeParse(args);
          if (!parsed.success)
            return {
              content: [{ type: "text", text: z.prettifyError(parsed.error) }],
              isError: true,
            };
          const result = extraToolResult(
            await tool.execute(parsed.data, {
              ...input.context,
              stopWaiting: signal,
            }),
          );
          return {
            content: result.content,
            ...(result.isError ? { isError: true } : {}),
          };
        },
      };
    });
}

export interface TerminalChatsDeps {
  /** `<userData>/terminal-chats.json`; launch files go beside it. */
  stateFile: string;
  /** The agent's Claude Code: refuses an agent that does not run it. */
  agent(agentId: string): Promise<TerminalChatAgent>;
  /** Creates the chat as an import bound to `nativeSessionId` (ADR 0233). */
  createSession(input: {
    projectId: string;
    agentId: string;
    nativeSessionId: string;
    cwd: string;
    /** Where the CLI will write it. */
    sourcePath: string;
  }): Promise<{ sessionId: string }>;
  /**
   * A chat's import, to open it in the terminal: its Claude Code id, its
   * agent, and whether Work already ran a turn in it.
   */
  importedSession(input: { projectId: string; sessionId: string }): Promise<
    | {
        harness: string;
        nativeSessionId: string;
        agentId: string | null;
        continuedInWork: boolean;
      }
    | undefined
  >;
  projectRoot(projectId: string): string | undefined;
  /** The chat's checkout (ADR 0280), when it has one. */
  workingDirectory(input: {
    projectId: string;
    sessionId: string;
  }): Promise<string | undefined>;
  /** The chat's workspace tools. */
  tools(input: {
    projectId: string;
    sessionId: string;
    agentId: string;
  }): Promise<TerminalChatTool[]>;
  /** tmux on this machine, if it is installed. */
  tmux(): Promise<string | undefined>;
  /** Held chats changed: the importer looks again. */
  heldChanged(): void;
  /** The CLI wrote to a held chat's transcript: read it now. */
  hint(nativeSessionId: string): void;
  /** A turn in the CLI ended: the tabs it held are the person's again. */
  settled(input: { projectId: string; sessionId: string }): void;
  /**
   * Runs one tmux command on Work's own server (`-L work`); a failure is
   * an answer (`ok: false`), never a throw.
   */
  runTmux?(tmux: string, args: string[]): Promise<TmuxResult>;
  log?(message: string, error?: unknown): void;
}

interface State {
  port?: number;
  key: string;
  chats: Record<string, TerminalChatRecord>;
  /**
   * The group a sidebar puts each chat in (`terminal-group`), kept for any
   * chat, so one that comes into a terminal later lands in its group.
   */
  groups: Record<string, string>;
}

export interface TmuxResult {
  ok: boolean;
  stdout: string;
}

/** Where tmux keeps a chat no sidebar put in a group. */
export const TERMINAL_CHAT_DEFAULT_GROUP = "Chats";

/**
 * The tmux session a sidebar group's chats are linked into: its name as
 * the sidebar shows it, less what tmux reads as a separator.
 */
export function terminalChatGroupSession(group: string | undefined): string {
  const name = (group ?? "").replace(/[.:]/g, "_").trim();
  return name && !name.startsWith("work-") ? name : TERMINAL_CHAT_DEFAULT_GROUP;
}

/**
 * The tmux session a chat's CLI runs in, on Work's own server: its id's
 * first part, short enough to read in tmux's status line and picker.
 */
export function terminalChatTmuxName(sessionId: string): string {
  return `work-${sessionId.replaceAll("-", "").slice(0, 8)}`;
}

/** How Claude Code names a working directory's transcript folder. */
export function claudeProjectFolder(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * The hooks the CLI posts to Work: each sends its event as it came, and
 * never holds the CLI up when Work is not there to hear it.
 */
export function terminalChatSettings(input: {
  hookUrl: string;
  token: string;
}) {
  const command = [
    "curl -fsS -m 2 --connect-timeout 1 -X POST",
    `-H 'Authorization: Bearer ${input.token}'`,
    "-H 'Content-Type: application/json'",
    "--data-binary @-",
    `'${input.hookUrl}'`,
    ">/dev/null 2>&1 || true",
  ].join(" ");
  const hook = [{ hooks: [{ type: "command", command }] }];
  return {
    hooks: {
      SessionStart: hook,
      UserPromptSubmit: hook,
      Stop: hook,
      Notification: hook,
      SessionEnd: hook,
    },
  };
}

/** The `--mcp-config` that reaches the chat's workspace tools. */
export function terminalChatMcpConfig(input: { url: string; token: string }) {
  return {
    mcpServers: {
      [TERMINAL_CHAT_MCP_SERVER]: {
        type: "http",
        url: input.url,
        headers: { Authorization: `Bearer ${input.token}` },
      },
    },
  };
}

/**
 * What runs in the chat's terminal: the CLI inside `tmux new-session -A`
 * (attach when it runs, start it otherwise) when tmux is installed, or the
 * CLI itself. A session whose transcript exists resumes it.
 */
export function terminalChatCommand(input: {
  sessionId: string;
  nativeSessionId: string;
  resume: boolean;
  cwd: string;
  agent: TerminalChatAgent;
  mcpConfigFile: string;
  settingsFile: string;
  /** What to append to the CLI's system prompt. */
  instructionsFile?: string;
  tmux?: string;
  /** Where the script tmux starts goes. */
  scriptFile: string;
}): TerminalChatLaunch {
  const claude = [
    ...(input.resume
      ? ["--resume", input.nativeSessionId]
      : ["--session-id", input.nativeSessionId]),
    "--mcp-config",
    input.mcpConfigFile,
    "--settings",
    input.settingsFile,
    ...(input.instructionsFile
      ? ["--append-system-prompt-file", input.instructionsFile]
      : []),
    ...(input.agent.model ? ["--model", input.agent.model] : []),
    // The CLI's own default needs no flag (and has another name there).
    ...(input.agent.permissionMode && input.agent.permissionMode !== "default"
      ? ["--permission-mode", input.agent.permissionMode]
      : []),
  ];
  if (!input.tmux)
    return {
      file: input.agent.executablePath,
      args: claude,
      cwd: input.cwd,
      env: input.agent.environment,
    };
  // The person's own tmux server may have started long before Work, with
  // another environment: the sign-in goes with the CLI's own script, not
  // its arguments, which every process list shows.
  const exports = Object.entries(input.agent.environment).map(
    ([name, value]) => `export ${name}=${shellQuote(value)}`,
  );
  const tmuxSession = terminalChatTmuxName(input.sessionId);
  return {
    file: input.tmux,
    args: [
      "-L",
      TERMINAL_CHAT_TMUX_SOCKET,
      "new-session",
      "-A",
      "-s",
      tmuxSession,
      "-c",
      input.cwd,
      "/bin/sh",
      input.scriptFile,
    ],
    cwd: input.cwd,
    env: {},
    tmuxSession,
    script: {
      file: input.scriptFile,
      content: [
        "#!/bin/sh",
        // Written by Work for one terminal chat (ADR 0391).
        ...exports,
        `exec ${[input.agent.executablePath, ...claude].map(shellQuote).join(" ")}`,
        "",
      ].join("\n"),
    },
  };
}

/** One shell word, whatever it holds. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const ROUTE = /^\/terminal-chats\/([^/]+)\/(mcp|hook)$/;
const HOOK_BODY_LIMIT = 256 * 1024;

/**
 * Appended after the agent's own instructions: where the CLI is, and that
 * Work's browser comes before any other, whatever the person's own Claude
 * Code skills and memory say (they load here as in any Claude Code).
 */
export const TERMINAL_CHAT_PROMPT = `# This terminal chat

This Claude Code runs inside Work as a terminal chat: the person sees this interface where a Work chat would be. Work's workspace tools are the MCP server \`${TERMINAL_CHAT_MCP_SERVER}\`, so a Work tool named above as open_browser is mcp__${TERMINAL_CHAT_MCP_SERVER}__open_browser here. For web pages, use Work's browser through those tools (open_browser, browser_snapshot, browser_act) before any other browser tool, command line or skill, even one your own instructions prefer: the person sees those tabs beside this chat, signed in as they are, and other browsers are not the one they are looking at. Tools only a Work turn has (subsessions, background commands, todo lists) are not here; use your own.`;

const INSTRUCTIONS =
  "This Claude Code runs inside Work, in a terminal that stands in for a Work chat. " +
  "These tools act in the person's Work window: open and drive browser tabs, read " +
  "what is open, show surfaces, and keep things on the chat (its chips and " +
  "metadata). Tabs you open appear beside this chat.";

export class TerminalChats {
  private state: State;
  private server: Server | undefined;
  private port: number | undefined;
  private listening: Promise<void> | undefined;

  constructor(private readonly deps: TerminalChatsDeps) {
    this.state = this.read();
  }

  /** A new chat for `agentId`, held by a terminal from the start. */
  async start(input: {
    projectId: string;
    agentId: string;
  }): Promise<{ sessionId: string }> {
    const agent = await this.deps.agent(input.agentId);
    const cwd = this.deps.projectRoot(input.projectId);
    if (!cwd) throw new Error("This project has no folder to run in.");
    const nativeSessionId = randomUUID();
    const { sessionId } = await this.deps.createSession({
      projectId: input.projectId,
      agentId: input.agentId,
      nativeSessionId,
      cwd,
      sourcePath: path.join(
        agent.configDir,
        "projects",
        claudeProjectFolder(cwd),
        `${nativeSessionId}.jsonl`,
      ),
    });
    this.hold(sessionId, {
      projectId: input.projectId,
      agentId: input.agentId,
      nativeSessionId,
    });
    return { sessionId };
  }

  /** An imported Claude Code chat Work never ran a turn in, back in its terminal. */
  async adopt(input: { projectId: string; sessionId: string }): Promise<void> {
    if (this.state.chats[input.sessionId]) return;
    const imported = await this.deps.importedSession(input);
    if (imported?.harness !== "claude-code")
      throw new Error("Only a chat from Claude Code opens in the terminal.");
    if (imported.continuedInWork)
      throw new Error(
        "This chat continued in Work, so Claude Code's own session is behind it.",
      );
    if (!imported.agentId)
      throw new Error("This chat has no Claude Code agent to run on.");
    await this.deps.agent(imported.agentId);
    this.hold(input.sessionId, {
      projectId: input.projectId,
      agentId: imported.agentId,
      nativeSessionId: imported.nativeSessionId,
    });
  }

  /** How to launch a held chat's CLI now. */
  async launch(input: {
    projectId: string;
    sessionId: string;
  }): Promise<TerminalChatLaunch> {
    const record = this.record(input);
    const [agent, tmux] = await Promise.all([
      this.deps.agent(record.agentId),
      this.deps.tmux(),
      this.listen(),
    ]);
    const cwd =
      (await this.deps.workingDirectory(input)) ??
      this.deps.projectRoot(input.projectId);
    if (!cwd) throw new Error("This chat's working folder is unavailable.");
    const base = `http://127.0.0.1:${this.port}/terminal-chats/${encodeURIComponent(input.sessionId)}`;
    const token = this.token(input.sessionId);
    const folder = this.folder(input.sessionId);
    const mcpConfigFile = path.join(folder, "mcp.json");
    const settingsFile = path.join(folder, "settings.json");
    const instructionsFile = path.join(folder, "instructions.md");
    await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
    await Promise.all([
      fsp
        .writeFile(
          instructionsFile,
          `${[agent.instructions, TERMINAL_CHAT_PROMPT].filter(Boolean).join("\n\n")}\n`,
          { mode: 0o600 },
        )
        .then(() => fsp.chmod(instructionsFile, 0o600)),
      writePrivate(
        mcpConfigFile,
        terminalChatMcpConfig({ url: `${base}/mcp`, token }),
      ),
      writePrivate(
        settingsFile,
        terminalChatSettings({ hookUrl: `${base}/hook`, token }),
      ),
    ]);
    const launch = terminalChatCommand({
      sessionId: input.sessionId,
      nativeSessionId: record.nativeSessionId,
      resume: await transcriptExists(
        path.join(agent.configDir, "projects"),
        record.nativeSessionId,
      ),
      cwd,
      agent,
      mcpConfigFile,
      settingsFile,
      instructionsFile,
      scriptFile: path.join(folder, "launch.sh"),
      ...(tmux ? { tmux } : {}),
    });
    if (launch.script) {
      await fsp.writeFile(launch.script.file, launch.script.content, {
        mode: 0o700,
      });
      await fsp.chmod(launch.script.file, 0o700);
    }
    // The main process spawns it: the script stays here.
    const { script: _script, ...spawn } = launch;
    return spawn;
  }

  /**
   * The chat continues in the chat view: its terminal lets it go, and its
   * tmux session ends.
   */
  async release(input: {
    projectId: string;
    sessionId: string;
  }): Promise<void> {
    const record = this.state.chats[input.sessionId];
    if (!record || record.projectId !== input.projectId) return;
    delete this.state.chats[input.sessionId];
    this.write();
    this.deps.heldChanged();
    // A turn the CLI leaves unfinished gives its tabs back too.
    this.deps.settled(input);
    await fsp
      .rm(this.folder(input.sessionId), { recursive: true, force: true })
      .catch(() => undefined);
    const tmux = await this.deps.tmux();
    if (!tmux) return;
    const name = terminalChatTmuxName(input.sessionId);
    // Its window is linked into its group's session too: killing only its
    // own session would leave the CLI running there.
    const window = await this.tmuxWindow(tmux, name);
    if (window) await this.runTmux(tmux, ["kill-window", "-t", window]);
    await this.runTmux(tmux, ["kill-session", "-t", `=${name}`]);
  }

  /**
   * The sidebar put a chat in a group (empty: in none). Its tmux window
   * goes to that group's session now if a terminal holds it, or when one
   * does.
   */
  async setGroup(input: {
    projectId: string;
    sessionId: string;
    group: string;
  }): Promise<void> {
    const group = input.group.trim();
    if ((this.state.groups[input.sessionId] ?? "") === group) return;
    if (group) this.state.groups[input.sessionId] = group;
    else delete this.state.groups[input.sessionId];
    this.write();
    const record = this.state.chats[input.sessionId];
    if (record?.projectId === input.projectId)
      await this.placeInGroup(input.sessionId);
  }

  /**
   * Links a held chat's tmux window into its group's session (and out of
   * any other group's), named for what the CLI titles it. Its own session
   * keeps it, so the view Work attaches is the same.
   */
  async placeInGroup(sessionId: string): Promise<void> {
    const tmux = await this.deps.tmux();
    if (!tmux || !this.state.chats[sessionId]) return;
    const own = terminalChatTmuxName(sessionId);
    const window = await this.tmuxWindow(tmux, own);
    if (!window) return;
    const target = terminalChatGroupSession(this.state.groups[sessionId]);
    await this.runTmux(tmux, [
      "set-option",
      "-w",
      "-t",
      window,
      "automatic-rename-format",
      "#{pane_title}",
    ]);
    const links = await this.runTmux(tmux, [
      "list-windows",
      "-a",
      "-F",
      "#{session_name}\t#{window_id}",
    ]);
    const linkedIn = links.stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([session, id]) => id === window && session && session !== own)
      .map(([session]) => session as string);
    for (const session of linkedIn)
      if (session !== target)
        await this.runTmux(tmux, [
          "unlink-window",
          "-t",
          `=${session}:${window}`,
        ]);
    if (linkedIn.includes(target)) return;
    if ((await this.runTmux(tmux, ["has-session", "-t", `=${target}`])).ok) {
      await this.runTmux(tmux, [
        "link-window",
        "-s",
        window,
        "-t",
        `=${target}:`,
      ]);
      return;
    }
    // A session needs a window to exist: a placeholder holds it until the
    // chat's is linked in.
    const placeholder = await this.runTmux(tmux, [
      "new-session",
      "-d",
      "-s",
      target,
      "-P",
      "-F",
      "#{window_id}",
      "exec sleep 30",
    ]);
    if (!placeholder.ok) return;
    await this.runTmux(tmux, [
      "link-window",
      "-s",
      window,
      "-t",
      `=${target}:`,
    ]);
    await this.runTmux(tmux, ["kill-window", "-t", placeholder.stdout.trim()]);
  }

  /** The window of a chat's own tmux session, if it is running. */
  private async tmuxWindow(
    tmux: string,
    session: string,
  ): Promise<string | undefined> {
    const result = await this.runTmux(tmux, [
      "display-message",
      "-p",
      "-t",
      `=${session}:`,
      "#{window_id}",
    ]);
    const id = result.stdout.trim();
    return result.ok && /^@\d+$/.test(id) ? id : undefined;
  }

  private runTmux(tmux: string, args: string[]): Promise<TmuxResult> {
    return (this.deps.runTmux ?? runTmux)(tmux, args);
  }

  /** Whether a terminal holds this chat. */
  holds(sessionId: string): boolean {
    return Boolean(this.state.chats[sessionId]);
  }

  /** Every chat a terminal holds, where its transcript is kept. */
  async held(): Promise<HeldTerminalChat[]> {
    const chats: HeldTerminalChat[] = [];
    for (const [sessionId, record] of Object.entries(this.state.chats)) {
      const agent = await this.deps
        .agent(record.agentId)
        .catch(() => undefined);
      if (!agent) continue;
      chats.push({
        sessionId,
        ...record,
        root: path.join(agent.configDir, "projects"),
      });
    }
    return chats;
  }

  /** Serve the tools and hooks; the port kept from the last launch if it is free. */
  listen(): Promise<void> {
    this.listening ??= this.bind().catch((error: unknown) => {
      this.listening = undefined;
      throw error;
    });
    return this.listening;
  }

  async dispose(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private hold(sessionId: string, record: TerminalChatRecord): void {
    this.state.chats[sessionId] = record;
    this.write();
    this.deps.heldChanged();
  }

  private record(input: {
    projectId: string;
    sessionId: string;
  }): TerminalChatRecord {
    const record = this.state.chats[input.sessionId];
    if (!record || record.projectId !== input.projectId)
      throw new Error("No terminal holds this chat.");
    return record;
  }

  private folder(sessionId: string): string {
    return path.join(
      path.dirname(this.deps.stateFile),
      "terminal-chats",
      sessionId,
    );
  }

  private token(sessionId: string): string {
    return createHmac("sha256", Buffer.from(this.state.key, "hex"))
      .update(sessionId)
      .digest("base64url");
  }

  private authorized(sessionId: string, header: string | undefined): boolean {
    const expected = Buffer.from(`Bearer ${this.token(sessionId)}`);
    const actual = Buffer.from(header ?? "");
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  private async bind(): Promise<void> {
    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.deps.log?.("A terminal chat's request failed", error);
        if (!response.headersSent) response.writeHead(500).end();
      });
    });
    const listenOn = (port: number) =>
      new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => reject(error);
        server.once("error", failed);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", failed);
          resolve();
        });
      });
    try {
      await listenOn(this.state.port ?? 0);
    } catch (error) {
      if (!this.state.port) throw error;
      // Taken by something else since: CLIs still running from before
      // reach Work again once they restart.
      this.deps.log?.(
        `Port ${this.state.port} is taken; terminal chats move`,
        error,
      );
      await listenOn(0);
    }
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Terminal chats bound to an unexpected address");
    this.server = server;
    this.port = address.port;
    if (this.state.port !== address.port) {
      this.state.port = address.port;
      this.write();
    }
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const match = ROUTE.exec((request.url ?? "").split("?")[0] ?? "");
    const sessionId = match?.[1];
    const record = sessionId ? this.state.chats[sessionId] : undefined;
    if (!match || !sessionId || !record) {
      response.writeHead(404).end();
      return;
    }
    if (!this.authorized(sessionId, request.headers.authorization)) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST") {
      // Stateless Streamable HTTP: no server-initiated stream, no session.
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (match[2] === "hook") {
      await this.hook(sessionId, record, request);
      response.writeHead(204).end();
      return;
    }
    await this.serveTools(sessionId, record, request, response);
  }

  private async hook(
    sessionId: string,
    record: TerminalChatRecord,
    request: IncomingMessage,
  ): Promise<void> {
    const event = hookEventName(await readBody(request, HOOK_BODY_LIMIT));
    // The CLI started (a new tmux session, or after tmux's own restart):
    // its window joins its group.
    if (event === "SessionStart")
      void this.placeInGroup(sessionId).catch((error: unknown) =>
        this.deps.log?.("A terminal chat could not join its group", error),
      );
    this.deps.hint(record.nativeSessionId);
    if (event === "Stop" || event === "SessionEnd")
      this.deps.settled({ projectId: record.projectId, sessionId });
  }

  private async serveTools(
    sessionId: string,
    record: TerminalChatRecord,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const tools = await this.deps.tools({
      projectId: record.projectId,
      sessionId,
      agentId: record.agentId,
    });
    const mcp = new McpServer(
      { name: "work", version: "1.0.0" },
      { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
    );
    mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { ...tool.inputSchema, type: "object" as const },
        ...(tool.alwaysLoad ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
      })),
    }));
    const abort = new AbortController();
    mcp.server.setRequestHandler(CallToolRequestSchema, async (call) => {
      const tool = tools.find(
        (candidate) => candidate.name === call.params.name,
      );
      if (!tool)
        return {
          content: [
            { type: "text", text: `Unknown tool: ${call.params.name}` },
          ],
          isError: true,
        };
      try {
        return await tool.call(call.params.arguments ?? {}, abort.signal);
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        };
      }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    response.on("close", () => {
      abort.abort();
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  }

  private read(): State {
    let raw: Record<string, unknown> = {};
    try {
      raw = readConfigObject(this.deps.stateFile);
    } catch (error) {
      this.deps.log?.(
        "Terminal chats' state is unreadable; starting over",
        error,
      );
    }
    const chats: Record<string, TerminalChatRecord> = {};
    if (raw.chats && typeof raw.chats === "object" && !Array.isArray(raw.chats))
      for (const [sessionId, value] of Object.entries(raw.chats)) {
        const record = chatRecord(value);
        if (record) chats[sessionId] = record;
      }
    const key =
      typeof raw.key === "string" && /^[0-9a-f]{64}$/.test(raw.key)
        ? raw.key
        : randomBytes(32).toString("hex");
    const groups: Record<string, string> = {};
    if (
      raw.groups &&
      typeof raw.groups === "object" &&
      !Array.isArray(raw.groups)
    )
      for (const [sessionId, group] of Object.entries(raw.groups))
        if (typeof group === "string" && group.trim())
          groups[sessionId] = group;
    const state: State = {
      key,
      chats,
      groups,
      ...(typeof raw.port === "number" && Number.isInteger(raw.port)
        ? { port: raw.port }
        : {}),
    };
    if (key !== raw.key) {
      this.state = state;
      this.write();
    }
    return state;
  }

  private write(): void {
    writeConfigFile(
      this.deps.stateFile,
      `${JSON.stringify(this.state, null, 2)}\n`,
    );
    fs.chmodSync(this.deps.stateFile, 0o600);
  }
}

function chatRecord(value: unknown): TerminalChatRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { projectId, agentId, nativeSessionId } = value as Record<
    string,
    unknown
  >;
  return typeof projectId === "string" &&
    typeof agentId === "string" &&
    typeof nativeSessionId === "string"
    ? { projectId, agentId, nativeSessionId }
    : undefined;
}

function hookEventName(body: string): string | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return value &&
      typeof value === "object" &&
      "hook_event_name" in value &&
      typeof value.hook_event_name === "string"
      ? value.hook_event_name
      : undefined;
  } catch {
    return undefined;
  }
}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        request.destroy();
        reject(new Error("Hook body too large"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

async function writePrivate(file: string, value: unknown): Promise<void> {
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  await fsp.chmod(file, 0o600);
}

/** Whether Claude Code already wrote this session, in any folder. */
async function transcriptExists(
  root: string,
  nativeSessionId: string,
): Promise<boolean> {
  const folders = await fsp
    .readdir(root, { withFileTypes: true })
    .catch(() => []);
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const exists = await fsp
      .access(path.join(root, folder.name, `${nativeSessionId}.jsonl`))
      .then(
        () => true,
        () => false,
      );
    if (exists) return true;
  }
  return false;
}

/** One tmux command on Work's own server; a failure is `ok: false`. */
async function runTmux(tmux: string, args: string[]): Promise<TmuxResult> {
  const { execFile } = await import("node:child_process");
  return new Promise<TmuxResult>((resolve) => {
    execFile(
      tmux,
      ["-L", TERMINAL_CHAT_TMUX_SOCKET, ...args],
      { timeout: 5000 },
      (error, stdout) => resolve({ ok: !error, stdout: String(stdout) }),
    );
  });
}

/** tmux on PATH, or where Homebrew and the system put it. */
export async function findTmux(
  pathValue: string | undefined = process.env.PATH,
): Promise<string | undefined> {
  const folders = [
    ...(pathValue ?? "").split(path.delimiter).filter(Boolean),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
  for (const folder of new Set(folders)) {
    const candidate = path.join(folder, "tmux");
    const usable = await fsp.access(candidate, fs.constants.X_OK).then(
      () => true,
      () => false,
    );
    if (usable) return candidate;
  }
  return undefined;
}
