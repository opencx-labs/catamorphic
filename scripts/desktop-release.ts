import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DESKTOP_TAG_PREFIX = "desktop-v";
const RELEASE_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256 = /^[a-f0-9]{64}$/;
/** Public origin of the desktop downloads bucket (ADR 0393). */
export const DESKTOP_DOWNLOADS_ORIGIN = "https://downloads.work.software";
/** A published version's objects never change, so caches may keep them. */
export const VERSIONED_CACHE_CONTROL = "public, max-age=31536000, immutable";
/** A channel's fixed-name copy moves with every release of that channel. */
export const CHANNEL_CACHE_CONTROL = "public, max-age=300";

export function verifyDesktopRelease(input: {
  tag: string;
  packageVersion: string;
}): { version: string; kind: DesktopReleaseKind } {
  if (!input.tag.startsWith(DESKTOP_TAG_PREFIX)) {
    throw new Error(
      `Desktop release tag must start with ${DESKTOP_TAG_PREFIX}`,
    );
  }
  const version = input.tag.slice(DESKTOP_TAG_PREFIX.length);
  const kind = desktopReleaseKind(version);
  if (version !== input.packageVersion) {
    throw new Error(
      `Desktop release tag version ${version} does not match package version ${input.packageVersion}`,
    );
  }
  return { version, kind };
}

export type DesktopReleaseKind = "stable" | "preview";

export function desktopReleaseKind(version: string): DesktopReleaseKind {
  if (!RELEASE_VERSION.test(version)) {
    throw new Error(`Desktop release version must be valid SemVer: ${version}`);
  }
  const prerelease = version.includes("-")
    ? version.slice(version.indexOf("-") + 1)
    : undefined;
  if (!prerelease) return "stable";
  if (!/^alpha\.(0|[1-9]\d*)$/.test(prerelease)) {
    throw new Error(
      `Desktop preview versions must use the alpha prerelease channel: ${version}`,
    );
  }
  return "preview";
}

export function renderHomebrewCask(input: {
  version: string;
  sha256: string;
  channel: DesktopReleaseKind;
}): string {
  desktopReleaseKind(input.version);
  if (!SHA256.test(input.sha256)) {
    throw new Error(
      "Homebrew cask SHA-256 must be 64 lowercase hexadecimal characters",
    );
  }

  const token = input.channel === "stable" ? "work" : "work@alpha";
  const conflictingToken = input.channel === "stable" ? "work@alpha" : "work";

  return `cask "${token}" do
  version "${input.version}"
  sha256 "${input.sha256}"

  url "${DESKTOP_DOWNLOADS_ORIGIN}/desktop/#{version}/Work-#{version}-arm64.dmg"
  name "Work"
  desc "Local-first workspace for projects, agents, workflows, and apps"
  homepage "https://work.software/"

  auto_updates true
  conflicts_with cask: "${conflictingToken}"
  depends_on arch: :arm64
  depends_on macos: :ventura

  app "Work.app"

  zap trash: [
    "~/Library/Application Support/Work",
    "~/Library/Logs/Work",
    "~/Library/Preferences/software.work.desktop.plist",
    "~/Library/Saved Application State/software.work.desktop.savedState",
  ]
end
`;
}

export function desktopUpdateMetadataName(version: string): string {
  return desktopReleaseKind(version) === "stable"
    ? "latest-mac.yml"
    : "alpha-mac.yml";
}

export function rewriteDesktopUpdateMetadata(input: {
  version: string;
  content: string;
}): string {
  const metadataName = desktopUpdateMetadataName(input.version);
  let content = input.content;
  for (const extension of ["dmg", "zip"] as const) {
    const artifact = `Work-${input.version}-arm64.${extension}`;
    if (!content.includes(artifact)) {
      throw new Error(`${metadataName} does not reference ${artifact}`);
    }
    const url = desktopDownloadUrl({ version: input.version, file: artifact });
    content = content.replaceAll(artifact, url);
  }
  return content;
}

/** The bucket key of a file published for a version. */
export function desktopDownloadKey(input: {
  version: string;
  file: string;
}): string {
  desktopReleaseKind(input.version);
  return `desktop/${input.version}/${input.file}`;
}

export function desktopDownloadUrl(input: {
  version: string;
  file: string;
}): string {
  return `${DESKTOP_DOWNLOADS_ORIGIN}/${desktopDownloadKey(input)}`;
}

export interface DesktopDownloadObject {
  /** The file's name in the release directory and under its version. */
  file: string;
  key: string;
  contentType: string;
}

const CHECKSUMS_FILE = "SHA256SUMS.txt";

/**
 * What one version publishes, in upload order. The checksum file goes last:
 * its presence in the bucket means every other file of the version is there.
 */
export function desktopVersionedObjects(
  version: string,
): DesktopDownloadObject[] {
  const dmg = `Work-${version}-arm64.dmg`;
  const zip = `Work-${version}-arm64.zip`;
  const files: Array<[string, string]> = [
    [dmg, "application/x-apple-diskimage"],
    [`${dmg}.blockmap`, "application/octet-stream"],
    [zip, "application/zip"],
    [`${zip}.blockmap`, "application/octet-stream"],
    [desktopUpdateMetadataName(version), "text/yaml; charset=utf-8"],
    [CHECKSUMS_FILE, "text/plain; charset=utf-8"],
  ];
  return files.map(([file, contentType]) => ({
    file,
    key: desktopDownloadKey({ version, file }),
    contentType,
  }));
}

/**
 * The fixed-name DMG the website's Download button links to, per channel. A
 * Stable release moves both, as it advances both update feeds.
 */
export function desktopChannelDownloadKeys(version: string): string[] {
  return desktopReleaseKind(version) === "stable"
    ? ["desktop/stable/Work-arm64.dmg", "desktop/preview/Work-arm64.dmg"]
    : ["desktop/preview/Work-arm64.dmg"];
}

export interface FileFingerprint {
  sha256: string;
  size: number;
}

/** A bucket object; `sha256` is the checksum recorded when it was written. */
export interface StoredObject {
  size: number;
  sha256?: string;
}

/**
 * Versioned objects are written once. A copy already in the bucket is kept
 * when it is the same file; a different file under a published name is an
 * error, never an overwrite.
 */
export function versionedObjectAction(input: {
  key: string;
  local: FileFingerprint;
  remote: StoredObject | null;
}): "upload" | "skip" {
  if (!input.remote) return "upload";
  if (
    input.remote.sha256 === input.local.sha256 &&
    input.remote.size === input.local.size
  )
    return "skip";
  throw new VersionConflictError(
    input.remote.sha256
      ? `${input.key} is already published with SHA-256 ${input.remote.sha256}; this build has ${input.local.sha256}`
      : `${input.key} is already published without a recorded SHA-256`,
  );
}

class VersionConflictError extends Error {}

export type VersionedPublicationPlan =
  | { kind: "write"; uploads: string[] }
  /** An earlier build published the whole version: its files are the release. */
  | { kind: "published"; conflicts: string[] };

export function planVersionedPublication(
  objects: Array<{
    key: string;
    local: FileFingerprint;
    remote: StoredObject | null;
  }>,
): VersionedPublicationPlan {
  const uploads: string[] = [];
  const conflicts: string[] = [];
  for (const object of objects) {
    try {
      if (versionedObjectAction(object) === "upload") uploads.push(object.key);
    } catch (error) {
      if (!(error instanceof VersionConflictError)) throw error;
      conflicts.push(error.message);
    }
  }
  if (conflicts.length === 0) return { kind: "write", uploads };
  // The checksum file is written last, so with every object present the
  // version was published completely, possibly with its feed already
  // pointing at it. A rerun adopts it rather than failing the release.
  if (objects.every((object) => object.remote !== null))
    return { kind: "published", conflicts };
  throw new Error(
    [
      "An earlier build published part of this version with different files:",
      ...conflicts.map((conflict) => `  ${conflict}`),
      "Published objects are never replaced. Release a new version, or see RELEASING.md for removing an incomplete version that no feed references.",
    ].join("\n"),
  );
}

/** Reads `shasum -a 256` output into file name and checksum pairs. */
export function parseChecksums(content: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    const match = /^([a-f0-9]{64}) [ *](.+)$/.exec(line);
    if (!match?.[1] || !match[2])
      throw new Error(`Unreadable checksum line: ${line}`);
    checksums.set(match[2], match[1]);
  }
  return checksums;
}

export interface DesktopDownloadStore {
  head(key: string): Promise<StoredObject | null>;
  get(key: string): Promise<string>;
  put(input: {
    key: string;
    path: string;
    contentType: string;
    cacheControl: string;
    sha256: string;
    md5: string;
  }): Promise<void>;
  copy(input: {
    sourceKey: string;
    key: string;
    contentType: string;
    cacheControl: string;
    contentDisposition: string;
    sha256: string;
  }): Promise<void>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string> },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body: { cancel(): Promise<void> } | null;
}>;

/**
 * Whether a public URL serves the whole object: a one-byte range request
 * reports the full size without downloading it, and shows the range
 * support that differential updates need.
 */
export async function publicDownloadSize(input: {
  url: string;
  fetch: FetchLike;
}): Promise<number | null> {
  const response = await input.fetch(input.url, {
    method: "GET",
    headers: { range: "bytes=0-0", "accept-encoding": "identity" },
  });
  await response.body?.cancel().catch(() => {});
  if (response.status === 206) {
    const total = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    return total?.[1] ? Number(total[1]) : null;
  }
  if (response.status === 200) {
    const length = response.headers.get("content-length");
    return length ? Number(length) : null;
  }
  return null;
}

export async function verifyPublicDownload(input: {
  url: string;
  size: number;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  attempts?: number;
  delayMs?: number;
}): Promise<void> {
  const attempts = input.attempts ?? 10;
  let last = "no answer";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const size = await publicDownloadSize(input);
      if (size === input.size) return;
      last = size === null ? "no size" : `${size} bytes`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (attempt < attempts) await input.sleep(input.delayMs ?? 20_000);
  }
  throw new Error(
    `${input.url} is not publicly available with ${input.size} bytes (last answer: ${last})`,
  );
}

async function fingerprint(
  file: string,
): Promise<FileFingerprint & { md5: string }> {
  const sha256 = createHash("sha256");
  const md5 = createHash("md5");
  for await (const chunk of createReadStream(file)) {
    sha256.update(chunk);
    md5.update(chunk);
  }
  return {
    sha256: sha256.digest("hex"),
    md5: md5.digest("base64"),
    size: statSync(file).size,
  };
}

/**
 * Publishes one version to the downloads bucket and confirms the public
 * origin serves it before anything points at it: versioned files first,
 * write-once, then the channels' fixed-name DMG. When an earlier build of
 * the same version is already published, its checksum file and update
 * metadata replace the local ones, so the casks and feeds that follow
 * describe the files people actually download.
 */
export async function publishDesktopDownloads(input: {
  version: string;
  directory: string;
  store: DesktopDownloadStore;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}): Promise<{ adopted: boolean }> {
  const objects = await Promise.all(
    desktopVersionedObjects(input.version).map(async (object) => {
      const local = await fingerprint(path.join(input.directory, object.file));
      const remote = await input.store.head(object.key);
      return { ...object, local, remote };
    }),
  );
  const plan = planVersionedPublication(objects);
  const sizes = new Map<string, number>();
  if (plan.kind === "write") {
    for (const object of objects) {
      sizes.set(object.key, object.local.size);
      if (!plan.uploads.includes(object.key)) {
        input.log(`${object.key} is already published with this content`);
        continue;
      }
      input.log(`Uploading ${object.key}`);
      await input.store.put({
        key: object.key,
        path: path.join(input.directory, object.file),
        contentType: object.contentType,
        cacheControl: VERSIONED_CACHE_CONTROL,
        sha256: object.local.sha256,
        md5: object.local.md5,
      });
      const written = await input.store.head(object.key);
      if (
        written?.sha256 !== object.local.sha256 ||
        written.size !== object.local.size
      )
        throw new Error(`${object.key} did not read back as written`);
    }
  } else {
    input.log(
      [
        `Work ${input.version} is already published by an earlier build; this build's files are not uploaded:`,
        ...plan.conflicts.map((conflict) => `  ${conflict}`),
      ].join("\n"),
    );
    const checksums = parseChecksums(
      await input.store.get(
        desktopDownloadKey({ version: input.version, file: CHECKSUMS_FILE }),
      ),
    );
    for (const object of objects) {
      const remote = object.remote;
      if (!remote) throw new Error(`${object.key} is missing`);
      sizes.set(object.key, remote.size);
      if (object.file === CHECKSUMS_FILE) continue;
      if (!remote.sha256 || checksums.get(object.file) !== remote.sha256)
        throw new Error(
          `${object.key} does not match the published ${CHECKSUMS_FILE}`,
        );
    }
    for (const file of [
      desktopUpdateMetadataName(input.version),
      CHECKSUMS_FILE,
    ]) {
      const content = await input.store.get(
        desktopDownloadKey({ version: input.version, file }),
      );
      writeFileSync(path.join(input.directory, file), content, "utf8");
    }
  }

  for (const object of objects) {
    const url = `${DESKTOP_DOWNLOADS_ORIGIN}/${object.key}`;
    const size = sizes.get(object.key) ?? object.local.size;
    await verifyPublicDownload({
      url,
      size,
      fetch: input.fetch,
      sleep: input.sleep,
    });
    input.log(`${url} serves ${size} bytes`);
  }

  const dmg = objects[0];
  const dmgSha256 =
    plan.kind === "published" ? dmg?.remote?.sha256 : dmg?.local.sha256;
  if (!dmg || !dmgSha256) throw new Error("The DMG has no checksum");
  for (const key of desktopChannelDownloadKeys(input.version)) {
    input.log(`Pointing ${key} at ${dmg.key}`);
    await input.store.copy({
      sourceKey: dmg.key,
      key,
      contentType: dmg.contentType,
      cacheControl: CHANNEL_CACHE_CONTROL,
      contentDisposition: `attachment; filename="${dmg.file}"`,
      sha256: dmgSha256,
    });
    const copied = await input.store.head(key);
    if (copied?.sha256 !== dmgSha256)
      throw new Error(`${key} does not hold ${dmg.key}`);
  }
  return { adopted: plan.kind === "published" };
}

/** Pulls the recorded size and checksum out of `aws s3api head-object`. */
export function parseHeadObject(output: string): StoredObject {
  const value: unknown = JSON.parse(output);
  if (typeof value !== "object" || value === null)
    throw new Error("head-object returned no object");
  const size = Reflect.get(value, "ContentLength");
  if (typeof size !== "number")
    throw new Error("head-object returned no ContentLength");
  const metadata: unknown = Reflect.get(value, "Metadata");
  const sha256 =
    typeof metadata === "object" && metadata !== null
      ? Reflect.get(metadata, "sha256")
      : undefined;
  return typeof sha256 === "string" ? { size, sha256 } : { size };
}

/** The bucket through R2's S3 API, with the `aws` command-line client. */
export function awsDownloadStore(input: {
  bucket: string;
  endpoint: string;
}): DesktopDownloadStore {
  const env = {
    ...process.env,
    AWS_DEFAULT_REGION: "auto",
    // The upload sends Content-MD5; newer clients' default trailing
    // checksums are not needed with it.
    AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
    AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
  };
  const aws = (args: string[]) =>
    new Promise<{ stdout: string; stderr: string; failed: boolean }>(
      (resolve) => {
        execFile(
          "aws",
          [
            "s3api",
            ...args,
            "--bucket",
            input.bucket,
            "--endpoint-url",
            input.endpoint,
            "--output",
            "json",
          ],
          { env, maxBuffer: 16 * 1024 * 1024 },
          (error, stdout, stderr) =>
            resolve({ stdout, stderr, failed: error !== null }),
        );
      },
    );
  const run = async (args: string[]) => {
    const result = await aws(args);
    if (result.failed)
      throw new Error(`aws s3api ${args[0]} failed: ${result.stderr.trim()}`);
    return result.stdout;
  };
  return {
    async head(key) {
      const result = await aws(["head-object", "--key", key]);
      if (!result.failed) return parseHeadObject(result.stdout);
      if (/\(404\)|Not Found/i.test(result.stderr)) return null;
      throw new Error(`aws s3api head-object failed: ${result.stderr.trim()}`);
    },
    async get(key) {
      const directory = mkdtempSync(path.join(tmpdir(), "work-download-"));
      try {
        const file = path.join(directory, "object");
        await run(["get-object", "--key", key, file]);
        return readFileSync(file, "utf8");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    async put(object) {
      await run([
        "put-object",
        "--key",
        object.key,
        "--body",
        object.path,
        "--content-type",
        object.contentType,
        "--cache-control",
        object.cacheControl,
        "--content-md5",
        object.md5,
        "--metadata",
        `sha256=${object.sha256}`,
      ]);
    },
    async copy(object) {
      await run([
        "copy-object",
        "--key",
        object.key,
        "--copy-source",
        `${input.bucket}/${object.sourceKey}`,
        "--metadata-directive",
        "REPLACE",
        "--content-type",
        object.contentType,
        "--cache-control",
        object.cacheControl,
        "--content-disposition",
        object.contentDisposition,
        "--metadata",
        `sha256=${object.sha256}`,
      ]);
    },
  };
}

function environment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

/** Pull requests that break an operator's or embedder's setup add here. */
export const NEXT_RELEASE_NOTES = "docs/releases/next.md";

export function releaseNotesPath(version: string): string {
  desktopReleaseKind(version);
  return `docs/releases/${version}.md`;
}

function readNotes(filename: string): string {
  return existsSync(filename) ? readFileSync(filename, "utf8").trim() : "";
}

/**
 * Versioning gives the collected notes their version and leaves an empty
 * next.md. Returns the versioned file, or undefined when there were none.
 */
export function moveNextReleaseNotes(input: {
  rootPath: string;
  version: string;
}): string | undefined {
  const versioned = releaseNotesPath(input.version);
  const next = path.join(input.rootPath, NEXT_RELEASE_NOTES);
  const notes = readNotes(next);
  if (!notes) return undefined;
  const target = path.join(input.rootPath, versioned);
  if (existsSync(target))
    throw new Error(
      `${versioned} already exists; merge ${NEXT_RELEASE_NOTES} into it by hand`,
    );
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${notes}\n`);
  writeFileSync(next, "");
  return versioned;
}

/** A release cannot leave its notes behind in next.md. */
export function verifyReleaseNotes(input: { rootPath: string }): void {
  if (readNotes(path.join(input.rootPath, NEXT_RELEASE_NOTES)))
    throw new Error(
      `${NEXT_RELEASE_NOTES} has notes no release carries; run release:version to give them this release's version`,
    );
}

const CHANNEL_NOTES: Record<DesktopReleaseKind, string> = {
  preview:
    "Apple silicon Preview release for macOS 13 or newer. Preview builds may contain regressions, so back up important projects before upgrading.",
  stable: "Apple silicon Stable release for macOS 13 or newer.",
};

/**
 * The text above GitHub's generated list of pull requests: the channel
 * sentence, then the version's notes when it has any.
 */
export function assembleReleaseNotes(input: {
  version: string;
  notes?: string;
}): string {
  const channel = CHANNEL_NOTES[desktopReleaseKind(input.version)];
  const notes = input.notes?.trim();
  return notes ? `${channel}\n\n${notes}\n` : `${channel}\n`;
}

function option(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing required option ${name}`);
  return value;
}

function caskChannel(value: string): DesktopReleaseKind {
  if (value === "stable" || value === "preview") return value;
  throw new Error(`Desktop cask channel must be stable or preview: ${value}`);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "verify") {
    const result = verifyDesktopRelease({
      tag: option("--tag"),
      packageVersion: option("--package-version"),
    });
    process.stdout.write(`${result.version}\n`);
    return;
  }
  if (command === "release-kind") {
    process.stdout.write(`${desktopReleaseKind(option("--version"))}\n`);
    return;
  }
  if (command === "write-cask") {
    const output = option("--output");
    const cask = renderHomebrewCask({
      version: option("--version"),
      sha256: option("--sha256"),
      channel: caskChannel(option("--channel")),
    });
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, cask, "utf8");
    return;
  }
  if (command === "update-metadata-name") {
    process.stdout.write(`${desktopUpdateMetadataName(option("--version"))}\n`);
    return;
  }
  if (command === "prepare-update-metadata") {
    const input = option("--input");
    const content = rewriteDesktopUpdateMetadata({
      version: option("--version"),
      content: readFileSync(input, "utf8"),
    });
    writeFileSync(input, content, "utf8");
    return;
  }
  if (command === "publish-downloads") {
    await publishDesktopDownloads({
      version: option("--version"),
      directory: option("--directory"),
      store: awsDownloadStore({
        bucket: environment("R2_BUCKET"),
        endpoint: `https://${environment("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
      }),
      fetch: (url, init) => fetch(url, init),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => process.stdout.write(`${line}\n`),
    });
    return;
  }
  if (command === "release-notes") {
    const version = option("--version");
    const rootPath = path.resolve(import.meta.dirname, "..");
    const notes = assembleReleaseNotes({
      version,
      notes: readNotes(path.join(rootPath, releaseNotesPath(version))),
    });
    writeFileSync(option("--output"), notes, "utf8");
    return;
  }
  throw new Error(
    "Usage: desktop-release.ts <verify|release-kind|write-cask|update-metadata-name|prepare-update-metadata|publish-downloads|release-notes> [options]",
  );
}

if (import.meta.main) await main();
