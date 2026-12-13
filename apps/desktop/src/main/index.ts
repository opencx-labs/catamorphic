import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { emitLog } from "@catamorphic/otel";
import {
  loadTelemetryEnvironmentFile,
  startTelemetry,
} from "@catamorphic/otel/node";
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  MenuItem,
  type MenuItemConstructorOptions,
  nativeImage,
  nativeTheme,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  type WebContents,
  webContents,
} from "electron";
import { chatBookmarkUrl } from "../shared/bookmark-target.js";
import { SHELL_WINDOW_ARGUMENT } from "../shared/desktop-workspace.js";
import { opensInWork } from "../shared/downloads.js";
import { localFileUrl } from "../shared/surface-link.js";
import type { DesktopUpdateChannel } from "../shared/update.js";
import { registerAgentBridge } from "./agent-bridge.js";
import { macApplicationMenu } from "./app-menu.js";
import {
  BACKGROUND_RUNTIME_ARGUMENT,
  backgroundRuntimeAllowed,
  handOffBackgroundRuntime,
  launchBackgroundRuntime,
  serveBackgroundRuntime,
} from "./background-runtime.js";
import { registerBrowserSupport } from "./browser.js";
import { createCodeApprovals } from "./code-approvals.js";
import { toPublicConnection } from "./connections-store.js";
import { ConnectorsService } from "./connectors.js";
import { credentialEncryptionAvailableAsync } from "./credential-encryption.js";
import {
  externalBrowserUrl,
  registerDefaultBrowser,
} from "./default-browser.js";
import {
  type DesktopNotificationDestination,
  desktopNotificationDestination,
  savePendingNotification,
  takePendingNotification,
} from "./desktop-notifications.js";
import { DesktopWorkspaces } from "./desktop-workspaces.js";
import {
  desktopApplicationName,
  desktopDataDirFromEnvironment,
} from "./development-paths.js";
import { dockClicks } from "./dock-clicks.js";
import { registerDockIcon } from "./dock-icon.js";
import { shouldUseE2ePlainTextEncryption } from "./e2e-safe-storage.js";
import { isNamedError } from "./engine/channel.js";
import { type Engine, engineInfo } from "./engine/client.js";
import { startEngine } from "./engine/start.js";
import { GuestDocuments } from "./guest-documents.js";
import { IncognitoSessionsStore } from "./incognito-sessions.js";
import { registerIpcHandlers, type ServerState } from "./ipc.js";
import { type Keybindings, toAccelerator } from "./keybindings.js";
import { adoptLoginShellPath } from "./login-shell-path.js";
import { McpAppsService } from "./mcp-apps.js";
import { MobilePairingService } from "./mobile-pairing.js";
import { prepareVersionBackup } from "./pre-migration-backup.js";
import { assertProductionLaunchArguments } from "./production-launch.js";
import { ProfileConfigManager } from "./profile-config.js";
import { ProfilesStore } from "./profiles.js";
import { remoteTerminalRequest } from "./remote-api.js";
import { registerResourceSupport } from "./resource-monitor.js";
import { DESKTOP_TENANT_ID, DESKTOP_USER_ID } from "./server/identity.js";
import { DESKTOP_API_TOKEN_HEADER } from "./server/local-api-guard.js";
import { resolveDataPaths } from "./server/paths.js";
import {
  isSameShellDocument,
  registerShellScheme,
  serveShellDocuments,
  shellDocumentUrl,
} from "./shell-document.js";
import {
  isRegisteredShellContents,
  registerShellContents,
  shellIpcMain,
  shellSurfaceFor,
} from "./shell-ipc.js";
import {
  registerDesktopShutdown,
  shutdownDesktopServices,
} from "./shutdown.js";
import { cachedProjectTelemetrySettings } from "./telemetry-settings.js";
import { registerTerminalSupport } from "./terminal.js";
import { windowBackgroundColor } from "./theme.js";
import { consumeUpdateRestart } from "./update-restart.js";
import {
  type DesktopUpdaterService,
  registerDesktopUpdater,
} from "./updater.js";
import { visualTheme } from "./visuals.js";
import { registerVoiceSupport } from "./voice/index.js";
import { WindowButtons } from "./window-buttons.js";
import {
  cascadeWindowState,
  fitToDisplays,
  freshWindowState,
  WindowStateStore,
  type WorkspaceWindowState,
} from "./window-state.js";
import { desktopProfileMcpProvider } from "./workflow-mcp-connections.js";

// Electron derives the macOS safeStorage Keychain service from the app name.
// Keep unsigned development and E2E builds away from the consistently signed
// production identity so local testing cannot poison the production item's
// access control list and cause prompts after an update.
const isolatedDataDir = desktopDataDirFromEnvironment(process.env);
const backgroundMode = process.argv.includes(BACKGROUND_RUNTIME_ARGUMENT);
let reopenFromBackground = false;
let backgroundFailed = false;
let shuttingDown = false;
let foregroundLaunchArguments = process.argv
  .slice(1)
  .filter((arg) => arg !== BACKGROUND_RUNTIME_ARGUMENT);
let launchNotificationId: string | undefined;
app.on("ready", (_event, launchInfo: unknown) => {
  if (
    typeof launchInfo === "object" &&
    launchInfo !== null &&
    "identifier" in launchInfo &&
    typeof launchInfo.identifier === "string"
  )
    launchNotificationId = launchInfo.identifier;
});
try {
  assertProductionLaunchArguments({
    isPackaged: app.isPackaged,
    hasSwitch: (name) => app.commandLine.hasSwitch(name),
  });
} catch (error) {
  dialog.showErrorBox(
    "Work could not start securely",
    error instanceof Error
      ? error.message
      : "Remove debugging options and open Work again.",
  );
  app.exit(1);
}
registerShellScheme();
app.setName(
  desktopApplicationName({
    isPackaged: app.isPackaged,
    isolatedDataDir,
  }),
);

// Development seam for CDP-driven runs: an unattended session cannot
// answer the Keychain sheet safeStorage raises for an unsigned build, so
// it uses Chromium's mock keychain (as E2E does). The password vault then
// skips its Touch ID sheet too (browser-vault.ts). Packaged builds ignore it.
if (
  !app.isPackaged &&
  process.env.CATAMORPHIC_DEV_NO_SYSTEM_PROMPTS === "1" &&
  process.platform === "darwin"
) {
  app.commandLine.appendSwitch("use-mock-keychain");
}

// A window driven over the debugging port (dev runs, films, e2e) keeps
// rendering while another window covers it. Chromium otherwise pauses an
// occluded window's compositor: screencast frames stop, the browser
// webview goes blank and synthetic input waits on a frame that never
// comes, so a take stalls the moment the person raises another app.
if (app.commandLine.hasSwitch("remote-debugging-port")) {
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
}

// Present as plain Chrome to web content, Vivaldi/Edge-style. Chromium
// derives the default UA (and the Sec-CH-UA "brands" that Google's
// supported-browser gate checks) from the app name/version — stripping
// the Electron and app tokens here, before ready, makes every layer
// (request headers, navigator.userAgent, navigator.userAgentData)
// consistently Chrome. There is no "register as a browser with Google"
// path, so Chrome's identity is the fix, but only whole: Google's sign-in
// refuses a browser that says it is Chrome without `window.chrome.app`,
// which the browsing session's preload supplies (preload/chrome-object.ts,
// ADR 0235).
// Whole tokens: a prerelease version ("0.1.0-alpha.8") left "-alpha.8"
// dangling in the UA, which is not a Chrome UA any more. Chromium also
// drops the spaces from the app name ("Work Development/1.2.3" is
// "WorkDevelopment/1.2.3" in the token). Chrome's UA carries only its
// major version ("Chrome/156.0.0.0", the reduced UA); Electron's carries
// the full one, which no Chrome sends. The full version still reaches
// sites through the client hints that ask for it (main/browser.ts).
app.userAgentFallback = app.userAgentFallback
  .replace(/ Electron\/\S+/, "")
  .replace(new RegExp(` ${app.name.replaceAll(" ", "")}/\\S+`), "")
  .replace(/ catamorphic-desktop\/\S+/, "")
  .replace(/ Chrome\/(\d+)\.[\d.]+/, " Chrome/$1.0.0.0");

// E2E runs point userData at a throwaway dir so tests never touch real
// settings/projects/DB, and may run beside a normally-running app.
const e2eDataDir = process.env.CATAMORPHIC_E2E_DATA_DIR;
// Under test, an error the main process does not catch is printed for the
// harness, which fails the run naming it. Electron's own answer is a modal
// alert, which holds the main thread: the app could not quit, and the run
// ended killed with the error unknown (workspaces on macOS CI).
if (e2eDataDir) {
  // Whoever started the work is more than ten frames up from where a
  // statement fails, and the default cuts the report off below it.
  Error.stackTraceLimit = 50;
  const report = (kind: string, error: unknown) =>
    console.error(
      `[desktop] Main process ${kind}:`,
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
  process.on("uncaughtException", (error) =>
    report("uncaught exception", error),
  );
  process.on("unhandledRejection", (reason) =>
    report("unhandled rejection", reason),
  );
  // Whether Work is the active application decides which of its windows
  // can hold the keys on macOS; printed among each window's own events.
  app.on("did-become-active", () => console.info("[desktop] App active"));
  app.on("did-resign-active", () => console.info("[desktop] App inactive"));
}
if (isolatedDataDir) {
  app.setPath("userData", isolatedDataDir);
}

// PGlite is single-writer: a second instance opening the same data dir
// aborts deep in WASM ("Aborted(). Build with -sASSERTIONS"). Refuse to
// start and surface the first instance's window instead.
const usesEngineLock = !e2eDataDir || backgroundRuntimeAllowed(process.env);
const ownsEngineLock = !usesEngineLock || app.requestSingleInstanceLock();
if (!ownsEngineLock) {
  app.quit();
}
app.on("second-instance", (_event, argv) => {
  if (backgroundMode) {
    reopenFromBackground = true;
    foregroundLaunchArguments = argv
      .slice(1)
      .filter((arg) => arg !== BACKGROUND_RUNTIME_ARGUMENT);
    app.quit();
    return;
  }
  const window = BrowserWindow.getAllWindows()[0];
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
  // Windows/Linux deliver a protocol URL as an argv of the second launch.
  for (const link of argv) deliverExternalLink(link);
});

// `work://connect?…` links (ADR 0055): what an invite hands a member.
// Registered as the protocol's handler; macOS delivers via open-url, other
// platforms via argv (first launch here, later launches via second-instance).
if (!e2eDataDir) app.setAsDefaultProtocolClient("work");
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (backgroundMode) {
    reopenFromBackground = true;
    foregroundLaunchArguments.push(url);
    app.quit();
    return;
  }
  deliverExternalLink(url);
});
const pendingBrowserUrls = process.argv.flatMap((arg) => {
  const url = externalBrowserUrl(arg);
  return url ? [url] : [];
});
let pendingBrowserWindow: BrowserWindow | null = null;
function browserLinkWindow(): BrowserWindow | undefined {
  const windows = BrowserWindow.getAllWindows().filter((window) =>
    desktopWorkspaces?.isWorkspace(window),
  );
  return windows.find((window) => window.isFocused()) ?? windows[0];
}
function deliverExternalLink(raw: string): void {
  const url = externalBrowserUrl(raw);
  if (!url) {
    deliverConnectLink(raw);
    return;
  }
  pendingBrowserUrls.push(url);
  notifyBrowserLinks();
}
function notifyBrowserLinks(): void {
  if (!pendingBrowserUrls.length) return;
  if (!pendingBrowserWindow || pendingBrowserWindow.isDestroyed())
    pendingBrowserWindow = browserLinkWindow() ?? null;
  const window = pendingBrowserWindow;
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  window.webContents.send("catamorphic:pending-browser-urls");
}
// Finder's Open With, or a file dropped on the Dock icon: a file Work can
// show opens in a tab, as an opened download does (ADR 0153); anything
// else is shown in Finder.
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  if (!opensInWork(filePath)) {
    shell.showItemInFolder(filePath);
    return;
  }
  pendingBrowserUrls.push(localFileUrl(filePath));
  notifyBrowserLinks();
});
shellIpcMain.handle("catamorphic:browser-take-pending-urls", (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || event.senderFrame !== event.sender.mainFrame) return [];
  if (!pendingBrowserWindow || pendingBrowserWindow.isDestroyed())
    pendingBrowserWindow = browserLinkWindow() ?? null;
  if (window !== pendingBrowserWindow) return [];
  pendingBrowserWindow = null;
  return pendingBrowserUrls.splice(0);
});
registerDefaultBrowser();
let pendingConnectLink: string | null =
  process.argv.find((arg) => arg.startsWith("work://")) ?? null;
function deliverConnectLink(url: string): void {
  if (!url.startsWith("work://connect")) return;
  // Pull, not push: the link stays pending until the renderer TAKES it
  // (`remote-take-pending-link`), so a link arriving before <App> mounts
  // its listener (cold launch, server still booting) is not lost. The push
  // only nudges a mounted renderer to take it now.
  pendingConnectLink = url;
  const window = BrowserWindow.getAllWindows()[0];
  if (!window) return;
  window.webContents.send("catamorphic:connect-link", url);
  if (window.isMinimized()) window.restore();
  window.focus();
}

/** The renderer's side of the hand-off (registered here: no ipc.ts cycle). */
shellIpcMain.handle("catamorphic:remote-take-pending-link", () => {
  const link = pendingConnectLink;
  pendingConnectLink = null;
  return link;
});

try {
  loadTelemetryEnvironmentFile({
    path: path.join(app.getPath("userData"), "otel.env"),
  });
} catch {
  console.warn("Desktop telemetry settings could not be read; check otel.env.");
}
const telemetry = startTelemetry({
  serviceName: "catamorphic-desktop",
  serviceVersion: app.getVersion(),
});
emitLog({ scope: "catamorphic-desktop", body: "Desktop starting" });

// Agents, MCP servers and tools reach what the person's terminal reaches
// (Homebrew, nvm, gcloud): the login shell's PATH, read while the app
// starts and in place before the server can start anything.
const loginPathAdopted = adoptLoginShellPath({ packaged: app.isPackaged });

const paths = resolveDataPaths();
// Foreground questions and background authorization share one unlock state.
const approvalsFor = createCodeApprovals({
  profilesDir: paths.profilesDir,
  keyring: {
    available: () => credentialEncryptionAvailableAsync(),
    encrypt: (text) => safeStorage.encryptStringAsync(text),
    decrypt: async (data) =>
      (await safeStorage.decryptStringAsync(data)).result,
  },
});
const profilesStore = new ProfilesStore(paths.profilesFile);
// Per-profile config (theme, keybindings, workspace, agents) — one manager
// shared by IPC, the window layer, and the chat agent's config mirror.
const profileConfig = new ProfileConfigManager(paths, profilesStore, () =>
  nativeTheme.shouldUseDarkColors ? "dark" : "light",
);

let server: Engine | null = null;
let serverStarting: Promise<Engine> | undefined;
let backgroundControl:
  | Awaited<ReturnType<typeof serveBackgroundRuntime>>
  | undefined;
let backgroundIdleTimer: ReturnType<typeof setInterval> | undefined;

const state: ServerState = {
  get current() {
    return server;
  },
  broadcast: (channel, payload) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(channel, payload);
    }
  },
};

/**
 * The database's thread ended while Work ran. Nothing can be read or saved
 * from here on, so Work says so and closes rather than failing each request
 * while it looks alive.
 */
function databaseLost(error: Error): void {
  if (shuttingDown) return;
  // Running without windows, there is nobody to tell: the next launch
  // opens the database again.
  if (!backgroundMode)
    dialog.showErrorBox(
      "Work has to close",
      `Its database stopped unexpectedly. Open Work again to continue.\n\n${error.message}`,
    );
  app.quit();
}

async function openDesktopNotification(input: DesktopNotificationDestination) {
  const destination = desktopNotificationDestination(input);
  if (backgroundMode || shuttingDown) {
    savePendingNotification({
      userData: app.getPath("userData"),
      destination: input,
    });
    reopenFromBackground = true;
    if (!shuttingDown) app.quit();
    return;
  }
  if (!server) throw new Error("The project runtime is still starting.");
  await server.catamorphic.core.projects.get(
    { tenantId: DESKTOP_TENANT_ID, externalUserId: DESKTOP_USER_ID },
    destination.projectId,
  );
  const profile = profilesStore.profileForProject(destination.projectId);
  const owner = desktopWorkspaces?.owner(destination.projectId);
  const window = owner
    ? BrowserWindow.fromWebContents(owner)
    : createWindow(profile.id, false, destination.projectId);
  if (!window) throw new Error("This project has no workspace window.");
  const navigate = () =>
    window.webContents.send("catamorphic:workspace-event", {
      kind: "navigate",
      projectId: destination.projectId,
      ...(destination.target
        ? {
            surface: {
              url: destination.target,
              title: destination.title,
              mode: "tab",
              nonce: crypto.randomUUID(),
            },
          }
        : {}),
    });
  if (window.webContents.isLoading())
    window.webContents.once("did-finish-load", navigate);
  else navigate();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  app.focus({ steal: true });
}

/**
 * Which profile each window shows. Windows are born with a profile (theme
 * pre-painted from it) and can switch in place when their workspace is
 * empty; broadcasts of per-profile state (theme, keybindings, workspace,
 * agents) go only to that profile's windows.
 */
const windowProfiles = new Map<number, string>();
const windowState = new WindowStateStore(
  path.join(app.getPath("userData"), "window-state.json"),
);

export interface WindowProfileRegistry {
  profileFor(sender: WebContents): string;
  windowsFor(profileId: string): BrowserWindow[];
  assign(sender: WebContents, profileId: string): void;
  /**
   * A surface of Work's own outside a workspace window (the passkey sheet
   * over a sign-in popup) reads that profile's settings for its life.
   */
  attach(contents: WebContents, profileId: string): void;
  openWindow(profileId: string): void;
}

const windows: WindowProfileRegistry = {
  profileFor(sender) {
    const profileId = windowProfiles.get(sender.id);
    if (!profileId || !profilesStore.get(profileId))
      throw new Error("This action requires a registered Work profile.");
    return profileId;
  },
  windowsFor(profileId) {
    return BrowserWindow.getAllWindows().filter(
      (window) =>
        !window.isDestroyed() &&
        windowProfiles.get(window.webContents.id) === profileId,
    );
  },
  assign(sender, profileId) {
    const previousProfileId = windows.profileFor(sender);
    // A closed workspace still owns its projects. Bring it back before an
    // empty window can adopt its profile and fail to claim those projects.
    if (
      previousProfileId !== profileId &&
      desktopWorkspaces?.activateProfile(profileId)
    ) {
      profilesStore.setLastActiveProfile(profileId);
      return;
    }
    windowProfiles.set(sender.id, profileId);
    if (previousProfileId !== profileId) {
      guestDocuments?.closeOwner(sender.id);
      state.current?.mcpAppViews?.closeOwner(sender.id);
    }
    if (previousProfileId !== profileId)
      desktopWorkspaces?.reassign(sender, previousProfileId);
    profilesStore.setLastActiveProfile(profileId);
    const window = BrowserWindow.fromWebContents(sender);
    window?.setBackgroundColor(
      windowBackgroundColor(
        profileConfig.forProfile(profileId).theme.resolved(),
      ),
    );
    if (window) windowButtons.apply(window);
    applyMenuForFocusedWindow();
  },
  attach(contents, profileId) {
    const id = contents.id;
    // Attached again (voice's bubble moving between profiles): one
    // listener is enough.
    if (!windowProfiles.has(id))
      contents.once("destroyed", () => windowProfiles.delete(id));
    windowProfiles.set(id, profileId);
  },
  openWindow(profileId) {
    if (desktopWorkspaces?.activateProfile(profileId)) return;
    const window = createWindow(profileId);
    window.focus();
  },
};

const windowButtons = new WindowButtons({
  allowed: (window: BrowserWindow) =>
    profileConfig
      .forProfile(windows.profileFor(window.webContents))
      .prefs.load().windowButtons,
});

/** A collapsed sidebar holding the header hides them until it is revealed. */
shellIpcMain.handle(
  "catamorphic:window-controls-visible",
  (event, visible: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window && typeof visible === "boolean")
      windowButtons.request(window, visible);
  },
);

function sendToProfile(
  profileId: string,
  channel: string,
  payload: unknown,
): void {
  for (const window of windows.windowsFor(profileId)) {
    window.webContents.send(channel, payload);
  }
}

function createWindow(
  profileId?: string,
  dock = false,
  initialProjectId?: string,
  placement: {
    cascadeFrom?: BrowserWindow;
    restored?: WorkspaceWindowState;
    focus?: boolean;
  } = {},
): BrowserWindow {
  const profile = profileId
    ? (profilesStore.get(profileId) ?? profilesStore.lastActiveProfile())
    : profilesStore.lastActiveProfile();
  const stores = profileConfig.forProfile(profile.id);
  // Restored windows keep their own placement; a new project window
  // cascades from its source, and a fresh window uses the last placement.
  const from = placement.cascadeFrom;
  const saved = fitToDisplays(
    placement.restored?.state ??
      (from
        ? cascadeWindowState(
            from.getNormalBounds(),
            screen.getDisplayMatching(from.getNormalBounds()).workArea,
          )
        : windowState.placement()),
    screen.getAllDisplays(),
  );
  if (
    !dock &&
    !fs.existsSync(windowState.file) &&
    !fs.existsSync(stores.prefs.file)
  ) {
    stores.prefs.save({ sidebarOpen: false, rightSidebarOpen: false });
  }
  const window = new BrowserWindow({
    width: dock ? 780 : saved.width,
    height: dock ? 124 : saved.height,
    ...(saved.x !== undefined && saved.y !== undefined
      ? { x: saved.x, y: saved.y }
      : {}),
    minWidth: dock ? 100 : 720,
    minHeight: dock ? 64 : 480,
    frame: !dock,
    transparent: dock,
    resizable: !dock,
    skipTaskbar: dock,
    title: "Work",
    // The detached dock is a bare transparent surface: no traffic lights,
    // no OS shadow or rounded frame around it.
    ...(dock
      ? { hasShadow: false, roundedCorners: false }
      : {
          titleBarStyle:
            process.platform === "darwin" ? "hiddenInset" : "default",
        }),
    // Pre-paint background from the profile's theme so open doesn't flash;
    // stay hidden until the renderer has actually painted a frame.
    show: false,
    backgroundColor: dock
      ? "#00000000"
      : windowBackgroundColor(stores.theme.resolved()),
    webPreferences: {
      preload: path.join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [SHELL_WINDOW_ARGUMENT],
      // Browser tabs render as <webview> guests (see main/browser.ts).
      webviewTag: true,
    },
  });
  // The detached dock is not a window to switch to: the Window menu's list
  // (and Cmd+`, which walks it) name only workspace windows.
  if (dock && process.platform === "darwin")
    window.excludedFromShownWindowsMenu = true;
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url))
      window.webContents.send("catamorphic:browser-open-url", { url });
    return { action: "deny" };
  });
  // A connect link that arrived before any window could take it (cold
  // launch from the link) is delivered once the renderer is up.
  window.webContents.once("did-finish-load", () => {
    if (pendingConnectLink) deliverConnectLink(pendingConnectLink);
    notifyBrowserLinks();
  });
  // Hidden restored windows defer their native modes until shown: entering
  // fullscreen before show can leave macOS with a blank Space.
  if (!dock)
    window.once("show", () => {
      if (saved.maximized) window.maximize();
      if (saved.fullscreen) window.setFullScreen(true);
    });
  window.once("ready-to-show", () => {
    if (dock) window.showInactive();
    else if (placement.restored?.visible !== false) {
      if (placement.focus === false || placement.restored?.minimized)
        window.showInactive();
      else window.show();
      if (placement.restored?.minimized) window.minimize();
    }
  });
  // Captured now: `closed` fires after destruction, when touching
  // window.webContents throws "Object has been destroyed".
  const webContentsId = window.webContents.id;
  windowProfiles.set(webContentsId, profile.id);
  if (!dock) windowButtons.manage(window);
  profilesStore.setLastActiveProfile(profile.id);
  window.on("closed", () => {
    windowProfiles.delete(webContentsId);
  });
  window.webContents.on(
    "did-start-navigation",
    (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) {
        guestDocuments?.closeOwner(webContentsId);
        state.current?.mcpAppViews?.closeOwner(webContentsId);
      }
    },
  );

  // Claims are in place before renderer loading, including every retained
  // project of a restored window. Detached docks never enter this store.
  const workspaceState = placement.restored
    ? { ...placement.restored, state: saved }
    : freshWindowState({
        profileId: profile.id,
        projectId: initialProjectId,
        state: saved,
      });
  desktopWorkspaces?.track(window, dock, workspaceState);
  // Under test, the order windows are shown and take the keys in is
  // printed for the harness (with the app's own activation, above): a
  // wait for one window to come forward that times out can then say
  // which window showed or took the keys after it.
  if (e2eDataDir && !dock) {
    const say = (event: string) => () =>
      console.info(`[desktop] Window ${workspaceState.id} ${event}`);
    window.on("show", say("show"));
    window.on("hide", say("hide"));
    window.on("focus", say("focus"));
    window.on("blur", say("blur"));
  }
  const query: Record<string, string> = dock
    ? { surface: "dock", clicks: dockClicks() }
    : {
        window: workspaceState.id,
        ...(initialProjectId ? { project: initialProjectId } : {}),
      };
  const documentUrl = shellDocumentUrl({ query });
  registerShellContents({
    contents: window.webContents,
    documentUrl,
    surface: "workspace",
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (isSameShellDocument(documentUrl, url)) return;
    event.preventDefault();
    if (/^https?:/i.test(url))
      window.webContents.send("catamorphic:browser-open-url", { url });
  });
  void window.loadURL(documentUrl);
  return window;
}

let desktopWorkspaces: DesktopWorkspaces | null = null;

// The default menu binds Cmd+W to "Close Window". The workspace has its
// own closable surfaces (tabs, floating chats), so close-tab is forwarded
// to the renderer, which closes the most specific thing in focus.
// Accelerators come from the focused window's profile keybindings; new-tab,
// the command palette, and toggle-sidebar are window-level shortcuts handled
// in the renderer.
function buildMenu(bindings: Keybindings): Menu {
  // Keep Electron's platform-specific edit commands. Build the plain-paste
  // item with our shortcut rather than mutating a native menu item's fields.
  const edit = Menu.buildFromTemplate([{ role: "editMenu" }]).items[0]?.submenu;
  const plainPaste = new MenuItem({
    role: "pasteAndMatchStyle",
    accelerator: "CmdOrCtrl+Shift+V",
  });
  const editItems = (edit?.items ?? []).map((item) =>
    item.role?.toLowerCase() === "pasteandmatchstyle" ? plainPaste : item,
  );
  if (!editItems.includes(plainPaste))
    editItems.splice(
      editItems.findIndex((item) => item.role === "paste") + 1,
      0,
      plainPaste,
    );
  const checkForUpdates = () => {
    // A macOS app can have no windows while its menu is still reachable.
    // The new renderer reads the latest updater state after loading.
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    void desktopUpdater?.check(true);
  };
  const selectedUpdateChannel = desktopUpdater?.channel() ?? "stable";
  const chooseUpdateChannel = (channel: DesktopUpdateChannel) => {
    void desktopUpdater?.setChannel(channel).finally(() => {
      applyMenuForFocusedWindow();
    });
  };
  return Menu.buildFromTemplate([
    ...(process.platform === "darwin"
      ? [macApplicationMenu({ appName: app.name, checkForUpdates })]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "Close Tab",
          accelerator: toAccelerator(bindings["close-tab"]),
          click: (_item, window) => {
            if (window instanceof BrowserWindow) {
              window.webContents.send("catamorphic:close-surface");
            }
          },
        },
        // The close button's action, for windows that hide their buttons.
        // Elsewhere the Window menu's close role has it.
        ...(process.platform === "darwin"
          ? [
              {
                label: "Close Window",
                click: (_item, window) => window?.close(),
              } satisfies MenuItemConstructorOptions,
            ]
          : []),
      ],
    },
    { role: "editMenu", submenu: Menu.buildFromTemplate(editItems) },
    {
      // Custom View menu: the stock viewMenu role binds Cmd+R /
      // Cmd+Shift+R to reloading the whole app window, which must belong
      // to the focused browser tab's page instead (handled in the
      // renderer). App reload stays available on Cmd+Alt+R.
      label: "View",
      submenu: [
        {
          label: "Reload App",
          accelerator: "CmdOrCtrl+Alt+R",
          role: "forceReload",
        },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      // macOS's Window menu: it lists the open windows, and Cmd+` moves
      // between them.
      role: "window",
      submenu: [
        // Not the stock minimize role: its default Cmd+M accelerator would
        // swallow the workspace's minimize/restore-chat shortcut.
        {
          label: "Minimize",
          click: (_item, window) => {
            if (window instanceof BrowserWindow) window.minimize();
          },
        },
        { role: "zoom" },
        ...(process.platform === "darwin"
          ? [{ type: "separator" } as const, { role: "front" } as const]
          : [{ role: "close" } as const]),
      ],
    },
    {
      role: "help",
      submenu: [
        {
          label: "Check for Updates…",
          click: checkForUpdates,
        },
        { type: "separator" },
        {
          label: "Update Channel",
          submenu: [
            {
              label: "Stable",
              type: "radio",
              checked: selectedUpdateChannel === "stable",
              click: () => chooseUpdateChannel("stable"),
            },
            {
              label: "Preview",
              type: "radio",
              checked: selectedUpdateChannel === "preview",
              click: () => chooseUpdateChannel("preview"),
            },
          ],
        },
      ],
    },
  ]);
}

/** Menu accelerators follow the focused window's profile. */
function applyMenuForFocusedWindow(): void {
  const focused = BrowserWindow.getFocusedWindow();
  const profileId = focused
    ? (windowProfiles.get(focused.webContents.id) ??
      profilesStore.lastActiveProfile().id)
    : profilesStore.lastActiveProfile().id;
  Menu.setApplicationMenu(
    buildMenu(profileConfig.forProfile(profileId).keybindings.load()),
  );
}

app.whenReady().then(async () => {
  if (!ownsEngineLock) return;
  if (backgroundMode) {
    if (!backgroundRuntimeAllowed(process.env)) {
      app.exit(1);
      return;
    }
    app.dock?.hide();
    if (
      !app.isPackaged &&
      shouldUseE2ePlainTextEncryption({
        e2eDataDir,
        platform: process.platform,
      })
    )
      safeStorage.setUsePlainTextEncryption(true);
    const connectors = new ConnectorsService({
      connectorsDirFor: (profileId) =>
        path.join(paths.profilesDir, profileId, "connectors"),
      connectionsFor: (profileId) =>
        profileConfig.forProfile(profileId).connections,
      ...(e2eDataDir
        ? { catalogFetch: async () => new Response(null, { status: 404 }) }
        : {}),
    });
    disposeProfileResources = async () => {
      connectors.dispose();
    };
    try {
      await loginPathAdopted;
      serverStarting = startEngine({
        paths,
        profiles: profilesStore,
        profileConfig,
        approvalsFor,
        connectors,
        incognitoSessions: new IncognitoSessionsStore(
          path.join(paths.root, "..", "incognito-sessions.json"),
        ),
        connectionProviders: [desktopProfileMcpProvider],
        host: {
          openNotification: openDesktopNotification,
          launchNotificationId,
        },
      });
      server = await serverStarting;
      server.onDatabaseLost(databaseLost);
      if (!(await server.hasBackgroundWork())) {
        app.quit();
        return;
      }
      if (shuttingDown) return;
      backgroundControl = await serveBackgroundRuntime({
        userData: app.getPath("userData"),
        inspect: async () => ({
          pid: process.pid,
          windows: BrowserWindow.getAllWindows().length,
          running: (await server?.hasBackgroundWork()) ?? false,
          processes: (await server?.customizationProcesses.inspect()) ?? [],
        }),
        shutdown: () => app.quit(),
      });
      if (shuttingDown) {
        await backgroundControl.close();
        backgroundControl = undefined;
        return;
      }
      let inspecting = false;
      backgroundIdleTimer = setInterval(() => {
        if (inspecting || !server) return;
        inspecting = true;
        void server
          .hasBackgroundWork()
          .then((enabled) => {
            if (!enabled) app.quit();
          })
          .catch((error) =>
            console.warn(
              "[desktop] Background work could not be inspected:",
              error,
            ),
          )
          .finally(() => {
            inspecting = false;
          });
      }, 15_000);
      powerMonitor.on("suspend", () => void server?.suspendExecution());
      powerMonitor.on("resume", () => server?.resumeExecution());
      app.on("activate", () => {
        reopenFromBackground = true;
        app.quit();
      });
      console.info(`[desktop] Background runtime ready (${process.pid})`);
    } catch (error) {
      backgroundFailed = true;
      console.error("[desktop] Background runtime failed:", error);
      app.quit();
    }
    return;
  }
  const rendererRoot = path.join(import.meta.dirname, "../renderer");
  serveShellDocuments({ root: rendererRoot });
  guestDocuments = new GuestDocuments({
    api: () => state.current ?? undefined,
    views: () => state.current?.mcpAppViews,
    projectRoot: (projectId) =>
      state.current?.projectRoots.getSync(projectId) ?? undefined,
    permits: (ownerId, projectId) => {
      const contents = webContents.fromId(ownerId);
      if (!contents || !isRegisteredShellContents(contents)) return false;
      return (
        profilesStore.profileForProject(projectId).id ===
        windows.profileFor(contents)
      );
    },
  });
  guestDocuments.serve();
  shellIpcMain.handle(
    "catamorphic:app-guest-document",
    (event, input: unknown) => {
      if (
        !input ||
        typeof input !== "object" ||
        !("url" in input) ||
        typeof input.url !== "string" ||
        !("mountId" in input) ||
        typeof input.mountId !== "string"
      )
        throw new Error("Invalid app document");
      return guestDocuments?.projectUrl({
        ownerId: event.sender.id,
        url: input.url,
        mountId: input.mountId,
      });
    },
  );
  shellIpcMain.handle(
    "catamorphic:app-guest-close",
    (event, input: unknown) => {
      if (
        input &&
        typeof input === "object" &&
        "url" in input &&
        typeof input.url === "string"
      )
        guestDocuments?.close({ ownerId: event.sender.id, url: input.url });
    },
  );
  shellIpcMain.handle(
    "catamorphic:visual-guest-document",
    (event, input: unknown) => {
      if (
        !input ||
        typeof input !== "object" ||
        !("source" in input) ||
        typeof input.source !== "string"
      )
        throw new Error("Invalid visual");
      return guestDocuments?.visualUrl({
        ownerId: event.sender.id,
        source: input.source,
        theme: visualTheme("theme" in input ? input.theme : undefined),
      });
    },
  );
  shellIpcMain.handle(
    "catamorphic:pdf-guest-document",
    (event, input: unknown) => {
      if (
        !input ||
        typeof input !== "object" ||
        !("projectId" in input) ||
        typeof input.projectId !== "string" ||
        !("filePath" in input) ||
        typeof input.filePath !== "string"
      )
        throw new Error("Invalid PDF document");
      return guestDocuments?.pdfUrl({
        ownerId: event.sender.id,
        projectId: input.projectId,
        filePath: input.filePath,
      });
    },
  );
  app.on("web-contents-created", (_event, contents) => {
    contents.once("destroyed", () => {
      guestDocuments?.closeOwner(contents.id);
      state.current?.mcpAppViews?.closeOwner(contents.id);
    });
  });
  // An empty native image restores the signed bundle icon on macOS. Keep
  // Icon Composer rendering under OS control when no custom icon is selected.
  registerDockIcon({
    defaultIcon: app.isPackaged
      ? nativeImage.createEmpty()
      : nativeImage.createFromPath(
          path.join(import.meta.dirname, "../../build/icon.png"),
        ),
  });
  // GitHub's Linux runner has no Secret Service. Electron's in-memory key
  // keeps safeStorage-backed flows realistic inside isolated throwaway E2E
  // profiles without weakening normal desktop profiles.
  if (
    !app.isPackaged &&
    shouldUseE2ePlainTextEncryption({
      e2eDataDir,
      platform: process.platform,
    })
  ) {
    safeStorage.setUsePlainTextEncryption(true);
  }
  desktopUpdater = registerDesktopUpdater({
    broadcast: state.broadcast,
    prepareRestart: () => desktopWorkspaces?.prepareQuit() ?? Promise.resolve(),
    cancelRestart: () => desktopWorkspaces?.resume(),
  });
  applyMenuForFocusedWindow();
  // Live-reload: agents and users edit the per-profile config files
  // directly. Changes fan out only to that profile's windows.
  profileConfig.onKeybindingsChanged((profileId, bindings) => {
    applyMenuForFocusedWindow();
    sendToProfile(profileId, "catamorphic:keybindings-changed", bindings);
  });
  profileConfig.onThemeChanged((profileId, theme) => {
    for (const window of windows.windowsFor(profileId)) {
      if (!desktopWorkspaces?.isDock(window))
        window.setBackgroundColor(windowBackgroundColor(theme));
      window.webContents.send("catamorphic:theme-changed", theme);
    }
  });
  nativeTheme.on("updated", () => profileConfig.systemAppearanceChanged());
  profileConfig.onWorkspaceChanged((profileId) => {
    // No payload: the resolved config depends on each window's active
    // project (layered resolution), so the renderer refetches instead.
    sendToProfile(profileId, "catamorphic:workspace-config-changed", null);
  });
  profileConfig.onPrefsChanged((profileId, prefs) => {
    for (const window of windows.windowsFor(profileId))
      windowButtons.apply(window);
    sendToProfile(profileId, "catamorphic:prefs-changed", prefs);
  });
  profileConfig.onConnectionsChanged((profileId) => {
    sendToProfile(
      profileId,
      "catamorphic:connections-changed",
      profileConfig
        .forProfile(profileId)
        .connections.list()
        .map(toPublicConnection),
    );
  });
  app.on("browser-window-focus", applyMenuForFocusedWindow);

  // Connectors: profile-level MCP connections + installed plugin
  // connectors, shared by the IPC surface and the agent registry.
  const connectors = new ConnectorsService({
    connectorsDirFor: (profileId) =>
      path.join(paths.profilesDir, profileId, "connectors"),
    connectionsFor: (profileId) =>
      profileConfig.forProfile(profileId).connections,
    // Scripted runs (E2E, demo recordings) never reach the public catalogs:
    // none reads them, and a request still out at quit can hold the exit.
    ...(e2eDataDir
      ? { catalogFetch: async () => new Response(null, { status: 404 }) }
      : {}),
    images: {
      list: (url) => browserSupport?.images.list(url),
      inline: async (url) => (await browserSupport?.images.inline(url)) ?? null,
    },
  });
  // MCP Apps host: which connection tools carry a ui:// view, their
  // templates, and the view-initiated tool calls. Elicitation from those
  // servers routes to the front window (bridge assigned just below; the
  // closure reads it lazily, long after boot when a connect happens).
  const mcpApps = new McpAppsService({
    connectionsFor: (profileId) =>
      profileConfig.forProfile(profileId).connections,
    onElicit: (request) =>
      agentBridge
        ? agentBridge.bridge.elicit(undefined, request)
        : Promise.resolve({ action: "decline" }),
  });

  const unsubscribeProfileRemoved = profilesStore.onRemoved((id) => {
    void mcpApps.releaseProfile(id);
  });
  disposeProfileResources = async () => {
    unsubscribeProfileRemoved();
    connectors.dispose();
    await mcpApps.dispose();
  };

  // Incognito sessions (ADR 0062): desktop-local state, consulted by the
  // mirror pusher and written from the renderer's chat creation.
  const incognitoSessions = new IncognitoSessionsStore(
    path.join(paths.root, "..", "incognito-sessions.json"),
  );

  // "Continue on mobile": the LAN listener that serves the PWA and
  // proxies /api with device-token auth. Auto-listens when phones are
  // already paired, so they reconnect after a desktop restart.
  const e2eMobilePairingAddress =
    process.env.CATAMORPHIC_E2E_MOBILE_PAIRING_ADDRESS;
  const mobilePairing = new MobilePairingService({
    file: path.join(paths.root, "..", "mobile-pairing.json"),
    profileConfig,
    serverUrl: () => state.current?.url ?? null,
    apiToken: () => state.current?.apiToken ?? null,
    ...(e2eMobilePairingAddress && e2eDataDir
      ? {
          lanAddresses: () => [e2eMobilePairingAddress],
          // The explicit pairing fixture exercises loopback HTTP and motion.
          requestLocalNetworkAccess: async () => {},
        }
      : {}),
  });
  if (mobilePairing.hasDevices()) {
    mobilePairing.ensureListening().catch((error) => {
      console.warn("[desktop] mobile listener failed to start:", error);
    });
  }

  registerIpcHandlers(
    profileConfig,
    state,
    windows,
    paths,
    profilesStore,
    connectors,
    mcpApps,
    mobilePairing,
    incognitoSessions,
    {
      prepareQuit: () => desktopWorkspaces?.prepareQuit() ?? Promise.resolve(),
      forgetProject: (projectId) => desktopWorkspaces?.forget(projectId),
    },
  );
  browserSupport = registerBrowserSupport(
    profilesStore,
    profileConfig,
    windows,
    async (projectId) =>
      (await state.current?.projectRoots.get(projectId)) ?? null,
    async () =>
      (await state.current?.agentRegistry.nativeToolchainEnvironment()) ?? {},
    (window) => desktopWorkspaces?.isDock(window) ?? false,
    {
      approvalsFor,
      approvalsRecovered: (input) =>
        server?.customizationProcesses.recoverProfile(input) ??
        Promise.resolve(),
      hostCall: async (call) => {
        if (!server) throw new Error("Work's project runtime is unavailable.");
        return server.customizationHost(call);
      },
      targetFor: (projectId) => desktopWorkspaces?.target(projectId),
      sourceStopped: (owner) => {
        return (
          server?.customizationProcesses.release(owner) ?? Promise.resolve()
        );
      },
      // Ordinary Docker UI suites cannot create nested /proc mounts. A
      // dedicated native Linux lane verifies the real boundary (ADR 0283).
      unconfined:
        e2eDataDir !== undefined &&
        process.platform !== "darwin" &&
        process.env.CATAMORPHIC_TEST_MODULE_CONFINEMENT !== "1",
      workPorts: () => {
        const url = state.current?.url;
        if (!url) return [];
        try {
          return [Number(new URL(url).port)];
        } catch {
          return [];
        }
      },
    },
  );
  voiceSupport = registerVoiceSupport({
    state,
    profileConfig,
    profiles: profilesStore,
    windows,
    incognito: incognitoSessions,
    dockDetached: (profileId) =>
      desktopWorkspaces?.dockDetached(profileId) ??
      profileConfig.forProfile(profileId).prefs.load().dockDetached,
    isWorkspace: (window) => desktopWorkspaces?.isWorkspace(window) ?? false,
    activeProject: (window) => desktopWorkspaces?.activeProject(window) ?? null,
    browserProfileFor: (contents) => browserSupport?.profileOf(contents),
    openChat: ({ sender, session }) =>
      desktopWorkspaces?.navigate({
        sender,
        projectId: session.projectId,
        surface: {
          url: chatBookmarkUrl(session),
          title: "Assistant",
          mode: "floating",
          nonce: randomUUID(),
        },
      }),
  });
  terminalSupport = registerTerminalSupport(
    state,
    async (projectId) => ({
      ...((await state.current?.agentRegistry.nativeToolchainEnvironment()) ??
        {}),
      ...(agentBridge?.openHookEnv(projectId) ?? {}),
    }),
    (projectId, sender) => desktopWorkspaces?.owner(projectId) === sender,
    {
      canAccessProject: (projectId, sender) =>
        profilesStore.profileForProject(projectId).id ===
        windows.profileFor(sender),
      profileFor: (sender) => windows.profileFor(sender),
    },
    (input) => remoteTerminalRequest({ profiles: profileConfig, ...input }),
  );
  registerResourceSupport({
    stopOwned: async (ancestors) => {
      const manager = server?.customizationProcesses;
      const service = (await manager?.inspect())?.find(
        (entry) => entry.pid !== undefined && ancestors.includes(entry.pid),
      );
      if (!manager || !service) return false;
      await manager.stopByProcessId({ processId: service.processId });
      return true;
    },
  });
  desktopWorkspaces = new DesktopWorkspaces({
    windows,
    config: profileConfig,
    windowState,
    onQuitCancelled: () => desktopUpdater?.cancelRestart(),
    profileForProject: (projectId) =>
      profilesStore.profileForProject(projectId).id,
    projectExists: async (projectId) => {
      if (!server) throw new Error("The project server is still starting.");
      try {
        await server.catamorphic.core.projects.get(
          {
            tenantId: DESKTOP_TENANT_ID,
            externalUserId: DESKTOP_USER_ID,
          },
          projectId,
        );
        return true;
      } catch (error) {
        if (isNamedError(error, "ProjectNotFoundError")) return false;
        throw error;
      }
    },
    createWindow,
    onReleased: (projectId, from) => terminalSupport?.handOff(projectId, from),
    dropWorkspaces: (projectIds) => {
      const engine = server;
      if (!engine) return;
      for (const projectId of projectIds)
        void engine.workspaceStates.delete(projectId).catch(() => {});
    },
  });
  agentBridge = registerAgentBridge(
    terminalSupport.agentTerminals,
    (projectId) => desktopWorkspaces?.target(projectId),
    (projectId) => desktopWorkspaces?.arrival(projectId) ?? Promise.resolve(),
    {
      file: path.join(paths.root, "..", "command-watches.json"),
      env: async () =>
        (await state.current?.agentRegistry.nativeToolchainEnvironment()) ?? {},
    },
  );
  shellIpcMain.handle("catamorphic:webview-preload", () =>
    path.join(import.meta.dirname, "../preload/webview.cjs"),
  );
  const session = windowState.load();
  const savedWindows = session.windows.filter(({ profileId }) =>
    profilesStore.get(profileId),
  );
  const restored = savedWindows.map((saved) => ({
    saved,
    window: createWindow(saved.profileId, false, saved.activeProjectId, {
      restored: saved,
      focus: false,
    }),
  }));
  const startupWindows =
    restored.length > 0
      ? restored.map(({ window }) => window)
      : [createWindow()];
  // All windows reserve their owners synchronously above. Show them without
  // taking focus one by one, then restore the last visible workspace once.
  void Promise.all(
    startupWindows.map(
      (window) =>
        new Promise<void>((resolve) => {
          window.once("ready-to-show", () => resolve());
          window.once("closed", () => resolve());
        }),
    ),
  ).then(() => {
    const target =
      restored.find(
        ({ saved }) =>
          saved.id === session.lastFocusedWindowId &&
          saved.visible &&
          !saved.minimized,
      ) ?? restored.find(({ saved }) => saved.visible && !saved.minimized);
    const window =
      target?.window ?? (restored.length === 0 ? startupWindows[0] : undefined);
    const updateRestart = consumeUpdateRestart(app.getPath("userData"));
    if (!window || window.isDestroyed()) return;
    // Restored windows are shown inactive. On macOS, choosing a key window
    // alone may leave the application inactive on an ordinary relaunch too.
    // Activate once, then focus only the saved visible workspace selected above.
    if (updateRestart || (process.platform === "darwin" && restored.length > 0))
      app.focus({ steal: true });
    window.focus();
  });

  try {
    const versionBackup = prepareVersionBackup({
      appVersion: app.getVersion(),
      packaged: app.isPackaged,
      dataRoot: paths.root,
      dbDir: paths.db,
    });
    if (versionBackup.backupPath) {
      console.log(
        `[desktop] Backed up the pre-migration database to ${versionBackup.backupPath}`,
      );
    }
    await loginPathAdopted;
    // Let the shell start loading before evaluating boot. Track the import
    // and initialization together so an early Quit waits for both.
    serverStarting = startEngine({
      paths,
      profiles: profilesStore,
      profileConfig,
      approvalsFor,
      ...(agentBridge ? { workspaceBridge: agentBridge.bridge } : {}),
      connectors,
      mcpApps,
      incognitoSessions,
      connectionProviders: [desktopProfileMcpProvider],
      ownerProfile: (ownerId) => {
        const contents = webContents.fromId(ownerId);
        return contents && isRegisteredShellContents(contents)
          ? windows.profileFor(contents)
          : undefined;
      },
      host: {
        openNotification: openDesktopNotification,
        launchNotificationId,
        // The assistant sees the window the person is in (ADR 0265).
        personProject: (profileId) =>
          desktopWorkspaces?.personProject(profileId) ?? null,
        // Voice starts on demand; until it does, nobody is talking.
        voice: {
          talking: (sessionId) =>
            voiceSupport?.control.talking(sessionId) ?? false,
          sight: (sessionId) => voiceSupport?.control.sight(sessionId) ?? null,
          stopListening: (sessionId) =>
            voiceSupport?.control.stopListening(sessionId) ?? false,
        },
        customization: (projectId, input) =>
          browserSupport
            ? browserSupport.customization(projectId, input)
            : Promise.reject(
                new Error("Work's customization runtime is not ready."),
              ),
      },
    });
    server = await serverStarting;
    server.onDatabaseLost(databaseLost);
    server.onGitChanged((projectId) =>
      state.broadcast("catamorphic:git-changed", { projectId }),
    );
    try {
      const pending = takePendingNotification(app.getPath("userData"));
      if (pending) await openDesktopNotification(pending);
    } catch (error) {
      console.warn("[desktop] A pending notification could not open:", error);
    }
    versionBackup.markBootSuccessful();
    // The app's own windows (the default session; browser tabs have their
    // profiles' sessions) carry this run's token to the embedded API, which
    // refuses web pages without it.
    allowDesktopWindowsApi({ url: server.url, token: server.apiToken });
    const telemetrySettings = cachedProjectTelemetrySettings();
    telemetry.configureProjects({
      resolve: (projectId) =>
        telemetrySettings({
          projectId,
          rootPath: server?.projectRoots.getSync(projectId),
          userDataPath: app.getPath("userData"),
        }),
      onError: () =>
        console.warn(
          "Project telemetry configuration is invalid; export for that project is disabled.",
        ),
    });
    state.broadcast("catamorphic:server-changed", await engineInfo(server));
    server.personalEnvironment.subscribe((change) =>
      state.broadcast("catamorphic:personal-environment-changed", change),
    );
    server.onSessionsChanged(() =>
      state.broadcast("catamorphic:sessions-changed", {}),
    );
    // Don't hold job leases through OS sleep. A lease held by a frozen
    // process expires on the wall clock, so the step's work is discarded on
    // wake; releasing before the freeze parks the job cleanly and resume
    // picks it back up within a poll interval.
    powerMonitor.on("suspend", () => {
      void server?.suspendExecution();
      server?.signInRecovery.left();
    });
    // Away and back again: a chat whose turn failed on its sign-in while
    // the person was away is not given up on (ADR 0228).
    powerMonitor.on("lock-screen", () => server?.signInRecovery.left());
    powerMonitor.on(
      "unlock-screen",
      () => void server?.signInRecovery.returned(),
    );
    powerMonitor.on("resume", () => {
      server?.resumeExecution();
      server?.syncSessionMailboxes();
      server?.personalEnvironment.nudge();
    });
    app.on("browser-window-focus", () => {
      server?.syncSessionMailboxes();
      server?.personalEnvironment.nudge();
      // A sign-in renewed outside Work runs its failed chats again.
      void server?.signInRecovery.probe();
    });
    // OAuth-backed connections hand their token to harnesses as a plain
    // header, so the app keeps it fresh: at boot, after sleep, and on a
    // slow tick (refresh only fires when a token is near expiry).
    const refreshConnectionTokens = () => {
      for (const profile of profilesStore.list().profiles) {
        void connectors.refreshTokens(profile.id).catch(() => {});
      }
    };
    refreshConnectionTokens();
    powerMonitor.on("resume", refreshConnectionTokens);
    // A wake is when sessions turn out to have expired — nudge every
    // window to re-probe its agents' auth health.
    powerMonitor.on("resume", () => {
      state.broadcast("catamorphic:agent-auth-maybe-changed", {});
      void server?.signInRecovery.returned();
    });
    setInterval(refreshConnectionTokens, 4 * 60_000).unref();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[desktop] embedded server failed to start:", error);
    dialog.showErrorBox(
      "Work failed to start",
      `The embedded server could not boot.\n\n${message}`,
    );
    app.quit();
    return;
  }

  app.on("activate", () => {
    if (!desktopWorkspaces?.activate()) createWindow();
  });
});

let disposeProfileResources: (() => Promise<void>) | undefined;
let browserSupport: ReturnType<typeof registerBrowserSupport> | null = null;
let terminalSupport: ReturnType<typeof registerTerminalSupport> | null = null;
let voiceSupport: ReturnType<typeof registerVoiceSupport> | null = null;
let agentBridge: ReturnType<typeof registerAgentBridge> | null = null;
let desktopUpdater: DesktopUpdaterService | null = null;
let guestDocuments: GuestDocuments | null = null;

registerDesktopShutdown({
  app,
  shutdown: async () => {
    shuttingDown = true;
    // Quit can arrive while boot is still opening storage. Never hand its
    // database to another process before that boot and its cleanup settle.
    if (serverStarting && !server) server = await serverStarting;
    const keepBackground =
      !backgroundMode &&
      !desktopUpdater?.restarting() &&
      (await server?.hasBackgroundWork()) === true;
    await handOffBackgroundRuntime({
      enabled: keepBackground,
      allowed: backgroundRuntimeAllowed(process.env),
      releaseLock: () => app.releaseSingleInstanceLock(),
      launch: () =>
        launchBackgroundRuntime({
          executable: process.execPath,
          args: app.isPackaged
            ? process.argv.slice(1)
            : [app.getAppPath(), ...process.argv.slice(2)],
          userData: app.getPath("userData"),
        }),
      shutdown: () =>
        shutdownDesktopServices({
          steps: [
            {
              name: "background control",
              dispose: async () => {
                clearInterval(backgroundIdleTimer);
                await backgroundControl?.close();
              },
            },
            // A relaunch hands working agents back before anything they use
            // stops, and the next launch continues them; terminals and the
            // rest simply end (ADR 0246).
            {
              name: "agent turns",
              dispose: () =>
                desktopUpdater?.restarting()
                  ? server?.handBackTurns()
                  : undefined,
            },
            {
              name: "profile clients",
              dispose: () => disposeProfileResources?.(),
            },
            {
              name: "profile settings",
              dispose: () => profileConfig.dispose(),
            },
            { name: "browser", dispose: () => browserSupport?.dispose() },
            { name: "terminals", dispose: () => terminalSupport?.dispose() },
            { name: "voice", dispose: () => voiceSupport?.dispose() },
            { name: "agent bridge", dispose: () => agentBridge?.dispose() },
            { name: "updater", dispose: () => desktopUpdater?.dispose() },
            {
              name: "server and database",
              dispose: async () => {
                await server?.shutdown();
                server = null;
              },
            },
            {
              name: "telemetry",
              dispose: async () => {
                emitLog({
                  scope: "catamorphic-desktop",
                  body: "Desktop stopped",
                });
                await telemetry.shutdown();
              },
            },
          ],
        }),
    });
    server = null;
    if (reopenFromBackground) app.relaunch({ args: foregroundLaunchArguments });
    if (backgroundFailed)
      throw new Error(
        "The background runtime failed to start. Check background-runtime.log.",
      );
  },
  onError: (error) => console.error("[desktop] shutdown failed:", error),
  openWindows: () =>
    BrowserWindow.getAllWindows().map((window) => {
      const contents = window.webContents;
      const pages = webContents
        .getAllWebContents()
        .filter((page) => page.hostWebContents === contents);
      return [
        `window ${window.id} (${new URL(contents.getURL() || "about:blank").search || "main"})`,
        window.isVisible() ? "shown" : "hidden",
        contents.isCrashed() ? "crashed" : "",
        contents.isLoading() ? "loading" : "",
        pages.length ? `${pages.length} pages` : "",
        ...pages
          .filter((page) => page.isCrashed() || page.isLoading())
          .map((page) => `a page ${page.isCrashed() ? "crashed" : "loading"}`),
      ]
        .filter(Boolean)
        .join(", ");
    }),
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

/**
 * Add the embedded API's token to the app windows' requests to it, and to
 * no other port: a preview origin forwards headers to a remote server.
 */
function allowDesktopWindowsApi(input: { url: string; token: string }): void {
  const api = new URL(input.url);
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      const target = new URL(details.url);
      const requestHeaders = Object.fromEntries(
        Object.entries(details.requestHeaders).filter(
          ([name]) => name.toLowerCase() !== DESKTOP_API_TOKEN_HEADER,
        ),
      );
      const contents =
        details.webContentsId === undefined
          ? undefined
          : webContents.fromId(details.webContentsId);
      const trusted =
        contents &&
        shellSurfaceFor(contents) === "workspace" &&
        details.frame &&
        !details.frame.detached &&
        details.frame === contents.mainFrame;
      callback({
        requestHeaders:
          target.origin === api.origin && trusted
            ? {
                ...requestHeaders,
                [DESKTOP_API_TOKEN_HEADER]: input.token,
              }
            : requestHeaders,
      });
    },
  );
}
