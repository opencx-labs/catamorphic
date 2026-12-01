import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AppHandle,
  launchApp,
  openProjectSwitcher,
  setReactValueJs,
  turnEndedJs,
  turnStateJs,
  type WaitOptions,
  waitForProjectWorkspace,
  workspaceDomHelpersJs,
} from "./harness.js";

/**
 * Approvals and connector requests are durable session requests (ADR 0197),
 * answered in the chat or from any client. Navigation and reload keep them.
 */

let app: AppHandle;
let projectId: string;

beforeAll(async () => {
  app = await launchApp();
  await openProjectSwitcher(app);
}, 180_000);

afterAll(async () => {
  await app?.stop();
});

const helpers = `
  ${workspaceDomHelpersJs}
  const byText = (selector, text) =>
    $$(selector).find((el) => el.textContent.trim().includes(text));
  ${setReactValueJs}
  ${turnEndedJs}
  ${turnStateJs}
  const pressKey = (key, mods = {}) =>
    window.dispatchEvent(new KeyboardEvent('keydown',
      { key, bubbles: true, cancelable: true, ...(mods.metaKey && !/Mac/.test(navigator.platform) ? { ...mods, metaKey: false, ctrlKey: true } : mods) }));
  // The chat in front: a tab's, or the expanded floating one.
  const frontChat = () =>
    $$('section[aria-label]').find((el) => !el.inert && el.querySelector('[data-composer-input]'));
  const composer = () => frontChat()?.querySelector('[data-composer-input]');
  const send = (text) => { const ta = composer(); setReactValue(ta, text); ta.closest('form').requestSubmit(); };
  const timeline = () => $$('[role="log"]').map((el) => el.textContent).join('\\n');
  const modal = () => $('section[aria-label="The agent has a question"]');
  const approval = () => $('[data-testid="approval-card"][data-request-kind="approval"]');
  const requestCard = (text) => $$('[data-testid="approval-card"]').find((el) => el.textContent.includes(text));
  const answer = label => { byText('section[aria-label="The agent has a question"] button', label).click(); };
  const submitAnswer = () => byText('section[aria-label="The agent has a question"] button', 'Submit').click();
  // The expanded floating chat; minimized ones stay mounted but inert.
  const hereChat = () => $$('[data-floating-chat]').find((el) => !el.closest('[inert]'));
  const here = () => hereChat()?.querySelector('[data-composer-input]');
  const hereLog = () => hereChat()?.querySelector('[role="log"]')?.textContent ?? '';
  const sendHere = (text) => { const ta = here(); setReactValue(ta, text); ta.closest('form').requestSubmit(); };
`;
const run = <T>(body: string) =>
  app.eval<T>(`(() => { ${helpers}\n${body} })()`);
const runWait = <T>(body: string, opts?: WaitOptions) =>
  app.waitFor<T>(`(() => { ${helpers}\n${body} })()`, opts);

/**
 * The chat's turn has ended: a message sent now starts a turn of its own
 * instead of reaching the one still finishing (ADR 0240). Read from the
 * chat's status and activity line, not from its stop button (turnEndedJs):
 * with an answer just sent, a message was steered into the turn still
 * running ("Steered: ..."), and the question it should have asked never
 * came.
 *
 * `chat` is the chat the next message goes to. With a floating chat open
 * over a tab's, `frontChat()` is the tab's, whose turn ended long ago: a
 * wait on it passes at once while the floating chat still works.
 */
const settled = (chat = "frontChat()") =>
  runWait(`return turnEnded(${chat});`, {
    timeoutMs: 30_000,
    label: "the turn before settled",
    explain: `(() => { ${helpers}\nreturn turnState(${chat}); })()`,
  });

describe("tool permissions", () => {
  it("boots, creates a project, a 'fake' connection, and a chat", async () => {
    await run(`window.focus(); return true;`);
    await runWait(`return !!byText('button', 'New project');`, {
      timeoutMs: 120_000,
      label: "onboarding",
    });
    await run(`byText('button', 'New project').click(); return true;`);
    await runWait(
      `const input = $('[data-testid="project-name-input"]');
       if (!input) return false; setReactValue(input, 'perm-e2e'); return true;`,
      { label: "project name input" },
    );
    await runWait(
      `const create = $('[data-testid="project-submit"]');
       if (!create || create.disabled) return false; create.click(); return true;`,
      { label: "create project" },
    );
    await waitForProjectWorkspace({ app, name: "perm-e2e" });
    await runWait(`return !!byText('button, [role="tab"]', 'New Tab');`, {
      timeoutMs: 60_000,
      label: "workspace ready",
    });
    projectId = await app.eval<string>(
      `(async()=>{ const {url}=await window.catamorphicDesktop.getServerState(); const projects=await fetch(url+'/api/projects').then(r=>r.json()); return projects.items.find(p=>p.name==='perm-e2e').id; })()`,
    );
    await app.eval(
      `window.catamorphicDesktop.connectionsCreate({ name: 'fake', transport: 'http', url: 'http://127.0.0.1:1/mcp' })`,
    );
    // The dock's + floats it over the New Tab (Cmd+N would open it there).
    await runWait(
      `const plus = $('[data-dock-rail] button[aria-label="New chat"]'); plus?.click(); return !!plus;`,
      { label: "the dock's +" },
    );
    await runWait(`return !!composer();`, { label: "floating chat" });
  }, 180_000);

  it("an approval survives tab switches and renderer reload; Always allow writes the rule", async () => {
    await run(`send('permission: fake/post_message'); return true;`);
    await runWait(
      `const card = approval(); return !!card && card.textContent.includes('post_message') && card.textContent.includes('fake');`,
      { timeoutMs: 30_000, label: "approval card" },
    );
    expect(
      await run(`return !!$('[data-testid="tool-permission-modal"]');`),
    ).toBe(false);
    await run(`$('[aria-label="Open as tab"]').click(); return true;`);
    await runWait(`return !!$('[data-point-key^="chat:"]');`);
    const chatKey = await run<string>(
      `return $('[data-point-key^="chat:"]').dataset.pointKey;`,
    );
    // Opening the chat reused the empty New Tab. Create another tab to
    // exercise leaving the pending request before returning to it.
    await runWait(
      `const button = $('[data-workspace-visible="true"] button[aria-label="New tab"]');
       if (!button) return false; button.click(); return true;`,
      { label: "open another tab beside the pending approval" },
    );
    await runWait(`return !!byText('[data-point-key] button', 'New Tab');`);
    await run(
      `$('[data-point-key="'+${JSON.stringify(chatKey)}+'"]').querySelector('button').click(); return true;`,
    );
    await runWait(
      `const card = approval(); return !!card && !card.closest('[inert]') && card.checkVisibility();`,
      { label: "returned chat shows its pending approval" },
    );
    await app.waitFor(
      `window.catamorphicDesktop.workspaceStateGet(${JSON.stringify(projectId)}).then(state => state?.activeTabKey === ${JSON.stringify(chatKey)} && state?.chats?.some(chat => 'chat:'+chat.localId===${JSON.stringify(chatKey)} && chat.mode==='tab'))`,
      { label: "active chat tab persisted before reload" },
    );
    await app.reload();
    await runWait(
      `const card = approval(); return !!card && !card.closest('[inert]') && card.checkVisibility() && card.textContent.includes('post_message');`,
      { timeoutMs: 60000, label: "pending approval restored" },
    );
    await runWait(
      `return !!$('[data-point-key="'+${JSON.stringify(chatKey)}+'"]');`,
      { label: "chat tab restored" },
    );
    await app.eval(`window.catamorphicDesktop.devWindow('setSize',1300,1000)`);
    await app.waitFor(
      `!document.getAnimations().some(a => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)`,
    );
    expect(
      await run(
        `return $('[data-point-key="'+${JSON.stringify(chatKey)}+'"]').querySelectorAll('.animate-spin').length;`,
      ),
    ).toBe(0);
    expect(
      await run(
        `return $('[data-testid="session-inspector-trigger"]').getAttribute('aria-label');`,
      ),
    ).toContain("Waiting for your answer");
    expect(
      await run(
        `return !!$('[data-testid="session-inspector-trigger"] .animate-spin');`,
      ),
    ).toBe(false);
    await app.screenshot("/tmp/catamorphic-durable-consent.png");
    await run(`$('[data-testid="approval-always"]').click(); return true;`);
    await runWait(
      `return !approval() && timeline().includes('permission decision: allow (always)');`,
      {
        timeoutMs: 30_000,
        label: "agent got allow (always)",
      },
    );
    const connections = await app.eval<
      Array<{ name: string; toolPolicy?: { tools?: Record<string, string> } }>
    >(`window.catamorphicDesktop.connectionsList()`);
    expect(
      connections.find((c) => c.name === "fake")?.toolPolicy?.tools,
    ).toEqual({ post_message: "allow" });
  }, 60_000);

  it("another client answers the durable question; the originating chat resumes", async () => {
    await settled();
    await run(`send('permission: fake/upload_file'); return true;`);
    await runWait(
      `return !!approval() && approval().textContent.includes('upload_file');`,
      { timeoutMs: 30_000, label: "third approval card" },
    );
    // Act as the companion app: find the pending request in the session's
    // snapshot and answer it with a command. The answer must both unblock
    // the tool call AND withdraw the card in this window.
    const answered = await app.eval<{ ok: boolean; detail: string }>(`
      (async () => {
        const state = await window.catamorphicDesktop.getServerState();
        const base = state.url + "/api";
        const projects = await fetch(base + "/projects").then(r => r.json());
        for (const project of projects.items) {
          const sessions = await fetch(
            base + "/projects/" + project.id + "/agent/sessions",
          ).then(r => r.json());
          for (const session of sessions.items) {
            const url = base + "/projects/" + project.id +
              "/agent/sessions/" + session.id;
            const detail = await fetch(url).then(r => r.ok ? r.json() : null);
            const ask = detail?.snapshot.requests.find(
              (request) => request.status === "pending" && request.approval?.tool?.name === "upload_file",
            );
            if (!ask) continue;
            const posted = await fetch(url + "/commands", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                type: "respond",
                commandId: crypto.randomUUID(),
                requestId: ask.id,
                response: { kind: "approval", decision: "approved" },
              }),
            });
            const receipt = await posted.json();
            return { ok: posted.ok && receipt.status === "accepted", detail: "answered " + ask.id };
          }
        }
        return { ok: false, detail: "no pending ask found over HTTP" };
      })()
    `);
    expect(answered).toMatchObject({ ok: true });
    await runWait(
      `return !approval() && timeline().includes('permission decision: allow');`,
      { timeoutMs: 30_000, label: "card withdrawn, agent got allow" },
    );
  }, 60_000);

  it("Deny answers deny; the card closes", async () => {
    await settled();
    await run(`send('permission: fake/delete_channel'); return true;`);
    await runWait(
      `return !!approval() && approval().textContent.includes('delete_channel');`,
      {
        timeoutMs: 30_000,
        label: "second approval card",
      },
    );
    await run(`$('[data-testid="approval-deny"]').click(); return true;`);
    await runWait(
      `return !approval() && timeline().includes('permission decision: deny');`,
      {
        timeoutMs: 30_000,
        label: "agent got deny",
      },
    );
  }, 60_000);
});

it("shows concurrent connector requests together and settles each independently", async () => {
  await settled();
  await run(`send('elicitation: queue');`);
  await runWait(
    `return !!requestCard('First app') && !!requestCard('Second app');`,
  );
  await app.screenshot("/tmp/codex-elicitation.png");
  await run(
    `requestCard('First app').querySelector('[data-testid="elicitation-accept"]').click();`,
  );
  await runWait(
    `return !requestCard('First app') && !!requestCard('Second app');`,
  );
  // Ready at once: answering one request never holds the other.
  expect(
    await run(
      `return requestCard('Second app').querySelector('[data-testid="elicitation-decline"]').disabled;`,
    ),
  ).toBe(false);
  await run(
    `requestCard('Second app').querySelector('[data-testid="elicitation-decline"]').click();`,
  );
  await runWait(
    `return timeline().includes('elicitation decisions: accept,decline');`,
  );
  expect(await run(`return !!$('[data-testid="approval-card"]');`)).toBe(false);
});
it("withdraws a connector request on cancellation", async () => {
  await settled();
  await run(`send('elicitation: cancel');`);
  await runWait(`return !!requestCard('Cancelled app');`);
  await runWait(
    `return !requestCard('Cancelled app') && timeline().includes('elicitation decisions: decline');`,
  );
});

it("remembers native app consent only after an explicit answer in the chat", async () => {
  await settled();
  await run(`send('elicitation: app'); return true;`);
  await runWait(`return !!requestCard('Calculator');`);
  expect(await run(`return !!$('[data-testid="elicitation-modal"]');`)).toBe(
    false,
  );
  await run(
    `requestCard('Calculator').querySelector('[data-testid="elicitation-accept"]').click(); return true;`,
  );
  await runWait(
    `return timeline().includes('app consent: accept,accept') && !requestCard('Calculator');`,
  );
});

// This scenario captures the question panel, so it belongs in the visible suite.
it("keeps working while questions are collapsed and consumes the answer in the same turn", async () => {
  await run(`pressKey('n', { metaKey: true }); return true;`);
  await runWait(`return !!$('[data-floating-chat] [data-composer-input]');`);
  await run(`
    const input = $('[data-floating-chat] [data-composer-input]');
    setReactValue(input, 'ask a nonblocking question and keep working');
    input.closest('form').requestSubmit(); return true;
  `);
  await runWait(
    `return !!modal() && timeline().includes('continuing independent work');`,
  );
  // The agent keeps working (a step every 200 ms), so the chat behind the
  // question never stops animating; only the panel being photographed has
  // to be still.
  await runWait(
    `return !!modal() && modal().getAnimations({ subtree: true }).every((a) => a.playState !== 'running');`,
    { label: "question panel still" },
  );
  await app.screenshot("/tmp/catamorphic-nonblocking-question.png");
  await run(`$('button[aria-label="Answer later"]').click(); return true;`);
  await runWait(`return !modal() && !!byText('button', 'Answer when ready');`);
  await run(`byText('button', 'Answer when ready').click(); return true;`);
  await runWait(`return !!modal();`);
  await run(`answer('Orange'); return true;`);
  await runWait(
    `const submit = byText('section[aria-label="The agent has a question"] button', 'Submit'); if (!submit || submit.disabled) return false; submit.click(); return true;`,
  );
  await runWait(
    `return [...document.querySelectorAll('[role="log"] article')].some(m => m.textContent.includes('Answer received during the same turn') && m.textContent.includes('Orange')) && !modal();`,
    { timeoutMs: 30_000 },
  );
});

// ADR 0195: the chat keeps going around a question.
describe("talking around questions", () => {
  /**
   * Nothing moves, and an open question has come to rest in its card.
   *
   * "No animation is running" alone can be true between two motions. A
   * question's panels glide to its body's height from a measurement taken
   * a frame or more after the body changed (its card grew, its most was
   * set, Other opened), so a look taken in between saw the question where
   * it was, not where it rests: its Submit cut off, or its footer a few
   * pixels from where it settles. At rest the panels are as tall as the
   * body they show (to the pixel their height is rounded to), and the card
   * around them is no longer lurking.
   */
  const settle = () =>
    runWait(
      `if (document.getAnimations().some(a => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)) return false;
       const panel = modal();
       if (!panel || panel.closest('[inert]')) return true;
       const body = [...panel.querySelectorAll('[data-question-body]')].find((el) => !el.closest('[inert]'));
       const panels = body?.closest('[data-question-panels]');
       if (!body || !panels) return false;
       return !hereChat()?.hasAttribute('data-lurking') &&
         Math.abs(panels.getBoundingClientRect().height - body.getBoundingClientRect().height) < 1;`,
      {
        label: "the chat and its question at rest",
        explain: `(() => { ${helpers}
          const panel = modal();
          const body = panel && [...panel.querySelectorAll('[data-question-body]')].find((el) => !el.closest('[inert]'));
          const panels = body?.closest('[data-question-panels]');
          return JSON.stringify({
            moving: document.getAnimations()
              .filter(a => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)
              .map(a => ({
                what: a.transitionProperty ?? a.animationName ?? a.constructor.name,
                on: a.effect?.target ? a.effect.target.tagName + '.' + String(a.effect.target.className).slice(0, 80) : null,
                at: a.currentTime,
                pending: a.pending,
              })),
            question: !!panel,
            body: body?.getBoundingClientRect().height ?? null,
            panels: panels?.getBoundingClientRect().height ?? null,
            most: body ? getComputedStyle(body).maxHeight : null,
            lurking: hereChat()?.hasAttribute('data-lurking') ?? null,
            card: hereChat()?.getBoundingClientRect().height ?? null,
          });
        })()`,
      },
    );

  it("opens a fresh floating chat", async () => {
    await run(`pressKey('n', { metaKey: true }); return true;`);
    await runWait(`return !!here() && !hereLog().includes('permission');`, {
      label: "fresh floating chat",
    });
  });

  it("a message during a blocking question gets a reply; the question stays open and still answers", async () => {
    await run(`sendHere('blocking question about the layout'); return true;`);
    await runWait(
      `return !!modal() && modal().textContent.includes('Which layout should I use?');`,
      { timeoutMs: 30_000, label: "blocking question" },
    );
    await settle();
    // The waiting status sits in the header beside the title, no row above
    // it; the question has an Other answer, and the composer takes free
    // text too.
    expect(
      await run(`
        const m = modal();
        return {
          headerFirst: m.firstElementChild === m.querySelector('header'),
          status: m.querySelector('header [role="status"]')?.textContent,
          other: !!byText('section[aria-label="The agent has a question"] button', 'Other'),
          placeholder: here().dataset.placeholder,
        };
      `),
    ).toEqual({
      headerFirst: true,
      status: "Waiting for your answer",
      other: true,
      placeholder: "Answer in your own words…",
    });
    await app.screenshot("/tmp/catamorphic-blocking-question.png");
    // A slow attachment shows its progress without moving the question.
    const top = await run<number>(
      `return modal().getBoundingClientRect().top;`,
    );
    await run(`
      here().focus();
      window.__originalFileRead = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () {
        return new Promise((resolve, reject) => {
          window.__releasePaste = () => window.__originalFileRead.call(this).then(resolve, reject);
        });
      };
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([7, 8])], 'notes.bin'));
      here().dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      return true;
    `);
    await runWait(
      `return here().closest('form').textContent.includes('Preparing attachments');`,
      { label: "attachment preparing" },
    );
    expect(
      await run<number>(`return modal().getBoundingClientRect().top;`),
    ).toBe(top);
    await run(
      `File.prototype.arrayBuffer = window.__originalFileRead; window.__releasePaste(); return true;`,
    );
    await runWait(
      `return !!here().querySelector('[data-testid="composer-pill"]');`,
      { label: "attachment pill" },
    );
    await run(`
      const el = here(); el.focus();
      const range = document.createRange(); range.selectNodeContents(el); range.collapse(false);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      document.execCommand('insertText', false, ' what is the difference?');
      el.closest('form').requestSubmit();
      return true;
    `);
    await runWait(
      `return hereLog().includes('Replying before you answer') && hereLog().includes('notes.bin') && modal()?.textContent.includes('Answer when ready');`,
      { timeoutMs: 30_000, label: "reply while the question stays open" },
    );
    // The reply reads after the message it answers.
    expect(
      await run(`
        const articles = [...hereChat().querySelectorAll('[role="log"] article')];
        const sent = articles.findIndex((el) => el.textContent.includes('what is the difference?') && el.dataset.userMessage);
        const reply = articles.findIndex((el) => el.textContent.includes('Replying before you answer'));
        return sent >= 0 && sent < reply;
      `),
    ).toBe(true);
    await run(`answer('Grid'); return true;`);
    // Sent, the answer takes the question's place while the panel closes
    // as it was, taking no second press; it never vanishes first.
    await runWait(
      `const button = byText('section[aria-label="The agent has a question"] button', 'Submit');
       if (!button || button.disabled) return false;
       const cards = () => hereChat().querySelectorAll('[data-testid="question-answer"]').length;
       const before = cards();
       window.__answerSent = { both: false, live: false };
       const look = () => {
         const panel = modal();
         if (!panel || cards() === before) return;
         window.__answerSent.both = true;
         if (!panel.closest('[inert]')) window.__answerSent.live = true;
       };
       window.__answerWatch = new MutationObserver(look);
       window.__answerWatch.observe(hereChat(), { subtree: true, childList: true, attributes: true, attributeFilter: ['inert'] });
       button.click();
       return true;`,
    );
    await runWait(
      `const card = hereChat().querySelector('[data-testid="question-answer"]'); return !modal() && !!card && card.textContent.includes('Which layout should I use?') && card.textContent.includes('Grid') && !card.textContent.includes('User answer');`,
      { timeoutMs: 30_000, label: "answer card in history" },
    );
    expect(
      await run(
        `window.__answerWatch.disconnect(); return window.__answerSent;`,
      ),
    ).toEqual({ both: true, live: false });
  }, 90_000);

  it("answers a question in its own words through Other", async () => {
    const SHIFT = 8;
    const submit = `byText('section[aria-label="The agent has a question"] button', 'Submit')`;
    await settled("hereChat()");
    await run(`sendHere('blocking question about the layout'); return true;`);
    await runWait(
      `return !!modal() && modal().textContent.includes('Which layout should I use?');`,
      { timeoutMs: 30_000, label: "blocking question" },
    );
    await settle();
    await run(`answer('Other'); return true;`);
    // Its own input takes the caret, the composer's kind, not the chat's.
    await runWait(
      `return document.activeElement?.dataset.testid === 'question-answer-input';`,
      { label: "the answer takes the caret" },
    );
    expect(await run(`return ${submit}.disabled;`)).toBe(true);
    // Typed at once, while the answer is still opening: text inserted then
    // landed behind the caret, so the next line came first.
    await app.insertText("Cards in columns");
    await app.press("Enter", SHIFT);
    await app.insertText("sorted by date");
    expect(
      await run(
        `return { chat: here().textContent, ready: !${submit}.disabled };`,
      ),
    ).toEqual({ chat: "", ready: true });
    // A long paste becomes a pill, and an image dropped on the box attaches
    // there, as they do in a message (ADR 0244); the image's reading is
    // held, so Enter comes while it still attaches.
    await run(`
      const input = $('[data-testid="question-answer-input"]');
      const text = new DataTransfer();
      text.setData('text/plain', Array.from({ length: 14 }, (_, i) => 'card ' + i).join('\\n'));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: text, bubbles: true, cancelable: true }));
      window.__originalFileRead = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () {
        return new Promise((resolve, reject) => {
          window.__releaseFile = () => window.__originalFileRead.call(this).then(resolve, reject);
        });
      };
      const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
      const image = new DataTransfer();
      image.items.add(new File([png], 'dot.png', { type: 'image/png' }));
      const box = input.getBoundingClientRect();
      input.dispatchEvent(new DragEvent('drop', { dataTransfer: image, bubbles: true, cancelable: true, clientX: box.right - 4, clientY: box.top + 8 }));
      return true;
    `);
    await runWait(`return typeof window.__releaseFile === 'function';`, {
      label: "the dropped image attaching",
    });
    // Sending waits for it rather than going without it.
    await app.press("Enter");
    expect(await run(`return !!modal() && here().textContent === '';`)).toBe(
      true,
    );
    await run(
      `File.prototype.arrayBuffer = window.__originalFileRead; window.__releaseFile(); return true;`,
    );
    await runWait(
      `return $('[data-testid="question-answer-input"]').querySelectorAll('[data-pill-id]').length === 2 && !here().querySelector('[data-pill-id]');`,
      { label: "a text pill and the image in the answer, none in the chat" },
    );
    const cards = `[...hereChat().querySelectorAll('[data-testid="question-answer"]')]`;
    const before = await run<number>(`return ${cards}.length;`);
    // Enter on the last unanswered question sends the answers.
    await run(
      `$('[data-testid="question-answer-input"]').focus(); return true;`,
    );
    await app.press("Enter");
    // The agent read the pasted text in the answer, and where the image is.
    await runWait(
      `return !modal() && hereLog().includes('Using the Cards in columns') && hereLog().includes('card 13') && hereLog().includes('dot.png, attachment 1 of the message after these answers');`,
      { timeoutMs: 30_000, label: "the agent read the words and the paste" },
    );
    // One card holds the answer, its pills in place; the image's message
    // shows as that card.
    await runWait(
      `const all = ${cards}; const card = all.at(-1); return all.length === ${before} + 1 && card.textContent.includes('Which layout should I use?') && card.textContent.includes('sorted by date') && card.querySelectorAll('[data-testid="sent-pill"]').length === 2 && ![...hereChat().querySelectorAll('[data-user-message]')].some((el) => el.textContent.includes('With my answer to'));`,
      { timeoutMs: 30_000, label: "the answer and its pills in history" },
    );
  }, 60_000);

  it("moves through several questions with Enter, focus going along", async () => {
    await settled("hereChat()");
    await run(`sendHere('ask me two questions'); return true;`);
    await runWait(
      `return !!modal() && modal().textContent.includes('What is your favorite color?');`,
      { timeoutMs: 30_000, label: "two questions" },
    );
    await settle();
    await run(`answer('Other'); return true;`);
    await runWait(
      `return document.activeElement?.dataset.testid === 'question-answer-input';`,
      { label: "the first answer takes the caret" },
    );
    await app.insertText("Teal");
    await app.press("Enter");
    // The question left turns inert; focus goes on to the next one's first
    // option, so Escape there is still the panel's.
    await runWait(
      `const active = document.activeElement; return !!active?.closest('section[aria-label="The agent has a question"]') && !active.closest('[inert]') && active.textContent.includes('Cats');`,
      { label: "focus on the next question" },
    );
    await app.press("Enter");
    await runWait(
      `const submit = byText('section[aria-label="The agent has a question"] button', 'Submit'); if (!submit || submit.disabled) return false; submit.click(); return true;`,
      { label: "both answered" },
    );
    await runWait(
      `return !modal() && hereLog().includes('Got it, noted') && hereLog().includes('Teal');`,
      { timeoutMs: 30_000, label: "the answers reached the agent" },
    );
  }, 60_000);

  it("a long question scrolls inside its panel; the header and footer stay", async () => {
    await settled("hereChat()");
    await run(`sendHere('a long question to scroll'); return true;`);
    await runWait(
      `return !!modal() && modal().textContent.includes('Which benchmark should I run');`,
      { timeoutMs: 30_000, label: "long question" },
    );
    await settle();
    const chrome = `
      const m = modal();
      const body = [...m.querySelectorAll('[data-question-body]')].find((el) => !el.closest('[inert]'));
      const box = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
      const scrolled = [];
      for (let el = m.parentElement; el; el = el.parentElement)
        if (el.scrollTop > 0) scrolled.push(el.className);
    `;
    const before = await run<{
      header: { top: number; bottom: number };
      footer: { top: number; bottom: number };
      scrolls: boolean;
      fitsAboveComposer: boolean;
    }>(`${chrome}
      return {
        header: box(m.querySelector('header')),
        footer: box(m.querySelector('footer')),
        scrolls: body.scrollHeight > body.clientHeight + 1,
        fitsAboveComposer: m.getBoundingClientRect().bottom <= here().closest('form').getBoundingClientRect().top,
      };`);
    expect(before.scrolls).toBe(true);
    expect(before.fitsAboveComposer).toBe(true);
    await app.screenshot("/tmp/catamorphic-long-question-top.png");
    // A real wheel over the options scrolls the question, and only it.
    const point = await run<{ x: number; y: number }>(`${chrome}
      const r = body.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`);
    await app.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    for (let i = 0; i < 6; i += 1)
      await app.cdp("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        ...point,
        deltaX: 0,
        deltaY: 400,
      });
    await runWait(
      `${chrome} return body.scrollTop > 0 && body.scrollTop >= body.scrollHeight - body.clientHeight - 1;`,
      { label: "the question scrolled to its end" },
    );
    await settle();
    expect(
      await run(`${chrome}
        return {
          header: box(m.querySelector('header')),
          footer: box(m.querySelector('footer')),
          faded: body.hasAttribute('data-edge-faded'),
          scrolled,
        };`),
    ).toEqual({
      header: before.header,
      footer: before.footer,
      faded: true,
      scrolled: [],
    });
    await app.screenshot("/tmp/catamorphic-long-question-end.png");
    // Other, at the foot, opens into view with the caret in it.
    await run(`answer('Other'); return true;`);
    await runWait(
      `return document.activeElement?.dataset.testid === 'question-answer-input';`,
      { label: "the answer takes the caret" },
    );
    await settle();
    expect(
      await run(`${chrome}
        const input = body.querySelector('[data-other-answer]').getBoundingClientRect();
        return {
          inView: input.bottom <= body.getBoundingClientRect().bottom,
          header: box(m.querySelector('header')),
          scrolled,
        };`),
    ).toEqual({ inView: true, header: before.header, scrolled: [] });
    await run(`answer('Micro-benchmark only'); return true;`);
    await runWait(
      `const submit = byText('section[aria-label="The agent has a question"] button', 'Submit'); if (!submit || submit.disabled) return false; submit.click(); return true;`,
      { label: "answered" },
    );
    await runWait(
      `return !modal() && hereLog().includes('Running: Micro-benchmark only');`,
      { timeoutMs: 30_000, label: "the answer reached the agent" },
    );
  }, 60_000);

  it("a question taller than a floating chat keeps its Submit and the composer in the card", async () => {
    // Half a tall window is more than a floating chat holds.
    await app.cdp("Emulation.setDeviceMetricsOverride", {
      width: 1300,
      height: 1400,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      await settled("hereChat()");
      await run(`sendHere('a long question to scroll'); return true;`);
      await runWait(
        `return !!modal() && modal().textContent.includes('Which benchmark should I run');`,
        { timeoutMs: 30_000, label: "long question" },
      );
      await settle();
      const fit = await run<{
        tall: boolean;
        header: boolean;
        footer: boolean;
        submit: boolean;
        composer: boolean;
        scrolls: boolean;
      }>(`
        const card = hereChat().getBoundingClientRect();
        const m = modal();
        const body = [...m.querySelectorAll('[data-question-body]')].find((el) => !el.closest('[inert]'));
        const inside = (el) => { const r = el.getBoundingClientRect(); return r.top >= card.top - 0.5 && r.bottom <= card.bottom + 0.5; };
        const submit = byText('section[aria-label="The agent has a question"] button', 'Submit').getBoundingClientRect();
        return {
          tall: innerHeight >= 1300 && card.height < innerHeight / 2,
          header: inside(m.querySelector('header')),
          footer: inside(m.querySelector('footer')),
          submit: !!document.elementFromPoint(submit.left + submit.width / 2, submit.top + submit.height / 2)?.closest('footer'),
          composer: inside(here().closest('form')),
          scrolls: body.scrollHeight > body.clientHeight + 1,
        };`);
      await app.screenshot(
        `${process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR ?? "/tmp"}/long-question-floating.png`,
      );
      expect(fit).toEqual({
        tall: true,
        header: true,
        footer: true,
        submit: true,
        composer: true,
        scrolls: true,
      });
      await run(`answer('Micro-benchmark only'); return true;`);
      await runWait(
        `const submit = byText('section[aria-label="The agent has a question"] button', 'Submit'); if (!submit || submit.disabled) return false; submit.click(); return true;`,
        { label: "answered" },
      );
      await runWait(
        `return !modal() && hereLog().split('Running: Micro-benchmark only').length > 2;`,
        { timeoutMs: 30_000, label: "the second answer reached the agent" },
      );
    } finally {
      await app.cdp("Emulation.clearDeviceMetricsOverride");
    }
  }, 60_000);

  it("the agent closes a question the conversation settled", async () => {
    await settled("hereChat()");
    await run(`sendHere('blocking question again'); return true;`);
    await runWait(`return !!modal();`, { timeoutMs: 30_000 });
    await run(`sendHere('never mind'); return true;`);
    await runWait(
      `return hereLog().includes('Replying before you answer: never mind') && modal()?.textContent.includes('Answer when ready');`,
      { timeoutMs: 30_000, label: "deferred question" },
    );
    await run(`sendHere('close my questions'); return true;`);
    await runWait(
      `return !modal() && hereLog().includes('Questions: Closed');`,
      { timeoutMs: 30_000, label: "question closed" },
    );
  }, 60_000);

  it("a message during a permission request withdraws it and reaches the agent", async () => {
    await settled("hereChat()");
    await run(`sendHere('permission: fake/archive_thread'); return true;`);
    await runWait(
      `return !!approval() && approval().textContent.includes('archive_thread');`,
      { timeoutMs: 30_000, label: "approval request" },
    );
    // Typing declines a permission request; the composer does not offer it
    // as an answer.
    expect(await run(`return here().dataset.placeholder;`)).not.toBe(
      "Answer in your own words…",
    );
    await run(`sendHere('do something else instead'); return true;`);
    await runWait(
      `return !approval() && hereLog().includes('permission decision: deny') && hereLog().includes('Steered: do something else instead');`,
      { timeoutMs: 30_000, label: "consent withdrawn, message answered" },
    );
  }, 60_000);

  it("the agent can see Work's window instead of asking", async () => {
    await settled("hereChat()");
    await run(`sendHere('look at my screen'); return true;`);
    await runWait(`return hereLog().includes('Saw 1 window image');`, {
      timeoutMs: 30_000,
      label: "window screenshot",
    });
  }, 60_000);
});
