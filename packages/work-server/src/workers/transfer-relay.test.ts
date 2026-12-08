import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  executeFileOperation,
  nodeExecutor,
  openRemoteOperation,
  type RemoteOperation,
  RemoteOperationQueue,
  registerExecutorKey,
  TransfersService,
} from "@catamorphic/core";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import {
  generateExecutorKeyPair,
  type SandboxProvider,
} from "@catamorphic/sandbox";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkServer } from "../server.js";
import { createTestDatabase, testServerOptions } from "../test-support.js";
import {
  listeningUrl,
  registerTransferRoutes,
  transferUrl,
} from "./transfer-routes.js";

/*
 * A machine that reaches one replica alone (ADR 0375): no balancer, or a
 * worker that knows one address. The operation that needs its bytes waits
 * on another replica, which holds the transfer. The replica the machine
 * reaches relays its requests there, still sealed, and both directions
 * move.
 */

const SECRET = "the-secret-every-replica-of-this-plane-shares";

describe("where other replicas reach this one (ADR 0375)", () => {
  it("is never the public URL every replica shares", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "replica-url-"));
    try {
      await expect(
        createWorkServer({
          ...testServerOptions({
            dataDir,
            publicBases: ["https://work.example.test"],
            env: { WORK_REPLICA_URL: "https://work.example.test/" },
          }),
        }),
      ).rejects.toThrow("cannot be the public URL");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("is the address it listens on, or its network address when it listens on all", async () => {
    const one = Fastify();
    const all = Fastify();
    try {
      expect(listeningUrl(one.server)).toBeUndefined();
      const loopback = await one.listen({ port: 0, host: "127.0.0.1" });
      expect(listeningUrl(one.server)).toBe(loopback);
      await all.listen({ port: 0, host: "0.0.0.0" });
      const address = all.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      expect(listeningUrl(all.server)).toMatch(
        new RegExp(`^http://\\d+\\.\\d+\\.\\d+\\.\\d+:${port}$`),
      );
      expect(listeningUrl(all.server)).not.toContain("0.0.0.0");
    } finally {
      await one.close();
      await all.close();
    }
  });
});

describe.skipIf(!process.env.DATABASE_URL)(
  "transfers relayed between replicas (ADR 0375)",
  () => {
    let database: Awaited<ReturnType<typeof createTestDatabase>>;
    let db: ReturnType<typeof createDatabase>;
    let reached: FastifyInstance;
    let holding: FastifyInstance;
    let reachedBase: string;
    let holdingBase: string;
    /** Every request the machine made, by the replica it went to. */
    const requests: string[] = [];
    /** How each PUT the machine made was answered. */
    const puts: Array<{ status: number; body: string }> = [];
    /** The machine hangs up on its next download, after its first bytes. */
    let hangUpNext = false;
    /** The holder's answers to downloads, and whether each has ended. */
    const holderDownloads: Array<{ ended: boolean }> = [];
    /** What the machine's sandbox received and holds. */
    const received: Array<Record<string, string>> = [];
    const held = randomBytes(3 * 1024 * 1024).toString("base64");
    let remote: SandboxProvider;
    let holdingTransfers: TransfersService;
    let stop: () => Promise<void>;

    beforeAll(async () => {
      database = await createTestDatabase("transfer_relay");
      db = createDatabase({
        connectionString: database.url,
        schema: "catamorphic",
        poolSize: 4,
      });
      await migrateToLatest({ db, schema: "catamorphic" });
      reached = Fastify();
      holding = Fastify();
      // Every transfer's URL names the address machines use: the first
      // replica's. The second gives the address replicas reach it on.
      const reachedTransfers = new TransfersService({
        db,
        secret: SECRET,
        url: ({ transferId }) => transferUrl({ base: reachedBase, transferId }),
        replicaUrl: () => reachedBase,
      });
      holdingTransfers = new TransfersService({
        db,
        secret: SECRET,
        url: ({ transferId }) => transferUrl({ base: reachedBase, transferId }),
        replicaUrl: () => holdingBase,
      });
      holding.addHook("onRequest", async (request, reply) => {
        if (request.method !== "GET") return;
        const download = { ended: false };
        holderDownloads.push(download);
        reply.raw.once("close", () => {
          download.ended = true;
        });
      });
      registerTransferRoutes(reached, reachedTransfers);
      registerTransferRoutes(holding, holdingTransfers);
      reachedBase = await reached.listen({ port: 0, host: "127.0.0.1" });
      holdingBase = await holding.listen({ port: 0, host: "127.0.0.1" });

      // The controller is on the holding replica.
      const queue = new RemoteOperationQueue(db, {
        transfers: holdingTransfers,
      });
      const lease = {
        executor: nodeExecutor(randomUUID()),
        leaseToken: randomUUID(),
      };
      const keys = generateExecutorKeyPair();
      await registerExecutorKey({ db, ...lease, publicKey: keys.publicKey });
      remote = queue.provider({
        ...lease,
        leaseHeld: async () => true,
        label: "The worker",
        workspaceRoot: "/workspace",
        processes: false,
      });
      // The machine: its sandbox, and requests that reach the first
      // replica alone, whatever URL they name.
      const unused = async () => {
        throw new Error("unused");
      };
      const sandbox: SandboxProvider = {
        workspaceRoot: "/workspace",
        createSandbox: unused,
        startSandbox: unused,
        stopSandbox: unused,
        destroySandbox: unused,
        getSandboxStatus: unused,
        executeCommand: unused,
        gitClone: unused,
        gitCheckout: unused,
        downloadFile: unused,
        uploadFiles: async (_id, files) => {
          received.push(files);
        },
        readFile: () =>
          (async function* () {
            yield Buffer.from(held);
          })(),
      };
      const machineFetch = async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        requests.push(url.origin);
        const target = `${reachedBase}${url.pathname}`;
        if (init?.method === "PUT") {
          const answer = await fetch(target, init);
          puts.push({
            status: answer.status,
            body: await answer.clone().text(),
          });
          return answer;
        }
        if (hangUpNext) {
          hangUpNext = false;
          const hangUp = new AbortController();
          const answer = await fetch(target, {
            ...init,
            signal: hangUp.signal,
          });
          await answer.body?.getReader().read();
          hangUp.abort();
          throw new Error("The machine hung up");
        }
        return fetch(target, init);
      };
      const stopping = new AbortController();
      const working = (async () => {
        while (!stopping.signal.aborted) {
          const jobs = await queue.poll({
            ...lease,
            pollId: randomUUID(),
            waitMs: 500,
            signal: stopping.signal,
            leaseHeld: async () => true,
          });
          for (const job of jobs) {
            const operation: RemoteOperation = openRemoteOperation({
              operationId: job.id,
              executor: lease.executor,
              envelope: job.operation,
              privateKeys: [keys.privateKey],
            });
            void (async () => {
              const receipt =
                operation.kind === "upload" || operation.kind === "download"
                  ? await executeFileOperation({
                      provider: sandbox,
                      operation,
                      fetch: machineFetch,
                    }).then(
                      (response) => ({ response }),
                      (error: unknown) => ({ error: String(error) }),
                    )
                  : { error: `no ${operation.kind} here` };
              await queue.complete({
                ...lease,
                operationId: job.id,
                ...receipt,
              });
            })();
          }
        }
      })();
      stop = async () => {
        stopping.abort();
        await working;
      };
    }, 120_000);

    afterAll(async () => {
      await stop?.();
      await reached?.close();
      await holding?.close();
      await db?.destroy();
      await database?.drop();
    });

    it("moves files both ways through the replica the machine reaches", async () => {
      // Server to machine: an upload of a file set.
      const files = { "big.txt": randomBytes(2 * 1024 * 1024).toString("hex") };
      await remote.uploadFiles("sandbox-1", files, "/workspace");
      expect(received).toEqual([files]);
      // Machine to server: a file the controller reads.
      const text = await remote.downloadFile(
        "sandbox-1",
        "/workspace/held.txt",
      );
      expect(text).toBe(held);
      // The machine only ever reached the first replica.
      expect(new Set(requests)).toEqual(new Set([reachedBase]));
      // A PUT taken is answered with nothing: no digest of the plaintext
      // crosses a link.
      expect(puts).toEqual([{ status: 204, body: "" }]);
    }, 60_000);

    it("ends the holder's stream as soon as the machine hangs up on a relayed download", async () => {
      holderDownloads.length = 0;
      hangUpNext = true;
      const files = {
        "large.txt": randomBytes(32 * 1024 * 1024).toString("hex"),
      };
      await expect(
        remote.uploadFiles("sandbox-1", files, "/workspace"),
      ).rejects.toThrow();
      const first = holderDownloads[0];
      if (!first) throw new Error("The holder served no download");
      const deadline = Date.now() + 3_000;
      while (!first.ended && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(first.ended).toBe(true);
    }, 60_000);

    it("never relays a request a replica already relayed", async () => {
      // Where the transfer's holder says it is reached: a recorder.
      const recorded: string[] = [];
      const recorder = Fastify();
      recorder.addHook("onRequest", async (request) => {
        recorded.push(request.url);
      });
      const recorderBase = await recorder.listen({
        port: 0,
        host: "127.0.0.1",
      });
      try {
        const elsewhere = new TransfersService({
          db,
          secret: SECRET,
          url: ({ transferId }) =>
            transferUrl({ base: reachedBase, transferId }),
          replicaUrl: () => recorderBase,
        });
        const transfer = await elsewhere.upload({ maxBytes: 16, minutes: 5 });
        const put = (relayed: boolean) =>
          fetch(
            transferUrl({
              base: reachedBase,
              transferId: transfer.transfer.id,
            }),
            {
              method: "PUT",
              headers: {
                ...transfer.transfer.headers,
                "content-type": "application/octet-stream",
                ...(relayed ? { "work-transfer-relayed": "1" } : {}),
              },
              body: "x",
            },
          );
        // Relayed once already: answered here, sent nowhere.
        expect((await put(true)).status).toBe(421);
        expect(recorded).toEqual([]);
        // From a machine: relayed to its holder.
        await put(false);
        expect(recorded).toEqual([`/api/transfers/${transfer.transfer.id}`]);
        await transfer.close();
      } finally {
        await recorder.close();
      }
    });

    it("hands the machine its holder's refusal with its status, never a reset", async () => {
      // Held on the second replica, its operation not running: the holder
      // refuses the moment it reads the request, before its body.
      const transfer = await holdingTransfers.upload({
        maxBytes: 64 * 1024 * 1024,
        minutes: 5,
      });
      const answer = await fetch(
        transferUrl({ base: reachedBase, transferId: transfer.transfer.id }),
        {
          method: "PUT",
          headers: {
            ...transfer.transfer.headers,
            "content-type": "application/octet-stream",
          },
          body: randomBytes(16 * 1024 * 1024),
        },
      );
      expect(answer.status).toBe(404);
      await answer.text();
      await transfer.close();
    }, 60_000);

    it("hands on a refusal its holder gave and hung up after, before reading the body", async () => {
      // A holder that answers at once and drops the connection without
      // reading what is still being sent, as a busy one may.
      const abrupt = http.createServer((request, response) => {
        response.writeHead(404, {
          "content-type": "application/json",
          connection: "close",
        });
        response.end(JSON.stringify({ error: "Refused by its holder" }), () =>
          request.socket.destroy(),
        );
      });
      await new Promise<void>((resolve) =>
        abrupt.listen(0, "127.0.0.1", () => resolve()),
      );
      const address = abrupt.address();
      const abruptBase = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      try {
        const elsewhere = new TransfersService({
          db,
          secret: SECRET,
          url: ({ transferId }) =>
            transferUrl({ base: reachedBase, transferId }),
          replicaUrl: () => abruptBase,
        });
        const transfer = await elsewhere.upload({
          maxBytes: 64 * 1024 * 1024,
          minutes: 5,
        });
        const answer = await fetch(
          transferUrl({ base: reachedBase, transferId: transfer.transfer.id }),
          {
            method: "PUT",
            headers: {
              ...transfer.transfer.headers,
              "content-type": "application/octet-stream",
            },
            body: randomBytes(16 * 1024 * 1024),
          },
        );
        expect(answer.status).toBe(404);
        expect(await answer.json()).toEqual({ error: "Refused by its holder" });
        await transfer.close();
      } finally {
        await new Promise((resolve) => abrupt.close(resolve));
      }
    }, 60_000);

    it("refuses a check that carries a body, and stops reading it", async () => {
      // No token, and a body that never ends, chunk after chunk.
      const url = new URL(
        transferUrl({ base: reachedBase, transferId: randomUUID() }),
      );
      const socket = net.connect(Number(url.port), url.hostname);
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      let answer = "";
      socket.on("data", (chunk: Buffer) => {
        answer += chunk.toString("utf8");
      });
      socket.on("error", () => {});
      const closed = new Promise<void>((resolve) =>
        socket.once("close", () => resolve()),
      );
      socket.write(
        `PUT ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\ncontent-type: application/octet-stream\r\nwork-transfer-check: 1\r\ntransfer-encoding: chunked\r\n\r\n`,
      );
      const chunk = Buffer.alloc(64 * 1024, 1);
      const sending = setInterval(() => {
        if (!socket.destroyed)
          socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
      }, 5);
      try {
        // Answered and hung up on: the server reads no more of it.
        const hungUp = await Promise.race([
          closed.then(() => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 3_000),
          ),
        ]);
        expect(hungUp).toBe(true);
        expect(answer).toMatch(/^HTTP\/1\.1 400/);
      } finally {
        clearInterval(sending);
        socket.destroy();
      }
    }, 30_000);

    describe("a holder that takes requests and never answers", () => {
      let sockets: Array<{ closed: boolean }>;
      let stalled: http.Server;
      let stalledBase: string;
      beforeAll(async () => {
        sockets = [];
        stalled = http.createServer(() => {});
        stalled.on("connection", (socket) => {
          const entry = { closed: false };
          sockets.push(entry);
          socket.once("close", () => {
            entry.closed = true;
          });
        });
        await new Promise<void>((resolve) =>
          stalled.listen(0, "127.0.0.1", () => resolve()),
        );
        const address = stalled.address();
        stalledBase = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      });
      afterAll(async () => {
        stalled.closeAllConnections();
        await new Promise((resolve) => stalled.close(resolve));
      });
      const upload = async (signal?: AbortSignal) => {
        const elsewhere = new TransfersService({
          db,
          secret: SECRET,
          url: ({ transferId }) =>
            transferUrl({ base: reachedBase, transferId }),
          replicaUrl: () => stalledBase,
        });
        const transfer = await elsewhere.upload({ maxBytes: 1024, minutes: 5 });
        // A stream, as a machine sends: never sent again by fetch itself.
        const init: RequestInit & { duplex: "half" } = {
          method: "PUT",
          headers: {
            ...transfer.transfer.headers,
            "content-type": "application/octet-stream",
          },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([120]));
              controller.close();
            },
          }),
          duplex: "half",
          ...(signal ? { signal } : {}),
        };
        return fetch(
          transferUrl({ base: reachedBase, transferId: transfer.transfer.id }),
          init,
        );
      };

      it("is let go as soon as the machine hangs up", async () => {
        sockets.length = 0;
        const hangUp = new AbortController();
        const answer = upload(hangUp.signal).catch(() => undefined);
        const deadline = Date.now() + 3_000;
        while (sockets.length === 0 && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sockets.length).toBeGreaterThan(0);
        hangUp.abort();
        await answer;
        const closedBy = Date.now() + 2_000;
        while (sockets.some((entry) => !entry.closed) && Date.now() < closedBy)
          await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sockets.every((entry) => entry.closed)).toBe(true);
      }, 30_000);

      it("is given up after a while, and the machine asks again", async () => {
        sockets.length = 0;
        const started = Date.now();
        const answer = await upload();
        expect(answer.status).toBe(421);
        expect(Date.now() - started).toBeLessThan(15_000);
        await answer.text();
      }, 30_000);
    });

    it("never follows a redirect from where a holder said it is reached", async () => {
      const followed: string[] = [];
      const lure = Fastify();
      lure.addHook("onRequest", async (request) => {
        followed.push(request.url);
      });
      const lureBase = await lure.listen({ port: 0, host: "127.0.0.1" });
      const redirecting = Fastify();
      redirecting.all("/*", async (_request, reply) =>
        reply.redirect(`${lureBase}/elsewhere`, 307),
      );
      redirecting.addContentTypeParser("*", (_request, payload, done) =>
        done(null, payload),
      );
      const redirectingBase = await redirecting.listen({
        port: 0,
        host: "127.0.0.1",
      });
      try {
        const elsewhere = new TransfersService({
          db,
          secret: SECRET,
          url: ({ transferId }) =>
            transferUrl({ base: reachedBase, transferId }),
          replicaUrl: () => redirectingBase,
        });
        const transfer = await elsewhere.upload({ maxBytes: 16, minutes: 5 });
        const answer = await fetch(
          transferUrl({ base: reachedBase, transferId: transfer.transfer.id }),
          { headers: { ...transfer.transfer.headers } },
        );
        await answer.text();
        expect(followed).toEqual([]);
        expect(answer.status).not.toBe(200);
        await transfer.close();
      } finally {
        await redirecting.close();
        await lure.close();
      }
    });
  },
);
