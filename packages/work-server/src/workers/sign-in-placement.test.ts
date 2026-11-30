import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EnvironmentBindingUnavailableError,
  EnvironmentIncompatibleError,
  type Identity,
  projectPrincipalIdentity,
} from "@catamorphic/core";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import { machineSignInHome } from "@catamorphic/sandbox";
import {
  cleanupTestResources,
  TestSandboxes,
} from "@catamorphic/sandbox/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { executionSettingsFromEnv } from "../execution-config.js";
import {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "../server.js";
import {
  filesHolding,
  oauthAccessToken,
  say,
  testServerOptions,
} from "../test-support.js";
import { signInOnMachine, signInRoot, signOutOnMachine } from "./sign-ins.js";
import { startWorkWorker } from "./worker-runtime.js";

const ownedSandboxes = new TestSandboxes();
const createSandbox = LocalProcessSandboxProvider.prototype.createSandbox;
const sandboxCreation = vi
  .spyOn(LocalProcessSandboxProvider.prototype, "createSandbox")
  .mockImplementation(async function (
    this: LocalProcessSandboxProvider,
    options,
  ) {
    const sandbox = await createSandbox.call(this, options);
    ownedSandboxes.record(this, sandbox.id);
    return sandbox;
  });

/**
 * Members' own sign-ins stay on the machine they were made on (ADRs 0199,
 * 0213), end to end: a member signs in to Codex on workers with Codex's own
 * login (a stand-in that writes its credentials file), and a chat on the
 * `codex` agent runs the CLI (a stand-in speaking enough of the app-server
 * protocol) in its sandbox there, with `CODEX_HOME` at that member's home
 * on the machine and no gateway. The chat places only on a machine of the
 * owner's own that reports their sign-in, its sandbox sees that one home
 * and no other, only the owner's own messages run on it, and nothing of it
 * ever reaches the control plane. Claude Code signs in the same way with
 * its own login (ADR 0342), which waits for the code the member pastes.
 */

/** What a member pastes from the Claude sign-in page: this run's alone. */
const CLAUDE_CODE = `pasted-${crypto.randomUUID()}#state`;

const SECRET_ENV = `API_TOKEN=personal-${crypto.randomUUID()}\n`;
const TOKENS = {
  alice: `codex-access-alice-${crypto.randomUUID()}`,
  aliceSecondBox: `codex-access-alice2-${crypto.randomUUID()}`,
  aliceFromApp: `codex-access-alice-app-${crypto.randomUUID()}`,
  aliceClaude: `claude-access-alice-${crypto.randomUUID()}`,
  bob: `codex-access-bob-${crypto.randomUUID()}`,
};
const PASSWORD = "correct horse battery staple";

const ENGINEER_ROLE = {
  version: 1,
  name: "Engineer",
  permissions: ["program:*"],
  agents: ["*"],
  workflows: ["*"],
  apps: ["*"],
  environments: ["*"],
  documents: [{ path: "store/**", access: "write" }],
};

let root: string;
let server: WorkServer;
let base: string;
let projectId: string;
const users: Record<"alice" | "bob", string> = { alice: "", bob: "" };
const workers: Array<Awaited<ReturnType<typeof startWorkWorker>>> = [];
const workerDirs: Record<string, string> = {};

async function waitFor(
  check: () => Promise<boolean>,
  what: string,
  timeoutMs = 30_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const credentials = (token: string) =>
  JSON.stringify({ tokens: { access_token: token } });

/**
 * `work worker sign-in codex --member <id>` on a worker: Codex's own
 * login, here a stand-in that writes the file the real one writes.
 */
function signIn(input: { worker: string; member: string; token: string }) {
  const { exitCode } = signInOnMachine({
    dataDir: workerDirs[input.worker] ?? "",
    harness: "codex",
    member: input.member,
    spawn: (_command, _args, options) => {
      fs.writeFileSync(
        path.join(options.env.CODEX_HOME ?? "", "auth.json"),
        credentials(input.token),
        { mode: 0o600 },
      );
      return { status: 0, error: undefined };
    },
  });
  expect(exitCode).toBe(0);
}

/**
 * A sign-in someone else left on a machine, as one that changed hands
 * might hold: a machine never takes a second person's login (ADR 0213).
 */
function leftBehind(input: { worker: string; member: string; token: string }) {
  const home = machineSignInHome({
    root: signInRoot(workerDirs[input.worker] ?? ""),
    harness: "codex",
    member: input.member,
  });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "auth.json"), credentials(input.token), {
    mode: 0o600,
  });
}

const operatorSecret = () =>
  fs
    .readFileSync(path.join(root, "control-plane", "operator-secret"), "utf8")
    .trim();

async function operator(url: string, body: unknown) {
  return server.operatorApp.inject({
    method: "POST",
    url,
    headers: {
      authorization: `Bearer ${operatorSecret()}`,
      "content-type": "application/json",
    },
    payload: JSON.stringify(body),
  });
}

async function memberIdentity(who: "alice" | "bob"): Promise<Identity> {
  const identity = await server.catamorphic.core.memberships.identityForUser({
    tenantId: SERVER_TENANT_ID,
    externalUserId: users[who],
  });
  if (!identity) throw new Error(`${who} is not a member`);
  return identity;
}

const sessions = () => {
  const service = server.catamorphic.core.agentSessions;
  if (!service) throw new Error("Agent sessions are unavailable");
  return service;
};

/** What a machine reports to placement: its offer's capabilities. */
async function reported(worker: string): Promise<string[]> {
  const node = await server.catamorphic.core.db
    .selectFrom("worker_nodes")
    .select("descriptor")
    .where("id", "=", `worker.${worker}`)
    .executeTakeFirst();
  const descriptor: unknown = node?.descriptor;
  return typeof descriptor === "object" &&
    descriptor !== null &&
    "capabilities" in descriptor &&
    Array.isArray(descriptor.capabilities)
    ? descriptor.capabilities.filter(
        (capability): capability is string => typeof capability === "string",
      )
    : [];
}

async function enroll(input: {
  name: string;
  labels: Record<string, string>;
  /** Whom it is for; left out, anyone. */
  for?: readonly unknown[];
  trusted?: boolean;
  /** The operator accepted personal credentials on its processes. */
  accept?: boolean;
  bin: string;
}) {
  const enrollment = await operator("/_work/operator/workers", {
    name: input.name,
    labels: input.labels,
    ...(input.for ? { for: input.for } : {}),
    ...(input.trusted ? { trusted: true } : {}),
  });
  expect(enrollment.statusCode).toBe(201);
  const dataDir = path.join(root, input.name);
  workerDirs[input.name] = dataDir;
  workers.push(
    await startWorkWorker({
      controlPlaneUrl: base,
      dataDir,
      enrollmentCode: enrollment.json().code,
      execution: executionSettingsFromEnv({
        WORK_SANDBOX: "local-process",
        PATH: `${input.bin}${path.delimiter}${process.env.PATH ?? ""}`,
        WORK_MAX_WORKSPACES: "4",
        ...(input.accept ? { WORK_PERSONAL_CREDENTIALS: "accept" } : {}),
      }),
    }),
  );
  await waitFor(async () => {
    const machines = (
      await server.operatorApp.inject({
        method: "GET",
        url: "/_work/operator/machines",
        headers: { authorization: `Bearer ${operatorSecret()}` },
      })
    ).json();
    return machines.machines.some(
      (machine: { id: string; available: boolean }) =>
        machine.id === `worker.${input.name}` && machine.available,
    );
  }, `worker ${input.name} to connect`);
}

/** A turn that someone else delivered, once it settled. */
async function settledTurn(turnId: string) {
  await waitFor(async () => {
    const turn = await server.catamorphic.core.db
      .selectFrom("agent_turns")
      .select("status")
      .where("id", "=", turnId)
      .executeTakeFirstOrThrow();
    return ["completed", "failed", "interrupted"].includes(turn.status);
  }, "the delivered turn to settle");
  return server.catamorphic.core.db
    .selectFrom("agent_turns")
    .select(["status", "error"])
    .where("id", "=", turnId)
    .executeTakeFirstOrThrow();
}

beforeAll(async () => {
  // What the stand-in Claude login accepts and issues, in the environment
  // the workers start with: a login runs in its machine's own.
  process.env.FAKE_CLAUDE_LOGIN_CODE = CLAUDE_CODE;
  process.env.FAKE_CLAUDE_ACCESS_TOKEN = TOKENS.aliceClaude;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "work-sign-in-"));
  // The "image": the workers' sandboxes find `codex` on their PATH.
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.copyFileSync(
    path.join(import.meta.dirname, "fake-codex-cli.ts"),
    path.join(bin, "codex"),
  );
  fs.chmodSync(path.join(bin, "codex"), 0o755);
  fs.copyFileSync(
    path.join(import.meta.dirname, "fake-claude-cli.ts"),
    path.join(bin, "claude"),
  );
  fs.chmodSync(path.join(bin, "claude"), 0o755);

  server = await createWorkServer(
    testServerOptions({
      dataDir: path.join(root, "control-plane"),
      env: {
        WORK_FAKE_AGENT: "1",
        WORK_CONTROL_PLANE_WORKLOADS: "workflow",
        PATH: process.env.PATH,
      },
    }),
  );
  // Bind the real listener before publishing its address. Probing and then
  // releasing a port lets a parallel suite claim it while this server boots.
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const address = server.app.server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  base = `http://127.0.0.1:${address.port}`;

  const project = await operator("/_work/operator/projects", {
    name: "sign-ins",
    roles: [{ slug: "engineer", definition: ENGINEER_ROLE }],
    admission: {
      mode: "invitation_only",
      defaultRole: "engineer",
      approvedDomains: [],
    },
  });
  expect(project.statusCode).toBe(201);
  projectId = project.json().project.id;
  for (const who of ["alice", "bob"] as const) {
    const user = await operator("/_work/operator/users", {
      username: who,
      name: who,
      email: `${who}@example.test`,
      password: PASSWORD,
      memberships: [{ projectId, roles: ["engineer"] }],
    });
    expect(user.statusCode).toBe(201);
    users[who] = user.json().user.id;
  }
  await server.catamorphic.core.deployment.deploy(
    SERVER_TENANT_ID,
    projectId,
    "operator",
    {
      message: "Environments for members' own sign-ins",
      files: {
        ".work/project.json": JSON.stringify({
          environments: {
            mine: {
              pool: { pool: "alice" },
              workloads: ["agent"],
              personalCredentials: true,
            },
            mine2: {
              pool: { pool: "alice2" },
              workloads: ["agent"],
              personalCredentials: true,
            },
            shared: {
              pool: { pool: "shared" },
              workloads: ["agent"],
              personalCredentials: true,
            },
            plain: { pool: { pool: "alice" }, workloads: ["agent"] },
          },
          defaultEnvironment: "plain",
        }),
      },
    },
  );

  // Alice's own machines, and a shared one whose people trust each other
  // and whose operator accepted personal credentials there. On her first
  // machine Alice signed in, and Bob's sign-in from before was left on it.
  for (const [name, labels, principals, trusted] of [
    // An operator names a person by the email they sign in with.
    ["alice-box", { pool: "alice" }, [{ email: "alice@example.test" }]],
    ["alice-box-2", { pool: "alice2" }, [{ user: users.alice }]],
    ["shared-box", { pool: "shared" }, undefined, true],
  ] as const) {
    workerDirs[name] = path.join(root, name);
    if (name !== "alice-box-2")
      signIn({ worker: name, member: users.alice, token: TOKENS.alice });
    if (name === "alice-box")
      leftBehind({ worker: name, member: users.bob, token: TOKENS.bob });
    await enroll({
      name,
      labels,
      ...(principals ? { for: principals } : {}),
      bin,
      ...(trusted ? { trusted, accept: true } : {}),
    });
  }
}, 180_000);

afterAll(async () => {
  try {
    await cleanupTestResources(
      [
        ...workers.map((running) => () => running.stop()),
        () => ownedSandboxes.cleanup(),
        () => server?.shutdown(),
      ],
      () => fs.rmSync(root, { recursive: true, force: true }),
    );
  } finally {
    sandboxCreation.mockRestore();
    delete process.env.FAKE_CLAUDE_LOGIN_CODE;
    delete process.env.FAKE_CLAUDE_ACCESS_TOKEN;
  }
}, 120_000);

describe("members' own sign-ins on the machine (ADRs 0199, 0213, 0342)", () => {
  let sessionId = "";
  const agentId = () => `project:${projectId}:codex`;
  /**
   * What a sign-in from the app names (ADR 0363): the Environment that
   * runs on the machine in its URL.
   */
  const signInBody = (url: string) => ({
    project: projectId,
    environment:
      {
        "worker.alice-box": "mine",
        "worker.alice-box-2": "mine2",
        "worker.shared-box": "shared",
      }[url.split("/")[1] ?? ""] ?? "mine",
  });
  // One sign-in to the server each: its rate limit counts them.
  let tokens: Promise<{ alice: string; bob: string }> | undefined;
  const appToken = (username: "alice" | "bob") =>
    oauthAccessToken({ app: server.app, username, password: PASSWORD });
  const appTokens = (): Promise<{ alice: string; bob: string }> => {
    tokens ??= (async () => {
      const [alice, bob] = await Promise.all([
        appToken("alice"),
        appToken("bob"),
      ]);
      return { alice, bob };
    })();
    return tokens;
  };

  it("a machine reports who is signed in, never a value", async () => {
    expect(await reported("alice-box")).toEqual(
      expect.arrayContaining([
        "sign-ins",
        `sign-in:codex:${users.alice}`,
        `sign-in:codex:${users.bob}`,
      ]),
    );
    expect(await reported("alice-box-2")).toContain("sign-ins");
    expect(
      (await reported("alice-box-2")).some((entry) =>
        entry.startsWith("sign-in:"),
      ),
    ).toBe(false);
    const nodes = await server.catamorphic.core.db
      .selectFrom("worker_nodes")
      .selectAll()
      .execute();
    for (const token of Object.values(TOKENS))
      expect(JSON.stringify(nodes)).not.toContain(token);
  });

  it("runs Codex on the owner's own sign-in, from that machine's disk", async () => {
    const alice = await memberIdentity("alice");
    const catalog = await sessions().catalog({ identity: alice, projectId });
    const codex = catalog.items.find((item) => item.id === agentId());
    expect(codex).toMatchObject({ name: "Codex", available: true });
    // Claude Code is offered beside it, on her own Claude sign-in.
    expect(
      catalog.items.find(
        (item) => item.id === `project:${projectId}:claude-code`,
      ),
    ).toMatchObject({ name: "Claude Code" });
    // Her listed files still reach her own chats (ADR 0184).
    await server.catamorphic.core.personalEnvironments.replace({
      identity: alice,
      projectId,
      input: {
        files: [
          { path: ".env", content: Buffer.from(SECRET_ENV).toString("base64") },
        ],
      },
    });

    const session = await sessions().create(alice, projectId, {
      agentId: agentId(),
      environment: "mine",
    });
    sessionId = session.id;
    const report = await say({
      sessions: sessions(),
      identity: alice,
      projectId,
      sessionId,
      text: "report",
    });
    expect(JSON.parse(report.content)).toEqual({
      codexHome: true,
      signedIn: true,
      accessTokenSha256: sha256(TOKENS.alice),
      apiKey: null,
    });

    // The sandbox sees her home on this machine and no one else's.
    const home = machineSignInHome({
      root: signInRoot(workerDirs["alice-box"] ?? ""),
      harness: "codex",
      member: users.alice,
    });
    const seen = await say({
      sessions: sessions(),
      identity: alice,
      projectId,
      sessionId,
      text: 'run: readlink "$CODEX_HOME" && ls -A "$(dirname "$CODEX_HOME")" && grep -c API_TOKEN .env',
    });
    expect(seen.content).toBe(`Done: ${home}\ncodex\n1\n`);
    expect(seen.content).not.toContain(users.bob);

    // Nothing of a sign-in leaves the machine: not the control plane's
    // disk or database, not an operation forwarded to the worker.
    const controlPlane = path.join(root, "control-plane");
    for (const token of Object.values(TOKENS))
      expect(filesHolding(controlPlane, token)).toEqual([]);
    const forwarded = await server.catamorphic.core.db
      .selectFrom("remote_operations")
      .select(["operation", "response"])
      .execute();
    expect(JSON.stringify(forwarded)).not.toContain(TOKENS.alice);
    // The sign-in stays where she made it, unchanged.
    expect(filesHolding(workerDirs["alice-box"] ?? "", TOKENS.alice)).toEqual([
      path.join(home, "auth.json"),
    ]);
  }, 120_000);

  it("places a chat only on a machine that reports its owner's sign-in", async () => {
    const alice = await memberIdentity("alice");
    const refused = await sessions()
      .create(alice, projectId, { agentId: agentId(), environment: "mine2" })
      .catch((error: unknown) => error);
    // No machine of that Environment reports her sign-in.
    expect(refused).toBeInstanceOf(EnvironmentBindingUnavailableError);

    // She signs in on that machine too; it reports it within seconds.
    signIn({
      worker: "alice-box-2",
      member: users.alice,
      token: TOKENS.aliceSecondBox,
    });
    await waitFor(
      async () =>
        (await reported("alice-box-2")).includes(
          `sign-in:codex:${users.alice}`,
        ),
      "the machine to report the new sign-in",
    );
    const session = await sessions().create(alice, projectId, {
      agentId: agentId(),
      environment: "mine2",
    });
    const report = await say({
      sessions: sessions(),
      identity: alice,
      projectId,
      sessionId: session.id,
      text: "report",
    });
    // That machine's own sign-in: each machine keeps its own.
    expect(JSON.parse(report.content)).toMatchObject({
      accessTokenSha256: sha256(TOKENS.aliceSecondBox),
    });

    // Signed out there, the chat's next turn is refused with the fix.
    expect(
      signOutOnMachine({
        dataDir: workerDirs["alice-box-2"] ?? "",
        harness: "codex",
        member: users.alice,
      }),
    ).toBe(true);
    await waitFor(
      async () =>
        !(await reported("alice-box-2")).includes(
          `sign-in:codex:${users.alice}`,
        ),
      "the machine to stop reporting the sign-in",
    );
    const after = await say({
      sessions: sessions(),
      identity: alice,
      projectId,
      sessionId: session.id,
      text: "report",
    });
    // Every turn is admitted again: this one finds no machine for her.
    expect(after.turn.status).toBe("failed");
    expect(after.content).toContain("No machine for Environment 'mine2'");
  }, 120_000);

  it("signs a member in to Codex from the app, on a machine of their own", async () => {
    const { alice, bob } = await appTokens();
    const call = (method: "GET" | "POST" | "DELETE", url: string, as = alice) =>
      server.app.inject({
        method,
        url: `/api/work/me/machines${url}`,
        headers: { authorization: `Bearer ${as}` },
        ...(method === "POST" && url.endsWith("/sign-in")
          ? { payload: signInBody(url) }
          : {}),
      });
    const machines = async (as = alice) =>
      Object.fromEntries(
        (await call("GET", "", as))
          .json()
          .machines.map(
            (machine: { id: string; signIns: { codex: string } }) => [
              machine.id,
              machine.signIns.codex,
            ],
          ),
      );

    // Her own machines, never the one she shares; Bob has none.
    expect(await machines()).toEqual({
      "worker.alice-box": "signed-in",
      "worker.alice-box-2": "signed-out",
    });
    expect(await machines(bob)).toEqual({});
    expect((await call("GET", "", "not-a-token")).statusCode).toBe(401);
    expect(
      (await call("POST", "/worker.shared-box/codex/sign-in")).statusCode,
    ).toBe(403);
    expect(
      (await call("POST", "/worker.alice-box-2/codex/sign-in", bob)).statusCode,
    ).toBe(403);
    // A machine holding someone else's sign-in takes no second one.
    const held = await call("POST", "/worker.alice-box/codex/sign-in");
    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({
      code: "sign_in_refused",
      error: expect.stringContaining("Another person's sign-in"),
    });

    // Her machine runs Codex's device-code login and hands back its code.
    const started = await call("POST", "/worker.alice-box-2/codex/sign-in");
    expect(started.statusCode).toBe(201);
    expect(started.json()).toMatchObject({
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "TEST-12345",
    });
    const attempt = `/worker.alice-box-2/codex/sign-in/${started.json().attempt}`;
    expect((await call("GET", attempt)).json()).toEqual({ state: "waiting" });
    expect((await call("GET", attempt, bob)).statusCode).toBe(403);
    // The code crossed the control plane sealed, never in the clear.
    const forwarded = await server.catamorphic.core.db
      .selectFrom("remote_operations")
      .select(["operation", "response"])
      .execute();
    expect(JSON.stringify(forwarded)).not.toContain("TEST-12345");

    // She approves in her browser; the token is issued to that machine.
    const approve = path.join(
      signInRoot(workerDirs["alice-box-2"] ?? ""),
      "approve",
    );
    fs.writeFileSync(approve, TOKENS.aliceFromApp);
    await waitFor(
      async () => (await call("GET", attempt)).json().state === "signed-in",
      "the sign-in to complete",
    );
    fs.rmSync(approve);
    // Signed in means placement already sees it: a chat can start now.
    expect(await reported("alice-box-2")).toContain(
      `sign-in:codex:${users.alice}`,
    );
    expect((await machines())["worker.alice-box-2"]).toBe("signed-in");
    expect(filesHolding(root, TOKENS.aliceFromApp)).toEqual([
      path.join(
        machineSignInHome({
          root: signInRoot(workerDirs["alice-box-2"] ?? ""),
          harness: "codex",
          member: users.alice,
        }),
        "auth.json",
      ),
    ]);

    // Her chat there runs on it.
    const identity = await memberIdentity("alice");
    const session = await sessions().create(identity, projectId, {
      agentId: agentId(),
      environment: "mine2",
    });
    const report = await say({
      sessions: sessions(),
      identity,
      projectId,
      sessionId: session.id,
      text: "report",
    });
    expect(JSON.parse(report.content)).toMatchObject({
      accessTokenSha256: sha256(TOKENS.aliceFromApp),
    });

    // And she signs out from the app.
    expect((await call("DELETE", "/worker.alice-box-2/codex")).json()).toEqual({
      signedOut: true,
    });
    await waitFor(
      async () => (await machines())["worker.alice-box-2"] === "signed-out",
      "the machine to stop reporting the sign-in",
    );
  }, 120_000);

  it("signs a member in to Claude Code from the app, with the code her browser gave her", async () => {
    const { alice, bob } = await appTokens();
    const call = (
      method: "GET" | "POST" | "DELETE",
      url: string,
      options: { as?: string; body?: unknown } = {},
    ) =>
      server.app.inject({
        method,
        url: `/api/work/me/machines${url}`,
        headers: {
          authorization: `Bearer ${options.as ?? alice}`,
          ...(options.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(options.body !== undefined
          ? { payload: JSON.stringify(options.body) }
          : method === "POST" && url.endsWith("/sign-in")
            ? { payload: signInBody(url) }
            : {}),
      });
    const claudeState = async (machine: string) =>
      (await call("GET", ""))
        .json()
        .machines.find((entry: { id: string }) => entry.id === machine)
        ?.signIns["claude-code"];
    const box = "/worker.alice-box-2/claude-code";

    expect(await claudeState("worker.alice-box-2")).toBe("signed-out");
    // Never a shared machine, someone else's, or one holding another's.
    expect(
      (await call("POST", "/worker.shared-box/claude-code/sign-in")).statusCode,
    ).toBe(403);
    expect((await call("POST", `${box}/sign-in`, { as: bob })).statusCode).toBe(
      403,
    );
    const held = await call("POST", "/worker.alice-box/claude-code/sign-in");
    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({ code: "sign_in_refused" });

    // Her machine runs Claude Code's own login and hands back its link.
    const logs: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        }),
    );
    let attempt = "";
    try {
      const started = await call("POST", `${box}/sign-in`);
      expect(started.statusCode).toBe(201);
      expect(started.json()).toMatchObject({ expects: "code" });
      expect(started.json()).not.toHaveProperty("userCode");
      expect(new URL(started.json().verificationUrl).hostname).toBe(
        "claude.com",
      );
      attempt = `${box}/sign-in/${started.json().attempt}`;
      expect((await call("GET", attempt)).json()).toEqual({ state: "waiting" });

      // She approves in her browser and pastes the code it gave her. It
      // travels sealed to her machine, and no answer repeats it.
      expect(
        (
          await call("POST", `${attempt}/input`, {
            as: bob,
            body: { text: CLAUDE_CODE },
          })
        ).statusCode,
      ).toBe(403);
      const pasted = await call("POST", `${attempt}/input`, {
        body: { text: CLAUDE_CODE },
      });
      expect(pasted.statusCode).toBe(200);
      expect(pasted.body).not.toContain(CLAUDE_CODE);
      await waitFor(
        async () => (await call("GET", attempt)).json().state === "signed-in",
        "the Claude Code sign-in to complete",
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // The code rests nowhere on the control plane: not in an operation or
    // its receipt, not on its disk, not in a log line.
    const forwarded = await server.catamorphic.core.db
      .selectFrom("remote_operations")
      .select(["operation", "response", "error"])
      .execute();
    expect(JSON.stringify(forwarded)).not.toContain(CLAUDE_CODE);
    expect(JSON.stringify(logs)).not.toContain(CLAUDE_CODE);
    expect(filesHolding(root, CLAUDE_CODE)).toEqual([]);

    // Signed in means placement already sees it, beside nothing of Codex's.
    expect(await reported("alice-box-2")).toContain(
      `sign-in:claude-code:${users.alice}`,
    );
    expect(await claudeState("worker.alice-box-2")).toBe("signed-in");
    const home = machineSignInHome({
      root: signInRoot(workerDirs["alice-box-2"] ?? ""),
      harness: "claude-code",
      member: users.alice,
    });
    // The token was issued to that machine and is nowhere else.
    expect(filesHolding(root, TOKENS.aliceClaude)).toEqual([
      path.join(home, ".credentials.json"),
    ]);

    // Her chat there runs Claude Code on it: her own sign-in, no gateway,
    // no key, no key helper.
    const identity = await memberIdentity("alice");
    const agent = `project:${projectId}:claude-code`;
    const session = await sessions().create(identity, projectId, {
      agentId: agent,
      environment: "mine2",
    });
    const report = await say({
      sessions: sessions(),
      identity,
      projectId,
      sessionId: session.id,
      text: "report",
    });
    expect(JSON.parse(report.content)).toMatchObject({
      configDir: true,
      credentials: true,
      accessTokenSha256: sha256(TOKENS.aliceClaude),
      refreshToken: true,
      baseUrl: null,
      apiKey: null,
      apiKeyHelper: false,
    });
    // The sandbox sees her home on this machine, and the CLI can write
    // there, as its own token refresh does. A resumed thread's CLI runs in
    // a home the SDK made for it, so the sign-in's store is the one named
    // (ADR 0275).
    const seen = await say({
      sessions: sessions(),
      identity,
      projectId,
      sessionId: session.id,
      text: 'run: readlink "$CLAUDE_SECURESTORAGE_CONFIG_DIR" && ls -A "$(dirname "$CLAUDE_SECURESTORAGE_CONFIG_DIR")" && printf refreshed > "$CLAUDE_SECURESTORAGE_CONFIG_DIR/refreshed" && printf "%s|%s" "$(printenv ANTHROPIC_BASE_URL || echo none)" "$(printenv ANTHROPIC_API_KEY || echo none)"',
    });
    expect(seen.content).toBe(`Done: ${home}\nclaude-code\nnone|none`);
    expect(fs.readFileSync(path.join(home, "refreshed"), "utf8")).toBe(
      "refreshed",
    );
    // Nothing of the sign-in reached the control plane.
    expect(
      filesHolding(path.join(root, "control-plane"), TOKENS.aliceClaude),
    ).toEqual([]);
    const operations = await server.catamorphic.core.db
      .selectFrom("remote_operations")
      .select(["operation", "response", "error"])
      .execute();
    expect(JSON.stringify(operations)).not.toContain(TOKENS.aliceClaude);

    // A chat on a machine without her Claude sign-in does not start.
    const elsewhere = await sessions()
      .create(identity, projectId, { agentId: agent, environment: "mine" })
      .catch((error: unknown) => error);
    expect(elsewhere).toBeInstanceOf(EnvironmentBindingUnavailableError);

    // And she signs out from the app.
    expect((await call("DELETE", box)).json()).toEqual({ signedOut: true });
    await waitFor(
      async () => (await claudeState("worker.alice-box-2")) === "signed-out",
      "the machine to stop reporting the sign-in",
    );
    expect(fs.existsSync(home)).toBe(false);
  }, 180_000);

  it("runs only the owner's own messages on their sign-in", async () => {
    const alice = await memberIdentity("alice");
    // An administrator's message (the host's root identity) is refused.
    const admin: Identity = {
      tenantId: SERVER_TENANT_ID,
      externalUserId: `admin-${crypto.randomUUID()}`,
    };
    const delivered = await sessions().deliver(admin, projectId, sessionId, {
      content: "report",
      author: { kind: "user", externalUserId: admin.externalUserId },
      mode: "queue",
    });
    if (!delivered.turnId) throw new Error("The delivery started no turn");
    const refused = await settledTurn(delivered.turnId);
    expect(refused.status).toBe("failed");
    expect(JSON.stringify(refused.error)).toContain(
      "This chat runs on its owner's own Codex sign-in, so only they can send it messages.",
    );

    // So is an automation's delivery into her chat, even on her behalf.
    const runId = crypto.randomUUID();
    await server.catamorphic.core.db
      .insertInto("workflow_runs")
      .values({
        id: runId,
        project_id: projectId,
        workflow_name: "nudge",
        provenance: {},
        status: "running",
        environment_name: "mine",
      })
      .execute();
    const turnsBefore = await server.catamorphic.core.db
      .selectFrom("agent_turns")
      .select("id")
      .where("session_id", "=", sessionId)
      .execute();
    await server.catamorphic.core.capabilities.call(
      "catamorphic.sessions",
      "deliver",
      {
        caller: alice,
        projectId,
        runId,
        workflowName: "nudge",
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 300_000).toISOString(),
      },
      {
        sessionId,
        content: "report",
        mode: "queue",
        idempotencyKey: crypto.randomUUID(),
      },
    );
    const automated = (
      await server.catamorphic.core.db
        .selectFrom("agent_turns")
        .select("id")
        .where("session_id", "=", sessionId)
        .where(
          "id",
          "not in",
          turnsBefore.map((turn) => turn.id),
        )
        .execute()
    )[0];
    if (!automated) throw new Error("The automation started no turn");
    const automation = await settledTurn(automated.id);
    expect(automation.status).toBe("failed");
    expect(JSON.stringify(automation.error)).toContain(
      "only they can send it messages",
    );

    // Her own next message runs on it again.
    const again = await say({
      sessions: sessions(),
      identity: alice,
      projectId,
      sessionId,
      text: "report",
    });
    expect(JSON.parse(again.content)).toMatchObject({
      accessTokenSha256: sha256(TOKENS.alice),
    });
  }, 120_000);

  it("refuses Environments that do not allow it, or a machine of several people", async () => {
    const alice = await memberIdentity("alice");
    const plain = await sessions()
      .create(alice, projectId, { agentId: agentId(), environment: "plain" })
      .catch((error: unknown) => error);
    expect(plain).toBeInstanceOf(EnvironmentIncompatibleError);
    expect(String(plain)).toContain(
      `does not allow personal credentials. Add "personalCredentials": true`,
    );
    const shared = await sessions()
      .create(alice, projectId, { agentId: agentId(), environment: "shared" })
      .catch((error: unknown) => error);
    // Its processes may hold her credentials, but its one address would
    // show OpenAI several people's accounts.
    expect(shared).toBeInstanceOf(EnvironmentIncompatibleError);
    expect(String(shared)).toContain(
      "Your Codex sign-in runs only on a machine of your own",
    );
  }, 60_000);

  it("refuses a project chat a member's sign-in", async () => {
    const principal = projectPrincipalIdentity({
      tenantId: SERVER_TENANT_ID,
      projectId,
      environment: "mine",
    });
    const refused = await sessions()
      .create(principal, projectId, {
        agentId: agentId(),
        environment: "mine",
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(String(refused)).toMatch(
      /only a member's own chats|own chats|No machine for Environment/,
    );
  }, 60_000);
});
