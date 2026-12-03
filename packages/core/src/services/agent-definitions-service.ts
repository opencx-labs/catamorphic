import { createHash } from "node:crypto";
import type { DB } from "@catamorphic/db";
import type { ProjectDraft, ProjectManager } from "@catamorphic/git";
import {
  AGENT_EFFORT_LEVELS,
  CLAUDE_CODE_PERMISSION_MODES,
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOX_MODES,
  type EnvironmentRequirements,
  type HarnessPermissions,
  harnessPermissionIssues,
  SANDBOXING_LEVELS,
  type Sandboxing,
} from "@catamorphic/sandbox";
import { PROJECT_AGENTS_DIR } from "@catamorphic/workflow/project-layout";
import type { Kysely } from "kysely";
import { z } from "zod";
import { hasProjectPermission, type Identity } from "../identity.js";
import { type ResultSchemas, ResultSchemasSchema } from "./agent-results.js";
import { AccessDeniedError } from "./artifact-scope.js";
import {
  CONNECTION_ALIAS_PATTERN,
  type ConnectionRequirement,
} from "./connection-types.js";
import { readProgramFiles, withProgram } from "./program-reader.js";
import {
  ResourceLimitsSchema,
  refineLimits,
} from "./project-environments-service.js";
import { requireTenantProject } from "./projects-service.js";

/*
 * Committed project agent definitions live in `PROJECT_AGENTS_DIR`:
 *
 * ```
 * .work/agents/<slug>.json   # the definition (schema below)
 * .work/agents/<slug>.md     # optional persona / system-prompt file, same slug
 * ```
 *
 * Inside the project workspace, project agents are
 * work products the team authors and reviews, and in the lazy spirit of
 * ADR 0043 the directory exists only once someone creates an agent — a
 * project without agents carries nothing.
 *
 * A committed definition is collaborator-authored code. Hosts must not run
 * one against a user's personal credentials without that user's explicit,
 * definition-hash-bound consent (see {@link definitionHash} and ADR 0050).
 */

/**
 * Registry id of a project agent. Core's registry contract is id-only
 * (`registry.get(id)`), so project scope is encoded IN the id:
 *
 *     project:<projectId>:<slug>
 *
 * Sessions persist that id in `agent_sessions.agent_id` like any other; a
 * host registry parses it back out to load the definition from the project
 * folder, and core parses it to enforce `agent` scope refs (ADR 0055).
 */
export const PROJECT_AGENT_ID_PREFIX = "project:";

export function projectAgentId(projectId: string, slug: string): string {
  return `${PROJECT_AGENT_ID_PREFIX}${projectId}:${slug}`;
}

/**
 * Same slug alphabet the definitions service accepts. Doubles as
 * path-traversal protection: the slug becomes a filename under `.work/agents/`,
 * and this pattern admits no separators and no leading dot.
 */
const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The registry id for a project agent: `project:<projectId>:<slug>`. */
export function formatProjectAgentId(projectId: string, slug: string): string {
  return `${PROJECT_AGENT_ID_PREFIX}${projectId}:${slug}`;
}

export function parseProjectAgentId(
  id: string,
): { projectId: string; slug: string } | undefined {
  if (!id.startsWith(PROJECT_AGENT_ID_PREFIX)) return undefined;
  const rest = id.slice(PROJECT_AGENT_ID_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0 || colon === rest.length - 1) return undefined;
  const projectId = rest.slice(0, colon);
  const slug = rest.slice(colon + 1);
  if (!SLUG_PATTERN.test(slug)) return undefined;
  return { projectId, slug };
}

/**
 * Harness kinds a project agent may declare:
 *  - `claude-code` / `codex`: the CLI harnesses, host execution.
 *  - `builtin`: the embedder's built-in sandboxed agent.
 *  - `acp`: an Agent Client Protocol agent (ADR 0241). The desktop runs
 *    `acp.command` through `@catamorphic/acp` on the agent's own
 *    configuration; a Work server runs it in the chat's sandbox on a
 *    `connection` model, reached through the gateway (ADR 0255). The
 *    remote `acp.endpoint` validates but is not built yet (see TODO.md
 *    "ACP harness").
 *  - `e2e-fake`: the desktop e2e scripted harness. Only accepted when the
 *    host passes `allowE2eFake` (the desktop gates it on
 *    CATAMORPHIC_E2E_FAKE_AGENT=1), mirroring the pick-folder e2e seam —
 *    real installs never validate it.
 */
export const AGENT_DEFINITION_KINDS = [
  "claude-code",
  "codex",
  "builtin",
  "acp",
] as const;
export type AgentDefinitionKind =
  | (typeof AGENT_DEFINITION_KINDS)[number]
  | "e2e-fake";

/**
 * Default doctrine an agent follows when another session is active in the
 * same project checkout. It guides the agent's decision; it does not reserve
 * files or automatically move a session.
 */
export const AGENT_COORDINATION_STRATEGIES = [
  "shared-first",
  "isolate-on-contention",
  "isolation-required",
] as const;
export type AgentCoordinationStrategy =
  (typeof AGENT_COORDINATION_STRATEGIES)[number];

/**
 * How a project agent authenticates:
 *  - `profile` (default): the running user's own personal credentials — the
 *    profile's matching auth for the harness. Requires per-user consent.
 *  - `secret`: a project secret (declared via `defineSecrets`, ADR 0033)
 *    named in `secret` holds the API key. No personal consent needed — the
 *    secret's presence IS the authorization, and nothing personal is used.
 *    The mode for shared/remote deployments.
 *  - `local`: the machine's existing CLI login (`claude login` /
 *    `codex login`), no credential overrides. Personal too → consent.
 *  - `connection`: a model connection the agent's Environment binds under
 *    the alias `connection` (ADR 0180). The harness (Claude Code, Codex,
 *    or an ACP agent's command, ADR 0255) runs in the session's sandbox
 *    and reaches the model through the gateway with its session grant;
 *    the key stays on the control plane. The mode for servers.
 *  - `personal`: on a server, the chat owner's own harness login, sent
 *    by their desktop and delivered into their own chats' sandboxes in
 *    Environments that allow personal credentials (ADR 0184).
 */
export const AgentDefinitionCredentialsSchema = z
  .object({
    source: z
      .enum(["profile", "secret", "local", "connection", "personal"])
      .default("profile"),
    /** Project-secret name holding the API key (source: "secret" only). */
    secret: z.string().min(1).optional(),
    /** Environment binding alias of the model connection (source: "connection"). */
    connection: z.string().regex(CONNECTION_ALIAS_PATTERN).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.source === "connection" && !value.connection) {
      ctx.addIssue({
        code: "custom",
        path: ["connection"],
        message:
          'credentials.source "connection" requires a "connection" alias',
      });
    }
    if (value.source !== "connection" && value.connection) {
      ctx.addIssue({
        code: "custom",
        path: ["connection"],
        message: `"connection" is only valid with credentials.source "connection"`,
      });
    }
    if (value.source === "secret" && !value.secret) {
      ctx.addIssue({
        code: "custom",
        path: ["secret"],
        message: 'credentials.source "secret" requires a "secret" name',
      });
    }
    if (value.source !== "secret" && value.secret) {
      ctx.addIssue({
        code: "custom",
        path: ["secret"],
        message: `"secret" is only valid with credentials.source "secret"`,
      });
    }
  });

export type AgentDefinitionCredentials = z.infer<
  typeof AgentDefinitionCredentialsSchema
>;

const AgentEnvironmentPolicySchema = z
  .object({
    allowed: z.array(z.string().min(1)).optional(),
    preferred: z.array(z.string().min(1)).optional(),
    requirements: z
      .object({
        trust: z.enum(["local", "managed"]).optional(),
        isolation: z.enum(["none", "process", "sandbox"]).optional(),
        capabilities: z.array(z.string().min(1)).optional(),
        resources: z
          .object({
            cpuMillis: z.number().int().positive().optional(),
            memoryMb: z.number().int().positive().optional(),
            storageMb: z.number().int().positive().optional(),
            gpu: z.boolean().optional(),
            commandTimeoutSeconds: z.number().int().positive().optional(),
            maxConcurrency: z.number().int().positive().optional(),
          })
          .optional(),
        /** The sandbox's ceiling (ADR 0362). */
        limits: ResourceLimitsSchema.optional(),
      })
      .superRefine(refineLimits)
      .optional(),
  })
  .superRefine((value, ctx) => {
    for (const key of ["allowed", "preferred"] as const) {
      const names = value[key] ?? [];
      if (new Set(names).size !== names.length) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} Environment names must be unique`,
        });
      }
    }
    if (value.allowed) {
      const allowed = new Set(value.allowed);
      for (const name of value.preferred ?? []) {
        if (!allowed.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["preferred"],
            message: `Preferred Environment '${name}' is not allowed`,
          });
        }
      }
    }
  });

export interface AgentEnvironmentPolicy {
  allowed?: readonly string[];
  preferred?: readonly string[];
  requirements?: Omit<EnvironmentRequirements, "workload" | "topology">;
}

/**
 * Who an agent may start as a subsession, and what it may choose for them
 * (ADR 0271). Omitted settings mean `any`: a parent picks the child's model
 * and effort freely within what the child's harness offers.
 */
export const AgentDelegationGrantSchema = z.object({
  /** `self`, an exact agent id, `project:<slug>` in project files, or `*`. */
  agent: z.string().min(1),
  /** Shown to the agent beside the grant. */
  description: z.string().max(500).optional(),
  /** `any` model the target's harness offers, `fixed` (none), or a list. */
  model: z
    .union([
      z.enum(["any", "fixed"]),
      z.array(z.string().min(1)).min(1).max(50),
    ])
    .default("any"),
  /**
   * `any` effort, `fixed` (none), `at-most-parent` (no higher than the
   * parent chat's), or a list.
   */
  effort: z
    .union([
      z.enum(["any", "fixed", "at-most-parent"]),
      z.array(z.enum(AGENT_EFFORT_LEVELS)).min(1),
    ])
    .default("any"),
  /** Whether the child may start subsessions of its own. */
  delegate: z.boolean().default(true),
});

export type AgentDelegationGrant = z.infer<typeof AgentDelegationGrantSchema>;

/** A stall threshold (ADR 0333): whole minutes, one to a day. */
export const AgentStallSchema = z.strictObject({
  minutes: z.number().int().min(1).max(1440),
});
export type AgentStall = z.infer<typeof AgentStallSchema>;

export const AgentDelegationPolicySchema = z.object({
  enabled: z.boolean().default(true),
  maxConcurrentChildren: z.number().int().min(1).max(100).default(10),
  agents: z
    .array(AgentDelegationGrantSchema)
    .max(100)
    .default([{ agent: "self", model: "any", effort: "any", delegate: true }]),
  /** Replaced by `agents`: a definition still naming routes is refused. */
  routes: z
    .never({
      error:
        "delegation.routes was replaced by delegation.agents (ADR 0271): list the agents this one may start, with their model and effort choices",
    })
    .optional(),
});

export type AgentDelegationPolicy = z.infer<typeof AgentDelegationPolicySchema>;

/**
 * The committed `.work/agents/<slug>.json` schema, version 1. Unknown top-level
 * keys are stripped (forward compatibility inside a version); a bumped
 * `version` is reported as an invalid entry with a clear error rather
 * than half-parsed.
 */
export function agentDefinitionSchema(opts?: { allowE2eFake?: boolean }) {
  const kinds = opts?.allowE2eFake
    ? ([...AGENT_DEFINITION_KINDS, "e2e-fake"] as const)
    : AGENT_DEFINITION_KINDS;
  return z
    .object({
      version: z.literal(1),
      /** Display name. */
      name: z.string().min(1),
      kind: z.enum(kinds as readonly [string, ...string[]]),
      model: z.string().min(1).optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
      /**
       * What may leave the agent's sandbox (ADR 0182): `contained`,
       * `propose`, or `publish`. Absent = the host's default (`propose` on a
       * Work server). Sensitive: part of the consent hash.
       */
      sandboxing: z.enum(SANDBOXING_LEVELS).optional(),
      /**
       * The harness's own permission mode, in its native values (ADR 0182):
       * Claude Code `permissionMode`; Codex `sandbox` and `approvals`. Other
       * kinds take none. Absent fields keep the host's default. Sensitive:
       * part of the consent hash.
       */
      harnessPermissions: z
        .strictObject({
          permissionMode: z.enum(CLAUDE_CODE_PERMISSION_MODES).optional(),
          sandbox: z.enum(CODEX_SANDBOX_MODES).optional(),
          approvals: z.enum(CODEX_APPROVAL_POLICIES).optional(),
        })
        .optional(),
      /** Checkout-coordination doctrine. Absent = "shared-first". */
      coordination: z.enum(AGENT_COORDINATION_STRATEGIES).optional(),
      /**
       * Claude Code auto-memory. Absent = OFF — memory is opt-in
       * (ADR 0056): accumulated memories change an agent's behavior over
       * time without users seeing it happen. `true` enables it.
       */
      memory: z.boolean().optional(),
      description: z.string().optional(),
      credentials: AgentDefinitionCredentialsSchema.optional(),
      environment: AgentEnvironmentPolicySchema.optional(),
      /**
       * Environment connection bindings this project agent requires. Project
       * agents never inherit the running member's desktop profile connectors.
       */
      connections: z
        .array(
          z.union([
            z.string().regex(CONNECTION_ALIAS_PATTERN),
            z.object({
              alias: z.string().regex(CONNECTION_ALIAS_PATTERN),
              principal: z.enum(["member", "service", "either"]).optional(),
              capabilities: z.array(z.string().min(1)).optional(),
              optional: z.boolean().optional(),
            }),
          ]),
        )
        .optional(),
      /**
       * Skill names this agent is offered (any tier — project, user,
       * host). Absent = all. Narrowing only, like toolPolicies: outside
       * the consent hash.
       */
      skills: z.array(z.string().min(1)).optional(),
      /**
       * Per-connection tool policies keyed by binding alias. These can narrow
       * what the Environment broker exposes, never widen it.
       */
      toolPolicies: z
        .record(
          z.string().min(1),
          z.object({
            default: z.enum(["allow", "ask", "deny", "auto"]).optional(),
            tools: z
              .record(z.string(), z.enum(["allow", "ask", "deny"]))
              .optional(),
          }),
        )
        .optional(),
      /** Which agents this agent may create as first-class subsessions. */
      delegation: AgentDelegationPolicySchema.optional(),
      /**
       * The results this agent submits with `submit_result`, each a JSON
       * Schema by a lowercase name (ADR 0323). Its output, not its
       * authority: outside the consent hash.
       */
      results: ResultSchemasSchema.optional(),
      /**
       * How long a running turn may make no progress before Work records a
       * stall and emits `session.turn-stalled` (ADR 0333). Absent, never.
       * Work only reports it; a workflow decides what to do. Outside the
       * consent hash: it grants nothing.
       */
      stall: AgentStallSchema.optional(),
      /** For kind "acp": the command that starts the agent, or its endpoint. */
      acp: z
        .object({
          endpoint: z.string().min(1).optional(),
          command: z.array(z.string().min(1)).optional(),
          /**
           * The agent runs its commands with `$SHELL`, so Work can run them
           * apart from it (ADR 0332).
           */
          shell: z.boolean().optional(),
          /**
           * `false`: the agent loads no configuration, plugins, MCP
           * servers, language servers, formatters or instructions from the
           * checkout (with `env` set). Required, with `shell`, for its
           * commands to run apart (ADR 0332).
           */
          projectConfig: z.boolean().optional(),
          /** Variables Work sets on the agent's process. */
          env: z
            .record(
              z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
              z.string().max(4096),
            )
            .optional(),
          /**
           * How long the agent's client waits for a tool call's answer
           * before it gives the call up (its MCP request timeout). Work
           * ends every wait in its tools before then (ADR 0351). Default
           * 60, the MCP SDK's own. Outside the consent hash: it grants
           * nothing.
           */
          toolTimeoutSeconds: z.number().int().min(10).max(3600).optional(),
        })
        .optional(),
    })
    .superRefine((definition, ctx) => {
      for (const issue of harnessPermissionIssues({
        kind: definition.kind,
        permissions: definition.harnessPermissions ?? {},
      })) {
        ctx.addIssue({
          code: "custom",
          path: ["harnessPermissions", issue.field],
          message: issue.message,
        });
      }
    });
}

export const AgentDefinitionSchema = agentDefinitionSchema();

export interface AgentDefinition {
  version: 1;
  name: string;
  kind: AgentDefinitionKind;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  sandboxing?: Sandboxing;
  harnessPermissions?: HarnessPermissions;
  coordination?: AgentCoordinationStrategy;
  memory?: boolean;
  description?: string;
  credentials?: AgentDefinitionCredentials;
  environment?: AgentEnvironmentPolicy;
  connections?: Array<string | ConnectionRequirement>;
  skills?: string[];
  toolPolicies?: Record<
    string,
    {
      default?: "allow" | "ask" | "deny" | "auto";
      tools?: Record<string, "allow" | "ask" | "deny">;
    }
  >;
  delegation?: AgentDelegationPolicy;
  results?: ResultSchemas;
  stall?: AgentStall;
  /**
   * `shell`: the agent runs its commands with `$SHELL`, so Work can run
   * them apart from it (ADR 0332).
   */
  acp?: {
    endpoint?: string;
    command?: string[];
    shell?: boolean;
    projectConfig?: boolean;
    env?: Record<string, string>;
    /** How long its client waits for a tool call's answer (ADR 0351). */
    toolTimeoutSeconds?: number;
  };
}

/**
 * An MCP client's request timeout unless its agent says otherwise: what
 * an ACP agent's client waits for a tool call's answer (ADR 0351).
 */
export const ACP_TOOL_TIMEOUT_SECONDS = 60;

/** How long an ACP agent's client waits for a tool call, in milliseconds. */
export function acpToolTimeoutMs(
  acp: AgentDefinition["acp"] | undefined,
): number {
  return (acp?.toolTimeoutSeconds ?? ACP_TOOL_TIMEOUT_SECONDS) * 1000;
}

export interface ProjectAgentEntry {
  /** File name minus `.json`; doubles as the persona file's base name. */
  slug: string;
  /** Present when the file parsed and validated. */
  definition?: AgentDefinition;
  /** Content of the sibling `.work/agents/<slug>.md` persona file, if present. */
  promptFile?: string;
  /** Present instead of `definition` when the file could not be used. */
  invalid?: { error: string };
}

/**
 * Validate one raw definition (already JSON-parsed). Returns the parsed
 * definition or a human-readable error — never throws.
 */
export function validateAgentDefinition(
  raw: unknown,
  opts?: { allowE2eFake?: boolean },
): { definition: AgentDefinition } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "Definition must be a JSON object" };
  }
  const version = (raw as { version?: unknown }).version;
  if (version !== 1) {
    return {
      error: `Unsupported definition version ${JSON.stringify(version)} (this build supports version 1)`,
    };
  }
  const parsed = agentDefinitionSchema(opts).safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue?.path.length ? ` at "${issue.path.join(".")}"` : "";
    return { error: `${issue?.message ?? "Invalid definition"}${at}` };
  }
  return { definition: parsed.data as AgentDefinition };
}

/**
 * Stable hash over a definition's SENSITIVE fields plus the persona file:
 * what runs (kind, model, acp transport), on whose credentials, and with
 * what instructions. A host stores this hash with a user's consent record;
 * any change to a covered field makes stored consent stale, forcing
 * re-consent before the definition can touch personal credentials again.
 *
 * Deliberately NOT covered: name and description, which are display concerns,
 * plus skills and toolPolicies, which can only narrow what the member's own
 * profile allows, and results, which name the agent's output (ADR 0323). Environment and connection requirements are covered because
 * they select execution and brokered authority. `sandboxing` and
 * `harnessPermissions` are covered because widening what the agent may do,
 * inside its harness or past its sandbox, must re-earn consent.
 */
export function definitionHash(
  definition: AgentDefinition,
  promptContent?: string,
): string {
  const credentials = definition.credentials ?? { source: "profile" as const };
  const sensitive = {
    kind: definition.kind,
    model: definition.model ?? null,
    // The host chooses its defaults. Omission and an explicit value are distinct.
    sandboxing: definition.sandboxing ?? null,
    harnessPermissions: definition.harnessPermissions
      ? {
          permissionMode: definition.harnessPermissions.permissionMode ?? null,
          sandbox: definition.harnessPermissions.sandbox ?? null,
          approvals: definition.harnessPermissions.approvals ?? null,
        }
      : null,
    credentials: {
      source: credentials.source,
      secret: credentials.secret ?? null,
      // Only when named, so existing consent hashes stay valid.
      ...(credentials.connection ? { connection: credentials.connection } : {}),
    },
    environment: definition.environment ?? null,
    connections: (definition.connections ?? []).map((connection) =>
      typeof connection === "string" ? { alias: connection } : connection,
    ),
    delegation: definition.delegation ?? null,
    acp: definition.acp
      ? {
          endpoint: definition.acp.endpoint ?? null,
          command: definition.acp.command ?? null,
          // Only when named, so existing consent hashes stay valid.
          ...(definition.acp.shell ? { shell: true } : {}),
          ...(definition.acp.projectConfig !== undefined
            ? { projectConfig: definition.acp.projectConfig }
            : {}),
          ...(definition.acp.env ? { env: definition.acp.env } : {}),
        }
      : null,
    prompt:
      promptContent !== undefined
        ? createHash("sha256").update(promptContent, "utf8").digest("hex")
        : null,
  };
  // Key order above is fixed, so JSON.stringify is canonical here.
  return createHash("sha256")
    .update(JSON.stringify(sensitive), "utf8")
    .digest("hex");
}

/**
 * A project agent's committed files as text, for the agent they were read
 * for (ADR 0367): what an attempt keeps of the definition it started with.
 * `definition` is null where the project commits no file for the agent.
 */
export interface CommittedAgentSource {
  /** The agent the files were read for, as a session names it. */
  agentId: string;
  slug: string;
  definition: string | null;
  promptFile?: string;
}

/** The entry committed files make; undefined where there is no definition file. */
export function committedAgentEntry(input: {
  source: Omit<CommittedAgentSource, "agentId">;
  opts?: { allowE2eFake?: boolean };
}): ProjectAgentEntry | undefined {
  const { source, opts } = input;
  if (source.definition === null) return undefined;
  const { slug } = source;
  if (!SLUG_PATTERN.test(slug))
    return { slug, invalid: { error: "Invalid agent file name" } };
  try {
    const result = validateAgentDefinition(JSON.parse(source.definition), opts);
    return "error" in result
      ? { slug, invalid: result }
      : {
          slug,
          definition: result.definition,
          ...(source.promptFile !== undefined
            ? { promptFile: source.promptFile }
            : {}),
        };
  } catch {
    return { slug, invalid: { error: "Agent definition is not valid JSON" } };
  }
}

/** A stored {@link CommittedAgentSource}, or undefined when it is not one. */
export function parseCommittedAgentSource(
  value: unknown,
): CommittedAgentSource | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const agentId = "agentId" in value ? value.agentId : undefined;
  const slug = "slug" in value ? value.slug : undefined;
  const definition = "definition" in value ? value.definition : undefined;
  const promptFile = "promptFile" in value ? value.promptFile : undefined;
  if (
    typeof agentId !== "string" ||
    typeof slug !== "string" ||
    (typeof definition !== "string" && definition !== null) ||
    (promptFile !== undefined && typeof promptFile !== "string")
  )
    return undefined;
  return {
    agentId,
    slug,
    definition,
    ...(promptFile !== undefined ? { promptFile } : {}),
  };
}

/**
 * Read-only view over a project's committed `.work/agents/` directory. Writes go
 * through the normal project file APIs (definitions are just files in the
 * repo). Mirrors {@link SkillsService}: reads the caller's draft
 * so unpublished edits are visible, and NEVER throws on a bad file — each
 * unusable definition is reported as an invalid entry so one typo can't
 * take down the whole roster.
 */
export class AgentDefinitionsService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly projectManager: ProjectManager,
    private readonly opts?: { allowE2eFake?: boolean },
  ) {}

  async list(
    identity: Identity,
    projectId: string,
  ): Promise<ProjectAgentEntry[]> {
    await this.requireProject(identity, projectId);
    return this.withDev(identity, projectId, async (repo) => {
      const files = await repo.listFiles({
        prefix: `${PROJECT_AGENTS_DIR}/`,
      });
      const prefix = `${PROJECT_AGENTS_DIR}/`;
      const definitionFiles = files.filter(
        (file) =>
          file.startsWith(prefix) &&
          file.endsWith(".json") &&
          !file.slice(prefix.length).includes("/"),
      );
      const markdown = new Set(
        files.filter(
          (file) =>
            file.startsWith(prefix) &&
            file.endsWith(".md") &&
            !file.slice(prefix.length).includes("/"),
        ),
      );

      const entries = await Promise.all(
        definitionFiles.map(async (file): Promise<ProjectAgentEntry> => {
          const slug = file.slice(prefix.length, -".json".length);
          if (!SLUG_PATTERN.test(slug)) {
            return {
              slug,
              invalid: {
                error: `Invalid agent file name "${slug}.json" (use letters, digits, ".", "_", "-")`,
              },
            };
          }
          const promptPath = `${prefix}${slug}.md`;
          const promptFile = markdown.has(promptPath)
            ? await repo.readFile(promptPath)
            : undefined;
          let raw: unknown;
          try {
            raw = JSON.parse(await repo.readFile(file));
          } catch (cause) {
            return {
              slug,
              ...(promptFile !== undefined ? { promptFile } : {}),
              invalid: {
                error: `Not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
              },
            };
          }
          const result = validateAgentDefinition(raw, this.opts);
          if ("error" in result) {
            return {
              slug,
              ...(promptFile !== undefined ? { promptFile } : {}),
              invalid: { error: result.error },
            };
          }
          return {
            slug,
            definition: result.definition,
            ...(promptFile !== undefined ? { promptFile } : {}),
          };
        }),
      );

      return entries.sort((a, b) => a.slug.localeCompare(b.slug));
    });
  }

  /** The authority's committed roster. Does not expose draft definitions. */
  async listCommitted(args: {
    tenantId: string;
    projectId: string;
  }): Promise<ProjectAgentEntry[]> {
    const files = await this.committedFiles(args);
    return Object.entries(files)
      .filter(
        ([path]) =>
          path.startsWith(`${PROJECT_AGENTS_DIR}/`) &&
          path.endsWith(".json") &&
          !path.slice(PROJECT_AGENTS_DIR.length + 1).includes("/"),
      )
      .map(([path, content]) => {
        const slug = path.slice(PROJECT_AGENTS_DIR.length + 1, -5);
        const promptFile = files[`${PROJECT_AGENTS_DIR}/${slug}.md`];
        return committedAgentEntry({
          source: {
            slug,
            definition: content,
            ...(promptFile !== undefined ? { promptFile } : {}),
          },
          ...(this.opts ? { opts: this.opts } : {}),
        });
      })
      .flatMap((entry) => (entry ? [entry] : []))
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  /**
   * One agent's committed files as they stand now (ADR 0367): what an
   * attempt keeps, so its tool calls never read the project again.
   */
  async committedSource(args: {
    tenantId: string;
    projectId: string;
    slug: string;
  }): Promise<Omit<CommittedAgentSource, "agentId">> {
    const files = await this.committedFiles(args);
    const promptFile = files[`${PROJECT_AGENTS_DIR}/${args.slug}.md`];
    return {
      slug: args.slug,
      definition: files[`${PROJECT_AGENTS_DIR}/${args.slug}.json`] ?? null,
      ...(promptFile !== undefined ? { promptFile } : {}),
    };
  }

  private async committedFiles(args: {
    tenantId: string;
    projectId: string;
  }): Promise<Record<string, string>> {
    await requireTenantProject(this.db, args.tenantId, args.projectId);
    return withProgram(
      this.projectManager,
      args.tenantId,
      args.projectId,
      (repo, ref) => readProgramFiles(repo, ref, `${PROJECT_AGENTS_DIR}/`),
    );
  }

  private requireProject(identity: Identity, projectId: string) {
    if (!hasProjectPermission(identity, projectId, "program:read"))
      throw new AccessDeniedError();
    return requireTenantProject(this.db, identity.tenantId, projectId);
  }

  private async withDev<T>(
    identity: Identity,
    projectId: string,
    fn: (repo: ProjectDraft) => Promise<T>,
  ): Promise<T> {
    const repo = await this.projectManager.openDraft({
      tenantId: identity.tenantId,
      projectId: projectId,
      externalUserId: identity.externalUserId,
    });
    try {
      return await fn(repo);
    } finally {
      await repo.dispose();
    }
  }
}
