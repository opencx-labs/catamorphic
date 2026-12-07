import type { DB } from "@catamorphic/db";
import type { VolumeArchive, VolumeTransfer } from "@catamorphic/sandbox";
import { type Kysely, sql } from "kysely";
import type { TransfersService } from "./transfers.js";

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

/**
 * The archives of Environment caches in the host's store (ADR 0360), and
 * the streams that move them. A machine streams a generation's archive to
 * or from a one-time transfer URL of the control plane (ADR 0375), which
 * pipes it into or out of the store, counting and hashing every byte that
 * passes. Everything about an archive and a transfer is in Postgres, so
 * any replica serves the stream and the fill's replica reads what passed.
 */
export class CacheArchivesService {
  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      store: CacheStore;
      /** The control plane's transfers: archives reach the store through them. */
      transfers: TransfersService;
    },
  ) {
    deps.transfers.serveArchives({
      save: async ({ archiveId, archive }) =>
        deps.store.save({ key: await this.keyOf(archiveId), archive }),
      restore: async ({ archiveId }) =>
        deps.store.restore({ key: await this.keyOf(archiveId) }),
    });
  }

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
    const transfer = await this.deps.transfers.openArchive({
      archiveId: archive.id,
      direction: "upload",
      maxBytes: args.maxBytes,
      minutes: TRANSFER_MINUTES,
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
    const passed = await this.deps.transfers.passed(args.transferId);
    const whole =
      typeof passed === "object" &&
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
    await this.deps.transfers.forget(args.transferId);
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
    const transfer = await this.deps.transfers.openArchive({
      archiveId: args.archive.id,
      direction: "download",
      maxBytes: args.archive.sizeBytes,
      minutes: TRANSFER_MINUTES,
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
    const passed = await this.deps.transfers.passed(args.transferId);
    await this.deps.transfers.forget(args.transferId);
    if (passed === "missing") return "missing";
    const { archive, machine } = args;
    return passed &&
      machine &&
      passed.digest === archive.digest &&
      passed.sizeBytes === archive.sizeBytes &&
      machine.digest === archive.digest &&
      machine.sizeBytes === archive.sizeBytes
      ? "verified"
      : "mismatch";
  }

  /** Transfers nobody finished in their time go; any pass may call it. */
  async sweep(): Promise<void> {
    await this.deps.transfers.sweep();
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

  /** The key of the archive a transfer moves. */
  private async keyOf(archiveId: string): Promise<CacheArchiveKey> {
    const archive = await this.deps.db
      .selectFrom("environment_cache_archives")
      .select(["project_id", "environment_name", "cache_name", "commit_sha"])
      .where("id", "=", archiveId)
      .executeTakeFirstOrThrow();
    return {
      project: archive.project_id,
      environment: archive.environment_name,
      cache: archive.cache_name,
      commit: archive.commit_sha,
    };
  }
}
