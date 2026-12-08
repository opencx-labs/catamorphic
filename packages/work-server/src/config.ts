import path from "node:path";
import {
  type WorkAuthConfig,
  workAuthConfigFromFile,
} from "./auth/auth-config.js";
import { trustedProxies } from "./auth/client-address.js";
import {
  executionSettingsFromEnv,
  type WorkExecutionSettings,
} from "./execution-config.js";
import {
  type GatewayConfig,
  gatewayConfigFromFile,
} from "./gateway/gateway-config.js";
import { NodeLabelsSchema } from "./workers/placement.js";

export type WorkAgentEffort = "low" | "medium" | "high";

/** The model behind the built-in project assistant. */
export interface WorkAgentSettings {
  provider?:
    | { kind: "anthropic"; apiKey: string }
    | { kind: "openrouter"; apiKey: string }
    | { kind: "openai"; apiKey: string };
  /** Model id; Anthropic defaults to claude-opus-5. */
  model?: string;
  effort: WorkAgentEffort;
  /** Deterministic echo agent for tests and dry runs. */
  fake: boolean;
}

/**
 * Everything a Work server needs to boot (ADR 0160): typed, serializable data,
 * validated at boot by the same schemas as the image's files (ADR 0183). The
 * image derives it from `WORK_*` variables and files with
 * {@link workServerConfigFromEnv}, the only code that knows either; a custom
 * server may construct it in code. Code, such as connection guards, goes in
 * `hooks`.
 */
export interface WorkServerConfig {
  /**
   * Owner-only directory for local state (PGlite, origins, credentials).
   * With `databaseUrl` it holds only working copies and sandboxes (ADR
   * 0190).
   */
  dataDir: string;
  /**
   * Origins without a trailing slash. The first names the server in OAuth
   * metadata, invitation links, and webhook URLs.
   */
  publicBases: string[];
  /**
   * Where the other replicas of this control plane reach this one (ADR
   * 0375), such as `http://10.0.3.7:4700`: a machine's transfer that
   * reaches another replica is relayed here when this one holds it. By
   * default, the address this process listens on, with its first network
   * address when it listens on all of them.
   */
  replicaUrl?: string;
  /** Deployment secret; required with `databaseUrl`. Generated when absent. */
  secret?: string;
  /**
   * Credential vault keys (32 bytes each), current first, then keys still
   * needed to open older records. Required with `databaseUrl` unless the
   * `vaultKeys` hook supplies them; kept separate from `secret` (ADR 0162).
   */
  vaultKeys?: Uint8Array[];
  /** Network Postgres. Absent means PGlite under `dataDir`. */
  databaseUrl?: string;
  /**
   * An S3-compatible bucket (AWS S3, Cloudflare R2, MinIO) for projects'
   * Git bytes, on a server with `databaseUrl` (ADR 0376): single objects
   * and pack parts go there, refs and records stay in Postgres. Absent
   * means Postgres keeps both. From `WORK_ORIGIN_BUCKET` and the
   * `WORK_ORIGIN_BUCKET_*` variables.
   */
  originBucket?: OriginBucketConfig;
  /**
   * Addresses of the load balancers and proxies in front of the server, as
   * IPs or CIDR ranges, from `WORK_TRUSTED_PROXIES=10.0.0.0/8,fd00::/8`. The
   * client address is the nearest `x-forwarded-for` entry that is not a
   * trusted proxy's own; with none, it is the connection's peer and the
   * header is ignored.
   */
  trustedProxies?: string[];
  /**
   * Per client address limits on sign-in and the other `/api/auth`
   * endpoints, counted in the database so every replica enforces one limit.
   * On unless `false`; `WORK_AUTH_RATE_LIMIT=off` turns them off, for tests
   * that sign in many times.
   */
  authRateLimit?: boolean;
  /**
   * Sign-in providers and session policy. Absent means local sign-in only,
   * with default policies. The image reads it from `WORK_AUTH_CONFIG`
   * (default `<WORK_DATA_DIR>/auth-config.json`).
   */
  auth?: WorkAuthConfig;
  /** Label of this machine in inventory and Environment pickers. */
  machineName: string;
  /**
   * Labels Environments select this control-plane machine by (ADR 0167),
   * from `WORK_MACHINE_LABELS=pool=agents,class=large`.
   */
  machineLabels: Record<string, string>;
  execution: WorkExecutionSettings;
  agent: WorkAgentSettings;
  /**
   * Connections the gateway brokers (MCP endpoints, HTTP APIs, databases,
   * Git hosts, model APIs) with their secrets resolved (ADRs 0162, 0163).
   * The image reads it from `WORK_GATEWAY_CONFIG`.
   */
  gateway?: GatewayConfig;
  /**
   * How long one of `hooks.connectionGuards` may take before its action
   * goes to a person (default 30 seconds, ADR 0183).
   */
  connectionGuardTimeoutMs?: number;
  webPushSubject?: string;
  /**
   * Loopback operator credential, the same on every replica. Required with
   * `databaseUrl`; a single PGlite server generates one under `dataDir`.
   */
  operatorSecret?: string;
  /** Built PWA served at the root. */
  pwaDist?: string;
  /**
   * Largest webhook body any endpoint may accept, from
   * `WORK_WEBHOOK_MAX_BYTES` (default 1 MiB, at most 64 MiB).
   */
  webhookMaxBodyBytes?: number;
  /**
   * Minutes work waits for a machine in an Environment that names no
   * `waitMinutes` of its own, on a server with a machines hook (ADR 0349),
   * from `WORK_MACHINE_WAIT_MINUTES` (default 30): a new chat waits for
   * the machine the plan starts for it instead of failing at once.
   */
  machineWaitMinutes?: number;
}

export interface OriginBucketConfig {
  bucket: string;
  /** Omit for AWS S3; `https://<account>.r2.cloudflarestorage.com` for R2. */
  endpoint?: string;
  /** `auto` when left out, as R2 documents. */
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Path-style URLs, which MinIO and most self-hosted stores need. */
  forcePathStyle?: boolean;
}

/**
 * The bucket for origins' Git bytes (ADR 0376), from `WORK_ORIGIN_BUCKET`
 * with `WORK_ORIGIN_BUCKET_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID`,
 * `_SECRET_ACCESS_KEY` and `_PATH_STYLE=on`.
 */
function originBucketFromEnv(
  env: Record<string, string | undefined>,
): Pick<WorkServerConfig, "originBucket"> {
  const bucket = env.WORK_ORIGIN_BUCKET?.trim();
  if (!bucket) {
    const stray = Object.keys(env).find(
      (name) => name.startsWith("WORK_ORIGIN_BUCKET_") && env[name],
    );
    if (stray) throw new Error(`${stray} is set without WORK_ORIGIN_BUCKET`);
    return {};
  }
  if (!env.DATABASE_URL)
    throw new Error(
      "WORK_ORIGIN_BUCKET needs DATABASE_URL: a server on PGlite keeps its origins on its own disk",
    );
  const accessKeyId = env.WORK_ORIGIN_BUCKET_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.WORK_ORIGIN_BUCKET_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey)
    throw new Error(
      "WORK_ORIGIN_BUCKET needs WORK_ORIGIN_BUCKET_ACCESS_KEY_ID and WORK_ORIGIN_BUCKET_SECRET_ACCESS_KEY",
    );
  const endpoint = env.WORK_ORIGIN_BUCKET_ENDPOINT?.trim();
  const region = env.WORK_ORIGIN_BUCKET_REGION?.trim();
  const pathStyle = env.WORK_ORIGIN_BUCKET_PATH_STYLE?.trim();
  return {
    originBucket: {
      bucket,
      ...(endpoint ? { endpoint } : {}),
      ...(region ? { region } : {}),
      accessKeyId,
      secretAccessKey,
      ...(pathStyle
        ? {
            forcePathStyle: onOff("WORK_ORIGIN_BUCKET_PATH_STYLE", pathStyle),
          }
        : {}),
    },
  };
}

export function workServerConfigFromEnv(
  env: Record<string, string | undefined>,
): WorkServerConfig {
  const port = Number(env.PORT ?? 4700);
  const publicUrl = env.WORK_PUBLIC_URL?.replace(/\/+$/, "");
  if (publicUrl && !isSecurePublicUrl(publicUrl)) {
    throw new Error(
      "WORK_PUBLIC_URL must use HTTPS except for a loopback address",
    );
  }
  const loopbackBase = `http://127.0.0.1:${port}`;
  const dataDir = env.WORK_DATA_DIR ?? "/data";
  return {
    dataDir,
    // OAuth discovery and invitation links publish only a secure public
    // origin or exact loopback. LAN HTTP never carries bearer credentials.
    publicBases: [...(publicUrl ? [publicUrl] : []), loopbackBase].filter(
      (base, index, all) => all.indexOf(base) === index,
    ),
    ...(env.WORK_REPLICA_URL
      ? { replicaUrl: env.WORK_REPLICA_URL.replace(/\/+$/, "") }
      : {}),
    ...(env.WORK_SECRET ? { secret: env.WORK_SECRET } : {}),
    ...(env.WORK_VAULT_KEY
      ? {
          vaultKeys: [
            env.WORK_VAULT_KEY,
            ...(env.WORK_VAULT_PREVIOUS_KEYS ?? "")
              .split(",")
              .map((key) => key.trim())
              .filter(Boolean),
          ].map(decodeVaultKey),
        }
      : {}),
    ...(env.DATABASE_URL ? { databaseUrl: env.DATABASE_URL } : {}),
    ...originBucketFromEnv(env),
    ...(env.WORK_TRUSTED_PROXIES
      ? { trustedProxies: proxyEntries(env.WORK_TRUSTED_PROXIES) }
      : {}),
    ...(env.WORK_AUTH_RATE_LIMIT
      ? {
          authRateLimit: onOff(
            "WORK_AUTH_RATE_LIMIT",
            env.WORK_AUTH_RATE_LIMIT,
          ),
        }
      : {}),
    auth: workAuthConfigFromFile(
      env.WORK_AUTH_CONFIG ?? path.join(dataDir, "auth-config.json"),
    ),
    machineName: env.WORK_MACHINE_NAME ?? "Work server",
    machineLabels: parseMachineLabels(env.WORK_MACHINE_LABELS),
    execution: executionSettingsFromEnv(env),
    agent: agentSettingsFromEnv(env),
    ...(env.WORK_GATEWAY_CONFIG
      ? {
          gateway: gatewayConfigFromFile({
            path: env.WORK_GATEWAY_CONFIG,
            env,
          }),
        }
      : {}),
    ...(env.WORK_WEB_PUSH_SUBJECT
      ? { webPushSubject: env.WORK_WEB_PUSH_SUBJECT }
      : {}),
    ...(env.WORK_OPERATOR_SECRET
      ? { operatorSecret: env.WORK_OPERATOR_SECRET }
      : {}),
    ...(env.WORK_PWA_DIST ? { pwaDist: env.WORK_PWA_DIST } : {}),
    ...(env.WORK_WEBHOOK_MAX_BYTES
      ? { webhookMaxBodyBytes: webhookMaxBytes(env.WORK_WEBHOOK_MAX_BYTES) }
      : {}),
    ...machineSettingsFromEnv(env),
  };
}

/** How long waiting work waits for its machine by default (ADR 0349). */
function machineSettingsFromEnv(
  env: Record<string, string | undefined>,
): Pick<WorkServerConfig, "machineWaitMinutes"> {
  const raw = env.WORK_MACHINE_WAIT_MINUTES?.trim();
  if (!raw) return {};
  const minutes = Number(raw);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 24 * 60)
    throw new Error(
      "WORK_MACHINE_WAIT_MINUTES must be a whole number of minutes from 1 to 1440",
    );
  return { machineWaitMinutes: minutes };
}

function proxyEntries(value: string): string[] {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  try {
    trustedProxies(entries);
  } catch (error) {
    throw new Error(
      `WORK_TRUSTED_PROXIES: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return entries;
}

function onOff(name: string, value: string): boolean {
  if (value === "on") return true;
  if (value === "off") return false;
  throw new Error(`${name} is on or off, got '${value}'`);
}

function webhookMaxBytes(value: string): number {
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 64 * 1024 * 1024)
    throw new Error(
      "WORK_WEBHOOK_MAX_BYTES must be a whole number of bytes up to 67108864 (64 MiB)",
    );
  return bytes;
}

function agentSettingsFromEnv(
  env: Record<string, string | undefined>,
): WorkAgentSettings {
  const provider = env.ANTHROPIC_API_KEY
    ? { kind: "anthropic" as const, apiKey: env.ANTHROPIC_API_KEY }
    : env.OPENROUTER_API_KEY
      ? { kind: "openrouter" as const, apiKey: env.OPENROUTER_API_KEY }
      : env.OPENAI_API_KEY
        ? { kind: "openai" as const, apiKey: env.OPENAI_API_KEY }
        : undefined;
  const effort = env.WORK_EFFORT;
  return {
    ...(provider ? { provider } : {}),
    ...(env.WORK_MODEL ? { model: env.WORK_MODEL } : {}),
    effort: effort === "low" || effort === "high" ? effort : "medium",
    fake: env.WORK_FAKE_AGENT === "1",
  };
}

/** A vault key is 32 random bytes, written as base64 or 64 hex digits. */
export function decodeVaultKey(encoded: string): Uint8Array {
  const bytes = /^[0-9a-f]{64}$/i.test(encoded)
    ? Buffer.from(encoded, "hex")
    : Buffer.from(encoded, "base64");
  if (bytes.byteLength !== 32) {
    throw new Error(
      "WORK_VAULT_KEY must be 32 random bytes as base64 or hex (for example: openssl rand -base64 32)",
    );
  }
  return new Uint8Array(bytes);
}

export function isSecurePublicUrl(raw: string): boolean {
  const url = new URL(raw);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      (url.hostname === "localhost" ||
        url.hostname === "[::1]" ||
        /^127(?:\.\d{1,3}){3}$/.test(url.hostname)))
  );
}

function parseMachineLabels(value: string | undefined): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const pair of (value ?? "").split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const [key, ...rest] = trimmed.split("=");
    const label = rest.join("=").trim();
    if (!key || !label) {
      throw new Error(
        `WORK_MACHINE_LABELS entries look like name=value, got '${trimmed}'`,
      );
    }
    labels[key.trim()] = label;
  }
  return NodeLabelsSchema.parse(labels);
}
