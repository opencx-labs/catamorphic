import { createHash, randomBytes } from "node:crypto";
import type { DB } from "@catamorphic/db";
import { getTracer, withSpan } from "@catamorphic/otel";
import type { VolumeArchive, VolumeTransfer } from "@catamorphic/sandbox";
import { type Kysely, sql } from "kysely";

const tracer = getTracer("@catamorphic/core");

/**
 * What identifies a cache's content (ADRs 0334, 0360): the project's
 * Environment cache and the published revision of `main` its trusted fill
 * ran at, which fixes the fill command, the path and the image it ran in.
 */
export interface CacheArchiveKey {
  project: string;
  environment: string;
  cache: string;
  /** The published revision of `main` the fill ran at: 40 hex characters. */
  commit: string;
}

/**
 * A host's cache store (ADR 0360): somewhere every machine's copy of a cache
 * can come from, so a new machine restores what a trusted fill already made
 * instead of filling from nothing. Two verbs over one archive per key. Work
 * streams: a store keeps bounded memory by writing as it reads. Work keeps
 * the digest of what it saved, so a store is never trusted to say what an
 * archive holds, only to keep it.
 */
export interface CacheStore {
  /**
   * Keep `archive` under `key`, replacing what was there. Resolve only once
   * every byte is kept: a save that fails or ends early keeps nothing a
   * later `restore` would answer with.
   */
  save(args: {
    key: CacheArchiveKey;
    archive: AsyncIterable<Uint8Array>;
  }): Promise<void>;
  /** The archive kept under `key`, or undefined when the store has none. */
  restore(args: {
    key: CacheArchiveKey;
  }): Promise<AsyncIterable<Uint8Array> | undefined>;
}

/** A transfer the control plane does not serve: unknown, used up, or late. */
export class CacheTransferRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CacheTransferRefusedError";
  }
}

/**
 * A stream passed the most its transfer may carry: a save larger than its
 * cache may be, or a restore longer than the archive Work recorded.
 */
export class CacheArchiveTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(
      `The cache archive passed ${limitBytes} bytes, the most this transfer carries`,
    );
    this.name = "CacheArchiveTooLargeError";
  }
}

const MIB = 1024 * 1024;

/**
 * The most a save of a cache of `sizeMb` may stream (ADR 0360): the cache's
 * own limit, a quarter more and 64 MiB for the archive's format. A tar
 * archive adds a 512-byte header to every entry (1.5 KiB for a long name)
 * and pads every file to 512 bytes, while the limit a fill is held to
 * counts whole disk blocks, so an archive of small files is usually the
 * smaller of the two. A save past this fails, and the cache stays on its
 * machine alone.
 */
export function cacheArchiveLimitBytes(sizeMb: number): number {
  return Math.ceil(sizeMb * MIB * 1.25) + 64 * MIB;
}

/** How long a machine has to stream one archive. */
const TRANSFER_MINUTES = 120;

/** A save nobody finished for this long is abandoned: another fill may save. */
const SAVING_STALE_MINUTES = TRANSFER_MINUTES + 10;

/** An archive Work saved, as a fill reads it. */
export interface SavedCacheArchive {
  id: string;
  commit: string;
  digest: string;
  sizeBytes: number;
  /**
   * The declaration digest of the fill that saved it (ADR 0372), and when
   * that fill ended: null once that fill's record is gone.
   */
  declarationDigest: string | null;
  filledAt: Date | null;
}

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The archives of Environment caches in the host's store (ADR 0360), and
 * the streams that move them. A machine streams a generation's archive to
 * or from a URL of the control plane, which pipes it into or out of the
 * store, counting and hashing every byte that passes. Everything about an
 * archive and a transfer is in Postgres, so any replica serves the stream
 * and the fill's replica reads what passed.
 */
export class CacheArchivesService {
  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      store: CacheStore;
      /**
       * Where a machine reaches {@link receive} and {@link send} for one
       * transfer: a URL of the control plane it can call.
       */
      transferUrl: (args: { transferId: string }) => string;
    },
  ) {}

  /**
   * The archive a fill may restore (ADR 0360). A fill that names a
   * revision restores that revision's archive alone; one that takes
   * whatever is current restores the newest archive of a revision that is
   * still live or was (`applied` or `superseded`), since each was written
   * by a trusted fill of this project's `main`.
   */
  async find(args: {
    projectId: string;
    environment: string;
    cache: string;
    commit: string | null;
  }): Promise<SavedCacheArchive | undefined> {
    const row = await this.deps.db
      .selectFrom("environment_cache_archives as archive")
      .leftJoin("environment_cache_fills as fill", "fill.id", "archive.fill_id")
      .select([
        "archive.id",
        "archive.commit_sha",
        "archive.digest",
        "archive.size_bytes",
        "fill.declaration_digest",
        "fill.filled_at",
      ])
      .where("archive.project_id", "=", args.projectId)
      .where("archive.environment_name", "=", args.environment)
      .where("archive.cache_name", "=", args.cache)
      .where("archive.status", "=", "saved")
      .$if(args.commit !== null, (query) =>
        query.where("archive.commit_sha", "=", args.commit ?? ""),
      )
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("published_revisions as revision")
            .select("revision.id")
            .whereRef("revision.project_id", "=", "archive.project_id")
            .whereRef("revision.commit_sha", "=", "archive.commit_sha")
            .where("revision.status", "in", ["applied", "superseded"]),
        ),
      )
      .orderBy("archive.saved_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!row?.digest || row.size_bytes === null) return undefined;
    return {
      id: row.id,
      commit: row.commit_sha,
      digest: row.digest,
      sizeBytes: Number(row.size_bytes),
      declarationDigest: row.declaration_digest,
      filledAt: row.filled_at,
    };
  }

  /**
   * Begin saving what a fill published: the one archive of its cache and
   * revision. Undefined when it is already saved, or another fill is
   * saving it now.
   */
  async offer(args: {
    tenantId: string;
    key: CacheArchiveKey;
    fillId: string;
    /** The most the save may stream; see {@link cacheArchiveLimitBytes}. */
    maxBytes: number;
  }): Promise<
    { archiveId: string; transferId: string; to: VolumeTransfer } | undefined
  > {
    const { key } = args;
    const archive = await this.deps.db
      .insertInto("environment_cache_archives")
      .values({
        tenant_id: args.tenantId,
        project_id: key.project,
        environment_name: key.environment,
        cache_name: key.cache,
        commit_sha: key.commit,
        fill_id: args.fillId,
      })
      .onConflict((conflict) =>
        conflict
          .columns([
            "project_id",
            "environment_name",
            "cache_name",
            "commit_sha",
          ])
          // A save its replica abandoned is taken over.
          .doUpdateSet({
            fill_id: args.fillId,
            created_at: sql<Date>`now()`,
          })
          .where("environment_cache_archives.status", "=", "saving")
          .where(
            "environment_cache_archives.created_at",
            "<",
            sql<Date>`now() - make_interval(mins => ${SAVING_STALE_MINUTES})`,
          ),
      )
      .returning("id")
      .executeTakeFirst();
    if (!archive) return undefined;
    const transfer = await this.transfer({
      archiveId: archive.id,
      direction: "save",
      maxBytes: args.maxBytes,
    });
    return {
      archiveId: archive.id,
      transferId: transfer.transferId,
      to: transfer.transfer,
    };
  }

  /**
   * The machine finished streaming a save. The archive is saved only when
   * the store kept it and the control plane counted the bytes the machine
   * says it sent; otherwise nothing is recorded and a later fill saves.
   */
  async saved(args: {
    archiveId: string;
    transferId: string;
    machine: VolumeArchive;
  }): Promise<boolean> {
    const passed = await this.passed(args.transferId);
    const whole =
      passed !== undefined &&
      passed.digest === args.machine.digest &&
      passed.sizeBytes === args.machine.sizeBytes;
    if (!whole) {
      await this.forget({ archiveId: args.archiveId });
      return false;
    }
    await this.deps.db
      .updateTable("environment_cache_archives")
      .set({
        status: "saved",
        digest: passed.digest,
        size_bytes: String(passed.sizeBytes),
        saved_at: sql<Date>`now()`,
      })
      .where("id", "=", args.archiveId)
      .where("status", "=", "saving")
      .execute();
    await this.deps.db
      .deleteFrom("environment_cache_transfers")
      .where("id", "=", args.transferId)
      .execute();
    return true;
  }

  /** Nothing usable is kept for this archive: a later fill saves it again. */
  async forget(args: { archiveId: string }): Promise<void> {
    await this.deps.db
      .deleteFrom("environment_cache_archives")
      .where("id", "=", args.archiveId)
      .execute();
  }

  /**
   * Begin restoring a saved archive onto a machine. The transfer carries
   * no more than the bytes Work recorded when it saved: a store that
   * answers with more is cut off there.
   */
  async open(args: {
    archive: SavedCacheArchive;
  }): Promise<{ transferId: string; from: VolumeTransfer }> {
    const transfer = await this.transfer({
      archiveId: args.archive.id,
      direction: "restore",
      maxBytes: args.archive.sizeBytes,
    });
    return { transferId: transfer.transferId, from: transfer.transfer };
  }

  /**
   * Whether a restore brought back exactly what was saved: the store
   * answered, and both the control plane and the machine counted the bytes
   * and digest Work recorded when the trusted fill saved them. `missing`
   * when the store no longer has the archive.
   */
  async restored(args: {
    archive: SavedCacheArchive;
    transferId: string;
    machine: VolumeArchive | undefined;
  }): Promise<"verified" | "missing" | "mismatch"> {
    const row = await this.deps.db
      .deleteFrom("environment_cache_transfers")
      .where("id", "=", args.transferId)
      .returning(["digest", "size_bytes", "completed_at", "error"])
      .executeTakeFirst();
    if (row?.error === MISSING) return "missing";
    const { archive, machine } = args;
    return row?.completed_at &&
      machine &&
      row.digest === archive.digest &&
      Number(row.size_bytes) === archive.sizeBytes &&
      machine.digest === archive.digest &&
      machine.sizeBytes === archive.sizeBytes
      ? "verified"
      : "mismatch";
  }

  /**
   * A machine streams an archive in (the PUT of a save): piped into the
   * store as it arrives, counted and hashed on the way. Its token is used
   * up as the stream begins, and the stream fails once it passed the most
   * its cache may hold, so the store keeps nothing of it.
   */
  async receive(args: {
    transferId: string;
    token: string;
    body: AsyncIterable<Uint8Array>;
  }): Promise<VolumeArchive> {
    return withSpan(
      {
        tracer,
        name: "environment.cache.archive_save",
        attributes: { "catamorphic.cache.transfer.id": args.transferId },
      },
      async (span) => {
        const transfer = await this.claim({ ...args, direction: "save" });
        const counted = counting(args.body, transfer.maxBytes);
        try {
          await this.deps.store.save({
            key: transfer.key,
            archive: counted.stream,
          });
        } catch (error) {
          await this.failed({ transferId: args.transferId, error });
          throw error;
        }
        const archive = counted.result();
        span.setAttribute("catamorphic.cache.archive.bytes", archive.sizeBytes);
        await this.deps.db
          .updateTable("environment_cache_transfers")
          .set({
            digest: archive.digest,
            size_bytes: String(archive.sizeBytes),
            completed_at: sql<Date>`now()`,
          })
          .where("id", "=", args.transferId)
          .execute();
        return archive;
      },
    );
  }

  /**
   * A machine streams an archive out (the GET of a restore): piped from the
   * store, counted and hashed on the way, and recorded once it ended. The
   * stream fails once it passed the size Work recorded for the archive, so
   * a store cannot make a machine write more than what was saved. Undefined
   * when the store has none.
   */
  async send(args: {
    transferId: string;
    token: string;
  }): Promise<AsyncIterable<Uint8Array> | undefined> {
    const transfer = await this.claim({ ...args, direction: "restore" });
    const archive = await this.deps.store
      .restore({ key: transfer.key })
      .catch(async (error: unknown) => {
        await this.failed({ transferId: args.transferId, error });
        throw error;
      });
    if (!archive) {
      await this.deps.db
        .updateTable("environment_cache_transfers")
        .set({ error: MISSING })
        .where("id", "=", args.transferId)
        .execute();
      return undefined;
    }
    const counted = counting(archive, transfer.maxBytes);
    const { db } = this.deps;
    const { transferId } = args;
    const failed = (error: unknown) => this.failed({ transferId, error });
    return (async function* () {
      try {
        yield* counted.stream;
      } catch (error) {
        await failed(error);
        throw error;
      }
      const passed = counted.result();
      await db
        .updateTable("environment_cache_transfers")
        .set({
          digest: passed.digest,
          size_bytes: String(passed.sizeBytes),
          completed_at: sql<Date>`now()`,
        })
        .where("id", "=", transferId)
        .execute();
    })();
  }

  /** Transfers nobody finished in their time go; any pass may call it. */
  async sweep(): Promise<void> {
    await this.deps.db
      .deleteFrom("environment_cache_transfers")
      .where("expires_at", "<", sql<Date>`now() - interval '1 hour'`)
      .execute();
    await this.deps.db
      .deleteFrom("environment_cache_archives")
      .where("status", "=", "saving")
      .where(
        "created_at",
        "<",
        sql<Date>`now() - make_interval(mins => ${SAVING_STALE_MINUTES})`,
      )
      .execute();
  }

  private async transfer(args: {
    archiveId: string;
    direction: "save" | "restore";
    maxBytes: number;
  }): Promise<{ transferId: string; transfer: VolumeTransfer }> {
    const token = randomBytes(32).toString("base64url");
    const row = await this.deps.db
      .insertInto("environment_cache_transfers")
      .values({
        archive_id: args.archiveId,
        direction: args.direction,
        token_hash: hashOf(token),
        max_bytes: String(Math.max(0, Math.floor(args.maxBytes))),
        expires_at: sql<Date>`now() + make_interval(mins => ${TRANSFER_MINUTES})`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return {
      transferId: row.id,
      transfer: {
        url: this.deps.transferUrl({ transferId: row.id }),
        headers: { authorization: `Bearer ${token}` },
      },
    };
  }

  /**
   * The transfer a token opens, once: one statement uses the token up, so
   * of two streams sent with it only the first reaches the store. A wrong
   * token, another direction or a late one uses nothing up.
   */
  private async claim(args: {
    transferId: string;
    token: string;
    direction: "save" | "restore";
  }): Promise<{ key: CacheArchiveKey; maxBytes: number }> {
    const refused = () =>
      new CacheTransferRefusedError(
        "This cache transfer is unknown, already used, or past its time",
      );
    if (!/^[0-9a-f-]{36}$/i.test(args.transferId)) throw refused();
    const claimed = await this.deps.db
      .updateTable("environment_cache_transfers")
      .set({ claimed_at: sql<Date>`now()` })
      .where("id", "=", args.transferId)
      .where("direction", "=", args.direction)
      // The token is 256 random bits: only its hash is kept or compared.
      .where("token_hash", "=", hashOf(args.token))
      .where("claimed_at", "is", null)
      .where("expires_at", ">", sql<Date>`now()`)
      .returning(["archive_id", "max_bytes"])
      .executeTakeFirst();
    if (!claimed) throw refused();
    const archive = await this.deps.db
      .selectFrom("environment_cache_archives")
      .select(["project_id", "environment_name", "cache_name", "commit_sha"])
      .where("id", "=", claimed.archive_id)
      .executeTakeFirst();
    if (!archive) throw refused();
    return {
      key: {
        project: archive.project_id,
        environment: archive.environment_name,
        cache: archive.cache_name,
        commit: archive.commit_sha,
      },
      maxBytes: Number(claimed.max_bytes),
    };
  }

  private async passed(transferId: string): Promise<VolumeArchive | undefined> {
    const row = await this.deps.db
      .selectFrom("environment_cache_transfers")
      .select(["digest", "size_bytes", "completed_at"])
      .where("id", "=", transferId)
      .executeTakeFirst();
    if (!row?.completed_at || !row.digest || row.size_bytes === null)
      return undefined;
    return { digest: row.digest, sizeBytes: Number(row.size_bytes) };
  }

  private async failed(args: {
    transferId: string;
    error: unknown;
  }): Promise<void> {
    await this.deps.db
      .updateTable("environment_cache_transfers")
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

/** What a restore's transfer says when the store had no archive. */
const MISSING = "missing";

/**
 * A stream that counts and hashes what passes through it, and fails with
 * {@link CacheArchiveTooLargeError} before handing on a chunk that would
 * take it past `maxBytes`.
 */
function counting(
  source: AsyncIterable<Uint8Array>,
  maxBytes: number,
): {
  stream: AsyncIterable<Uint8Array>;
  result: () => VolumeArchive;
} {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let digest: string | undefined;
  return {
    stream: (async function* () {
      for await (const chunk of source) {
        if (sizeBytes + chunk.byteLength > maxBytes)
          throw new CacheArchiveTooLargeError(maxBytes);
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        yield chunk;
      }
      digest = hash.digest("hex");
    })(),
    result: () => {
      if (digest === undefined)
        throw new Error("The archive's stream ended before its last byte");
      return { digest, sizeBytes };
    },
  };
}
