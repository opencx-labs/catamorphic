import type { DB } from "@catamorphic/db";
import { SIGN_IN_HARNESSES, type SignInHarness } from "@catamorphic/sandbox";
import { type Kysely, sql } from "kysely";
import {
  SIGN_IN_WAIT_MINUTES,
  type WaitingWork,
} from "../machines/contract.js";

/*
 * What the control plane keeps about members' sign-ins (ADR 0363): a
 * sign-in waiting for its stopped machine to start, and which Environment
 * and image each sign-in was made with. The sign-in itself stays on its
 * machine; nothing here is a credential.
 */

/** How a member's sign-in on a machine was made, for display. */
export interface SignInMade {
  project: string | null;
  environment: string;
  /** The image reference or Dockerfile path; null for the machine's own. */
  image: string | null;
}

export class SignInStore {
  constructor(
    private readonly deps: {
      db: Kysely<DB>;
      tenantId: string;
    },
  ) {}

  /**
   * A member began a sign-in on a stopped machine of their own: work
   * waiting for exactly that machine, so the plan starts it, until the
   * sign-in begins there or {@link SIGN_IN_WAIT_MINUTES} pass.
   */
  async wait(args: {
    machine: string;
    member: string;
    harness: SignInHarness;
    project: string;
    environment: string;
  }): Promise<void> {
    const { db, tenantId } = this.deps;
    const expires = sql<Date>`now() + make_interval(mins => ${SIGN_IN_WAIT_MINUTES})`;
    await db
      .deleteFrom("sign_in_waits")
      .where("tenant_id", "=", tenantId)
      .where("expires_at", "<=", sql<Date>`now()`)
      .execute();
    await db
      .insertInto("sign_in_waits")
      .values({
        tenant_id: tenantId,
        machine: args.machine,
        member: args.member,
        harness: args.harness,
        project_id: args.project,
        environment_name: args.environment,
        expires_at: expires,
      })
      .onConflict((conflict) =>
        conflict.columns(["tenant_id", "machine", "member"]).doUpdateSet({
          harness: args.harness,
          project_id: args.project,
          environment_name: args.environment,
          expires_at: expires,
        }),
      )
      .execute();
  }

  /** The sign-in began on its machine (or was given up): it waits no more. */
  async began(args: { machine: string; member: string }): Promise<void> {
    await this.deps.db
      .deleteFrom("sign_in_waits")
      .where("tenant_id", "=", this.deps.tenantId)
      .where("machine", "=", args.machine)
      .where("member", "=", args.member)
      .execute();
  }

  /** Sign-ins waiting for their machine, oldest first, as the plan reads them. */
  async waiting(): Promise<WaitingWork[]> {
    const rows = await this.deps.db
      .selectFrom("sign_in_waits")
      .leftJoin(
        "work_accounts",
        "work_accounts.user_id",
        "sign_in_waits.member",
      )
      .select([
        "sign_in_waits.id",
        "sign_in_waits.machine",
        "sign_in_waits.member",
        "sign_in_waits.project_id",
        "sign_in_waits.environment_name",
        "sign_in_waits.waiting_since",
        "work_accounts.disabled_at",
      ])
      .where("sign_in_waits.tenant_id", "=", this.deps.tenantId)
      .where("sign_in_waits.expires_at", ">", sql<Date>`now()`)
      .orderBy("sign_in_waits.waiting_since")
      .execute();
    // A disabled member's sign-in is no reason for a machine.
    return rows
      .filter((row) => row.disabled_at === null)
      .map((row) => ({
        id: row.id,
        kind: "sign-in",
        project: row.project_id,
        user: row.member,
        key: null,
        environment: row.environment_name,
        pool: {},
        requirements: { resources: {}, capabilities: [] },
        reason: "unavailable",
        waitingSince: row.waiting_since.toISOString(),
        machine: row.machine,
      }));
  }

  /** What changes the plan's facts: how many wait, and the newest. */
  signature() {
    return this.deps.db
      .selectFrom("sign_in_waits")
      .select(
        sql<string>`count(*)::text || '/' || coalesce(max(waiting_since)::text, '') || '/' || coalesce(max(expires_at)::text, '')`.as(
          "sign_ins",
        ),
      )
      .where("tenant_id", "=", this.deps.tenantId)
      .where("expires_at", ">", sql<Date>`now()`);
  }

  /** A sign-in began on a machine, in this Environment and image. */
  async begun(args: {
    attempt: string;
    nodeId: string;
    member: string;
    harness: SignInHarness;
    made: SignInMade;
  }): Promise<void> {
    const { db, tenantId } = this.deps;
    // Attempts that never completed are not kept for long.
    await db
      .deleteFrom("machine_sign_ins")
      .where("tenant_id", "=", tenantId)
      .where("signed_in_at", "is", null)
      .where("begun_at", "<", sql<Date>`now() - interval '1 day'`)
      .execute();
    await db
      .insertInto("machine_sign_ins")
      .values({
        attempt: args.attempt,
        tenant_id: tenantId,
        node_id: args.nodeId,
        member: args.member,
        harness: args.harness,
        project_id: args.made.project,
        environment_name: args.made.environment,
        image: args.made.image,
      })
      .onConflict((conflict) => conflict.column("attempt").doNothing())
      .execute();
  }

  /** The attempt completed: it is how the member's sign-in there was made. */
  async signedIn(args: {
    attempt: string;
    nodeId: string;
    member: string;
    harness: SignInHarness;
  }): Promise<void> {
    await this.deps.db.transaction().execute(async (trx) => {
      const marked = await trx
        .updateTable("machine_sign_ins")
        .set({ signed_in_at: sql<Date>`now()` })
        .where("tenant_id", "=", this.deps.tenantId)
        .where("attempt", "=", args.attempt)
        .where("node_id", "=", args.nodeId)
        .where("member", "=", args.member)
        .where("harness", "=", args.harness)
        .where("signed_in_at", "is", null)
        .executeTakeFirst();
      if (!marked.numUpdatedRows) return;
      await trx
        .deleteFrom("machine_sign_ins")
        .where("tenant_id", "=", this.deps.tenantId)
        .where("node_id", "=", args.nodeId)
        .where("member", "=", args.member)
        .where("harness", "=", args.harness)
        .where("attempt", "!=", args.attempt)
        .where("signed_in_at", "is not", null)
        .execute();
    });
  }

  /** The member signed out of a harness on a machine. */
  async signedOut(args: {
    nodeId: string;
    member: string;
    harness: SignInHarness;
  }): Promise<void> {
    await this.deps.db
      .deleteFrom("machine_sign_ins")
      .where("tenant_id", "=", this.deps.tenantId)
      .where("node_id", "=", args.nodeId)
      .where("member", "=", args.member)
      .where("harness", "=", args.harness)
      .execute();
  }

  /** How each of a member's completed sign-ins was made, by node id. */
  async made(args: {
    member: string;
  }): Promise<Map<string, Partial<Record<SignInHarness, SignInMade>>>> {
    const rows = await this.deps.db
      .selectFrom("machine_sign_ins")
      .select(["node_id", "harness", "project_id", "environment_name", "image"])
      .where("tenant_id", "=", this.deps.tenantId)
      .where("member", "=", args.member)
      .where("signed_in_at", "is not", null)
      .orderBy("signed_in_at")
      .execute();
    const made = new Map<string, Partial<Record<SignInHarness, SignInMade>>>();
    for (const row of rows) {
      const harness = SIGN_IN_HARNESSES.find((name) => name === row.harness);
      if (!harness) continue;
      const entry = made.get(row.node_id) ?? {};
      // Ordered by completion: the newest is the home in place.
      entry[harness] = {
        project: row.project_id,
        environment: row.environment_name,
        image: row.image,
      };
      made.set(row.node_id, entry);
    }
    return made;
  }
}
