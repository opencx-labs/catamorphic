import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  globSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { toolRuntime } from "./tool-runtime.js";

export function shardMatrix(input: {
  files: number;
  filesPerShard: number;
  maxShards: number;
}): { shard: number; total: number }[] {
  const total = Math.max(
    1,
    Math.min(input.maxShards, Math.ceil(input.files / input.filesPerShard)),
  );
  return Array.from({ length: total }, (_, index) => ({
    shard: index + 1,
    total,
  }));
}

/** Vitest discovers files without evaluating tests, starting databases or Electron. */
export function discoverTestFiles(input: {
  root: string;
  cwd: string;
  config: string;
}): number {
  const runtime = toolRuntime({ rootPath: input.root, env: process.env });
  const output = execFileSync(
    runtime.nodePath,
    [
      path.join(input.root, "node_modules/vitest/vitest.mjs"),
      "list",
      "--filesOnly",
      "--json",
      "--config",
      input.config,
    ],
    { cwd: input.cwd, env: runtime.env, encoding: "utf8", timeout: 30_000 },
  );
  const files: unknown = JSON.parse(output);
  if (!Array.isArray(files)) throw new Error("Expected Vitest's file list");
  return files.length;
}

/**
 * Desktop specs whose behavior or assertions differ on macOS (ADR 0375).
 * Pull requests run only these on the macOS runner; the full suite runs on
 * macOS before a release or by hand. `ci-shards.test.ts` fails when a spec
 * gains macOS-specific code without being classified here or in
 * `MACOS_ALIKE_SPECS`, and when an entry no longer has any.
 */
export const MACOS_NATIVE_SPECS: Readonly<Record<string, string>> = {
  "app.e2e.ts": "mouse back and forward buttons navigate a tab only on macOS",
  "browser-keyboard-focus.e2e.ts":
    "primary shortcuts pressed through AppKit reach the menu's key equivalents",
  "chat-interactions.e2e.ts": "Quartz display bounds and native pointer clicks",
  "context-menus.e2e.ts":
    "a macOS right-click selects the word under the pointer, changing the menu",
  "dock-icon.e2e.ts": "the Dock icon exists only on macOS",
  "dock-modes.e2e.ts":
    "macOS honors a window's mouse-ignore (clicks pass through the detached dock) and has the native `open` shim",
  "electron-security.e2e.ts":
    "Chromium's OS sandbox is real here; Linux CI launches with --no-sandbox",
  "history.e2e.ts": "a primary shortcut pressed through AppKit",
  "page-dialogs.e2e.ts": "Cmd+W pressed through AppKit over a page dialog",
  "profile-reopen.e2e.ts":
    "reopening a profile's window as macOS reactivates the app",
  "resource-previews.e2e.ts": "macOS renders PDF previews as images",
  "sidebar-layout.e2e.ts": "Cmd+L pressed through AppKit",
  "tab-group-close.e2e.ts": "Cmd+W pressed through AppKit",
  "terminal-context.e2e.ts": "Ctrl+` pressed through AppKit",
  "text-field-keys.e2e.ts":
    "the macOS text system: native paste and caret movement",
  "window-buttons.e2e.ts": "traffic-light window buttons exist only on macOS",
  "workspaces.e2e.ts":
    "Cmd+` walks project windows through the system Window menu",
};

/** Specs with platform code that leaves nothing for macOS to verify. */
export const MACOS_ALIKE_SPECS: Readonly<Record<string, string>> = {
  "chat-motion.e2e.ts":
    "a Linux-only scrollbar assertion; macOS overlay scrollbars show only while scrolling",
  "chat-state.e2e.ts":
    "a Linux-only width assertion; the macOS runner's window is smaller",
  "harness-crash.e2e.ts": "its only test runs on Linux",
  "sidebar-live-sources.e2e.ts":
    "child processes are tracked alike on macOS and Linux",
  "sidebar-palette-motion.e2e.ts":
    "CDP supplies each platform's editing command; the macOS text system is not involved",
  "tab-drag-end.e2e.ts": "its xdotool drag test runs only on Linux",
};

/** E2E helpers with platform code, and why it marks no spec on its own. */
export const MACOS_PLATFORM_HELPERS: Readonly<Record<string, string>> = {
  "harness.ts":
    "launch flags, hang diagnostics and app.movePointer/clickPointer (real OS input on Linux too) apply to every spec alike",
  "harness-args.ts": "launch flags apply to every spec alike",
  "native-pointer.ts": "native OS input; a spec importing it is native",
};

/** A `?:` choosing Cmd or Ctrl (or its label), the same check on both platforms. */
const MAC_CONDITION = [
  String.raw`process\.platform === "darwin"`,
  String.raw`\(?/Mac/\.test\(navigator\.platform\)\)?`,
  String.raw`\(await app\.eval<boolean>\("/Mac/\.test\(navigator\.platform\)"\)\)`,
  String.raw`\$\{(?:mac|isMac)\}`,
  String.raw`\b(?:mac|isMac)\b`,
].join("|");
const MODIFIER_CHOICE = [
  String.raw`4\s*:\s*2`,
  String.raw`5\s*:\s*3`,
  String.raw`"meta"\s*:\s*"control"`,
  String.raw`\{\s*metaKey:\s*true\s*\}\s*:\s*\{\s*ctrlKey:\s*true\s*\}`,
  String.raw`(["'])⌘[^"'\n]*\1\s*:\s*(["'])Ctrl\+[^"'\n]*\2`,
  String.raw`(["'])⌥[^"'\n]*\3\s*:\s*(["'])Alt\+[^"'\n]*\4`,
].join("|");
const MODIFIER_IDIOMS = [
  new RegExp(
    String.raw`(?:${MAC_CONDITION})\s*\?\s*(?:${MODIFIER_CHOICE})`,
    "g",
  ),
  new RegExp(
    String.raw`metaKey:\s*(?:${MAC_CONDITION}),\s*ctrlKey:\s*!?(?:${MAC_CONDITION}|\$\{!(?:mac|isMac)\})`,
    "g",
  ),
  new RegExp(
    String.raw`mods\.metaKey && (?:!(?:${MAC_CONDITION})|process\.platform !== "darwin")`,
    "g",
  ),
  new RegExp(
    String.raw`const (?:mac|isMac) = [\`"']?(?:${MAC_CONDITION})[\`"']?;`,
    "g",
  ),
];
const PLATFORM_SIGNAL =
  /process\.platform|darwin|navigator\.platform|native-pointer|\b(?:mac|isMac)\b/;

/**
 * Lines of a desktop spec that behave differently on macOS: platform checks
 * and native input. Choosing Cmd or Ctrl for the same shortcut is not one.
 */
export function macosSpecificLines(source: string): string[] {
  const withoutIdioms = MODIFIER_IDIOMS.reduce(
    (text, idiom) => text.replace(idiom, "PRIMARY_MODIFIER"),
    source,
  );
  return withoutIdioms
    .split("\n")
    .filter(
      (line) => PLATFORM_SIGNAL.test(line) && !/^\s*(\/\/|\/?\*)/.test(line),
    )
    .map((line) => line.trim());
}

/** Vitest file filters for the native subset, in a stable order. */
export function macosNativeFilters(): string[] {
  return Object.keys(MACOS_NATIVE_SPECS)
    .sort()
    .map((file) => `e2e/${file}`);
}

/** The macOS confinement probes (desktop-relative) and the overhead bench. */
export const MACOS_CONFINEMENT_TESTS = [
  "src/main/module-sandbox.test.ts",
  "src/main/egress-proxy.test.ts",
  "src/main/sidebar-source-children.test.ts",
  "src/main/customization-processes.test.ts",
] as const;
const MACOS_CONFINEMENT_ENTRIES = [
  ...MACOS_CONFINEMENT_TESTS.map((test) => `apps/desktop/${test}`),
  "apps/desktop/scripts/module-sandbox-bench.ts",
];
/** What runs the probes, beyond their sources: a change here reruns them. */
const MACOS_CONFINEMENT_RUNNER = [
  ".github/workflows/macos.yml",
  ".github/actions/test-setup/",
  "scripts/ci-shards.ts",
  "scripts/tool-runtime.ts",
  "package.json",
  "bun.lock",
  "turbo.json",
  "vitest.config.ts",
  "tsconfig.base.json",
  "patches/",
  "vendor/",
  "apps/desktop/package.json",
];

function isFile(file: string): boolean {
  return existsSync(file) && statSync(file).isFile();
}

/**
 * Everything the macOS confinement probes run: their relative imports and the
 * files they start by path, each workspace package they import (whole, since
 * it is built) with its workspace dependencies, and what runs them.
 * Repository-relative; entries ending in `/` are directories.
 */
export function macosConfinementInputs(root: string): string[] {
  const manifest: { workspaces: string[] } = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const packages = new Map<string, string>();
  for (const file of globSync(
    manifest.workspaces.map((workspace) => `${workspace}/package.json`),
    { cwd: root },
  )) {
    const workspace: { name: string } = JSON.parse(
      readFileSync(path.join(root, file), "utf8"),
    );
    packages.set(workspace.name, path.dirname(file));
  }
  const files = new Set<string>();
  const imported = new Set<string>();
  const pending = [...MACOS_CONFINEMENT_ENTRIES];
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(path.join(root, file), "utf8");
    const specifiers = [
      ...[
        ...source.matchAll(
          /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`\s]+)["'`]/g,
        ),
      ].map((match) => match[1] ?? ""),
      // Workers and fixtures started by path rather than imported.
      ...[
        ...source.matchAll(/import\.meta\.dirname,\s*["'`]([^"'`\s]+)["'`]/g),
      ].map((match) => `./${match[1] ?? ""}`),
    ];
    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) {
        const base = path.join(root, path.dirname(file), specifier);
        const resolved = [
          base,
          base.replace(/\.js$/, ".ts"),
          base.replace(/\.js$/, ".tsx"),
          `${base}.ts`,
          path.join(base, "index.ts"),
        ].find(isFile);
        // Unresolved: an import inside a fixture's generated source.
        if (resolved) pending.push(path.relative(root, resolved));
        continue;
      }
      const name = specifier.startsWith("@")
        ? specifier.split("/").slice(0, 2).join("/")
        : (specifier.split("/")[0] ?? "");
      if (packages.has(name)) imported.add(name);
    }
  }
  const workspaceDependencies = [...imported];
  for (
    let name = workspaceDependencies.pop();
    name;
    name = workspaceDependencies.pop()
  ) {
    const workspace: Record<string, Record<string, string> | undefined> =
      JSON.parse(
        readFileSync(
          path.join(root, packages.get(name) ?? "", "package.json"),
          "utf8",
        ),
      );
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      for (const dependency of Object.keys(workspace[field] ?? {})) {
        if (packages.has(dependency) && !imported.has(dependency)) {
          imported.add(dependency);
          workspaceDependencies.push(dependency);
        }
      }
    }
  }
  return [
    ...MACOS_CONFINEMENT_RUNNER,
    ...[...imported].map((name) => `${packages.get(name)}/`),
    ...files,
  ].sort();
}

/** The first changed file the macOS confinement probes depend on, if any. */
export function confinementTrigger(input: {
  changed: readonly string[];
  inputs: readonly string[];
}): string | undefined {
  return input.changed.find((file) =>
    input.inputs.some((entry) =>
      entry.endsWith("/") ? file.startsWith(entry) : file === entry,
    ),
  );
}

/**
 * A pull request's changes: CI checks out its merge commit, whose first
 * parent is the base branch. Undefined when that cannot be read.
 */
function pullRequestChanges(root: string): string[] | undefined {
  try {
    const parents = execFileSync(
      "git",
      ["rev-list", "--parents", "-n", "1", "HEAD"],
      { cwd: root, encoding: "utf8" },
    )
      .trim()
      .split(" ");
    if (parents.length !== 3) return undefined;
    return execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return undefined;
  }
}

/** Why the confinement probes run, or "" when nothing they depend on changed. */
function confinementReason(input: {
  root: string;
  confinement: "changed" | "always";
}): string {
  if (input.confinement === "always") return "always";
  const changed = pullRequestChanges(input.root);
  if (!changed) return "changes unreadable";
  const trigger = confinementTrigger({
    changed,
    inputs: macosConfinementInputs(input.root),
  });
  return trigger ? `changed: ${trigger}` : "";
}

function desktopFileCount(root: string): number {
  return discoverTestFiles({
    root,
    cwd: path.join(root, "apps/desktop"),
    config: path.join(root, "apps/desktop/vitest.e2e.config.ts"),
  });
}

/** Linux lanes: workspace tests and the full desktop suite (ADR 0129). */
function planLinux(root: string): Record<string, unknown> {
  const manifest: { workspaces: string[] } = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const workspaceFiles = globSync(
    manifest.workspaces.map((workspace) => `${workspace}/package.json`),
    { cwd: root },
  ).reduce((total, file) => {
    const workspace: { scripts?: { test?: string } } = JSON.parse(
      readFileSync(path.join(root, file), "utf8"),
    );
    if (!workspace.scripts?.test) return total;
    const cwd = path.dirname(path.join(root, file));
    const localConfig = path.join(cwd, "vitest.config.ts");
    return (
      total +
      discoverTestFiles({
        root,
        cwd,
        config: existsSync(localConfig)
          ? localConfig
          : path.join(root, "vitest.config.ts"),
      })
    );
  }, 0);
  const desktopFiles = desktopFileCount(root);
  if (workspaceFiles === 0 || desktopFiles === 0) {
    throw new Error(
      "Expected nonempty workspace and desktop suites; check discovery",
    );
  }
  console.log(JSON.stringify({ workspaceFiles, desktopFiles }, null, 2));
  return {
    workspace: shardMatrix({
      files: workspaceFiles,
      filesPerShard: 100,
      maxShards: 16,
    }),
    desktop_linux: shardMatrix({
      files: desktopFiles,
      filesPerShard: 5,
      maxShards: 32,
    }),
  };
}

/**
 * macOS lanes (ADR 0375): the native subset or the full desktop suite, and
 * whether the confinement probes run: `changed` (pull requests) runs them only
 * when something they depend on changed.
 */
function planMacos(input: {
  root: string;
  suite: "native" | "full";
  confinement: "changed" | "always";
}): Record<string, unknown> {
  const filters = input.suite === "native" ? macosNativeFilters() : [];
  for (const filter of filters) {
    if (!isFile(path.join(input.root, "apps/desktop", filter)))
      throw new Error(`MACOS_NATIVE_SPECS names a missing spec: ${filter}`);
  }
  const files =
    input.suite === "native" ? filters.length : desktopFileCount(input.root);
  const confinement = confinementReason(input);
  console.log(
    JSON.stringify(
      { suite: input.suite, files, filters, confinement: confinement || "no" },
      null,
      2,
    ),
  );
  return {
    desktop_macos: shardMatrix({ files, filesPerShard: 10, maxShards: 16 }),
    desktop_macos_files: filters.join(" "),
    confinement: confinement ? "true" : "false",
    confinement_tests: MACOS_CONFINEMENT_TESTS.join(" "),
  };
}

function main(): void {
  const root = path.resolve(import.meta.dirname, "..");
  const args = process.argv.slice(2);
  const option = (name: string) =>
    args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
  const suite = option("macos");
  const confinement = option("confinement") ?? "always";
  if (suite !== undefined && suite !== "native" && suite !== "full")
    throw new Error("--macos must be native or full");
  if (confinement !== "changed" && confinement !== "always")
    throw new Error("--confinement must be changed or always");
  const outputs = suite
    ? planMacos({ root, suite, confinement })
    : planLinux(root);
  console.log(JSON.stringify(outputs, null, 2));
  const githubOutputPath = args.find((arg) => !arg.startsWith("--"));
  if (githubOutputPath) {
    appendFileSync(
      githubOutputPath,
      Object.entries(outputs)
        .map(
          ([name, value]) =>
            `${name}=${typeof value === "string" ? value : JSON.stringify(value)}\n`,
        )
        .join(""),
    );
  }
}

if (import.meta.main) main();
