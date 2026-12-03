import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AccessDeniedError,
  HAND_RUN_EVENT,
  PROJECT_PRINCIPAL_ID,
} from "@catamorphic/core";
import { WORKFLOW_PACKAGE_VERSION } from "@catamorphic/workflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  announceReplica,
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "../server.js";
import { oauthAccessToken, testServerOptions } from "../test-support.js";

/**
 * Project setup on the running server (ADR 0370): the operator listener
 * serves the project API's setup routes as the setup identity, so a setup
 * step is a call and never a second server process. Each step made there
 * is read back through the API members sign in to.
 */

const SETUP_AGENT = "work-setup-agent";
const PASSWORD = "operator-setup-password";

const MANAGER_ROLE = {
  version: 1,
  name: "Manager",
  permissions: ["program:*", "automations:*", "secrets:*", "runs:*"],
  agents: ["*"],
  workflows: ["*"],
  environments: ["default"],
};

const MEMBER_ROLE = {
  version: 1,
  name: "Member",
  workflows: ["*"],
  environments: ["default"],
};

const WORKFLOWS = `import { type BoundaryContext, defineWorkflow, trigger } from "@catamorphic/workflow";

/** @displayname Audit */
export const audit = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("schedule", { cron: "0 0 1 1 *", timezone: "UTC" })],
  steps: [
    /** @displayname Note it */
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ note?: string }>) => ({
        note: input?.note ?? null,
      }),
    }),
  ],
}));

/** @displayname Sweep */
export const sweep = defineWorkflow(({ defineBoundary }) => ({
  triggers: [trigger("schedule", { cron: "0 0 1 1 *", timezone: "UTC" })],
  steps: [
    /** @displayname Note it */
    defineBoundary({
      run: async ({ input }: BoundaryContext<{ note?: string }>) => ({
        note: input?.note ?? null,
      }),
    }),
  ],
}));
`;

/** The project as published, with the Environments its manifest declares. */
const projectFiles = (environments: string[]) => ({
  ".work/project.json": JSON.stringify({
    secrets: { PACKAGES_TOKEN: { description: "Reads packages" } },
    environments: Object.fromEntries(
      environments.map((name) => [name, { workloads: ["workflow"] }]),
    ),
    defaultEnvironment: "default",
  }),
  ".work/package.json": JSON.stringify({
    name: "setup",
    private: true,
    workspaces: ["workflows"],
  }),
  ".work/workflows/package.json": JSON.stringify({
    name: "@project/workflows",
    private: true,
    type: "module",
    dependencies: { "@catamorphic/workflow": WORKFLOW_PACKAGE_VERSION },
  }),
  ".work/workflows/src/audit.ts": WORKFLOWS,
});

async function publish(message: string, environments: string[]) {
  const deployed = await server.catamorphic.core.deployment.deploy(
    SERVER_TENANT_ID,
    projectId,
    SETUP_AGENT,
    { message, files: projectFiles(environments) },
  );
  expect(deployed.status, JSON.stringify(deployed)).toBe("deployed");
}

let root: string;
let server: WorkServer;
let operatorSecret: string;
let projectId: string;
let manager: string;
let member: string;
let enablementId: string;

type Method = "GET" | "POST" | "PUT" | "DELETE";

const call = (
  app: WorkServer["app"],
  method: Method,
  url: string,
  token: string | undefined,
  body?: unknown,
) =>
  app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });

/** A call to the loopback operator listener with its credential. */
const operator = (method: Method, url: string, body?: unknown) =>
  call(server.operatorApp, method, url, operatorSecret, body);

/** A call to the API members sign in to. */
const api = (method: Method, url: string, token: string, body?: unknown) =>
  call(server.app, method, url, token, body);

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "work-operator-setup-"));
  server = await createWorkServer(
    testServerOptions({
      dataDir: path.join(root, "server"),
      publicBases: ["https://work.local:4700"],
      env: { PATH: process.env.PATH },
    }),
  );
  operatorSecret = fs
    .readFileSync(path.join(root, "server", "operator-secret"), "utf8")
    .trim();
  const project = await operator("POST", "/_work/operator/projects", {
    name: "Setup",
    roles: [
      { slug: "manager", definition: MANAGER_ROLE },
      { slug: "member", definition: MEMBER_ROLE },
    ],
    admission: {
      mode: "invitation_only",
      defaultRole: "member",
      approvedDomains: [],
    },
  });
  expect(project.statusCode, project.body).toBe(201);
  projectId = project.json().project.id;
  for (const username of ["manager", "member"]) {
    const user = await operator("POST", "/_work/operator/users", {
      username,
      name: username,
      password: PASSWORD,
      memberships: [{ projectId, roles: [username] }],
    });
    expect(user.statusCode, user.body).toBe(201);
  }
  manager = await oauthAccessToken({
    app: server.app,
    username: "manager",
    password: PASSWORD,
  });
  member = await oauthAccessToken({
    app: server.app,
    username: "member",
    password: PASSWORD,
  });
  // The project's code arrives as any publish does; setup then turns its
  // automation on.
  await publish("Automations that run on a schedule", ["default", "nightly"]);
}, 180_000);

afterAll(async () => {
  await server?.shutdown();
  if (root) {
    // Deployment snapshots in the workflow sandbox are read-only.
    const writable = (dir: string) => {
      fs.chmodSync(dir, 0o700);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }))
        if (entry.isDirectory()) writable(path.join(dir, entry.name));
    };
    writable(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("project setup on the operator listener (ADR 0370)", () => {
  it("refuses every call without the operator credential", async () => {
    const urls: Array<[Method, string]> = [
      // Served to setup.
      ["GET", "/api/projects"],
      ["GET", `/api/projects/${projectId}/secrets`],
      ["POST", `/api/projects/${projectId}/workflow-enablement-preview`],
      // Not served to setup.
      ["GET", `/api/projects/${projectId}/agent/sessions`],
      ["GET", `/api/projects/${projectId}/files`],
      // Anonymous where members reach them.
      ["POST", `/api/hooks/${projectId}/audit/a-token`],
      ["GET", `/api/public/${projectId}/a-slug`],
      ["GET", "/api/connection-authorizations/callback?state=x"],
      // A path the API does not have.
      ["GET", "/api/no-such-route"],
    ];
    for (const [method, url] of urls) {
      for (const token of [undefined, "x".repeat(43), manager]) {
        const response = await call(server.operatorApp, method, url, token);
        expect(response.statusCode, `${method} ${url}`).toBe(401);
      }
    }
  });

  it("serves only the routes that opt in, and says where the others are", async () => {
    const unserved: Array<[Method, string, unknown?]> = [
      ["GET", `/api/projects/${projectId}/agent/sessions`],
      ["POST", `/api/projects/${projectId}/agent/sessions`, { agentId: "x" }],
      ["POST", `/api/projects/${projectId}/workflows/audit/runs`, {}],
      ["POST", `/api/projects/${projectId}/triggers/schedule/fire`, {}],
      ["GET", `/api/projects/${projectId}/files`],
      ["GET", `/api/projects/${projectId}/memberships`],
      ["PUT", `/api/projects/${projectId}/secrets/TOKEN/members/me`, {}],
      ["POST", `/api/hooks/${projectId}/audit/a-token`, {}],
      ["GET", "/api/me"],
      ["GET", "/api/no-such-route"],
    ];
    for (const [method, url, body] of unserved) {
      const response = await operator(method, url, body);
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      expect(response.json()).toMatchObject({
        code: "not_served",
        error: expect.stringContaining("not served to the setup identity"),
      });
    }
    // The same call is served where members sign in.
    expect(
      (await api("GET", `/api/projects/${projectId}/files`, manager))
        .statusCode,
    ).toBe(200);

    const projects = await operator("GET", "/api/projects");
    expect(projects.statusCode).toBe(200);
    expect(
      projects.json().items.map((project: { id: string }) => project.id),
    ).toContain(projectId);
    const caches = await operator(
      "GET",
      `/api/projects/${projectId}/environment-caches`,
    );
    expect(caches.statusCode, caches.body).toBe(200);
  });

  it("sets a project secret that members then see", async () => {
    const set = await operator(
      "PUT",
      `/api/projects/${projectId}/secrets/PACKAGES_TOKEN`,
      { value: "a-registry-token" },
    );
    expect(set.statusCode, set.body).toBe(200);
    const seen = await api(
      "GET",
      `/api/projects/${projectId}/secrets`,
      manager,
    );
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "PACKAGES_TOKEN",
          shared: true,
          setBy: SETUP_AGENT,
        }),
      ]),
    );
    expect(seen.body).not.toContain("a-registry-token");
  });

  it("enables an automation for the project, never for the setup identity", async () => {
    // The owner defaults to the caller, and the setup identity is nobody.
    const asCaller = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablement-preview`,
      { workflowName: "audit" },
    );
    expect(asCaller.statusCode).toBe(403);
    expect(asCaller.json()).toMatchObject({
      code: "person_required",
      error: expect.stringContaining('"owner": { "type": "project" }'),
    });
    const request = { workflowName: "audit", owner: { type: "project" } };
    const refused = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablements`,
      { workflowName: "audit", consentDigest: "0".repeat(64) },
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe("person_required");

    const preview = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablement-preview`,
      request,
    );
    expect(preview.statusCode, preview.body).toBe(200);
    const created = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablements`,
      { ...request, consentDigest: preview.json().consentDigest },
    );
    expect(created.statusCode, created.body).toBe(201);
    enablementId = created.json().id;

    const listed = await api(
      "GET",
      `/api/projects/${projectId}/workflow-enablements`,
      manager,
    );
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toEqual([
      expect.objectContaining({
        id: enablementId,
        workflowName: "audit",
        status: "active",
        owner: { type: "project" },
      }),
    ]);
  });

  it("runs an enabled automation now as the automation, whoever asks", async () => {
    const started = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablements/${enablementId}/runs`,
      { input: { note: "by hand" } },
    );
    expect(started.statusCode, started.body).toBe(201);
    expect(started.json()).toMatchObject({
      workflowName: "audit",
      enablementId,
      owner: { type: "project" },
    });
    const byManager = await api(
      "POST",
      `/api/projects/${projectId}/workflow-enablements/${enablementId}/runs`,
      manager,
      { input: {} },
    );
    expect(byManager.statusCode, byManager.body).toBe(201);

    // Each run is the enablement's, exactly as a schedule firing's would
    // be: owned by the project, not by the setup identity or the manager.
    const runs = await server.catamorphic.core.db
      .selectFrom("workflow_runs")
      .select(["id", "external_user_id", "workflow_enablement_id"])
      .where("project_id", "=", projectId)
      .orderBy("created_at")
      .execute();
    expect(runs).toEqual([
      {
        id: started.json().runId,
        external_user_id: PROJECT_PRINCIPAL_ID,
        workflow_enablement_id: enablementId,
      },
      {
        id: byManager.json().runId,
        external_user_id: PROJECT_PRINCIPAL_ID,
        workflow_enablement_id: enablementId,
      },
    ]);

    // Setup reads the run it started, and so does a member.
    for (const read of [
      await operator("GET", `/api/runs/${started.json().runId}`),
      await api("GET", `/api/runs/${started.json().runId}`, manager),
    ]) {
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json()).toMatchObject({
        id: started.json().runId,
        workflowName: "audit",
        initiatedBy: PROJECT_PRINCIPAL_ID,
        input: { note: "by hand" },
      });
    }

    // The runs are the automation's, so who asked is on its record.
    const managerId = (await api("GET", "/api/me", manager)).json().identity
      .externalUserId;
    expect(
      await server.catamorphic.core.db
        .selectFrom("workflow_enablement_events")
        .select(["actor_external_user_id", "event_type", "metadata"])
        .where("enablement_id", "=", enablementId)
        .where("event_type", "=", HAND_RUN_EVENT)
        .orderBy("id")
        .execute(),
    ).toEqual([
      {
        actor_external_user_id: SETUP_AGENT,
        event_type: "run_requested",
        metadata: { runId: started.json().runId },
      },
      {
        actor_external_user_id: managerId,
        event_type: "run_requested",
        metadata: { runId: byManager.json().runId },
      },
    ]);

    // Run now is run this once: nothing that would act on other runs.
    for (const extra of [{ onConflict: "restart" }, { correlationKey: "x" }]) {
      const refused = await operator(
        "POST",
        `/api/projects/${projectId}/workflow-enablements/${enablementId}/runs`,
        { input: {}, ...extra },
      );
      expect(refused.statusCode, refused.body).toBe(400);
    }

    // Managing automations is what lets a member run one that is not
    // their own.
    const byMember = await api(
      "POST",
      `/api/projects/${projectId}/workflow-enablements/${enablementId}/runs`,
      member,
      { input: {} },
    );
    expect(byMember.statusCode, byMember.body).toBe(403);
    // Another project's path does not reach it.
    const elsewhere = await operator(
      "POST",
      `/api/projects/${crypto.randomUUID()}/workflow-enablements/${enablementId}/runs`,
      { input: {} },
    );
    expect(elsewhere.statusCode).toBe(404);
  });

  it("checks a suspended automation again when it is run, and resumes it once the denial is gone", async () => {
    // An automation consented to in an Environment of its own.
    const request = {
      workflowName: "sweep",
      owner: { type: "project" },
      environment: "nightly",
    };
    const preview = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablement-preview`,
      request,
    );
    expect(preview.statusCode, preview.body).toBe(200);
    const created = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablements`,
      { ...request, consentDigest: preview.json().consentDigest },
    );
    expect(created.statusCode, created.body).toBe(201);
    const sweep = `/api/projects/${projectId}/workflow-enablements/${created.json().id}`;
    const run = () => operator("POST", `${sweep}/runs`, { input: {} });
    const seen = async () => (await api("GET", sweep, manager)).json();
    expect((await run()).statusCode).toBe(201);

    // A published manifest that no longer declares its Environment is a
    // real denial: the run is refused with the typed reason, and stays
    // refused while the manifest stands.
    await publish("Drop the nightly Environment", ["default"]);
    for (const attempt of [await run(), await run()]) {
      expect(attempt.statusCode, attempt.body).toBe(409);
      expect(attempt.json()).toMatchObject({
        reason: "environment_not_found",
        error: expect.stringContaining("environment_not_found"),
      });
    }
    expect(await seen()).toMatchObject({
      status: "suspended",
      suspensionReason: "environment_not_found",
    });
    // A person's re-enable makes the same check and gets the same answer.
    const reenabled = await operator("POST", `${sweep}/reenable`);
    expect(reenabled.statusCode, reenabled.body).toBe(409);
    expect(reenabled.json().reason).toBe("environment_not_found");

    // The cause removed, running it is all it takes: no re-enable call.
    await publish("Declare the nightly Environment again", [
      "default",
      "nightly",
    ]);
    const resumed = await run();
    expect(resumed.statusCode, resumed.body).toBe(201);
    expect(await seen()).toMatchObject({
      status: "active",
      suspensionReason: null,
    });

    // Turned off by a person, it always refuses.
    expect((await operator("POST", `${sweep}/disable`)).statusCode).toBe(200);
    const off = await run();
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json().reason).toBe("disabled");
    expect(await seen()).toMatchObject({ status: "disabled" });
    // Nor does a re-enable undo that. A fresh consent turns it on again.
    const again = await operator("POST", `${sweep}/reenable`);
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().reason).toBe("disabled");
    const consent = await operator(
      "POST",
      `/api/projects/${projectId}/workflow-enablement-preview`,
      request,
    );
    const on = await operator("POST", `${sweep}/update-deployment`, {
      consentDigest: consent.json().consentDigest,
    });
    expect(on.statusCode, on.body).toBe(200);
    expect(await seen()).toMatchObject({ status: "active" });
    expect((await run()).statusCode).toBe(201);
  });

  it("checks the SDK client's enablement trigger like the route", async () => {
    const tenant = server.catamorphic.forTenant({ tenantId: SERVER_TENANT_ID });
    const reaches = [{ kind: "workflow" as const, projectId, name: "*" }];
    const start = (
      client: ReturnType<typeof tenant.forUser>,
      deliveryKey?: string,
    ) =>
      client.runs.triggerWithEnablement({
        projectId,
        workflowName: "audit",
        enablementId,
        input: {},
        ...(deliveryKey ? { deliveryKey } : {}),
      });
    const runsOf = async () =>
      (
        await server.catamorphic.core.db
          .selectFrom("workflow_runs")
          .select("id")
          .where("project_id", "=", projectId)
          .execute()
      ).length;
    const before = await runsOf();
    // Reaching the workflow is not managing the project's automations: a
    // scoped identity cannot start a run as the project.
    await expect(
      start(tenant.forUser({ externalUserId: "sdk-reader", scope: reaches })),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await runsOf()).toBe(before);

    const sdkManager = tenant.forUser({
      externalUserId: "sdk-manager",
      scope: reaches,
      projectPermissions: [{ projectId, permission: "automations:write" }],
    });
    const run = await start(sdkManager, "attempt-1");
    expect(run).toMatchObject({
      workflowName: "audit",
      workflowEnablementId: enablementId,
      initiatedBy: PROJECT_PRINCIPAL_ID,
    });
    // A caller's key starts one run, and is kept apart from the keys of
    // schedule occurrences and event deliveries.
    expect((await start(sdkManager, "attempt-1")).id).toBe(run.id);
    expect(
      await server.catamorphic.core.db
        .selectFrom("workflow_runs")
        .select("delivery_key")
        .where("id", "=", run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ delivery_key: "manual:attempt-1" });
    // An enablement of another workflow than the one named is refused.
    await expect(
      tenant
        .forUser({ externalUserId: SETUP_AGENT })
        .runs.triggerWithEnablement({
          projectId,
          workflowName: "somethingElse",
          enablementId,
          input: {},
        }),
    ).rejects.toThrow("does not match the requested workflow");
  });

  it("leaves a member's own automation to that member", async () => {
    const preview = await api(
      "POST",
      `/api/projects/${projectId}/workflow-enablement-preview`,
      member,
      { workflowName: "audit" },
    );
    expect(preview.statusCode, preview.body).toBe(200);
    const own = await api(
      "POST",
      `/api/projects/${projectId}/workflow-enablements`,
      member,
      { workflowName: "audit", consentDigest: preview.json().consentDigest },
    );
    expect(own.statusCode, own.body).toBe(201);
    const runs = `/api/projects/${projectId}/workflow-enablements/${own.json().id}/runs`;
    // It runs with the member's own authority, so neither setup nor a
    // manager starts it by hand.
    expect((await operator("POST", runs, { input: {} })).statusCode).toBe(403);
    expect((await api("POST", runs, manager, { input: {} })).statusCode).toBe(
      403,
    );
    const started = await api("POST", runs, member, { input: {} });
    expect(started.statusCode, started.body).toBe(201);
    const row = await server.catamorphic.core.db
      .selectFrom("workflow_runs")
      .select(["external_user_id", "workflow_enablement_id"])
      .where("id", "=", started.json().runId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      external_user_id: own.json().owner.externalUserId,
      workflow_enablement_id: own.json().id,
    });
    expect(row.external_user_id).not.toBe(PROJECT_PRINCIPAL_ID);
  });

  it("never runs a member's own automation from setup, even one in the setup identity's name", async () => {
    // What a setup script that built its own server left behind: an
    // automation the setup identity owns as if it were a member.
    const core = server.catamorphic.core;
    const setup = { tenantId: SERVER_TENANT_ID, externalUserId: SETUP_AGENT };
    const request = { identity: setup, projectId, workflowName: "sweep" };
    const preview = await core.workflowEnablements.preview(request);
    const left = await core.workflowEnablements.create({
      ...request,
      consentDigest: preview.consentDigest,
    });
    expect(left.owner).toEqual({ type: "member", externalUserId: SETUP_AGENT });

    const path = `/api/projects/${projectId}/workflow-enablements/${left.id}`;
    const refused = await operator("POST", `${path}/runs`, { input: {} });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toMatchObject({
      code: "person_required",
      error: expect.stringContaining("member's own"),
    });
    expect(
      await core.db
        .selectFrom("workflow_runs")
        .select("id")
        .where("workflow_enablement_id", "=", left.id)
        .execute(),
    ).toEqual([]);
    // Setup can still turn it off.
    expect((await operator("POST", `${path}/disable`)).statusCode).toBe(200);
  });
});

describe("a process on a shared database says what it is", () => {
  const announce = async (others: () => Promise<number>) => {
    const lines: string[] = [];
    await announceReplica({
      nodeId: "node.1",
      others,
      backend: "container",
      plansMachines: true,
      log: (line) => lines.push(line),
    });
    return lines;
  };

  it("names what a replica does and how many it joins", async () => {
    const [line, ...rest] = await announce(async () => 2);
    expect(rest).toEqual([]);
    expect(line).toContain("joins 2 other live server process(es)");
    expect(line).toContain("runs queued automations and chat turns");
    expect(line).toContain("starts, stops and replaces machines");
    expect(line).toContain("operator listener");
  });

  it("says nothing when it is the deployment's only server", async () => {
    expect(await announce(async () => 0)).toEqual([]);
  });

  it("carries on when the count fails", async () => {
    const lines = await announce(async () => {
      throw new Error("the database went away");
    });
    expect(lines).toEqual([
      "Could not count the other server processes on this database: the database went away",
    ]);
  });
});
