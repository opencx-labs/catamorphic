import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSandboxFile, writeSandboxFile } from "../sandbox-files.js";
import type { SandboxProvider } from "../types.js";

/*
 * Files of a sandbox read and written through its commands (ADR 0375),
 * where a provider streams none itself: on a machine, never through the
 * operations queue.
 */

/**
 * A sandbox whose commands run in a real shell that prints a warning as it
 * starts, and whose output carries what they print to their error stream
 * too, as local-process's does. Uploads land as files; `failUpload` makes
 * the upload of that number fail.
 */
function shellSandbox(
  root: string,
  options: {
    failUpload?: number;
    /** Rewrites each command, as a broken stage or a writer would. */
    command?: (command: string, run: number) => string;
    /** What commands print to their error stream is lost, as on containers. */
    separateStderr?: boolean;
  } = {},
): SandboxProvider {
  let runs = 0;
  let uploads = 0;
  const unused = async () => {
    throw new Error("unused");
  };
  return {
    workspaceRoot: root,
    createSandbox: unused,
    startSandbox: unused,
    stopSandbox: unused,
    destroySandbox: unused,
    getSandboxStatus: unused,
    gitClone: unused,
    gitCheckout: unused,
    downloadFile: unused,
    executeCommand: async (_id, command, opts) => {
      const run = spawnSync(
        "sh",
        [
          "-c",
          `echo "profile: a warning as the shell starts" >&2; ${options.command?.(command, runs++) ?? command}`,
        ],
        {
          cwd: opts?.cwd ?? root,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      return {
        exitCode: run.status ?? 1,
        result: options.separateStderr
          ? run.stdout
          : `${run.stderr}${run.stdout}`,
      };
    },
    uploadFiles: async (_id, files, basePath) => {
      uploads += 1;
      if (uploads === options.failUpload)
        throw new Error("The machine went away");
      for (const [name, content] of Object.entries(files))
        fs.writeFileSync(path.join(basePath, name), content);
    },
  };
}

describe("sandbox files through commands (ADR 0375)", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-files-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads a file whole past what a shell prints to its error stream", async () => {
    const bytes = randomBytes(7 * 1024 * 1024);
    fs.writeFileSync(path.join(root, "pack"), bytes);
    const parts: Uint8Array[] = [];
    for await (const part of readSandboxFile(shellSandbox(root), {
      sandboxId: "s",
      cwd: root,
      path: "pack",
    }))
      parts.push(part);
    expect(Buffer.concat(parts).equals(bytes)).toBe(true);
  });

  it("refuses a part a failing stage cut short, rather than take it for the end", async () => {
    fs.writeFileSync(path.join(root, "pack"), randomBytes(4 * 1024 * 1024));
    const read = async () => {
      for await (const _ of readSandboxFile(
        shellSandbox(root, {
          // `base64` is missing: its stage prints nothing.
          command: (command) =>
            command.replace("base64 2>/dev/null", "false 2>/dev/null"),
        }),
        { sandboxId: "s", cwd: root, path: "pack" },
      ));
    };
    await expect(read()).rejects.toThrow("could not be read");
  });

  it("refuses a file that changed while it was read", async () => {
    const file = path.join(root, "log");
    fs.writeFileSync(file, randomBytes(4 * 1024 * 1024));
    const read = async () => {
      for await (const _ of readSandboxFile(
        shellSandbox(root, {
          // The log grows after its first part was read.
          command: (command, run) =>
            run === 2 ? `printf more >> log; ${command}` : command,
        }),
        { sandboxId: "s", cwd: root, path: "log" },
      ));
    };
    await expect(read()).rejects.toThrow("changed while it was read");
  });

  it("reads a log that grows as it was measured, when asked to, and refuses one that shrank", async () => {
    const file = path.join(root, "server.log");
    const start = randomBytes(4 * 1024 * 1024);
    fs.writeFileSync(file, start);
    const read = async (command: (command: string, run: number) => string) => {
      const parts: Uint8Array[] = [];
      for await (const part of readSandboxFile(
        shellSandbox(root, { command }),
        { sandboxId: "s", cwd: root, path: "server.log", growing: true },
      ))
        parts.push(part);
      return Buffer.concat(parts);
    };
    // A server appends while it is read: what was there when it began.
    const grown = await read((command, run) =>
      run === 2 ? `printf 'more lines' >> server.log; ${command}` : command,
    );
    expect(grown.equals(start)).toBe(true);
    // Cut short while it is read: refused, even as a log.
    fs.writeFileSync(file, start);
    await expect(
      read((command, run) =>
        run === 2 ? `: > server.log; ${command}` : command,
      ),
    ).rejects.toThrow();
  });

  it("refuses a file it cannot read, rather than read it as empty", async () => {
    const file = path.join(root, "secret");
    fs.writeFileSync(file, "not for this reader");
    fs.chmodSync(file, 0o000);
    try {
      const read = async () => {
        const parts: Uint8Array[] = [];
        for await (const part of readSandboxFile(
          shellSandbox(root, { separateStderr: true }),
          { sandboxId: "s", cwd: root, path: "secret" },
        ))
          parts.push(part);
        return Buffer.concat(parts);
      };
      await expect(read()).rejects.toThrow("could not be measured");
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });

  it("writes a file whole, and a write that fails leaves no part behind", async () => {
    const source = path.join(root, "source");
    const target = fs.mkdtempSync(path.join(root, "target-"));
    const bytes = randomBytes(7 * 1024 * 1024);
    fs.writeFileSync(source, bytes);
    await writeSandboxFile(shellSandbox(root), {
      sandboxId: "s",
      cwd: target,
      path: "pack",
      source,
    });
    expect(fs.readFileSync(path.join(target, "pack")).equals(bytes)).toBe(true);
    // Its second part's upload fails: the first part goes with it.
    await expect(
      writeSandboxFile(shellSandbox(root, { failUpload: 2 }), {
        sandboxId: "s",
        cwd: target,
        path: "other",
        source,
      }),
    ).rejects.toThrow("The machine went away");
    expect(
      fs.readdirSync(target).filter((name) => name.startsWith(".work-write-")),
    ).toEqual([]);
    expect(fs.existsSync(path.join(target, "other"))).toBe(false);
  });
});
