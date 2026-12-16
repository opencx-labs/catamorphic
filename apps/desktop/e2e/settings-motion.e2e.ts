import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AppHandle,
  createProjectWorkspace,
  launchApp,
  setReactValueJs,
  workspaceDomHelpersJs,
} from "./harness.js";

let app: AppHandle;
const run = <T>(body: string) =>
  app.eval<T>(`(async () => {
  ${workspaceDomHelpersJs}
  const navigate = (label) => [...document.querySelectorAll('nav[aria-label="Settings categories"] button')]
    .find(button => button.textContent.trim() === label).click();
  ${setReactValueJs}
  ${body}
})()`);

beforeAll(async () => {
  app = await launchApp();
  await app.waitFor(`!!document.querySelector('[data-sidebar="left"]')`);
  await createProjectWorkspace({
    app,
    name: "Settings preview",
    rootPath: `${app.userDataDir}/settings-preview`,
  });
  await app.reload();
  await app.waitFor(`document.body?.innerText.includes('Settings preview')`);
  await run(`$('[aria-label="Settings"]').click()`);
  await app.waitFor(`!!document.querySelector('[data-settings-scroll]')`);
  await app.eval(`window.catamorphicDesktop.devWindow('setSize', 1300, 900)`);
  await app.waitFor(`innerWidth >= 1200`);
});
afterAll(async () => {
  await app?.stop();
});

it("animates category content while the navigation stays still and the forms keep their identity", async () => {
  const motion = await run<{
    duration: number;
    easing: string;
    start: string;
    end: string;
    preserved: boolean;
    top: number;
    stationary: boolean;
  }>(`
    const root = $('[data-settings-scroll]');
    const content = $('[data-settings-content]');
    const nav = $('nav[aria-label="Settings categories"]');

    const input = $('select[name="tabPlacement"]');
    if (!input) throw new Error('Workspace form is not ready');
    root.scrollTop = 0;
    const original = content.animate;
    return new Promise(resolve => {
      content.animate = function(...args) {
        content.animate = original;
        const animation = original.apply(this, args);
        const timing = animation.effect.getTiming();
        const start = getComputedStyle(content).transform;
        const stationary = !this.contains(nav) && getComputedStyle(root).transform === 'none' && getComputedStyle(root).opacity === '1';
        animation.finished.then(() => resolve({
          duration: timing.duration, easing: timing.easing, start,
          end: getComputedStyle(content).transform, stationary,
          preserved: input === $('select[name="tabPlacement"]'),
          top: $('#settings-shortcuts').getBoundingClientRect().top - root.getBoundingClientRect().top,
        }));
        return animation;
      };
      navigate('Keyboard shortcuts');
    });
  `);
  expect(motion.duration).toBe(200);
  expect(motion.easing).toBe("cubic-bezier(0.2, 0, 0, 1)");
  expect(motion.start).not.toBe("none");
  expect(motion.end).toBe("none");
  expect(motion.preserved).toBe(true);
  expect(motion.stationary).toBe(true);
  expect(Math.abs(motion.top)).toBeLessThan(12);
});

it("honors reduced motion and the last rapid category choice, including the compact selector", async () => {
  await app.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  try {
    await run(`navigate('Appearance'); navigate('Workspace');`);
    await app.waitFor(
      `document.querySelector('nav[aria-label="Settings categories"] [aria-current]')?.textContent === 'Workspace'`,
    );
    expect(
      await app.eval(
        `document.querySelector('[data-settings-content]').getAnimations().length`,
      ),
    ).toBe(0);
    await app.eval(`window.catamorphicDesktop.devWindow('setSize', 900, 600)`);
    await run(`const category = $('[aria-label="Settings category"]');
      category.value = 'shortcuts'; category.dispatchEvent(new Event('change', { bubbles: true }));`);
    await app.waitFor(
      `document.querySelector('[aria-label="Settings category"]').value === 'shortcuts'`,
    );
    await app.waitFor(`(() => {
      const rows = [...document.querySelectorAll('[data-shortcut-results] [data-item-id]')];
      return rows.length > 20 && rows.every(row =>
        !row.style.transform && !row.style.opacity && !row.style.transition);
    })()`);
    expect(
      await app.eval(
        `document.querySelector('[data-settings-content]').getAnimations().length`,
      ),
    ).toBe(0);
    expect(app.getRendererErrors()).toEqual([]);
  } finally {
    await app.cdp("Emulation.setEmulatedMedia", { features: [] });
  }
});

it.each([1300, 900])(
  "keeps the requested final category selected at window width %i",
  async (width) => {
    await app.eval(
      `window.catamorphicDesktop.devWindow('setSize', ${width}, 600)`,
    );
    await app.waitFor(`(() => {
      const nav = document.querySelector('nav[aria-label="Settings categories"]');
      return (nav.getClientRects().length > 0) === ${width === 1300};
    })()`);
    const searchTop = () =>
      run<number>(`return [...document.querySelectorAll('[data-settings] [aria-label="Search settings"]')]
        .find(button => button.getClientRects().length).getBoundingClientRect().top;`);
    const initialTop = await searchTop();
    for (const id of ["notifications", "import"]) {
      await run(`
        const select = $('[aria-label="Settings category"]');
        const option = [...select.options].find(option => option.value === '${id}');
        if (select.getClientRects().length) {
          select.value = option.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          navigate(option.textContent);
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      `);
      await app.waitFor(`(() => {
        const root = document.querySelector('[data-settings-scroll]');
        return root.scrollTop > 0 && document.querySelector('[data-settings-content]').getAnimations().length === 0;
      })()`);
      expect(
        await run(`return $('[aria-label="Settings category"]').value;`),
      ).toBe(id);
      expect(await searchTop()).toBe(initialTop);
      expect(
        await run(`
          let parent = $('[data-settings-scroll]').parentElement;
          while (parent) {
            if (parent.scrollTop !== 0) return false;
            parent = parent.parentElement;
          }
          return true;
        `),
      ).toBe(true);
    }
    await run(`$('[data-settings-scroll]').scrollTop = 0;`);
    await app.waitFor(
      `document.querySelector('[aria-label="Settings category"]').value === 'agents'`,
    );
  },
);
