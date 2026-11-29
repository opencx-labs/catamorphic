import { afterAll, expect, it } from "vitest";
import {
  type AppHandle,
  launchApp,
  RENDERER_GONE,
  removeE2eDirectory,
} from "./harness.js";

/**
 * A window whose renderer process is gone answers no DevTools call. Each
 * call then ran to its own minute-long timeout, so a renderer the OS had
 * killed (the Docker desktop with more containers than its memory holds)
 * read as a test that hung, or as a wait that never came true. The harness
 * hears the crash and fails what is waiting, and whatever asks next, at
 * once and by name.
 *
 * Linux only: on macOS a crashed helper can raise the OS's own crash
 * alert, which would take the keys from the suites that follow.
 */
let app: AppHandle | undefined;

afterAll(async () => {
  // A window without its renderer does not quit in order.
  await app?.kill();
  if (app) await removeE2eDirectory(app.userDataDir);
});

it.skipIf(process.platform !== "linux")(
  "fails what is waiting, and what asks next, once the window's renderer is gone",
  async () => {
    app = await launchApp();
    const waiting = app.waitFor("false", {
      timeoutMs: 60_000,
      label: "something that never comes",
    });
    // Seen before it settles, so the rejection is never unhandled.
    const outcome = waiting.then(
      () => "came true",
      (error: unknown) => (error instanceof Error ? error.message : "failed"),
    );
    const started = performance.now();
    // Never answered: the renderer dies before it could.
    const crash = app.cdp("Page.crash").then(
      () => "answered",
      (error: unknown) => (error instanceof Error ? error.message : "failed"),
    );
    expect(await outcome).toBe(RENDERER_GONE);
    expect(await crash).toBe(RENDERER_GONE);
    await expect(app.eval("1")).rejects.toThrow(RENDERER_GONE);
    // Well inside any one call's timeout: the crash is heard, not waited out.
    expect(performance.now() - started).toBeLessThan(20_000);
  },
);
