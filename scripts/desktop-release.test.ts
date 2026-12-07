import { execFileSync } from "node:child_process";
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
  desktopReleaseKind,
  desktopUpdateMetadataName,
  moveNextReleaseNotes,
  renderHomebrewCask,
  rewriteDesktopUpdateMetadata,
  verifyDesktopRelease,
  verifyReleaseNotes,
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
  it("renders the preview cask for the tagged GitHub DMG", () => {
    const cask = renderHomebrewCask({
      version: "0.1.0-alpha.1",
      sha256: "a".repeat(64),
      channel: "preview",
    });

    expect(cask).toContain('cask "work@alpha"');
    expect(cask).toContain('version "0.1.0-alpha.1"');
    expect(cask).toContain(`sha256 "${"a".repeat(64)}"`);
    expect(cask).toContain(
      "releases/download/desktop-v#{version}/Work-#{version}-arm64.dmg",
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
  it("derives the channel filename and points artifacts at the tagged release", () => {
    const version = "0.1.0-alpha.2";
    expect(desktopUpdateMetadataName(version)).toBe("alpha-mac.yml");

    const metadata = rewriteDesktopUpdateMetadata({
      version,
      content: `version: ${version}\nfiles:\n  - url: Work-${version}-arm64.zip\n    sha512: zip-sha\npath: Work-${version}-arm64.dmg\nsha512: dmg-sha\n`,
    });

    expect(metadata).toContain(
      `releases/download/desktop-v${version}/Work-${version}-arm64.zip`,
    );
    expect(metadata).toContain(
      `releases/download/desktop-v${version}/Work-${version}-arm64.dmg`,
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
