import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapLatestRemovals,
  NPM_REGISTRY,
  npmReleaseTag,
  PUBLIC_PACKAGES,
  packReleasePackages,
  publicationAccess,
  publicationOrder,
  publicationPlan,
  registeredPackage,
  releasePackageNamesAtCommit,
  setReleaseVersion,
  verifyNpmRepairRun,
  verifyPackedPackage,
  verifyReleasePackages,
  workspacePackages,
} from "./release-packages.js";

const version = "0.1.0-alpha.30";
// The workflow expression, not a template string.
const READ_TOKEN_SECRET = ["$", "{{ secrets.NPM_READ_TOKEN }}"].join("");
const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("reads current publication metadata instead of a cached install snapshot", async () => {
  const published = {
    versions: {
      [version]: { dist: { integrity: "sha512-published" } },
    },
    "dist-tags": { alpha: version },
  };
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(published));

  expect(
    await registeredPackage("@catamorphic/workflow", { token: undefined }),
  ).toEqual(published);
  expect(fetch).toHaveBeenCalledWith(
    `${NPM_REGISTRY}/@catamorphic%2fworkflow?write=true`,
  );
});

describe("reading restricted packages", () => {
  const url = `${NPM_REGISTRY}/@catamorphic%2fcore?write=true`;
  it("sends NPM_READ_TOKEN as a bearer token", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ versions: {} }));
    expect(
      await registeredPackage("@catamorphic/core", { token: "read-token" }),
    ).toEqual({ versions: {} });
    expect(fetch).toHaveBeenCalledWith(url, {
      headers: { authorization: "Bearer read-token" },
    });
  });

  it("refuses to read a hidden restricted package as absent without a token", async () => {
    for (const status of [401, 404]) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("{}", { status }),
      );
      await expect(
        registeredPackage("@catamorphic/core", { token: undefined }),
      ).rejects.toThrow(`npm answered ${status} for restricted`);
    }
  });

  it("treats 404 as absent for public packages, or with a token", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 404 }))
      .mockResolvedValueOnce(new Response("{}", { status: 404 }));
    expect(
      await registeredPackage("@catamorphic/workflow", { token: undefined }),
    ).toEqual({});
    expect(
      await registeredPackage("@catamorphic/core", { token: "read-token" }),
    ).toEqual({});
  });

  it("says when npm refuses the token", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("{}", { status: 403 }),
    );
    await expect(
      registeredPackage("@catamorphic/core", { token: "expired" }),
    ).rejects.toThrow("npm refused NPM_READ_TOKEN");
  });
});

describe("publication access", () => {
  it("publishes exactly the three public packages publicly", () => {
    expect([...PUBLIC_PACKAGES].sort()).toEqual([
      "@catamorphic/app",
      "@catamorphic/parser",
      "@catamorphic/workflow",
    ]);
    expect(
      publicationAccess({
        name: "@catamorphic/workflow",
        access: "public",
        anonymouslyReadable: true,
      }),
    ).toBe("public");
    expect(() =>
      publicationAccess({
        name: "@catamorphic/core",
        access: "public",
        anonymouslyReadable: true,
      }),
    ).toThrow("not allowed to publish publicly");
  });

  it("never switches an existing package's access during a release", () => {
    expect(
      publicationAccess({
        name: "@catamorphic/core",
        access: "restricted",
        anonymouslyReadable: false,
      }),
    ).toBe("restricted");
    expect(() =>
      publicationAccess({
        name: "@catamorphic/core",
        access: "restricted",
        anonymouslyReadable: true,
      }),
    ).toThrow("npm access set status=private @catamorphic/core");
  });
});

function fixture() {
  const rootPath = mkdtempSync(path.join(tmpdir(), "npm-release-test-"));
  directories.push(rootPath);
  const write = (filename: string, content: string) => {
    mkdirSync(path.dirname(path.join(rootPath, filename)), { recursive: true });
    writeFileSync(path.join(rootPath, filename), content);
  };
  const library = (name: string, dependencies: Record<string, string> = {}) => {
    // Public packages ship dist only; restricted ones may ship sources.
    const open = PUBLIC_PACKAGES.has(`@catamorphic/${name}`);
    return {
      name: `@catamorphic/${name}`,
      version,
      type: "module",
      license: "Apache-2.0",
      repository: {
        type: "git",
        url: "git+https://github.com/opencx-labs/catamorphic.git",
        directory: `packages/${name}`,
      },
      publishConfig: {
        registry: NPM_REGISTRY,
        access: open ? "public" : "restricted",
      },
      exports: {
        ".": {
          ...(open ? {} : { bun: "./src/index.ts" }),
          import: "./dist/index.js",
          types: "./dist/index.d.ts",
        },
      },
      dependencies,
      files: [
        ...(open ? [] : ["src"]),
        "dist",
        "LICENSE.txt",
        "!**/*.map",
        "!**/*.test.*",
        "!**/__tests__/**",
        "!**/fixtures/**",
      ],
    };
  };
  write(
    "package.json",
    JSON.stringify({ private: true, workspaces: ["packages/*", "apps/*"] }),
  );
  write("LICENSE", "Apache License, Version 2.0\n");
  write("NOTICE", "Catamorphic attribution\n");
  write(
    "apps/desktop/package.json",
    JSON.stringify({ name: "desktop", private: true, version }),
  );
  write(
    "apps/server/package.json",
    JSON.stringify({ name: "server", private: true, version }),
  );
  for (const name of ["workflow", "app", "core"]) {
    write(
      `packages/${name}/package.json`,
      JSON.stringify(
        library(
          name,
          name === "workflow" ? {} : { "@catamorphic/workflow": "workspace:*" },
        ),
      ),
    );
    write(`packages/${name}/src/index.ts`, "export const value = 1;\n");
    write(`packages/${name}/dist/index.js`, "export const value = 1;\n");
    write(
      `packages/${name}/dist/index.d.ts`,
      "export declare const value: number;\n",
    );
    write(`packages/${name}/src/example.test.ts`, "not for publication\n");
    write(
      `packages/${name}/dist/__tests__/fixture.d.ts`,
      "not for publication\n",
    );
    write(`packages/${name}/src/fixtures/data.txt`, "not for publication\n");
    write(`packages/${name}/dist/index.js.map`, "{}\n");
  }
  return { rootPath, write, library };
}

describe("one release version", () => {
  it("updates every library and private app without requiring Git", () => {
    const { rootPath } = fixture();
    setReleaseVersion({ rootPath, version: "0.1.0-alpha.31" });
    expect(
      workspacePackages(rootPath).map((pkg) => pkg.manifest.version),
    ).toEqual(Array(5).fill("0.1.0-alpha.31"));
    expect(verifyReleasePackages({ rootPath }).version).toBe("0.1.0-alpha.31");
    expect(() =>
      setReleaseVersion({ rootPath, version: "0.1.0-beta.1" }),
    ).toThrow("alpha");
  });

  it("gives the collected release notes the new version", () => {
    const { rootPath, write } = fixture();
    write(
      "docs/releases/next.md",
      "## Breaking changes\n\nUpgrade together.\n",
    );
    setReleaseVersion({ rootPath, version: "0.1.0-alpha.31" });
    expect(
      readFileSync(
        path.join(rootPath, "docs/releases/0.1.0-alpha.31.md"),
        "utf8",
      ),
    ).toBe("## Breaking changes\n\nUpgrade together.\n");
    expect(
      readFileSync(path.join(rootPath, "docs/releases/next.md"), "utf8"),
    ).toBe("");
  });

  it("rejects a release tag or workspace whose version drifted", () => {
    const { rootPath, write, library } = fixture();
    expect(() =>
      verifyReleasePackages({ rootPath, version: "0.1.0-alpha.31" }),
    ).toThrow("does not match");
    write(
      "packages/app/package.json",
      JSON.stringify({ ...library("app"), version: "0.0.4" }),
    );
    expect(() => verifyReleasePackages({ rootPath })).toThrow(
      "@catamorphic/app is 0.0.4",
    );
  });

  it("cannot ship a library that still depends on a private package", () => {
    const { rootPath, write, library } = fixture();
    write(
      "packages/app/package.json",
      JSON.stringify(library("app", { "@catamorphic/missing": "workspace:*" })),
    );
    expect(() => verifyReleasePackages({ rootPath })).toThrow(
      "unpublished @catamorphic/missing",
    );
    write(
      "packages/app/package.json",
      JSON.stringify({ ...library("app"), private: true }),
    );
    expect(() => verifyReleasePackages({ rootPath })).toThrow(
      "exports a library but is private",
    );
  });

  it("keeps deployable applications private but synchronized", () => {
    const { rootPath, write } = fixture();
    write(
      "packages/bridge/package.json",
      JSON.stringify({ name: "@catamorphic/bridge", private: true, version }),
    );
    expect(verifyReleasePackages({ rootPath }).packages).toHaveLength(3);
    expect(workspacePackages(rootPath)).toHaveLength(6);
  });

  it("allows only the allowlist to be public, and public packages only public dependencies", () => {
    const { rootPath, write, library } = fixture();
    write(
      "packages/core/package.json",
      JSON.stringify({
        ...library("core"),
        publishConfig: { registry: NPM_REGISTRY, access: "public" },
      }),
    );
    expect(() => verifyReleasePackages({ rootPath })).toThrow(
      'access must be "restricted"',
    );
    write(
      "packages/core/package.json",
      JSON.stringify({
        ...library("core"),
        publishConfig: { registry: NPM_REGISTRY },
      }),
    );
    expect(() => verifyReleasePackages({ rootPath })).toThrow("found none");
    write("packages/core/package.json", JSON.stringify(library("core")));
    write(
      "packages/app/package.json",
      JSON.stringify({
        ...library("app"),
        publishConfig: { registry: NPM_REGISTRY, access: "restricted" },
      }),
    );
    expect(() => verifyReleasePackages({ rootPath })).toThrow(
      'access must be "public"',
    );
    write(
      "packages/app/package.json",
      JSON.stringify(library("app", { "@catamorphic/core": "workspace:*" })),
    );
    expect(() => verifyReleasePackages({ rootPath })).toThrow(
      "@catamorphic/app is public but depends on restricted @catamorphic/core",
    );
  });

  it("maps previews to alpha and stable versions to latest", () => {
    expect(npmReleaseTag(version)).toBe("alpha");
    expect(npmReleaseTag("1.0.0")).toBe("latest");
  });
});

describe("publication dependency graph", () => {
  it("publishes dependencies first while tolerating development cycles", () => {
    const a = {
      directory: "a",
      manifest: { name: "a", version, dependencies: { b: "workspace:*" } },
    };
    const b = {
      directory: "b",
      manifest: { name: "b", version, devDependencies: { a: "workspace:*" } },
    };
    expect(publicationOrder([a, b]).map((pkg) => pkg.manifest.name)).toEqual([
      "b",
      "a",
    ]);
    expect(() =>
      publicationOrder([
        a,
        {
          ...b,
          manifest: { ...b.manifest, dependencies: { a: "workspace:*" } },
        },
      ]),
    ).toThrow("Runtime dependency cycle");
  });
});

describe("public tarballs", () => {
  it("packs installable entries, exact internal versions, and a license while excluding tests", () => {
    const { rootPath } = fixture();
    const outputPath = path.join(rootPath, "artifacts");
    const inventory = packReleasePackages({ rootPath, outputPath });
    expect(inventory.version).toBe(version);
    expect(inventory.packages.map((pkg) => pkg.name)).toEqual([
      "@catamorphic/workflow",
      "@catamorphic/app",
      "@catamorphic/core",
    ]);
    const archiveOf = (name: string) => {
      const artifact = inventory.packages.find((pkg) => pkg.name === name);
      if (!artifact) throw new Error(`Missing ${name} artifact`);
      const archive = path.join(outputPath, artifact.filename);
      return {
        manifest: JSON.parse(
          execFileSync("tar", ["-xOf", archive, "package/package.json"], {
            encoding: "utf8",
          }),
        ),
        files: execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }),
      };
    };
    const app = archiveOf("@catamorphic/app");
    expect(app.manifest.dependencies["@catamorphic/workflow"]).toBe(version);
    expect(app.files).toContain("package/LICENSE.txt");
    expect(app.files).toContain("package/dist/index.js");
    expect(app.files).not.toMatch(/package\/src\/|\.map$/m);
    expect(app.files).not.toMatch(/\.test\.|__tests__|fixtures/);
    const core = archiveOf("@catamorphic/core");
    expect(core.manifest.publishConfig.access).toBe("restricted");
    expect(core.manifest.exports["."].bun).toBe("./src/index.ts");
    expect(core.files).toContain("package/src/index.ts");
    expect(() =>
      readFileSync(path.join(rootPath, "packages/app/LICENSE.txt")),
    ).toThrow();
    expect(
      JSON.parse(
        readFileSync(path.join(rootPath, "packages/app/package.json"), "utf8"),
      ).dependencies["@catamorphic/workflow"],
    ).toBe("workspace:*");
  });

  it("rejects missing exports, missing migrations, and leaked local dependencies", () => {
    const manifest = {
      name: "@catamorphic/example",
      version,
      exports: { ".": "./dist/index.js" },
      publishConfig: { access: "restricted" },
    };
    const files = ["dist/index.js", "LICENSE.txt"];
    const verify = (change: Partial<typeof manifest>, archiveFiles = files) =>
      verifyPackedPackage({
        manifest: { ...manifest, ...change },
        files: archiveFiles,
        expected: { ...manifest, ...change },
      });
    expect(() => verify({}, ["LICENSE.txt"])).toThrow("exported file");
    expect(() => verify({ name: "@catamorphic/db" })).toThrow("migrations");
    expect(() => verify({ name: "@catamorphic/runner-bundle" })).toThrow(
      "runner",
    );
    expect(() => verify({}, [...files, "src/.env"])).toThrow(
      "unexpected archive file",
    );
    expect(() =>
      verifyPackedPackage({
        manifest: {
          ...manifest,
          dependencies: { "@catamorphic/core": "workspace:*" },
        },
        files,
        expected: manifest,
      }),
    ).toThrow("still uses workspace:");
  });

  it("ships public packages as compiled JavaScript and declarations only", () => {
    const manifest = {
      name: "@catamorphic/workflow",
      version,
      exports: {
        ".": { import: "./dist/index.js", types: "./dist/index.d.ts" },
      },
      publishConfig: { access: "public" },
    };
    const files = ["dist/index.js", "dist/index.d.ts", "LICENSE.txt"];
    const verify = (
      archiveFiles: string[],
      exports: unknown = manifest.exports,
    ) =>
      verifyPackedPackage({
        manifest: { ...manifest, exports },
        files: archiveFiles,
        expected: manifest,
      });
    expect(() => verify(files)).not.toThrow();
    for (const leaked of [
      "src/index.ts",
      "dist/index.js.map",
      "dist/index.d.ts.map",
      "dist/helper.ts",
    ])
      expect(() => verify([...files, leaked])).toThrow(
        "ships source or a source map",
      );
    expect(() =>
      verify([...files, "src/index.ts"], {
        ".": { bun: "./src/index.ts", import: "./dist/index.js" },
      }),
    ).toThrow("source");
    expect(() => verify(files, { ".": { bun: "./lib/index.js" } })).toThrow(
      "must resolve into dist/",
    );
  });

  it("ships only the replay recordings exposed by public testing helpers", () => {
    const publishConfig = { access: "restricted" };
    for (const [name, file] of [
      ["@catamorphic/codex", "fixtures/replay/simple-reply.json"],
      ["@catamorphic/claude-code", "src/testing/fixtures/simple-reply.json"],
    ]) {
      if (!name || !file) throw new Error("Missing replay case");
      expect(() =>
        verifyPackedPackage({
          manifest: { name, version, publishConfig },
          files: ["LICENSE.txt", file],
          expected: { name, version },
        }),
      ).not.toThrow();
      expect(() =>
        verifyPackedPackage({
          manifest: { name, version, publishConfig },
          files: ["LICENSE.txt", "fixtures/private/data.json"],
          expected: { name, version },
        }),
      ).toThrow("unexpected archive file");
    }
  });
});

describe("recovering partial npm publication", () => {
  const a = {
    name: "@catamorphic/a",
    version,
    filename: "a.tgz",
    integrity: "sha512-a",
  };
  const b = {
    name: "@catamorphic/b",
    version,
    filename: "b.tgz",
    integrity: "sha512-b",
  };
  it("skips identical immutable versions and publishes only missing packages", () => {
    expect(
      publicationPlan({
        packages: [a, b],
        registered: [
          { versions: { [version]: { dist: { integrity: a.integrity } } } },
          {},
        ],
      }),
    ).toEqual([b]);
  });
  it("checks the entire release before writing when an existing version differs", () => {
    expect(() =>
      publicationPlan({
        packages: [a, b],
        registered: [
          {},
          { versions: { [version]: { dist: { integrity: "sha512-other" } } } },
        ],
      }),
    ).toThrow("exists with different content");
    expect(() =>
      publicationPlan({ packages: [a, b], registered: [{}] }),
    ).toThrow("Missing npm lookup");
  });

  it("rejects an older alpha or stable release before any package can publish", () => {
    for (const [candidate, current] of [
      [version, "0.1.0-alpha.31"],
      ["1.0.0", "1.0.1"],
      ["0.1.0-alpha.9", "0.1.0-alpha.10"],
    ]) {
      if (!candidate || !current) throw new Error("Missing channel case");
      expect(() =>
        publicationPlan({
          packages: [
            { ...a, version: candidate },
            { ...b, version: candidate },
          ],
          registered: [
            {},
            { "dist-tags": { [npmReleaseTag(candidate)]: current } },
          ],
        }),
      ).toThrow("refusing to move");
    }
  });

  it("allows forward channels and npm's initial placeholder", () => {
    for (const [candidate, current] of [
      [version, "0.1.0-alpha.9"],
      ["1.0.0", "0.0.0-stage"],
      ["1.0.0", "0.9.0"],
    ]) {
      if (!candidate || !current) throw new Error("Missing channel case");
      expect(
        publicationPlan({
          packages: [{ ...a, version: candidate }],
          registered: [
            { "dist-tags": { [npmReleaseTag(candidate)]: current } },
          ],
        }),
      ).toHaveLength(1);
    }
  });

  it("removes only an accidental first-alpha latest and tolerates partial repair", () => {
    const registered = (latest?: string) => ({
      versions: {
        "0.0.0-stage": { dist: { integrity: "sha512-placeholder" } },
        [version]: { dist: { integrity: a.integrity } },
      },
      "dist-tags": { alpha: version, ...(latest ? { latest } : {}) },
    });
    expect(
      bootstrapLatestRemovals({
        packages: [a],
        registered: [registered(version)],
      }),
    ).toEqual([a]);
    expect(
      bootstrapLatestRemovals({ packages: [a], registered: [registered()] }),
    ).toEqual([]);
    expect(
      bootstrapLatestRemovals({
        packages: [a],
        registered: [registered("0.0.0-stage")],
      }),
    ).toEqual([]);
    expect(
      bootstrapLatestRemovals({
        packages: [a],
        registered: [
          {
            ...registered("0.0.1"),
            versions: {
              ...registered().versions,
              "0.0.1": { dist: { integrity: "sha512-stable" } },
            },
          },
        ],
      }),
    ).toEqual([]);
    expect(() =>
      bootstrapLatestRemovals({
        packages: [a],
        registered: [
          {
            ...registered(version),
            versions: {
              ...registered().versions,
              "0.0.1": { dist: { integrity: "sha512-stable" } },
            },
          },
        ],
      }),
    ).toThrow("cannot infer");
  });

  it("refuses any repair when a release version, integrity or alpha channel is wrong", () => {
    const good = {
      versions: { [version]: { dist: { integrity: a.integrity } } },
      "dist-tags": { alpha: version, latest: version },
    };
    const other = {
      versions: { [version]: { dist: { integrity: b.integrity } } },
    };
    for (const { registered, message } of [
      { registered: {}, message: "requires every exact version" },
      {
        registered: {
          versions: { [version]: { dist: { integrity: "sha512-conflict" } } },
        },
        message: "exists with different content",
      },
      {
        registered: {
          ...other,
          "dist-tags": { alpha: "0.1.0-alpha.29", latest: version },
        },
        message: "unexpected alpha channel",
      },
      {
        registered: {
          ...other,
          "dist-tags": { alpha: "0.1.0-alpha.31", latest: version },
        },
        message: "refusing to move",
      },
    ])
      expect(() =>
        bootstrapLatestRemovals({
          packages: [a, b],
          registered: [good, registered],
        }),
      ).toThrow(message);
  });
});

it("binds channel repair to the original completed tag run and successful preparation and desktop", () => {
  const tagCommit = "a".repeat(40);
  const input = {
    runId: "123",
    version,
    tagCommit,
    run: {
      id: 123,
      event: "push",
      path: ".github/workflows/desktop-prerelease.yml",
      head_branch: `desktop-v${version}`,
      head_sha: tagCommit,
      status: "completed",
      repository: { full_name: "opencx-labs/catamorphic" },
    },
    jobs: {
      jobs: [
        { name: "Build and verify npm packages", conclusion: "success" },
        { name: "Build, sign, and notarize macOS", conclusion: "success" },
      ],
    },
  };
  expect(() => verifyNpmRepairRun(input)).not.toThrow();
  for (const delta of [
    { id: 124 },
    { event: "workflow_dispatch" },
    { path: "other.yml" },
    { head_branch: "main" },
    { head_sha: "b".repeat(40) },
    { status: "in_progress" },
    { repository: { full_name: "other/repo" } },
  ])
    expect(() =>
      verifyNpmRepairRun({ ...input, run: { ...input.run, ...delta } }),
    ).toThrow("immutable");
  expect(() =>
    verifyNpmRepairRun({ ...input, runId: "123; echo unsafe" }),
  ).toThrow("immutable");
  expect(() => verifyNpmRepairRun({ ...input, jobs: { jobs: [] } })).toThrow(
    "successful original",
  );
});

it("reads a repaired release inventory from its immutable commit after main advances", () => {
  const { rootPath, write, library } = fixture();
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: rootPath, encoding: "utf8" });
  git(["init", "--quiet"]);
  git(["add", "."]);
  git([
    "-c",
    "user.name=Release fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "Original release",
  ]);
  const commit = git(["rev-parse", "HEAD"]).trim();
  setReleaseVersion({ rootPath, version: "0.1.0-alpha.31" });
  write(
    "packages/new-library/package.json",
    JSON.stringify({ ...library("new-library"), version: "0.1.0-alpha.31" }),
  );
  expect(releasePackageNamesAtCommit({ rootPath, commit, version })).toEqual([
    "@catamorphic/app",
    "@catamorphic/core",
    "@catamorphic/workflow",
  ]);
  expect(() =>
    releasePackageNamesAtCommit({
      rootPath,
      commit,
      version: "0.1.0-alpha.31",
    }),
  ).toThrow("Original workspace versions");
  expect(() =>
    releasePackageNamesAtCommit({ rootPath, commit: "HEAD", version }),
  ).toThrow("exact commit");
});

it("keeps default dispatch read-only, isolates bootstrap repair and publishes only after desktop tags", () => {
  const rootPath = path.resolve(import.meta.dirname, "..");
  const workflow: {
    concurrency: {
      group: string;
      "cancel-in-progress": boolean;
      queue: string;
    };
    jobs: Record<
      string,
      {
        needs?: string | string[];
        if?: string;
        environment?: string;
        permissions?: Record<string, string>;
        uses?: string;
        with?: Record<string, string>;
        steps: Array<{
          uses?: string;
          run?: string;
          with?: Record<string, string>;
          env?: Record<string, string>;
        }>;
      }
    >;
  } = JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        'process.stdout.write(JSON.stringify(Bun.YAML.parse(await Bun.file(".github/workflows/desktop-prerelease.yml").text())))',
      ],
      { cwd: rootPath, encoding: "utf8" },
    ),
  );
  const prepare = workflow.jobs["prepare-npm"];
  const desktop = workflow.jobs["build-macos"];
  const publish = workflow.jobs["publish-npm"];
  const repair = workflow.jobs["repair-npm-channels"];
  expect(workflow.concurrency.group).not.toContain("github.ref");
  expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  expect(workflow.concurrency.queue).toBe("max");
  // Nothing is signed unless the full macOS suite passed on this commit (ADR 0392).
  expect(desktop?.needs).toEqual(["prepare-npm", "macos-suite"]);
  expect(workflow.jobs["macos-suite"]?.uses).toBe(
    "./.github/workflows/macos.yml",
  );
  expect(workflow.jobs["macos-suite"]?.with).toEqual({
    suite: "full",
    confinement: "always",
  });
  expect(publish?.needs).toContain("build-macos");
  expect(publish?.if).toContain("github.event_name == 'push'");
  expect(publish?.if).toContain("github.ref_type == 'tag'");
  expect(publish?.permissions?.["id-token"]).toBe("write");
  expect(publish?.environment).toBeUndefined();
  for (const job of [publish, repair]) {
    const commands = job?.steps.map((step) => step.run).join("\n");
    expect(commands).toContain("bun install --frozen-lockfile");
    expect(commands).not.toMatch(/npm install --global|npm@11\./);
  }
  expect(prepare?.steps.map((step) => step.run).join("\n")).toContain(
    "release:smoke",
  );
  expect(prepare?.steps.map((step) => step.run).join("\n")).toContain(
    "preflight --directory",
  );
  expect(prepare?.steps.map((step) => step.run).join("\n")).not.toContain(
    "publish --directory",
  );
  const upload = prepare?.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  const download = publish?.steps.find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  expect(upload?.with?.name).toContain("npm-packages-");
  expect(download?.with?.name).toContain("needs.prepare-npm.outputs.version");
  expect(prepare?.if).toContain("inputs.repair_npm_run == ''");
  expect(repair?.if).toContain("github.event_name == 'workflow_dispatch'");
  expect(repair?.if).toContain("github.ref == 'refs/heads/main'");
  expect(repair?.if).toContain("inputs.repair_npm_run != ''");
  expect(repair?.permissions).toEqual({
    actions: "read",
    contents: "read",
    "id-token": "write",
  });
  expect(repair?.needs).toBeUndefined();
  // Registry reads alone get the read token; code under test never does.
  for (const job of [prepare, publish, repair])
    for (const step of job?.steps ?? []) {
      const readsRegistry =
        /preflight|publish --directory|repair-bootstrap/.test(step.run ?? "");
      expect(step.env?.NPM_READ_TOKEN).toBe(
        readsRegistry ? READ_TOKEN_SECRET : undefined,
      );
    }
  const repairCommands = repair?.steps.map((step) => step.run).join("\n");
  expect(repairCommands).toContain("repair-bootstrap --run");
  expect(repairCommands).not.toMatch(
    /publish --directory|release:pack|bun run build|bun run.* package/,
  );
});
