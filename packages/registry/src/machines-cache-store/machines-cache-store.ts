import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { CacheArchiveKey, CacheStore } from "@catamorphic/work-server";

/*
 * A cache store in a directory (ADR 0360): host code from the
 * `machines-cache-store` pack, yours to change. Pass it to the Work server
 * as `hooks.cacheStore`, with `root` on a filesystem every replica of the
 * server mounts (NFS, EFS, a volume of a single server). After a trusted
 * fill publishes an Environment cache on one machine, Work saves its
 * archive here; a machine that lacks the cache restores it from here before
 * it fills from nothing.
 *
 * One file per cache and published revision:
 *
 *   <root>/<project>/<environment>/<cache>/<commit>.tar
 *
 * Archives are written and read as streams, so memory stays flat whatever
 * a cache's size. A save lands under a temporary name and is renamed once
 * every byte is written, so a save that fails keeps nothing a restore would
 * answer with. Work checks every restore against the digest it recorded
 * when it saved, so this store is trusted to keep bytes, not to vouch for
 * them.
 */

export interface DirectoryCacheStoreConfig {
  /** The directory archives live under; made when missing. */
  root: string;
  /**
   * Archives kept per cache, newest first (default 3). Each scheduled fill
   * of a new revision saves one more, so older ones go when a save lands.
   */
  keep?: number;
}

/** A path part no key can climb out of the root with. */
function segment(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)
    ? value
    : createHash("sha256").update(value).digest("hex");
}

function directoryOf(root: string, key: CacheArchiveKey): string {
  return path.join(
    root,
    segment(key.project),
    segment(key.environment),
    segment(key.cache),
  );
}

function fileOf(root: string, key: CacheArchiveKey): string {
  if (!/^[0-9a-f]{40}$/.test(key.commit))
    throw new Error(`'${key.commit}' is not a commit`);
  return path.join(directoryOf(root, key), `${key.commit}.tar`);
}

export function directoryCacheStore(
  config: DirectoryCacheStoreConfig,
): CacheStore {
  const keep = Math.max(1, Math.floor(config.keep ?? 3));
  return {
    async save({ key, archive }) {
      const file = fileOf(config.root, key);
      const directory = path.dirname(file);
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = path.join(directory, `.saving-${randomUUID()}`);
      try {
        await pipeline(
          Readable.from(archive),
          fs.createWriteStream(temporary, { mode: 0o600 }),
        );
        await fs.promises.rename(temporary, file);
      } catch (error) {
        await fs.promises.rm(temporary, { force: true });
        throw error;
      }
      await prune({ directory, keep, kept: file });
    },
    async restore({ key }) {
      const file = fileOf(config.root, key);
      const handle = await fs.promises.open(file, "r").catch(() => undefined);
      if (!handle) return undefined;
      return handle.createReadStream();
    },
  };
}

/** Remove a cache's oldest archives, and saves a stopped server left. */
async function prune(args: {
  directory: string;
  keep: number;
  kept: string;
}): Promise<void> {
  const entries = await fs.promises.readdir(args.directory);
  const archives: Array<{ file: string; at: number }> = [];
  for (const entry of entries) {
    const file = path.join(args.directory, entry);
    const stat = await fs.promises.stat(file).catch(() => undefined);
    if (!stat?.isFile()) continue;
    if (entry.endsWith(".tar")) archives.push({ file, at: stat.mtimeMs });
    // A save still under way is younger than a day.
    else if (
      entry.startsWith(".saving-") &&
      Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000
    )
      await fs.promises.rm(file, { force: true });
  }
  archives.sort((left, right) => right.at - left.at);
  for (const archive of archives.slice(args.keep))
    if (archive.file !== args.kept)
      await fs.promises.rm(archive.file, { force: true });
}
