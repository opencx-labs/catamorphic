import type { DB } from "@catamorphic/db";
import { type Kysely, sql } from "kysely";
import type { ExecutionAllocation } from "./execution-allocations-service.js";
import { placementOwner } from "./execution-environments-service.js";
import type { PlacementWaitTarget } from "./placement-waits.js";

/**
 * What waking a stopped workspace found (ADR 0361): it is `active` (woken
 * now, or by someone else first), its machine does not serve yet so the
 * work `waiting` for it waits, or the Allocation is `gone` (released
 * meanwhile: the chat is admitted again as after any release).
 */
export type StoppedWorkspaceWake =
  | { kind: "active" }
  | { kind: "waiting"; workerNodeId: string }
  | { kind: "gone" };

/**
 * Make a stopped workspace's Allocation active again once its machine
 * serves (ADR 0361): under the machine's node row, shared, which stopping
 * a machine takes exclusively, so a workspace is never woken on a machine
 * that has begun to stop. Its reservation was kept, so nothing is
 * admitted: its sandbox is started where the work next reaches it, as a
 * kept sandbox is.
 */
export async function wakeStoppedAllocation(args: {
  db: Kysely<DB>;
  allocationId: string;
}): Promise<StoppedWorkspaceWake> {
  return args.db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom("execution_allocations")
      .select(["status", "worker_node_id"])
      .where("id", "=", args.allocationId)
      .where("status", "in", ["active", "stopped"])
      .forUpdate()
      .executeTakeFirst();
    if (!row) return { kind: "gone" };
    if (row.status === "active") return { kind: "active" };
    if (!row.worker_node_id) return { kind: "gone" };
    // Serving: its lease is live, it is enabled, and it accepts work (a
    // machine dropped by its plan, or being reset, does not).
    const serving = await trx
      .selectFrom("worker_nodes")
      .select("id")
      .where("id", "=", row.worker_node_id)
      .where("enabled", "=", true)
      .where("lease_expires_at", ">", sql<Date>`now()`)
      .where("admission_revision", "is not", null)
      .forShare()
      .executeTakeFirst();
    if (!serving) return { kind: "waiting", workerNodeId: row.worker_node_id };
    await trx
      .updateTable("execution_allocations")
      .set({ status: "active" })
      .where("id", "=", args.allocationId)
      .where("status", "=", "stopped")
      .execute();
    return { kind: "active" };
  });
}

/**
 * Where work for a stopped workspace waits (ADR 0361): for its machine by
 * name, the plan reads, as `unavailable` work, for as long as it is tried.
 * Its requirements are those its Allocation was admitted with.
 */
export function stoppedWorkspaceWait(args: {
  allocation: ExecutionAllocation;
  workerNodeId: string;
  /** The chat whose workspace it is. */
  session: { external_user_id: string; chat_key: string | null };
}): PlacementWaitTarget {
  const { requirements } = args.allocation.policy;
  return {
    environmentName: args.allocation.environmentName,
    reason: "unavailable",
    pool: {},
    owner: placementOwner(args.session.external_user_id),
    key: args.session.chat_key,
    requirements: {
      resources: requirements.resources ?? {},
      capabilities: requirements.capabilities ?? [],
      ...(requirements.trust ? { trust: requirements.trust } : {}),
      ...(requirements.isolation ? { isolation: requirements.isolation } : {}),
      ...(requirements.topology ? { topology: requirements.topology } : {}),
    },
    waitMinutes: 0,
    workerNodeId: args.workerNodeId,
  };
}
