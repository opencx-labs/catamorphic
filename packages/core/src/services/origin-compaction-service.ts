import { randomUUID } from "node:crypto";
import type { DB } from "@catamorphic/db";
import type { OriginCompactionReport, ProjectManager } from "@catamorphic/git";
import { type Kysely, sql } from "kysely";
import { originRootsInDatabase } from "./origin-roots.js";
import { takeReplicaClaim, withReplicaClaim } from "./replica-claims.js";

/** How often each project's origin is compacted. */
export const ORIGIN_COMPACTION_INTERVAL_MS = 24 * 60 * 60_000;
/** How often a running loop looks for origins that are due. */
const LOOK_EVERY_MS = 5 * 60_000;
/** Origins one look compacts at most, in this process. */
const PER_LOOK = 4;

export interface OriginCompactionConfig {
  /** How often each project's origin is compacted. */
  intervalMs?: number;
  /** How long anything written to an origin is kept regardless. */
  graceMs?: number;
  /** How long a closed chat's own commits stay roots. */
  closedChatRetentionMs?: number;
}

/**
 * Keeps each project's origin to what something still reaches (ADR 0376).
 * One replica at a time compacts a project's origin, under the replica
 * claim `origin-compaction:<project>` (ADR 0193); a second claim, never
 * released, makes it due once per interval across every replica. The
 * origin's own refs and the commits {@link originRootsInDatabase} names are
 * its roots.
 */
export class OriginCompactionService {
  private readonly holder = randomUUID();

  constructor(
    private readonly db: Kysely<DB>,
    private readonly deps: {
      projectManager: ProjectManager;
      config?: OriginCompactionConfig;
    },
  ) {}

  /** Whether this host's origins can be compacted at all. */
  get available(): boolean {
    return Boolean(this.deps.projectManager.remoteBackend?.compact);
  }

  /**
   * Compact one project's origin now, waiting up to `waitMs` for another
   * replica that is. Null when this host's origins cannot be compacted or
   * the project has none.
   */
  async compactProject(input: {
    tenantId: string;
    projectId: string;
    waitMs?: number;
  }): Promise<OriginCompactionReport | null> {
    const remote = this.deps.projectManager.remoteBackend;
    const compact = remote?.compact?.bind(remote);
    if (!remote || !compact) return null;
    if (!(await remote.exists(input.tenantId, input.projectId))) return null;
    const config = this.deps.config;
    return withReplicaClaim({
      db: this.db,
      name: `origin-compaction:${input.projectId}`,
      ttlSeconds: 120,
      ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
      operation: ({ signal }) =>
        compact({
          tenantId: input.tenantId,
          projectId: input.projectId,
          roots: () =>
            originRootsInDatabase({
              db: this.db,
              projectId: input.projectId,
              ...(config?.closedChatRetentionMs !== undefined
                ? { closedChatRetentionMs: config.closedChatRetentionMs }
                : {}),
            }),
          ...(config?.graceMs !== undefined ? { graceMs: config.graceMs } : {}),
          signal,
        }),
    });
  }

  /**
   * Compact up to `limit` origins that are due: each one's schedule claim
   * is taken for the interval and never given back, so every replica
   * looking finds it taken until the interval has passed. A failure is
   * reported to `onError`, and that origin is tried again an interval
   * later. Returns how many were compacted.
   */
  async compactDue(input: {
    limit?: number;
    onError?: (error: unknown, project: { projectId: string }) => void;
    onCompacted?: (
      report: OriginCompactionReport,
      project: { projectId: string },
    ) => void;
  }): Promise<number> {
    if (!this.available) return 0;
    const limit = input.limit ?? PER_LOOK;
    // Only projects whose schedule claim is missing or lapsed, in one
    // query; replicas look in different orders, so they take different
    // ones. Each is still taken by its claim, which one replica wins.
    const projects = await this.db
      .selectFrom("projects")
      .leftJoin("replica_claims", (join) =>
        join.onRef(
          "replica_claims.name",
          "=",
          sql<string>`'origin-compaction-due:' || projects.id::text`,
        ),
      )
      .select(["projects.id as projectId", "projects.tenant_id as tenantId"])
      .where((eb) =>
        eb.or([
          eb("replica_claims.name", "is", null),
          eb("replica_claims.expires_at", "<=", sql<Date>`now()`),
        ]),
      )
      .orderBy(sql`random()`)
      .limit(limit * 4)
      .execute();
    let compacted = 0;
    for (const project of projects) {
      if (compacted >= limit) break;
      const due = await takeReplicaClaim({
        db: this.db,
        name: `origin-compaction-due:${project.projectId}`,
        holder: this.holder,
        ttlSeconds: Math.max(
          60,
          Math.floor(
            (this.deps.config?.intervalMs ?? ORIGIN_COMPACTION_INTERVAL_MS) /
              1000,
          ),
        ),
      });
      if (!due) continue;
      try {
        const report = await this.compactProject(project);
        if (!report) continue;
        compacted++;
        input.onCompacted?.(report, project);
      } catch (error) {
        input.onError?.(error, project);
      }
    }
    return compacted;
  }

  /**
   * Look for due origins every few minutes, one look at a time in this
   * process. Returns a function that stops looking.
   */
  start(input: { log?: (line: string) => void; everyMs?: number }): () => void {
    if (!this.available) return () => {};
    let running = false;
    const look = () => {
      if (running) return;
      running = true;
      void this.compactDue({
        onError: (error, { projectId }) =>
          input.log?.(
            `Compacting the origin of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        onCompacted: (report, { projectId }) => {
          if (!report.skipped)
            input.log?.(
              `Compacted the origin of project ${projectId}: ${report.bytesBefore} to ${report.bytesAfter} bytes`,
            );
        },
      })
        .catch((error: unknown) =>
          input.log?.(
            `Looking for origins to compact failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        .finally(() => {
          running = false;
        });
    };
    // The first look waits one interval: a process starting has other
    // work, and nothing here is urgent.
    const timer = setInterval(look, input.everyMs ?? LOOK_EVERY_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}
