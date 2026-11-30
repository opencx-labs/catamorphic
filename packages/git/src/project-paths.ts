import fs from "node:fs/promises";
import path from "node:path";
import { PROJECT_WORKSPACE_ROOT } from "@catamorphic/workflow/project-layout";
import ignore, { type Ignore } from "ignore";
import { isPersonalFile } from "./personal-files.js";

/** Directories a walk never enters. */
export const WALK_SKIPPED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  ".turbo",
]);

/**
 * Dot-directories that are project content despite the hidden-file skip
 * below. `.work/` holds authored capabilities and shared config;
 * `.agents/` may contain the owner's harness instructions. Git ignore rules
 * distinguish local data and build outputs from versioned content.
 */
const ALLOWED_DOT_DIRS = new Set([".agents", PROJECT_WORKSPACE_ROOT]);

/**
 * Dot-FILES that are project content: the seeded ignore rules must be
 * committed (an untracked .gitignore reads as a permanently dirty tree,
 * which would defer every remote sync).
 */
const ALLOWED_DOT_FILES = new Set([".gitignore"]);

export function assertSafePath(filePath: string): void {
  const normalized = path.normalize(filePath);
  if (path.isAbsolute(normalized)) {
    throw new Error("Absolute paths not allowed");
  }
  if (normalized.startsWith("..")) {
    throw new Error("Path traversal detected");
  }
  if (isPersonalFile(normalized)) {
    throw new Error(
      "Personal files are local-only and cannot be accessed through project APIs",
    );
  }
  // Any `.git` segment, in any case: case-insensitive filesystems alias it.
  if (
    normalized
      .split(/[\\/]/)
      .some((segment) => segment.toLowerCase() === ".git")
  ) {
    throw new Error("Cannot access .git directory");
  }
}

/**
 * Refuse a path that passes through a symbolic link: a committed link must
 * never let file APIs read or write outside the working copy.
 */
export async function assertNoSymlinks(root: string, filePath: string) {
  let current = root;
  for (const segment of path.normalize(filePath).split(path.sep)) {
    if (!segment || segment === ".") continue;
    current = path.join(current, segment);
    const stat = await fs.lstat(current).catch(() => undefined);
    if (!stat) return;
    if (stat.isSymbolicLink())
      throw new Error("Symbolic links cannot be read or written here");
  }
}

export async function walkDirectory(
  dir: string,
  base: string,
  options?: {
    excludeNestedRepositories?: boolean;
    includeHidden?: boolean;
    tracked: Set<string>;
    trackedDirectories: Set<string>;
    rules: Array<{ base: string; matcher: Ignore }>;
  },
): Promise<string[]> {
  if (
    options?.excludeNestedRepositories &&
    dir !== base &&
    (await fs.stat(path.join(dir, ".git")).then(
      () => true,
      () => false,
    ))
  )
    return [];
  const rules = options ? [...options.rules] : [];
  if (options) {
    const content = await fs
      .readFile(path.join(dir, ".gitignore"), "utf8")
      .catch(() => "");
    if (content) rules.push({ base: dir, matcher: ignore().add(content) });
  }
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    if (WALK_SKIPPED_DIRS.has(entry.name)) continue;
    if (
      !options?.includeHidden &&
      entry.name.startsWith(".") &&
      !ALLOWED_DOT_DIRS.has(entry.name) &&
      !ALLOWED_DOT_FILES.has(entry.name)
    )
      continue;

    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(base, fullPath);
    if (isPersonalFile(relativePath)) continue;

    if (options) {
      let ignored = false;
      for (const rule of rules) {
        const result = rule.matcher.test(
          path.relative(rule.base, fullPath) + (entry.isDirectory() ? "/" : ""),
        );
        if (result.ignored) ignored = true;
        if (result.unignored) ignored = false;
      }
      if (
        ignored &&
        !options.tracked.has(relativePath) &&
        !options.trackedDirectories.has(relativePath)
      )
        continue;
    }
    if (entry.isDirectory()) {
      const nested = await walkDirectory(
        fullPath,
        base,
        options ? { ...options, rules } : undefined,
      );
      results.push(...nested);
    } else {
      results.push(relativePath);
    }
  }

  return results;
}
