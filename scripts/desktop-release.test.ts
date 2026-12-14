import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assembleReleaseNotes,
  CHANNEL_CACHE_CONTROL,
  type DesktopDownloadStore,
  desktopChannelDownloadKeys,
  desktopReleaseKind,
  desktopUpdateMetadataName,
  desktopVersionedObjects,
  type FetchLike,
  moveNextReleaseNotes,
  parseChecksums,
  parseHeadObject,
  planVersionedPublication,
  publishDesktopDownloads,
  renderHomebrewCask,
  rewriteDesktopUpdateMetadata,
  type StoredObject,
  VERSIONED_CACHE_CONTROL,
  verifyDesktopRelease,
  verifyPublicDownload,
  verifyReleaseNotes,
  versionedObjectAction,
} from "./desktop-release.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function notesRoot(next?: string): string {
  const rootPath = mkdtempSync(path.join(tmpdir(), "release-notes-test-"));
  directories.push(rootPath);
  mkdirSync(path.join(rootPath, "docs/releases"), { recursive: true });
  if (next !== undefined)
    writeFileSync(path.join(rootPath, "docs/releases/next.md"), next);
  return rootPath;
}

const breaking =
  "## Breaking changes\n\n### Workers upgrade with the server\n\nWhat to do: deploy both together.";

describe("verifyDesktopRelease", () => {
  it("accepts a matching desktop prerelease tag", () => {
    expect(
      verifyDesktopRelease({
        tag: "desktop-v0.1.0-alpha.1",
        packageVersion: "0.1.0-alpha.1",
      }),
    ).toEqual({ version: "0.1.0-alpha.1", kind: "preview" });
  });

  it("accepts a matching stable desktop tag", () => {
    expect(
      verifyDesktopRelease({
        tag: "desktop-v1.0.0",
        packageVersion: "1.0.0",
      }),
    ).toEqual({ version: "1.0.0", kind: "stable" });
  });

  it("rejects unrelated, unsupported-channel, and mismatched tags", () => {
    expect(() =>
      verifyDesktopRelease({
        tag: "v0.1.0-alpha.1",
        packageVersion: "0.1.0-alpha.1",
      }),
    ).toThrow("must start with desktop-v");
    expect(() =>
      verifyDesktopRelease({
        tag: "desktop-v0.1.0-nightly.1",
        packageVersion: "0.1.0-nightly.1",
      }),
    ).toThrow("must use the alpha prerelease channel");
    expect(() =>
      verifyDesktopRelease({
        tag: "desktop-v0.1.0-alpha.2",
        packageVersion: "0.1.0-alpha.1",
      }),
    ).toThrow("does not match package version");
  });

  it("requires a numeric alpha release number", () => {
    for (const version of [
      "0.1.0-alpha",
      "0.1.0-alpha.beta",
      "0.1.0-alpha.01",
      "0.1.0-alpha.1.extra",
      "0.1.0-alpha.30-extra",
    ])
      expect(() => desktopReleaseKind(version)).toThrow("alpha");
  });
});

describe("renderHomebrewCask", () => {
  it("renders the preview cask for the version's DMG on the downloads origin", () => {
    const cask = renderHomebrewCask({
      version: "0.1.0-alpha.1",
      sha256: "a".repeat(64),
      channel: "preview",
    });

    expect(cask).toContain('cask "work@alpha"');
    expect(cask).toContain('version "0.1.0-alpha.1"');
    expect(cask).toContain(`sha256 "${"a".repeat(64)}"`);
    expect(cask).toContain(
      'url "https://downloads.work.software/desktop/#{version}/Work-#{version}-arm64.dmg"',
    );
    expect(cask).toContain("depends_on arch: :arm64");
    expect(cask).toContain("depends_on macos: :ventura");
    expect(cask).toContain(
      'homepage "https://work.software/"\n\n  auto_updates true\n  conflicts_with cask: "work"\n  depends_on arch: :arm64',
    );
    expect(cask).toContain("auto_updates true");
    expect(cask).toContain('conflicts_with cask: "work"');
    expect(cask).toContain('app "Work.app"');
  });

  it("can point both stable and preview casks at a stable release", () => {
    const stable = renderHomebrewCask({
      version: "1.0.0",
      sha256: "b".repeat(64),
      channel: "stable",
    });
    const preview = renderHomebrewCask({
      version: "1.0.0",
      sha256: "b".repeat(64),
      channel: "preview",
    });

    expect(stable).toContain('cask "work"');
    expect(stable).toContain('conflicts_with cask: "work@alpha"');
    expect(preview).toContain('cask "work@alpha"');
  });

  it("rejects an invalid checksum", () => {
    expect(() =>
      renderHomebrewCask({
        version: "0.1.0-alpha.1",
        sha256: "not-a-checksum",
        channel: "preview",
      }),
    ).toThrow("SHA-256");
  });
});

describe("desktop update metadata", () => {
  it("derives the channel filename and points artifacts at the version's downloads", () => {
    const version = "0.1.0-alpha.2";
    expect(desktopUpdateMetadataName(version)).toBe("alpha-mac.yml");

    const metadata = rewriteDesktopUpdateMetadata({
      version,
      content: `version: ${version}\nfiles:\n  - url: Work-${version}-arm64.zip\n    sha512: zip-sha\npath: Work-${version}-arm64.dmg\nsha512: dmg-sha\n`,
    });

    expect(metadata).toContain(
      `url: https://downloads.work.software/desktop/${version}/Work-${version}-arm64.zip\n`,
    );
    expect(metadata).toContain(
      `path: https://downloads.work.software/desktop/${version}/Work-${version}-arm64.dmg\n`,
    );
    expect(metadata).toContain("sha512: zip-sha");
    expect(metadata).toContain("sha512: dmg-sha");
  });

  it("uses latest metadata for stable releases", () => {
    expect(desktopReleaseKind("1.0.0")).toBe("stable");
    expect(desktopReleaseKind("1.1.0-alpha.4")).toBe("preview");
    expect(desktopUpdateMetadataName("1.0.0")).toBe("latest-mac.yml");
  });

  it("rejects incomplete generated metadata", () => {
    expect(() =>
      rewriteDesktopUpdateMetadata({
        version: "0.1.0-alpha.2",
        content: "path: Work-0.1.0-alpha.2-arm64.dmg\n",
      }),
    ).toThrow("does not reference Work-0.1.0-alpha.2-arm64.zip");
  });
});

const sha = (content: string) =>
  createHash("sha256").update(content).digest("hex");

describe("desktop downloads layout", () => {
  it("publishes a version under its own prefix, checksums last", () => {
    expect(
      desktopVersionedObjects("1.2.0-alpha.3").map((object) => object.key),
    ).toEqual([
      "desktop/1.2.0-alpha.3/Work-1.2.0-alpha.3-arm64.dmg",
      "desktop/1.2.0-alpha.3/Work-1.2.0-alpha.3-arm64.dmg.blockmap",
      "desktop/1.2.0-alpha.3/Work-1.2.0-alpha.3-arm64.zip",
      "desktop/1.2.0-alpha.3/Work-1.2.0-alpha.3-arm64.zip.blockmap",
      "desktop/1.2.0-alpha.3/alpha-mac.yml",
      "desktop/1.2.0-alpha.3/SHA256SUMS.txt",
    ]);
    expect(desktopVersionedObjects("1.2.0")[4]?.file).toBe("latest-mac.yml");
  });

  it("moves both channel downloads for Stable and only Preview's for an alpha", () => {
    expect(desktopChannelDownloadKeys("1.2.0")).toEqual([
      "desktop/stable/Work-arm64.dmg",
      "desktop/preview/Work-arm64.dmg",
    ]);
    expect(desktopChannelDownloadKeys("1.2.0-alpha.3")).toEqual([
      "desktop/preview/Work-arm64.dmg",
    ]);
  });
});

describe("write-once versioned objects", () => {
  const local = { sha256: "a".repeat(64), size: 10 };

  it("uploads a missing object, skips the same one, rejects a different one", () => {
    expect(versionedObjectAction({ key: "k", local, remote: null })).toBe(
      "upload",
    );
    expect(
      versionedObjectAction({ key: "k", local, remote: { ...local } }),
    ).toBe("skip");
    expect(() =>
      versionedObjectAction({
        key: "k",
        local,
        remote: { sha256: "b".repeat(64), size: 10 },
      }),
    ).toThrow(`k is already published with SHA-256 ${"b".repeat(64)}`);
    expect(() =>
      versionedObjectAction({ key: "k", local, remote: { size: 10 } }),
    ).toThrow("without a recorded SHA-256");
    expect(() =>
      versionedObjectAction({
        key: "k",
        local,
        remote: { sha256: local.sha256, size: 11 },
      }),
    ).toThrow("already published");
  });

  it("adopts a completely published version and refuses a partial one", () => {
    const other = { sha256: "b".repeat(64), size: 10 };
    expect(
      planVersionedPublication([
        { key: "x", local, remote: null },
        { key: "y", local, remote: { ...local } },
      ]),
    ).toEqual({ kind: "write", uploads: ["x"] });
    expect(
      planVersionedPublication([
        { key: "x", local, remote: other },
        { key: "y", local, remote: { ...local } },
      ]),
    ).toMatchObject({
      kind: "published",
      conflicts: [expect.stringContaining("x is already published")],
    });
    expect(() =>
      planVersionedPublication([
        { key: "x", local, remote: other },
        { key: "y", local, remote: null },
      ]),
    ).toThrow("published part of this version");
  });

  it("reads checksum files and head-object output", () => {
    const sums = parseChecksums(
      `${"a".repeat(64)}  Work-1.0.0-arm64.dmg\n${"b".repeat(64)} *latest-mac.yml\n`,
    );
    expect(sums.get("Work-1.0.0-arm64.dmg")).toBe("a".repeat(64));
    expect(sums.get("latest-mac.yml")).toBe("b".repeat(64));
    expect(() => parseChecksums("nonsense\n")).toThrow("Unreadable");
    expect(
      parseHeadObject(
        JSON.stringify({
          ContentLength: 42,
          ETag: '"x"',
          Metadata: { sha256: "c".repeat(64) },
        }),
      ),
    ).toEqual({ size: 42, sha256: "c".repeat(64) });
    expect(parseHeadObject(JSON.stringify({ ContentLength: 1 }))).toEqual({
      size: 1,
    });
  });
});

function publicOrigin(sizes: Map<string, number>, ignoreRange = false) {
  const requested: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    requested.push(url);
    expect(init.headers.range).toBe("bytes=0-0");
    const size = sizes.get(url);
    const headers = new Map<string, string>();
    if (size !== undefined) {
      if (ignoreRange) headers.set("content-length", String(size));
      else headers.set("content-range", `bytes 0-0/${size}`);
    }
    return {
      status: size === undefined ? 404 : ignoreRange ? 200 : 206,
      headers: { get: (name) => headers.get(name) ?? null },
      body: { cancel: async () => {} },
    };
  };
  return { fetch, requested };
}

describe("public download verification", () => {
  it("accepts the full size from a ranged or a whole answer", async () => {
    const url = "https://downloads.work.software/desktop/1.0.0/x";
    for (const ignoreRange of [false, true])
      await verifyPublicDownload({
        url,
        size: 5,
        fetch: publicOrigin(new Map([[url, 5]]), ignoreRange).fetch,
        sleep: async () => {},
      });
  });

  it("retries, then fails with what the origin last said", async () => {
    const url = "https://downloads.work.software/desktop/1.0.0/x";
    const origin = publicOrigin(new Map([[url, 4]]));
    const waits: number[] = [];
    await expect(
      verifyPublicDownload({
        url,
        size: 5,
        fetch: origin.fetch,
        sleep: async (ms) => {
          waits.push(ms);
        },
        attempts: 3,
        delayMs: 7,
      }),
    ).rejects.toThrow("last answer: 4 bytes");
    expect(origin.requested).toHaveLength(3);
    expect(waits).toEqual([7, 7]);
  });
});

class MemoryStore implements DesktopDownloadStore {
  readonly objects = new Map<
    string,
    StoredObject & {
      content: string;
      cacheControl: string;
      disposition?: string;
    }
  >();
  readonly writes: string[] = [];

  async head(key: string) {
    const object = this.objects.get(key);
    return object ? { size: object.size, sha256: object.sha256 } : null;
  }

  async get(key: string) {
    const object = this.objects.get(key);
    if (!object) throw new Error(`missing ${key}`);
    return object.content;
  }

  async put(input: Parameters<DesktopDownloadStore["put"]>[0]) {
    this.writes.push(input.key);
    const content = readFileSync(input.path, "utf8");
    expect(input.sha256).toBe(sha(content));
    expect(input.md5).toBe(createHash("md5").update(content).digest("base64"));
    this.objects.set(input.key, {
      content,
      size: Buffer.byteLength(content),
      sha256: input.sha256,
      cacheControl: input.cacheControl,
    });
  }

  async copy(input: Parameters<DesktopDownloadStore["copy"]>[0]) {
    this.writes.push(input.key);
    const source = this.objects.get(input.sourceKey);
    if (!source) throw new Error(`missing ${input.sourceKey}`);
    this.objects.set(input.key, {
      ...source,
      sha256: input.sha256,
      cacheControl: input.cacheControl,
      disposition: input.contentDisposition,
    });
  }

  /** The public origin, serving whatever the bucket holds. */
  origin() {
    return {
      fetch: (async (url) => {
        const object = this.objects.get(
          url.replace("https://downloads.work.software/", ""),
        );
        return {
          status: object ? 206 : 404,
          headers: {
            get: (name: string) =>
              name === "content-range" && object
                ? `bytes 0-0/${object.size}`
                : null,
          },
          body: null,
        };
      }) satisfies FetchLike,
    };
  }
}

function build(version: string, flavor: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), "desktop-release-"));
  directories.push(directory);
  const files = desktopVersionedObjects(version)
    .map((object) => object.file)
    .filter((file) => file !== "SHA256SUMS.txt");
  for (const file of files)
    writeFileSync(path.join(directory, file), `${flavor}:${file}`);
  writeFileSync(
    path.join(directory, "SHA256SUMS.txt"),
    files.map((file) => `${sha(`${flavor}:${file}`)}  ${file}\n`).join(""),
  );
  return directory;
}

async function publish(store: MemoryStore, version: string, directory: string) {
  return publishDesktopDownloads({
    version,
    directory,
    store,
    fetch: store.origin().fetch,
    sleep: async () => {},
    log: () => {},
  });
}

describe("publishDesktopDownloads", () => {
  it("writes a version once, then moves both channel downloads for Stable", async () => {
    const store = new MemoryStore();
    const version = "1.0.0";
    const directory = build(version, "first");
    await expect(publish(store, version, directory)).resolves.toEqual({
      adopted: false,
    });
    const keys = desktopVersionedObjects(version).map((object) => object.key);
    expect(store.writes).toEqual([
      ...keys,
      "desktop/stable/Work-arm64.dmg",
      "desktop/preview/Work-arm64.dmg",
    ]);
    expect(store.objects.get(keys[0] ?? "")?.cacheControl).toBe(
      VERSIONED_CACHE_CONTROL,
    );
    const stable = store.objects.get("desktop/stable/Work-arm64.dmg");
    expect(stable?.content).toBe(`first:Work-${version}-arm64.dmg`);
    expect(stable?.cacheControl).toBe(CHANNEL_CACHE_CONTROL);
    expect(stable?.disposition).toBe(
      `attachment; filename="Work-${version}-arm64.dmg"`,
    );

    // Rerunning the same files uploads nothing again.
    store.writes.length = 0;
    await publish(store, version, directory);
    expect(store.writes).toEqual([
      "desktop/stable/Work-arm64.dmg",
      "desktop/preview/Work-arm64.dmg",
    ]);
  });

  it("adopts a version an earlier build published, never replacing it", async () => {
    const store = new MemoryStore();
    const version = "1.1.0-alpha.2";
    await publish(store, version, build(version, "first"));
    const rebuilt = build(version, "second");
    store.writes.length = 0;

    await expect(publish(store, version, rebuilt)).resolves.toEqual({
      adopted: true,
    });
    expect(store.writes).toEqual(["desktop/preview/Work-arm64.dmg"]);
    expect(store.objects.get("desktop/preview/Work-arm64.dmg")?.content).toBe(
      `first:Work-${version}-arm64.dmg`,
    );
    // The casks and feeds that follow describe the published files.
    expect(readFileSync(path.join(rebuilt, "alpha-mac.yml"), "utf8")).toBe(
      "first:alpha-mac.yml",
    );
    expect(
      parseChecksums(
        readFileSync(path.join(rebuilt, "SHA256SUMS.txt"), "utf8"),
      ).get(`Work-${version}-arm64.dmg`),
    ).toBe(sha(`first:Work-${version}-arm64.dmg`));
  });

  it("refuses to finish a partly published version with different files", async () => {
    const store = new MemoryStore();
    const version = "1.1.0-alpha.2";
    await publish(store, version, build(version, "first"));
    store.objects.delete(`desktop/${version}/SHA256SUMS.txt`);
    store.writes.length = 0;

    await expect(
      publish(store, version, build(version, "second")),
    ).rejects.toThrow("published part of this version");
    expect(store.writes).toEqual([]);
  });

  it("advances nothing when the public origin does not serve the files", async () => {
    const store = new MemoryStore();
    const version = "1.0.0";
    await expect(
      publishDesktopDownloads({
        version,
        directory: build(version, "first"),
        store,
        fetch: publicOrigin(new Map()).fetch,
        sleep: async () => {},
        log: () => {},
      }),
    ).rejects.toThrow("is not publicly available");
    expect(store.objects.has("desktop/stable/Work-arm64.dmg")).toBe(false);
  });
});

describe("release notes", () => {
  it("versioning names the collected notes and leaves an empty next.md", () => {
    const rootPath = notesRoot(`\n${breaking}\n\n`);
    expect(moveNextReleaseNotes({ rootPath, version: "0.1.0-alpha.46" })).toBe(
      "docs/releases/0.1.0-alpha.46.md",
    );
    expect(
      readFileSync(
        path.join(rootPath, "docs/releases/0.1.0-alpha.46.md"),
        "utf8",
      ),
    ).toBe(`${breaking}\n`);
    expect(
      readFileSync(path.join(rootPath, "docs/releases/next.md"), "utf8"),
    ).toBe("");
    expect(() => verifyReleaseNotes({ rootPath })).not.toThrow();
  });

  it("writes no file for a release that breaks nothing", () => {
    for (const rootPath of [notesRoot(" \n\n"), notesRoot()]) {
      expect(
        moveNextReleaseNotes({ rootPath, version: "1.0.0" }),
      ).toBeUndefined();
      expect(existsSync(path.join(rootPath, "docs/releases/1.0.0.md"))).toBe(
        false,
      );
      expect(() => verifyReleaseNotes({ rootPath })).not.toThrow();
    }
  });

  it("never overwrites a version's notes", () => {
    const rootPath = notesRoot(breaking);
    writeFileSync(path.join(rootPath, "docs/releases/1.0.0.md"), "Earlier\n");
    expect(() => moveNextReleaseNotes({ rootPath, version: "1.0.0" })).toThrow(
      "already exists",
    );
    expect(
      readFileSync(path.join(rootPath, "docs/releases/1.0.0.md"), "utf8"),
    ).toBe("Earlier\n");
    expect(
      readFileSync(path.join(rootPath, "docs/releases/next.md"), "utf8"),
    ).toBe(breaking);
  });

  it("refuses a release whose notes were left in next.md", () => {
    expect(() => verifyReleaseNotes({ rootPath: notesRoot(breaking) })).toThrow(
      "docs/releases/next.md has notes no release carries",
    );
  });

  it("puts the channel sentence and the version's notes above the generated list", () => {
    expect(
      assembleReleaseNotes({ version: "0.1.0-alpha.46", notes: breaking }),
    ).toBe(
      `Apple silicon Preview release for macOS 13 or newer. Preview builds may contain regressions, so back up important projects before upgrading.\n\n${breaking}\n`,
    );
    expect(assembleReleaseNotes({ version: "1.0.0", notes: " \n" })).toBe(
      "Apple silicon Stable release for macOS 13 or newer.\n",
    );
    expect(assembleReleaseNotes({ version: "1.0.0" })).toBe(
      "Apple silicon Stable release for macOS 13 or newer.\n",
    );
  });

  it("writes the release notes file the workflow publishes", () => {
    const output = path.join(notesRoot(), "release-notes.md");
    execFileSync("bun", [
      path.join(import.meta.dirname, "desktop-release.ts"),
      "release-notes",
      "--version",
      "999.0.0-alpha.1",
      "--output",
      output,
    ]);
    expect(readFileSync(output, "utf8")).toBe(
      assembleReleaseNotes({ version: "999.0.0-alpha.1" }),
    );
  });
});
