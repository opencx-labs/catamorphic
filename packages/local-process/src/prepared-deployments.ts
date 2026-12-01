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
/** In a copy's directory: the tree a sandbox installed. */
const TREE = "tree";
/** In a copy's directory: the tree's folders that were read only. */
const PROTECTED_FILE = "protected.json";

/**
 * A local-process machine's prepared deployments (ADR 0365): one directory
 * per key beside the sandboxes, holding the tree a deployment's first run
 * installed. No sandbox is ever handed that directory. A plain process
 * cannot be given a read-only mount, and mode bits do not stop root, so
 * each sandbox gets its own clone of the tree: copy-on-write where the
 * filesystem has it, a plain copy otherwise. What a run writes under its
 * project directory lands in its own clone.
 *
 * Work leaves a deployment read only. The sealed tree keeps its files so,
 * but its folders stay removable by their owner, so removing a machine's
 * data folder never fails on a copy; which folders were read only is noted
 * beside the tree, and each clone is given those modes back.
 */
export class LocalPreparedDeployments {
  private readonly directory: string;
  private readonly log: PreparedDeploymentLog;
  /** The `cp` flags that worked here, tried first from then on. */
  private copyFlags: readonly string[] | undefined;
  /** How many sandboxes are being given a clone of each copy right now. */
  private readonly cloning = new Map<string, number>();

  constructor(root: string) {
    this.directory = path.join(root, PREPARED_DIRECTORY);
    this.log = new PreparedDeploymentLog(path.join(this.directory, LOG_FILE));
  }

  /** A copy counts once it is recorded and its tree is still there. */
  has(key: string): boolean {
    return (
      this.log.get(key) !== undefined &&
      fs.existsSync(path.join(this.copyOf(key), TREE))
    );
  }

  /**
   * Fix `source` (the tree a stopped sandbox installed) as the copy for
   * `key`: one rename out of the sandbox, one into place, then the record,
   * with nothing else of this process between them. A stop midway leaves a
   * directory no record names, which the next cleanup removes.
   */
  async seal(args: {
    key: string;
    source: string;
    deploymentArtifactId: string;
    /** What the install ran on; see {@link clone}. */
    environment: string;
  }): Promise<void> {
    // The directory itself, never what a link at its path leads to: an
    // install script could leave one in its place.
    const stat = fs.lstatSync(args.source, { throwIfNoEntry: false });
    if (!stat?.isDirectory())
      throw new Error(
        "The sandbox left no deployment to seal at its prepared path: it must be a directory, not a link to one",
      );
    // While it is still the stopped sandbox's own: note the folders the
    // install left read only, and let their owner remove them.
    const protectedFolders = await unprotectFolders(args.source);
    const staging = path.join(this.directory, `${args.key}.${randomUUID()}`);
    fs.mkdirSync(staging, { recursive: true });
    fs.renameSync(args.source, path.join(staging, TREE));
    fs.writeFileSync(
      path.join(staging, PROTECTED_FILE),
      JSON.stringify(protectedFolders),
    );
    if (this.has(args.key)) {
      // Another preparation sealed first: its copy stays, this one goes.
      await this.discard(path.basename(staging));
      return;
    }
    // What a seal stopped midway left under this name, moved aside first.
    const stale = this.discard(args.key);
    fs.renameSync(staging, this.copyOf(args.key));
    const now = Date.now();
    this.log.seal({
      key: args.key,
      deploymentArtifactId: args.deploymentArtifactId,
      location: args.key,
      environment: args.environment,
      sealedAt: now,
      usedAt: now,
    });
    await stale;
  }

  /**
   * Give a sandbox its own clone of the sealed tree at `destination`, which
   * must not exist. False when this machine holds no sealed copy for what
   * the sandbox runs on. Cleanup
   * and removal leave a copy alone while a clone of it is being made.
   */
  async clone(args: {
    key: string;
    destination: string;
    /**
     * What this sandbox runs on (the machine's Bun): a copy installed on
     * another holds native builds that are not this one's, so it is
     * forgotten and the deployment is prepared again.
     */
    environment: () => Promise<string>;
  }): Promise<boolean> {
    if (!this.has(args.key)) return false;
    // Counted before anything is awaited: from here cleanup leaves it.
    this.cloning.set(args.key, (this.cloning.get(args.key) ?? 0) + 1);
    try {
      if (this.log.get(args.key)?.environment !== (await args.environment())) {
        // Unless another sandbox is being given its clone of it.
        if (this.cloning.get(args.key) === 1) {
          this.log.forget([args.key]);
          await this.discard(args.key);
        }
        return false;
      }
      this.log.touch({ key: args.key });
      const copy = this.copyOf(args.key);
      fs.mkdirSync(path.dirname(args.destination), { recursive: true });
      await this.copyTree({
        source: path.join(copy, TREE),
        destination: args.destination,
      });
      await protectFolders({
        tree: args.destination,
        folders: readProtected(path.join(copy, PROTECTED_FILE)),
      });
    } finally {
      const left = (this.cloning.get(args.key) ?? 1) - 1;
      if (left > 0) this.cloning.set(args.key, left);
      else this.cloning.delete(args.key);
    }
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
      await fs.promises.rm(args.destination, { recursive: true, force: true });
    }
    throw new Error(
      `Copying the prepared deployment into the sandbox failed: ${errors.join("; ")}`,
    );
  }

  /**
   * Remove the copies sealed for an artifact; answers their keys.
   * Sandboxes keep their clones. A copy being cloned right now stays for
   * the machine's cleanup.
   */
  async remove(deploymentArtifactId: string): Promise<string[]> {
    const keys = this.log
      .all()
      .filter(
        (record) =>
          record.deploymentArtifactId === deploymentArtifactId &&
          !this.cloning.has(record.key),
      )
      .map((record) => record.key);
    this.log.forget(keys);
    await Promise.all(keys.map((key) => this.discard(key)));
    return keys;
  }

  /**
   * Remove copies no sandbox started from for `graceMs`, and whatever an
   * interrupted preparation left (ADR 0336). Answers what went, in words.
   */
  async clean(args: { graceMs: number; now?: number }): Promise<string[]> {
    const now = args.now ?? Date.now();
    const records = this.log.all();
    const unused = records
      .filter(
        (record) =>
          now - record.usedAt >= args.graceMs && !this.cloning.has(record.key),
      )
      .map((record) => record.key);
    const kept = new Set(
      records
        .map((record) => record.key)
        .filter((key) => !unused.includes(key)),
    );
    // A seal moves its directory into place and records it in one step, so
    // a directory no record names here is never one being sealed.
    const strays = this.entries().filter(
      (name) => !kept.has(name) && !unused.includes(name),
    );
    this.log.forget(unused);
    await Promise.all([...unused, ...strays].map((name) => this.discard(name)));
    return [
      ...(unused.length > 0
        ? [
            `Removed ${unused.length} unused prepared deployment${unused.length === 1 ? "" : "s"}: ${unused.join(", ")}`,
          ]
        : []),
      ...(strays.length > 0
        ? [
            `Removed what ${strays.length} interrupted deployment preparation${strays.length === 1 ? "" : "s"} left`,
          ]
        : []),
    ];
  }

  /**
   * Remove one directory of this folder: renamed aside at once, so its
   * name is free for the next seal, then removed.
   */
  private async discard(name: string): Promise<void> {
    const aside = path.join(this.directory, `removing.${randomUUID()}`);
    try {
      fs.renameSync(path.join(this.directory, name), aside);
    } catch {
      // Nothing of that name.
      return;
    }
    await fs.promises.rm(aside, { recursive: true, force: true });
  }

  private copyOf(key: string): string {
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

/** A folder of a tree and the mode it had, by its path below the tree. */
interface ProtectedFolder {
  path: string;
  mode: number;
}

/**
 * Give their owner write access to every folder of `tree` that lacks it,
 * and answer which those were, with the modes they had.
 */
async function unprotectFolders(tree: string): Promise<ProtectedFolder[]> {
  const found: ProtectedFolder[] = [];
  const visit = async (relative: string): Promise<void> => {
    const directory = path.join(tree, relative);
    const mode = (await fs.promises.lstat(directory)).mode & 0o7777;
    if ((mode & 0o700) !== 0o700) {
      found.push({ path: relative, mode });
      await fs.promises.chmod(directory, mode | 0o700);
    }
    for (const entry of await fs.promises.readdir(directory, {
      withFileTypes: true,
    }))
      if (entry.isDirectory()) await visit(path.join(relative, entry.name));
  };
  await visit("");
  return found;
}

/** Give a clone's folders the modes the install left them. */
async function protectFolders(args: {
  tree: string;
  folders: readonly ProtectedFolder[];
}): Promise<void> {
  // Deepest first: a folder is reached through its parents.
  for (const folder of [...args.folders].reverse())
    await fs.promises.chmod(path.join(args.tree, folder.path), folder.mode);
}

function readProtected(file: string): ProtectedFolder[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return [];
      const folder: unknown = Reflect.get(entry, "path");
      const mode: unknown = Reflect.get(entry, "mode");
      return typeof folder === "string" &&
        !path.isAbsolute(folder) &&
        !folder.split(path.sep).includes("..") &&
        typeof mode === "number"
        ? [{ path: folder, mode: mode & 0o7777 }]
        : [];
    });
  } catch {
    return [];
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
