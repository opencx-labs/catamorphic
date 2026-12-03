import crypto from "node:crypto";
import { createDatabase, migrateToLatest } from "@catamorphic/db";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionCapabilityGrantsService } from "../services/connection-capability-grants.js";
import { hashBearer } from "../services/connections-service.js";
import { ExecutionAllocationsService } from "../services/execution-allocations-service.js";
import { dbModelGatewayStore } from "../services/model-gateway.js";
import { sessionUsageTotals } from "../services/model-usage.js";
import { SessionLog } from "../services/sessions/session-log.js";
import { TurnQueue, UNHELD_SECONDS } from "../services/sessions/turn-queue.js";

const connectionString = process.env.DATABASE_URL ?? "";
const describeIf = connectionString ? describe : describe.skip;
const schema = `catamorphic_model_usage_${crypto.randomUUID().replaceAll("-", "")}`;
const db = createDatabase({ connectionString, schema, poolSize: 8 });

describeIf("the model gateway's store (ADR 0180)", () => {
  const tenantId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const connectionId = crypto.randomUUID();

  beforeAll(async () => {
    await migrateToLatest({ db, schema });
    await db
      .insertInto("tenants")
      .values({ id: tenantId, name: "t" })
      .execute();
    await db
      .insertInto("projects")
      .values({ id: projectId, tenant_id: tenantId, name: "p" })
      .execute();
    await db
      .insertInto("connections")
      .values({
        id: connectionId,
        tenant_id: tenantId,
        provider_kind: "anthropic",
        principal_kind: "tenant_service",
        name: "anthropic",
        label: "Anthropic",
        status: "ready",
        credential_ref: "ref",
      })
      .execute();
  });

  afterAll(async () => {
    await db.schema.dropSchema(schema).cascade().execute();
    await db.destroy();
  });

  /** A session with an Allocation and a live model grant. */
  async function grant() {
    const sessionId = crypto.randomUUID();
    const allocationId = crypto.randomUUID();
    const token = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const leaseToken = crypto.randomUUID();
    await db
      .insertInto("execution_allocations")
      .values({
        id: allocationId,
        tenant_id: tenantId,
        project_id: projectId,
        environment_name: "build",
        binding_id: "managed",
        workload_kind: "agent",
        root_workload_id: sessionId,
        policy_snapshot: JSON.stringify({
          binding: {
            id: "managed",
            label: "Managed",
            trust: "managed",
            isolation: "sandbox",
            workloads: ["agent"],
            agentTopologies: ["contained"],
            capabilities: [],
            resources: {},
          },
          requirements: { workload: "agent", topology: "contained" },
          connections: [
            {
              alias: "anthropic",
              connectionId,
              providerKind: "anthropic",
              principalKind: "tenant_service",
              capabilities: ["model", "git:read", "http:GET"],
            },
          ],
        }),
      })
      .execute();
    await db
      .insertInto("agent_sessions")
      .values({
        id: sessionId,
        project_id: projectId,
        external_user_id: "member-1",
        allocation_id: allocationId,
      })
      .execute();
    await db
      .insertInto("agent_turns")
      .values({
        id: turnId,
        session_id: sessionId,
        ordinal: 1,
        status: "running",
        active_attempt_id: attemptId,
        lease_owner: "replica-1",
        lease_token: leaseToken,
        lease_expires_at: new Date(Date.now() + 60_000),
      })
      .execute();
    await db
      .insertInto("agent_turn_attempts")
      .values({
        id: attemptId,
        turn_id: turnId,
        session_id: sessionId,
        ordinal: 1,
        reason: "initial",
        status: "running",
      })
      .execute();
    await db
      .insertInto("connection_capability_grants")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        allocation_id: allocationId,
        agent_session_id: sessionId,
        alias: "anthropic",
        connection_id: connectionId,
        token_hash: hashBearer(token),
        capabilities: JSON.stringify(["model", "git:read", "http:GET"]),
        model_turn_id: turnId,
        model_attempt_id: attemptId,
        expires_at: new Date(Date.now() + 60_000),
        channel: "sandbox",
      })
      .execute();
    return { sessionId, allocationId, token, turnId, attemptId, leaseToken };
  }

  it("reads a live grant with its session and connection revision in one query", async () => {
    const store = dbModelGatewayStore(db);
    const { sessionId, allocationId, token } = await grant();
    expect(await store.liveGrant({ token })).toMatchObject({
      tenantId,
      allocationId,
      agentSessionId: sessionId,
      alias: "anthropic",
      session: { ownerId: "member-1", active: true },
      connection: { id: connectionId, revision: 1, status: "ready" },
    });
    expect(await store.liveGrant({ token: "not-a-grant" })).toBeUndefined();
    await db
      .updateTable("agent_sessions")
      .set({ status: "closed" })
      .where("id", "=", sessionId)
      .execute();
    expect(await store.liveGrant({ token })).toBeUndefined();
  });

  it("names the grant's attempt, and records its progress at most once a second (ADR 0333)", async () => {
    const store = dbModelGatewayStore(db);
    const { token, attemptId } = await grant();
    expect(await store.liveGrant({ token })).toMatchObject({ attemptId });
    const read = () =>
      db
        .selectFrom("agent_turn_attempts")
        .select(["progress_at", "stalled_at"])
        .where("id", "=", attemptId)
        .executeTakeFirstOrThrow();
    await db
      .updateTable("agent_turn_attempts")
      .set({
        progress_at: new Date(Date.now() - 60_000),
        stalled_at: new Date(),
      })
      .where("id", "=", attemptId)
      .execute();
    await store.progress?.({ attemptId });
    const first = await read();
    expect(first.stalled_at).toBeNull();
    expect(
      Date.now() - new Date(first.progress_at ?? 0).getTime(),
    ).toBeLessThan(10_000);
    // Within the second: no second write.
    await store.progress?.({ attemptId });
    expect((await read()).progress_at).toEqual(first.progress_at);
  });

  it("ends a grant with its Allocation or its revocation", async () => {
    const store = dbModelGatewayStore(db);
    const released = await grant();
    await db
      .updateTable("execution_allocations")
      .set({ status: "released", released_at: new Date() })
      .where("id", "=", released.allocationId)
      .execute();
    expect(await store.liveGrant({ token: released.token })).toBeUndefined();
    const revoked = await grant();
    await db
      .updateTable("connection_capability_grants")
      .set({ revoked_at: new Date() })
      .where("allocation_id", "=", revoked.allocationId)
      .execute();
    expect(await store.liveGrant({ token: revoked.token })).toBeUndefined();
  });

  const grants = new ConnectionCapabilityGrantsService(
    db,
    new ExecutionAllocationsService(db),
  );
  const identity = { tenantId, externalUserId: "member-1" };
  function issueArgs(fixture: Awaited<ReturnType<typeof grant>>) {
    return {
      identity,
      allocationId: fixture.allocationId,
      agentSessionId: fixture.sessionId,
      alias: "anthropic",
      channel: "sandbox" as const,
      keepPrevious: true,
      modelTurn: {
        turnId: fixture.turnId,
        attemptId: fixture.attemptId,
      },
    };
  }

  it("denies unbound model use while preserving mixed alias background capabilities", async () => {
    const fixture = await grant();
    const unbound = await grants.issue({
      ...issueArgs(fixture),
      modelTurn: undefined,
    });
    const store = dbModelGatewayStore(db);
    expect(await store.liveGrant({ token: unbound.token })).toBeUndefined();
    expect(await grants.validate({ token: unbound.token })).toMatchObject({
      capabilities: ["model", "git:read", "http:GET"],
    });
    await db
      .updateTable("agent_turns")
      .set({ status: "completed" })
      .where("id", "=", fixture.turnId)
      .execute();
    expect(await store.liveGrant({ token: fixture.token })).toBeUndefined();
    expect(await grants.validate({ token: fixture.token })).not.toBeNull();
    await expect(grants.issue(issueArgs(fixture))).rejects.toThrow(
      "live turn attempt",
    );
  });

  it("keeps a grant through a hand-back and another holder's claim of the same attempt (ADR 0367)", async () => {
    const store = dbModelGatewayStore(db);
    const queue = new TurnQueue(db, new SessionLog(db));
    const fixture = await grant();
    // The holder stops: its turn is handed back, with nobody holding it.
    await queue.handBack({
      turnId: fixture.turnId,
      leaseToken: fixture.leaseToken,
    });
    expect(await store.liveGrant({ token: fixture.token })).toMatchObject({
      turnId: fixture.turnId,
      attemptId: fixture.attemptId,
    });
    // Another holder claims it under a lease of its own.
    const claim = await queue.claim({
      workerId: "replica-2",
      sessionId: fixture.sessionId,
    });
    expect(claim).toMatchObject({ recovered: true });
    expect(claim?.leaseToken).not.toBe(fixture.leaseToken);
    expect(claim?.turn.id).toBe(fixture.turnId);
    // The grant issued before the hand-back still authorises, and the new
    // holder renews the same attempt's authority.
    expect(await store.liveGrant({ token: fixture.token })).toMatchObject({
      turnId: fixture.turnId,
      attemptId: fixture.attemptId,
    });
    const renewed = await grants.issue(issueArgs(fixture));
    expect(await store.liveGrant({ token: renewed.token })).toMatchObject({
      attemptId: fixture.attemptId,
    });
  });

  /**
   * The previous release's check of a model grant, as it is written there
   * (`dbModelGatewayStore.liveGrant` before ADR 0367): fenced by the lease
   * the grant was issued under, and live only while that lease is.
   */
  const previousReleaseLiveGrant = (token: string) =>
    db
      .selectFrom("connection_capability_grants as grant")
      .innerJoin(
        "execution_allocations as allocation",
        "allocation.id",
        "grant.allocation_id",
      )
      .innerJoin("connections as connection", (join) =>
        join
          .onRef("connection.id", "=", "grant.connection_id")
          .onRef("connection.tenant_id", "=", "grant.tenant_id"),
      )
      .innerJoin(
        "agent_sessions as session",
        "session.id",
        "grant.agent_session_id",
      )
      .innerJoin("agent_turns as turn", (join) =>
        join
          .onRef("turn.id", "=", "grant.model_turn_id")
          .onRef("turn.session_id", "=", "grant.agent_session_id")
          .onRef("turn.active_attempt_id", "=", "grant.model_attempt_id")
          .onRef("turn.lease_token", "=", "grant.model_lease_token"),
      )
      .innerJoin("agent_turn_attempts as attempt", (join) =>
        join
          .onRef("attempt.id", "=", "grant.model_attempt_id")
          .onRef("attempt.turn_id", "=", "turn.id")
          .onRef("attempt.session_id", "=", "session.id"),
      )
      .whereRef("session.allocation_id", "=", "allocation.id")
      .where("session.status", "=", "active")
      .where("turn.status", "in", ["preparing", "running", "waiting"])
      .where("turn.cancellation_requested_at", "is", null)
      .where("turn.lease_expires_at", ">", sql<Date>`clock_timestamp()`)
      .where("attempt.status", "in", ["preparing", "running"])
      .where((eb) => eb("grant.capabilities", "@>", eb.val(["model"])))
      .where("grant.token_hash", "=", hashBearer(token))
      .where("grant.revoked_at", "is", null)
      .where("grant.expires_at", ">", new Date())
      .where("allocation.status", "=", "active")
      .select(["grant.id as id", "attempt.id as attemptId"])
      .executeTakeFirst();

  it("serves both releases during a rolling deploy: each one's grants on the other, while the lease they were issued under holds", async () => {
    const store = dbModelGatewayStore(db);
    const queue = new TurnQueue(db, new SessionLog(db));
    const fixture = await grant();
    // A process of the previous release issues a grant as it always did:
    // with the lease token, which the migrated schema still takes.
    const old = crypto.randomUUID();
    await db
      .insertInto("connection_capability_grants")
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        allocation_id: fixture.allocationId,
        agent_session_id: fixture.sessionId,
        alias: "anthropic",
        connection_id: connectionId,
        token_hash: hashBearer(old),
        capabilities: JSON.stringify(["model"]),
        model_turn_id: fixture.turnId,
        model_attempt_id: fixture.attemptId,
        model_lease_token: fixture.leaseToken,
        expires_at: new Date(Date.now() + 60_000),
        channel: "sandbox",
      })
      .execute();
    // A process of this release issues one for the same attempt.
    const fresh = await grants.issue(issueArgs(fixture));
    // Whichever process a model call lands on, either grant is served.
    for (const token of [old, fresh.token]) {
      expect(
        await previousReleaseLiveGrant(token),
        "old process",
      ).toMatchObject({ attemptId: fixture.attemptId });
      expect(await store.liveGrant({ token }), "new process").toMatchObject({
        attemptId: fixture.attemptId,
      });
    }
    // The turn changes hands. This release serves both grants on; the
    // previous one refuses both, as it refused its own after a hand-back.
    await queue.handBack({
      turnId: fixture.turnId,
      leaseToken: fixture.leaseToken,
    });
    await queue.claim({ workerId: "replica-2", sessionId: fixture.sessionId });
    for (const token of [old, fresh.token]) {
      expect(await store.liveGrant({ token }), "new process").toMatchObject({
        attemptId: fixture.attemptId,
      });
      expect(
        await previousReleaseLiveGrant(token),
        "old process",
      ).toBeUndefined();
    }
    // Until its new holder renews: that grant is under the new lease.
    const renewed = await grants.issue(issueArgs(fixture));
    expect(await previousReleaseLiveGrant(renewed.token)).toMatchObject({
      attemptId: fixture.attemptId,
    });
  });

  it("refuses a superseded attempt's grant at once, whoever holds the turn (ADR 0367)", async () => {
    const store = dbModelGatewayStore(db);
    const fixture = await grant();
    const next = crypto.randomUUID();
    // A new attempt of the same turn, under the same holder and lease.
    await db
      .updateTable("agent_turn_attempts")
      .set({ status: "superseded" })
      .where("id", "=", fixture.attemptId)
      .execute();
    await db
      .insertInto("agent_turn_attempts")
      .values({
        id: next,
        turn_id: fixture.turnId,
        session_id: fixture.sessionId,
        ordinal: 2,
        reason: "steer_restart",
        status: "running",
      })
      .execute();
    await db
      .updateTable("agent_turns")
      .set({ active_attempt_id: next })
      .where("id", "=", fixture.turnId)
      .execute();
    expect(await store.liveGrant({ token: fixture.token })).toBeUndefined();
    await expect(grants.issue(issueArgs(fixture))).rejects.toThrow(
      "live turn attempt",
    );
    const current = await grants.issue(
      issueArgs({ ...fixture, attemptId: next }),
    );
    expect(await store.liveGrant({ token: current.token })).toMatchObject({
      attemptId: next,
    });
    expect(await store.liveGrant({ token: fixture.token })).toBeUndefined();
  });

  it("ends a grant for a turn nobody came back to, and not before (ADR 0367)", async () => {
    const store = dbModelGatewayStore(db);
    const fixture = await grant();
    const unheldSince = (seconds: number) =>
      db
        .updateTable("agent_turns")
        .set({
          lease_owner: null,
          lease_expires_at: sql`now() - make_interval(secs => ${seconds})`,
        })
        .where("id", "=", fixture.turnId)
        .execute();
    await unheldSince(UNHELD_SECONDS - 30);
    expect(await store.liveGrant({ token: fixture.token })).toMatchObject({
      turnId: fixture.turnId,
    });
    await unheldSince(UNHELD_SECONDS + 30);
    expect(await store.liveGrant({ token: fixture.token })).toBeUndefined();
    // Held again, its attempt's runner has its model again: the same grant.
    const queue = new TurnQueue(db, new SessionLog(db));
    expect(
      await queue.claim({
        workerId: "replica-2",
        sessionId: fixture.sessionId,
      }),
    ).toMatchObject({ recovered: true });
    expect(await store.liveGrant({ token: fixture.token })).toMatchObject({
      turnId: fixture.turnId,
    });
  });

  it("keeps a turn as unheld as it was through a claim that could hold nothing (ADR 0367)", async () => {
    const store = dbModelGatewayStore(db);
    const queue = new TurnQueue(db, new SessionLog(db));
    const fixture = await grant();
    // Nobody has held the turn for longer than its grant lasts unheld.
    await db
      .updateTable("agent_turns")
      .set({
        lease_owner: null,
        lease_expires_at: sql`now() - make_interval(secs => ${UNHELD_SECONDS + 30})`,
      })
      .where("id", "=", fixture.turnId)
      .execute();
    expect(await store.liveGrant({ token: fixture.token })).toBeUndefined();
    // A replica claims it, finds its machine not connected (or its owner
    // unable to act), and hands it straight back, again and again.
    for (const replica of ["replica-2", "replica-3"]) {
      const claim = await queue.claim({
        workerId: replica,
        sessionId: fixture.sessionId,
      });
      if (!claim) throw new Error("The turn was not claimed");
      expect(claim.recovered).toBe(true);
      await queue.handBack({
        turnId: fixture.turnId,
        leaseToken: claim.leaseToken,
        unheldSince: claim.unheldSince,
      });
      // The claims held nothing: its model stays cut off.
      expect(
        await store.liveGrant({ token: fixture.token }),
        replica,
      ).toBeUndefined();
    }
    // It is claimable at once all the same, and a holder that keeps it has
    // its attempt's model again.
    expect(
      await queue.claim({
        workerId: "replica-4",
        sessionId: fixture.sessionId,
      }),
    ).toMatchObject({ recovered: true });
    expect(await store.liveGrant({ token: fixture.token })).toMatchObject({
      turnId: fixture.turnId,
    });
  });

  it("denies new calls as soon as cancellation, finalization or attempt replacement is persisted", async () => {
    const store = dbModelGatewayStore(db);
    for (const cause of [
      "cancel",
      "finalize",
      "attempt",
      "move",
      "capability",
    ]) {
      const fixture = await grant();
      expect(await store.liveGrant({ token: fixture.token })).toMatchObject({
        turnId: fixture.turnId,
      });
      if (cause === "move")
        await db
          .updateTable("agent_sessions")
          .set({ allocation_id: null })
          .where("id", "=", fixture.sessionId)
          .execute();
      else if (cause === "capability")
        await db
          .updateTable("connection_capability_grants")
          .set({ capabilities: JSON.stringify(["git:read"]) })
          .where("token_hash", "=", hashBearer(fixture.token))
          .execute();
      else
        await db
          .updateTable("agent_turns")
          .set({
            ...(cause === "cancel"
              ? { cancellation_requested_at: new Date() }
              : {}),
            ...(cause === "finalize" ? { status: "finalizing" } : {}),
            ...(cause === "attempt"
              ? { active_attempt_id: crypto.randomUUID() }
              : {}),
          })
          .where("id", "=", fixture.turnId)
          .execute();
      expect(
        await store.liveGrant({ token: fixture.token }),
        cause,
      ).toBeUndefined();
      if (cause !== "capability")
        await expect(grants.issue(issueArgs(fixture)), cause).rejects.toThrow(
          "live turn attempt",
        );
    }
  });

  it("never lets late renewal cleanup revoke a newer publication on the same live claim", async () => {
    const fixture = await grant();
    const first = await grants.issue(issueArgs(fixture));
    const second = await grants.issue(issueArgs(fixture));
    expect(BigInt(second.publicationRevision)).toBeGreaterThan(
      BigInt(first.publicationRevision),
    );
    await grants.revokeOthers({
      agentSessionId: fixture.sessionId,
      alias: "anthropic",
      channel: "sandbox",
      keepId: first.id,
    });
    expect(
      await dbModelGatewayStore(db).liveGrant({ token: second.token }),
    ).toMatchObject({ turnId: fixture.turnId });
    await grants.revokeOthers({
      agentSessionId: fixture.sessionId,
      alias: "anthropic",
      channel: "sandbox",
      keepId: second.id,
    });
    expect(await grants.validate({ token: first.token })).toBeNull();
    expect(
      await dbModelGatewayStore(db).liveGrant({ token: second.token }),
    ).toMatchObject({ turnId: fixture.turnId });
  });

  it("never reactivates an old bearer on a later turn, even after extension and late renewal cleanup", async () => {
    const fixture = await grant();
    const oldRenewal = await grants.issue(issueArgs(fixture));
    await db
      .updateTable("agent_turns")
      .set({ status: "completed" })
      .where("id", "=", fixture.turnId)
      .execute();
    const turnId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    await db
      .insertInto("agent_turns")
      .values({
        id: turnId,
        session_id: fixture.sessionId,
        ordinal: 2,
        status: "running",
        active_attempt_id: attemptId,
        lease_token: crypto.randomUUID(),
        lease_expires_at: new Date(Date.now() + 60_000),
        lease_owner: "replica-2",
      })
      .execute();
    await db
      .insertInto("agent_turn_attempts")
      .values({
        id: attemptId,
        turn_id: turnId,
        session_id: fixture.sessionId,
        ordinal: 1,
        status: "running",
        reason: "initial",
      })
      .execute();
    const next = await grants.issue(
      issueArgs({ ...fixture, turnId, attemptId }),
    );
    await grants.revokeOthers({
      agentSessionId: fixture.sessionId,
      alias: "anthropic",
      channel: "sandbox",
      keepId: oldRenewal.id,
    });
    await grants.extend({
      agentSessionId: fixture.sessionId,
      channel: "sandbox",
    });
    const store = dbModelGatewayStore(db);
    expect(await store.liveGrant({ token: fixture.token })).toBeUndefined();
    expect(await store.liveGrant({ token: oldRenewal.token })).toBeUndefined();
    expect(await store.liveGrant({ token: next.token })).toMatchObject({
      turnId,
    });
    await expect(grants.issue(issueArgs(fixture))).rejects.toThrow(
      "live turn attempt",
    );
    await grants.revokeOthers({
      agentSessionId: fixture.sessionId,
      alias: "anthropic",
      channel: "sandbox",
      keepId: next.id,
    });
    expect(await grants.validate({ token: oldRenewal.token })).toBeNull();
    expect(await store.liveGrant({ token: next.token })).toMatchObject({
      turnId,
    });
  });

  it("does not issue a model grant past a concurrent stop under the turn lock", async () => {
    const fixture = await grant();
    let markLocked = () => {};
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stopping = db.transaction().execute(async (trx) => {
      await trx
        .updateTable("agent_turns")
        .set({ cancellation_requested_at: new Date() })
        .where("id", "=", fixture.turnId)
        .execute();
      markLocked();
      await released;
    });
    await locked;
    const issuing = grants.issue(issueArgs(fixture));
    release();
    await stopping;
    await expect(issuing).rejects.toThrow("live turn attempt");
    expect(
      await dbModelGatewayStore(db).liveGrant({ token: fixture.token }),
    ).toBeUndefined();
  });

  it("records usage per session and turn", async () => {
    const store = dbModelGatewayStore(db);
    const { sessionId, allocationId } = await grant();
    const turnId = crypto.randomUUID();
    const record = {
      tenantId,
      projectId,
      sessionId,
      allocationId,
      connectionId,
      alias: "anthropic",
      endpoint: "v1/messages",
      model: "claude-test-1",
    };
    const usage = {
      inputTokens: 10,
      cachedInputTokens: 2,
      cacheCreationTokens: 1,
      outputTokens: 12,
      reasoningTokens: 0,
      metered: true,
    };
    await store.recordUsage({ record: { ...record, turnId }, usage });
    await store.recordUsage({ record: { ...record, turnId }, usage });
    await store.recordUsage({ record: { ...record, turnId: null }, usage });
    expect(await store.usage({ sessionId, turnId })).toEqual({
      model: "claude-test-1",
      inputTokens: 20,
      cachedInputTokens: 4,
      cacheCreationTokens: 2,
      outputTokens: 24,
      reasoningTokens: 0,
    });
    expect((await store.usage({ sessionId }))?.outputTokens).toBe(36);

    // A call still streaming is open: it counts once it settles.
    const openId = await store.openUsage({ record: { ...record, turnId } });
    expect(await store.openCalls({ sessionId, turnId })).toBe(1);
    expect(
      await store.openCalls({ sessionId, turnId: crypto.randomUUID() }),
    ).toBe(0);
    expect((await store.usage({ sessionId, turnId }))?.outputTokens).toBe(24);
    await store.recordUsage({ record: { ...record, turnId }, usage, openId });
    expect(await store.openCalls({ sessionId })).toBe(0);
    expect((await store.usage({ sessionId, turnId }))?.outputTokens).toBe(36);

    // A call whose replica died mid-stream never settles; once it is older
    // than any call streams, nothing waits for it.
    const lost = await store.openUsage({ record: { ...record, turnId } });
    expect(await store.openCalls({ sessionId })).toBe(1);
    await db
      .updateTable("model_usage")
      .set({ created_at: new Date(Date.now() - 31 * 60_000) })
      .where("id", "=", lost)
      .execute();
    expect(await store.openCalls({ sessionId })).toBe(0);
    expect(await store.openCalls({ sessionId, turnId })).toBe(0);
  });

  it("records the cost a provider reported, and nothing when it reported none (ADR 0329)", async () => {
    const store = dbModelGatewayStore(db);
    const { sessionId, allocationId, token } = await grant();
    await db
      .updateTable("agent_sessions")
      .set({ agent_id: "reviewer" })
      .where("id", "=", sessionId)
      .execute();
    expect((await store.liveGrant({ token }))?.session).toMatchObject({
      agentId: "reviewer",
    });
    const turnId = crypto.randomUUID();
    const record = {
      tenantId,
      projectId,
      sessionId,
      turnId,
      allocationId,
      connectionId,
      alias: "openrouter",
      endpoint: "chat/completions",
    };
    const usage = {
      inputTokens: 10,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 5,
      reasoningTokens: 0,
      metered: true,
    };
    await store.recordUsage({ record, usage: { ...usage, costUsd: 0.0125 } });
    const openId = await store.openUsage({ record });
    await store.recordUsage({
      record,
      usage: { ...usage, costUsd: 0.0005 },
      openId,
    });
    const rows = await db
      .selectFrom("model_usage")
      .select("cost_usd")
      .where("agent_session_id", "=", sessionId)
      .orderBy("id")
      .execute();
    expect(rows.map((row) => Number(row.cost_usd))).toEqual([0.0125, 0.0005]);
    expect((await store.usage({ sessionId, turnId }))?.costUsd).toBeCloseTo(
      0.013,
    );
    // One call without a reported cost: the turn's cost is unknown, never
    // the priced calls' sum.
    await store.recordUsage({ record, usage });
    const unpriced = await db
      .selectFrom("model_usage")
      .select("cost_usd")
      .where("agent_session_id", "=", sessionId)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(unpriced.cost_usd).toBeNull();
    const turn = await store.usage({ sessionId, turnId });
    expect(turn?.outputTokens).toBe(15);
    expect(turn).not.toHaveProperty("costUsd");
  });

  it("totals a chat and its subsessions per model, priced and unpriced (ADR 0329)", async () => {
    const store = dbModelGatewayStore(db);
    const { sessionId: root, allocationId } = await grant();
    const child = crypto.randomUUID();
    const grandchild = crypto.randomUUID();
    const stranger = crypto.randomUUID();
    for (const [id, parent] of [
      [child, root],
      [grandchild, child],
      [stranger, null],
    ] as const)
      await db
        .insertInto("agent_sessions")
        .values({
          id,
          project_id: projectId,
          external_user_id: "member-1",
          parent_session_id: parent,
        })
        .execute();
    const call = async (args: {
      sessionId: string;
      model: string;
      output: number;
      costUsd?: number;
      metered?: boolean;
    }) =>
      store.recordUsage({
        record: {
          tenantId,
          projectId,
          sessionId: args.sessionId,
          turnId: crypto.randomUUID(),
          allocationId,
          connectionId,
          alias: "openrouter",
          endpoint: "chat/completions",
        },
        usage: {
          model: args.model,
          inputTokens: 100,
          cachedInputTokens: 10,
          cacheCreationTokens: 0,
          outputTokens: args.output,
          reasoningTokens: 1,
          metered: args.metered ?? true,
          ...(args.costUsd !== undefined ? { costUsd: args.costUsd } : {}),
        },
      });
    await call({ sessionId: root, model: "opus", output: 10, costUsd: 0.5 });
    await call({ sessionId: child, model: "opus", output: 20, costUsd: 0.25 });
    // Neither priced nor metered: a stream whose usage the gateway never saw.
    await call({ sessionId: child, model: "haiku", output: 5, metered: false });
    await call({
      sessionId: grandchild,
      model: "haiku",
      output: 7,
      costUsd: 0.01,
    });
    await call({ sessionId: stranger, model: "opus", output: 999, costUsd: 9 });
    // Still streaming: not counted, but said.
    await store.openUsage({
      record: {
        tenantId,
        projectId,
        sessionId: grandchild,
        turnId: null,
        allocationId,
        connectionId,
        alias: "openrouter",
        endpoint: "chat/completions",
      },
    });

    const family = await sessionUsageTotals({
      db,
      projectId,
      sessionId: root,
      sessionIds: [root, child, grandchild],
      family: true,
    });
    expect(family).toMatchObject({
      sessionId: root,
      family: true,
      sessions: 3,
      calls: 4,
      inputTokens: 400,
      cachedInputTokens: 40,
      outputTokens: 42,
      reasoningTokens: 4,
      unpricedCalls: 1,
      unmeteredCalls: 1,
      openCalls: 1,
    });
    expect(family.costUsd).toBe(0.76);
    expect(family.models).toEqual([
      expect.objectContaining({
        model: "haiku",
        calls: 2,
        outputTokens: 12,
        costUsd: 0.01,
        unpricedCalls: 1,
        unmeteredCalls: 1,
      }),
      expect.objectContaining({
        model: "opus",
        calls: 2,
        outputTokens: 30,
        costUsd: 0.75,
        unpricedCalls: 0,
        unmeteredCalls: 0,
      }),
    ]);

    const alone = await sessionUsageTotals({
      db,
      projectId,
      sessionId: child,
      sessionIds: [child],
      family: false,
    });
    expect(alone).toMatchObject({
      calls: 2,
      costUsd: 0.25,
      unpricedCalls: 1,
      unmeteredCalls: 1,
    });
    // Costs whose floating-point sum is inexact (0.1 + 0.2) total exactly.
    const exact = crypto.randomUUID();
    await db
      .insertInto("agent_sessions")
      .values({
        id: exact,
        project_id: projectId,
        external_user_id: "member-1",
      })
      .execute();
    await call({ sessionId: exact, model: "a", output: 1, costUsd: 0.1 });
    await call({ sessionId: exact, model: "b", output: 1, costUsd: 0.2 });
    const decimal = await sessionUsageTotals({
      db,
      projectId,
      sessionId: exact,
      sessionIds: [exact],
      family: false,
    });
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(decimal.costUsd).toBe(0.3);
    expect(decimal.models.map((model) => model.costUsd)).toEqual([0.1, 0.2]);
    const none = await sessionUsageTotals({
      db,
      projectId,
      sessionId: stranger,
      sessionIds: [crypto.randomUUID()],
      family: false,
    });
    expect(none).toMatchObject({ calls: 0, costUsd: null, models: [] });
  });
});
