import { describe, expect, it } from "vitest";
import {
  sandboxCapabilitiesFor,
  separateAgentResources,
} from "../services/execution-environments-service.js";
import { parseProjectEnvironmentPolicy } from "../services/project-environments-service.js";

describe("project Environment policy", () => {
  it("defaults a manifest without Environments to one that selects nothing", () => {
    expect(parseProjectEnvironmentPolicy({ name: "legacy-project" })).toEqual({
      defaultEnvironment: "default",
      environments: {
        default: {
          description: "Run where this host places work",
          workloads: ["agent", "workflow"],
        },
      },
      entries: [
        {
          name: "default",
          definition: {
            description: "Run where this host places work",
            workloads: ["agent", "workflow"],
          },
        },
      ],
      secrets: {},
    });
  });

  it("parses pools, member devices, and per-Environment requirements", () => {
    expect(
      parseProjectEnvironmentPolicy({
        environments: {
          default: {
            description: "Anywhere",
            workloads: ["agent", "workflow"],
          },
          gpu: {
            workloads: ["agent"],
            pool: { class: "gpu" },
            strict: true,
            requirements: {
              trust: "managed",
              isolation: "sandbox",
              capabilities: ["network.egress"],
              resources: { memoryMb: 8192 },
            },
          },
          mine: { workloads: ["agent"], device: "member" },
        },
        defaultEnvironment: "default",
      }),
    ).toMatchObject({
      defaultEnvironment: "default",
      environments: {
        default: { workloads: ["agent", "workflow"] },
        gpu: {
          pool: { class: "gpu" },
          strict: true,
          requirements: {
            trust: "managed",
            isolation: "sandbox",
            resources: { memoryMb: 8192 },
          },
        },
        mine: { device: "member" },
      },
    });
  });

  it.each([
    [
      "invalid name",
      { environments: { "not allowed": { workloads: ["agent"] } } },
      "Invalid Environment name",
    ],
    [
      "a retired binding",
      { environments: { local: { binding: "local", workloads: ["agent"] } } },
      "binding",
    ],
    [
      "a device and a pool",
      {
        environments: {
          both: { workloads: ["agent"], device: "member", pool: { a: "b" } },
        },
      },
      "not both",
    ],
    [
      "an invalid label name",
      {
        environments: { x: { workloads: ["agent"], pool: { "Big Key": "v" } } },
      },
      "pool",
    ],
    [
      "unsupported workload",
      { environments: { local: { workloads: ["container"] } } },
      "expected one of",
    ],
  ])("reports %s without hiding other entries", (_name, manifest, message) => {
    const parsed = parseProjectEnvironmentPolicy(manifest);
    expect(parsed.entries[0]?.invalid?.error).toContain(message);
  });

  it("parses personalCredentials; the implicit default does not allow them (ADR 0184)", () => {
    const policy = parseProjectEnvironmentPolicy({
      environments: {
        dev: { workloads: ["agent"], personalCredentials: true },
        bad: { workloads: ["agent"], personalCredentials: "yes" },
      },
    });
    expect(policy.environments.dev?.personalCredentials).toBe(true);
    expect(
      policy.entries.find((entry) => entry.name === "bad")?.invalid,
    ).toBeDefined();
    expect(
      parseProjectEnvironmentPolicy({}).environments.default
        ?.personalCredentials,
    ).toBeUndefined();
  });

  it("rejects a malformed Environments container", () => {
    const parsed = parseProjectEnvironmentPolicy({ environments: null });
    expect(parsed.invalid?.error).toContain("must declare environments");
  });

  it("rejects an unknown default Environment", () => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: { default: { workloads: ["agent"] } },
      defaultEnvironment: "company",
    });
    expect(parsed.invalid?.error).toContain("defaultEnvironment");
  });

  it("parses committed connection bindings (ADR 0172)", () => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: {
        review: {
          workloads: ["agent"],
          pool: { pool: "review" },
          connections: {
            github: {
              provider: "github",
              principal: "service",
              service: "github",
              capabilities: ["get", "post"],
            },
            prod: {
              provider: "prod-replica",
              principal: "service",
              service: "prod-replica",
              capabilities: ["query", "explain", "schema"],
            },
            mail: { provider: "mail", principal: "member" },
            docs: { provider: "docs", principal: "either", service: "docs" },
          },
        },
        default: { workloads: ["agent", "workflow"] },
      },
    });
    expect(parsed.invalid).toBeUndefined();
    expect(parsed.environments.review?.connections).toEqual({
      github: {
        provider: "github",
        principal: "service",
        service: "github",
        capabilities: ["get", "post"],
      },
      prod: {
        provider: "prod-replica",
        principal: "service",
        service: "prod-replica",
        capabilities: ["query", "explain", "schema"],
      },
      mail: { provider: "mail", principal: "member" },
      docs: { provider: "docs", principal: "either", service: "docs" },
    });
    expect(parsed.environments.default?.connections).toBeUndefined();
  });

  it.each([
    [
      "a service binding without a service",
      { provider: "github", principal: "service" },
      "names its service connection",
    ],
    [
      "a member binding naming a service",
      { provider: "mail", principal: "member", service: "mail" },
      "does not name a service connection",
    ],
    [
      "an unknown principal",
      { provider: "mail", principal: "robot" },
      "principal",
    ],
    [
      "an unknown field",
      { provider: "mail", principal: "member", token: "secret" },
      "token",
    ],
    [
      "an invalid service name",
      { provider: "db", principal: "service", service: "Prod DB" },
      "service",
    ],
  ])("reports %s as an invalid Environment", (_name, binding, message) => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: {
        review: { workloads: ["agent"], connections: { alias: binding } },
        default: { workloads: ["agent"] },
      },
    });
    const review = parsed.entries.find((entry) => entry.name === "review");
    expect(review?.invalid?.error).toContain(message);
    expect(parsed.environments.default).toBeDefined();
  });

  it("rejects an invalid connection alias", () => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: {
        review: {
          workloads: ["agent"],
          connections: {
            "not an alias": { provider: "x", principal: "member" },
          },
        },
      },
    });
    expect(parsed.entries[0]?.invalid).toBeDefined();
  });

  it("parses secrets, setup and volumes (ADRs 0206, 0208, 0257)", () => {
    const parsed = parseProjectEnvironmentPolicy({
      secrets: {
        CLICKHOUSE_API_KEY: { description: "Your ClickHouse key" },
        SENTRY_DSN: {},
      },
      environments: {
        dev: {
          workloads: ["agent"],
          secrets: ["CLICKHOUSE_API_KEY", "SENTRY_DSN"],
          setup: {
            command: "pnpm install --frozen-lockfile",
            timeoutMinutes: 45,
          },
          volumes: {
            pnpm: "~/.local/share/pnpm/store",
            docker: { path: "/var/lib/docker", exclusive: true, sizeMb: 20480 },
          },
        },
      },
    });
    expect(parsed.invalid).toBeUndefined();
    expect(parsed.secrets).toEqual({
      CLICKHOUSE_API_KEY: { description: "Your ClickHouse key" },
      SENTRY_DSN: {},
    });
    expect(parsed.environments.dev).toMatchObject({
      secrets: ["CLICKHOUSE_API_KEY", "SENTRY_DSN"],
      setup: { command: "pnpm install --frozen-lockfile", timeoutMinutes: 45 },
      volumes: {
        pnpm: { path: "~/.local/share/pnpm/store" },
        docker: { path: "/var/lib/docker", exclusive: true, sizeMb: 20480 },
      },
    });
  });

  it("parses a setup with its own network and the secrets it names (ADR 0257)", () => {
    const parsed = parseProjectEnvironmentPolicy({
      secrets: { NPM_TOKEN: {}, DATABASE_URL: {} },
      environments: {
        review: {
          workloads: ["agent"],
          network: { egress: "gateway" },
          // The setup's token is its alone: the Environment's sessions get
          // the database URL and never the token (ADR 0358).
          secrets: ["DATABASE_URL"],
          setup: {
            command: "pnpm install --frozen-lockfile",
            network: { allow: ["Registry.npmjs.org", "npm.pkg.github.com"] },
            secrets: ["NPM_TOKEN"],
          },
        },
      },
    });
    expect(parsed.entries[0]?.invalid).toBeUndefined();
    expect(parsed.environments.review?.secrets).toEqual(["DATABASE_URL"]);
    expect(parsed.environments.review?.setup).toEqual({
      command: "pnpm install --frozen-lockfile",
      network: { allow: ["registry.npmjs.org", "npm.pkg.github.com"] },
      secrets: ["NPM_TOKEN"],
    });
  });

  it.each([
    ["a lowercase secret", { secrets: ["api_key"] }, "secrets"],
    ["a reserved secret prefix", { secrets: ["WORK_TOKEN"] }, "secrets"],
    [
      "a relative volume path",
      { volumes: { cache: "node_modules" } },
      "volumes",
    ],
    [
      "a volume path that climbs",
      { volumes: { cache: "~/../etc" } },
      "volumes",
    ],
    ["an invalid volume name", { volumes: { Cache: "~/.cache" } }, "volumes"],
    ["setup as a bare command", { setup: "pnpm install" }, "setup"],
    [
      "a setup that names a workflow, saying what to write instead",
      { setup: { command: "pnpm install", workflow: "prepareReview" } },
      'setup.workflow: setup.workflow was removed: a workflow is not named in configuration. Bind it to the trigger in its own source instead, trigger("session.workspace-setup", {}), and enable it for the project',
    ],
    ["a setup that names nothing", { setup: {} }, "setup"],
    [
      "the setup timeout beside setup",
      { setup: { command: "pnpm install" }, setupTimeoutMinutes: 45 },
      "setupTimeoutMinutes",
    ],
    [
      "a setup network entry that is no host",
      {
        network: { egress: "gateway" },
        setup: { command: "pnpm install", network: { allow: ["not a host"] } },
      },
      "setup.network.allow",
    ],
    [
      "a setup network with open egress",
      {
        network: { egress: "open" },
        setup: { command: "pnpm install", network: { allow: ["npmjs.org"] } },
      },
      "setup.network: Open egress has nothing to widen: setup.network needs the Environment's network to be gateway or allowlist",
    ],
    [
      "a setup network without a network",
      { setup: { command: "pnpm install", network: { allow: ["npmjs.org"] } } },
      "setup.network: Open egress has nothing to widen",
    ],
    [
      "volumes beside a setup network",
      {
        network: { egress: "gateway" },
        setup: { command: "pnpm install", network: { allow: ["npmjs.org"] } },
        volumes: { pnpm: "~/.local/share/pnpm/store" },
      },
      "volumes: A volume would carry what agents wrote into the next setup's wider network",
    ],
    [
      "a setup secret that is no secret name",
      {
        network: { egress: "gateway" },
        setup: {
          command: "pnpm install",
          network: { allow: ["npmjs.org"] },
          secrets: ["WORK_TOKEN"],
        },
      },
      "setup.secrets",
    ],
    [
      "setup secrets without a setup network",
      {
        secrets: ["NPM_TOKEN"],
        setup: { command: "pnpm install", secrets: ["NPM_TOKEN"] },
      },
      "setup.secrets",
    ],
  ])("reports %s as an invalid Environment", (_name, extra, message) => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: { dev: { workloads: ["agent"], ...extra } },
    });
    expect(parsed.entries[0]?.invalid?.error).toContain(message);
  });

  it("parses a setup with no command: a network and a time for the workflows bound to its event (ADR 0355)", () => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: {
        review: {
          workloads: ["agent"],
          network: { egress: "gateway" },
          setup: {
            timeoutMinutes: 20,
            network: { allow: ["registry.npmjs.org"] },
          },
        },
        dev: { workloads: ["agent"], setup: { timeoutMinutes: 10 } },
      },
    });
    expect(parsed.entries.map((entry) => entry.invalid)).toEqual([
      undefined,
      undefined,
    ]);
    expect(parsed.environments.review?.setup).toEqual({
      timeoutMinutes: 20,
      network: { allow: ["registry.npmjs.org"] },
    });
    expect(parsed.environments.dev?.setup).toEqual({ timeoutMinutes: 10 });
  });

  it("parses commands that run apart from the agent and what they reach (ADR 0332)", () => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: {
        review: {
          workloads: ["agent"],
          connections: {
            github: {
              provider: "github",
              principal: "service",
              service: "github",
              capabilities: ["get", "git:read"],
            },
          },
          commands: { separate: true, connections: ["github"] },
        },
      },
    });
    expect(parsed.environments.review?.commands).toEqual({
      separate: true,
      connections: ["github"],
    });
    // The agent container's own share is the Environment's to set.
    const sized = parseProjectEnvironmentPolicy({
      environments: {
        review: {
          workloads: ["agent"],
          requirements: { resources: { cpuMillis: 4000, memoryMb: 8192 } },
          commands: {
            separate: true,
            agentResources: { cpuMillis: 500, memoryMb: 1536 },
          },
        },
      },
    }).environments.review;
    expect(sized && separateAgentResources(sized)).toEqual({
      cpuMillis: 500,
      memoryMb: 1536,
    });
    expect(
      separateAgentResources({
        workloads: ["agent"],
        commands: { separate: true },
      }),
    ).toEqual({ cpuMillis: 1000, memoryMb: 2048 });
    expect(
      sandboxCapabilitiesFor(
        parsed.environments.review ?? { workloads: ["agent"] },
      ),
    ).toContain("commands.separate");
    expect(sandboxCapabilitiesFor({ workloads: ["agent"] })).not.toContain(
      "commands.separate",
    );
  });

  it.each([
    [
      "a connection the Environment does not bind",
      { commands: { separate: true, connections: ["github"] } },
      "is not one of this Environment's connections",
    ],
    [
      "a model connection",
      {
        connections: {
          model: {
            provider: "openrouter",
            principal: "service",
            service: "openrouter",
            model: { allow: ["deepseek/deepseek-v4.1-flash"] },
          },
        },
        commands: { separate: true, connections: ["model"] },
      },
      "is a model connection",
    ],
    [
      "an agent share for commands that do not run apart",
      { commands: { separate: false, agentResources: { cpuMillis: 500 } } },
      "set commands.separate",
    ],
    [
      "connections for commands that do not run apart",
      {
        connections: {
          github: {
            provider: "github",
            principal: "service",
            service: "github",
          },
        },
        commands: { separate: false, connections: ["github"] },
      },
      "set commands.separate",
    ],
  ])("refuses commands that reach %s (ADR 0332)", (_name, extra, message) => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: { review: { workloads: ["agent"], ...extra } },
    });
    expect(parsed.entries[0]?.invalid?.error).toContain(message);
  });

  it("takes a sandbox ceiling at least its reservation (ADR 0362)", () => {
    const parsed = parseProjectEnvironmentPolicy({
      environments: {
        build: {
          workloads: ["agent"],
          requirements: {
            resources: { cpuMillis: 2000, memoryMb: 4096 },
            limits: { cpuMillis: 8000, memoryMb: 4096 },
          },
        },
        // A reservation left to the machine's default: any limit.
        roomy: {
          workloads: ["agent"],
          requirements: { limits: { cpuMillis: 500 } },
        },
      },
    });
    expect(parsed.entries.map((entry) => entry.invalid)).toEqual([
      undefined,
      undefined,
    ]);
    expect(parsed.environments.build?.requirements).toMatchObject({
      resources: { cpuMillis: 2000, memoryMb: 4096 },
      limits: { cpuMillis: 8000, memoryMb: 4096 },
    });
    const below = parseProjectEnvironmentPolicy({
      environments: {
        build: {
          workloads: ["agent"],
          requirements: {
            resources: { cpuMillis: 4000, memoryMb: 8192 },
            limits: { memoryMb: 4096 },
          },
        },
      },
    });
    expect(below.entries[0]?.invalid?.error).toContain(
      "limits.memoryMb (4096) is below resources.memoryMb (8192)",
    );
    const unknown = parseProjectEnvironmentPolicy({
      environments: {
        build: {
          workloads: ["agent"],
          requirements: { limits: { storageMb: 1024 } },
        },
      },
    });
    expect(unknown.entries[0]?.invalid).toBeDefined();
  });

  it("reports invalid secret declarations for the whole manifest", () => {
    const parsed = parseProjectEnvironmentPolicy({
      secrets: { "not-a-name": {} },
    });
    expect(parsed.invalid?.error).toContain("secrets");
  });
});
