import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AppHandle,
  createProjectWorkspace,
  type FrameHandle,
  focusWindow,
  launchApp,
} from "./harness.js";

/**
 * An agent's ```visual block (ADR 0386), end to end: the fake agent
 * answers with the visualize skill's example, Work draws it inline in a
 * sandboxed frame with the sketch kit, sizes the frame to it, and the
 * fragment's own controls redraw it. The frame reaches nothing else.
 */

let app: AppHandle;
let guest: FrameHandle | undefined;
const dock = "document.querySelector('[data-chat-local-id]:not([inert])')";
const input = `${dock}.querySelector('[data-composer-input]')`;
const visual = `${dock}.querySelector('[data-inline-visual]')`;

beforeAll(async () => {
  app = await launchApp();
  await createProjectWorkspace({
    app,
    name: "Inline visuals",
    rootPath: "/tmp/inline-visual-project",
  });
  await app.reload();
  await app.waitFor("!!document.querySelector('[data-workspace-ready]')");
  await focusWindow(app);
  await app.eval(
    `document.querySelector('[data-dock-rail] button[aria-label="New chat"]').click()`,
  );
  await app.waitFor(`!!${input}`);
  await app.eval(`${input}.focus()`);
  await app.insertText("draw the order flow");
  await app.press("Enter");
  await app.waitFor(`${dock}.textContent.includes('Order tracking')`);
});
afterAll(async () => {
  guest?.close();
  await app?.stop();
});

it("draws the reply's visual inline, sized to its content", async () => {
  await app.waitFor(`${visual}?.dataset.inlineVisual === 'drawn'`, {
    label: "the visual is drawn",
  });
  const frame = await app.eval<{
    src: string;
    sandbox: string;
    height: number;
  }>(
    `(() => { const f = ${visual}.querySelector('iframe');
      return { src: f.src, sandbox: f.getAttribute('sandbox'),
        height: f.getBoundingClientRect().height }; })()`,
  );
  expect(frame.src).toMatch(/^work-guest:\/\/v-[a-f0-9-]+\/document$/);
  expect(frame.sandbox).toBe("allow-scripts");
  expect(frame.height).toBeGreaterThan(300);
  // The fence's source is drawn, not shown as code.
  expect(
    await app.eval(`!!${dock}.querySelector('pre code.language-visual')`),
  ).toBe(false);

  guest = await app.connectToFrame(frame.src);
  // The kit drew hand-drawn shapes with their labels and icons.
  await guest.waitFor(
    "document.querySelectorAll('svg.flow path').length > 10 && document.querySelector('svg.flow text')?.textContent.length > 0",
    { label: "sketch shapes drawn" },
  );
  expect(
    await guest.eval(
      "document.querySelectorAll('svg.flow svg[viewBox]').length",
    ),
  ).toBeGreaterThan(0);
  expect(
    await guest.eval(
      "getComputedStyle(document.querySelector('.sketch-label')).fontFamily",
    ),
  ).toContain("Virgil");
  expect(await guest.eval("document.fonts.check('16px Virgil')")).toBe(true);
});

it("redraws on its own controls and resizes to the new content", async () => {
  if (!guest) throw new Error("No visual frame");
  const before = await app.eval<number>(
    `${visual}.querySelector('iframe').getBoundingClientRect().height`,
  );
  await guest.eval(`document.querySelector('[data-eta="yes"]').click()`);
  await guest.waitFor(
    `document.querySelector('[data-eta="yes"]').getAttribute('aria-pressed') === 'true'`,
  );
  // The ETA-known sequence has one message fewer, so the frame shrinks.
  await app.waitFor(
    `${visual}.querySelector('iframe').getBoundingClientRect().height < ${before - 20}`,
    { label: "the frame follows its content's height" },
  );
});

it("keeps the visual offline and away from Work", async () => {
  if (!guest) throw new Error("No visual frame");
  const reached = await guest.eval<Record<string, string>>(`(async () => {
    const outcome = async (run) => { try { await run(); return 'reached'; }
      catch (error) { return 'blocked'; } };
    return {
      fetch: await outcome(() => fetch('https://example.com/')),
      api: await outcome(() => fetch('http://127.0.0.1:1/api')),
      parent: await outcome(async () => window.parent.document.title),
      storage: await outcome(async () => localStorage.length),
      desktop: await outcome(async () => {
        if (window.parent.catamorphicDesktop === undefined) throw new Error();
      }),
    };
  })()`);
  expect(Object.keys(reached)).toHaveLength(5);
  for (const [name, result] of Object.entries(reached))
    expect(result, name).toBe("blocked");
});
