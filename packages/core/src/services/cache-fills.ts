import type { DB } from "@catamorphic/db";
import { type ProjectManager, shellQuote } from "@catamorphic/git";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  cacheVolumeKey,
  followProcess,
  resolveSetupEgress,
  SANDBOX_CAPABILITIES,
  type SandboxProvider,
  type VolumeArchive,
  type WorkloadKind,
} from "@catamorphic/sandbox";
import { PROJECT_MANIFEST_PATH } from "@catamorphic/workflow/project-layout";
import { type Kysely, sql } from "kysely";
import { type Identity, projectPrincipalIdentity } from "../identity.js";
import {
  allocationSandboxProvider,
  withAllocationSandboxPolicy,
} from "./allocation-sandbox-provider.js";
import { CACHE_PROVENANCE_FILE, queueMachineFill } from "./cache-mounts.js";
import {
  type CacheArchivesService,
  cacheArchiveLimitBytes,
} from "./cache-store.js";
import type {
  ExecutionAllocation,
  ExecutionAllocationsService,
} from "./execution-allocations-service.js";
import {
  admissionPolicy,
  type ExecutionEnvironmentsService,
} from "./execution-environments-service.js";
import { outOfDiskFor, withOutOfDisk } from "./out-of-disk.js";
import {
  PlacementWaitsService,
  type PlacementWaitTarget,
} from "./placement-waits.js";
import { readProgramFile } from "./program-reader.js";
import {
  DEFAULT_CACHE_FILL_TIMEOUT_MINUTES,
  DEFAULT_CACHE_SIZE_MB,
  DEFAULT_CHECKOUT_TIMEOUT_MINUTES,
  type EnvironmentCache,
  type ProjectEnvironmentDefinition,
  type ProjectEnvironmentsService,
  parseProjectEnvironmentPolicy,
} from "./project-environments-service.js";
import type { SecretsService } from "./secrets-service.js";
import { SecretMask, secretForms } from "./sessions/secret-mask.js";
import type { WorkWakeups } from "./work-wakeups.js";
import { EnvironmentCapacityError } from "./worker-capacity.js";
import { type CheckoutGateway, deliverSandboxBase } from "./workspace-base.js";
import { onSetupNetwork, WIDENING_GRACE_MS } from "./workspace-setup.js";

const tracer = getTracer("@catamorphic/core");

/** Tries of one fill before it fails, counting runs a lost replica left. */
export const CACHE_FILL_ATTEMPTS = 3;

/** How long a replica holds a fill it runs without renewing the claim. */
const CLAIM_MS = 2 * 60_000;

/** A fill still waiting for room on its machine after this fails. */
const QUEUE_LIMIT_MINUTES = 60;

/** Lines of a failed fill's output kept with its error. */
const LOG_TAIL_CHARS = 4_000;

/** Fills one pass starts. */
const CLAIM_LIMIT = 8;

/** Where the helper that checks a filled generation mounts it. */
const CHECK_PATH = "/work-cache-check";

/**
 * The shell command that measures a generation in KiB (ADR 0334): du's own
 * status, so a du that could not read part of it fails the check rather
 * than passing with an undercount.
 */
export function cacheSizeCommand(path: string): string {
  return `s=$(du -sk -- ${shellQuote(path)}) || exit 1; printf '%s\\n' "\${s%%[[:space:]]*}"`;
}

/**
 * The shell script that searches a generation for secret values (ADR
 * 0334): one pattern file per secret in `directory`, each line a form. It
 * prints the name of each secret found, and exits 3 when grep could not read
 * something (status above 1), so an unreadable file never reads as clean.
 */
export function secretScanScript(args: {
  directory: string;
  path: string;
}): string {
  return [
    `d=${shellQuote(args.directory)}`,
    "s=0",
    `for f in "$d"/*; do [ -s "$f" ] || continue; grep -rqF -f "$f" -- ${shellQuote(args.path)} 2>/dev/null; r=$?; if [ "$r" -eq 0 ]; then basename "$f"; elif [ "$r" -gt 1 ]; then s=3; fi; done`,
    'rm -rf "$d"',
    'exit "$s"',
  ].join("; ");
}

/**
 * The forms of a secret value searched for in a filled generation: those
 * output masking knows (ADR 0206), and its base64 at the two other byte
 * alignments, as it appears inside a longer encoded value.
 */
export function scanForms(value: string): string[] {
  const forms = new Set(secretForms(value));
  if (forms.size === 0) return [];
  for (const offset of [0, 1, 2]) {
    const encoded = Buffer.concat([
      Buffer.alloc(offset),
      Buffer.from(value),
    ]).toString("base64");
    // Characters that depend on the value's bytes alone.
    const core = encoded.slice(offset === 0 ? 0 : 4, -4);
    if (core.length >= 8) forms.add(core);
  }
  return [...forms].filter((form) => form.length > 0 && !form.includes("\n"));
}

/**
 * A shell prefix setting `$p` to a cache's path in the sandbox: `~` is the
 * sandbox user's home, as the mount resolved it.
 */
function cacheTarget(path: string): string {
  return `p=${shellQuote(path)}; case "$p" in "~") p="$HOME";; "~/"*) p="$HOME/\${p#\\~/}";; esac`;
}

/** The process a fill runs as in its sandbox. */
const FILL_PROCESS_NAME = "Cache fill";

/** A fill's state as operators and workflows see it (ADR 0334). */
export interface CacheFillState {
  id: string;
  environment: string;
  cache: string;
  machine: string | null;
  status: "queued" | "running" | "succeeded" | "failed" | "evicted";
  /** `prepare`: a machine being prepared for the Environment (ADR 0360). */
  reason: "requested" | "first-use" | "prepare";
  /**
   * The copy came from the host's cache store (ADR 0360): what a trusted
   * fill of `commit` saved, restored instead of running the fill command.
   */
  restored: boolean;
  commit: string | null;
  generation: number | null;
  attempts: number;
  sizeBytes: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  lastUsedAt: string | null;
}

/** One cache's copies across machines, and its latest fill on each. */
export interface EnvironmentCacheState {
  environment: string;
  cache: string;
  path: string;
  sizeMb: number;
  copies: Array<{
    machine: string;
    generation: number;
    commit: string | null;
    filledAt: string | null;
    sizeBytes: number | null;
    lastUsedAt: string | null;
  }>;
  fills: CacheFillState[];
}

/** What a fill that published left: its size, revision, and where it is. */
interface FillOutcome {
  sizeBytes: number;
  commit: string;
  /** The cache's limit at the revision it filled from, in MiB. */
  sizeMb: number;
  machine: SandboxProvider;
  key: string;
  /** The archive it was restored from, when the fill command did not run. */
  restoredFrom?: string;
}

/** A fill request the program does not allow. */
export class CacheFillRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CacheFillRefusedError";
  }
}

type FillRow = {
  id: string;
  tenant_id: string;
  project_id: string;
  environment_name: string;
  cache_name: string;
  worker_node_id: string | null;
  commit_sha: string | null;
  reason: string;
  status: string;
  generation: string | number | bigint | null;
  attempts: number;
  size_bytes: string | number | bigint | null;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
  last_used_at: Date | null;
  restored_from: string | null;
};

/**
 * A fill one pass claimed, and the Allocations earlier attempts of it
 * still held, released with the claim: their sandboxes are removed once
 * this attempt knows its machine.
 */
interface ClaimedFill {
  fill: FillRow;
  earlier: Array<{ id: string; sandboxProviderId: string | null }>;
}

/** The fill ids a request row keeps. */
function idsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}

function stateOf(row: FillRow): CacheFillState {
  const status = row.status as CacheFillState["status"];
  return {
    id: row.id,
    environment: row.environment_name,
    cache: row.cache_name,
    machine: row.worker_node_id,
    status,
    reason:
      row.reason === "first-use" || row.reason === "prepare"
        ? row.reason
        : "requested",
    restored: row.restored_from !== null,
    commit: row.commit_sha,
    generation: row.generation === null ? null : Number(row.generation),
    attempts: row.attempts,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    error: row.error,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  };
}

/**
 * The project's Environment caches (ADR 0334): fill requests, the fills a
 * dispatch pass runs on each machine, eviction, and their state.
 */
export class CacheFillsService {
  /**
   * Fills this process runs, so a host (or a test) can wait for them.
   * Replica memory (a): each is a fill this replica claimed through its
   * renewed Postgres claim; if the replica dies the claim lapses and another
   * replica retries the fill.
   */
  private readonly running = new Set<Promise<void>>();

  /** Fills waiting for a machine with room, as demand reads them (ADR 0258). */
  private readonly placementWaits: PlacementWaitsService;

  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      projectManager: ProjectManager;
      projectEnvironments: ProjectEnvironmentsService;
      executionEnvironments: ExecutionEnvironmentsService;
      executionAllocations: ExecutionAllocationsService;
      /** Read per call: constructed after this service. */
      secrets?: () => Pick<SecretsService, "resolveForSetup"> | undefined;
      /**
       * Where a fill's sandbox fetches the revision it fills from (ADR
       * 0366): the checkout gateway as the project's sandboxes reach it.
       * Absent, or answering nothing, on a host that serves its sandboxes
       * no gateway: the revision is uploaded in parts instead.
       */
      checkoutGateway?: (args: {
        projectId: string;
      }) => CheckoutGateway | undefined;
      /** Copies no sandbox mounted for this long are evicted. */
      retentionDays: number;
      /** How often a running fill renews its claim; a quarter of it by default. */
      claimRenewMs?: number;
      /** Hears that a fill began waiting for a machine (ADR 0229). */
      wakeups?: WorkWakeups;
      /**
       * The host's cache store (ADR 0360): a fill restores from it where it
       * holds the cache, and what a fill wrote is saved to it. Absent,
       * every machine fills its own.
       */
      archives?: CacheArchivesService;
      /**
       * Whether a machine may take a project's own trusted work that has
       * no chat key (a cache fill, a preparation), whoever asks and whether
       * or not it is online: what the host's placement would answer. A
       * request that names a machine it does not admit is refused as one
       * that names no machine at all. Absent, every machine of the tenant
       * admits every project.
       */
      machineAdmits?: (args: {
        tenantId: string;
        projectId: string;
        machine: string;
      }) => Promise<boolean> | boolean;
    },
  ) {
    this.placementWaits = new PlacementWaitsService(deps.db, deps.wakeups);
  }

  /**
   * Fill a cache from a published revision of `main` (ADR 0334): on
   * `machine` when one is named (ADR 0360), else on every machine holding a
   * copy or being prepared for the Environment, or on one placement chooses
   * when none does. The command is the cache's own; `commit`, when given,
   * must be a revision Work published, and is the published main otherwise.
   * Idempotent per key: a retry answers with the fills the first call
   * queued.
   */
  async request(args: {
    identity: Identity;
    projectId: string;
    environment: string;
    cache: string;
    commit?: string;
    /** The machine to fill, by its node id, as a fill's `machine` reads. */
    machine?: string;
    idempotencyKey: string;
  }): Promise<{ fills: CacheFillState[] }> {
    return withSpan(
      {
        tracer,
        name: "environment.cache.fill_request",
        attributes: {
          "catamorphic.project.id": args.projectId,
          "catamorphic.environment.name": args.environment,
          "catamorphic.cache.name": args.cache,
        },
      },
      async () => {
        const existing = await this.deps.db
          .selectFrom("environment_cache_requests")
          .selectAll()
          .where("project_id", "=", args.projectId)
          .where("idempotency_key", "=", args.idempotencyKey)
          .executeTakeFirst();
        if (existing)
          return { fills: await this.fills(idsOf(existing.fill_ids)) };
        const commit = await this.liveRevision({
          tenantId: args.identity.tenantId,
          projectId: args.projectId,
          ...(args.commit !== undefined ? { commit: args.commit } : {}),
        });
        const definition = await this.declaredAt({
          tenantId: args.identity.tenantId,
          projectId: args.projectId,
          environment: args.environment,
          commit,
        });
        if (!definition?.caches?.[args.cache])
          throw new CacheFillRefusedError(
            `Environment '${args.environment}' declares no cache '${args.cache}' at ${commit.slice(0, 12)}, the revision it would fill from`,
          );
        if (args.machine !== undefined)
          await this.requireMachine({
            tenantId: args.identity.tenantId,
            projectId: args.projectId,
            machine: args.machine,
          });
        const holders =
          args.machine !== undefined
            ? [args.machine]
            : await this.holders({
                projectId: args.projectId,
                environment: args.environment,
                cache: args.cache,
              });
        const nodes: Array<string | null> = holders.length ? holders : [null];
        const ids: string[] = [];
        for (const node of nodes) {
          const id = await queueMachineFill({
            db: this.deps.db,
            tenantId: args.identity.tenantId,
            projectId: args.projectId,
            environment: args.environment,
            cache: args.cache,
            node,
            commit,
            reason: "requested",
          });
          if (id) ids.push(id);
        }
        // A concurrent call with the same key keeps the first answer.
        await this.deps.db
          .insertInto("environment_cache_requests")
          .values({
            project_id: args.projectId,
            idempotency_key: args.idempotencyKey,
            environment_name: args.environment,
            cache_name: args.cache,
            commit_sha: commit,
            fill_ids: JSON.stringify(ids),
          })
          .onConflict((conflict) =>
            conflict.columns(["project_id", "idempotency_key"]).doNothing(),
          )
          .execute();
        const kept = await this.deps.db
          .selectFrom("environment_cache_requests")
          .select("fill_ids")
          .where("project_id", "=", args.projectId)
          .where("idempotency_key", "=", args.idempotencyKey)
          .executeTakeFirstOrThrow();
        return { fills: await this.fills(idsOf(kept.fill_ids)) };
      },
    );
  }

  /**
   * Fail unless `machine` is a machine of this tenant that takes this
   * project's own work. One answer for a machine Work does not know and
   * for one kept for another project or a member, so a caller learns
   * nothing of machines that are not its project's to use, and nothing is
   * queued for a machine placement would refuse.
   */
  async requireMachine(args: {
    tenantId: string;
    projectId: string;
    machine: string;
  }): Promise<void> {
    const node = await this.deps.db
      .selectFrom("worker_nodes")
      .select("id")
      .where("id", "=", args.machine)
      .where("tenant_id", "=", args.tenantId)
      .executeTakeFirst();
    const admitted =
      node !== undefined && ((await this.deps.machineAdmits?.(args)) ?? true);
    if (!admitted)
      throw new CacheFillRefusedError(
        `Work knows no machine '${args.machine}' that takes this project's work; name one by its id, as a fill's machine reads`,
      );
  }

  /**
   * The machines a request refreshes: those holding a copy of the cache,
   * and those prepared or being prepared for its Environment (ADR 0360),
   * so a spare whose fill failed is filled again by the project's schedule.
   */
  private async holders(args: {
    projectId: string;
    environment: string;
    cache: string;
  }): Promise<string[]> {
    const [copies, prepared] = await Promise.all([
      this.deps.db
        .selectFrom("environment_cache_fills as fill")
        .innerJoin("worker_nodes as node", "node.id", "fill.worker_node_id")
        .select("fill.worker_node_id")
        .distinct()
        .where("fill.project_id", "=", args.projectId)
        .where("fill.environment_name", "=", args.environment)
        .where("fill.cache_name", "=", args.cache)
        .where("fill.status", "=", "succeeded")
        .where("node.enabled", "=", true)
        .execute(),
      this.deps.db
        .selectFrom("machine_preparations as preparation")
        .innerJoin(
          "worker_nodes as node",
          "node.id",
          "preparation.worker_node_id",
        )
        .select("preparation.worker_node_id")
        .where("preparation.project_id", "=", args.projectId)
        .where("preparation.environment_name", "=", args.environment)
        .where("node.enabled", "=", true)
        .execute(),
    ]);
    return [
      ...new Set(
        [...copies, ...prepared].flatMap((row) =>
          row.worker_node_id ? [row.worker_node_id] : [],
        ),
      ),
    ].sort();
  }

  /** Every declared cache of the project, its copies and recent fills. */
  async list(args: {
    identity: Identity;
    projectId: string;
  }): Promise<EnvironmentCacheState[]> {
    const policy = await this.deps.projectEnvironments.list(args);
    const rows = await this.deps.db
      .selectFrom("environment_cache_fills")
      .selectAll()
      .where("project_id", "=", args.projectId)
      .where("tenant_id", "=", args.identity.tenantId)
      .orderBy("created_at", "desc")
      .limit(500)
      .execute();
    const states: EnvironmentCacheState[] = [];
    for (const [environment, definition] of Object.entries(
      policy.environments,
    ).sort(([left], [right]) => left.localeCompare(right)))
      for (const [cache, declared] of Object.entries(
        definition.caches ?? {},
      ).sort(([left], [right]) => left.localeCompare(right))) {
        const mine = rows.filter(
          (row) =>
            row.environment_name === environment && row.cache_name === cache,
        );
        const copies = new Map<
          string,
          EnvironmentCacheState["copies"][number]
        >();
        for (const row of [...mine].sort(
          (left, right) => Number(right.generation) - Number(left.generation),
        ))
          if (
            row.status === "succeeded" &&
            row.worker_node_id &&
            row.generation !== null &&
            !copies.has(row.worker_node_id)
          )
            copies.set(row.worker_node_id, {
              machine: row.worker_node_id,
              generation: Number(row.generation),
              commit: row.commit_sha,
              filledAt: row.finished_at?.toISOString() ?? null,
              sizeBytes:
                row.size_bytes === null ? null : Number(row.size_bytes),
              lastUsedAt: row.last_used_at?.toISOString() ?? null,
            });
        states.push({
          environment,
          cache,
          path: declared.path,
          sizeMb: declared.sizeMb ?? DEFAULT_CACHE_SIZE_MB,
          copies: [...copies.values()],
          fills: mine.slice(0, 20).map(stateOf),
        });
      }
    return states;
  }

  /**
   * One pass (ADR 0334): evict copies nobody used, fail fills that waited
   * too long, and start the fills that are due on this replica. Fills run
   * in the background; {@link drain} waits for them.
   */
  async dispatch(): Promise<number> {
    await this.evict();
    await this.reclaimHelpers();
    await this.deps.archives?.sweep().catch(() => {});
    const claimed = await this.claim();
    for (const attempt of claimed) {
      const run = this.run(attempt)
        .catch((error: unknown) =>
          console.warn(
            `[catamorphic] Cache fill ${attempt.fill.id} failed`,
            error,
          ),
        )
        .finally(() => this.running.delete(run));
      this.running.add(run);
    }
    return claimed.length;
  }

  /** Wait for the fills this process runs. */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }

  private async fills(ids: readonly string[]): Promise<CacheFillState[]> {
    if (ids.length === 0) return [];
    const rows = await this.deps.db
      .selectFrom("environment_cache_fills")
      .selectAll()
      .where("id", "in", [...ids])
      .execute();
    return ids
      .map((id) => rows.find((row) => row.id === id))
      .filter((row): row is (typeof rows)[number] => row !== undefined)
      .map(stateOf);
  }

  /**
   * The revision a fill runs at (ADR 0334): one that went live through the
   * project's deploy gate (ADR 0331), `applied`, never one pending,
   * deploying, failed or superseded. `commit` names one; by default the
   * latest.
   */
  async liveRevision(args: {
    tenantId: string;
    projectId: string;
    commit?: string;
  }): Promise<string> {
    const commit = args.commit?.toLowerCase();
    if (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit))
      throw new CacheFillRefusedError(
        `'${args.commit}' is not a commit: a cache fills only from a revision of main that went live, named by its full commit`,
      );
    const row = await this.deps.db
      .selectFrom("published_revisions")
      .select("commit_sha")
      .where("project_id", "=", args.projectId)
      .where("tenant_id", "=", args.tenantId)
      .where("status", "=", "applied")
      .$if(commit !== undefined, (query) =>
        query.where("commit_sha", "=", commit ?? ""),
      )
      .orderBy("sequence", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!row)
      throw new CacheFillRefusedError(
        commit !== undefined
          ? `Commit ${commit} is not a revision of main that went live for this project; a cache fills only from those, never from a pull request, a session branch, a draft, or a revision whose deploy is pending or failed`
          : "No revision of main has gone live for this project yet, so there is nothing to fill a cache from",
      );
    return row.commit_sha;
  }

  /**
   * The Environment as the program declares it at `commit`: the cache's
   * command, size and path, and the setup's network and secrets the fill
   * runs with, all of the one revision it checks out.
   */
  async declaredAt(args: {
    tenantId: string;
    projectId: string;
    environment: string;
    commit: string;
  }): Promise<ProjectEnvironmentDefinition | undefined> {
    const repo = await this.deps.projectManager.openPublished({
      tenantId: args.tenantId,
      projectId: args.projectId,
    });
    try {
      const content = await readProgramFile(
        repo,
        args.commit,
        PROJECT_MANIFEST_PATH,
      );
      if (!content) return undefined;
      return parseProjectEnvironmentPolicy(JSON.parse(content)).environments[
        args.environment
      ];
    } finally {
      await repo.dispose();
    }
  }

  private async evict(): Promise<void> {
    const days = this.deps.retentionDays;
    // A copy no sandbox mounted for the retention period is never mounted
    // again; its machine prunes the volume on the same schedule.
    await this.deps.db
      .updateTable("environment_cache_fills")
      .set({ status: "evicted" })
      .where("status", "=", "succeeded")
      .where(
        sql<boolean>`coalesce(last_used_at, finished_at, created_at) < now() - make_interval(days => ${days})`,
      )
      .execute();
    // A fill whose helper is not yet removed stays until it is: its row is
    // the only record of that helper (ADR 0334).
    await this.deps.db
      .deleteFrom("environment_cache_fills")
      .where("status", "in", ["failed", "evicted"])
      .where("check_sandbox_id", "is", null)
      .where(
        sql<boolean>`coalesce(finished_at, created_at) < now() - make_interval(days => ${days})`,
      )
      .execute();
    await this.deps.db
      .deleteFrom("environment_cache_requests")
      .where(sql<boolean>`created_at < now() - make_interval(days => ${days})`)
      .execute();
    const waitedOut = await this.deps.db
      .updateTable("environment_cache_fills")
      .set({
        status: "failed",
        error: `Waited ${QUEUE_LIMIT_MINUTES} minutes for room on its machine`,
        finished_at: sql<Date>`now()`,
      })
      .where("status", "=", "queued")
      .where(
        sql<boolean>`queued_at < now() - make_interval(mins => ${QUEUE_LIMIT_MINUTES})`,
      )
      // Waiting behind a fill of the same cache is not waiting for room.
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("environment_cache_fills as ahead")
              .select("ahead.id")
              .whereRef(
                "ahead.project_id",
                "=",
                "environment_cache_fills.project_id",
              )
              .whereRef(
                "ahead.environment_name",
                "=",
                "environment_cache_fills.environment_name",
              )
              .whereRef(
                "ahead.cache_name",
                "=",
                "environment_cache_fills.cache_name",
              )
              .whereRef(
                "ahead.worker_node_id",
                "=",
                "environment_cache_fills.worker_node_id",
              )
              .where("ahead.status", "=", "running"),
          ),
        ),
      )
      .returning(["id", "tenant_id"])
      .execute();
    // A fill that ends waiting holds nothing either (ADR 0366): what a run
    // of it left before it was requeued goes with it.
    for (const row of waitedOut)
      await this.deps.executionAllocations.releaseRooted({
        tenantId: row.tenant_id,
        rootWorkloadId: row.id,
      });
  }

  /**
   * Claim due fills: queued ones whose machine runs no fill of that cache,
   * and running ones whose replica stopped renewing (tried again with a
   * new generation, up to {@link CACHE_FILL_ATTEMPTS}). Each claimed fill
   * gets a new generation, so no attempt writes into another's volume, and
   * gives back in the same transaction whatever an earlier attempt of it
   * still holds (ADR 0366): the claim and the release are one step, so a
   * run that lost its claim never has its successor's Allocation released
   * under it, and nothing of a dead attempt keeps the room this one needs.
   */
  private async claim(): Promise<ClaimedFill[]> {
    return this.deps.db.transaction().execute(async (trx) => {
      const due = await trx
        .selectFrom("environment_cache_fills as fill")
        .selectAll("fill")
        .where((eb) =>
          eb.or([
            eb.and([
              eb("fill.status", "=", "queued"),
              eb.or([
                eb("fill.retry_at", "is", null),
                eb("fill.retry_at", "<=", sql<Date>`now()`),
              ]),
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("environment_cache_fills as other")
                    .select("other.id")
                    .whereRef("other.project_id", "=", "fill.project_id")
                    .whereRef(
                      "other.environment_name",
                      "=",
                      "fill.environment_name",
                    )
                    .whereRef("other.cache_name", "=", "fill.cache_name")
                    .whereRef(
                      "other.worker_node_id",
                      "=",
                      "fill.worker_node_id",
                    )
                    .where("other.status", "=", "running"),
                ),
              ),
            ]),
            eb.and([
              eb("fill.status", "=", "running"),
              eb("fill.claimed_until", "<", sql<Date>`now()`),
            ]),
          ]),
        )
        .orderBy("fill.created_at")
        .limit(CLAIM_LIMIT)
        .forUpdate()
        .skipLocked()
        .execute();
      const claimed: ClaimedFill[] = [];
      for (const row of due) {
        if (row.attempts >= CACHE_FILL_ATTEMPTS) {
          // What its last attempt left on the machine goes too: the
          // machine's cleanup destroys a released Allocation's sandbox and
          // gives its reservation back.
          await this.deps.executionAllocations.releaseRooted({
            tenantId: row.tenant_id,
            rootWorkloadId: row.id,
            transaction: trx,
          });
          await trx
            .updateTable("environment_cache_fills")
            .set({
              status: "failed",
              error:
                row.error ??
                `Its replica stopped ${CACHE_FILL_ATTEMPTS} times while it ran`,
              finished_at: sql<Date>`now()`,
              claimed_until: null,
            })
            .where("id", "=", row.id)
            .execute();
          continue;
        }
        const updated = await trx
          .updateTable("environment_cache_fills")
          .set({
            status: "running",
            attempts: row.attempts + 1,
            // An earlier attempt's generation stays named, for retirement.
            abandoned_generations: sql`CASE WHEN generation IS NULL THEN abandoned_generations ELSE abandoned_generations || jsonb_build_array(generation) END`,
            generation: sql<string>`nextval('environment_cache_generations')`,
            claimed_until: sql<Date>`now() + make_interval(secs => ${CLAIM_MS / 1000})`,
            started_at: sql<Date>`now()`,
            retry_at: null,
          })
          .where("id", "=", row.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        const earlier = await this.deps.executionAllocations.releaseRooted({
          tenantId: row.tenant_id,
          rootWorkloadId: row.id,
          transaction: trx,
        });
        claimed.push({ fill: updated, earlier });
      }
      return claimed;
    });
  }

  /** Run one claimed fill to its end. */
  private async run(claimed: ClaimedFill): Promise<void> {
    const { fill } = claimed;
    const generation = Number(fill.generation);
    const mine = () =>
      this.deps.db
        .updateTable("environment_cache_fills")
        .where("id", "=", fill.id)
        .where("status", "=", "running")
        .where("generation", "=", String(generation));
    // A run that can no longer renew its claim stops: another replica
    // may have taken the fill over.
    const lost = new AbortController();
    const renew = setInterval(
      () => {
        void mine()
          .set({
            claimed_until: sql<Date>`now() + make_interval(secs => ${CLAIM_MS / 1000})`,
          })
          .executeTakeFirst()
          .then((result) => {
            if (Number(result.numUpdatedRows) === 0)
              lost.abort(new Error("This fill's claim moved to another run"));
          })
          .catch(() => {});
      },
      this.deps.claimRenewMs ?? CLAIM_MS / 4,
    );
    renew.unref?.();
    let mask = new SecretMask({});
    const fail = async (error: unknown) => {
      const said = error instanceof Error ? error.message : String(error);
      // A fill that found no room says so (ADR 0336).
      const message = withOutOfDisk(
        said,
        await outOfDiskFor({
          db: this.deps.db,
          nodeId: fill.worker_node_id,
          texts: [said],
        }),
      );
      await mine()
        .set({
          status: "failed",
          error: mask.text(message).slice(-LOG_TAIL_CHARS - 500),
          finished_at: sql<Date>`now()`,
          claimed_until: null,
        })
        .execute();
    };
    try {
      await withSpan(
        {
          tracer,
          name: "environment.cache.fill",
          attributes: {
            "catamorphic.project.id": fill.project_id,
            "catamorphic.environment.name": fill.environment_name,
            "catamorphic.cache.name": fill.cache_name,
            "catamorphic.cache.generation": generation,
          },
        },
        async () => {
          const outcome = await this.fill({
            fill,
            earlier: claimed.earlier,
            generation,
            signal: lost.signal,
            onSecrets: (values) => {
              mask = new SecretMask(
                Object.fromEntries(
                  Object.entries(values).map(([name, value]) => [
                    name,
                    [value],
                  ]),
                ),
              );
            },
          });
          if (outcome === "requeued") return;
          lost.signal.throwIfAborted();
          // Published in one statement, once its sandbox is gone: every
          // sandbox made from now on mounts this generation.
          const published = await mine()
            .set({
              status: "succeeded",
              size_bytes: String(outcome.sizeBytes),
              commit_sha: outcome.commit,
              finished_at: sql<Date>`now()`,
              last_used_at: sql<Date>`now()`,
              claimed_until: null,
              error: null,
              restored_from: outcome.restoredFrom ?? null,
            })
            .executeTakeFirst();
          // What a trusted fill wrote is offered to the host's store (ADR
          // 0360); what came from the store is already there.
          if (
            Number(published.numUpdatedRows) > 0 &&
            outcome.restoredFrom === undefined
          )
            await this.save({ fill, ...outcome });
        },
      );
    } catch (error) {
      await fail(error);
    } finally {
      clearInterval(renew);
      // However this attempt ended (published, failed, joined another,
      // thrown before it held anything of its own), the fill holds nothing
      // on its machine unless it is still this run's to continue: its
      // machine reads as quiet again (ADR 0366).
      await this.releaseEnded(fill).catch((error: unknown) =>
        console.warn(
          `[catamorphic] Could not release what cache fill ${fill.id} held`,
          error,
        ),
      );
      // The fill waiting behind this one starts its wait now.
      await this.deps.db
        .updateTable("environment_cache_fills")
        .set({ queued_at: sql<Date>`now()` })
        .where("project_id", "=", fill.project_id)
        .where("environment_name", "=", fill.environment_name)
        .where("cache_name", "=", fill.cache_name)
        .where("worker_node_id", "=", fill.worker_node_id ?? "")
        .where("status", "=", "queued")
        .execute()
        .catch(() => {});
    }
  }

  /**
   * The fill itself: its own Allocation on the machine, a fresh sandbox of
   * the Environment's image holding a live revision alone, which it
   * fetched by Git, on that revision's setup network for its command, with
   * the one cache generation writable.
   * Every step goes through the Allocation's guard, so a released
   * Allocation or a lost machine lease stops it, and so does a lost claim.
   * Answers its size and commit, or `requeued` when the machine had no room.
   */
  private async fill(args: {
    fill: FillRow;
    /** What its claim released of earlier attempts, to remove there. */
    earlier: ClaimedFill["earlier"];
    generation: number;
    signal: AbortSignal;
    onSecrets: (values: Record<string, string>) => void;
  }): Promise<FillOutcome | "requeued"> {
    const { fill, signal } = args;
    const identity = projectPrincipalIdentity({
      tenantId: fill.tenant_id,
      projectId: fill.project_id,
      environment: fill.environment_name,
    });
    // The revision it fills from, and the cache as that revision declares
    // it: command, size, path, and the setup's network and secrets.
    const commit = await this.liveRevision({
      tenantId: fill.tenant_id,
      projectId: fill.project_id,
      ...(fill.commit_sha ? { commit: fill.commit_sha } : {}),
    });
    const definition = await this.declaredAt({
      tenantId: fill.tenant_id,
      projectId: fill.project_id,
      environment: fill.environment_name,
      commit,
    });
    const cache: EnvironmentCache | undefined =
      definition?.caches?.[fill.cache_name];
    if (!definition || !cache)
      throw new CacheFillRefusedError(
        `Environment '${fill.environment_name}' declares no cache '${fill.cache_name}' at ${commit.slice(0, 12)}, the live revision it fills from`,
      );
    const workload = definition.workloads.includes("agent")
      ? "agent"
      : "workflow";
    // It writes up to its size: placement and admission keep that room
    // above the full floor (ADR 0336).
    const sizeMb = cache.sizeMb ?? DEFAULT_CACHE_SIZE_MB;
    const placed = await this.deps.executionEnvironments
      .admitOrWait({
        identity,
        projectId: fill.project_id,
        owner: null,
        environment: fill.environment_name,
        ...(fill.worker_node_id ? { workerNodeId: fill.worker_node_id } : {}),
        requirements: { workload },
        // Image, Dockerfile, containers and network of that same revision,
        // never a newer main whose deploy is pending or failed.
        commit,
        fill: { storageMb: sizeMb },
        always: true,
      })
      .catch((error: unknown) => {
        if (error instanceof EnvironmentCapacityError) return { error };
        throw error;
      });
    if (!("admission" in placed)) {
      // No machine open to it had room: it waits, where machines on demand
      // see it. Any other refusal (none online) fails the attempt.
      if ("wait" in placed && placed.wait.reason !== "capacity")
        throw placed.error;
      if ("wait" in placed)
        await this.waitForRoom({ fill, target: placed.wait, workload, sizeMb });
      return this.requeue(fill, args.generation, placed.error.message);
    }
    const admission = placed.admission;
    const node = admission.runtime.workerNodeId;
    const machine = admission.runtime.sandboxProvider;
    if (!node || !machine)
      throw new Error(
        "Caches live on machines: this Environment's placement has none",
      );
    if (fill.worker_node_id && node !== fill.worker_node_id)
      return this.requeue(
        fill,
        args.generation,
        "Its machine is not available to this Environment now",
      );
    const key = cacheVolumeKey({
      projectId: fill.project_id,
      environment: fill.environment_name,
      name: fill.cache_name,
      generation: args.generation,
    });
    // The sandbox an earlier run left: what it wrote goes, then it does.
    await this.removeEarlier({
      earlier: args.earlier,
      machine,
      path: cache.path,
    });
    const sandboxPolicy = admission.sandbox;
    // The revision's own setup network, which the sandbox is widened to
    // for the fill command alone (ADR 0366).
    const setupEgress = definition.setup?.network
      ? resolveSetupEgress({ allow: definition.setup.network.allow })
      : undefined;
    const policy = admissionPolicy({ admission, connections: [] });
    let allocation: ExecutionAllocation;
    try {
      allocation = await this.deps.executionAllocations.create({
        identity,
        projectId: fill.project_id,
        environmentName: fill.environment_name,
        workloadKind: workload,
        rootWorkloadId: fill.id,
        workerNodeId: node,
        policy: {
          ...policy,
          // Nothing of the Environment's other caches or volumes. It is
          // made on the Environment's own network, where it reaches the
          // gateway its base comes from, and widens only to the setup's.
          sandbox: {
            ...(sandboxPolicy.image ? { image: sandboxPolicy.image } : {}),
            ...(sandboxPolicy.containers ? { containers: true } : {}),
            ...(sandboxPolicy.egress ? { egress: sandboxPolicy.egress } : {}),
            ...(setupEgress ? { setupEgress } : {}),
            // It writes up to its size, reserved like storage: it starts
            // only where that fits above its floor (ADR 0336).
            fill: {
              name: fill.cache_name,
              path: cache.path,
              key,
              sizeMb,
            },
          },
        },
      });
    } catch (error) {
      if (error instanceof EnvironmentCapacityError) {
        // Not pinned yet: its next attempt is placed again, so a machine
        // that refused it does not hold it.
        await this.waitForRoom({
          fill,
          target: { ...admission.wait, reason: "capacity" },
          workload,
          sizeMb,
        });
        return this.requeue(fill, args.generation, error.message);
      }
      throw error;
    }
    if (!fill.worker_node_id) {
      // A request that found no copy anywhere takes the machine it was
      // admitted on; one already filling there makes this one redundant.
      const pinned = await this.deps.db
        .updateTable("environment_cache_fills")
        .set({ worker_node_id: node })
        .where("id", "=", fill.id)
        .where("generation", "=", String(args.generation))
        .execute()
        .then(() => true)
        .catch(() => false);
      if (!pinned) {
        await this.deps.executionAllocations.release({
          identity,
          allocationId: allocation.id,
          reason: "retired",
        });
        throw new Error(
          `A fill of this cache already runs on machine ${node}; this request joined it`,
        );
      }
    }
    await this.placementWaits
      .clear({ rootWorkloadIds: [fill.id] })
      .catch(() => undefined);
    await this.deps.db
      .updateTable("environment_cache_fills")
      .set({ allocation_id: allocation.id })
      .where("id", "=", fill.id)
      .execute();
    const managed = allocation.policy.binding.trust === "managed";
    const guarded = managed
      ? allocationSandboxProvider({
          db: this.deps.db,
          allocation,
          provider: machine,
          ...(admission.runtime.workerLeaseToken
            ? { workerLeaseToken: admission.runtime.workerLeaseToken }
            : {}),
        })
      : withAllocationSandboxPolicy({
          db: this.deps.db,
          allocation,
          provider: machine,
        });
    // Each step proves the Allocation is still active and the claim held.
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      signal.throwIfAborted();
      if (!managed) await this.requireActiveAllocation(allocation.id);
      const result = await work();
      signal.throwIfAborted();
      return result;
    };
    let sandboxId: string | undefined;
    let published = false;
    const helped = {
      fillId: fill.id,
      generation: args.generation,
      machine,
      key,
    };
    const secrets = async () => {
      const env = await this.secretValues({
        identity,
        fill,
        definition,
        isolated: admission.isolated,
      });
      args.onSecrets(env);
      return env;
    };
    try {
      // The host's store first (ADR 0360): what a trusted fill saved comes
      // back as it was, and the fill command does not run.
      const restored = await step(() =>
        this.restore({
          ...helped,
          fill,
          // A fill that names a revision restores that one alone.
          commit: fill.commit_sha ? commit : null,
          allocationId: allocation.id,
          cache,
          secrets,
        }),
      );
      if (restored) {
        published = true;
        return { ...restored, sizeMb, machine, key };
      }
      const handle = await step(() =>
        guarded.createSandbox({
          labels: { purpose: "cache-fill", projectId: fill.project_id },
        }),
      );
      sandboxId = handle.providerId;
      // The machine's cleanup finds it by its Allocation, whatever path
      // made it.
      await this.deps.db
        .updateTable("execution_allocations")
        .set({ sandbox_provider_id: handle.providerId })
        .where("id", "=", allocation.id)
        .where("sandbox_provider_id", "is", null)
        .execute();
      const id = sandboxId;
      // The base arrives first, by Git where the sandbox reaches the
      // gateway, and its grant has ended before the network widens (ADRs
      // 0257, 0353, 0366).
      await step(() =>
        this.seed({
          fill,
          provider: guarded,
          sandboxId: id,
          commit,
          definition,
        }),
      );
      const env = await secrets();
      const timeoutMs =
        (cache.fill.timeoutMinutes ?? DEFAULT_CACHE_FILL_TIMEOUT_MINUTES) *
        60_000;
      const command = () =>
        this.runCommand({
          provider: guarded,
          sandboxId: id,
          command: cache.fill.command,
          timeoutMs,
          env,
          signal,
        });
      // On the setup's network for the command alone, and narrow again
      // once it ended; a sandbox that cannot be narrowed is stopped.
      await step(() =>
        setupEgress
          ? onSetupNetwork({
              provider: guarded,
              sandboxId: id,
              egress: setupEgress,
              until: new Date(Date.now() + timeoutMs + WIDENING_GRACE_MS),
              run: command,
            })
          : command(),
      );
      await step(() =>
        this.recordProvenance({
          provider: guarded,
          sandboxId: id,
          cache,
          fill,
          commit,
          generation: args.generation,
        }),
      );
      // The fill's sandbox goes before anything is checked: nothing the
      // command left running can write after the checks.
      await step(() => guarded.stopSandbox(id));
      await machine.destroySandbox(id);
      sandboxId = undefined;
      let sizeBytes: number;
      try {
        sizeBytes = await step(() =>
          this.check({
            ...helped,
            allocationId: allocation.id,
            cache,
            secrets: env,
          }),
        );
      } catch (error) {
        // A generation the checks refuse holds nothing either: an offline
        // helper empties it, and the next mount retires it.
        await this.emptyRefused(helped).catch((cleanup: unknown) =>
          console.warn(
            `[catamorphic] Could not empty refused cache generation ${key}`,
            cleanup,
          ),
        );
        throw error;
      }
      published = true;
      return { sizeBytes, commit, sizeMb, machine, key };
    } finally {
      if (sandboxId) {
        // A fill that failed while its sandbox still runs: what it wrote is
        // removed before its sandbox goes.
        if (!published)
          await this.emptyGeneration({
            provider: machine,
            sandboxId,
            path: cache.path,
          });
        await machine
          .destroySandbox(sandboxId)
          .catch((error: unknown) =>
            console.warn(
              `[catamorphic] Could not remove cache fill sandbox ${sandboxId}`,
              error,
            ),
          );
      }
      await this.deps.executionAllocations
        .release({ identity, allocationId: allocation.id, reason: "retired" })
        .catch(() => {});
    }
  }

  /**
   * Bring a cache back from the host's store instead of filling it (ADR
   * 0360): the archive a trusted fill saved is streamed into this fill's
   * own new generation and accepted only when the bytes the machine
   * received are the ones Work recorded when it saved them, and the
   * generation then passes the checks a filled one passes. Anything else
   * (the store has none, a different or cut-off archive, a failed check)
   * empties the generation, and the fill runs as if there were no store.
   */
  private async restore(args: {
    fill: FillRow;
    fillId: string;
    generation: number;
    machine: SandboxProvider;
    key: string;
    commit: string | null;
    allocationId: string;
    cache: EnvironmentCache;
    secrets: () => Promise<Record<string, string>>;
  }): Promise<
    { sizeBytes: number; commit: string; restoredFrom: string } | undefined
  > {
    const { fill, machine } = args;
    const archives = this.deps.archives;
    const restoreVolume = machine.restoreVolume?.bind(machine);
    if (
      !archives ||
      !restoreVolume ||
      !machine.capabilities?.includes(SANDBOX_CAPABILITIES.cacheArchives)
    )
      return undefined;
    const archive = await archives.find({
      projectId: fill.project_id,
      environment: fill.environment_name,
      cache: fill.cache_name,
      commit: args.commit,
    });
    if (!archive) return undefined;
    // An archive its cache could not hold was saved under another limit:
    // it is not brought onto a machine that reserved less.
    const limitMb = args.cache.sizeMb ?? DEFAULT_CACHE_SIZE_MB;
    if (archive.sizeBytes > cacheArchiveLimitBytes(limitMb)) return undefined;
    return withSpan(
      {
        tracer,
        name: "environment.cache.restore",
        attributes: {
          "catamorphic.project.id": fill.project_id,
          "catamorphic.environment.name": fill.environment_name,
          "catamorphic.cache.name": fill.cache_name,
          "catamorphic.cache.generation": args.generation,
          "catamorphic.cache.archive.bytes": archive.sizeBytes,
        },
      },
      async (span) => {
        const { transferId, from } = await archives.open({ archive });
        let received: VolumeArchive | undefined;
        let refusal = "";
        try {
          received = await restoreVolume({ key: args.key, from });
        } catch (error) {
          refusal = error instanceof Error ? error.message : String(error);
        }
        const verdict = await archives.restored({
          archive,
          transferId,
          machine: received,
        });
        span.setAttribute("catamorphic.cache.restore.verdict", verdict);
        if (verdict === "verified") {
          try {
            const sizeBytes = await this.check({
              ...args,
              secrets: await args.secrets(),
            });
            return {
              sizeBytes,
              commit: archive.commit,
              restoredFrom: archive.id,
            };
          } catch (error) {
            refusal = error instanceof Error ? error.message : String(error);
          }
        } else if (verdict === "missing") {
          refusal = "the store no longer has it";
          await archives.forget({ archiveId: archive.id });
        } else if (!refusal) {
          refusal =
            "what arrived is not what the trusted fill saved (its digest or size differs)";
        }
        // Nothing of a refused archive stays in the generation the fill
        // is about to write.
        await this.emptyRefused(args);
        console.warn(
          `[catamorphic] Cache ${fill.cache_name} of ${fill.environment_name} was not restored from the store, and is filled instead: ${refusal}`,
        );
        return undefined;
      },
    );
  }

  /**
   * Offer what a fill published to the host's store (ADR 0360): the one
   * archive of its cache and revision, streamed by the machine from the
   * published generation. Kept only when the control plane counted the
   * bytes the machine sent. A failure leaves the cache as it is: the next
   * fill offers again.
   */
  private async save(args: {
    fill: FillRow;
    commit: string;
    sizeMb: number;
    machine: SandboxProvider;
    key: string;
  }): Promise<void> {
    const { fill, machine } = args;
    const archives = this.deps.archives;
    const saveVolume = machine.saveVolume?.bind(machine);
    if (
      !archives ||
      !saveVolume ||
      !machine.capabilities?.includes(SANDBOX_CAPABILITIES.cacheArchives)
    )
      return;
    await withSpan(
      {
        tracer,
        name: "environment.cache.save",
        attributes: {
          "catamorphic.project.id": fill.project_id,
          "catamorphic.environment.name": fill.environment_name,
          "catamorphic.cache.name": fill.cache_name,
        },
      },
      async () => {
        const offered = await archives.offer({
          tenantId: fill.tenant_id,
          key: {
            project: fill.project_id,
            environment: fill.environment_name,
            cache: fill.cache_name,
            commit: args.commit,
          },
          fillId: fill.id,
          // No more than its cache may hold, with room for the format.
          maxBytes: cacheArchiveLimitBytes(args.sizeMb),
        });
        if (!offered) return;
        try {
          const sent = await saveVolume({ key: args.key, to: offered.to });
          const kept = await archives.saved({ ...offered, machine: sent });
          if (!kept)
            console.warn(
              `[catamorphic] Cache ${fill.cache_name} of ${fill.environment_name} was not saved to the store: it did not keep every byte the machine sent`,
            );
        } catch (error) {
          await archives.forget({ archiveId: offered.archiveId });
          console.warn(
            `[catamorphic] Cache ${fill.cache_name} of ${fill.environment_name} was not saved to the store`,
            error,
          );
        }
      },
    ).catch((error: unknown) =>
      console.warn("[catamorphic] Offering a cache to the store failed", error),
    );
  }

  /** Fail unless the Allocation is still active. */
  private async requireActiveAllocation(allocationId: string): Promise<void> {
    const row = await this.deps.db
      .selectFrom("execution_allocations")
      .select("id")
      .where("id", "=", allocationId)
      .where("status", "=", "active")
      .executeTakeFirst();
    if (!row) throw new Error("The fill's Allocation is no longer active");
  }

  /** Remove what a fill wrote into a generation that will not be published. */
  private async emptyGeneration(args: {
    provider: SandboxProvider;
    sandboxId: string;
    path: string;
  }): Promise<void> {
    await args.provider
      .executeCommand(
        args.sandboxId,
        `${cacheTarget(args.path)}; find "$p" -mindepth 1 -maxdepth 1 -exec rm -rf {} +`,
        { cwd: args.provider.workspaceRoot, timeout: 600 },
      )
      .catch(() => {});
  }

  /**
   * Record that the fill waits for a machine with room (ADR 0258), with the
   * room it needs on disk, so machines on demand count it. Best effort:
   * the fill retries on its own either way.
   */
  private async waitForRoom(args: {
    fill: FillRow;
    target: PlacementWaitTarget;
    workload: WorkloadKind;
    sizeMb: number;
  }): Promise<void> {
    const { resources } = args.target.requirements;
    await this.placementWaits
      .record({
        tenantId: args.fill.tenant_id,
        projectId: args.fill.project_id,
        workloadKind: args.workload,
        rootWorkloadId: args.fill.id,
        target: {
          ...args.target,
          requirements: {
            ...args.target.requirements,
            resources: {
              ...resources,
              storageMb: (resources.storageMb ?? 0) + args.sizeMb,
            },
          },
        },
        limitMinutes: null,
      })
      .catch(() => undefined);
  }

  /** Back to the queue, its attempt not counted: the machine had no room. */
  private async requeue(
    fill: FillRow,
    generation: number,
    reason: string,
  ): Promise<"requeued"> {
    const backoffSeconds = Math.min(300, 30 * 2 ** Math.min(fill.attempts, 4));
    await this.deps.db
      .updateTable("environment_cache_fills")
      .set({
        status: "queued",
        attempts: Math.max(0, fill.attempts - 1),
        claimed_until: null,
        retry_at: sql<Date>`now() + make_interval(secs => ${backoffSeconds})`,
        error: reason,
      })
      .where("id", "=", fill.id)
      .where("status", "=", "running")
      .where("generation", "=", String(generation))
      .execute()
      .catch(async () => {
        // Another fill of this cache was queued meanwhile: this one ends.
        await this.deps.db
          .updateTable("environment_cache_fills")
          .set({
            status: "failed",
            error: `${reason}; a newer request waits instead`,
            finished_at: sql<Date>`now()`,
            claimed_until: null,
          })
          .where("id", "=", fill.id)
          .execute();
      });
    return "requeued";
  }

  /**
   * Remove the sandboxes earlier attempts of this fill left on its
   * machine, their Allocations already released. What an attempt wrote
   * goes with it; its generation is named in the row's abandoned ones and
   * retired at the next mount. Best effort: the machine's own cleanup
   * destroys a released Allocation's sandbox too.
   */
  private async removeEarlier(args: {
    earlier: ReadonlyArray<{ sandboxProviderId: string | null }>;
    machine: SandboxProvider;
    path: string;
  }): Promise<void> {
    for (const { sandboxProviderId } of args.earlier) {
      if (!sandboxProviderId) continue;
      await this.emptyGeneration({
        provider: args.machine,
        sandboxId: sandboxProviderId,
        path: args.path,
      });
      await args.machine.destroySandbox(sandboxProviderId).catch(() => {});
    }
  }

  /**
   * Give back what a fill holds once it is no longer a run's to continue
   * (ADR 0366): failed, published, evicted, or gone. One still queued or
   * running keeps what it has; the claim of its next attempt releases what
   * this one left.
   */
  private async releaseEnded(
    fill: Pick<FillRow, "id" | "tenant_id">,
  ): Promise<void> {
    const row = await this.deps.db
      .selectFrom("environment_cache_fills")
      .select("status")
      .where("id", "=", fill.id)
      .executeTakeFirst();
    if (row?.status === "queued" || row?.status === "running") return;
    await this.deps.executionAllocations.releaseRooted({
      tenantId: fill.tenant_id,
      rootWorkloadId: fill.id,
    });
  }

  /**
   * The live revision alone in the project folder (ADR 0366): fetched by
   * the sandbox from the checkout gateway with a grant that ends, as a
   * chat's base is, with the checkout command the Environment declares at
   * that revision (Work's own without one). Where the sandbox cannot fetch
   * it is uploaded in parts. Either way it is read from a repository that
   * borrows the project's origin: no working tree is checked out here.
   */
  private async seed(args: {
    fill: FillRow;
    provider: SandboxProvider;
    sandboxId: string;
    commit: string;
    definition: ProjectEnvironmentDefinition;
  }): Promise<void> {
    const { fill } = args;
    const gateway = this.deps.checkoutGateway?.({ projectId: fill.project_id });
    const checkout = args.definition.checkout;
    await deliverSandboxBase({
      ...(gateway ? { gateway } : {}),
      tenantId: fill.tenant_id,
      projectId: fill.project_id,
      base: args.commit,
      provider: args.provider,
      sandboxId: args.sandboxId,
      projectDir: `${args.provider.workspaceRoot}/project`,
      ...(checkout
        ? {
            checkout: {
              command: checkout.command,
              timeoutMinutes:
                checkout.timeoutMinutes ?? DEFAULT_CHECKOUT_TIMEOUT_MINUTES,
            },
          }
        : {}),
      holding: () =>
        this.deps.projectManager.openPublishedCommit({
          tenantId: fill.tenant_id,
          projectId: fill.project_id,
          commit: args.commit,
        }),
    });
  }

  /**
   * The secrets the Environment's setup names, as a setup on its own
   * network gets them (ADR 0257), and only where the placement isolates
   * the project's work.
   */
  private async secretValues(args: {
    identity: Identity;
    fill: FillRow;
    definition: ProjectEnvironmentDefinition;
    isolated: boolean;
  }): Promise<Record<string, string>> {
    const names = args.definition.setup?.network
      ? (args.definition.setup.secrets ?? [])
      : [];
    const service = this.deps.secrets?.();
    if (!service || names.length === 0 || !args.isolated) return {};
    // The names the setup lists, whether or not the Environment's sessions
    // get them too (ADR 0358).
    const resolved = await service.resolveForSetup({
      identity: args.identity,
      projectId: args.fill.project_id,
      environment: args.fill.environment_name,
      owner: null,
    });
    return resolved.variables;
  }

  /** The cache's command, in the project folder, within its time. */
  private async runCommand(args: {
    provider: SandboxProvider;
    sandboxId: string;
    command: string;
    timeoutMs: number;
    env: Record<string, string>;
    signal: AbortSignal;
  }): Promise<void> {
    const { provider, sandboxId } = args;
    const cwd = `${provider.workspaceRoot}/project`;
    const processes = provider.processes;
    if (!processes) {
      const result = await provider.executeCommand(sandboxId, args.command, {
        cwd,
        timeout: Math.max(1, Math.ceil(args.timeoutMs / 1000)),
        env: args.env,
      });
      if (result.exitCode !== 0)
        throw new Error(
          `The fill command exited ${result.exitCode}:\n${result.result.slice(-LOG_TAIL_CHARS)}`,
        );
      return;
    }
    const started = await processes.startProcess({
      sandboxId,
      command: args.command,
      cwd,
      name: FILL_PROCESS_NAME,
      env: args.env,
    });
    const followed = await followProcess({
      processes,
      sandboxId,
      processId: started.processId,
      cursor: 0,
      timeoutMs: args.timeoutMs,
      outputLimit: LOG_TAIL_CHARS,
      signal: args.signal,
    });
    if (followed.timedOut || followed.aborted) {
      await processes
        .signalProcess({
          sandboxId,
          processId: started.processId,
          signal: "SIGKILL",
        })
        .catch(() => {});
      args.signal.throwIfAborted();
      throw new Error(
        `The fill command ran past its ${Math.round(args.timeoutMs / 60_000)} minutes:\n${followed.output.slice(-LOG_TAIL_CHARS)}`,
      );
    }
    if (followed.exitCode !== 0)
      throw new Error(
        `The fill command exited ${followed.exitCode ?? followed.signal ?? "without a status"}:\n${followed.output.slice(-LOG_TAIL_CHARS)}`,
      );
  }

  /** Write what the generation holds into its root, from the fill's sandbox. */
  private async recordProvenance(args: {
    provider: SandboxProvider;
    sandboxId: string;
    cache: EnvironmentCache;
    fill: FillRow;
    commit: string;
    generation: number;
  }): Promise<void> {
    const provenance = JSON.stringify({
      cache: args.fill.cache_name,
      environment: args.fill.environment_name,
      commit: args.commit,
      ref: "main",
      fill: args.fill.id,
      generation: args.generation,
      filledAt: new Date().toISOString(),
    });
    const written = await args.provider.executeCommand(
      args.sandboxId,
      `${cacheTarget(args.cache.path)}; printf '%s\\n' ${shellQuote(provenance)} > "$p/${CACHE_PROVENANCE_FILE}"`,
      { cwd: args.provider.workspaceRoot, timeout: 60 },
    );
    if (written.exitCode !== 0)
      throw new Error(
        `Could not record what the cache holds: ${written.result.slice(-500)}`,
      );
  }

  /**
   * Run Work's own commands on a generation in a helper sandbox: cut off
   * from every network, with no setup and nothing of the Environment's
   * (ADR 0334). It is recorded on the fill until it is destroyed, so a
   * replica that stops meanwhile leaves it for the next pass to remove.
   */
  private async withHelper<T>(
    args: {
      fillId: string;
      generation: number;
      machine: SandboxProvider;
      key: string;
      writable?: boolean;
    },
    work: (helper: { sandboxId: string; skipped: boolean }) => Promise<T>,
  ): Promise<T> {
    // Only a machine that offers caches cuts a sandbox off entirely; one
    // that does not would make the helper with a network (ADR 0334).
    if (!args.machine.capabilities?.includes(SANDBOX_CAPABILITIES.caches))
      throw new Error(
        "This machine cannot make a sandbox cut off from every network, so it cannot check a cache",
      );
    const helper = await args.machine.createSandbox({
      internal: true,
      volumes: [
        {
          key: args.key,
          path: CHECK_PATH,
          ...(args.writable ? {} : { readOnly: true }),
        },
      ],
      labels: { purpose: "cache-check", fill: args.fillId },
    });
    const id = helper.providerId;
    await this.deps.db
      .updateTable("environment_cache_fills")
      .set({ check_sandbox_id: id })
      .where("id", "=", args.fillId)
      .where("generation", "=", String(args.generation))
      .execute();
    try {
      return await work({
        sandboxId: id,
        skipped: helper.skippedVolumes?.includes(args.key) ?? false,
      });
    } finally {
      await args.machine.destroySandbox(id).catch(() => {});
      await this.deps.db
        .updateTable("environment_cache_fills")
        .set({ check_sandbox_id: null })
        .where("id", "=", args.fillId)
        .where("check_sandbox_id", "=", id)
        .execute();
    }
  }

  /**
   * Check a filled generation once its fill's sandbox is gone, from an
   * offline helper of the machine's own image that mounts it read only, so
   * nothing the fill ran can answer for it and the secrets it searches for
   * can reach nothing (ADR 0334): its size against the limit, and none of
   * the setup secrets' values (as written, JSON or URL escaped, base64 at
   * every alignment, base64url) in any file. This guards against a trusted
   * fill command's accidents, not a hostile one: a command could encode a
   * value some other way. Answers the size in bytes.
   */
  private async check(args: {
    fillId: string;
    generation: number;
    machine: SandboxProvider;
    allocationId: string;
    key: string;
    cache: EnvironmentCache;
    secrets: Record<string, string>;
  }): Promise<number> {
    await this.requireActiveAllocation(args.allocationId);
    const limitMb = args.cache.sizeMb ?? DEFAULT_CACHE_SIZE_MB;
    return this.withHelper(args, async (helper) => {
      if (helper.skipped)
        throw new Error("The machine lost the generation the fill wrote");
      const measured = await args.machine.executeCommand(
        helper.sandboxId,
        cacheSizeCommand(CHECK_PATH),
        { cwd: args.machine.workspaceRoot, timeout: 600 },
      );
      const kib = Number.parseInt(measured.result.trim(), 10);
      if (measured.exitCode !== 0 || !Number.isFinite(kib))
        throw new Error(
          `Could not measure the cache: ${measured.result.slice(-500)}`,
        );
      if (kib > limitMb * 1024)
        throw new Error(
          `The cache holds ${Math.ceil(kib / 1024)} MiB after its fill; its limit is ${limitMb} MiB (sizeMb)`,
        );
      // Every sandbox mounts what the fill leaves, the agent's included: a
      // setup secret written into it would reach them all (ADR 0257). The
      // forms reach the helper as files, never in a command line.
      const patterns = Object.fromEntries(
        Object.entries(args.secrets)
          .map(([name, value]) => [name, scanForms(value)] as const)
          .filter(([, forms]) => forms.length > 0)
          .map(([name, forms]) => [name, `${forms.join("\n")}\n`]),
      );
      if (Object.keys(patterns).length > 0) {
        const directory = `${args.machine.workspaceRoot}/.work-cache-check`;
        await args.machine.uploadFiles(helper.sandboxId, patterns, directory);
        const found = await args.machine.executeCommand(
          helper.sandboxId,
          secretScanScript({ directory, path: CHECK_PATH }),
          { cwd: args.machine.workspaceRoot, timeout: 1800 },
        );
        if (found.exitCode !== 0)
          throw new Error(
            "Could not check the cache for the fill's secrets: a file could not be read",
          );
        const leaked = found.result
          .split("\n")
          .map((line) => line.trim())
          .filter((name) => name in patterns);
        if (leaked.length > 0)
          throw new Error(
            `The cache holds the value of ${leaked.join(", ")} after its fill, and every sandbox of the Environment would read it; it was not published. Keep secrets out of what the fill command leaves in the cache`,
          );
      }
      return kib * 1024;
    });
  }

  /** Empty a generation the checks refused, from an offline helper. */
  private async emptyRefused(args: {
    fillId: string;
    generation: number;
    machine: SandboxProvider;
    key: string;
  }): Promise<void> {
    await this.withHelper({ ...args, writable: true }, async (helper) => {
      if (helper.skipped) return;
      await args.machine.executeCommand(
        helper.sandboxId,
        `find ${CHECK_PATH} -mindepth 1 -maxdepth 1 -exec rm -rf {} +`,
        { cwd: args.machine.workspaceRoot, timeout: 600 },
      );
    });
  }

  /**
   * Remove the helpers runs left behind (ADR 0334): those recorded on a
   * fill that is no longer running here, so they keep no generation
   * mounted against retirement and pruning.
   */
  private async reclaimHelpers(): Promise<void> {
    const left = await this.deps.db
      .selectFrom("environment_cache_fills")
      .select([
        "id",
        "tenant_id",
        "project_id",
        "environment_name",
        "worker_node_id",
        "check_sandbox_id",
      ])
      .where("check_sandbox_id", "is not", null)
      .where("worker_node_id", "is not", null)
      .where((eb) =>
        eb.or([
          eb("status", "!=", "running"),
          eb("claimed_until", "<", sql<Date>`now()`),
        ]),
      )
      .limit(CLAIM_LIMIT)
      .execute();
    for (const row of left) {
      const helper = row.check_sandbox_id;
      const node = row.worker_node_id;
      if (!helper || !node) continue;
      try {
        const identity = projectPrincipalIdentity({
          tenantId: row.tenant_id,
          projectId: row.project_id,
          environment: row.environment_name,
        });
        const definition = await this.deps.projectEnvironments.get({
          identity,
          projectId: row.project_id,
          name: row.environment_name,
        });
        const admission = await this.deps.executionEnvironments.admit({
          identity,
          projectId: row.project_id,
          owner: null,
          environment: row.environment_name,
          workerNodeId: node,
          requirements: {
            workload: definition?.workloads.includes("agent")
              ? "agent"
              : "workflow",
          },
        });
        const machine = admission.runtime.sandboxProvider;
        // Not reachable now: the row keeps the helper and the next pass
        // tries again.
        if (!machine || admission.runtime.workerNodeId !== node) {
          console.warn(
            `[catamorphic] Cache check helper ${helper} waits for machine ${node}`,
          );
          continue;
        }
        await machine.destroySandbox(helper);
        await this.deps.db
          .updateTable("environment_cache_fills")
          .set({ check_sandbox_id: null })
          .where("id", "=", row.id)
          .where("check_sandbox_id", "=", helper)
          .execute();
      } catch (error) {
        console.warn(
          `[catamorphic] Cache check helper ${helper} not removed yet`,
          error,
        );
      }
    }
  }
}
