import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  type AppHandle,
  createProjectWorkspace,
  launchApp,
} from "./harness.js";
import { writeSidebarSections } from "./sidebar-config.js";

let app: AppHandle;
const section =
  '[data-workspace-visible="true"] [data-sidebar-section="files"]';
const viewport = `document.querySelector('${section} [data-tree-viewport]')`;
const row = (index: number) =>
  `${viewport}.querySelector('[data-tree-id="item-${String(index).padStart(2, "0")}.txt"]')`;
const artifacts = process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR;
const sample = `(()=>{
  const view=${viewport},ring=view.querySelector('[data-tree-focus]');
  const active=document.activeElement?.closest('[data-tree-id]');
  const panel=view.closest('.sidebar-tab-panel');
  return {top:view.scrollTop,panel:panel.scrollTop,ring:ring?.getBoundingClientRect().top??null,row:active?.getBoundingClientRect().top??null,id:active?.dataset.treeId??null};
})()`;
type Frame = {
  at: number;
  top: number;
  panel: number;
  ring: number;
  row: number;
  id: string;
};
const settle = () =>
  app.waitFor(
    `!${viewport}.hasAttribute('data-tree-revealing') && ${viewport}.getAnimations({subtree:true}).every(a=>a.playState!=='running'||a.effect?.getTiming().iterations===Infinity)`,
  );
const ready = (height: number, outerScroll = false) =>
  app.waitFor(
    `(() => {
  const view=${viewport},panel=view?.closest('.sidebar-tab-panel');
  return !!view?.closest('[data-workspace-ready]') &&
    !!view.querySelector('[data-tree-id="item-00.txt"]') &&
    view.style.height===${JSON.stringify(String(height))}+'px' && view.clientHeight===${height} &&
    !!panel && (!${outerScroll} || (view.scrollHeight<=view.clientHeight && panel.scrollHeight>panel.clientHeight)) &&
    panel.getAnimations({subtree:true}).every(a=>a.playState!=='running'||a.effect?.getTiming().iterations===Infinity);
})()`,
    {
      label: `ready ${height}px Files list${outerScroll ? " inside a scrollable panel" : ""}`,
    },
  );
const place = async (index: number) => {
  await app.eval(`${viewport}.scrollTop=0`);
  await app.waitFor(`!!${row(0)}`);
  await app.eval(`${row(0)}.focus({preventScroll:true,focusVisible:true})`);
  await app.press("Home");
  for (let i = 0; i < index; i++) await app.press("ArrowDown");
  await settle();
  expect(await app.eval("document.activeElement?.dataset.treeId")).toBe(
    `item-${String(index).padStart(2, "0")}.txt`,
  );
};
const observe = () =>
  app.eval(`window.__arrowFrames=[{at:performance.now(),...${sample}}];window.__arrowDone=new Promise(resolve=>{
  // Start at the renderer's input edge, not before a host/CDP round trip.
  window.addEventListener('keydown',()=>{
    const start=performance.now();const frame=()=>{window.__arrowFrames.push({at:performance.now(),...${sample}});if(performance.now()-start<400)requestAnimationFrame(frame);else resolve(window.__arrowFrames)};requestAnimationFrame(frame);
  },{once:true,capture:true});
});true`);
const frames = () => app.eval<Frame[]>("window.__arrowDone");
const visible = () =>
  app.eval<boolean>(`(()=>{
  const view=${viewport},panel=view.closest('.sidebar-tab-panel'),row=document.activeElement;
  const box=row.getBoundingClientRect(),inner=view.getBoundingClientRect(),outer=panel.getBoundingClientRect();
  return box.top>=Math.max(inner.top,outer.top)-1&&box.bottom<=Math.min(inner.bottom,outer.bottom)+1;
})()`);

beforeAll(async () => {
  app = await launchApp();
  await app.waitFor(`!!document.querySelector('[data-sidebar="left"]')`);
  const root = path.join(app.userDataDir, "arrow-list");
  fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 40; i++)
    fs.writeFileSync(
      path.join(root, `item-${String(i).padStart(2, "0")}.txt`),
      `Fixture ${i}\n`,
    );
  await createProjectWorkspace({
    app,
    name: "Sidebar arrow motion",
    rootPath: root,
    importExisting: true,
  });
  await writeSidebarSections(app, [
    { id: "files", source: "work:files", height: 196, collapsed: false },
  ]);
  await app.reload();
  await ready(196);
  await app.eval("window.catamorphicDesktop.devWindow('fitSize',1100,850)");
  await app.waitFor(
    `document.getAnimations().every(a=>a.playState!=='running'||a.effect?.getTiming().iterations===Infinity)`,
  );
});
afterAll(async () => {
  try {
    expect(app?.getRendererErrors() ?? []).toEqual([]);
  } finally {
    await app?.stop();
  }
});

it("reveals the next row progressively while its ring reaches the lower edge", async () => {
  const edge = await app.eval<number>(
    `(()=>{const view=${viewport};return Math.floor((view.clientHeight-(parseFloat(getComputedStyle(view).scrollPaddingBottom)||0))/28)-1})()`,
  );
  await place(edge);
  const before = await app.eval<{ top: number; ring: number }>(sample);
  const captured: { file: string; at: number }[] = [];
  const schema = z.object({
    data: z.string(),
    sessionId: z.number(),
    metadata: z.object({ timestamp: z.number() }),
  });
  const unsubscribe = app.onCdpEvent("Page.screencastFrame", (value) => {
    const frame = schema.parse(value);
    if (artifacts) {
      const file = `arrow-edge-${String(captured.length).padStart(4, "0")}.png`;
      fs.writeFileSync(
        path.join(artifacts, file),
        Buffer.from(frame.data, "base64"),
      );
      captured.push({ file, at: frame.metadata.timestamp });
    }
    void app.cdp("Page.screencastFrameAck", { sessionId: frame.sessionId });
  });
  await app.cdp("Page.startScreencast", { format: "png", everyNthFrame: 2 });
  let movement: Frame[] = [];
  try {
    await observe();
    // The recorder stays armed even if delivery takes longer than the
    // complete motion. Its 400ms observation still begins with the key.
    await app.eval("new Promise(resolve=>setTimeout(resolve,600))");
    await app.press("ArrowDown");
    movement = await frames();
  } finally {
    await app.cdp("Page.stopScreencast");
    unsubscribe();
  }
  if (artifacts) {
    fs.writeFileSync(
      path.join(artifacts, "arrow-edge-frames.json"),
      JSON.stringify(captured),
    );
    fs.writeFileSync(
      path.join(artifacts, "arrow-edge-motion.json"),
      JSON.stringify(movement),
    );
    await app.screenshot(path.join(artifacts, "arrow-edge-settled.png"));
  }
  const last = movement.at(-1);
  expect(last).toBeDefined();
  if (!last) throw Error("No captured motion");
  expect(last.top).toBeGreaterThan(before.top);
  expect(
    movement.some((frame) => frame.top > before.top && frame.top < last.top),
  ).toBe(true);
  expect(
    Math.min(...movement.map((frame) => frame.ring)),
  ).toBeGreaterThanOrEqual(before.ring - 1);
  expect(Math.abs(last.ring - last.row)).toBeLessThan(1);
});

it("retargets repeated arrows and reversals, and yields to manual scrolling", async () => {
  await place(4);
  for (let i = 0; i < 14; i++) await app.press("ArrowDown");
  for (let i = 0; i < 3; i++) await app.press("ArrowUp");
  await settle();
  const state = await app.eval<{ id: string; ring: number; row: number }>(
    sample,
  );
  expect(state.id).toBe("item-15.txt");
  expect(Math.abs(state.ring - state.row)).toBeLessThan(1);
  await app.press("ArrowDown");
  await app.cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: 100,
    y: 350,
    deltaX: 0,
    deltaY: -70,
  });
  await app.waitFor(`!${viewport}.hasAttribute('data-tree-revealing')`);
  await app.eval(`${viewport}.scrollTop=0`);
  await app.eval("new Promise(r=>setTimeout(r,250))");
  expect(await app.eval(`${viewport}.scrollTop`)).toBe(0);
});

it("follows the ring at the upper edge and when only the outer panel scrolls", async () => {
  await place(12);
  // Put the focused row just below the upper fade, with room to scroll up.
  await app.eval(
    `(()=>{const view=${viewport};view.scrollTop=12*28-(parseFloat(getComputedStyle(view).scrollPaddingTop)||0)})()`,
  );
  const before = await app.eval<{ top: number; ring: number }>(sample);
  await observe();
  await app.press("ArrowUp");
  const up = await frames();
  const last = up.at(-1);
  if (!last) throw Error("No upward frames");
  expect(last.top).toBeLessThan(before.top);
  expect(
    up.some((frame) => frame.top < before.top && frame.top > last.top),
  ).toBe(true);
  expect(Math.max(...up.map((frame) => frame.ring))).toBeLessThanOrEqual(
    before.ring + 1,
  );
  expect(Math.abs(last.ring - last.row)).toBeLessThan(1);
  // The list fits its rows; this time its containing panel is the scroller.
  await writeSidebarSections(app, [
    { id: "files", source: "work:files", height: 1120, collapsed: false },
  ]);
  await app.reload();
  // Where the list and what is above it were, frame by frame, from here to
  // the press: kept with the diagnostics, and in the error of a list that
  // is not where it was measured.
  await app.eval(`(()=>{
    const trace=[];window.__arrowOuter=trace;let last='';const since=performance.now();
    window.__arrowMark=(what)=>trace.push({ms:Math.round(performance.now()-since),mark:what});
    const frame=()=>{
      if(window.__arrowOuter!==trace)return;
      const view=${viewport},own=document.querySelector('${section}'),panel=view?.closest('.sidebar-tab-panel');
      if(view&&own&&panel){
        const skeleton=own.querySelector('.sidebar-skeleton')?.closest('[data-collapsible]');
        const state={top:Math.round(view.getBoundingClientRect().top*100)/100,height:view.clientHeight,rows:view.querySelectorAll('[data-tree-id]').length,
          skeleton:skeleton?skeleton.dataset.collapsible+' '+Math.round(skeleton.getBoundingClientRect().height):null,
          alert:own.querySelector('[role="alert"]')?.textContent??null,panel:panel.scrollTop,
          moving:panel.getAnimations({subtree:true}).filter(a=>a.playState==='running'&&a.effect?.getTiming().iterations!==Infinity).length};
        const key=JSON.stringify(state);
        if(key!==last){last=key;trace.push({ms:Math.round(performance.now()-since),...state});if(trace.length>240)trace.splice(0,trace.length-240);}
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);return true;
  })()`);
  const mark = (what: string) =>
    app.eval(`window.__arrowMark(${JSON.stringify(what)});true`);
  await ready(1120, true);
  await mark("ready");
  await place(0);
  await app.eval(`${viewport}.closest('.sidebar-tab-panel').scrollTop=0`);
  try {
    // The last row clear of the panel's faded lower edge, with the section
    // nudged down so the row after it crosses that edge by half a row. A
    // row picked by rounding alone could cross it by a fraction of a pixel
    // in some window sizes (the macOS runner's), which scrolls nothing.
    //
    // Measured where the list rests: the same reading twice, a moment
    // apart, with nothing in the panel moving. One reading was taken once
    // with the list 74 px below its place (Linux CI: row 16 chosen where
    // the resting list gives 18), so by the press the next row fitted and
    // the panel had nothing to scroll.
    const geometry = `(()=>{const view=${viewport},panel=view.closest('.sidebar-tab-panel'),section=document.querySelector('${section}'),padding=parseFloat(getComputedStyle(panel).scrollPaddingBottom)||0;
        const bound=panel.getBoundingClientRect().top+panel.clientTop+panel.clientHeight-padding;
        // Where the list starts without the nudge.
        const top=view.getBoundingClientRect().top-(parseFloat(section.style.marginTop)||0);
        let edge=Math.floor((bound-top)/28)-1,shift=bound+14-(top+(edge+2)*28);
        if(shift<0){edge-=1;shift+=28}
        return {edge,shift,top,bound}})()`;
    const outerState = `(()=>{const view=${viewport},panel=view.closest('.sidebar-tab-panel'),section=document.querySelector('${section}');
        return {measured:window.__arrowEdge??null,now:${geometry},nudge:section.style.marginTop,active:document.activeElement?.dataset?.treeId??null,
          trace:(window.__arrowOuter??[]).slice(-40)}})()`;
    await app.eval("window.__arrowEdge=undefined;true");
    const { edge } = await app.waitFor<{ edge: number }>(
      `(()=>{const now=${geometry},last=window.__arrowEdge;window.__arrowEdge=now;
        const view=${viewport},panel=view.closest('.sidebar-tab-panel');
        document.querySelector('${section}').style.marginTop=now.shift+'px';
        const still=panel.getAnimations({subtree:true}).every(a=>a.playState!=='running'||a.effect?.getTiming().iterations===Infinity);
        return still&&!!last&&last.edge===now.edge&&Math.abs(last.top-now.top)<0.5&&Math.abs(last.bound-now.bound)<0.5&&now})()`,
      { label: "the list at rest in its panel", explain: outerState },
    );
    await mark(`edge ${edge}`);
    for (let i = 0; i < edge; i++) await app.press("ArrowDown");
    await settle();
    expect(await app.eval("document.activeElement?.dataset.treeId")).toBe(
      `item-${String(edge).padStart(2, "0")}.txt`,
    );
    // What the press needs: the next row half across the panel's edge now,
    // not when it was measured.
    await app.waitFor(
      `(()=>{const view=${viewport},panel=view.closest('.sidebar-tab-panel'),padding=parseFloat(getComputedStyle(panel).scrollPaddingBottom)||0;
        const bound=panel.getBoundingClientRect().top+panel.clientTop+panel.clientHeight-padding,next=${row(edge + 1)};
        return !!next&&Math.abs(next.getBoundingClientRect().bottom-bound-14)<1})()`,
      {
        label: "the next row half across the panel's lower edge",
        explain: outerState,
      },
    );
    await mark("press");
    if (artifacts)
      fs.writeFileSync(
        path.join(artifacts, "sidebar-arrow-outer.json"),
        JSON.stringify(
          // Taking it ends the recording.
          await app.eval(
            "(()=>{const trace=window.__arrowOuter;window.__arrowOuter=undefined;return trace})()",
          ),
          null,
          2,
        ),
      );
    const start = await app.eval<{ panel: number; ring: number }>(sample);
    await observe();
    await app.press("ArrowDown");
    const outer = await frames();
    const end = outer.at(-1);
    if (!end) throw Error("No panel frames");
    expect(end.panel, JSON.stringify({ edge, start, outer })).toBeGreaterThan(
      start.panel,
    );
    expect(
      outer.some(
        (frame) => frame.panel > start.panel && frame.panel < end.panel,
      ),
    ).toBe(true);
    expect(
      Math.min(...outer.map((frame) => frame.ring)),
    ).toBeGreaterThanOrEqual(start.ring - 1);
    expect(Math.abs(end.ring - end.row)).toBeLessThan(1);
  } finally {
    await writeSidebarSections(app, [
      { id: "files", source: "work:files", height: 196, collapsed: false },
    ]);
    await app.reload();
    await ready(196);
  }
});

it("keeps immediate focus for a jump beyond the virtual window", async () => {
  await place(0);
  await app.press("End");
  expect(await app.eval(`document.activeElement===${row(39)}`)).toBe(true);
  await settle();
  const state = await app.eval<{ top: number; ring: number; row: number }>(
    sample,
  );
  expect(state.top).toBeGreaterThan(800);
  expect(Math.abs(state.ring - state.row)).toBeLessThan(1);
  expect(await visible()).toBe(true);
  await app.press("PageUp");
  expect(await app.eval(`document.activeElement===${row(32)}`)).toBe(true);
  await settle();
  expect(await visible()).toBe(true);
});

it("coordinates nested scrollports without moving their clipping frames", async () => {
  await place(0);
  await app.eval(
    `(()=>{const view=${viewport},panel=view.closest('.sidebar-tab-panel'),section=document.querySelector('${section}');section.style.marginTop=Math.max(0,panel.getBoundingClientRect().bottom-view.getBoundingClientRect().bottom+56)+'px';panel.scrollTop=0})()`,
  );
  try {
    await place(5);
    const before = await app.eval<{ top: number; panel: number }>(sample);
    await observe();
    await app.press("ArrowDown");
    const movement = await frames();
    const last = movement.at(-1);
    if (!last) throw Error("No nested frames");
    expect(last.top).toBeGreaterThan(before.top);
    expect(last.panel).toBeGreaterThan(before.panel);
    expect(
      movement.some((frame) => frame.top > before.top && frame.top < last.top),
    ).toBe(true);
    expect(await visible()).toBe(true);
    expect(
      await app.eval(
        `(()=>{for(let node=${viewport}.parentElement;node&&!node.classList.contains('sidebar-tab-panel');node=node.parentElement)if(/^(clip|hidden)$/.test(getComputedStyle(node).overflowY)&&node.scrollTop!==0)return false;return true})()`,
      ),
    ).toBe(true);
  } finally {
    await app.eval(
      `document.querySelector('${section}').style.marginTop='';${viewport}.closest('.sidebar-tab-panel').scrollTop=0`,
    );
  }
});

it("reveals immediately under reduced motion and handles jumps beyond overscan", async () => {
  await app.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  try {
    await place(4);
    await app.press("End");
    await app.waitFor(`document.activeElement===${row(39)}`);
    await settle();
    expect(
      await app.eval(`${viewport}.hasAttribute('data-tree-revealing')`),
    ).toBe(false);
    const state = await app.eval<{ ring: number; row: number }>(sample);
    expect(Math.abs(state.ring - state.row)).toBeLessThan(1);
    expect(await visible()).toBe(true);
    await app.press("PageUp");
    await app.waitFor(`document.activeElement?.dataset.treeId==='item-32.txt'`);
  } finally {
    await app.cdp("Emulation.setEmulatedMedia", { features: [] });
  }
});
