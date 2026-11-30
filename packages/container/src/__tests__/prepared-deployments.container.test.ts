import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUNTIME_PROTOCOL_VERSION } from "@catamorphic/runtime";
import {
  preparedDeploymentKey,
  SANDBOX_CAPABILITIES,
} from "@catamorphic/sandbox";
import { DEPLOYMENT_WITH_DEPENDENCY } from "@catamorphic/sandbox/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DockerClient, dockerEndpoint } from "../docker-client.js";
import { PREPARED_LABEL } from "../prepared-deployments.js";
import {
  type ContainerProviderConfig,
  ContainerSandboxProvider,
} from "../sandbox-provider.js";
import { type ContainerRuntime, probeContainerSupport } from "../support.js";

// Real containers, as sandbox-provider.container.test.ts: WORK_TEST_CONTAINER=1
// with a Docker daemon, under gVisor (`runsc`) unless
// WORK_TEST_CONTAINER_RUNTIME=runc.
const enabled = process.env.WORK_TEST_CONTAINER === "1";
const IMAGE =
  process.env.WORK_TEST_CONTAINER_IMAGE ??
  "oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a";
const MINUTES = 60_000;
const PROJECT = "/workspace/deployments/artifact-1/project";
const IDENTITY = {
  deploymentArtifactId: "artifact-1",
  artifactDigest: "digest-1",
  transformVersion: "transform-1",
  runtimeVersion: "runtime-1",
};
/**
 * Prepared deployments on a container machine (ADR 0365): the volume one
 * sandbox installed into is mounted read only in every sandbox after it,
 * so no run changes what a later run executes, whatever it runs as.
 */
describe.skipIf(!enabled)(
  "prepared deployments in containers (ADR 0365)",
  () => {
    const docker = new DockerClient(dockerEndpoint(process.env.DOCKER_HOST));
    let runtime: ContainerRuntime;
    let root: string;
    let states = 0;
    const sandboxes: Array<{ provider: ContainerSandboxProvider; id: string }> =
      [];
    const machines: ContainerSandboxProvider[] = [];

    /** A machine with a state directory, and so an owner, of its own. */
    const machine = (config?: Partial<ContainerProviderConfig>) => {
      const made = new ContainerSandboxProvider({
        docker,
        runtime,
        stateDirectory: path.join(root, `state-${++states}`),
        image: IMAGE,
        namePrefix: "work-prepared-test",
        ...config,
      });
      machines.push(made);
      return made;
    };
    const key = (name: string) =>
      preparedDeploymentKey({ ...IDENTITY, variant: name });
    const created = async (
      provider: ContainerSandboxProvider,
      opts: Parameters<ContainerSandboxProvider["createSandbox"]>[0],
    ) => {
      const handle = await provider.createSandbox(opts);
      sandboxes.push({ provider, id: handle.id });
      return handle;
    };
    const prepare = async (
      provider: ContainerSandboxProvider,
      copy: string,
      seal = true,
    ) => {
      const preparing = await created(provider, {
        preparedDeployment: { key: copy, path: PROJECT, mode: "prepare" },
      });
      // A real install, with no registry (see the fixture).
      await provider.uploadFiles(
        preparing.id,
        DEPLOYMENT_WITH_DEPENDENCY.files,
        PROJECT,
      );
      const installed = await provider.executeCommand(
        preparing.id,
        DEPLOYMENT_WITH_DEPENDENCY.install,
        { cwd: PROJECT },
      );
      expect(installed.exitCode, installed.result).toBe(0);
      if (seal) {
        await provider.preparedDeployments?.seal({
          sandboxId: preparing.id,
          deploymentArtifactId: IDENTITY.deploymentArtifactId,
        });
        expect(await provider.getSandboxStatus(preparing.id)).toBe("stopped");
      }
      await provider.destroySandbox(preparing.id);
    };
    const start = (provider: ContainerSandboxProvider, copy: string) =>
      created(provider, {
        preparedDeployment: { key: copy, path: PROJECT, mode: "start" },
      });
    const volumesOf = async (copy: string) =>
      (await docker.listVolumes({ label: [`${PREPARED_LABEL}=${copy}`] }))
        .length;

    beforeAll(async () => {
      const support = await probeContainerSupport(docker);
      if (!support.ok) throw new Error(support.reason);
      const wanted = process.env.WORK_TEST_CONTAINER_RUNTIME ?? "runsc";
      if (wanted === "runsc") {
        if (!support.runsc)
          throw new Error(
            "The daemon has no runsc runtime; run scripts/test-in-docker.sh, or set WORK_TEST_CONTAINER_RUNTIME=runc",
          );
        runtime = support.runsc;
      } else runtime = { kind: "runc", ...support.runc };
      root = fs.mkdtempSync(path.join(os.tmpdir(), "work-prepared-ctest-"));
      if (!(await docker.inspectImage(IMAGE))) await docker.pullImage(IMAGE);
    }, 10 * MINUTES);

    afterEach(async () => {
      for (const { provider, id } of sandboxes.splice(0))
        await provider.destroySandbox(id).catch(() => {});
    }, 5 * MINUTES);

    afterAll(async () => {
      // Every copy and leftover these machines made goes with them.
      for (const provider of machines)
        await provider.disk.clean({ graceMs: 0 }).catch(() => {});
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }, 5 * MINUTES);

    it(
      "starts every sandbox from the sealed copy, read only whatever it runs as, and runs a runtime on it",
      async () => {
        const provider = machine();
        const copy = key("read-only");
        expect(provider.capabilities).toContain(
          SANDBOX_CAPABILITIES.preparedDeployments,
        );
        expect(await provider.preparedDeployments?.has({ key: copy })).toBe(
          false,
        );
        await prepare(provider, copy);
        expect(await provider.preparedDeployments?.has({ key: copy })).toBe(
          true,
        );

        const first = await start(provider, copy);
        expect(first.preparedDeployment).toBe("started");
        // Root in the sandbox: mode bits do not stop it, the mount does.
        const attempts = [
          "echo tampered > workflow.mjs",
          "echo tampered > node_modules/padder/index.mjs",
          "echo tampered > node_modules/.bin/padder",
          "touch node_modules/added.js",
          "rm -rf node_modules",
          "chmod -R u+w . && echo tampered > workflow.mjs",
          `mount -o remount,rw ${PROJECT} 2>/dev/null; echo tampered > workflow.mjs`,
        ];
        for (const attempt of attempts) {
          const tried = await provider.executeCommand(first.id, attempt, {
            cwd: PROJECT,
          });
          expect(tried.exitCode, `${attempt}: ${tried.result}`).not.toBe(0);
        }

        // The runtime writes beside the deployment, never in it: it starts
        // on the read-only mount, and a run there imports a dependency in
        // one step and runs the dependency's bin in another.
        const started = await provider.deploymentRuntime.ensureRuntime({
          sandboxId: first.id,
          ...IDENTITY,
          workingDirectory: PROJECT,
          maxConcurrency: 1,
        });
        const receipt = await provider.deploymentRuntime.invoke({
          runtimeId: started.runtimeId,
          protocolVersion: RUNTIME_PROTOCOL_VERSION,
          invocationId: "invocation-1",
          ...IDENTITY,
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
            output: { ...DEPLOYMENT_WITH_DEPENDENCY.expected, from: PROJECT },
          },
          steps: DEPLOYMENT_WITH_DEPENDENCY.steps,
        });

        // The next sandbox, made while the first still runs, has the original.
        const second = await start(provider, copy);
        expect(second.preparedDeployment).toBe("started");
        const read = await provider.executeCommand(
          second.id,
          "cat node_modules/padder/index.mjs; test -L node_modules/.bin/padder && ls node_modules",
          { cwd: PROJECT },
        );
        expect(read.exitCode, read.result).toBe(0);
        expect(read.result.trim()).toBe(
          `${DEPLOYMENT_WITH_DEPENDENCY.files["vendor/padder/index.mjs"].trim()}\npadder`,
        );
        expect(
          await provider.downloadFile(second.id, `${PROJECT}/workflow.mjs`),
        ).toBe(DEPLOYMENT_WITH_DEPENDENCY.files["workflow.mjs"]);
      },
      10 * MINUTES,
    );

    it(
      "makes no empty copy, and leaves nothing of a preparation that never sealed, with its sandbox or by cleanup",
      async () => {
        const state = path.join(root, "state-unsealed");
        const provider = machine({ stateDirectory: state });
        const copy = key("never-sealed");

        const absent = await start(provider, copy);
        expect(absent.preparedDeployment).toBe("absent");
        expect(
          (await provider.executeCommand(absent.id, `test -e ${PROJECT}`))
            .exitCode,
        ).not.toBe(0);
        expect(await volumesOf(copy)).toBe(0);

        // An install that failed: its sandbox is destroyed, never sealed,
        // and the volume it was filling goes with it.
        await prepare(provider, copy, false);
        expect(await volumesOf(copy)).toBe(0);
        expect(await provider.preparedDeployments?.has({ key: copy })).toBe(
          false,
        );
        expect((await start(provider, copy)).preparedDeployment).toBe("absent");

        // A preparation a restart cut: the new process does not know what
        // the sandbox was filling, so cleanup removes what it left.
        const cut = await created(provider, {
          preparedDeployment: { key: copy, path: PROJECT, mode: "prepare" },
        });
        const restarted = machine({ stateDirectory: state });
        await restarted.destroySandbox(cut.id);
        expect(await volumesOf(copy)).toBe(1);
        expect((await start(restarted, copy)).preparedDeployment).toBe(
          "absent",
        );
        expect(await restarted.disk.clean({ graceMs: 60 * MINUTES })).toContain(
          "Removed what 1 interrupted deployment preparation left",
        );
        expect(await volumesOf(copy)).toBe(0);
      },
      10 * MINUTES,
    );

    it(
      "keeps its copies across a restart, a copy a sandbox mounts through cleanup, and removes a retired artifact's",
      async () => {
        const state = path.join(root, "state-restart");
        const provider = machine({ stateDirectory: state });
        const copy = key("retention");
        await prepare(provider, copy);

        // A new process on the same machine finds the copy.
        const restarted = machine({ stateDirectory: state });
        expect(await restarted.preparedDeployments?.has({ key: copy })).toBe(
          true,
        );
        const running = await start(restarted, copy);
        expect(running.preparedDeployment).toBe("started");

        // Mounted: neither cleanup nor retirement takes it from under a run.
        expect(await restarted.disk.clean({ graceMs: 0 })).toEqual([]);
        expect(
          await restarted.preparedDeployments?.remove({
            deploymentArtifactId: IDENTITY.deploymentArtifactId,
          }),
        ).toEqual([]);
        expect(await restarted.preparedDeployments?.has({ key: copy })).toBe(
          true,
        );

        await restarted.destroySandbox(running.id);
        // Used a moment ago: cleanup keeps it within the grace.
        expect(await restarted.disk.clean({ graceMs: 60 * MINUTES })).toEqual(
          [],
        );
        expect(
          await restarted.preparedDeployments?.remove({
            deploymentArtifactId: "another-artifact",
          }),
        ).toEqual([]);
        expect(
          await restarted.preparedDeployments?.remove({
            deploymentArtifactId: IDENTITY.deploymentArtifactId,
          }),
        ).toEqual([copy]);
        expect(await volumesOf(copy)).toBe(0);
        expect((await start(restarted, copy)).preparedDeployment).toBe(
          "absent",
        );

        // Prepared again, and cleanup removes it once nothing mounts it.
        await prepare(restarted, copy);
        expect(await restarted.disk.clean({ graceMs: 0 })).toEqual([
          `Removed 1 unused prepared deployment: ${copy}`,
        ]);
        expect(await restarted.preparedDeployments?.has({ key: copy })).toBe(
          false,
        );
      },
      10 * MINUTES,
    );

    it(
      "offers no prepared deployments on a machine that runs privileged runc containers",
      async () => {
        if (runtime.kind !== "runc") return;
        const provider = machine({ privilegedContainers: true });

        expect(provider.capabilities).not.toContain(
          SANDBOX_CAPABILITIES.preparedDeployments,
        );
        expect(provider.preparedDeployments).toBeUndefined();
        await expect(
          provider.createSandbox({
            preparedDeployment: {
              key: key("privileged"),
              path: PROJECT,
              mode: "start",
            },
          }),
        ).rejects.toThrow("could remount a prepared deployment writable");
      },
      5 * MINUTES,
    );
  },
);
