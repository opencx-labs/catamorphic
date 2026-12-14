import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { SandboxProvider } from "@catamorphic/sandbox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedSandboxBase } from "../services/sandbox-git.js";

const execFileAsync = promisify(execFile);

/** The raw bytes one upload carries where a provider streams no files. */
const SEED_PART_BYTES = 3 * 1024 * 1024;

/*
 * The upload that remains where a sandbox cannot fetch its base (ADRs
 * 0353, 0366, 0375): the pack is on disk and is written into the sandbox
 * as one file. A provider that streams files is handed the file; one that
 * does not (an in-process provider) is sent one part at a time, read and
 * encoded only when it is sent, so nothing sized by the repository is held
 * in this process.
 */
describe("a base written into its sandbox (ADRs 0366, 0375)", () => {
  let dir: string;
  let repo: string;
  let base: string;
  let temporary: string | undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "seed-upload-"));
    repo = path.join(dir, "repository");
    await fs.mkdir(repo);
    const git = (...args: string[]) =>
      execFileAsync("git", ["-C", repo, ...args]);
    await git("init", "-q", "-b", "main");
    // Random bytes do not compress: the pack is a little over two parts.
    await fs.writeFile(
      path.join(repo, "large.bin"),
      randomBytes(2 * SEED_PART_BYTES + 64 * 1024),
    );
    await git("add", "-A");
    await git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-q",
      "-m",
      "Base",
    );
    base = (await git("rev-parse", "HEAD")).stdout.trim();
    // Every temporary file this process makes is under one folder of the
    // test's own, so the pack being uploaded can be found there.
    temporary = process.env.TMPDIR;
    process.env.TMPDIR = path.join(dir, "tmp");
    await fs.mkdir(process.env.TMPDIR);
  });

  afterEach(async () => {
    if (temporary === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporary;
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** The one seed pack on disk now. */
  const packOnDisk = async () => {
    const root = process.env.TMPDIR ?? "";
    const folders = (await fs.readdir(root)).filter((name) =>
      name.startsWith("work-seed-"),
    );
    expect(folders).toHaveLength(1);
    return path.join(root, folders[0] ?? "", "pack");
  };

  it("sends the parts in order, reading each from the pack only after the one before it was sent", async () => {
    const uploads: Array<{ names: string[]; content: string }> = [];
    let holdFirst = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      holdFirst = resolve;
    });
    let letGo = () => {};
    const gate = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const commands: string[] = [];
    const provider: SandboxProvider = {
      workspaceRoot: "/workspace",
      createSandbox: async () => {
        throw new Error("not used");
      },
      startSandbox: async () => {},
      stopSandbox: async () => {},
      destroySandbox: async () => {},
      getSandboxStatus: async () => "started",
      executeCommand: async (_sandboxId, command) => {
        commands.push(command);
        return { exitCode: 0, result: "" };
      },
      uploadFiles: async (_sandboxId, files) => {
        const names = Object.keys(files);
        uploads.push({ names, content: Object.values(files)[0] ?? "" });
        if (uploads.length === 1) {
          holdFirst();
          await gate;
        }
      },
      downloadFile: async () => "",
      gitClone: async () => {},
      gitCheckout: async () => {},
    };

    const seeding = seedSandboxBase({
      provider,
      sandboxId: "sandbox-1",
      projectDir: "/workspace/project",
      repoPath: repo,
      base,
    });
    // The first part's upload is held. The pack is on disk, whole; what
    // the second part will hold is replaced there now.
    await firstHeld;
    const pack = await packOnDisk();
    const size = (await fs.stat(pack)).size;
    expect(size).toBeGreaterThan(2 * SEED_PART_BYTES);
    expect(uploads).toHaveLength(1);
    const marked = Buffer.alloc(SEED_PART_BYTES, "b");
    const handle = await fs.open(pack, "r+");
    await handle.write(marked, 0, SEED_PART_BYTES, SEED_PART_BYTES);
    await handle.close();
    letGo();
    await seeding;

    // One part an upload, in order, none larger than a part.
    expect(uploads.map((upload) => upload.names)).toEqual(
      [0, 1, 2].map((index) => [
        expect.stringMatching(new RegExp(`^\\.work-write-.*\\.00000${index}$`)),
      ]),
    );
    for (const upload of uploads)
      expect(upload.content.length).toBeLessThanOrEqual(
        (SEED_PART_BYTES / 3) * 4,
      );
    // The second part is what the file held once the first was let go: it
    // had not been read, let alone encoded, while the first was sent.
    expect(Buffer.from(uploads[1]?.content ?? "", "base64")).toEqual(marked);
    expect(Buffer.from(uploads[2]?.content ?? "", "base64").byteLength).toBe(
      size - 2 * SEED_PART_BYTES,
    );
    // Joined into one file, installed from it, and gone from this machine.
    expect(commands.at(-2)).toMatch(/base64 -d > 'seed-.*\.pack'\.work-tmp/);
    expect(commands.at(-1)).toContain("git index-pack --stdin");
    expect(
      (await fs.readdir(process.env.TMPDIR ?? "")).filter((name) =>
        name.startsWith("work-seed-"),
      ),
    ).toEqual([]);
  });

  it("hands a provider that streams files the pack's file, whole", async () => {
    const written: Array<{ cwd: string; path: string; bytes: number }> = [];
    const commands: string[] = [];
    let uploads = 0;
    const provider: SandboxProvider = {
      workspaceRoot: "/workspace",
      createSandbox: async () => {
        throw new Error("not used");
      },
      startSandbox: async () => {},
      stopSandbox: async () => {},
      destroySandbox: async () => {},
      getSandboxStatus: async () => "started",
      executeCommand: async (_sandboxId, command) => {
        commands.push(command);
        return { exitCode: 0, result: "" };
      },
      uploadFiles: async () => {
        uploads += 1;
      },
      writeFile: async (at) => {
        written.push({
          cwd: at.cwd,
          path: at.path,
          bytes: (await fs.stat(at.source)).size,
        });
      },
      downloadFile: async () => "",
      gitClone: async () => {},
      gitCheckout: async () => {},
    };
    await seedSandboxBase({
      provider,
      sandboxId: "sandbox-1",
      projectDir: "/workspace/project",
      repoPath: repo,
      base,
    });
    expect(uploads).toBe(0);
    expect(written).toEqual([
      {
        cwd: "/workspace/.work-session",
        path: expect.stringMatching(/^seed-.*\.pack$/),
        bytes: expect.any(Number),
      },
    ]);
    expect(written[0]?.bytes).toBeGreaterThan(2 * SEED_PART_BYTES);
    expect(commands.at(-1)).toContain(
      `git index-pack --stdin --fix-thin < '../.work-session/${written[0]?.path}'`,
    );
  });

  it("removes the pack when an upload fails part way", async () => {
    let sent = 0;
    const provider: SandboxProvider = {
      workspaceRoot: "/workspace",
      createSandbox: async () => {
        throw new Error("not used");
      },
      startSandbox: async () => {},
      stopSandbox: async () => {},
      destroySandbox: async () => {},
      getSandboxStatus: async () => "started",
      executeCommand: async () => ({ exitCode: 0, result: "" }),
      uploadFiles: async () => {
        sent += 1;
        if (sent === 2) throw new Error("The machine went away");
      },
      downloadFile: async () => "",
      gitClone: async () => {},
      gitCheckout: async () => {},
    };
    await expect(
      seedSandboxBase({
        provider,
        sandboxId: "sandbox-1",
        projectDir: "/workspace/project",
        repoPath: repo,
        base,
      }),
    ).rejects.toThrow("The machine went away");
    // The third part was never read or sent.
    expect(sent).toBe(2);
    expect(
      (await fs.readdir(process.env.TMPDIR ?? "")).filter((name) =>
        name.startsWith("work-seed-"),
      ),
    ).toEqual([]);
  });
});
