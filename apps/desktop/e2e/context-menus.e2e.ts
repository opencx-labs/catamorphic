import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AppHandle,
  focusWindow,
  launchApp,
  NEW_TAB_INPUT,
  openProjectSwitcher,
  pointerOnPage,
  restingPoint,
  setReactValueJs,
  waitForProjectWorkspace,
  workspaceDomHelpersJs,
} from "./harness.js";

/**
 * Menus hold the window while open, as native menus do (ADR 0221): a press
 * anywhere else, a web page included, only closes them, and a menu goes
 * with the sidebar row it belongs to. Every bookmark edits its name and
 * address in one dialog. A page's right-click names what was clicked (a
 * link, an email address, an image, selected text, a text field, the
 * page) and the window draws that menu where the click was.
 */
let app: AppHandle;
let origin: string;
const IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#e8a33d"/></svg>`;
const server = http.createServer((request, response) => {
  if (request.url?.startsWith("/cat.svg")) {
    response.setHeader("Content-Type", "image/svg+xml");
    response.end(IMAGE);
    return;
  }
  response.setHeader("Content-Type", "text/html");
  if (request.url?.startsWith("/next")) {
    response.end("<title>Next page</title><p>Next</p>");
    return;
  }
  response.end(`<title>Menu lab</title>
<body style="font:16px sans-serif;margin:0;padding:24px;height:1400px">
  <p id="text">Catamorphisms fold any structure into one value.</p>
  <p><a id="link" href="/next">A link</a></p>
  <p><a id="mail" href="mailto:ada@example.test?subject=Hello">Write to Ada</a></p>
  <p><a id="phone" href="tel:+15550100">Call the desk</a></p>
  <p><img id="image" src="/cat.svg" width="80" height="60" alt="Cat"></p>
  <p><input id="field" value="" style="width:260px"></p>
  <p id="blank" style="height:120px"></p>
  <script>
    window.__presses = 0;
    addEventListener('pointerdown', () => { window.__presses += 1; }, true);
  </script>
</body>`);
});

const mac = process.platform === "darwin";
const run = <T>(body: string) =>
  app.eval<T>(
    `(() => { ${setReactValueJs}\n ${workspaceDomHelpersJs} const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text); ${body} })()`,
  );
const view = `[...document.querySelectorAll('webview')].find(w => w.checkVisibility({ visibilityProperty: true, opacityProperty: true }))`;
const inPage = <T>(code: string) =>
  app.eval<T>(`${view}.executeJavaScript(${JSON.stringify(code)}, true)`);
const loaded = (title: string) =>
  app.waitFor(
    `(() => { const page = ${view}; try { return page.getTitle() === ${JSON.stringify(title)} && !page.isLoading(); } catch { return false; } })()`,
    { label: `${title} loaded`, timeoutMs: 30_000 },
  );
/** Where an element of the page is, in window coordinates. */
const pagePoint = async (selector: string, dx = 0.5, dy = 0.5) => {
  const box = await inPage<{ x: number; y: number }>(`(() => {
    const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: box.left + box.width * ${dx}, y: box.top + box.height * ${dy} };
  })()`);
  const page = await app.eval<{ x: number; y: number; zoom: number }>(
    `(() => { const page = ${view}; const box = page.getBoundingClientRect(); return { x: box.left, y: box.top, zoom: page.getZoomFactor() }; })()`,
  );
  return {
    x: Math.round(page.x + box.x * page.zoom),
    y: Math.round(page.y + box.y * page.zoom),
  };
};
const mouse = async (
  point: { x: number; y: number },
  button: "left" | "right",
) => {
  await app.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  for (const type of ["mousePressed", "mouseReleased"])
    await app.cdp("Input.dispatchMouseEvent", {
      type,
      ...point,
      button,
      clickCount: 1,
    });
};
const menu = "document.querySelector('[data-sidebar-menu]')";
/** The open menu's entries: label, and whether it can be picked. */
const entries = () =>
  app.eval<string[]>(
    `[...${menu}.querySelectorAll('button, hr')].map(node => node.tagName === 'HR' ? '—' : node.disabled ? node.textContent.trim() + ' (off)' : node.textContent.trim())`,
  );
/**
 * The open menu has a corner at the pointer: it extends right and down from
 * it, or flips left or up where the window ends.
 */
const expectAtPointer = async (point: { x: number; y: number }) => {
  const box = await app.eval<{
    left: number;
    right: number;
    top: number;
    bottom: number;
  }>(
    `(() => { const r = ${menu}.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })()`,
  );
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;
  expect(
    near(box.left, point.x) || near(box.right, point.x),
    `menu ${JSON.stringify(box)} at ${point.x}`,
  ).toBe(true);
  expect(
    near(box.top, point.y) || near(box.bottom, point.y),
    `menu ${JSON.stringify(box)} at ${point.y}`,
  ).toBe(true);
};
/**
 * A link's menu: its own group first, Copy link immediately under Copy,
 * and Inspect last. macOS may also select the word under the pointer.
 */
const expectLinkMenu = async (group: string[]) => {
  const shown = await entries();
  expect(shown.slice(0, group.length + 1)).toEqual([...group, "—"]);
  expect(shown.at(-1)).toBe("Inspect");
  const copy = shown.findIndex(
    (label) => label === "Copy" || label === "Copy (off)",
  );
  expect(copy).toBeGreaterThan(-1);
  expect(shown[copy + 1]).toBe("Copy link");
  expect(shown.filter((label) => label === "Copy link")).toHaveLength(1);
};
/**
 * Starts a record of what can close a menu: the window's blur, focus
 * moving, a press, a key, a scroll, and an element hidden or made inert.
 * A menu that closes before it settles names what happened since.
 */
const recordDismissals = () =>
  app.eval(`(() => {
    window.__menuEvents = [];
    window.__menuSince = performance.now();
    window.__menuOpened = false;
    if (window.__menuWatched) return true;
    window.__menuWatched = true;
    const name = (target) => target === window ? 'window' : !(target instanceof Element) ? String(target) : target.tagName.toLowerCase() + (target.getAttribute('aria-label') ? '[' + target.getAttribute('aria-label') + ']' : '');
    // A press also says which sidebar row or section it landed in, and where.
    const where = (event) => !(event.target instanceof Element) || !('clientX' in event) ? '' : ' at ' + Math.round(event.clientX) + ',' + Math.round(event.clientY) + ' in ' + (event.target.closest('[data-point-key]')?.dataset.pointKey ?? event.target.closest('[data-sidebar-section]')?.dataset.sidebarSection ?? 'no row') + ' ' + JSON.stringify((event.target.textContent ?? '').trim().slice(0, 24));
    const note = (what) => window.__menuEvents.push(Math.round(performance.now() - window.__menuSince) + 'ms ' + what);
    addEventListener('blur', (event) => { if (event.target === window) note('blur window'); }, true);
    for (const type of ['focusin', 'pointerdown', 'contextmenu', 'keydown', 'scroll'])
      addEventListener(type, (event) => note(type + ' ' + name(event.target) + (event.key ? ' ' + event.key : '') + (type === 'contextmenu' || type === 'pointerdown' ? where(event) : '')), true);
    new MutationObserver((records) => {
      for (const record of records) note(record.attributeName + ' ' + name(record.target));
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['inert', 'hidden'] });
    // A menu can open and go between two polls: its arrival is kept. Each
    // menu that opens brings its own shield, even while an earlier one's
    // panel is still leaving.
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes)
          if (node instanceof Element && node.matches('[data-menu-shield]')) {
            window.__menuOpened = true;
            note('menu opened');
          }
        for (const node of record.removedNodes)
          if (node instanceof Element && node.matches('[data-sidebar-menu]')) note('menu removed');
      }
    }).observe(document.body, { childList: true });
    return true;
  })()`);
/**
 * Waits for the open menu's motion to end. A menu that closes meanwhile
 * (the window lost key status, focus or a scroll moved) fails at once,
 * naming what happened, rather than waiting out the timeout.
 */
const settled = async () => {
  // A menu is open while its shield is: one going keeps its panel for its
  // exit, whose motion ends too, and is no settled menu.
  const state = await app.waitFor<string>(
    `!${menu} || !document.querySelector('[data-menu-shield]') ? 'dismissed' : [...document.querySelectorAll('[data-sidebar-menu]')].every(panel => panel.getAnimations({ subtree: true }).every(animation => animation.playState === 'finished')) && 'settled'`,
    { label: "menu settled" },
  );
  if (state === "dismissed") {
    const seen = await app.eval<string[]>(
      "(window.__menuEvents ?? []).slice(-16)",
    );
    throw new Error(
      `The menu closed before it settled: the window lost key status, focus left it, a scroll moved its row, or a press landed outside. Since the right-click: ${seen.join("; ")}`,
    );
  }
};
const closed = () =>
  app.waitFor(`!${menu} && !document.querySelector('[data-menu-shield]')`, {
    label: "menu closed",
  });
const pick = async (label: string) => {
  await settled();
  await run(
    `[...${menu}.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`,
  );
  await closed();
};
const pageMenuAt = async (selector: string, dx = 0.5, dy = 0.5) => {
  const point = await pagePoint(selector, dx, dy);
  // A window that is not key closes a menu as it opens (on blur).
  await focusWindow(app);
  await pointerOnPage(app, { view, selector, point });
  await recordDismissals();
  await mouse(point, "right");
  await app.waitFor(`${menu}?.getAttribute('aria-label') === 'Page'`, {
    label: `page menu on ${selector}`,
  });
  await settled();
  return point;
};
/** Waits until the page's text field holds `value`. */
const fieldHolds = (value: string) =>
  app.waitFor(
    `${view}.executeJavaScript("document.getElementById('field').value", true).then(value => value === ${JSON.stringify(value)})`,
    { label: `field holds ${value}` },
  );
/** Empty the field, then paste into it from its own menu. */
const pasteIntoField = async () => {
  await inPage(
    "(() => { const field = document.getElementById('field'); field.value = ''; field.focus(); return true; })()",
  );
  await pageMenuAt("#field");
  await pick("Paste");
};
const scope = "window.__scope";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing server address");
  origin = `http://127.0.0.1:${address.port}`;
  app = await launchApp();
  await openProjectSwitcher(app);
  await app.waitFor(
    "[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'New project')",
  );
  await run("button('New project').click()");
  await app.waitFor(
    "!!document.querySelector('[data-testid=project-name-input]')",
  );
  await run("setReactValue($('[data-testid=project-name-input]'), 'Menus')");
  await app.waitFor(
    "!document.querySelector('[data-testid=project-submit]').disabled",
  );
  await run("$('[data-testid=project-submit]').click()");
  const projectId = await waitForProjectWorkspace({ app, name: "Menus" });
  await app.waitFor(
    `!!document.querySelector(${JSON.stringify(NEW_TAB_INPUT)})`,
    { label: "New Tab palette" },
  );
  await app.eval(`(async () => {
    const api = window.catamorphicDesktop;
    ${scope} = { profileId: await api.windowProfile(), projectId: ${JSON.stringify(projectId)} };
    await api.bookmarksAdd({ ...${scope}, label: 'Docs', url: ${JSON.stringify(`${origin}/docs`)} });
    const pinned = await api.bookmarksAdd({ ...${scope}, label: 'Pinned site', url: ${JSON.stringify(`${origin}/pinned`)} });
    await api.bookmarksPin({ ...${scope}, id: pinned.id });
    return true;
  })()`);
  await run(
    `const input = $(${JSON.stringify(NEW_TAB_INPUT)}); input.focus(); setReactValue(input, ${JSON.stringify(`${origin}/lab`)})`,
  );
  await app.waitFor(
    "document.activeElement?.matches('textarea[aria-label=\"Search commands, pages, and more\"]') && document.activeElement.closest('[role=dialog]').querySelector('[data-item-id=web]')?.getAttribute('aria-selected') === 'true'",
  );
  await app.press("Enter");
  await loaded("Menu lab");
  // The sidebar draws the saved pages after the calls that saved them
  // return: the pinned one leaves the list for a tile in a section of its
  // own, which appears above the list and moves every row under it down.
  await app.waitFor(
    `(() => { const pinned = ${row("Pinned site")}, docs = ${row("Docs")}; return !!pinned?.closest('[data-sidebar-section="pinned"]') && !!docs?.closest('[data-sidebar-section="bookmarks"]') && document.querySelectorAll('[data-workspace-visible=true] [data-point-key="sidebar:Pinned site"]').length === 1; })()`,
    { label: "the saved pages in the sidebar", explain: sidebarState },
  );
});
afterAll(async () => {
  await app?.stop();
  server.close();
});

const row = (label: string) =>
  `document.querySelector('[data-workspace-visible=true] [data-point-key="sidebar:${label}"]')`;
/**
 * What the left sidebar shows, for the error of a wait that timed out: its
 * sections and rows, top to bottom, with where each one is.
 */
const sidebarState = `[...document.querySelectorAll('[data-workspace-visible=true] aside[data-sidebar=left] [data-sidebar-section], [data-workspace-visible=true] aside[data-sidebar=left] [data-point-key]')].map((el) => (el.dataset.pointKey ?? 'section ' + el.dataset.sidebarSection) + ' y=' + Math.round(el.getBoundingClientRect().y) + ' h=' + Math.round(el.getBoundingClientRect().height)).join('; ')`;
/** A sidebar row's button, where the pointer presses it. */
const rowButton = (label: string) =>
  `${row(label)}?.querySelector('[data-tree-primary], button')`;
/** Right-click a sidebar row at its middle, as the pointer would. */
const rowMenu = async (label: string) => {
  for (let attempt = 0; ; attempt += 1) {
    // A window that is not key closes a menu as it opens (on blur).
    await focusWindow(app);
    await recordDismissals();
    // Aimed where the row rests: a row read while a section above it was
    // still arriving took the press on that section's header (macOS CI:
    // the right-click reached a button and no menu opened).
    const point = await restingPoint(app, {
      element: rowButton(label),
      label: `the ${label} row`,
      explain: sidebarState,
    });
    await mouse(point, "right");
    // Opened, even if it has gone again since: settling says why it went.
    await app.waitFor("window.__menuOpened === true", {
      label: `${label} menu open after a right-click at ${point.x},${point.y}`,
      explain: `({ since: (window.__menuEvents ?? []).slice(-16), sidebar: ${sidebarState} })`,
    });
    try {
      await settled();
      return point;
    } catch (cause) {
      // The OS took key status from the window as the menu opened (once on
      // macOS CI, right after a dialog closed): the window is made key again
      // and the row right-clicked again. Anything else closing it fails.
      if (attempt >= 1 || !String(cause).includes("blur window")) throw cause;
      // Its panel finishes leaving first: the next menu is the only one.
      await closed();
    }
  }
};
const toggleSidebar = () =>
  app.eval(`window.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'b', code: 'KeyB', bubbles: true, cancelable: true,
    ...(${mac} ? { metaKey: true } : { ctrlKey: true }),
  })); true`);
const sidebarMotion = () =>
  app.eval<string>(
    "document.querySelector('[data-workspace-visible=true] aside[data-sidebar=left]').dataset.motion",
  );

describe("sidebar menus", () => {
  it("glide one keyboard ring between rows and honor reduced motion", async () => {
    await rowMenu("Docs");
    const ring = `${menu}.querySelector('[data-menu-focus]')`;
    const readRing = () =>
      app.eval<{
        top: number;
        target: number;
        rowOutline: string;
        duration: string;
      }>(`(() => {
      const ring = ${ring};
      const row = document.activeElement;
      return { top: ring.getBoundingClientRect().top, target: row.getBoundingClientRect().top,
        rowOutline: getComputedStyle(row).outlineStyle, duration: getComputedStyle(ring).transitionDuration };
    })()`);
    const before = await readRing();
    // Observe the focus update before paint. A busy renderer can skip every
    // natural frame inside the 150 ms glide, so seek the real transition and
    // restore it synchronously, as the chat reveal probes do.
    await app.eval(`(() => {
      const first = document.activeElement;
      const ring = ${ring};
      ring.getBoundingClientRect();
      window.__menuRingProbe = { frames: [], error: null, duration: null };
      window.__menuRingDone = false;
      const observer = new MutationObserver(() => {
        if (document.activeElement === first) return;
        observer.disconnect();
        const probe = window.__menuRingProbe;
        let motion, savedTime;
        try {
          motion = ring.getAnimations().find(animation =>
            animation instanceof CSSTransition && animation.transitionProperty === 'top');
          const duration = motion?.effect?.getComputedTiming().duration;
          if (typeof duration !== 'number' || duration <= 0 || !Number.isFinite(duration) ||
              motion.playState !== 'running' || typeof motion.currentTime !== 'number')
            throw new Error('The menu ring did not start a running top transition');
          probe.duration = duration;
          savedTime = motion.currentTime;
          for (const fraction of [0.25, 0.5, 0.75]) {
            motion.currentTime = duration * fraction;
            probe.frames.push({ top: ring.getBoundingClientRect().top,
              target: document.activeElement.getBoundingClientRect().top });
          }
        } catch (error) {
          probe.error = String(error);
        } finally {
          if (savedTime !== undefined) motion.currentTime = savedTime;
          window.__menuRingDone = true;
        }
      });
      observer.observe(ring, { attributes: true, attributeFilter: ['style', 'data-glide'] });
      return true;
    })()`);
    await app.press("ArrowDown");
    await app.waitFor("window.__menuRingDone");
    const probe = await app.eval<{
      frames: { top: number; target: number }[];
      error: string | null;
      duration: number | null;
    }>("window.__menuRingProbe");
    expect(probe.error, JSON.stringify(probe)).toBeNull();
    expect(probe.duration).toBe(150);
    const frames = probe.frames;
    await app.waitFor(
      `Math.abs(${ring}.getBoundingClientRect().top - document.activeElement.getBoundingClientRect().top) < 1`,
    );
    const during = await readRing();
    expect(during.target).toBeGreaterThan(before.target);
    expect(
      frames.some(
        (frame) => frame.top > before.top + 1 && frame.top < frame.target - 1,
      ),
      JSON.stringify(frames),
    ).toBe(true);
    expect(during.rowOutline).toBe("none");
    expect(during.duration).toBe("0.15s, 0.15s");
    await app.press("ArrowUp");
    await settled();
    const back = await readRing();
    expect(Math.abs(back.top - before.target)).toBeLessThan(1);
    if (process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR)
      await app.screenshot(
        path.join(
          process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR,
          "context-menu-focus.png",
        ),
      );
    await app.cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await app.press("ArrowDown");
      await app.eval(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      );
      const reduced = await readRing();
      expect(Math.abs(reduced.top - reduced.target)).toBeLessThan(1);
      expect(
        reduced.duration
          .split(", ")
          .every((value) => parseFloat(value) < 0.001),
      ).toBe(true);
    } finally {
      await app.cdp("Emulation.setEmulatedMedia", { features: [] });
    }
    await app.press("Escape");
    await closed();
  });

  it("open at the pointer and offer each action once", async () => {
    const point = await rowMenu("Docs");
    await expectAtPointer(point);
    expect(await entries()).toEqual([
      "Open here",
      "Open in new tab",
      "Open to the side",
      "Open floating",
      "—",
      "Copy link",
      "Pin across projects",
      "Edit…",
      "—",
      "Delete",
    ]);
    await app.press("Escape");
    await closed();
  });

  it("give way to the menu of another row right-clicked while open", async () => {
    await rowMenu("Docs");
    // Under the open menu's shield, which takes the press and lets the
    // right-click's menu through to the tile: where the tile is, at rest.
    const tile = await restingPoint(app, {
      element: `document.querySelector('[data-menu-shield]')`,
      at: `(() => { const tile = ${rowButton("Pinned site")}.getBoundingClientRect(); return { x: tile.x + tile.width / 2, y: tile.y + tile.height / 2 }; })()`,
      label: "the pinned tile under the menu's shield",
      explain: sidebarState,
    });
    await recordDismissals();
    await mouse(tile, "right");
    await app.waitFor(
      `(() => { const menus = document.querySelectorAll('[data-sidebar-menu]'); return menus.length === 1 && menus[0].textContent.includes('Unpin'); })()`,
      {
        label: `the tile's menu replaced the row's after a right-click at ${tile.x},${tile.y}`,
        explain: `({ since: (window.__menuEvents ?? []).slice(-16), menus: [...document.querySelectorAll('[data-sidebar-menu]')].map((menu) => menu.getAttribute('aria-label')), sidebar: ${sidebarState} })`,
      },
    );
    await app.press("Escape");
    await closed();
  });

  it("close with the sidebar", async () => {
    await rowMenu("Docs");
    await toggleSidebar();
    await closed();
    await app.waitFor(
      "document.querySelector('[data-workspace-visible=true] aside[data-sidebar=left]').dataset.motion === 'closed'",
      { label: "sidebar closed" },
    );
    await toggleSidebar();
    await app.waitFor(
      "document.querySelector('[data-workspace-visible=true] aside[data-sidebar=left]').dataset.motion === 'open' && document.querySelector('[data-workspace-visible=true] aside[data-sidebar=left]').dataset.settled === 'true'",
      { label: "sidebar open" },
    );
    expect(await sidebarMotion()).toBe("open");
  });

  it("close on a press in a web page, which the page never receives", async () => {
    await rowMenu("Docs");
    const before = await inPage<number>("window.__presses");
    await mouse(await pagePoint("#blank"), "left");
    await closed();
    expect(await inPage<number>("window.__presses")).toBe(before);
    // With the menu gone, the page takes presses again.
    await mouse(await pagePoint("#blank"), "left");
    await app.waitFor(
      `${view}.executeJavaScript('window.__presses', true).then(count => count === ${before + 1})`,
      { label: "page pressed" },
    );
  });
});

describe("submenu focus", () => {
  it("keep a submenu's keyboard ring on its row while devices arrive above it", async () => {
    await app.eval(`(() => {
      window.__menuEnumerateDevices = navigator.mediaDevices.enumerateDevices;
      window.__menuDevices = [{ kind: 'audioinput', deviceId: 'headset', groupId: 'headset', label: 'Headset' }];
      navigator.mediaDevices.enumerateDevices = async () => window.__menuDevices;
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      return true;
    })()`);
    const submenu = `document.querySelector('[data-sidebar-menu][aria-label="Microphone"]')`;
    try {
      await focusWindow(app);
      const point = await app.waitFor<{ x: number; y: number }>(`(() => {
        const button = document.querySelector('[data-testid="voice-button"]');
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      await mouse(point, "right");
      await app.waitFor(`!!${menu}`);
      await settled();
      await app.eval(
        `[...${menu}.querySelectorAll('button')].find(row => row.textContent === 'Microphone').focus(); true`,
      );
      await app.press("ArrowRight");
      await app.waitFor(`!!${submenu}?.textContent.includes('Headset')`);
      await app.waitFor(`${submenu}?.contains(document.activeElement)`);
      await app.press("ArrowDown");
      await app.waitFor(`document.activeElement?.textContent === 'Headset'`);
      await settled();
      const frames = await app.eval<
        { gap: number; top: number }[]
      >(`new Promise(resolve => {
        const frames = [];
        const start = performance.now();
        const sample = () => {
          const row = document.activeElement;
          const ring = ${submenu}.querySelector('[data-menu-focus]');
          frames.push({ gap: Math.abs(row.getBoundingClientRect().top - ring.getBoundingClientRect().top), top: row.getBoundingClientRect().top });
          if (performance.now() - start < 400) requestAnimationFrame(sample);
          else resolve(frames);
        };
        window.__menuDevices = [{ kind: 'audioinput', deviceId: 'laptop', groupId: 'laptop', label: 'Laptop' }, ...window.__menuDevices];
        navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
        requestAnimationFrame(sample);
      })`);
      expect(
        Math.max(...frames.map((frame) => frame.gap)),
        JSON.stringify(frames),
      ).toBeLessThan(2);
      expect(
        Math.max(...frames.map((frame) => frame.top)) -
          Math.min(...frames.map((frame) => frame.top)),
      ).toBeGreaterThan(10);
      await app.press("ArrowLeft");
      await app.waitFor(`!${submenu}`);
      expect(await app.eval("document.activeElement.textContent")).toBe(
        "Microphone",
      );
    } finally {
      await app.press("Escape");
      await closed();
      await app.eval(`(() => {
        navigator.mediaDevices.enumerateDevices = window.__menuEnumerateDevices;
        delete window.__menuEnumerateDevices;
        delete window.__menuDevices;
        navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
        return true;
      })()`);
    }
  });
});

describe("bookmarks", () => {
  it("edit a pinned bookmark's name and address from its right-click menu", async () => {
    await rowMenu("Pinned site");
    expect(await entries()).toEqual([
      "Open here",
      "Open in new tab",
      "Open to the side",
      "Open floating",
      "—",
      "Copy link",
      "Unpin",
      "Edit…",
      "—",
      "Delete",
    ]);
    await pick("Edit…");
    await app.waitFor("document.activeElement?.matches('input[name=label]')", {
      label: "edit dialog focused on the name",
    });
    expect(
      await run(
        "return [$('[role=dialog] h2').textContent, $('input[name=label]').value, $('input[name=url]').value]",
      ),
    ).toEqual(["Edit bookmark", "Pinned site", `${origin}/pinned`]);
    await run(
      "setReactValue($('input[name=label]'), 'Team wiki'); setReactValue($('input[name=url]'), 'wiki.example.test/home'); button('Save').click()",
    );
    await app.waitFor("!document.querySelector('input[name=label]')", {
      label: "dialog closed",
    });
    await app.waitFor(`!!${row("Team wiki")}`, { label: "tile renamed" });
    const pinned = await app.eval<{ label: string; url: string }[]>(
      `window.catamorphicDesktop.bookmarksGet(${scope}).then(data => data.pinned.bookmarks.map(({ label, url }) => ({ label, url })))`,
    );
    expect(pinned).toEqual([
      { label: "Team wiki", url: "https://wiki.example.test/home" },
    ]);
  });

  it("refuse an address that is not a web page's and keep the dialog open", async () => {
    await rowMenu("Docs");
    await pick("Edit…");
    await app.waitFor("!!document.querySelector('input[name=url]')");
    await run(
      "setReactValue($('input[name=url]'), 'ftp://files.example.test'); button('Save').click()",
    );
    await app.waitFor(
      "document.querySelector('[role=dialog] [role=alert]')?.textContent === 'Enter an http or https address.'",
      { label: "address refused" },
    );
    await run("button('Cancel').click()");
    await app.waitFor("!document.querySelector('input[name=url]')");
  });
});

describe("page menus", () => {
  it("open where the right-click was and give the page its focus back", async () => {
    const point = await pageMenuAt("#blank", 0.3, 0.5);
    await expectAtPointer(point);
    expect(await entries()).toEqual([
      "Back (off)",
      "Forward (off)",
      "Reload",
      "—",
      "Copy page address",
      "Print…",
      "View page source",
      "—",
      "Inspect",
    ]);
    await app.press("Escape");
    await closed();
    await app.waitFor(`document.activeElement === ${view}`, {
      label: "page focused again",
    });
    // A press elsewhere (here the sidebar) closes it the same way.
    await pageMenuAt("#blank", 0.3, 0.5);
    const sidebar = await app.eval<{ x: number; y: number }>(
      "(() => { const r = document.querySelector('[data-workspace-visible=true] aside[data-sidebar=left]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.bottom - 120) }; })()",
    );
    await mouse(sidebar, "left");
    await closed();
    await app.waitFor(`document.activeElement === ${view}`, {
      label: "page focused after a press elsewhere",
    });
  });

  it("stay at the pointer on a zoomed page", async () => {
    await app.eval(`${view}.setZoomFactor(1.25); true`);
    await app.waitFor(`${view}.getZoomFactor() === 1.25`);
    const point = await pageMenuAt("#blank", 0.6, 0.6);
    await expectAtPointer(point);
    await app.press("Escape");
    await closed();
    await app.eval(`${view}.setZoomFactor(1); true`);
    await app.waitFor(`${view}.getZoomFactor() === 1`);
  });

  it("copy a link's address", async () => {
    await pageMenuAt("#link");
    await expectLinkMenu([
      "Open link in new tab",
      "Open link to the side",
      "Open link floating",
      "Open link in incognito tab",
      "—",
      "Download linked file",
    ]);
    await pick("Copy link");
    await pasteIntoField();
    await fieldHolds(`${origin}/next`);
  });

  it("copy a browser tab's current address", async () => {
    const address = await app.eval<string>(`${view}.getURL()`);
    const point = await app.waitFor<{ x: number; y: number }>(`(() => {
      const tab = document.querySelector('[data-point-key^="browser:"] .workspace-tab-label');
      if (!tab) return false;
      const rect = tab.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    await mouse(point, "right");
    await app.waitFor(`!!${menu}`, { label: "browser tab menu" });
    await settled();
    expect(await entries()).toContain("Copy link");
    await pick("Copy link");
    await pasteIntoField();
    await fieldHolds(address);
  });

  it("copy an email address and a phone number without their schemes", async () => {
    await pageMenuAt("#mail");
    await expectLinkMenu(["Send email", "Copy email address"]);
    await pick("Copy email address");
    await pasteIntoField();
    await fieldHolds("ada@example.test");
    await pageMenuAt("#phone");
    await expectLinkMenu(["Call", "Copy phone number"]);
    await pick("Copy phone number");
    await pasteIntoField();
    await fieldHolds("+15550100");
  });

  it("copy an image's address", async () => {
    await pageMenuAt("#image");
    expect(await entries()).toEqual([
      "Open image in new tab",
      "Download image",
      "Copy image",
      "Copy image address",
      "—",
      "Inspect",
    ]);
    await pick("Copy image address");
    await pasteIntoField();
    await fieldHolds(`${origin}/cat.svg`);
  });

  it("copy and search selected text", async () => {
    await inPage(
      "(() => { const range = document.createRange(); range.selectNodeContents(document.getElementById('text')); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); return true; })()",
    );
    await pageMenuAt("#text", 0.2, 0.5);
    const shown = await entries();
    expect(shown.slice(0, 2)).toEqual([
      "Copy",
      "Search Google for “Catamorphisms fold any…”",
    ]);
    expect(shown.at(-1)).toBe("Inspect");
    await pick("Copy");
    await pasteIntoField();
    await fieldHolds("Catamorphisms fold any structure into one value.");
  });

  it("edit a text field, with what cannot happen turned off", async () => {
    await inPage(
      "(() => { const field = document.getElementById('field'); field.value = 'abc'; field.focus(); field.setSelectionRange(3, 3); return true; })()",
    );
    await pageMenuAt("#field");
    const shown = await entries();
    expect(shown).toEqual(
      expect.arrayContaining(["Paste", "Paste and match style", "Select all"]),
    );
    // With nothing selected; on macOS the right-click selects the word.
    if (!mac)
      expect(shown).toEqual(
        expect.arrayContaining(["Cut (off)", "Copy (off)"]),
      );
    await pick("Select all");
    await app.waitFor(
      `${view}.executeJavaScript("(() => { const field = document.getElementById('field'); return document.activeElement === field && field.selectionStart === 0 && field.selectionEnd === 3; })()", true)`,
      { label: "field selected and focused" },
    );
    await app.waitFor(`document.activeElement === ${view}`, {
      label: "page focused",
    });
  });

  it("open a link in an incognito tab", async () => {
    const incognitoTabs =
      "document.querySelectorAll('[data-tab-incognito]').length";
    expect(await app.eval<number>(incognitoTabs)).toBe(0);
    await pageMenuAt("#link");
    await pick("Open link in incognito tab");
    await app.waitFor(`${incognitoTabs} === 1`, {
      label: "link opened in an incognito tab",
    });
    await loaded("Next page");
    expect(await app.eval<string>(`${view}.getAttribute('partition')`)).toMatch(
      /^incognito-profile-/,
    );
    // Closing it brings the page with the link back to the front.
    await run(
      `document.querySelector('[data-tab-incognito]').closest('[data-point-key^="browser:"]').querySelector('button[aria-label^="Close"]').click()`,
    );
    await app.waitFor(`${incognitoTabs} === 0`, {
      label: "incognito tab closed",
    });
    await loaded("Menu lab");
  });

  it("open a link in a new tab", async () => {
    const tabs = await app.eval<number>(
      "document.querySelectorAll('[data-point-key^=\"browser:\"]').length",
    );
    await pageMenuAt("#link");
    await pick("Open link in new tab");
    await app.waitFor(
      `document.querySelectorAll('[data-point-key^="browser:"]').length === ${tabs + 1}`,
      { label: "link opened in a new tab" },
    );
    await loaded("Next page");
  });
});
