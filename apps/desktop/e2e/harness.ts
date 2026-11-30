import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { assertIsolatedDesktopTestHost } from "../../../scripts/desktop-test-environment.js";
import { removeTestDirectory } from "../../../scripts/test-processes.js";
import { electronLaunchArgs } from "./harness-args.js";
import {
  clickNativePointer,
  moveNativePointer,
  moveNativePointerThrough,
  type NativeClickOptions,
} from "./native-pointer.js";

/**
 * E2E harness: builds the app (electron-vite), launches the real Electron
 * binary against an isolated userData dir with the fake agent enabled, and
 * exposes a minimal CDP client (evaluate/screenshot) over the DevTools
 * WebSocket. No test-only frameworks — Node built-ins only.
 */

const DESKTOP_DIR = path.resolve(import.meta.dirname, "..");
const requireFromHarness = createRequire(import.meta.url);
// Unique per-launch port: a leaked instance from an aborted run must not
// answer the next run's CDP handshake.
const cdpPort = () => 9300 + Math.floor(Math.random() * 400);
// A diagnostic screenshot must not outlive the checks around it.
const SCREENSHOT_TIMEOUT_MS = 10_000;

/** A random CDP port that is actually free — a dev instance of the app
 * (or anything else) may be squatting on one of the candidates. */
async function freeCdpPort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = cdpPort();
    const free = await new Promise<boolean>((resolve) => {
      const probe = net
        .connect({ host: "127.0.0.1", port }, () => {
          probe.destroy();
          resolve(false);
        })
        .on("error", () => resolve(true));
    });
    if (free) return port;
  }
  return cdpPort();
}

/** The evaluated expression threw inside the page. */
class PageException extends Error {}

/**
 * What a test is told once the window's renderer process is gone. On a
 * host short of memory the OS kills a renderer first (the Docker desktop
 * with more containers than its memory holds): that is the host's failure,
 * not the test's, and the error says so.
 */
export const RENDERER_GONE =
  "The app window's renderer process is gone: it crashed, or the OS killed it (a host out of memory kills renderers first). Nothing the test waited for can happen now.";

/**
 * DevTools' answer to a check sent as its page navigates or reloads: the
 * document it ran in went, and the next one is not there yet.
 */
function navigating(error: unknown): boolean {
  return (
    error instanceof Error &&
    /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/.test(
      error.message,
    )
  );
}

export interface WaitOptions {
  timeoutMs?: number;
  /** What is waited for, in the error of a wait that timed out. */
  label?: string;
  /**
   * An expression evaluated once the wait has timed out. Its value joins
   * the error: what has focus, what is still moving, what the page shows.
   */
  explain?: string;
}

export interface FrameHandle {
  getRendererErrors: () => string[];
  /** Evaluate JS inside the frame; resolves the JSON-serialized result. */
  eval: <T = unknown>(expression: string) => Promise<T>;
  waitFor: <T = unknown>(expression: string, opts?: WaitOptions) => Promise<T>;
  close: () => void;
}

export interface AppHandle {
  /** Main process id for bounded CPU and resource profiling. */
  processId?: number;
  /** Low-level DevTools instrumentation for performance and lifecycle checks. */
  cdp: (method: string, params?: unknown) => Promise<unknown>;
  /** Subscribe to trace and other instrumentation events from this target. */
  onCdpEvent: (
    method: string,
    listener: (params: unknown) => void,
  ) => () => void;
  /** Reload the main document and wait for its new load event. */
  reload: () => Promise<void>;
  /** Evaluate JS in the app window; resolves the JSON-serialized result. */
  eval: <T = unknown>(expression: string) => Promise<T>;
  /**
   * Wait until `expression` evaluates truthy (200ms poll, throws on timeout).
   * `explain` is an expression evaluated once the wait has timed out: its
   * value joins the error, so a failure says what the page was doing
   * instead of only that the condition stayed false.
   */
  waitFor: <T = unknown>(expression: string, opts?: WaitOptions) => Promise<T>;
  screenshot: (filePath: string) => Promise<void>;
  /** Simulate failed requests inside this isolated renderer only. */
  blockRequests: (patterns: string[]) => Promise<void>;
  /**
   * Press a real key through CDP (Chromium performs its default editing —
   * a synthetic KeyboardEvent can't delete text in a contenteditable).
   * `modifiers` is CDP's bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8.
   */
  press: (key: KeyName, modifiers?: number) => Promise<void>;
  /** Move the OS pointer to renderer coordinates on the isolated desktop. */
  movePointer: (point: { x: number; y: number }) => Promise<void>;
  /** Move the OS pointer through renderer points in one gesture. */
  movePointerThrough: (
    points: readonly { x: number; y: number }[],
  ) => Promise<void>;
  /**
   * Click with the OS pointer at renderer coordinates: the click lands on
   * whichever window the OS finds there, so a window above the workspace
   * either takes it or lets it through.
   */
  clickPointer: (
    point: { x: number; y: number },
    options?: NativeClickOptions,
  ) => Promise<void>;
  /** Insert text through Chromium's real editing path (including Monaco). */
  insertText: (text: string) => Promise<void>;
  /**
   * Attach a second CDP session to an out-of-process iframe — e.g. a
   * sandboxed app guest, whose opaque origin makes it unreachable from the
   * page context — found by URL substring across the browser's targets.
   */
  connectToFrame: (
    urlSubstring: string,
    opts?: { timeoutMs?: number },
  ) => Promise<FrameHandle>;
  /**
   * Waits until a guest's page is gone for good: no page whose address
   * contains `urlSubstring` is left among the browser's targets, and the
   * window has drawn two frames since.
   *
   * A guest's page (a webview's, an app frame's) outlives its element: the
   * window removes the element and the browser tears the page down a
   * moment later. From then until the window's next frame without it is on
   * screen, Chromium sends pointer input over every other page of the
   * window to the window itself: a press on a page lands on its <webview>
   * element and the page never hears of it. A move that reached the page
   * just before says nothing of the press after it, so a test that closes
   * a guest and then presses on a page waits here first, then aims
   * (`pointerOnPage`).
   */
  frameGone: (
    urlSubstring: string,
    opts?: { timeoutMs?: number },
  ) => Promise<void>;
  /** The browser's targets, as "type address" lines (diagnostics). */
  frames: () => Promise<string[]>;
  /** Captured app stdout/stderr so far (diagnosing server-side behavior). */
  getOutput: () => string;
  /** Uncaught renderer exceptions and render errors caught by Work's boundaries. */
  getRendererErrors: () => string[];
  userDataDir: string;
  stop: (opts?: {
    preserveUserData?: boolean;
    /** A background engine transfer also waits for its new process to boot. */
    shutdownTimeoutMs?: number;
    /** Skip compositor work when testing an immediate Quit boundary. */
    captureFinalFrame?: boolean;
  }) => Promise<void>;
  /**
   * SIGKILL without cleanup — simulates a crash/quit mid-operation. The
   * userData dir survives so a follow-up launchApp({ userDataDir }) can
   * exercise recovery paths.
   */
  kill: () => Promise<void>;
}

export interface LaunchOpts {
  /** OS-style web links delivered on cold launch. */
  urls?: string[];
  /** Installed/packaged binary for release performance checks with isolated data. */
  executablePath?: string;
  /** Exercise the shipped first-launch layout instead of the standard workspace fixture. */
  firstLaunch?: boolean;
  /** Leave native startup visibility/focus untouched for restoration checks. */
  activateWindow?: boolean;
  /** Accept a restored utility window whose preferred project is owned elsewhere. */
  allowUtilityWorkspace?: boolean;
  /** Reuse an existing userData dir (relaunch scenarios). */
  userDataDir?: string;
  /** Extra environment variables for the app process (e2e seams). */
  env?: Record<string, string>;
  /** A WAV file the synthetic microphone plays (voice tests). */
  fakeAudioCapture?: string;
  /**
   * Keep Electron's sandboxed renderers on Linux CI, where the OS sandbox
   * is off (extension service workers need them, ADR 0203).
   */
  sandboxedRenderers?: boolean;
}

export async function removeE2eDirectory(directory: string): Promise<void> {
  if (fs.existsSync(directory)) await removeTestDirectory(directory);
}

export async function launchApp(opts: LaunchOpts = {}): Promise<AppHandle> {
  assertIsolatedDesktopTestHost();
  const artifactRoot = process.env.CATAMORPHIC_E2E_ARTIFACTS_DIR;
  const artifactDirectory = artifactRoot
    ? path.join(artifactRoot, `electron-${randomUUID()}`)
    : undefined;
  if (artifactDirectory) fs.mkdirSync(artifactDirectory, { recursive: true });
  const userDataDir =
    opts.userDataDir ??
    fs.mkdtempSync(path.join(os.tmpdir(), "catamorphic-e2e-data-"));

  // Resolve the real binary through Electron's package entrypoint. Current
  // Electron releases install their binary lazily when path.txt is absent,
  // which is common in a brand-new worktree. The .bin CLI is not suitable:
  // it spawns Electron as its own child, so killing it would orphan the app.
  const electronBinary = opts.executablePath ?? requireFromHarness("electron");
  if (typeof electronBinary !== "string") {
    throw new Error("Electron did not resolve to an executable path");
  }
  const port = await freeCdpPort();
  const child = spawn(
    electronBinary,
    [
      ...electronLaunchArgs({
        cdpPort: port,
        ci: process.env.CI,
        platform: process.platform,
        // Only fake-credential tests use Chromium's test key. Real-provider evals retain OS encryption.
        useMockKeychain: (opts.env?.CATAMORPHIC_E2E_FAKE_AGENT ?? "1") === "1",
        sandboxedRenderers: opts.sandboxedRenderers,
        fakeAudioCapture: opts.fakeAudioCapture,
      }),
      ...(opts.urls ?? []),
    ],
    {
      cwd: DESKTOP_DIR,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: undefined,
        CATAMORPHIC_E2E_DATA_DIR: userDataDir,
        // Deterministic fake agent by default. Eval-style tests opt out by
        // passing CATAMORPHIC_E2E_FAKE_AGENT: "" (or "0") in opts.env — the
        // spread below wins, and every main-process check treats anything
        // but "1" as off (boot.ts, ipc.ts, harness-models.ts).
        CATAMORPHIC_E2E_FAKE_AGENT: "1",
        ...opts.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  let killedForRecovery = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    output += text;
    if (process.env.CI === "true") process.stdout.write(text);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    output += text;
    if (process.env.CI === "true") process.stderr.write(text);
  });

  try {
    const ws = await connectCdp(child, port);
    const client = await createClient(ws);
    // The renderer boots before the embedded server; wait for the API.
    await client.waitFor(
      "window.catamorphicDesktop && window.catamorphicDesktop.getServerState().then(s=>!!s.url)",
      { timeoutMs: 60_000, label: "embedded server ready" },
    );
    // Launching a child process is not a user activation on every window
    // manager. Activate the real page once on this private desktop before
    // interacting; subsequent focus changes remain entirely native.
    if (opts.activateWindow !== false) {
      await client.cdp("Page.bringToFront");
      await client.waitFor("document.hasFocus()", {
        label: "launched desktop activated",
      });
    }
    // IPC and DOM fixtures must start at the same composed first paint a
    // person sees, after Default Project initialization has settled.
    await client.waitFor(
      `(async () => {
        if (document.querySelector('[data-workspace-visible=true] [data-workspace-ready], [data-testid="project-load-error"]')) return true;
        if (!${opts.allowUtilityWorkspace === true}) return false;
        const utility = document.querySelector('[data-project-runtime="initial"][data-workspace-visible="true"]');
        const profile = utility?.querySelector('[aria-label^="Switch profile:"]');
        return !!utility && !utility.querySelector('[data-workspace-ready], [data-boot-veil]') &&
          !!utility.querySelector('[data-testid="project-open-recovery"]') &&
          !!profile?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          (await window.catamorphicDesktop.workspaceInitial()).projectIds.length === 0;
      })()`,
      { timeoutMs: 60_000, label: "initial workspace revealed" },
    );
    // Most interaction suites use an explicit, stable workspace layout. The
    // tutorial/window suites opt into the real first-launch presentation.
    if (
      !opts.userDataDir &&
      !opts.firstLaunch &&
      opts.activateWindow !== false
    ) {
      await client.eval(
        "window.catamorphicDesktop.setPrefs({sidebarOpen:true,dockCollapsed:false})",
      );
      await client.eval(
        "window.catamorphicDesktop.devWindow('fitSize',1200,800)",
      );
      await client.waitFor(
        `!!document.querySelector('[aria-label="Collapse sidebar"]')`,
      );
    }
    const listTargets = async () =>
      (await fetch(`http://127.0.0.1:${port}/json`).then((response) =>
        response.json(),
      )) as { type: string; url: string; webSocketDebuggerUrl: string }[];
    const frames = async () =>
      (await listTargets()).map((target) => `${target.type} ${target.url}`);
    const frameGone = async (
      urlSubstring: string,
      frameOpts: { timeoutMs?: number } = {},
    ): Promise<void> => {
      const timeoutMs = frameOpts.timeoutMs ?? 15_000;
      const deadline = performance.now() + timeoutMs;
      let seen: string[] | undefined;
      let listError = "";
      for (;;) {
        try {
          seen = await frames();
          listError = "";
          if (!seen.some((frame) => frame.includes(urlSubstring))) break;
        } catch (error) {
          // /json can 404 transiently while targets churn; keep polling.
          listError = error instanceof Error ? error.message : String(error);
        }
        if (performance.now() >= deadline)
          throw new Error(
            `A page matching "${urlSubstring}" was still there after ${timeoutMs}ms.${listError ? `\nLast attempt: ${listError}` : ""}\n--- targets ---\n${(seen ?? []).join("\n")}`,
          );
        await sleep(50);
      }
      // The frame that drops the page, and the one after it: from the
      // second on, pointer input over the window's pages goes to them.
      await client.eval(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
      );
    };
    // App iframes with an opaque origin render out of process; their CDP
    // targets appear on the same /json endpoint as the page. Attach a
    // dedicated WebSocket so tests can evaluate inside the frame.
    const connectToFrame = async (
      urlSubstring: string,
      frameOpts: { timeoutMs?: number } = {},
    ): Promise<FrameHandle> => {
      const deadline = performance.now() + (frameOpts.timeoutMs ?? 30_000);
      let seen = "";
      let attachError = "";
      while (performance.now() < deadline) {
        try {
          const targets = await listTargets();
          seen = targets
            .map((target) => `${target.type} ${target.url}`)
            .join("\n");
          const frame = targets.find((target) =>
            target.url.includes(urlSubstring),
          );
          if (frame) {
            const frameWs = new WebSocket(frame.webSocketDebuggerUrl);
            try {
              await new Promise<void>((resolve, reject) => {
                frameWs.addEventListener("open", () => resolve(), {
                  once: true,
                });
                frameWs.addEventListener(
                  "error",
                  () => reject(new Error("WebSocket to the target failed")),
                  { once: true },
                );
              });
              // A target in transition (a worker starting or stopping) can
              // take the socket and never answer: try a fresh one rather
              // than spend the whole deadline on it.
              const frameClient = await createClient(frameWs, {
                page: false,
                attachTimeoutMs: 5_000,
              });
              return {
                eval: frameClient.eval,
                waitFor: frameClient.waitFor,
                getRendererErrors: frameClient.getRendererErrors,
                close: () => frameWs.close(),
              };
            } catch (error) {
              frameWs.close();
              throw error;
            }
          }
        } catch (error) {
          // /json can 404 transiently while targets churn; keep polling.
          attachError = error instanceof Error ? error.message : String(error);
        }
        await sleep(500);
      }
      throw new Error(
        `No CDP target matching "${urlSubstring}" within ${
          frameOpts.timeoutMs ?? 30_000
        }ms.${attachError ? `\nLast attempt: ${attachError}` : ""}\n--- targets ---\n${seen}`,
      );
    };

    return {
      ...client,
      processId: child.pid,
      movePointer: async ({ x, y }) => {
        const bounds = await client.eval<{ x: number; y: number }>(
          "window.catamorphicDesktop.devWindow('get').then(state => state.contentBounds)",
        );
        await moveNativePointer({ x: bounds.x + x, y: bounds.y + y });
      },
      movePointerThrough: async (points) => {
        const bounds = await client.eval<{ x: number; y: number }>(
          "window.catamorphicDesktop.devWindow('get').then(state => state.contentBounds)",
        );
        await moveNativePointerThrough(
          points.map(({ x, y }) => ({ x: bounds.x + x, y: bounds.y + y })),
        );
      },
      clickPointer: async ({ x, y }, options) => {
        const bounds = await client.eval<{ x: number; y: number }>(
          "window.catamorphicDesktop.devWindow('get').then(state => state.contentBounds)",
        );
        await clickNativePointer({ x: bounds.x + x, y: bounds.y + y }, options);
      },
      connectToFrame,
      frameGone,
      frames,
      getOutput: () => output,
      userDataDir,
      stop: async (opts) => {
        if (artifactDirectory) {
          fs.writeFileSync(
            path.join(artifactDirectory, "electron.log"),
            output,
          );
          if (!killedForRecovery && opts?.captureFinalFrame !== false) {
            await client
              .screenshot(path.join(artifactDirectory, "last-frame.png"))
              .catch(() => {});
          }
        }
        ws.close();
        try {
          if (!killedForRecovery)
            await terminate(child, {
              sampleTo: artifactDirectory,
              timeoutMs: opts?.shutdownTimeoutMs,
            });
        } catch (error) {
          throw new Error(
            `${String(error)}${mainProcessErrors(output)
              .map((failure) => `\n${failure}`)
              .join("")}\n--- app output ---\n${output.slice(-4000)}`,
          );
        }
        if (!opts?.preserveUserData) await removeE2eDirectory(userDataDir);
        // A main-process error the app printed (main/index.ts) fails the
        // run that saw it, by name, though the app quit.
        const failures = mainProcessErrors(output);
        if (failures.length > 0)
          throw new Error(
            `The main process failed during this run:\n${failures.join("\n")}`,
          );
      },
      kill: async () => {
        ws.close();
        killedForRecovery = true;
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
          });
          child.kill("SIGKILL");
          await exited;
        }
      },
    };
  } catch (error) {
    if (artifactDirectory)
      fs.writeFileSync(path.join(artifactDirectory, "electron.log"), output);
    await terminate(child).catch((failure: unknown) => {
      output += `\n${String(failure)}`;
    });
    throw new Error(
      `Failed to launch the app for e2e: ${String(error)}\n--- app output ---\n${output.slice(-4000)}`,
    );
  }
}

async function connectCdp(
  child: ChildProcess,
  port: number,
): Promise<WebSocket> {
  // Wall-clock corrections must not shorten or extend polling deadlines.
  const deadline = performance.now() + 60_000;
  let lastError: unknown;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Electron exited early: ${child.signalCode ?? child.exitCode}`,
      );
    }
    try {
      const targets = (await fetch(`http://127.0.0.1:${port}/json`).then(
        (response) => response.json(),
      )) as { type: string; url: string; webSocketDebuggerUrl: string }[];
      // The app window is the only "page" target that isn't a webview guest.
      const page = targets.find(
        (target) =>
          target.type === "page" &&
          (target.url.startsWith("work-internal://shell/index.html") ||
            (target.url.startsWith("file:") &&
              target.url.includes("/index.html"))),
      );
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener("open", () => resolve(), { once: true });
          ws.addEventListener("error", (event) => reject(event), {
            once: true,
          });
        });
        return ws;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw new Error(`CDP never became reachable: ${String(lastError)}`);
}

async function createClient(
  ws: WebSocket,
  opts: {
    page?: boolean;
    /** How long attaching may take before the caller tries again. */
    attachTimeoutMs?: number;
  } = {},
) {
  let nextId = 1;
  /** Set once this target's renderer process has crashed or been killed. */
  let gone: Error | undefined;
  const rendererErrors: string[] = [];
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      params?: {
        type?: string;
        args?: { value?: unknown; description?: string }[];
        exceptionDetails?: {
          text?: string;
          exception?: { description?: string };
        };
      };
      result?: unknown;
      error?: { message: string };
    };
    if (message.method === "Runtime.exceptionThrown") {
      rendererErrors.push(
        message.params?.exceptionDetails?.exception?.description ??
          message.params?.exceptionDetails?.text ??
          "Uncaught renderer exception",
      );
    }
    if (
      message.method === "Runtime.consoleAPICalled" &&
      message.params?.type === "error" &&
      typeof message.params.args?.[0]?.value === "string" &&
      message.params.args[0].value.startsWith("[Work] Could not render ")
    ) {
      rendererErrors.push(
        message.params.args
          .map(
            (arg) =>
              arg.description ??
              (typeof arg.value === "string" ? arg.value : ""),
          )
          .join("\n"),
      );
    }
    if (message.method === "Inspector.targetCrashed") {
      // Nothing the test waits for can happen in a renderer that is gone,
      // and its DevTools calls are never answered: each would run to its
      // own minute-long timeout, so a killed renderer read as a hung test.
      gone = new Error(RENDERER_GONE);
      for (const waiter of pending.values()) waiter.reject(gone);
      pending.clear();
    }
    if (message.method)
      for (const listener of listeners.get(message.method) ?? [])
        listener(message.params);
    if (message.id === undefined) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });

  const send = (
    method: string,
    params?: unknown,
    timeoutMs = 60_000,
  ): Promise<unknown> => {
    if (gone) return Promise.reject(gone);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `CDP ${method} did not respond within ${Math.round(timeoutMs / 1000)} seconds`,
          ),
        );
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timeout);
        reject(error);
      }
    });
  };
  ws.addEventListener("close", () => {
    for (const waiter of pending.values())
      waiter.reject(new Error("CDP connection closed before the response"));
    pending.clear();
  });

  await send("Runtime.enable", undefined, opts.attachTimeoutMs);
  // Frame targets only need Runtime; Page powers the window screenshot.
  if (opts.page !== false) {
    await send("Page.enable", undefined, opts.attachTimeoutMs);
    // Reports the renderer's crash (Inspector.targetCrashed, above).
    await send("Inspector.enable", undefined, opts.attachTimeoutMs);
  }

  const evaluate = async <T>(expression: string): Promise<T> => {
    const result = (await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result: { value?: T };
      exceptionDetails?: { exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      throw new PageException(
        result.exceptionDetails.exception?.description ??
          "Evaluation threw in the page",
      );
    }
    return result.result.value as T;
  };

  const waitFor = async <T>(
    expression: string,
    opts?: WaitOptions,
  ): Promise<T> => {
    const timeoutMs = opts?.timeoutMs ?? 15_000;
    const deadline = performance.now() + timeoutMs;
    let last: unknown;
    let thrown: string | undefined;
    while (performance.now() < deadline) {
      try {
        last = await evaluate(expression);
        thrown = undefined;
      } catch (error) {
        // A condition that throws is not met yet: an element not rendered,
        // a document still loading (a frame just connected to), or one
        // going as the page navigates or reloads. A lost connection still
        // fails at once.
        if (!(error instanceof PageException) && !navigating(error))
          throw error;
        last = undefined;
        thrown = error instanceof Error ? error.message : String(error);
      }
      if (last) return last as T;
      await sleep(200);
    }
    // What the page was doing, when the caller knows how to ask. A page
    // that cannot answer leaves the timeout as the error.
    const state = opts?.explain
      ? await evaluate<unknown>(opts.explain).then(
          (value) =>
            `; state: ${typeof value === "string" ? value : JSON.stringify(value)}`,
          (error: unknown) =>
            `; state unavailable: ${error instanceof Error ? error.message : String(error)}`,
        )
      : "";
    throw new Error(
      `Timed out (${timeoutMs}ms) waiting for ${opts?.label ?? expression}; last value: ${JSON.stringify(last)}${thrown ? `; last error: ${thrown}` : ""}${state}`,
    );
  };

  // Screenshots are diagnostics, never assertions. A window that is not
  // producing compositor frames — the default hidden mode — can leave
  // Page.captureScreenshot unanswered, which used to fail the calling test
  // with a CDP timeout instead of whatever it was actually checking.
  const screenshot = async (filePath: string): Promise<void> => {
    try {
      const result = (await send(
        "Page.captureScreenshot",
        { format: "png" },
        SCREENSHOT_TIMEOUT_MS,
      )) as { data: string };
      fs.writeFileSync(filePath, Buffer.from(result.data, "base64"));
    } catch (error) {
      console.warn(
        `[e2e] screenshot skipped for ${filePath}: ${(error as Error).message}`,
      );
    }
  };

  const press = async (key: KeyName, modifiers = 0): Promise<void> => {
    const params = { key, modifiers, ...KEY_CODES[key] };
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
  };

  const blockRequests = async (patterns: string[]) => {
    await send("Network.enable");
    await send("Network.setBlockedURLs", { urls: patterns });
  };
  const insertText = async (text: string): Promise<void> => {
    await send("Input.insertText", { text });
  };
  const reload = () =>
    new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        ws.removeEventListener("message", loaded);
        ws.removeEventListener("close", closed);
        if (error) reject(error);
        else resolve();
      };
      const loaded = (event: MessageEvent) => {
        const message: { method?: string } = JSON.parse(String(event.data));
        if (message.method === "Page.loadEventFired") finish();
      };
      const closed = () => finish(new Error("CDP closed during reload"));
      const timeout = setTimeout(
        () => finish(new Error("Page reload did not finish within 60 seconds")),
        60_000,
      );
      ws.addEventListener("message", loaded);
      ws.addEventListener("close", closed);
      void send("Page.reload").catch((error: unknown) =>
        finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  return {
    cdp: send,
    onCdpEvent: (method: string, listener: (params: unknown) => void) => {
      const subscribers = listeners.get(method) ?? new Set();
      subscribers.add(listener);
      listeners.set(method, subscribers);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) listeners.delete(method);
      };
    },
    eval: evaluate,
    waitFor,
    screenshot,
    press,
    insertText,
    reload,
    blockRequests,
    getRendererErrors: () => [...rendererErrors],
  };
}

export type KeyName = keyof typeof KEY_CODES;

const KEY_CODES = {
  l: { windowsVirtualKeyCode: 76, code: "KeyL" },
  p: { windowsVirtualKeyCode: 80, code: "KeyP" },
  Space: { key: " ", windowsVirtualKeyCode: 32, code: "Space", text: " " },
  Slash: { key: "/", windowsVirtualKeyCode: 191, code: "Slash", text: "/" },
  a: { windowsVirtualKeyCode: 65, code: "KeyA" },
  n: { windowsVirtualKeyCode: 78, code: "KeyN" },
  b: { windowsVirtualKeyCode: 66, code: "KeyB" },
  f: { windowsVirtualKeyCode: 70, code: "KeyF" },
  j: { windowsVirtualKeyCode: 74, code: "KeyJ" },
  m: { windowsVirtualKeyCode: 77, code: "KeyM" },
  w: { windowsVirtualKeyCode: 87, code: "KeyW" },
  Enter: { windowsVirtualKeyCode: 13, code: "Enter", text: "\r" },
  Backspace: { windowsVirtualKeyCode: 8, code: "Backspace" },
  Delete: { windowsVirtualKeyCode: 46, code: "Delete" },
  Escape: { windowsVirtualKeyCode: 27, code: "Escape" },
  Tab: { windowsVirtualKeyCode: 9, code: "Tab" },
  ArrowUp: { windowsVirtualKeyCode: 38, code: "ArrowUp" },
  ArrowDown: { windowsVirtualKeyCode: 40, code: "ArrowDown" },
  PageUp: { windowsVirtualKeyCode: 33, code: "PageUp" },
  PageDown: { windowsVirtualKeyCode: 34, code: "PageDown" },
  Home: { windowsVirtualKeyCode: 36, code: "Home" },
  End: { windowsVirtualKeyCode: 35, code: "End" },
  t: { windowsVirtualKeyCode: 84, code: "KeyT" },
  ArrowLeft: { windowsVirtualKeyCode: 37, code: "ArrowLeft" },
  ArrowRight: { windowsVirtualKeyCode: 39, code: "ArrowRight" },
} as const;

/**
 * The New Tab page's palette input. The overlay palette (Cmd+P) is always
 * mounted, closed and inert, with the same "Search or ask" placeholder, so
 * a test that types into the New Tab page waits for this one: typing into
 * the overlay's before the New Tab page mounts goes nowhere.
 */
export const NEW_TAB_INPUT =
  '[data-workspace-visible="true"] [data-palette="tab"] textarea';

/** The overlay palette's input while it is open (Cmd+P). */
export const OVERLAY_INPUT =
  '[aria-hidden="false"] [data-palette="overlay"] textarea';

/**
 * Page-side helper source for suite `helpers` strings: set a field's value
 * through the setter React instruments. The chat composer is a
 * contenteditable (inline pills), so that branch keeps [data-pill-id]
 * children, sets the text, and lets the input handler read the DOM back.
 */
export const setReactValueJs = `const setReactValue = (el, value) => {
    if (el.isContentEditable) {
      const pills = [...el.querySelectorAll('[data-pill-id]')];
      el.replaceChildren(...pills, document.createTextNode(value));
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      return;
    }
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event(
      el instanceof HTMLSelectElement ? 'change' : 'input',
      { bubbles: true },
    ));
  };`;

/**
 * Page-side helper source for suite `helpers` strings: whether a chat's
 * turn has ended, so a message sent now starts a turn of its own instead
 * of reaching the one still finishing (ADR 0240). `section` is the chat
 * (its `section[aria-label]`).
 *
 * The stop button alone does not say so. It is also away while a question
 * waits, and an answer just sent leaves the question waiting until the
 * server has taken it: a message sent in that moment was steered into the
 * turn still running, and the turn it should have started never came.
 * The chat's own status says whether its turn works or waits, and the
 * activity line stays from the moment a message is on its way until the
 * turn's last words are in.
 */
export const turnEndedJs = `const turnEnded = (section) => {
    if (!section || section.querySelector('[data-testid="chat-stop"], [data-testid="chat-activity"]')) return false;
    const status = section.querySelector('[data-testid="session-inspector-trigger"]')?.getAttribute('aria-label');
    return !!status && !/, (Working|Waiting for your answer), /.test(status);
  };`;

/** What a chat says of its turn, for a wait on {@link turnEndedJs} that timed out. */
export const turnStateJs = `const turnState = (section) => JSON.stringify({
    status: section?.querySelector('[data-testid="session-inspector-trigger"]')?.getAttribute('aria-label') ?? null,
    stop: !!section?.querySelector('[data-testid="chat-stop"]'),
    activity: section?.querySelector('[data-testid="chat-activity"]')?.textContent ?? null,
    log: (section?.querySelector('[role="log"]')?.textContent ?? '').slice(-200),
  });`;

/**
 * Each page's address and how far it has come, for a wait on a page that
 * timed out: "not ready" until its document is there (a page does not take
 * the keys before that), then whether it still loads.
 */
export const pagesStateJs = `[...document.querySelectorAll('webview')].map((view) => {
    let state = 'not ready';
    try { state = view.isLoading() ? 'loading' : 'loaded'; } catch {}
    return [view.getAttribute('src'), state];
  })`;

/**
 * Waits until the page in front holds the keys.
 *
 * A page takes the keys once it is ready, however long its load takes
 * (opened from the address bar or by the app), and that focus finishes
 * later, in the page's own process: the app's window blurs then. A page on
 * its way yields only to a person's key or press, so whatever a test does
 * from script before the focus has landed loses to it: a composer it
 * focused loses the keys, a popover it opened closes on the window's blur,
 * a message it typed goes to the page. `explain` is the suite's own state
 * for a wait that timed out.
 */
export async function pageHoldsKeys(
  app: Pick<AppHandle, "waitFor">,
  opts: { explain?: string } = {},
): Promise<void> {
  await app.waitFor(
    "document.activeElement?.tagName === 'WEBVIEW' && !document.hasFocus()",
    {
      label: "the page holds the keys",
      explain:
        opts.explain ??
        `(() => { const active = document.activeElement; return { active: active && [active.tagName, active.getAttribute('aria-label')], windowHasFocus: document.hasFocus(), pages: ${pagesStateJs} }; })()`,
    },
  );
}

/**
 * Makes the app's window the key window, as a person working in it has.
 * Electron's `sendInputEvent` reaches a page only while its window is
 * focused, and on macOS a test app can start out inactive.
 */
export async function focusWindow(app: AppHandle): Promise<void> {
  await app.waitFor(
    "window.catamorphicDesktop.devWindow('focus').then((state) => state?.focused === true)",
    { label: "the window is key" },
  );
}

/**
 * Where to aim at an element once it rests: a point in it (its middle, or
 * `at`, an expression of its box `r`) that the element is the topmost
 * thing under, read the same twice a moment apart. `element` is an
 * expression that finds it.
 *
 * One reading is not where an element stays. A section arriving above a
 * sidebar row, a list taking a row in, a panel still sliding: each moves
 * the element after it was read, and a press sent to that reading lands on
 * whatever has moved there since (a section's header, the row above).
 * Motion under way gives a different box every time, so two readings that
 * agree are an element at rest. Whatever the page still has to draw before
 * the element is where the test needs it is the caller's to wait for first.
 */
export async function restingPoint(
  app: Pick<AppHandle, "eval">,
  input: {
    element: string;
    /** What is aimed at, in the error of an element that never rested. */
    label: string;
    at?: string;
    /** As for a wait: what the page was doing, when it never rested. */
    explain?: string;
    timeoutMs?: number;
  },
): Promise<{ x: number; y: number }> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const read = `(() => {
    const el = ${input.element};
    if (!el) return { found: false };
    const r = el.getBoundingClientRect();
    const aim = ${input.at ?? "{ x: r.x + r.width / 2, y: r.y + r.height / 2 }"};
    const x = Math.round(aim.x), y = Math.round(aim.y);
    const under = document.elementFromPoint(x, y);
    return {
      found: true, x, y,
      box: [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10).join(' '),
      on: r.width > 0 && r.height > 0 && el.contains(under),
      under: under ? under.tagName.toLowerCase() + (under.getAttribute('aria-label') ? '[' + under.getAttribute('aria-label') + ']' : '') + ' ' + JSON.stringify((under.textContent ?? '').trim().slice(0, 40)) : null,
    };
  })()`;
  const deadline = performance.now() + timeoutMs;
  let previous = "";
  let last: { found: boolean; x?: number; y?: number; on?: boolean } = {
    found: false,
  };
  while (performance.now() < deadline) {
    last = await app.eval<typeof last>(read);
    const reading = JSON.stringify(last);
    if (
      last.on &&
      reading === previous &&
      last.x !== undefined &&
      last.y !== undefined
    )
      return { x: last.x, y: last.y };
    previous = last.on ? reading : "";
    await sleep(100);
  }
  const state = input.explain
    ? await app.eval<unknown>(input.explain).then(
        (value) =>
          `; state: ${typeof value === "string" ? value : JSON.stringify(value)}`,
        (error: unknown) =>
          `; state unavailable: ${error instanceof Error ? error.message : String(error)}`,
      )
    : "";
  throw new Error(
    `Timed out (${timeoutMs}ms) waiting for ${input.label} to rest where the pointer can reach it; last reading: ${JSON.stringify(last)}${state}`,
  );
}

/**
 * Moves the CDP pointer onto `selector` in a web page (`view` is an
 * expression for its <webview>) until the page's own pointer events put it
 * there. The window routes input to a page a frame or more after it shows
 * one, and a press sent before then lands nowhere. After another guest of
 * the window has been removed, wait for `frameGone` first: a move that
 * arrives before that guest's page is torn down proves nothing.
 */
export async function pointerOnPage(
  app: AppHandle,
  input: { view: string; selector: string; point: { x: number; y: number } },
): Promise<void> {
  const inPage = <T>(code: string) =>
    app.eval<T>(
      `${input.view}.executeJavaScript(${JSON.stringify(code)}, true)`,
    );
  await inPage(
    "(() => { window.__e2ePointerOn = null; if (!window.__e2ePointerWatched) { window.__e2ePointerWatched = true; addEventListener('pointermove', (event) => { window.__e2ePointerOn = event.target; }, true); } return true; })()",
  );
  for (let attempt = 0; ; attempt += 1) {
    await app.cdp("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: input.point.x + (attempt % 2),
      y: input.point.y,
    });
    const on = await inPage<boolean>(
      `document.querySelector(${JSON.stringify(input.selector)}).contains(window.__e2ePointerOn)`,
    );
    if (on) return;
    if (attempt === 50)
      throw new Error(`${input.selector} never took the pointer`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Errors the main process did not catch, as it printed them under test
 * (main/index.ts), each with its stack up to the next log line.
 */
export function mainProcessErrors(output: string): string[] {
  const marker = "[desktop] Main process ";
  const failures: string[] = [];
  for (
    let at = output.indexOf(marker);
    at !== -1;
    at = output.indexOf(marker, at + marker.length)
  )
    failures.push(output.slice(at, at + 8000).split("\n[")[0] ?? "");
  return failures;
}

export async function terminate(
  child: ChildProcess,
  options: { sampleTo?: string; timeoutMs?: number } = {},
): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    // Main handles SIGTERM through the ordinary asynchronous Quit lifecycle.
    // SIGKILL is a bounded last resort and must fail a normal teardown.
    const timeout = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      sampleHung(child, options.sampleTo);
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 15_000);
    try {
      child.kill("SIGTERM");
      await exited;
    } finally {
      clearTimeout(timeout);
    }
  }
  if (child.exitCode !== 0 || child.signalCode !== null)
    throw new Error(
      `Electron did not exit cleanly: ${child.signalCode ?? `code ${child.exitCode}`}`,
    );
}

/**
 * What holds an app that will not quit, from its own stacks, before it is
 * killed: macOS's `sample`, kept with the diagnostics, its main thread
 * printed. A blocked main thread logs nothing of its own.
 */
function sampleHung(child: ChildProcess, directory?: string): void {
  if (process.platform !== "darwin" || !child.pid || !directory) return;
  const file = path.join(directory, "hung-sample.txt");
  try {
    execFileSync("sample", [String(child.pid), "2", "-mayDie", "-file", file], {
      stdio: "ignore",
      timeout: 20_000,
    });
    const report = fs.readFileSync(file, "utf8");
    const start = report.indexOf("Call graph:");
    process.stderr.write(
      `--- ${file}: main thread ---\n${report.slice(start, start + 6000)}\n`,
    );
  } catch (error) {
    process.stderr.write(`Could not sample the app: ${String(error)}\n`);
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Navigate the real tutorial when a suite needs one of its setup actions. */
export async function openOnboardingStep(app: AppHandle, label: string) {
  await app.waitFor(`!!document.querySelector('[data-testid="onboarding"]')`);
  await app.eval(
    `document.querySelector('.onboarding-progress button[aria-label=${JSON.stringify(label)}]').click()`,
  );
  await app.waitFor(
    `document.querySelector('.onboarding-progress button[aria-current="step"]')?.getAttribute('aria-label') === ${JSON.stringify(label)} && document.querySelector('.onboarding-track')?.getAnimations().every(animation => animation.playState !== 'running')`,
  );
}

/** Project creation and server connections live in the normal project switcher. */
export async function openProjectSwitcher(app: AppHandle) {
  await app.waitFor(
    `!!document.querySelector('[data-workspace-visible=true] [aria-label="Switch project"]')`,
  );
  await app.eval(
    `document.querySelector('[data-workspace-visible=true] button[aria-label="Expand sidebar"]')?.click()`,
  );
  await app.eval(
    `document.querySelector('[data-workspace-visible=true] button[aria-label="Switch project"]').click()`,
  );
  await app.waitFor(
    `!!document.querySelector('[data-testid="switcher-connect-remote"]:not([inert] *)')`,
  );
}

/** Ordinary UI queries ignore retained project runtimes that the user cannot see.
 * Hidden panes within the active workspace remain queryable for lifecycle tests.
 * Portaled dialogs and the shared dock are outside project runtimes. */
export const workspaceDomHelpersJs = `
  const $$ = (selector) => [...document.querySelectorAll(selector)]
    .filter(element => !element.closest('[data-workspace-visible="false"]'));
  const $ = (selector) => $$(selector)[0] ?? null;
`;

/** Wait until UI project creation has selected and saved its real workspace.
 * A retained Default Project can already contain a ready New Tab or dock. */
export async function waitForProjectWorkspace({
  app,
  name,
}: {
  app: AppHandle;
  name: string;
}) {
  return app.waitFor<string>(
    `(async () => {
      const workspace = document.querySelector('[data-project-runtime][data-workspace-visible="true"]');
      const projectId = workspace?.dataset.projectRuntime;
      if (!projectId || projectId === 'initial' || !workspace.querySelector('[data-workspace-ready]') ||
        !workspace.querySelector('[aria-label="Switch project"]')?.textContent.includes(${JSON.stringify(name)}) ||
        document.querySelector('[data-testid="project-name-input"]')) return false;
      const prefs = await window.catamorphicDesktop.getPrefs();
      return prefs.lastProjectId === projectId && projectId;
    })()`,
    { timeoutMs: 60_000, label: `${name} workspace selected and saved` },
  );
}

/** Create and explicitly select a fixture project, like the project modal does.
 * Reloading alone preserves the workspace owner that is already active. */
export async function createProjectWorkspace({
  app,
  name,
  rootPath,
  importExisting,
}: {
  app: AppHandle;
  name: string;
  rootPath: string;
  importExisting?: boolean;
}) {
  const project = await app.eval<{ id: string; name: string }>(
    `window.catamorphicDesktop.createProject(${JSON.stringify({ name, rootPath, importExisting })})`,
  );
  await app.eval(
    `window.catamorphicDesktop.workspaceNavigate({projectId:${JSON.stringify(project.id)}})`,
  );
  await app.waitFor(
    `document.querySelector('[data-workspace-visible=true]')?.dataset.projectRuntime === ${JSON.stringify(project.id)} && !!document.querySelector('[data-workspace-visible=true] [data-workspace-ready]')`,
  );
  return project;
}
