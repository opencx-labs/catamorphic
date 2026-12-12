import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AppHandle,
  launchApp,
  NEW_TAB_INPUT,
  openProjectSwitcher,
  setReactValueJs,
  waitForProjectWorkspace,
  workspaceDomHelpersJs,
} from "./harness.js";

let app: AppHandle;
let origin: string;
const server = http.createServer((request, response) => {
  response.setHeader("Content-Type", "text/html");
  response.end(
    `<title>${request.url === "/anchor" ? "Anchor page" : "Preview page"}</title><a id="preview" href="/preview">Preview this link</a><a id="popup" href="/popup" target="_blank">Open another page</a><input id="draft" aria-label="Page draft"><script>window.pageIdentity=crypto.randomUUID()</script>`,
  );
});
const run = <T>(body: string) =>
  app.eval<T>(
    `(() => { ${setReactValueJs}\n ${workspaceDomHelpersJs} ${body} })()`,
  );
const key = (value: string, mods: Record<string, boolean> = {}) =>
  app.eval(
    `window.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(value)},bubbles:true,...${JSON.stringify(mods.metaKey && process.platform !== "darwin" ? { ...mods, metaKey: false, ctrlKey: true } : mods)}}))`,
  );
const click = (label: string) =>
  run(`$('button[aria-label=${JSON.stringify(label)}]').click()`);
const prefs = (patch: Record<string, unknown>) =>
  app.eval(
    `new Promise((resolve,reject)=>{const api=window.catamorphicDesktop;const stop=api.onPrefsChanged(value=>{stop();requestAnimationFrame(()=>resolve(value))});api.setPrefs(${JSON.stringify(patch)}).catch(reject)})`,
  );
const bindings = (patch: Record<string, string>) =>
  app.eval(
    `new Promise((resolve,reject)=>{const api=window.catamorphicDesktop;const stop=api.onKeybindingsChanged(value=>{stop();requestAnimationFrame(()=>resolve(value))});api.getKeybindings().then(current=>api.setKeybindings({...current,...${JSON.stringify(patch)}})).catch(reject)})`,
  );
const floating = "document.querySelector('[data-floating-surface]')";
const paneGuest = () =>
  run<number>("return $('[data-floating-surface] webview').getWebContentsId()");

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
  app = await launchApp();
  await openProjectSwitcher(app);
  await app.waitFor(
    "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='New project')",
  );
  await run(
    "$$('button').find(b=>b.textContent.trim()==='New project').click()",
  );
  await app.waitFor(
    "!!document.querySelector('[data-testid=project-name-input]')",
  );
  await run(
    "setReactValue($('[data-testid=project-name-input]'),'Floating workspace')",
  );
  await app.waitFor(
    "!document.querySelector('[data-testid=project-submit]').disabled",
  );
  await run("$('[data-testid=project-submit]').click()");
  await waitForProjectWorkspace({ app, name: "Floating workspace" });
  await app.waitFor(
    `!!document.querySelector(${JSON.stringify(NEW_TAB_INPUT)})`,
    { label: "New Tab palette" },
  );
  await prefs({
    tabPlacement: "sidebar",
    headerPlacement: "sidebar",
    linkOpenMode: "floating",
  });
  // The new layout mounts the New Tab page again: wait for its input too.
  await app.waitFor(
    `!!document.querySelector('aside [data-sidebar-section=tabs]') && !document.querySelector('.workspace-chrome') && !!document.querySelector(${JSON.stringify(NEW_TAB_INPUT)})`,
    { label: "sidebar layout with its New Tab palette" },
  );
  await run(
    `setReactValue($(${JSON.stringify(NEW_TAB_INPUT)}),${JSON.stringify(`${origin}/anchor`)})`,
  );
  await app.waitFor(
    "document.querySelector('[data-workspace-visible=true] [data-item-id=web]')?.getAttribute('aria-selected') === 'true'",
  );
  await run(`$(${JSON.stringify(NEW_TAB_INPUT)}).focus()`);
  await app.press("Enter");
  await app.waitFor(
    "[...document.querySelectorAll('webview')].some(v=>{try{return v.getTitle()==='Anchor page'}catch{return false}})",
  );
  await app.eval(
    "window.__terminalIds=[];window.catamorphicDesktop.onTerminalData(({sessionId})=>{if(!window.__terminalIds.includes(sessionId))window.__terminalIds.push(sessionId)})",
  );
});
afterAll(async () => {
  await app?.stop();
  server.close();
});

describe("floating surfaces", () => {
  it("keeps the same shell and runs the configured macro only once through hide, expand and tile", async () => {
    const marker = path.join(app.userDataDir, "git-launch-count");
    const command = `printf 'launch\\n' >> '${marker.replaceAll("'", "'\\''")}'`;
    await prefs({
      terminalMacros: [
        {
          id: "test-macro",
          name: "Write marker",
          command,
          shortcut: "Ctrl+Alt+G",
        },
      ],
    });
    // Profile writes trigger an asynchronous project-settings refresh. Wait for
    // the macro to reach the rendered command palette before using its binding.
    await key("p", { metaKey: true });
    await app.waitFor(
      "document.activeElement?.matches('textarea[aria-label=\"Search commands, pages, and more\"]')",
    );
    await run("setReactValue(document.activeElement,'Write marker')");
    await app.waitFor(
      "!!document.querySelector('[data-item-id=\"macro:test-macro\"]')",
    );
    await app.press("Escape");
    await app.waitFor(
      "!document.querySelector('[data-item-id=\"macro:test-macro\"]')?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})",
    );
    expect(fs.existsSync(marker)).toBe(false);
    await key("g", { ctrlKey: true, altKey: true });
    await app.waitFor(`!!${floating} && window.__terminalIds.length===1`);
    await app.waitFor(
      "window.catamorphicDesktop.terminalBuffer(window.__terminalIds[0]).then(b=>b?.buffer.includes('printf'))",
    );
    const session = await app.eval<string>("window.__terminalIds[0]");
    // Window managers can issue a second resize immediately after the
    // first has rendered. The last width must win, even inside 50ms.
    expect(
      await app.eval(`(async () => {
        const host = document.querySelector('[data-floating-surface] [data-terminal-appearance]').firstElementChild;
        const canvas = host.querySelector('canvas');
        host.style.width = '1100px';
        const deadline = performance.now() + 2000;
        while (canvas.getBoundingClientRect().width < 1000 && performance.now() < deadline)
          await new Promise(requestAnimationFrame);
        const expanded = canvas.getBoundingClientRect().width >= 1000;
        host.style.width = '420px';
        return expanded;
      })()`),
    ).toBe(true);
    await app.waitFor(
      `(() => {
      const canvas = document.querySelector('[data-floating-surface] canvas');
      return canvas.getBoundingClientRect().width <= 420 && canvas.getBoundingClientRect().width > 360;
    })()`,
      { label: "terminal canvas fits the final rapid resize" },
    );
    await run(
      "$('[data-floating-surface] [data-terminal-appearance]').firstElementChild.style.width = ''",
    );
    expect(
      await run("return $('aside [data-address-field]').dataset.pageUrl"),
    ).toContain("/anchor");
    await click("Open as full tab");
    await app.waitFor(`!${floating}`);
    await key("g", { ctrlKey: true, altKey: true });
    await app.waitFor(`!!${floating}`);
    await click("Tile beside current tab");
    await app.waitFor("!!document.querySelector('[data-split-divider]')");
    await key("g", { ctrlKey: true, altKey: true });
    await app.waitFor(`!!${floating}`);
    await key("g", { ctrlKey: true, altKey: true });
    await app.waitFor(`!${floating}`);
    expect(await app.eval("window.__terminalIds")).toEqual([session]);
    await expect
      .poll(() => fs.existsSync(marker), { timeout: 20_000 })
      .toBe(true);
    expect(fs.readFileSync(marker, "utf8")).toBe("launch\n");
    expect(
      await app.eval(
        `window.catamorphicDesktop.terminalBuffer(${JSON.stringify(session)}).then(b=>b.running)`,
      ),
    ).toBe(true);
  });

  it("dismisses the macro with Escape after its exit animation without stopping its shell", async () => {
    // The shortcut originates in a real browser guest, through main's profile-scoped dispatcher.
    await run(
      "const view=[...document.querySelectorAll('webview')].find(v=>v.getTitle()==='Anchor page');view.focus();return view.sendInputEvent({type:'keyDown',keyCode:'G',modifiers:['control','alt']})",
    );
    await app.waitFor(`!!${floating}?.querySelector('canvas')`);
    expect(
      await run(
        "return getComputedStyle($('[data-floating-surface]')).animationName",
      ),
    ).toBe("floating-surface-in");
    await run("$('[data-floating-surface] textarea').focus()");
    await app.press("Escape");
    await app.waitFor(`!${floating}`);
    expect(
      await app.eval(
        "window.catamorphicDesktop.terminalBuffer(window.__terminalIds[0]).then(b=>b.running)",
      ),
    ).toBe(true);
    expect(await app.eval("window.__terminalIds.length")).toBe(1);
  });

  it("previews an Option-click link without navigating its anchor and preserves the guest when expanded", async () => {
    await run("$('aside [data-point-key^=\"browser:\"] button').click()");
    const guest = await app.connectToFrame(`${origin}/anchor`);
    const anchorIdentity = await guest.eval<string>("window.pageIdentity");
    const point = await guest.eval<{ x: number; y: number }>(
      "(()=>{const r=document.querySelector('#preview').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()",
    );
    await run(
      `const view=[...document.querySelectorAll('webview')].find(v=>v.getTitle()==='Anchor page');view.focus();return (async()=>{for(const type of ['mouseDown','mouseUp'])await view.sendInputEvent({type,button:'left',clickCount:1,modifiers:['alt'],...${JSON.stringify(point)}})})()`,
    );

    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    await app.waitFor(
      "(()=>{try{return document.querySelector('[data-floating-surface] webview').getTitle()==='Preview page'}catch{return false}})()",
    );
    const id = await paneGuest();
    expect(
      await run("return $('aside [data-address-field]').dataset.pageUrl"),
    ).toContain("/anchor");
    expect(
      await run("return $('[data-floating-surface] input').value"),
    ).toContain("/preview");
    const preview = await app.connectToFrame(`${origin}/preview`);
    const identity = await preview.eval<string>("window.pageIdentity");
    await preview.eval(
      "document.querySelector('#draft').value='Keep this draft'",
    );
    await click("Open as full tab");
    await app.waitFor(`!${floating}`);
    expect(
      await run(
        `return [...document.querySelectorAll('webview')].some(v=>v.getWebContentsId()===${id})`,
      ),
    ).toBe(true);
    expect(
      await preview.eval(
        "({identity:window.pageIdentity,draft:document.querySelector('#draft').value})",
      ),
    ).toEqual({ identity, draft: "Keep this draft" });
    expect(
      await guest.eval("({url:location.href,identity:window.pageIdentity})"),
    ).toEqual({ url: `${origin}/anchor`, identity: anchorIdentity });
    preview.close();
    guest.close();
  });

  it("uses the configured popup mode and opens Settings as a scrollable floating panel", async () => {
    const guest = await app.connectToFrame(`${origin}/preview`);
    await guest.eval("document.querySelector('#popup').click()");
    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    await app.waitFor(
      "(()=>{try{return document.querySelector('[data-floating-surface] webview').getURL().endsWith('/popup')}catch{return false}})()",
    );
    await click("Close floating tab");
    await app.waitFor(`!${floating}`);
    await bindings({ "open-floating-settings": "Ctrl+Alt+S" });
    await app.waitFor(
      "window.catamorphicDesktop.getKeybindings().then(b=>b['open-floating-settings']==='Ctrl+Alt+S')",
    );
    await key("s", { ctrlKey: true, altKey: true });
    await app.waitFor(
      `!!${floating}?.querySelector('select[name=linkOpenMode]')`,
    );
    expect(
      await run(
        "return $('[data-floating-surface] select[name=linkOpenMode]').value",
      ),
    ).toBe("floating");
    await run(
      "$('[data-floating-surface] select[name=linkOpenMode]').closest('section').scrollIntoView()",
    );
    expect(
      await run(
        "const p=$('[data-floating-surface]');const r=p.getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight && p.querySelector('[data-settings-scroll]').scrollHeight>p.querySelector('[data-settings-scroll]').clientHeight",
      ),
    ).toBe(true);
    await click("Open as full tab");
    await app.waitFor(`!${floating}`);
    expect(await run("return !!$('select[name=linkOpenMode]')")).toBe(true);
    // The expanded page is the whole view once its pane settles: a full
    // slot, no frame animation left from the floating panel.
    await app.waitFor(
      "(()=>{const body=document.querySelector('[data-settings-scroll]');const pane=body?.closest('[data-workspace-slot]');return pane?.dataset.workspaceSlot==='full'&&!pane.getAnimations({subtree:true}).some(a=>a.playState==='running'&&a.effect?.getTiming().iterations!==Infinity)})()",
      { label: "settings expanded into a full tab" },
    );
    await run(
      "const body=$('[data-settings-scroll]');body.scrollTop=0;body.tabIndex=-1;body.focus()",
    );
    // PageDown scrolls whatever holds focus. Press only once the page still
    // holds it after the expansion's effects, and is taller than its pane.
    await app.waitFor(
      "(()=>{const body=document.querySelector('[data-settings-scroll]');return document.activeElement===body&&body.scrollTop===0&&body.scrollHeight>body.clientHeight})()",
      { label: "settings page focused at its top and scrollable" },
    );
    await app.press("PageDown");
    await app
      .waitFor("document.querySelector('[data-settings-scroll]').scrollTop>0", {
        label: "PageDown scrolled the settings page",
      })
      .catch(async (error: unknown) => {
        const state = await run(`const body=$('[data-settings-scroll]');return {
          active: document.activeElement?.outerHTML.slice(0, 200),
          windowFocused: document.hasFocus(),
          scrollers: document.querySelectorAll('[data-settings-scroll]').length,
          scrollTop: body?.scrollTop, scrollHeight: body?.scrollHeight, clientHeight: body?.clientHeight,
        };`);
        throw new Error(`${String(error)}; state: ${JSON.stringify(state)}`);
      });

    guest.close();
  });
  it("honors remapped and disabled shortcuts inside a browser guest", async () => {
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').click()",
    );
    await bindings({ "toggle-floating-terminal": "Ctrl+Alt+J" });
    await app.eval(
      "window.__guestKeys=[];window.catamorphicDesktop.onBrowserGuestKey(key=>window.__guestKeys.push(key))",
    );
    const send = () =>
      run(
        "const view=[...document.querySelectorAll('webview')].find(v=>v.getTitle()==='Anchor page');view.focus();return view.sendInputEvent({type:'keyDown',keyCode:'J',modifiers:['control','alt']})",
      );
    await send();
    await app.waitFor(`!!${floating} && window.__guestKeys.length>0`);
    await click("Hide floating panel");
    await app.waitFor(`!${floating}`);
    const count = await app.eval<number>("window.__guestKeys.length");
    await bindings({ "toggle-floating-terminal": "" });
    const guest = await app.connectToFrame(`${origin}/anchor`);
    await guest.eval(
      "window.__pageKeys=0;window.addEventListener('keydown',()=>window.__pageKeys++)",
    );
    await send();
    await guest.waitFor("window.__pageKeys>0");
    expect(await app.eval("window.__guestKeys.length")).toBe(count);
    expect(await app.eval(`!!${floating}`)).toBe(false);
    guest.close();
  });
  it("opens an existing browser floating with Option-click and preserves the page when expanded", async () => {
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').click()",
    );
    const guest = await app.connectToFrame(`${origin}/anchor`);
    const identity = await guest.eval<string>("window.pageIdentity");
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').dispatchEvent(new MouseEvent('click',{bubbles:true,altKey:true}))",
    );
    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    expect(
      await run("return $('[data-floating-surface] webview').getTitle()"),
    ).toBe("Anchor page");
    await click("Open as full tab");
    await app.waitFor(`!${floating}`);
    expect(await guest.eval("window.pageIdentity")).toBe(identity);
    guest.close();
  });
  it("opens regular palette entries as floating with Option+Enter, without duplicate commands", async () => {
    expect(
      await app.eval(
        "window.catamorphicDesktop.getKeybindings().then(b=>b['float-current-tab'])",
      ),
    ).toBeUndefined();
    const choose = async (query: string, item: string) => {
      // Closing restores the anchor's focus after the exit animation. Finish
      // that handoff before opening the next palette.
      await app.waitFor(`!${floating}`);
      await app.eval(
        "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))",
      );
      await key("p", { metaKey: true });
      await app.waitFor(
        "document.activeElement?.matches('textarea[aria-label=\"Search commands, pages, and more\"]') && !document.activeElement.closest('[inert]')",
      );
      await run(
        `setReactValue(document.activeElement,${JSON.stringify(query)})`,
      );
      const row = `document.activeElement.closest('[role=dialog]').querySelector('[data-item-id="${item}"]')`;
      await app.waitFor(`!!${row}`);
      // Choose this result explicitly: walk the keyboard highlight to it,
      // since rows can still re-rank as sources arrive and only a moving
      // pointer takes the highlight.
      await app.waitFor(
        `(()=>{const rows=[...document.activeElement.closest('[role=dialog]').querySelectorAll('[role="option"]')];const target=rows.findIndex(row=>row.dataset.itemId===${JSON.stringify(item)});const current=rows.findIndex(row=>row.getAttribute('aria-selected')==='true');if(target===current)return true;document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:target>current?'ArrowDown':'ArrowUp',bubbles:true,cancelable:true}));return false})()`,
        { label: `${item} highlighted` },
      );
    };
    await choose("Settings", "tab:settings");
    expect(
      await run(
        "return !!$('[data-item-id=\"action:open-floating-settings\"]')",
      ),
    ).toBe(false);
    await app.press("Enter", 1);
    await app.waitFor(
      `!!${floating}?.querySelector('select[name=terminalAppearance]')`,
    );
    await click("Close floating tab");
    await choose("New terminal", "action:new-terminal-tab");
    expect(
      await run(
        "return !!$('[data-item-id=\"action:toggle-floating-terminal\"]')",
      ),
    ).toBe(false);
    await app.press("Enter", 1);
    await app.waitFor(`!!${floating}?.querySelector('canvas')`);
    await click("Close floating tab");
    await choose(`${origin}/palette-preview`, "web");
    await app.press("Enter", 1);
    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    await app.waitFor(
      "(()=>{try{return document.querySelector('[data-floating-surface] webview').getURL().endsWith('/palette-preview')}catch{return false}})()",
    );
    await click("Close floating tab");
    await choose("Settings", "tab:settings");
    await app.press("Enter");
    await app.waitFor(
      "!!document.querySelector('select[name=terminalAppearance]')",
    );
    expect(await app.eval(`!!${floating}`)).toBe(false);
  });
  it("edits profile macros in Settings without executing on save", async () => {
    await run(
      "[...document.querySelectorAll('nav[aria-label=\"Settings categories\"] button')].find(b=>b.textContent==='Macros').click()",
    );
    await app.waitFor(
      "document.querySelector('nav[aria-label=\"Settings categories\"] [aria-current=\"location\"]')?.textContent==='Macros'",
    );
    const sessions = await app.eval<number>("window.__terminalIds.length");
    await run(
      "$$('button').find(b=>b.textContent.trim()==='Add macro').click()",
    );
    // The editor renders after the click; a slow runner would fill nothing.
    await app.waitFor(
      "!!document.querySelector('[name=macroName]') && !!document.querySelector('[name=macroCommand]')",
    );
    await run(
      "setReactValue($('[name=macroName]'),'Working directory');setReactValue($('[name=macroCommand]'),'pwd')",
    );
    await click("Record macro shortcut");
    await key("p", { metaKey: true });
    await app.waitFor(
      "document.querySelector('[data-macro-editor] [role=alert]')?.textContent.includes('Already used')",
    );
    await app.press("Escape");
    await run("$('[data-macro-editor]').requestSubmit()");
    await app.waitFor(
      "window.catamorphicDesktop.getPrefs().then(p=>p.terminalMacros.some(m=>m.name==='Working directory'))",
    );
    expect(await app.eval("window.__terminalIds.length")).toBe(sessions);
    // The settings search button opens the palette's settings scope instead
    // of filtering the page (ADR 0123: one search surface).
    await click("Search settings");
    await app.waitFor(
      "[...document.querySelectorAll('textarea[aria-label=\"Search commands, pages, and more\"]')].some(el=>el.placeholder==='Search settings…')",
    );
    await app.press("Escape");
    await app.waitFor(
      "![...document.querySelectorAll('textarea[aria-label=\"Search commands, pages, and more\"]')].some(el=>el.placeholder==='Search settings…' && el.getBoundingClientRect().width>0)",
    );
    await app.waitFor(
      "!!document.querySelector('button[aria-label=\"Delete macro Working directory\"]')",
    );
    await click("Delete macro Working directory");
    await app.waitFor(
      "window.catamorphicDesktop.getPrefs().then(p=>!p.terminalMacros.some(m=>m.name==='Working directory'))",
    );
  });
  it("Escape in a floating page returns to the anchor and preserves the page draft", async () => {
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').click()",
    );
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').dispatchEvent(new MouseEvent('click',{bubbles:true,altKey:true}))",
    );
    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    const guest = await app.connectToFrame(`${origin}/anchor`);
    const identity = await guest.eval<string>("window.pageIdentity");
    await guest.eval(
      "document.querySelector('#draft').value='Escape preserves me'",
    );
    await run(
      "const view=$('[data-floating-surface] webview');view.focus();return view.sendInputEvent({type:'keyDown',keyCode:'Escape'})",
    );
    await app.waitFor(`!${floating}`);
    expect(
      await guest.eval(
        "({identity:window.pageIdentity,draft:document.querySelector('#draft').value})",
      ),
    ).toEqual({ identity, draft: "Escape preserves me" });
    guest.close();
  });
  it("rebinds and disables floating dismissal in real browser input", async () => {
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').click()",
    );
    await bindings({ "dismiss-floating": "Ctrl+Alt+H" });
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').dispatchEvent(new MouseEvent('click',{bubbles:true,altKey:true}))",
    );
    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    const send = (keyCode: string, modifiers: string[] = []) =>
      run(
        `const view=$('[data-floating-surface] webview');view.focus();return view.sendInputEvent({type:'keyDown',keyCode:${JSON.stringify(keyCode)},modifiers:${JSON.stringify(modifiers)}})`,
      );
    await send("Escape");
    expect(await app.eval(`!!${floating}`)).toBe(true);
    await send("H", ["control", "alt"]);
    await app.waitFor(`!${floating}`);
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').click()",
    );
    await bindings({ "dismiss-floating": "" });
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').dispatchEvent(new MouseEvent('click',{bubbles:true,altKey:true}))",
    );
    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    await send("Escape");
    await send("H", ["control", "alt"]);
    expect(await app.eval(`!!${floating}`)).toBe(true);
    // Button remains available even when keyboard dismissal is disabled.
    await click("Hide floating panel");
    await app.waitFor(`!${floating}`);
    await bindings({ "dismiss-floating": "Escape" });
  });
  it("shares resource menu labels and keeps Cmd-click distinct from Cmd+Shift-click", async () => {
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').click()",
    );
    await key("f", { metaKey: true, altKey: true });
    expect(await app.eval(`!!${floating}`)).toBe(false);
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:200}))",
    );
    await app.waitFor(
      "document.querySelectorAll('[data-sidebar-menu] [role=menuitem]').length===7",
    );
    expect(
      await run(
        "return [...document.querySelectorAll('[data-sidebar-menu] [role=menuitem]')].map(el=>el.textContent.trim())",
      ),
    ).toEqual([
      "Open here",
      "Open in new tab",
      "Open to the side",
      "Open floating",
      "Pin tab",
      "Close tab",
      "Close all tabs",
    ]);
    await run(
      "[...document.querySelectorAll('[data-sidebar-menu] [role=menuitem]')].find(el=>el.textContent.trim()==='Open floating').click()",
    );
    await app.waitFor(`!!${floating}?.querySelector('webview')`);
    await click("Open as full tab");
    await app.waitFor(`!${floating}`);
    const guest = await app.connectToFrame(`${origin}/anchor`);
    const count = await run<number>(
      "return document.querySelectorAll('webview').length",
    );
    await guest.eval(
      "document.querySelector('#preview').dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,metaKey:/Mac/.test(navigator.platform),ctrlKey:!/Mac/.test(navigator.platform)}))",
    );
    await app.waitFor(
      `document.querySelectorAll('webview').length===${count + 1}`,
    );
    expect(
      await app.eval("!!document.querySelector('[data-split-divider]')"),
    ).toBe(false);
    await run(
      "[...document.querySelectorAll('aside [data-point-key^=\"browser:\"]')].find(e=>e.textContent.includes('Anchor page')).querySelector('button').click()",
    );
    await guest.eval(
      "document.querySelector('#preview').dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,metaKey:/Mac/.test(navigator.platform),ctrlKey:!/Mac/.test(navigator.platform),shiftKey:true}))",
    );
    await app.waitFor("!!document.querySelector('[data-split-divider]')");
    expect(await guest.eval("location.href")).toBe(`${origin}/anchor`);
    guest.close();
  });
  it("reuses a clean floating editor in place when opening another sidebar file", async () => {
    const root = await app.eval<string>(
      `(async()=>{const api=window.catamorphicDesktop;const {url}=await api.getServerState();const {items}=await fetch(url+'/api/projects').then(r=>r.json());return api.projectRoot(items.find(p=>p.name==='Floating workspace').id)})()`,
    );
    fs.writeFileSync(
      path.join(root, "placement-one.ts"),
      "export const one = 1;\n",
    );
    fs.writeFileSync(
      path.join(root, "placement-two.ts"),
      "export const two = 2;\n",
    );
    // The fixture writes outside the app; reload to refresh its file inventory.
    await app.reload();
    await waitForProjectWorkspace({ app, name: "Floating workspace" });
    // The widget wrapper can precede its header. Wait for the actual control
    // in the restored workspace so opening Files cannot silently do nothing.
    const filesHeader =
      "document.querySelector('[data-workspace-visible=true] [data-sidebar-section=files] button[aria-expanded]')";
    await app.waitFor(
      `!!${filesHeader} && !${filesHeader}.closest('[inert]') && ${filesHeader}.checkVisibility()`,
      { label: "restored Files header ready" },
    );
    await run(
      "const toggle=$('[data-sidebar-section=files] button[aria-expanded]');if(toggle.getAttribute('aria-expanded')==='false')toggle.click()",
    );
    await app.waitFor(
      `${filesHeader}?.getAttribute('aria-expanded') === 'true'`,
      {
        label: "Files section expanded",
      },
    );
    await app.waitFor(
      "!!document.querySelector('[data-workspace-visible=true] [data-sidebar-section=files] [data-sidebar-item-id=\"placement-one.ts\"] [data-tree-primary]')",
    );
    await run(
      "$('[data-sidebar-section=files] [data-sidebar-item-id=\"placement-one.ts\"] [data-tree-primary]').dispatchEvent(new MouseEvent('click',{bubbles:true,altKey:true}))",
    );
    await app.waitFor(`!!${floating}?.querySelector('.monaco-editor')`);
    await app.waitFor(
      `!!${floating}?.querySelector('.view-lines')?.textContent.replace(/\\s/g,'').includes('exportconstone')`,
    );
    const identity = await app.eval<string>(
      `${floating}.getAttribute('data-floating-surface')`,
    );
    await run(
      "$('[data-sidebar-section=files] [data-sidebar-item-id=\"placement-two.ts\"] [data-tree-primary]').click()",
    );
    await app.waitFor(
      `!!${floating}?.querySelector('.view-lines')?.textContent.replace(/\\s/g,'').includes('exportconsttwo')`,
    );
    expect(
      await app.eval(`${floating}.getAttribute('data-floating-surface')`),
    ).toBe(identity);
    await run(
      "return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{ $('[data-floating-surface] .monaco-editor [role=textbox]').focus(); resolve(true) })))",
    );
    await app.insertText("// floating edit\n");
    await app.waitFor(
      "!!document.querySelector('[data-floating-surface] [data-testid=editor-save]')",
    );
    expect(
      await run(
        "const save=$('[data-floating-surface] [data-testid=editor-save]');const rect=save.getBoundingClientRect();return save.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2))",
      ),
    ).toBe(true);
    await click("Open as full tab");
    await app.waitFor(`!${floating}`);
    expect(
      await run(
        "const save=$('[data-workspace-slot=full] [data-testid=editor-save]');const rect=save.getBoundingClientRect();return save.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2))",
      ),
    ).toBe(true);
    await run(
      "$('[data-workspace-slot=full] [data-testid=editor-save]').click()",
    );
    await app.waitFor(
      "!document.querySelector('[data-workspace-slot=full] [data-testid=editor-save][data-unsaved]')",
    );
    expect(
      fs.readFileSync(path.join(root, "placement-two.ts"), "utf8"),
    ).toContain("// floating edit");
  });
});
