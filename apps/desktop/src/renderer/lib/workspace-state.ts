import type { BrowserHistory } from "../../shared/browser-history.js";
import type { TerminalChat } from "../../shared/terminal.js";
import {
  hasPane,
  normalizePaneTree,
  type PaneSide,
  paneAfterClose,
  paneAnchor,
  paneKeys,
  prunePanes,
  removePane,
  replacePaneKey,
  tilePane,
} from "./pane-tree.js";
import { resolveWorkspaceLayout, type SplitView } from "./workspace-layout.js";
import type { ChatDockEntry } from "./workspace-types.js";
import { tabKey, type WorkspaceTab } from "./workspace-types.js";

export interface BrowserEntry {
  localId: string;
  /** Session/profile the page lives in — fixed at tab creation. */
  profileId: string;
  initialUrl: string;
  url: string;
  title: string;
  /** A name chosen for this tab, independent of the page title. */
  label?: string;
  faviconUrl: string | null;
  /** Chat this tab is attached to (among its chips), if any. */
  chatLocalId?: string;
  /** An agent is driving this page; user interaction waits on Take over. */
  agentControlled?: boolean;
  /** Attached surface kept alive as a chip without occupying a tab. */
  background?: boolean;
  /** Back and forward list, so a reopened or restored tab can go back. */
  history?: BrowserHistory;
  /**
   * The page lives in the profile's incognito session (ADR 0303): it
   * records no history and does not outlive the app.
   */
  incognito?: boolean;
}

export interface TerminalEntry {
  localId: string;
  floatingTool?: "terminal";
  macroId?: string;
  initialCommand?: string;
  /** Shell title (OSC 0/2) — feeds the tab label. */
  title: string;
  /** Chat this tab is attached to (among its chips), if any. */
  chatLocalId?: string;
  /** Attached to an agent-owned PTY session instead of spawning one. */
  attachSessionId?: string;
  /**
   * The chat whose workspace a new or reopened shell uses.
   */
  chat?: TerminalChat;
  /** PTY session backing this tab (agents read terminals through it). */
  ptySessionId?: string;
  /**
   * Reopened tab (Cmd+Shift+T): the closed session whose scrollback
   * replays above the fresh shell.
   */
  restoreSessionId?: string;
  /**
   * A shell still running that this tab takes over: its project moved here
   * from another window (lib/project-move.ts). One that ended meanwhile
   * starts fresh beneath its output instead.
   */
  adoptSessionId?: string;
  /** A foreground command is running right now (chip spinner). */
  busy?: boolean;
  /** The agent is driving this terminal; input waits on Take over. */
  agentControlled?: boolean;
  /**
   * The process behind it still runs. An agent terminal lives as long as
   * its command (ADR 0223): once it ended, a tab keeps its final output
   * until closed, and nothing brings it back.
   */
  running?: boolean;
  /**
   * Agent terminal without a workspace tab: the PTY runs and the chip
   * rides the chat's chips, but no tab appears and focus stays
   * put. Cleared when the user clicks the chip or the agent shows the
   * terminal via open_surface; closing the tab of a terminal attached to
   * a chat sets it back while its process runs. A background agent
   * terminal leaves the chat when its command ends.
   */
  background?: boolean;
}

export interface EditorEntry {
  line?: number;
  column?: number;
  navigation?: string;
  localId: string;
  /** Open file (project-relative), or null while the picker shows. */
  filePath: string | null;
  /** Unsaved draft in the tab — a dot on the tab icon. */
  dirty: boolean;
  /** Chat this tab is attached to (among its chips), if any. */
  chatLocalId?: string;
  /** Attached surface kept as a chip without occupying a tab. */
  background?: boolean;
}

/** Snapshot of a closed tab, enough to bring it back (Cmd+Shift+T). */
export type ClosedTab = (
  | {
      kind: "browser";
      url: string;
      title: string;
      label?: string;
      faviconUrl: string | null;
      profileId: string;
      chatLocalId?: string;
      history?: BrowserHistory;
      incognito?: boolean;
    }
  | {
      kind: "terminal";
      chatLocalId?: string;
      /** Dead PTY whose scrollback the reopened tab replays. */
      ptySessionId?: string;
      /** Reopening resolves this chat's current local or remote workspace. */
      chat?: TerminalChat;
      title?: string;
    }
  | { kind: "editor"; filePath: string | null; chatLocalId?: string }
  | { kind: "chat"; sessionId?: string; incognito?: boolean }
  | { kind: "screen"; tab: WorkspaceTab }
) & {
  /** A pane beside this tab when it was tiled, to re-tile it there. */
  splitPartnerKey?: string;
  /** Its side of that pane. */
  splitSide?: PaneSide;
};

export const CLOSED_TABS_KEPT = 10;

/** The split with only the panes `keep` accepts, or null once one is left. */
function keepSplit(
  split: SplitView | null,
  keep: (key: string) => boolean,
): SplitView | null {
  const pruned = prunePanes(split, keep);
  return pruned && "direction" in pruned ? pruned : null;
}

/** The split without one pane (a tab closing or leaving the tiling). */
export function splitWithout(
  split: SplitView | null,
  key: string,
): SplitView | null {
  return removePane(split, key);
}

export interface Workspace {
  tabs: WorkspaceTab[];
  activeTabKey?: string;
  /** A live surface over the active tab; expanding never remounts it. */
  floatingKey?: string;
  chats: ChatDockEntry[];
  activeChatId?: string;
  browsers: BrowserEntry[];
  terminals: TerminalEntry[];
  editors: EditorEntry[];
  split: SplitView | null;
  /**
   * The tiling set aside while its focused pane is zoomed (Ghostty's split
   * zoom), to come back on the next zoom. Not kept across launches.
   */
  zoomedSplit?: SplitView;
  /**
   * User-arranged strip order (drag to reorder). Keys not listed append
   * in their natural per-kind order; stale keys are ignored — only drag
   * mutations and explicit end placement write it.
   */
  tabOrder: string[];
  /**
   * Pinned tabs: first in the strip, in `tabOrder`'s order, shown by their
   * icon. Cmd+W and "Close unpinned tabs" leave them; they come back after
   * a restart, a pinned shell as a fresh one in its place.
   */
  pinnedTabKeys: string[];
  /**
   * Open tabs the person left, newest last: when the tab in front closes,
   * the newest one still open comes back to the front.
   */
  recentTabKeys: string[];
  /** Recently closed tabs, newest last (Cmd+Shift+T restores). */
  closedTabs: ClosedTab[];
}

export const newChatEntry = (
  mode: ChatDockEntry["mode"],
  opts?: {
    incognito?: boolean;
    worktree?: boolean;
    agentId?: string;
    terminal?: boolean;
  },
): ChatDockEntry => ({
  localId: crypto.randomUUID(),
  mode,
  ...(opts?.incognito ? { incognito: true } : {}),
  ...(opts?.worktree ? { worktree: true } : {}),
  ...(opts?.agentId ? { agentId: opts.agentId } : {}),
  ...(opts?.terminal ? { terminal: true } : {}),
});

// A fresh project workspace greets the user with a palette "New Tab" —
// same surface as Cmd+T; closing everything later (zero tabs) is fine.
export const emptyWorkspace = (): Workspace => {
  const tab: WorkspaceTab = {
    kind: "palette",
    name: crypto.randomUUID(),
    label: "New Tab",
  };
  return {
    tabs: [tab],
    chats: [],
    activeTabKey: tabKey(tab),
    browsers: [],
    terminals: [],
    editors: [],
    split: null,
    tabOrder: [],
    pinnedTabKeys: [],
    recentTabKeys: [],
    closedTabs: [],
  };
};

/**
 * Profile-local, non-persisted browser surface used before a first project
 * exists. Remote sign-in still belongs in the app, even though there is not
 * yet a project workspace to own its temporary tab.
 */
export const emptyUtilityWorkspace = (): Workspace => ({
  tabs: [],
  chats: [],
  browsers: [],
  terminals: [],
  editors: [],
  split: null,
  tabOrder: [],
  pinnedTabKeys: [],
  recentTabKeys: [],
  closedTabs: [],
});

export const chatTabKey = (localId: string) => `chat:${localId}`;
export const browserTabKey = (localId: string) => `browser:${localId}`;
export const terminalTabKey = (localId: string) => `terminal:${localId}`;
export const editorTabKey = (localId: string) => `editor:${localId}`;

/** A shell of the person's own, pinned: it opens again after a restart. */
const pinnedShell = (ws: Workspace, terminal: TerminalEntry) =>
  ws.pinnedTabKeys.includes(terminalTabKey(terminal.localId)) &&
  !terminal.attachSessionId &&
  !terminal.chatLocalId &&
  !terminal.chat?.remote;

/**
 * The restart-surviving projection of a workspace, persisted per project
 * (desktop.workspace_states) so a relaunch lands where the user left off.
 * Dropped because they cannot survive: terminals (the PTY dies with the
 * app), sessionless chats (nothing to reopen), unsent composer state,
 * agent-setup tabs (they re-open themselves), and mcpapp tabs (their tool
 * results are runtime data), and incognito pages (ADR 0303: they end with
 * the app). A pinned shell of the person's own comes back as a fresh one in
 * its place (ADR 0318). Editor tabs lose unsaved buffers; browser
 * tabs reopen on their last URL. Workflow tabs retain their draft source and
 * baseline so returning to a project can detect external conflicts.
 *
 * `moving`: the project is moving to a window of its own while the app runs
 * (lib/project-move.ts), so what lives on in the main process goes with it:
 * its shells (taken over there, `adoptSessionId`) and its chats not sent
 * yet (their drafts wait in the main process).
 */
export const serializeWorkspace = (
  ws: Workspace,
  { moving = false }: { moving?: boolean } = {},
): Workspace => {
  const chats = ws.chats
    .filter((chat) => moving || chat.sessionId)
    .map(
      ({
        pendingMessage: _pending,
        draftMessage: _draft,
        focusMessageId: _focus,
        terminalError: _terminalError,
        ...chat
      }) => chat,
    );
  const chatIds = new Set(chats.map((chat) => chat.localId));
  const chatRef = (id: string | undefined) =>
    id && chatIds.has(id) ? { chatLocalId: id } : {};
  // Incognito pages go with a moving project: the app, and their
  // session, are still running.
  const browsers = ws.browsers
    .filter((browser) => moving || !browser.incognito)
    .map((browser) => ({
      localId: browser.localId,
      profileId: browser.profileId,
      initialUrl: browser.url || browser.initialUrl,
      url: browser.url,
      title: browser.title,
      ...(browser.label ? { label: browser.label } : {}),
      faviconUrl: browser.faviconUrl,
      ...chatRef(browser.chatLocalId),
      ...(browser.background ? { background: true } : {}),
      ...(browser.history ? { history: browser.history } : {}),
      ...(browser.incognito ? { incognito: true } : {}),
    }));
  const editors = ws.editors.map((editor) => ({
    localId: editor.localId,
    filePath: editor.filePath,
    dirty: false,
    ...chatRef(editor.chatLocalId),
    ...(editor.background ? { background: true } : {}),
  }));
  // An agent's terminal is shared by every window; a shell on a remote
  // chat's server opens again there; a shell here is taken over.
  const terminals: TerminalEntry[] = moving
    ? ws.terminals.flatMap((terminal) => {
        const kept = terminal.attachSessionId
          ? { attachSessionId: terminal.attachSessionId }
          : terminal.chat?.remote
            ? {
                // Its shell ends with the old window; what it printed
                // shows above the new one.
                ...(terminal.ptySessionId
                  ? { restoreSessionId: terminal.ptySessionId }
                  : {}),
              }
            : terminal.ptySessionId
              ? {
                  adoptSessionId: terminal.ptySessionId,
                  // Closing the tab before it is taken over ends it.
                  ptySessionId: terminal.ptySessionId,
                }
              : null;
        if (!kept) return [];
        return [
          {
            localId: terminal.localId,
            title: terminal.title,
            ...chatRef(terminal.chatLocalId),
            ...(terminal.chat ? { chat: terminal.chat } : {}),
            ...kept,
            ...(terminal.background ? { background: true } : {}),
          },
        ];
      })
    : ws.terminals.flatMap((terminal) =>
        pinnedShell(ws, terminal)
          ? [
              {
                localId: terminal.localId,
                title: terminal.title,
                ...(terminal.chat ? { chat: terminal.chat } : {}),
              },
            ]
          : [],
      );
  const tabs = ws.tabs
    .filter((tab) => tab.kind !== "agent-setup" && tab.kind !== "mcpapp")
    // A New Tab's input is not restored, so neither is its typed mark.
    .map((tab) =>
      tab.kind === "palette"
        ? { kind: tab.kind, name: tab.name, label: tab.label }
        : tab,
    );
  const keys = new Set([
    ...tabs.map(tabKey),
    ...chats
      .filter((chat) => chat.mode === "tab")
      .map((chat) => chatTabKey(chat.localId)),
    ...browsers
      .filter((browser) => !browser.background)
      .map((browser) => browserTabKey(browser.localId)),
    ...editors
      .filter((editor) => !editor.background)
      .map((editor) => editorTabKey(editor.localId)),
    ...terminals
      .filter((terminal) => !terminal.background)
      .map((terminal) => terminalTabKey(terminal.localId)),
  ]);
  return {
    tabs,
    ...(ws.activeTabKey && keys.has(ws.activeTabKey)
      ? { activeTabKey: ws.activeTabKey }
      : {}),
    ...(ws.floatingKey && keys.has(ws.floatingKey)
      ? { floatingKey: ws.floatingKey }
      : {}),
    chats,
    ...(ws.activeChatId && chatIds.has(ws.activeChatId)
      ? { activeChatId: ws.activeChatId }
      : {}),
    browsers,
    terminals,
    editors,
    split: keepSplit(ws.split, (key) => keys.has(key)),
    tabOrder: ws.tabOrder.filter((key) => keys.has(key)),
    pinnedTabKeys: ws.pinnedTabKeys.filter((key) => keys.has(key)),
    recentTabKeys: ws.recentTabKeys.filter((key) => keys.has(key)),
    closedTabs: ws.closedTabs.filter(
      (record) =>
        record.kind !== "terminal" &&
        (moving || record.kind !== "browser" || !record.incognito),
    ),
  };
};

/**
 * Rebuild a Workspace from a persisted snapshot; null = start fresh.
 * `moved`: the snapshot is a project's old window handing it over
 * (serializeWorkspace's `moving`), the only kind that brings shells.
 */
export const hydrateWorkspace = (
  raw: unknown,
  { moved = false }: { moved?: boolean } = {},
): Workspace | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const snapshot = raw as Partial<Workspace>;
  const pinnedTabKeys = Array.isArray(snapshot.pinnedTabKeys)
    ? snapshot.pinnedTabKeys
    : [];
  const restored: Workspace = {
    tabs: Array.isArray(snapshot.tabs)
      ? snapshot.tabs.filter(
          (tab) => tab.kind !== "agent-setup" && tab.kind !== "mcpapp",
        )
      : [],
    chats: Array.isArray(snapshot.chats) ? snapshot.chats : [],
    // Only a moving project brings its incognito pages along.
    browsers: Array.isArray(snapshot.browsers)
      ? snapshot.browsers.filter((browser) => moved || !browser.incognito)
      : [],
    // A pinned shell starts again; only a moving project brings others.
    terminals: Array.isArray(snapshot.terminals)
      ? snapshot.terminals.filter((terminal) =>
          moved
            ? terminal.adoptSessionId ||
              terminal.attachSessionId ||
              terminal.chat?.remote
            : pinnedTabKeys.includes(terminalTabKey(terminal.localId)),
        )
      : [],
    editors: Array.isArray(snapshot.editors) ? snapshot.editors : [],
    split: normalizePaneTree(snapshot.split),
    tabOrder: Array.isArray(snapshot.tabOrder) ? snapshot.tabOrder : [],
    pinnedTabKeys,
    recentTabKeys: Array.isArray(snapshot.recentTabKeys)
      ? snapshot.recentTabKeys
      : [],
    closedTabs: Array.isArray(snapshot.closedTabs)
      ? snapshot.closedTabs.filter(
          (record) => moved || record.kind !== "browser" || !record.incognito,
        )
      : [],
    ...(typeof snapshot.activeTabKey === "string"
      ? { activeTabKey: snapshot.activeTabKey }
      : {}),
    ...(typeof snapshot.floatingKey === "string"
      ? { floatingKey: snapshot.floatingKey }
      : {}),
    ...(typeof snapshot.activeChatId === "string"
      ? { activeChatId: snapshot.activeChatId }
      : {}),
  };
  const ws = unpinClosed(releaseOrphanedSurfaces(restored));
  const anything =
    ws.tabs.length > 0 ||
    ws.chats.length > 0 ||
    ws.browsers.length > 0 ||
    ws.terminals.length > 0 ||
    ws.editors.length > 0;
  if (!anything) return null;
  if (!ws.activeTabKey && ws.tabs[0]) ws.activeTabKey = tabKey(ws.tabs[0]);
  return ws;
};

/**
 * Surface entries that own workspace tabs. Background attached surfaces
 * are excluded from every tab derivation while their resource and chip stay
 * alive. The chip is the durable handle; the tab is only one view of it.
 */
export const tabbedBrowsers = (ws: Workspace) =>
  ws.browsers.filter((browser) => !browser.background);

export const tabbedTerminals = (ws: Workspace) =>
  ws.terminals.filter((terminal) => !terminal.background);

export const tabbedEditors = (ws: Workspace) =>
  ws.editors.filter((editor) => !editor.background);

/** Rendering, read receipts, and activity cues agree about both split panes. */
export const workspaceLayout = (ws: Workspace) =>
  resolveWorkspaceLayout({
    ...ws,
    tabKeys: orderedTabKeys(ws, { includeCollapsed: true }),
  });
export const chatVisible = (ws: Workspace, chat: ChatDockEntry) =>
  chat.mode === "partial" ||
  (chat.mode === "tab" &&
    Boolean(workspaceLayout(ws).viewSlots[chatTabKey(chat.localId)]));

/** Expand the floating chat even when the tab behind it has focus. */
export const chatToExpand = (ws: Workspace) =>
  ws.chats.find((chat) => chat.mode === "partial") ??
  ws.chats.find((chat) => chat.localId === ws.activeChatId) ??
  ws.chats.at(-1);

/** Cmd+M only visits the floating dock, never a chat hosted in a tab. */
export const floatingChatToToggle = (ws: Workspace) => {
  const chats = ws.chats.filter(
    (chat) => chat.mode !== "tab" && !chat.parentLocalId,
  );
  return (
    chats.find((chat) => chat.mode === "partial") ??
    chats.find((chat) => chat.localId === ws.activeChatId) ??
    chats.at(-1)
  );
};

/** Tab keys attached to a chat, in per-kind order. */
export const attachedTabKeys = (ws: Workspace, chatLocalId: string) => [
  ...ws.tabs.filter((tab) => tab.chatLocalId === chatLocalId).map(tabKey),
  ...tabbedBrowsers(ws)
    .filter((browser) => browser.chatLocalId === chatLocalId)
    .map((browser) => browserTabKey(browser.localId)),
  ...tabbedTerminals(ws)
    .filter((terminal) => terminal.chatLocalId === chatLocalId)
    .map((terminal) => terminalTabKey(terminal.localId)),
  ...tabbedEditors(ws)
    .filter((editor) => editor.chatLocalId === chatLocalId)
    .map((editor) => editorTabKey(editor.localId)),
];

/** The chat a tab is under, if any. */
const tabOwner = (ws: Workspace, key: string): string | undefined => {
  const localId = key.slice(key.indexOf(":") + 1);
  if (key.startsWith("browser:"))
    return ws.browsers.find((entry) => entry.localId === localId)?.chatLocalId;
  if (key.startsWith("terminal:"))
    return ws.terminals.find((entry) => entry.localId === localId)?.chatLocalId;
  if (key.startsWith("editor:"))
    return ws.editors.find((entry) => entry.localId === localId)?.chatLocalId;
  return ws.tabs.find((tab) => tabKey(tab) === key)?.chatLocalId;
};

/**
 * Why a tab cannot be pinned, in a sentence; undefined when it can. A tab
 * under a chat leaves it to be pinned, unless what holds it there is an
 * agent's.
 */
export const pinBlocker = (ws: Workspace, key: string): string | undefined =>
  !key.startsWith("chat:") && tabOwner(ws, key) !== undefined
    ? attachBlocker(ws, key, null)
    : undefined;

/**
 * How much a close takes along. Without one it is the tab alone, and a folded
 * chat with what is hidden behind it. A tab's menu asks for the others.
 */
export type TabCloseScope = "chat-tabs" | "chat-and-tabs" | "all";

/** The tabs a close takes, each chat after the tabs it holds. */
export function closingTabKeys(
  ws: Workspace,
  key: string,
  scope?: TabCloseScope,
): string[] {
  if (scope === "all") {
    // Pinned tabs stay; a pinned chat's tabs go back to its chips.
    const keys = orderedTabKeys(ws, { includeCollapsed: true }).filter(
      (candidate) => !ws.pinnedTabKeys.includes(candidate),
    );
    const isChat = (candidate: string) => candidate.startsWith("chat:");
    return [
      ...keys.filter((candidate) => !isChat(candidate)),
      ...keys.filter(isChat),
    ];
  }
  const chat = key.startsWith("chat:")
    ? ws.chats.find((chat) => chatTabKey(chat.localId) === key)
    : undefined;
  const attached =
    chat?.mode === "tab" ? attachedTabKeys(ws, chat.localId) : [];
  if (scope === "chat-tabs") return attached;
  return scope === "chat-and-tabs" || chat?.surfacesCollapsed
    ? [...attached, key]
    : [key];
}

/**
 * Of a close's tabs, those whose chat closes with them: they go for good. A
 * tab whose chat stays only goes back to that chat's chips.
 */
export const tabsLeavingWithChat = (
  ws: Workspace,
  keys: readonly string[],
): ReadonlySet<string> =>
  new Set(
    ws.chats
      .filter((chat) => keys.includes(chatTabKey(chat.localId)))
      .flatMap((chat) => attachedTabKeys(ws, chat.localId)),
  );

/**
 * Why a tab cannot move into a tab chat (or, with null, out of its chat),
 * in a sentence; undefined when it can. What an agent is using stays with
 * its chat.
 */
export const attachBlocker = (
  ws: Workspace,
  key: string,
  chatLocalId: string | null,
): string | undefined => {
  if (key.startsWith("chat:")) return "A chat can't go inside another chat.";
  if (
    chatLocalId &&
    !ws.chats.some(
      (chat) => chat.localId === chatLocalId && chat.mode === "tab",
    )
  )
    return "Only a chat open as a tab holds tabs.";
  const localId = key.slice(key.indexOf(":") + 1);
  if (key.startsWith("browser:")) {
    const browser = ws.browsers.find((entry) => entry.localId === localId);
    if (!browser) return "That tab is closed.";
    if (browser.agentControlled)
      return "An agent is using this page. Take it over first.";
    return undefined;
  }
  if (key.startsWith("terminal:")) {
    const terminal = ws.terminals.find((entry) => entry.localId === localId);
    if (!terminal) return "That tab is closed.";
    if (terminal.attachSessionId || terminal.chat?.remote)
      return "This terminal belongs to its chat.";
    return undefined;
  }
  if (key.startsWith("editor:"))
    return ws.editors.some((entry) => entry.localId === localId)
      ? undefined
      : "That tab is closed.";
  return ws.tabs.some((tab) => tabKey(tab) === key)
    ? undefined
    : "That tab is closed.";
};

/**
 * Tab-strip order, the single source for the strip AND keyboard cycling:
 * `tabOrder` (drag-arranged) first, unknown keys appended in per-kind
 * order, pinned tabs ahead of the rest — then tabs attached to a tab-mode chat are pulled out and
 * clustered right after their chat (the group), unless collapsed.
 */
export const orderedTabKeys = (
  ws: Workspace,
  opts?: { includeCollapsed?: boolean },
): string[] => {
  const tabChats = ws.chats.filter((chat) => chat.mode === "tab");
  const tabChatIds = new Set(tabChats.map((chat) => chat.localId));
  const grouped = new Set(
    tabChats.flatMap((chat) => attachedTabKeys(ws, chat.localId)),
  );
  const natural = [
    ...ws.tabs.map(tabKey),
    ...tabbedBrowsers(ws).map((browser) => browserTabKey(browser.localId)),
    ...tabbedTerminals(ws).map((terminal) => terminalTabKey(terminal.localId)),
    ...tabbedEditors(ws).map((editor) => editorTabKey(editor.localId)),
    ...tabChats.map((chat) => chatTabKey(chat.localId)),
  ];
  const naturalSet = new Set(natural);
  const arranged = [
    ...ws.tabOrder.filter((key) => naturalSet.has(key)),
    ...natural.filter((key) => !ws.tabOrder.includes(key)),
  ];
  // Pinned tabs lead, each pinned chat with its group.
  const pinned = new Set(ws.pinnedTabKeys);
  const order = [
    ...arranged.filter((key) => pinned.has(key)),
    ...arranged.filter((key) => !pinned.has(key)),
  ];
  const result: string[] = [];
  for (const key of order) {
    if (grouped.has(key)) continue; // clustered after its chat below
    result.push(key);
    if (!key.startsWith("chat:")) continue;
    const chatId = key.slice("chat:".length);
    if (!tabChatIds.has(chatId)) continue;
    const chat = ws.chats.find((candidate) => candidate.localId === chatId);
    if (!chat?.surfacesCollapsed || opts?.includeCollapsed) {
      result.push(...attachedTabKeys(ws, chatId));
    }
  }
  return result;
};

/**
 * The tab in front once `closedKey` leaves: its split partner, else the
 * newest tab the person left that is still shown, else the strip's last.
 */
export const nextActiveTabKey = (
  ws: Workspace,
  closedKey: string,
  chats: ChatDockEntry[],
): string | undefined => {
  const keys = [
    ...ws.tabs.map(tabKey),
    ...tabbedBrowsers(ws).map((browser) => browserTabKey(browser.localId)),
    ...tabbedTerminals(ws).map((terminal) => terminalTabKey(terminal.localId)),
    ...tabbedEditors(ws).map((editor) => editorTabKey(editor.localId)),
    ...chats
      .filter((chat) => chat.mode === "tab")
      .map((chat) => chatTabKey(chat.localId)),
  ].filter((key) => key !== closedKey);
  // Closing one pane of a split lands on its partner, not the last tab.
  const partner = paneAfterClose(ws.split, closedKey);
  if (partner && keys.includes(partner)) return partner;
  // Otherwise back to the tab the person was on before this one, unless a
  // folded group hides it now.
  const shown = new Set(orderedTabKeys({ ...ws, chats }));
  for (let index = ws.recentTabKeys.length - 1; index >= 0; index -= 1) {
    const recent = ws.recentTabKeys[index];
    if (recent && keys.includes(recent) && shown.has(recent)) return recent;
  }
  return keys.at(-1);
};

export type WorkspaceEvent =
  | {
      type: "close";
      key: string;
      force?: boolean;
      discardDraft?: boolean;
      scope?: TabCloseScope;
    }
  | { type: "reopen"; localId: string }
  /** The focused pane alone, or its tiling back (Ghostty's split zoom). */
  | { type: "zoom-pane" }
  /** A New Tab; with a side, beside the focused pane, splitting it. */
  | { type: "new-palette"; name: string; side?: PaneSide }
  | { type: "select"; key: string }
  | { type: "focus"; key: string }
  | { type: "side"; key: string; previous?: string; side?: PaneSide }
  | { type: "float"; key: string; previous?: string }
  | { type: "toggle-chat"; localId: string }
  | { type: "reveal-chat"; localId: string }
  | { type: "cycle-chat"; direction: -1 | 1; exclude?: readonly string[] }
  | { type: "reorder"; key: string; beforeKey: string | null }
  /** Pin a tab to the strip's start (leaving its chat), or unpin it. */
  | { type: "pin"; key: string; pinned: boolean }
  /** A tab joins a tab chat's group (or, with null, leaves its chat). */
  | {
      type: "attach";
      key: string;
      chatLocalId: string | null;
      beforeKey: string | null;
    }
  | { type: "finish-expansion"; key: string; split: SplitView }
  | { type: "dismiss-floating"; key?: string }
  /** The person takes this attachment's keys, or starts anew after it ended. */
  | {
      type: "terminal-take-control";
      localId: string;
      sessionId: string;
      running: boolean;
    }
  | TerminalEvent;

/** News from the PTY behind a terminal: a command runs in it, or it ended. */
export type TerminalEvent =
  | { type: "terminal-busy"; sessionId: string; busy: boolean }
  | { type: "terminal-ended"; sessionId: string };

/** The workspace's terminals backed by this PTY session. */
const backedBy = (terminal: TerminalEntry, sessionId: string) =>
  terminal.attachSessionId === sessionId || terminal.ptySessionId === sessionId;

/** A retained agent chip becomes a view without creating a second native resource. */
function materializeSurface(ws: Workspace, key: string): Workspace {
  const localId = key.slice(key.indexOf(":") + 1);
  if (key.startsWith("app:") && !ws.tabs.some((tab) => tabKey(tab) === key))
    return { ...ws, tabs: [...ws.tabs, { kind: "app", name: localId }] };
  if (
    key.startsWith("artifact:") &&
    !ws.tabs.some((tab) => tabKey(tab) === key)
  )
    return { ...ws, tabs: [...ws.tabs, { kind: "artifact", name: localId }] };
  if (key.startsWith("browser:"))
    return {
      ...ws,
      browsers: ws.browsers.map((item) =>
        item.localId === localId ? { ...item, background: false } : item,
      ),
    };
  if (key.startsWith("editor:"))
    return {
      ...ws,
      editors: ws.editors.map((item) =>
        item.localId === localId ? { ...item, background: false } : item,
      ),
    };
  if (key.startsWith("terminal:"))
    return {
      ...ws,
      terminals: ws.terminals.map((item) =>
        item.localId === localId ? { ...item, background: false } : item,
      ),
    };
  return ws;
}

/**
 * A New Tab in a split is that pane's: what it opens takes its place there
 * (ADR 0385), however the opening placed it. Openers that show their tab
 * alone leave the split behind; this puts it back, the tab in the pane.
 */
function takeNewTabsPane(previous: Workspace, changed: Workspace): Workspace {
  const from = previous.activeTabKey;
  const to = changed.activeTabKey;
  if (!from || !to || from === to || !previous.split) return changed;
  if (!hasPane(previous.split, from) || hasPane(previous.split, to))
    return changed;
  if (changed.split && hasPane(changed.split, to)) return changed;
  if (changed.floatingKey === to) return changed;
  const newTab = previous.tabs.some(
    (tab) => tab.kind === "palette" && tabKey(tab) === from,
  );
  if (!newTab) return changed;
  return { ...changed, split: replacePaneKey(previous.split, from, to) };
}

/**
 * An untyped New Tab is a way to somewhere, not a place: once something else
 * is shown in its place, it closes, so empty New Tabs do not pile up. One
 * still on screen (the other side of a split took focus) stays, and so does
 * one holding typed input.
 */
function closeLeftNewTabs(previous: Workspace, updated: Workspace): Workspace {
  // A zoomed tiling's panes are still in place, only set aside.
  const shown = (ws: Workspace): Record<string, unknown> => ({
    ...Object.fromEntries(
      paneKeys(ws.zoomedSplit ?? null).map((key) => [key, true]),
    ),
    ...workspaceLayout(ws).viewSlots,
  });
  const before = shown(previous);
  const after = shown(updated);
  const left = new Set(
    updated.tabs
      .filter(
        (tab) =>
          tab.kind === "palette" &&
          !tab.typed &&
          before[tabKey(tab)] &&
          !after[tabKey(tab)],
      )
      .map(tabKey),
  );
  if (left.size === 0) return updated;
  return {
    ...updated,
    tabs: updated.tabs.filter((tab) => !left.has(tabKey(tab))),
    tabOrder: updated.tabOrder.filter((key) => !left.has(key)),
  };
}

/**
 * A closed tab's pin goes with it, so a tab opened later under the same key
 * (Settings, a workflow) is not pinned. A chat keeps its pin while it floats.
 */
function unpinClosed(ws: Workspace): Workspace {
  if (ws.pinnedTabKeys.length === 0) return ws;
  const live = new Set([
    ...ws.tabs.map(tabKey),
    ...ws.browsers.map((browser) => browserTabKey(browser.localId)),
    ...ws.terminals.map((terminal) => terminalTabKey(terminal.localId)),
    ...ws.editors.map((editor) => editorTabKey(editor.localId)),
    ...ws.chats.map((chat) => chatTabKey(chat.localId)),
  ]);
  const pinnedTabKeys = ws.pinnedTabKeys.filter((key) => live.has(key));
  return pinnedTabKeys.length === ws.pinnedTabKeys.length
    ? ws
    : { ...ws, pinnedTabKeys };
}

/**
 * The New Tab in front of `ws`, if that is what the person is looking at:
 * not behind a floating surface.
 */
export const newTabInFront = (ws: Workspace): WorkspaceTab | undefined =>
  ws.floatingKey
    ? undefined
    : ws.tabs.find(
        (tab) => tab.kind === "palette" && tabKey(tab) === ws.activeTabKey,
      );

/**
 * A chat asked for while a New Tab is in front opens in that tab: it takes
 * the New Tab's place in the strip and in a split, and the New Tab closes,
 * typed or not, since it was the way to the chat. `ws` already holds the
 * chat (`chatKey`); `previous` is the workspace it was asked for from.
 */
export function openChatInNewTab(
  previous: Workspace,
  ws: Workspace,
  chatKey: string,
): Workspace {
  const newTab = newTabInFront(previous);
  if (!newTab) return ws;
  const key = tabKey(newTab);
  const replace = (candidate: string) =>
    candidate === key ? chatKey : candidate;
  return {
    ...ws,
    tabs: ws.tabs.filter((tab) => tabKey(tab) !== key),
    tabOrder: orderedTabKeys(previous, { includeCollapsed: true }).map(replace),
    split: replacePaneKey(ws.split, key, chatKey),
    activeTabKey: chatKey,
  };
}

/**
 * A chip-only surface has no way back once its chat goes away. Release open
 * tabs from that chat, and keep dirty editors open so their buffers survive.
 */
function releaseOrphanedSurfaces(ws: Workspace): Workspace {
  const liveChats = new Set(ws.chats.map((chat) => chat.localId));
  const orphaned = (entry: { background?: boolean; chatLocalId?: string }) =>
    entry.chatLocalId
      ? !liveChats.has(entry.chatLocalId)
      : entry.background === true;
  const release = <T extends { background?: boolean; chatLocalId?: string }>(
    entries: T[],
    keepHidden?: (entry: T) => boolean,
  ): T[] =>
    entries.some(orphaned)
      ? entries.flatMap((entry) => {
          if (!orphaned(entry)) return [entry];
          if (entry.background && !keepHidden?.(entry)) return [];
          return [{ ...entry, background: undefined, chatLocalId: undefined }];
        })
      : entries;

  const browsers = release(ws.browsers);
  const terminals = release(ws.terminals);
  const editors = release(ws.editors, (editor) => editor.dirty);
  return browsers === ws.browsers &&
    terminals === ws.terminals &&
    editors === ws.editors
    ? ws
    : { ...ws, browsers, terminals, editors };
}

/** All workspace mutations pass this boundary, including resource creation/close. */
export function reconcileWorkspace(
  previous: Workspace,
  changed: Workspace,
): Workspace {
  if (previous === changed) return previous;
  const updated = unpinClosed(
    releaseOrphanedSurfaces(
      closeLeftNewTabs(previous, takeNewTabsPane(previous, changed)),
    ),
  );
  const keys = orderedTabKeys(updated, { includeCollapsed: true });
  const floatingKey =
    updated.floatingKey &&
    updated.floatingKey !== updated.activeTabKey &&
    keys.includes(updated.floatingKey) &&
    !(
      updated.activeTabKey !== previous.activeTabKey &&
      updated.floatingKey === previous.floatingKey
    )
      ? updated.floatingKey
      : undefined;
  const layout = resolveWorkspaceLayout({
    ...updated,
    floatingKey,
    tabKeys: keys,
  });
  const activeTabKey =
    updated.activeTabKey && keys.includes(updated.activeTabKey)
      ? updated.activeTabKey
      : undefined;
  const recentTabKeys = leftTabs(previous, updated, activeTabKey, keys);
  // A zoom ends once focus leaves its tiling or another tiling shows.
  const zoomedSplit =
    updated.zoomedSplit &&
    !layout.split &&
    activeTabKey &&
    hasPane(updated.zoomedSplit, activeTabKey)
      ? updated.zoomedSplit
      : undefined;
  if (
    floatingKey === updated.floatingKey &&
    layout.split === updated.split &&
    activeTabKey === updated.activeTabKey &&
    recentTabKeys === updated.recentTabKeys &&
    zoomedSplit === updated.zoomedSplit
  )
    return updated;
  const { zoomedSplit: _set, ...rest } = updated;
  return {
    ...rest,
    floatingKey,
    split: layout.split,
    activeTabKey,
    recentTabKeys,
    ...(zoomedSplit ? { zoomedSplit } : {}),
  };
}

/**
 * The tab that was in front, once another takes its place, becomes the
 * newest tab left; tabs since closed, and the one in front, drop out.
 */
function leftTabs(
  previous: Workspace,
  updated: Workspace,
  activeTabKey: string | undefined,
  keys: readonly string[],
): string[] {
  const left = previous.activeTabKey;
  const visited =
    left && left !== activeTabKey
      ? [...updated.recentTabKeys.filter((key) => key !== left), left]
      : updated.recentTabKeys;
  const open = new Set(keys);
  const kept = visited.filter((key) => key !== activeTabKey && open.has(key));
  return kept.length === updated.recentTabKeys.length &&
    kept.every((key, index) => key === updated.recentTabKeys[index])
    ? updated.recentTabKeys
    : kept;
}

/** Pure navigation. IO, permission prompts and motion scheduling stay in the host. */
export function transitionWorkspace(
  ws: Workspace,
  event: WorkspaceEvent,
): Workspace {
  return reconcileWorkspace(ws, applyWorkspaceEvent(ws, event));
}

/** The strip's order with a tab moved before another (null: to the end). */
function tabOrderWith(ws: Workspace, key: string, beforeKey: string | null) {
  const order = orderedTabKeys(ws, { includeCollapsed: true }).filter(
    (candidate) => candidate !== key,
  );
  const at = beforeKey ? order.indexOf(beforeKey) : -1;
  if (at === -1) order.push(key);
  else order.splice(at, 0, key);
  return order;
}

function applyWorkspaceEvent(
  original: Workspace,
  event: WorkspaceEvent,
): Workspace {
  const ws =
    event.type === "focus" || event.type === "side" || event.type === "float"
      ? materializeSurface(original, event.key)
      : original;
  switch (event.type) {
    case "zoom-pane": {
      const active = ws.activeTabKey;
      if (!active) return ws;
      if (ws.split && hasPane(ws.split, active))
        return { ...ws, split: null, zoomedSplit: ws.split };
      if (ws.zoomedSplit && hasPane(ws.zoomedSplit, active)) {
        const { zoomedSplit, ...rest } = ws;
        return { ...rest, floatingKey: undefined, split: zoomedSplit };
      }
      return ws;
    }
    case "new-palette": {
      const anchor = event.side ? ws.activeTabKey : undefined;
      // Beside a pane it is always a fresh one: the unused New Tab may be
      // that pane.
      const existing = anchor
        ? undefined
        : ws.tabs.find(
            (candidate) => candidate.kind === "palette" && !candidate.typed,
          );
      const tab: WorkspaceTab = existing
        ? { ...existing, chatLocalId: undefined }
        : { kind: "palette", name: event.name, label: "New Tab" };
      const key = tabKey(tab);
      return {
        ...ws,
        tabs: existing
          ? ws.tabs.map((candidate) =>
              candidate === existing ? tab : candidate,
            )
          : [...ws.tabs, tab],
        activeTabKey: key,
        floatingKey: undefined,
        split:
          anchor && event.side
            ? tilePane(
                hasPane(ws.split, anchor) ? ws.split : null,
                anchor,
                key,
                event.side,
              )
            : null,
        tabOrder: tabOrderWith(ws, key, null),
      };
    }
    case "close": {
      const { key, force, discardDraft, scope } = event;
      const opts = { force, discardDraft };
      const group = closingTabKeys(ws, key, scope);
      if (group.length !== 1 || group[0] !== key) {
        const withChat = tabsLeavingWithChat(ws, group);
        const closed = group.reduce(
          (current, member) =>
            applyWorkspaceEvent(current, {
              type: "close",
              key: member,
              discardDraft,
              force: force || withChat.has(member),
            }),
          ws,
        );
        // Its tabs gone, the chat that held them is what is left to look at.
        return scope === "chat-tabs" &&
          ws.activeTabKey &&
          group.includes(ws.activeTabKey)
          ? { ...closed, activeTabKey: key }
          : closed;
      }

      // Snapshot enough to bring the tab back with Cmd+Shift+T — plus its
      // split context so a reopened pane re-tiles with its partner.
      const anchor = paneAnchor(ws.split, key);
      const splitContext = anchor
        ? { splitPartnerKey: anchor.partner, splitSide: anchor.side }
        : {};
      const remember = (record: ClosedTab | null): ClosedTab[] =>
        record
          ? [...ws.closedTabs, record].slice(-CLOSED_TABS_KEPT)
          : ws.closedTabs;
      if (key.startsWith("browser:")) {
        const localId = key.slice("browser:".length);
        const closing = ws.browsers.find(
          (browser) => browser.localId === localId,
        );
        // Attached pages belong to the chat's surface rail. Closing the
        // workspace tab only detaches that view; the page and chip remain
        // until the chip's explicit remove action disposes them.
        if (closing?.chatLocalId && !opts?.force) {
          const browsers = ws.browsers.map((browser) =>
            browser.localId === localId
              ? { ...browser, background: true }
              : browser,
          );
          return {
            ...ws,
            browsers,
            activeTabKey:
              ws.activeTabKey === key
                ? nextActiveTabKey({ ...ws, browsers }, key, ws.chats)
                : ws.activeTabKey,
          };
        }
        const browsers = ws.browsers.filter(
          (browser) => browser.localId !== localId,
        );
        return {
          ...ws,
          browsers,
          closedTabs: remember(
            closing
              ? {
                  kind: "browser",
                  url: closing.url || closing.initialUrl,
                  title: closing.title,
                  ...(closing.label ? { label: closing.label } : {}),
                  faviconUrl: closing.faviconUrl,
                  profileId: closing.profileId,
                  chatLocalId: closing.chatLocalId,
                  ...(closing.history ? { history: closing.history } : {}),
                  ...(closing.incognito ? { incognito: true } : {}),
                  ...splitContext,
                }
              : null,
          ),
          activeTabKey:
            ws.activeTabKey === key
              ? nextActiveTabKey({ ...ws, browsers }, key, ws.chats)
              : ws.activeTabKey,
        };
      }
      // Closing an unattached terminal tab kills its shell (the screen's
      // unmount cleanup sends the PTY kill); reopening starts a fresh shell.
      if (key.startsWith("terminal:")) {
        const localId = key.slice("terminal:".length);
        const closing = ws.terminals.find(
          (terminal) => terminal.localId === localId,
        );
        // Any terminal attached to a chat returns to the background instead
        // of dying. Taking control changes who may type, not who owns its
        // durable chip. Explicit chip/agent removal (`force`) is final, and
        // so is closing an agent terminal whose command ended (ADR 0223).
        const ended = Boolean(closing?.attachSessionId) && !closing?.running;
        if (closing?.chatLocalId && !opts?.force && !ended) {
          const terminals = ws.terminals.map((terminal) =>
            terminal.localId === localId
              ? { ...terminal, background: true }
              : terminal,
          );
          return {
            ...ws,
            terminals,
            activeTabKey:
              ws.activeTabKey === key
                ? nextActiveTabKey({ ...ws, terminals }, key, ws.chats)
                : ws.activeTabKey,
          };
        }
        const terminals = ws.terminals.filter(
          (terminal) => terminal.localId !== localId,
        );
        return {
          ...ws,
          terminals,
          closedTabs: remember(
            // User terminals only: an agent terminal's process is gone,
            // so there is nothing to reopen.
            closing && !closing.attachSessionId
              ? {
                  kind: "terminal",
                  chatLocalId: closing.chatLocalId,
                  // Reopening replays the dead shell's scrollback.
                  ptySessionId: closing.ptySessionId,
                  ...(closing.chat
                    ? {
                        chat: closing.chat,
                        title: closing.title,
                      }
                    : {}),
                  ...splitContext,
                }
              : null,
          ),
          activeTabKey:
            ws.activeTabKey === key
              ? nextActiveTabKey({ ...ws, terminals }, key, ws.chats)
              : ws.activeTabKey,
        };
      }
      // Attached files mirror attached pages: tab close hides the view but
      // preserves the editor state and chat chip. Explicit removal is final.
      if (key.startsWith("editor:")) {
        const localId = key.slice("editor:".length);
        const closing = ws.editors.find((editor) => editor.localId === localId);
        if (closing?.chatLocalId && !opts?.force) {
          const editors = ws.editors.map((editor) =>
            editor.localId === localId
              ? { ...editor, background: true }
              : editor,
          );
          return {
            ...ws,
            editors,
            activeTabKey:
              ws.activeTabKey === key
                ? nextActiveTabKey({ ...ws, editors }, key, ws.chats)
                : ws.activeTabKey,
          };
        }
        const editors = ws.editors.filter(
          (editor) => editor.localId !== localId,
        );
        return {
          ...ws,
          editors,
          closedTabs: remember(
            closing
              ? {
                  kind: "editor",
                  filePath: closing.filePath,
                  chatLocalId: closing.chatLocalId,
                  ...splitContext,
                }
              : null,
          ),
          activeTabKey:
            ws.activeTabKey === key
              ? nextActiveTabKey({ ...ws, editors }, key, ws.chats)
              : ws.activeTabKey,
        };
      }
      // Closing a chat tab closes the chat (the session stays in the
      // sidebar); it does NOT linger as a bubble.
      if (key.startsWith("chat:")) {
        const localId = key.slice("chat:".length);
        const closing = ws.chats.find((chat) => chat.localId === localId);
        const chats = ws.chats.filter((chat) => chat.localId !== localId);
        return {
          ...ws,
          chats,
          closedTabs: remember(
            closing?.sessionId
              ? {
                  kind: "chat",
                  sessionId: closing.sessionId,
                  incognito: closing.incognito,
                  ...splitContext,
                }
              : null,
          ),
          activeChatId:
            ws.activeChatId === localId ? undefined : ws.activeChatId,
          activeTabKey:
            ws.activeTabKey === key
              ? nextActiveTabKey(ws, key, chats)
              : ws.activeTabKey,
        };
      }
      const closingTab = ws.tabs.find((tab) => tabKey(tab) === key);
      const tabs = ws.tabs.filter((tab) => tabKey(tab) !== key);
      return {
        ...ws,
        tabs,
        // Palette "New Tab"s and the setup wizard aren't worth restoring.
        closedTabs: remember(
          closingTab &&
            closingTab.kind !== "palette" &&
            closingTab.kind !== "agent-setup"
            ? {
                kind: "screen",
                tab:
                  closingTab.kind === "workflow" && opts?.discardDraft
                    ? { ...closingTab, draft: false, workflowDraft: undefined }
                    : closingTab,
                ...splitContext,
              }
            : null,
        ),
        activeTabKey:
          ws.activeTabKey === key
            ? nextActiveTabKey({ ...ws, tabs }, key, ws.chats)
            : ws.activeTabKey,
      };
    }
    case "reopen": {
      const record = ws.closedTabs.at(-1);
      if (!record) return ws;
      const closedTabs = ws.closedTabs.slice(0, -1);
      let key: string;
      let patch: Partial<Workspace> = {};
      switch (record.kind) {
        case "browser": {
          const entry: BrowserEntry = {
            localId: event.localId,
            profileId: record.profileId,
            initialUrl: record.url,
            url: record.url,
            title: record.title,
            ...(record.label ? { label: record.label } : {}),
            faviconUrl: record.faviconUrl,
            chatLocalId: record.chatLocalId,
            ...(record.history ? { history: record.history } : {}),
            ...(record.incognito ? { incognito: true } : {}),
          };
          key = browserTabKey(entry.localId);
          patch = { browsers: [...ws.browsers, entry] };
          break;
        }
        case "terminal": {
          const entry: TerminalEntry = {
            localId: event.localId,
            title: record.title ?? "",
            chatLocalId: record.chatLocalId,
            restoreSessionId: record.ptySessionId,
            ...(record.chat ? { chat: record.chat } : {}),
          };
          key = terminalTabKey(entry.localId);
          patch = { terminals: [...ws.terminals, entry] };
          break;
        }
        case "editor": {
          const entry: EditorEntry = {
            localId: event.localId,
            filePath: record.filePath,
            dirty: false,
            chatLocalId: record.chatLocalId,
          };
          key = editorTabKey(entry.localId);
          patch = { editors: [...ws.editors, entry] };
          break;
        }
        case "chat": {
          const entry: ChatDockEntry = {
            localId: event.localId,
            mode: "tab",
            incognito: record.incognito,
            sessionId: record.sessionId,
          };
          key = chatTabKey(entry.localId);
          patch = { chats: [...ws.chats, entry], activeChatId: entry.localId };
          break;
        }
        case "screen": {
          key = tabKey(record.tab);
          patch = ws.tabs.some((tab) => tabKey(tab) === key)
            ? {}
            : { tabs: [...ws.tabs, record.tab] };
          break;
        }
      }
      const partnerAlive =
        record.splitPartnerKey &&
        orderedTabKeys(ws).includes(record.splitPartnerKey);
      // Back beside the pane it left, in the tiling that pane is in now.
      const split = partnerAlive
        ? tilePane(
            ws.split,
            record.splitPartnerKey as string,
            key,
            record.splitSide ?? "right",
          )
        : null;
      return { ...ws, ...patch, closedTabs, activeTabKey: key, split };
    }

    case "dismiss-floating":
      return event.key && ws.floatingKey !== event.key
        ? ws
        : { ...ws, floatingKey: undefined };
    case "terminal-busy": {
      const { sessionId, busy } = event;
      if (
        !ws.terminals.some(
          (terminal) =>
            backedBy(terminal, sessionId) && Boolean(terminal.busy) !== busy,
        )
      )
        return ws;
      return {
        ...ws,
        terminals: ws.terminals.map((terminal) =>
          backedBy(terminal, sessionId) ? { ...terminal, busy } : terminal,
        ),
      };
    }
    case "terminal-take-control": {
      const terminal = ws.terminals.find(
        (entry) =>
          entry.localId === event.localId &&
          entry.attachSessionId === event.sessionId,
      );
      // The buffer lookup may outlive a closed tab or a new shell already
      // opened in its place. Only the attachment it looked up may change.
      if (!terminal) return ws;
      const running = event.running && terminal.running !== false;
      if (running && !terminal.agentControlled) return ws;
      const {
        attachSessionId: _attachment,
        ptySessionId: _pty,
        adoptSessionId: _adopt,
        initialCommand: _command,
        ...kept
      } = terminal;
      const replacement: TerminalEntry = running
        ? { ...terminal, agentControlled: false }
        : {
            ...kept,
            restoreSessionId: event.sessionId,
            agentControlled: false,
            running: true,
            busy: false,
          };
      return {
        ...ws,
        terminals: ws.terminals.map((entry) =>
          entry === terminal ? replacement : entry,
        ),
      };
    }
    // Its process ended (ADR 0223): nothing runs in it any more. An agent
    // terminal that only rode its chat as a chip leaves with its command;
    // one open as a tab keeps its final output until the person closes it.
    case "terminal-ended": {
      const { sessionId } = event;
      const terminals = ws.terminals.flatMap((terminal) =>
        !backedBy(terminal, sessionId) ||
        (!terminal.busy &&
          terminal.running === false &&
          !terminal.agentControlled)
          ? [terminal]
          : terminal.attachSessionId && terminal.background
            ? []
            : [
                {
                  ...terminal,
                  busy: false,
                  running: false,
                  agentControlled: false,
                },
              ],
      );
      return terminals.length === ws.terminals.length &&
        terminals.every((terminal, index) => terminal === ws.terminals[index])
        ? ws
        : { ...ws, terminals };
    }
    case "finish-expansion":
      return ws.split === event.split && ws.activeTabKey === event.key
        ? { ...ws, split: null }
        : ws;
    case "focus":
    case "side": {
      const { key } = event;
      const localId = key.startsWith("chat:") ? key.slice(5) : undefined;
      const chats = localId
        ? ws.chats.map((chat) =>
            chat.localId === localId ? { ...chat, mode: "tab" as const } : chat,
          )
        : ws.chats;
      const next = {
        ...ws,
        chats,
        ...(localId ? { activeChatId: localId } : {}),
      };
      if (!orderedTabKeys(next, { includeCollapsed: true }).includes(key))
        return ws;
      const anchor =
        ws.activeTabKey && ws.activeTabKey !== key
          ? ws.activeTabKey
          : event.type === "side" && event.previous !== key
            ? event.previous
            : undefined;
      // Opening beside splits the focused pane, as Ghostty's new split
      // does: the rest of the tiling stays.
      const split =
        event.type === "side" &&
        anchor &&
        orderedTabKeys(next, { includeCollapsed: true }).includes(anchor)
          ? tilePane(
              hasPane(ws.split, anchor) ? ws.split : null,
              anchor,
              key,
              event.side ?? "right",
            )
          : null;
      return { ...next, floatingKey: undefined, activeTabKey: key, split };
    }
    case "select": {
      const { key } = event;
      if (!orderedTabKeys(ws, { includeCollapsed: true }).includes(key))
        return ws;
      // While tiled, picking a tab outside the split replaces the focused
      // pane (Arc's model) — picking a split member just moves focus.
      const splitActive =
        ws.activeTabKey !== undefined && hasPane(ws.split, ws.activeTabKey);
      const split = !ws.split
        ? null
        : hasPane(ws.split, key)
          ? ws.split
          : splitActive && ws.activeTabKey
            ? replacePaneKey(ws.split, ws.activeTabKey, key)
            : null;
      return {
        ...ws,
        floatingKey: undefined,
        split,
        activeTabKey: key,
        ...(key.startsWith("chat:")
          ? { activeChatId: key.slice("chat:".length) }
          : {}),
      };
    }
    case "toggle-chat": {
      const { localId } = event;
      const target = ws.chats.find((chat) => chat.localId === localId);
      if (!target) return ws;
      const isExpandedActive =
        target.mode === "partial" ||
        (target.mode !== "min" && ws.activeChatId === localId);
      // Bubbles reopen as the floating dock, never as a full tab — going
      // to a tab is always an explicit gesture (the expand button).
      const nextMode = isExpandedActive
        ? ("min" as const)
        : ("partial" as const);
      return {
        ...ws,
        activeChatId: localId,
        floatingKey: nextMode === "partial" ? undefined : ws.floatingKey,
        activeTabKey:
          ws.activeTabKey === chatTabKey(localId)
            ? nextActiveTabKey(ws, chatTabKey(localId), ws.chats)
            : ws.activeTabKey,
        chats: ws.chats.map((chat) => {
          if (chat.localId !== localId) {
            // Floating docks are exclusive; background chat tabs stay put.
            return chat.mode === "partial" ? { ...chat, mode: "min" } : chat;
          }
          return { ...chat, mode: nextMode };
        }),
      };
    }
    case "reveal-chat": {
      const { localId } = event;
      const chat = ws.chats.find((candidate) => candidate.localId === localId);
      if (!chat) return ws;
      if (chat.mode === "tab") {
        return {
          ...ws,
          activeChatId: localId,
          floatingKey: undefined,
          activeTabKey: chatTabKey(localId),
        };
      }
      return {
        ...ws,
        activeChatId: localId,
        floatingKey: undefined,
        chats: ws.chats.map((candidate) =>
          candidate.localId === localId
            ? { ...candidate, mode: "partial" }
            : candidate.mode === "partial"
              ? { ...candidate, mode: "min" }
              : candidate,
        ),
      };
    }
    case "cycle-chat": {
      const { direction } = event;
      const cycle = ws.chats.filter(
        (chat) =>
          chat.mode !== "tab" &&
          !chat.parentLocalId &&
          !event.exclude?.includes(chat.localId),
      );
      if (cycle.length === 0) return ws;
      const index = cycle.findIndex(
        (chat) => chat.localId === ws.activeChatId && chat.mode === "partial",
      );
      const next =
        index === -1
          ? direction === 1
            ? cycle[0]
            : cycle.at(-1)
          : cycle[(index + direction + cycle.length) % cycle.length];
      if (!next) return ws;
      return {
        ...ws,
        activeChatId: next.localId,
        floatingKey: undefined,
        chats: ws.chats.map((chat) =>
          chat.localId === next.localId
            ? { ...chat, mode: "partial" }
            : chat.mode === "partial"
              ? { ...chat, mode: "min" }
              : chat,
        ),
      };
    }
    case "reorder":
      return {
        ...ws,
        tabOrder: tabOrderWith(ws, event.key, event.beforeKey),
      };
    case "pin": {
      const { key, pinned } = event;
      if (ws.pinnedTabKeys.includes(key) === pinned) return original;
      // A New Tab is a way to somewhere, gone once left: nothing to pin.
      if (pinned && key.startsWith("palette:")) return original;
      if (!orderedTabKeys(ws, { includeCollapsed: true }).includes(key))
        return original;
      // A pinned tab stands on its own: one under a chat leaves it first.
      const owned =
        pinned && !key.startsWith("chat:") && tabOwner(ws, key) !== undefined;
      if (owned && pinBlocker(ws, key)) return original;
      const standing = owned
        ? applyWorkspaceEvent(ws, {
            type: "attach",
            key,
            chatLocalId: null,
            beforeKey: null,
          })
        : ws;
      const pinnedTabKeys = pinned
        ? [...standing.pinnedTabKeys, key]
        : standing.pinnedTabKeys.filter((candidate) => candidate !== key);
      // It lands where the pinned tabs end: last of them, or first after.
      const firstUnpinned = orderedTabKeys(standing).find(
        (candidate) =>
          candidate !== key &&
          !pinnedTabKeys.includes(candidate) &&
          tabOwner(standing, candidate) === undefined,
      );
      return {
        ...standing,
        pinnedTabKeys,
        tabOrder: tabOrderWith(standing, key, firstUnpinned ?? null),
      };
    }
    case "attach": {
      const { key, chatLocalId, beforeKey } = event;
      if (attachBlocker(ws, key, chatLocalId)) return original;
      const owner = chatLocalId ?? undefined;
      const attached: Workspace = {
        ...ws,
        tabs: ws.tabs.map((tab) =>
          tabKey(tab) === key ? { ...tab, chatLocalId: owner } : tab,
        ),
        browsers: ws.browsers.map((browser) =>
          browserTabKey(browser.localId) === key
            ? { ...browser, chatLocalId: owner }
            : browser,
        ),
        terminals: ws.terminals.map((terminal) =>
          terminalTabKey(terminal.localId) === key
            ? { ...terminal, chatLocalId: owner }
            : terminal,
        ),
        editors: ws.editors.map((editor) =>
          editorTabKey(editor.localId) === key
            ? { ...editor, chatLocalId: owner }
            : editor,
        ),
        // A folded group opens, so the tab it takes stays in sight.
        chats: ws.chats.map((chat) =>
          chat.localId === chatLocalId && chat.surfacesCollapsed
            ? { ...chat, surfacesCollapsed: false }
            : chat,
        ),
      };
      return {
        ...attached,
        // A tab that joins a chat goes with its group, unpinned.
        pinnedTabKeys: chatLocalId
          ? attached.pinnedTabKeys.filter((candidate) => candidate !== key)
          : attached.pinnedTabKeys,
        tabOrder: tabOrderWith(attached, key, beforeKey),
      };
    }
    case "float": {
      const { key } = event;
      if (
        !orderedTabKeys(ws, { includeCollapsed: true }).includes(key) &&
        !ws.chats.some((chat) => chatTabKey(chat.localId) === key)
      )
        return original;
      const keys = orderedTabKeys(ws);
      const previous = event.previous;
      const anchor =
        ws.activeTabKey !== key
          ? ws.activeTabKey
          : previous && previous !== key && keys.includes(previous)
            ? previous
            : keys.find((candidate) => candidate !== key);
      if (key.startsWith("chat:")) {
        const localId = key.slice(5);
        return {
          ...ws,
          floatingKey: undefined,
          activeTabKey: anchor,
          split: null,
          activeChatId: localId,
          chats: ws.chats.map((chat) =>
            chat.localId === localId
              ? { ...chat, mode: "partial" }
              : chat.mode === "partial"
                ? { ...chat, mode: "min" }
                : chat,
          ),
        };
      }
      return {
        ...ws,
        activeTabKey: anchor,
        floatingKey: key,
        split: null,
        chats: ws.chats.map((chat) =>
          chat.mode === "partial" ? { ...chat, mode: "min" } : chat,
        ),
      };
    }
  }
}

/**
 * Whether an agent's open shows in front: only in the workspace Work shows,
 * in a window on screen, and only while the person watches the asking chat,
 * talks with it by voice (ADR 0216) or already looks at the target. A
 * session with no chat here (a subsession, an automation's chat, a closed
 * chat) is nobody's view to take; an open no session asked for (the
 * terminal `open` hook) shows in front, as a person's own command would.
 */
export function agentOpenInFront({
  shown,
  voice,
  chat,
  targetInFront,
}: {
  shown: boolean;
  voice: boolean;
  /** The asking chat: on screen, off it, not here, or none named. */
  chat: "visible" | "hidden" | "absent" | "unnamed";
  targetInFront: boolean;
}): boolean {
  if (!shown) return false;
  return targetInFront || voice || chat === "visible" || chat === "unnamed";
}

/**
 * Which side a tab arrives from when the tab in front changes from `from`
 * to `to`: where `to` sits in the strip now against where `from` stood
 * (`from` itself, or the nearest tab left of it that is still there, when
 * it closed or left the strip). New tabs land in their kind's place, not
 * always at the end. Undefined when `to` isn't in the strip.
 */
export function stripTravel(
  before: readonly string[],
  after: readonly string[],
  from: string,
  to: string,
): "left" | "right" | undefined {
  const toIndex = after.indexOf(to);
  if (toIndex === -1) return undefined;
  let anchor = after.indexOf(from);
  if (anchor === -1) {
    for (let index = before.indexOf(from) - 1; index >= 0; index--) {
      anchor = after.indexOf(before[index] ?? "");
      if (anchor !== -1) break;
    }
  }
  return toIndex > anchor ? "right" : "left";
}
