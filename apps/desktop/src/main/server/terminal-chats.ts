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
import type {
  ClaudeCodePermissionMode,
  CodexApprovalPolicy,
  CodexSandboxMode,
} from "../../shared/agent-permissions.js";
import { TERMINAL_CHAT_TMUX_SOCKET } from "../../shared/chat.js";
import { readConfigObject, writeConfigFile } from "../config-file.js";

/**
 * Terminal chats (ADR 0391): Work chats whose turns run in Claude Code's or
 * Codex's own interface, in a terminal in the chat's place. The engine keeps which chats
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

/** The tools whose own interface a chat runs in. */
export type TerminalChatHarness = "claude-code" | "codex";

/** One chat a terminal holds. */
export interface TerminalChatRecord {
  projectId: string;
  /** The agent whose sign-in and install the CLI runs on. */
  agentId: string;
  harness: TerminalChatHarness;
  /**
   * The CLI's own id for the session. Claude Code takes the one Work
   * chooses (`--session-id`, its file's name); Codex picks its thread's
   * itself, so a new Codex chat's is a stand-in until its first turn says
   * which (`waiting`).
   */
  nativeSessionId: string;
  /** Codex has not named its thread yet: there is nothing to read. */
  waiting?: boolean;
  /**
   * Where the CLI last launched writes its transcripts (its sign-in's
   * home): read from there without asking the agent again.
   */
  root?: string;
}

/** A held chat as the importer reads it: where its transcript is kept. */
export interface HeldTerminalChat extends TerminalChatRecord {
  sessionId: string;
  /**
   * Where the CLI keeps its transcripts: Claude Code's `<config dir>/projects`
   * or Codex's `<CODEX_HOME>/sessions`.
   */
  root: string;
}

/** How the agent's CLI runs. */
export interface TerminalChatAgent {
  harness: TerminalChatHarness;
  executablePath: string;
  /** Sign-in and PATH the CLI needs over the terminal's own. */
  environment: Record<string, string>;
  /**
   * Where this sign-in keeps its settings and transcripts: Claude Code's
   * config dir, or Codex's `CODEX_HOME`.
   */
  configDir: string;
  model?: string;
  /** The agent's Claude Code permission mode, as Work's own turns use it. */
  permissionMode?: ClaudeCodePermissionMode;
  /** The agent's Codex sandbox and approvals, as Work's own turns use them. */
  sandbox?: CodexSandboxMode;
  approvals?: CodexApprovalPolicy;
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
  /** The agent's CLI: refuses an agent whose tool has no interface here. */
  agent(agentId: string): Promise<TerminalChatAgent>;
  /** Creates the chat as an import bound to `nativeSessionId` (ADR 0233). */
  createSession(input: {
    projectId: string;
    agentId: string;
    harness: TerminalChatHarness;
    nativeSessionId: string;
    cwd: string;
    /** Where the CLI will write it. */
    sourcePath: string;
  }): Promise<{ sessionId: string }>;
  /**
   * A chat's import, to open it in the terminal: its Claude Code id, its
   * agent, and whether Work already ran a turn in it.
   */
  /** The chat's import; undefined when the chat is gone or never was one. */
  importedSession(input: { projectId: string; sessionId: string }): Promise<
    | {
        harness: string;
        nativeSessionId: string;
        agentId: string | null;
        continuedInWork: boolean;
        archived?: boolean;
      }
    | undefined
  >;
  projectRoot(projectId: string): string | undefined;
  /**
   * Binds a chat's import to the session its CLI named after it started
   * (Codex's thread); refused once anything was read into it.
   */
  bindSession(input: {
    projectId: string;
    sessionId: string;
    harness: TerminalChatHarness;
    nativeSessionId: string;
    sourcePath: string;
  }): Promise<"bound" | "unchanged" | "refused">;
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

/** Claude Code's arguments: its session, Work's tools, hooks and words. */
export function terminalChatClaudeArgs(input: {
  nativeSessionId: string;
  resume: boolean;
  agent: TerminalChatAgent;
  mcpConfigFile: string;
  settingsFile: string;
  /** What to append to the CLI's system prompt. */
  instructionsFile?: string;
}): string[] {
  return [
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
}

/** Where a Codex terminal chat's hooks find Work: set in the CLI's environment. */
export const TERMINAL_CHAT_TOKEN_ENV = "WORK_TERMINAL_CHAT_TOKEN";
export const TERMINAL_CHAT_HOOK_URL_ENV = "WORK_TERMINAL_CHAT_HOOK_URL";

/**
 * The hook command Codex runs. Codex runs a hook only once the person
 * trusts it, and trusts it by its text: the text is the same for every
 * chat (the URL and token come from the environment), so trusting it once
 * holds for each chat after.
 */
export const TERMINAL_CHAT_CODEX_HOOK = [
  "curl -fsS -m 2 --connect-timeout 1 -X POST",
  `-H "Authorization: Bearer $${TERMINAL_CHAT_TOKEN_ENV}"`,
  "-H 'Content-Type: application/json'",
  "--data-binary @-",
  `"$${TERMINAL_CHAT_HOOK_URL_ENV}"`,
  ">/dev/null 2>&1 || true",
].join(" ");

/**
 * A TOML basic string (what `codex -c` parses): JSON's escapes are TOML's,
 * less a lone surrogate and DEL, which TOML wants written another way.
 */
export function tomlString(value: string): string {
  return JSON.stringify(
    value.replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      "\uFFFD",
    ),
  ).replaceAll("\u007f", "\\u007f");
}

/**
 * Codex's arguments: its thread (resumed once it wrote one), Work's tools
 * as the `work` MCP server, Work's words as developer instructions, and
 * the hooks. `-c` overrides keep the person's own config.toml as it is;
 * they run Codex in its own process, which `--no-daemon` asks for outright.
 */
export function terminalChatCodexArgs(input: {
  /** The thread to go on with, when Codex wrote it. */
  resume?: string;
  agent: TerminalChatAgent;
  mcpUrl: string;
  instructions?: string;
}): string[] {
  const hook = `[{hooks=[{type="command",command=${tomlString(TERMINAL_CHAT_CODEX_HOOK)}}]}]`;
  const config = [
    `mcp_servers.${TERMINAL_CHAT_MCP_SERVER}.url=${tomlString(input.mcpUrl)}`,
    `mcp_servers.${TERMINAL_CHAT_MCP_SERVER}.bearer_token_env_var=${tomlString(TERMINAL_CHAT_TOKEN_ENV)}`,
    // Work's own tools are allowed in its own chats too.
    `mcp_servers.${TERMINAL_CHAT_MCP_SERVER}.default_tools_approval_mode="approve"`,
    ...(input.instructions
      ? [`developer_instructions=${tomlString(input.instructions)}`]
      : []),
    `hooks.SessionStart=${hook}`,
    `hooks.UserPromptSubmit=${hook}`,
    `hooks.Stop=${hook}`,
  ];
  return [
    ...(input.resume ? ["resume", input.resume] : []),
    "--no-daemon",
    ...config.flatMap((value) => ["-c", value]),
    ...(input.agent.model ? ["--model", input.agent.model] : []),
    ...(input.agent.sandbox ? ["--sandbox", input.agent.sandbox] : []),
    ...(input.agent.approvals
      ? ["--ask-for-approval", input.agent.approvals]
      : []),
  ];
}

/** Where the agent's CLI keeps its sessions' transcripts. */
export function terminalChatTranscripts(agent: TerminalChatAgent): string {
  return path.join(
    agent.configDir,
    agent.harness === "codex" ? "sessions" : "projects",
  );
}

/**
 * What runs in the chat's terminal: the CLI inside `tmux new-session -A`
 * (attach when it runs, start it otherwise) when tmux is installed, or the
 * CLI itself.
 */
export function terminalChatCommand(input: {
  sessionId: string;
  cwd: string;
  agent: TerminalChatAgent;
  /** The CLI's arguments. */
  args: string[];
  /** Set for the CLI besides the agent's own environment. */
  env?: Record<string, string>;
  tmux?: string;
  /** Where the script tmux starts goes. */
  scriptFile: string;
}): TerminalChatLaunch {
  const environment = { ...input.agent.environment, ...input.env };
  if (!input.tmux)
    return {
      file: input.agent.executablePath,
      args: input.args,
      cwd: input.cwd,
      env: environment,
    };
  // The person's own tmux server may have started long before Work, with
  // another environment: the sign-in goes with the CLI's own script, not
  // its arguments, which every process list shows.
  const exports = Object.entries(environment).map(
    ([name, value]) => `export ${name}=${shellQuote(value)}`,
  );
  const tmuxSession = terminalChatTmuxName(input.sessionId);
  return {
    file: input.tmux,
    args: [
      // An app opened from the Dock has no LANG, and tmux then draws every
      // character outside ASCII as "_": the CLIs' symbols among them.
      "-u",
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
        // Written by Work for one terminal chat (ADR 0391). It holds the
        // sign-in, so it goes as soon as the shell has it open.
        'rm -f -- "$0"',
        // tmux's server may have started without a locale: the CLI and the
        // commands it runs read and write UTF-8.
        '[ -n "$LC_ALL$LC_CTYPE$LANG" ] || export LANG=en_US.UTF-8',
        ...exports,
        `exec ${[input.agent.executablePath, ...input.args].map(shellQuote).join(" ")}`,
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
 * Work's browser comes before any other, whatever the person's own skills
 * and memory say (they load here as in the CLI anywhere).
 */
export function terminalChatPrompt(harness: TerminalChatHarness): string {
  const cli = harness === "codex" ? "Codex" : "Claude Code";
  const named =
    harness === "codex"
      ? `${TERMINAL_CHAT_MCP_SERVER}.open_browser`
      : `mcp__${TERMINAL_CHAT_MCP_SERVER}__open_browser`;
  return `# This terminal chat

This ${cli} runs inside Work as a terminal chat: the person sees this interface where a Work chat would be. Work's workspace tools are the MCP server \`${TERMINAL_CHAT_MCP_SERVER}\`, so a Work tool named above as open_browser is ${named} here. For web pages, use Work's browser through those tools (open_browser, browser_snapshot, browser_act) before any other browser tool, command line or skill, even one your own instructions prefer: the person sees those tabs beside this chat, signed in as they are, and other browsers are not the one they are looking at. Tools only a Work turn has (subsessions, background commands, todo lists) are not here; use your own.`;
}

const INSTRUCTIONS =
  "This agent runs inside Work, in a terminal that stands in for a Work chat. " +
  "These tools act in the person's Work window: open and drive browser tabs, read " +
  "what is open, show surfaces, and keep things on the chat (its chips and " +
  "metadata). Tabs you open appear beside this chat.";

export class TerminalChats {
  private state: State;
  private server: Server | undefined;
  private port: number | undefined;
  private listening: Promise<void> | undefined;
  private reconciling: Promise<void> | undefined;
  private reconcileAgain = false;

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
    // Claude Code takes this id; Codex's thread names itself later, and
    // this one only stands in until it does.
    const nativeSessionId = randomUUID();
    const codex = agent.harness === "codex";
    const { sessionId } = await this.deps.createSession({
      projectId: input.projectId,
      agentId: input.agentId,
      harness: agent.harness,
      nativeSessionId,
      cwd,
      sourcePath: codex
        ? terminalChatTranscripts(agent)
        : path.join(
            terminalChatTranscripts(agent),
            claudeProjectFolder(cwd),
            `${nativeSessionId}.jsonl`,
          ),
    });
    this.hold(sessionId, {
      projectId: input.projectId,
      agentId: input.agentId,
      harness: agent.harness,
      nativeSessionId,
      ...(codex ? { waiting: true } : {}),
      root: terminalChatTranscripts(agent),
    });
    return { sessionId };
  }

  /** An imported chat Work never ran a turn in, back in its tool's terminal. */
  async adopt(input: { projectId: string; sessionId: string }): Promise<void> {
    if (this.state.chats[input.sessionId]) return;
    const imported = await this.deps.importedSession(input);
    const harness = imported?.harness;
    if (!imported || (harness !== "claude-code" && harness !== "codex"))
      throw new Error(
        "Only a chat from Claude Code or Codex opens in the terminal.",
      );
    const cli = harness === "codex" ? "Codex" : "Claude Code";
    if (imported.continuedInWork)
      throw new Error(
        `This chat continued in Work, so ${cli}'s own session is behind it.`,
      );
    if (!imported.agentId)
      throw new Error(`This chat has no ${cli} agent to run on.`);
    const agent = await this.deps.agent(imported.agentId);
    if (agent.harness !== harness)
      throw new Error(`This chat's agent does not run ${cli}.`);
    // The CLI goes on with the session only from the home its agent signs
    // in with: one synced from elsewhere would start over empty.
    const root = terminalChatTranscripts(agent);
    const found =
      harness === "codex"
        ? await codexThreadWritten(root, imported.nativeSessionId)
        : await transcriptExists(root, imported.nativeSessionId);
    if (!found)
      throw new Error(
        `This chat's ${cli} session is not where its agent signs in, so ${cli} would start over. Continue it in the chat view.`,
      );
    this.hold(input.sessionId, {
      projectId: input.projectId,
      agentId: imported.agentId,
      harness,
      nativeSessionId: imported.nativeSessionId,
      root,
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
    // Its agent's sign-in may have moved: read where this CLI will write.
    const root = terminalChatTranscripts(agent);
    if (record.root !== root && this.state.chats[input.sessionId] === record) {
      this.state.chats[input.sessionId] = { ...record, root };
      this.write();
      this.deps.heldChanged();
    }
    const base = `http://127.0.0.1:${this.port}/terminal-chats/${encodeURIComponent(input.sessionId)}`;
    const token = this.token(input.sessionId);
    const folder = this.folder(input.sessionId);
    const scriptFile = path.join(folder, "launch.sh");
    const instructions = [agent.instructions, terminalChatPrompt(agent.harness)]
      .filter(Boolean)
      .join("\n\n");
    let launch: TerminalChatLaunch;
    if (agent.harness === "codex") {
      await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
      // Codex resumes a thread only once it wrote it.
      const resume =
        !record.waiting &&
        (await codexThreadWritten(
          terminalChatTranscripts(agent),
          record.nativeSessionId,
        ))
          ? record.nativeSessionId
          : undefined;
      launch = terminalChatCommand({
        sessionId: input.sessionId,
        cwd,
        agent,
        args: terminalChatCodexArgs({
          ...(resume ? { resume } : {}),
          agent,
          mcpUrl: `${base}/mcp`,
          instructions,
        }),
        env: {
          [TERMINAL_CHAT_TOKEN_ENV]: token,
          [TERMINAL_CHAT_HOOK_URL_ENV]: `${base}/hook`,
        },
        scriptFile,
        ...(tmux ? { tmux } : {}),
      });
    } else
      launch = await this.claudeLaunch({
        ...input,
        record,
        agent,
        cwd,
        base,
        token,
        folder,
        scriptFile,
        instructions,
        ...(tmux ? { tmux } : {}),
      });
    if (launch.script) {
      // tmux attaches a session that runs: its script would only keep the
      // sign-in on disk. One that starts deletes its script as it runs.
      const running =
        tmux && launch.tmuxSession
          ? (
              await this.runTmux(tmux, [
                "has-session",
                "-t",
                `=${launch.tmuxSession}`,
              ])
            ).ok
          : false;
      if (running) await fsp.rm(launch.script.file, { force: true });
      else {
        await fsp.writeFile(launch.script.file, launch.script.content, {
          mode: 0o700,
        });
        await fsp.chmod(launch.script.file, 0o700);
      }
    }
    // The main process spawns it: the script stays here.
    const { script: _script, ...spawn } = launch;
    return spawn;
  }

  /** Claude Code's launch: its config files beside the script. */
  private async claudeLaunch(input: {
    sessionId: string;
    record: TerminalChatRecord;
    agent: TerminalChatAgent;
    cwd: string;
    base: string;
    token: string;
    folder: string;
    scriptFile: string;
    instructions: string;
    tmux?: string;
  }): Promise<TerminalChatLaunch> {
    const { record, agent, cwd, base, token, folder } = input;
    const mcpConfigFile = path.join(folder, "mcp.json");
    const settingsFile = path.join(folder, "settings.json");
    const instructionsFile = path.join(folder, "instructions.md");
    await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
    await Promise.all([
      fsp
        .writeFile(instructionsFile, `${input.instructions}\n`, {
          mode: 0o600,
        })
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
    return terminalChatCommand({
      sessionId: input.sessionId,
      cwd,
      agent,
      args: terminalChatClaudeArgs({
        nativeSessionId: record.nativeSessionId,
        resume: await transcriptExists(
          terminalChatTranscripts(agent),
          record.nativeSessionId,
        ),
        agent,
        mcpConfigFile,
        settingsFile,
        instructionsFile,
      }),
      scriptFile: input.scriptFile,
      ...(input.tmux ? { tmux: input.tmux } : {}),
    });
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
    // The CLI ends first, so what it wrote last is read while the chat is
    // still held (the importer keeps reading a let-go chat for a while).
    const tmux = await this.deps.tmux();
    if (tmux) {
      const name = terminalChatTmuxName(input.sessionId);
      // Its window is linked into its group's session too: killing only its
      // own session would leave the CLI running there.
      const window = await this.tmuxWindow(tmux, name);
      if (window) await this.runTmux(tmux, ["kill-window", "-t", window]);
      await this.runTmux(tmux, ["kill-session", "-t", `=${name}`]);
    }
    if (this.state.chats[input.sessionId] !== record) return;
    delete this.state.chats[input.sessionId];
    this.write();
    this.deps.heldChanged();
    // A turn the CLI leaves unfinished gives its tabs back too.
    this.deps.settled(input);
    await fsp
      .rm(this.folder(input.sessionId), { recursive: true, force: true })
      .catch(() => undefined);
  }

  /**
   * Lets go of held chats that are no longer the terminal's: deleted,
   * archived, or continued by a Work turn (a workflow's message, another
   * chat's), which ends the hold as continuing any import does. A chat
   * whose state cannot be read now stays held.
   */
  reconcile(): Promise<void> {
    // One look at a time; a change meanwhile looks once more after it.
    if (this.reconciling) {
      this.reconcileAgain = true;
      return this.reconciling;
    }
    this.reconciling = (async () => {
      do {
        this.reconcileAgain = false;
        await this.reconcileOnce();
      } while (this.reconcileAgain);
    })().finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  private async reconcileOnce(): Promise<void> {
    for (const [sessionId, record] of Object.entries(this.state.chats)) {
      const input = { projectId: record.projectId, sessionId };
      const imported = await this.deps.importedSession(input).then(
        (value) => ({ value }),
        () => undefined,
      );
      if (!imported) continue;
      const chat = imported.value;
      if (!chat || chat.archived === true || chat.continuedInWork)
        await this.release(input).catch((error: unknown) =>
          this.deps.log?.("A terminal chat could not let go", error),
        );
    }
  }

  /** Serve the tools and hooks when CLIs may be running from before. */
  serveHeld(): void {
    if (Object.keys(this.state.chats).length === 0) return;
    void this.listen().catch((error: unknown) =>
      this.deps.log?.("Terminal chats could not listen", error),
    );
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
  placeInGroup(sessionId: string): Promise<void> {
    // One at a time: two at once could both find the window unlinked and
    // link it twice into the same session.
    const next = this.placing.then(() => this.placeInGroupNow(sessionId));
    this.placing = next.catch(() => undefined);
    return next;
  }

  private placing: Promise<void> = Promise.resolve();

  private async placeInGroupNow(sessionId: string): Promise<void> {
    const tmux = await this.deps.tmux();
    if (!tmux || !this.state.chats[sessionId]) return;
    const own = terminalChatTmuxName(sessionId);
    const window = await this.tmuxWindow(tmux, own);
    if (!window) return;
    const target = terminalChatGroupSession(this.state.groups[sessionId]);
    // A window in two sessions hangs tmux 3.6a's server when it closes with
    // renumber-windows on (a tmux.conf may set it): this server is Work's
    // alone, so its windows keep their numbers.
    await this.runTmux(tmux, ["set-option", "-g", "renumber-windows", "off"]);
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
        "-d",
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
      "-d",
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

  /**
   * Every chat a terminal holds, where its transcript is kept; a Codex chat
   * once its thread is named.
   */
  async held(): Promise<HeldTerminalChat[]> {
    const chats: HeldTerminalChat[] = [];
    for (const [sessionId, record] of Object.entries(this.state.chats)) {
      if (record.waiting) continue;
      // Held before the root was kept: ask the agent once.
      const root =
        record.root ??
        (await this.deps.agent(record.agentId).then(
          (agent) => terminalChatTranscripts(agent),
          () => undefined,
        ));
      if (!root) continue;
      const { waiting: _waiting, ...rest } = record;
      chats.push({ sessionId, ...rest, root });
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
    const hook = hookBody(await readBody(request, HOOK_BODY_LIMIT));
    const event = hook?.event;
    // The CLI started (a new tmux session, or after tmux's own restart):
    // its window joins its group.
    if (event === "SessionStart")
      void this.placeInGroup(sessionId).catch((error: unknown) =>
        this.deps.log?.("A terminal chat could not join its group", error),
      );
    // Codex names its thread as its first turn starts: the chat is bound
    // to it, and reads it from then on.
    const named = hook?.sessionId;
    if (
      event === "SessionStart" &&
      record.harness === "codex" &&
      named &&
      named !== record.nativeSessionId
    )
      await this.bindThread(sessionId, record, {
        nativeSessionId: named,
        sourcePath: hook.transcriptPath ?? "",
      });
    this.deps.hint(this.state.chats[sessionId]?.nativeSessionId ?? named ?? "");
    if (event === "Stop" || event === "SessionEnd")
      this.deps.settled({ projectId: record.projectId, sessionId });
  }

  private async bindThread(
    sessionId: string,
    record: TerminalChatRecord,
    thread: { nativeSessionId: string; sourcePath: string },
  ): Promise<void> {
    const outcome = await this.deps
      .bindSession({
        projectId: record.projectId,
        sessionId,
        harness: record.harness,
        ...thread,
      })
      .catch((error: unknown) => {
        this.deps.log?.("A terminal chat could not take its thread", error);
        return "refused" as const;
      });
    // A chat with turns in it stays with its thread (a `/new` in the CLI
    // starts one Work does not follow).
    if (outcome === "refused") return;
    if (this.state.chats[sessionId] !== record) return;
    this.state.chats[sessionId] = {
      projectId: record.projectId,
      agentId: record.agentId,
      harness: record.harness,
      nativeSessionId: thread.nativeSessionId,
      ...(record.root ? { root: record.root } : {}),
    };
    this.write();
    this.deps.heldChanged();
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
  const { projectId, agentId, nativeSessionId, harness, waiting, root } =
    value as Record<string, unknown>;
  if (
    typeof projectId !== "string" ||
    typeof agentId !== "string" ||
    typeof nativeSessionId !== "string"
  )
    return undefined;
  return {
    projectId,
    agentId,
    harness: harness === "codex" ? "codex" : "claude-code",
    nativeSessionId,
    ...(waiting === true ? { waiting: true } : {}),
    ...(typeof root === "string" && root ? { root } : {}),
  };
}

/** What a hook says: its event, and the session and file it names. */
function hookBody(
  body: string,
): { event?: string; sessionId?: string; transcriptPath?: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const text = (key: string) => {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === "string" && field ? field : undefined;
  };
  const sessionId = text("session_id");
  const transcriptPath = text("transcript_path");
  const event = text("hook_event_name");
  return {
    ...(event ? { event } : {}),
    // An id as the CLIs write them, nothing that could leave its folder.
    ...(sessionId && /^[0-9A-Za-z-]{8,64}$/.test(sessionId)
      ? { sessionId }
      : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
  };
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

/** Whether Codex wrote this thread: a rollout named for it, in any day. */
async function codexThreadWritten(
  root: string,
  thread: string,
): Promise<boolean> {
  const walk = async (folder: string, depth: number): Promise<boolean> => {
    const entries = await fsp
      .readdir(folder, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (depth < 3 && (await walk(path.join(folder, entry.name), depth + 1)))
          return true;
      } else if (
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(`-${thread}.jsonl`)
      )
        return true;
    }
    return false;
  };
  return walk(root, 0);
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
