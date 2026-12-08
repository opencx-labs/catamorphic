import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DB } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  countedStream,
  openTransfer,
  sealTransfer,
  transferKey,
  type VolumeArchive,
  type VolumeTransfer,
} from "@catamorphic/sandbox";
import { type Kysely, sql, type Transaction } from "kysely";

const tracer = getTracer("@catamorphic/core");

/**
 * Which way a transfer's bytes go, from the machine's side: an `upload`
 * is a machine's PUT to the control plane, a `download` its GET.
 */
export type TransferDirection = "upload" | "download";

/** A transfer the control plane does not serve: unknown, used up, or late. */
export class TransferRefusedError extends Error {
  constructor(
    message = "This transfer is unknown, already used, past its time, or its operation ended",
  ) {
    super(message);
    this.name = "TransferRefusedError";
  }
}

/**
 * The transfer is held by another process of the control plane (ADR
 * 0375): only that process has its other end. Nothing was used up; the
 * machine sends the request again, and a balancer that spreads requests
 * brings it there.
 */
export class TransferMisdirectedError extends Error {
  /**
   * Where the replica that holds it is reached, if it said: the request
   * is relayed there, sealed as it is (ADR 0375).
   */
  readonly holderUrl: string | undefined;

  constructor(args: { holderUrl?: string | null } = {}) {
    super(
      "Another replica of the control plane serves this transfer; send it again",
    );
    this.name = "TransferMisdirectedError";
    this.holderUrl = args.holderUrl ?? undefined;
  }
}

/**
 * How a cache archive's transfers reach the host's store (ADR 0360): any
 * process serves them, since the store is every replica's.
 */
export interface ArchiveEnds {
  save(args: {
    archiveId: string;
    archive: AsyncIterable<Uint8Array>;
  }): Promise<void>;
  restore(args: {
    archiveId: string;
  }): Promise<AsyncIterable<Uint8Array> | undefined>;
}

/**
 * A machine's upload this process waits for (ADR 0375): its stream once
 * the machine's PUT arrives here.
 */
export interface HeldUpload {
  transfer: VolumeTransfer;
  /**
   * The machine's bytes, as they arrive, counted and capped at the
   * transfer's most; read them to the end. Resolves once the PUT arrived.
   */
  arrived: Promise<{
    stream: AsyncIterable<Uint8Array>;
    result: () => VolumeArchive;
  }>;
  /**
   * The bytes were taken, or not (`error`): the machine is answered then,
   * so it never hears success for bytes its controller did not keep.
   */
  done(error?: unknown): void;
  /** Forget the transfer; a machine still sending is refused. */
  close(): Promise<void>;
}

/** A download a machine takes from this process (ADR 0375). */
export interface HeldDownload {
  transfer: VolumeTransfer;
  /** What this process sent, once the machine read it to its end. */
  served: Promise<VolumeArchive>;
  close(): Promise<void>;
}

/** What one held transfer does when the machine's request arrives here. */
type HeldEnd =
  | {
      direction: "upload";
      accept(counted: {
        stream: AsyncIterable<Uint8Array>;
        result: () => VolumeArchive;
      }): Promise<void>;
      abandon(error: unknown): void;
    }
  | {
      direction: "download";
      source(): AsyncIterable<Uint8Array>;
      served(result: VolumeArchive): void;
      failed(error: unknown): void;
      abandon(error: unknown): void;
    };

/**
 * How long past its lease a holder still counts as living: a renewal's
 * timeout and its interval, so one renewal that came late fails nothing.
 */
const HOLDER_GRACE_SECONDS = 30;

/** What a store answered when it had no archive. */
const MISSING = "missing";

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // A rejection nobody waits for yet is not an unhandled one.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * One-time transfer URLs (ADRs 0360, 0375): the one road by which bytes
 * sized by a repository, a file set, a build or a cache move between the
 * control plane and a machine. The operations queue carries the URL and
 * a digest; the bytes stream through the request itself, between this
 * process's disk or the host's store and the machine, a chunk at a time.
 *
 * A transfer is a row: the hash of its token, its direction, the most it
 * carries and until when, the operation it serves, and once it ended what
 * passed. It is used once: the first request with its token claims it,
 * and only while the operation it was bound to as it was queued is still
 * running under the same machine and lease. A cache archive's transfer
 * reaches the host's store from any process. Every other transfer is held
 * by the process whose operation waits on it, in memory (ADR 0193's
 * working state of a request it serves): another process answers it with
 * {@link TransferMisdirectedError}, before using anything up.
 */
export class TransfersService {
  /** This process, as the holder of the transfers it waits on. */
  readonly holder: string;
  /**
   * Replica memory (a), ADR 0193: the transfers this process's operations
   * wait on, by id, the in-flight streams of requests it serves, gone with
   * it. Another replica a machine reaches relays to this one (ADR 0375).
   */
  private readonly held = new Map<string, HeldEnd>();
  private archives: ArchiveEnds | undefined;

  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      /** Where a machine reaches {@link receive} and {@link send} for one transfer. */
      url: (args: { transferId: string }) => string;
      /**
       * What every replica of the control plane shares and nothing else
       * knows: each transfer's key is derived from it and the transfer's
       * id (ADR 0375), so any replica seals and opens any transfer's body
       * and no row keeps a key.
       */
      secret: string;
      /**
       * This process's worker node (ADR 0190): its lease says whether it
       * still lives to serve the transfers it holds. A transfer whose
       * holder's lease lapsed is refused at once, rather than sent to look
       * for it. Without one, this process is a holder of its own that is
       * taken to live.
       */
      node?: string;
      /**
       * Where the other replicas reach this one (ADR 0375): a machine's
       * request for a transfer this process holds that reaches another
       * replica is relayed here. Read as each transfer is opened, since a
       * host learns it once it listens. Without one, another replica can
       * only send the machine to ask again.
       */
      replicaUrl?: () => string | undefined;
    },
  ) {
    // Each transfer's key is as strong as this secret (ADR 0375).
    if (Buffer.byteLength(deps.secret, "utf8") < 32)
      throw new Error(
        "Transfers need a secret of at least 32 bytes, shared by every replica",
      );
    this.holder = deps.node ?? randomUUID();
  }

  /** Cache archives' transfers reach the store through `ends` (ADR 0360). */
  serveArchives(ends: ArchiveEnds): void {
    this.archives = ends;
  }

  /**
   * A transfer of a cache archive (ADR 0360), served from any process
   * between the machine and the host's store.
   */
  async openArchive(args: {
    archiveId: string;
    direction: TransferDirection;
    maxBytes: number;
    minutes: number;
  }): Promise<{ transferId: string; transfer: VolumeTransfer }> {
    return this.open({ ...args, holder: null });
  }

  /**
   * Wait here for a machine's upload of at most `maxBytes` (ADR 0375).
   * Hand `transfer` to the machine in the operation that sends it.
   */
  async upload(args: {
    maxBytes: number;
    minutes: number;
  }): Promise<HeldUpload> {
    const { transferId, transfer } = await this.open({
      direction: "upload",
      maxBytes: args.maxBytes,
      minutes: args.minutes,
      archiveId: null,
      holder: this.holder,
    });
    const arrived = deferred<{
      stream: AsyncIterable<Uint8Array>;
      result: () => VolumeArchive;
    }>();
    const taken = deferred<void>();
    let accepted = false;
    this.held.set(transferId, {
      direction: "upload",
      accept: (counted) => {
        if (accepted) throw new TransferRefusedError();
        accepted = true;
        arrived.resolve(counted);
        return taken.promise;
      },
      abandon: (error) => {
        arrived.reject(error);
        taken.reject(error);
      },
    });
    return {
      transfer,
      arrived: arrived.promise,
      done: (error) =>
        error === undefined ? taken.resolve() : taken.reject(error),
      close: () => this.forget(transferId),
    };
  }

  /**
   * Hold `source` here for a machine to download (ADR 0375): the bytes
   * whose sha256 and length are `archive`, read only once the machine's
   * GET arrives, and never more than `archive.sizeBytes` of them.
   */
  async download(args: {
    source: () => AsyncIterable<Uint8Array>;
    archive: VolumeArchive;
    minutes: number;
  }): Promise<HeldDownload> {
    const { transferId, transfer } = await this.open({
      direction: "download",
      maxBytes: args.archive.sizeBytes,
      minutes: args.minutes,
      archiveId: null,
      holder: this.holder,
    });
    const served = deferred<VolumeArchive>();
    let taken = false;
    this.held.set(transferId, {
      direction: "download",
      source: () => {
        if (taken) throw new TransferRefusedError();
        taken = true;
        return args.source();
      },
      served: served.resolve,
      failed: served.reject,
      abandon: served.reject,
    });
    return {
      transfer,
      served: served.promise,
      close: () => this.forget(transferId),
    };
  }

  /**
   * Bind transfers to the operation that carries them, as it is queued
   * (ADR 0375): from then on each is claimed only while that operation
   * runs under `executor` and `leaseToken`. An operation queued again
   * (sealed anew) takes its unclaimed transfers with it.
   */
  static async bind(args: {
    transaction: Transaction<DB>;
    transferIds: readonly string[];
    operationId: string;
    executor: string;
    leaseToken: string;
  }): Promise<void> {
    if (args.transferIds.length === 0) return;
    const bound = await args.transaction
      .updateTable("transfers")
      .set({
        operation_id: args.operationId,
        executor: args.executor,
        lease_token: args.leaseToken,
      })
      .where("id", "in", [...args.transferIds])
      .where("claimed_at", "is", null)
      .returning("id")
      .execute();
    if (bound.length !== new Set(args.transferIds).size)
      throw new TransferRefusedError(
        "A transfer this operation carries is unknown or already used",
      );
  }

  /**
   * A machine streams bytes in (the PUT of an upload), counted and hashed
   * on the way and capped at the transfer's most. Answers what passed once
   * its other end took every byte.
   */
  async receive(args: {
    transferId: string;
    token: string;
    body: AsyncIterable<Uint8Array>;
  }): Promise<VolumeArchive> {
    return withSpan(
      {
        tracer,
        name: "transfer.receive",
        attributes: { "catamorphic.transfer.id": args.transferId },
      },
      async (span) => {
        const claimed = await this.claim({ ...args, direction: "upload" });
        const counted = countedStream(
          openTransfer({
            key: this.keyOf(args.transferId, "upload"),
            transferId: args.transferId,
            direction: "upload",
            sealed: args.body,
          }),
          claimed.maxBytes,
        );
        try {
          if (claimed.archiveId) {
            const archives = this.archiveEnds();
            await archives.save({
              archiveId: claimed.archiveId,
              archive: counted.stream,
            });
          } else {
            const end = this.held.get(args.transferId);
            if (end?.direction !== "upload") throw new TransferRefusedError();
            await end.accept(counted);
          }
        } catch (error) {
          await this.failed({ transferId: args.transferId, error });
          throw error;
        }
        const passed = counted.result();
        span.setAttribute("catamorphic.transfer.bytes", passed.sizeBytes);
        await this.record({ transferId: args.transferId, passed });
        return passed;
      },
    );
  }

  /**
   * A machine streams bytes out (the GET of a download), counted and
   * hashed on the way, cut off past the transfer's most, and recorded once
   * they ended. Undefined when a cache store has no such archive.
   */
  async send(args: {
    transferId: string;
    token: string;
  }): Promise<AsyncIterable<Uint8Array> | undefined> {
    const claimed = await this.claim({ ...args, direction: "download" });
    const { transferId } = args;
    let source: AsyncIterable<Uint8Array> | undefined;
    let end: HeldEnd | undefined;
    try {
      if (claimed.archiveId) {
        source = await this.archiveEnds().restore({
          archiveId: claimed.archiveId,
        });
      } else {
        end = this.held.get(transferId);
        if (end?.direction !== "download") throw new TransferRefusedError();
        source = end.source();
      }
    } catch (error) {
      await this.failed({ transferId, error });
      throw error;
    }
    if (!source) {
      await this.failed({ transferId, error: MISSING });
      return undefined;
    }
    const counted = countedStream(source, claimed.maxBytes);
    const record = (passed: VolumeArchive) =>
      this.record({ transferId, passed });
    const failed = (error: unknown) => this.failed({ transferId, error });
    const held = end?.direction === "download" ? end : undefined;
    const key = this.keyOf(transferId, "download");
    return (async function* () {
      try {
        yield* sealTransfer({
          key,
          transferId,
          direction: "download",
          plaintext: counted.stream,
        });
      } catch (error) {
        held?.failed(error);
        await failed(error);
        throw error;
      }
      const passed = counted.result();
      await record(passed);
      held?.served(passed);
    })();
  }

  /**
   * What passed through a transfer, once it ended: `missing` when its
   * store had nothing, undefined while nothing whole passed.
   */
  async passed(
    transferId: string,
  ): Promise<VolumeArchive | typeof MISSING | undefined> {
    const row = await this.deps.db
      .selectFrom("transfers")
      .select(["digest", "size_bytes", "completed_at", "error"])
      .where("id", "=", transferId)
      .executeTakeFirst();
    if (row?.error === MISSING) return MISSING;
    if (!row?.completed_at || !row.digest || row.size_bytes === null)
      return undefined;
    return { digest: row.digest, sizeBytes: Number(row.size_bytes) };
  }

  /** Forget a transfer: its row goes, and a held end with it. */
  async forget(transferId: string): Promise<void> {
    const end = this.held.get(transferId);
    this.held.delete(transferId);
    end?.abandon(new TransferRefusedError("This transfer ended"));
    await this.deps.db
      .deleteFrom("transfers")
      .where("id", "=", transferId)
      .execute()
      .catch(() => {});
  }

  /** Transfers nobody finished in their time go; any pass may call it. */
  async sweep(): Promise<void> {
    await this.deps.db
      .deleteFrom("transfers")
      .where("expires_at", "<", sql<Date>`now() - interval '1 hour'`)
      .execute();
  }

  /** Where the other replicas reach this one, as a URL's origin. */
  private ownUrl(): string | null {
    const url = this.deps.replicaUrl?.();
    return url ? url.replace(/\/+$/, "") : null;
  }

  /** One transfer's key on the wire (ADR 0375). */
  private keyOf(transferId: string, direction: TransferDirection): string {
    return transferKey({ secret: this.deps.secret, transferId, direction });
  }

  /**
   * Whether the replica holding a transfer still lives: its node's lease
   * is live, or lapsed less than a renewal ago, so a heartbeat that is
   * late fails nothing a live replica holds.
   */
  private async lives(holder: string): Promise<boolean> {
    const node = await this.deps.db
      .selectFrom("worker_nodes")
      .select("id")
      .where("id", "=", holder)
      .where(
        "lease_expires_at",
        ">",
        sql<Date>`now() - make_interval(secs => ${HOLDER_GRACE_SECONDS})`,
      )
      .executeTakeFirst();
    return node !== undefined;
  }

  private archiveEnds(): ArchiveEnds {
    if (!this.archives)
      throw new TransferRefusedError("This host keeps no cache archives");
    return this.archives;
  }

  private async open(args: {
    direction: TransferDirection;
    maxBytes: number;
    minutes: number;
    archiveId: string | null;
    holder: string | null;
  }): Promise<{ transferId: string; transfer: VolumeTransfer }> {
    const token = randomBytes(32).toString("base64url");
    const row = await this.deps.db
      .insertInto("transfers")
      .values({
        direction: args.direction,
        token_hash: hashOf(token),
        max_bytes: String(Math.max(0, Math.floor(args.maxBytes))),
        archive_id: args.archiveId,
        holder: args.holder,
        holder_url: args.holder === null ? null : this.ownUrl(),
        expires_at: sql<Date>`now() + make_interval(mins => ${Math.max(1, Math.ceil(args.minutes))})`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return {
      transferId: row.id,
      transfer: {
        id: row.id,
        key: this.keyOf(row.id, args.direction),
        url: this.deps.url({ transferId: row.id }),
        headers: { authorization: `Bearer ${token}` },
      },
    };
  }

  /**
   * The transfer a token opens, once (ADR 0375): one statement uses the
   * token up, so of two requests sent with it only the first is served. A
   * wrong token, the other direction, a late one, or one whose operation
   * no longer runs under the machine and lease it was sent to uses
   * nothing up. One another process holds is refused as misdirected,
   * before anything is used up.
   */
  /**
   * Whether a request with this token would be served here now, using
   * nothing up (ADR 0375): another replica asks before it relays a body,
   * so a refusal is heard with its status before a byte of it is sent.
   * Throws the refusal a claim would.
   */
  async check(args: {
    transferId: string;
    token: string;
    direction: TransferDirection;
  }): Promise<void> {
    await this.holdsFor(args);
    const open = await this.deps.db
      .selectFrom("transfers")
      .select("id")
      .where("id", "=", args.transferId)
      .where("direction", "=", args.direction)
      .where("token_hash", "=", hashOf(args.token))
      .where("claimed_at", "is", null)
      .where("expires_at", ">", sql<Date>`now()`)
      .where(({ and, eb, exists, or, selectFrom }) =>
        or([
          and([
            eb("transfers.operation_id", "is", null),
            eb("transfers.holder", "is", null),
          ]),
          exists(
            selectFrom("remote_operations as operation")
              .select("operation.id")
              .whereRef("operation.id", "=", "transfers.operation_id")
              .whereRef("operation.executor", "=", "transfers.executor")
              .whereRef("operation.lease_token", "=", "transfers.lease_token")
              .where("operation.status", "=", "running"),
          ),
        ]),
      )
      .executeTakeFirst();
    if (!open) throw new TransferRefusedError();
  }

  /**
   * The transfer a token names, held here: refused when the token opens
   * none, misdirected to its holder when another replica holds it.
   */
  private async holdsFor(args: {
    transferId: string;
    token: string;
  }): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(args.transferId))
      throw new TransferRefusedError();
    // Its own token first: a wrong one is refused alike whatever the
    // transfer, and learns nothing of where it is held.
    const where = await this.deps.db
      .selectFrom("transfers")
      .select(["holder", "holder_url"])
      .where("id", "=", args.transferId)
      .where("token_hash", "=", hashOf(args.token))
      .executeTakeFirst();
    if (!where) throw new TransferRefusedError();
    if (where.holder !== null && where.holder !== this.holder) {
      // Sent elsewhere only while its holder lives (ADR 0375): one whose
      // replica is gone is refused, so its machine stops at once.
      if (this.deps.node && !(await this.lives(where.holder)))
        throw new TransferRefusedError(
          "The replica that held this transfer is gone; its operation ended with it",
        );
      throw new TransferMisdirectedError({ holderUrl: where.holder_url });
    }
  }

  private async claim(args: {
    transferId: string;
    token: string;
    direction: TransferDirection;
  }): Promise<{ maxBytes: number; archiveId: string | null }> {
    await this.holdsFor(args);
    const claimed = await this.deps.db
      .updateTable("transfers")
      .set({ claimed_at: sql<Date>`now()` })
      .where("id", "=", args.transferId)
      .where("direction", "=", args.direction)
      // The token is 256 random bits: only its hash is kept or compared.
      .where("token_hash", "=", hashOf(args.token))
      .where("claimed_at", "is", null)
      .where("expires_at", ">", sql<Date>`now()`)
      .where(({ and, eb, exists, or, selectFrom }) =>
        or([
          // A cache archive's transfer a provider of this process streams
          // itself: no queue carried it, and its token is all it has.
          and([
            eb("transfers.operation_id", "is", null),
            eb("transfers.holder", "is", null),
          ]),
          exists(
            selectFrom("remote_operations as operation")
              .select("operation.id")
              .whereRef("operation.id", "=", "transfers.operation_id")
              .whereRef("operation.executor", "=", "transfers.executor")
              .whereRef("operation.lease_token", "=", "transfers.lease_token")
              .where("operation.status", "=", "running"),
          ),
        ]),
      )
      .returning(["max_bytes", "archive_id"])
      .executeTakeFirst();
    if (!claimed) throw new TransferRefusedError();
    return {
      maxBytes: Number(claimed.max_bytes),
      archiveId: claimed.archive_id,
    };
  }

  private async record(args: {
    transferId: string;
    passed: VolumeArchive;
  }): Promise<void> {
    await this.deps.db
      .updateTable("transfers")
      .set({
        digest: args.passed.digest,
        size_bytes: String(args.passed.sizeBytes),
        completed_at: sql<Date>`now()`,
      })
      .where("id", "=", args.transferId)
      .execute();
  }

  private async failed(args: {
    transferId: string;
    error: unknown;
  }): Promise<void> {
    await this.deps.db
      .updateTable("transfers")
      .set({
        error: (args.error instanceof Error
          ? args.error.message
          : String(args.error)
        ).slice(0, 1_000),
      })
      .where("id", "=", args.transferId)
      .execute()
      .catch(() => {});
  }
}

/** The transfers an operation carries, by id: what it binds as it is queued. */
export function transfersCarried(operation: object): string[] {
  const ids: string[] = [];
  for (const key of ["to", "from"] as const) {
    const value: unknown = Reflect.get(operation, key);
    if (typeof value === "object" && value !== null) {
      const id: unknown = Reflect.get(value, "id");
      if (typeof id === "string") ids.push(id);
    }
  }
  return ids;
}
