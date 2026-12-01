import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { assertIsolatedDesktopTestHost } from "../../../scripts/desktop-test-environment.js";

export interface NativeDisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Quartz's actual click surface, rather than a possibly off-screen viewport. */
export async function readNativeMacDisplays(): Promise<NativeDisplayBounds[]> {
  assertIsolatedDesktopTestHost();
  if (process.platform !== "darwin")
    throw new Error("Quartz displays require a dedicated macOS test runner");
  const { stdout } = await promisify(execFile)(
    "python3",
    [path.join(import.meta.dirname, "native-pointer-macos.py"), "--displays"],
    { timeout: 10_000 },
  );
  return z
    .array(
      z.object({
        x: z.number().finite(),
        y: z.number().finite(),
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      }),
    )
    .nonempty()
    .parse(JSON.parse(stdout));
}

/**
 * Move through several points in one gesture, as a hand crossing an edge
 * does: one xdotool or helper run emits the moves back to back, so the app
 * sees the last move inside a window just before the pointer leaves it
 * (separate runs leave process-spawn gaps a loaded host stretches).
 */
export async function moveNativePointerThrough(
  points: readonly { x: number; y: number }[],
) {
  assertIsolatedDesktopTestHost();
  const coordinates = points.flatMap((point) => [
    String(Math.round(point.x)),
    String(Math.round(point.y)),
  ]);
  if (process.platform !== "linux") {
    await promisify(execFile)(
      "python3",
      [
        path.join(import.meta.dirname, "native-pointer-macos.py"),
        ...coordinates,
      ],
      { timeout: 10_000 },
    );
    return;
  }
  const args = points.flatMap((point) => [
    "mousemove",
    String(Math.round(point.x)),
    String(Math.round(point.y)),
  ]);
  await promisify(execFile)("xdotool", args, { timeout: 10_000 });
}

/** CDP moves Chromium's pointer, but native hover reads the OS cursor. */
export async function moveNativePointer(point: { x: number; y: number }) {
  assertIsolatedDesktopTestHost();
  const coordinates = [Math.round(point.x), Math.round(point.y)].map(String);
  if (process.platform === "linux") {
    const { stdout } = await promisify(execFile)(
      "xdotool",
      ["getmouselocation", "--shell"],
      { timeout: 10_000 },
    );
    // --sync waits for an actual move, and hangs when already at the target.
    if (
      /^X=(\d+)$/m.exec(stdout)?.[1] === coordinates[0] &&
      /^Y=(\d+)$/m.exec(stdout)?.[1] === coordinates[1]
    )
      return;
    await promisify(execFile)(
      "xdotool",
      ["mousemove", "--sync", ...coordinates],
      {
        timeout: 10_000,
      },
    );
  } else {
    await promisify(execFile)(
      "python3",
      [
        path.join(import.meta.dirname, "native-pointer-macos.py"),
        ...coordinates,
      ],
      { timeout: 10_000 },
    );
  }
}

/**
 * Where the OS has the pointer and what is on screen there, for a move or
 * a press the app never heard. On macOS: the windows the pointer is over,
 * the topmost first, and the frontmost ordinary window, each by its owner,
 * layer and bounds. Another app's window or a system surface over that
 * point takes the pointer, and so does an app that is not in front.
 */
export async function describeNativePointer(): Promise<string> {
  assertIsolatedDesktopTestHost();
  if (process.platform === "linux") {
    const { stdout } = await promisify(execFile)(
      "xdotool",
      ["getmouselocation", "--shell"],
      { timeout: 10_000 },
    );
    const window = /^WINDOW=(\d+)$/m.exec(stdout)?.[1];
    const name = window
      ? await promisify(execFile)("xdotool", ["getwindowname", window], {
          timeout: 10_000,
        }).then(
          (result) => result.stdout.trim(),
          () => "unnamed",
        )
      : "none";
    return `${stdout.trim().split("\n").join(" ")} NAME=${JSON.stringify(name)}`;
  }
  const { stdout } = await promisify(execFile)(
    "python3",
    [path.join(import.meta.dirname, "native-pointer-macos.py"), "--under"],
    { timeout: 10_000 },
  );
  return stdout.trim();
}

export interface NativeClickOptions {
  /** Run after native setup and movement, immediately before its one press. */
  beforePress?: () => Promise<void>;
}

/** A real click at the current pointer position (the OS decides the window). */
export async function clickNativePointer(
  point: { x: number; y: number },
  options?: NativeClickOptions,
) {
  assertIsolatedDesktopTestHost();
  const coordinates = [Math.round(point.x), Math.round(point.y)].map(String);
  if (process.platform === "linux") {
    // The move handles a pointer that is already there (--sync would hang).
    await moveNativePointer(point);
    await options?.beforePress?.();
    await promisify(execFile)("xdotool", ["click", "1"], { timeout: 10_000 });
  } else if (options?.beforePress) {
    await pressWhenReady({
      command: "python3",
      args: [
        path.join(import.meta.dirname, "native-pointer-macos.py"),
        ...coordinates,
        "click-when-ready",
      ],
      beforePress: options.beforePress,
    });
  } else {
    await promisify(execFile)(
      "python3",
      [
        path.join(import.meta.dirname, "native-pointer-macos.py"),
        ...coordinates,
        "click",
      ],
      { timeout: 10_000 },
    );
  }
}

/**
 * Runs a helper that moves the pointer, prints `ready`, and presses once
 * it reads `click`: between the two the caller waits for what the press
 * needs (`beforePress`).
 *
 * `timeoutMs` is the helper's own time, to get ready and then to press. It
 * never runs during the caller's wait. One limit over the helper's whole
 * life ended the helper in the middle of a wait longer than it, and the
 * failure read "Command failed: python3 ..." where the wait would have said
 * what never came true.
 */
export async function pressWhenReady(input: {
  command: string;
  args: readonly string[];
  beforePress: () => Promise<void>;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = input.timeoutMs ?? 10_000;
  const child = spawn(input.command, [...input.args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});
  let output = "";
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => {
    errors = `${errors}${chunk.toString()}`.slice(-4000);
  });
  const said = () => (errors.trim() ? `: ${errors.trim()}` : "");
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", (error) => {
      errors = `${errors}${error.message}`;
      resolve(null);
    });
    child.once("close", (code) => resolve(code));
  });
  const ready = new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("ready\n")) resolve();
    });
  });
  /** `step` of the helper's own, held to its limit. */
  const within = async <T>(step: Promise<T>, doing: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `The native pointer helper was still ${doing} after ${timeoutMs}ms${said()}`,
            ),
          ),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([step, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  const gone = exited.then((code) => {
    throw new Error(
      `The native pointer helper exited before the press (code ${code})${said()}`,
    );
  });
  // Only the race below may hear of it.
  gone.catch(() => {});
  try {
    await within(Promise.race([ready, gone]), "getting ready");
    await Promise.race([input.beforePress(), gone]);
    child.stdin.end("click\n");
    const code = await within(exited, "pressing");
    if (code !== 0)
      throw new Error(
        `The native pointer helper failed its press (code ${code})${said()}`,
      );
  } finally {
    // EOF cancels an armed helper; never leave it waiting after a failure.
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

/** macOS virtual key codes the native tests press. */
export const MAC_KEY_CODES = {
  grave: 50,
  k: 40,
  l: 37,
  p: 35,
  t: 17,
  v: 9,
  w: 13,
} as const;

/**
 * A real key press on the macOS test desktop, through AppKit and the
 * system's shortcuts (Cmd+` going between windows), not the web page.
 */
export async function pressNativeMacKey(
  key: keyof typeof MAC_KEY_CODES,
  modifiers: readonly ("command" | "shift" | "option" | "control")[] = [],
) {
  assertIsolatedDesktopTestHost();
  if (process.platform !== "darwin")
    throw new Error("Native key presses run on the macOS test desktop only");
  await promisify(execFile)(
    "python3",
    [
      path.join(import.meta.dirname, "native-keys-macos.py"),
      String(MAC_KEY_CODES[key]),
      ...modifiers,
    ],
    { timeout: 10_000 },
  );
}

/** A primary shortcut delivered to whichever native surface holds focus. */
export async function pressNativePrimaryKey(
  key: Exclude<keyof typeof MAC_KEY_CODES, "grave">,
) {
  assertIsolatedDesktopTestHost();
  if (process.platform === "darwin") await pressNativeMacKey(key, ["command"]);
  else
    await promisify(execFile)(
      "xdotool",
      ["key", "--clearmodifiers", `ctrl+${key}`],
      { timeout: 10_000 },
    );
}
