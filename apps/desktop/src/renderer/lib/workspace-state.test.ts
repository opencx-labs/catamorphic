import { describe, expect, it } from "vitest";
import { paneKeys } from "./pane-tree.js";
import {
  agentOpenInFront,
  attachBlocker,
  chatToExpand,
  closingTabKeys,
  emptyUtilityWorkspace,
  floatingChatToToggle,
  hydrateWorkspace,
  newTabInFront,
  openChatInNewTab,
  orderedTabKeys,
  reconcileWorkspace,
  serializeWorkspace,
  stripTravel,
  type TerminalEntry,
  transitionWorkspace,
  type Workspace,
  type WorkspaceEvent,
  workspaceLayout,
} from "./workspace-state.js";

const initial = (): Workspace => ({
  ...emptyUtilityWorkspace(),
  tabs: [
    { kind: "palette", name: "a" },
    { kind: "palette", name: "b" },
  ],
  chats: [{ localId: "c", mode: "tab", sessionId: "session" }],
  activeTabKey: "chat:c",
});

it("expands the floating chat after a background chat tab takes focus", () => {
  const ws = transitionWorkspace(
    {
      ...initial(),
      chats: [
        { localId: "floating", mode: "partial", sessionId: "floating-session" },
        { localId: "c", mode: "tab", sessionId: "session" },
      ],
      activeChatId: "floating",
    },
    { type: "select", key: "chat:c" },
  );
  expect(ws.activeChatId).toBe("c");
  expect(chatToExpand(ws)?.localId).toBe("floating");
});

it("expands the floating chat ahead of newer minimized chats without a remembered chat", () => {
  const ws: Workspace = {
    ...initial(),
    activeTabKey: "palette:a",
    chats: [
      { localId: "floating", mode: "partial" },
      { localId: "newer", mode: "min" },
    ],
  };
  expect(chatToExpand(ws)?.localId).toBe("floating");
});

it("keeps the remembered and newest chat fallbacks when none is floating", () => {
  const ws: Workspace = {
    ...initial(),
    activeChatId: "c",
    chats: [...initial().chats, { localId: "newer", mode: "min" }],
  };
  expect(chatToExpand(ws)?.localId).toBe("c");
  expect(chatToExpand({ ...ws, activeChatId: undefined })?.localId).toBe(
    "newer",
  );
  expect(chatToExpand(emptyUtilityWorkspace())).toBeUndefined();
});

it("toggles only dock chats even when the remembered chat is in a tab", () => {
  const ws: Workspace = { ...initial(), activeChatId: "c" };
  expect(floatingChatToToggle(ws)).toBeUndefined();
  expect(floatingChatToToggle(emptyUtilityWorkspace())).toBeUndefined();
  const withBubbles: Workspace = {
    ...ws,
    chats: [
      ...ws.chats,
      { localId: "old", mode: "min" },
      { localId: "new", mode: "min" },
      { localId: "child", mode: "min", parentLocalId: "c" },
    ],
  };
  expect(floatingChatToToggle(withBubbles)?.localId).toBe("new");
  expect(
    floatingChatToToggle({ ...withBubbles, activeChatId: "old" })?.localId,
  ).toBe("old");
  expect(
    floatingChatToToggle({
      ...withBubbles,
      chats: [...withBubbles.chats, { localId: "visible", mode: "partial" }],
    })?.localId,
  ).toBe("visible");
  const unfocused: Workspace = {
    ...ws,
    chats: [...ws.chats, { localId: "floating", mode: "partial" }],
  };
  expect(
    transitionWorkspace(unfocused, {
      type: "toggle-chat",
      localId: "floating",
    }).chats.find((chat) => chat.localId === "floating")?.mode,
  ).toBe("min");
});

it.each([false, true])(
  "closing a chat group closes its subtabs only while folded (%s)",
  (folded) => {
    const ws: Workspace = {
      ...emptyUtilityWorkspace(),
      tabs: [
        { kind: "settings", name: "settings" },
        { kind: "app", name: "attached", chatLocalId: "group" },
      ],
      chats: [
        {
          localId: "group",
          mode: "tab",
          sessionId: "session",
          surfacesCollapsed: folded,
        },
      ],
      browsers: [
        {
          localId: "page",
          profileId: "p",
          initialUrl: "https://example.com/",
          url: "https://example.com/",
          title: "Page",
          faviconUrl: null,
          chatLocalId: "group",
        },
      ],
      terminals: [{ localId: "shell", title: "Shell", chatLocalId: "group" }],
      editors: [
        {
          localId: "file",
          filePath: "README.md",
          dirty: false,
          chatLocalId: "group",
        },
      ],
      activeTabKey: "chat:group",
      recentTabKeys: ["settings:settings"],
    };
    expect(closingTabKeys(ws, "chat:group")).toEqual(
      folded
        ? [
            "app:attached",
            "browser:page",
            "terminal:shell",
            "editor:file",
            "chat:group",
          ]
        : ["chat:group"],
    );
    const closed = transitionWorkspace(ws, {
      type: "close",
      key: "chat:group",
    });
    expect(closed.chats).toEqual([]);
    expect(orderedTabKeys(closed)).toEqual(
      folded
        ? ["settings:settings"]
        : [
            "settings:settings",
            "app:attached",
            "browser:page",
            "terminal:shell",
            "editor:file",
          ],
    );
    expect(closed.activeTabKey).toBe("settings:settings");
    expect(closed.browsers).toHaveLength(folded ? 0 : 1);
    expect(closed.terminals).toHaveLength(folded ? 0 : 1);
    expect(closed.editors).toHaveLength(folded ? 0 : 1);
    expect(closed.closedTabs.at(-1)).toMatchObject({
      kind: "chat",
      sessionId: "session",
    });
    expect(closed.closedTabs).toHaveLength(folded ? 5 : 1);
  },
);
it("preserves chat identity and presentation across all resource opening modes", () => {
  const ws = initial();
  const opened = transitionWorkspace(ws, { type: "side", key: "palette:a" });
  expect(paneKeys(workspaceLayout(opened).split)).toEqual([
    "chat:c",
    "palette:a",
  ]);
  const floating = transitionWorkspace(ws, { type: "float", key: "palette:a" });
  expect(floating.chats).toEqual(ws.chats);
  expect(floating.activeTabKey).toBe("chat:c");
  expect(
    transitionWorkspace(floating, { type: "focus", key: "palette:b" })
      .floatingKey,
  ).toBeUndefined();
});
it("stale animation completion cannot undo later navigation or resize", () => {
  const ws = transitionWorkspace(initial(), { type: "side", key: "palette:a" });
  const split = ws.split!;
  const next = transitionWorkspace(ws, { type: "focus", key: "palette:b" });
  expect(
    transitionWorkspace(next, {
      type: "finish-expansion",
      key: "palette:a",
      split,
    }),
  ).toBe(next);
  const resized = { ...ws, split: { ...split, ratio: 0.7 } };
  expect(
    transitionWorkspace(resized, {
      type: "finish-expansion",
      key: "palette:a",
      split,
    }),
  ).toBe(resized);
});
describe("a chat's chip-only surfaces", () => {
  const page = (localId: string, extra: object = {}) => ({
    localId,
    profileId: "p",
    initialUrl: "https://example.com/",
    url: "https://example.com/",
    title: localId,
    faviconUrl: null,
    ...extra,
  });
  const ws: Workspace = {
    ...emptyUtilityWorkspace(),
    chats: [
      { localId: "c", mode: "tab", sessionId: "s" },
      { localId: "other", mode: "partial", sessionId: "s2" },
    ],
    browsers: [
      page("tab", { chatLocalId: "c" }),
      page("chip", { chatLocalId: "c", background: true }),
      page("kept", { chatLocalId: "other", background: true }),
    ],
    terminals: [
      {
        localId: "shell",
        title: "Shell",
        ptySessionId: "pty",
        chatLocalId: "c",
        background: true,
      },
    ],
    editors: [
      {
        localId: "clean",
        filePath: "a.md",
        dirty: false,
        chatLocalId: "c",
        background: true,
      },
      {
        localId: "dirty",
        filePath: "b.md",
        dirty: true,
        chatLocalId: "c",
        background: true,
      },
    ],
    activeTabKey: "chat:c",
  };

  it("go with their chat when it closes", () => {
    const closed = transitionWorkspace(ws, { type: "close", key: "chat:c" });
    expect(closed.browsers.map((browser) => browser.localId)).toEqual([
      "tab",
      "kept",
    ]);
    expect(closed.browsers[0]?.chatLocalId).toBeUndefined();
    expect(closed.terminals).toEqual([]);
    // Unsaved edits come back as a tab of their own.
    expect(closed.editors).toEqual([
      { localId: "dirty", filePath: "b.md", dirty: true },
    ]);
    expect(orderedTabKeys(closed)).toContain("editor:dirty");
  });

  it("are dropped from a snapshot whose chat is gone", () => {
    const restored = hydrateWorkspace(
      serializeWorkspace(
        {
          ...ws,
          chats: ws.chats.filter((chat) => chat.localId !== "c"),
        },
        { moving: true },
      ),
      { moved: true },
    );
    expect(restored?.browsers.map((browser) => browser.localId)).toEqual([
      "tab",
      "kept",
    ]);
    expect(restored?.terminals).toEqual([]);
    expect(restored?.editors).toEqual([]);
  });
});

describe("closing from a tab's menu", () => {
  const page = (localId: string, chatLocalId?: string) => ({
    localId,
    profileId: "p",
    initialUrl: "https://example.com/",
    url: "https://example.com/",
    title: localId,
    faviconUrl: null,
    ...(chatLocalId ? { chatLocalId } : {}),
  });
  const ws: Workspace = {
    ...emptyUtilityWorkspace(),
    tabs: [{ kind: "settings", name: "settings" }],
    chats: [
      { localId: "group", mode: "tab", sessionId: "session" },
      { localId: "aside", mode: "partial", sessionId: "aside-session" },
    ],
    browsers: [
      page("loose"),
      page("child", "group"),
      page("second", "group"),
      page("floating-owned", "aside"),
    ],
    terminals: [],
    editors: [],
    activeTabKey: "browser:child",
    recentTabKeys: [],
  };

  it("sends a chat's tabs back to its chips and lands on the chat", () => {
    const closed = transitionWorkspace(ws, {
      type: "close",
      key: "chat:group",
      scope: "chat-tabs",
    });
    expect(closed.chats.map((chat) => chat.localId)).toEqual([
      "group",
      "aside",
    ]);
    expect(
      closed.browsers.filter((browser) => browser.chatLocalId === "group"),
    ).toMatchObject([{ background: true }, { background: true }]);
    expect(closed.activeTabKey).toBe("chat:group");
  });

  it("closes an unfolded chat with its tabs for good", () => {
    const closed = transitionWorkspace(ws, {
      type: "close",
      key: "chat:group",
      scope: "chat-and-tabs",
    });
    expect(closed.chats.map((chat) => chat.localId)).toEqual(["aside"]);
    expect(closed.browsers.map((browser) => browser.localId)).toEqual([
      "loose",
      "floating-owned",
    ]);
  });

  it("closes every tab, leaving what a chat outside the strip holds on its chips", () => {
    const closed = transitionWorkspace(ws, {
      type: "close",
      key: "settings:settings",
      scope: "all",
    });
    expect(closed.tabs).toEqual([]);
    expect(orderedTabKeys(closed, { includeCollapsed: true })).toEqual([]);
    expect(closed.chats.map((chat) => chat.localId)).toEqual(["aside"]);
    expect(closed.browsers).toMatchObject([
      { localId: "floating-owned", background: true },
    ]);
    expect(closed.activeTabKey).toBeUndefined();
    // Cmd+Shift+T brings back what closed, the chat among them.
    expect(closed.closedTabs.map((record) => record.kind).sort()).toEqual([
      "browser",
      "browser",
      "browser",
      "chat",
      "screen",
    ]);
  });
});

it("cleans closed split and floating references before persistence", () => {
  const ws = transitionWorkspace(initial(), { type: "side", key: "palette:a" });
  const closed = reconcileWorkspace(ws, { ...ws, tabs: [] });
  expect(closed.split).toBeNull();
  expect(closed.activeTabKey).toBeUndefined();
  expect(serializeWorkspace(closed).split).toBeNull();
});
it("navigation sequences never duplicate a surface slot or create two floating chats", () => {
  const events: WorkspaceEvent[] = [
    { type: "side", key: "palette:a" },
    { type: "select", key: "palette:b" },
    { type: "float", key: "chat:c" },
    { type: "toggle-chat", localId: "c" },
    { type: "reveal-chat", localId: "c" },
    { type: "focus", key: "chat:c" },
    { type: "float", key: "palette:a" },
    { type: "dismiss-floating" },
  ];
  let ws = initial();
  for (let round = 0; round < 10; round++)
    for (const event of events) {
      ws = transitionWorkspace(ws, event);
      expect(
        ws.chats.filter((chat) => chat.mode === "partial").length,
      ).toBeLessThanOrEqual(1);
      expect(
        Object.values(workspaceLayout(ws).viewSlots).filter(
          (slot) => slot === "floating",
        ).length,
      ).toBeLessThanOrEqual(1);
      expect(ws.chats[0]?.localId).toBe("c");
    }
});

it("restoring a chat bubble dismisses a resource preview instead of stacking two floaters", () => {
  let ws = transitionWorkspace(initial(), { type: "float", key: "chat:c" });
  ws = transitionWorkspace(ws, { type: "float", key: "palette:a" });
  expect(ws.chats[0]?.mode).toBe("min");
  ws = transitionWorkspace(ws, { type: "toggle-chat", localId: "c" });
  expect(ws.chats[0]?.mode).toBe("partial");
  expect(ws.floatingKey).toBeUndefined();
});

it("closing and reopening a split pane restores its partner and resource identity", () => {
  let ws = transitionWorkspace(initial(), {
    type: "side",
    key: "chat:c",
    previous: "palette:a",
  });
  ws = transitionWorkspace(ws, { type: "close", key: "chat:c" });
  expect(ws.activeTabKey).toBe("palette:a");
  expect(ws.split).toBeNull();
  ws = transitionWorkspace(ws, { type: "reopen", localId: "restored" });
  expect(ws.chats[0]).toMatchObject({
    localId: "restored",
    sessionId: "session",
    mode: "tab",
  });
  expect(paneKeys(workspaceLayout(ws).split)).toEqual([
    "palette:a",
    "chat:restored",
  ]);
});

it("keeps incognito pages for the running app only", () => {
  const ws: Workspace = {
    ...initial(),
    browsers: [
      {
        localId: "open",
        profileId: "p",
        initialUrl: "https://example.com/",
        url: "https://example.com/",
        title: "Open",
        faviconUrl: null,
      },
      {
        localId: "secret",
        profileId: "p",
        initialUrl: "https://example.com/secret",
        url: "https://example.com/secret",
        title: "Secret",
        faviconUrl: null,
        incognito: true,
      },
    ],
    activeTabKey: "browser:secret",
  };
  const saved = serializeWorkspace(ws);
  expect(saved.browsers.map((browser) => browser.localId)).toEqual(["open"]);
  expect(saved.activeTabKey).toBeUndefined();
  // A project moving to a window of its own takes them along.
  const moving = serializeWorkspace(ws, { moving: true });
  expect(
    moving.browsers.find((browser) => browser.localId === "secret"),
  ).toMatchObject({ incognito: true });
  expect(
    hydrateWorkspace(moving, { moved: true })?.browsers.map(
      (browser) => browser.localId,
    ),
  ).toEqual(["open", "secret"]);
  expect(
    hydrateWorkspace(moving)?.browsers.map((browser) => browser.localId),
  ).toEqual(["open"]);
  // Closed, it reopens incognito while the app runs, and is not saved.
  const closed = transitionWorkspace(ws, {
    type: "close",
    key: "browser:secret",
  });
  expect(closed.closedTabs.at(-1)).toMatchObject({
    kind: "browser",
    incognito: true,
  });
  expect(serializeWorkspace(closed).closedTabs).toEqual([]);
  const reopened = transitionWorkspace(closed, {
    type: "reopen",
    localId: "again",
  });
  expect(
    reopened.browsers.find((browser) => browser.localId === "again"),
  ).toMatchObject({ url: "https://example.com/secret", incognito: true });
});

it("keeps a browser tab's way back through close, reopen and persistence", () => {
  const history = {
    entries: [
      { url: "https://example.com/one", title: "One" },
      { url: "https://example.com/two", title: "Two" },
    ],
    index: 1,
  };
  const ws: Workspace = {
    ...initial(),
    browsers: [
      {
        localId: "b",
        profileId: "p",
        initialUrl: "https://example.com/one",
        url: "https://example.com/two",
        title: "Two",
        faviconUrl: null,
        history,
      },
    ],
    activeTabKey: "browser:b",
  };
  expect(serializeWorkspace(ws).browsers[0]?.history).toEqual(history);
  const closed = transitionWorkspace(ws, { type: "close", key: "browser:b" });
  expect(closed.closedTabs.at(-1)).toMatchObject({ kind: "browser", history });
  expect(serializeWorkspace(closed).closedTabs.at(-1)).toMatchObject({
    history,
  });
  const reopened = transitionWorkspace(closed, {
    type: "reopen",
    localId: "again",
  });
  expect(
    reopened.browsers.find((browser) => browser.localId === "again"),
  ).toMatchObject({ url: "https://example.com/two", history });
});

it("closing the tab in front goes back to the tab the person was on", () => {
  let ws: Workspace = {
    ...emptyUtilityWorkspace(),
    tabs: [{ kind: "run", name: "r" }],
    chats: [
      { localId: "c", mode: "tab", sessionId: "session" },
      { localId: "d", mode: "tab", sessionId: "other" },
    ],
    browsers: [
      {
        localId: "b",
        profileId: "p",
        initialUrl: "https://example.com/",
        url: "https://example.com/",
        title: "Example",
        faviconUrl: null,
        chatLocalId: "c",
        background: true,
      },
    ],
    activeTabKey: "run:r",
  };
  ws = transitionWorkspace(ws, { type: "select", key: "chat:c" });
  // A link clicked in the chat brings its page to the front.
  ws = transitionWorkspace(ws, { type: "focus", key: "browser:b" });
  expect(ws.recentTabKeys).toEqual(["run:r", "chat:c"]);
  // Back to the chat, not the last tab in the strip (chat:d).
  ws = transitionWorkspace(ws, { type: "close", key: "browser:b" });
  expect(ws.activeTabKey).toBe("chat:c");
  expect(ws.recentTabKeys).toEqual(["run:r"]);
  // Tabs closed meanwhile drop out, and it survives a relaunch.
  const restored = hydrateWorkspace(
    serializeWorkspace({ ...ws, recentTabKeys: ["gone:x", "run:r"] }),
  );
  expect(restored?.recentTabKeys).toEqual(["run:r"]);
  ws = transitionWorkspace(ws, { type: "close", key: "chat:c" });
  expect(ws.activeTabKey).toBe("run:r");
  expect(ws.recentTabKeys).toEqual([]);
});

it("closing a tab skips a page its folded group hides", () => {
  let ws: Workspace = {
    ...emptyUtilityWorkspace(),
    tabs: [{ kind: "run", name: "r" }],
    chats: [{ localId: "c", mode: "tab", sessionId: "session" }],
    browsers: [
      {
        localId: "b",
        profileId: "p",
        initialUrl: "https://example.com/",
        url: "https://example.com/",
        title: "Example",
        faviconUrl: null,
        chatLocalId: "c",
      },
    ],
    activeTabKey: "chat:c",
  };
  ws = transitionWorkspace(ws, { type: "select", key: "browser:b" });
  ws = transitionWorkspace(ws, { type: "select", key: "run:r" });
  expect(ws.recentTabKeys).toEqual(["chat:c", "browser:b"]);
  ws = reconcileWorkspace(ws, {
    ...ws,
    chats: ws.chats.map((chat) => ({ ...chat, surfacesCollapsed: true })),
  });
  ws = transitionWorkspace(ws, { type: "close", key: "run:r" });
  expect(ws.activeTabKey).toBe("chat:c");
});

it("cycles main dock chats past local and restored child chats", () => {
  const ws: Workspace = {
    ...emptyUtilityWorkspace(),
    chats: [
      { localId: "a", mode: "partial" },
      { localId: "child", mode: "min", parentLocalId: "a" },
      { localId: "restored-child", mode: "min", sessionId: "child-session" },
      { localId: "b", mode: "min" },
    ],
    activeChatId: "a",
  };
  const next = transitionWorkspace(ws, {
    type: "cycle-chat",
    direction: 1,
    exclude: ["restored-child"],
  });
  expect(next.activeChatId).toBe("b");
  expect(
    transitionWorkspace(next, {
      type: "cycle-chat",
      direction: -1,
      exclude: ["restored-child"],
    }).activeChatId,
  ).toBe("a");
});

it("closes a New Tab nobody typed into once something else is shown in its place", () => {
  const ws: Workspace = {
    ...initial(),
    tabs: [
      { kind: "palette", name: "a" },
      { kind: "history", name: "history" },
    ],
    activeTabKey: "palette:a",
  };
  // Selecting another tab leaves the empty New Tab behind: it closes.
  const away = transitionWorkspace(ws, { type: "select", key: "chat:c" });
  expect(away.tabs.map((tab) => tab.name)).toEqual(["history"]);
  expect(away.activeTabKey).toBe("chat:c");
  // Opening something new from it does the same.
  const opened = reconcileWorkspace(ws, {
    ...ws,
    activeTabKey: "history:history",
  });
  expect(opened.tabs.map((tab) => tab.name)).toEqual(["history"]);
  // Its own close afterwards (the palette consuming its tab) is a no-op.
  expect(
    transitionWorkspace(opened, { type: "close", key: "palette:a" }).tabs,
  ).toEqual(opened.tabs);
});

it("keeps a New Tab with typed input, or one still on screen", () => {
  const ws: Workspace = {
    ...initial(),
    tabs: [
      { kind: "palette", name: "a", typed: true },
      { kind: "palette", name: "b" },
    ],
    activeTabKey: "palette:a",
  };
  const away = transitionWorkspace(ws, { type: "select", key: "chat:c" });
  expect(away.tabs.map((tab) => tab.name)).toEqual(["a", "b"]);
  // Beside the chat in a split, the New Tab is still shown when the chat
  // takes focus; it stays.
  const split = transitionWorkspace(
    { ...ws, tabs: [{ kind: "palette", name: "b" }], activeTabKey: "chat:c" },
    { type: "side", key: "palette:b" },
  );
  expect(paneKeys(workspaceLayout(split).split)).toEqual([
    "chat:c",
    "palette:b",
  ]);
  const focused = transitionWorkspace(split, { type: "select", key: "chat:c" });
  expect(workspaceLayout(focused).viewSlots["palette:b"]).toBeTruthy();
  expect(focused.tabs.map((tab) => tab.name)).toEqual(["b"]);
  // A New Tab's input is not restored, so neither is its typed mark.
  expect(serializeWorkspace(ws).tabs[0]).toEqual({
    kind: "palette",
    name: "a",
    label: undefined,
  });
});

it("opens New Tabs at the end and reuses only an empty palette", () => {
  const ws: Workspace = {
    ...initial(),
    tabs: [
      { kind: "palette", name: "draft", typed: true },
      { kind: "history", name: "history" },
    ],
    tabOrder: ["chat:c", "history:history", "palette:draft"],
    activeTabKey: "history:history",
  };
  const opened = transitionWorkspace(ws, { type: "new-palette", name: "new" });
  expect(orderedTabKeys(opened)).toEqual([
    "chat:c",
    "history:history",
    "palette:draft",
    "palette:new",
  ]);
  expect(opened.tabs).toContainEqual({
    kind: "palette",
    name: "draft",
    typed: true,
  });
  const reused = transitionWorkspace(opened, {
    type: "new-palette",
    name: "unused",
  });
  expect(reused.tabs).toEqual(opened.tabs);
  expect(reused.activeTabKey).toBe("palette:new");
  // An empty palette still visible beside another tab is reusable too.
  const split = transitionWorkspace(opened, { type: "side", key: "chat:c" });
  const fromSplit = transitionWorkspace(split, {
    type: "new-palette",
    name: "also-unused",
  });
  expect(fromSplit.tabs).toEqual(opened.tabs);
  expect(fromSplit.activeTabKey).toBe("palette:new");
  expect(fromSplit.split).toBe(null);
  expect(orderedTabKeys(fromSplit).at(-1)).toBe("palette:new");
  const attached: Workspace = {
    ...opened,
    tabs: opened.tabs.map((tab) =>
      tab.kind === "palette" && tab.name === "new"
        ? { ...tab, chatLocalId: "c" }
        : tab,
    ),
  };
  expect(orderedTabKeys(attached).indexOf("palette:new")).toBeLessThan(
    orderedTabKeys(attached).indexOf("history:history"),
  );
  const detached = transitionWorkspace(attached, {
    type: "new-palette",
    name: "unused",
  });
  expect(orderedTabKeys(detached).at(-1)).toBe("palette:new");
  expect(
    detached.tabs.find((tab) => tab.name === "new")?.chatLocalId,
  ).toBeUndefined();
});

it("opens a chat asked for from a New Tab in that tab's place", () => {
  const ws: Workspace = {
    ...initial(),
    tabs: [
      { kind: "history", name: "history" },
      { kind: "palette", name: "a", typed: true },
      { kind: "settings", name: "settings" },
    ],
    activeTabKey: "palette:a",
  };
  expect(newTabInFront(ws)?.name).toBe("a");
  const withChat = (from: Workspace): Workspace => ({
    ...from,
    chats: [...from.chats, { localId: "new", mode: "tab" }],
    activeChatId: "new",
    activeTabKey: "chat:new",
  });
  // The chat stands where the New Tab stood, and the New Tab is gone,
  // typed into or not: it was the way to the chat.
  const opened = reconcileWorkspace(
    ws,
    openChatInNewTab(ws, withChat(ws), "chat:new"),
  );
  expect(opened.tabs.map((tab) => tab.name)).toEqual(["history", "settings"]);
  expect(orderedTabKeys(opened)).toEqual([
    "history:history",
    "chat:new",
    "settings:settings",
    "chat:c",
  ]);
  expect(opened.activeTabKey).toBe("chat:new");
  // As one pane of a split, it takes that pane.
  const split: Workspace = {
    ...ws,
    split: {
      direction: "row",
      ratio: 0.4,
      first: { key: "history:history" },
      second: { key: "palette:a" },
    },
  };
  expect(openChatInNewTab(split, withChat(split), "chat:new").split).toEqual({
    direction: "row",
    ratio: 0.4,
    first: { key: "history:history" },
    second: { key: "chat:new" },
  });
  const left: Workspace = {
    ...ws,
    split: {
      direction: "row",
      ratio: 0.5,
      first: { key: "palette:a" },
      second: { key: "settings:settings" },
    },
  };
  expect(openChatInNewTab(left, withChat(left), "chat:new").split).toEqual({
    direction: "row",
    ratio: 0.5,
    first: { key: "chat:new" },
    second: { key: "settings:settings" },
  });
  // A surface floating over it is what the person looks at: it stays.
  expect(newTabInFront({ ...ws, floatingKey: "settings:settings" })).toBe(
    undefined,
  );
  // Anything else in front keeps its place; the chat goes where it would.
  const elsewhere = { ...ws, activeTabKey: "history:history" };
  expect(newTabInFront(elsewhere)).toBeUndefined();
  const next = withChat(elsewhere);
  expect(openChatInNewTab(elsewhere, next, "chat:new")).toBe(next);
});

it("opens an agent's surface in front only where the person is looking", () => {
  const front = (
    chat: "visible" | "hidden" | "absent" | "unnamed",
    more: { shown?: boolean; voice?: boolean; targetInFront?: boolean } = {},
  ) =>
    agentOpenInFront({
      shown: more.shown ?? true,
      voice: more.voice ?? false,
      targetInFront: more.targetInFront ?? false,
      chat,
    });
  expect(front("visible")).toBe(true);
  expect(front("hidden")).toBe(false);
  // A subsession, an automation's chat or a closed chat takes no view.
  expect(front("absent")).toBe(false);
  // The terminal `open` hook names no session: the person's own command.
  expect(front("unnamed")).toBe(true);
  // Talking by voice is watching, even with the chat out of sight.
  expect(front("hidden", { voice: true })).toBe(true);
  expect(front("absent", { voice: true })).toBe(true);
  expect(front("hidden", { targetInFront: true })).toBe(true);
  // A project or window Work isn't showing never opens in front.
  expect(front("visible", { shown: false })).toBe(false);
  expect(front("visible", { shown: false, voice: true })).toBe(false);
});

it("brings a tab in from its side of the strip", () => {
  const strip = ["app:a", "browser:b", "browser:c", "chat:d"];
  expect(stripTravel(strip, strip, "browser:c", "browser:b")).toBe("left");
  expect(stripTravel(strip, strip, "browser:b", "chat:d")).toBe("right");
  // A new app lands among the apps, left of the page in front.
  expect(
    stripTravel(
      strip,
      ["app:a", "app:new", ...strip.slice(1)],
      "browser:b",
      "app:new",
    ),
  ).toBe("left");
  // A new page lands after the pages; the chat that stepped aside left
  // the strip, so the new page stands in its place.
  expect(
    stripTravel(
      strip,
      ["app:a", "browser:b", "browser:c", "browser:new"],
      "chat:d",
      "browser:new",
    ),
  ).toBe("right");
  expect(
    stripTravel(
      strip,
      ["app:a", "browser:b", "browser:c"],
      "chat:d",
      "browser:b",
    ),
  ).toBe("left");
  // A close brings in its neighbour from that neighbour's side.
  const closed = ["app:a", "browser:c", "chat:d"];
  expect(stripTravel(strip, closed, "browser:b", "app:a")).toBe("left");
  expect(stripTravel(strip, closed, "browser:b", "browser:c")).toBe("right");
  expect(stripTravel(strip, closed, "browser:b", "browser:gone")).toBe(
    undefined,
  );
});

it("an agent terminal lives as long as its command: its chip leaves, its tab stays until closed (ADR 0223)", () => {
  const agentTerminal = (localId: string, sessionId: string) => ({
    localId,
    title: localId,
    chatLocalId: "c",
    attachSessionId: sessionId,
    agentControlled: true,
    running: true,
    busy: true,
  });
  let ws: Workspace = {
    ...initial(),
    terminals: [
      { ...agentTerminal("chip", "s1"), background: true },
      agentTerminal("tab", "s2"),
      agentTerminal("live", "s3"),
    ],
    activeTabKey: "terminal:tab",
  };
  // News for a terminal this workspace does not hold, or no news, changes
  // nothing.
  expect(
    transitionWorkspace(ws, { type: "terminal-ended", sessionId: "other" }),
  ).toBe(ws);
  expect(
    transitionWorkspace(ws, {
      type: "terminal-busy",
      sessionId: "s1",
      busy: true,
    }),
  ).toBe(ws);

  ws = transitionWorkspace(ws, { type: "terminal-ended", sessionId: "s1" });
  ws = transitionWorkspace(ws, { type: "terminal-ended", sessionId: "s2" });
  expect(ws.terminals.map(({ localId }) => localId)).toEqual(["tab", "live"]);
  expect(ws.terminals[0]).toMatchObject({
    running: false,
    busy: false,
    agentControlled: false,
  });
  // A view that attaches after the end says so again: nothing changes.
  expect(
    transitionWorkspace(ws, { type: "terminal-ended", sessionId: "s2" }),
  ).toBe(ws);

  // A tab whose command still runs closes back to its chip.
  ws = transitionWorkspace(ws, { type: "close", key: "terminal:live" });
  expect(ws.terminals.find(({ localId }) => localId === "live")).toMatchObject({
    background: true,
    running: true,
  });
  // One whose command ended closes for good, and nothing reopens it.
  ws = transitionWorkspace(ws, { type: "close", key: "terminal:tab" });
  expect(ws.terminals.map(({ localId }) => localId)).toEqual(["live"]);
  ws = transitionWorkspace(ws, {
    type: "close",
    key: "terminal:live",
    force: true,
  });
  expect(ws.terminals).toEqual([]);
  expect(ws.closedTabs).toEqual([]);
});

function terminalControlWorkspace(
  overrides: Partial<TerminalEntry> = {},
): Workspace {
  return {
    ...emptyUtilityWorkspace(),
    chats: [{ localId: "owner", mode: "tab", sessionId: "owner-session" }],
    terminals: [
      {
        localId: "held",
        title: "Interactive check",
        chatLocalId: "owner",
        chat: { sessionId: "owner-session", remote: false },
        attachSessionId: "agent-pty",
        ptySessionId: "agent-pty",
        agentControlled: true,
        busy: true,
        running: true,
        ...overrides,
      },
    ],
    activeTabKey: "terminal:held",
    split: {
      direction: "row",
      ratio: 0.6,
      first: { key: "chat:owner" },
      second: { key: "terminal:held" },
    },
  };
}

it("taking a live terminal's keys keeps its PTY, layout and chat context", () => {
  const ws = terminalControlWorkspace();
  const taken = transitionWorkspace(ws, {
    type: "terminal-take-control",
    localId: "held",
    sessionId: "agent-pty",
    running: true,
  });
  expect(taken.terminals).toEqual([
    { ...ws.terminals[0], agentControlled: false },
  ]);
  expect(taken.split).toEqual(ws.split);
  expect(taken.activeTabKey).toBe(ws.activeTabKey);
  expect(
    transitionWorkspace(taken, {
      type: "terminal-take-control",
      localId: "held",
      sessionId: "agent-pty",
      running: true,
    }),
  ).toBe(taken);
});

it("opening a shell after a command ended restores history without replaying the command", () => {
  const ws = terminalControlWorkspace({
    running: false,
    busy: false,
    adoptSessionId: "old-handoff",
    initialCommand: "never replay this command",
  });
  const opened = transitionWorkspace(ws, {
    type: "terminal-take-control",
    localId: "held",
    sessionId: "agent-pty",
    running: false,
  });
  expect(opened.terminals).toEqual([
    {
      localId: "held",
      title: "Interactive check",
      chatLocalId: "owner",
      chat: { sessionId: "owner-session", remote: false },
      restoreSessionId: "agent-pty",
      agentControlled: false,
      busy: false,
      running: true,
    },
  ]);
  expect(opened.split).toEqual(ws.split);
  expect(opened.activeTabKey).toBe(ws.activeTabKey);
  expect(
    transitionWorkspace(opened, {
      type: "terminal-ended",
      sessionId: "agent-pty",
    }),
  ).toBe(opened);
  expect(
    transitionWorkspace(opened, {
      type: "terminal-take-control",
      localId: "held",
      sessionId: "agent-pty",
      running: false,
    }),
  ).toBe(opened);
});

it("uses the PTY's actual end when the renderer's running flag is stale", () => {
  const ws = terminalControlWorkspace();
  const opened = transitionWorkspace(ws, {
    type: "terminal-take-control",
    localId: "held",
    sessionId: "agent-pty",
    running: false,
  });
  expect(opened.terminals[0]).toMatchObject({
    restoreSessionId: "agent-pty",
    agentControlled: false,
  });
  expect(opened.terminals[0]?.attachSessionId).toBeUndefined();
});

it("does not undo an exit that arrived after the control lookup began", () => {
  const ws = terminalControlWorkspace({ running: false, busy: false });
  const opened = transitionWorkspace(ws, {
    type: "terminal-take-control",
    localId: "held",
    sessionId: "agent-pty",
    running: true,
  });
  expect(opened.terminals[0]?.restoreSessionId).toBe("agent-pty");
  expect(opened.terminals[0]?.attachSessionId).toBeUndefined();
});

it("ignores a control lookup for a closed or replaced terminal attachment", () => {
  const ws = terminalControlWorkspace({ attachSessionId: "replacement-pty" });
  expect(
    transitionWorkspace(ws, {
      type: "terminal-take-control",
      localId: "held",
      sessionId: "agent-pty",
      running: false,
    }),
  ).toBe(ws);
  expect(
    transitionWorkspace(ws, {
      type: "terminal-take-control",
      localId: "closed",
      sessionId: "replacement-pty",
      running: false,
    }),
  ).toBe(ws);
});

it("keeps shells and unsent chats only for a move to another window", () => {
  const ws: Workspace = {
    ...emptyUtilityWorkspace(),
    chats: [
      { localId: "sent", mode: "min", sessionId: "session" },
      { localId: "draft", mode: "partial" },
    ],
    terminals: [
      { localId: "shell", title: "zsh", ptySessionId: "pty-1", busy: true },
      { localId: "agent", title: "build", attachSessionId: "pty-2" },
      {
        localId: "remote",
        title: "server",
        chat: { sessionId: "chat-9", remote: true },
        ptySessionId: "pty-3",
      },
      {
        localId: "chat-shell",
        title: "local checkout",
        chat: { sessionId: "chat-local", remote: false },
        ptySessionId: "pty-4",
      },
      { localId: "starting", title: "" },
    ],
    activeTabKey: "terminal:shell",
  };
  // A restart keeps neither: the shells end with the app.
  const restart = serializeWorkspace(ws);
  expect(restart.terminals).toEqual([]);
  expect(restart.chats.map((chat) => chat.localId)).toEqual(["sent"]);
  expect(restart.activeTabKey).toBeUndefined();
  // A move takes a shell here over, keeps an agent's terminal and opens a
  // remote chat's shell again; the chat not sent yet goes too.
  const moving = serializeWorkspace(ws, { moving: true });
  expect(moving.terminals).toEqual([
    {
      localId: "shell",
      title: "zsh",
      adoptSessionId: "pty-1",
      ptySessionId: "pty-1",
    },
    { localId: "agent", title: "build", attachSessionId: "pty-2" },
    {
      localId: "remote",
      title: "server",
      chat: { sessionId: "chat-9", remote: true },
      restoreSessionId: "pty-3",
    },
    {
      localId: "chat-shell",
      title: "local checkout",
      chat: { sessionId: "chat-local", remote: false },
      adoptSessionId: "pty-4",
      ptySessionId: "pty-4",
    },
  ]);
  expect(moving.chats.map((chat) => chat.localId)).toEqual(["sent", "draft"]);
  expect(moving.activeTabKey).toBe("terminal:shell");
  const opened = hydrateWorkspace(JSON.parse(JSON.stringify(moving)), {
    moved: true,
  });
  expect(opened?.terminals).toEqual(moving.terminals);
  expect(opened?.activeTabKey).toBe("terminal:shell");
  // Only a hand-off brings shells: a saved workspace never does, even one
  // that holds them.
  expect(
    hydrateWorkspace(JSON.parse(JSON.stringify(moving)))?.terminals,
  ).toEqual([]);
});

it("nests a dragged tab under a chat, opens a folded group for it, and takes it out again", () => {
  const page = (localId: string, agentControlled = false) => ({
    localId,
    profileId: "p",
    initialUrl: `https://example.com/${localId}`,
    url: `https://example.com/${localId}`,
    title: localId,
    faviconUrl: null,
    ...(agentControlled ? { agentControlled } : {}),
  });
  const ws: Workspace = {
    ...initial(),
    chats: [
      {
        localId: "c",
        mode: "tab",
        sessionId: "session",
        surfacesCollapsed: true,
      },
      { localId: "d", mode: "tab", sessionId: "other" },
    ],
    browsers: [page("b"), page("held", true)],
    terminals: [
      {
        localId: "agent",
        title: "",
        chatLocalId: "c",
        attachSessionId: "pty",
        background: true,
      },
    ],
  };
  const nested = transitionWorkspace(ws, {
    type: "attach",
    key: "browser:b",
    chatLocalId: "c",
    beforeKey: null,
  });
  expect(nested.browsers[0]?.chatLocalId).toBe("c");
  expect(nested.chats[0]?.surfacesCollapsed).toBe(false);
  expect(orderedTabKeys(nested)).toEqual([
    "palette:a",
    "palette:b",
    "browser:held",
    "chat:c",
    "browser:b",
    "chat:d",
  ]);
  // A New Tab goes with a chat too, and leaves it before another tab.
  const left = transitionWorkspace(
    transitionWorkspace(nested, {
      type: "attach",
      key: "palette:a",
      chatLocalId: "d",
      beforeKey: null,
    }),
    {
      type: "attach",
      key: "browser:b",
      chatLocalId: null,
      beforeKey: "palette:b",
    },
  );
  expect(left.browsers[0]?.chatLocalId).toBeUndefined();
  expect(left.tabs[0]?.chatLocalId).toBe("d");
  expect(orderedTabKeys(left)).toEqual([
    "browser:b",
    "palette:b",
    "browser:held",
    "chat:c",
    "chat:d",
    "palette:a",
  ]);
  // What an agent uses stays with its chat; a chat never nests.
  expect(attachBlocker(ws, "browser:held", "c")).toMatch(/agent is using/);
  expect(attachBlocker(ws, "terminal:agent", null)).toMatch(/belongs to/);
  expect(attachBlocker(ws, "chat:d", "c")).toMatch(/another chat/);
  expect(attachBlocker(ws, "browser:gone", "c")).toMatch(/closed/);
  expect(
    transitionWorkspace(ws, {
      type: "attach",
      key: "browser:held",
      chatLocalId: "c",
      beforeKey: null,
    }),
  ).toBe(ws);
});

it("keeps a browser tab name through snapshots, close/reopen and later page metadata", () => {
  const ws: Workspace = {
    ...emptyUtilityWorkspace(),
    browsers: [
      {
        localId: "named",
        profileId: "profile",
        initialUrl: "https://example.test/",
        url: "https://example.test/",
        title: "Website title",
        label: "Team chat",
        faviconUrl: "https://example.test/old.ico",
      },
    ],
    activeTabKey: "browser:named",
  };
  const restored = hydrateWorkspace(serializeWorkspace(ws));
  expect(restored?.browsers[0]?.label).toBe("Team chat");
  const closed = transitionWorkspace(ws, {
    type: "close",
    key: "browser:named",
  });
  const reopened = transitionWorkspace(closed, {
    type: "reopen",
    localId: "again",
  });
  const browser = reopened.browsers[0];
  const updated = {
    ...browser,
    title: "Another website",
    url: "https://other.test/",
    faviconUrl: "https://other.test/new.ico",
  };
  expect(updated.label).toBe("Team chat");
  expect(updated.faviconUrl).toBe("https://other.test/new.ico");
});

describe("pinned tabs", () => {
  const strip = (): Workspace => ({
    ...emptyUtilityWorkspace(),
    tabs: [
      { kind: "settings", name: "settings" },
      { kind: "palette", name: "a" },
      { kind: "app", name: "attached", chatLocalId: "c" },
    ],
    chats: [{ localId: "c", mode: "tab", sessionId: "session" }],
    terminals: [{ localId: "t", title: "zsh", ptySessionId: "pty" }],
    activeTabKey: "palette:a",
  });
  const pin = (ws: Workspace, key: string, pinned = true) =>
    transitionWorkspace(ws, { type: "pin", key, pinned });

  it("lead the strip in the order they were pinned", () => {
    const ws = pin(pin(strip(), "terminal:t"), "settings:settings");
    expect(ws.pinnedTabKeys).toEqual(["terminal:t", "settings:settings"]);
    expect(orderedTabKeys(ws)).toEqual([
      "terminal:t",
      "settings:settings",
      "palette:a",
      "chat:c",
      "app:attached",
    ]);
  });

  it("stay ahead when an unpinned tab is dragged before them", () => {
    const ws = transitionWorkspace(pin(strip(), "terminal:t"), {
      type: "reorder",
      key: "palette:a",
      beforeKey: "terminal:t",
    });
    expect(orderedTabKeys(ws)[0]).toBe("terminal:t");
  });

  it("go back to the start of the unpinned tabs when unpinned", () => {
    const pinned = pin(pin(strip(), "terminal:t"), "settings:settings");
    const ws = pin(pinned, "terminal:t", false);
    expect(ws.pinnedTabKeys).toEqual(["settings:settings"]);
    expect(orderedTabKeys(ws).slice(0, 2)).toEqual([
      "settings:settings",
      "terminal:t",
    ]);
  });

  it("take a pinned chat's group along, and leave a chat to be pinned", () => {
    const chat = pin(strip(), "chat:c");
    expect(orderedTabKeys(chat).slice(0, 2)).toEqual([
      "chat:c",
      "app:attached",
    ]);
    const page = pin(strip(), "app:attached");
    expect(
      page.tabs.find((tab) => tab.name === "attached")?.chatLocalId,
    ).toBeUndefined();
    expect(orderedTabKeys(page)[0]).toBe("app:attached");
  });

  it("never include a New Tab, which closes once left", () => {
    expect(pin(strip(), "palette:a").pinnedTabKeys).toEqual([]);
  });

  it("cannot take a page an agent holds out of its chat", () => {
    const ws: Workspace = {
      ...strip(),
      browsers: [
        {
          localId: "agent",
          profileId: "p",
          initialUrl: "https://example.com",
          url: "https://example.com",
          title: "Example",
          faviconUrl: null,
          chatLocalId: "c",
          agentControlled: true,
        },
      ],
    };
    expect(pin(ws, "browser:agent").pinnedTabKeys).toEqual([]);
  });

  it("are left when everything else closes", () => {
    const ws = pin(strip(), "settings:settings");
    expect(closingTabKeys(ws, "palette:a", "all")).not.toContain(
      "settings:settings",
    );
    const closed = transitionWorkspace(ws, {
      type: "close",
      key: "palette:a",
      scope: "all",
    });
    expect(orderedTabKeys(closed)).toEqual(["settings:settings"]);
  });

  it("lose their pin when closed, so the same tab opens unpinned", () => {
    const ws = transitionWorkspace(pin(strip(), "settings:settings"), {
      type: "close",
      key: "settings:settings",
    });
    expect(ws.pinnedTabKeys).toEqual([]);
  });

  it("keep a chat's pin while it floats", () => {
    const ws = transitionWorkspace(pin(strip(), "chat:c"), {
      type: "toggle-chat",
      localId: "c",
    });
    expect(ws.pinnedTabKeys).toEqual(["chat:c"]);
  });

  it("come back after a restart, a pinned shell as a fresh one", () => {
    const ws = pin(pin(strip(), "terminal:t"), "settings:settings");
    const restored = hydrateWorkspace(serializeWorkspace(ws));
    expect(restored?.pinnedTabKeys).toEqual([
      "terminal:t",
      "settings:settings",
    ]);
    expect(restored?.terminals).toEqual([{ localId: "t", title: "zsh" }]);
    expect(orderedTabKeys(restored ?? strip()).slice(0, 2)).toEqual([
      "terminal:t",
      "settings:settings",
    ]);
    // An unpinned shell still ends with the app.
    expect(hydrateWorkspace(serializeWorkspace(strip()))?.terminals).toEqual(
      [],
    );
  });
});

it("splits the focused pane again, right or down, and zooms a pane", () => {
  let ws = initial();
  ws = transitionWorkspace(ws, {
    type: "new-palette",
    name: "r",
    side: "right",
  });
  ws = transitionWorkspace(ws, {
    type: "new-palette",
    name: "d",
    side: "down",
  });
  expect(paneKeys(workspaceLayout(ws).split)).toEqual([
    "chat:c",
    "palette:r",
    "palette:d",
  ]);
  expect(ws.activeTabKey).toBe("palette:d");
  // Zoomed, the New Tabs set aside stay open; the next zoom brings them back.
  const zoomed = transitionWorkspace(ws, { type: "zoom-pane" });
  expect(workspaceLayout(zoomed).viewSlots).toEqual({ "palette:d": "full" });
  const back = transitionWorkspace(zoomed, { type: "zoom-pane" });
  expect(paneKeys(workspaceLayout(back).split)).toEqual([
    "chat:c",
    "palette:r",
    "palette:d",
  ]);
  // Closing a pane collapses its branch; focus lands beside it.
  const closed = transitionWorkspace(back, { type: "close", key: "palette:d" });
  expect(paneKeys(workspaceLayout(closed).split)).toEqual([
    "chat:c",
    "palette:r",
  ]);
  expect(closed.activeTabKey).toBe("palette:r");
});

it("opens what a split New Tab chose in its pane, not alone", () => {
  // Split right from the chat: a fresh New Tab beside it, focused.
  const split = transitionWorkspace(
    { ...initial(), tabs: [] },
    { type: "new-palette", name: "n", side: "right" },
  );
  expect(paneKeys(split.split)).toEqual(["chat:c", "palette:n"]);
  // The New Tab opens a page the way every opener does: shown alone.
  const page = {
    localId: "p",
    profileId: "profile",
    initialUrl: "https://example.com/",
    url: "https://example.com/",
    title: "Example",
    faviconUrl: null,
  };
  const opened = reconcileWorkspace(split, {
    ...split,
    browsers: [...split.browsers, page],
    activeTabKey: "browser:p",
    split: null,
  });
  expect(paneKeys(workspaceLayout(opened).split)).toEqual([
    "chat:c",
    "browser:p",
  ]);
  expect(opened.activeTabKey).toBe("browser:p");
  // The New Tab it took the place of is gone.
  expect(opened.tabs.some((tab) => tab.kind === "palette")).toBe(false);
  // Opening from a page pane keeps opening it alone.
  const fromPage = reconcileWorkspace(opened, {
    ...opened,
    tabs: [...opened.tabs, { kind: "history", name: "history" }],
    activeTabKey: "history:history",
    split: null,
  });
  expect(fromPage.split).toBeNull();
});
