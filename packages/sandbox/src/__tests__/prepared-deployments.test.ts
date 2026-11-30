import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertPreparedDeploymentMount,
  PREPARED_DEPLOYMENT_KEY_PATTERN,
  PreparedDeploymentLog,
  preparedDeploymentKey,
  refusePreparedDeployment,
} from "../prepared-deployments.js";
import {
  offeredCapabilities,
  SANDBOX_CAPABILITIES,
} from "../sandbox-environment.js";

const identity = {
  deploymentArtifactId: "artifact-1",
  artifactDigest: "a".repeat(64),
  transformVersion: "transform-1",
  runtimeVersion: "runtime-1",
};

describe("a prepared deployment's key (ADR 0365)", () => {
  it("is one key for one deployment and image, and another for anything that changes what an install leaves", () => {
    const key = preparedDeploymentKey(identity);
    expect(key).toMatch(PREPARED_DEPLOYMENT_KEY_PATTERN);
    expect(preparedDeploymentKey({ ...identity })).toBe(key);
    const others = [
      { ...identity, deploymentArtifactId: "artifact-2" },
      { ...identity, artifactDigest: "b".repeat(64) },
      { ...identity, transformVersion: "transform-2" },
      { ...identity, runtimeVersion: "runtime-2" },
      { ...identity, variant: "oci:oven/bun:1" },
    ].map(preparedDeploymentKey);
    expect(new Set([key, ...others]).size).toBe(6);
  });

  it("checks the mount a sandbox is handed, and refuses one on a backend that keeps no copies", () => {
    const key = preparedDeploymentKey(identity);
    const mount = { key, path: "/workspace/deployments/a/project" };
    expect(() =>
      assertPreparedDeploymentMount({ ...mount, mode: "start" }),
    ).not.toThrow();
    expect(() =>
      assertPreparedDeploymentMount({ ...mount, key: "../x", mode: "start" }),
    ).toThrow("is not a prepared deployment key");
    for (const bad of [
      "relative/path",
      "/workspace/../etc",
      "/workspace//x",
      "/",
    ])
      expect(() =>
        assertPreparedDeploymentMount({ ...mount, path: bad, mode: "prepare" }),
      ).toThrow("must be absolute");
    expect(() =>
      refusePreparedDeployment({
        preparedDeployment: undefined,
        backend: "Any",
      }),
    ).not.toThrow();
    expect(() =>
      refusePreparedDeployment({
        preparedDeployment: { ...mount, mode: "start" },
        backend: "Microsandbox",
      }),
    ).toThrow("Microsandbox sandboxes cannot start from a prepared deployment");
  });

  it("is not advertised to another machine: only the owning process can use it", () => {
    expect(
      offeredCapabilities([
        SANDBOX_CAPABILITIES.volumes,
        SANDBOX_CAPABILITIES.preparedDeployments,
        SANDBOX_CAPABILITIES.caches,
      ]),
    ).toEqual(["volumes", "caches"]);
    expect(offeredCapabilities(undefined)).toEqual([]);
  });
});

describe("a machine's record of its sealed copies (ADR 0365)", () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "catamorphic-prepared-"));
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("keeps a copy once sealed, across processes, with when it was last started from", () => {
    const file = path.join(directory, "state", "copies.json");
    const key = preparedDeploymentKey(identity);
    const log = new PreparedDeploymentLog(file);
    expect(log.all()).toEqual([]);
    expect(log.get(key)).toBeUndefined();

    log.seal({
      key,
      deploymentArtifactId: "artifact-1",
      location: "volume-1",
      sealedAt: 1_000,
      usedAt: 1_000,
    });
    log.touch({ key, at: 5_000 });
    // Never backwards: an older start does not hide a newer one.
    log.touch({ key, at: 2_000 });

    const reopened = new PreparedDeploymentLog(file);
    expect(reopened.get(key)).toEqual({
      key,
      deploymentArtifactId: "artifact-1",
      location: "volume-1",
      sealedAt: 1_000,
      usedAt: 5_000,
    });
    // Sealing a key again replaces its record; what it ran on is kept.
    reopened.seal({
      key,
      deploymentArtifactId: "artifact-1",
      location: "volume-2",
      environment: "sha256:image",
      sealedAt: 6_000,
      usedAt: 6_000,
    });
    expect(log.all().map((record) => record.location)).toEqual(["volume-2"]);
    expect(log.get(key)?.environment).toBe("sha256:image");
    log.forget([key]);
    expect(reopened.all()).toEqual([]);
  });

  it("reads a damaged or foreign file as no copies, so they are prepared again", () => {
    const file = path.join(directory, "copies.json");
    const log = new PreparedDeploymentLog(file);
    fs.writeFileSync(file, "{not json");
    expect(log.all()).toEqual([]);
    fs.writeFileSync(
      file,
      JSON.stringify([
        { key: "not-a-key", deploymentArtifactId: "a", location: "x" },
        { key: preparedDeploymentKey(identity), location: 3 },
        "text",
      ]),
    );
    expect(log.all()).toEqual([]);
  });
});
