import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/*
 * Where Work makes the repositories and files that one operation needs and
 * removes when it ends (ADR 0374): a chat's bare repository, a save's pack,
 * a checkout being served, a seed pack, a transfer. A host names a folder
 * of its own on the data disk at boot ({@link prepareScratchRoot}), which is
 * emptied then: whatever an operation that stopped with the process left
 * there is nobody's. Until a host names one, the system's temporary folder
 * is used, which is never emptied, and which may be memory (tmpfs).
 */

let root: string | null = null;

/** Every folder an operation makes is named with this first. */
const PREFIX = "work-";

/**
 * Make `directory` the folder every operation's temporary repositories and
 * files go in, and remove what operations left there. Call once at boot,
 * before work starts, with a folder this process alone uses. Only folders
 * an operation made (named `work-…`) are removed; anything else in it is
 * left alone.
 */
export async function prepareScratchRoot(input: {
  directory: string;
}): Promise<void> {
  const directory = path.resolve(input.directory);
  // Nothing is written until an operation needs a folder: a boot that is
  // refused leaves the data disk as it found it.
  const left = await fs.readdir(directory).catch((): string[] => []);
  for (const name of left)
    if (name.startsWith(PREFIX))
      await fs.rm(path.join(directory, name), { recursive: true, force: true });
  root = directory;
}

/** The folder operations make their temporary folders in. */
export function scratchRoot(): string {
  return root ?? tmpdir();
}

/** A new, empty folder for one operation, named `work-<what>-…`. */
export async function makeScratch(what: string): Promise<string> {
  const base = scratchRoot();
  await fs.mkdir(base, { recursive: true });
  return fs.mkdtemp(path.join(base, `${PREFIX}${what}-`));
}
