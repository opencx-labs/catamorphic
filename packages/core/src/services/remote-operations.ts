import { type KeyObject, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import type { DB } from "@catamorphic/db";
import { getTracer, type SpanAttributes, withSpan } from "@catamorphic/otel";
import {
  countedStream,
  ExecutorPublicKeySchema,
  fileDigest,
  fileSetStream,
  generateExecutorKeyPair,
  openOperation,
  PROCESS_SIGNALS,
  redactUrlCredentials,
  SANDBOX_CAPABILITIES,
  SANDBOX_LOOKUP_KEYS,
  SANDBOX_VOLUME_KEY_PATTERN,
  type SandboxCapability,
  type SandboxesByLabel,
  type SandboxLabel,
  type SandboxProcessProvider,
  type SandboxProvider,
  SealedOperationOpenError,
  SealedOperationSchema,
  type SignInHarness,
  sealOperation,
  type VolumeArchive,
} from "@catamorphic/sandbox";
import type { Span } from "@opentelemetry/api";
import { type Kysely, sql, type Transaction } from "kysely";
import { z } from "zod";
import {
  jsonColumn,
  storableJson,
  toJson,
  withoutNul,
} from "./run-coordinator.js";
import {
  type HeldUpload,
  TransfersService,
  transfersCarried,
} from "./transfers.js";
import { type Wakeup, WorkWakeups } from "./work-wakeups.js";

const tracer = getTracer("@catamorphic/core");

const stringMap = z.record(z.string(), z.string());
/** Where in a sandbox that runs commands apart an operation happens (ADR 0332). */
const sideSchema = z.enum(["agent", "commands"]);
/** A harness a member signs in to on a machine (ADR 0342). */
const signInHarnessSchema = z.enum([
  "claude-code",
  "codex",
]) satisfies z.ZodType<SignInHarness>;
/**
 * Where a machine streams bytes to or from (ADRs 0360, 0375): one request
 * to a one-time URL, bound to the operation that carries it.
 */
const transferSchema = z.object({
  id: z.string().uuid(),
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  url: z.string().url(),
  headers: stringMap.optional(),
});

/** The sha256 and length of the bytes a transfer moves. */
const volumeArchiveSchema = z.object({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
});

const egressSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("open") }),
  z.object({
    mode: z.literal("allowlist"),
    allow: z.array(z.string()).readonly(),
  }),
]);
const imageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("oci"), reference: z.string() }),
  z.object({
    kind: z.literal("dockerfile"),
    path: z.string(),
    content: z.string().max(64 * 1024),
    digest: z.string(),
  }),
]);

export const RemoteOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("create"),
    options: z.object({
      resources: z
        .object({
          cpuMillis: z.number().int().positive().optional(),
          memoryMb: z.number().int().positive().optional(),
          storageMb: z.number().int().positive().optional(),
          gpu: z.boolean().optional(),
        })
        .optional(),
      snapshotName: z.string().optional(),
      image: imageSchema.optional(),
      containers: z.boolean().optional(),
      egress: egressSchema.optional(),
      language: z.string().optional(),
      envVars: stringMap.optional(),
      autoStopInterval: z.number().optional(),
      labels: stringMap.optional(),
      // Members' sign-ins the executor mounts from its own disk (ADR 0199).
      signIns: z
        .array(
          z.object({
            harness: signInHarnessSchema,
            member: z.string().min(1),
          }),
        )
        .readonly()
        .optional(),
      // A sandbox for Work's own commands, cut off from every network (ADR
      // 0334); only executors that advertise `caches` are asked for one.
      internal: z.boolean().optional(),
      // Directories the executor keeps across sandboxes (ADR 0208), and
      // cache generations it mounts read only (ADR 0334). Only executors
      // that advertise `caches` are handed a read-only one.
      volumes: z
        .array(
          z.object({
            key: z.string().regex(SANDBOX_VOLUME_KEY_PATTERN),
            path: z.string().min(1).max(1024),
            exclusive: z.boolean().optional(),
            sizeMb: z.number().int().positive().optional(),
            temporary: z.boolean().optional(),
            readOnly: z.boolean().optional(),
            retire: z
              .array(z.string().regex(SANDBOX_VOLUME_KEY_PATTERN))
              .max(100)
              .readonly()
              .optional(),
          }),
        )
        .readonly()
        .optional(),
      // An agent's commands apart from it (ADR 0332): only to executors
      // offering `commands.separate`.
      separateCommands: z
        .object({
          shared: z.array(z.string().min(1).max(1024)).min(1).max(4).readonly(),
          envFiles: z
            .array(z.string().min(1).max(1024))
            .max(8)
            .readonly()
            .optional(),
          agentResources: z
            .object({
              cpuMillis: z.number().int().positive().optional(),
              memoryMb: z.number().int().positive().optional(),
            })
            .optional(),
        })
        .optional(),
    }),
  }),
  z.object({
    kind: z.enum(["start", "stop", "destroy", "status"]),
    sandboxId: z.string(),
  }),
  z.object({
    kind: z.literal("execute"),
    sandboxId: z.string(),
    command: z.string(),
    options: z
      .object({
        side: sideSchema.optional(),
        cwd: z.string().optional(),
        timeout: z.number().optional(),
        env: stringMap.optional(),
      })
      .optional(),
  }),
  // Files move by one-time URL, never in an operation (ADR 0375): the
  // operation names the transfer and what its bytes hash to. An upload is
  // a set of files (`fileSetStream`) placed under `basePath`; a download
  // one file the provider reads as text. The machine checks what it
  // received against `content`, and answers what it sent.
  z.object({
    kind: z.literal("upload"),
    sandboxId: z.string(),
    basePath: z.string(),
    side: sideSchema.optional(),
    from: transferSchema,
    content: volumeArchiveSchema,
  }),
  z.object({
    kind: z.literal("download"),
    sandboxId: z.string(),
    path: z.string(),
    side: sideSchema.optional(),
    /** The machine sends at most this many bytes of the file's start. */
    maxBytes: z.number().int().positive(),
    /** The file may grow while it is read (a log). */
    growing: z.boolean().optional(),
    to: transferSchema,
  }),
  // One file's bytes as they are (ADR 0375): a save's pack out, a
  // session's seed pack in.
  z.object({
    kind: z.literal("file.read"),
    sandboxId: z.string(),
    cwd: z.string(),
    path: z.string().min(1),
    side: sideSchema.optional(),
    to: transferSchema,
  }),
  z.object({
    kind: z.literal("file.write"),
    sandboxId: z.string(),
    cwd: z.string(),
    path: z.string().min(1),
    side: sideSchema.optional(),
    from: transferSchema,
    content: volumeArchiveSchema,
  }),
  z.object({
    kind: z.literal("clone"),
    sandboxId: z.string(),
    url: z.string(),
    path: z.string(),
    options: z
      .object({
        branch: z.string().optional(),
        commitId: z.string().optional(),
        username: z.string().optional(),
        password: z.string().optional(),
      })
      .optional(),
  }),
  z.object({
    kind: z.literal("checkout"),
    sandboxId: z.string(),
    path: z.string(),
    ref: z.string(),
  }),
  // A setup's network (ADR 0257): sent only to executors that offer
  // `network.setup`. The executor narrows at `until` by itself, and refuses
  // a widening whose id a narrowing already ended.
  z.object({
    kind: z.literal("egress.widen"),
    sandboxId: z.string(),
    egress: egressSchema,
    id: z.string().min(1).max(200),
    until: z.string().datetime(),
  }),
  z.object({
    kind: z.literal("egress.narrow"),
    sandboxId: z.string(),
    id: z.string().min(1).max(200),
  }),
  // A cache generation's archive (ADR 0360): sent only to executors that
  // offer `caches.archive`. The executor streams it itself, to or from the
  // one URL it is handed, and answers what it sent or received.
  z.object({
    kind: z.literal("volume.save"),
    key: z.string().min(1).max(255),
    to: transferSchema,
  }),
  z.object({
    kind: z.literal("volume.restore"),
    key: z.string().min(1).max(255),
    from: transferSchema,
  }),
  // Which sandboxes carry one label (ADR 0373): sent only to executors that
  // offer `sandboxes.byLabel`. Answering `none` closes the label there.
  z.object({
    kind: z.literal("sandbox.byLabel"),
    // Only a label naming one sandbox's maker: closing a shared one would
    // refuse every create on the machine.
    key: z.enum(SANDBOX_LOOKUP_KEYS),
    value: z.string().min(1).max(500),
  }),
  // Background processes (ADR 0174): short request/response operations; a
  // follower reads again from the cursor the last read returned.
  z.object({
    kind: z.literal("process.start"),
    sandboxId: z.string(),
    side: sideSchema.optional(),
    command: z.string(),
    cwd: z.string().optional(),
    env: stringMap.optional(),
    name: z.string().optional(),
    stdin: z.boolean().optional(),
  }),
  // A stdio harness in the sandbox (ADR 0180): input arrives in writes.
  z.object({
    kind: z.literal("process.write"),
    sandboxId: z.string(),
    processId: z.string(),
    data: z.string(),
    end: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("process.read"),
    sandboxId: z.string(),
    processId: z.string(),
    cursor: z.number().int().nonnegative().optional(),
    maxBytes: z.number().int().positive().optional(),
    waitMs: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("process.signal"),
    sandboxId: z.string(),
    processId: z.string(),
    signal: z.enum(PROCESS_SIGNALS),
  }),
  z.object({
    kind: z.literal("process.list"),
    sandboxId: z.string(),
  }),
  // A pooled machine returns to its pool (ADR 0205): the executor destroys
  // every sandbox it holds and deletes members' volumes and sign-ins.
  z.object({ kind: z.literal("machine.reset") }),
  // A member signs in to Claude Code or Codex on their machine from the
  // app (ADRs 0213, 0342): the executor runs the harness's own login and
  // answers with its link (and Codex's one-time code), takes the code a
  // login waits for, then answers with how it ended.
  z.object({
    kind: z.literal("machine.harnessSignIn"),
    request: z.discriminatedUnion("action", [
      z.object({
        action: z.literal("begin"),
        harness: signInHarnessSchema,
        member: z.string().min(1),
        // What a turn in the Environment the sign-in is for runs (ADR
        // 0363): a machine whose sandboxes run images makes the login in
        // a sandbox of this image, with this network.
        sandbox: z
          .object({
            image: imageSchema.optional(),
            egress: egressSchema.optional(),
          })
          .optional(),
      }),
      z.object({
        action: z.literal("status"),
        harness: signInHarnessSchema,
        member: z.string().min(1),
        attempt: z.string().uuid(),
      }),
      z.object({
        action: z.literal("cancel"),
        harness: signInHarnessSchema,
        member: z.string().min(1),
        attempt: z.string().uuid(),
      }),
      // The code a member copied from their browser, sealed like every
      // operation (ADR 0207); its receipt never repeats it.
      z.object({
        action: z.literal("input"),
        harness: signInHarnessSchema,
        member: z.string().min(1),
        attempt: z.string().uuid(),
        text: z.string().min(1).max(4096),
      }),
      z.object({
        action: z.literal("signOut"),
        harness: signInHarnessSchema,
        member: z.string().min(1),
      }),
    ]),
  }),
]);
export type RemoteOperation = z.infer<typeof RemoteOperationSchema>;
/** An executor's answer to `sandbox.byLabel` (ADR 0373). */
const sandboxesByLabelSchema: z.ZodType<SandboxesByLabel> =
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("sandboxes"),
      sandboxIds: z.array(z.string().min(1)).min(1),
    }),
    z.object({ kind: z.literal("creating") }),
    z.object({ kind: z.literal("none") }),
  ]);

const statusSchema = z.enum([
  "creating",
  "started",
  "stopped",
  "archived",
  "error",
]);
const handleSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  sandboxType: z.enum(["dev", "execution"]),
  status: statusSchema,
  // Read-only cache generations the executor did not have (ADR 0334).
  skippedVolumes: z
    .array(z.string().regex(SANDBOX_VOLUME_KEY_PATTERN))
    .optional(),
});

const processSchema = z.object({
  processId: z.string(),
  sandboxId: z.string(),
  command: z.string(),
  name: z.string().optional(),
  cwd: z.string(),
  status: z.enum(["running", "exited"]),
  exitCode: z.number().nullable(),
  signal: z.enum(PROCESS_SIGNALS).nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  outputBytes: z.number(),
});
const processOutputSchema = z.object({
  processId: z.string(),
  chunk: z.string(),
  cursor: z.number(),
  nextCursor: z.number(),
  more: z.boolean(),
  outputBytes: z.number(),
  status: z.enum(["running", "exited"]),
  exitCode: z.number().nullable(),
  signal: z.enum(PROCESS_SIGNALS).nullable(),
});

export const RemoteOperationResultSchema = z.union([
  z.null(),
  z.string(),
  handleSchema,
  z.object({ exitCode: z.number(), result: z.string() }),
  processSchema,
  processOutputSchema,
  z.array(processSchema),
]);

/**
 * The most one operation, or one receipt, may hold: its JSON in bytes,
 * before it is sealed (ADRs 0366, 0375). The queue carries control
 * messages only: anything sized by a repository, a file set or a build
 * moves on a one-time transfer URL, so a row is a few kilobytes, written,
 * rewritten and deleted once per operation. The largest legitimate message
 * is a piece of a process's input or output: at most
 * {@link REMOTE_PROCESS_CHUNK_BYTES} of text, which JSON may grow sixfold
 * where it escapes control characters (768 KiB). Next is a `create` with a
 * 64 KiB Dockerfile and an Environment's variables. A command's output is
 * trimmed to fit, keeping its end. 1 MiB holds the largest of those and
 * refuses the rest.
 */
export const REMOTE_OPERATION_MAX_BYTES = 1024 * 1024;

/**
 * The most of a process's input one operation writes, and of its output
 * one read returns, on a remote machine (ADR 0375): the forwarding
 * provider splits larger writes and asks for no larger reads, so either
 * fits {@link REMOTE_OPERATION_MAX_BYTES} however its text escapes.
 */
export const REMOTE_PROCESS_CHUNK_BYTES = 128 * 1024;

/** The most one file read from a sandbox may stream (ADR 0375). */
const FILE_READ_MAX_BYTES = 4 * 1024 * 1024 * 1024;
/**
 * The most a downloaded file may be when its caller asks for all of it
 * (ADR 0375): a caller holds it as one string. A preview's response is the
 * largest that needs it whole, 16 MiB as base64. A caller that keeps only a
 * part (an agent reading a log) asks for that part with `maxBytes`.
 */
export const FILE_DOWNLOAD_MAX_BYTES = 24 * 1024 * 1024;
/** How long a file's transfer may take, and its operation. */
const FILE_TRANSFER_TIMEOUT_MS = 30 * 60_000;

/**
 * An operation, or the receipt of one, is larger than the queue carries
 * ({@link REMOTE_OPERATION_MAX_BYTES}). Nothing was queued or recorded:
 * the caller sends less at once.
 */
export class RemoteOperationTooLargeError extends Error {
  readonly kind: string;
  readonly bytes: number;
  readonly what: "operation" | "receipt";

  constructor(args: {
    kind: string;
    bytes: number;
    what: "operation" | "receipt";
  }) {
    super(
      `The ${args.what} of a '${args.kind}' operation is ${args.bytes} bytes; the queue carries at most ${REMOTE_OPERATION_MAX_BYTES} in one ${args.what}. Bulk bytes move by transfer URL.`,
    );
    this.name = "RemoteOperationTooLargeError";
    this.kind = args.kind;
    this.bytes = args.bytes;
    this.what = args.what;
  }

  /** The error a receipt's text names, when an executor reported one. */
  static from(text: string): RemoteOperationTooLargeError | undefined {
    const match =
      /The (operation|receipt) of a '([^']+)' operation is (\d+) bytes; the queue carries at most/.exec(
        text,
      );
    const what = match?.[1];
    const kind = match?.[2];
    if ((what !== "operation" && what !== "receipt") || !kind) return undefined;
    return new RemoteOperationTooLargeError({
      kind,
      bytes: Number(match?.[3]),
      what,
    });
  }
}

/** A receipt's response as JSON, in bytes. */
function receiptBytes(response: unknown): number {
  return Buffer.byteLength(JSON.stringify(response ?? null));
}

/** Whether the queue carries a receipt's response. */
function receiptCarried(response: unknown): boolean {
  return receiptBytes(response) <= REMOTE_OPERATION_MAX_BYTES;
}

/**
 * Refuse a receipt's response the queue would not carry: for an executor
 * to ask before it sends one, and for the queue before it records one.
 */
export function assertReceiptCarried(args: {
  kind: string;
  response: unknown;
}): void {
  const bytes = receiptBytes(args.response);
  if (bytes > REMOTE_OPERATION_MAX_BYTES)
    throw new RemoteOperationTooLargeError({
      kind: args.kind,
      bytes,
      what: "receipt",
    });
}

/** A command's exit status and what it printed. */
interface CommandResult {
  exitCode: number;
  result: string;
}

/** Whether a response is a command's result. */
export function isCommandResult(value: unknown): value is CommandResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "exitCode" in value &&
    typeof value.exitCode === "number" &&
    "result" in value &&
    typeof value.result === "string"
  );
}

/**
 * A command's result as one receipt carries it (ADR 0366). The command
 * ran: failing its operation for the size of what it printed would have
 * its caller treat it as not run, and perhaps run it again. So output past
 * what a receipt holds is trimmed instead, keeping its end, where a
 * command says how it went, and saying at its start how much was left out.
 * Output is measured as the JSON it travels as: escapes and control
 * characters take several bytes each.
 */
export function fitCommandResult(response: CommandResult): CommandResult {
  const bytes = (result: string) =>
    Buffer.byteLength(JSON.stringify({ exitCode: response.exitCode, result }));
  const whole = response.result;
  if (bytes(whole) <= REMOTE_OPERATION_MAX_BYTES) return response;
  for (let keep = whole.length; ; ) {
    // Never from the middle of a character.
    const from =
      keep < whole.length &&
      (whole.charCodeAt(whole.length - keep) & 0xfc00) === 0xdc00
        ? whole.length - keep + 1
        : whole.length - keep;
    const result = `[Work left out the first ${from} characters of this output: one result carries at most ${REMOTE_OPERATION_MAX_BYTES} bytes]\n${whole.slice(from)}`;
    const size = bytes(result);
    if (size <= REMOTE_OPERATION_MAX_BYTES)
      return { exitCode: response.exitCode, result };
    // As much of the end as fits, by how dense its escapes proved to be.
    keep = Math.floor(
      keep * Math.min(0.95, (REMOTE_OPERATION_MAX_BYTES - 4096) / size),
    );
  }
}

/**
 * An operation as the queue stores and delivers it (ADR 0207): its kind in
 * the clear, everything else sealed to its executor's key. Postgres, its
 * log and its backups never see the operation itself.
 */
export const SealedRemoteOperationSchema = z.strictObject({
  kind: z.string().min(1),
  sealed: SealedOperationSchema,
});
export type SealedRemoteOperation = z.infer<typeof SealedRemoteOperationSchema>;

/**
 * What a sealed operation is bound to: its row, its executor, and its kind.
 * An operation moved to another row or executor, or relabeled, never opens.
 */
function operationAad(args: {
  operationId: string;
  executor: string;
  kind: string;
}): string {
  return JSON.stringify([args.operationId, args.executor, args.kind]);
}

/**
 * Controller side: seal one operation to its executor's public key. One
 * larger than the queue carries is refused before anything is sealed
 * ({@link RemoteOperationTooLargeError}).
 */
export function sealRemoteOperation(args: {
  operationId: string;
  executor: string;
  operation: RemoteOperation;
  publicKey: string;
}): SealedRemoteOperation {
  const plaintext = JSON.stringify(args.operation);
  const bytes = Buffer.byteLength(plaintext);
  if (bytes > REMOTE_OPERATION_MAX_BYTES)
    throw new RemoteOperationTooLargeError({
      kind: args.operation.kind,
      bytes,
      what: "operation",
    });
  return {
    kind: args.operation.kind,
    sealed: sealOperation({
      plaintext,
      recipientPublicKey: args.publicKey,
      aad: operationAad({ ...args, kind: args.operation.kind }),
    }),
  };
}

/** What a sealed receipt is bound to: its row and its executor. */
function receiptAad(args: { operationId: string; executor: string }): string {
  return JSON.stringify(["receipt", args.operationId, args.executor]);
}

/**
 * Receipts are sealed too (ADR 0207): the controller waiting for an
 * operation holds, in memory, the private key of a pair made for its answer,
 * and the replica receiving the receipt seals the response to the public key
 * before writing it. A response (a terminal's output, a downloaded file, a
 * setup log) never reaches Postgres in the clear.
 */
const SealedReceiptSchema = z.strictObject({ sealed: SealedOperationSchema });

/** Controller side: the response of a receipt sealed to this wait's key. */
function openReceipt(args: {
  stored: unknown;
  privateKey: string;
  operationId: string;
  executor: string;
}): unknown {
  const { sealed } = SealedReceiptSchema.parse(args.stored);
  return JSON.parse(
    openOperation({
      sealed,
      privateKey: args.privateKey,
      aad: receiptAad(args),
    }),
  );
}

/**
 * Executor side: open an operation sealed to one of `privateKeys`, the
 * current key first (a worker keeps its previous key while operations sealed
 * before a rotation may still arrive). Throws
 * {@link SealedOperationOpenError} when none opens it.
 */
export function openRemoteOperation(args: {
  operationId: string;
  executor: string;
  envelope: unknown;
  privateKeys: readonly (string | KeyObject)[];
}): RemoteOperation {
  const envelope = SealedRemoteOperationSchema.parse(args.envelope);
  const plaintext = openWithAny({
    sealed: envelope.sealed,
    privateKeys: args.privateKeys,
    aad: operationAad({ ...args, kind: envelope.kind }),
  });
  if (plaintext === undefined) throw new SealedOperationOpenError();
  const operation = RemoteOperationSchema.parse(JSON.parse(plaintext));
  if (operation.kind !== envelope.kind) throw new SealedOperationOpenError();
  return operation;
}

function openWithAny(args: {
  sealed: z.infer<typeof SealedOperationSchema>;
  privateKeys: readonly (string | KeyObject)[];
  aad: string;
}): string | undefined {
  for (const privateKey of args.privateKeys) {
    try {
      return openOperation({ ...args, privateKey });
    } catch (error) {
      if (!(error instanceof SealedOperationOpenError)) throw error;
    }
  }
  return undefined;
}

/** A member runner's address in the remote operation queue. */
export function clientExecutor(id: string): string {
  return `client:${id}`;
}

/**
 * Register the public key operations for `executor` are sealed to from now
 * on (ADR 0207). Operations already queued stay sealed to the key they were
 * sealed to. With `ifAbsent`, a key already registered stays. Returns the
 * key registered after the call.
 */
export async function registerExecutorKey(args: {
  db: Kysely<DB>;
  executor: string;
  publicKey: string;
  ifAbsent?: boolean;
}): Promise<string> {
  const publicKey = ExecutorPublicKeySchema.parse(args.publicKey);
  const written = await args.db
    .insertInto("executor_keys")
    .values({ executor: args.executor, public_key: publicKey })
    .onConflict((oc) =>
      args.ifAbsent
        ? oc.column("executor").doNothing()
        : oc.column("executor").doUpdateSet({
            public_key: publicKey,
            registered_at: sql`now()`,
          }),
    )
    .returning("public_key")
    .executeTakeFirst();
  if (written) return written.public_key;
  const registered = await executorKey(args);
  if (!registered)
    throw new Error("This executor's key was removed while it registered");
  return registered;
}

/** The public key operations for `executor` are sealed to, if it has one. */
export async function executorKey(args: {
  db: Kysely<DB>;
  executor: string;
}): Promise<string | undefined> {
  const row = await args.db
    .selectFrom("executor_keys")
    .select("public_key")
    .where("executor", "=", args.executor)
    .executeTakeFirst();
  return row?.public_key;
}

/** Nothing more is sealed to this executor until it registers a key again. */
export async function forgetExecutorKey(args: {
  db: Kysely<DB>;
  executor: string;
}): Promise<void> {
  await args.db
    .deleteFrom("executor_keys")
    .where("executor", "=", args.executor)
    .execute();
}

/**
 * The executor registered no key, so nothing can be sealed to it: it cannot
 * connect, and nothing is queued for it.
 */
export class ExecutorKeyMissingError extends Error {
  constructor(label: string) {
    super(
      `${label} has registered no key to seal its operations to; it receives nothing until it registers one`,
    );
    this.name = "ExecutorKeyMissingError";
  }
}

/** The executor is disconnected; the operation had no effects to repeat. */
export class ExecutorNotConnectedError extends Error {
  constructor(label: string) {
    super(`${label} is not connected right now`);
    this.name = "ExecutorNotConnectedError";
  }
}

/**
 * Local wakeups (ADR 0207): a replica that queues an operation wakes its own
 * polls waiting for that executor at once, and one that records a receipt
 * wakes its own controller waiting for that operation. They are this
 * process's {@link WorkWakeups}, keyed by executor and by operation: a
 * wakeup is only a hint, whoever wakes reads Postgres again, and every
 * waiter still polls, so an operation queued or settled on another replica
 * is found by polling and correctness never depends on a wakeup. Subscribe
 * before reading Postgres, so a wakeup between the read and the wait is not
 * missed.
 */
export class OperationWakeups {
  /** The polls this process is serving (executors' requests in flight). */
  private readonly work = new WorkWakeups<string>();
  /** This process's controllers waiting for a receipt. */
  private readonly receipts = new WorkWakeups<string>();

  /** Wait until an operation is queued here for `executor`. */
  forWork(executor: string): Wakeup {
    return this.work.next(executor);
  }

  /** An operation was queued for `executor`; returns how many polls woke. */
  workQueued(executor: string): number {
    return this.work.notify(executor);
  }

  /** Wait until a receipt for `operationId` is recorded here. */
  forReceipt(operationId: string): Wakeup {
    return this.receipts.next(operationId);
  }

  /** A receipt was recorded; returns how many controllers woke. */
  receiptRecorded(operationId: string): number {
    return this.receipts.notify(operationId);
  }
}

/** Resolves when woken, after `ms`, or once `signal` aborts. */
function nap(args: {
  ms: number;
  wakeup: Wakeup;
  signal?: AbortSignal;
}): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, args.ms);
    args.signal?.addEventListener("abort", done, { once: true });
    void args.wakeup.woken.then(done);
  });
}

/**
 * This process's wakeups, shared by every queue it builds: controllers and
 * the polls of the executors they address meet here.
 */
const LOCAL_WAKEUPS = new OperationWakeups();

/** The sandbox capabilities among those an executor advertised. */
function sandboxCapabilitiesIn(
  advertised: readonly string[],
): SandboxCapability[] {
  const known: readonly string[] = Object.values(SANDBOX_CAPABILITIES);
  return advertised.filter((entry): entry is SandboxCapability =>
    known.includes(entry),
  );
}

/**
 * A file asked for whole is larger than a caller may hold (ADR 0375): read
 * part of it (`maxBytes`), or stream it.
 */
export class FileTooLargeError extends Error {
  constructor(args: { path: string; limitBytes: number }) {
    super(
      `${args.path} is larger than ${args.limitBytes} bytes, the most read whole from a remote machine; read part of it`,
    );
    this.name = "FileTooLargeError";
  }
}

/** UTF-8 text in pieces of at most `maxBytes`, never splitting a character. */
function utf8Pieces(text: string, maxBytes: number): string[] {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return [text];
  const pieces: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + maxBytes, bytes.length);
    while (end > start + 1 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    pieces.push(bytes.subarray(start, end).toString("utf8"));
    start = end;
  }
  return pieces;
}

/** The sha256 and length of a stream, read once to its end. */
async function digestOf(
  stream: AsyncIterable<Uint8Array>,
): Promise<VolumeArchive> {
  const counted = countedStream(stream, Number.POSITIVE_INFINITY);
  for await (const _ of counted.stream);
  return counted.result();
}

/**
 * The bytes a machine sends in answer to `operation` (ADR 0375), as they
 * arrive: the operation's receipt comes once they were all taken, and
 * must name the bytes that passed. A reader that stops early fails the
 * machine's request, and so its operation.
 */
async function* receiveFileStream(args: {
  held: HeldUpload;
  operation: Promise<unknown>;
}): AsyncGenerator<Uint8Array> {
  const answered = args.operation.then(
    (answer) => ({ answer }),
    (error: unknown) => ({ error }),
  );
  const first = await Promise.race([
    args.held.arrived.then((counted) => ({ counted })),
    answered,
  ]);
  if (!("counted" in first)) {
    if ("error" in first) throw first.error;
    throw new Error("The machine answered without sending the file");
  }
  let settled = false;
  let whole = false;
  try {
    yield* first.counted.stream;
    whole = true;
  } catch (error) {
    // The machine hears why: a body that did not open, or was too large.
    settled = true;
    args.held.done(error);
    throw error;
  } finally {
    if (!settled && !whole)
      args.held.done(new Error("The file's reader stopped"));
  }
  args.held.done();
  const end = await answered;
  if ("error" in end) throw end.error;
  const sent = volumeArchiveSchema.parse(end.answer);
  const passed = first.counted.result();
  if (sent.digest !== passed.digest || sent.sizeBytes !== passed.sizeBytes)
    throw new Error(
      "The file the machine sent is not the one that arrived: it changed on its way",
    );
}

/** {@link receiveFileStream}, read by `consume`. */
async function receiveFile(args: {
  held: HeldUpload;
  operation: Promise<unknown>;
  consume: (stream: AsyncIterable<Uint8Array>) => Promise<void>;
}): Promise<void> {
  await args.consume(receiveFileStream(args));
}

/**
 * A sandbox provider whose every operation is executed elsewhere: by a
 * member's desktop runner or by a remote worker (ADR 0164). `call` delivers
 * one operation and resolves with the runner's response. `processes` says
 * whether the remote provider runs background processes (ADR 0174).
 */
function forwardingSandboxProvider(args: {
  workspaceRoot: string;
  processes: boolean;
  capabilities?: readonly SandboxCapability[];
  /** The control plane's transfers: how files move (ADR 0375). */
  transfers?: TransfersService;
  call: (operation: RemoteOperation) => Promise<unknown>;
}): SandboxProvider {
  const { call } = args;
  const transfers = () => {
    if (!args.transfers)
      throw new Error(
        "This control plane serves no transfers: files cannot move to or from a remote machine",
      );
    return args.transfers;
  };
  const processes: SandboxProcessProvider = {
    startProcess: async (options) =>
      processSchema.parse(await call({ kind: "process.start", ...options })),
    // No read asks for more than one operation's answer carries.
    readProcessOutput: async (options) =>
      processOutputSchema.parse(
        await call({
          kind: "process.read",
          ...options,
          maxBytes: Math.min(
            options.maxBytes ?? REMOTE_PROCESS_CHUNK_BYTES,
            REMOTE_PROCESS_CHUNK_BYTES,
          ),
        }),
      ),
    signalProcess: async (options) =>
      processSchema.parse(await call({ kind: "process.signal", ...options })),
    listProcesses: async (options) =>
      z
        .array(processSchema)
        .parse(await call({ kind: "process.list", ...options })),
    // Input larger than one operation carries is written in order, a
    // piece an operation; only the last piece ends the input.
    writeProcessInput: async ({ end, ...options }) => {
      const pieces = utf8Pieces(options.data, REMOTE_PROCESS_CHUNK_BYTES);
      for (const [index, data] of pieces.entries())
        await call({
          kind: "process.write",
          ...options,
          data,
          ...(end && index === pieces.length - 1 ? { end } : {}),
        });
    },
  };
  return {
    workspaceRoot: args.workspaceRoot,
    ...(args.processes ? { processes } : {}),
    // What the executor advertised (ADR 0334): wrappers refuse read-only
    // caches on one that cannot keep them.
    ...(args.capabilities ? { capabilities: args.capabilities } : {}),
    createSandbox: async (options) =>
      handleSchema.parse(await call({ kind: "create", options })),
    startSandbox: async (sandboxId) => {
      await call({ kind: "start", sandboxId });
    },
    stopSandbox: async (sandboxId) => {
      await call({ kind: "stop", sandboxId });
    },
    destroySandbox: async (sandboxId) => {
      await call({ kind: "destroy", sandboxId });
    },
    getSandboxStatus: async (sandboxId) =>
      statusSchema.parse(await call({ kind: "status", sandboxId })),
    executeCommand: async (sandboxId, command, options) =>
      z
        .object({ exitCode: z.number(), result: z.string() })
        .parse(await call({ kind: "execute", sandboxId, command, options })),
    // Files go by one-time URL, never in an operation (ADR 0375): the
    // machine fetches them as one stream, read from `files` as it goes.
    uploadFiles: async (sandboxId, files, basePath, options) => {
      if (Object.keys(files).length === 0) return;
      const content = await digestOf(fileSetStream(files));
      const held = await transfers().download({
        source: () => fileSetStream(files),
        archive: content,
        minutes: FILE_TRANSFER_TIMEOUT_MS / 60_000,
      });
      try {
        await call({
          kind: "upload",
          sandboxId,
          basePath,
          ...(options?.side ? { side: options.side } : {}),
          from: held.transfer,
          content,
        });
      } finally {
        await held.close();
      }
    },
    downloadFile: async (sandboxId, path, options) => {
      // All of it, up to the most a caller may hold: one byte more says
      // the file is larger. Or the start a caller asked for, never more
      // than that most either.
      const maxBytes =
        options?.maxBytes === undefined
          ? FILE_DOWNLOAD_MAX_BYTES + 1
          : Math.max(
              1,
              Math.floor(Math.min(options.maxBytes, FILE_DOWNLOAD_MAX_BYTES)),
            );
      const held = await transfers().upload({
        maxBytes,
        minutes: FILE_TRANSFER_TIMEOUT_MS / 60_000,
      });
      try {
        const parts: Uint8Array[] = [];
        await receiveFile({
          held,
          operation: call({
            kind: "download",
            sandboxId,
            path,
            ...(options?.side ? { side: options.side } : {}),
            maxBytes,
            ...(options?.growing ? { growing: true } : {}),
            to: held.transfer,
          }),
          consume: async (stream) => {
            for await (const part of stream) parts.push(part);
          },
        });
        const bytes = Buffer.concat(parts);
        if (
          options?.maxBytes === undefined &&
          bytes.byteLength > FILE_DOWNLOAD_MAX_BYTES
        )
          throw new FileTooLargeError({
            path,
            limitBytes: FILE_DOWNLOAD_MAX_BYTES,
          });
        return bytes.toString("utf8");
      } finally {
        await held.close();
      }
    },
    readFile: (at) =>
      (async function* () {
        const held = await transfers().upload({
          maxBytes: FILE_READ_MAX_BYTES,
          minutes: FILE_TRANSFER_TIMEOUT_MS / 60_000,
        });
        try {
          yield* receiveFileStream({
            held,
            operation: call({
              kind: "file.read",
              sandboxId: at.sandboxId,
              cwd: at.cwd,
              path: at.path,
              ...(at.side ? { side: at.side } : {}),
              to: held.transfer,
            }),
          });
        } finally {
          await held.close();
        }
      })(),
    writeFile: async (at) => {
      const content = await fileDigest(at.source);
      const held = await transfers().download({
        source: () => createReadStream(at.source),
        archive: content,
        minutes: FILE_TRANSFER_TIMEOUT_MS / 60_000,
      });
      try {
        await call({
          kind: "file.write",
          sandboxId: at.sandboxId,
          cwd: at.cwd,
          path: at.path,
          ...(at.side ? { side: at.side } : {}),
          from: held.transfer,
          content,
        });
      } finally {
        await held.close();
      }
    },
    gitClone: async (sandboxId, url, path, options) => {
      await call({ kind: "clone", sandboxId, url, path, options });
    },
    gitCheckout: async (sandboxId, path, ref) => {
      await call({ kind: "checkout", sandboxId, path, ref });
    },
    // Placement sends these only to executors offering `network.setup`;
    // one that cannot widen refuses (ADR 0257).
    widenEgress: async (args) => {
      await call({ kind: "egress.widen", ...args });
    },
    narrowEgress: async (args) => {
      await call({ kind: "egress.narrow", ...args });
    },
    // Asked only of executors offering `sandboxes.byLabel` (ADR 0373); an
    // older one keeps today's rule, since nobody can ask it.
    ...(args.capabilities?.includes(SANDBOX_CAPABILITIES.sandboxesByLabel)
      ? {
          sandboxesByLabel: async (label: SandboxLabel) =>
            sandboxesByLabelSchema.parse(
              await call({ kind: "sandbox.byLabel", ...label }),
            ),
        }
      : {}),
    // Asked only of executors offering `caches.archive` (ADR 0360).
    saveVolume: async (args) =>
      volumeArchiveSchema.parse(await call({ kind: "volume.save", ...args })),
    restoreVolume: async (args) =>
      volumeArchiveSchema.parse(
        await call({ kind: "volume.restore", ...args }),
      ),
  };
}

/** The executor no longer holds this lease; it must connect again. */
export class RemoteExecutorLeaseLostError extends Error {
  constructor() {
    super("This executor's lease moved on; connect again");
    this.name = "RemoteExecutorLeaseLostError";
  }
}

/**
 * The operation settled or was abandoned before this receipt arrived: its
 * controller no longer waits for it, so the receipt is not recorded.
 */
export class RemoteReceiptRefusedError extends Error {
  constructor() {
    super(
      "Execution receipt is no longer accepted; inspect the session before retrying",
    );
    this.name = "RemoteReceiptRefusedError";
  }
}

/** An enrolled worker node's address in the queue (ADR 0164). */
export function nodeExecutor(nodeId: string): string {
  return `node:${nodeId}`;
}

/** The error a controller sees for an operation its executor restarted under. */
export const EXECUTOR_RESTARTED_ERROR =
  "The machine restarted while this ran; the outcome is unknown. Check the last action before retrying.";

/** A remote executor and the lease that fences what it receives. */
export interface RemoteExecutorLease {
  /** `node:<id>` for an enrolled worker, `client:<id>` for a member runner. */
  executor: string;
  leaseToken: string;
}

const IMAGE_BUILD_TIMEOUT_MS = 35 * 60_000;

/** How long a machine has to stream one cache archive (ADR 0360). */
const VOLUME_ARCHIVE_TIMEOUT_MS = 125 * 60_000;

/**
 * How long an executor keeps a key it rotated away from (ADR 0207): the
 * longest an operation other than a long command can wait in the queue, so
 * every operation sealed to that key before the rotation still opens. A
 * command whose own timeout is longer, sealed to a key the executor no
 * longer holds, did not run; its controller seals it again to the current
 * key.
 */
export const RETIRED_KEY_RETENTION_MS = IMAGE_BUILD_TIMEOUT_MS;

/**
 * The receipt error of an operation its executor could not open: it was
 * sealed to a key the executor no longer holds, so it did not run, and its
 * controller seals it again to the executor's current key.
 */
export const OPERATION_NOT_OPENED_ERROR =
  "This operation was not sealed to this machine's key; it did not run";

/**
 * The receipt error of an operation addressed to a sandbox its executor
 * does not hold (ADR 0348): the machine was replaced, or its disk was, so
 * the sandbox the control plane remembers is not there. Deployed workers
 * send these words; controllers read them as
 * {@link RemoteSandboxUnknownError} and no person ever does.
 */
export const SANDBOX_UNKNOWN_ERROR =
  "Sandbox does not belong to this runner connection";

/**
 * The executor does not hold the sandbox an operation named (ADR 0348):
 * nothing ran. The workspace is gone with the machine or disk that held
 * it; its Allocation is retired and its chat admitted again, rebuilt from
 * its last save.
 */
export class RemoteSandboxUnknownError extends Error {
  constructor(label: string) {
    super(
      `${label} no longer holds this workspace: the machine or its disk was replaced. The workspace is rebuilt from its last save.`,
    );
    this.name = "RemoteSandboxUnknownError";
  }
}

/** How many times a controller seals an operation its executor could not open. */
const RESEAL_ATTEMPTS = 3;

/** The executor could not open the operation; it did not run. */
class OperationNotOpenedError extends Error {
  constructor() {
    super(OPERATION_NOT_OPENED_ERROR);
    this.name = "OperationNotOpenedError";
  }
}

/** How long a controller waits for one operation's receipt. */
function operationTimeoutMs(operation: RemoteOperation): number {
  // A first sandbox from a Dockerfile builds its image on the executor,
  // which may take up to the builder's 30 minutes.
  if (
    operation.kind === "create" &&
    operation.options.image?.kind === "dockerfile"
  )
    return IMAGE_BUILD_TIMEOUT_MS;
  // Destroying every sandbox and deleting large volumes.
  if (operation.kind === "machine.reset") return 15 * 60_000;
  // A login prints its sign-in link within seconds, or not at all; one in
  // an Environment's image may first build or pull that image there.
  if (operation.kind === "machine.harnessSignIn")
    return operation.request.action !== "begin"
      ? 60_000
      : operation.request.sandbox?.image?.kind === "dockerfile"
        ? IMAGE_BUILD_TIMEOUT_MS
        : 10 * 60_000;
  // A switch only swaps the policy and closes connections. A widening
  // abandoned here is ended by the narrowing that follows it; narrowing
  // that does not answer in time fails closed: the sandbox is stopped.
  if (operation.kind === "egress.widen" || operation.kind === "egress.narrow")
    return 60_000;
  // A cache's archive is gigabytes over the network.
  if (operation.kind === "volume.save" || operation.kind === "volume.restore")
    return VOLUME_ARCHIVE_TIMEOUT_MS;
  // A file's bytes stream on their transfer while the operation runs.
  if (
    operation.kind === "upload" ||
    operation.kind === "download" ||
    operation.kind === "file.read" ||
    operation.kind === "file.write"
  )
    return FILE_TRANSFER_TIMEOUT_MS;
  // A command's own timeout plus a margin, never less than five minutes.
  const commandSeconds =
    operation.kind === "execute" ? (operation.options?.timeout ?? 0) : 0;
  return Math.max(5 * 60_000, (commandSeconds + 60) * 1000);
}

const LEASE_CHECK_MS = 1_000;
const SWEEP_EVERY_MS = 60_000;
/**
 * How often a waiting controller reads its operation, and a waiting poll its
 * executor's queue, when no local wakeup comes: what an operation queued or
 * settled on another replica waits for (ADR 0207).
 */
const RECEIPT_POLL_MS = 100;
const WORK_POLL_MS = 250;

/**
 * The one queue between controllers and remote executors (ADR 0187): enrolled
 * workers (ADR 0164) and members' This machine runners (ADR 0098). A
 * controller enqueues a sandbox operation and waits for its receipt; the
 * executor long-polls from any control-plane instance, runs it, and posts the
 * receipt to any instance. Everything lives in Postgres, fenced by the
 * executor's lease token, so no instance keeps per-operation state.
 *
 * Each operation is sealed to its executor's public key, read when it is
 * queued (ADR 0207): a row holds its kind and ciphertext, which only that
 * executor opens. The instance that queues an operation wakes its own polls
 * for that executor at once, and the one that records a receipt its own
 * controller; operations queued or settled elsewhere are found by polling.
 *
 * Delivery survives a lost response: a poll carries an id the executor keeps
 * across retries, and a retried poll receives the operation it already took.
 * An operation's payload stays only until it settles; its controller deletes
 * the row once it has the receipt. Operations whose outcome is uncertain are
 * never run twice: an abandoned one fails, and its late receipt is refused.
 */
export class RemoteOperationQueue {
  private lastSweep = 0;
  private readonly wakeups: OperationWakeups;
  private readonly transfers: TransfersService | undefined;

  constructor(
    private readonly db: Kysely<DB>,
    options: {
      /**
       * Where this queue's local wakeups meet: this process's own by
       * default. Tests give replicas sharing a process their own.
       */
      wakeups?: OperationWakeups;
      /**
       * The control plane's transfers (ADR 0375): files a provider of this
       * queue moves go by them. Without, moving a file fails.
       */
      transfers?: TransfersService;
    } = {},
  ) {
    this.wakeups = options.wakeups ?? LOCAL_WAKEUPS;
    this.transfers = options.transfers;
  }

  /**
   * A sandbox provider whose operations run on the executor. A function
   * lease is read at each call: a worker may restart under a new epoch while
   * sessions keep this provider (ADR 0192).
   */
  provider(args: {
    executor: string;
    leaseToken: string | (() => Promise<string | undefined>);
    /** Whether the executor still holds this lease. */
    leaseHeld: (leaseToken: string) => Promise<boolean>;
    /** Names the executor in errors: "The worker", "This machine". */
    label: string;
    workspaceRoot: string;
    /** The executor's provider runs background processes (ADR 0174). */
    processes: boolean;
    /** What the executor's sandboxes can be given, as it advertised. */
    capabilities?: readonly string[];
    attributes?: SpanAttributes;
  }): SandboxProvider {
    return forwardingSandboxProvider({
      workspaceRoot: args.workspaceRoot,
      processes: args.processes,
      ...(this.transfers ? { transfers: this.transfers } : {}),
      ...(args.capabilities
        ? { capabilities: sandboxCapabilitiesIn(args.capabilities) }
        : {}),
      call: (operation) =>
        withSpan(
          {
            tracer,
            name: "remote.execute",
            attributes: {
              ...args.attributes,
              "catamorphic.executor": args.executor,
              "catamorphic.executor.operation": operation.kind,
            },
          },
          async (span) => {
            const leaseToken =
              typeof args.leaseToken === "function"
                ? await args.leaseToken()
                : args.leaseToken;
            if (!leaseToken) throw new ExecutorNotConnectedError(args.label);
            return this.dispatch({
              executor: args.executor,
              leaseToken,
              operation,
              leaseHeld: args.leaseHeld,
              label: args.label,
              span,
            });
          },
        ),
    });
  }

  /**
   * Return a pooled machine to its pool (ADR 0205): its executor destroys
   * every sandbox it holds and deletes members' volumes and sign-ins.
   * Resolves once the receipt arrives; fails at once while the executor is
   * not connected, so a caller tries again after it reconnects.
   */
  resetMachine(args: {
    executor: string;
    leaseToken: () => Promise<string | undefined>;
    leaseHeld: (leaseToken: string) => Promise<boolean>;
    label: string;
    attributes?: SpanAttributes;
    /**
     * How long to wait for the receipt (default 15 minutes). A reset still
     * running then is abandoned here; resetting again is harmless.
     */
    timeoutMs?: number;
  }): Promise<void> {
    return withSpan(
      {
        tracer,
        name: "remote.machine_reset",
        attributes: {
          ...args.attributes,
          "catamorphic.executor": args.executor,
        },
      },
      async (span) => {
        const leaseToken = await args.leaseToken();
        if (!leaseToken)
          throw new Error(`${args.label} is not connected right now`);
        await this.dispatch({
          executor: args.executor,
          leaseToken,
          operation: { kind: "machine.reset" },
          leaseHeld: args.leaseHeld,
          label: args.label,
          span,
          ...(args.timeoutMs !== undefined
            ? { timeoutMs: args.timeoutMs }
            : {}),
        });
      },
    );
  }

  /**
   * A member's harness sign-in on an executor's machine (ADRs 0213, 0342):
   * begin the harness's own login, hand it the code it waits for, read how
   * it went, cancel it, or sign out. Fails at once while the executor is
   * not connected. The span names the action and harness, never what a
   * member pasted.
   */
  machineHarnessSignIn(args: {
    executor: string;
    leaseToken: () => Promise<string | undefined>;
    leaseHeld: (leaseToken: string) => Promise<boolean>;
    label: string;
    request: Extract<
      RemoteOperation,
      { kind: "machine.harnessSignIn" }
    >["request"];
    attributes?: SpanAttributes;
  }): Promise<unknown> {
    return withSpan(
      {
        tracer,
        name: "remote.machine_harness_sign_in",
        attributes: {
          ...args.attributes,
          "catamorphic.executor": args.executor,
          "catamorphic.sign_in.action": args.request.action,
          "catamorphic.sign_in.harness": args.request.harness,
        },
      },
      async (span) => {
        const leaseToken = await args.leaseToken();
        if (!leaseToken) throw new ExecutorNotConnectedError(args.label);
        return this.dispatch({
          executor: args.executor,
          leaseToken,
          operation: { kind: "machine.harnessSignIn", request: args.request },
          leaseHeld: args.leaseHeld,
          label: args.label,
          span,
        });
      },
    );
  }

  /**
   * Queue one operation and wait for its receipt. An operation its executor
   * could not open (sealed to a key it rotated away from, ADR 0207) did not
   * run, so it is sealed again to the executor's current key.
   */
  private async dispatch(args: {
    executor: string;
    leaseToken: string;
    operation: RemoteOperation;
    leaseHeld: (leaseToken: string) => Promise<boolean>;
    label: string;
    span: Span;
    /** Overrides the operation's own timeout. */
    timeoutMs?: number;
  }): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.deliver(args);
      } catch (error) {
        if (!(error instanceof OperationNotOpenedError)) throw error;
        args.span.setAttribute("catamorphic.executor.resealed", attempt);
        if (attempt >= RESEAL_ATTEMPTS) throw error;
      }
    }
  }

  private async deliver(args: {
    executor: string;
    leaseToken: string;
    operation: RemoteOperation;
    leaseHeld: (leaseToken: string) => Promise<boolean>;
    label: string;
    span: Span;
    timeoutMs?: number;
  }): Promise<unknown> {
    const timeoutMs = args.timeoutMs ?? operationTimeoutMs(args.operation);
    const publicKey = await executorKey({
      db: this.db,
      executor: args.executor,
    });
    if (!publicKey) throw new ExecutorKeyMissingError(args.label);
    // The id is chosen here, before the row exists: the seal is bound to it.
    const id = randomUUID();
    // Refused here, before any row, when it is more than the queue carries
    // (ADR 0366): the caller hears which operation and how large.
    const sealed = sealRemoteOperation({
      operationId: id,
      executor: args.executor,
      operation: args.operation,
      publicKey,
    });
    // Its answer is sealed to a key only this wait holds.
    const reply = generateExecutorKeyPair();
    const transferIds = transfersCarried(args.operation);
    await this.db.transaction().execute(async (transaction) => {
      await transaction
        .insertInto("remote_operations")
        .values({
          id,
          executor: args.executor,
          lease_token: args.leaseToken,
          reply_key: reply.publicKey,
          operation: toJson(sealed),
          expires_at: sql`now() + make_interval(secs => ${Math.ceil(timeoutMs / 1000)})`,
        })
        .execute();
      // Its transfers serve this operation alone, while it runs on this
      // executor under this lease (ADR 0375).
      await TransfersService.bind({
        transaction,
        transferIds,
        operationId: id,
        executor: args.executor,
        leaseToken: args.leaseToken,
      });
    });
    // Whether this replica serves the executor's poll: then the operation
    // leaves at once rather than at the poll's next look (ADR 0207).
    args.span.setAttribute(
      "catamorphic.executor.local_poll",
      this.wakeups.workQueued(args.executor) > 0,
    );
    try {
      const deadline = Date.now() + timeoutMs;
      let leaseCheckedAt = Date.now();
      let disconnected = false;
      while (Date.now() < deadline) {
        const receipt = this.wakeups.forReceipt(id);
        try {
          const job = await this.db
            .selectFrom("remote_operations")
            .select(["status", "response", "error"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          if (job.status === "completed")
            return openReceipt({
              stored: job.response,
              privateKey: reply.privateKey,
              operationId: id,
              executor: args.executor,
            });
          if (job.status === "failed") {
            if (job.error === OPERATION_NOT_OPENED_ERROR)
              throw new OperationNotOpenedError();
            if (job.error === SANDBOX_UNKNOWN_ERROR)
              throw new RemoteSandboxUnknownError(args.label);
            // Its answer was more than the queue carries (ADR 0366).
            const tooLarge = RemoteOperationTooLargeError.from(job.error ?? "");
            if (tooLarge) throw tooLarge;
            throw new Error(job.error ?? "Remote execution failed");
          }
          if (Date.now() - leaseCheckedAt >= LEASE_CHECK_MS) {
            leaseCheckedAt = Date.now();
            if (!(await args.leaseHeld(args.leaseToken))) {
              disconnected = true;
              break;
            }
          }
          await nap({ ms: RECEIPT_POLL_MS, wakeup: receipt });
        } finally {
          receipt.cancel();
        }
      }
      // Abandoned: a late receipt is refused rather than recorded.
      await this.db
        .updateTable("remote_operations")
        .set({ status: "failed" })
        .where("id", "=", id)
        .where("status", "in", ["pending", "running"])
        .execute();
      // Following a runner is a cursor read, and discovering it is a
      // list. Neither can repeat an effect when its machine reconnects.
      // Writes and other operations retain their uncertain-outcome error.
      if (
        disconnected &&
        (args.operation.kind === "process.read" ||
          args.operation.kind === "process.list")
      )
        throw new ExecutorNotConnectedError(args.label);
      throw new Error(
        `${args.label} disconnected or timed out; the outcome may be unknown. Check the last action before retrying.`,
      );
    } finally {
      // Cleanup never turns a recorded outcome into a failure: a row left
      // behind is swept after it expires.
      await this.db
        .deleteFrom("remote_operations")
        .where("id", "=", id)
        .execute()
        .catch(() => {});
      this.sweepSoon();
    }
  }

  /**
   * Executor side: take up to `max` operations, waiting up to `waitMs` for
   * one. Each is sealed to the executor's key; it opens them with
   * {@link openRemoteOperation}. A poll retried with the same `pollId`
   * receives what that poll took and takes nothing more, so an answer lost
   * on the way is never an operation lost. Once `signal` aborts (the
   * executor hung up), the poll stops and gives back what it took. Throws
   * {@link RemoteExecutorLeaseLostError} once the lease moved on.
   */
  async poll(
    args: RemoteExecutorLease & {
      pollId: string;
      max?: number;
      waitMs?: number;
      signal?: AbortSignal;
      leaseHeld: () => Promise<boolean>;
    },
  ): Promise<Array<{ id: string; operation: SealedRemoteOperation }>> {
    const deadline = Date.now() + (args.waitMs ?? 0);
    const max = Math.max(1, args.max ?? 1);
    let leaseCheckedAt = 0;
    this.sweepSoon();
    for (;;) {
      if (args.signal?.aborted) return [];
      if (Date.now() - leaseCheckedAt >= LEASE_CHECK_MS) {
        leaseCheckedAt = Date.now();
        if (!(await args.leaseHeld())) throw new RemoteExecutorLeaseLostError();
      }
      // Subscribed before reading: an operation queued here after the read
      // wakes this poll at once.
      const queued = this.wakeups.forWork(args.executor);
      try {
        const jobs = await this.take({ ...args, max });
        if (jobs.length > 0 && args.signal?.aborted) {
          // Nobody will receive these: they wait for the next poll.
          await this.db
            .updateTable("remote_operations")
            .set({ status: "pending", poll_id: null })
            .where(
              "id",
              "in",
              jobs.map((job) => job.id),
            )
            .where("poll_id", "=", args.pollId)
            .where("status", "=", "running")
            .execute();
          this.wakeups.workQueued(args.executor);
          return [];
        }
        if (jobs.length > 0)
          return jobs.map((job) => ({
            id: job.id,
            operation: SealedRemoteOperationSchema.parse(job.operation),
          }));
        if (Date.now() >= deadline) return [];
        await nap({
          ms: Math.min(WORK_POLL_MS, Math.max(0, deadline - Date.now())),
          wakeup: queued,
          ...(args.signal ? { signal: args.signal } : {}),
        });
      } finally {
        queued.cancel();
      }
    }
  }

  /** One attempt of a poll: what it took before, or what it takes now. */
  private async take(
    args: RemoteExecutorLease & { pollId: string; max: number },
  ) {
    return this.db.transaction().execute(async (trx) => {
      // One poll id at a time: a retry and the poll it retries (still
      // waiting on another instance) never both take operations.
      await sql`SELECT pg_advisory_xact_lock(hashtext(${args.pollId}))`.execute(
        trx,
      );
      const answered = await trx
        .selectFrom("remote_operations")
        .select(["id", "operation", "status"])
        .where("executor", "=", args.executor)
        .where("lease_token", "=", args.leaseToken)
        .where("poll_id", "=", args.pollId)
        .execute();
      if (answered.length > 0)
        return answered.filter((job) => job.status === "running");
      const next = await trx
        .selectFrom("remote_operations")
        .select(["id", "operation"])
        .where("executor", "=", args.executor)
        .where("lease_token", "=", args.leaseToken)
        .where("status", "=", "pending")
        .where("expires_at", ">", sql<Date>`now()`)
        .orderBy("created_at")
        .limit(args.max)
        .forUpdate()
        .skipLocked()
        .execute();
      if (next.length === 0) return [];
      await trx
        .updateTable("remote_operations")
        .set({ status: "running", poll_id: args.pollId })
        .where(
          "id",
          "in",
          next.map((job) => job.id),
        )
        .execute();
      return next;
    });
  }

  /**
   * Executor side: record one operation's outcome and drop its payload, and
   * wake its controller if it waits in this process. An error is stored
   * without any URL's credentials (ADR 0207). Idempotent: a receipt retried
   * after its response was lost succeeds. A response larger than the queue
   * carries is refused with {@link RemoteOperationTooLargeError} and nothing
   * is recorded (ADR 0366): the executor reports the operation as failed
   * instead, in those words, so its controller hears why.
   */
  async complete(
    args: RemoteExecutorLease & {
      operationId: string;
      response?: unknown;
      error?: string;
    },
  ): Promise<void> {
    if (args.error === undefined && !receiptCarried(args.response)) {
      const row = await this.db
        .selectFrom("remote_operations")
        .select(sql<string | null>`operation->>'kind'`.as("kind"))
        .where("id", "=", args.operationId)
        .where("executor", "=", args.executor)
        .where("lease_token", "=", args.leaseToken)
        .executeTakeFirst();
      assertReceiptCarried({
        kind: row?.kind ?? "unknown",
        response: args.response,
      });
    }
    const status = args.error === undefined ? "completed" : "failed";
    const error =
      args.error === undefined
        ? null
        : withoutNul(redactUrlCredentials(args.error));
    const pending = await this.db
      .selectFrom("remote_operations")
      .select("reply_key")
      .where("id", "=", args.operationId)
      .where("executor", "=", args.executor)
      .where("lease_token", "=", args.leaseToken)
      .where("status", "=", "running")
      .executeTakeFirst();
    const updated = pending
      ? await this.db
          .updateTable("remote_operations")
          .set({
            status,
            response:
              status === "completed"
                ? jsonColumn(
                    toJson({
                      sealed: sealOperation({
                        plaintext: JSON.stringify(storableJson(args.response)),
                        recipientPublicKey: pending.reply_key,
                        aad: receiptAad(args),
                      }),
                    }),
                  )
                : null,
            error,
            // The sealed payload leaves Postgres once the operation has run.
            operation: sql`jsonb_build_object('kind', operation->'kind')`,
          })
          .where("id", "=", args.operationId)
          .where("executor", "=", args.executor)
          .where("lease_token", "=", args.leaseToken)
          .where("status", "=", "running")
          .returning("id")
          .executeTakeFirst()
      : undefined;
    if (updated) {
      this.wakeups.receiptRecorded(args.operationId);
      return;
    }
    const recorded = await this.db
      .selectFrom("remote_operations")
      .select("id")
      .where("id", "=", args.operationId)
      .where("executor", "=", args.executor)
      .where("lease_token", "=", args.leaseToken)
      .where("status", "=", status)
      .where("error", error === null ? "is" : "=", error)
      .executeTakeFirst();
    if (!recorded) throw new RemoteReceiptRefusedError();
  }

  /**
   * The executor restarted under a new lease (ADR 0192): every operation the
   * old one was sent or took fails as uncertain, in the caller's transaction,
   * and is never delivered again. Its late receipts are refused.
   */
  static async failLease(args: {
    transaction: Transaction<DB>;
    executor: string;
    leaseToken: string;
  }): Promise<number> {
    const failed = await args.transaction
      .updateTable("remote_operations")
      .set({
        status: "failed",
        error: EXECUTOR_RESTARTED_ERROR,
        operation: sql`jsonb_build_object('kind', operation->'kind')`,
      })
      .where("executor", "=", args.executor)
      .where("lease_token", "=", args.leaseToken)
      .where("status", "in", ["pending", "running"])
      .executeTakeFirst();
    return Number(failed.numUpdatedRows);
  }

  /**
   * Drop operations whose controller stopped waiting without deleting them
   * (its instance stopped): their payloads are sealed, but nobody waits for
   * them any more. Runs from
   * dispatches and polls, at most once a minute per instance; hosts may also
   * call it on their own schedule.
   */
  async sweep(): Promise<void> {
    this.lastSweep = Date.now();
    await this.db
      .deleteFrom("remote_operations")
      .where("expires_at", "<", sql<Date>`now() - interval '10 minutes'`)
      .execute();
    // And the transfers no operation finished with (ADR 0375).
    await this.transfers?.sweep();
  }

  private sweepSoon(): void {
    if (Date.now() - this.lastSweep < SWEEP_EVERY_MS) return;
    void this.sweep().catch(() => {});
  }
}
