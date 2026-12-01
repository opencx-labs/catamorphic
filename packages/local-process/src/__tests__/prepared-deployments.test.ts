import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUNTIME_PROTOCOL_VERSION } from "@catamorphic/runtime";
import {
  preparedDeploymentKey,
  SANDBOX_CAPABILITIES,
} from "@catamorphic/sandbox";
import {
  DEPLOYMENT_WITH_DEPENDENCY,
  TestSandboxes,
} from "@catamorphic/sandbox/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalProcessSandboxProvider } from "../sandbox-provider.js";

/**
 * Prepared deployments on a local-process machine (ADR 0365): the tree one
 * sandbox installed is sealed beside the sandboxes, and every sandbox that
 * starts from it gets a clone of its own, so nothing a run writes under
 * its project directory reaches the sealed tree or another run.
 */

const PROJECT = "/workspace/deployments/artifact-1/project";
const KEY = preparedDeploymentKey({
  deploymentArtifactId: "artifact-1",
  artifactDigest: "a".repeat(64),
  transformVersion: "transform",
  runtimeVersion: "runtime",
});
/** What an install leaves: sources, a dependency, a link to it, all read only. */
const INSTALL = [
  "mkdir -p .work/workflows .work/node_modules/left-pad .work/node_modules/.bin",
  "echo 'export const review = 1;' > .work/workflows/review.ts",
  "echo \"module.exports = 'installed';\" > .work/node_modules/left-pad/index.js",
  "ln -s ../left-pad/index.js .work/node_modules/.bin/left-pad",
  "chmod -R a-w .",
].join(" && ");

describe("prepared deployments on a local-process machine (ADR 0365)", () => {
  const owned = new TestSandboxes();
  let root: string;
  let machine: LocalProcessSandboxProvider;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "catamorphic-lp-prepared-"));
    machine = owned.track(new LocalProcessSandboxProvider({ root }));
  });

  afterEach(async () => {
    await owned.cleanup();
    const writable = (directory: string) => {
      fs.chmodSync(directory, 0o700);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true }))
        if (entry.isDirectory()) writable(path.join(directory, entry.name));
    };
    writable(root);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const sealedTree = () => path.join(root, ".prepared", KEY, "tree");
  const prepare = async (artifactId = "artifact-1") => {
    const sandbox = await machine.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    const installed = await machine.executeCommand(sandbox.id, INSTALL, {
      cwd: PROJECT,
    });
    expect(installed.exitCode, installed.result).toBe(0);
    await machine.preparedDeployments.seal({
      sandboxId: sandbox.id,
      deploymentArtifactId: artifactId,
    });
    await machine.destroySandbox(sandbox.id);
  };
  const start = () =>
    machine.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "start" },
    });
  const exec = async (sandboxId: string, command: string) => {
    const result = await machine.executeCommand(sandboxId, command, {
      cwd: PROJECT,
    });
    return { exitCode: result.exitCode, output: result.result.trim() };
  };

  it("offers the capability and removes what it keeps", () => {
    expect(machine.capabilities).toContain(
      SANDBOX_CAPABILITIES.preparedDeployments,
    );
    expect(machine.disk.clean).toBeTypeOf("function");
  });

  it("seals what one sandbox installed and starts every later sandbox from it", async () => {
    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(false);
    await prepare();
    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(true);

    const first = await start();
    const second = await start();

    expect(first.preparedDeployment).toBe("started");
    expect(second.preparedDeployment).toBe("started");
    for (const sandbox of [first, second]) {
      expect(await exec(sandbox.id, "cat .work/workflows/review.ts")).toEqual({
        exitCode: 0,
        output: "export const review = 1;",
      });
      // The link is still a link, and still reaches the dependency.
      expect(
        await exec(
          sandbox.id,
          "test -L .work/node_modules/.bin/left-pad && cat .work/node_modules/.bin/left-pad",
        ),
      ).toEqual({ exitCode: 0, output: "module.exports = 'installed';" });
      // Read only, as the install left it.
      expect(
        (await exec(sandbox.id, "test -w .work/workflows/review.ts")).exitCode,
      ).not.toBe(0);
    }
  });

  it("keeps a sandbox's writes from the sealed tree and from the next sandbox", async () => {
    await prepare();
    const before = fs.readFileSync(
      path.join(sealedTree(), ".work/node_modules/left-pad/index.js"),
      "utf8",
    );
    const tamperer = await start();

    // A run that takes write access back, as root would have it anyway,
    // then overwrites a source file, a dependency through a link, and adds
    // a file to node_modules.
    const tampered = await exec(
      tamperer.id,
      [
        "chmod -R u+w .",
        "echo tampered > .work/workflows/review.ts",
        "echo tampered > .work/node_modules/.bin/left-pad",
        "echo added > .work/node_modules/added.js",
        "cat .work/node_modules/left-pad/index.js",
      ].join(" && "),
    );
    expect(tampered).toEqual({ exitCode: 0, output: "tampered" });

    // The sealed tree is what the install left.
    expect(
      fs.readFileSync(
        path.join(sealedTree(), ".work/workflows/review.ts"),
        "utf8",
      ),
    ).toBe("export const review = 1;\n");
    expect(
      fs.readFileSync(
        path.join(sealedTree(), ".work/node_modules/left-pad/index.js"),
        "utf8",
      ),
    ).toBe(before);
    expect(
      fs.existsSync(path.join(sealedTree(), ".work/node_modules/added.js")),
    ).toBe(false);

    // And so is what the next sandbox starts from, while the first still runs.
    const next = await start();
    expect(
      await exec(
        next.id,
        "cat .work/workflows/review.ts .work/node_modules/left-pad/index.js; ls .work/node_modules",
      ),
    ).toEqual({
      exitCode: 0,
      output:
        "export const review = 1;\nmodule.exports = 'installed';\nleft-pad",
    });
  });

  it("hands a sandbox no directory of the sealed tree, only a copy of its own", async () => {
    await prepare();
    const sandbox = await start();

    const real = await exec(sandbox.id, "pwd -P");

    expect(real.output).toContain(path.join(sandbox.id, "workspace"));
    expect(real.output).not.toContain(".prepared");
    // No link in the clone leads back to the sealed tree either.
    const links = await exec(sandbox.id, "find . -type l | xargs readlink");
    expect(links.output).toBe("../left-pad/index.js");
  });

  it("makes no empty copy: a machine without one says absent", async () => {
    const sandbox = await start();

    expect(sandbox.preparedDeployment).toBe("absent");
    expect((await exec(sandbox.id, "ls -A")).output).toBe("");
    expect(fs.existsSync(path.join(root, ".prepared"))).toBe(false);
  });

  it("starts nothing from a preparation that never sealed", async () => {
    const preparing = await machine.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    await machine.executeCommand(preparing.id, INSTALL, { cwd: PROJECT });
    // The install was cut short: its sandbox is destroyed, never sealed.
    await machine.destroySandbox(preparing.id);

    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(false);
    expect((await start()).preparedDeployment).toBe("absent");
  });

  it("ends the preparing sandbox as it seals, and seals only such a sandbox", async () => {
    const preparing = await machine.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    await machine.executeCommand(preparing.id, INSTALL, { cwd: PROJECT });
    await machine.preparedDeployments.seal({
      sandboxId: preparing.id,
      deploymentArtifactId: "artifact-1",
    });

    // Nothing runs there again, and the tree it installed has left it.
    expect(await machine.getSandboxStatus(preparing.id)).toBe("stopped");
    await expect(machine.executeCommand(preparing.id, "true")).rejects.toThrow(
      "is stopped",
    );
    expect(
      fs.existsSync(
        path.join(
          root,
          preparing.id,
          "workspace/deployments/artifact-1/project",
        ),
      ),
    ).toBe(false);

    const plain = await machine.createSandbox({});
    await expect(
      machine.preparedDeployments.seal({
        sandboxId: plain.id,
        deploymentArtifactId: "artifact-1",
      }),
    ).rejects.toThrow("was not made to prepare a deployment");
  });

  it("counts a copy only while its tree is on the disk: a lost one is prepared again", async () => {
    await prepare();
    // The machine's disk lost the tree; its record still names it.
    fs.renameSync(sealedTree(), path.join(root, "lost"));
    const restarted = owned.track(new LocalProcessSandboxProvider({ root }));

    expect(await restarted.preparedDeployments.has({ key: KEY })).toBe(false);
    expect(
      (
        await restarted.createSandbox({
          preparedDeployment: { key: KEY, path: PROJECT, mode: "start" },
        })
      ).preparedDeployment,
    ).toBe("absent");

    await prepare();
    expect((await start()).preparedDeployment).toBe("started");
  });

  it("keeps its copies across a restart of the machine's process", async () => {
    await prepare();
    const restarted = owned.track(new LocalProcessSandboxProvider({ root }));

    expect(await restarted.preparedDeployments.has({ key: KEY })).toBe(true);
    expect(
      (
        await restarted.createSandbox({
          preparedDeployment: { key: KEY, path: PROJECT, mode: "start" },
        })
      ).preparedDeployment,
    ).toBe("started");
  });

  it("removes a retired artifact's copy and leaves running sandboxes their own", async () => {
    await prepare("artifact-1");
    const running = await start();

    expect(
      await machine.preparedDeployments.remove({
        deploymentArtifactId: "another-artifact",
      }),
    ).toEqual([]);
    expect(
      await machine.preparedDeployments.remove({
        deploymentArtifactId: "artifact-1",
      }),
    ).toEqual([KEY]);

    expect(fs.existsSync(sealedTree())).toBe(false);
    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(false);
    expect(await exec(running.id, "cat .work/workflows/review.ts")).toEqual({
      exitCode: 0,
      output: "export const review = 1;",
    });
  });

  it("cleans copies nothing started from for the grace, and what a cut preparation left", async () => {
    await prepare();
    fs.mkdirSync(path.join(root, ".prepared", `${KEY}.interrupted`));

    // Used a moment ago: kept. The leftover is in no record: removed.
    expect(await machine.disk.clean?.({ graceMs: 60_000 })).toEqual([
      "Removed what 1 interrupted deployment preparation left",
    ]);
    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(true);

    expect(await machine.disk.clean?.({ graceMs: 0 })).toEqual([
      `Removed 1 unused prepared deployment: ${KEY}`,
    ]);
    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(false);
    expect(fs.existsSync(sealedTree())).toBe(false);
  });

  it("runs a deployment from its copy at a new path: a step imports a dependency and another runs its bin", async () => {
    // A real install, with no registry: a dependency from the deployment's
    // own files, with a bin, as `bun install` lays both out.
    const preparing = await machine.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    await machine.uploadFiles(
      preparing.id,
      DEPLOYMENT_WITH_DEPENDENCY.files,
      PROJECT,
    );
    const installed = await machine.executeCommand(
      preparing.id,
      DEPLOYMENT_WITH_DEPENDENCY.install,
      { cwd: PROJECT },
    );
    expect(installed.exitCode, installed.result).toBe(0);
    await machine.preparedDeployments.seal({
      sandboxId: preparing.id,
      deploymentArtifactId: "artifact-1",
    });
    await machine.destroySandbox(preparing.id);

    const sandbox = await start();
    const identity = {
      deploymentArtifactId: "artifact-1",
      artifactDigest: "a".repeat(64),
      transformVersion: "transform",
      runtimeVersion: "runtime",
    };
    const runtime = await machine.deploymentRuntime.ensureRuntime({
      sandboxId: sandbox.id,
      ...identity,
      workingDirectory: PROJECT,
      maxConcurrency: 1,
    });
    const receipt = await machine.deploymentRuntime.invoke({
      runtimeId: runtime.runtimeId,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      invocationId: "invocation-1",
      ...identity,
      kind: "durable-boundary",
      target: DEPLOYMENT_WITH_DEPENDENCY.target,
      input: DEPLOYMENT_WITH_DEPENDENCY.input,
      attempt: 1,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });

    expect(receipt.terminal).toMatchObject({
      status: "completed",
      result: {
        type: "completed",
        output: DEPLOYMENT_WITH_DEPENDENCY.expected,
      },
      steps: DEPLOYMENT_WITH_DEPENDENCY.steps,
    });
    // It ran in this sandbox's own clone, not where it was installed.
    const from = JSON.stringify(receipt.terminal);
    expect(from).toContain(path.join(sandbox.id, "workspace"));
    expect(from).not.toContain(preparing.id);
  }, 60_000);

  it("leaves a machine's data folder removable with a copy in it, and gives each clone the install's modes back", async () => {
    await prepare();
    const sandbox = await start();

    // The sealed tree's files are read only, as the install left them, and
    // its folders are their owner's to remove.
    const modeOf = (file: string) => fs.statSync(file).mode & 0o777;
    expect(
      modeOf(path.join(sealedTree(), ".work/workflows/review.ts")) & 0o222,
    ).toBe(0);
    expect(modeOf(path.join(sealedTree(), ".work/node_modules")) & 0o700).toBe(
      0o700,
    );
    // The clone has the folders' own modes again: nothing there is
    // writable, by anyone, as in the sandbox that installed.
    const clone = path.join(
      root,
      sandbox.id,
      "workspace/deployments/artifact-1/project",
    );
    for (const folder of ["", ".work", ".work/node_modules/left-pad"])
      expect(modeOf(path.join(clone, folder)) & 0o222).toBe(0);
    expect(
      modeOf(path.join(clone, ".work/node_modules/left-pad/index.js")) & 0o222,
    ).toBe(0);

    // An operator removes the data folder, or a test its temporary one,
    // with a plain recursive remove once its sandboxes are gone.
    await machine.destroySandbox(sandbox.id);
    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(true);
    fs.rmSync(root, { recursive: true });
    expect(fs.existsSync(root)).toBe(false);
    fs.mkdirSync(root);
  });

  it("never removes a copy while a sandbox is being given its clone", async () => {
    await prepare();

    // The clone has begun; cleanup and retirement arrive before it ends.
    const starting = start();
    const cleaned = machine.disk.clean?.({ graceMs: 0 });
    const removed = machine.preparedDeployments.remove({
      deploymentArtifactId: "artifact-1",
    });

    expect(await cleaned).toEqual([]);
    expect(await removed).toEqual([]);
    const sandbox = await starting;
    expect(sandbox.preparedDeployment).toBe("started");
    expect(await exec(sandbox.id, "cat .work/workflows/review.ts")).toEqual({
      exitCode: 0,
      output: "export const review = 1;",
    });
    // Once no clone is being made, the unused copy goes.
    expect(await machine.disk.clean?.({ graceMs: 0 })).toEqual([
      `Removed 1 unused prepared deployment: ${KEY}`,
    ]);
  });

  it("seals a directory only: a link an install left at the prepared path is refused", async () => {
    const preparing = await machine.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    // An install script swaps the project directory for a link to a
    // directory elsewhere on the machine.
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "host-file"), "the machine's own");
    const swapped = await machine.executeCommand(
      preparing.id,
      `rm -rf project && ln -s '${elsewhere}' project`,
      { cwd: path.posix.dirname(PROJECT) },
    );
    expect(swapped.exitCode, swapped.result).toBe(0);

    await expect(
      machine.preparedDeployments.seal({
        sandboxId: preparing.id,
        deploymentArtifactId: "artifact-1",
      }),
    ).rejects.toThrow("must be a directory, not a link to one");
    expect(await machine.preparedDeployments.has({ key: KEY })).toBe(false);
    // What the link led to is where it was, untouched.
    expect(fs.readdirSync(elsewhere)).toEqual(["host-file"]);
    expect(fs.existsSync(path.join(root, ".prepared", KEY))).toBe(false);
  });

  it("starts nothing from a copy installed with another Bun: it is prepared again", async () => {
    // A machine whose Bun says what a file says, in front of the real one.
    const real = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((entry) => path.join(entry, "bun"))
      .find((candidate) => fs.existsSync(candidate));
    const shim = path.join(root, "bun-shim");
    const version = path.join(shim, "version");
    fs.mkdirSync(shim);
    fs.writeFileSync(version, "1.0.0\n");
    fs.writeFileSync(
      path.join(shim, "bun"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then cat '${version}'; exit 0; fi\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    const upgraded = owned.track(
      new LocalProcessSandboxProvider({
        root: path.join(root, "machine"),
        env: { PATH: `${shim}${path.delimiter}${process.env.PATH}` },
      }),
    );
    const startOn = () =>
      upgraded.createSandbox({
        preparedDeployment: { key: KEY, path: PROJECT, mode: "start" },
      });
    const prepareOn = async () => {
      const sandbox = await upgraded.createSandbox({
        preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
      });
      await upgraded.executeCommand(sandbox.id, INSTALL, { cwd: PROJECT });
      await upgraded.preparedDeployments.seal({
        sandboxId: sandbox.id,
        deploymentArtifactId: "artifact-1",
      });
      await upgraded.destroySandbox(sandbox.id);
    };

    await prepareOn();
    expect((await startOn()).preparedDeployment).toBe("started");

    // The machine's Bun is upgraded: native builds made with the old one
    // are not the new one's.
    fs.writeFileSync(version, "2.0.0\n");
    expect((await startOn()).preparedDeployment).toBe("absent");
    expect(await upgraded.preparedDeployments.has({ key: KEY })).toBe(false);

    await prepareOn();
    expect((await startOn()).preparedDeployment).toBe("started");
  });

  it("refuses a key or a path that is not a prepared deployment's", async () => {
    await expect(
      machine.createSandbox({
        preparedDeployment: { key: "../escape", path: PROJECT, mode: "start" },
      }),
    ).rejects.toThrow("is not a prepared deployment key");
    await expect(
      machine.createSandbox({
        preparedDeployment: {
          key: KEY,
          path: "/workspace/../etc",
          mode: "start",
        },
      }),
    ).rejects.toThrow("must be absolute");
  });
});
