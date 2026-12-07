import {
  isCommandResult,
  OPERATION_NOT_OPENED_ERROR,
  REMOTE_OPERATION_MAX_BYTES,
  type RemoteOperation,
  RemoteOperationResultSchema,
  RemoteOperationSchema,
  RemoteOperationTooLargeError,
  sealRemoteOperation,
} from "@catamorphic/core";
import {
  generateExecutorKeyPair,
  SandboxLabelLedger,
  type SandboxProvider,
} from "@catamorphic/sandbox";
import { describe, expect, it } from "vitest";
import {
  type ClientRunnerKeys,
  type ClientRunnerTransport,
  ReceiptRefusedError,
  ResultRejectedError,
  RunnerSessionEndedError,
  startClientRunner,
} from "./client-runner.js";

type Job = { id: string; operation: unknown };
type Receipt = { jobId: string; response?: unknown; error?: string };

/**
 * A sandbox provider that records every command it runs. `sleep` commands
 * run until their sandbox stops.
 */
function recordingProvider() {
  const commands: string[] = [];
  const stopped: string[] = [];
  const sleeping = new Set<() => void>();
  const unsupported = async (): Promise<never> => {
    throw new Error("Not used by these tests");
  };
  const provider: SandboxProvider = {
    workspaceRoot: "/workspace",
    executeCommand: async (_sandboxId, command) => {
      commands.push(command);
      if (command.startsWith("sleep"))
        await new Promise<void>((resolve) => sleeping.add(resolve));
      return { exitCode: 0, result: command };
    },
    stopSandbox: async (sandboxId) => {
      stopped.push(sandboxId);
      for (const wake of sleeping) wake();
      sleeping.clear();
    },
    createSandbox: unsupported,
    startSandbox: unsupported,
    destroySandbox: unsupported,
    getSandboxStatus: unsupported,
    uploadFiles: unsupported,
    downloadFile: unsupported,
    gitClone: unsupported,
    gitCheckout: unsupported,
  };
  return { provider, commands, stopped };
}

/**
 * A control plane in memory: it hands out queued jobs by poll id, as the
 * real queue does, and lets each test fail calls on the way.
 */
function controlPlane(jobs: Job[]) {
  const taken = new Map<string, Job[]>();
  const pollIds: string[] = [];
  const maxes: number[] = [];
  const receipts: Receipt[] = [];
  let waiting: (() => void) | undefined;
  const plane = {
    pollIds,
    maxes,
    receipts,
    faults: {
      poll: [] as Array<"transient" | "lost" | "ended">,
      complete: [] as Array<"transient" | "refused" | "rejected">,
    },
    transport: {
      renew: async () => {},
      poll: async ({ pollId, max, signal }) => {
        pollIds.push(pollId);
        maxes.push(max);
        const fault = plane.faults.poll.shift();
        if (fault === "transient") throw new Error("502 Bad Gateway");
        if (fault === "ended")
          throw new RunnerSessionEndedError("The lease moved on");
        const took = taken.get(pollId) ?? jobs.splice(0, max);
        if (took.length === 0) {
          // Long-poll until stopped.
          await new Promise<void>((resolve) => {
            waiting = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          if (signal.aborted) throw new Error("aborted");
          return [];
        }
        taken.set(pollId, took);
        // Taken on the server, but the response never arrives.
        if (fault === "lost") throw new Error("socket hang up");
        return took;
      },
      complete: async (receipt) => {
        const fault = plane.faults.complete.shift();
        if (fault === "transient") throw new Error("503 Service Unavailable");
        if (fault === "refused")
          throw new ReceiptRefusedError("No longer accepted");
        if (fault === "rejected") throw new ResultRejectedError("Too large");
        receipts.push(receipt);
      },
      disconnect: async () => {},
    } satisfies ClientRunnerTransport,
    wake: () => waiting?.(),
  };
  return plane;
}

const EXECUTOR = "client:laptop";
const KEYS = generateExecutorKeyPair();
const RUNNER_KEYS: ClientRunnerKeys = {
  executor: EXECUTOR,
  privateKeys: () => [KEYS.privateKey],
};

/** A pooled machine's reset (ADR 0205), sealed like every operation. */
function sealedReset(id: string): Job {
  return {
    id,
    operation: sealRemoteOperation({
      operationId: id,
      executor: EXECUTOR,
      operation: { kind: "machine.reset" },
      publicKey: KEYS.publicKey,
    }),
  };
}

/** A queued command, sealed to `publicKey` as the control plane does. */
function execute(id: string, command: string, publicKey = KEYS.publicKey): Job {
  return {
    id,
    operation: sealRemoteOperation({
      operationId: id,
      executor: EXECUTOR,
      operation: { kind: "execute", sandboxId: "sandbox-1", command },
      publicKey,
    }),
  };
}

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("client runner transport (ADR 0187)", () => {
  it("rides out transient failures and runs each operation once", async () => {
    const { provider, commands } = recordingProvider();
    const plane = controlPlane([execute("job-1", "echo one")]);
    plane.faults.poll.push("transient", "transient", "lost");
    plane.faults.complete.push("transient", "transient");
    const retries: unknown[] = [];
    const errors: unknown[] = [];
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
      onRetry: (error) => retries.push(error),
      onError: (error) => errors.push(error),
    });
    await until(() => plane.receipts.length === 1, "the receipt");
    await runner.stop();
    expect(commands).toEqual(["echo one"]);
    expect(plane.receipts).toEqual([
      { jobId: "job-1", response: { exitCode: 0, result: "echo one" } },
    ]);
    // Every retry of that poll carried the same id, so the job it took on
    // the lost response came back.
    const [first, ...retried] = plane.pollIds.slice(0, 4);
    expect(retried).toEqual([first, first, first]);
    expect(retries).toHaveLength(5);
    expect(errors).toEqual([]);
  });

  it("drops a refused receipt and keeps serving", async () => {
    const { provider, commands } = recordingProvider();
    const plane = controlPlane([
      execute("job-1", "echo abandoned"),
      execute("job-2", "echo next"),
    ]);
    plane.faults.complete.push("refused");
    const errors: unknown[] = [];
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
      concurrency: 1,
      onError: (error) => errors.push(error),
    });
    await until(() => plane.receipts.length === 1, "the next receipt");
    await runner.stop();
    expect(commands).toEqual(["echo abandoned", "echo next"]);
    expect(plane.receipts.map((receipt) => receipt.jobId)).toEqual(["job-2"]);
    expect(errors).toEqual([]);
  });

  it("reports a result the control plane rejects as a failed operation", async () => {
    const { provider } = recordingProvider();
    const plane = controlPlane([execute("job-1", "cat huge")]);
    plane.faults.complete.push("rejected");
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
    });
    await until(() => plane.receipts.length === 1, "the failure receipt");
    await runner.stop();
    expect(plane.receipts).toEqual([
      {
        jobId: "job-1",
        error: "The result could not be delivered: Too large",
      },
    ]);
  });

  it("trims a command's output to what a receipt holds, keeping its end: a command that ran never fails for its size (ADR 0366)", async () => {
    const { provider } = recordingProvider();
    // Colour codes: 5 characters each, 10 bytes as JSON. Under 16 MiB as
    // the sandbox counted it, far over the cap as it travels.
    const coloured = "\u001b[31m".repeat(3 * 1024 * 1024);
    const printed = `${coloured}\nlast line: exit status 3`;
    expect(printed.length).toBeLessThan(16 * 1024 * 1024);
    expect(Buffer.byteLength(JSON.stringify(printed))).toBeGreaterThan(
      REMOTE_OPERATION_MAX_BYTES,
    );
    provider.executeCommand = async () => ({ exitCode: 3, result: printed });
    const plane = controlPlane([execute("job-1", "make test")]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
    });
    await until(() => plane.receipts.length === 1, "the receipt");
    await runner.stop();
    const [receipt] = plane.receipts;
    // The command's own status and the end of what it printed, in a
    // receipt the queue carries; no failure, so nothing runs it again.
    expect(receipt?.error).toBeUndefined();
    const response = RemoteOperationResultSchema.parse(receipt?.response);
    if (!isCommandResult(response)) throw new Error("not a command's result");
    expect(response.exitCode).toBe(3);
    expect(response.result.endsWith("\nlast line: exit status 3")).toBe(true);
    expect(response.result).toMatch(
      /^\[Work left out the first \d+ characters of this output: one result carries at most \d+ bytes\]\n/,
    );
    const carried = Buffer.byteLength(JSON.stringify(response));
    expect(carried).toBeLessThanOrEqual(REMOTE_OPERATION_MAX_BYTES);
    // Nearly all a receipt holds was kept.
    expect(carried).toBeGreaterThan(REMOTE_OPERATION_MAX_BYTES * 0.9);
  });

  it("never sends any other result larger than the queue carries: the operation fails, naming its kind and size (ADR 0366)", async () => {
    const { provider } = recordingProvider();
    // A read asking for more than a remote controller ever does: files
    // never answer in a receipt (ADR 0375), but a process's output could.
    const whole = "A".repeat(REMOTE_OPERATION_MAX_BYTES);
    const reading = {
      startProcess: async () => {
        throw new Error("not used");
      },
      signalProcess: async () => {
        throw new Error("not used");
      },
      listProcesses: async () => [],
      writeProcessInput: async () => {},
      readProcessOutput: async () => ({
        processId: "proc-1234567890abcdef",
        chunk: whole,
        cursor: 0,
        nextCursor: whole.length,
        more: false,
        outputBytes: whole.length,
        status: "running" as const,
        exitCode: null,
        signal: null,
      }),
    };
    const id = "job-1";
    const plane = controlPlane([
      {
        id,
        operation: sealRemoteOperation({
          operationId: id,
          executor: EXECUTOR,
          operation: {
            kind: "process.read",
            sandboxId: "sandbox-1",
            processId: "proc-1234567890abcdef",
            maxBytes: REMOTE_OPERATION_MAX_BYTES,
          },
          publicKey: KEYS.publicKey,
        }),
      },
    ]);
    const runner = startClientRunner({
      provider: { ...provider, processes: reading },
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
    });
    await until(() => plane.receipts.length === 1, "the failure receipt");
    await runner.stop();
    const [receipt] = plane.receipts;
    expect(receipt?.response).toBeUndefined();
    const named = RemoteOperationTooLargeError.from(receipt?.error ?? "");
    expect(named).toMatchObject({ kind: "process.read", what: "receipt" });
    expect(named?.bytes).toBeGreaterThan(REMOTE_OPERATION_MAX_BYTES);
  });

  it("ends the session only on the control plane's definite answer", async () => {
    const { provider } = recordingProvider();
    const plane = controlPlane([]);
    plane.faults.poll.push("transient", "ended");
    const errors: unknown[] = [];
    const ended = new Promise<void>((resolve) => {
      startClientRunner({
        provider,
        transport: plane.transport,
        keys: RUNNER_KEYS,
        onError: (error) => {
          errors.push(error);
          resolve();
        },
      });
    });
    await ended;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(RunnerSessionEndedError);
  });

  it("stops without waiting for a long poll to return", async () => {
    const { provider } = recordingProvider();
    const plane = controlPlane([]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
    });
    await until(() => plane.pollIds.length === 1, "the first poll");
    const started = Date.now();
    await runner.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("takes as many operations at once as it has free slots", async () => {
    const { provider, commands } = recordingProvider();
    const plane = controlPlane([
      execute("job-1", "sleep a"),
      execute("job-2", "sleep b"),
      execute("job-3", "echo c"),
    ]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
      concurrency: 3,
    });
    await until(() => plane.receipts.length === 1, "the quick receipt");
    expect(plane.maxes[0]).toBe(3);
    expect(commands.sort()).toEqual(["echo c", "sleep a", "sleep b"]);
    // Two slots stay busy: the next poll asks for one.
    await until(() => plane.maxes.length === 2, "the next poll");
    expect(plane.maxes[1]).toBe(1);
    await runner.stop();
  });

  it("stops a member's sandboxes instead of waiting for their commands", async () => {
    const { provider, stopped } = recordingProvider();
    const plane = controlPlane([execute("job-1", "sleep forever")]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
    });
    await until(() => plane.pollIds.length === 2, "the command to start");
    const started = Date.now();
    await runner.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(stopped).toEqual(["sandbox-1"]);
    // The command's receipt finds the runner stopped and is not sent.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(plane.receipts).toEqual([]);
  });

  it("resets a pooled machine only when its worker supplies the reset", async () => {
    const { provider } = recordingProvider();
    const reset = { calls: 0 };
    const pooled = controlPlane([sealedReset("job-1")]);
    const worker = startClientRunner({
      provider,
      transport: pooled.transport,
      keys: RUNNER_KEYS,
      resetMachine: async () => {
        reset.calls += 1;
      },
    });
    await until(() => pooled.receipts.length === 1, "the reset receipt");
    await worker.stop();
    expect(reset.calls).toBe(1);
    expect(pooled.receipts).toEqual([{ jobId: "job-1", response: null }]);

    // A member's runner has no machine to give back.
    const member = controlPlane([sealedReset("job-2")]);
    const runner = startClientRunner({
      provider,
      transport: member.transport,
      keys: RUNNER_KEYS,
    });
    await until(() => member.receipts.length === 1, "the refusal");
    await runner.stop();
    expect(member.receipts).toEqual([
      { jobId: "job-2", error: "This runner does not reset machines" },
    ]);
  });
});

/** An operation sealed to this runner, as the control plane queues it. */
function sealed(id: string, operation: RemoteOperation): Job {
  return {
    id,
    operation: sealRemoteOperation({
      operationId: id,
      executor: EXECUTOR,
      operation,
      publicKey: KEYS.publicKey,
    }),
  };
}

describe("which sandboxes carry a label (ADR 0373)", () => {
  it("is never asked about a label many sandboxes share", () => {
    for (const key of ["projectId", "purpose", "workerNodeId", "fillFor"])
      expect(
        RemoteOperationSchema.safeParse({
          kind: "sandbox.byLabel",
          key,
          value: "shared",
        }).success,
      ).toBe(false);
    expect(
      RemoteOperationSchema.safeParse({
        kind: "sandbox.byLabel",
        key: "allocationId",
        value: "a-1",
      }).success,
    ).toBe(true);
  });

  it("answers from its provider, and refuses a create delivered after it said none", async () => {
    const ledger = new SandboxLabelLedger();
    const made: string[] = [];
    const { provider: base } = recordingProvider();
    const provider: SandboxProvider = {
      ...base,
      createSandbox: async (opts) => {
        const end = ledger.begin({ labels: opts.labels });
        try {
          made.push(opts.labels?.allocationId ?? "");
          return {
            id: "sandbox-1",
            providerId: "sandbox-1",
            sandboxType: "execution",
            status: "started",
          };
        } finally {
          end();
        }
      },
      sandboxesByLabel: (label) =>
        ledger.answer({ label, find: async () => [] }),
    };
    // The answer and a late create arrive in one poll, the answer first.
    const plane = controlPlane([
      sealed("job-1", {
        kind: "sandbox.byLabel",
        key: "allocationId",
        value: "a-1",
      }),
      sealed("job-2", {
        kind: "create",
        options: { labels: { allocationId: "a-1" } },
      }),
    ]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
    });
    await until(() => plane.receipts.length === 2, "both receipts");
    await runner.stop();
    expect(made).toEqual([]);
    expect(plane.receipts).toEqual([
      { jobId: "job-1", response: { kind: "none" } },
      {
        jobId: "job-2",
        error: expect.stringContaining(
          "holds no sandbox labelled allocationId=a-1",
        ),
      },
    ]);
  });
});

describe("a setup's network (ADR 0257)", () => {
  const egress = {
    mode: "allowlist" as const,
    allow: ["registry.npmjs.org"],
  };
  const sealed = (
    id: string,
    operation:
      | {
          kind: "egress.widen";
          sandboxId: string;
          egress: typeof egress;
          id: string;
          until: string;
        }
      | { kind: "egress.narrow"; sandboxId: string; id: string },
  ): Job => ({
    id,
    operation: sealRemoteOperation({
      operationId: id,
      executor: EXECUTOR,
      operation,
      publicKey: KEYS.publicKey,
    }),
  });
  const deadline = new Date(Date.now() + 60_000).toISOString();

  it("widens and narrows where its provider can, and says so where it cannot", async () => {
    const { provider } = recordingProvider();
    const calls: unknown[] = [];
    const switching = controlPlane([
      sealed("job-1", {
        kind: "egress.widen",
        sandboxId: "sandbox-1",
        egress,
        id: "setup",
        until: deadline,
      }),
      sealed("job-2", {
        kind: "egress.narrow",
        sandboxId: "sandbox-1",
        id: "setup",
      }),
    ]);
    const worker = startClientRunner({
      provider: {
        ...provider,
        widenEgress: async (args) => {
          calls.push({ widen: args });
        },
        narrowEgress: async (args) => {
          calls.push({ narrow: args });
        },
      },
      transport: switching.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
    });
    await until(() => switching.receipts.length === 2, "both receipts");
    await worker.stop();
    expect(calls).toEqual([
      {
        widen: { sandboxId: "sandbox-1", egress, id: "setup", until: deadline },
      },
      { narrow: { sandboxId: "sandbox-1", id: "setup" } },
    ]);
    expect(switching.receipts).toEqual([
      { jobId: "job-1", response: null },
      { jobId: "job-2", response: null },
    ]);

    const fixed = controlPlane([
      sealed("job-3", {
        kind: "egress.widen",
        sandboxId: "sandbox-1",
        egress,
        id: "setup",
        until: deadline,
      }),
    ]);
    const runner = startClientRunner({
      provider,
      transport: fixed.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
    });
    await until(() => fixed.receipts.length === 1, "the refusal");
    await runner.stop();
    expect(fixed.receipts).toEqual([
      {
        jobId: "job-3",
        error: "This machine cannot widen a sandbox's network",
      },
    ]);
  });

  it("narrows a sandbox of an ended connection, and widens only its own", async () => {
    const { provider } = recordingProvider();
    const calls: string[] = [];
    const plane = controlPlane([
      sealed("job-1", {
        kind: "egress.widen",
        sandboxId: "elsewhere",
        egress,
        id: "setup",
        until: deadline,
      }),
      sealed("job-2", {
        kind: "egress.narrow",
        sandboxId: "elsewhere",
        id: "setup",
      }),
    ]);
    const runner = startClientRunner({
      provider: {
        ...provider,
        widenEgress: async () => {
          calls.push("widen");
        },
        narrowEgress: async () => {
          calls.push("narrow");
        },
      },
      transport: plane.transport,
      keys: RUNNER_KEYS,
    });
    await until(() => plane.receipts.length === 2, "both receipts");
    await runner.stop();
    expect(calls).toEqual(["narrow"]);
    expect(plane.receipts).toEqual([
      {
        jobId: "job-1",
        error: "Sandbox does not belong to this runner connection",
      },
      { jobId: "job-2", response: null },
    ]);
  });
});

describe("operations sealed to the runner (ADR 0207)", () => {
  it("runs nothing it cannot open with its own keys", async () => {
    const { provider, commands } = recordingProvider();
    const stranger = generateExecutorKeyPair();
    const plane = controlPlane([
      execute("job-1", "echo not-for-me", stranger.publicKey),
      // A plain operation, as a control plane before sealing sent them.
      {
        id: "job-2",
        operation: { kind: "execute", sandboxId: "sandbox-1", command: "id" },
      },
      execute("job-3", "echo mine"),
    ]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
      concurrency: 1,
    });
    await until(() => plane.receipts.length === 3, "every receipt");
    await runner.stop();
    expect(commands).toEqual(["echo mine"]);
    // Its controller seals it again to this machine's current key.
    expect(plane.receipts[0]).toEqual({
      jobId: "job-1",
      error: OPERATION_NOT_OPENED_ERROR,
    });
    expect(plane.receipts[1]?.error).toBeTruthy();
    expect(plane.receipts[2]).toEqual({
      jobId: "job-3",
      response: { exitCode: 0, result: "echo mine" },
    });
  });

  it("opens what was sealed before a rotation with its previous key", async () => {
    const { provider, commands } = recordingProvider();
    const next = generateExecutorKeyPair();
    const plane = controlPlane([
      execute("job-1", "echo sealed-before"),
      execute("job-2", "echo sealed-after", next.publicKey),
    ]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: {
        executor: EXECUTOR,
        privateKeys: () => [next.privateKey, KEYS.privateKey],
      },
      sandboxes: new Set(["sandbox-1"]),
      concurrency: 1,
    });
    await until(() => plane.receipts.length === 2, "both receipts");
    await runner.stop();
    expect(commands).toEqual(["echo sealed-before", "echo sealed-after"]);
  });

  it("sends no URL's credentials in a receipt's error, and caps it", async () => {
    const { provider } = recordingProvider();
    // A provider whose message repeats the credentialed URL it was given.
    provider.gitClone = async (_sandboxId, url, _path, opts) => {
      const parsed = new URL(url);
      parsed.username = opts?.username ?? "";
      parsed.password = opts?.password ?? "";
      throw new Error(
        `git clone failed: fatal: unable to access '${parsed}': 403 ${"x".repeat(5_000)}`,
      );
    };
    const plane = controlPlane([
      {
        id: "job-1",
        operation: sealRemoteOperation({
          operationId: "job-1",
          executor: EXECUTOR,
          operation: {
            kind: "clone",
            sandboxId: "sandbox-1",
            url: "https://github.com/acme/app.git",
            path: "/workspace/app",
            options: { username: "x-access-token", password: "ghs_secret" },
          },
          publicKey: KEYS.publicKey,
        }),
      },
    ]);
    const runner = startClientRunner({
      provider,
      transport: plane.transport,
      keys: RUNNER_KEYS,
      sandboxes: new Set(["sandbox-1"]),
    });
    await until(() => plane.receipts.length === 1, "the receipt");
    await runner.stop();
    const error = plane.receipts[0]?.error ?? "";
    expect(error).toContain("https://[redacted]@github.com/acme/app.git");
    expect(error).not.toContain("ghs_secret");
    expect(error.length).toBeLessThanOrEqual(4_000);
  });
});
