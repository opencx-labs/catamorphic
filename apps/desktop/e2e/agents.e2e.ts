import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AppHandle,
  focusWindow,
  launchApp,
  openProjectSwitcher,
  setReactValueJs,
  waitForProjectWorkspace,
  workspaceDomHelpersJs,
} from "./harness.js";
import { addSidebarSections, CHATS_SECTION } from "./sidebar-config.js";

/**
 * Agent commands and profile switching, on their own app instance: these
 * flows mutate global state (the default agent, the profile roster), so
 * they start from a pristine userData dir instead of inheriting app.e2e's
 * accumulated workspace. In e2e mode the default profile is seeded with
 * two fake-backed agents ("Fake Agent" the default, "Other Fake").
 */

let app: AppHandle;
let startupProjectId: string;

beforeAll(async () => {
  app = await launchApp();
  startupProjectId = await waitForProjectWorkspace({
    app,
    name: "Default Project",
  });
  await openProjectSwitcher(app);
});

afterAll(async () => {
  await app?.stop();
});

const helpers = `
  ${workspaceDomHelpersJs}
  const byText = (selector, text) =>
    $$(selector).find((el) => el.textContent.trim().includes(text));
  const visibleDock = () => {
    const docks = $$('section[data-chat-local-id]').filter((el) =>
      !el.closest('[inert]') && el.getBoundingClientRect().width > 0 &&
      el.querySelector('[data-composer-input]'));
    return docks.find((el) => el.dataset.floatingChat === 'true') ??
      docks.find((el) => el.contains(document.activeElement)) ?? docks[0];
  };
  ${setReactValueJs}
  const pressKey = (key, mods = {}) =>
    window.dispatchEvent(new KeyboardEvent('keydown',
      { key, bubbles: true, cancelable: true, ...(mods.metaKey && !/Mac/.test(navigator.platform) ? { ...mods, metaKey: false, ctrlKey: true } : mods) }));
  const paletteInput = () => (
    $$('[aria-label="Search commands, pages, and more"]')
      .find((el) => document.activeElement === el) ??
    $$('[aria-label="Search commands, pages, and more"]')
      .find((el) => !el.closest('[inert]'))
  );
  const wizardVisible = () => {
    const wizard = $$('[data-testid="agent-wizard"]')
      .find((el) => !el.closest('[inert]'));
    return !!wizard;
  };
  const paletteRows = () => {
    const input = paletteInput();
    if (!input) return [];
    return [...input.closest('[role="dialog"]').querySelectorAll('[role="option"]')];
  };
`;

const run = <T>(body: string) =>
  app.eval<T>(`(() => { ${helpers}\n${body} })()`);
const runWait = <T>(
  body: string,
  opts?: { timeoutMs?: number; label?: string },
) => app.waitFor<T>(`(() => { ${helpers}\n${body} })()`, opts);

const openFreshChat = async (label: string) => {
  const previousId = await run<string | null>(
    `return visibleDock()?.dataset.chatLocalId ?? null;`,
  );
  await run(`
    pressKey('n', { metaKey: true });
    return true;
  `);
  await runWait(
    `const dock = visibleDock();
     return !!dock && dock.dataset.chatLocalId !== ${JSON.stringify(previousId)};`,
    { timeoutMs: 30_000, label },
  );
};

/**
 * The visible chat's turn has ended: a message sent now starts a turn of
 * its own instead of reaching the one still finishing (ADR 0240).
 */
const settled = (label = "the turn before settled") =>
  runWait(
    `return !visibleDock()?.querySelector('[data-testid="chat-stop"]');`,
    {
      timeoutMs: 30_000,
      label,
    },
  );

const ensurePalette = async () => {
  await run(
    `if (!paletteInput()) pressKey('p', { metaKey: true }); return true;`,
  );
  await runWait(`return !!paletteInput();`, { label: "palette open" });
};

// Backspace on an empty input pops any stale chip (mode or picker).
const resetPalette = async () => {
  await run(`
    setReactValue(paletteInput(), '');
    paletteInput().dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Backspace', bubbles: true, cancelable: true }));
    return true;
  `);
};

// Options commit on mousedown (so the input's focus never flickers).
const pickOption = (text: string) => `
  const opt = paletteRows().find((el) => el.textContent.includes('${text}'));
  if (!opt) return false;
  opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  return true;
`;

const openPicker = async (command: string, chip: string) => {
  await ensurePalette();
  await resetPalette();
  await run(`setReactValue(paletteInput(), '${command}'); return true;`);
  await runWait(pickOption(command), { label: `${command} row` });
  await runWait(
    `const c = $('[data-testid="palette-mode-chip"]');
     return !!c && c.textContent.includes('${chip}');`,
    { label: `${chip} chip active` },
  );
};

// Escape is handled by the overlay's capture-phase window listener.
const paletteEscape = `
  window.dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true, cancelable: true }));
  return true;
`;

describe("agents and profiles", () => {
  it("boots into a project workspace", async () => {
    await runWait(`return !!byText('button', 'New project');`, {
      timeoutMs: 60_000,
      label: "empty state",
    });
    await run(`byText('button', 'New project').click(); return true;`);
    await runWait(`return !!$('[data-testid="project-name-input"]');`);
    await run(`
      setReactValue($('[data-testid="project-name-input"]'), 'e2e-agents');
      return true;
    `);
    await runWait(
      `const btn = $('[data-testid="project-submit"]');
       if (btn && !btn.disabled) { btn.click(); return true; } return false;`,
      { label: "project submit enabled" },
    );
    await waitForProjectWorkspace({ app, name: "e2e-agents" });
    await runWait(
      `return !!byText('[role="tab"], button', 'New Tab') &&
              !!$('textarea[placeholder*="Search or ask"]') &&
              !wizardVisible() &&
              !byText('[role="tab"], button', 'Set up agent');`,
      { timeoutMs: 60_000, label: "palette New Tab after project creation" },
    );
    // Chats as a sidebar list, for the session inspector below.
    await addSidebarSections(app, [CHATS_SECTION]);
  });

  it("hides palette actions that cannot affect the empty workspace", async () => {
    await ensurePalette();
    await resetPalette();
    await run(`setReactValue(paletteInput(), '>'); return true;`);
    await runWait(
      `const text = paletteRows().map((row) => row.textContent).join('\\n');
       return text.includes('New browser tab') &&
              !text.includes('Minimize/restore chat') &&
              !text.includes('Open chat as tab') &&
              !text.includes('Previous chat') &&
              !text.includes('Next chat') &&
              !text.includes('Previous tab') &&
              !text.includes('Next tab') &&
              !text.includes('Split with previous tab') &&
              !text.includes('Reopen closed tab');`,
      { label: "only actionable commands shown" },
    );
    await run(paletteEscape);
  });

  it("changes the default agent through the palette picker", async () => {
    await openPicker("Change default agent", "Default agent");
    // The current default carries the check chip and sits first in the
    // unfiltered list.
    await runWait(
      `const rows = paletteRows();
       return rows.some((el) => el.textContent.includes('Fake Agent') &&
                                el.querySelector('[data-testid="palette-current"]')) &&
              rows.some((el) => el.textContent.includes('Other Fake'));`,
      { label: "agent rows with current-default marker" },
    );
    await run(pickOption("Other Fake"));
    await openPicker("Change default agent", "Default agent");
    await runWait(
      `const rows = paletteRows();
       const marked = rows.find((el) =>
         el.querySelector('[data-testid="palette-current"]'));
       return !!marked && marked.textContent.includes('Other Fake') &&
              rows.indexOf(marked) === 0;`,
      { label: "default moved to Other Fake and pinned first" },
    );
    // Layered defaults (ADR 0056): inside a project the pick is this
    // user's per-project override; the GLOBAL default is untouched.
    await runWait(
      `return window.catamorphicDesktop.agentsList().then((data) => {
         const overridden = Object.values(data.projectDefaults ?? {}).some(
           (id) => data.agents.find((agent) => agent.id === id)?.name === 'Other Fake');
         const globalName = data.agents.find(
           (agent) => agent.id === data.defaultAgentId)?.name;
         return overridden && globalName === 'Fake Agent';
       });`,
      { label: "override set; global default untouched" },
    );
    // The way back down the layers: a clear-override row is offered while
    // an override is set, and picking it restores the layers below.
    // NB: pickOption interpolates into a single-quoted string — no
    // apostrophes in the matcher.
    await runWait(pickOption("Use the project"), {
      label: "clear-override row",
    });
    await openPicker("Change default agent", "Default agent");
    await runWait(
      `const rows = paletteRows();
       const marked = rows.find((el) =>
         el.querySelector('[data-testid="palette-current"]'));
       return !!marked && marked.textContent.includes('Fake Agent') &&
              !rows.some((el) => el.textContent.includes("Use the project's default"));`,
      { label: "override cleared; current back on the global default" },
    );
    await runWait(
      `return window.catamorphicDesktop.agentsList().then((data) =>
         Object.keys(data.projectDefaults ?? {}).length === 0);`,
      { label: "projectDefaults empty after clear" },
    );
    await run(paletteEscape);
  });

  it("offers switch-agent only while a chat is focused", async () => {
    // No chat focused yet: the session-scoped command is absent.
    await ensurePalette();
    await resetPalette();
    await run(`setReactValue(paletteInput(), '>switch agent'); return true;`);
    await runWait(
      `return paletteInput()?.value === '>switch agent' &&
              !paletteRows()
                .some((el) => el.textContent.includes('Switch agent for this chat'));`,
      { label: "no switch-agent row without a chat" },
    );
    await run(paletteEscape);

    // Focus a chat; the command appears. The dock's + floats it (Cmd+N
    // would open it in the New Tab in front, which Escape does not close).
    await runWait(
      `const plus = $('[data-dock-rail] button[aria-label="New chat"]'); plus?.click(); return !!plus;`,
      { label: "the dock's +" },
    );
    await runWait(`return !!visibleDock();`, { label: "chat focused" });
    await ensurePalette();
    await resetPalette();
    await run(`setReactValue(paletteInput(), '>switch agent'); return true;`);
    await runWait(
      `return paletteRows()
        .some((el) => el.textContent.includes('Switch agent for this chat'));`,
      { label: "switch-agent row while chat focused" },
    );
    // Enter the picker and move the chat to the other agent.
    await runWait(pickOption("Switch agent for this chat"), {
      label: "switch-agent picker",
    });
    await runWait(
      `const c = $('[data-testid="palette-mode-chip"]');
       return !!c && c.textContent.includes('Chat agent');`,
      { label: "chat-agent chip" },
    );
    await run(pickOption("Fake Agent"));
    // Dismiss the chat; the command disappears with it.
    await run(`pressKey('Escape'); return true;`);
    await runWait(`return !visibleDock();`, { label: "chat dismissed" });
    await ensurePalette();
    await resetPalette();
    await run(`setReactValue(paletteInput(), '>switch agent'); return true;`);
    // The dismissal is an animated close — the chat leaves the workspace
    // when its exit tween ends, so the row disappears shortly after.
    await runWait(
      `return paletteInput()?.value === '>switch agent' &&
              !paletteRows()
                .some((el) => el.textContent.includes('Switch agent for this chat'));`,
      { label: "switch-agent row gone after dismissal" },
    );
    await run(paletteEscape);
  });

  it("changes the default agent's effort through the effort picker", async () => {
    await openPicker("Change model effort", "Effort");
    // Each level by the harness's own name and nothing else; the current
    // one carries the check chip, and the five rows (ADR 0056: low → max)
    // keep their order (marked, never reordered).
    const levels = `paletteRows().filter((el) => el.dataset.itemId?.startsWith('pick:effort:'))`;
    const named = (name: string) =>
      `(${levels}).find((el) => el.dataset.itemId === 'pick:effort:${name}')`;
    await runWait(
      `return !!${named("medium")}?.querySelector('[data-testid="palette-current"]') &&
              !${named("high")}?.querySelector('[data-testid="palette-current"]');`,
      { label: "effort rows with current marker" },
    );
    await runWait(
      `const rows = ${levels};
       const names = rows.map((el) => el.querySelector('span.truncate')?.textContent);
       return JSON.stringify(names) === JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max']) &&
              rows.every((el) => el.querySelectorAll('span.truncate').length === 1);`,
      { label: "effort rows keep low→max order, names only" },
    );
    await run(
      `const opt = ${named("high")}; opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return true;`,
    );
    await openPicker("Change model effort", "Effort");
    await runWait(
      `return !!${named("high")}?.querySelector('[data-testid="palette-current"]');`,
      { label: "current effort moved to high" },
    );
    await run(paletteEscape);
  });

  it("changes a Claude Code agent's own permission mode through the palette (ADR 0182)", async () => {
    const before = await app.eval<{ defaultAgentId: string | null }>(
      `window.catamorphicDesktop.agentsList()`,
    );
    const created = await app.eval<{
      id: string;
      sandboxing: string;
      harnessPermissions: { permissionMode?: string };
    }>(
      `window.catamorphicDesktop.agentsCreate({harness:'claude-code',auth:'local',name:'Claude modes'})`,
    );
    // Tests never run the host's own Claude Code (ADR 0196): Work's copy.
    expect(
      await app.eval(`window.catamorphicDesktop.claudeCodeStatus()`),
    ).toMatchObject({ using: "work", installed: null });
    // Local agents default to full freedom in both settings (ADR 0140).
    expect(created.sandboxing).toBe("publish");
    expect(created.harnessPermissions).toEqual({
      permissionMode: "bypassPermissions",
    });
    const id = JSON.stringify(created.id);
    await app.eval(`window.catamorphicDesktop.agentsSetDefault(${id})`);
    // No chat focused: the picker targets the default agent.
    await openPicker("Change permission mode", "Permission mode");
    await runWait(
      `const rows = paletteRows();
       return rows.length === 6 &&
              rows[0].textContent.includes('Default') &&
              rows[5].textContent.includes('Bypass permissions') &&
              !!rows[5].querySelector('[data-testid="palette-current"]');`,
      { label: "Claude Code's own modes, bypass current" },
    );
    await run(pickOption("Plan"));
    await runWait(
      `return window.catamorphicDesktop.agentsList().then((data) =>
         data.agents.find((agent) => agent.id === ${id})
           ?.harnessPermissions?.permissionMode === 'plan');`,
      { label: "permission mode saved on the agent" },
    );
    await openPicker("Change permission mode", "Permission mode");
    await runWait(
      `return paletteRows().some((el) => el.textContent.includes('Plan') &&
         el.querySelector('[data-testid="palette-current"]'));`,
      { label: "current permission mode moved to plan" },
    );
    // Agent picker rows name each agent's permission mode.
    await openPicker("Change default agent", "Default agent");
    await runWait(
      `return paletteRows().some((el) =>
         el.textContent.includes('Claude modes') && el.textContent.includes('Plan'));`,
      { label: "agent row detail shows the permission mode" },
    );
    await run(paletteEscape);
    await app.eval(
      `window.catamorphicDesktop.agentsSetDefault(${JSON.stringify(before.defaultAgentId)})`,
    );
  });

  it("clicking beside the picker panel closes the OVERLAY palette (click-away)", async () => {
    // The overlay specifically (Cmd+P) — the New Tab palette is a page and
    // exempt from click-away. Its input takes focus on open.
    const overlayInput = `$$('[aria-label="Search commands, pages, and more"]')
      .find((el) => el.closest('.fixed') && !el.closest('[inert]'))`;
    await run(
      `if (!(${overlayInput})) pressKey('p', { metaKey: true }); return true;`,
    );
    await runWait(`return !!(${overlayInput});`, { label: "overlay palette" });
    await run(
      `setReactValue(${overlayInput}, 'Change model effort'); return true;`,
    );
    await runWait(
      `const input = ${overlayInput};
       const rows = [...input.closest('[role="dialog"]').querySelectorAll('[data-item-id]')];
       const opt = rows.find((el) => el.textContent.includes('Change model effort'));
       if (!opt) return false;
       opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
       return true;`,
      { label: "enter effort picker in the overlay" },
    );
    await runWait(
      `const input = ${overlayInput};
       return !!input && !!input.closest('[role="dialog"]').querySelector('[data-testid="palette-mode-chip"]');`,
      { label: "overlay in picker mode" },
    );
    // A mousedown at the far left, level with the panel: that band used to
    // be swallowed by the panel's centering wrapper.
    await run(`
      const input = ${overlayInput};
      const rect = input.getBoundingClientRect();
      const target = document.elementFromPoint(8, rect.top + 4);
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 8, clientY: rect.top + 4 }));
      return true;
    `);
    await runWait(`return !(${overlayInput});`, {
      label: "overlay closed by click-away",
    });
  });

  it("changes the current agent's model through the model picker", async () => {
    // No chat focused → the target is the profile's default agent
    // (ai-sdk/anthropic here, so the typed-id row is the path).
    await openPicker("Change model", "Model");
    // Supported values arrive from the harness (stubbed in e2e) — listed,
    // not hardcoded.
    await runWait(
      `return paletteRows().some((el) => el.textContent.includes('Fake Model A')) &&
              paletteRows().some((el) => el.textContent.includes('Fake Model B'));`,
      { label: "harness-supplied model rows" },
    );
    // Each row is titled by the harness's display name, with the id it
    // sends beside it: an alias shows its resolved, versioned id.
    await runWait(
      `const parts = (id) => {
         const row = paletteRows().find((el) => el.dataset.itemId === 'pick:model:' + id);
         return row ? [...row.querySelectorAll('span.truncate')].map((el) => el.textContent) : null;
       };
       return JSON.stringify(parts('fake-model-a')) === JSON.stringify(['Fake Model A', 'fake-model-a-2.1']) &&
              JSON.stringify(parts('fake-model-b')) === JSON.stringify(['Fake Model B', 'fake-model-b']);`,
      { label: "display name titles, ids beside them" },
    );
    // Typing finds a model by its name or by an id it shows.
    for (const query of ["model b", "fake-model-a-2.1"]) {
      await run(
        `setReactValue(paletteInput(), ${JSON.stringify(query)}); return true;`,
      );
      await runWait(
        `return paletteRows()[0]?.dataset.itemId === ${JSON.stringify(
          query === "model b"
            ? "pick:model:fake-model-b"
            : "pick:model:fake-model-a",
        )};`,
        { label: `search "${query}" finds its model first` },
      );
    }
    await run(`setReactValue(paletteInput(), 'my-custom-model'); return true;`);
    await runWait(pickOption('Use "my-custom-model"'), {
      label: "typed model row",
    });
    await runWait(
      `return window.catamorphicDesktop.agentsList().then((data) =>
        data.agents.find((agent) => agent.id === data.defaultAgentId)
          ?.model === 'my-custom-model');`,
      { label: "default agent's model updated" },
    );
    // Re-entering the picker shows the pick as current — pinned to the
    // top of the unfiltered list with the check chip.
    await openPicker("Change model", "Model");
    await runWait(
      `return paletteRows().some((el) =>
        el.textContent.includes('my-custom-model') &&
        el.querySelector('[data-testid="palette-current"]'));`,
      { label: "current marker on the new model" },
    );
    await runWait(
      `const first = paletteRows()[0];
       return !!first && first.textContent.includes('my-custom-model');`,
      { label: "current model pinned first while unfiltered" },
    );
    await run(paletteEscape);
  });

  it("commits the Ask agent chip from the chat alias", async () => {
    await ensurePalette();
    await resetPalette();
    await run(`setReactValue(paletteInput(), 'chat'); return true;`);
    await run(`
      paletteInput().dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Tab', bubbles: true, cancelable: true }));
      return true;
    `);
    await runWait(
      `const chip = $('[data-testid="palette-mode-chip"]');
       return !!chip && chip.textContent.includes('Ask agent') &&
              (paletteInput().value ?? paletteInput().textContent) === '';`,
      { label: "agent chip committed from 'chat'" },
    );
    await resetPalette();
    await runWait(`return !$('[data-testid="palette-mode-chip"]');`, {
      label: "chip popped",
    });
    await run(paletteEscape);
  });

  it("shows the agent's account in the picker row detail", async () => {
    // The seeded fake agents are built-in/Anthropic on an API key: the
    // detail names the provider and the auth, not the harness.
    // as faded detail beside the harness label.
    await openPicker("Change default agent", "Default agent");
    await runWait(
      `return paletteRows().some((el) =>
        el.textContent.includes('Anthropic') &&
        el.textContent.includes('API key'));`,
      { label: "provider and auth detail on agent rows" },
    );
    await run(paletteEscape);
  });

  it("switches profile in place under the veil when only New Tabs are open", async () => {
    // This policy case intentionally owns one project. Reload preserves the
    // startup Default Project too, so remove only that disposable fixture.
    const selectedProjectId = await waitForProjectWorkspace({
      app,
      name: "e2e-agents",
    });
    const startup = await app.eval<{
      projectIds: string[];
      profileName: string;
      profileProjectIds: string[];
    }>(`(async () => {
      const initial = await window.catamorphicDesktop.workspaceInitial();
      const profiles = await window.catamorphicDesktop.profilesList();
      const profile = profiles.profiles.find(item => item.id === profiles.defaultProfileId);
      return {
        projectIds: initial.projectIds,
        profileName: profile?.name,
        profileProjectIds: profile?.projectIds,
      };
    })()`);
    expect(startup.profileName).toBe("Default Profile");
    expect(startupProjectId).not.toBe(selectedProjectId);
    expect(startup.profileProjectIds).toEqual(
      expect.arrayContaining([startupProjectId, selectedProjectId]),
    );
    expect([...startup.projectIds].sort()).toEqual(
      [startupProjectId, selectedProjectId].sort(),
    );
    await app.eval(
      `window.catamorphicDesktop.deleteProject({projectId: ${JSON.stringify(startupProjectId)}})`,
    );
    await runWait(
      `return document.querySelectorAll('[data-project-runtime]').length === 1 && !!byText('button', 'New Tab');`,
      { label: "one workspace with a New Tab" },
    );
    // A workspace with only a New Tab is empty, so switching runs in place. The 200ms veil fades can slip
    // between 200ms polls; observe the DOM from inside the page instead.
    await run(`
      window.__veilSeen = false;
      const check = () => {
        if (document.querySelector('[class*="animate-profile-veil"]')) {
          window.__veilSeen = true;
        }
      };
      new MutationObserver(check).observe(document.body,
        { childList: true, subtree: true });
      check();
      return true;
    `);

    await run(
      `byText('button[aria-haspopup="dialog"]', 'Default Profile').click(); return true;`,
    );
    await runWait(`return !!byText('button', 'New profile');`, {
      label: "profile menu open",
    });
    await run(`byText('button', 'New profile').click(); return true;`);
    await runWait(`return !!$('input[placeholder="Profile name"]');`, {
      label: "profile name input",
    });
    await run(`
      const input = $('input[placeholder="Profile name"]');
      setReactValue(input, 'Work');
      input.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    `);
    await runWait(
      `return window.__veilSeen === true &&
              !$('[class*="animate-profile-veil"]') &&
              !!byText('button[aria-haspopup="dialog"]', 'Work');`,
      { timeoutMs: 15_000, label: "veil played and settled on Work" },
    );
    await waitForProjectWorkspace({ app, name: "Default Project" });
    await app.waitFor(
      `!!document.querySelector('[data-workspace-visible=true] nav[aria-label="Tutorial steps"]')`,
      { label: "Work profile's first project shows onboarding" },
    );

    // The fresh profile's Default Project only has onboarding, which also
    // counts as empty. Switching back restores the previously selected project.
    await run(
      `byText('button[aria-haspopup="dialog"]', 'Work').click(); return true;`,
    );
    await runWait(`return !!byText('button', 'Default Profile');`, {
      label: "profile menu lists Default Profile",
    });
    await run(`byText('button', 'Default Profile').click(); return true;`);
    await waitForProjectWorkspace({ app, name: "e2e-agents" });
    await runWait(
      `return !$('[class*="animate-profile-veil"]') &&
              !!byText('button[aria-haspopup="dialog"]', 'Default Profile') &&
              !!byText('[role="tab"], button', 'New Tab');`,
      { timeoutMs: 15_000, label: "back on the default profile workspace" },
    );
  });

  it("highlights the surface a scoped command targets", async () => {
    // Force the OVERLAY palette: a palette tab keeps its selection (and
    // thus its highlight) after Escape, so the clear-on-close behavior
    // belongs to the overlay only.
    const overlayInput = `(
      $$('[aria-label="Search commands, pages, and more"]')
        .find((el) => el.closest('.fixed') && !el.closest('[inert]'))
    )`;
    const ensureOverlay = async () => {
      await run(
        `if (!(${overlayInput})) pressKey('p', { metaKey: true }); return true;`,
      );
      await runWait(`return !!(${overlayInput});`, { label: "overlay open" });
    };

    // "Close tab" with no floating chat targets the active tab: the tab
    // gets the accent border while the row is highlighted.
    await ensureOverlay();
    await run(`setReactValue(${overlayInput}, '>close tab'); return true;`);
    try {
      await runWait(
        `const target = $('[data-palette-target]');
         return !!target && target.textContent.includes('New Tab');`,
        { label: "active tab highlighted for close-tab" },
      );
    } catch (error) {
      const debug = await run<unknown>(`
        return {
          targets: $$('[data-palette-target]').map((el) => el.textContent.trim().slice(0, 40)),
          overlay: !!(${overlayInput}),
          value: (${overlayInput})?.value,
          rows: (${overlayInput})
            ? [...(${overlayInput}).closest('[role="dialog"]').querySelectorAll('[role="option"]')]
                .map((el) => el.textContent.trim().slice(0, 40))
            : null,
          tabs: $$('[role="tab"]').map((el) => el.textContent.trim()),
        };
      `);
      console.log("highlight-debug:", JSON.stringify(debug));
      throw error;
    }
    await run(paletteEscape);
    await runWait(`return !$('[data-palette-target]');`, {
      label: "highlight cleared when the palette closes",
    });

    // With a floating chat focused, session-scoped commands target it:
    // the dock's border goes accent while the row is highlighted. The
    // dock's + floats it over the New Tab (Cmd+N would open it there).
    await runWait(
      `const plus = $('[data-dock-rail] button[aria-label="New chat"]'); plus?.click(); return !!plus;`,
      { label: "the dock's +" },
    );
    await runWait(`return !!visibleDock();`, { label: "chat focused" });
    await ensureOverlay();
    await run(`setReactValue(${overlayInput}, '>switch agent'); return true;`);
    await runWait(
      `const dock = visibleDock();
       return !!dock && dock.hasAttribute('data-palette-target');`,
      { label: "floating dock highlighted for switch-agent" },
    );
    // The highlight survives into the picker (still the same target).
    await runWait(
      `const dlg = (${overlayInput}).closest('[role="dialog"]');
       const opt = [...dlg.querySelectorAll('[role="option"]')]
         .find((el) => el.textContent.includes('Switch agent for this chat'));
       if (!opt) return false;
       opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
       return true;`,
      { label: "enter switch-agent picker" },
    );
    await runWait(
      `const dock = visibleDock();
       return !!dock && dock.hasAttribute('data-palette-target');`,
      { label: "dock stays highlighted inside the picker" },
    );
    await run(paletteEscape);
    await runWait(`return !$('[data-palette-target]');`, {
      label: "highlight cleared after closing",
    });
    await run(`pressKey('Escape'); return true;`);
    await runWait(`return !visibleDock();`, { label: "chat dismissed" });
  });

  it("opens the agent wizard from the palette command", async () => {
    await ensurePalette();
    await resetPalette();
    await run(`setReactValue(paletteInput(), '>set up'); return true;`);
    await runWait(pickOption("Set up a new agent"), {
      label: "setup-agent command",
    });
    await runWait(`return wizardVisible();`, {
      label: "wizard modal open",
    });
    await run(paletteEscape);
    await runWait(`return !$('[data-testid="agent-wizard"]');`, {
      label: "wizard modal exit and focus handoff completed",
    });
  });

  it("onboards an agent-less profile through the wizard", async () => {
    // Wait out any closing chat dock from earlier tests.
    await runWait(
      `return $$('section[aria-label]')
        .filter((el) => el.querySelector('[data-composer-input]')).length === 0;`,
      { label: "no chat docks mounted" },
    );

    // Emptying the roster adds Tutorial without taking focus from existing
    // work. Open its closable tab before exercising skip and chat gating.
    await run(`
      return window.catamorphicDesktop.agentsList().then((data) =>
        Promise.all(data.agents.map((agent) =>
          window.catamorphicDesktop.agentsRemove(agent.id))));
    `);
    const tutorial = await runWait<{ x: number; y: number; key: string }>(
      `const button = $$('button.workspace-tab-label').find(el => el.querySelector('.workspace-tab-title')?.textContent.trim() === 'Tutorial');
       const tab = button?.closest('[data-point-key]');
       if (!button || !tab || button.closest('[inert]') ||
         !button.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
         tab.getAnimations({subtree:true}).some(animation =>
           animation.effect?.getTiming().iterations !== Infinity &&
           (animation.pending || animation.playState === 'running' || animation.playState === 'paused'))) return false;
       const rect = button.getBoundingClientRect();
       const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
       return rect.width > 0 && rect.height > 0 && button.contains(document.elementFromPoint(x,y)) &&
         {x,y,key:tab.dataset.pointKey};`,
      { label: "auto-opened Tutorial tab ready for a native click" },
    ).catch(async (error: unknown) => {
      const state =
        await run(`return $$('button.workspace-tab-label').map(button => {
        const tab = button.closest('[data-point-key]');
        const rect = button.getBoundingClientRect();
        return {
          text: button.textContent, key: tab?.dataset.pointKey,
          inert: !!button.closest('[inert]'), visible: button.checkVisibility({opacityProperty:true,visibilityProperty:true}),
          rect: {x:rect.x,y:rect.y,width:rect.width,height:rect.height},
          hit: document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.outerHTML.slice(0,250),
          animations: tab?.getAnimations({subtree:true}).map(animation => ({
            state:animation.playState,pending:animation.pending,iterations:animation.effect?.getTiming().iterations,
            target:animation.effect?.target?.outerHTML.slice(0,150),
          })),
        };
      });`);
      throw new Error(`Tutorial tab readiness: ${JSON.stringify(state)}`, {
        cause: error,
      });
    });
    await app.clickPointer(tutorial);
    await runWait(
      `return $$('[data-point-key]').some(tab => tab.dataset.pointKey === ${JSON.stringify(tutorial.key)} &&
        tab.querySelector('button.workspace-tab-label[aria-current="true"]')) &&
        !!$('[data-testid="onboarding"]:not([inert], [inert] *)');`,
      { label: "the clicked Tutorial tab selected and visible" },
    );

    // Closing the tab skips setup entirely…
    await run(`pressKey('w', { metaKey: true }); return true;`);
    await runWait(`return !wizardVisible();`, {
      label: "setup tab closed (skipped)",
    });

    // …but starting a chat brings the same wizard back as a modal, and no
    // chat opens.
    await run(`pressKey('n', { metaKey: true }); return true;`);
    await runWait(`return wizardVisible();`, {
      label: "wizard modal gates the chat",
    });
    const dockCount = await run<number>(
      `return $$('section[aria-label]')
        .filter((el) => !el.inert && el.querySelector('[data-composer-input]')).length;`,
    );
    if (dockCount !== 0) throw new Error("chat opened despite no agents");

    // The free path creates an OpenRouter agent (the e2e login shortcut
    // stamps its credential) and the wizard dismisses itself.
    await run(`
      $$('[data-testid="agent-wizard-free"]')
        .find((el) => !el.closest('[inert]'))
        .click();
      return true;
    `);
    await runWait(`return !wizardVisible();`, {
      timeoutMs: 15_000,
      label: "wizard done and closed",
    });
    await runWait(
      `return window.catamorphicDesktop.agentsList().then((data) =>
        data.agents.length === 1 &&
        data.agents[0].name === 'OpenRouter' &&
        data.agents[0].provider === 'openrouter' &&
        data.agents[0].hasApiKey);`,
      { label: "OpenRouter agent created with a stamped credential" },
    );

    // The onboarding description is the only user-facing place that calls
    // out the zero-cost path. Agent names and model pickers stay neutral.
    await openPicker("Change model", "Model");
    await runWait(
      `const rows = paletteRows();
       return rows.length > 0 &&
              rows.some((row) => row.textContent.includes('Automatic model')) &&
              rows.every((row) =>
                !row.textContent.includes('Best free model') &&
                !row.textContent.includes(' · free'));`,
      { label: "OpenRouter model picker uses neutral wording" },
    );
    await run(paletteEscape);

    // Chats flow again on the onboarded agent.
    await run(`pressKey('n', { metaKey: true }); return true;`);
    await runWait(`return !!visibleDock();`, { label: "chat opens" });
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'hello free agent');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return $$('[role="log"] article')
        .some((el) => el.textContent.includes('You said: hello free agent'));`,
      { timeoutMs: 30_000, label: "reply from the onboarded agent" },
    );
  });

  it("rewrites provider credential rejections into an actionable error", async () => {
    // A dead key must not surface as the provider's bare 401 body
    // ("User not found." — OpenRouter's) with no way forward. The fake
    // fails the turn with that exact text; the chat must show the rewrite
    // naming the agent and pointing at Settings, original preserved.
    await runWait(`return !!visibleDock();`, { label: "chat still open" });
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'please fail with an auth error');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return $$('[role="log"] article').some((el) =>
        el.textContent.includes(
          'OpenRouter rejected the credentials of the "OpenRouter" agent') &&
        el.textContent.includes('User not found.') &&
        el.textContent.includes('Settings'));`,
      { timeoutMs: 30_000, label: "friendly auth error in the chat" },
    );
    // The raw body alone must never be the whole message.
    const bare = await run<boolean>(`
      return $$('[role="log"] article')
        .some((el) => el.textContent.trim() === 'User not found.');
    `);
    if (bare) throw new Error("raw provider 401 body leaked into the chat");

    // The card offers Retry: the turn re-runs IN PLACE (no new user
    // message) and the recovered reply replaces the failure.
    await runWait(
      `const btn = $('[data-testid="chat-retry"]');
       if (!btn) return false; btn.click(); return true;`,
      { label: "retry button on the error card" },
    );
    await runWait(
      `return $$('[role="log"] article, [role="log"] div')
        .some((el) => el.textContent.includes('Recovered after reconnecting.'));`,
      { timeoutMs: 30_000, label: "retried turn recovered" },
    );
    const userEchoes = await run<number>(`
      return $$('[role="log"] *').filter((el) =>
        el.childElementCount === 0 &&
        el.textContent.trim() === 'please fail with an auth error').length;
    `);
    if (userEchoes > 1) {
      throw new Error("retry duplicated the user message in the timeline");
    }
  });

  it("a successful reconnect retries the failed turn on its own", async () => {
    await runWait(`return !!visibleDock();`, { label: "chat open" });
    await settled();
    // An earlier turn recovered the same way: this one's recovery is the next.
    const recovered = `return $$('[role="log"] article')
      .filter((el) => el.textContent.includes('Recovered after reconnecting.')).length;`;
    const before = await run<number>(recovered);
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'one more auth error please');
      ta.closest('form').requestSubmit();
      return true;
    `);
    // Account-auth OpenRouter agent → the card offers a one-click
    // reconnect beside Retry.
    await runWait(
      `return !!visibleDock()?.querySelector('[data-testid="chat-error-card"]:not([inert], [inert] *)') &&
              !!visibleDock()?.querySelector('[data-testid="chat-reauth"]:not([inert], [inert] *)');`,
      { timeoutMs: 30_000, label: "reconnect button on the auth card" },
    );
    await runWait(
      `const button = visibleDock()?.querySelector('[data-testid="chat-reauth"]:not([inert], [inert] *)');
      if (!button) return false; button.click(); return true;`,
      { label: "active reconnect control" },
    );
    // The e2e login stub completes ~immediately and stamps a NEW key —
    // which rebuilds the provider (production PKCE parity), so this
    // retry runs against a freshly re-anchored harness session. The
    // successful reconnect must retry the failed turn WITHOUT another
    // click or message.
    await runWait(`return (() => { ${recovered} })() > ${before};`, {
      timeoutMs: 30_000,
      label: "reconnect auto-retried the turn",
    });
    // The dead-retry regression: a re-anchored session routed through the
    // harness's native re-run answered "nothing to retry" forever. That
    // wording (old or new) must never land in the transcript here.
    const deadRetry = await run<boolean>(`
      return $$('[role="log"] article').some((el) =>
        el.textContent.includes('Nothing to retry') ||
        el.textContent.includes("can't be replayed"));
    `);
    if (deadRetry) {
      throw new Error("re-anchored retry dead-ended instead of re-running");
    }
  });

  it("auto-retries rate-limited turns with a visible countdown", async () => {
    await runWait(`return !!visibleDock();`, { label: "chat open" });
    // The recovered turn may still be finishing: a message now would reach
    // it rather than start a turn of its own (ADR 0240).
    await settled();
    // The ticker lives only for the 5 s backoff, and a loaded host can
    // spend that between two polls: record it as it renders instead.
    await run(`
      window.__retryTickerSeen = false;
      window.__retryTickerObserver?.disconnect();
      window.__retryTickerObserver = new MutationObserver(() => {
        if ($('[data-testid="chat-error-card"]') && $('[data-testid="chat-auto-retry"]')) {
          window.__retryTickerSeen = true;
          window.__retryTickerObserver.disconnect();
        }
      });
      window.__retryTickerObserver.observe(document.body, { childList: true, subtree: true });
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'please hit a rate limit');
      ta.closest('form').requestSubmit();
      return true;
    `);
    // The failure surfaces as a friendly card WITH the auto-retry ticker…
    try {
      await runWait(`return window.__retryTickerSeen === true;`, {
        timeoutMs: 30_000,
        label: "rate-limit card with auto-retry ticker",
      });
    } catch (error) {
      console.log(
        "rate-limit-debug:",
        JSON.stringify(
          await app.eval<unknown>(`(async () => { ${helpers}
            const { url } = await window.catamorphicDesktop.getServerState();
            const { items: projects } = await fetch(url + '/api/projects').then((r) => r.json());
            const turns = [];
            for (const project of projects) {
              const { items } = await fetch(url + '/api/projects/' + project.id + '/agent/sessions').then((r) => r.json());
              for (const session of items) {
                const detail = await fetch(url + '/api/projects/' + project.id + '/agent/sessions/' + session.id).then((r) => r.json());
                for (const turn of detail.snapshot.turns) {
                  const input = detail.snapshot.items.find((item) => item.id === turn.inputItemId);
                  turns.push([session.title, turn.ordinal, turn.status, turn.attemptCount, turn.retryAt, input?.text?.slice(0, 40), turn.error?.message?.slice(0, 60), turn.updatedAt]);
                }
              }
            }
            return { turns, dock: visibleDock()?.querySelector('[role="log"]')?.textContent.slice(-1500), now: new Date().toISOString() };
          })()`),
        ),
      );
      throw error;
    }
    // …and the scheduled retry (5s backoff) recovers without user action.
    await runWait(
      `return $$('[role="log"] article')
        .some((el) => el.textContent.includes('Recovered after the rate limit.'));`,
      { timeoutMs: 30_000, label: "auto-retry recovered on its own" },
    );
  });

  it("reaches the working agent with a message sent meanwhile, and interrupts for it on request", async () => {
    const interrupted = `return $$('[role="log"] div')
      .filter((el) => el.textContent.trim() === 'Interrupted').length;`;
    const before = await run<number>(interrupted);
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'respond slowly and wait for interruption');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return $('[role="log"] [data-testid="activity-text"]')?.textContent.trim() === 'Waiting...';`,
      { timeoutMs: 30_000, label: "slow turn running" },
    );
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'use the blue one');
      ta.closest('form').requestSubmit();
      return true;
    `);
    const sent = `$$('[role="log"] article[data-user-message]')
      .find((el) => el.textContent.includes('use the blue one'))`;
    // In the conversation at once, never queued: unread until the agent's
    // next step (ADR 0240).
    await runWait(
      `const message = ${sent};
      return !!message &&
        message.querySelector('[data-testid="chat-unread-line"]')?.dataset.unread === 'true' &&
        message.querySelector('[data-testid="chat-unread-state"]')?.textContent === 'Not read yet' &&
        // Offered once the session holds the message, not while it sends.
        !!message.querySelector('[data-testid="chat-steer-now"]') &&
        $$('[data-testid="chat-queued-message"]').length === 0;`,
      { timeoutMs: 20_000, label: "unread message in the conversation" },
    );
    await run(`
      ${sent}.querySelector('[data-testid="chat-steer-now"]').click();
      return true;
    `);
    // The agent stops its step and reads it, in the same turn.
    await runWait(
      `return !${sent}.querySelector('[data-unread]') &&
        $$('[role="log"] article').some((el) =>
          el.textContent.includes('take in these messages') && el.textContent.includes('use the blue one'));`,
      { timeoutMs: 30_000, label: "read now, in the same turn" },
    );
    expect(await run<number>(interrupted)).toBe(before);
  });

  describe("with queueing on", () => {
    // Saved preferences reach the window through a file watch, after the
    // save returns: wait until the window has heard.
    const setQueueing = async (on: boolean) => {
      const already = await app.eval<boolean>(
        `window.catamorphicDesktop.getPrefs().then((prefs) => prefs.chatQueueMessages === ${on})`,
      );
      if (already) return;
      await app.eval(`(() => {
        window.__queueHeard = undefined;
        window.__queueUnsubscribe?.();
        window.__queueUnsubscribe = window.catamorphicDesktop.onPrefsChanged(
          (prefs) => { window.__queueHeard = prefs.chatQueueMessages; });
        return window.catamorphicDesktop
          .setPrefs({ chatQueueMessages: ${on} })
          .then(() => true);
      })()`);
      await app.waitFor(`window.__queueHeard === ${on}`, {
        label: "the window heard the queue preference",
      });
    };
    beforeAll(() => setQueueing(true));
    afterAll(() => setQueueing(false));

    it("queues messages during a turn; edits hold their place until done", async () => {
      await settled();
      await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'respond slowly please');
      ta.closest('form').requestSubmit();
      return true;
    `);
      // Queue two while the slow turn runs: one to edit, one to delete.
      await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'wrong words');
      ta.closest('form').requestSubmit();
      setReactValue(ta, 'delete me');
      ta.closest('form').requestSubmit();
      return true;
    `);
      await runWait(
        `return $$('[data-testid="chat-queued-message"]').length === 2;`,
        { label: "two queued ghost bubbles" },
      );
      // Delete the second straight away.
      await run(`
      const items = $$('[data-testid="chat-queued-message"]');
      items[1].querySelector('[data-testid="chat-queued-delete"]').click();
      return true;
    `);
      await runWait(
        `return $$('[data-testid="chat-queued-message"]').length === 1;`,
        { label: "queued message deleted (animated out)" },
      );
      // Start editing the head; its dispatch must WAIT for the edit even
      // after the slow turn finishes.
      await run(`
      $('[data-testid="chat-queued-message"]')
        .querySelector('[aria-label="Edit queued message"]').click();
      return true;
    `);
      await runWait(`return !!$('[data-testid="chat-queued-edit"]');`, {
        label: "inline queue editor",
      });
      await run(`
      setReactValue($('[data-testid="chat-queued-edit"]'), 'actually right words');
      return true;
    `);
      // Slow turn (4s) settles while the edit is open — nothing dispatches.
      await runWait(
        `return $$('[role="log"] article')
        .some((el) => el.textContent.includes('Done after a long think.'));`,
        { timeoutMs: 30_000, label: "slow turn finished during the edit" },
      );
      const dispatchedEarly = await run<boolean>(`
      return $$('[role="log"] article')
        .some((el) => el.textContent.includes('You said: wrong words') ||
                      el.textContent.includes('You said: actually right words'));
    `);
      if (dispatchedEarly) {
        throw new Error("queued message dispatched while it was being edited");
      }
      // Rejected edits keep both the local draft and the server hold.
      await app.blockRequests(["*/agent/sessions/*/commands"]);
      await run(`
      $('[data-testid="chat-queued-edit"]').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',bubbles:true,cancelable:true}));
      return true;
    `);
      await runWait(
        `return !!$('[data-testid="chat-queued-message"] [role="alert"]') && $('[data-testid="chat-queued-edit"]')?.value === 'actually right words';`,
        { label: "failed queue edit preserves the draft" },
      );
      await app.blockRequests([]);
      // Committing again releases the successfully updated queue entry.
      await run(`
      const editor = $('[data-testid="chat-queued-edit"]');
      editor.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    `);
      await runWait(
        `return $$('[role="log"] article')
        .some((el) => el.textContent.includes('You said: actually right words'));`,
        { timeoutMs: 30_000, label: "edited queued message sent after commit" },
      );
    });

    it("send-now and Cmd+Enter interrupt the running turn", async () => {
      // Wait until the provider is anchored and handling the slow turn before
      // queueing. A completed turn earlier in this shared transcript also says
      // "Working on it", so the live activity is the synchronization point.
      await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'respond slowly and wait for interruption');
      ta.closest('form').requestSubmit();
      return true;
    `);
      await runWait(
        `return $('[role="log"] [data-testid="activity-text"]')?.textContent.trim() === 'Waiting...';`,
        { timeoutMs: 30_000, label: "first slow turn running" },
      );
      // Queue behind the running turn, then promote via the bubble's send-now.
      await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'urgent now');
      ta.closest('form').requestSubmit();
      return true;
    `);
      await runWait(
        `return $$('[data-testid="chat-queued-message"]').length === 1;`,
        { label: "queued behind the slow turn" },
      );
      // Every frame from the press until the message has arrived: the bubble
      // looks sent at once, and the message takes over where it was, already
      // shown, rather than rising in anew somewhere else.
      type Box = { top: number; right: number };
      const handover = await run<{
        sending: boolean;
        bubble: Box | null;
        arrived: (Box & { opacity: number }) | null;
      }>(`
      const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, right: r.right }; };
      let bubble = null;
      let sending = false;
      $('[data-testid="chat-queued-send-now"]').click();
      return new Promise((resolve) => {
        const started = performance.now();
        const sample = () => {
          const queued = $('[data-testid="chat-queued-message"]');
          if (queued) {
            bubble = box(queued.firstElementChild);
            sending ||= queued.dataset.sending === 'true' &&
              queued.querySelector('[data-testid="chat-queued-state"]')?.textContent === 'Sending';
          }
          const message = $$('[role="log"] article[data-user-message]')
            .find((el) => el.textContent.includes('urgent now'));
          if (message) {
            resolve({ sending, bubble, arrived: { ...box(message), opacity: Number(getComputedStyle(message).opacity) } });
            return;
          }
          if (performance.now() - started > 20000) resolve({ sending, bubble, arrived: null });
          else requestAnimationFrame(sample);
        };
        sample();
      });
    `);
      expect(handover.sending, JSON.stringify(handover)).toBe(true);
      expect(
        handover.arrived?.opacity,
        JSON.stringify(handover),
      ).toBeGreaterThan(0.9);
      expect(
        Math.abs((handover.arrived?.top ?? 0) - (handover.bubble?.top ?? 1e6)),
        JSON.stringify(handover),
      ).toBeLessThan(8);
      expect(
        Math.abs(
          (handover.arrived?.right ?? 0) - (handover.bubble?.right ?? 1e6),
        ),
        JSON.stringify(handover),
      ).toBeLessThan(8);
      await runWait(
        `return $$('[role="log"] article')
        .some((el) => el.textContent.includes('You said: urgent now'));`,
        { timeoutMs: 30_000, label: "promoted message answered" },
      );
      try {
        await runWait(
          `return $$('[role="log"] div')
          .some((el) => el.textContent.trim() === 'Interrupted');`,
          { label: "interrupted note for the aborted turn" },
        );
      } catch (error) {
        console.log(
          "interrupt-debug:",
          JSON.stringify(
            await run<unknown>(`
            return $$('[role="log"] article, [role="log"] .italic')
              .map((el) => el.textContent.trim().slice(0, 60)).slice(-8);
          `),
          ),
        );
        console.log(
          "app-tail:",
          app
            .getOutput()
            .split("\n")
            .filter(
              (line) => line.includes("[fake]") || line.includes("interrupt"),
            )
            .slice(-10)
            .join("\n"),
        );
        throw error;
      }

      // Cmd+Enter from the composer takes the same fast path.
      await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'respond slowly and wait for interruption');
      ta.closest('form').requestSubmit();
      return true;
    `);
      await runWait(
        `return $('[role="log"] [data-testid="activity-text"]')?.textContent.trim() === 'Waiting...';`,
        { timeoutMs: 30_000, label: "second slow turn running" },
      );
      await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'jump the line');
      ta.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Enter', metaKey: /Mac/.test(navigator.platform), ctrlKey: !/Mac/.test(navigator.platform), bubbles: true, cancelable: true }));
      return true;
    `);
      await runWait(
        `return $$('[role="log"] article')
        .some((el) => el.textContent.includes('You said: jump the line'));`,
        { timeoutMs: 30_000, label: "Cmd+Enter message answered immediately" },
      );
    });
  });

  it("the send button stops a running turn when there is nothing to send", async () => {
    await settled();
    const interrupted = `return $$('[role="log"] div')
      .filter((el) => el.textContent.trim() === 'Interrupted').length;`;
    const before = await run<number>(interrupted);
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'respond slowly and wait for interruption');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return $('[role="log"] [data-testid="activity-text"]')?.textContent.trim() === 'Waiting...';`,
      { timeoutMs: 30_000, label: "slow turn running" },
    );
    await runWait(`return !!$('[data-testid="chat-stop"]');`, {
      label: "stop button while the agent works",
    });
    await run(`$('[data-testid="chat-stop"]').click(); return true;`);
    await runWait(
      `return (() => { ${interrupted} })() > ${before} && !$('[data-testid="chat-stop"]');`,
      { timeoutMs: 30_000, label: "turn stopped, send button back" },
    );
  });

  it("pastes an image as an attachment and sends it", async () => {
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])],
        'pixel.png', { type: 'image/png' }));
      ta.dispatchEvent(new ClipboardEvent('paste',
        { clipboardData: dt, bubbles: true, cancelable: true }));
      return true;
    `);
    await runWait(
      `return !!$('[data-testid="composer-pill"][data-pill-kind="image"] img');`,
      { label: "pasted image pill in the composer" },
    );
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'here is a screenshot');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return $$('[role="log"] article')
        .some((el) => el.textContent.includes('Received 1 attachment: pixel.png'));`,
      { timeoutMs: 30_000, label: "agent saw the attachment" },
    );
    // The sent message renders the image as an inline pill (thumbnail).
    await runWait(
      `return $$('[role="log"] article [data-testid="sent-pill"][data-pill-kind="image"] img').length > 0;`,
      { label: "image pill on the sent message" },
    );
  });

  it("a terminal chip spins while its command runs and leaves with it; an open tab keeps the output until closed", async () => {
    await runWait(`return !!visibleDock();`, { label: "chat open" });
    // An agent terminal lives as long as its command (ADR 0223), so a
    // terminal chip in this app is one whose command still runs.
    const chip = `$('[data-testid="chip"][data-kind="terminal"]')`;
    const tabs = `$$('[data-point-key]').filter((el) =>
      (el.getAttribute('data-point-key') ?? '').startsWith('terminal:'))`;
    const send = (text: string) =>
      run(`
        const ta = visibleDock().querySelector('[data-composer-input]');
        setReactValue(ta, ${JSON.stringify(text)});
        ta.closest('form').requestSubmit();
        return true;
      `);
    // When the reply never shows, the timeout alone cannot say whether the
    // agent's answer lacked the output, was an error, or was right and not
    // drawn in a chat that had left the screen: this reads the answer from
    // the server beside what each chat in the window holds.
    const replyRecord = (marker: string) =>
      app.eval<unknown>(`(async () => { ${helpers}
        const tail = (text) => (text ?? '').split(/\\s+/).join(' ').slice(-240);
        const { url } = await window.catamorphicDesktop.getServerState();
        const { items: projects } = await fetch(url + '/api/projects').then((r) => r.json());
        const server = [];
        for (const project of projects) {
          const { items } = await fetch(url + '/api/projects/' + project.id + '/agent/sessions').then((r) => r.json());
          for (const session of items) {
            const detail = await fetch(url + '/api/projects/' + project.id + '/agent/sessions/' + session.id).then((r) => r.json());
            const texts = detail.snapshot.items.map((item) => item.text ?? '');
            if (!texts.some((text) => text.includes(${JSON.stringify(`echo ${marker}`)}))) continue;
            server.push({
              session: session.id,
              turns: detail.snapshot.turns.slice(-2).map((turn) =>
                [turn.ordinal, turn.status, turn.error?.message?.slice(0, 120)]),
              lastItems: detail.snapshot.items.slice(-4).map((item) => [item.kind, tail(item.text)]),
            });
          }
        }
        return {
          server,
          chats: $$('section[data-chat-local-id]').map((el) => ({
            chat: el.dataset.chatLocalId,
            floating: el.dataset.floatingChat === 'true',
            inert: !!el.closest('[inert]'),
            width: Math.round(el.getBoundingClientRect().width),
            articles: [...el.querySelectorAll('[role="log"] article')].slice(-3)
              .map((article) => tail(article.textContent)),
          })),
          tabs: $$('[data-point-key]').map((el) =>
            el.getAttribute('data-point-key') + (el.hasAttribute('data-tab-active') ? ' (in front)' : '')),
          chips: $$('[data-testid="chip"]').map((el) =>
            [el.getAttribute('data-kind'), el.getAttribute('data-signal'), tail(el.textContent).slice(0, 40)]),
          commands: await window.catamorphicDesktop.backgroundCommands(),
          visibility: document.visibilityState,
          now: new Date().toISOString(),
        };
      })()`);
    const reply = async (marker: string) => {
      try {
        return await runWait<string>(
          `return $$('[role="log"] article').find((el) =>
             el.textContent.includes(${JSON.stringify(marker)}) &&
             el.textContent.includes('terminal result'))?.textContent ?? false;`,
          { timeoutMs: 30_000, label: `${marker} returned to the agent` },
        );
      } catch (cause) {
        const record = await replyRecord(marker).catch((error: unknown) => ({
          diagnosticError: String(error),
        }));
        throw new Error(
          `${marker} never showed as returned: ${JSON.stringify(record)}`,
          { cause },
        );
      }
    };
    // A slow-ish command: the chip must spin DURING it and leave AFTER.
    await send("terminal: sleep 3 && echo chip-done");
    try {
      await runWait(
        `return ${chip}?.getAttribute('data-signal') === 'working';`,
        {
          timeoutMs: 30_000,
          label: "chip spinning while the command runs",
        },
      );
    } catch (error) {
      console.log(
        "chip-debug:",
        JSON.stringify(
          await run<unknown>(`
            return {
              chips: $$('[data-testid="chip"]').map((el) => ({
                active: el.getAttribute('data-signal') === 'working',
                text: el.textContent.trim().slice(0, 30),
              })),
              lastArticles: $$('[role="log"] article')
                .map((el) => el.textContent.trim().slice(0, 120)).slice(-3),
            };
          `),
        ),
      );
      throw error;
    }
    // The agent's terminal is BACKGROUND: a chip on the rail, but no
    // workspace tab (strip tabs carry their key as data-point-key) —
    // a background command must not move the user's view.
    await run(`
      const keys = ${tabs}.map((el) => el.getAttribute('data-point-key'));
      if (keys.length > 0) {
        throw new Error('a background command opened a workspace tab: ' + keys.join(' | '));
      }
      return true;
    `);
    await reply("chip-done");
    // Command over: its shell ended, and its chip left the chat.
    await runWait(`return !${chip};`, {
      timeoutMs: 15_000,
      label: "chip gone once the command finished",
    });

    // Opened as a tab while it runs, a terminal keeps showing what it
    // printed once its command ends, until the person closes it.
    await send("terminal: sleep 5 && echo tab-done");
    await runWait(
      `return ${chip}?.getAttribute('data-signal') === 'working';`,
      {
        timeoutMs: 30_000,
        label: "second command running",
      },
    );
    await run(
      `${chip}.querySelector('[data-chip-main]').click(); return true;`,
    );
    await runWait(`return ${tabs}.length === 1;`, {
      label: "terminal open as a tab",
    });
    const terminalId = /terminalId\W+([0-9a-f-]{36})/.exec(
      await reply("tab-done"),
    )?.[1];
    if (!terminalId) throw new Error("the reply names no terminal");
    await runWait(
      `return ${tabs}.length === 1 && ${chip}?.getAttribute('data-signal') !== 'working';`,
      {
        timeoutMs: 15_000,
        label: "ended terminal's tab stays, idle",
      },
    );
    expect(
      await app.eval<{ buffer: string; running: boolean } | null>(
        `window.catamorphicDesktop.terminalBuffer(${JSON.stringify(terminalId)})`,
      ),
    ).toMatchObject({
      running: false,
      buffer: expect.stringContaining("tab-done"),
    });
    // Closing it is final: no chip comes back for a shell that is gone.
    await run(`
      ${tabs}[0].querySelector('button[aria-label^="Close "]').click();
      return true;
    `);
    await runWait(`return ${tabs}.length === 0 && !${chip};`, {
      label: "closed ended terminal leaves no chip",
    });

    // Later chats still get their chips (regression: closing a terminal
    // tab used to strand future attachments).
    await run(`pressKey('n', { metaKey: true }); return true;`);
    await runWait(`return !!visibleDock();`, { label: "fresh chat open" });
    await send("terminal: sleep 3 && echo chip-two");
    await runWait(`return !!${chip};`, {
      timeoutMs: 15_000,
      label: "new chat still gets its terminal chip",
    });
    await reply("chip-two");
    await runWait(`return !${chip};`, {
      timeoutMs: 15_000,
      label: "new chat's chip gone once its command finished",
    });

    // Stopped by its agent, a command leaves no spinning chip behind.
    await send("stop: sleep 60");
    await runWait(
      `return ${chip}?.getAttribute('data-signal') === 'working';`,
      {
        timeoutMs: 30_000,
        label: "chip spinning before the stop",
      },
    );
    await runWait(
      `return $$('[role="log"] article').some((el) =>
        el.textContent.includes('Stopped it') && el.textContent.includes('stopped'));`,
      { timeoutMs: 30_000, label: "agent stopped its command" },
    );
    await runWait(
      `return !${chip} &&
         [...visibleDock().querySelectorAll('[data-testid="chat-background-status"]')]
           .some((el) => el.textContent === 'Stopped command in background');`,
      { timeoutMs: 15_000, label: "stopped command's chip gone" },
    );
  });

  it("marks agent switches in the transcript", async () => {
    // A second agent to switch to (e2e mode: everything maps to the fake).
    await run(`
      return window.catamorphicDesktop.agentsCreate(
        { name: 'Second Fake', harness: 'ai-sdk' });
    `);
    await ensurePalette();
    await resetPalette();
    await run(`setReactValue(paletteInput(), '>switch agent'); return true;`);
    await runWait(pickOption("Switch agent for this chat"), {
      label: "switch-agent picker",
    });
    await runWait(pickOption("Second Fake"), { label: "pick Second Fake" });
    // The switch round-trips through the server, lands as a streamed marker
    // and then names the agent from a refetched roster: bounded like the
    // other server round trips in this file, not like a local render.
    await runWait(
      `return $$('[role="log"] div')
        .some((el) => el.textContent.trim() === 'Switched to Second Fake');`,
      { timeoutMs: 30_000, label: "agent-change marker in the timeline" },
    );
  });

  it("checkpoints a worktree selected mid-turn and carries it into the next turn", async () => {
    await run(`
      return window.catamorphicDesktop.agentsCreate({
        name: 'Host Fake',
        harness: 'codex',
        auth: 'local',
        coordination: 'isolate-on-contention'
      }).then(async (agent) => {
        const registry = await window.catamorphicDesktop.agentsList();
        await Promise.all(Object.keys(registry.projectDefaults ?? {}).map(
          (projectId) => window.catamorphicDesktop.agentsSetProjectDefault(
            projectId,
            agent.id,
          ),
        ));
        await window.catamorphicDesktop.agentsSetDefault(agent.id);
      });
    `);

    await openFreshChat("first host chat");
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'respond slowly and hold for coordination');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return [...visibleDock().querySelectorAll('[role="log"] article')]
        .some((el) => el.textContent.includes('Working on it, give me a moment.'));`,
      { timeoutMs: 30_000, label: "first host agent running" },
    );

    await openFreshChat("second host chat");
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'coordinate worktree');
      ta.closest('form').requestSubmit();
      return true;
    `);
    const coordinationResult = await runWait<string>(
      `const result = $$('[role="log"] article').find((el) =>
        el.textContent.includes('coordination result:') ||
        el.textContent.includes('coordination tools unavailable') ||
        el.textContent.includes('failed'));
       return result?.textContent || false;`,
      { timeoutMs: 30_000, label: "coordination agent response" },
    );
    if (
      !coordinationResult.includes('"running":true') ||
      !coordinationResult.includes('"kind":"managed"')
    ) {
      throw new Error(`Unexpected coordination result: ${coordinationResult}`);
    }

    await settled("coordination turn settled");
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'terminal: git show --format= --name-only HEAD && pwd');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return $$('[role="log"] article').some((el) =>
        el.textContent.includes('terminal result:') &&
        el.textContent.includes('coordination-same-turn.txt') &&
        el.textContent.includes('/worktrees/'));`,
      {
        timeoutMs: 30_000,
        label: "same-turn worktree edit checkpointed before next turn",
      },
    );
    // Use keyboard activation so the trigger owns focus while the transcript
    // finishes scrolling. A DOM-only click omits the browser's focus handoff.
    await run(
      `visibleDock().querySelector('[data-testid="session-inspector-trigger"]').focus(); return true;`,
    );
    await app.press("Enter");
    await runWait(
      `const folder = $('[data-testid="session-inspector-content"] [data-testid="chat-folder"]');
       return folder?.dataset.folderKind === 'managed' &&
         folder.textContent.includes('work/');`,
      { label: "active chat isolated checkout in session status" },
    );
  });

  it("gives a chat its own worktree from the palette and brings its changes back from the popup", async () => {
    // The previous test leaves its chat's status popup open.
    if (
      await run<boolean>(
        `return !!$('[data-testid="session-inspector-content"]');`,
      )
    )
      await app.press("Escape");
    await runWait(`return !$('[data-testid="session-inspector-content"]');`, {
      label: "earlier status popup closed",
    });
    await ensurePalette();
    await resetPalette();
    await run(
      `setReactValue(paletteInput(), 'New chat in a worktree'); return true;`,
    );
    await runWait(pickOption("New chat in a worktree"), {
      label: "new worktree chat action",
    });
    await runWait(
      `return !!visibleDock()?.querySelector('[data-testid="session-inspector-worktree"]');`,
      { label: "worktree chat shows its branch mark" },
    );
    const openFolder = async (label: string, expression: string) => {
      await run(
        `visibleDock().querySelector('[data-testid="session-inspector-trigger"]').focus(); return true;`,
      );
      await app.press("Enter");
      await runWait(
        `const folder = $('[data-testid="session-inspector-content"] [data-testid="chat-folder"]');
         return !!folder && (${expression});`,
        { timeoutMs: 30_000, label },
      );
    };
    const closeFolder = async () => {
      await app.press("Escape");
      await runWait(`return !$('[data-testid="session-inspector-content"]');`, {
        label: "status popup closed",
      });
    };
    await openFolder(
      "a new chat's worktree comes with its first message",
      `folder.dataset.folderKind === 'managed' &&
       folder.textContent.includes('with the first message')`,
    );
    await closeFolder();

    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'terminal: printf "from the chat\\\\n" > chat-made.txt && pwd');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return [...visibleDock().querySelectorAll('[role="log"] article')].some((el) =>
         el.textContent.includes('terminal result:') &&
         el.textContent.includes('/worktrees/'));`,
      { timeoutMs: 30_000, label: "first turn ran in the chat's own worktree" },
    );

    await openFolder(
      "the popup names the worktree and its change",
      `folder.textContent.includes('work/') &&
       folder.textContent.includes('1 changed file') &&
       !!folder.querySelector('[data-folder-action="bring"]:not([disabled])')`,
    );
    await run(
      `$('[data-testid="chat-folder"] [data-folder-action="bring"]').click(); return true;`,
    );
    await runWait(
      `const folder = $('[data-testid="session-inspector-content"] [data-testid="chat-folder"]');
       return !!folder && folder.dataset.folderKind === 'primary' &&
         folder.textContent.includes('Brought 1 changed file to the project folder.');`,
      { timeoutMs: 30_000, label: "changes brought to the project folder" },
    );
    await closeFolder();
    await runWait(
      `return !visibleDock()?.querySelector('[data-testid="session-inspector-worktree"]');`,
      { label: "branch mark gone once back in the project folder" },
    );

    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'terminal: cat chat-made.txt && rm chat-made.txt && pwd');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `const results = [...visibleDock().querySelectorAll('[role="log"] article')]
         .filter((el) => el.textContent.includes('terminal result:'));
       const last = results.at(-1)?.textContent ?? '';
       return results.length >= 2 && last.includes('from the chat') &&
         !last.includes('/worktrees/');`,
      {
        timeoutMs: 30_000,
        label: "the next turn works in the project folder with the change",
      },
    );
  });

  it("keeps incognito chats out of agent coordination surfaces", async () => {
    await ensurePalette();
    await resetPalette();
    await run(
      `setReactValue(paletteInput(), 'New incognito chat'); return true;`,
    );
    await runWait(pickOption("New incognito chat"), {
      label: "new incognito chat action",
    });
    await runWait(
      `return !!visibleDock() && visibleDock().textContent.includes('Incognito');`,
      { label: "incognito chat open" },
    );
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'respond slowly and wait for interruption private-marker');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return [...visibleDock().querySelectorAll('[role="log"] article')]
        .some((el) => el.textContent.includes('Working on it, give me a moment.'));`,
      { timeoutMs: 30_000, label: "incognito agent running" },
    );

    await openFreshChat("normal privacy chat");
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'inspect coordination privacy');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `const result = $$('[role="log"] article').find((el) =>
         el.textContent.includes('privacy result:'));
       return !!result &&
         !result.textContent.includes('private-marker') &&
         !result.textContent.includes('Private marker');`,
      { timeoutMs: 30_000, label: "incognito absent from agent surfaces" },
    );
  });

  it("opens an agent-shared PDF in a browser surface", async () => {
    await openFreshChat("PDF artifact chat");
    // The agent must create a real file before asking the host to open it.
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'prepare pdf');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return visibleDock()?.textContent.includes('PDF prepared.');`,
      {
        label: "agent-created PDF",
      },
    );
    await settled("PDF turn settled");
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'show: file:artifact.pdf');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `const chip = visibleDock()?.querySelector(
         '[data-testid="chip"][data-kind="browser"]');
       const view = $$('webview').find((candidate) =>
         decodeURIComponent(candidate.src ?? '').endsWith('/artifact.pdf'));
       return !!chip && chip.textContent.includes('artifact.pdf') &&
         !!view && view.plugins === true;`,
      { timeoutMs: 30_000, label: "PDF opened in a browser surface" },
    );
  });

  it("rejects opening a directory without adding a broken surface", async () => {
    await settled();
    const before = await run<number>(
      `return visibleDock().querySelectorAll('[data-testid="chip"]').length;`,
    );
    await run(`
      const ta = visibleDock().querySelector('[data-composer-input]');
      setReactValue(ta, 'show: file:.');
      ta.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return visibleDock()?.textContent.includes('This path is a directory.');`,
      { label: "directory navigation rejected" },
    );
    expect(
      await run<number>(
        `return visibleDock().querySelectorAll('[data-testid="chip"]').length;`,
      ),
    ).toBe(before);
  });

  it("centers the surface chip actions vertically", async () => {
    await runWait(
      `const chip = visibleDock()?.querySelector(
         '[data-testid="chip"][data-kind="browser"]');
       const action = chip?.querySelector('[data-chip-button="open-side"]');
       if (!chip || !action) return false;
       const chipRect = chip.getBoundingClientRect();
       const actionRect = action.getBoundingClientRect();
       return Math.abs(
         (chipRect.top + chipRect.bottom) / 2 -
         (actionRect.top + actionRect.bottom) / 2
       ) < 1;`,
      { label: "surface chip action vertically centered" },
    );
  });

  it("keeps a surface chip when its tab closes and removes it only from the chip", async () => {
    const key = await run<string | null>(`
      return visibleDock()?.querySelector(
        '[data-testid="chip"][data-kind="browser"]')
        ?.getAttribute('data-point-key')?.slice('chip:'.length) ?? null;
    `);
    if (!key) throw new Error("PDF surface chip has no key");

    // Workspace tabs can be tree rows in a sidebar. Verify the tab exists
    // before waiting for its removal, so the close cannot race the restore.
    await runWait(
      `return $$('[data-tab-orientation] [data-point-key]').some((tab) =>
         tab.getAttribute('data-point-key') === ${JSON.stringify(key)});`,
      { label: "PDF workspace tab present" },
    );

    // Park the floating chat so Cmd+W closes the PDF tab, not the chat.
    await run(`pressKey('m', { metaKey: true }); return true;`);
    await runWait(`return !visibleDock();`, { label: "PDF chat parked" });
    await run(`pressKey('w', { metaKey: true }); return true;`);
    await runWait(
      `return !$$('[data-tab-orientation] [data-point-key]').some((tab) =>
         tab.getAttribute('data-point-key') === ${JSON.stringify(key)});`,
      { label: "PDF workspace tab closed" },
    );

    await run(`pressKey('m', { metaKey: true }); return true;`);
    await runWait(
      `const chip = visibleDock()?.querySelector(
         '[data-testid="chip"][data-kind="browser"]');
       return !!chip &&
         chip.getAttribute('data-point-key') === ${JSON.stringify(`chip:${key}`)} &&
         !!chip.querySelector('[data-chip-button="remove"]');`,
      { label: "closed PDF tab remains as a removable chip" },
    );

    await runWait(
      `const remove = visibleDock()?.querySelector(
        '[data-testid="chip"][data-kind="browser"] [data-chip-button="remove"]'
      );
      if (!remove) return false;
      remove.click();
      return true;`,
      { label: "remove PDF chip from the visible chat" },
    );
    await runWait(
      `return !visibleDock()?.querySelector(
         '[data-testid="chip"][data-kind="browser"]');`,
      { label: "PDF chip explicitly removed" },
    );
  });
  it("opens reply links in the rich editor, code editor, graph, app and PDF browser", async () => {
    await openFreshChat("artifact link chat");
    await run(
      `const ta = visibleDock().querySelector('[data-composer-input]'); setReactValue(ta, 'artifact links'); ta.closest('form').requestSubmit(); return true;`,
    );
    await runWait(`return !!byText('a', 'Read linked notes');`, {
      label: "artifact reply links",
    });
    await run(`byText('a', 'Read linked notes').click(); return true;`);
    await runWait(
      `return !!$$('.cat-mdedit h1').find((node) => node.textContent === 'Linked notes');`,
      { label: "linked Markdown in Tiptap" },
    );
    await run(
      `byText('a', 'Inspect linked source').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey:/Mac/.test(navigator.platform),ctrlKey:!/Mac/.test(navigator.platform), shiftKey: true })); return true;`,
    );
    await runWait(
      `return !!$('.monaco-editor') && !!$('[data-point-key^="editor:"]') && !!$('[data-split-divider]');`,
      { label: "linked source editor" },
    );
    // A workflow chip names the workflow, whatever the link text said.
    await runWait(
      `return $('a[href="workflow:linkedWorkflow"]')?.textContent.includes('Linked workflow');`,
      { label: "workflow chip names the workflow" },
    );
    await run(
      `$('a[href="workflow:linkedWorkflow"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey:/Mac/.test(navigator.platform),ctrlKey:!/Mac/.test(navigator.platform) })); return true;`,
    );
    await runWait(
      `return !!$('[data-point-key="workflow:linkedWorkflow"]')?.textContent.includes('Linked workflow') && !!$('.react-flow__node');`,
      { label: "linked workflow graph in a tab named for it" },
    );

    await run(
      `byText('a', 'Open linked app').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey:/Mac/.test(navigator.platform),ctrlKey:!/Mac/.test(navigator.platform) })); return true;`,
    );
    await runWait(`return !!$('[data-point-key="app:linked-app"]');`, {
      label: "linked app tab",
    });
    await run(
      `byText('a', 'Read linked PDF').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey:/Mac/.test(navigator.platform),ctrlKey:!/Mac/.test(navigator.platform) })); return true;`,
    );
    await runWait(
      `return $$('webview').some((view) => (view.getAttribute('src') ?? '').startsWith('file:') && (view.getAttribute('src') ?? '').includes('artifact.pdf'));`,
      { label: "linked PDF browser" },
    );
  });
  it("shows the shared session inspector and explains unavailable server moves", async () => {
    await settled("the artifact-link turn finished before inspecting its move");
    await focusWindow(app);
    const row = await runWait<{ x: number; y: number }>(
      `const row = byText('[data-session-id] button', 'artifact links');
       if (!row) return false;
       const box = row.getBoundingClientRect();
       return { x: box.left + box.width / 2, y: box.top + box.height / 2 };`,
      { label: "session row to inspect" },
    );
    await app.movePointer(row);
    await runWait(
      `return !!$('[data-resource-inspector]') && !!byText('[data-resource-inspector] button', 'Move to server');`,
      { label: "sidebar session inspector" },
    );
    const move = await runWait<{ x: number; y: number }>(
      `const inspector = $('[data-resource-inspector]');
       const button = byText('[data-resource-inspector] button', 'Move to server');
       if (!inspector || button?.getAttribute('aria-disabled') !== 'true' ||
           button.dataset.disabledReason !== 'Link this project to a server first' ||
           inspector.getAnimations({subtree:true}).some(animation =>
             animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity)) return false;
       const box = button.getBoundingClientRect();
       return { x: box.left + box.width / 2, y: box.top + box.height / 2 };`,
      { label: "disabled move control after the inspector settles" },
    );
    // Readiness includes eligibility: hovering during the preceding turn
    // would explain its busy state instead of the missing server link.
    // A synthetic pointerover also does not establish native hover on macOS.
    await app.movePointer(move);
    await runWait(
      `return byText('[data-resource-inspector] button', 'Move to server')?.matches(':hover');`,
      { label: "native pointer over the disabled move control" },
    );
    await runWait(
      `return $$('[role="tooltip"]').some(node => node.textContent === 'Link this project to a server first');`,
      { label: "disabled move explanation" },
    );

    await run(`pressKey('Escape'); return true;`);
    await app.movePointer({ x: 1, y: 1 });
  });
  it("loads shipped authoring assets through both native agent tools after bundling", async () => {
    await settled();
    await openFreshChat("authoring asset check");
    await run(
      `const input = visibleDock().querySelector('[data-composer-input]');
       setReactValue(input, 'inspect customization authoring assets');
       input.closest('form').requestSubmit();`,
    );
    const report = await runWait<{
      error?: string;
      authoring?: unknown;
      reference?: unknown;
    }>(
      `const code = visibleDock()?.querySelector('pre code');
       if (!code) return false;
       try { return JSON.parse(code.textContent); } catch { return false; }`,
      { label: "native authoring tool results" },
    );
    expect(report.error).toBeUndefined();
    const authoring = z
      .object({
        revision: z.string(),
        sdkRoot: z.string(),
        types: z.string(),
        worker: z.string(),
        tool: z.string(),
        triggerTypes: z.string(),
      })
      .parse(report.authoring);
    expect(report.reference).toEqual({
      revision: authoring.revision,
      sdkRoot: authoring.sdkRoot,
      hasSdkReference: true,
    });
    for (const file of [
      authoring.types,
      authoring.worker,
      authoring.tool,
      authoring.triggerTypes,
    ])
      expect(fs.statSync(file).size).toBeGreaterThan(0);
  });
});
