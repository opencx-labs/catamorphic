import { randomBytes, randomUUID } from "node:crypto";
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
import { createTestDatabase } from "../test-support.js";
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
    /** What the machine's sandbox received and holds. */
    const received: Array<Record<string, string>> = [];
    const held = randomBytes(3 * 1024 * 1024).toString("base64");
    let remote: SandboxProvider;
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
      const holdingTransfers = new TransfersService({
        db,
        secret: SECRET,
        url: ({ transferId }) => transferUrl({ base: reachedBase, transferId }),
        replicaUrl: () => holdingBase,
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
      const machineFetch = (input: string, init?: RequestInit) => {
        const url = new URL(input);
        requests.push(url.origin);
        return fetch(`${reachedBase}${url.pathname}`, init);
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
  },
);
