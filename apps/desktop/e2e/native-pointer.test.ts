import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pressWhenReady } from "./native-pointer.js";

/**
 * A stand-in for the pointer helper: it says `ready` (unless told to stay
 * silent or to fail first), then presses when it reads `click`, which here
 * writes a file. End of input without `click` cancels it, as in the real one.
 */
const HELPER = `
  const fs = require("node:fs");
  const [mode, pressed] = process.argv.slice(1);
  if (mode === "fails") { console.error("The native pointer stopped at 10,10 short of 364,222"); process.exit(1); }
  if (mode !== "silent") process.stdout.write("ready\\n");
  let input = "";
  process.stdin.on("data", (chunk) => {
    input += chunk;
    if (input !== "click\\n") return;
    if (mode === "stuck") return;
    fs.writeFileSync(pressed, "pressed");
    process.exit(0);
  });
  process.stdin.on("end", () => { if (mode !== "stuck") process.exit(0); });
  setInterval(() => {}, 1000);
`;

let directory: string;
let pressed: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "catamorphic-pointer-"));
  pressed = path.join(directory, "pressed");
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

const helper = (mode: string) => ({
  command: process.execPath,
  args: ["-e", HELPER, mode, pressed],
});
const after = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("pressWhenReady", () => {
  it("presses after a wait longer than the helper's own limit", async () => {
    await pressWhenReady({
      ...helper("presses"),
      timeoutMs: 1000,
      beforePress: () => after(1500),
    });
    expect(fs.readFileSync(pressed, "utf8")).toBe("pressed");
  });

  it("fails with the wait's own error, and never presses", async () => {
    // The helper's limit used to run through the wait: it ended the helper
    // first, and the failure named the command, not what was waited for.
    await expect(
      pressWhenReady({
        ...helper("presses"),
        timeoutMs: 1000,
        beforePress: async () => {
          await after(1500);
          throw new Error("Timed out waiting for the app sees the pointer");
        },
      }),
    ).rejects.toThrow("Timed out waiting for the app sees the pointer");
    expect(fs.existsSync(pressed)).toBe(false);
  });

  it("says what a helper that failed before the press printed", async () => {
    await expect(
      pressWhenReady({ ...helper("fails"), beforePress: async () => {} }),
    ).rejects.toThrow(
      "exited before the press (code 1): The native pointer stopped at 10,10 short of 364,222",
    );
  });

  it("ends a helper that never gets ready, and says so", async () => {
    await expect(
      pressWhenReady({
        ...helper("silent"),
        timeoutMs: 300,
        beforePress: async () => {},
      }),
    ).rejects.toThrow("still getting ready after 300ms");
  });

  it("ends a helper that never finishes its press, and says so", async () => {
    await expect(
      pressWhenReady({
        ...helper("stuck"),
        timeoutMs: 300,
        beforePress: async () => {},
      }),
    ).rejects.toThrow("still pressing after 300ms");
  });
});
