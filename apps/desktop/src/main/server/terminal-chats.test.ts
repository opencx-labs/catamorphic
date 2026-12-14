import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtraTool } from "@catamorphic/sandbox";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  claudeProjectFolder,
  shellQuote,
  TERMINAL_CHAT_CODEX_HOOK,
  type TerminalChatAgent,
  TerminalChats,
  type TerminalChatsDeps,
  terminalChatClaudeArgs,
  terminalChatCodexArgs,
  terminalChatCommand,
  terminalChatGroupSession,
  terminalChatPrompt,
  terminalChatSettings,
  terminalChatTmuxName,
  terminalChatTools,
  tomlString,
} from "./terminal-chats.js";

/*
 * Terminal chats (ADR 0391): which chats a terminal holds, how their CLI
 * launches, and what it reaches Work through (tools over MCP, hooks).
 */

const NATIVE = "11111111-1111-4111-8111-111111111111";

const agent = (configDir: string): TerminalChatAgent => ({
  harness: "claude-code",
  executablePath: "/opt/claude/bin/claude",
  environment: { ANTHROPIC_API_KEY: "sk-ant-it's-secret" },
  configDir,
});

const tool = (overrides: Partial<ExtraTool> = {}): ExtraTool => ({
  name: "browser_open",
  description: "Open a page in a Work tab",
  parameters: { url: z.string() },
  execute: async (args) => `opened ${(args as { url: string }).url}`,
  ...overrides,
});

describe("terminalChatCommand", () => {
  const claude = (input: { resume: boolean; agent: TerminalChatAgent }) =>
    terminalChatClaudeArgs({
      nativeSessionId: NATIVE,
      mcpConfigFile: "/data/mcp.json",
      settingsFile: "/data/settings.json",
      ...input,
    });
  const base = {
    sessionId: "session-1",
    cwd: "/work/web",
    agent: agent("/home/claude"),
    scriptFile: "/data/launch.sh",
  };

  it("runs the CLI itself without tmux, its sign-in in its environment", () => {
    const launch = terminalChatCommand({
      ...base,
      args: claude({ resume: false, agent: base.agent }),
    });
    expect(launch).toEqual({
      file: "/opt/claude/bin/claude",
      args: [
        "--session-id",
        NATIVE,
        "--mcp-config",
        "/data/mcp.json",
        "--settings",
        "/data/settings.json",
      ],
      cwd: "/work/web",
      env: { ANTHROPIC_API_KEY: "sk-ant-it's-secret" },
    });
  });

  it("keeps the CLI in tmux, its sign-in in a script rather than its arguments", () => {
    const launch = terminalChatCommand({
      ...base,
      tmux: "/opt/homebrew/bin/tmux",
      args: claude({
        resume: true,
        agent: {
          ...base.agent,
          model: "claude-opus-5-5",
          permissionMode: "bypassPermissions",
        },
      }),
    });
    expect(launch.file).toBe("/opt/homebrew/bin/tmux");
    expect(launch.args).toEqual([
      "-u",
      "-L",
      "work",
      "new-session",
      "-A",
      "-s",
      "work-session1",
      "-c",
      "/work/web",
      "/bin/sh",
      "/data/launch.sh",
    ]);
    expect(launch.tmuxSession).toBe("work-session1");
    expect(terminalChatTmuxName("d3e7b14c-7ec2-424a-9751-49229ca89384")).toBe(
      "work-d3e7b14c",
    );
    expect(launch.env).toEqual({});
    expect(launch.args.join(" ")).not.toContain("sk-ant");
    expect(launch.script?.file).toBe("/data/launch.sh");
    expect(launch.script?.content).toContain(
      `export ANTHROPIC_API_KEY='sk-ant-it'\\''s-secret'`,
    );
    expect(launch.script?.content).toContain(
      `exec '/opt/claude/bin/claude' '--resume' '${NATIVE}'`,
    );
    expect(launch.script?.content).toContain(
      `'--model' 'claude-opus-5-5' '--permission-mode' 'bypassPermissions'`,
    );
    // A server started without a locale still gives the CLI UTF-8.
    expect(launch.script?.content).toContain(
      '[ -n "$LC_ALL$LC_CTYPE$LANG" ] || export LANG=en_US.UTF-8',
    );
  });

  it("runs Codex on its own process with Work's tools, words and hooks as -c overrides", () => {
    const codex: TerminalChatAgent = {
      harness: "codex",
      executablePath: "/opt/codex/bin/codex",
      environment: { CODEX_HOME: "/home/codex" },
      configDir: "/home/codex",
      model: "gpt-6.3-astra",
      sandbox: "workspace-write",
      approvals: "on-request",
    };
    const args = terminalChatCodexArgs({
      agent: codex,
      mcpUrl: "http://127.0.0.1:4100/terminal-chats/session-1/mcp",
      instructions: 'Use "Work"\'s browser.\nAlways.',
    });
    expect(args.slice(0, 1)).toEqual(["--no-daemon"]);
    const config = args.filter((_, index) => args[index - 1] === "-c");
    expect(config).toEqual([
      'mcp_servers.work.url="http://127.0.0.1:4100/terminal-chats/session-1/mcp"',
      'mcp_servers.work.bearer_token_env_var="WORK_TERMINAL_CHAT_TOKEN"',
      'mcp_servers.work.default_tools_approval_mode="approve"',
      'developer_instructions="Use \\"Work\\"\'s browser.\\nAlways."',
      ...["SessionStart", "UserPromptSubmit", "Stop"].map(
        (event) =>
          `hooks.${event}=[{hooks=[{type="command",command=${tomlString(TERMINAL_CHAT_CODEX_HOOK)}}]}]`,
      ),
    ]);
    expect(args.slice(-6)).toEqual([
      "--model",
      "gpt-6.3-astra",
      "--sandbox",
      "workspace-write",
      "--ask-for-approval",
      "on-request",
    ]);
    // The token is never in the arguments: the hook and the MCP server read
    // it from the environment, so the hook's text (what the person trusts)
    // is the same for every chat.
    expect(args.join(" ")).not.toContain("Bearer token");
    expect(TERMINAL_CHAT_CODEX_HOOK).toContain(
      '"Authorization: Bearer $WORK_TERMINAL_CHAT_TOKEN"',
    );
    expect(TERMINAL_CHAT_CODEX_HOOK).toContain(
      '"$WORK_TERMINAL_CHAT_HOOK_URL"',
    );
    // A written thread resumes.
    expect(
      terminalChatCodexArgs({
        resume: "01a274b9-663c-78b2-b85d-857f1ed31381",
        agent: { ...codex, model: undefined },
        mcpUrl: "http://x/mcp",
      }).slice(0, 3),
    ).toEqual([
      "resume",
      "01a274b9-663c-78b2-b85d-857f1ed31381",
      "--no-daemon",
    ]);
    // Words TOML would read another way are written as it wants them.
    expect(tomlString("a\u007fb")).toBe('"a\\u007fb"');
    expect(tomlString("\ud800x")).toBe('"\ufffdx"');
    expect(terminalChatPrompt("codex")).toContain("work.open_browser");
    expect(terminalChatPrompt("claude-code")).toContain(
      "mcp__work__open_browser",
    );
  });

  it("quotes any word for the shell", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it("names the transcript folder as Claude Code does", () => {
    expect(claudeProjectFolder("/Users/me/work/my.app")).toBe(
      "-Users-me-work-my-app",
    );
  });

  it("posts each hook to the chat's endpoint with its token, never failing the CLI", () => {
    const settings = terminalChatSettings({
      hookUrl: "http://127.0.0.1:4100/terminal-chats/session-1/hook",
      token: "token-1",
    });
    expect(Object.keys(settings.hooks).sort()).toEqual([
      "Notification",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "UserPromptSubmit",
    ]);
    const command = settings.hooks.Stop[0]?.hooks[0]?.command ?? "";
    expect(command).toContain("Authorization: Bearer token-1");
    expect(command).toContain(
      "'http://127.0.0.1:4100/terminal-chats/session-1/hook'",
    );
    expect(command.endsWith("|| true")).toBe(true);
  });
});

describe("terminalChatTools", () => {
  const context = {
    projectId: "project-1",
    sessionId: "session-1",
    caller: { tenantId: "tenant", externalUserId: "user" },
    workingDirectory: "/work/web",
  };

  it("leaves out what only a Work turn answers, and checks input before running", async () => {
    const tools = terminalChatTools({
      tools: [
        { ...tool(), eager: true },
        tool({ name: "spawn_subsession" }),
        tool({ name: "update_todo_list" }),
      ],
      context,
    });
    expect(tools.map((entry) => entry.name)).toEqual(["browser_open"]);
    const [open] = tools;
    expect(open?.alwaysLoad).toBe(true);
    expect(open?.inputSchema).toMatchObject({
      type: "object",
      properties: { url: { type: "string" } },
    });
    const signal = new AbortController().signal;
    await expect(open?.call({ url: 42 }, signal)).resolves.toMatchObject({
      isError: true,
    });
    await expect(
      open?.call({ url: "https://example.com" }, signal),
    ).resolves.toEqual({
      content: [{ type: "text", text: "opened https://example.com" }],
    });
  });
});

describe("TerminalChats", () => {
  let dir: string;
  let configDir: string;
  let projectRoot: string;
  let created: Parameters<TerminalChatsDeps["createSession"]>[0][];
  let hints: string[];
  let settled: { projectId: string; sessionId: string }[];
  /** tmux commands Work ran, and the windows a fake tmux keeps. */
  let tmuxCalls: string[][];
  let tmuxSessions: Map<string, string[]>;
  let changes: number;
  let imported: Awaited<ReturnType<TerminalChatsDeps["importedSession"]>>;
  let chats: TerminalChats[];
  let tmux: string | undefined;
  let binds: Parameters<TerminalChatsDeps["bindSession"]>[0][];
  let bindOutcome: "bound" | "unchanged" | "refused";
  /** tmux commands and held-list changes, in the order they came. */
  let order: string[];
  let agentFails: boolean;
  let importedError: Error | undefined;

  /** Just enough of tmux: sessions holding linked window ids. */
  const fakeTmux = (args: string[]) => {
    tmuxCalls.push(args);
    order.push(`tmux ${args[0]}`);
    const session = (target = "") =>
      target.replace(/^=/, "").split(":")[0] ?? "";
    const [command, ...rest] = args;
    const flag = (name: string) => rest[rest.indexOf(name) + 1];
    const ok = (stdout = "") => ({ ok: true, stdout });
    const no = { ok: false, stdout: "" };
    switch (command) {
      case "display-message": {
        const windows = tmuxSessions.get(session(flag("-t")));
        return windows?.[0] ? ok(`${windows[0]}\n`) : no;
      }
      case "list-windows":
        return ok(
          [...tmuxSessions]
            .flatMap(([name, windows]) => windows.map((id) => `${name}\t${id}`))
            .join("\n"),
        );
      case "has-session":
        return tmuxSessions.has(session(flag("-t"))) ? ok() : no;
      case "new-session": {
        const id = `@${100 + tmuxCalls.length}`;
        tmuxSessions.set(flag("-s") ?? "", [id]);
        return ok(`${id}\n`);
      }
      case "link-window": {
        const windows = tmuxSessions.get(session(flag("-t")));
        if (!windows) return no;
        windows.push(flag("-s") ?? "");
        return ok();
      }
      case "unlink-window": {
        const [name, id] = (flag("-t") ?? "").replace(/^=/, "").split(":");
        const windows = tmuxSessions.get(name ?? "") ?? [];
        tmuxSessions.set(
          name ?? "",
          windows.filter((window) => window !== id),
        );
        return ok();
      }
      case "kill-window": {
        const id = flag("-t");
        for (const [name, windows] of tmuxSessions) {
          const left = windows.filter((window) => window !== id);
          if (left.length) tmuxSessions.set(name, left);
          else tmuxSessions.delete(name);
        }
        return ok();
      }
      case "kill-session":
        return tmuxSessions.delete(session(flag("-t"))) ? ok() : no;
      default:
        return ok();
    }
  };

  const build = () => {
    const built = new TerminalChats({
      stateFile: path.join(dir, "terminal-chats.json"),
      agent: async (agentId) => {
        if (agentFails) throw new Error("The agent's install is unavailable.");
        if (agentId === "codex-agent")
          return {
            harness: "codex",
            executablePath: "/opt/codex/bin/codex",
            environment: {},
            configDir: path.join(dir, "codex-home"),
          };
        if (agentId !== "claude-agent")
          throw new Error("Only a Claude Code agent runs in the terminal.");
        return agent(configDir);
      },
      bindSession: async (input) => {
        binds.push(input);
        return bindOutcome;
      },
      createSession: async (input) => {
        created.push(input);
        return { sessionId: `session-${created.length}` };
      },
      importedSession: async () => {
        if (importedError) throw importedError;
        return imported;
      },
      projectRoot: (projectId) =>
        projectId === "project-1" ? projectRoot : undefined,
      workingDirectory: async () => undefined,
      tools: async ({ sessionId }) =>
        terminalChatTools({
          tools: [tool()],
          context: {
            projectId: "project-1",
            sessionId,
            caller: { tenantId: "tenant", externalUserId: "user" },
            workingDirectory: projectRoot,
          },
        }),
      tmux: async () => tmux,
      heldChanged: () => {
        changes += 1;
        order.push("held changed");
      },
      hint: (id) => hints.push(id),
      settled: (input) => settled.push(input),
      runTmux: async (_tmux, args) => fakeTmux(args),
    });
    chats.push(built);
    return built;
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-chats-"));
    configDir = path.join(dir, "claude-home");
    projectRoot = path.join(dir, "web");
    await fs.mkdir(projectRoot, { recursive: true });
    created = [];
    hints = [];
    settled = [];
    tmuxCalls = [];
    tmuxSessions = new Map();
    changes = 0;
    imported = undefined;
    chats = [];
    tmux = undefined;
    binds = [];
    bindOutcome = "bound";
    order = [];
    agentFails = false;
    importedError = undefined;
  });

  afterEach(async () => {
    for (const built of chats) await built.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** What the CLI is given to reach Work: its MCP URL and token. */
  const endpoint = async (sessionId: string) => {
    const config = JSON.parse(
      await fs.readFile(
        path.join(dir, "terminal-chats", sessionId, "mcp.json"),
        "utf8",
      ),
    );
    const server = config.mcpServers.work;
    return {
      url: String(server.url),
      authorization: String(server.headers.Authorization),
    };
  };

  it("starts a Codex chat that waits for its thread, binds it as its first turn starts, then resumes it", async () => {
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "codex-agent",
    });
    const sessions = path.join(dir, "codex-home", "sessions");
    expect(created[0]).toMatchObject({
      harness: "codex",
      sourcePath: sessions,
    });
    // Nothing to read until Codex names its thread.
    expect(await terminal.held()).toEqual([]);

    const first = await terminal.launch({ projectId: "project-1", sessionId });
    expect(first.file).toBe("/opt/codex/bin/codex");
    expect(first.args[0]).toBe("--no-daemon");
    const token = first.env.WORK_TERMINAL_CHAT_TOKEN ?? "";
    const hookUrl = first.env.WORK_TERMINAL_CHAT_HOOK_URL ?? "";
    expect(token).not.toBe("");
    expect(first.args.join(" ")).not.toContain(token);
    expect(first.args.join(" ")).toContain(hookUrl.replace(/\/hook$/, "/mcp"));
    const post = (body: unknown, authorization = `Bearer ${token}`) =>
      fetch(hookUrl, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const thread = "01a274b9-663c-78b2-b85d-857f1ed31381";
    const rollout = path.join(
      sessions,
      "2026",
      "12",
      "14",
      `rollout-2026-12-14T16-23-57-${thread}.jsonl`,
    );
    const started = (id: string) => ({
      hook_event_name: "SessionStart",
      session_id: id,
      transcript_path: rollout,
      source: "startup",
    });
    // Only this chat's token names its thread.
    expect((await post(started(thread), "Bearer nope")).status).toBe(401);
    expect(binds).toEqual([]);
    expect((await post(started(thread))).status).toBe(204);
    expect(binds).toEqual([
      {
        projectId: "project-1",
        sessionId,
        harness: "codex",
        nativeSessionId: thread,
        sourcePath: rollout,
      },
    ]);
    expect(hints.at(-1)).toBe(thread);
    expect(await terminal.held()).toEqual([
      {
        sessionId,
        projectId: "project-1",
        agentId: "codex-agent",
        harness: "codex",
        nativeSessionId: thread,
        root: sessions,
      },
    ]);

    // Codex wrote it: the next launch goes on with it.
    await fs.mkdir(path.dirname(rollout), { recursive: true });
    await fs.writeFile(rollout, "{}\n");
    const next = await terminal.launch({ projectId: "project-1", sessionId });
    expect(next.args.slice(0, 3)).toEqual(["resume", thread, "--no-daemon"]);

    // A `/new` in the CLI once the chat has turns: it stays on its thread.
    bindOutcome = "refused";
    await post(started("01a274b9-0000-7000-8000-000000000002"));
    expect(binds).toHaveLength(2);
    expect((await terminal.held())[0]?.nativeSessionId).toBe(thread);
    // And across a restart.
    expect((await build().held())[0]?.nativeSessionId).toBe(thread);
  });

  it("starts a chat bound to a Claude Code session it chose, and keeps it across launches", async () => {
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    expect(sessionId).toBe("session-1");
    const [input] = created;
    expect(input).toMatchObject({
      projectId: "project-1",
      agentId: "claude-agent",
      cwd: projectRoot,
    });
    expect(input?.sourcePath).toBe(
      path.join(
        configDir,
        "projects",
        claudeProjectFolder(projectRoot),
        `${input?.nativeSessionId}.jsonl`,
      ),
    );
    expect(changes).toBe(1);
    expect(terminal.holds(sessionId)).toBe(true);

    const again = build();
    expect(await again.held()).toEqual([
      {
        sessionId,
        projectId: "project-1",
        agentId: "claude-agent",
        harness: "claude-code",
        nativeSessionId: input?.nativeSessionId,
        root: path.join(configDir, "projects"),
      },
    ]);
    const stat = await fs.stat(path.join(dir, "terminal-chats.json"));
    expect(stat.mode & 0o777).toBe(0o600);

    await expect(
      again.start({ projectId: "project-1", agentId: "hermes-agent" }),
    ).rejects.toThrow("Only a Claude Code agent");
  });

  it("launches in tmux with private files, and ends its tmux session when let go", async () => {
    tmux = "/usr/bin/tmux";
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    const launch = await terminal.launch({ projectId: "project-1", sessionId });
    expect(launch).not.toHaveProperty("script");
    expect(launch.tmuxSession).toBe(terminalChatTmuxName(sessionId));
    // Nothing written yet: the CLI starts the session rather than resuming.
    const folder = path.join(dir, "terminal-chats", sessionId);
    const script = await fs.readFile(path.join(folder, "launch.sh"), "utf8");
    expect(script).toContain("'--session-id'");
    // It holds the sign-in: it deletes itself as the shell opens it.
    expect(script.split("\n")[1]).toBe('rm -f -- "$0"');
    // Work's own instructions go with it: its browser before any other.
    expect(script).toContain("'--append-system-prompt-file'");
    expect(
      await fs.readFile(path.join(folder, "instructions.md"), "utf8"),
    ).toContain("mcp__work__open_browser");
    for (const [name, mode] of [
      ["mcp.json", 0o600],
      ["settings.json", 0o600],
      ["instructions.md", 0o600],
      ["launch.sh", 0o700],
    ] as const)
      expect((await fs.stat(path.join(folder, name))).mode & 0o777).toBe(mode);

    await expect(
      terminal.launch({ projectId: "project-2", sessionId }),
    ).rejects.toThrow("No terminal holds this chat.");

    // tmux runs it already: attaching needs no script on disk.
    tmuxSessions.set(terminalChatTmuxName(sessionId), ["@3"]);
    await terminal.launch({ projectId: "project-1", sessionId });
    await expect(fs.access(path.join(folder, "launch.sh"))).rejects.toThrow();
    tmuxSessions.delete(terminalChatTmuxName(sessionId));

    order = [];
    await terminal.release({ projectId: "project-1", sessionId });
    expect(terminal.holds(sessionId)).toBe(false);
    expect(settled).toEqual([{ projectId: "project-1", sessionId }]);
    // The CLI ends before the chat is let go, so its last lines are read.
    expect(order.indexOf("tmux kill-session")).toBeLessThan(
      order.indexOf("held changed"),
    );
    // Its own session ended (it held no window in this fake).
    expect(tmuxCalls).toContainEqual([
      "kill-session",
      "-t",
      `=${terminalChatTmuxName(sessionId)}`,
    ]);
    await expect(fs.access(folder)).rejects.toThrow();
  });

  it("links a held chat's tmux window into its sidebar group's session, and moves it with the group", async () => {
    tmux = "/opt/homebrew/bin/tmux";
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    const own = terminalChatTmuxName(sessionId);
    // The CLI's own session, as tmux starts it.
    tmuxSessions.set(own, ["@7"]);

    // No group yet: tmux keeps it under "Chats", linked once even when
    // placed twice at once.
    await Promise.all([
      terminal.placeInGroup(sessionId),
      terminal.placeInGroup(sessionId),
    ]);
    expect(tmuxSessions.get("Chats")).toEqual(["@7"]);
    // Linked without being selected in the group's session.
    expect(
      tmuxCalls
        .filter(([command]) => command === "link-window")
        .every((call) => call[1] === "-d"),
    ).toBe(true);
    // Before any window is in two sessions, closing one can't renumber
    // (that hangs tmux 3.6a's server).
    const renumber = tmuxCalls.findIndex(
      (call) => call.join(" ") === "set-option -g renumber-windows off",
    );
    expect(renumber).toBeGreaterThanOrEqual(0);
    expect(renumber).toBeLessThan(
      tmuxCalls.findIndex(([command]) => command === "link-window"),
    );
    expect(tmuxCalls).toContainEqual([
      "set-option",
      "-w",
      "-t",
      "@7",
      "automatic-rename-format",
      "#{pane_title}",
    ]);

    // The sidebar puts it in Finance: it leaves Chats (which ends, empty).
    await terminal.setGroup({
      projectId: "project-1",
      sessionId,
      group: "Finance",
    });
    expect(tmuxSessions.get("Finance")).toEqual(["@7"]);
    expect(tmuxSessions.get("Chats") ?? []).toEqual([]);
    expect(tmuxSessions.get(own)).toEqual(["@7"]);

    // Kept across a restart, and a name tmux would split is made safe.
    expect(terminalChatGroupSession("Q4.plans: draft")).toBe("Q4_plans_ draft");
    expect(terminalChatGroupSession("")).toBe("Chats");
    const again = build();
    tmuxCalls = [];
    await again.placeInGroup(sessionId);
    expect(tmuxCalls.some(([command]) => command === "link-window")).toBe(
      false,
    );

    // Let go: its window ends everywhere, not only in its own session.
    await again.release({ projectId: "project-1", sessionId });
    expect(tmuxSessions.has("Finance")).toBe(false);
    expect(tmuxSessions.has(own)).toBe(false);
  });

  it("keeps a group for a chat no terminal holds yet, and ignores another project's", async () => {
    tmux = "/opt/homebrew/bin/tmux";
    const terminal = build();
    await terminal.setGroup({
      projectId: "project-1",
      sessionId: "not-held",
      group: "Security",
    });
    expect(tmuxCalls).toEqual([]);
    const state = JSON.parse(
      await fs.readFile(path.join(dir, "terminal-chats.json"), "utf8"),
    );
    expect(state.groups).toEqual({ "not-held": "Security" });

    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    tmuxSessions.set(terminalChatTmuxName(sessionId), ["@9"]);
    await terminal.setGroup({
      projectId: "project-2",
      sessionId,
      group: "Ops",
    });
    expect(tmuxSessions.has("Ops")).toBe(false);
  });

  it("resumes a session Claude Code already wrote", async () => {
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    const native = created[0]?.nativeSessionId ?? "";
    const folder = path.join(configDir, "projects", "-somewhere");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, `${native}.jsonl`), "{}\n");
    const launch = await terminal.launch({ projectId: "project-1", sessionId });
    expect(launch.args.slice(0, 2)).toEqual(["--resume", native]);
  });

  it("adopts only a Claude Code or Codex import Work never continued, on its own tool's agent", async () => {
    const terminal = build();
    const input = { projectId: "project-1", sessionId: "imported-1" };
    imported = {
      harness: "acp",
      nativeSessionId: NATIVE,
      agentId: "claude-agent",
      continuedInWork: false,
    };
    await expect(terminal.adopt(input)).rejects.toThrow(
      "Only a chat from Claude Code or Codex",
    );
    imported = { ...imported, harness: "codex" };
    await expect(terminal.adopt(input)).rejects.toThrow(
      "This chat's agent does not run Codex.",
    );
    // A Codex thread goes back to its Codex, bound to its thread already,
    // once it is where the agent signs in (else Codex would start over).
    imported = { ...imported, agentId: "codex-agent" };
    await expect(
      terminal.adopt({ ...input, sessionId: "imported-codex" }),
    ).rejects.toThrow("Codex would start over");
    const day = path.join(dir, "codex-home", "sessions", "2026", "12", "14");
    await fs.mkdir(day, { recursive: true });
    await fs.writeFile(
      path.join(day, `rollout-2026-12-14T10-00-00-${NATIVE}.jsonl`),
      "{}\n",
    );
    await terminal.adopt({ ...input, sessionId: "imported-codex" });
    expect((await terminal.held()).map((chat) => chat.harness)).toEqual([
      "codex",
    ]);
    imported = {
      ...imported,
      agentId: "claude-agent",
      harness: "claude-code",
      continuedInWork: true,
    };
    await expect(terminal.adopt(input)).rejects.toThrow("continued in Work");
    imported = { ...imported, continuedInWork: false };
    await expect(terminal.adopt(input)).rejects.toThrow(
      "Claude Code would start over",
    );
    const folder = path.join(configDir, "projects", "-work-web");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, `${NATIVE}.jsonl`), "{}\n");
    await terminal.adopt(input);
    expect(terminal.holds("imported-1")).toBe(true);
    // Held already: nothing to look up again.
    imported = undefined;
    await terminal.adopt(input);
  });

  it("lets a chat go once it is deleted, archived or continued by a Work turn, and keeps one it cannot read", async () => {
    tmux = "/usr/bin/tmux";
    const terminal = build();
    const chat = async () =>
      (
        await terminal.start({
          projectId: "project-1",
          agentId: "claude-agent",
        })
      ).sessionId;
    const live = {
      harness: "claude-code",
      nativeSessionId: NATIVE,
      agentId: "claude-agent",
      continuedInWork: false,
    };
    const first = await chat();
    // Its state cannot be read now: it stays.
    importedError = new Error("database busy");
    await terminal.reconcile();
    expect(terminal.holds(first)).toBe(true);
    importedError = undefined;
    // An ordinary terminal chat stays.
    imported = live;
    await terminal.reconcile();
    expect(terminal.holds(first)).toBe(true);
    // Continued by a Work turn (a workflow's message): its terminal goes.
    imported = { ...live, continuedInWork: true };
    await terminal.reconcile();
    expect(terminal.holds(first)).toBe(false);
    expect(tmuxCalls).toContainEqual([
      "kill-session",
      "-t",
      `=${terminalChatTmuxName(first)}`,
    ]);
    // Archived.
    const second = await chat();
    imported = { ...live, archived: true };
    await terminal.reconcile();
    expect(terminal.holds(second)).toBe(false);
    // Deleted.
    const third = await chat();
    imported = undefined;
    await terminal.reconcile();
    expect(terminal.holds(third)).toBe(false);
  });

  it("serves CLIs still running from before as soon as Work starts, and reads them without asking their agent", async () => {
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    await terminal.launch({ projectId: "project-1", sessionId });
    const { url, authorization } = await endpoint(sessionId);
    await terminal.dispose();

    // Work starts again; no view opened the chat yet.
    const again = build();
    again.serveHeld();
    await again.listen();
    const hook = await fetch(url.replace(/\/mcp$/, "/hook"), {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "Stop" }),
    });
    expect(hook.status).toBe(204);
    // Its agent's install is unavailable: its transcript is still read.
    agentFails = true;
    expect((await again.held()).map((chat) => chat.sessionId)).toEqual([
      sessionId,
    ]);
  });

  it("serves the chat's tools to the CLI over MCP, only with its token", async () => {
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    await terminal.launch({ projectId: "project-1", sessionId });
    const { url, authorization } = await endpoint(sessionId);

    const refused = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
    });
    expect(refused.status).toBe(401);
    const unknown = await fetch(url.replace(sessionId, "session-9"), {
      method: "POST",
      headers: { authorization },
    });
    expect(unknown.status).toBe(404);

    const client = new Client({ name: "claude-code", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: authorization } },
      }),
    );
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((entry) => entry.name)).toEqual(["browser_open"]);
      const result = await client.callTool({
        name: "browser_open",
        arguments: { url: "https://example.com" },
      });
      expect(result.content).toEqual([
        { type: "text", text: "opened https://example.com" },
      ]);
    } finally {
      await client.close();
    }
  });

  it("hears the CLI's hooks: reads the chat at once, and settles its tabs when a turn ends", async () => {
    const terminal = build();
    const { sessionId } = await terminal.start({
      projectId: "project-1",
      agentId: "claude-agent",
    });
    await terminal.launch({ projectId: "project-1", sessionId });
    const { url, authorization } = await endpoint(sessionId);
    const hook = url.replace(/\/mcp$/, "/hook");
    const post = (body: unknown) =>
      fetch(hook, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await post({ hook_event_name: "UserPromptSubmit" })).status).toBe(
      204,
    );
    expect(settled).toEqual([]);
    expect((await post({ hook_event_name: "Stop" })).status).toBe(204);
    expect(hints).toEqual([
      created[0]?.nativeSessionId,
      created[0]?.nativeSessionId,
    ]);
    expect(settled).toEqual([{ projectId: "project-1", sessionId }]);

    // The port is kept: a CLI still running in tmux finds Work again.
    const { port } = new URL(url);
    await terminal.dispose();
    const again = build();
    await again.launch({ projectId: "project-1", sessionId });
    expect(new URL((await endpoint(sessionId)).url).port).toBe(port);
  });
});
