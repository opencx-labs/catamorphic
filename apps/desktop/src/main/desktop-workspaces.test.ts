import { EventEmitter } from "node:events";
import {
  app,
  autoUpdater,
  type BrowserWindow,
  type WebContents,
} from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFS } from "../shared/app-prefs.js";
import { SHELL_WINDOW_CLOSE_CHANNEL } from "../shared/desktop-workspace.js";
import { DesktopWorkspaces } from "./desktop-workspaces.js";

const native = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Map<string, (...args: unknown[]) => unknown>(),
  focused: null as BrowserWindow | null,
  all: [] as BrowserWindow[],
}));
vi.mock("./shell-ipc.js", () => ({
  shellIpcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      native.handlers.set(channel, handler),
    on: (channel: string, handler: (...args: unknown[]) => unknown) =>
      native.listeners.set(channel, handler),
  },
}));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const area = { x: 0, y: 0, width: 1200, height: 800 };
  return {
    app: new EventEmitter(),
    autoUpdater: new EventEmitter(),
    dialog: {},
    BrowserWindow: {
      getAllWindows: () => native.all,
      getFocusedWindow: () => native.focused,
      fromWebContents: (contents: WebContents) =>
        native.all.find((window) => window.webContents === contents),
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: area }),
      getDisplayMatching: () => ({ workArea: area }),
    },
  };
});

function fixture(prefs: Partial<typeof DEFAULT_PREFS> = {}) {
  const owned = new Map<WebContents, string>();
  let nextId = 0;
  const window = (profileId?: string) => {
    const contents = Object.assign(new EventEmitter(), {
      id: ++nextId,
      send: vi.fn(),
      isDestroyed: () => false,
    });
    const fake = Object.assign(new EventEmitter(), {
      webContents: contents,
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 780, height: 124 }),
      setBounds: vi.fn(),
      setPosition: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      showInactive: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(),
    });
    const result = fake as unknown as BrowserWindow;
    native.all.push(result);
    if (profileId) owned.set(result.webContents, profileId);
    return result;
  };
  const profileFor = vi.fn((contents: WebContents) => {
    const profileId = owned.get(contents);
    if (!profileId) throw new Error("Unregistered browsing window");
    return profileId;
  });
  const options = {
    windows: {
      profileFor,
      windowsFor: (profileId: string) =>
        native.all.filter(
          (candidate) => owned.get(candidate.webContents) === profileId,
        ),
    },
    config: {
      onPrefsChanged: () => {},
      forProfile: () => ({
        prefs: { load: () => ({ ...DEFAULT_PREFS, ...prefs }) },
      }),
    },
    windowState: { changed: vi.fn(), freeze: vi.fn() },
    profileForProject: () => "profile",
    projectExists: async () => true,
    onQuitCancelled: () => {},
    createWindow: (profileId: string) => window(profileId),
    dropWorkspaces: vi.fn(),
  } as unknown as ConstructorParameters<typeof DesktopWorkspaces>[0];
  const workspaces = new DesktopWorkspaces(options);
  return {
    window,
    profileFor,
    workspaces,
    dropWorkspaces: options.dropWorkspaces,
  };
}

beforeEach(() => {
  app.removeAllListeners();
  autoUpdater.removeAllListeners();
  native.handlers.clear();
  native.listeners.clear();
  native.all = [];
  native.focused = null;
});

describe("workspace focus ownership", () => {
  it("routes only native-owned workspace/dock close requests through BrowserWindow.close", () => {
    const { window, workspaces } = fixture();
    const workspace = window("profile");
    const auxiliary = window("profile");
    const popup = window();
    workspaces.track(workspace);
    const close = native.listeners.get(SHELL_WINDOW_CLOSE_CHANNEL);
    close?.({ sender: workspace.webContents });
    expect(workspace.close).toHaveBeenCalledOnce();
    close?.({ sender: auxiliary.webContents });
    close?.({ sender: popup.webContents });
    expect(auxiliary.close).not.toHaveBeenCalled();
    expect(popup.close).not.toHaveBeenCalled();
    native.handlers.get("catamorphic:dock-detach")?.(
      { sender: workspace.webContents },
      true,
    );
    const dock = native.all.at(-1);
    if (!dock) throw new Error("No dock created");
    close?.({ sender: dock.webContents });
    expect(dock.close).toHaveBeenCalledOnce();
  });
  it("ignores focused sign-in popups and auxiliary windows before consulting the strict profile registry", () => {
    const { window, profileFor, workspaces } = fixture();
    const workspace = window("profile");
    workspaces.track(workspace);
    const popup = window();
    const auxiliary = window("profile");
    profileFor.mockClear();
    for (const foreign of [popup, auxiliary]) {
      native.focused = foreign;
      expect(() => app.emit("browser-window-focus", {}, foreign)).not.toThrow();
      expect(workspaces.target()).toBe(workspace.webContents);
      expect(profileFor).not.toHaveBeenCalledWith(foreign.webContents);
    }
  });

  it("keeps tracked workspace and dock focus behavior, and retains the workspace target while a popup is focused", () => {
    const { window, profileFor, workspaces } = fixture();
    const first = window("first");
    const second = window("second");
    workspaces.track(first);
    workspaces.track(second);
    native.focused = first;
    app.emit("browser-window-focus", {}, first);
    expect(workspaces.target()).toBe(first.webContents);
    native.handlers.get("catamorphic:dock-detach")?.(
      { sender: first.webContents },
      true,
    );
    const dock = native.all.at(-1);
    if (!dock) throw new Error("No dock created");
    expect(workspaces.isDock(dock)).toBe(true);
    native.focused = dock;
    app.emit("browser-window-focus", {}, dock);
    expect(workspaces.target()).toBe(dock.webContents);
    const popup = window();
    native.focused = popup;
    expect(() => app.emit("browser-window-focus", {}, popup)).not.toThrow();
    expect(workspaces.target()).toBe(dock.webContents);
    expect(profileFor).not.toHaveBeenCalledWith(popup.webContents);
  });
});

describe("activating a profile", () => {
  it("brings its hidden workspace forward as the key window of an active Work on macOS", () => {
    const { window, workspaces } = fixture();
    const workspace = Object.assign(window("profile"), {
      show: vi.fn(),
      focus: vi.fn(),
    });
    workspaces.track(workspace);
    const focus = vi.fn();
    const appFocus = Object.getOwnPropertyDescriptor(app, "focus");
    Object.assign(app, { focus });
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      expect(workspaces.activateProfile("profile")).toBe(true);
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
      // The mocked app is shared by the file's later tests.
      if (appFocus) Object.defineProperty(app, "focus", appFocus);
      else Reflect.deleteProperty(app, "focus");
    }
    expect(workspace.show).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledWith({ steal: true });
    expect(workspace.focus).toHaveBeenCalledOnce();
    expect(workspaces.activateProfile("missing")).toBe(false);
  });
});

describe("closing a workspace window", () => {
  /** A tracked workspace window that hides and shows like a native one. */
  const workspaceWindow = (create: (profileId: string) => BrowserWindow) => {
    let visible = true;
    const window = Object.assign(create("profile"), {
      isVisible: () => visible,
      hide: vi.fn(() => {
        visible = false;
      }),
      show: vi.fn(() => {
        visible = true;
        window.emit("show");
      }),
    });
    return window;
  };
  /** The native close button: the window goes unless the close is prevented. */
  const closeNatively = (window: BrowserWindow) => {
    const event = {
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
    };
    window.emit("close", event);
    if (!event.defaultPrevented) window.emit("closed");
    return { closed: !event.defaultPrevented };
  };
  const claim = (window: BrowserWindow, projectId: string) =>
    native.handlers.get("catamorphic:workspace-claim")?.(
      { sender: window.webContents },
      projectId,
    );
  const publish = (window: BrowserWindow, localId: string, working: boolean) =>
    native.handlers.get("catamorphic:dock-publish")?.(
      { sender: window.webContents },
      { projectId: "chats", entry: { localId, mode: "tab" }, working },
    );

  it("hides with every tab still open while the setting is off", async () => {
    const { window, workspaces, dropWorkspaces } = fixture();
    const workspace = workspaceWindow(window);
    workspaces.track(workspace);
    await claim(workspace, "project");
    expect(closeNatively(workspace).closed).toBe(false);
    expect(workspace.hide).toHaveBeenCalledOnce();
    expect(dropWorkspaces).not.toHaveBeenCalled();
  });

  it("closes for good with its projects' tabs once the setting is on", async () => {
    const { window, workspaces, dropWorkspaces } = fixture({
      closeWindowClosesTabs: true,
    });
    const workspace = workspaceWindow(window);
    const other = workspaceWindow(window);
    workspaces.track(workspace);
    workspaces.track(other);
    await claim(workspace, "first");
    await claim(workspace, "second");
    await claim(other, "elsewhere");
    expect(closeNatively(workspace).closed).toBe(true);
    expect(workspace.hide).not.toHaveBeenCalled();
    // Only what the closed window held: another window keeps its own.
    expect(dropWorkspaces).toHaveBeenCalledExactlyOnceWith(["first", "second"]);
  });

  it("waits out a working chat out of sight, then closes", async () => {
    const { window, workspaces, dropWorkspaces } = fixture({
      closeWindowClosesTabs: true,
    });
    const workspace = workspaceWindow(window);
    workspaces.track(workspace);
    await claim(workspace, "chats");
    await publish(workspace, "busy", true);
    await publish(workspace, "idle", false);
    expect(closeNatively(workspace).closed).toBe(false);
    expect(workspace.hide).toHaveBeenCalledOnce();
    expect(dropWorkspaces).not.toHaveBeenCalled();
    // An idle chat changing does not close it; the working one finishing does.
    await publish(workspace, "idle", false);
    expect(workspace.close).not.toHaveBeenCalled();
    await publish(workspace, "busy", false);
    expect(workspace.close).toHaveBeenCalledOnce();
    expect(closeNatively(workspace).closed).toBe(true);
    expect(dropWorkspaces).toHaveBeenCalledExactlyOnceWith(["chats"]);
  });

  it("stays when shown again before its chat finishes", async () => {
    const { window, workspaces } = fixture({ closeWindowClosesTabs: true });
    const workspace = workspaceWindow(window);
    workspaces.track(workspace);
    await claim(workspace, "chats");
    await publish(workspace, "busy", true);
    closeNatively(workspace);
    workspace.show();
    await publish(workspace, "busy", false);
    expect(workspace.close).not.toHaveBeenCalled();
  });

  it("closes once a working chat is closed instead of finishing", async () => {
    const { window, workspaces } = fixture({ closeWindowClosesTabs: true });
    const workspace = workspaceWindow(window);
    workspaces.track(workspace);
    await claim(workspace, "chats");
    await publish(workspace, "busy", true);
    closeNatively(workspace);
    await native.handlers.get("catamorphic:dock-remove")?.(
      { sender: workspace.webContents },
      "chats",
      "busy",
    );
    expect(workspace.close).toHaveBeenCalledOnce();
  });

  it("keeps every project's tabs when Quit or an update restart closes it", async () => {
    const { window, workspaces, dropWorkspaces } = fixture({
      closeWindowClosesTabs: true,
    });
    const workspace = workspaceWindow(window);
    workspaces.track(workspace);
    await claim(workspace, "project");
    autoUpdater.emit("before-quit-for-update");
    expect(closeNatively(workspace).closed).toBe(true);
    expect(dropWorkspaces).not.toHaveBeenCalled();
  });
});
