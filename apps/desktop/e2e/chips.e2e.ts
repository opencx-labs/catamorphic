import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AppHandle,
  createProjectWorkspace,
  focusWindow,
  launchApp,
  setReactValueJs,
  type WaitOptions,
  workspaceDomHelpersJs,
} from "./harness.js";

/**
 * The chips above a chat's composer (ADR 0239): recorded pull requests as
 * wide chips with their live state, chips an agent attaches on the fly,
 * folding past three lines, the keyboard path, a project's chips module,
 * and Customize chips. The fake agent calls the real workspace tools; pull
 * requests in acme/* on github.com stand where the e2e fixture says.
 */

let app: AppHandle;
let projectRoot: string;
let serial = 0;

const helpers = `${setReactValueJs}
${workspaceDomHelpersJs}
const dock = () => $$('section[aria-label]').find((el) => !el.closest('[inert]') && el.querySelector('[data-composer-input]'));
const composer = () => dock()?.querySelector('[data-composer-input]');
const rail = () => dock()?.querySelector('[data-testid="chip-rail"]');
const chip = (id) => rail()?.querySelector('[data-chip-root="' + CSS.escape(id) + '"]');
const shown = () => [...(rail()?.querySelectorAll('[data-testid="chip"]:not([data-hidden])') ?? [])];
const logs = () => $$('[role="log"]').map((el) => el.textContent).join('\\n');`;

const run = <T = unknown>(body: string) =>
  app.eval<T>(`(() => { ${helpers}\n${body} })()`);
const wait = <T = unknown>(body: string, opts?: WaitOptions) =>
  app.waitFor<T>(`(() => { ${helpers}\n${body} })()`, opts);
/**
 * What a wait that timed out says about the chat: how it is shown, what
 * holds the keys, and what is open over it.
 */
const chatState = `(() => { ${helpers}
  const name = (el) => !el ? null : el.tagName.toLowerCase() + (el.getAttribute('aria-label') ? '[' + el.getAttribute('aria-label') + ']' : '');
  const section = dock();
  return {
    chat: !section ? null : section.hasAttribute('data-chat-tab') ? 'tab' : section.hasAttribute('data-floating-chat') ? 'floating' : 'other',
    active: name(document.activeElement),
    windowHasFocus: document.hasFocus(),
    working: !!section?.querySelector('[aria-label="Stop the agent"]'),
    group: !!document.querySelector('[data-testid="chip-group-members"]:not([inert])'),
    palette: !!document.querySelector('[aria-hidden="false"] [data-palette="overlay"]'),
    menu: !!document.querySelector('[data-menu-shield]'),
    pages: document.querySelectorAll('webview').length,
  };
})()`;

/** A workspace tool the fake agent calls for real, and what it returned. */
async function tool(
  name: string,
  input: Record<string, unknown>,
  target: Pick<AppHandle, "eval" | "waitFor"> = app,
) {
  const evaluate = (body: string) => `(() => { ${helpers}\n${body} })()`;
  serial++;
  const prefix = `E2E result ${serial}: `;
  const prompt = `E2E workspace tool ${JSON.stringify({ name, input, serial })}`;
  await target.eval(
    evaluate(
      `setReactValue(composer(), ${JSON.stringify(prompt)}); composer().closest('form').requestSubmit(); return true;`,
    ),
  );
  const result = await target.waitFor<string>(
    evaluate(
      `const text = logs(); const start = text.lastIndexOf(${JSON.stringify(prefix)});
     return start < 0 ? false : text.slice(start + ${prefix.length}).split('E2E end')[0];`,
    ),
    { timeoutMs: 30_000, label: `${name} answered` },
  );
  return JSON.parse(result) as { metadata?: Record<string, unknown> };
}

const primary = async () =>
  (await app.eval<boolean>("/Mac/.test(navigator.platform)")) ? 4 : 2;

async function clickComposer() {
  await focusWindow(app);
  const hover = await run<{ x: number; y: number }>(
    `const r=dock().getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};`,
  );
  await app.movePointer(hover);
  const point = await wait<{ x: number; y: number }>(
    `const input=composer(),r=input.getBoundingClientRect(),point={x:r.left+r.width/2,y:r.top+r.height/2};
     return input.contains(document.elementFromPoint(point.x,point.y)) &&
       dock().getAnimations({subtree:true}).every(a=>a.playState!=='running'||a.effect?.getTiming().iterations===Infinity) ? point:false;`,
  );
  // Unlike DOM focus, this press makes a late webview focus handoff yield.
  await app.clickPointer(point);
  await wait(`return document.activeElement===composer();`);
}

beforeAll(async () => {
  app = await launchApp();
  await app.waitFor(`!!document.querySelector('[data-sidebar="left"]')`);
  projectRoot = path.join(app.userDataDir, "chips-project");
  await createProjectWorkspace({ app, name: "Chips", rootPath: projectRoot });
  await app.reload();
  await app.waitFor(`document.body?.innerText.includes('Chips')`);
  await app.eval(`window.catamorphicDesktop.devWindow('setSize',1200,850)`);
  await app.waitFor("!!document.querySelector('[data-workspace-ready]')", {
    label: "workspace ready for shortcuts",
  });
  // A floating chat, from the dock's + (Cmd+N over the starting New Tab
  // would open it in the tab).
  await wait(
    `const plus = $('[data-dock-rail] button[aria-label="New chat"]'); plus?.click(); return !!plus;`,
    { label: "the dock's +" },
  );
  await wait(`return !!composer();`, { label: "chat open" });
  // The chat's first message gives it a session, which chips belong to.
  await run(
    `setReactValue(composer(), 'hello chips'); composer().closest('form').requestSubmit(); return true;`,
  );
  await wait(`return logs().includes('You said: hello chips');`, {
    timeoutMs: 30_000,
    label: "first reply",
  });
}, 180_000);

afterAll(async () => {
  await app?.stop();
});

it("keeps a scrolled wait chip's exit visible outside the shrinking viewport", async () => {
  const chips = Array.from({ length: 24 }, (_, index) => ({
    id: `wait-${index}`,
    label: `Waiting for fixture ${index}`,
    icon: "Hourglass",
    wide: true,
  }));
  await tool("set_session_metadata", { key: "chips", value: chips });
  await wait(
    `return !!chip('wait-15') && !!rail().querySelector('[data-testid="chip-fold"]');`,
  );
  await run(
    `rail().querySelector('[data-testid="chip-fold"]').click();return true;`,
  );
  await wait(
    `return rail().dataset.unfolded === 'pointer' && !rail().getAnimations({subtree:true}).some(animation=>animation.playState==='running' && animation.effect?.getTiming().iterations!==Infinity);`,
  );
  await run(
    `const viewport=rail().querySelector('[data-testid="chip-viewport"]');viewport.scrollTop=chip('wait-15').offsetTop-viewport.clientHeight/2;return true;`,
  );
  await wait(
    `return rail().querySelector('[data-testid="chip-viewport"]').scrollTop>100;`,
  );
  await run(
    `chip('wait-15').querySelector('[data-chip-button="remove"]').focus();return true;`,
  );
  await wait(
    `return document.activeElement===chip('wait-15').querySelector('[data-chip-button="remove"]') && !rail().getAnimations({subtree:true}).some(animation=>animation.playState==='running' && animation.effect?.getTiming().iterations!==Infinity);`,
  );
  await app.eval(
    `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`,
  );
  await run(`
    const target=chip('wait-15'),viewport=rail().querySelector('[data-testid="chip-viewport"]');
    const before=target.getBoundingClientRect().top-rail().getBoundingClientRect().top;
    const baseline={top:before,scrollTop:viewport.scrollTop,transform:getComputedStyle(target).transform,animations:target.getAnimations().map(animation=>({id:animation.id,state:animation.playState,time:animation.currentTime}))};
    window.__waitChipExit=null;
    const observer=new MutationObserver(()=>{
      const ghost=[...rail().querySelectorAll('[data-testid="chip-exit"]')].find(node=>node.textContent.includes('Waiting for fixture 15'));
      if(!ghost)return;
      const animation=ghost.getAnimations()[0];if(!animation)return;
      const saved=animation.currentTime,state=animation.playState,duration=animation.effect.getComputedTiming().duration;
      animation.pause();
      animation.currentTime=0;
      const top=ghost.getBoundingClientRect().top-rail().getBoundingClientRect().top;
      const zero={top,scrollTop:viewport.scrollTop,transform:getComputedStyle(ghost).transform,time:animation.currentTime};
      animation.currentTime=duration/2;
      const opacity=Number(getComputedStyle(ghost).opacity);
      animation.currentTime=saved;
      if(state==='running')animation.play();
      else if(state==='finished')animation.finish();
      window.__waitChipExit={top,before,opacity,outside:!ghost.closest('[data-testid="chip-viewport"]'),inert:ghost.inert,diagnostics:{baseline,zero,delta:top-before,saved,state}};
      observer.disconnect();
    });observer.observe(rail(),{childList:true,subtree:true});return true;
  `);
  await app.press("Enter");
  const exit = await app.waitFor<{
    top: number;
    before: number;
    opacity: number;
    outside: boolean;
    inert: boolean;
  }>("window.__waitChipExit", { label: "scrolled wait chip exit" });
  expect(exit.outside).toBe(true);
  expect(exit.inert).toBe(true);
  expect(Math.abs(exit.top - exit.before), JSON.stringify(exit)).toBeLessThan(
    2,
  );
  expect(exit.opacity).toBeGreaterThan(0);
  expect(exit.opacity).toBeLessThan(1);
  await wait(`return !rail().querySelector('[data-testid="chip-exit"]');`);
  await tool("set_session_metadata", { key: "chips", value: [] });
  await wait(`return !chip('wait-0');`);
});

it("draws a recorded pull request as a wide chip that says where it stands", async () => {
  await tool("set_session_metadata", {
    key: "pull_requests",
    value: [
      {
        url: "https://github.com/acme/widgets/pull/4",
        number: 4,
        title: "Chips that say where work stands",
        state: "open",
      },
      {
        url: "https://git.invalid/acme/web/pull/12",
        number: 12,
        title: "Recorded only",
        state: "open",
      },
    ],
  });
  // Live: open, its size, comments and pending checks from the host.
  const live = await wait<{
    wide: boolean;
    tone: string;
    label: string;
    badges: string[];
    checkTone: string;
  }>(
    `const el = chip('https://github.com/acme/widgets/pull/4');
     const badges = [...(el?.querySelectorAll('[data-chip-badge]') ?? [])];
     if (!el || badges.length < 3) return false;
     return { wide: el.hasAttribute('data-wide'), tone: el.dataset.tone,
       label: el.querySelector('[data-chip-main]').textContent,
       badges: badges.map((badge) => badge.textContent),
       checkTone: badges.at(-1).dataset.tone };`,
    { timeoutMs: 30_000, label: "live pull request chip" },
  );
  expect(live).toMatchObject({ wide: true, tone: "success" });
  expect(live.label).toContain("#4");
  expect(live.badges).toEqual(["7 files", "4", "Checks"]);
  expect(live.checkTone).toBe("warning");
  // Wide chips stack against the composer, the composer's width (layout
  // widths: a chip still rising in is drawn a little smaller).
  const geometry = await run<{ chip: number; rail: number }>(
    `return { chip: chip('https://github.com/acme/widgets/pull/4').offsetWidth,
       rail: rail().querySelector('[role="toolbar"]').offsetWidth };`,
  );
  expect(geometry.rail - geometry.chip).toBeLessThan(4);

  // One the host cannot read shows what the chat recorded, and turns when
  // the chat records it merged: a new icon in the merged tone.
  await wait(
    `return chip('https://git.invalid/acme/web/pull/12')?.dataset.tone === 'success';`,
  );
  expect(
    await run(
      `return chip('https://git.invalid/acme/web/pull/12').querySelectorAll('[data-chip-badge]').length;`,
    ),
  ).toBe(0);
  await tool("set_session_metadata", {
    key: "pull_requests",
    value: [
      { url: "https://github.com/acme/widgets/pull/4", number: 4 },
      {
        url: "https://git.invalid/acme/web/pull/12",
        number: 12,
        title: "Recorded only",
        state: "merged",
      },
    ],
  });
  await wait(
    `const el = chip('https://git.invalid/acme/web/pull/12');
     return el?.dataset.tone === 'info' &&
       !!el.querySelector('[data-chip-main] svg.lucide-git-merge');`,
    { label: "merged chip" },
  );
  // However long its title, a wide chip stays within the composer: the
  // title gives way, the badges and buttons stay.
  const long = "A pull request whose title runs on and on ".repeat(6).trim();
  await tool("set_session_metadata", {
    key: "pull_requests",
    value: [
      { url: "https://github.com/acme/widgets/pull/4", number: 4 },
      {
        url: "https://git.invalid/acme/web/pull/12",
        number: 12,
        title: long,
        state: "merged",
      },
    ],
  });
  const edges = await wait<{
    left: number;
    right: number;
    formLeft: number;
    formRight: number;
  }>(
    `const el = chip('https://git.invalid/acme/web/pull/12');
     const form = composer()?.closest('form');
     if (!el || !form || !el.textContent.includes('runs on and on')) return false;
     const c = el.getBoundingClientRect();
     const f = form.getBoundingClientRect();
     return { left: c.left, right: c.right, formLeft: f.left, formRight: f.right };`,
    { label: "long-titled chip" },
  );
  expect(edges.left).toBeGreaterThanOrEqual(edges.formLeft - 1);
  expect(edges.right).toBeLessThanOrEqual(edges.formRight + 1);
  await tool("set_session_metadata", {
    key: "pull_requests",
    value: [
      { url: "https://github.com/acme/widgets/pull/4", number: 4 },
      {
        url: "https://git.invalid/acme/web/pull/12",
        number: 12,
        title: "Recorded only",
        state: "merged",
      },
    ],
  });
});

it("takes the theme's surfaces, never a fixed black", async () => {
  // Inspect the resting surface, independently of earlier pointer/focus input.
  await app.movePointer({ x: 20, y: 20 });
  await run("composer().focus();return true;");
  // The chip's color once its transition settles on the theme's raised one.
  const settled = async (theme: string) => {
    const target = await app.eval<string>(`(async () => {
      const projectId = document.querySelector('[data-workspace-visible="true"]').dataset.projectRuntime;
      return (await window.catamorphicDesktop.getTheme(projectId)).colors['bg-raised'];
    })()`);
    return wait<string>(
      `if (document.documentElement.dataset.theme !== ${JSON.stringify(theme)}) return false;
       const el = chip('https://github.com/acme/widgets/pull/4');
       const probe = document.createElement('div');
       probe.style.background = ${JSON.stringify(target)};
       document.body.append(probe);
       const raised = getComputedStyle(probe).backgroundColor;
       probe.remove();
       const color = getComputedStyle(el).backgroundColor;
       return color === raised ? color : false;`,
      { label: `chips on the ${theme} theme's raised surface` },
    );
  };
  await app.eval(
    `window.catamorphicDesktop.setTheme({selection:'dark',overrides:{}})`,
  );
  const dark = await settled("dark");
  await app.eval(
    `window.catamorphicDesktop.setTheme({selection:'light',overrides:{}})`,
  );
  const light = await settled("light");
  expect(light).not.toBe(dark);
  await app.eval(
    `window.catamorphicDesktop.setTheme({selection:'dark',overrides:{}})`,
  );
  await settled("dark");
});

it("shows chips an agent attaches, and takes one off the chat with its X", async () => {
  await tool("set_session_metadata", {
    key: "chips",
    value: [
      {
        id: "preview",
        label: "Preview deploy",
        description: "staging",
        url: "https://preview.invalid/",
        icon: "Rocket",
        tone: "success",
        wide: true,
        badges: [{ label: "Live", tone: "success" }],
      },
      {
        id: "notes",
        label: "Notes",
        icon: "NotebookPen",
        trend: { values: [0.2, 0.6, 0.4], label: "40%" },
      },
    ],
  });
  const attached = await wait<{ buttons: string[]; kind: string }>(
    `const el = chip('preview');
     if (!el) return false;
     return { buttons: [...el.querySelectorAll('[data-chip-button]')].map((b) => b.dataset.chipButton),
       kind: el.dataset.kind };`,
    { label: "attached chip" },
  );
  expect(attached).toEqual({
    buttons: ["open-side", "remove"],
    kind: "attached",
  });
  // A chip draws a trend as a row does: its line, its reading beside it.
  const trend = await wait<{ line: boolean; label: string }>(
    `const el = chip('notes')?.querySelector('[data-trend]');
     if (!el) return false;
     return { line: (el.querySelector('path:last-of-type')?.getAttribute('d') ?? '').startsWith('M'),
       label: el.textContent };`,
    { label: "a chip's trend" },
  );
  expect(trend).toEqual({ line: true, label: "40%" });
  // Compact chips come first, packed in lines; wide ones stack under them
  // (this one under the two pull requests, folded behind "1 more").
  const order = await run<string[]>(
    `return [...rail().querySelectorAll('[data-testid="chip"]')].map((el) => el.dataset.chipId);`,
  );
  expect(order.indexOf("notes")).toBeLessThan(order.indexOf("preview"));

  await run(
    `chip('notes').querySelector('[data-chip-button="remove"]').click(); return true;`,
  );
  await wait(`return !chip('notes');`, { label: "chip taken off" });
  const read = await tool("set_session_metadata", { key: "chips" });
  expect(read.metadata?.chips).toEqual([
    expect.objectContaining({ id: "preview" }),
  ]);
});

it("wraps without scrolling sideways and folds past three lines", async () => {
  await tool("set_session_metadata", {
    key: "chips",
    value: Array.from({ length: 16 }, (_, index) => ({
      id: `chip-${index + 1}`,
      label: `Chip number ${index + 1}`,
      icon: "Circle",
    })),
  });
  const folded = await wait<{ more: string; lines: number; sideways: boolean }>(
    `const fold = rail()?.querySelector('[data-testid="chip-fold"]');
     if (!fold || !chip('chip-16')) return false;
     const tops = new Set([...shown(), fold].map((el) => el.offsetTop));
     const flow = rail().querySelector('[role="toolbar"]');
     return { more: fold.textContent, lines: tops.size,
       sideways: flow.scrollWidth > flow.clientWidth + 1 };`,
    { label: "folded rail" },
  );
  expect(folded.more).toMatch(/^\d+ more$/);
  expect(folded.lines).toBeLessThanOrEqual(3);
  expect(folded.sideways).toBe(false);
  await run(
    `rail().querySelector('[data-testid="chip-fold"]').click(); return true;`,
  );
  await wait(
    `return !rail().querySelector('[data-testid="chip"][data-hidden]') &&
       rail().querySelector('[data-testid="chip-fold"]')?.textContent === 'Show less';`,
    { label: "unfolded" },
  );
  await run(
    `rail().querySelector('[data-testid="chip-fold"]').click(); return true;`,
  );
  await wait(
    `return /more$/.test(rail().querySelector('[data-testid="chip-fold"]')?.textContent ?? '');`,
    {
      label: "folded again",
    },
  );
});

it("focuses the first chip with Cmd+J; arrows move, Tab reaches its buttons, Escape returns", async () => {
  await run(`composer().focus(); return true;`);
  await app.press("j", await primary());
  await wait(
    `return rail()?.dataset.unfolded === 'keyboard' &&
       document.activeElement?.matches('[data-chip-main]') &&
       document.activeElement.closest('[data-chip-root]') === shown()[0];`,
    { label: "first chip focused, rail unfolded" },
  );
  await app.press("ArrowRight");
  await wait(
    `return document.activeElement?.closest('[data-chip-root]') === shown()[1];`,
    { label: "next chip" },
  );
  await app.press("Tab");
  await wait(
    `return document.activeElement?.dataset.chipButton === 'remove' &&
       document.activeElement.closest('[data-chip-root]') === shown()[1];`,
    { label: "Tab reaches the chip's button" },
  );
  // A preview opened by keyboard focus closes first, then the composer.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await run<boolean>(`return document.activeElement === composer();`))
      break;
    await app.press("Escape");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await wait(
    `return document.activeElement === composer() && !rail().dataset.unfolded;`,
    { label: "back in the composer, folded" },
  );
  // A chat minimized to its bubble comes back for the shortcut, its first
  // chip focused rather than its composer.
  await app.press("m", await primary());
  await wait(`return !dock();`, { label: "chat minimized" });
  await app.press("j", await primary());
  await wait(
    `return rail()?.dataset.unfolded === 'keyboard' &&
       document.activeElement?.closest('[data-chip-root]') === shown()[0];`,
    { label: "chat back, first chip focused" },
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await run<boolean>(`return document.activeElement === composer();`))
      break;
    await app.press("Escape");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await wait(`return document.activeElement === composer();`, {
    label: "back in the composer",
  });
});

it("runs the project's chips module once allowed: its order, its chip and its button", async () => {
  // Beside it, its package.json declares that it reads the chat's chips
  // (ADR 0277).
  fs.mkdirSync(path.join(projectRoot, ".work/chips"), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, ".work/chips/package.json"),
    JSON.stringify({
      name: "chips",
      private: true,
      catamorphic: { access: { lists: ["chips"] } },
    }),
  );
  fs.writeFileSync(path.join(projectRoot, "chip-state.txt"), "Building");
  fs.writeFileSync(
    path.join(projectRoot, ".work/chips/index.ts"),
    `import { readFile } from 'node:fs/promises';
    export default {
      async load({ work, parentId, session }) {
        const page = await work.read({ source: 'chips', parentId });
        if (parentId) return page;
        const prs = page.items.filter((c) => c.data?.kind === 'pull-request');
        return { items: [
          { id: 'standup', label: await readFile('chip-state.txt', 'utf8'), icon: 'NotebookPen', tone: 'accent',
            actions: [{ action: 'ping', label: 'Ping the team', icon: 'Bell' }], data: { kind: 'standup' } },
          ...prs,
        ] };
      },
      async action({ work, itemId, action, values }) {
        if (action === 'ping') return { message: 'Pinged the team.' };
        await work.execute({ source: 'chips', itemId, action, values });
      },
    };`,
  );
  fs.writeFileSync(
    path.join(projectRoot, ".work/workspace.js"),
    `module.exports = { sidebars: { left: [{ id: 'project', title: 'Project', icon: 'House', sections: [{ id: 'files', source: 'work:files' }] }], right: [] },
      chips: { source: '.work/chips/index.ts' } };`,
  );
  // It asks first, and Work's chips show until it is allowed.
  await wait(
    `return rail()?.querySelector('[data-testid="chip-rail-access"]')?.textContent.includes("Read and act on this chat's chips");`,
    { timeoutMs: 30_000, label: "the chips module asks" },
  );
  expect(
    await run<boolean>(
      `return !!chip('https://github.com/acme/widgets/pull/4') && !chip('standup');`,
    ),
  ).toBe(true);
  await run(
    `rail().querySelector('[data-testid="chip-rail-access"] [data-testid="module-access-allow"]').click(); return true;`,
  );
  await wait(
    `return shown().map((el) => el.dataset.chipId).join(',') ===
       'standup,https://github.com/acme/widgets/pull/4,https://git.invalid/acme/web/pull/12';`,
    { timeoutMs: 30_000, label: "module chips" },
  );
  expect(await run(`return chip('standup').dataset.tone;`)).toBe("accent");
  fs.writeFileSync(
    path.join(projectRoot, "chip-state.txt"),
    "Live after refresh",
  );
  expect(await tool("refresh_chips", {})).toEqual({ requested: true });
  await wait(
    `return chip('standup')?.textContent.includes('Live after refresh');`,
    {
      label: "the agent refreshed its custom chip source",
    },
  );
  await app.eval("window.catamorphicDesktop.dockDetach(true)");
  const detached = await app.connectToFrame("surface=dock");
  try {
    await detached.waitFor(
      `(() => { ${helpers}\nreturn !!composer() && !!chip('standup'); })()`,
    );
    fs.writeFileSync(
      path.join(projectRoot, "chip-state.txt"),
      "Refreshed in detached dock",
    );
    expect(await tool("refresh_chips", {}, detached)).toEqual({
      requested: true,
    });
    await detached.waitFor(
      `(() => { ${helpers}\nreturn chip('standup')?.textContent.includes('Refreshed in detached dock'); })()`,
    );
    expect(detached.getRendererErrors()).toEqual([]);
  } finally {
    detached.close();
    await app.eval("window.catamorphicDesktop.dockDetach(false)");
  }
  await wait(`return !!composer() && !!chip('standup');`, {
    label: "chat back in workspace",
  });

  await run(
    `chip('standup').querySelector('[data-chip-button="ping"]').click(); return true;`,
  );
  await wait(
    `return rail().querySelector('[role="status"]')?.textContent === 'Pinged the team.';`,
    { label: "module action reported" },
  );
  // Work's own actions pass through the module: the X still forgets a PR.
  await run(
    `chip('https://git.invalid/acme/web/pull/12').querySelector('[data-chip-button="remove"]').click(); return true;`,
  );
  await wait(`return !chip('https://git.invalid/acme/web/pull/12');`, {
    timeoutMs: 15_000,
    label: "PR removed through the module",
  });
  fs.rmSync(path.join(projectRoot, ".work/workspace.js"));
  await wait(`return !chip('standup');`, { label: "Work's chips again" });
});

it("anchors each group to its own chip through switching and wrapped reflow", async () => {
  const groups = [
    { id: "lead-a", label: "Audit allocation", icon: "Bot" },
    { id: "lead-b", label: "Review isolation", icon: "Bot" },
    {
      id: "pages",
      label: "Pages",
      icon: "Globe",
      hasChildren: true,
      badges: [{ label: "19" }],
    },
    {
      id: "notes-group",
      label: "Notes",
      icon: "File",
      hasChildren: true,
      badges: [{ label: "4" }],
    },
    ...Array.from({ length: 19 }, (_, i) => ({
      id: `page-${i}`,
      label: `Fixture page ${i}`,
      parentId: "pages",
      icon: "Globe",
      preview: false,
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `note-${i}`,
      label: `Fixture note ${i}`,
      parentId: "notes-group",
      icon: "File",
      preview: i === 0 ? undefined : false,
      actions: [{ action: "mark", label: "Mark note", icon: "Check" }],
      contextMenu: [{ action: "choose", label: "Choose note" }],
    })),
  ];
  fs.mkdirSync(path.join(projectRoot, ".work/group-chip-fixture"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(projectRoot, ".work/group-chip-fixture/package.json"),
    JSON.stringify({
      name: "group-chip-fixture",
      private: true,
      catamorphic: { access: { lists: ["chips"] } },
    }),
  );
  fs.writeFileSync(
    path.join(projectRoot, ".work/group-chip-fixture/index.ts"),
    `export default {load(){return {items:${JSON.stringify(groups)}}},action({action,itemId}){return {message:(action==='mark'?'Marked ':'Opened ')+itemId}}}`,
  );
  fs.writeFileSync(
    path.join(projectRoot, ".work/workspace.js"),
    `module.exports={sidebars:{left:[{id:'project',title:'Project',icon:'House',sections:[{id:'files',source:'work:files'}]}],right:[]},chips:{source:'.work/group-chip-fixture/index.ts'}}`,
  );
  const panel =
    "document.querySelector('[data-testid=\"chip-group-members\"]:not([inert])')";
  // A sentence an action reports takes a line below the chips for a few
  // seconds. As it goes, the bottom-anchored chips and their group drop
  // by that line: a point measured before then misses what it measured.
  // Native presses are measured once the rail holds no such sentence and
  // the dock is still.
  const still = `!rail().querySelector('[role="status"]')?.textContent&&!dock().getAnimations({subtree:true}).some(a=>a.playState==='running'&&a.effect?.getTiming().iterations!==Infinity)`;
  // A member of the open group, once its panel rests against its chip.
  const member = (id: string) =>
    wait<{ x: number; y: number }>(
      `const trigger=chip(${JSON.stringify(id)})?.querySelector('[data-chip-main]'),list=${panel},button=list?.querySelector('[data-member-main]');if(!trigger||!button||!(${still})||trigger.getAttribute('aria-controls')!==list.id||list.getAnimations().some(a=>a.playState==='running'))return false;const a=trigger.getBoundingClientRect(),p=list.getBoundingClientRect();if(Math.abs(a.top-p.bottom-8)>=2)return false;const r=button.getBoundingClientRect();return{x:r.left+20,y:r.top+r.height/2}`,
      { label: `a member of ${id}, its group at rest` },
    );
  const clickChip = async (id: string) => {
    const point = await wait<{ x: number; y: number }>(
      `const button=chip(${JSON.stringify(id)})?.querySelector('[data-chip-main]');if(!button||!(${still}))return false;const r=button.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}`,
    );
    await app.movePointer(point);
    await app.clickPointer(point);
  };
  const aligned = async (id: string) =>
    wait(
      `const button=chip(${JSON.stringify(id)})?.querySelector('[data-chip-main]'),panel=${panel};if(!button||!panel||button.getAttribute('aria-controls')!==panel.id)return false;if(panel.getAnimations().some(a=>a.playState==='running'))return false;const a=button.getBoundingClientRect(),p=panel.getBoundingClientRect();return Math.abs(p.left-Math.max(8,Math.min(a.left,innerWidth-p.width-8)))<2&&Math.abs(a.top-p.bottom-8)<2&&Math.abs(p.width-320)<2&&p.height<=256.5;`,
      { label: `${id} panel follows its own trigger` },
    );
  const hoverPreview = async () => {
    await app.movePointer(await member("notes-group"));
    const action = await wait<{ x: number; y: number }>(
      `const list=${panel},card=document.querySelector('[data-resource-inspector][data-open][aria-label="Preview Fixture note 0"]');
       const button=list?.querySelector('[data-chip-button="mark"]');
       if (!card || !button || card.getAnimations().some(a=>a.playState==='running')) return false;
       const p=list.getBoundingClientRect(), c=card.getBoundingClientRect(), b=button.getBoundingClientRect();
       const x=b.x+b.width/2, y=b.y+b.height/2;
       const apart=c.left>=p.right+7||c.right<=p.left-7||c.bottom<=p.top-7||c.top>=p.bottom+7;
       return apart&&button.contains(document.elementFromPoint(x,y)) ? {x,y} : false;`,
      {
        label: "the member preview clears the list and its action is clickable",
      },
    );
    return action;
  };
  const backdrop = http.createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end("<title>Chip backdrop</title><body>Local chip fixture</body>");
  });
  await new Promise<void>((resolve) =>
    backdrop.listen(0, "127.0.0.1", resolve),
  );
  try {
    await wait(
      `const railView=rail();const allow=railView?.querySelector('[data-testid="module-access-allow"]');if(allow&&!allow.disabled)allow.click();const failure=railView?.querySelector('[data-testid="chip-rail-failure"]');if(failure)throw Error(failure.textContent);return !!chip('pages')&&!!chip('notes-group');`,
      { label: "group fixture source loaded" },
    );
    expect(
      await run(
        `return chip('pages').getBoundingClientRect().left-rail().getBoundingClientRect().left;`,
      ),
    ).toBeGreaterThan(100);
    await clickChip("pages");
    await aligned("pages");
    if (process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR)
      await app.screenshot(
        path.join(
          process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR,
          "chip-pages-anchor.png",
        ),
      );
    await clickChip("notes-group");
    await aligned("notes-group");
    await hoverPreview();
    if (process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR)
      await app.screenshot(
        path.join(
          process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR,
          "chip-group-preview.png",
        ),
      );
    await app.eval("window.catamorphicDesktop.devWindow('setSize',760,700)");
    await aligned("notes-group");
    const mark = await hoverPreview();
    if (process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR)
      await app.screenshot(
        path.join(
          process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR,
          "chip-group-wrapped.png",
        ),
      );
    await app.clickPointer(mark);
    await wait(
      `return rail().querySelector('[role="status"]')?.textContent==='Marked note-0';`,
      { label: "the hovered member's inline action ran" },
    );
    // A member's menu sits above the group and its shield, never underneath it.
    const point = await member("notes-group");
    for (const type of ["mousePressed", "mouseReleased"])
      await app.cdp("Input.dispatchMouseEvent", {
        type,
        ...point,
        button: "right",
        clickCount: 1,
      });
    await wait(
      `const item=[...document.querySelectorAll('[role="menuitem"]')].find(e=>e.textContent.includes('Choose note'));if(!item)return false;const r=item.getBoundingClientRect();return item.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));`,
      { label: "member menu is above its group" },
    );
    await app.press("Escape");
    await app.waitFor("!document.querySelector('[data-menu-shield]')");
    // The same member, where it is now.
    await app.clickPointer(await member("notes-group"));
    await wait(
      `return rail().querySelector('[role="status"]')?.textContent==='Opened note-0';`,
    );
    await wait(`return !${panel};`);
    // Keyboard entry and Escape keep their focus relationship across the portal.
    await run(
      `chip('pages').querySelector('[data-chip-main]').focus();return true;`,
    );
    await app.press("Enter");
    await wait(
      `return document.activeElement?.hasAttribute('data-member-main');`,
    );
    await app.press("Escape");
    await wait(
      `return document.activeElement===chip('pages').querySelector('[data-chip-main]')&&!${panel};`,
    );
    await app.press("Enter");
    await wait(
      `return document.activeElement?.hasAttribute('data-member-main');`,
    );
    await app.press("p", await primary());
    await app.waitFor(
      `!!document.querySelector('[aria-hidden="false"] [data-palette="overlay"]')&&!document.querySelector('[data-testid="chip-group-members"]:not([inert])')`,
    );
    await app.press("Escape");
    await app.waitFor(
      `!document.querySelector('[aria-hidden="false"] [data-palette="overlay"]')`,
    );
    await clickChip("notes-group");
    await aligned("notes-group");
    const memberPoint = await member("notes-group");
    for (const type of ["mousePressed", "mouseReleased"])
      await app.cdp("Input.dispatchMouseEvent", {
        type,
        ...memberPoint,
        button: "right",
        clickCount: 1,
      });
    await app.waitFor(`!!document.querySelector('[data-menu-shield]')`);
    await app.press("p", await primary());
    await app.waitFor(
      `!!document.querySelector('[aria-hidden="false"] [data-palette="overlay"]')&&!document.querySelector('[data-testid="chip-group-members"]:not([inert])')&&!document.querySelector('[data-menu-shield]')`,
    );
    await app.press("Escape");
    await app.waitFor(
      `!document.querySelector('[aria-hidden="false"] [data-palette="overlay"]')`,
    );
    // Portalled keyboard focus still belongs to a working floating chat.
    const address = backdrop.address();
    if (!address || typeof address === "string")
      throw Error("No backdrop port");
    await clickComposer();
    await app.insertText(`show: http://127.0.0.1:${address.port}/`);
    await app.press("Enter");
    await wait(
      `return !!document.querySelector('webview')&&!dock().querySelector('[aria-label="Stop the agent"]');`,
      { label: "the page opened and the turn ended", explain: chatState },
    );
    // The page the agent opened takes the keys once it is ready, and that
    // focus finishes later, in the page's own process. The composer is
    // pressed only once it has landed: a press does not stop a focus
    // already on its way, which then took the keys from the composer and
    // sent the next message to the page.
    await app.waitFor(
      "document.activeElement?.tagName === 'WEBVIEW' && !document.hasFocus()",
      { label: "the opened page holds the keys", explain: chatState },
    );
    await clickComposer();
    await app.insertText("perf turn steps=0 quiet=60 stream=0");
    await app.press("Enter");
    await wait(
      `return !!dock().querySelector('[aria-label="Stop the agent"]');`,
      { label: "the perf turn working", explain: chatState },
    );
    await app.movePointer({ x: 1, y: 100 });
    await run(
      `chip('pages').querySelector('[data-chip-main]').focus();return true;`,
    );
    await app.press("Enter");
    await wait(
      `return document.activeElement?.hasAttribute('data-member-main');`,
    );
    await wait(
      `return !dock().hasAttribute('data-lurking')&&!dock().getAnimations({subtree:true}).some(a=>a.playState==='running'&&a.effect?.getTiming().iterations!==Infinity);`,
    );
    expect(
      await run(
        `return document.activeElement?.hasAttribute('data-member-main')&&!!${panel};`,
      ),
    ).toBe(true);
    await app.press("Escape");
    await run(
      `dock().querySelector('[aria-label="Stop the agent"]').click();return true;`,
    );
    await wait(
      `return !dock().querySelector('[aria-label="Stop the agent"]');`,
    );
    // Switching tabs hides a retained owner's portal immediately.
    await app.press("m", (await primary()) | 8);
    await wait(`return dock()?.hasAttribute('data-chat-tab');`);
    await run(
      `chip('pages').querySelector('[data-chip-main]').focus();return true;`,
    );
    await app.press("Enter");
    await wait(
      `return document.activeElement?.hasAttribute('data-member-main');`,
    );
    await app.press("t", await primary());
    await app.waitFor(
      `!document.querySelector('[data-chat-tab]')&&!document.querySelector('[data-testid="chip-group-members"]')`,
    );
    await app.press("w", await primary());
    // The chat tab is in front again once its composer holds the keys. As
    // the tab comes forward they go back to the chip its group opened
    // from, and the composer takes them a frame later; on that chip Escape
    // only leaves the chips, so one pressed in that frame left the chat a
    // tab (macOS CI).
    await wait(
      `return dock()?.hasAttribute('data-chat-tab')&&document.activeElement===composer();`,
      {
        label: "the chat tab in front again, its composer focused",
        explain: chatState,
      },
    );
    await app.press("Escape");
    await wait(`return dock()?.hasAttribute('data-floating-chat');`, {
      label: "Escape floats the chat tab",
      explain: chatState,
    });
  } catch (error) {
    throw new Error(
      JSON.stringify(
        await run(
          `return {text:rail()?.textContent,active:document.activeElement?.outerHTML,panels:[...document.querySelectorAll('[data-testid="chip-group-members"]')].map(el=>({box:el.getBoundingClientRect().toJSON(),inert:el.inert,text:el.textContent})),chips:[...(rail()?.querySelectorAll('[data-chip-main]')??[])].map(e=>({id:e.closest('[data-chip-root]')?.dataset.chipRoot,box:e.getBoundingClientRect().toJSON(),expanded:e.getAttribute('aria-expanded')}))};`,
        ),
      ),
      { cause: error },
    );
  } finally {
    backdrop.closeAllConnections();
    await new Promise<void>((resolve) => backdrop.close(() => resolve()));
    fs.rmSync(path.join(projectRoot, ".work/workspace.js"));
    await app.eval("window.catamorphicDesktop.devWindow('setSize',1200,850)");
    await wait(`return !chip('pages');`);
  }
});

it("keeps Work's chips beside a Retry when the chips module fails", async () => {
  fs.writeFileSync(
    path.join(projectRoot, ".work/broken-chips.ts"),
    `export default { async load() { throw new Error('no chips today'); } };`,
  );
  fs.writeFileSync(
    path.join(projectRoot, ".work/workspace.js"),
    `module.exports = { sidebars: { left: [{ id: 'project', title: 'Project', icon: 'House', sections: [{ id: 'files', source: 'work:files' }] }], right: [] },
      chips: { source: '.work/broken-chips.ts' } };`,
  );
  await wait(
    `return rail()?.querySelector('[data-testid="chip-rail-failure"]')?.textContent.includes('no chips today');`,
    { timeoutMs: 30_000, label: "failure shown" },
  );
  // Work's chips stay, acted on by Work.
  expect(
    await run<boolean>(
      `return !!chip('https://github.com/acme/widgets/pull/4') && !chip('standup');`,
    ),
  ).toBe(true);
  await run(
    `rail().querySelector('[aria-label="Retry chips"]').click(); return true;`,
  );
  await wait(
    `return !!rail()?.querySelector('[data-testid="chip-rail-failure"]');`,
    { label: "read again, failing again" },
  );
  fs.rmSync(path.join(projectRoot, ".work/workspace.js"));
  await wait(
    `return !rail()?.querySelector('[data-testid="chip-rail-failure"]');`,
    { label: "Work's chips, no failure" },
  );
});

it("opens Customize chips from a chip's menu, the request waiting in a new chat", async () => {
  await run(
    `const main = shown()[0].querySelector('[data-chip-main]');
     const rect = main.getBoundingClientRect();
     main.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
       clientX: rect.left + 8, clientY: rect.top + 8 }));
     return true;`,
  );
  const entries = await wait<string[]>(
    `const items = $$('[role="menu"] [role="menuitem"]').map((el) => el.textContent.trim());
     return items.includes('Customize chips') ? items : false;`,
    { label: "chip menu" },
  );
  expect(entries.at(-1)).toBe("Customize chips");
  await run(
    `$$('[role="menu"] [role="menuitem"]').find((el) => el.textContent.trim() === 'Customize chips').click(); return true;`,
  );
  const draft = await wait<{ text: string; pills: number; sent: number }>(
    `const input = composer();
     if (!input || !input.textContent.includes('Help me customize my chat chips.')) return false;
     return { text: input.textContent, pills: input.querySelectorAll('[data-pill-id]').length,
       sent: dock().querySelectorAll('[role="log"] article').length };`,
    { label: "customize chat with its request waiting" },
  );
  expect(draft.pills).toBe(2);
  expect(draft.sent).toBe(0);
  expect(app.getRendererErrors()).toEqual([]);
});
