import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { nativeGit } from "@catamorphic/git";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AppHandle,
  focusWindow,
  launchApp,
  pointerOnPage,
  removeE2eDirectory,
} from "./harness.js";

/**
 * A project's hover card in the project switcher: where the project lives
 * (folder, Git remote, Work server) at a size that holds while its reads
 * arrive, a remote that copies, and actions in the app's own menu, which
 * closes on any press elsewhere (ADR 0221). The switcher's list closes on
 * a press inside a web page, which the window never sees itself.
 */
let app: AppHandle;
let origin: string;
let temp: string;
let fixtureId: string;
const REMOTE = "https://github.com/example/popup-fixture.git";
const LONG_NAME = "A project whose name runs well past the sidebar's edge";
const server = http.createServer((_request, response) => {
  response.setHeader("Content-Type", "text/html");
  response.end(`<title>Popup lab</title>
<body style="font:16px sans-serif;margin:0;padding:24px;height:1400px">
  <p><input id="field" value="" style="width:420px"></p>
  <p id="blank" style="height:240px"></p>
  <script>
    window.__presses = 0;
    addEventListener('pointerdown', () => { window.__presses += 1; }, true);
  </script>
</body>`);
});

const view = `[...document.querySelectorAll('webview')].find(w => w.checkVisibility({ visibilityProperty: true, opacityProperty: true }))`;
const inPage = <T>(code: string) =>
  app.eval<T>(`${view}.executeJavaScript(${JSON.stringify(code)}, true)`);
const trigger = `[...document.querySelectorAll('[aria-label="Switch project"]')].find(b => !b.closest('[inert]') && b.checkVisibility())`;
/** The visible workspace's sidebar handle: hidden workspaces keep theirs. */
const resizer = `[...document.querySelectorAll('[role="separator"][aria-label="Resize left sidebar"]')].find(s => !s.closest('[inert]') && s.checkVisibility())`;
const listbox = `${trigger}?.parentElement.querySelector(':scope > [role="listbox"]')`;
const row = (name: string) =>
  `[...(${listbox}?.querySelectorAll('[role="option"]') ?? [])].find(o => o.textContent.trim() === ${JSON.stringify(name)})`;
const card = `[...document.querySelectorAll('[data-resource-inspector][data-open="true"] [data-testid="project-inspector"]')].find(c => c.querySelector('h2')?.textContent === 'Popup fixture')`;
const panel = `${card}?.closest('[data-resource-inspector]')`;
const menu = `document.querySelector('[data-sidebar-menu][aria-label="Actions for Popup fixture"]')`;
const copyButton = (label: string) =>
  `${card}?.querySelector('[aria-label="${label}"]')`;
/**
 * What a wait that timed out says about the window: what holds the keys,
 * what is open, what is under the pointer, and what moved focus or pressed
 * since the last step that started a record (`recordInput`).
 */
const windowState = `(() => {
  const name = (el) => !el ? null : el.tagName.toLowerCase() + (el.getAttribute('aria-label') ? '[' + el.getAttribute('aria-label') + ']' : '');
  const at = window.__popupPointer;
  const copy = ${card}?.querySelector('[aria-label="Copy Git remote"]');
  return {
    active: name(document.activeElement),
    windowHasFocus: document.hasFocus(),
    list: ${listbox}?.getAttribute('aria-hidden') === 'false' ? 'open' : 'closed',
    card: !!${card},
    menu: !!${menu},
    pointer: at ?? null,
    underPointer: at ? name(document.elementFromPoint(at.x, at.y)) : null,
    copy: copy ? { copied: copy.dataset.copied ?? null, failed: copy.dataset.copyFailed ?? null, opacity: getComputedStyle(copy).opacity, hovered: copy.matches(':hover') } : null,
    seen: (window.__popupEvents ?? []).slice(-16),
  };
})()`;
/**
 * Starts a record of what can close the list or a card, or keep a press
 * from landing: the window's blur and focus, focus moving, and presses.
 */
const recordInput = () =>
  app.eval(`(() => {
    window.__popupEvents = [];
    window.__popupSince = performance.now();
    if (window.__popupWatched) return true;
    window.__popupWatched = true;
    const name = (target) => target === window ? 'window' : !(target instanceof Element) ? String(target) : target.tagName.toLowerCase() + (target.getAttribute('aria-label') ? '[' + target.getAttribute('aria-label') + ']' : '');
    const note = (what) => window.__popupEvents.push(Math.round(performance.now() - window.__popupSince) + 'ms ' + what);
    for (const type of ['blur', 'focus'])
      addEventListener(type, (event) => { if (event.target === window) note(type + ' window'); }, true);
    for (const type of ['focusin', 'pointerdown', 'click'])
      addEventListener(type, (event) => note(type + ' ' + name(event.target)), true);
    addEventListener('pointermove', (event) => { window.__popupPointer = { x: event.clientX, y: event.clientY }; }, true);
    return true;
  })()`);
/**
 * The page holds the keys. A page opened from script takes focus once it
 * is ready, and that focus finishes later, in the page's own process: the
 * window blurs then, and its blur closes the project list (a popover
 * closes when a frame takes focus). A list opened between the two closed
 * again at once.
 */
const pageHoldsKeys = () =>
  app.waitFor(
    "document.activeElement?.tagName === 'WEBVIEW' && !document.hasFocus()",
    { label: "the page holds the keys", explain: windowState },
  );
/** Settled at full or no opacity: shown or hidden, not mid-fade. */
const shown = (label: string) =>
  `getComputedStyle(${copyButton(label)}).opacity === '1'`;
const hidden = (label: string) =>
  `getComputedStyle(${copyButton(label)}).opacity === '0'`;

/** The middle of what `expression` finds, once it can take the pointer. */
const centerOf = (expression: string, label: string) =>
  app.waitFor<{ x: number; y: number }>(
    `(() => { const el = ${expression}; if (!el) return false; const r = el.getBoundingClientRect(); const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2); return r.width > 0 && el.getAnimations({ subtree: true }).every(a => a.playState !== 'running') && el.contains(document.elementFromPoint(x, y)) && { x, y }; })()`,
    { label, explain: windowState },
  );
const move = (point: { x: number; y: number }) => app.movePointer(point);
const press = (point: { x: number; y: number }) => app.clickPointer(point);
/** Where an element of the page is, in window coordinates. */
const pagePoint = async (selector: string) => {
  const box = await inPage<{ x: number; y: number }>(`(() => {
    const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  const page = await app.eval<{ x: number; y: number; zoom: number }>(
    `(() => { const page = ${view}; const box = page.getBoundingClientRect(); return { x: box.left, y: box.top, zoom: page.getZoomFactor() }; })()`,
  );
  return {
    x: Math.round(page.x + box.x * page.zoom),
    y: Math.round(page.y + box.y * page.zoom),
  };
};
/** Settled: no motion moves what the pointer is about to press. */
const still = (expression: string) =>
  `${expression}.getAnimations().every(a => a.playState !== 'running')`;
const listOpen = () =>
  app.waitFor(
    `${listbox}?.getAttribute('aria-hidden') === 'false' && ${still(listbox)}`,
    { label: "project list open", explain: windowState },
  );
const listClosed = () =>
  app.waitFor(`${listbox}?.getAttribute('aria-hidden') === 'true'`, {
    label: "project list closed",
    explain: windowState,
  });
const cardOpen = () =>
  app.waitFor(`!!${card} && ${still(panel)}`, {
    label: "Popup fixture's card open",
    explain: windowState,
  });
const cardClosed = () =>
  app.waitFor(`!${card}`, {
    label: "Popup fixture's card closed",
    explain: windowState,
  });
const menuOpen = () =>
  app.waitFor(
    `!!${menu} && !!document.querySelector('[data-menu-shield]') && ${menu}.getAnimations({ subtree: true }).every(a => a.playState !== 'running')`,
    { label: "actions menu open", explain: windowState },
  );
const menuClosed = () =>
  app.waitFor(`!${menu} && !document.querySelector('[data-menu-shield]')`, {
    label: "actions menu closed",
    explain: windowState,
  });
/** Open the project list and rest the pointer on the fixture's row. */
const hoverFixture = async () => {
  if (
    !(await app.eval<boolean>(
      `${listbox}?.getAttribute('aria-hidden') === 'false'`,
    ))
  )
    await press(await centerOf(trigger, "switcher"));
  await listOpen();
  await move(await centerOf(row("Popup fixture"), "fixture row"));
  await cardOpen();
};
/**
 * Rest the pointer off the switcher, on a list row with no card: left on
 * the switcher, its own card opens over the page and takes the next Escape.
 */
const offTrigger = async () => {
  await move(
    await centerOf(
      `[...${listbox}.querySelectorAll('button')].find(b => b.textContent.trim() === 'New project')`,
      "New project",
    ),
  );
  await app.waitFor(
    "!document.querySelector('[data-resource-inspector][data-open]')",
    { label: "no card open" },
  );
};
const openActions = async () => {
  await press(
    await centerOf(
      `${card}?.querySelector('[aria-label="Actions for Popup fixture"]')`,
      "actions button",
    ),
  );
  await menuOpen();
};

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing server address");
  origin = `http://127.0.0.1:${address.port}`;
  temp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "project-popup-e2e-")),
  );
  const fixture = path.join(temp, "Popup fixture");
  fs.mkdirSync(fixture);
  await nativeGit(fixture, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(fixture, "README.md"), "Popup fixture\n");
  await nativeGit(fixture, ["add", "."]);
  await nativeGit(fixture, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "Initial",
  ]);
  await nativeGit(fixture, ["remote", "add", "origin", REMOTE]);
  app = await launchApp();
  const home = await app.eval<{ id: string }>(
    `window.catamorphicDesktop.createProject(${JSON.stringify({
      name: "Popup home",
      rootPath: path.join(app.userDataDir, "popup-home"),
    })})`,
  );
  fixtureId = (
    await app.eval<{ id: string }>(
      `window.catamorphicDesktop.createProject(${JSON.stringify({
        name: "Popup fixture",
        rootPath: fixture,
        importExisting: true,
      })})`,
    )
  ).id;
  await app.eval(
    `window.catamorphicDesktop.createProject(${JSON.stringify({
      name: LONG_NAME,
      rootPath: path.join(app.userDataDir, "popup-long"),
    })})`,
  );
  // The project list loads both on the next load.
  await app.reload();
  // A navigation sent as the page loads, before the workspace listens and
  // is restored, is lost (macOS CI: the lab never opened).
  await app.waitFor("!!document.querySelector('[data-workspace-ready]')", {
    label: "workspace restored",
  });
  await app.eval(
    `window.catamorphicDesktop.workspaceNavigate(${JSON.stringify({
      projectId: home.id,
      surface: {
        url: `${origin}/lab`,
        title: "Popup lab",
        mode: "tab",
        nonce: "popup-lab",
        open: "browser",
      },
    })})`,
  );
  await app.waitFor(
    `(() => { const page = ${view}; try { return page.getTitle() === 'Popup lab' && !page.isLoading(); } catch { return false; } })()`,
    { label: "Popup lab loaded", timeoutMs: 30_000 },
  );
  await app.waitFor(`${trigger}?.textContent.includes('Popup home')`, {
    label: "home project in front",
  });
  await pageHoldsKeys();
  await recordInput();
});
afterAll(async () => {
  await app?.stop();
  server.close();
  if (temp) await removeE2eDirectory(temp);
});

describe("a project's card", () => {
  it("opens at its size and keeps it while its reads arrive", async () => {
    // Every frame from the card's first, until its reads have long landed.
    await app.eval(`(() => {
      window.__cardHeights = null;
      const heights = [];
      const watch = () => {
        const element = ${panel};
        if (!element) return requestAnimationFrame(watch);
        const start = performance.now();
        const sample = () => {
          heights.push(element.offsetHeight);
          if (performance.now() - start < 1500) requestAnimationFrame(sample);
          else window.__cardHeights = heights;
        };
        sample();
      };
      requestAnimationFrame(watch);
      return true;
    })()`);
    await hoverFixture();
    const heights = await app.waitFor<number[]>("window.__cardHeights", {
      label: "card heights sampled",
    });
    expect(heights.length).toBeGreaterThan(10);
    expect(new Set(heights).size).toBe(1);
    expect(
      await app.eval<string[]>(
        `[...${card}.querySelectorAll('dt')].map(term => term.textContent)`,
      ),
    ).toEqual(["Folder", "Git remote", "Work server"]);
    const text = await app.eval<string>(`${card}.textContent`);
    expect(text).toContain(REMOTE);
    expect(text).toContain("Latest chats");
    expect(text).toContain("No chats yet");
    // Opening it in a window of its own is the card's last line.
    expect(
      await app.eval<string | undefined>(
        `${card}.lastElementChild?.querySelector('button')?.textContent`,
      ),
    ).toContain("Open in new window");
    for (const gone of ["Worktrees", "pull request", "could not load"])
      expect(text).not.toContain(gone);
    expect(await app.eval<boolean>(`!!${card}.querySelector('[title]')`)).toBe(
      false,
    );
  });

  it("shows a copy button only on the row the pointer or the keyboard is on", async () => {
    // The pointer still rests on the project's row in the list: the card
    // reads as values, with no copy buttons.
    await app.waitFor(
      `${hidden("Copy folder path")} && ${hidden("Copy Git remote")}`,
      { label: "copy buttons hidden at rest" },
    );
    // Hidden, each keeps its place: the value beside it does not move.
    const valueRight = `${copyButton("Copy Git remote")}.closest('dd').querySelector('bdi').parentElement.getBoundingClientRect().right`;
    const restingRight = await app.eval<number>(valueRight);
    // The pointer on the remote's label shows that row's button alone.
    await move(
      await centerOf(
        `${copyButton("Copy Git remote")}?.closest('[data-copyable]')?.querySelector('dt')`,
        "Git remote label",
      ),
    );
    await app.waitFor(
      `${shown("Copy Git remote")} && ${hidden("Copy folder path")}`,
      { label: "the remote's copy button on hover" },
    );
    expect(await app.eval<number>(valueRight)).toBe(restingRight);
    // The pointer on the card's title: none again.
    await move(await centerOf(`${card}?.querySelector('h2')`, "card title"));
    await app.waitFor(
      `${hidden("Copy folder path")} && ${hidden("Copy Git remote")}`,
      { label: "copy buttons hidden off their rows" },
    );
    // The keyboard reaches each button, which shows while it has focus.
    await app.eval(
      `${card}.querySelector('[aria-label="Actions for Popup fixture"]').focus(); true`,
    );
    await app.press("Tab");
    await app.waitFor(
      `${copyButton("Copy folder path")}.matches(':focus-visible') && ${shown("Copy folder path")} && ${hidden("Copy Git remote")}`,
      { label: "folder's copy button on focus" },
    );
    await app.press("Tab");
    await app.waitFor(
      `${copyButton("Copy Git remote")}.matches(':focus-visible') && ${shown("Copy Git remote")} && ${hidden("Copy folder path")}`,
      { label: "remote's copy button on focus" },
    );
    await app.eval(`document.activeElement.blur(); true`);
    await app.waitFor(`${hidden("Copy Git remote")}`, {
      label: "hidden again once focus leaves",
    });
    expect(await app.eval<boolean>(`!!${card}`)).toBe(true);
  });

  it("copies its Git remote", async () => {
    const title = await centerOf(`${card}?.querySelector('h2')`, "card title");
    // On macOS a press on a window that is not key only makes it key, and
    // the clipboard takes a copy only from a focused document.
    await focusWindow(app);
    await recordInput();
    // The confirmation lasts a moment: how the copy went is kept as it is
    // said, and each frame of it is looked at, so no poll has to land
    // inside that moment.
    await app.eval(`(() => {
      const button = ${copyButton("Copy Git remote")};
      const outcome = window.__copyOutcome = { copied: false, shown: false, failed: false };
      const read = () => {
        if (button.dataset.copyFailed === 'true') outcome.failed = true;
        if (button.dataset.copied !== 'true') return;
        outcome.copied = true;
        if (getComputedStyle(button).opacity === '1') outcome.shown = true;
      };
      const observer = new MutationObserver(read);
      observer.observe(button, { attributes: true, attributeFilter: ['data-copied', 'data-copy-failed'] });
      const sample = () => {
        read();
        if (outcome.shown || outcome.failed) observer.disconnect();
        else requestAnimationFrame(sample);
      };
      sample();
      return true;
    })()`);
    await press(
      await centerOf(
        `${card}?.querySelector('[aria-label="Copy Git remote"]')`,
        "copy button",
      ),
    );
    // The press came as the pointer arrived: the button fades in as it
    // confirms.
    const outcome = await app.waitFor<{
      copied: boolean;
      shown: boolean;
      failed: boolean;
    }>(
      "(window.__copyOutcome.shown || window.__copyOutcome.failed) && window.__copyOutcome",
      { label: "copied, shown", explain: windowState },
    );
    expect(outcome.failed, "the clipboard refused the copy").toBe(false);
    // Its confirmation stays in view when the pointer leaves the row, with
    // nothing fading it, then the button rests hidden again. Every frame
    // between the pointer leaving and the confirmation ending is sampled:
    // a slow runner may leave only a few of them.
    await app.eval(
      `(() => { const button = ${copyButton("Copy Git remote")}; const title = ${card}.querySelector('h2'); const frames = window.__copiedAway = []; const sample = () => { if (button.dataset.copied !== 'true') return; if (title.matches(':hover')) frames.push(getComputedStyle(button).opacity === '1' && !button.getAnimations().some((animation) => animation.transitionProperty === 'opacity')); requestAnimationFrame(sample); }; sample(); return true; })()`,
    );
    await move(title);
    await app.waitFor(
      `!${copyButton("Copy Git remote")}.dataset.copied && ${hidden("Copy Git remote")}`,
      { label: "hidden after the confirmation", explain: windowState },
    );
    const away = await app.eval<boolean[]>("window.__copiedAway");
    expect(away.length).toBeGreaterThan(0);
    expect(away.every(Boolean)).toBe(true);
    // What the clipboard holds, pasted into the page.
    await app.eval(`${view}.focus(); true`);
    await inPage(
      "(() => { const field = document.getElementById('field'); field.value = ''; field.focus(); return true; })()",
    );
    await app.eval(`${view}.paste(); true`);
    await app.waitFor(
      `${view}.executeJavaScript("document.getElementById('field').value", true).then(value => value === ${JSON.stringify(REMOTE)})`,
      { label: "remote pasted" },
    );
  });
});

describe("a project's actions menu", () => {
  it("closes on a press elsewhere in the card, which stays", async () => {
    await hoverFixture();
    await openActions();
    const term = await app.eval<{ x: number; y: number }>(
      `(() => { const r = ${card}.querySelector('dt').getBoundingClientRect(); return { x: Math.round(r.x + 8), y: Math.round(r.y + r.height / 2) }; })()`,
    );
    await press(term);
    await menuClosed();
    expect(await app.eval<boolean>(`!!${card}`)).toBe(true);
    await listOpen();
  });

  it("closes on a press in the page, which the page never receives; a second press closes the card", async () => {
    await openActions();
    const before = await inPage<number>("window.__presses");
    const blank = await pagePoint("#blank");
    await press(blank);
    await menuClosed();
    expect(await inPage<number>("window.__presses")).toBe(before);
    // The press only closed the menu: the list stays.
    await listOpen();
    // The next press reaches the page and closes what is left. The window
    // routes the pointer to the page a frame or more after the shield goes.
    await pointerOnPage(app, { view, selector: "#blank", point: blank });
    await press(blank);
    await app.waitFor(
      `${view}.executeJavaScript('window.__presses', true).then(count => count === ${before + 1})`,
      { label: "page pressed" },
    );
    await cardClosed();
    await listClosed();
  });

  it("closes on Escape before its card does", async () => {
    await hoverFixture();
    await openActions();
    await app.press("Escape");
    await menuClosed();
    expect(await app.eval<boolean>(`!!${card}`)).toBe(true);
    await app.press("Escape");
    await cardClosed();
  });

  it("deletes through its confirmation", async () => {
    await hoverFixture();
    await openActions();
    await press(
      await centerOf(
        `[...(${menu}?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim() === 'Delete project…')`,
        "delete entry",
      ),
    );
    await app.waitFor(
      `[...document.querySelectorAll('[role="dialog"][aria-modal="true"] h2')].some(h => h.textContent.includes('Popup fixture?'))`,
      { label: "delete confirmation" },
    );
    // The card and the list gave way to the confirmation.
    await cardClosed();
    await listClosed();
    await app.press("Escape");
    await app.waitFor(
      `![...document.querySelectorAll('[role="dialog"][aria-modal="true"] h2')].some(h => h.textContent.includes('Popup fixture?'))`,
      { label: "confirmation dismissed" },
    );
  });
});

describe("the project list", () => {
  it("closes on a press inside a web page", async () => {
    await press(await centerOf(trigger, "switcher"));
    await listOpen();
    const point = await pagePoint("#blank");
    await pointerOnPage(app, { view, selector: "#blank", point });
    const before = await inPage<number>("window.__presses");
    await press(point);
    await listClosed();
    // Unlike a menu, the list lets the press through.
    await app.waitFor(
      `${view}.executeJavaScript('window.__presses', true).then(count => count === ${before + 1})`,
      { label: "page pressed" },
    );
    expect(app.getRendererErrors()).toEqual([]);
  });

  it("spans the sidebar's content, however short the name, at any width", async () => {
    // The list's edges, the sidebar's content edges (the project row's
    // inset from the panel), and how wide the trigger's name is.
    const geometry = () =>
      app.eval<{
        list: { left: number; right: number };
        content: { left: number; right: number };
        name: number;
        sideways: boolean;
      }>(`(() => {
        const list = ${listbox}.getBoundingClientRect();
        const rows = ${listbox}.querySelector('.overflow-y-auto');
        const row = ${trigger}.closest('[data-sidebar-project]');
        const panel = row.closest('.sidebar-inner').getBoundingClientRect();
        const style = getComputedStyle(row);
        return {
          list: { left: list.left, right: list.right },
          content: {
            left: panel.left + parseFloat(style.paddingLeft),
            right: panel.right - parseFloat(style.paddingRight),
          },
          name: ${trigger}.querySelector('span').getBoundingClientRect().width,
          sideways: rows.scrollWidth > rows.clientWidth,
        };
      })()`);
    const spans = async () => {
      const { list, content, name, sideways } = await geometry();
      // A long name truncates; the list never scrolls sideways.
      expect(sideways).toBe(false);
      expect(Math.abs(list.left - content.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(list.right - content.right)).toBeLessThanOrEqual(1);
      expect(name).toBeLessThan(list.right - list.left - 40);
      return list;
    };
    const artifacts = process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR ?? os.tmpdir();
    await hoverFixture();
    const list = await spans();
    // The fixture's card opens beside the list, not over it.
    const beside = await app.eval<{ left: number; right: number }>(
      `(() => { const r = ${panel}.getBoundingClientRect(); return { left: r.left, right: r.right }; })()`,
    );
    expect(beside.left >= list.right || beside.right <= list.left).toBe(true);
    await app.screenshot(path.join(artifacts, "project-list.png"));
    await app.press("Escape");
    await cardClosed();
    await app.press("Escape");
    await listClosed();
    // A wider sidebar: the list follows it.
    const resize = async (key: "ArrowLeft" | "ArrowRight") => {
      await app.waitFor(
        `(() => { const handle = ${resizer}; handle?.focus(); return !!handle && document.activeElement === handle; })()`,
        { label: "sidebar handle focused" },
      );
      for (let step = 0; step < 4; step += 1) await app.press(key);
    };
    const before = await app.eval<number>(
      `${trigger}.closest('.sidebar-inner').getBoundingClientRect().width`,
    );
    await resize("ArrowRight");
    await app.waitFor(
      `${trigger}.closest('.sidebar-inner').getBoundingClientRect().width === ${before + 80}`,
      { label: "sidebar widened" },
    );
    try {
      await press(await centerOf(trigger, "switcher"));
      await listOpen();
      await offTrigger();
      await spans();
      await app.screenshot(path.join(artifacts, "project-list-wide.png"));
      await app.press("Escape");
      await listClosed();
    } finally {
      await resize("ArrowLeft");
    }
    await app.waitFor(
      `${trigger}.closest('.sidebar-inner').getBoundingClientRect().width === ${before}`,
      { label: "sidebar width restored" },
    );
    // A name longer than the trigger: it truncates, the list stays put.
    await press(await centerOf(trigger, "switcher"));
    await listOpen();
    await press(await centerOf(row(LONG_NAME), "long-named row"));
    await app.waitFor(
      `${trigger}?.textContent.includes(${JSON.stringify(LONG_NAME)})`,
      { label: "long-named project in front", timeoutMs: 30_000 },
    );
    await press(await centerOf(trigger, "switcher"));
    await listOpen();
    await spans();
    await offTrigger();
    await app.screenshot(path.join(artifacts, "project-list-long-name.png"));
    await app.press("Escape");
    await listClosed();
    expect(app.getRendererErrors()).toEqual([]);
  });

  it("opens another project in a window of its own from the bottom of its card", async () => {
    const front = await app.eval<string>(`${trigger}.textContent`);
    await hoverFixture();
    await press(
      await centerOf(
        `[...${card}.querySelectorAll('button')].find(b => b.textContent.includes('Open in new window'))`,
        "Open in new window",
      ),
    );
    await cardClosed();
    await listClosed();
    const other = await app.connectToFrame(`project=${fixtureId}`);
    try {
      await other.waitFor(
        `document.querySelector('[data-workspace-visible="true"]')?.dataset.projectRuntime === ${JSON.stringify(fixtureId)} && document.title === 'Popup fixture'`,
        { label: "the fixture in its own window" },
      );
    } finally {
      other.close();
    }
    // This window keeps the project it showed.
    expect(await app.eval<string>(`${trigger}.textContent`)).toBe(front);
    expect(app.getRendererErrors()).toEqual([]);
  });
});
