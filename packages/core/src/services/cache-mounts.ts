import type { DB } from "@catamorphic/db";
import { cacheVolumeKey, type SandboxVolume } from "@catamorphic/sandbox";
import { type Kysely, sql } from "kysely";
import type { ExecutionAllocation } from "./execution-allocations-service.js";

/** Written into each cache's root by its fill: what it holds (ADR 0334). */
export const CACHE_PROVENANCE_FILE = ".work-cache.json";

/**
 * The error of a fill whose work ended (or whose replica stopped) before it
 * did. Not the fill's own failure: the next work tries again at once.
 */
export const CACHE_FILL_STOPPED =
  "Stopped before it finished: the work it was made for ended, or its replica stopped";

/** The most generations one mount names to retire. */
const RETIRE_LIMIT = 100;

/**
 * What a sandbox an Allocation makes mounts of its Environment's caches
 * (ADR 0334): the generation its machine holds of each cache, read only,
 * made while the work was prepared (ADR 0372). Each names the cache's other
 * generations on the machine to retire: all but the published one and one
 * being filled. Called as the sandbox is made, so a copy published since
 * the Allocation was admitted is the one mounted.
 *
 * `settle` records what the machine did: a generation it mounted was used;
 * one it no longer had (pruned, reset, re-enrolled) is forgotten with every
 * older one, and the next work prepared there makes it again.
 */
export async function cacheMounts(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
}): Promise<{
  volumes: SandboxVolume[];
  settle: (handle: { skippedVolumes?: readonly string[] }) => Promise<void>;
}> {
  const { allocation } = args;
  const node = allocation.workerNodeId;
  const nothing = async () => {};
  const caches = allocation.policy.sandbox?.caches ?? [];
  if (caches.length === 0 || !node) return { volumes: [], settle: nothing };
  const keyOf = (name: string, generation: number) =>
    cacheVolumeKey({
      projectId: allocation.projectId,
      environment: allocation.environmentName,
      name,
      generation,
    });
  const copies = await machineCopies({
    db: args.db,
    projectId: allocation.projectId,
    environment: allocation.environmentName,
    node,
  });
  const volumes: SandboxVolume[] = [];
  const mounted = new Map<
    string,
    { id: string; cache: string; generation: number }
  >();
  for (const cache of caches) {
    const copy = copies.get(cache.name);
    if (!copy) continue;
    const key = keyOf(cache.name, copy.generation);
    const retire = await retirable({
      db: args.db,
      allocation,
      node,
      cache: cache.name,
      keep: copy.generation,
    });
    volumes.push({
      key,
      path: cache.path,
      readOnly: true,
      ...(retire.length > 0
        ? { retire: retire.map((n) => keyOf(cache.name, n)) }
        : {}),
    });
    mounted.set(key, {
      id: copy.id,
      cache: cache.name,
      generation: copy.generation,
    });
  }
  const settle = async (handle: { skippedVolumes?: readonly string[] }) => {
    const skipped = new Set(handle.skippedVolumes ?? []);
    const used = [...mounted]
      .filter(([key]) => !skipped.has(key))
      .map(([, copy]) => copy.id);
    if (used.length > 0)
      await args.db
        .updateTable("environment_cache_fills")
        .set({ last_used_at: sql<Date>`now()` })
        .where("id", "in", used)
        .execute();
    for (const [key, copy] of mounted) {
      if (!skipped.has(key)) continue;
      // The machine lost it: never mounted again, nor anything older.
      await args.db
        .updateTable("environment_cache_fills")
        .set({ status: "evicted" })
        .where("project_id", "=", allocation.projectId)
        .where("environment_name", "=", allocation.environmentName)
        .where("cache_name", "=", copy.cache)
        .where("worker_node_id", "=", node)
        .where("status", "=", "succeeded")
        .where("generation", "<=", String(copy.generation))
        .execute();
    }
  };
  return { volumes, settle };
}

/**
 * A cache's generations on a machine that no sandbox should keep: every
 * one but `keep` (the published one) and one a fill is writing. Each
 * attempt of a fill is a row of its own, so every generation written is
 * named.
 */
async function retirable(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
  node: string;
  cache: string;
  keep: number;
}): Promise<number[]> {
  const rows = await args.db
    .selectFrom("environment_cache_fills")
    .select(["generation", "status"])
    .where("project_id", "=", args.allocation.projectId)
    .where("environment_name", "=", args.allocation.environmentName)
    .where("cache_name", "=", args.cache)
    .where("worker_node_id", "=", args.node)
    .where("generation", "is not", null)
    .orderBy("generation", "desc")
    .limit(RETIRE_LIMIT + 2)
    .execute();
  const kept = new Set([
    args.keep,
    ...rows
      .filter((row) => row.status === "running")
      .map((row) => Number(row.generation)),
  ]);
  return [...new Set(rows.map((row) => Number(row.generation)))]
    .filter((generation) => generation > 0 && !kept.has(generation))
    .sort((left, right) => right - left)
    .slice(0, RETIRE_LIMIT);
}

/** One cache's copy on one machine: its succeeded fill with the highest generation. */
export interface MachineCopy {
  id: string;
  generation: number;
  commit: string | null;
  filledAt: Date | null;
  /** What it was filled from (ADR 0372); null for a copy older than that record. */
  digest: string | null;
}

/** Each cache's copy on one machine. */
export async function machineCopies(args: {
  db: Kysely<DB>;
  projectId: string;
  environment: string;
  node: string;
}): Promise<Map<string, MachineCopy>> {
  const rows = await args.db
    .selectFrom("environment_cache_fills")
    .select([
      "id",
      "cache_name",
      "generation",
      "commit_sha",
      "finished_at",
      "declaration_digest",
    ])
    .where("project_id", "=", args.projectId)
    .where("environment_name", "=", args.environment)
    .where("worker_node_id", "=", args.node)
    .where("status", "=", "succeeded")
    .orderBy("generation", "desc")
    .execute();
  const copies = new Map<string, MachineCopy>();
  for (const row of rows)
    if (!copies.has(row.cache_name) && row.generation !== null)
      copies.set(row.cache_name, {
        id: row.id,
        generation: Number(row.generation),
        commit: row.commit_sha,
        filledAt: row.finished_at,
        digest: row.declaration_digest,
      });
  return copies;
}

/**
 * What a new workspace's agent is told of its caches (ADR 0334): each
 * one's commit and fill time, or that its machine has none, and why when
 * the work's own preparation could not make it (ADR 0372): what that
 * preparation said, else the last fill there that failed.
 */
export async function cacheNote(args: {
  db: Kysely<DB>;
  allocation: ExecutionAllocation;
  /** What this workspace's own preparation came to, cache by cache. */
  prepared?: ReadonlyArray<{ cache: string; outcome: string; error?: string }>;
}): Promise<string | undefined> {
  const caches = args.allocation.policy.sandbox?.caches ?? [];
  const node = args.allocation.workerNodeId;
  if (caches.length === 0 || !node) return undefined;
  const copies = await machineCopies({
    db: args.db,
    projectId: args.allocation.projectId,
    environment: args.allocation.environmentName,
    node,
  });
  const lines: string[] = [];
  for (const cache of caches) {
    const copy = copies.get(cache.name);
    if (copy) {
      lines.push(
        `- ${cache.name} at ${cache.path}: filled from main at ${copy.commit?.slice(0, 12) ?? "its head"}${copy.filledAt ? ` on ${copy.filledAt.toISOString()}` : ""}`,
      );
      continue;
    }
    const own = args.prepared?.find((entry) => entry.cache === cache.name);
    if (own?.error) {
      lines.push(
        `- ${cache.name} at ${cache.path}: not in this workspace, since this machine has no copy and Work could not make one as it prepared it: ${own.error.split("\n")[0]?.slice(0, 300)}. Installs use the network; the next workspace prepared here tries again`,
      );
      continue;
    }
    const failed = await args.db
      .selectFrom("environment_cache_fills")
      .select("error")
      .where("project_id", "=", args.allocation.projectId)
      .where("environment_name", "=", args.allocation.environmentName)
      .where("cache_name", "=", cache.name)
      .where("worker_node_id", "=", node)
      .where("status", "=", "failed")
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    const why = failed?.error
      ? `; its last fill here failed: ${failed.error.split("\n")[0]?.slice(0, 300)}`
      : "";
    lines.push(
      `- ${cache.name} at ${cache.path}: not in this workspace, since this machine has no copy${why}. Installs use the network; the next workspace prepared here tries again`,
    );
  }
  return [
    `This workspace mounts its Environment's caches read only; nothing here can write them. Each holds ${CACHE_PROVENANCE_FILE}, saying which commit of main filled it and when.`,
    ...lines,
  ].join("\n");
}
