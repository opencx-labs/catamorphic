import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  confinementTrigger,
  discoverTestFiles,
  MACOS_ALIKE_SPECS,
  MACOS_CONFINEMENT_TESTS,
  MACOS_NATIVE_SPECS,
  MACOS_PLATFORM_HELPERS,
  macosConfinementInputs,
  macosNativeFilters,
  macosSpecificLines,
  shardMatrix,
} from "./ci-shards.js";

const root = path.resolve(import.meta.dirname, "..");
const e2e = path.join(root, "apps/desktop/e2e");

describe("automatic CI shards", () => {
  it("adds a runner when another file exceeds the target and shrinks with the suite", () => {
    const matrix = (files: number) =>
      shardMatrix({ files, filesPerShard: 5, maxShards: 32 });
    expect(matrix(38)).toHaveLength(8);
    expect(matrix(40)).toHaveLength(8);
    expect(matrix(41)).toHaveLength(9);
    expect(matrix(5)).toEqual([{ shard: 1, total: 1 }]);
    expect(matrix(0)).toEqual([{ shard: 1, total: 1 }]);
  });

  it("emits every shard exactly once with the same denominator, even at the runner cap", () => {
    const matrix = shardMatrix({
      files: 100_000,
      filesPerShard: 5,
      maxShards: 32,
    });
    expect(matrix).toEqual(
      Array.from({ length: 32 }, (_, index) => ({
        shard: index + 1,
        total: 32,
      })),
    );
  });

  it("honors Vitest include/exclude rules without importing tests", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "ct-shard-discovery-"));
    try {
      const config = path.join(cwd, "vitest.config.mjs");
      writeFileSync(
        config,
        "export default { test: { include: ['*.test.ts'], exclude: ['excluded.test.ts'] } }",
      );
      for (const file of ["one.test.ts", "excluded.test.ts", "other.e2e.ts"]) {
        writeFileSync(
          path.join(cwd, file),
          "throw new Error('Discovery must never evaluate tests')",
        );
      }
      const input = {
        root: path.resolve(import.meta.dirname, ".."),
        cwd,
        config,
      };
      expect(discoverTestFiles(input)).toBe(1);
      writeFileSync(
        path.join(cwd, "new.test.ts"),
        "throw new Error('Do not import')",
      );
      expect(discoverTestFiles(input)).toBe(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("the macOS-native desktop subset", () => {
  const sources = readdirSync(e2e)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => ({
      file,
      lines: macosSpecificLines(readFileSync(path.join(e2e, file), "utf8")),
    }));
  const specs = sources.filter(({ file }) => file.endsWith(".e2e.ts"));

  it("classifies every spec with macOS-specific code, and only those", () => {
    const unclassified = specs
      .filter(
        ({ file, lines }) =>
          lines.length > 0 &&
          !(file in MACOS_NATIVE_SPECS) &&
          !(file in MACOS_ALIKE_SPECS),
      )
      .map(({ file, lines }) => `${file}: ${lines[0]}`);
    // A spec that behaves differently on macOS: add it to MACOS_NATIVE_SPECS
    // (pull requests run it on macOS) or, when macOS adds nothing Linux
    // lacks, to MACOS_ALIKE_SPECS with the reason (ADR 0392).
    expect(unclassified).toEqual([]);
    const withCode = new Set(
      specs.filter(({ lines }) => lines.length > 0).map(({ file }) => file),
    );
    const stale = [
      ...Object.keys(MACOS_NATIVE_SPECS),
      ...Object.keys(MACOS_ALIKE_SPECS),
    ].filter((file) => !withCode.has(file));
    expect(stale).toEqual([]);
    expect(
      Object.keys(MACOS_NATIVE_SPECS).filter(
        (file) => file in MACOS_ALIKE_SPECS,
      ),
    ).toEqual([]);
  });

  it("knows every e2e helper with platform code", () => {
    expect(
      sources
        .filter(
          ({ file, lines }) => !file.endsWith(".e2e.ts") && lines.length > 0,
        )
        .map(({ file }) => file)
        .sort(),
    ).toEqual(Object.keys(MACOS_PLATFORM_HELPERS).sort());
  });

  it("stays within two macOS runners on a pull request", () => {
    const filters = macosNativeFilters();
    expect(filters).toContain("e2e/dock-icon.e2e.ts");
    expect(
      shardMatrix({ files: filters.length, filesPerShard: 10, maxShards: 16 }),
    ).toHaveLength(2);
  });

  it("ignores a Cmd-or-Ctrl choice and finds platform branches and native input", () => {
    const neutral = [
      'await app.press("n", process.platform === "darwin" ? 4 : 2);',
      'const mac = process.platform === "darwin";',
      `...(\${mac} ? { metaKey: true } : { ctrlKey: true }),`,
      'const command = mac ? "meta" : "control";',
      "metaKey:/Mac/.test(navigator.platform),ctrlKey:!/Mac/.test(navigator.platform)",
      "...(mods.metaKey && !/Mac/.test(navigator.platform) ? { ...mods, metaKey: false, ctrlKey: true } : mods)",
      'process.platform === "darwin" ? "⌘\\u202f⇧\\u202fY" : "Ctrl+Shift+Y";',
      "// On macOS (darwin) the window differs.",
    ].join("\n");
    expect(macosSpecificLines(neutral)).toEqual([]);
    for (const native of [
      'it.skipIf(process.platform !== "darwin")("Dock", () => {});',
      'import { pressNativeMacKey } from "./native-pointer.js";',
      "const isMac = await run(`return navigator.platform.startsWith('mac')`);",
      `const mac = process.platform === "darwin";\nif (!mac) expect(menu).toEqual([]);`,
    ]) {
      expect(macosSpecificLines(native)).not.toEqual([]);
    }
  });
});

describe("macOS confinement on pull requests", () => {
  const inputs = macosConfinementInputs(root);

  it("depends on its probes, what they import or start, and their packages", () => {
    for (const test of MACOS_CONFINEMENT_TESTS)
      expect(inputs).toContain(`apps/desktop/${test}`);
    expect(inputs).toEqual(
      expect.arrayContaining([
        "apps/desktop/src/main/module-sandbox.ts",
        "apps/desktop/src/main/egress-proxy.ts",
        "apps/desktop/src/main/sidebar-source-worker.ts",
        "packages/sandbox/",
        "packages/work-customization/",
        ".github/workflows/macos.yml",
        "bun.lock",
      ]),
    );
  });

  it("runs only when one of those changed", () => {
    const changed = (files: string[]) =>
      confinementTrigger({ changed: files, inputs });
    expect(changed(["apps/pwa/src/app.tsx", "docs/README.md"])).toBeUndefined();
    expect(changed(["apps/desktop/src/renderer/App.tsx"])).toBeUndefined();
    expect(changed(["docs/a.md", "packages/sandbox/src/index.ts"])).toBe(
      "packages/sandbox/src/index.ts",
    );
    expect(changed(["apps/desktop/src/main/module-sandbox.ts"])).toBe(
      "apps/desktop/src/main/module-sandbox.ts",
    );
    // A prefix of a file name is not a directory.
    expect(changed(["packages/sandbox-extra/x.ts"])).toBeUndefined();
  });
});
