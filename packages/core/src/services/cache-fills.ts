import { createHash } from "node:crypto";
import type { DB } from "@catamorphic/db";
import { type ProjectManager, shellQuote } from "@catamorphic/git";
import { getTracer, withSpan } from "@catamorphic/otel";
import {
  cacheVolumeKey,
  type EnvironmentRuntimeBinding,
  followProcess,
  SANDBOX_CAPABILITIES,
  type SandboxEgress,
  type SandboxProvider,
  sameEgress,
  type VolumeArchive,
} from "@catamorphic/sandbox";
import { PROJECT_MANIFEST_PATH } from "@catamorphic/workflow/project-layout";
import { type Kysely, sql } from "kysely";
import { type Identity, projectPrincipalIdentity } from "../identity.js";
import { requireActiveAllocation } from "./allocation-sandbox-provider.js";
import { CACHE_PROVENANCE_FILE, machineCopies } from "./cache-mounts.js";
import {
  type CacheArchivesService,
  cacheArchiveLimitBytes,
} from "./cache-store.js";
import {
  type EnvironmentSandbox,
  type ExecutionAllocation,
  sandboxResourcesOf,
} from "./execution-allocations-service.js";
import {
  type ExecutionEnvironmentsService,
  placementIsolatesOwner,
} from "./execution-environments-service.js";
import { outOfDiskFor, withOutOfDisk } from "./out-of-disk.js";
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
import {
  ReplicaClaimBusyError,
  ReplicaClaimLostError,
  withReplicaClaim,
} from "./replica-claims.js";
import type { SecretsService } from "./secrets-service.js";
import type {
  CacheFillOutcome,
  PhaseTimer,
} from "./sessions/attempt-phases.js";
import { SecretMask, secretForms } from "./sessions/secret-mask.js";
import {
  diskFits,
  diskFreshSql,
  machineDiskOf,
  workerUsage,
} from "./worker-capacity.js";
import { type CheckoutGateway, deliverSandboxBase } from "./workspace-base.js";
import { onSetupNetwork, WIDENING_GRACE_MS } from "./workspace-setup.js";

const tracer = getTracer("@catamorphic/core");

/**
 * After a fill failed at a revision on a machine, the work that needs that
 * cache there starts without it for this long before one is tried again at
 * that revision (ADR 0372). A new live revision tries at once.
 */
export const CACHE_FILL_RETRY_MINUTES = 30;

/**
 * A copy older than this is made again under the next work that needs it
 * (ADR 0372), though nothing it was filled from changed: a copy some
 * revisions behind still saves nearly all of an install.
 */
export const CACHE_REFRESH_HOURS = 24;

/**
 * How long past a fill's own timeout the work waiting behind it waits for
 * it: the fill's sandbox is made, seeded and checked besides its command.
 */
const FILL_WAIT_GRACE_MS = 2 * 60_000;

/** How long a running fill's claim lasts without renewing. */
const FILL_CLAIM_SECONDS = 60;

/** How often work waiting behind a fill looks again. */
const FILL_WAIT_POLL_MS = 1_000;

/** Rows one sweep looks at. */
const SWEEP_LIMIT = 8;

/**
 * The error of a fill whose work ended (or whose replica stopped) before it
 * did. Not the fill's own failure: the next work tries again at once.
 */
export const CACHE_FILL_STOPPED =
  "Stopped before it finished: the work it was made for ended, or its replica stopped";

/** Lines of a failed fill's output kept with its error. */
const LOG_TAIL_CHARS = 4_000;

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

/** One cache of an Allocation, as its preparation left it (ADR 0372). */
export interface CachePreparation {
  cache: string;
  /**
   * `current`: the machine's copy is of the live revision. `kept`: an older
   * copy is mounted as it is. Otherwise what making it came to.
   */
  outcome: "current" | "kept" | CacheFillOutcome;
  /** Why it failed, masked. */
  error?: string;
}

/** A fill's state as operators read it (ADR 0334). */
export interface CacheFillState {
  id: string;
  environment: string;
  cache: string;
  machine: string;
  status: "running" | "succeeded" | "failed" | "evicted";
  /**
   * The work it was made for (ADR 0372): a chat's or a workflow run's
   * sandbox, or a machine prepared for the Environment (ADR 0360).
   */
  reason: "chat" | "run" | "prepare";
  /**
   * The copy came from the host's cache store (ADR 0360): what a trusted
   * fill of `commit` saved, restored instead of running the fill command.
   */
  restored: boolean;
  commit: string | null;
  generation: number | null;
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

/** A fill request the program does not allow. */
export class CacheFillRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CacheFillRefusedError";
  }
}

/** The columns of a fill row the steps of a fill read. */
type FillRow = {
  id: string;
  tenant_id: string;
  project_id: string;
  environment_name: string;
  cache_name: string;
  worker_node_id: string;
};

type StoredFill = FillRow & {
  commit_sha: string | null;
  reason: string;
  status: string;
  generation: string | number | bigint | null;
  size_bytes: string | number | bigint | null;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
  last_used_at: Date | null;
  restored_from: string | null;
};

const STATUSES: readonly CacheFillState["status"][] = [
  "running",
  "succeeded",
  "failed",
  "evicted",
];
const REASONS: readonly CacheFillState["reason"][] = ["chat", "run", "prepare"];

function stateOf(row: StoredFill): CacheFillState {
  return {
    id: row.id,
    environment: row.environment_name,
    cache: row.cache_name,
    machine: row.worker_node_id,
    status: STATUSES.find((status) => status === row.status) ?? "failed",
    reason: REASONS.find((reason) => reason === row.reason) ?? "chat",
    restored: row.restored_from !== null,
    commit: row.commit_sha,
    generation: row.generation === null ? null : Number(row.generation),
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    error: row.error,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  };
}

/**
 * A digest of what decides the bytes a fill of `cache` writes (ADR 0372):
 * its declaration (path, size, command), the image it fills in, and the
 * checkout it fills against. Its own timeout changes nothing it writes.
 */
export function cacheDeclarationDigest(args: {
  cache: EnvironmentCache;
  image: EnvironmentSandbox["image"];
  checkout: string | undefined;
}): string {
  const image = args.image
    ? args.image.kind === "oci"
      ? { oci: args.image.reference }
      : { dockerfile: args.image.digest }
    : null;
  return createHash("sha256")
    .update(
      JSON.stringify({
        path: args.cache.path,
        sizeMb: args.cache.sizeMb ?? DEFAULT_CACHE_SIZE_MB,
        command: args.cache.fill.command,
        image,
        checkout: args.checkout ?? null,
      }),
    )
    .digest("hex");
}

/** The claim one cache's copy on one machine is made under. */
function fillClaimName(args: {
  projectId: string;
  environment: string;
  cache: string;
  node: string;
}): string {
  return `cache-fill:${args.projectId}:${args.environment}:${args.cache}:${args.node}`;
}

/** What making one copy came to. */
interface FillResult {
  outcome: CacheFillOutcome;
  /** Why it failed, masked. */
  error?: string;
}

/** Everything one fill of one cache needs, decided before it starts. */
interface FillPlan {
  allocation: ExecutionAllocation;
  identity: Identity;
  reason: CacheFillState["reason"];
  machine: SandboxProvider;
  workerLeaseToken: string | undefined;
  /** Where the project's work is isolated, so the setup's secrets may go. */
  isolated: boolean;
  live: string;
  definition: ProjectEnvironmentDefinition;
  shape: EnvironmentSandbox;
  name: string;
  cache: EnvironmentCache;
  digest: string;
  /**
   * The store's archive to restore: the live revision's alone when a copy
   * is made again, the newest when the machine has none (ADR 0360).
   */
  restoreCommit: string | null;
  signal: AbortSignal | undefined;
}

/**
 * The project's Environment caches (ADR 0334): each machine's copy is made
 * while the machine is prepared for the work that needs it (ADR 0372),
 * under that work's Allocation, by the trusted fill at the live revision or
 * from the host's store. Also eviction, the sandboxes stopped fills left,
 * and the state operators read.
 */
export class CacheFillsService {
  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      projectManager: ProjectManager;
      projectEnvironments: ProjectEnvironmentsService;
      executionEnvironments: ExecutionEnvironmentsService;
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
      /**
       * The host's cache store (ADR 0360): a fill restores from it where it
       * holds the cache, and what a fill wrote is saved to it. Absent,
       * every machine fills its own.
       */
      archives?: CacheArchivesService;
      /**
       * Whether a machine may take a project's own trusted work that has
       * no chat key (a preparation), whoever asks and whether or not it is
       * online: what the host's placement would answer. A request that
       * names a machine it does not admit is refused as one that names no
       * machine at all. Absent, every machine of the tenant admits every
       * project.
       */
      machineAdmits?: (args: {
        tenantId: string;
        projectId: string;
        machine: string;
      }) => Promise<boolean> | boolean;
    },
  ) {}

  /**
   * Make the copies an Allocation's sandbox is about to mount (ADR 0372),
   * before that sandbox is made: each cache the live revision declares
   * whose machine has no copy, or whose copy was filled from another
   * declaration or more than {@link CACHE_REFRESH_HOURS} ago, is restored
   * from the host's store or filled there, in a short-lived trusted
   * sandbox under this Allocation, whose code is never the work's own. A
   * copy merely some revisions behind is mounted as it is; a preparation
   * (`refresh: "stale"`) makes every such copy again. One cache's copy on
   * one machine is made by one work at a time: other work that needs it
   * waits and mounts it. A copy that cannot be made is an optimization
   * lost: the work starts without it, and says so.
   */
  async prepareCaches(args: {
    allocation: ExecutionAllocation;
    reason: CacheFillState["reason"];
    refresh?: "changed" | "stale";
    /** Records each copy made as a `cache.fill` phase (ADR 0354). */
    phases?: PhaseTimer;
    /** The work's own: it ending stops a fill it is making. */
    signal?: AbortSignal;
  }): Promise<CachePreparation[]> {
    const { allocation } = args;
    const caches = allocation.policy.sandbox?.caches ?? [];
    const node = allocation.workerNodeId;
    if (caches.length === 0 || !node) return [];
    return withSpan(
      {
        tracer,
        name: "environment.cache.prepare",
        attributes: {
          "catamorphic.project.id": allocation.projectId,
          "catamorphic.environment.name": allocation.environmentName,
          "catamorphic.allocation.id": allocation.id,
          "catamorphic.worker.id": node,
        },
      },
      async (span) => {
        const identity = projectPrincipalIdentity({
          tenantId: await this.tenantOf(allocation),
          projectId: allocation.projectId,
          environment: allocation.environmentName,
        });
        // No revision went live yet: nothing may fill, whatever is there
        // is mounted.
        const live = await this.liveRevision({
          tenantId: identity.tenantId,
          projectId: allocation.projectId,
        }).catch((error: unknown) => {
          if (error instanceof CacheFillRefusedError) return undefined;
          throw error;
        });
        if (!live) return [];
        const definition = await this.declaredAt({
          tenantId: identity.tenantId,
          projectId: allocation.projectId,
          environment: allocation.environmentName,
          commit: live,
        });
        if (!definition?.caches) return [];
        const binding = await this.deps.executionEnvironments.getRuntimeBinding(
          {
            identity,
            bindingId: allocation.bindingId,
            workerNodeId: node,
          },
        );
        const machine = binding?.sandboxProvider;
        // A machine that cannot keep a cache read only mounts none, and
        // the Allocation's sandbox refuses one (ADR 0334).
        if (
          !binding ||
          !machine?.capabilities?.includes(SANDBOX_CAPABILITIES.caches)
        )
          return [];
        const shape = await this.deps.executionEnvironments.sandboxAt({
          identity,
          projectId: allocation.projectId,
          definition,
          commit: live,
        });
        const copies = await machineCopies({
          db: this.deps.db,
          projectId: allocation.projectId,
          environment: allocation.environmentName,
          node,
        });
        const prepared: CachePreparation[] = [];
        for (const { name } of caches) {
          const cache = definition.caches[name];
          // The live revision does not declare it: nothing may fill it.
          if (!cache) continue;
          if ("reason" in shape) {
            prepared.push({
              cache: name,
              outcome: "failed",
              error: shape.reason,
            });
            continue;
          }
          const digest = cacheDeclarationDigest({
            cache,
            image: shape.image,
            checkout: definition.checkout?.command,
          });
          const copy = copies.get(name);
          const need = copyNeed({
            copy,
            live,
            digest,
            refresh: args.refresh ?? "changed",
          });
          if (need !== "make") {
            prepared.push({ cache: name, outcome: need });
            continue;
          }
          const end = await (args.phases?.start("cache.fill", {
            cache: name,
          }) ?? Promise.resolve(undefined));
          const made = await this.makeCopy({
            plan: {
              allocation,
              identity,
              reason: args.reason,
              machine,
              workerLeaseToken: binding.workerLeaseToken,
              isolated: isolatesProjectWork({ binding, definition }),
              live,
              definition,
              shape,
              name,
              cache,
              digest,
              // A copy made again takes the live revision's archive; a
              // machine with none takes the newest (ADR 0360).
              restoreCommit: copy ? live : null,
              signal: args.signal,
            },
            before: copy?.generation,
          });
          await end?.({ outcome: made.outcome });
          prepared.push({ cache: name, ...made });
        }
        span.setAttribute(
          "catamorphic.cache.outcomes",
          prepared.map((entry) => `${entry.cache}:${entry.outcome}`).join(","),
        );
        return prepared;
      },
    );
  }

  /**
   * How long work that shares a workspace may wait for the work making it
   * (ADR 0372), besides its own wait: the fill timeouts of the caches the
   * Environment declares at the live revision, since that work may fill
   * each of them while it prepares.
   */
  async fillWaitMs(args: {
    tenantId: string;
    projectId: string;
    environment: string;
  }): Promise<number> {
    const live = await this.liveRevision(args).catch(() => undefined);
    if (!live) return 0;
    const definition = await this.declaredAt({ ...args, commit: live }).catch(
      () => undefined,
    );
    return Object.values(definition?.caches ?? {}).reduce(
      (total, cache) =>
        total +
        (cache.fill.timeoutMinutes ?? DEFAULT_CACHE_FILL_TIMEOUT_MINUTES) *
          60_000 +
        FILL_WAIT_GRACE_MS,
      0,
    );
  }

  private async tenantOf(allocation: ExecutionAllocation): Promise<string> {
    const row = await this.deps.db
      .selectFrom("execution_allocations")
      .select("tenant_id")
      .where("id", "=", allocation.id)
      .executeTakeFirstOrThrow();
    return row.tenant_id;
  }

  /**
   * Make one cache's copy on the machine under its claim: work that finds
   * the claim held waits for it, then mounts what that work made. Under
   * the claim, a copy made meanwhile is joined; a fill that failed at this
   * revision a moment ago is not tried again by a chat or a run (a machine
   * preparation, which is asked for, tries again); a fill an earlier holder left
   * running is ended, its sandbox removed; then the store is asked, and
   * the fill runs.
   */
  private async makeCopy(args: {
    plan: FillPlan;
    /** The generation the machine held when the work looked. */
    before: number | undefined;
  }): Promise<FillResult> {
    const { plan } = args;
    const { allocation } = plan;
    const node = allocation.workerNodeId ?? "";
    const where = {
      projectId: allocation.projectId,
      environment: allocation.environmentName,
      cache: plan.name,
      node,
    };
    const timeoutMs =
      (plan.cache.fill.timeoutMinutes ?? DEFAULT_CACHE_FILL_TIMEOUT_MINUTES) *
      60_000;
    try {
      return await withReplicaClaim({
        db: this.deps.db,
        name: fillClaimName(where),
        ttlSeconds: FILL_CLAIM_SECONDS,
        waitMs: timeoutMs + FILL_WAIT_GRACE_MS,
        pollMs: FILL_WAIT_POLL_MS,
        operation: async ({ signal: claim }) => {
          const signal = plan.signal
            ? AbortSignal.any([claim, plan.signal])
            : claim;
          const now = (
            await machineCopies({
              db: this.deps.db,
              projectId: where.projectId,
              environment: where.environment,
              node,
            })
          ).get(plan.name);
          if (
            now &&
            (args.before === undefined || now.generation > args.before)
          )
            return { outcome: "joined" as const };
          // A machine preparation is asked for, by an operator or the
          // host's policy, and tries whatever failed before (ADR 0372).
          const failed =
            plan.reason === "prepare"
              ? undefined
              : await this.recentFailure({ ...where, commit: plan.live });
          if (failed)
            return {
              outcome: "failed" as const,
              error: failed,
            };
          await this.endLeftovers({ ...where, plan });
          const sizeMb = plan.cache.sizeMb ?? DEFAULT_CACHE_SIZE_MB;
          if (!(await this.roomFor({ node, sizeMb })))
            return {
              outcome: "no-room" as const,
              error: `The machine has no room for the cache's ${sizeMb} MiB above the space Work keeps free on it`,
            };
          return this.fill({ plan, signal, timeoutMs });
        },
      });
    } catch (error) {
      if (error instanceof ReplicaClaimBusyError)
        return {
          outcome: "waited-out",
          error: `Other work on this machine was still making it after ${Math.round((timeoutMs + FILL_WAIT_GRACE_MS) / 60_000)} minutes`,
        };
      if (error instanceof ReplicaClaimLostError)
        return { outcome: "failed", error: CACHE_FILL_STOPPED };
      throw error;
    }
  }

  /**
   * The error of a fill of this cache that failed on this machine at
   * `commit` within {@link CACHE_FILL_RETRY_MINUTES}: one stopped by its
   * work is not its own failure, and does not count.
   */
  private async recentFailure(args: {
    projectId: string;
    environment: string;
    cache: string;
    node: string;
    commit: string;
  }): Promise<string | undefined> {
    const row = await this.deps.db
      .selectFrom("environment_cache_fills")
      .select("error")
      .where("project_id", "=", args.projectId)
      .where("environment_name", "=", args.environment)
      .where("cache_name", "=", args.cache)
      .where("worker_node_id", "=", args.node)
      .where("commit_sha", "=", args.commit)
      .where("status", "=", "failed")
      .where((eb) =>
        eb.or([eb("error", "is", null), eb("error", "!=", CACHE_FILL_STOPPED)]),
      )
      .where(
        sql<boolean>`finished_at > now() - make_interval(mins => ${CACHE_FILL_RETRY_MINUTES})`,
      )
      .orderBy("finished_at", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? (row.error ?? "Its fill failed") : undefined;
  }

  /**
   * End what an earlier holder of the claim left running (its work or its
   * replica stopped): marked stopped, so its generation is retired at the
   * next mount, and its sandbox emptied and removed. Under the claim, so
   * no fill of that cache runs on the machine meanwhile.
   */
  private async endLeftovers(args: {
    projectId: string;
    environment: string;
    cache: string;
    node: string;
    plan: FillPlan;
  }): Promise<void> {
    const left = await this.deps.db
      .updateTable("environment_cache_fills")
      .set({
        status: "failed",
        error: CACHE_FILL_STOPPED,
        finished_at: sql<Date>`now()`,
      })
      .where("project_id", "=", args.projectId)
      .where("environment_name", "=", args.environment)
      .where("cache_name", "=", args.cache)
      .where("worker_node_id", "=", args.node)
      .where("status", "=", "running")
      .returning(["id", "sandbox_id"])
      .execute();
    for (const row of left) {
      if (!row.sandbox_id) continue;
      await this.emptyGeneration({
        provider: args.plan.machine,
        sandboxId: row.sandbox_id,
        path: args.plan.cache.path,
      });
      await args.plan.machine
        .destroySandbox(row.sandbox_id)
        .then(() =>
          this.forgetSandbox({
            fillId: row.id,
            sandboxId: row.sandbox_id ?? "",
          }),
        )
        .catch(() => {});
    }
  }

  /**
   * Whether the machine's disk holds `sizeMb` more above its full floor
   * (ADR 0336), by its recent report: nothing is reserved for a fill, it
   * is checked as it starts. A machine with no recent report is not held.
   */
  private async roomFor(args: {
    node: string;
    sizeMb: number;
  }): Promise<boolean> {
    const row = await this.deps.db
      .selectFrom("worker_nodes")
      .select(["disk", diskFreshSql.as("disk_fresh")])
      .where("id", "=", args.node)
      .executeTakeFirst();
    const disk = row?.disk_fresh ? machineDiskOf(row.disk) : undefined;
    if (!disk) return true;
    const usage = await workerUsage({ db: this.deps.db, nodeId: args.node });
    return diskFits({ usage, resources: { storageMb: args.sizeMb }, disk });
  }

  /** Clear a fill's record of a sandbox once it is destroyed. */
  private async forgetSandbox(args: {
    fillId: string;
    sandboxId: string;
  }): Promise<void> {
    await this.deps.db
      .updateTable("environment_cache_fills")
      .set({ sandbox_id: null })
      .where("id", "=", args.fillId)
      .where("sandbox_id", "=", args.sandboxId)
      .execute();
  }

  /**
   * One fill, under the claim: a row of its own with a new generation, the
   * store first, else a fresh sandbox of the live revision's image holding
   * that revision alone (fetched by Git), on its setup network for the
   * command alone, with the one generation writable. Every step proves the
   * Allocation is still active, its machine's lease held and the claim
   * held. Published only once its sandbox is gone and the checks passed.
   */
  private async fill(args: {
    plan: FillPlan;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<FillResult> {
    const { plan, signal } = args;
    const { allocation } = plan;
    const inserted = await this.deps.db
      .insertInto("environment_cache_fills")
      .values({
        tenant_id: plan.identity.tenantId,
        project_id: allocation.projectId,
        environment_name: allocation.environmentName,
        cache_name: plan.name,
        worker_node_id: allocation.workerNodeId ?? "",
        commit_sha: plan.live,
        reason: plan.reason,
        status: "running",
        generation: sql<string>`nextval('environment_cache_generations')`,
        allocation_id: allocation.id,
        declaration_digest: plan.digest,
        started_at: sql<Date>`now()`,
      })
      .returning([
        "id",
        "tenant_id",
        "project_id",
        "environment_name",
        "cache_name",
        "worker_node_id",
        "generation",
      ])
      .executeTakeFirstOrThrow();
    const generation = Number(inserted.generation);
    const fill: FillRow = inserted;
    let mask = new SecretMask({});
    const mine = () =>
      this.deps.db
        .updateTable("environment_cache_fills")
        .where("id", "=", fill.id)
        .where("status", "=", "running");
    return withSpan(
      {
        tracer,
        name: "environment.cache.fill",
        attributes: {
          "catamorphic.project.id": fill.project_id,
          "catamorphic.environment.name": fill.environment_name,
          "catamorphic.cache.name": fill.cache_name,
          "catamorphic.cache.generation": generation,
          "catamorphic.allocation.id": allocation.id,
        },
      },
      async (span) => {
        try {
          const outcome = await this.fillGeneration({
            plan,
            fill,
            generation,
            signal,
            timeoutMs: args.timeoutMs,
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
          signal.throwIfAborted();
          // Published in one statement, once its sandbox is gone: every
          // sandbox made from now on mounts this generation.
          const published = await mine()
            .set({
              status: "succeeded",
              size_bytes: String(outcome.sizeBytes),
              commit_sha: outcome.commit,
              declaration_digest: outcome.digest,
              finished_at: sql<Date>`now()`,
              last_used_at: sql<Date>`now()`,
              error: null,
              restored_from: outcome.restoredFrom ?? null,
            })
            .executeTakeFirst();
          if (Number(published.numUpdatedRows) === 0)
            return { outcome: "failed", error: CACHE_FILL_STOPPED };
          // What a trusted fill wrote is offered to the host's store (ADR
          // 0360); what came from the store is already there.
          if (outcome.restoredFrom === undefined)
            await this.save({
              fill,
              commit: outcome.commit,
              sizeMb: plan.cache.sizeMb ?? DEFAULT_CACHE_SIZE_MB,
              machine: plan.machine,
              key: outcome.key,
            });
          span.setAttribute(
            "catamorphic.cache.restored",
            outcome.restoredFrom !== undefined,
          );
          return {
            outcome: outcome.restoredFrom !== undefined ? "restored" : "filled",
          };
        } catch (error) {
          const stopped = signal.aborted;
          const said = error instanceof Error ? error.message : String(error);
          // A fill that found no room says so (ADR 0336).
          const message = stopped
            ? CACHE_FILL_STOPPED
            : mask
                .text(
                  withOutOfDisk(
                    said,
                    await outOfDiskFor({
                      db: this.deps.db,
                      nodeId: fill.worker_node_id,
                      texts: [said],
                    }),
                  ),
                )
                .slice(-LOG_TAIL_CHARS - 500);
          await mine()
            .set({
              status: "failed",
              error: message,
              finished_at: sql<Date>`now()`,
            })
            .execute();
          return { outcome: "failed", error: message };
        }
      },
    );
  }

  /**
   * The steps of one fill on its machine: the store, else the fill's own
   * sandbox, its base, its command on the setup network, its provenance,
   * its removal, and the checks. Answers what was published.
   */
  private async fillGeneration(args: {
    plan: FillPlan;
    fill: FillRow;
    generation: number;
    signal: AbortSignal;
    timeoutMs: number;
    onSecrets: (values: Record<string, string>) => void;
  }): Promise<{
    sizeBytes: number;
    commit: string;
    /** Null when the archive's revision no longer reads. */
    digest: string | null;
    key: string;
    restoredFrom?: string;
  }> {
    const { plan, fill, signal } = args;
    const { machine, cache, allocation } = plan;
    const key = cacheVolumeKey({
      projectId: fill.project_id,
      environment: fill.environment_name,
      name: fill.cache_name,
      generation: args.generation,
    });
    // Each step proves the work still holds its Allocation and its machine
    // still holds its lease (ADR 0192), and the claim is still held.
    const guard = async () => {
      signal.throwIfAborted();
      await requireActiveAllocation({
        db: this.deps.db,
        allocation,
        ...(plan.workerLeaseToken
          ? { workerLeaseToken: plan.workerLeaseToken }
          : {}),
      });
    };
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      await guard();
      const result = await work();
      signal.throwIfAborted();
      return result;
    };
    const helped = {
      fillId: fill.id,
      generation: args.generation,
      machine,
      key,
      guard,
    };
    const secrets = async () => {
      const env = await this.secretValues({
        identity: plan.identity,
        fill,
        definition: plan.definition,
        isolated: plan.isolated,
      });
      args.onSecrets(env);
      return env;
    };
    // The host's store first (ADR 0360): what a trusted fill saved comes
    // back as it was, and the fill command does not run.
    const restored = await step(() =>
      this.restore({
        ...helped,
        fill,
        commit: plan.restoreCommit,
        cache,
        secrets,
      }),
    );
    if (restored) {
      const digest =
        restored.commit === plan.live
          ? plan.digest
          : ((await this.digestAt({ plan, commit: restored.commit })) ?? null);
      return { ...restored, digest, key };
    }
    const provider = fillSandboxProvider({
      machine,
      allocation,
      fillId: fill.id,
      shape: plan.shape,
      volume: { key, path: cache.path },
    });
    let sandboxId: string | undefined;
    let published = false;
    try {
      // Recorded before the create is asked, so a create whose answer was
      // lost is known to have been asked (ADR 0372).
      await this.deps.db
        .updateTable("environment_cache_fills")
        .set({ sandbox_creation_started: true })
        .where("id", "=", fill.id)
        .execute();
      const handle = await step(() =>
        provider.createSandbox({
          labels: {
            purpose: "cache-fill",
            fill: fill.id,
            fillFor: allocation.id,
            projectId: fill.project_id,
          },
        }),
      );
      sandboxId = handle.providerId;
      await this.deps.db
        .updateTable("environment_cache_fills")
        .set({ sandbox_id: handle.providerId })
        .where("id", "=", fill.id)
        .execute();
      const id = handle.providerId;
      // The base arrives first, by Git where the sandbox reaches the
      // gateway, and its grant has ended before the network widens (ADRs
      // 0257, 0353, 0366).
      await step(() =>
        this.seed({
          fill,
          provider,
          sandboxId: id,
          commit: plan.live,
          definition: plan.definition,
        }),
      );
      const env = await secrets();
      const command = () =>
        this.runCommand({
          provider,
          sandboxId: id,
          command: cache.fill.command,
          timeoutMs: args.timeoutMs,
          env,
          signal,
        });
      const setupEgress = plan.shape.setupEgress;
      // On the setup's network for the command alone, and narrow again
      // once it ended; a sandbox that cannot be narrowed is stopped.
      await step(() =>
        setupEgress
          ? onSetupNetwork({
              provider,
              sandboxId: id,
              egress: setupEgress,
              until: new Date(Date.now() + args.timeoutMs + WIDENING_GRACE_MS),
              run: command,
            })
          : command(),
      );
      await step(() =>
        this.recordProvenance({
          provider,
          sandboxId: id,
          cache,
          fill,
          commit: plan.live,
          generation: args.generation,
        }),
      );
      // The fill's sandbox goes before anything is checked: nothing the
      // command left running can write after the checks.
      await step(() => machine.stopSandbox(id));
      await machine.destroySandbox(id);
      sandboxId = undefined;
      await this.forgetSandbox({ fillId: fill.id, sandboxId: id });
      let sizeBytes: number;
      try {
        sizeBytes = await step(() =>
          this.check({ ...helped, cache, secrets: env }),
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
      return { sizeBytes, commit: plan.live, digest: plan.digest, key };
    } finally {
      if (sandboxId) {
        const id = sandboxId;
        // A fill that failed while its sandbox still runs: what it wrote is
        // removed before its sandbox goes. A sandbox not removed stays on
        // the row for the sweep (ADR 0372).
        if (!published)
          await this.emptyGeneration({
            provider: machine,
            sandboxId: id,
            path: cache.path,
          });
        await machine
          .destroySandbox(id)
          .then(() => this.forgetSandbox({ fillId: fill.id, sandboxId: id }))
          .catch((error: unknown) =>
            console.warn(
              `[catamorphic] Could not remove cache fill sandbox ${id}`,
              error,
            ),
          );
      }
    }
  }

  /** The declaration digest of the plan's cache as `commit` declared it. */
  private async digestAt(args: {
    plan: FillPlan;
    commit: string;
  }): Promise<string | undefined> {
    const { plan } = args;
    const definition = await this.declaredAt({
      tenantId: plan.identity.tenantId,
      projectId: plan.allocation.projectId,
      environment: plan.allocation.environmentName,
      commit: args.commit,
    }).catch(() => undefined);
    const cache = definition?.caches?.[plan.name];
    if (!definition || !cache) return undefined;
    const shape = await this.deps.executionEnvironments
      .sandboxAt({
        identity: plan.identity,
        projectId: plan.allocation.projectId,
        definition,
        commit: args.commit,
      })
      .catch(() => undefined);
    if (!shape || "reason" in shape) return undefined;
    return cacheDeclarationDigest({
      cache,
      image: shape.image,
      checkout: definition.checkout?.command,
    });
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
   * One pass (ADR 0334): evict copies nobody used, end fills whose work
   * stopped holding their claim, and remove the sandboxes stopped fills
   * left. Answers how many sandboxes it removed.
   */
  async dispatch(): Promise<number> {
    await this.evict();
    await this.endAbandoned();
    const removed = await this.reclaimSandboxes();
    await this.deps.archives?.sweep().catch(() => {});
    return removed;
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
    // A fill whose sandbox or helper is not yet removed stays until it is:
    // its row is the only record of them (ADR 0334).
    await this.deps.db
      .deleteFrom("environment_cache_fills")
      .where("status", "in", ["failed", "evicted"])
      .where("check_sandbox_id", "is", null)
      .where("sandbox_id", "is", null)
      .where(
        sql<boolean>`coalesce(finished_at, created_at) < now() - make_interval(days => ${days})`,
      )
      .execute();
  }

  /**
   * Fills still running whose claim nobody holds: their work's replica
   * stopped, and no work has needed the cache there since. They end
   * stopped, so their sandboxes are removed and their generations retired.
   */
  private async endAbandoned(): Promise<void> {
    await this.deps.db
      .updateTable("environment_cache_fills")
      .set({
        status: "failed",
        error: CACHE_FILL_STOPPED,
        finished_at: sql<Date>`now()`,
      })
      .where("status", "=", "running")
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("replica_claims")
              .select("replica_claims.name")
              .where(
                "replica_claims.name",
                "=",
                sql<string>`'cache-fill:' || environment_cache_fills.project_id || ':' || environment_cache_fills.environment_name || ':' || environment_cache_fills.cache_name || ':' || environment_cache_fills.worker_node_id`,
              )
              .where("replica_claims.expires_at", ">", sql<Date>`now()`),
          ),
        ),
      )
      .execute();
  }

  /**
   * Remove the sandboxes fills that no longer run left (ADR 0334, 0372):
   * a fill's own sandbox its work could not remove, and a check helper a
   * stopped replica left, so none keeps a generation mounted against
   * retirement and pruning. A machine that cannot be reached is tried
   * again on a later pass; the row keeps them until then.
   */
  private async reclaimSandboxes(): Promise<number> {
    const left = await this.deps.db
      .selectFrom("environment_cache_fills as fill")
      .leftJoin(
        "execution_allocations as allocation",
        "allocation.id",
        "fill.allocation_id",
      )
      .select([
        "fill.id",
        "fill.tenant_id",
        "fill.project_id",
        "fill.environment_name",
        "fill.worker_node_id",
        "fill.sandbox_id",
        "fill.check_sandbox_id",
        "allocation.binding_id",
      ])
      .where("fill.status", "!=", "running")
      .where((eb) =>
        eb.or([
          eb("fill.sandbox_id", "is not", null),
          eb("fill.check_sandbox_id", "is not", null),
        ]),
      )
      .limit(SWEEP_LIMIT)
      .execute();
    let removed = 0;
    for (const row of left) {
      const node = row.worker_node_id;
      try {
        const binding = await this.deps.executionEnvironments.getRuntimeBinding(
          {
            identity: projectPrincipalIdentity({
              tenantId: row.tenant_id,
              projectId: row.project_id,
              environment: row.environment_name,
            }),
            bindingId: row.binding_id ?? node,
            workerNodeId: node,
          },
        );
        const machine = binding?.sandboxProvider;
        // Not reachable now: the row keeps them and the next pass tries
        // again.
        if (!machine || binding.workerNodeId !== node) {
          console.warn(
            `[catamorphic] Sandboxes of cache fill ${row.id} wait for machine ${node}`,
          );
          continue;
        }
        if (row.sandbox_id) {
          await machine.destroySandbox(row.sandbox_id);
          await this.forgetSandbox({
            fillId: row.id,
            sandboxId: row.sandbox_id,
          });
          removed += 1;
        }
        if (row.check_sandbox_id) {
          await machine.destroySandbox(row.check_sandbox_id);
          await this.deps.db
            .updateTable("environment_cache_fills")
            .set({ check_sandbox_id: null })
            .where("id", "=", row.id)
            .where("check_sandbox_id", "=", row.check_sandbox_id)
            .execute();
          removed += 1;
        }
      } catch (error) {
        console.warn(
          `[catamorphic] Sandboxes of cache fill ${row.id} not removed yet`,
          error,
        );
      }
    }
    return removed;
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
    guard: () => Promise<void>;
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
    guard: () => Promise<void>;
    key: string;
    cache: EnvironmentCache;
    secrets: Record<string, string>;
  }): Promise<number> {
    await args.guard();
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
}

/**
 * What a cache needs on a machine (ADR 0372): `current` when its copy is of
 * the live revision; `kept` when an older copy is filled from the same
 * declaration and is younger than {@link CACHE_REFRESH_HOURS}, unless every
 * copy behind the live revision is made again (`stale`, a preparation);
 * otherwise it is made.
 */
export function copyNeed(args: {
  copy:
    | { commit: string | null; digest: string | null; filledAt: Date | null }
    | undefined;
  live: string;
  digest: string;
  refresh: "changed" | "stale";
  now?: Date;
}): "current" | "kept" | "make" {
  const { copy } = args;
  if (!copy) return "make";
  if (copy.commit === args.live) return "current";
  if (args.refresh === "stale") return "make";
  if (copy.digest !== args.digest) return "make";
  const now = args.now ?? new Date();
  if (
    !copy.filledAt ||
    now.getTime() - copy.filledAt.getTime() > CACHE_REFRESH_HOURS * 3_600_000
  )
    return "make";
  return "kept";
}

/**
 * Whether the machine isolates the project's own work (ADR 0206), where
 * the setup's secrets may reach a fill command: as a trusted fill placed
 * there for the project would be judged.
 */
function isolatesProjectWork(args: {
  binding: EnvironmentRuntimeBinding;
  definition: ProjectEnvironmentDefinition;
}): boolean {
  return placementIsolatesOwner({
    definition: args.definition,
    owner: null,
    runtime: args.binding,
  });
}

/**
 * The machine as a fill's sandbox sees it (ADR 0372): made with the live
 * revision's image, containers and Environment network, the one generation
 * writable and nothing else of the Environment's, within the ceiling of the
 * Allocation it runs under. It widens only to that revision's setup network
 * and only that sandbox; a sandbox that cannot be narrowed is stopped.
 * Nothing records it as the Allocation's own sandbox: the fill's row does.
 */
function fillSandboxProvider(args: {
  machine: SandboxProvider;
  allocation: ExecutionAllocation;
  fillId: string;
  shape: EnvironmentSandbox;
  volume: { key: string; path: string };
}): SandboxProvider {
  const { machine, shape } = args;
  const ceiling = sandboxResourcesOf(args.allocation.policy);
  let made: string | undefined;
  const widenEgress = machine.widenEgress?.bind(machine);
  const narrowEgress = machine.narrowEgress?.bind(machine);
  const fixed: SandboxEgress | undefined = shape.setupEgress;
  return new Proxy(machine, {
    get(target, property) {
      if (property === "createSandbox")
        return async (
          opts: Parameters<SandboxProvider["createSandbox"]>[0],
        ) => {
          const handle = await target.createSandbox({
            ...opts,
            ...(shape.image ? { image: shape.image } : {}),
            ...(shape.containers ? { containers: true } : {}),
            ...(shape.egress ? { egress: shape.egress } : {}),
            volumes: [args.volume],
            resources: {
              cpuMillis: ceiling.cpuMillis,
              memoryMb: ceiling.memoryMb,
              gpu: ceiling.gpu,
            },
          });
          made = handle.providerId;
          return handle;
        };
      if (property === "widenEgress")
        return widenEgress
          ? async (
              input: Parameters<NonNullable<SandboxProvider["widenEgress"]>>[0],
            ) => {
              if (
                !fixed ||
                input.sandboxId !== made ||
                !sameEgress(fixed, input.egress)
              )
                throw new Error(
                  "A cache fill's sandbox widens only to the setup network of the revision it fills from",
                );
              await widenEgress(input);
            }
          : undefined;
      if (property === "narrowEgress")
        return narrowEgress
          ? async (
              input: Parameters<
                NonNullable<SandboxProvider["narrowEgress"]>
              >[0],
            ) => {
              try {
                await narrowEgress(input);
              } catch (error) {
                await target.stopSandbox(input.sandboxId).catch(() => {});
                throw error;
              }
            }
          : undefined;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
