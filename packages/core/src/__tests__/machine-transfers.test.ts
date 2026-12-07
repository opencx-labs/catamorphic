import {
  openTransfer,
  type SandboxProvider,
  TransferSealError,
} from "@catamorphic/sandbox";
import { describe, expect, it } from "vitest";
import {
  executeFileOperation,
  MISDIRECTED_ATTEMPTS,
} from "../services/machine-transfers.js";

/*
 * A machine's side of a transfer (ADR 0375): a replica that does not hold
 * the transfer answers 421, and the machine asks again a number of times,
 * not for as long as a clock allows, then stops with the control plane's
 * words.
 */

const provider: SandboxProvider = {
  workspaceRoot: "/workspace",
  createSandbox: async () => {
    throw new Error("unused");
  },
  startSandbox: async () => {},
  stopSandbox: async () => {},
  destroySandbox: async () => {},
  getSandboxStatus: async () => "started",
  executeCommand: async () => ({ exitCode: 0, result: "" }),
  uploadFiles: async () => {},
  downloadFile: async () => "",
  gitClone: async () => {},
  gitCheckout: async () => {},
  readFile: () =>
    (async function* () {
      yield Buffer.from("the file");
    })(),
};

describe("a machine's transfer requests (ADR 0375)", () => {
  it("asks a replica that does not hold its transfer again a number of times, then stops", async () => {
    let asked = 0;
    const started = Date.now();
    const failure = await executeFileOperation({
      provider,
      operation: {
        kind: "file.read",
        sandboxId: "sandbox-1",
        cwd: "/workspace",
        path: "pack",
        to: {
          id: crypto.randomUUID(),
          key: Buffer.alloc(32, 1).toString("base64url"),
          url: "https://work.example.test/api/transfers/one",
        },
      },
      fetch: async () => {
        asked += 1;
        return new Response(
          JSON.stringify({ error: "Another replica serves this transfer" }),
          { status: 421 },
        );
      },
    }).catch((error: unknown) => error);
    expect(asked).toBe(MISDIRECTED_ATTEMPTS);
    expect(String(failure)).toContain("answered 421");
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);

  it("stops at once when the control plane says its replica is gone", async () => {
    let asked = 0;
    const failure = await executeFileOperation({
      provider,
      operation: {
        kind: "file.read",
        sandboxId: "sandbox-1",
        cwd: "/workspace",
        path: "pack",
        to: {
          id: crypto.randomUUID(),
          key: Buffer.alloc(32, 1).toString("base64url"),
          url: "https://work.example.test/api/transfers/one",
        },
      },
      fetch: async () => {
        asked += 1;
        return new Response(
          JSON.stringify({
            error:
              "The replica that held this transfer is gone; its operation ended with it",
          }),
          { status: 404 },
        );
      },
    }).catch((error: unknown) => error);
    expect(asked).toBe(1);
    expect(String(failure)).toContain("held this transfer is gone");
  });

  it("seals a request sent again after a 421 under a salt of its own, over the file as it is then", async () => {
    const key = Buffer.alloc(32, 3).toString("base64url");
    const id = crypto.randomUUID();
    let reads = 0;
    const bodies: Buffer[] = [];
    const answer = await executeFileOperation({
      provider: {
        ...provider,
        // A log that grew between the two attempts.
        readFile: () =>
          (async function* () {
            reads += 1;
            yield Buffer.from(
              reads === 1 ? "the log, then" : "the log, now longer",
            );
          })(),
      },
      operation: {
        kind: "file.read",
        sandboxId: "sandbox-1",
        cwd: "/workspace",
        path: "log",
        to: {
          id,
          key,
          url: "https://work.example.test/api/transfers/one",
        },
      },
      fetch: async (_url, init) => {
        const chunks: Uint8Array[] = [];
        const body = init?.body;
        if (!(body instanceof ReadableStream)) throw new Error("No body");
        const reader = body.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(next.value);
        }
        bodies.push(Buffer.concat(chunks));
        return bodies.length === 1
          ? new Response("{}", { status: 421 })
          : new Response("{}", { status: 200 });
      },
    });
    expect(answer).toMatchObject({ sizeBytes: "the log, now longer".length });
    expect(bodies).toHaveLength(2);
    const [first = Buffer.alloc(0), second = Buffer.alloc(0)] = bodies;
    // Each attempt's salt is its own.
    expect(first.subarray(1, 33).equals(second.subarray(1, 33))).toBe(false);
    const open = async (body: Buffer) => {
      const parts: Uint8Array[] = [];
      for await (const part of openTransfer({
        key,
        transferId: id,
        direction: "upload",
        sealed: (async function* () {
          yield body;
        })(),
      }))
        parts.push(part);
      return Buffer.concat(parts).toString();
    };
    expect(await open(first)).toBe("the log, then");
    expect(await open(second)).toBe("the log, now longer");
    // One attempt's salt on the other's frames opens nothing.
    await expect(
      open(Buffer.concat([first.subarray(0, 33), second.subarray(33)])),
    ).rejects.toBeInstanceOf(TransferSealError);
  });

  it("stops at once when the file itself cannot be read, rather than ask again", async () => {
    let asked = 0;
    const started = Date.now();
    const failure = await executeFileOperation({
      provider: {
        ...provider,
        readFile: () =>
          (async function* () {
            yield* [];
            throw new Error("Part of pack could not be read in the sandbox");
          })(),
      },
      operation: {
        kind: "file.read",
        sandboxId: "sandbox-1",
        cwd: "/workspace",
        path: "pack",
        to: {
          id: crypto.randomUUID(),
          key: Buffer.alloc(32, 1).toString("base64url"),
          url: "https://work.example.test/api/transfers/one",
        },
      },
      fetch: async (_url, init) => {
        asked += 1;
        const body = init?.body;
        if (!(body instanceof ReadableStream)) throw new Error("No body");
        // As a socket does: the body's failure fails the request.
        const reader = body.getReader();
        for (;;) if ((await reader.read()).done) break;
        return new Response("{}", { status: 200 });
      },
    }).catch((error: unknown) => error);
    expect(String(failure)).toContain("could not be read in the sandbox");
    expect(asked).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("never blames an attempt for the late failure of the one it replaced", async () => {
    let reads = 0;
    let lateFailure = () => {};
    const failedLate = new Promise<void>((resolve) => {
      lateFailure = resolve;
    });
    let calls = 0;
    const answer = await executeFileOperation({
      provider: {
        ...provider,
        readFile: () =>
          (async function* () {
            reads += 1;
            if (reads === 1) {
              // The first attempt's file fails, after its 421 came back.
              yield Buffer.from("first part");
              await new Promise((resolve) => setTimeout(resolve, 50));
              lateFailure();
              throw new Error("The first attempt's file went away");
            }
            yield Buffer.from("the file");
          })(),
      },
      operation: {
        kind: "file.read",
        sandboxId: "sandbox-1",
        cwd: "/workspace",
        path: "log",
        to: {
          id: crypto.randomUUID(),
          key: Buffer.alloc(32, 2).toString("base64url"),
          url: "https://work.example.test/api/transfers/one",
        },
      },
      fetch: async (_url, init) => {
        calls += 1;
        const body = init?.body;
        if (!(body instanceof ReadableStream)) throw new Error("No body");
        const reader = body.getReader();
        if (calls === 1) {
          // Sent elsewhere at once; the body is still read meanwhile, and
          // fails later, as a socket's would.
          void (async () => {
            for (;;) if ((await reader.read()).done) break;
          })().catch(() => {});
          return new Response("{}", { status: 421 });
        }
        for (;;) if ((await reader.read()).done) break;
        // The second attempt answers once the first one's failure came.
        await failedLate;
        return new Response("{}", { status: 200 });
      },
    });
    expect(answer).toMatchObject({ sizeBytes: "the file".length });
  });

  it("reads a file a download says may grow as it grows, and every other one strictly", async () => {
    const seen: Array<boolean | undefined> = [];
    const download = (growing?: boolean) =>
      executeFileOperation({
        provider: {
          ...provider,
          readFile: (at) =>
            (async function* () {
              seen.push(at.growing);
              yield Buffer.from("a log");
            })(),
        },
        operation: {
          kind: "download",
          sandboxId: "sandbox-1",
          path: "/workspace/server.log",
          maxBytes: 1024,
          ...(growing ? { growing } : {}),
          to: {
            id: crypto.randomUUID(),
            key: Buffer.alloc(32, 4).toString("base64url"),
            url: "https://work.example.test/api/transfers/one",
          },
        },
        fetch: async (_url, init) => {
          const body = init?.body;
          if (!(body instanceof ReadableStream)) throw new Error("No body");
          const reader = body.getReader();
          for (;;) if ((await reader.read()).done) break;
          return new Response("{}", { status: 200 });
        },
      });
    await download(true);
    await download();
    expect(seen).toEqual([true, undefined]);
  });
});
