import type { AgentCoordinationStrategy } from "@catamorphic/core";
import type { TurnContextFragment } from "@catamorphic/sandbox";
import type { WorkspaceBridge } from "../agent-bridge.js";

export interface ProjectSessionContext {
  id: string;
  title: string | null;
  agentId: string | null;
  running: boolean;
  task: string | null;
  activity: string | null;
  checkout: {
    kind: "primary" | "managed" | "external";
    branch: string | null;
    /** False when the folder the person assigned is gone or no longer this repository. */
    available: boolean;
  };
}

export interface AgentCoordinationContext {
  strategy: AgentCoordinationStrategy;
  peers(projectId: string, sessionId: string): Promise<ProjectSessionContext[]>;
  checkoutNotice?(projectId: string, sessionId: string): Promise<string | null>;
}

export function effectiveSessionAgentId(input: {
  projectId: string;
  agentId: string | null | undefined;
  defaultAgentId(projectId: string): string | undefined;
}): string | undefined {
  return input.agentId ?? input.defaultAgentId(input.projectId);
}

export function coordinationStrategyForSession(input: {
  projectId: string;
  agentId: string | null | undefined;
  defaultAgentId(projectId: string): string | undefined;
  coordinationForAgent(agentId: string): AgentCoordinationStrategy;
}): AgentCoordinationStrategy {
  const effectiveAgentId = effectiveSessionAgentId(input);
  return effectiveAgentId
    ? input.coordinationForAgent(effectiveAgentId)
    : "shared-first";
}

export function isolationConflictPeerSessionIds(input: {
  projectId: string;
  agentId: string | null | undefined;
  peers: Array<{ id: string; agentId: string | null | undefined }>;
  defaultAgentId(projectId: string): string | undefined;
  coordinationForAgent(agentId: string): AgentCoordinationStrategy;
}): string[] {
  const ownStrategy = coordinationStrategyForSession(input);
  return input.peers
    .filter(
      (peer) =>
        ownStrategy === "isolation-required" ||
        coordinationStrategyForSession({
          ...input,
          agentId: peer.agentId,
        }) === "isolation-required",
    )
    .map((peer) => peer.id);
}

/** Where a turn's workspace context comes from. */
export interface WorkspaceContextOptions {
  bridge: WorkspaceBridge;
  coordination?: AgentCoordinationContext;
  /**
   * Per-project desktop facts: where new private documents go and any
   * settings file the person broke. Paths for settings themselves are a
   * tool call away (desktop_settings), not in every turn.
   */
  desktopFacts?: (projectId: string) => {
    personalFilesDirectory?: string;
    settingsErrors?: string[];
  };
}

/**
 * The stable Work section of a desktop agent's instructions (ADR 0152):
 * the playbook, how it shares the project with other chats, and its
 * skills (ADR 0049).
 */
export function workspaceInstructions({
  hasTools,
  strategy,
  skillsNote,
  assistant = false,
}: {
  /** Whether this harness also carries the workspace toolset. */
  hasTools: boolean;
  strategy: AgentCoordinationStrategy;
  skillsNote?: string;
  /** The assistant (ADR 0216) reaches chats with tools of its own. */
  assistant?: boolean;
}): string {
  return [
    workPlaybook({ hasTools, assistant }),
    coordinationNote(strategy),
    skillsNote,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Workspace awareness for every harness (ADR 0152): each turn's live
 * screen, desktop facts and peers, as context fragments the harness
 * delivers beside the person's message through its own channel. The
 * message text is never touched, so neither the stored chat nor the
 * harness history mixes host context into the person's words. Every part
 * is advisory: a failure drops that part, never the turn.
 */
export async function workspaceTurnContext({
  bridge,
  coordination,
  desktopFacts,
  projectId,
  personProjectId,
  spoken,
  sessionId,
}: WorkspaceContextOptions & {
  projectId: string;
  /**
   * The project whose window the person is in, when the chat's own is no
   * place of theirs (the assistant, ADR 0265): its screen and facts are
   * the turn's.
   */
  personProjectId?: string;
  /**
   * The screen as the person started saying their latest message by voice
   * (ADR 0265), in place of the screen now: it often changes while they
   * talk and once they finish.
   */
  spoken?: { at: number; screen: Promise<string | null> };
  sessionId: string;
}): Promise<TurnContextFragment[]> {
  const fragments: TurnContextFragment[] = [];
  const where = personProjectId ?? projectId;
  // The screen as they started speaking, else, when Work showed nothing
  // for the chat then, as it is now.
  const then = spoken
    ? await within(spoken.screen, SPOKEN_SCREEN_WAIT_MS)
    : null;
  const screen =
    then ?? (await workspaceScreen({ bridge, projectId: where, sessionId }));
  if (screen)
    fragments.push({
      source: "workspace",
      trust: "observed",
      text: then && spoken ? `${spokenScreenLead(spoken.at)}\n${then}` : screen,
    });
  const desktop: string[] = [];
  try {
    const facts = desktopFacts?.(where);
    if (facts?.personalFilesDirectory) {
      desktop.push(
        `New documents the person asks for are private by default: save them in ${facts.personalFilesDirectory} unless they choose another folder.`,
      );
    }
    if (facts?.settingsErrors?.length) {
      desktop.push(
        `A Work settings file has errors, so its last valid version is still in effect: ${facts.settingsErrors.join("; ")}`,
      );
    }
  } catch {
    // Desktop facts are advisory.
  }
  try {
    const notice = await coordination?.checkoutNotice?.(projectId, sessionId);
    if (notice) desktop.push(notice);
  } catch {
    // A recovery notice must not break a turn.
  }
  try {
    const running = bridge
      .backgroundCommands({ sessionId })
      .filter((command) => command.status === "running");
    if (running.length > 0) {
      desktop.push(
        [
          "Your background commands and watches still running (they wake this chat when they finish or see what you asked for):",
          ...running.map(
            (command) =>
              `- ${command.id}: ${command.description} (${command.command.replace(/\s+/g, " ").slice(0, 120)})`,
          ),
        ].join("\n"),
      );
    }
  } catch {
    // Advisory.
  }
  if (desktop.length > 0) {
    fragments.push({
      source: "desktop",
      trust: "host",
      text: desktop.join("\n"),
    });
  }
  try {
    if (coordination) {
      const peers = formatProjectSessionsContext(
        await coordination.peers(projectId, sessionId),
      );
      if (peers) {
        fragments.push({
          source: "project_sessions",
          trust: "observed",
          text: peers,
        });
      }
    }
  } catch {
    // Coordination context is advisory.
  }
  return fragments;
}

/**
 * Work's screen for a chat, as its turns describe it (ADR 0152): what the
 * person looks at, a look inside it, where the chat sits, the other tabs.
 * Null when no window shows the project.
 */
export async function workspaceScreen({
  bridge,
  projectId,
  sessionId,
}: {
  bridge: WorkspaceBridge;
  projectId: string;
  sessionId?: string;
}): Promise<string | null> {
  try {
    const overview = await bridge.overview(projectId);
    const screen = describeScreen(overview, sessionId);
    if (!screen) return null;
    const look = await glanceAt(bridge, projectId, screen.focus);
    return formatScreen(screen, look);
  } catch {
    // No window has the project open; the turn runs without a screen.
    return null;
  }
}

/** A screen taken as speech started is long ready by its turn. */
const SPOKEN_SCREEN_WAIT_MS = 1_500;

async function within<T>(
  promise: Promise<T | null>,
  ms: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function spokenScreenLead(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  const ago =
    seconds < 90
      ? `${seconds} ${seconds === 1 ? "second" : "seconds"}`
      : `${Math.round(seconds / 60)} minutes`;
  return `As the person started saying their latest message, ${ago} before this turn, Work showed this. screen_when_spoken has a picture of their screen then; workspace_overview and read_tab show it now.`;
}

/**
 * The stable Work section of every desktop agent's system prompt. Kept
 * short: procedures live in the desktop-workspace skill.
 */
export function workPlaybook({
  hasTools,
  assistant = false,
}: {
  hasTools: boolean;
  /**
   * The assistant (ADR 0216) has its own session tools in place of Work's
   * project-only chat tools; its instructions say so. It starts
   * subsessions like any agent (ADR 0271).
   */
  assistant?: boolean;
}): string {
  const chats = `Subsessions are your subagents: use spawn_subsession wherever a skill or habit calls for a subagent or Task tool. Type into terminals, ${assistant ? "" : "reach other chats, "}build apps and connect services through discover_capabilities`;
  const tools = hasTools
    ? `

Use your own file and shell tools for ordinary work; Bun is on PATH. Run long commands with run_background_command and keep working: it survives turns and notifies you when done. Wait for files, deploys and reviews with watch_command, never sleep. Describe commands plainly. Look before asking: read_tab reads tabs, chats, editor selections or window (a screenshot of Work). Drive signed-in pages with open_browser, browser_snapshot and browser_act; other browser tools see a different browser. ${chats}; the desktop-workspace skill explains these.

When you need input, use Work's ask_user instead of prose or request_user_input/request_user_input_async. Use blocking=false while other work can continue, true when blocked, and options: [] for open-ended questions.\n\nShow results instead of describing where they are: link them in Markdown as [Title](app:<name>), [Title](workflow:<exportName>), [Title](file:<path>) or a web URL, and open the one that matters with open_surface. Use update_todo_list to show progress on multi-step work.`
    : "";
  return `# Work

This conversation runs inside Work, the person's desktop workspace: browser tabs, documents, terminals, apps and other chats share one window with this chat. Each turn's workspace context says what is on their screen right now. "This", "here", "this page", and questions that name nothing are almost always about what they are looking at: answer about that first, and turn to the project folder only when the question is about the project.${tools}

Keep work on this computer unless the person asks to share, publish or propose it. Connectors are managed in Work's Settings; if your harness reports that an MCP server or plugin needs authorization, that is a host notice: mention it only when the person asks about that connector or wants to use it.`;
}

function coordinationNote(strategy: AgentCoordinationStrategy): string {
  const rule =
    strategy === "isolation-required"
      ? " This agent must not share a checkout with another active chat: use a worktree or wait."
      : strategy === "isolate-on-contention"
        ? " Prefer a worktree when another active chat is likely to touch the same files."
        : "";
  return `Other chats may be working in this project at the same time; the turn context lists them. Before editing, check whether one is changing the same files, and coordinate or wait (see the desktop-workspace skill).${rule} A worktree you made with git is yours to remove, with its branch, once its pull request has merged and you need it no longer; never one with uncommitted changes, or one the person or another chat works in.`;
}

/** Other active chats in the project, as observed status data. */
export function formatProjectSessionsContext(
  peers: ProjectSessionContext[],
): string {
  if (peers.length === 0) return "";
  const lines = ["Other active chats in this project:"];
  for (const peer of peers.slice(0, 8)) {
    const title = oneLine(peer.title || peer.task || "Untitled chat");
    const where =
      peer.checkout.kind === "primary"
        ? ""
        : `, in a separate worktree${
            peer.checkout.branch ? ` (${oneLine(peer.checkout.branch)})` : ""
          }${peer.checkout.available ? "" : " whose folder is unavailable"}`;
    const doing = peer.activity ?? (peer.task !== title ? peer.task : null);
    lines.push(
      `- "${title}" (${peer.running ? "working now" : "idle"}${where})${
        doing ? `: ${oneLine(doing)}` : ""
      }`,
    );
  }
  if (peers.length > 8) lines.push(`- …and ${peers.length - 8} more`);
  return lines.join("\n");
}

function oneLine(value: string, limit = 160): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

const MAX_OTHER_TABS = 16;
const GLANCE_CHARS = 1500;
const GLANCE_TIMEOUT_MS = 800;

interface OverviewTab {
  key?: string;
  kind?: string;
  active?: boolean;
  title?: string;
  url?: string;
  filePath?: string;
  name?: string;
  running?: boolean;
  busy?: boolean;
  agentControlled?: boolean;
  /** Chip-only surface: no workspace tab until shown. */
  background?: boolean;
  selection?: { text?: string; startLine?: number; endLine?: number };
}

interface OverviewChat {
  key?: string;
  title?: string;
  state?: string;
  sessionId?: string | null;
}

interface Screen {
  /** What the person is looking at, besides this chat. */
  focus?: OverviewTab;
  /** How this chat sits relative to the focus. */
  chat: "floating" | "minimized" | "tab" | "split" | "elsewhere";
  /** The other half of a split, when there is one. */
  beside?: OverviewTab;
  others: OverviewTab[];
  moreTabs: number;
}

/**
 * Interprets the renderer's overview for one chat: which surface the person
 * is looking at, and where this chat sits relative to it.
 */
export function describeScreen(
  overview: unknown,
  ownSessionId?: string,
): Screen | undefined {
  const data = overview as {
    tabs?: OverviewTab[];
    chats?: OverviewChat[];
    /** The tiled panes: a tree of splits whose leaves name tabs. */
    split?: unknown;
    previousTabKey?: string | null;
  };
  if (!data || !Array.isArray(data.tabs)) return undefined;
  const tabs = data.tabs;
  const own = (data.chats ?? []).find(
    (chat) => ownSessionId && chat.sessionId === ownSessionId,
  );
  const byKey = new Map(tabs.map((tab) => [tab.key, tab]));
  const active = tabs.find((tab) => tab.active);
  const splitKeys = splitPaneKeys(data.split);
  // Of several panes, the one beside a pane is its reading-order neighbor.
  const besidePane = (key: string) => {
    const index = splitKeys.indexOf(key);
    return splitKeys[index > 0 ? index - 1 : index + 1];
  };
  let focus = active;
  let chat: Screen["chat"] = "elsewhere";
  let beside: OverviewTab | undefined;
  if (own?.state === "partial") chat = "floating";
  else if (own?.state === "min") chat = "minimized";
  if (own?.key && active?.key === own.key) {
    // The chat is the front tab: "this" is the other half of a split, or
    // what they looked at just before opening the chat.
    const partner = splitKeys.includes(own.key)
      ? besidePane(own.key)
      : undefined;
    chat = partner ? "split" : "tab";
    focus =
      byKey.get(partner) ??
      (data.previousTabKey ? byKey.get(data.previousTabKey) : undefined);
  } else if (active?.key && splitKeys.includes(active.key)) {
    if (own?.key && splitKeys.includes(own.key)) chat = "split";
    else {
      const partnerKey = besidePane(active.key);
      beside = partnerKey ? byKey.get(partnerKey) : undefined;
    }
  }
  const shown = new Set([focus?.key, beside?.key, own?.key]);
  const rest = tabs.filter((tab) => !shown.has(tab.key));
  return {
    ...(focus ? { focus } : {}),
    chat,
    ...(beside ? { beside } : {}),
    others: rest.slice(0, MAX_OTHER_TABS),
    moreTabs: Math.max(0, rest.length - MAX_OTHER_TABS),
  };
}

/** Pane keys in reading order, from a split tree (or the former two-pane split). */
function splitPaneKeys(split: unknown, depth = 0): string[] {
  if (!split || typeof split !== "object" || depth > 64) return [];
  const node = split as Record<string, unknown>;
  if (typeof node.leftKey === "string" && typeof node.rightKey === "string")
    return [node.leftKey, node.rightKey];
  if (typeof node.key === "string") return [node.key];
  return [
    ...splitPaneKeys(node.first, depth + 1),
    ...splitPaneKeys(node.second, depth + 1),
  ];
}

interface Glance {
  title?: string;
  description?: string;
  selection?: string;
  text?: string;
}

/** A passive look inside the focused surface, bounded in time and size. */
async function glanceAt(
  bridge: WorkspaceBridge,
  projectId: string,
  focus: OverviewTab | undefined,
): Promise<Glance | undefined> {
  if (!focus?.key) return undefined;
  if (focus.kind === "editor" && focus.selection?.text) {
    return { selection: focus.selection.text.slice(0, GLANCE_CHARS) };
  }
  const look = async (): Promise<Glance | undefined> => {
    if (focus.kind === "browser") {
      return (await bridge.glanceBrowser(
        projectId,
        focus.key as string,
        GLANCE_CHARS,
      )) as Glance;
    }
    if (focus.kind === "terminal") {
      const read = (await bridge.readTab(projectId, focus.key as string)) as {
        output?: string;
      };
      const output = (read?.output ?? "").trimEnd();
      return output ? { text: output.slice(-GLANCE_CHARS) } : undefined;
    }
    return undefined;
  };
  try {
    return await Promise.race([
      look(),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), GLANCE_TIMEOUT_MS).unref?.(),
      ),
    ]);
  } catch {
    return undefined;
  }
}

function describeTab(tab: OverviewTab): string {
  const kind =
    tab.kind === "browser"
      ? "web page"
      : tab.kind === "editor"
        ? "file"
        : (tab.kind ?? "tab");
  const label = tab.title || tab.filePath || tab.name || tab.url || kind;
  const marks = [
    tab.kind === "browser" && tab.url && tab.url !== label ? tab.url : "",
    tab.kind === "editor" && tab.filePath && tab.filePath !== label
      ? tab.filePath
      : "",
    tab.kind === "terminal" && tab.busy ? "running a command" : "",
    tab.agentControlled ? "agent-controlled" : "",
    tab.background ? "not open as a tab" : "",
  ].filter(Boolean);
  return `${kind} "${oneLine(label, 120)}"${
    marks.length > 0 ? ` (${marks.join(", ")})` : ""
  } [${tab.key ?? ""}]`;
}

/** Model-facing rendering of the screen: the focus first, in detail. */
export function formatScreen(screen: Screen, look?: Glance): string {
  const lines: string[] = [];
  if (screen.focus) {
    lines.push(`The person is looking at: ${describeTab(screen.focus)}`);
    if (look?.description) lines.push(`Description: ${look.description}`);
    const selection =
      look?.selection ??
      (screen.focus.kind === "editor" ? screen.focus.selection?.text : "");
    if (selection) {
      const range =
        screen.focus.kind === "editor" && screen.focus.selection?.startLine
          ? ` (lines ${screen.focus.selection.startLine}-${screen.focus.selection.endLine})`
          : "";
      lines.push(`Selected${range}:`, fence(selection));
    }
    if (look?.text) {
      lines.push(
        screen.focus.kind === "terminal"
          ? "Latest output:"
          : "Start of the page:",
        fence(look.text),
      );
    }
  } else {
    lines.push(
      "The person is looking at this chat; nothing else is on screen.",
    );
  }
  if (screen.beside) {
    lines.push(`Beside it, in a split: ${describeTab(screen.beside)}`);
  }
  if (screen.focus)
    lines.push(
      {
        floating: "This chat floats over that view.",
        minimized: "This chat is minimized over that view.",
        tab: "This chat fills the window; the view above is what they looked at just before opening it.",
        split: "This chat is open beside that view.",
        elsewhere: "This chat is open in the workspace.",
      }[screen.chat],
    );
  if (screen.others.length > 0) {
    lines.push(
      "Other open tabs:",
      ...screen.others.map((tab) => `- ${describeTab(tab)}`),
    );
    if (screen.moreTabs > 0) lines.push(`- …and ${screen.moreTabs} more`);
  }
  return lines.join("\n");
}

function fence(text: string): string {
  const body = text.trim();
  const ticks = body.includes("```") ? "````" : "```";
  return `${ticks}\n${body}\n${ticks}`;
}
