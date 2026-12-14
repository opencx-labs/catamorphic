/**
 * The single source of truth for app actions. Everything that shows an
 * action anywhere derives from this list: keybinding defaults and the
 * action union (main + renderer), Settings labels, the config agent's
 * action descriptions, and the command palette's action rows.
 *
 * Deliberately plain data with no electron/React imports so both
 * processes can consume it. Icons are renderer-only and live in a
 * lookup beside the palette, keyed by action id.
 *
 * Future plugins: contributed actions would be `ActionDefinition`s
 * appended at runtime (with ids namespaced like "plugin-name:action"),
 * so consumers should treat the registry as a list to iterate, not a
 * closed set — only `BUILTIN_ACTIONS`-derived types assume closedness.
 */
export interface ActionDefinition {
  id: string;
  /** Human label: Settings rows and the palette row. */
  label: string;
  /** Prose for the config agent ("open a new tab (the command palette)"). */
  description: string;
  /** "Cmd+T"-style binding, or null for palette-only actions. */
  defaultBinding: string | null;
  /** Palette search synonyms, beyond the label itself. */
  keywords: string[];
  /** Lucide icon name for the palette row (unknown names show the command glyph). */
  icon: string;
  /** Hidden from the palette (e.g. the palette-openers themselves). */
  hiddenInPalette?: boolean;
}

export const BUILTIN_ACTIONS = [
  {
    id: "submit-pr-comment",
    label: "Post pull request comment",
    icon: "Send",
    description: "post the focused review comment or reply",
    defaultBinding: "Cmd+Enter",
    keywords: ["review", "comment", "reply"],
    hiddenInPalette: true,
  },
  {
    id: "open-settings",
    label: "Settings",
    icon: "Settings",
    description: "open settings, including when no project is selected",
    defaultBinding: "Cmd+Alt+,",
    keywords: ["preferences", "configuration"],
    // The palette lists the Settings surface, which honors open modes.
    hiddenInPalette: true,
  },
  {
    id: "open-onboarding",
    label: "Tutorial",
    icon: "Compass",
    description: "open the Work tutorial in a tab",
    defaultBinding: null,
    keywords: [
      "onboarding",
      "welcome",
      "tour",
      "getting started",
      "learn",
      "guide",
      "help",
    ],
  },
  {
    id: "choose-theme",
    label: "Choose theme",
    icon: "Palette",
    description: "open the shared theme picker",
    defaultBinding: null,
    keywords: [
      "appearance",
      "color",
      "colors",
      "dark",
      "light",
      "personalize",
      "customize",
    ],
  },
  {
    id: "search-files",
    label: "Find files",
    icon: "FileSearch",
    description: "focus filename search or open Files in the command palette",
    defaultBinding: "Cmd+Shift+O",
    keywords: ["files", "search", "filename"],
  },
  {
    id: "search-content",
    label: "Search file content",
    icon: "TextSearch",
    description: "search content in the review or command palette",
    defaultBinding: "Cmd+Shift+F",
    keywords: ["content", "grep", "search"],
  },
  {
    id: "find",
    label: "Find",
    icon: "TextSearch",
    description: "find text in the web page or diff in front",
    defaultBinding: "Cmd+F",
    keywords: ["find", "search", "page", "diff"],
  },
  {
    id: "find-next",
    label: "Find next",
    icon: "ChevronDown",
    description: "go to the next match of the page's find bar",
    defaultBinding: "Cmd+G",
    keywords: ["find", "next", "match"],
  },
  {
    id: "find-previous",
    label: "Find previous",
    icon: "ChevronUp",
    description: "go to the previous match of the page's find bar",
    defaultBinding: "Cmd+Shift+G",
    keywords: ["find", "previous", "match"],
  },
  {
    id: "search-changes",
    label: "Find changed files",
    icon: "GitCompare",
    description: "search the files changed in the project's checkouts",
    defaultBinding: "Cmd+Alt+F",
    keywords: ["changes", "files", "search", "diff", "git"],
  },
  {
    id: "search-settings",
    label: "Search settings",
    icon: "Search",
    description: "search settings in the palette",
    defaultBinding: "",
    keywords: ["settings", "search"],
  },
  {
    id: "check-for-updates",
    label: "Check for updates",
    icon: "RefreshCw",
    description: "check for a newer Work desktop version",
    defaultBinding: null,
    keywords: ["update", "upgrade", "version", "release"],
  },
  {
    id: "new-tab",
    label: "New tab",
    icon: "Plus",
    description: "open a new tab (the command palette)",
    defaultBinding: "Cmd+T",
    keywords: ["tab", "palette", "search"],
    hiddenInPalette: true,
  },
  {
    id: "command-palette",
    label: "Command palette",
    icon: "Command",
    description: "open the command palette overlay",
    defaultBinding: "Cmd+P",
    keywords: [],
    hiddenInPalette: true,
  },
  {
    id: "close-window",
    label: "Close current Work window",
    icon: "AppWindow",
    description:
      "close this Work window, keeping its projects and agents alive",
    defaultBinding: null,
    keywords: ["close", "window", "current", "work", "hide"],
  },
  {
    id: "new-floating-chat",
    label: "New chat",
    icon: "MessageSquarePlus",
    description: "start a chat: in the New Tab in front, floating otherwise",
    defaultBinding: "Cmd+N",
    keywords: ["chat", "assistant", "agent", "ai", "quick"],
  },
  {
    id: "new-browser-tab",
    label: "New browser tab",
    icon: "Globe",
    description: "open a new browser tab",
    defaultBinding: "Cmd+Alt+T",
    keywords: ["browser", "web", "page", "open"],
  },
  {
    id: "new-incognito-tab",
    label: "New incognito tab",
    icon: "Ghost",
    description:
      "open a browser tab that records no history; its cookies and sign-ins go when the last incognito tab closes",
    defaultBinding: "Cmd+Shift+N",
    keywords: [
      "incognito",
      "private",
      "browser",
      "web",
      "page",
      "secret",
      "ghost",
    ],
  },
  {
    id: "browser-back",
    label: "Go back",
    icon: "ArrowLeft",
    description: "go back in the focused browser tab",
    defaultBinding: "Cmd+ArrowLeft",
    keywords: ["browser", "history", "previous", "page", "left"],
  },
  {
    id: "browser-forward",
    label: "Go forward",
    icon: "ArrowRight",
    description: "go forward in the focused browser tab",
    defaultBinding: "Cmd+ArrowRight",
    keywords: ["browser", "history", "next", "page", "right"],
  },
  {
    id: "reopen-tab",
    label: "Reopen closed tab",
    icon: "History",
    description:
      "restore the most recently closed tab (its split partner too, when it had one)",
    defaultBinding: "Cmd+Shift+T",
    keywords: ["reopen", "restore", "closed", "tab", "undo", "recover"],
  },
  {
    id: "toggle-chat-minimized",
    label: "Minimize/restore chat",
    icon: "Minimize2",
    description:
      "hide or restore the last floating chat; do nothing when every chat is in a tab",
    defaultBinding: "Cmd+M",
    keywords: ["chat", "minimize", "restore", "bubble", "collapse", "expand"],
  },
  {
    id: "chat-to-tab",
    label: "Open chat as tab",
    icon: "Maximize2",
    description: "expand the active chat into a full workspace tab",
    defaultBinding: "Cmd+Shift+M",
    keywords: ["chat", "tab", "maximize", "expand", "full", "screen"],
  },
  {
    id: "focus-chips",
    label: "Focus chips",
    icon: "Rows3",
    description:
      "move focus to the first chip above the front chat's composer, unfolding them; arrows move between chips, Tab between a chip's buttons, Escape returns to the composer",
    defaultBinding: "Cmd+J",
    keywords: ["chips", "focus", "keyboard", "pull request", "attached"],
  },
  {
    id: "chat-previous-message",
    label: "Previous message in chat",
    icon: "ArrowUp",
    description:
      "move to the previous message you sent in the focused chat; hold to keep moving up",
    defaultBinding: "PageUp",
    keywords: ["chat", "message", "previous", "scroll", "history"],
  },
  {
    id: "chat-next-message",
    label: "Next message in chat",
    icon: "ArrowDown",
    description:
      "move to the next message you sent in the focused chat, then the latest response; hold to keep moving down",
    defaultBinding: "PageDown",
    keywords: ["chat", "message", "next", "scroll", "latest"],
  },
  {
    id: "split-view",
    label: "Split with previous tab",
    icon: "Columns2",
    description:
      "tile the active tab beside the previously focused one; press again to unsplit",
    defaultBinding: "Cmd+\\",
    keywords: ["split", "tile", "side", "pane", "view", "two", "columns"],
  },
  {
    id: "split-right",
    label: "Split right",
    icon: "Columns2",
    description:
      "split the focused pane and open a new tab to its right, as Ghostty's new split does; any pane splits again",
    defaultBinding: "Cmd+D",
    keywords: ["split", "tile", "pane", "right", "vertical", "ghostty", "new"],
  },
  {
    id: "split-down",
    label: "Split down",
    icon: "Rows2",
    description:
      "split the focused pane and open a new tab below it, as Ghostty's new split does; any pane splits again",
    defaultBinding: "Cmd+Shift+D",
    keywords: ["split", "tile", "pane", "down", "horizontal", "ghostty", "new"],
  },
  {
    id: "focus-pane-left",
    label: "Focus pane left",
    icon: "ArrowLeft",
    description: "move focus to the split pane on the left",
    defaultBinding: "Cmd+Alt+ArrowLeft",
    keywords: ["split", "pane", "focus", "move", "left", "navigate"],
  },
  {
    id: "focus-pane-right",
    label: "Focus pane right",
    icon: "ArrowRight",
    description: "move focus to the split pane on the right",
    defaultBinding: "Cmd+Alt+ArrowRight",
    keywords: ["split", "pane", "focus", "move", "right", "navigate"],
  },
  {
    id: "focus-pane-up",
    label: "Focus pane above",
    icon: "ArrowUp",
    description: "move focus to the split pane above",
    defaultBinding: "Cmd+Alt+ArrowUp",
    keywords: ["split", "pane", "focus", "move", "up", "navigate"],
  },
  {
    id: "focus-pane-down",
    label: "Focus pane below",
    icon: "ArrowDown",
    description: "move focus to the split pane below",
    defaultBinding: "Cmd+Alt+ArrowDown",
    keywords: ["split", "pane", "focus", "move", "down", "navigate"],
  },
  {
    id: "resize-pane-left",
    label: "Resize split left",
    icon: "MoveHorizontal",
    description: "move the focused pane's divider to the left",
    defaultBinding: "Cmd+Ctrl+ArrowLeft",
    keywords: ["split", "pane", "resize", "divider", "left", "grow", "shrink"],
  },
  {
    id: "resize-pane-right",
    label: "Resize split right",
    icon: "MoveHorizontal",
    description: "move the focused pane's divider to the right",
    defaultBinding: "Cmd+Ctrl+ArrowRight",
    keywords: ["split", "pane", "resize", "divider", "right", "grow", "shrink"],
  },
  {
    id: "resize-pane-up",
    label: "Resize split up",
    icon: "MoveVertical",
    description: "move the focused pane's divider up",
    defaultBinding: "Cmd+Ctrl+ArrowUp",
    keywords: ["split", "pane", "resize", "divider", "up", "grow", "shrink"],
  },
  {
    id: "resize-pane-down",
    label: "Resize split down",
    icon: "MoveVertical",
    description: "move the focused pane's divider down",
    defaultBinding: "Cmd+Ctrl+ArrowDown",
    keywords: ["split", "pane", "resize", "divider", "down", "grow", "shrink"],
  },
  {
    id: "equalize-panes",
    label: "Equalize splits",
    icon: "Grid2x2",
    description: "give every split pane the same room",
    defaultBinding: "Cmd+Ctrl+=",
    keywords: ["split", "pane", "equal", "even", "balance", "reset"],
  },
  {
    id: "zoom-pane",
    label: "Zoom split",
    icon: "Maximize2",
    description:
      "show the focused pane alone, or bring its splits back, as Ghostty's split zoom does",
    defaultBinding: "Cmd+Shift+Enter",
    keywords: ["split", "pane", "zoom", "maximize", "full", "focus"],
  },
  {
    id: "prev-chat",
    label: "Previous chat",
    icon: "MessageSquare",
    description: "show the previous chat in the floating dock",
    defaultBinding: "Cmd+,",
    keywords: [
      "chat",
      "previous",
      "left",
      "cycle",
      "switch",
      "dock",
      "floating",
    ],
  },
  {
    id: "next-chat",
    label: "Next chat",
    icon: "MessageSquare",
    description: "show the next chat in the floating dock",
    defaultBinding: "Cmd+.",
    keywords: ["chat", "next", "right", "cycle", "switch", "dock", "floating"],
  },
  {
    id: "prev-tab",
    label: "Previous tab",
    icon: "ChevronLeft",
    description: "activate the tab to the left",
    defaultBinding: "Cmd+[",
    keywords: ["tab", "previous", "left", "cycle", "switch"],
  },
  {
    id: "next-tab",
    label: "Next tab",
    icon: "ChevronRight",
    description: "activate the tab to the right",
    defaultBinding: "Cmd+]",
    keywords: ["tab", "next", "right", "cycle", "switch"],
  },
  ...([1, 2, 3, 4, 5, 6, 7, 8] as const).map((place) => ({
    id: `select-tab-${place}` as const,
    label: `Go to tab ${place}`,
    icon: "PanelTop",
    description: `activate the tab in place ${place}, counting pinned tabs first`,
    defaultBinding: `Cmd+${place}`,
    keywords: ["tab", "go", "switch", "number", String(place)],
    hiddenInPalette: true,
  })),
  {
    id: "select-last-tab",
    label: "Go to last tab",
    icon: "PanelTop",
    description: "activate the last tab",
    defaultBinding: "Cmd+9",
    keywords: ["tab", "go", "switch", "last", "end"],
    hiddenInPalette: true,
  },
  {
    id: "copy-page-link",
    label: "Copy page link",
    icon: "Link",
    description: "copy the address of the page in front",
    defaultBinding: "Cmd+Shift+C",
    keywords: ["copy", "url", "link", "address", "share", "page"],
  },
  {
    id: "copy-page-markdown-link",
    label: "Copy page link as Markdown",
    icon: "Link",
    description:
      "copy the page in front as a Markdown link, its title and address",
    defaultBinding: "Cmd+Alt+Shift+C",
    keywords: ["copy", "url", "link", "markdown", "title", "share", "page"],
  },
  {
    id: "new-terminal-tab",
    label: "New terminal",
    icon: "SquareTerminal",
    description:
      "open a shell in the focused chat's folder or the project folder",
    defaultBinding: "Ctrl+`",
    keywords: ["terminal", "shell", "console", "cli", "command line"],
  },
  {
    id: "toggle-floating-terminal",
    hiddenInPalette: true,
    label: "Toggle floating terminal",
    icon: "SquareTerminal",
    description: "show or hide the project's floating shell",
    defaultBinding: "Ctrl+Alt+`",
    keywords: ["terminal", "float", "shell", "overlay"],
  },
  {
    id: "new-floating-browser",
    hiddenInPalette: true,
    label: "New floating browser",
    icon: "Globe",
    description: "open a page above the current workspace",
    defaultBinding: "Cmd+Alt+N",
    keywords: ["preview", "glance", "float", "browser"],
  },
  {
    id: "open-floating-settings",
    hiddenInPalette: true,
    label: "Open floating Settings",
    icon: "Settings",
    description: "adjust preferences above the current workspace",
    defaultBinding: null,
    keywords: ["settings", "preferences", "float"],
  },
  {
    id: "dismiss-floating",
    hiddenInPalette: true,
    label: "Dismiss floating panel",
    icon: "X",
    description: "hide the floating panel and keep its tab running",
    defaultBinding: "Escape",
    keywords: ["hide", "dismiss", "preview", "floating"],
  },
  {
    id: "floating-to-tab",
    hiddenInPalette: true,
    label: "Expand floating panel to tab",
    icon: "Maximize2",
    description:
      "use the full content area without restarting the page or terminal",
    defaultBinding: null,
    keywords: ["float", "expand", "fullscreen", "tab"],
  },
  {
    id: "floating-to-split",
    hiddenInPalette: true,
    label: "Tile floating panel",
    icon: "Columns2",
    description: "place the floating panel beside its original tab",
    defaultBinding: null,
    keywords: ["float", "tile", "split"],
  },
  {
    id: "browser-focus-address",
    label: "Focus address bar",
    icon: "Link",
    description: "edit the focused browser's address",
    defaultBinding: "Cmd+L",
    keywords: ["url", "address", "browser"],
  },
  {
    id: "browser-reload",
    label: "Reload page",
    icon: "RefreshCw",
    description: "reload the focused browser page",
    defaultBinding: "Cmd+R",
    keywords: ["reload", "refresh", "browser"],
  },
  {
    id: "browser-reload-hard",
    label: "Reload page without cache",
    icon: "RefreshCw",
    description: "reload the focused browser page ignoring cached resources",
    defaultBinding: "Cmd+Shift+R",
    keywords: ["reload", "refresh", "cache", "browser"],
  },
  {
    id: "new-editor-tab",
    label: "New editor",
    icon: "FileCode",
    description: "open a code editor tab (pick a project file)",
    defaultBinding: null,
    keywords: ["editor", "code", "file", "open", "monaco", "edit"],
  },
  {
    id: "new-markdown-file",
    label: "New markdown file",
    icon: "FileText",
    description:
      "create an untitled markdown file in your personal folder and open it",
    defaultBinding: null,
    keywords: ["markdown", "md", "note", "document", "doc", "file", "write"],
  },
  {
    id: "toggle-right-sidebar",
    label: "Toggle right sidebar",
    icon: "PanelRight",
    description: "show or hide the right sidebar",
    defaultBinding: "Cmd+Shift+B",
    keywords: ["sidebar", "right", "widgets", "hide", "show"],
  },
  {
    id: "toggle-sidebar",
    label: "Toggle left sidebar",
    icon: "PanelLeft",
    description: "show/hide the sidebar",
    defaultBinding: "Cmd+B",
    keywords: ["sidebar", "hide", "show", "collapse", "expand", "panel"],
  },
  {
    id: "close-tab",
    label: "Close tab",
    icon: "X",
    description: "close the focused chat or tab",
    defaultBinding: "Cmd+W",
    keywords: ["close", "tab", "quit", "dismiss"],
  },
  {
    id: "setup-agent",
    label: "Set up a new agent…",
    icon: "Bot",
    description:
      "open the agent setup wizard (Claude Code, Codex, API key, or free models)",
    defaultBinding: null,
    keywords: [
      "agent",
      "setup",
      "add",
      "new",
      "claude",
      "codex",
      "openrouter",
      "free",
    ],
  },
  {
    id: "default-agent",
    label: "Change default agent…",
    icon: "Bot",
    description:
      "pick which configured AI agent answers new chats — in the active project (your override) or globally",
    defaultBinding: null,
    keywords: [
      "switch",
      "agent",
      "default",
      "model",
      "claude",
      "codex",
      "built-in",
      "ai",
    ],
  },
  {
    id: "configure-agent",
    label: "Configure agent…",
    icon: "Settings2",
    description:
      "open an agent's configuration: model, effort, mode, instructions, memory, connections, skills, tool access, auth (ADR 0056)",
    defaultBinding: null,
    keywords: [
      "agent",
      "configure",
      "settings",
      "edit",
      "instructions",
      "prompt",
      "persona",
      "memory",
      "mode",
      "skills",
      "capabilities",
      "tools",
    ],
  },
  {
    id: "session-status",
    label: "Status",
    icon: "CircleDot",
    description:
      "open the focused chat's session details and contextual actions",
    defaultBinding: null,
    keywords: [
      "status",
      "session",
      "source",
      "agent",
      "archive",
      "fork",
      "environment",
    ],
  },
  {
    id: "rename-tab",
    label: "Rename current browser tab…",
    icon: "Pencil",
    description: "keep a name for the browser tab as its website changes",
    defaultBinding: null,
    keywords: ["rename", "name", "title", "current", "tab", "browser", "page"],
  },
  {
    id: "rename-file",
    label: "Rename current file…",
    icon: "Pencil",
    description: "rename the current file while keeping its extension",
    defaultBinding: null,
    keywords: ["rename", "name", "current", "file", "document"],
  },
  {
    id: "rename-chat",
    label: "Rename current chat…",
    icon: "Pencil",
    description:
      "name the current chat; it keeps the name, whatever its agent titles it",
    defaultBinding: null,
    keywords: [
      "rename",
      "name",
      "title",
      "current",
      "chat",
      "conversation",
      "session",
    ],
  },
  {
    id: "archive-chat",
    label: "Archive chat",
    icon: "Archive",
    description:
      "archive the focused chat; it leaves the sidebar and stays findable in the command palette",
    defaultBinding: null,
    keywords: ["archive", "chat", "conversation", "done", "hide", "session"],
  },
  {
    id: "switch-agent",
    label: "Switch agent for this chat…",
    icon: "Bot",
    description:
      "move the focused chat to another configured agent (its next turn runs there)",
    defaultBinding: null,
    keywords: ["agent", "switch", "chat", "claude", "codex", "built-in", "ai"],
  },
  {
    id: "switch-model",
    label: "Change model…",
    icon: "Cpu",
    description:
      "change the model of the focused chat's agent, or the default agent when no chat is focused",
    defaultBinding: null,
    keywords: ["model", "switch", "llm", "openrouter", "claude", "gpt", "free"],
  },
  {
    id: "change-effort",
    label: "Change model effort…",
    icon: "Gauge",
    description:
      "set reasoning effort for the focused chat, or the default agent when no chat is focused",
    defaultBinding: null,
    keywords: [
      "effort",
      "reasoning",
      "thinking",
      "model",
      "low",
      "medium",
      "high",
    ],
  },
  {
    id: "change-permission-mode",
    label: "Change permission mode…",
    icon: "ShieldCheck",
    description:
      "set the harness's own permission mode (Claude Code's mode, or Codex's sandbox and approvals) for the focused chat's agent, or the default agent when no chat is focused",
    defaultBinding: null,
    keywords: [
      "permission",
      "permissions",
      "mode",
      "plan",
      "auto",
      "bypass",
      "accept edits",
      "approvals",
      "sandbox",
      "claude",
      "codex",
    ],
  },
  {
    id: "connect-remote-project",
    label: "Connect to a remote project…",
    icon: "Link2",
    description:
      "link a folder on this machine to a project on your team's server (paste the invite's connect link)",
    defaultBinding: null,
    keywords: [
      "remote",
      "server",
      "connect",
      "invite",
      "link",
      "team",
      "brain",
    ],
  },
  {
    id: "manage-connectors",
    label: "Manage connectors…",
    icon: "Plug",
    description:
      "open the connectors manager: installed MCP servers and plugins, plus search across the MCP registry and plugin marketplaces",
    defaultBinding: null,
    keywords: [
      "mcp",
      "connector",
      "connectors",
      "connection",
      "integration",
      "integrations",
      "plugin",
      "plugins",
      "server",
      "tools",
      "install",
      "add",
      "registry",
      "marketplace",
    ],
  },
  {
    id: "new-worktree-chat",
    label: "New chat in a worktree",
    icon: "GitBranch",
    description:
      "open a floating chat that works in its own Git worktree, started from the project folder's last commit, so parallel work never collides; bring its changes back from the chat's status popup",
    defaultBinding: null,
    keywords: [
      "worktree",
      "branch",
      "parallel",
      "isolated",
      "isolation",
      "git",
      "chat",
      "separate",
      "copy",
    ],
  },
  {
    id: "new-incognito-chat",
    label: "New incognito chat",
    icon: "Ghost",
    description:
      "open a floating chat that stays on this machine: never mirrored to a linked server, never in team history or usage",
    defaultBinding: null,
    keywords: [
      "incognito",
      "private",
      "chat",
      "secret",
      "local",
      "unsynced",
      "ghost",
    ],
  },
  // Terminal chats (ADR 0391): Claude Code's or Codex's own interface in a
  // chat's place.
  {
    id: "new-terminal-chat",
    label: "New terminal chat",
    icon: "SquareTerminal",
    description:
      "open a chat that runs in Claude Code's or Codex's own interface, in a terminal where the chat would be, kept in tmux when it is installed",
    defaultBinding: null,
    keywords: [
      "terminal",
      "tmux",
      "claude code",
      "codex",
      "cli",
      "tui",
      "chat",
    ],
  },
  {
    id: "chat-in-terminal",
    label: "Open chat in terminal",
    icon: "SquareTerminal",
    description:
      "show this chat as its agent's own interface in a terminal, Claude Code's or Codex's (a new chat, or one from that CLI that Work has not continued)",
    defaultBinding: null,
    keywords: ["terminal", "tmux", "claude code", "codex", "cli", "tui"],
  },
  {
    id: "chat-in-chat-view",
    label: "Continue in chat view",
    icon: "MessageSquare",
    description:
      "end this chat's terminal and tmux session, and continue it in Work's chat view",
    defaultBinding: null,
    keywords: ["chat view", "terminal", "tmux", "composer", "transcript"],
  },
  // Voice: hold to capture and release to send, in every app once allowed.
  {
    id: "dictate",
    label: "Dictate",
    icon: "Mic",
    description:
      "hold to dictate where your cursor is; release to insert your words",
    defaultBinding: "Alt+Space",
    // These actions need a held key or microphone, not a palette click.
    hiddenInPalette: true,
    keywords: ["dictation", "dictate", "speech to text", "voice", "type"],
  },
  {
    id: "talk-to-work",
    label: "Talk to Work",
    icon: "Mic",
    description: "hold to talk with your assistant; release to send",
    defaultBinding: "Cmd+Shift+Space",
    // These actions need a held key or microphone, not a palette click.
    hiddenInPalette: true,
    keywords: ["voice", "microphone", "mic", "talk", "speak", "assistant"],
  },
  {
    id: "talk-to-chat",
    label: "Talk to this chat",
    icon: "Mic",
    description:
      "hold to talk with the agent of the chat in front of you; release to send",
    defaultBinding: null,
    // These actions need a held key or microphone, not a palette click.
    hiddenInPalette: true,
    keywords: ["voice", "microphone", "talk", "chat", "agent"],
  },
  {
    id: "change-assistant",
    label: "Change assistant…",
    icon: "Mic",
    description:
      "pick who the dock's microphone talks to: Work's built-in assistant or one of your agents",
    defaultBinding: null,
    keywords: ["assistant", "voice", "dock", "agent", "orchestrator", "talk"],
  },
  {
    id: "continue-on-mobile",
    label: "Continue on mobile",
    icon: "Smartphone",
    description:
      "show a QR code that opens this workspace (and the focused chat) on your phone",
    defaultBinding: null,
    keywords: [
      "mobile",
      "phone",
      "qr",
      "pair",
      "pairing",
      "handoff",
      "continue",
      "scan",
      "pwa",
    ],
  },
  {
    id: "remote-environment",
    label: "Remote environment settings",
    icon: "ServerCog",
    description:
      "choose which of your own sign-ins (Claude Code, Codex) and project files reach your sessions on this project's server",
    defaultBinding: null,
    keywords: [
      "remote",
      "environment",
      "server",
      "sandbox",
      "env",
      "dotenv",
      "credentials",
      "login",
      "sign-in",
      "claude",
      "codex",
      "files",
      "personal",
    ],
  },
  {
    id: "new-workflow",
    label: "Create workflow",
    icon: "Workflow",
    description: "describe a new workflow to your agent",
    defaultBinding: null,
    keywords: ["new", "workflow", "automation", "build"],
  },
  {
    id: "server-members",
    label: "Members and invites",
    icon: "Users",
    description:
      "see who belongs to this project on its server, change their roles and invite people",
    defaultBinding: null,
    keywords: ["members", "invite", "people", "roles", "server", "share"],
  },
  {
    id: "server-secrets",
    label: "Project secrets",
    icon: "LockKeyhole",
    description:
      "set your own values, or the shared ones, for the secrets this project's server keeps",
    defaultBinding: null,
    keywords: ["secrets", "keys", "tokens", "credentials", "server", "env"],
  },
  {
    id: "server-connections",
    label: "Service connections",
    icon: "KeyRound",
    description:
      "manage the organization's connections to services that this project's server brokers",
    defaultBinding: null,
    keywords: ["connections", "services", "oauth", "server", "organization"],
  },
  {
    id: "open-chat-terminal",
    label: "Open terminal in this chat's workspace",
    icon: "SquareTerminal",
    description:
      "open a terminal beside the agent, in its local checkout or server workspace",
    defaultBinding: null,
    keywords: [
      "terminal",
      "shell",
      "worktree",
      "local",
      "remote",
      "server",
      "workspace",
      "sandbox",
      "machine",
      "ssh",
    ],
  },
  {
    id: "open-chat-preview",
    label: "Open preview of this chat's workspace…",
    icon: "AppWindow",
    description:
      "open a server running in the focused chat's workspace on the project's server in a browser tab, by its port",
    defaultBinding: null,
    keywords: [
      "preview",
      "port",
      "localhost",
      "dev server",
      "browser",
      "remote",
      "server",
      "workspace",
    ],
  },
] as const satisfies readonly ActionDefinition[];

/** Union of built-in action ids ("new-tab" | "command-palette" | …). */
export type ActionId = (typeof BUILTIN_ACTIONS)[number]["id"];

/** Every action can be bound; an empty value leaves it unbound. */
export type KeybindingAction = ActionId;

export type Keybindings = Record<KeybindingAction, string>;

export const DEFAULT_KEYBINDINGS = Object.fromEntries(
  BUILTIN_ACTIONS.map((action) => [action.id, action.defaultBinding ?? ""]),
) as Keybindings;

export const KEYBINDING_ACTIONS = Object.keys(
  DEFAULT_KEYBINDINGS,
) as KeybindingAction[];

export const ACTION_LABELS = Object.fromEntries(
  BUILTIN_ACTIONS.map((action) => [action.id, action.label]),
) as Record<ActionId, string>;

/**
 * Actions whose keys a web page sees first, as in Chrome: a page with its
 * own find (a document editor) keeps them, and a text field keeps its
 * caret keys (fieldKeepsKey). What the page's main document leaves comes
 * to Work through its preload (preload/webview.ts); main asks an embedded
 * frame about back and forward (main/browser.ts).
 */
export const PAGE_FIRST_ACTIONS: ReadonlySet<ActionId> = new Set([
  "find",
  "find-next",
  "find-previous",
  "browser-back",
  "browser-forward",
]);
