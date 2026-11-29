import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AppHandle,
  launchApp,
  NEW_TAB_INPUT,
  openProjectSwitcher,
  pageHoldsKeys,
  pagesStateJs,
  setReactValueJs,
  type WaitOptions,
  workspaceDomHelpersJs,
} from "./harness.js";
import { addSidebarSections, CHATS_SECTION } from "./sidebar-config.js";

let app: AppHandle;
let folderId: string;
const helpers = `${setReactValueJs} ${workspaceDomHelpersJs} const button = text => $$('button').find(b => !b.closest('[inert]') && b.textContent.trim() === text);`;
const run = <T>(body: string) =>
  app.eval<T>(`(() => { ${helpers} ${body} })()`);
const wait = (body: string, opts?: WaitOptions) =>
  app.waitFor(`(() => { ${helpers} return (${body}); })()`, opts);
/** Who has the keys, for a wait on focus that timed out. */
const focusState = `(() => { const active = document.activeElement; return JSON.stringify({
  windowHasFocus: document.hasFocus(),
  active: active && [active.tagName, active.getAttribute('aria-label'), active.getAttribute('data-composer-input') !== null ? 'composer: ' + active.textContent : null],
  composers: [...document.querySelectorAll('[data-composer-input]')].map((el) => el.textContent),
  pages: ${pagesStateJs},
}); })()`;
/**
 * Drives the shared tree drag model the way a pointer would: dragstart on
 * the source, then dragover and drop on the target at a point inside it.
 * `at` picks the drop slot: the middle of a folder row means inside, the
 * top edge of a row means before it.
 */
async function drop(
  source: string,
  target: string,
  at: "center" | "top" = "center",
) {
  await app.eval(
    `(()=>{${helpers} window.__bookmarkDrag=new DataTransfer();$(${JSON.stringify(source)}).dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:window.__bookmarkDrag}))})()`,
  );
  await wait(`!!$(${JSON.stringify(target)})`);
  await app.eval(
    `(()=>{${helpers} const target=$(${JSON.stringify(target)});const r=target.getBoundingClientRect();const init={bubbles:true,cancelable:true,dataTransfer:window.__bookmarkDrag,clientX:r.left+Math.min(24,r.width/2),clientY:${at === "top" ? "r.top+2" : "r.top+r.height/2"}};for(const type of ['dragover','drop'])target.dispatchEvent(new DragEvent(type,init));document.dispatchEvent(new DragEvent('dragend',{bubbles:true}));delete window.__bookmarkDrag})()`,
  );
}
const bookmarks = () =>
  app.eval<{
    project: { bookmarks: { id: string; url: string; folderId?: string }[] };
    pinned: { bookmarks: { id: string; url: string }[] };
  }>("window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope)");

beforeAll(async () => {
  app = await launchApp();
  await openProjectSwitcher(app);
  await wait("[...$$('button')].some(b=>b.textContent.trim()==='New project')");
  await run("button('New project').click()");
  await wait("!!$('[data-testid=project-name-input]')");
  await run(
    "setReactValue($('[data-testid=project-name-input]'),'Pinning workspace')",
  );
  await wait("!$('[data-testid=project-submit]').disabled");
  await run("$('[data-testid=project-submit]').click()");
  await wait(`!!$(${JSON.stringify(NEW_TAB_INPUT)})`);
  await wait(
    "$('[aria-label=\"Switch project\"]')?.textContent.includes('Pinning workspace')",
  );
  // Bind bookmarks to the visible project after its selection persists.
  await wait(
    "window.catamorphicDesktop.getPrefs().then(prefs=>prefs.lastProjectId===$('[data-workspace-visible=true]')?.dataset.projectRuntime)",
  );
  folderId = await app.eval(
    "(async()=>{const api=window.catamorphicDesktop;await api.setPrefs({tabPlacement:'sidebar',headerPlacement:'sidebar'});window.__bookmarkScope={profileId:await api.windowProfile(),projectId:(await api.getPrefs()).lastProjectId};return (await api.bookmarksAddFolder({...window.__bookmarkScope,label:'Research'})).id})()",
  );
  // Chats as a list, so a chat row can be dragged as well as a tab row.
  await addSidebarSections(app, [CHATS_SECTION]);
});
afterAll(async () => {
  await app?.stop();
});

describe("drag tabs and chats into bookmarks", () => {
  it("pins the dragged browser page into a folder", async () => {
    await run(
      `const input=$(${JSON.stringify(NEW_TAB_INPUT)});input.focus();setReactValue(input,'https://example.test/reference')`,
    );
    await wait(
      "document.activeElement?.matches('textarea[aria-label=\"Search commands, pages, and more\"]') && document.activeElement.closest('[role=dialog]').querySelector('[data-item-id=web]')?.getAttribute('aria-selected')==='true'",
    );
    await app.press("Enter");
    await wait("!!$('aside [data-point-key^=\"browser:\"]')");
    // A page opened from the address bar takes the keys once it is ready,
    // however long its load takes (browser-screen's focusPage), and yields
    // only to a person's key or press. The next test opens a chat and
    // focuses its composer from script, which is neither: a page still on
    // its way took the keys from that composer afterwards, and the wait
    // before the test's Enter never came true (macOS CI; 9 of 30 runs in a
    // loaded Linux desktop). The page has them before anything else runs.
    // Its address is a made-up host, which is ready once its lookup has
    // failed: the harness has Chromium answer that itself (MADE_UP_HOSTS),
    // so the wait is not the runner's resolver's to keep.
    await pageHoldsKeys(app, { explain: focusState });
    await drop(
      'aside [data-point-key^="browser:"]',
      `[data-tree-id="${folderId}"]`,
    );
    await wait(
      "window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope).then(d=>d.project.bookmarks.length===1)",
    );
    expect((await bookmarks()).project.bookmarks[0]).toMatchObject({
      url: "https://example.test/reference",
      folderId,
    });
    expect(
      await run("return !!$('aside [data-point-key^=\"browser:\"]')"),
    ).toBe(true);
  });
  it("pins a saved chat and reopens the same conversation after its tab closes", async () => {
    await run(
      "$('[data-sidebar-section=chats] button[aria-label=\"New chat\"]').click()",
    );
    await wait("!!$('[data-composer-input]')");
    await run(
      "setReactValue($('[data-composer-input]'),'remember this pinned conversation');$('[data-composer-input]').focus()",
    );
    // The native Enter goes to the focused element: the composer with the text.
    await wait(
      "document.hasFocus() && document.activeElement?.matches('[data-composer-input]') && document.activeElement.textContent.includes('remember this pinned conversation')",
      { label: "the composer with the text has the keys", explain: focusState },
    );
    await app.press("Enter");
    await wait("!!$('aside [data-session-id]')");
    const sessionId = await run<string>(
      "return $('aside [data-session-id]').dataset.sessionId",
    );
    // An empty Pinned section stays hidden through a drag (a drag never adds
    // space to the sidebar): the first pin is a bookmark's "Pin across
    // projects".
    await drop("aside [data-session-id]", `[data-tree-id="${folderId}"]`);
    await app.waitFor(
      "window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope).then(d=>d.project.bookmarks.some(b=>b.url.startsWith('catamorphic://chat')))",
    );
    await app.eval(
      "(async()=>{const d=await window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope);const b=d.project.bookmarks.find(b=>b.url.startsWith('catamorphic://chat'));await window.catamorphicDesktop.bookmarksPin({...window.__bookmarkScope,id:b.id})})()",
    );
    await app.waitFor(
      "window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope).then(d=>d.pinned.bookmarks.length===1)",
    );
    const pinned = (await bookmarks()).pinned.bookmarks[0];
    if (!pinned) throw new Error("The chat was not pinned");
    expect(new URL(pinned.url).searchParams.get("session")).toBe(sessionId);
    await app.eval(
      `window.catamorphicDesktop.bookmarksUpdate({...window.__bookmarkScope,scope:'pinned',id:${JSON.stringify(pinned.id)},label:'Saved conversation'})`,
    );
    await wait(
      "!!$('[data-drop-zone=pinned] button[aria-label=\"Saved conversation\"]') || [...$$('[data-drop-zone=pinned] button')].some(b=>b.textContent.trim()==='Saved conversation')",
    );
    await run(
      "$('[data-drop-zone=pinned] [data-point-key=\"sidebar:Saved conversation\"] button').click()",
    );
    await wait("!!$('aside [data-point-key^=\"chat:\"]')");
    await run(
      '$(\'aside [data-point-key^="chat:"] button[aria-label^="Close"]\').click()',
    );
    await wait("!$('aside [data-point-key^=\"chat:\"]')");
    await run(
      "$('[data-drop-zone=pinned] [data-point-key=\"sidebar:Saved conversation\"] button').click()",
    );
    await wait(
      "!!$('aside [data-point-key^=\"chat:\"]') && document.body.textContent.includes('remember this pinned conversation')",
    );
    await drop(
      "[data-drop-zone=pinned] li[draggable]",
      `[data-tree-id="${folderId}"]`,
    );
    await wait(
      "window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope).then(d=>d.pinned.bookmarks.length===0 && d.project.bookmarks.length===2)",
    );
    expect(
      (await bookmarks()).project.bookmarks.find((b) => b.id === pinned.id),
    ).toMatchObject({ url: pinned.url, folderId });
  });
  it("reorders bookmarks within a section and moves one into a folder by dragging", async () => {
    const ids = await app.eval<string[]>(
      `(async()=>{const api=window.catamorphicDesktop;const out=[];for(const name of ['One','Two','Three'])out.push((await api.bookmarksAdd({...window.__bookmarkScope,label:name,url:'https://order.test/'+name})).id);return out})()`,
    );
    await wait(`!!$('[data-tree-id="${ids[2]}"]')`);
    // Three before One: the top edge of One's row is the "before" slot.
    await drop(
      `[data-tree-id="${ids[2]}"]`,
      `[data-tree-id="${ids[0]}"]`,
      "top",
    );
    await wait(
      `window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope).then(d=>d.project.bookmarks.filter(b=>!b.folderId).map(b=>b.label).join()==='Three,One,Two')`,
    );
    // Two into the Research folder: the middle of a folder row is "inside".
    await drop(`[data-tree-id="${ids[1]}"]`, `[data-tree-id="${folderId}"]`);
    await wait(
      `window.catamorphicDesktop.bookmarksGet(window.__bookmarkScope).then(d=>d.project.bookmarks.find(b=>b.label==='Two')?.folderId===${JSON.stringify(folderId)})`,
    );
    expect(app.getRendererErrors()).toEqual([]);
  });
  it("nests a tab dropped on a chat under it, and takes it out again", async () => {
    const page = '[data-tree-id^="browser:"]';
    const chat = '[data-tree-id^="chat:"]';
    await app.waitFor(
      `!!document.querySelector('${page}[aria-level="1"]') && !!document.querySelector('${chat}')`,
    );
    // The middle of a chat with nothing under it yet is "inside".
    await drop(page, chat);
    await app.waitFor(
      `!!document.querySelector('${page}[aria-level="2"]') && document.querySelector('${chat}').getAttribute('aria-expanded')==='true'`,
    );
    // The top edge of the chat's row puts it back among the top tabs.
    await drop(page, chat, "top");
    await app.waitFor(`!!document.querySelector('${page}[aria-level="1"]')`);
    expect(app.getRendererErrors()).toEqual([]);
  });
  it("nests a tab dropped on a chat's tab in the top strip, and takes it out at the strip's end", async () => {
    await app.eval("window.catamorphicDesktop.setPrefs({tabPlacement:'top'})");
    const strip =
      '[data-workspace-visible="true"] [data-tab-orientation="horizontal"]';
    const page = `${strip} [data-point-key^="browser:"]`;
    const chat = `${strip} [data-point-key^="chat:"]`;
    await app.waitFor(
      `!!document.querySelector('${page}') && !!document.querySelector('${chat}')`,
    );
    /**
     * Drag the page tab and drop it on `target`, `x` of the way across, once
     * the strip knows a tab is being dragged.
     */
    const dragPage = async (target: string, x: number) => {
      await app.eval(
        `(()=>{window.__stripDrag=new DataTransfer();document.querySelector('${page}').dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:window.__stripDrag}))})()`,
      );
      await app.waitFor(
        `document.querySelector('${strip}').hasAttribute('data-tab-dragging')`,
      );
      await app.eval(
        `(()=>{const target=document.querySelector('${target}');const r=target.getBoundingClientRect();const init={bubbles:true,cancelable:true,dataTransfer:window.__stripDrag,clientX:r.left+r.width*${x},clientY:r.top+r.height/2};for(const type of ['dragover','drop'])target.dispatchEvent(new DragEvent(type,init));document.querySelector('${page}').dispatchEvent(new DragEvent('dragend',{bubbles:true}));delete window.__stripDrag})()`,
      );
    };
    // Past a chat tab's leading edge is inside it: the page joins its group.
    await app.waitFor(
      `!document.querySelector('${page} [data-tab-group-eyebrow]')`,
    );
    await dragPage(chat, 0.7);
    await app.waitFor(
      `!!document.querySelector('${page} [data-tab-group-eyebrow]') && !!document.querySelector('${chat} [data-tab-group-eyebrow]')`,
    );
    // The strip's end is among the top tabs: it leaves the chat.
    await dragPage(strip, 0.99);
    await app.waitFor(
      `!document.querySelector('${page} [data-tab-group-eyebrow]')`,
    );
    expect(app.getRendererErrors()).toEqual([]);
  });
});
