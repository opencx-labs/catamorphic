import type { ResourcePreview } from "@catamorphic/react";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { BackgroundCommandView } from "../shared/background-commands.js";
import { SHELL_WINDOW_CLOSE_CHANNEL } from "../shared/desktop-workspace.js";
import type { ResourceSnapshot } from "../shared/resources.js";
import type { TerminalCreateInput } from "../shared/terminal.js";
import type { TrustedHosts } from "../shared/trusted-hosts.js";
import type { WindowImageRequest } from "../shared/window-images.js";
import { installShellWindowClose } from "./shell-window-close.js";

installShellWindowClose({
  bridge: contextBridge,
  requestClose: () => ipcRenderer.send(SHELL_WINDOW_CLOSE_CHANNEL),
  isMainFrame: process.isMainFrame,
  argv: process.argv,
});

// Electron prefixes every rejected invoke with "Error invoking remote method
// '<channel>': Error: ". The renderer shows messages to people and matches
// their `[tag]` prefixes, so the wrapper strips the transport noise once here.
const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args).catch((cause: unknown) => {
    if (!(cause instanceof Error)) throw cause;
    const error = new Error(
      cause.message.replace(
        /^Error invoking remote method '[^']+': (?:Error: )?/,
        "",
      ),
    );
    error.name = cause.name;
    throw error;
  }) as Promise<T>;

import type { AgentCommandsResult } from "../shared/agent-commands.js";
import type { AgentDefaultModelResult } from "../shared/agent-default-model.js";
import type {
  BookmarkFolderRename,
  BookmarkMove,
  BookmarkPlacement,
  BookmarkRemoval,
  BookmarkUpdate,
} from "../shared/bookmark-target.js";
import type {
  BrowserHistory,
  BrowserSleepBlocker,
} from "../shared/browser-history.js";
import type { ClaudeCodeInstallStatus } from "../shared/claude-code-install.js";
import type { DefaultBrowserState } from "../shared/default-browser.js";
import type {
  ChatDraft,
  ChatDraftUpdate,
  DockAction,
  DockCommand,
  DockData,
  DockSnapshot,
  WorkspaceEvent,
  WorkspaceInitial,
  WorkspaceNavigation,
} from "../shared/desktop-workspace.js";
import type { DockIconState } from "../shared/dock-icon.js";
import type {
  DockDrag,
  DockRegion,
  DockSize,
} from "../shared/dock-position.js";
import type { FilePreviewInput } from "../shared/file-preview.js";
import type { FileSearchInput } from "../shared/file-search.js";
import type {
  GitDiffInput,
  GitOverview,
  GitOverviewSubscription,
  GitRecordInput,
} from "../shared/git.js";
import type { MenuItem, PageContextMenu } from "../shared/menu.js";
import type { OpenMode } from "../shared/open-mode.js";
import type {
  PrCommentInput,
  PrDecisionInput,
  PullRequestStatusRead,
} from "../shared/pr-details.js";
import type { SettingsScope } from "../shared/settings.js";
import type {
  SidebarSourceRequest,
  SidebarSourceWorkCall,
} from "../shared/sidebar-source.js";
import type { DesktopUpdateState } from "../shared/update.js";
import {
  VOICE_CAPTURE_MESSAGE,
  VOICE_PORT_MESSAGE,
  VOICE_REST_MESSAGE,
  type VoiceBubbleState,
  type VoiceCaptureCommand,
  type VoiceDictation,
  type VoiceKeysState,
  type VoiceLevels,
  type VoicePortMessage,
  type VoicePress,
  type VoiceReadAloud,
  type VoiceRestMessage,
  type VoiceStatus,
  type VoiceTranscript,
  type VoiceWindowChoice,
} from "../shared/voice.js";
import type {
  VoiceBubbleDrag,
  VoiceSpotsState,
} from "../shared/voice-bubble.js";

export interface ServerInfo {
  url: string | null;
  hasCodingAgent: boolean;
}

const api = {
  dockIconState: (): Promise<DockIconState> =>
    invoke("catamorphic:dock-icon-state"),
  dockIconSet: (bytes: Uint8Array): Promise<DockIconState> =>
    invoke("catamorphic:dock-icon-set", bytes),
  dockIconReset: (): Promise<DockIconState> =>
    invoke("catamorphic:dock-icon-reset"),
  onDockIconChanged: (
    listener: (state: DockIconState) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DockIconState) =>
      listener(state);
    ipcRenderer.on("catamorphic:dock-icon-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:dock-icon-changed", handler);
  },
  defaultBrowserState: (): Promise<DefaultBrowserState> =>
    invoke("catamorphic:default-browser-state"),
  defaultBrowserRequest: (): Promise<DefaultBrowserState> =>
    invoke("catamorphic:default-browser-request"),
  browserTakePendingUrls: (): Promise<string[]> =>
    invoke("catamorphic:browser-take-pending-urls"),
  onPendingBrowserUrls: (listener: () => void): (() => void) => {
    ipcRenderer.on("catamorphic:pending-browser-urls", listener);
    return () =>
      ipcRenderer.removeListener("catamorphic:pending-browser-urls", listener);
  },
  workspaceInitial: (): Promise<WorkspaceInitial> =>
    invoke("catamorphic:workspace-initial"),
  dockDraftGet: (localId: string): Promise<ChatDraft | null> =>
    invoke("catamorphic:dock-draft-get", localId),
  dockDraftSet: (localId: string, draft: ChatDraft): Promise<void> =>
    invoke("catamorphic:dock-draft-set", localId, draft),
  onDockDraft: (listener: (update: ChatDraftUpdate) => void): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      update: ChatDraftUpdate,
    ) => listener(update);
    ipcRenderer.on("catamorphic:dock-draft", handler);
    return () => ipcRenderer.removeListener("catamorphic:dock-draft", handler);
  },
  workspaceFlushed: (requestId: string, error?: string): Promise<void> =>
    invoke("catamorphic:workspace-flushed", requestId, error),
  workspaceClaim: (projectId: string): Promise<boolean> =>
    invoke("catamorphic:workspace-claim", projectId),
  workspaceNavigate: (input: WorkspaceNavigation): Promise<void> =>
    invoke("catamorphic:workspace-navigate", input),
  workspaceRelease: (projectId: string, released: boolean): Promise<void> =>
    invoke("catamorphic:workspace-release", projectId, released),
  workspaceHandoffPut: (projectId: string, snapshot: unknown): Promise<void> =>
    invoke("catamorphic:workspace-handoff-put", projectId, snapshot),
  workspaceHandoffTake: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:workspace-handoff-take", projectId),
  workspaceReady: (projectId: string): Promise<void> =>
    invoke("catamorphic:workspace-ready", projectId),
  workspaceActive: (projectId: string): Promise<void> =>
    invoke("catamorphic:workspace-active", projectId),
  dockPublish: (data: DockData): Promise<void> =>
    invoke("catamorphic:dock-publish", data),
  dockRemove: (projectId: string, localId: string): Promise<void> =>
    invoke("catamorphic:dock-remove", projectId, localId),
  dockSnapshot: (): Promise<DockSnapshot> =>
    invoke("catamorphic:dock-snapshot"),
  dockCommand: (command: DockCommand): Promise<void> =>
    invoke("catamorphic:dock-command", command),
  dockActivate: (localId?: string): Promise<void> =>
    invoke("catamorphic:dock-activate", localId),
  dockNewChat: (input?: { shortcut?: boolean }): Promise<void> =>
    invoke("catamorphic:dock-new-chat", input),
  dockAction: (
    localId: string,
    action: DockAction,
    message?: string,
  ): Promise<void> =>
    invoke("catamorphic:dock-action", localId, action, message),
  dockDrag: (input: DockDrag): Promise<void> =>
    invoke("catamorphic:dock-drag", input),
  dockResize: (size: DockSize): Promise<void> =>
    invoke("catamorphic:dock-resize", size),
  dockIgnoreMouse: (ignore: boolean): Promise<boolean> =>
    invoke("catamorphic:dock-ignore-mouse", ignore),
  dockShape: (
    rects: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
    }> | null,
  ): Promise<boolean> => invoke("catamorphic:dock-shape", rects),
  dockDetach: (detached: boolean): Promise<void> =>
    invoke("catamorphic:dock-detach", detached),
  dockMenu: (entries: readonly MenuItem[]): Promise<string | null> =>
    invoke("catamorphic:dock-menu", entries),
  voiceBubbleMenu: (entries: readonly MenuItem[]): Promise<string | null> =>
    invoke("catamorphic:voice-bubble-menu", entries),
  voiceBubbleState: (): Promise<VoiceBubbleState | null> =>
    invoke("catamorphic:voice-bubble-state"),
  voiceBubbleWindows: (): Promise<VoiceWindowChoice[]> =>
    invoke("catamorphic:voice-bubble-windows"),
  voiceBubbleWindow: (windowId: number): Promise<void> =>
    invoke("catamorphic:voice-bubble-window", windowId),
  voiceBubbleDrag: (input: VoiceBubbleDrag): Promise<void> =>
    invoke("catamorphic:voice-bubble-drag", input),
  voiceSpotsState: (): Promise<VoiceSpotsState | null> =>
    invoke("catamorphic:voice-bubble-spots-state"),
  onVoiceSpots: (listener: (state: VoiceSpotsState) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      value: VoiceSpotsState,
    ) => listener(value);
    ipcRenderer.on("catamorphic:voice-bubble-spots", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:voice-bubble-spots", handler);
  },
  onVoiceBubble: (listener: (state: VoiceBubbleState) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      value: VoiceBubbleState,
    ) => listener(value);
    ipcRenderer.on("catamorphic:voice-bubble", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:voice-bubble", handler);
  },
  dockRegion: (region: DockRegion | null): Promise<void> =>
    invoke("catamorphic:dock-region", region),
  onDockSnapshot: (
    listener: (snapshot: DockSnapshot) => void,
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      snapshot: DockSnapshot,
    ) => listener(snapshot);
    ipcRenderer.on("catamorphic:dock-snapshot", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:dock-snapshot", handler);
  },
  onWorkspaceEvent: (
    listener: (event: WorkspaceEvent) => void,
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      event: WorkspaceEvent,
    ) => listener(event);
    ipcRenderer.on("catamorphic:workspace-event", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:workspace-event", handler);
  },
  getServerState: (): Promise<ServerInfo> => invoke("catamorphic:server-state"),
  updateState: (): Promise<DesktopUpdateState> =>
    invoke("catamorphic:update-state"),
  updateCheck: (): Promise<void> => invoke("catamorphic:update-check"),
  updateDismiss: (messageKey: string): Promise<void> =>
    invoke("catamorphic:update-dismiss", messageKey),
  updateDownload: (): Promise<void> => invoke("catamorphic:update-download"),
  updateInstall: (): Promise<void> => invoke("catamorphic:update-install"),
  updateMove: (): Promise<void> => invoke("catamorphic:update-move"),
  onUpdateStateChanged: (
    listener: (state: DesktopUpdateState) => void,
  ): (() => void) => {
    const handler = (_event: unknown, state: DesktopUpdateState) =>
      listener(state);
    ipcRenderer.on("catamorphic:update-state-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:update-state-changed", handler);
  },

  /**
   * Absolute filesystem path of a pasted/dropped File, "" when it has none
   * (clipboard bitmaps, synthetic Files). Lets the composer attach any
   * file at least as a path pill the agent can read itself.
   */
  pathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },

  filePreview: (input: FilePreviewInput): Promise<ResourcePreview> =>
    invoke("catamorphic:file-preview", input),
  projectImage: (input: {
    projectId: string;
    filePath: string;
  }): Promise<string | null> => invoke("catamorphic:project-image", input),

  composerFileSave: (input: {
    projectId: string;
    name: string;
    bytes: Uint8Array;
  }): Promise<{ path: string; name: string }> =>
    invoke("catamorphic:composer-file-save", input),

  // --- window ↔ profile ---
  windowProfile: (): Promise<string> => invoke("catamorphic:window-profile"),
  windowSetProfile: (profileId: string): Promise<string> =>
    invoke("catamorphic:window-set-profile", profileId),
  openProfileWindow: (profileId: string): Promise<void> =>
    invoke("catamorphic:open-profile-window", profileId),
  profileConnections: (profileId: string): Promise<unknown> =>
    invoke("catamorphic:profile-connections", profileId),

  // --- per-profile agents ---
  agentsList: (): Promise<unknown> => invoke("catamorphic:agents-list"),
  agentsCreate: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:agents-create", input),
  agentsUpdate: (id: string, patch: unknown): Promise<unknown> =>
    invoke("catamorphic:agents-update", id, patch),
  agentsRemove: (id: string): Promise<boolean> =>
    invoke("catamorphic:agents-remove", id),
  agentsSetDefault: (id: string): Promise<void> =>
    invoke("catamorphic:agents-set-default", id),
  agentsSetProjectDefault: (
    projectId: string,
    agentId: string | null,
  ): Promise<void> =>
    invoke("catamorphic:agents-set-project-default", projectId, agentId),
  projectAgentsSetDefault: (
    projectId: string,
    slug: string | null,
  ): Promise<void> =>
    invoke("catamorphic:project-agents-set-default", projectId, slug),
  agentModels: (id: string): Promise<unknown> =>
    invoke("catamorphic:agent-models", id),
  projectAgentsList: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:project-agents-list", projectId),
  projectAgentApprove: (
    projectId: string,
    slug: string,
    reviewedHash: string,
  ): Promise<{ ok: boolean; error?: string }> =>
    invoke("catamorphic:project-agent-approve", projectId, slug, reviewedHash),
  agentSetupStatus: (): Promise<{
    claudeCode: boolean;
    codex: boolean;
    /** Where the person's Hermes is installed, if it is. */
    hermes: string | null;
  }> => invoke("catamorphic:agent-setup-status"),
  claudeCodeStatus: (): Promise<ClaudeCodeInstallStatus | null> =>
    invoke("catamorphic:claude-code-status"),
  claudeCodeUpdate: (): Promise<{
    output: string;
    status: ClaudeCodeInstallStatus;
  }> => invoke("catamorphic:claude-code-update"),
  agentLogin: (
    id: string,
  ): Promise<{ started: boolean; command?: string; error?: string }> =>
    invoke("catamorphic:agent-login", id),
  agentLoginStatus: (id: string): Promise<boolean> =>
    invoke("catamorphic:agent-login-status", id),
  /** Fresh commands for the selected harness and session checkout. */
  agentCommands: (input: {
    projectId: string;
    agentId: string;
    sessionId?: string;
  }): Promise<AgentCommandsResult> =>
    invoke("catamorphic:agent-commands", input),
  /** The model the harness runs here when nothing pins one. */
  agentDefaultModel: (input: {
    projectId: string;
    agentId: string;
    sessionId?: string;
  }): Promise<AgentDefaultModelResult> =>
    invoke("catamorphic:agent-default-model", input),
  /**
   * Proactive auth probe: what is knowably wrong before a send, plus
   * main's verdict on whether a one-click re-login flow exists.
   */
  agentAuthHealth: (
    id: string,
  ): Promise<{ health: "ok" | "expired" | "missing"; reauth: boolean }> =>
    invoke("catamorphic:agent-auth-health", id),
  /** A shown sign-in failure, which main runs again once it is fixed. */
  agentAuthFailureShown: (failure: {
    projectId: string;
    sessionId: string;
    turnId: string;
    agentId: string;
  }): Promise<void> => invoke("catamorphic:agent-auth-failure-shown", failure),
  /** Whole-machine transcript scan for the usage page (ADR 0057). */
  usageSummary: (days: number): Promise<unknown> =>
    invoke("catamorphic:usage-summary", days),
  /** Fired on OS wake — sessions may have expired; re-probe. */
  onAgentAuthMaybeChanged: (listener: () => void): (() => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:agent-auth-maybe-changed", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:agent-auth-maybe-changed",
        handler,
      );
  },
  onAgentsChanged: (listener: (data: unknown) => void): (() => void) => {
    const handler = (_event: unknown, data: unknown) => listener(data);
    ipcRenderer.on("catamorphic:agents-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:agents-changed", handler);
  },
  onAgentLoginFinished: (
    listener: (result: { agentId: string; ok: boolean }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      result: { agentId: string; ok: boolean },
    ) => listener(result);
    ipcRenderer.on("catamorphic:agent-login-finished", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:agent-login-finished", handler);
  },
  /** First-use harness download ticks while a sign-in is starting. */
  onAgentLoginProgress: (
    listener: (progress: {
      agentId: string;
      receivedBytes: number;
      totalBytes: number;
    }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      progress: { agentId: string; receivedBytes: number; totalBytes: number },
    ) => listener(progress);
    ipcRenderer.on("catamorphic:agent-login-progress", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:agent-login-progress", handler);
  },

  // --- profile MCP connections + connectors ---
  connectionsList: (): Promise<unknown> =>
    invoke("catamorphic:connections-list"),
  connectionsCreate: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:connections-create", input),
  connectionsUpdate: (id: string, patch: unknown): Promise<unknown> =>
    invoke("catamorphic:connections-update", id, patch),
  connectionsRemove: (id: string): Promise<boolean> =>
    invoke("catamorphic:connections-remove", id),
  projectWorkflowTools: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:project-workflow-tools", projectId),
  connectionsSetPolicy: (id: string, policy: unknown): Promise<boolean> =>
    invoke("catamorphic:connections-set-policy", id, policy),
  connectionsProbe: (id: string): Promise<unknown> =>
    invoke("catamorphic:connections-probe", id),
  connectionsAuthorize: (id: string): Promise<unknown> =>
    invoke("catamorphic:connections-authorize", id),
  connectorsSearch: (query: string): Promise<unknown> =>
    invoke("catamorphic:connectors-search", query),
  connectorsSearchPlugins: (query: string): Promise<unknown> =>
    invoke("catamorphic:connectors-search-plugins", query),
  connectorsSearchRegistry: (query: string): Promise<unknown> =>
    invoke("catamorphic:connectors-search-registry", query),
  connectorsList: (): Promise<unknown> => invoke("catamorphic:connectors-list"),
  connectorsInstallRegistry: (
    registryName: string,
    secrets: Record<string, string>,
  ): Promise<unknown> =>
    invoke("catamorphic:connectors-install-registry", registryName, secrets),
  connectorsInstallPlugin: (
    marketplace: string,
    pluginName: string,
  ): Promise<unknown> =>
    invoke("catamorphic:connectors-install-plugin", marketplace, pluginName),
  connectorsCodexComputerUse: (): Promise<unknown> =>
    invoke("catamorphic:connectors-codex-computer-use"),
  connectorsRemove: (name: string): Promise<boolean> =>
    invoke("catamorphic:connectors-remove", name),
  onConnectionsChanged: (listener: (data: unknown) => void): (() => void) => {
    const handler = (_event: unknown, data: unknown) => listener(data);
    ipcRenderer.on("catamorphic:connections-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:connections-changed", handler);
  },
  workspaceStateGet: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:workspace-state-get", projectId),
  workspaceStateSet: (projectId: string, snapshot: unknown): Promise<void> =>
    invoke("catamorphic:workspace-state-set", projectId, snapshot),
  /** This computer's chats may have changed (ADR 0229). */
  onSessionsChanged: (listener: () => void): (() => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:sessions-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:sessions-changed", handler);
  },
  onGitChanged: (listener: (data: unknown) => void): (() => void) => {
    const handler = (_event: unknown, data: unknown) => listener(data);
    ipcRenderer.on("catamorphic:git-changed", handler);
    return () => ipcRenderer.removeListener("catamorphic:git-changed", handler);
  },

  // --- MCP Apps (embedded views for connection tools) ---
  appGuestDocument: (input: {
    url: string;
    mountId: string;
  }): Promise<string> => invoke("catamorphic:app-guest-document", input),
  appGuestClose: (input: { url: string }): Promise<void> =>
    invoke("catamorphic:app-guest-close", input),
  pdfGuestDocument: (input: {
    projectId: string;
    filePath: string;
  }): Promise<string> => invoke("catamorphic:pdf-guest-document", input),
  mcpAppsUiTools: (): Promise<unknown> =>
    invoke("catamorphic:mcp-apps-ui-tools"),
  mcpAppsView: (input: {
    projectId: string;
    sessionId: string;
    toolKey: string;
    toolUseId: string;
  }): Promise<unknown> => invoke("catamorphic:mcp-apps-view", input),
  mcpAppsClose: (mountId: string): Promise<void> =>
    invoke("catamorphic:mcp-apps-close", mountId),
  mcpAppsCall: (
    mountId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> =>
    invoke("catamorphic:mcp-apps-call", mountId, toolName, args),

  // --- OpenRouter catalog (searchable model selector, best-free default) ---
  openrouterModels: (): Promise<unknown> =>
    invoke("catamorphic:openrouter-models"),

  // --- import from other browsers ---
  historyQuery: (input: unknown) => invoke("catamorphic:history-query", input),
  historyRecord: (input: unknown) =>
    invoke("catamorphic:history-record", input),
  historyRemove: (id: string) => invoke("catamorphic:history-remove", id),
  historyClear: () => invoke("catamorphic:history-clear"),
  paletteRecord: (input: unknown) =>
    invoke("catamorphic:palette-record", input),
  paletteSignals: () => invoke("catamorphic:palette-signals"),
  onHistoryChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:history-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:history-changed", handler);
  },
  browserImportList: (): Promise<unknown[]> =>
    invoke("catamorphic:browser-import-list"),
  browserImportRun: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:browser-import-run", input),
  passwordFileImport: (input: { profileId: string }): Promise<unknown> =>
    invoke("catamorphic:password-file-import", input),
  passwordFileUnlock: (input: {
    profileId: string;
    token: string;
    password: string;
  }): Promise<unknown> => invoke("catamorphic:password-file-unlock", input),
  passwordFileKeyFile: (input: {
    token: string;
    clear?: boolean;
  }): Promise<unknown> => invoke("catamorphic:password-file-key-file", input),
  passwordFileForget: (input: { token: string }): Promise<void> =>
    invoke("catamorphic:password-file-forget", input),

  devUpdateRestart: (options?: { abort?: boolean }): Promise<boolean> =>
    invoke("catamorphic:dev-update-restart", options),
  devWindow: (action: string, width?: number, height?: number) =>
    invoke("catamorphic:dev-window", action, width, height),
  defaultProjectsDir: (): Promise<string> =>
    invoke("catamorphic:default-projects-dir"),
  pickFolder: (opts?: {
    title?: string;
    defaultPath?: string;
  }): Promise<string | null> => invoke("catamorphic:pick-folder", opts),
  createProject: (input: {
    name: string;
    rootPath: string;
    importExisting?: boolean;
  }): Promise<{ id: string; name: string }> =>
    invoke("catamorphic:project-create", input),
  ensureDefaultProject: (): Promise<{ id: string; name: string }> =>
    invoke("catamorphic:project-ensure-default"),
  deleteProject: (input: {
    projectId: string;
    trashFolder?: boolean;
  }): Promise<void> => invoke("catamorphic:project-delete", input),
  projectRoot: (projectId: string): Promise<string | null> =>
    invoke("catamorphic:project-root", projectId),
  revealFolder: (folderPath: string): Promise<void> =>
    invoke("catamorphic:reveal-folder", folderPath),
  copyFileToClipboard: (filePath: string): Promise<void> =>
    invoke("catamorphic:copy-file-to-clipboard", filePath),
  sayFileActionFailed: (input: {
    message: string;
    detail: string;
  }): Promise<void> => invoke("catamorphic:file-action-failed", input),
  editorFileRead: (input: { filePath: string }): Promise<{ content: string }> =>
    invoke("catamorphic:editor-file-read", input),
  projectLocalFiles: (projectId: string): Promise<Array<{ path: string }>> =>
    invoke("catamorphic:project-local-files", projectId),
  editorFileWrite: (input: {
    filePath: string;
    content: string;
    expectedContent: string;
  }): Promise<void> => invoke("catamorphic:editor-file-write", input),
  editorFileRename: (input: {
    filePath: string;
    name: string;
  }): Promise<string> => invoke("catamorphic:editor-file-rename", input),
  personalFileCreate: (input: {
    projectId: string;
    extension: string;
  }): Promise<string> => invoke("catamorphic:personal-file-create", input),
  projectOpenFile: (projectId: string, filePath: string): Promise<void> =>
    invoke("catamorphic:project-open-file", projectId, filePath),
  authorizationStatus: (): Promise<{
    label: string;
    expiresAt: number;
  } | null> => invoke("catamorphic:authorization-status"),
  onAuthorizationChanged: (listener: () => void): (() => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:authorization-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:authorization-changed", handler);
  },
  authorizationCancel: (): Promise<void> =>
    invoke("catamorphic:authorization-cancel"),
  authorizationContinueBrowser: (): Promise<void> =>
    invoke("catamorphic:authorization-continue-browser"),
  githubConnectStart: (): Promise<{
    userCode: string;
    verificationUri: string;
  }> => invoke("catamorphic:github-connect-start"),
  githubConnectCancel: (): Promise<void> =>
    invoke("catamorphic:github-connect-cancel"),
  githubDisconnect: (): Promise<void> =>
    invoke("catamorphic:github-disconnect"),
  githubManageRepos: (): Promise<void> =>
    invoke("catamorphic:github-manage-repos"),
  githubImport: (input: {
    fullName: string;
    name?: string;
    rootPath: string;
  }): Promise<{ id: string; name: string }> =>
    invoke("catamorphic:github-import", input),
  onGithubConnected: (listener: (result: unknown) => void): (() => void) => {
    const handler = (_event: unknown, result: unknown) => listener(result);
    ipcRenderer.on("catamorphic:github-connected", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:github-connected", handler);
  },
  // Continue on mobile (QR pairing).
  mobilePairingStart: (context?: unknown): Promise<unknown> =>
    invoke("catamorphic:mobile-pairing-start", context),
  sessionIsIncognito: (sessionId: string): Promise<boolean> =>
    invoke("catamorphic:session-is-incognito", sessionId),
  sessionSetIncognito: (
    sessionId: string,
    incognito: boolean,
  ): Promise<unknown> =>
    invoke("catamorphic:session-set-incognito", sessionId, incognito),
  projectAllowIncognito: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:project-allow-incognito", projectId),
  projectStartingActions: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:project-starting-actions", projectId),
  sessionMoveEligibility: (
    projectId: string,
    sessionId: string,
  ): Promise<unknown> =>
    invoke("catamorphic:session-move-eligibility", projectId, sessionId),
  sessionMoveToServer: (
    projectId: string,
    sessionId: string,
  ): Promise<unknown> =>
    invoke("catamorphic:session-move-to-server", projectId, sessionId),
  mobilePairingDevices: (): Promise<unknown> =>
    invoke("catamorphic:mobile-pairing-devices"),
  mobilePairingRevoke: (deviceId: string): Promise<unknown> =>
    invoke("catamorphic:mobile-pairing-revoke", deviceId),
  // Remote projects (ADR 0055).
  remoteParseLink: (link: string): Promise<unknown> =>
    invoke("catamorphic:remote-parse-link", link),
  remoteConnect: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-connect", input),
  remoteEnableLocalExecution: (input: {
    projectId: string;
    environment: string;
  }) => invoke("catamorphic:remote-enable-local-execution", input),
  remoteAuthority: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:remote-authority", projectId),
  remotePreviewOpen: (input: {
    projectId: string;
    sessionId: string;
    port: number;
  }): Promise<{ url: string }> =>
    invoke("catamorphic:remote-preview-open", input),
  remoteStatus: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:remote-status", projectId),
  remoteSync: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:remote-sync", projectId),
  remoteShip: (input: {
    projectId: string;
    paths: string[];
    resolveConflicts?: string[];
  }): Promise<unknown> => invoke("catamorphic:remote-ship", input),
  remoteHistory: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-history", input),
  remoteReadVersion: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-read-version", input),
  remotePublish: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-publish", input),
  remotePropose: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-propose", input),
  remotePublishProgram: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-publish-program", input),
  remoteReconnect: (projectId: string): Promise<{ ok: true }> =>
    invoke("catamorphic:remote-reconnect", projectId),
  remoteMembers: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:remote-members", projectId),
  remoteAdmissionDecide: (input: unknown): Promise<void> =>
    invoke("catamorphic:remote-admission-decide", input),
  remoteMemberSetRoles: (input: unknown): Promise<void> =>
    invoke("catamorphic:remote-member-set-roles", input),
  remoteMemberInvite: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-member-invite", input),
  remoteSecrets: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-secrets", input),
  remoteSecretSet: (input: unknown): Promise<void> =>
    invoke("catamorphic:remote-secret-set", input),
  remoteSecretDelete: (input: unknown): Promise<void> =>
    invoke("catamorphic:remote-secret-delete", input),
  remoteMachines: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:remote-machines", projectId),
  remoteHarnessSignIn: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-harness-sign-in", input),
  remoteHarnessSignInStatus: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-harness-sign-in-status", input),
  remoteHarnessSignInCode: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-harness-sign-in-code", input),
  remoteHarnessSignInCancel: (input: unknown): Promise<void> =>
    invoke("catamorphic:remote-harness-sign-in-cancel", input),
  remoteHarnessSignOut: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-harness-sign-out", input),
  openSignInLink: (url: string): Promise<void> =>
    invoke("catamorphic:open-sign-in-link", url),
  remoteServiceConnections: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:remote-service-connections", projectId),
  remoteServiceConnectionCreate: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-service-connection-create", input),
  remoteServiceConnectionAuthorize: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-service-connection-authorize", input),
  remoteServiceConnectionComplete: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:remote-service-connection-complete", input),
  remoteServiceConnectionRevoke: (input: unknown): Promise<void> =>
    invoke("catamorphic:remote-service-connection-revoke", input),
  personalEnvironment: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:personal-environment", projectId),
  personalEnvironmentSync: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:personal-environment-sync", projectId),
  personalEnvironmentAddFiles: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:personal-environment-add-files", projectId),
  personalEnvironmentRemoveFile: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:personal-environment-remove-file", input),
  personalEnvironmentConfigFile: (projectId: string): Promise<string> =>
    invoke("catamorphic:personal-environment-config-file", projectId),
  onPersonalEnvironmentChanged: (
    listener: (change: { profileId: string; projectId: string }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      change: { profileId: string; projectId: string },
    ) => listener(change);
    ipcRenderer.on("catamorphic:personal-environment-changed", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:personal-environment-changed",
        handler,
      );
  },
  remoteDisconnect: (projectId: string): Promise<void> =>
    invoke("catamorphic:remote-disconnect", projectId),
  remoteTakePendingLink: (): Promise<string | null> =>
    invoke("catamorphic:remote-take-pending-link"),
  onConnectLink: (listener: (link: string) => void): (() => void) => {
    const handler = (_event: unknown, link: string) => listener(link);
    ipcRenderer.on("catamorphic:connect-link", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:connect-link", handler);
  },
  getKeybindings: (): Promise<Record<string, string>> =>
    invoke("catamorphic:keybindings-get"),
  setKeybindings: (
    bindings: Record<string, string>,
  ): Promise<Record<string, string>> =>
    invoke("catamorphic:keybindings-set", bindings),
  keybindingsFile: (): Promise<string> =>
    invoke("catamorphic:keybindings-file"),
  onKeybindingsChanged: (
    listener: (bindings: Record<string, string>) => void,
  ): (() => void) => {
    const handler = (_event: unknown, bindings: Record<string, string>) =>
      listener(bindings);
    ipcRenderer.on("catamorphic:keybindings-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:keybindings-changed", handler);
  },
  // --- per-profile app preferences (notifications) ---
  getSettings: (input: unknown = {}): Promise<unknown> =>
    invoke("catamorphic:settings-get", input),
  setSettings: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:settings-set", input),
  getPrefs: (): Promise<unknown> => invoke("catamorphic:prefs-get"),
  setPrefs: (patch: unknown): Promise<unknown> =>
    invoke("catamorphic:prefs-set", patch),
  onPrefsChanged: (listener: (prefs: unknown) => void): (() => void) => {
    const handler = (_event: unknown, prefs: unknown) => listener(prefs);
    ipcRenderer.on("catamorphic:prefs-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:prefs-changed", handler);
  },
  windowFocus: (): Promise<void> => invoke("catamorphic:window-focus"),
  windowSetControlsVisible: (visible: boolean): Promise<void> =>
    invoke("catamorphic:window-controls-visible", visible),
  windowSetSidebarEdgeEnabled: (
    enabled: boolean,
    width?: number,
  ): Promise<void> =>
    invoke("catamorphic:sidebar-edge-enabled", enabled, width),
  onSidebarPointerZone: (
    listener: (zone: "edge" | "inside" | "outside") => void,
  ): (() => void) => {
    const handler = (_event: unknown, zone: "edge" | "inside" | "outside") =>
      listener(zone);
    ipcRenderer.on("catamorphic:sidebar-pointer-zone", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:sidebar-pointer-zone", handler);
  },

  getTheme: (projectId?: string, scope?: SettingsScope): Promise<unknown> =>
    invoke("catamorphic:theme-get", projectId, scope),
  setTheme: (
    config: unknown,
    projectId?: string,
    scope?: SettingsScope,
  ): Promise<unknown> =>
    invoke("catamorphic:theme-set", config, projectId, scope),
  themeConfig: (projectId?: string, scope?: SettingsScope) =>
    invoke("catamorphic:theme-config", projectId, scope),
  themePresets: (): Promise<unknown[]> => invoke("catamorphic:theme-presets"),
  themeFile: (projectId?: string, scope?: SettingsScope): Promise<string> =>
    invoke("catamorphic:theme-file", projectId, scope),
  onThemeChanged: (listener: (theme: unknown) => void): (() => void) => {
    const handler = (_event: unknown, theme: unknown) => listener(theme);
    ipcRenderer.on("catamorphic:theme-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:theme-changed", handler);
  },
  onCloseSurface: (listener: () => void): (() => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:close-surface", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:close-surface", handler);
  },
  onServerChanged: (listener: (info: ServerInfo) => void): (() => void) => {
    const handler = (_event: unknown, info: ServerInfo) => listener(info);
    ipcRenderer.on("catamorphic:server-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:server-changed", handler);
  },

  // --- browser tabs ---
  webviewPreloadPath: (): Promise<string> =>
    invoke("catamorphic:webview-preload"),
  browserPrepareProfile: (
    profileId: string,
    incognito = false,
  ): Promise<string> =>
    invoke("catamorphic:browser-prepare-profile", { profileId, incognito }),

  // --- site settings (ADR 0150) ---
  siteSettingsGet: (input: { origin: string }): Promise<unknown> =>
    invoke("catamorphic:site-settings-get", input),
  siteSettingsSet: (input: {
    origin: string;
    kind: string;
    state: string;
  }): Promise<unknown> => invoke("catamorphic:site-settings-set", input),
  siteSettingsReset: (input: { origin: string }): Promise<void> =>
    invoke("catamorphic:site-settings-reset", input),
  siteSettingsClearData: (input: { origin: string }): Promise<void> =>
    invoke("catamorphic:site-settings-clear-data", input),
  siteSettingsList: (): Promise<unknown> =>
    invoke("catamorphic:site-settings-list"),
  siteSettingsOpenSystemPrivacy: (input: { kind: string }): Promise<void> =>
    invoke("catamorphic:site-settings-open-system-privacy", input),

  // --- downloads (ADR 0153) ---
  downloadsList: (): Promise<unknown> => invoke("catamorphic:downloads-list"),
  downloadsReveal: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:downloads-reveal", input),
  downloadsPause: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:downloads-pause", input),
  downloadsResume: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:downloads-resume", input),
  downloadsCancel: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:downloads-cancel", input),
  downloadsRemove: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:downloads-remove", input),
  downloadsClear: (): Promise<void> => invoke("catamorphic:downloads-clear"),
  downloadsOpenFolder: (): Promise<void> =>
    invoke("catamorphic:downloads-open-folder"),
  onDownloadsChanged: (listener: (downloads: unknown) => void) => {
    const handler = (_event: unknown, payload: { downloads: unknown }) =>
      listener(payload.downloads);
    ipcRenderer.on("catamorphic:downloads-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:downloads-changed", handler);
  },
  // --- Chrome extensions (ADR 0203) ---
  extensionsState: (): Promise<unknown> =>
    invoke("catamorphic:extensions-state"),
  extensionsSetEnabled: (input: {
    id: string;
    enabled: boolean;
  }): Promise<void> => invoke("catamorphic:extensions-set-enabled", input),
  extensionsSetPinned: (input: {
    id: string;
    pinned: boolean;
  }): Promise<void> => invoke("catamorphic:extensions-set-pinned", input),
  extensionsRemove: (input: { id: string }): Promise<boolean> =>
    invoke("catamorphic:extensions-remove", input),
  extensionsDeveloperMode: (input: { enabled: boolean }): Promise<void> =>
    invoke("catamorphic:extensions-developer-mode", input),
  extensionsLoadUnpacked: (): Promise<unknown> =>
    invoke("catamorphic:extensions-load-unpacked"),
  extensionsReload: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:extensions-reload", input),
  extensionsUpdateNow: (): Promise<void> =>
    invoke("catamorphic:extensions-update-now"),
  extensionsReviewUpdate: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:extensions-review-update", input),
  extensionsOpenOptions: (input: { id: string }): Promise<void> =>
    invoke("catamorphic:extensions-open-options", input),
  extensionsActions: (input: { guestId: number | null }): Promise<unknown> =>
    invoke("catamorphic:extensions-actions", input),
  extensionsActionClick: (input: {
    id: string;
    guestId: number | null;
  }): Promise<unknown> => invoke("catamorphic:extensions-action-click", input),
  extensionsActionMenu: (input: {
    id: string;
    guestId: number | null;
  }): Promise<void> => invoke("catamorphic:extensions-action-menu", input),
  extensionsTabsReport: (input: {
    reporter: string;
    visible: boolean;
    guestIds: number[];
    activeGuestId: number | null;
  }): Promise<void> => invoke("catamorphic:extensions-tabs-report", input),
  extensionsWindowRespond: (payload: {
    id: number;
    result: { guestId?: number } | null;
  }): void =>
    ipcRenderer.send("catamorphic:extensions-window-response", payload),
  extensionsViewAttached: (input: {
    guestId: number;
    extensionId: string;
    kind: "popup" | "side-panel";
    tabGuestId: number | null;
  }): Promise<void> => invoke("catamorphic:extensions-view-attached", input),
  extensionsFocusPopup: (input: { guestId: number }): Promise<void> =>
    invoke("catamorphic:extensions-focus-popup", input),
  extensionsSidePanels: (): Promise<unknown> =>
    invoke("catamorphic:extensions-side-panels"),
  extensionsSidePanelClose: (input: { guestId: number }): Promise<void> =>
    invoke("catamorphic:extensions-side-panel-close", input),
  extensionsDebugging: (): Promise<unknown> =>
    invoke("catamorphic:extensions-debugging"),
  extensionsDebuggerStop: (input: { guestId: number }): Promise<void> =>
    invoke("catamorphic:extensions-debugger-stop", input),
  extensionsPromptAnswer: (input: {
    id: string;
    accept: boolean;
  }): Promise<void> => invoke("catamorphic:extensions-prompt-answer", input),
  extensionsPrompts: (): Promise<unknown> =>
    invoke("catamorphic:extensions-prompts"),
  onExtensionsChanged: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:extensions-changed", handler);
  },
  onExtensionActionsChanged: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-actions-changed", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:extensions-actions-changed",
        handler,
      );
  },
  onExtensionWindowRequest: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-window-request", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:extensions-window-request",
        handler,
      );
  },
  onExtensionPopupSize: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-popup-size", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:extensions-popup-size", handler);
  },
  onExtensionsClosePopups: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:extensions-close-popups", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:extensions-close-popups",
        handler,
      );
  },
  onExtensionSidePanel: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-side-panel", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:extensions-side-panel", handler);
  },
  onExtensionDebuggingChanged: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-debugging-changed", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:extensions-debugging-changed",
        handler,
      );
  },
  onExtensionPrompt: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-prompt", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:extensions-prompt", handler);
  },
  onExtensionPromptWithdrawn: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-prompt-withdrawn", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:extensions-prompt-withdrawn",
        handler,
      );
  },
  onExtensionInstalled: (listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("catamorphic:extensions-installed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:extensions-installed", handler);
  },
  // Page dialogs in browser tabs (ADR 0227).
  pageDialogs: (input: { guestId: number }): Promise<unknown[]> =>
    invoke("catamorphic:page-dialogs", input),
  pageDialogAnswer: (input: unknown): Promise<boolean> =>
    invoke("catamorphic:page-dialog-answer", input),
  onPageDialogs: (listener: (change: unknown) => void) => {
    const handler = (_event: unknown, change: unknown) => listener(change);
    ipcRenderer.on("catamorphic:page-dialogs-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:page-dialogs-changed", handler);
  },
  // Sent, not invoked: it must reach main before the navigation it names.
  browserUnloadIntent: (input: { guestId: number; intent: unknown }): void =>
    ipcRenderer.send("catamorphic:browser-unload-intent", input),
  browserCloseAsk: (input: {
    guestId: number;
    requestId: string;
    preserve: boolean;
  }): Promise<string> => invoke("catamorphic:browser-close-ask", input),
  browserCloseCancel: (input: {
    guestId: number;
    requestId: string;
  }): Promise<void> => invoke("catamorphic:browser-close-cancel", input),
  browserCloseApproved: (input: {
    guestId: number;
    requestId: string;
  }): Promise<boolean> => invoke("catamorphic:browser-close-approved", input),
  onBrowserCloseAnswer: (listener: (answer: unknown) => void) => {
    const handler = (_event: unknown, answer: unknown) => listener(answer);
    ipcRenderer.on("catamorphic:browser-close-answer", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-close-answer", handler);
  },

  sitePermissionAnswer: (input: {
    id: string;
    decision: string;
    remember: boolean;
  }): Promise<boolean> => invoke("catamorphic:site-permission-answer", input),
  onSitePermissionRequest: (listener: (request: unknown) => void) => {
    const handler = (_event: unknown, request: unknown) => listener(request);
    ipcRenderer.on("catamorphic:site-permission-request", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:site-permission-request",
        handler,
      );
  },
  screenShareSources: (input: {
    kinds: string[];
    requestId?: string;
  }): Promise<unknown> => invoke("catamorphic:screen-share-sources", input),
  screenShareThumbnails: (input: { guestIds: number[] }): Promise<unknown> =>
    invoke("catamorphic:screen-share-thumbnails", input),
  screenShareAnswer: (input: {
    requestId: string;
    choice: unknown;
  }): Promise<boolean> => invoke("catamorphic:screen-share-answer", input),
  onScreenShareRequest: (listener: (request: unknown) => void) => {
    const handler = (_event: unknown, request: unknown) => listener(request);
    ipcRenderer.on("catamorphic:screen-share-request", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:screen-share-request", handler);
  },
  onScreenShareWithdrawn: (listener: (payload: { ids: string[] }) => void) => {
    const handler = (_event: unknown, payload: { ids: string[] }) =>
      listener(payload);
    ipcRenderer.on("catamorphic:screen-share-withdrawn", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:screen-share-withdrawn", handler);
  },
  onScreenShareTabState: (listener: (update: unknown) => void) => {
    const handler = (_event: unknown, update: unknown) => listener(update);
    ipcRenderer.on("catamorphic:screen-share-tab-state", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:screen-share-tab-state", handler);
  },
  onSitePermissionWithdrawn: (
    listener: (payload: { ids: string[] }) => void,
  ) => {
    const handler = (_event: unknown, payload: { ids: string[] }) =>
      listener(payload);
    ipcRenderer.on("catamorphic:site-permission-withdrawn", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:site-permission-withdrawn",
        handler,
      );
  },
  onPasskeyRequest: (listener: (request: unknown) => void) => {
    const handler = (_event: unknown, request: unknown) => listener(request);
    ipcRenderer.on("catamorphic:passkey-request", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:passkey-request", handler);
  },
  onPasskeySettled: (listener: (payload: { ids: string[] }) => void) => {
    const handler = (_event: unknown, payload: { ids: string[] }) =>
      listener(payload);
    ipcRenderer.on("catamorphic:passkey-settled", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:passkey-settled", handler);
  },
  passkeyRequests: (): Promise<unknown[]> =>
    invoke("catamorphic:passkey-requests"),
  passkeyCancel: (input: { id: string }): Promise<boolean> =>
    invoke("catamorphic:passkey-cancel", input),
  passkeyUse: (input: { id: string; passkeyId: string }): Promise<unknown> =>
    invoke("catamorphic:passkey-use", input),
  passkeySave: (input: { id: string }): Promise<unknown> =>
    invoke("catamorphic:passkey-save", input),
  passkeyAutofill: (input: { guestId: number }): Promise<unknown> =>
    invoke("catamorphic:passkey-autofill", input),
  passkeyAutofillUse: (input: {
    guestId: number;
    requestId: string;
    passkeyId: string;
  }): Promise<unknown> => invoke("catamorphic:passkey-autofill-use", input),
  onSiteSystemRefusal: (listener: (notice: unknown) => void) => {
    const handler = (_event: unknown, notice: unknown) => listener(notice);
    ipcRenderer.on("catamorphic:site-permission-system-refused", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:site-permission-system-refused",
        handler,
      );
  },
  onSiteSettingsChanged: (
    listener: (change: { profileId: string; origin: string | null }) => void,
  ) => {
    const handler = (
      _event: unknown,
      change: { profileId: string; origin: string | null },
    ) => listener(change);
    ipcRenderer.on("catamorphic:site-settings-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:site-settings-changed", handler);
  },
  browserNavigationHistory: (input: {
    guestId: number;
  }): Promise<BrowserHistory | null> =>
    invoke("catamorphic:browser-navigation-history", input),
  browserSleepBlocker: (input: {
    guestId: number;
  }): Promise<BrowserSleepBlocker | null> =>
    invoke("catamorphic:browser-sleep-blocker", input),
  browserSleep: (input: { guestId: number }): Promise<string | null> =>
    invoke("catamorphic:browser-sleep", input),
  browserSleepMinute: (): Promise<number> =>
    invoke("catamorphic:browser-sleep-minute"),
  browserSleepRelease: (input: { snapshotId: string }): Promise<void> =>
    invoke("catamorphic:browser-sleep-release", input),
  browserRecordHistory: (input: unknown): Promise<void> =>
    invoke("catamorphic:browser-history-record", input),
  browserRetitleHistory: (input: {
    url: string;
    title: string;
  }): Promise<void> => invoke("catamorphic:browser-history-retitle", input),
  browserSetHistoryFavicon: (input: {
    url: string;
    faviconUrl: string;
  }): Promise<void> => invoke("catamorphic:browser-history-favicon", input),
  windowImage: (input: WindowImageRequest): Promise<string | null> =>
    invoke("catamorphic:window-image", input),
  browserSuggest: (input: {
    profileId: string;
    query: string;
  }): Promise<{
    matches: { url: string; title: string }[];
    inline: string | null;
  }> => invoke("catamorphic:browser-suggest", input),
  onBrowserContextMenu: (
    listener: (menu: PageContextMenu) => void,
  ): (() => void) => {
    const handler = (_event: unknown, menu: PageContextMenu) => listener(menu);
    ipcRenderer.on("catamorphic:browser-context-menu", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-context-menu", handler);
  },
  browserContextMenuPick: (input: {
    menuId: string;
    action: string | null;
  }): Promise<void> => invoke("catamorphic:browser-context-menu-pick", input),
  onBrowserOpenUrl: (
    listener: (url: string, mode?: OpenMode, incognito?: boolean) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: { url: string; mode?: OpenMode; incognito?: boolean },
    ) => listener(payload.url, payload.mode, payload.incognito === true);
    ipcRenderer.on("catamorphic:browser-open-url", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-open-url", handler);
  },
  onBrowserRevealGuest: (
    listener: (webContentsId: number) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: { guestId: number }) =>
      listener(payload.guestId);
    ipcRenderer.on("catamorphic:browser-reveal-guest", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-reveal-guest", handler);
  },
  onBrowserCloseUrl: (listener: (prefix: string) => void): (() => void) => {
    const handler = (_event: unknown, payload: { prefix: string }) =>
      listener(payload.prefix);
    ipcRenderer.on("catamorphic:browser-close-url", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-close-url", handler);
  },
  onBrowserFocusAddress: (
    listener: (webContentsId: number) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: { webContentsId: number }) =>
      listener(payload.webContentsId);
    ipcRenderer.on("catamorphic:browser-focus-address", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-focus-address", handler);
  },
  onBrowserGuestKey: (
    listener: (key: {
      webContentsId: number;
      key: string;
      code?: string;
      meta: boolean;
      control: boolean;
      alt: boolean;
      shift: boolean;
    }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: Parameters<typeof listener>[0],
    ) => listener(payload);
    ipcRenderer.on("catamorphic:browser-guest-key", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-guest-key", handler);
  },
  onBrowserNavigate: (
    listener: (command: {
      webContentsId: number | null;
      direction: "back" | "forward";
      /** A mouse side button (or app command), or a three-finger swipe. */
      gesture: "button" | "swipe";
    }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: Parameters<typeof listener>[0],
    ) => listener(payload);
    ipcRenderer.on("catamorphic:browser-navigate", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:browser-navigate", handler);
  },
  onBrowserCredentialSaveOffer: (listener: (offer: unknown) => void) => {
    const handler = (_event: unknown, offer: unknown) => listener(offer);
    ipcRenderer.on("catamorphic:browser-credential-save-offer", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:browser-credential-save-offer",
        handler,
      );
  },
  onBrowserCredentialSaved: (listener: (saved: unknown) => void) => {
    const handler = (_event: unknown, saved: unknown) => listener(saved);
    ipcRenderer.on("catamorphic:browser-credential-saved", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:browser-credential-saved",
        handler,
      );
  },
  browserCredentialAccept: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:browser-credential-accept", input),
  browserCredentialNever: (input: unknown): Promise<boolean> =>
    invoke("catamorphic:browser-credential-never", input),
  browserPasswordSuggest: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:browser-password-suggest", input),
  browserPasswordUseSuggested: (input: unknown): Promise<boolean> =>
    invoke("catamorphic:browser-password-use-suggested", input),
  browserCredentialDismiss: (input: unknown): Promise<void> =>
    invoke("catamorphic:browser-credential-dismiss", input),
  browserCredentialFill: (input: unknown): Promise<unknown> =>
    invoke("catamorphic:browser-credential-fill", input),

  // --- terminal tabs (PTY sessions live in main; see main/terminal.ts) ---
  terminalGhosttyAppearance: () =>
    invoke("catamorphic:terminal-ghostty-appearance"),
  terminalCreate: (
    input: TerminalCreateInput,
  ): Promise<{ sessionId: string; cwd: string }> =>
    invoke("catamorphic:terminal-create", input),
  terminalWrite: (sessionId: string, data: string): Promise<void> =>
    invoke("catamorphic:terminal-write", sessionId, data),
  terminalResize: (
    sessionId: string,
    cols: number,
    rows: number,
  ): Promise<void> =>
    invoke("catamorphic:terminal-resize", sessionId, cols, rows),
  terminalKill: (sessionId: string): Promise<void> =>
    invoke("catamorphic:terminal-kill", sessionId),
  // --- terminal chats (ADR 0391): a chat's CLI in one shared terminal ---
  terminalChatStart: (input: {
    projectId: string;
    agentId: string;
  }): Promise<{ sessionId: string }> =>
    invoke("catamorphic:terminal-chat-start", input),
  terminalChatAdopt: (input: {
    projectId: string;
    sessionId: string;
  }): Promise<void> => invoke("catamorphic:terminal-chat-adopt", input),
  terminalChatOpen: (input: {
    projectId: string;
    sessionId: string;
    cols?: number;
    rows?: number;
  }): Promise<{ terminalId: string }> =>
    invoke("catamorphic:terminal-chat-open", input),
  terminalChatRelease: (input: {
    projectId: string;
    sessionId: string;
  }): Promise<void> => invoke("catamorphic:terminal-chat-release", input),
  terminalChatHolds: (input: {
    projectId: string;
    sessionId: string;
  }): Promise<boolean> => invoke("catamorphic:terminal-chat-holds", input),
  terminalChatGroup: (input: {
    projectId: string;
    sessionId: string;
    group: string;
  }): Promise<void> => invoke("catamorphic:terminal-chat-group", input),
  /** What Work runs, by who it runs for (ADR 0266). */
  resourcesRead: (): Promise<ResourceSnapshot> =>
    invoke("catamorphic:resources-read"),
  /** End a process Work started, and what it started. */
  resourcesEnd: (pid: number): Promise<void> =>
    invoke("catamorphic:resources-end", pid),
  onTerminalData: (
    listener: (payload: { sessionId: string; data: string }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: { sessionId: string; data: string },
    ) => listener(payload);
    ipcRenderer.on("catamorphic:terminal-data", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:terminal-data", handler);
  },
  terminalBuffer: (
    sessionId: string,
  ): Promise<{ buffer: string; running: boolean } | null> =>
    invoke("catamorphic:terminal-buffer", sessionId),
  terminalRestoreBuffer: (
    sessionId: string,
  ): Promise<{ buffer: string } | null> =>
    invoke("catamorphic:terminal-restore-buffer", sessionId),
  terminalAdopt: (
    sessionId: string,
    projectId: string,
  ): Promise<{ buffer: string } | null> =>
    invoke("catamorphic:terminal-adopt", sessionId, projectId),
  backgroundCommands: (): Promise<BackgroundCommandView[]> =>
    invoke("catamorphic:background-commands"),
  onBackgroundCommands: (
    listener: (commands: BackgroundCommandView[]) => void,
  ): (() => void) => {
    const handler = (_event: unknown, commands: BackgroundCommandView[]) =>
      listener(commands);
    ipcRenderer.on("catamorphic:background-commands", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:background-commands", handler);
  },
  onTerminalBusy: (
    listener: (payload: { sessionId: string; busy: boolean }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: { sessionId: string; busy: boolean },
    ) => listener(payload);
    ipcRenderer.on("catamorphic:terminal-busy", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:terminal-busy", handler);
  },
  onTerminalExit: (
    listener: (payload: {
      sessionId: string;
      exitCode: number;
      message?: string;
    }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: { sessionId: string; exitCode: number; message?: string },
    ) => listener(payload);
    ipcRenderer.on("catamorphic:terminal-exit", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:terminal-exit", handler);
  },

  // --- agent workspace bridge ---
  onBridgeRequest: (
    listener: (payload: {
      id: number;
      method: string;
      params: Record<string, unknown>;
    }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: { id: number; method: string; params: Record<string, unknown> },
    ) => listener(payload);
    ipcRenderer.on("catamorphic:bridge-request", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:bridge-request", handler);
  },
  bridgeRespond: (payload: { id: number; result: unknown }): void =>
    ipcRenderer.send("catamorphic:bridge-response", payload),
  bridgeTakeover: (key: string): void =>
    ipcRenderer.send("catamorphic:bridge-takeover", { key }),

  // --- profiles ---
  profilesList: (): Promise<unknown> => invoke("catamorphic:profiles-list"),
  profilesCreate: (name: string): Promise<unknown> =>
    invoke("catamorphic:profiles-create", name),
  profilesUpdate: (
    id: string,
    patch: { name?: string; color?: string; defaultProjectId?: string },
  ): Promise<unknown> => invoke("catamorphic:profiles-update", id, patch),
  profilesSetDefault: (id: string): Promise<void> =>
    invoke("catamorphic:profiles-set-default", id),
  profilesSyncSettings: (input: {
    profileId: string;
    from: string;
    parts: string[];
    keepInSync: boolean;
  }): Promise<void> => invoke("catamorphic:profiles-sync-settings", input),
  profilesStopSyncing: (input: {
    profileId: string;
    parts: string[];
  }): Promise<void> => invoke("catamorphic:profiles-stop-syncing", input),
  profilesRemove: (id: string): Promise<boolean> =>
    invoke("catamorphic:profiles-remove", id),
  profilesClaimProject: (profileId: string, projectId: string): Promise<void> =>
    invoke("catamorphic:profiles-claim-project", profileId, projectId),
  profilesForProject: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:profiles-for-project", projectId),
  profilesReleaseProject: (projectId: string): Promise<void> =>
    invoke("catamorphic:profiles-release-project", projectId),
  onProfilesChanged: (listener: (data: unknown) => void): (() => void) => {
    const handler = (_event: unknown, data: unknown) => listener(data);
    ipcRenderer.on("catamorphic:profiles-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:profiles-changed", handler);
  },

  // --- password vault ---
  vaultList: (input: {
    profileId: string;
    origin?: string;
  }): Promise<unknown[]> => invoke("catamorphic:vault-list", input),
  vaultReveal: (input: { profileId: string; id: string }): Promise<unknown> =>
    invoke("catamorphic:vault-reveal", input),
  vaultSave: (input: {
    profileId: string;
    origin: string;
    username: string;
    password: string;
    note?: string;
  }): Promise<unknown> => invoke("catamorphic:vault-save", input),
  vaultUpdate: (input: {
    profileId: string;
    id: string;
    origin: string;
    username: string;
    password?: string;
    note?: string;
  }): Promise<unknown> => invoke("catamorphic:vault-update", input),
  vaultGeneratePassword: (): Promise<string> =>
    invoke("catamorphic:vault-generate-password"),
  vaultNeverSaved: (input: { profileId: string }): Promise<string[]> =>
    invoke("catamorphic:vault-never-saved", input),
  vaultAllowSaving: (input: {
    profileId: string;
    origin: string;
  }): Promise<void> => invoke("catamorphic:vault-allow-saving", input),
  vaultRemove: (input: { profileId: string; id: string }): Promise<void> =>
    invoke("catamorphic:vault-remove", input),
  vaultPasskeys: (input: { profileId: string }): Promise<unknown[]> =>
    invoke("catamorphic:vault-passkeys", input),
  vaultCopyPassword: (input: {
    profileId: string;
    id: string;
  }): Promise<boolean> => invoke("catamorphic:vault-copy-password", input),
  onVaultChanged: (listener: (profileId: string) => void): (() => void) => {
    const handler = (_event: unknown, payload: { profileId: string }) =>
      listener(payload.profileId);
    ipcRenderer.on("catamorphic:vault-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:vault-changed", handler);
  },
  deviceAuthAvailable: (): Promise<boolean> =>
    invoke("catamorphic:device-auth-available"),

  // --- bookmarks ---
  githubCliStatus: (): Promise<unknown> =>
    invoke("catamorphic:github-cli-status"),
  bookmarksGet: (input: {
    projectId: string;
    profileId: string;
  }): Promise<unknown> => invoke("catamorphic:bookmarks-get", input),
  bookmarksAdd: (input: {
    projectId: string;
    profileId: string;
    label: string;
    url: string;
    folderId?: string;
    faviconUrl?: string;
  }): Promise<unknown> => invoke("catamorphic:bookmarks-add", input),
  bookmarksPlace: (input: BookmarkPlacement): Promise<unknown> =>
    invoke("catamorphic:bookmarks-place", input),
  bookmarksMove: (input: BookmarkMove): Promise<void> =>
    invoke("catamorphic:bookmarks-move", input),
  bookmarksAddFolder: (input: {
    projectId: string;
    profileId: string;
    label: string;
    parentId?: string;
  }): Promise<unknown> => invoke("catamorphic:bookmarks-add-folder", input),
  bookmarksUpdate: (input: BookmarkUpdate): Promise<void> =>
    invoke("catamorphic:bookmarks-update", input),
  bookmarksRemove: (input: BookmarkRemoval): Promise<void> =>
    invoke("catamorphic:bookmarks-remove", input),
  bookmarksPin: (input: {
    projectId: string;
    profileId: string;
    id: string;
  }): Promise<void> => invoke("catamorphic:bookmarks-pin", input),
  bookmarksUnpin: (input: {
    projectId: string;
    profileId: string;
    id: string;
  }): Promise<void> => invoke("catamorphic:bookmarks-unpin", input),
  bookmarksRenameFolder: (input: BookmarkFolderRename): Promise<void> =>
    invoke("catamorphic:bookmarks-rename-folder", input),
  onBookmarksChanged: (listener: (data: unknown) => void): (() => void) => {
    const handler = (_event: unknown, data: unknown) => listener(data);
    ipcRenderer.on("catamorphic:bookmarks-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:bookmarks-changed", handler);
  },

  // --- git + pull requests (dev surfaces) ---
  gitRecord: (input: GitRecordInput): Promise<string> =>
    invoke("catamorphic:git-record", input),
  gitOverview: (
    projectId: string,
    paths?: string[],
    sessionId?: string,
  ): Promise<unknown> =>
    invoke("catamorphic:git-overview", projectId, paths, sessionId),
  watchGitOverview: (
    input: GitOverviewSubscription,
    listener: (snapshot: GitOverview) => void,
  ): (() => void) => {
    const id = crypto.randomUUID();
    const handler = (
      _event: unknown,
      message: { id: string; snapshot: GitOverview },
    ) => {
      if (message.id === id) listener(message.snapshot);
    };
    ipcRenderer.on("catamorphic:git-overview-snapshot", handler);
    ipcRenderer.send("catamorphic:git-overview-subscribe", id, input);
    return () => {
      ipcRenderer.removeListener("catamorphic:git-overview-snapshot", handler);
      ipcRenderer.send("catamorphic:git-overview-unsubscribe", id);
    };
  },
  sessionCheckouts: (
    projectId: string,
    options?: { titles?: boolean },
  ): Promise<unknown> =>
    invoke("catamorphic:session-checkouts", projectId, options),
  sessionUseProjectFolder: (input: { projectId: string; sessionId: string }) =>
    invoke("catamorphic:session-use-project-folder", input),
  sessionCheckout: (input: { projectId: string; sessionId: string }) =>
    invoke("catamorphic:session-checkout", input),
  projectWorktreesAvailable: (projectId: string) =>
    invoke("catamorphic:project-worktrees-available", projectId),
  sessionUseOwnWorktree: (input: { projectId: string; sessionId: string }) =>
    invoke("catamorphic:session-use-own-worktree", input),
  sessionBringToProjectFolder: (input: {
    projectId: string;
    sessionId: string;
  }) => invoke("catamorphic:session-bring-to-project-folder", input),
  sessionDiscardWorktree: (input: { projectId: string; sessionId: string }) =>
    invoke("catamorphic:session-discard-worktree", input),
  gitUntrackedDirectory: (input: {
    projectId: string;
    worktreePath: string;
    directory: string;
  }) => invoke("catamorphic:git-untracked-directory", input),
  gitFileDiff: (input: GitDiffInput) =>
    invoke("catamorphic:git-file-diff", input),
  cancelFileSearch: () => invoke("catamorphic:file-search-cancel"),
  fileSearch: (input: FileSearchInput) =>
    invoke("catamorphic:file-search", input),
  workspaceTabs: (projectId: string) =>
    invoke("catamorphic:workspace-tabs", projectId),
  prComment: (input: PrCommentInput): Promise<unknown> =>
    invoke("catamorphic:pr-comment", input),
  prDecision: (input: PrDecisionInput): Promise<unknown> =>
    invoke("catamorphic:pr-decision", input),
  prDetails: (projectId: string, number: number): Promise<unknown> =>
    invoke("catamorphic:pr-details", projectId, number),
  prReview: (projectId: string, number: number): Promise<unknown> =>
    invoke("catamorphic:pr-review", projectId, number),
  prList: (projectId: string): Promise<unknown> =>
    invoke("catamorphic:pr-list", projectId),
  prStatus: (url: string): Promise<PullRequestStatusRead> =>
    invoke("catamorphic:pr-status", url),
  prFiles: (projectId: string, number: number): Promise<unknown> =>
    invoke("catamorphic:pr-files", projectId, number),

  sidebarSourceRequest: (input: SidebarSourceRequest): Promise<unknown> =>
    invoke("catamorphic:sidebar-source-request", input),
  sidebarSourceAllow: (input: {
    projectId: string;
    sectionId: string;
    fingerprint: string;
  }): Promise<void> => invoke("catamorphic:sidebar-source-allow", input),
  sidebarSourceRetry: (input: {
    projectId: string;
    sectionId: string;
  }): Promise<void> => invoke("catamorphic:sidebar-source-retry", input),
  appAccessApproved: (input: {
    projectId: string;
    app: string;
  }): Promise<boolean> => invoke("catamorphic:app-access-approved", input),
  appAccessAllow: (input: { projectId: string; app: string }): Promise<void> =>
    invoke("catamorphic:app-access-allow", input),
  sidebarSourceCancel: (id: string): Promise<void> =>
    invoke("catamorphic:sidebar-source-cancel", id),
  sidebarSourceSubscribe: (input: {
    projectId: string;
    sectionId: string;
    leaseId: string;
  }): Promise<void> => invoke("catamorphic:sidebar-source-subscribe", input),
  sidebarSourceUnsubscribe: (id: string): Promise<void> =>
    invoke("catamorphic:sidebar-source-unsubscribe", id),
  trustedHosts: (projectId?: string): Promise<TrustedHosts> =>
    invoke("catamorphic:trusted-hosts", projectId),
  trustHost: (host: string): Promise<void> =>
    invoke("catamorphic:trusted-hosts-add", host),
  untrustHost: (host: string): Promise<void> =>
    invoke("catamorphic:trusted-hosts-remove", host),
  onTrustedHostsChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:trusted-hosts-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:trusted-hosts-changed", handler);
  },
  onSidebarSourceChanged: (
    listener: (event: { leaseId: string; error?: string }) => void,
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      value: { leaseId: string; error?: string },
    ) => listener(value);
    ipcRenderer.on("catamorphic:sidebar-source-changed", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:sidebar-source-changed", handler);
  },
  /** A module asking Work for something while it serves this window (ADR 0234). */
  onSidebarSourceWork: (
    listener: (event: {
      callId: string;
      projectId: string;
      sectionId: string;
      /** The chat the asking request serves, for Work's chat-scoped lists. */
      sessionId?: string;
      call: SidebarSourceWorkCall;
    }) => void,
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      value: {
        callId: string;
        projectId: string;
        sectionId: string;
        sessionId?: string;
        call: SidebarSourceWorkCall;
      },
    ) => listener(value);
    ipcRenderer.on("catamorphic:sidebar-source-work", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:sidebar-source-work", handler);
  },
  sidebarSourceWorkResult: (input: {
    callId: string;
    ok: boolean;
    value?: unknown;
    error?: string;
  }): Promise<void> => invoke("catamorphic:sidebar-source-work-result", input),
  // --- voice (ADR 0216); its settings are prefs ---
  voiceStatus: (): Promise<VoiceStatus> =>
    invoke("catamorphic:voice-get-status"),
  voiceReadAloud: (input: VoiceReadAloud): Promise<void> =>
    invoke("catamorphic:voice-read-aloud", input),
  voicePress: (press: VoicePress): Promise<void> =>
    invoke("catamorphic:voice-press", press),
  voiceRelease: (heldMs?: number): Promise<void> =>
    invoke("catamorphic:voice-release", heldMs),
  voiceFrontChat: (chat: { projectId: string; sessionId: string } | null) =>
    ipcRenderer.send("catamorphic:voice-front-chat", chat),
  voiceReset: (): Promise<void> => invoke("catamorphic:voice-reset"),
  voiceOpenChat: (): Promise<void> => invoke("catamorphic:voice-open-chat"),
  onVoiceStatus: (listener: (status: VoiceStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: VoiceStatus) =>
      listener(value);
    ipcRenderer.on("catamorphic:voice-status", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:voice-status", handler);
  },
  onVoiceLevels: (listener: (levels: VoiceLevels) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: VoiceLevels) =>
      listener(value);
    ipcRenderer.on("catamorphic:voice-levels", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:voice-levels", handler);
  },
  /** A text field here has focus: dictation writes into this window. */
  voiceFieldFocus: (): void =>
    ipcRenderer.send("catamorphic:voice-field-focus"),
  /** What was dictated here was sent. */
  voiceDictationSent: (): void =>
    ipcRenderer.send("catamorphic:voice-dictation-sent"),
  voiceKeysStatus: (): Promise<VoiceKeysState> =>
    invoke("catamorphic:voice-keys-status"),
  /** Asks macOS to let voice's shortcuts work in every app. */
  voiceKeysAllow: (): Promise<void> => invoke("catamorphic:voice-keys-allow"),
  onVoiceKeys: (listener: (state: VoiceKeysState) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      value: VoiceKeysState,
    ) => listener(value);
    ipcRenderer.on("catamorphic:voice-keys", handler);
    return () => ipcRenderer.removeListener("catamorphic:voice-keys", handler);
  },
  onVoiceDictation: (listener: (dictation: VoiceDictation) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      value: VoiceDictation,
    ) => listener(value);
    ipcRenderer.on("catamorphic:voice-dictation", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:voice-dictation", handler);
  },
  onVoiceTranscript: (listener: (transcript: VoiceTranscript) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      value: VoiceTranscript,
    ) => listener(value);
    ipcRenderer.on("catamorphic:voice-transcript", handler);
    return () =>
      ipcRenderer.removeListener("catamorphic:voice-transcript", handler);
  },
  // --- workspace config (sidebars, palette modes) ---
  workspaceConfigGet: (projectId?: string): Promise<unknown> =>
    invoke("catamorphic:workspace-config-get", projectId),
  workspaceConfigFile: (): Promise<string> =>
    invoke("catamorphic:workspace-config-file"),
  workspaceConfigSource: (): Promise<string> =>
    invoke("catamorphic:workspace-config-source"),
  workspaceConfigReset: (): Promise<void> =>
    invoke("catamorphic:workspace-config-reset"),
  // The changed event carries no config: the resolved layers depend on the
  // renderer's active project, so the renderer refetches on the signal.
  onWorkspaceConfigChanged: (listener: () => void): (() => void) => {
    const handler = () => listener();
    ipcRenderer.on("catamorphic:workspace-config-changed", handler);
    return () =>
      ipcRenderer.removeListener(
        "catamorphic:workspace-config-changed",
        handler,
      );
  },
};

export type CatamorphicDesktopApi = typeof api;

contextBridge.exposeInMainWorld("catamorphicDesktop", api);

// The audio page's port to the speech worker (ADR 0216). A MessagePort
// cannot cross the context bridge as a value, but it can be transferred
// into the page with a window message to itself ("*": a file:// page's
// origin is opaque and cannot be named as a target).
ipcRenderer.on(VOICE_PORT_MESSAGE, (event, input: unknown) => {
  const microphone =
    typeof input === "object" && input !== null && "microphone" in input
      ? input.microphone
      : null;
  const listen =
    typeof input === "object" && input !== null && "listen" in input
      ? input.listen !== false
      : true;
  window.postMessage(
    {
      type: VOICE_PORT_MESSAGE,
      microphone: typeof microphone === "string" ? microphone : null,
      listen,
    } satisfies VoicePortMessage,
    "*",
    event.ports,
  );
});
ipcRenderer.on(VOICE_REST_MESSAGE, () => {
  window.postMessage(
    { type: VOICE_REST_MESSAGE } satisfies VoiceRestMessage,
    "*",
  );
});

// Main owns capture intent independently of recognition and playback.
ipcRenderer.on(
  VOICE_CAPTURE_MESSAGE,
  (_event, command: VoiceCaptureCommand) => {
    window.postMessage({ type: VOICE_CAPTURE_MESSAGE, command }, "*");
  },
);
