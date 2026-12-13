import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { WindowSession } from "../src/main/window-state.js";
import {
  type AppHandle,
  type FrameHandle,
  launchApp,
  setReactValueJs,
} from "./harness.js";

/**
 * With "Closing a window closes its tabs" on (prefs `closeWindowClosesTabs`),
 * closing a workspace window closes it for good: its projects' tabs go with
 * it and it is not restored. A window with a chat still working hides until
 * the chat is done, then closes. Off, closing only hides (window-state.e2e).
 */

let app: AppHandle;
const frames: FrameHandle[] = [];
beforeAll(async () => {
  app = await launchApp();
  await app.eval(
    `window.catamorphicDesktop.setPrefs({closeWindowClosesTabs:true})`,
  );
});
afterAll(async () => {
  for (const frame of frames) frame.close();
  await app?.stop();
});

const commandModifier =
  "metaKey:/Mac/.test(navigator.platform), ctrlKey:!/Mac/.test(navigator.platform)";
const active = (projectId: string) =>
  `document.querySelector('[data-workspace-visible="true"]')?.dataset.projectRuntime === ${JSON.stringify(projectId)} &&
    !!document.querySelector('[data-workspace-visible="true"] [data-workspace-ready]')`;
const savedWindows = async (): Promise<WindowSession> => {
  try {
    return JSON.parse(
      await fs.readFile(
        path.join(app.userDataDir, "window-state.json"),
        "utf8",
      ),
    );
  } catch {
    return { windows: [] };
  }
};

/** A project of its own in a window of its own, with a page open in a tab. */
async function projectWindow(name: string, page: string) {
  const project = await app.eval<{ id: string }>(
    `window.catamorphicDesktop.createProject(${JSON.stringify({ name, rootPath: path.join(app.userDataDir, name) })})`,
  );
  await app.eval(
    `window.catamorphicDesktop.workspaceNavigate({projectId:${JSON.stringify(project.id)},newWindow:true})`,
  );
  const frame = await app.connectToFrame(`project=${project.id}`);
  frames.push(frame);
  await frame.waitFor(active(project.id), { label: `${name} window ready` });
  await frame.eval(`window.dispatchEvent(new KeyboardEvent('keydown', {
    key:'t', altKey:true, ${commandModifier}, bubbles:true
  }))`);
  await frame.waitFor(
    `!!document.querySelector('[data-workspace-visible="true"] input[aria-label="Address and search bar"]')`,
  );
  await frame.eval(`(() => { ${setReactValueJs};
    const input=document.querySelector('[data-workspace-visible="true"] input[aria-label="Address and search bar"]');
    setReactValue(input, ${JSON.stringify(`data:text/html,<title>${page}</title><p>Open</p>`)});
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
  })()`);
  await app.waitFor(
    `window.catamorphicDesktop.workspaceStateGet(${JSON.stringify(project.id)}).then(state =>
      JSON.stringify(state).includes(${JSON.stringify(page)}))`,
    { label: `${page} saved with its project` },
  );
  return { projectId: project.id, frame };
}

/** The palette's Close current Work window: the native close button's lifecycle. */
async function closeWindow(frame: FrameHandle) {
  await frame.eval(`window.dispatchEvent(new KeyboardEvent('keydown', {
    key:'p', ${commandModifier}, bubbles:true
  }))`);
  await frame.waitFor(
    `!!document.querySelector('textarea[aria-label="Search commands, pages, and more"]')`,
  );
  await frame.eval(`(() => { ${setReactValueJs};
    setReactValue(document.querySelector('textarea[aria-label="Search commands, pages, and more"]'), '>close current work window');
  })()`);
  await frame.waitFor(
    `Array.from(document.querySelectorAll('[role="option"]')).some(row => row.textContent.includes('Close current Work window'))`,
  );
  await frame.eval(`Array.from(document.querySelectorAll('[role="option"]')).find(row =>
    row.textContent.includes('Close current Work window')).dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true}))`);
}

it("closes the window for good, and its project opens fresh", async () => {
  const { projectId, frame } = await projectWindow(
    "Closing project",
    "Closing window page",
  );
  await closeWindow(frame);
  await app.frameGone(`project=${projectId}`);
  await app.waitFor(
    `window.catamorphicDesktop.workspaceStateGet(${JSON.stringify(projectId)}).then(state => state === null)`,
    { label: "the closed window's tabs dropped" },
  );
  await expect
    .poll(
      async () =>
        (await savedWindows()).windows.some((window) =>
          window.projectIds.includes(projectId),
        ),
      { timeout: 10_000, message: "the closed window is not restored" },
    )
    .toBe(false);
  // Opened again, the project starts with none of the tabs it had.
  await app.eval(
    `window.catamorphicDesktop.workspaceNavigate({projectId:${JSON.stringify(projectId)}})`,
  );
  await app.waitFor(active(projectId), { label: "project opened again" });
  expect(
    await app.eval<boolean>(
      `document.querySelector('[data-workspace-visible="true"]').innerText.includes('Closing window page')`,
    ),
  ).toBe(false);
}, 180_000);

it("waits for a working chat out of sight, then closes", async () => {
  const { projectId, frame } = await projectWindow(
    "Working project",
    "Working window page",
  );
  await frame.eval(`window.dispatchEvent(new KeyboardEvent('keydown', {
    key:'n', ${commandModifier}, bubbles:true, cancelable:true
  }))`);
  await frame.waitFor(
    `!!document.querySelector('[data-floating-chat]:not([inert]) [data-composer-input]')`,
  );
  await frame.eval(`(() => { ${setReactValueJs};
    const input = document.querySelector('[data-floating-chat]:not([inert]) [data-composer-input]');
    setReactValue(input, 'work slowly please, wait for interruption');
    input.closest('form').requestSubmit();
  })()`);
  await frame.waitFor(
    `document.querySelector('[data-floating-chat]:not([inert])')?.innerText.includes('Working on it, give me a moment.')`,
    { label: "the chat is working" },
  );
  await closeWindow(frame);
  await frame.waitFor(
    `window.catamorphicDesktop.devWindow('get').then(state => !state.visible)`,
    { label: "hidden while its chat works" },
  );
  expect(
    await app.eval<boolean>(
      `window.catamorphicDesktop.workspaceStateGet(${JSON.stringify(projectId)}).then(state =>
        JSON.stringify(state).includes('Working window page'))`,
    ),
  ).toBe(true);
  // The turn ends (about 30 seconds); the window closes then, tabs and all.
  await app.frameGone(`project=${projectId}`, { timeoutMs: 60_000 });
  await app.waitFor(
    `window.catamorphicDesktop.workspaceStateGet(${JSON.stringify(projectId)}).then(state => state === null)`,
    { label: "its tabs dropped once the chat finished" },
  );
}, 180_000);
