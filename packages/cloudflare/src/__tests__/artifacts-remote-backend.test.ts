import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nativeGit, RefMovedError } from "@catamorphic/git";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArtifactsClient } from "../artifacts-client.js";
import { ArtifactsRemoteBackend } from "../artifacts-remote-backend.js";

const tenantId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const mainRef = "refs/heads/main";
const watcherRef = "refs/heads/work/watchers/fixture";
const AUTHOR = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

let directory: string;
/** A bare repository on disk standing in for the Artifacts repository. */
let remote: string;
let backend: ArtifactsRemoteBackend;
let sha: string;

/** A new commit in the stand-in remote, on top of `parent` when given. */
async function remoteCommit(message: string, parent?: string) {
  return (
    await nativeGit(remote, [
      ...AUTHOR,
      "commit-tree",
      EMPTY_TREE,
      ...(parent ? ["-p", parent] : []),
      "-m",
      message,
    ])
  ).trim();
}

const remoteRef = (ref: string) =>
  nativeGit(remote, ["rev-parse", "--verify", "--quiet", ref]).then(
    (output) => output.trim(),
    () => null,
  );

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "artifacts-mirror-test-"));
  remote = path.join(directory, "remote.git");
  await mkdir(remote);
  await nativeGit(remote, ["init", "--bare", "--quiet", "-b", "main"]);
  await nativeGit(remote, ["hash-object", "-w", "-t", "tree", "/dev/null"]);
  sha = await remoteCommit("first");
  for (const ref of [mainRef, watcherRef])
    await nativeGit(remote, ["update-ref", ref, sha]);
  const client = new ArtifactsClient({
    accountId: "fixture",
    apiToken: "fixture",
    namespace: "fixture",
  });
  vi.spyOn(client, "getRepo").mockResolvedValue({
    id: "fixture",
    name: "fixture",
    defaultBranch: "main",
    remote,
  });
  vi.spyOn(client, "createToken").mockResolvedValue({
    id: "fixture",
    plaintext: "fixture",
    scope: "write",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  backend = new ArtifactsRemoteBackend({
    client,
    cachePath: path.join(directory, "mirrors"),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

it("does not resurrect a watcher ref deleted by another server", async () => {
  // This server has seen the ref; another then retires it.
  await backend.withOrigin(tenantId, projectId, (origin) =>
    origin.resolveRef(watcherRef),
  );
  await nativeGit(remote, ["update-ref", "-d", watcherRef]);
  expect(
    await backend.withOrigin(tenantId, projectId, (origin) =>
      origin.resolveRef(watcherRef),
    ),
  ).toBeNull();
  expect(await remoteRef(watcherRef)).toBeNull();
});

it("publishes watcher retirement once and preserves unrelated refs", async () => {
  await backend.withOrigin(tenantId, projectId, (origin) =>
    origin.deleteRef({ ref: watcherRef }),
  );
  expect(await remoteRef(watcherRef)).toBeNull();
  expect(
    await backend.withOrigin(tenantId, projectId, (origin) =>
      origin.resolveRef(watcherRef),
    ),
  ).toBeNull();
  expect(
    await backend.withOrigin(tenantId, projectId, (origin) =>
      origin.resolveRef(mainRef),
    ),
  ).toBe(sha);
  expect(await remoteRef(mainRef)).toBe(sha);
});

it("serializes mirror callbacks and discards unpublished refs after a failed callback", async () => {
  const entered = deferred();
  const release = deferred();
  const unpublishedRef = "refs/heads/unpublished";
  const first = backend.withOrigin(tenantId, projectId, async (origin) => {
    await origin.updateRef({ ref: unpublishedRef, sha });
    entered.resolve();
    await release.promise;
    throw new Error("Callback failed");
  });
  await entered.promise;
  let secondEntered = false;
  const second = backend.withOrigin(tenantId, projectId, async (origin) => {
    secondEntered = true;
    expect(await origin.resolveRef(unpublishedRef)).toBeNull();
  });
  const settled = Promise.allSettled([first, second]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondEntered).toBe(false);
  } finally {
    release.resolve();
  }
  expect((await settled).map((result) => result.status)).toEqual([
    "rejected",
    "fulfilled",
  ]);
  expect(await remoteRef(unpublishedRef)).toBeNull();
});

it("reports a rejected remote deletion instead of acknowledging retirement", async () => {
  await nativeGit(remote, ["config", "receive.denyDeletes", "true"]);
  await expect(
    backend.withOrigin(tenantId, projectId, (origin) =>
      origin.deleteRef({ ref: watcherRef }),
    ),
  ).rejects.toThrow(/refused to delete/);
  expect(await remoteRef(watcherRef)).toBe(sha);
});

it("keeps members' drafts out of repositories sandboxes can clone (ADR 0191)", async () => {
  expect(await backend.draftSupport()).toMatchObject({ supported: false });
});

it("pushes a compare-and-swap that names what it replaces and reports a lost race", async () => {
  const commit = (parent: string, message: string) =>
    new TextEncoder().encode(
      `tree ${EMPTY_TREE}\nparent ${parent}\nauthor Test <test@example.com> 1700000000 +0000\ncommitter Test <test@example.com> 1700000000 +0000\n\n${message}\n`,
    );
  const next = await backend.withOrigin(tenantId, projectId, async (origin) => {
    const written = await origin.writeObject({
      type: "commit",
      data: commit(sha, "second"),
    });
    await origin.updateRef({ ref: mainRef, sha: written, expected: sha });
    return written;
  });
  expect(await remoteRef(mainRef)).toBe(next);

  // Another server moves the branch while this one prepares its update.
  const theirs = await remoteCommit("theirs", next);
  await expect(
    backend.withOrigin(tenantId, projectId, async (origin) => {
      const written = await origin.writeObject({
        type: "commit",
        data: commit(next, "third"),
      });
      await nativeGit(remote, ["update-ref", mainRef, theirs]);
      await origin.updateRef({ ref: mainRef, sha: written, expected: next });
    }),
  ).rejects.toBeInstanceOf(RefMovedError);
  expect(await remoteRef(mainRef)).toBe(theirs);
});

it("keeps forcing unconditional updates", async () => {
  // A commit that does not descend from what the branch holds.
  const unrelated = await backend.withOrigin(
    tenantId,
    projectId,
    async (origin) => {
      const written = await origin.writeObject({
        type: "commit",
        data: new TextEncoder().encode(
          `tree ${EMPTY_TREE}\nauthor Test <test@example.com> 1700000001 +0000\ncommitter Test <test@example.com> 1700000001 +0000\n\nunrelated\n`,
        ),
      });
      await origin.updateRef({ ref: watcherRef, sha: written });
      return written;
    },
  );
  expect(await remoteRef(watcherRef)).toBe(unrelated);
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
