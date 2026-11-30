import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * How one sandbox meets a deployment's prepared copy on its machine (ADR
 * 0365). The first run of a deployment on a machine installs it once, in a
 * sandbox made with `prepare`; every sandbox after that is made with
 * `start` and runs from what that install left, without installing.
 */
export interface PreparedDeploymentMount {
  /** Which copy; see {@link preparedDeploymentKey}. */
  key: string;
  /**
   * The absolute directory inside the sandbox that holds the deployment:
   * the same in the sandbox that prepares and in every one that starts
   * from the copy.
   */
  path: string;
  /**
   * `prepare`: an empty directory at `path` for this sandbox to fill, which
   * {@link PreparedDeploymentProvider.seal} then fixes as the machine's
   * copy. `start`: the sealed copy at `path`; nothing this sandbox does
   * there reaches the copy, so a write either fails or stays in this
   * sandbox. A machine with no sealed copy makes no empty one: the handle
   * says `absent` and `path` holds nothing.
   */
  mode: "prepare" | "start";
}

/**
 * What a provider that lists `deployments.prepared` keeps on its machine
 * (ADR 0365): one sealed copy per key, which only `seal` writes.
 */
export interface PreparedDeploymentProvider {
  /** Whether this machine holds a sealed copy for `key`. */
  has(args: { key: string }): Promise<boolean>;
  /**
   * End the sandbox that was made to prepare, so nothing it left running
   * writes later, and fix what is at its path as the machine's copy for its
   * key. The copy appears whole or not at all. The caller destroys the
   * sandbox.
   */
  seal(args: {
    sandboxId: string;
    deploymentArtifactId: string;
  }): Promise<void>;
  /**
   * Remove the copies sealed for a deployment artifact; answers their keys.
   * A copy a sandbox still mounts stays until the machine's cleanup finds
   * it unused.
   */
  remove(args: { deploymentArtifactId: string }): Promise<string[]>;
}

/** Keys {@link preparedDeploymentKey} produces. */
export const PREPARED_DEPLOYMENT_KEY_PATTERN = /^deployment-[0-9a-f]{32}$/;

/**
 * The key of one deployment's prepared copy (ADR 0365): a digest of
 * everything that decides what an install leaves. The artifact digest
 * covers the deployment's files and packages; the versions name how they
 * are transformed and run; `variant` names what the sandbox boots (an
 * Environment's image), since an install's native builds belong to it.
 */
export function preparedDeploymentKey(input: {
  deploymentArtifactId: string;
  artifactDigest: string;
  transformVersion: string;
  runtimeVersion: string;
  variant?: string;
}): string {
  const digest = createHash("sha256")
    .update(
      [
        "prepared-deployment",
        input.deploymentArtifactId,
        input.artifactDigest,
        input.transformVersion,
        input.runtimeVersion,
        input.variant ?? "",
      ].join("\0"),
    )
    .digest("hex")
    .slice(0, 32);
  return `deployment-${digest}`;
}

/** Check a mount a sandbox is handed: a key of ours and an absolute path. */
export function assertPreparedDeploymentMount(
  mount: PreparedDeploymentMount,
): void {
  if (!PREPARED_DEPLOYMENT_KEY_PATTERN.test(mount.key))
    throw new Error(`'${mount.key}' is not a prepared deployment key`);
  const segments = mount.path.split("/");
  if (
    !mount.path.startsWith("/") ||
    segments.includes("..") ||
    segments.slice(1).some((segment) => segment === "" || segment === ".")
  )
    throw new Error(
      `A prepared deployment's path '${mount.path}' must be absolute, without '..' or empty segments`,
    );
}

/**
 * Refuse a prepared deployment on a backend that does not list
 * `deployments.prepared`: it could not keep the copy from the sandboxes
 * that start from it.
 */
export function refusePreparedDeployment(input: {
  preparedDeployment: PreparedDeploymentMount | undefined;
  backend: string;
}): void {
  if (input.preparedDeployment)
    throw new Error(
      `${input.backend} sandboxes cannot start from a prepared deployment; this machine installs each run's deployment in the run's own sandbox`,
    );
}

/** One sealed copy as its machine records it. */
export interface PreparedDeploymentRecord {
  key: string;
  deploymentArtifactId: string;
  /** Where the provider keeps it: a directory or a volume, by name. */
  location: string;
  /**
   * What the sandbox that installed it ran on, as the provider names it (an
   * image's id, a runtime's version): an install's native builds belong to
   * it, so a sandbox that would run on another starts from no copy.
   */
  environment?: string;
  sealedAt: number;
  /** When a sandbox last started from it. */
  usedAt: number;
}

/**
 * The sealed copies on one machine (ADR 0365), in one small JSON file
 * beside the provider's state. A copy counts only once it is recorded
 * here, which a provider does last: what an interrupted preparation left
 * is in no record, so nothing starts from it.
 */
export class PreparedDeploymentLog {
  constructor(private readonly file: string) {}

  get(key: string): PreparedDeploymentRecord | undefined {
    return this.all().find((record) => record.key === key);
  }

  all(): PreparedDeploymentRecord[] {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return Array.isArray(parsed) ? parsed.flatMap(readRecord) : [];
    } catch {
      return [];
    }
  }

  /** Record a copy as sealed, replacing an earlier record of its key. */
  seal(record: PreparedDeploymentRecord): void {
    this.write([
      ...this.all().filter((other) => other.key !== record.key),
      record,
    ]);
  }

  /** Record that a sandbox started from the copy at `at` (now by default). */
  touch(args: { key: string; at?: number }): void {
    const at = args.at ?? Date.now();
    this.write(
      this.all().map((record) =>
        record.key === args.key
          ? { ...record, usedAt: Math.max(record.usedAt, at) }
          : record,
      ),
    );
  }

  forget(keys: readonly string[]): void {
    if (keys.length === 0) return;
    this.write(this.all().filter((record) => !keys.includes(record.key)));
  }

  private write(records: readonly PreparedDeploymentRecord[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
}

function readRecord(value: unknown): PreparedDeploymentRecord[] {
  if (typeof value !== "object" || value === null) return [];
  const key: unknown = Reflect.get(value, "key");
  const deploymentArtifactId: unknown = Reflect.get(
    value,
    "deploymentArtifactId",
  );
  const location: unknown = Reflect.get(value, "location");
  const sealedAt: unknown = Reflect.get(value, "sealedAt");
  const usedAt: unknown = Reflect.get(value, "usedAt");
  const environment: unknown = Reflect.get(value, "environment");
  return typeof key === "string" &&
    PREPARED_DEPLOYMENT_KEY_PATTERN.test(key) &&
    typeof deploymentArtifactId === "string" &&
    typeof location === "string" &&
    typeof sealedAt === "number" &&
    typeof usedAt === "number"
    ? [
        {
          key,
          deploymentArtifactId,
          location,
          sealedAt,
          usedAt,
          ...(typeof environment === "string" ? { environment } : {}),
        },
      ]
    : [];
}
