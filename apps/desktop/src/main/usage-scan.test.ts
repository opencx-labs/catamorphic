import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUsageScanner } from "./usage-scan.js";

const roots: string[] = [];
const temp = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "usage-scan-"));
  roots.push(root);
  return root;
};
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const assistantLine = (id: string, outputTokens: number, at: Date) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at.toISOString(),
    sessionId: "session-1",
    requestId: `req_${id}`,
    message: {
      id: `msg_${id}`,
      role: "assistant",
      model: "claude-fable-5",
      content: [{ type: "text" }],
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  });

describe("usage scanner", () => {
  it("counts the usage lines that follow a line without usage", async () => {
    const home = await temp();
    const cacheDir = path.join(home, "cache");
    const project = path.join(home, ".claude", "projects", "project-1");
    await mkdir(project, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    // A fresh rate table, so the scan never fetches one.
    await writeFile(
      path.join(cacheDir, "usage-model-rates.json"),
      JSON.stringify({
        fetchedAtMs: Date.now(),
        document: {
          "claude-fable-5": {
            input_cost_per_token: 0.000003,
            output_cost_per_token: 0.000015,
          },
        },
      }),
    );
    const at = new Date(Date.now() - 30 * 60 * 1000);
    // A user turn is longer than the assistant lines after it, as a pasted
    // file or tool result usually is; the prefilter skips it.
    const userLine = JSON.stringify({
      type: "user",
      timestamp: at.toISOString(),
      sessionId: "session-1",
      message: { role: "user", content: "x".repeat(4000) },
    });
    await writeFile(
      path.join(project, "session-1.jsonl"),
      `${[userLine, assistantLine("1", 100, at), assistantLine("2", 200, at)].join("\n")}\n`,
    );

    const summary = await createUsageScanner({
      homeDir: home,
      agentHomesDir: path.join(home, "agent-homes"),
      cacheDir,
    }).summary(1);

    const records = summary.buckets.reduce((sum, b) => sum + b.records, 0);
    const output = summary.buckets.reduce(
      (sum, b) => sum + b.tokens.outputTokens,
      0,
    );
    expect(records).toBe(2);
    expect(output).toBe(300);
  });
});
