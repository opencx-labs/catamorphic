import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  PREPARED_DEPLOYMENT_KEY_PATTERN,
  PreparedDeploymentLog,
} from "@catamorphic/sandbox";

/** Beside the sandboxes: the machine's prepared deployments. */
export const PREPARED_DIRECTORY = ".prepared";
const LOG_FILE = "copies.json";

/**
 * A local-process machine's prepared deployments (ADR 0365): one directory
 * per key beside the sandboxes, holding the tree a deployment's first run
 * installed. No sandbox is ever handed that directory. A plain process
 * cannot be given a read-only mount, and mode bits do not stop root, so
 * each sandbox gets its own clone of the tree: copy-on-write where the
 * filesystem has it, a plain copy otherwise. What a run writes under its
 * project directory lands in its own clone.
 */
export class LocalPreparedDeployments {
  private readonly directory: string;
  private readonly log: PreparedDeploymentLog;
  /** The `cp` flags that worked here, tried first from then on. */
  private copyFlags: readonly string[] | undefined;

  constructor(root: string) {
    this.directory = path.join(root, PREPARED_DIRECTORY);
    this.log = new PreparedDeploymentLog(path.join(this.directory, LOG_FILE));
  }

  /** A copy counts once it is recorded and its tree is still there. */
  has(key: string): boolean {
    return this.log.get(key) !== undefined && fs.existsSync(this.treeOf(key));
  }

  /**
   * Fix `source` (the tree a stopped sandbox installed) as the copy for
   * `key`: one rename out of the sandbox, one into place, then the record.
   * A stop between them leaves a directory no record names, which the next
   * seal or cleanup removes.
   */
  seal(args: {
    key: string;
    source: string;
    deploymentArtifactId: string;
  }): void {
    const stat = fs.statSync(args.source, { throwIfNoEntry: false });
    if (!stat?.isDirectory())
      throw new Error(
        "The sandbox left no deployment to seal at its prepared path",
      );
    fs.mkdirSync(this.directory, { recursive: true });
    const staging = path.join(this.directory, `${args.key}.${randomUUID()}`);
    // Moving a directory to another parent rewrites its `..`, which needs
    // write access to it; the install left it read only.
    fs.chmodSync(args.source, stat.mode | 0o200);
    fs.renameSync(args.source, staging);
    if (this.has(args.key)) {
      // Another preparation sealed first: its copy stays, this one goes.
      removeTree(staging);
      return;
    }
    removeTree(this.treeOf(args.key));
    fs.renameSync(staging, this.treeOf(args.key));
    fs.chmodSync(this.treeOf(args.key), stat.mode);
    const now = Date.now();
    this.log.seal({
      key: args.key,
      deploymentArtifactId: args.deploymentArtifactId,
      location: args.key,
      sealedAt: now,
      usedAt: now,
    });
  }

  /**
   * Give a sandbox its own clone of the sealed tree at `destination`, which
   * must not exist. False when this machine holds no sealed copy.
   */
  async clone(args: { key: string; destination: string }): Promise<boolean> {
    if (!this.has(args.key)) return false;
    fs.mkdirSync(path.dirname(args.destination), { recursive: true });
    await this.copyTree({
      source: this.treeOf(args.key),
      destination: args.destination,
    });
    this.log.touch(args.key);
    return true;
  }

  /** Copy the tree with the first flags this machine's `cp` accepts. */
  private async copyTree(args: {
    source: string;
    destination: string;
  }): Promise<void> {
    const errors: string[] = [];
    for (const flags of this.copyFlags ? [this.copyFlags] : COPY_FLAGS) {
      const copied = await run("cp", [...flags, args.source, args.destination]);
      if (copied.exitCode === 0) {
        this.copyFlags = flags;
        return;
      }
      errors.push(copied.output.trim());
      removeTree(args.destination);
    }
    throw new Error(
      `Copying the prepared deployment into the sandbox failed: ${errors.join("; ")}`,
    );
  }

  /** Remove the copies sealed for an artifact; sandboxes keep their clones. */
  remove(deploymentArtifactId: string): string[] {
    const keys = this.log
      .all()
      .filter((record) => record.deploymentArtifactId === deploymentArtifactId)
      .map((record) => record.key);
    for (const key of keys) removeTree(this.treeOf(key));
    this.log.forget(keys);
    return keys;
  }

  /**
   * Remove copies no sandbox started from for `graceMs`, and whatever an
   * interrupted preparation left (ADR 0336). Answers what went, in words.
   */
  clean(args: { graceMs: number; now?: number }): string[] {
    const now = args.now ?? Date.now();
    const records = this.log.all();
    const unused = records
      .filter((record) => now - record.usedAt >= args.graceMs)
      .map((record) => record.key);
    for (const key of unused) removeTree(this.treeOf(key));
    this.log.forget(unused);
    const kept = new Set(
      records
        .map((record) => record.key)
        .filter((key) => !unused.includes(key)),
    );
    // Sealing is synchronous, so a directory no record names is never one
    // being sealed now.
    const leftovers = this.entries().filter((name) => !kept.has(name));
    for (const name of leftovers)
      if (!unused.includes(name)) removeTree(path.join(this.directory, name));
    const strays = leftovers.filter((name) => !unused.includes(name)).length;
    return [
      ...(unused.length > 0
        ? [
            `Removed ${unused.length} unused prepared deployment${unused.length === 1 ? "" : "s"}: ${unused.join(", ")}`,
          ]
        : []),
      ...(strays > 0
        ? [
            `Removed what ${strays} interrupted deployment preparation${strays === 1 ? "" : "s"} left`,
          ]
        : []),
    ];
  }

  private treeOf(key: string): string {
    if (!PREPARED_DEPLOYMENT_KEY_PATTERN.test(key))
      throw new Error(`'${key}' is not a prepared deployment key`);
    return path.join(this.directory, key);
  }

  private entries(): string[] {
    try {
      return fs
        .readdirSync(this.directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }
}

/**
 * How to copy a tree as it is, modes, links and times kept and links never
 * followed, best first: sharing blocks where the filesystem can (APFS,
 * Btrfs, XFS), then plainly, for a `cp` that does not know the flag.
 */
const COPY_FLAGS: ReadonlyArray<readonly string[]> =
  process.platform === "darwin"
    ? [["-Rcp"], ["-Rp"]]
    : [["-a", "--reflink=auto"], ["-a"]];

function run(
  command: string,
  args: readonly string[],
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    const chunks: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => {
      if (chunks.length < 64) chunks.push(chunk);
    });
    child.on("error", (error) =>
      resolve({ exitCode: 127, output: error.message }),
    );
    child.on("close", (code) =>
      resolve({
        exitCode: code ?? 1,
        output: Buffer.concat(chunks).toString("utf8"),
      }),
    );
  });
}

/** Remove a tree whose directories were made read only after the install. */
function removeTree(directory: string): void {
  ownerWritable(directory);
  fs.rmSync(directory, { recursive: true, force: true });
}

function ownerWritable(directory: string): void {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(directory, stat.mode | 0o700);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }))
    if (entry.isDirectory()) ownerWritable(path.join(directory, entry.name));
}
