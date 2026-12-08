import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import v8 from "node:v8";
import vm from "node:vm";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import {
  generateExecutorKeyPair,
  openTransfer,
  type SandboxProvider,
  sealTransfer,
  TransferSealError,
} from "@catamorphic/sandbox";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inProcessTransferFetch as transferFetch } from "../services/in-process-transfer-fetch.js";
import { executeFileOperation } from "../services/machine-transfers.js";
import {
  FILE_DOWNLOAD_MAX_BYTES,
  FileTooLargeError,
  nodeExecutor,
  openRemoteOperation,
  REMOTE_OPERATION_MAX_BYTES,
  type RemoteOperation,
  RemoteOperationQueue,
  registerExecutorKey,
} from "../services/remote-operations.js";
import { seedSandboxBase } from "../services/sandbox-git.js";
import { readSandboxSave } from "../services/sandbox-sync.js";
import {
  TransferMisdirectedError,
  TransferRefusedError,
  TransfersService,
} from "../services/transfers.js";
import { WorkerNodesService } from "../services/worker-nodes-service.js";

const execFileAsync = promisify(execFile);

/*
 * Bulk bytes never travel the operations queue (ADR 0375). Every path that
 * moves something sized by a repository or a file set moves a payload
 * several times larger than one operation may hold, through a real queue
 * in Postgres, to and from a real machine (a local sandbox, its executor
 * in this process), and:
 * - this process's live memory grows by far less than the payload: the
 *   bytes stream through it, a chunk at a time;
 * - no row of the queue is larger than a control message.
 */

const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_bulk_${crypto.randomUUID().replaceAll("-", "")}`;
const db = createDatabase({
  connectionString: connectionString || "postgresql://unused",
  schema,
  poolSize: 4,
});

const MIB = 1024 * 1024;
/** Each payload: 128 times what one operation may hold. */
const PAYLOAD_BYTES = 128 * REMOTE_OPERATION_MAX_BYTES;
/**
 * The most this process's live memory may grow while one payload moves: a
 * quarter of it (32 MiB). A path that held the payload whole, even once,
 * passes it fourfold. What streams legitimately holds a few parts at once,
 * on both sides of the transfer (the machine runs in this process too):
 * 12 to 20 MiB, sampled live after a collection, which a runner's timing
 * moves by a few MiB. The payload is large enough that the bound stays
 * well clear of that while still well under one copy.
 */
const HEAP_BOUND_BYTES = PAYLOAD_BYTES / 4;
/** The largest row a control message makes, sealed. */
const ROW_BOUND_BYTES = 64 * 1024;

v8.setFlagsFromString("--expose-gc");
const collect: () => void = vm.runInNewContext("gc");

/**
 * Live memory: the heap and every Buffer outside it, after a collection.
 * V8 frees a collected buffer's memory a moment later, off the main
 * thread: the second collection, a turn of the event loop on, counts what
 * is still held, not garbage on its way out.
 */
async function live(): Promise<number> {
  collect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  collect();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
}

/**
 * Watch this process's live memory and the queue's rows while `work`
 * runs: the most memory grew over where it started, and the largest row
 * the queue held.
 */
async function measured<T>(work: () => Promise<T>): Promise<{
  value: T;
  grewBytes: number;
  largestRowBytes: number;
  rowsSeen: number;
}> {
  const base = await live();
  let peak = base;
  let largestRowBytes = 0;
  let rowsSeen = 0;
  let sampling = true;
  const rows = (async () => {
    while (sampling) {
      const row = await sql<{ largest: number | null; rows: number }>`
        SELECT max(octet_length(operation::text) + coalesce(octet_length(response::text), 0))::int AS largest,
               count(*)::int AS rows
        FROM ${sql.id(schema, "remote_operations")}
      `.execute(db);
      largestRowBytes = Math.max(largestRowBytes, row.rows[0]?.largest ?? 0);
      rowsSeen += row.rows[0]?.rows ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();
  const memory = (async () => {
    while (sampling) {
      peak = Math.max(peak, await live());
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  try {
    const value = await work();
    peak = Math.max(peak, await live());
    return {
      value,
      grewBytes: peak - base,
      largestRowBytes,
      rowsSeen,
    };
  } finally {
    sampling = false;
    await Promise.all([rows, memory]);
  }
}

describeIf(
  "bulk bytes move on transfer URLs, never through the queue (ADR 0375)",
  () => {
    let tmpDir: string;
    let local: LocalProcessSandboxProvider;
    let sandboxId: string;
    let transfers: TransfersService;
    let queue: RemoteOperationQueue;
    let remote: SandboxProvider;
    let lease: { executor: string; leaseToken: string };
    let stopExecutor: () => Promise<void>;
    /** Every operation the executor took, as JSON bytes. */
    const taken: Array<{ kind: string; bytes: number }> = [];

    const run = (command: string, cwd = "/workspace/project") =>
      local.executeCommand(sandboxId, command, { cwd, timeout: 300 });

    beforeAll(async () => {
      await migrateToLatest({ db, schema });
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bulk-transfers-"));
      local = new LocalProcessSandboxProvider({
        root: path.join(tmpDir, "machine"),
      });
      sandboxId = (await local.createSandbox({})).providerId;
      await local.executeCommand(sandboxId, "mkdir -p project .work-session", {
        cwd: "/workspace",
      });
      transfers = new TransfersService({
        db,
        secret: "transfers-test-secret-of-thirty-two-bytes",
        url: ({ transferId }) =>
          `https://work.example.test/api/transfers/${transferId}`,
      });
      queue = new RemoteOperationQueue(db, { transfers });
      lease = {
        executor: nodeExecutor(crypto.randomUUID()),
        leaseToken: crypto.randomUUID(),
      };
      const keys = generateExecutorKeyPair();
      await registerExecutorKey({
        db,
        executor: lease.executor,
        publicKey: keys.publicKey,
      });
      remote = queue.provider({
        ...lease,
        leaseHeld: async (token) => token === lease.leaseToken,
        label: "The worker",
        workspaceRoot: local.workspaceRoot,
        processes: false,
      });
      // The machine: it takes each operation, runs it on its own sandbox,
      // and makes each transfer's request itself.
      const machine = async (operation: RemoteOperation): Promise<unknown> => {
        switch (operation.kind) {
          case "execute":
            return local.executeCommand(
              operation.sandboxId,
              operation.command,
              operation.options,
            );
          case "upload":
          case "download":
          case "file.read":
          case "file.write":
            return executeFileOperation({
              provider: local,
              operation,
              fetch: transferFetch(transfers),
            });
          default:
            throw new Error(`The test machine runs no '${operation.kind}'`);
        }
      };
      const stopping = new AbortController();
      const working = (async () => {
        while (!stopping.signal.aborted) {
          const jobs = await queue.poll({
            ...lease,
            pollId: crypto.randomUUID(),
            max: 4,
            waitMs: 500,
            signal: stopping.signal,
            leaseHeld: async () => true,
          });
          for (const job of jobs) {
            const operation = openRemoteOperation({
              operationId: job.id,
              executor: lease.executor,
              envelope: job.operation,
              privateKeys: [keys.privateKey],
            });
            taken.push({
              kind: operation.kind,
              bytes: Buffer.byteLength(JSON.stringify(operation)),
            });
            void machine(operation)
              .then(
                (response) => ({ response }),
                (error: unknown) => ({
                  error: error instanceof Error ? error.message : String(error),
                }),
              )
              .then((receipt) =>
                queue
                  .complete({ ...lease, operationId: job.id, ...receipt })
                  // As a runner does: an answer the queue refuses fails the
                  // operation, in the queue's words.
                  .catch((error: unknown) =>
                    queue.complete({
                      ...lease,
                      operationId: job.id,
                      error:
                        error instanceof Error ? error.message : String(error),
                    }),
                  ),
              );
          }
        }
      })();
      stopExecutor = async () => {
        stopping.abort();
        await working;
      };
    }, 120_000);

    afterAll(async () => {
      await stopExecutor?.();
      await local?.destroySandbox(sandboxId).catch(() => {});
      await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(db);
      await db.destroy();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it("a save streams a pack several times the queue's cap out of the sandbox, with bounded memory", async () => {
      const setup = await run(
        [
          "git init -q -b main",
          "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m base",
          // Random bytes do not compress: the pack is the payload's size.
          `head -c ${PAYLOAD_BYTES / 4} /dev/urandom > a.bin`,
          `head -c ${PAYLOAD_BYTES / 4} /dev/urandom > b.bin`,
          `head -c ${PAYLOAD_BYTES / 4} /dev/urandom > c.bin`,
          `head -c ${PAYLOAD_BYTES / 4} /dev/urandom > d.bin`,
        ].join(" && "),
      );
      expect(setup.exitCode).toBe(0);
      taken.length = 0;
      const { value: save, ...seen } = await measured(() =>
        readSandboxSave({
          provider: remote,
          sandboxProviderId: sandboxId,
          projectDir: "/workspace/project",
        }),
      );
      try {
        expect(save.changes.map((change) => change.path).sort()).toEqual([
          "a.bin",
          "b.bin",
          "c.bin",
          "d.bin",
        ]);
        // Every byte arrived and Git checked it as it indexed.
        await save.pack?.assertBlobs({
          oids: save.changes.flatMap((change) =>
            change.kind === "deleted" ? [] : [change.oid],
          ),
          maxBytes: 2 * PAYLOAD_BYTES,
        });
      } finally {
        await save.pack?.dispose();
      }
      expect(taken.map((operation) => operation.kind)).toEqual([
        "execute",
        "file.read",
      ]);
      expect(seen.grewBytes).toBeLessThan(HEAP_BOUND_BYTES);
      expect(seen.rowsSeen).toBeGreaterThan(0);
      expect(seen.largestRowBytes).toBeLessThan(ROW_BOUND_BYTES);
      for (const operation of taken)
        expect(operation.bytes).toBeLessThan(ROW_BOUND_BYTES);
    }, 300_000);

    it("a restore writes a seed pack several times the queue's cap into the sandbox, with bounded memory", async () => {
      // A repository on the control plane whose base holds the payload.
      const repository = path.join(tmpDir, "copy");
      await fs.mkdir(repository);
      const git = (...args: string[]) =>
        execFileAsync("git", ["-C", repository, ...args]);
      await git("init", "-q", "-b", "main");
      const large = crypto.randomBytes(PAYLOAD_BYTES);
      await fs.writeFile(path.join(repository, "large.bin"), large);
      const digest = crypto.createHash("sha256").update(large).digest("hex");
      await git("add", "-A");
      await git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qm",
        "Base",
      );
      const base = (await git("rev-parse", "HEAD")).stdout.trim();
      large.fill(0);
      taken.length = 0;
      const seen = await measured(() =>
        seedSandboxBase({
          provider: remote,
          sandboxId,
          projectDir: "/workspace/restored",
          repoPath: repository,
          base,
        }),
      );
      const restored = await run("sha256sum large.bin", "/workspace/restored");
      expect(restored.result.split(" ")[0]).toBe(digest);
      expect(taken.map((operation) => operation.kind)).toEqual([
        "file.write",
        "execute",
      ]);
      expect(seen.grewBytes).toBeLessThan(HEAP_BOUND_BYTES);
      expect(seen.largestRowBytes).toBeLessThan(ROW_BOUND_BYTES);
    }, 300_000);

    it("an upload sends a file set several times the queue's cap, streamed from the caller's files", async () => {
      const files: Record<string, string> = {};
      for (let index = 0; index < PAYLOAD_BYTES / MIB; index++)
        files[`set/${index}.txt`] = crypto
          .randomBytes((3 * MIB) / 4)
          .toString("base64");
      taken.length = 0;
      // What the caller already holds is where memory starts.
      const seen = await measured(() =>
        remote.uploadFiles(sandboxId, files, "/workspace/uploaded"),
      );
      const listed = await run(
        "ls set | wc -l && cat set/7.txt | sha256sum",
        "/workspace/uploaded",
      );
      const [count, hash] = listed.result.trim().split("\n");
      expect(Number(count)).toBe(PAYLOAD_BYTES / MIB);
      expect(hash?.split(" ")[0]).toBe(
        crypto
          .createHash("sha256")
          .update(files["set/7.txt"] ?? "")
          .digest("hex"),
      );
      expect(taken.map((operation) => operation.kind)).toEqual(["upload"]);
      expect(seen.grewBytes).toBeLessThan(HEAP_BOUND_BYTES);
      expect(seen.largestRowBytes).toBeLessThan(ROW_BOUND_BYTES);
    }, 300_000);

    it("a download brings a file several times the queue's cap back whole, up to what a caller may hold", async () => {
      // 16 MiB of text, as a preview's largest response is.
      const made = await run(
        `head -c ${12 * MIB} /dev/urandom | base64 > big.txt && sha256sum big.txt`,
        "/workspace",
      );
      taken.length = 0;
      const seen = await measured(async () => {
        const text = await remote.downloadFile(sandboxId, "/workspace/big.txt");
        return crypto.createHash("sha256").update(text).digest("hex");
      });
      expect(seen.value).toBe(made.result.split(" ")[0]);
      expect(taken.map((operation) => operation.kind)).toEqual(["download"]);
      expect(seen.largestRowBytes).toBeLessThan(ROW_BOUND_BYTES);
    }, 300_000);

    it("a download of a 400 MB file brings back what was asked for, and the server holds no more", async () => {
      await run(
        `head -c ${400 * 1000 * 1000} /dev/zero | tr '\\0' 'x' > huge.log`,
        "/workspace",
      );
      // Its start, as an agent reading a log asks for it.
      const start = await measured(() =>
        remote.downloadFile(sandboxId, "/workspace/huge.log", {
          maxBytes: 400 * 1024,
        }),
      );
      expect(start.grewBytes).toBeLessThan(HEAP_BOUND_BYTES);
      expect(start.value).toBe("x".repeat(400 * 1024));
      // A caller that asks for more than any caller may hold gets that most.
      const asked = await remote.downloadFile(
        sandboxId,
        "/workspace/huge.log",
        { maxBytes: 100 * MIB },
      );
      expect(asked.length).toBe(FILE_DOWNLOAD_MAX_BYTES);
      // All of it: refused once it passed what a caller may hold whole,
      // having held no more than that.
      const whole = await measured(() =>
        remote
          .downloadFile(sandboxId, "/workspace/huge.log")
          .catch((error: unknown) => error),
      );
      expect(whole.value).toBeInstanceOf(FileTooLargeError);
      expect(whole.grewBytes).toBeLessThan(3 * FILE_DOWNLOAD_MAX_BYTES);
      await run("rm -f huge.log", "/workspace");
    }, 300_000);

    describe("a transfer's authority", () => {
      /** A download the machine has taken, and its transfer. */
      const taking = async () => {
        const own = new RemoteOperationQueue(db, { transfers });
        const executor = nodeExecutor(crypto.randomUUID());
        const leaseToken = crypto.randomUUID();
        const keys = generateExecutorKeyPair();
        await registerExecutorKey({ db, executor, publicKey: keys.publicKey });
        const downloading = own
          .provider({
            executor,
            leaseToken,
            leaseHeld: async () => true,
            label: "The worker",
            workspaceRoot: "/workspace",
            processes: false,
          })
          .downloadFile("sandbox-1", "/workspace/file");
        downloading.catch(() => {});
        const [job] = await own.poll({
          executor,
          leaseToken,
          pollId: crypto.randomUUID(),
          waitMs: 5_000,
          leaseHeld: async () => true,
        });
        if (!job) throw new Error("No operation");
        const operation = openRemoteOperation({
          operationId: job.id,
          executor,
          envelope: job.operation,
          privateKeys: [keys.privateKey],
        });
        if (operation.kind !== "download") throw new Error("Not a download");
        const token =
          operation.to.headers?.authorization?.replace("Bearer ", "") ?? "";
        return {
          executor,
          leaseToken,
          jobId: job.id,
          transferId: operation.to.id,
          key: operation.to.key,
          token,
          downloading,
        };
      };
      const bytes = async function* (text: string) {
        yield Buffer.from(text);
      };
      /** `text` as a machine sends it: sealed with the transfer's key. */
      const sealed = (
        transfer: { transferId: string; key: string },
        text: string,
      ) =>
        sealTransfer({
          key: transfer.key,
          transferId: transfer.transferId,
          direction: "upload",
          plaintext: bytes(text),
        });

      it("is used once, by its own token, in its own direction", async () => {
        const one = await taking();
        await expect(
          transfers.receive({
            transferId: one.transferId,
            token: "not-its-token",
            body: bytes("x"),
          }),
        ).rejects.toBeInstanceOf(TransferRefusedError);
        await expect(
          transfers.send({ transferId: one.transferId, token: one.token }),
        ).rejects.toBeInstanceOf(TransferRefusedError);
        const passed = await transfers.receive({
          transferId: one.transferId,
          token: one.token,
          body: sealed(one, "the file"),
        });
        expect(passed.sizeBytes).toBe(8);
        // Used up: a second request with the same URL and token is refused.
        await expect(
          transfers.receive({
            transferId: one.transferId,
            token: one.token,
            body: bytes("again"),
          }),
        ).rejects.toBeInstanceOf(TransferRefusedError);
      });

      it("is refused once it expired", async () => {
        const one = await taking();
        await db
          .updateTable("transfers")
          .set({ expires_at: sql<Date>`now() - interval '1 second'` })
          .where("id", "=", one.transferId)
          .execute();
        await expect(
          transfers.receive({
            transferId: one.transferId,
            token: one.token,
            body: bytes("late"),
          }),
        ).rejects.toBeInstanceOf(TransferRefusedError);
      });

      it("is refused once its machine's lease moved on, or for another machine's operation", async () => {
        const one = await taking();
        await db.transaction().execute((transaction) =>
          RemoteOperationQueue.failLease({
            transaction,
            executor: one.executor,
            leaseToken: one.leaseToken,
          }),
        );
        await expect(
          transfers.receive({
            transferId: one.transferId,
            token: one.token,
            body: bytes("stale"),
          }),
        ).rejects.toBeInstanceOf(TransferRefusedError);
        // Bound to another machine's running operation, it is refused too:
        // a transfer serves the machine and lease its operation was sent to.
        const two = await taking();
        await db
          .updateTable("transfers")
          .set({ executor: nodeExecutor(crypto.randomUUID()) })
          .where("id", "=", two.transferId)
          .execute();
        await expect(
          transfers.receive({
            transferId: two.transferId,
            token: two.token,
            body: bytes("elsewhere"),
          }),
        ).rejects.toBeInstanceOf(TransferRefusedError);
      });

      it("is refused before its operation is queued: its token alone opens nothing", async () => {
        const held = await transfers.upload({ maxBytes: 16, minutes: 5 });
        const token =
          held.transfer.headers?.authorization?.replace("Bearer ", "") ?? "";
        await expect(
          transfers.receive({
            transferId: held.transfer.id,
            token,
            body: bytes("early"),
          }),
        ).rejects.toBeInstanceOf(TransferRefusedError);
        await held.close();
      });

      it("sends another replica's transfer back, using nothing up", async () => {
        const one = await taking();
        const elsewhere = new TransfersService({
          db,
          secret: "transfers-test-secret-of-thirty-two-bytes",
          url: ({ transferId }) => `https://other.example.test/${transferId}`,
        });
        await expect(
          elsewhere.receive({
            transferId: one.transferId,
            token: one.token,
            body: bytes("misdirected"),
          }),
        ).rejects.toBeInstanceOf(TransferMisdirectedError);
        // Its holder still takes it.
        const passed = await transfers.receive({
          transferId: one.transferId,
          token: one.token,
          body: sealed(one, "held"),
        });
        expect(passed.sizeBytes).toBe(4);
      });

      it("needs a secret as strong as the keys it derives", () => {
        expect(
          () =>
            new TransfersService({
              db,
              secret: "too-short",
              url: ({ transferId }) => `https://a.example.test/${transferId}`,
            }),
        ).toThrow("at least 32 bytes");
      });

      it("is swept by the queue once nobody finished it in its time", async () => {
        const held = await transfers.upload({ maxBytes: 16, minutes: 5 });
        await db
          .updateTable("transfers")
          .set({ expires_at: sql<Date>`now() - interval '2 hours'` })
          .where("id", "=", held.transfer.id)
          .execute();
        await queue.sweep();
        expect(
          await db
            .selectFrom("transfers")
            .select("id")
            .where("id", "=", held.transfer.id)
            .execute(),
        ).toEqual([]);
        await held.close();
      });

      it("answers a transfer whose replica is gone as refused, not sent elsewhere", async () => {
        // Two replicas, each a worker node whose lease says it lives.
        const nodes = new WorkerNodesService(db);
        const node = async () =>
          (
            await nodes.register({
              tenantId: crypto.randomUUID(),
              authorityId: "bulk-transfers",
              descriptor: {
                id: `replica-${crypto.randomUUID()}`,
                label: "Replica",
                trust: "managed",
                isolation: "sandbox",
                workloads: ["agent"],
                agentTopologies: ["controller"],
                capabilities: [],
                resources: {},
              },
            })
          ).id;
        const [first, second] = [await node(), await node()];
        const holding = new TransfersService({
          db,
          secret: "transfers-test-secret-of-thirty-two-bytes",
          url: ({ transferId }) => `https://a.example.test/${transferId}`,
          node: first,
        });
        const asked = new TransfersService({
          db,
          secret: "transfers-test-secret-of-thirty-two-bytes",
          url: ({ transferId }) => `https://b.example.test/${transferId}`,
          node: second,
        });
        const held = await holding.upload({ maxBytes: 16, minutes: 5 });
        const token =
          held.transfer.headers?.authorization?.replace("Bearer ", "") ?? "";
        const request = (withToken = token) =>
          asked.receive({
            transferId: held.transfer.id,
            token: withToken,
            body: bytes("x"),
          });
        // A wrong token is refused alike, and learns nothing of its holder.
        await expect(request("not-its-token")).rejects.toBeInstanceOf(
          TransferRefusedError,
        );
        // While the holder lives, the machine is sent to look for it.
        await expect(request()).rejects.toBeInstanceOf(
          TransferMisdirectedError,
        );
        const lapsed = (seconds: number) =>
          db
            .updateTable("worker_nodes")
            .set({
              lease_expires_at: sql<Date>`now() - make_interval(secs => ${seconds})`,
            })
            .where("id", "=", first)
            .execute();
        // A renewal a few seconds late is not a replica gone.
        await lapsed(5);
        await expect(request()).rejects.toBeInstanceOf(
          TransferMisdirectedError,
        );
        // Its lease lapsed a renewal ago: refused at once, so the machine
        // stops.
        await lapsed(60);
        await expect(request()).rejects.toThrow(/held this transfer is gone/);
        await held.close();
      });

      it("never carries a body in the clear, and opens only its own transfer's frames", async () => {
        const secret = "STRIPE_KEY=sk_test_never_in_the_clear";
        const own = new RemoteOperationQueue(db, { transfers });
        const executor = nodeExecutor(crypto.randomUUID());
        const leaseToken = crypto.randomUUID();
        const keys = generateExecutorKeyPair();
        await registerExecutorKey({ db, executor, publicKey: keys.publicKey });
        const uploading = own
          .provider({
            executor,
            leaseToken,
            leaseHeld: async () => true,
            label: "The worker",
            workspaceRoot: "/workspace",
            processes: false,
          })
          .uploadFiles("sandbox-1", { ".env": secret }, "/workspace/app");
        uploading.catch(() => {});
        const [job] = await own.poll({
          executor,
          leaseToken,
          pollId: crypto.randomUUID(),
          waitMs: 5_000,
          leaseHeld: async () => true,
        });
        if (!job) throw new Error("No operation");
        const operation = openRemoteOperation({
          operationId: job.id,
          executor,
          envelope: job.operation,
          privateKeys: [keys.privateKey],
        });
        if (operation.kind !== "upload") throw new Error("Not an upload");
        const token =
          operation.from.headers?.authorization?.replace("Bearer ", "") ?? "";
        const body = await transfers.send({
          transferId: operation.from.id,
          token,
        });
        const wire: Uint8Array[] = [];
        for await (const chunk of body ?? []) wire.push(chunk);
        const onTheWire = Buffer.concat(wire);
        // What an observer of a plain-HTTP link sees: not the file.
        expect(onTheWire.includes(Buffer.from("sk_test_never"))).toBe(false);
        expect(onTheWire.includes(Buffer.from(".env"))).toBe(false);
        // The machine, holding the key its sealed operation carried, opens it.
        const opened: Uint8Array[] = [];
        for await (const chunk of openTransfer({
          key: operation.from.key,
          transferId: operation.from.id,
          direction: "download",
          sealed: (async function* () {
            yield onTheWire;
          })(),
        }))
          opened.push(chunk);
        expect(Buffer.concat(opened).includes(Buffer.from(secret))).toBe(true);
        // A frame changed on the way does not open.
        const tampered = Buffer.from(onTheWire);
        tampered[10] = (tampered[10] ?? 0) ^ 1;
        await expect(
          (async () => {
            for await (const _ of openTransfer({
              key: operation.from.key,
              transferId: operation.from.id,
              direction: "download",
              sealed: (async function* () {
                yield tampered;
              })(),
            }));
          })(),
        ).rejects.toBeInstanceOf(TransferSealError);
        // Nor does one cut short.
        await expect(
          (async () => {
            for await (const _ of openTransfer({
              key: operation.from.key,
              transferId: operation.from.id,
              direction: "download",
              sealed: (async function* () {
                yield onTheWire.subarray(0, onTheWire.length - 20);
              })(),
            }));
          })(),
        ).rejects.toBeInstanceOf(TransferSealError);
        await own.complete({
          executor,
          leaseToken,
          operationId: job.id,
          response: null,
        });
        await uploading;
        // On the way in, a body sealed for another transfer is refused, and
        // so is a tampered one: nothing reaches the waiting controller.
        const one = await taking();
        const two = await taking();
        await expect(
          transfers.receive({
            transferId: one.transferId,
            token: one.token,
            body: sealed(two, "spliced"),
          }),
        ).rejects.toBeInstanceOf(TransferSealError);
        const three = await taking();
        const frames: Uint8Array[] = [];
        for await (const frame of sealed(three, "tampered")) frames.push(frame);
        const changed = Buffer.concat(frames);
        changed[6] = (changed[6] ?? 0) ^ 1;
        await expect(
          transfers.receive({
            transferId: three.transferId,
            token: three.token,
            body: (async function* () {
              yield changed;
            })(),
          }),
        ).rejects.toBeInstanceOf(TransferSealError);
      });
    });
  },
);
