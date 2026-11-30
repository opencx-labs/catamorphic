import path from "node:path";
import {
  preparedDeploymentKey,
  SANDBOX_CAPABILITIES,
} from "@catamorphic/sandbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContainerPreparedDeployments } from "../prepared-deployments.js";
import {
  type ContainerProviderConfig,
  ContainerSandboxProvider,
} from "../sandbox-provider.js";
import { startFakeDocker } from "./fake-docker.js";

/**
 * The container backend's own logic for prepared deployments (ADR 0365),
 * against a fake daemon: which volume each sandbox is given and how, what
 * counts as the machine's copy, and what cleanup may remove. Real
 * containers prove the mount holds (prepared-deployments.container.test.ts).
 */
const PROJECT = "/workspace/deployments/artifact-1/project";
const KEY = preparedDeploymentKey({
  deploymentArtifactId: "artifact-1",
  artifactDigest: "a".repeat(64),
  transformVersion: "transform",
  runtimeVersion: "runtime",
});

describe("prepared deployments on the container backend (ADR 0365)", () => {
  const fakes: Array<Awaited<ReturnType<typeof startFakeDocker>>> = [];
  afterEach(async () => {
    for (const fake of fakes.splice(0)) await fake.close();
  });

  async function setup(
    config?: Partial<ContainerProviderConfig>,
    fakeOptions?: Parameters<typeof startFakeDocker>[0],
  ) {
    const fake = await startFakeDocker(fakeOptions);
    fakes.push(fake);
    const machine = (overrides?: Partial<ContainerProviderConfig>) =>
      new ContainerSandboxProvider({
        docker: fake.docker,
        runtime: {
          kind: "runsc",
          name: "runsc",
          hostSockets: true,
          netRaw: true,
        },
        stateDirectory: path.join(fake.directory, "state"),
        setupCommand: "",
        hostPathOf: (local) => local,
        nameservers: ["192.0.2.53"],
        ...config,
        ...overrides,
      });
    /** The mount a sandbox's container was given at the deployment's path. */
    const mountOf = (sandboxId: string) => {
      const hostConfig = Reflect.get(
        fake.containers.get(sandboxId)?.body ?? {},
        "HostConfig",
      );
      const mounts: unknown =
        typeof hostConfig === "object" && hostConfig !== null
          ? Reflect.get(hostConfig, "Mounts")
          : undefined;
      return (Array.isArray(mounts) ? mounts : []).find(
        (mount: unknown) =>
          typeof mount === "object" &&
          mount !== null &&
          Reflect.get(mount, "Target") === PROJECT,
      );
    };
    const prepared = () =>
      [...fake.volumes.keys()].filter((name) =>
        name.startsWith("work-prepared-"),
      );
    return { fake, machine, mountOf, prepared };
  }

  const prepare = async (provider: ContainerSandboxProvider) => {
    const preparing = await provider.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    await provider.preparedDeployments?.seal({
      sandboxId: preparing.id,
      deploymentArtifactId: "artifact-1",
    });
    await provider.destroySandbox(preparing.id);
    return preparing;
  };
  const start = (provider: ContainerSandboxProvider) =>
    provider.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "start" },
    });

  it("mounts the copy writable only in the sandbox that prepares, and read only in every one after", async () => {
    const { fake, machine, mountOf, prepared } = await setup();
    const provider = machine();
    expect(provider.capabilities).toContain(
      SANDBOX_CAPABILITIES.preparedDeployments,
    );

    const preparing = await provider.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    const [volume] = prepared();
    expect(volume).toBeDefined();
    expect(mountOf(preparing.id)).toEqual({
      Type: "volume",
      Source: volume,
      Target: PROJECT,
    });
    // Not the machine's copy until it is sealed.
    expect(await provider.preparedDeployments?.has({ key: KEY })).toBe(false);

    await provider.preparedDeployments?.seal({
      sandboxId: preparing.id,
      deploymentArtifactId: "artifact-1",
    });
    // Sealing ended the sandbox: nothing it left running writes later.
    expect(fake.containers.get(preparing.id)?.running).toBe(false);
    expect(await provider.preparedDeployments?.has({ key: KEY })).toBe(true);
    await provider.destroySandbox(preparing.id);

    const first = await start(provider);
    const second = await start(provider);
    for (const sandbox of [first, second]) {
      expect(sandbox.preparedDeployment).toBe("started");
      expect(mountOf(sandbox.id)).toEqual({
        Type: "volume",
        Source: volume,
        Target: PROJECT,
        ReadOnly: true,
      });
    }
    expect(prepared()).toEqual([volume]);
  });

  it("makes no empty copy, and a preparation that never sealed leaves nothing", async () => {
    const { machine, mountOf, prepared } = await setup();
    const provider = machine();

    const absent = await start(provider);
    expect(absent.preparedDeployment).toBe("absent");
    expect(mountOf(absent.id)).toBeUndefined();
    expect(prepared()).toEqual([]);

    // An install that failed: its sandbox is destroyed, never sealed, and
    // its volume of partial dependencies goes with it, not an hour later.
    const failed = await provider.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    expect(prepared()).toHaveLength(1);
    await provider.destroySandbox(failed.id);
    expect(prepared()).toEqual([]);
    expect((await start(provider)).preparedDeployment).toBe("absent");
  });

  it("removes with its sandbox the volume of a sandbox that could not be made", async () => {
    const { machine, prepared } = await setup(undefined, {
      failStart: "no room on the machine",
    });

    await expect(
      machine().createSandbox({
        preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
      }),
    ).rejects.toThrow("no room on the machine");
    expect(prepared()).toEqual([]);
  });

  it("leaves cleanup the volume of a sandbox that failed before its creation was guarded", async () => {
    const { machine, prepared } = await setup({
      // Fails after the volume is made and before the sandbox is one that
      // destroying would remove.
      projectDataDirectory: async () => {
        throw new Error("the project's data folder is gone");
      },
    });
    const provider = machine();

    await expect(
      provider.createSandbox({
        labels: { purpose: "deployment-runtime", projectId: "project-1" },
        preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
      }),
    ).rejects.toThrow("the project's data folder is gone");

    // No sandbox of this process holds the volume, so cleanup takes it.
    expect(prepared()).toHaveLength(1);
    expect(await provider.disk.clean({ graceMs: 60 * 60_000 })).toEqual([
      "Removed what 1 interrupted deployment preparation left",
    ]);
    expect(prepared()).toEqual([]);
  });

  it("never mounts what a preparation cut by a restart left, and cleanup removes it", async () => {
    const { machine, mountOf, prepared } = await setup();
    const cut = await machine().createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });

    // A new process on the machine: it does not know what the sandbox was
    // filling, so destroying it leaves the volume for the cleanup.
    const provider = machine();
    await provider.destroySandbox(cut.id);
    expect(prepared()).toHaveLength(1);
    const after = await start(provider);
    expect(after.preparedDeployment).toBe("absent");
    expect(mountOf(after.id)).toBeUndefined();

    // The next preparation fills a volume of its own; cleanup takes the
    // leftover and keeps the sealed one.
    await prepare(provider);
    expect(prepared()).toHaveLength(2);
    expect(await provider.disk.clean({ graceMs: 60 * 60_000 })).toEqual([
      "Removed what 1 interrupted deployment preparation left",
    ]);
    expect(prepared()).toHaveLength(1);
    expect((await start(provider)).preparedDeployment).toBe("started");
  });

  it("seals only a sandbox made to prepare, and only once per key", async () => {
    const { machine, prepared } = await setup();
    const provider = machine();
    const plain = await provider.createSandbox({});
    await expect(
      provider.preparedDeployments?.seal({
        sandboxId: plain.id,
        deploymentArtifactId: "artifact-1",
      }),
    ).rejects.toThrow("was not made to prepare a deployment");

    // Two preparations of one key, as two processes on one machine could
    // run: the first to seal is the copy, and the other's volume goes with
    // its sandbox.
    const one = await provider.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    const two = await provider.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    expect(prepared()).toHaveLength(2);
    for (const sandbox of [one, two]) {
      await provider.preparedDeployments?.seal({
        sandboxId: sandbox.id,
        deploymentArtifactId: "artifact-1",
      });
      await provider.destroySandbox(sandbox.id);
    }
    expect(prepared()).toHaveLength(1);
    expect((await start(provider)).preparedDeployment).toBe("started");
  });

  it("holds a preparation's volume against cleanup from before its container exists", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => {};
    const midway = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const { fake, machine, prepared } = await setup(undefined, {
      beforeCreateContainer: async (body) => {
        // Hold the one container that mounts a copy to fill it.
        if (JSON.stringify(body).includes(`"Target":"${PROJECT}"}`)) {
          reached();
          await held;
        }
      },
    });
    const provider = machine();

    // The volume is made; its container is not yet.
    const preparing = provider.createSandbox({
      preparedDeployment: { key: KEY, path: PROJECT, mode: "prepare" },
    });
    await midway;
    const [volume] = prepared();
    expect(volume).toBeDefined();
    // Cleanup runs in that window and reaches the machine's volumes.
    const listed = fake.requests.length;
    const cleaning = provider.disk.clean({ graceMs: 0 });
    await vi.waitFor(() =>
      expect(
        fake.requests.slice(listed).some((line) => line.includes("/volumes")),
      ).toBe(true),
    );

    release();
    const sandbox = await preparing;
    expect(await cleaning).toEqual([]);
    // The volume it fills is the one that was made, labels and all: it can
    // be sealed, found and mounted.
    expect(prepared()).toEqual([volume]);
    await provider.preparedDeployments?.seal({
      sandboxId: sandbox.id,
      deploymentArtifactId: "artifact-1",
    });
    await provider.destroySandbox(sandbox.id);
    expect(await provider.preparedDeployments?.has({ key: KEY })).toBe(true);
    expect((await start(provider)).preparedDeployment).toBe("started");
  });

  it("removes a leftover volume only under its copy's lock", async () => {
    const { fake, prepared } = await setup();
    const asked: string[] = [];
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const copies = new ContainerPreparedDeployments({
      docker: fake.docker,
      owner: { label: "work.sandbox.owner", value: "machine-1" },
      stateDirectory: path.join(fake.directory, "state"),
      // The lock a sandbox holds from making its volume to its container.
      lock: async (key) => {
        asked.push(key);
        await opened;
        return () => {};
      },
    });
    const mount = await copies.mountFor(
      { key: KEY, path: PROJECT, mode: "prepare" },
      { image: "image-1" },
    );
    const [volume] = prepared();

    const cleaning = copies.clean({ graceMs: 0 });
    // Cleanup asks for the copy's lock before it removes anything.
    await vi.waitFor(() => expect(asked).toEqual([KEY]));
    expect(prepared()).toEqual([volume]);

    // The sandbox's container exists by the time the lock is given.
    await fake.docker.createContainer({
      name: "sandbox-1",
      body: { Image: "image-1", HostConfig: { Mounts: [mount.mount] } },
    });
    mount.preparing("sandbox-1");
    open();
    expect(await cleaning).toEqual([]);
    expect(prepared()).toEqual([volume]);
  });

  it("starts nothing from a copy installed on another image: a tag that moved prepares again", async () => {
    const { fake, machine, mountOf, prepared } = await setup(
      { image: "app:1" },
      { images: { "app:1": 1, "app:2": 2 } },
    );
    const provider = machine();
    await prepare(provider);
    const [first] = prepared();
    const running = await start(provider);
    expect(running.preparedDeployment).toBe("started");

    // The reference now names another image: native builds made on the
    // old one are not this one's.
    await fake.docker.tagImage({ source: "app:2", repo: "app", tag: "1" });
    const moved = await start(provider);
    expect(moved.preparedDeployment).toBe("absent");
    expect(mountOf(moved.id)).toBeUndefined();
    expect(await provider.preparedDeployments?.has({ key: KEY })).toBe(false);
    // The sandbox that started before keeps its volume while it lives.
    expect(prepared()).toEqual([first]);

    await prepare(provider);
    const again = await start(provider);
    expect(again.preparedDeployment).toBe("started");
    expect(Reflect.get(Object(mountOf(again.id)), "Source")).not.toBe(first);
    // Once nothing mounts the old volume, cleanup removes it as a leftover.
    await provider.destroySandbox(running.id);
    expect(await provider.disk.clean({ graceMs: 60 * 60_000 })).toEqual([
      "Removed what 1 interrupted deployment preparation left",
    ]);
    expect(prepared()).toHaveLength(1);
  });

  it("keeps its copies across a restart, and prepares again when the daemon lost the volume", async () => {
    const { fake, machine, prepared } = await setup();
    await prepare(machine());

    const restarted = machine();
    expect(await restarted.preparedDeployments?.has({ key: KEY })).toBe(true);

    // The machine's Docker data was replaced; its state file still names
    // the copy.
    for (const name of prepared()) fake.volumes.delete(name);
    expect(await restarted.preparedDeployments?.has({ key: KEY })).toBe(false);
    const sandbox = await start(restarted);
    expect(sandbox.preparedDeployment).toBe("absent");
    expect(prepared()).toEqual([]);
  });

  it("removes a retired artifact's copy and an unused one, never one a sandbox mounts", async () => {
    const { machine, prepared } = await setup();
    const provider = machine();
    await prepare(provider);
    const running = await start(provider);

    expect(
      await provider.preparedDeployments?.remove({
        deploymentArtifactId: "artifact-1",
      }),
    ).toEqual([]);
    expect(await provider.disk.clean({ graceMs: 0 })).toEqual([]);
    expect(await provider.preparedDeployments?.has({ key: KEY })).toBe(true);

    await provider.destroySandbox(running.id);
    // Used a moment ago: kept within the grace.
    expect(await provider.disk.clean({ graceMs: 60 * 60_000 })).toEqual([]);
    expect(
      await provider.preparedDeployments?.remove({
        deploymentArtifactId: "another-artifact",
      }),
    ).toEqual([]);
    expect(
      await provider.preparedDeployments?.remove({
        deploymentArtifactId: "artifact-1",
      }),
    ).toEqual([KEY]);
    expect(prepared()).toEqual([]);

    await prepare(provider);
    expect(await provider.disk.clean({ graceMs: 0 })).toEqual([
      `Removed 1 unused prepared deployment: ${KEY}`,
    ]);
    expect(prepared()).toEqual([]);
    expect(await provider.preparedDeployments?.has({ key: KEY })).toBe(false);
  });

  it("never removes a copy between a sandbox finding it and mounting it", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => {};
    const midway = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const { machine, prepared } = await setup(undefined, {
      beforeCreateContainer: async (body) => {
        // Hold the one container that mounts the copy read only.
        if (
          JSON.stringify(body).includes(`"Target":"${PROJECT}","ReadOnly":true`)
        ) {
          reached();
          await held;
        }
      },
    });
    const provider = machine();
    await prepare(provider);
    const [volume] = prepared();

    const starting = start(provider);
    await midway;
    // Cleanup finds the copy unused for the grace while the sandbox that
    // found it has no container yet: it waits for that sandbox.
    const cleaning = provider.disk.clean({ graceMs: 0 });
    const removing = provider.preparedDeployments?.remove({
      deploymentArtifactId: "artifact-1",
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(prepared()).toEqual([volume]);

    release();
    const sandbox = await starting;
    expect(sandbox.preparedDeployment).toBe("started");
    // The sandbox mounts it now, so both keep it.
    expect(await cleaning).toEqual([]);
    expect(await removing).toEqual([]);
    expect(prepared()).toEqual([volume]);
  });

  it("offers nothing on a machine that runs privileged runc containers", async () => {
    const { machine } = await setup();
    const provider = machine({
      runtime: { kind: "runc" },
      privilegedContainers: true,
    });

    expect(provider.capabilities).not.toContain(
      SANDBOX_CAPABILITIES.preparedDeployments,
    );
    expect(provider.preparedDeployments).toBeUndefined();
    await expect(start(provider)).rejects.toThrow(
      "could remount a prepared deployment writable",
    );
    // Without privileged containers runc keeps a read-only mount.
    expect(machine({ runtime: { kind: "runc" } }).capabilities).toContain(
      SANDBOX_CAPABILITIES.preparedDeployments,
    );
  });
});
