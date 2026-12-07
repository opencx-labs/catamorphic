import type { Tool } from "ai";
import { describe, expect, it } from "vitest";
import { type AiSdkSandboxProvider, workspaceTools } from "../tools.js";

/*
 * The file tools ask their sandbox for no more of a file than they keep
 * (ADR 0375): on a remote machine a file comes back on a transfer, and a
 * control plane holds what it asks for. A 400 MB log is read as its start,
 * and a file too large to edit whole is refused before anything is
 * written back.
 */

const MB = 1024 * 1024;

/** A sandbox holding one file of `size` bytes, answering as a remote one does. */
function sandbox(size: number) {
  const asked: Array<number | undefined> = [];
  const growing: Array<boolean | undefined> = [];
  const uploads: Array<Record<string, string>> = [];
  const provider: AiSdkSandboxProvider = {
    executeCommand: async () => ({ exitCode: 0, result: "" }),
    uploadFiles: async (_id, files) => {
      uploads.push(files);
    },
    downloadFile: async (_id, _path, opts) => {
      asked.push(opts?.maxBytes);
      growing.push(opts?.growing);
      // A remote machine sends no more than asked; never all of it.
      return "x".repeat(Math.min(size, opts?.maxBytes ?? size));
    },
  };
  const tools = workspaceTools({
    provider,
    sandboxId: "sandbox-1",
    workingDirectory: "/workspace/project",
    readableRoots: [],
    shell: {},
    stopWaiting: () => new AbortController().signal,
  }).tools;
  return { tools, asked, growing, uploads };
}

async function call(tool: Tool | undefined, input: unknown): Promise<unknown> {
  if (!tool?.execute) throw new Error("No such tool");
  return tool.execute(input, {
    toolCallId: "call-1",
    messages: [],
    context: {},
  });
}

describe("file tools read no more than they keep (ADR 0375)", () => {
  it("reads the start of a 400 MB log, not the log", async () => {
    const { tools, asked, growing } = sandbox(400 * MB);
    const output = await call(tools.read, { path: "server.log" });
    expect(asked).toHaveLength(1);
    // A log a server is writing is read as it was, not refused.
    expect(growing).toEqual([true]);
    expect(asked[0]).toBeLessThanOrEqual(MB);
    expect(String(output)).toContain("[output truncated]");
  });

  it("refuses to edit a file larger than it changes whole, and writes nothing", async () => {
    const { tools, asked, uploads } = sandbox(400 * MB);
    await expect(
      call(tools.edit, { path: "big.txt", oldText: "x", newText: "y" }),
    ).rejects.toThrow(/change it with a command/);
    expect(asked[0]).toBeLessThanOrEqual(16 * MB);
    expect(uploads).toEqual([]);
  });

  it("edits a file it reads whole", async () => {
    const { tools, uploads, growing } = sandbox(1);
    await call(tools.edit, { path: "one.txt", oldText: "x", newText: "y" });
    // An edit writes the file back whole: it must be one file throughout.
    expect(growing).toEqual([undefined]);
    expect(uploads).toEqual([{ "one.txt": "y" }]);
  });
});
