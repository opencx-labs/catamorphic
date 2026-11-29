import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { followProcess } from "@catamorphic/sandbox";
import { TestSandboxes } from "@catamorphic/sandbox/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalProcessSandboxProvider } from "../sandbox-provider.js";

const ownedSandboxes = new TestSandboxes();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("LocalProcessSandboxProvider background processes (ADR 0174)", () => {
  let root: string;
  let provider: LocalProcessSandboxProvider;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "catamorphic-lp-procs-"));
    provider = ownedSandboxes.track(new LocalProcessSandboxProvider({ root }));
  });

  afterAll(async () => {
    await ownedSandboxes.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("starts in the workspace, reads by cursor, and reports the exit code", async () => {
    const sandbox = await provider.createSandbox({
      envVars: { SANDBOX_VALUE: "from-sandbox" },
    });
    const started = await provider.processes.startProcess({
      sandboxId: sandbox.id,
      command:
        'echo "$SANDBOX_VALUE $CALL_VALUE $(pwd)"; sleep 0.3; echo done; exit 7',
      cwd: "/workspace/app",
      env: { CALL_VALUE: "from-call" },
      name: "Build",
    });
    expect(started).toMatchObject({
      status: "running",
      cwd: "/workspace/app",
      name: "Build",
    });
    const first = await provider.processes.readProcessOutput({
      sandboxId: sandbox.id,
      processId: started.processId,
      waitMs: 5_000,
    });
    expect(first.chunk).toBe(
      `from-sandbox from-call ${fs.realpathSync(path.join(root, sandbox.id, "workspace", "app"))}\n`,
    );
    const rest = await followProcess({
      processes: provider.processes,
      sandboxId: sandbox.id,
      processId: started.processId,
      cursor: first.nextCursor,
      timeoutMs: 10_000,
    });
    expect(rest).toMatchObject({
      output: "done\n",
      status: "exited",
      exitCode: 7,
    });
    // Rereading from the start returns everything; past the end, nothing.
    const again = await provider.processes.readProcessOutput({
      sandboxId: sandbox.id,
      processId: started.processId,
    });
    expect(again.chunk.endsWith("done\n")).toBe(true);
    const beyond = await provider.processes.readProcessOutput({
      sandboxId: sandbox.id,
      processId: started.processId,
      cursor: 1_000_000,
    });
    expect(beyond).toMatchObject({ chunk: "", nextCursor: again.nextCursor });
    const [listed] = await provider.processes.listProcesses({
      sandboxId: sandbox.id,
    });
    expect(listed).toMatchObject({
      processId: started.processId,
      status: "exited",
      exitCode: 7,
      outputBytes: again.nextCursor,
    });
    await provider.destroySandbox(sandbox.id);
  }, 20_000);

  it("leaves nothing running in a process's group once it ended", async () => {
    const sandbox = await provider.createSandbox({});
    const started = await provider.processes.startProcess({
      sandboxId: sandbox.id,
      // It starts a child, does not wait for it, and ends.
      command: 'sleep 300 >/dev/null 2>&1 & echo "child $!"',
    });
    const ended = await followProcess({
      processes: provider.processes,
      sandboxId: sandbox.id,
      processId: started.processId,
      cursor: 0,
      timeoutMs: 10_000,
    });
    expect(ended).toMatchObject({ status: "exited", exitCode: 0 });
    const child = Number(ended.output.match(/child (\d+)/)?.[1]);
    expect(child).toBeGreaterThan(0);
    await vi.waitFor(() => expect(alive(child)).toBe(false), {
      timeout: 5_000,
    });
    await provider.destroySandbox(sandbox.id);
  }, 20_000);

  it("waits for a line, signals the process group, and keeps sandboxes apart", async () => {
    const sandbox = await provider.createSandbox({});
    const other = await provider.createSandbox({});
    const started = await provider.processes.startProcess({
      sandboxId: sandbox.id,
      command:
        'sleep 300 & echo "child $!"; sleep 0.2; echo "listening on 3000"; wait',
    });
    const ready = await followProcess({
      processes: provider.processes,
      sandboxId: sandbox.id,
      processId: started.processId,
      cursor: 0,
      until: /listening on/,
      timeoutMs: 10_000,
    });
    expect(ready).toMatchObject({
      matched: "listening on 3000",
      status: "running",
    });
    const grandchild = Number(ready.output.match(/child (\d+)/)?.[1]);
    expect(alive(grandchild)).toBe(true);
    await expect(
      provider.processes.readProcessOutput({
        sandboxId: other.id,
        processId: started.processId,
      }),
    ).rejects.toThrow("Unknown process");
    const signalled = await provider.processes.signalProcess({
      sandboxId: sandbox.id,
      processId: started.processId,
      signal: "SIGINT",
    });
    expect(signalled.signal).toBe("SIGINT");
    const ended = await followProcess({
      processes: provider.processes,
      sandboxId: sandbox.id,
      processId: started.processId,
      cursor: ready.cursor,
      timeoutMs: 10_000,
    });
    expect(ended).toMatchObject({ status: "exited", signal: "SIGINT" });
    await expect.poll(() => alive(grandchild)).toBe(false);
    await provider.destroySandbox(sandbox.id);
    await provider.destroySandbox(other.id);
  }, 20_000);

  it("feeds standard input to a process that asked for it (ADR 0180)", async () => {
    const handle = await provider.createSandbox({});
    const processes = provider.processes;
    const started = await processes.startProcess({
      sandboxId: handle.providerId,
      command: "cat",
      stdin: true,
    });
    await processes.writeProcessInput({
      sandboxId: handle.providerId,
      processId: started.processId,
      data: "through stdin\n",
      end: true,
    });
    const done = await followProcess({
      processes,
      sandboxId: handle.providerId,
      processId: started.processId,
      cursor: 0,
      timeoutMs: 10_000,
    });
    expect(done).toMatchObject({ status: "exited", exitCode: 0 });
    expect(done.output).toBe("through stdin\n");
    const closed = await processes.startProcess({
      sandboxId: handle.providerId,
      command: "cat",
    });
    await expect(
      processes.writeProcessInput({
        sandboxId: handle.providerId,
        processId: closed.processId,
        data: "x",
      }),
    ).rejects.toThrow("without input");
    await provider.destroySandbox(handle.providerId);
  });

  it("leaves no listener behind per input write", async () => {
    const handle = await provider.createSandbox({});
    const started = await provider.processes.startProcess({
      sandboxId: handle.providerId,
      command: "cat",
      stdin: true,
    });
    const warnings: string[] = [];
    const warned = (warning: Error) => warnings.push(warning.name);
    process.on("warning", warned);
    try {
      for (let index = 0; index < 40; index++)
        await provider.processes.writeProcessInput({
          sandboxId: handle.providerId,
          processId: started.processId,
          data: `${index}\n`,
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("warning", warned);
    }
    expect(warnings).not.toContain("MaxListenersExceededWarning");
    await provider.destroySandbox(handle.providerId);
  });

  it("starts a read inside a character at the next one, and reads at least one character", async () => {
    const handle = await provider.createSandbox({});
    const started = await provider.processes.startProcess({
      sandboxId: handle.providerId,
      command: "printf '😀😀'",
    });
    await followProcess({
      processes: provider.processes,
      sandboxId: handle.providerId,
      processId: started.processId,
      cursor: 0,
      timeoutMs: 10_000,
    });
    const inside = await provider.processes.readProcessOutput({
      sandboxId: handle.providerId,
      processId: started.processId,
      cursor: 1,
    });
    expect(inside).toMatchObject({ chunk: "😀", cursor: 4, nextCursor: 8 });
    const narrow = await provider.processes.readProcessOutput({
      sandboxId: handle.providerId,
      processId: started.processId,
      maxBytes: 1,
    });
    expect(narrow).toMatchObject({ chunk: "😀", nextCursor: 4, more: true });
    await provider.destroySandbox(handle.providerId);
  });

  it("dies with its sandbox", async () => {
    const sandbox = await provider.createSandbox({});
    const started = await provider.processes.startProcess({
      sandboxId: sandbox.id,
      command: 'sleep 300 & echo "child $!"; exec sleep 300',
    });
    const first = await followProcess({
      processes: provider.processes,
      sandboxId: sandbox.id,
      processId: started.processId,
      cursor: 0,
      until: /child \d+/,
      timeoutMs: 10_000,
    });
    const grandchild = Number(first.output.match(/child (\d+)/)?.[1]);
    expect(alive(grandchild)).toBe(true);
    await provider.destroySandbox(sandbox.id);
    await expect.poll(() => alive(grandchild)).toBe(false);
    expect(fs.existsSync(path.join(root, sandbox.id))).toBe(false);
    await expect(
      provider.processes.listProcesses({ sandboxId: sandbox.id }),
    ).resolves.toEqual([]);
    await expect(
      provider.processes.startProcess({
        sandboxId: sandbox.id,
        command: "true",
      }),
    ).rejects.toThrow("not found");
  }, 20_000);

  it("a timed-out follow leaves the process running", async () => {
    const sandbox = await provider.createSandbox({});
    const started = await provider.processes.startProcess({
      sandboxId: sandbox.id,
      command: "sleep 30",
    });
    const followed = await followProcess({
      processes: provider.processes,
      sandboxId: sandbox.id,
      processId: started.processId,
      cursor: 0,
      timeoutMs: 200,
    });
    expect(followed).toMatchObject({ timedOut: true, status: "running" });
    await provider.stopSandbox(sandbox.id);
    const [stopped] = await provider.processes.listProcesses({
      sandboxId: sandbox.id,
    });
    expect(stopped).toMatchObject({ status: "exited", signal: "SIGKILL" });
    await provider.destroySandbox(sandbox.id);
  }, 20_000);
});
