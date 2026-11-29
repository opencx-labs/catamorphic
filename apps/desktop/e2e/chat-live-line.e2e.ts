import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AppHandle,
  launchApp,
  openProjectSwitcher,
  setReactValueJs,
  turnStateJs,
  type WaitOptions,
  waitForProjectWorkspace,
  workspaceDomHelpersJs,
} from "./harness.js";

/**
 * The line beside the activity spinner says the best a harness gives about
 * what the agent is doing (DESIGN.md, 2026-10-15): the agent's own words
 * from its thinking, held through the steps they lead to (as Codex's and
 * Claude Code's own apps keep theirs), else the running step's own
 * description, as its row says it, else a verb Work derives from the step.
 * It used to fall back to "Working..." at the first step after the agent
 * had said what it was doing.
 *
 * The agent's steps wait for the test: each ends once the test has seen
 * what the line says for it. The line changes on a beat and shows only the
 * latest of the words that reach it meanwhile, so a step that ended on a
 * timer could end before a slow renderer had drawn its line.
 */
let app: AppHandle;
const gateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-live-line-"));
const stepGate = path.join(gateRoot, "steps-released");
/** Lets the agent's first `steps` steps end. */
const release = (steps: number) => fs.writeFileSync(stepGate, String(steps));

beforeAll(async () => {
  release(0);
  app = await launchApp({ env: { CATAMORPHIC_E2E_STEP_GATE: stepGate } });
}, 180_000);

afterAll(async () => {
  await app?.stop();
  fs.rmSync(gateRoot, { recursive: true, force: true });
});

const helpers = `
  ${setReactValueJs}
  ${workspaceDomHelpersJs}
  const byText = (selector, text) =>
    $$(selector).find((el) => el.textContent.trim() === text);
  const frontDock = () =>
    $$('section[aria-label]').find((el) => !el.inert && el.querySelector('[data-composer-input]'));
  const composer = () => frontDock()?.querySelector('[data-composer-input]');
  ${turnStateJs}
  // What the activity line says, and the step the turn has under way.
  const liveLine = () =>
    frontDock()?.querySelector('[data-testid="chat-activity"] [data-testid="activity-text"]')?.textContent?.trim() ?? null;
  const runningStep = () =>
    frontDock()?.querySelector('[data-testid="chat-step"][data-running]')?.textContent?.trim() ?? null;
  const pressKey = (key, mods = {}) => {
    window.dispatchEvent(new KeyboardEvent('keydown', {
      key, bubbles: true, cancelable: true, ...(mods.metaKey && !/Mac/.test(navigator.platform) ? { ...mods, metaKey: false, ctrlKey: true } : mods) }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
  };
`;
const run = <T = unknown>(body: string) =>
  app.eval<T>(`(() => { ${helpers}\n${body} })()`);
const runWait = <T = unknown>(body: string, opts?: WaitOptions) =>
  app.waitFor<T>(`(() => { ${helpers}\n${body} })()`, opts);
/** What the chat shows of its turn, for a wait that timed out. */
const turnShown = `(() => { ${helpers}
  return JSON.stringify({
    line: liveLine(),
    phase: frontDock()?.querySelector('[data-testid="activity-text"]')?.dataset.phase ?? null,
    running: runningStep(),
    lines: window.__lines,
    turn: JSON.parse(turnState(frontDock())),
  });
})()`;

it("says the agent's own words through their steps, a step's description, then a verb", async () => {
  await openProjectSwitcher(app);
  await runWait(`return !!byText('button', 'New project');`, {
    timeoutMs: 120_000,
    label: "onboarding",
  });
  await run(`byText('button', 'New project').click(); return true;`);
  await runWait(
    `const input = $('[data-testid="project-name-input"]');
     if (!input) return false; setReactValue(input, 'live-line'); return true;`,
    { label: "project name input" },
  );
  await runWait(
    `const create = $('[data-testid="project-submit"]');
     if (!create || create.disabled) return false; create.click(); return true;`,
    { label: "create project" },
  );
  await waitForProjectWorkspace({ app, name: "live-line" });
  await runWait("return !!$('[data-workspace-ready]');", {
    timeoutMs: 60_000,
    label: "workspace ready",
  });
  await run("pressKey('n', { metaKey: true }); return true;");
  await runWait("return !!composer();", {
    timeoutMs: 20_000,
    label: "a chat to write in",
  });
  // Every line the activity line shows, in order.
  await run(`
    window.__lines = [];
    const look = () => {
      const text = liveLine();
      if (text && window.__lines.at(-1) !== text) window.__lines.push(text);
    };
    window.__lineObserver = new MutationObserver(look);
    window.__lineObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    return true;`);
  await run(`
    const input = composer(); input.focus();
    setReactValue(input, 'Fix the parser and keep the live line honest');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return true;`);
  /** The step under way, as its row says it, and the line beside it. */
  const says = (step: string, line: string) =>
    runWait(
      `return runningStep()?.startsWith(${JSON.stringify(step)}) === true &&
         liveLine() === ${JSON.stringify(line)};`,
      {
        timeoutMs: 60_000,
        label: `"${line}" on the line while "${step}" runs`,
        explain: turnShown,
      },
    );
  // The agent's words hold the line through the steps they lead to.
  await says("Find where the parser walks scopes", "Reading the parser");
  release(1);
  await says("Read the walker", "Reading the parser");
  release(2);
  // The agent said nothing of this one: its own description, as its row
  // says it.
  await says("Run the parser tests", "Run the parser tests");
  release(3);
  // A bare command: the verb Work derives from it.
  await says("$ git diff --stat", "Working with git...");
  release(4);
  await runWait(
    `const log = frontDock()?.querySelector('[role="log"]');
     return !!log && log.textContent.includes('the parser tests pass') &&
       !log.querySelector('[data-testid="chat-activity"]');`,
    { timeoutMs: 60_000, label: "the turn answered", explain: turnShown },
  );
  const lines = await run<string[]>(
    "window.__lineObserver.disconnect(); return window.__lines;",
  );
  const at = (line: string) => lines.indexOf(line);
  // The agent's words, then a described step, then a bare command's verb.
  expect(at("Reading the parser")).toBeGreaterThanOrEqual(0);
  expect(at("Run the parser tests")).toBeGreaterThan(at("Reading the parser"));
  expect(at("Working with git...")).toBeGreaterThan(at("Run the parser tests"));
  // The steps the agent's words led to never took the line from them.
  expect(lines).not.toContain("Find where the parser walks scopes");
  expect(lines).not.toContain("Read the walker");
  expect(app.getRendererErrors()).toEqual([]);
});
