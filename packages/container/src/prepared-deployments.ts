import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  assertPreparedDeploymentMount,
  PreparedDeploymentLog,
  type PreparedDeploymentMount,
  type PreparedDeploymentRecord,
} from "@catamorphic/sandbox";
import type { DockerClient } from "./docker-client.js";

/** Labels a Docker volume as a deployment's prepared copy, with its key. */
export const PREPARED_LABEL = "work.prepared";
const PREPARED_PREFIX = "work-prepared-";
const LOG_FILE = "prepared-deployments.json";

/** What a sandbox's container is given for its prepared deployment. */
export interface PreparedContainerMount {
  /** The Docker mount, absent when the machine holds no sealed copy. */
  mount?: { Type: "volume"; Source: string; Target: string; ReadOnly?: true };
  /** What the sandbox's handle says, for a sandbox that starts from a copy. */
  status?: "started" | "absent";
  /** For a sandbox that prepares: call once its container exists. */
  preparing(sandboxId: string): void;
}

/**
 * A container machine's prepared deployments (ADR 0365): each a Docker
 * volume, mounted writable in the one sandbox that installs it and read
 * only in every sandbox after. A container's root cannot remount a
 * read-only volume under runc without privileges, and under gVisor the
 * mount is opened read only on the host (ADR 0334, which proved both for
 * caches). Every preparation writes a volume of its own; a volume counts
 * as the machine's copy only once the state file names it, so what an
 * interrupted preparation left is never mounted.
 */
export class ContainerPreparedDeployments {
  private readonly log: PreparedDeploymentLog;
  /**
   * The sandboxes made to prepare, with the volume each fills and the
   * image it booted, until each is destroyed.
   */
  private readonly filling = new Map<
    string,
    { key: string; volume: string; image: string }
  >();

  constructor(
    private readonly args: {
      docker: DockerClient;
      /** The provider's owner label and its value. */
      owner: { label: string; value: string };
      stateDirectory: string;
      /**
       * Hold one copy's lock on this machine; answers the release. A
       * sandbox holds it from finding the copy until its container exists.
       */
      lock: (key: string) => Promise<() => void>;
    },
  ) {
    this.log = new PreparedDeploymentLog(
      path.join(args.stateDirectory, LOG_FILE),
    );
  }

  async has(key: string): Promise<boolean> {
    return (await this.sealedVolume(key)) !== undefined;
  }

  /**
   * The mount for one sandbox that boots `image` (the image's id, not a
   * reference that may move). The caller holds the key's lock from here
   * until the container exists, so a copy found is not removed before
   * Docker keeps it for that container.
   */
  async mountFor(
    mount: PreparedDeploymentMount,
    sandbox: { image: string },
  ): Promise<PreparedContainerMount> {
    assertPreparedDeploymentMount(mount);
    if (mount.mode === "start") {
      const record = this.log.get(mount.key);
      const volume = await this.sealedVolume(mount.key);
      if (!record || !volume) return { status: "absent", preparing: () => {} };
      // Installed on another image (a tag that moved, a new default): its
      // native builds are that image's. The copy is forgotten, so it is
      // prepared again here, and its volume goes once nothing mounts it.
      if (record.environment !== sandbox.image) {
        this.log.forget([mount.key]);
        await this.args.docker.removeVolume(volume).catch(() => false);
        return { status: "absent", preparing: () => {} };
      }
      this.log.touch({ key: mount.key });
      return {
        mount: {
          Type: "volume",
          Source: volume,
          Target: mount.path,
          ReadOnly: true,
        },
        status: "started",
        preparing: () => {},
      };
    }
    const volume = `${PREPARED_PREFIX}${mount.key.slice("deployment-".length)}-${randomUUID().slice(0, 8)}`;
    await this.args.docker.createVolume({
      name: volume,
      labels: {
        [PREPARED_LABEL]: mount.key,
        [this.args.owner.label]: this.args.owner.value,
      },
    });
    return {
      mount: { Type: "volume", Source: volume, Target: mount.path },
      preparing: (sandboxId) =>
        this.filling.set(sandboxId, {
          key: mount.key,
          volume,
          image: sandbox.image,
        }),
    };
  }

  /**
   * Fix what a stopped sandbox installed as the copy for its key. `stop`
   * ends the sandbox first, so nothing an install script left running
   * writes the volume after it is named.
   */
  async seal(args: {
    sandboxId: string;
    deploymentArtifactId: string;
    stop: () => Promise<void>;
  }): Promise<void> {
    const filling = this.filling.get(args.sandboxId);
    if (!filling)
      throw new Error(
        `Sandbox '${args.sandboxId}' was not made to prepare a deployment`,
      );
    await args.stop();
    // Another preparation sealed first: its copy stays, and this volume
    // goes when its sandbox is destroyed.
    if (await this.sealedVolume(filling.key)) return;
    const now = Date.now();
    this.log.seal({
      key: filling.key,
      deploymentArtifactId: args.deploymentArtifactId,
      location: filling.volume,
      environment: filling.image,
      sealedAt: now,
      usedAt: now,
    });
  }

  /**
   * A sandbox's container is gone. The volume it was filling goes with it
   * unless it was sealed as the machine's copy: a preparation that failed,
   * or lost to another's seal, leaves nothing.
   */
  async released(sandboxId: string): Promise<void> {
    const filling = this.filling.get(sandboxId);
    if (!filling) return;
    this.filling.delete(sandboxId);
    if (this.log.get(filling.key)?.location === filling.volume) return;
    await this.args.docker.removeVolume(filling.volume).catch(() => false);
  }

  /** Remove an artifact's copies; one a sandbox still mounts is kept. */
  async remove(deploymentArtifactId: string): Promise<string[]> {
    const removed: string[] = [];
    for (const record of this.log.all())
      if (
        record.deploymentArtifactId === deploymentArtifactId &&
        (await this.removeSealed(record))
      )
        removed.push(record.key);
    return removed;
  }

  /**
   * Remove copies no sandbox started from for `graceMs`, and the volumes
   * no record names (ADR 0336). Docker keeps any volume a container still
   * mounts, a stopped one's included, so a preparation at work is safe.
   */
  async clean(args: { graceMs: number; now?: number }): Promise<string[]> {
    const now = args.now ?? Date.now();
    const unused: string[] = [];
    for (const record of this.log.all())
      if (
        now - record.usedAt >= args.graceMs &&
        (await this.removeSealed(record, { unusedSince: now - args.graceMs }))
      )
        unused.push(record.key);
    let leftovers = 0;
    for (const volume of await this.volumes()) {
      if (this.kept(volume.name)) continue;
      // Under its copy's lock, as a sealed one: a sandbox that prepares
      // holds it from making its volume until its container exists, and
      // from then on Docker refuses the removal. Without it Docker would
      // make a removed volume again with the container, unlabelled, and
      // the seal would record a volume nothing can list.
      const release = await this.args.lock(volume.key);
      try {
        if (this.kept(volume.name)) continue;
        if (await this.args.docker.removeVolume(volume.name).catch(() => false))
          leftovers += 1;
      } finally {
        release();
      }
    }
    return [
      ...(unused.length > 0
        ? [
            `Removed ${unused.length} unused prepared deployment${unused.length === 1 ? "" : "s"}: ${unused.join(", ")}`,
          ]
        : []),
      ...(leftovers > 0
        ? [
            `Removed what ${leftovers} interrupted deployment preparation${leftovers === 1 ? "" : "s"} left`,
          ]
        : []),
    ];
  }

  /**
   * Remove one sealed copy under its lock, so no sandbox is between
   * finding it and mounting it: Docker would make the missing volume
   * again, empty. With `unusedSince`, only while still unused since then.
   */
  private async removeSealed(
    record: PreparedDeploymentRecord,
    only?: { unusedSince: number },
  ): Promise<boolean> {
    const release = await this.args.lock(record.key);
    try {
      const current = this.log.get(record.key);
      if (current?.location !== record.location) return false;
      if (only && current.usedAt > only.unusedSince) return false;
      if (
        !(await this.args.docker
          .removeVolume(record.location)
          .catch(() => false))
      )
        return false;
      this.log.forget([record.key]);
      return true;
    } finally {
      release();
    }
  }

  /** Whether a record names the volume, or a sandbox here is filling it. */
  private kept(volume: string): boolean {
    return (
      this.log.all().some((record) => record.location === volume) ||
      [...this.filling.values()].some((entry) => entry.volume === volume)
    );
  }

  /** The volume recorded for `key`, when the daemon still has it. */
  private async sealedVolume(key: string): Promise<string | undefined> {
    const record = this.log.get(key);
    if (!record) return undefined;
    return (await this.volumes(key)).some(
      (volume) => volume.name === record.location,
    )
      ? record.location
      : undefined;
  }

  /** This machine's prepared volumes, all or those of one key. */
  private async volumes(
    key?: string,
  ): Promise<Array<{ name: string; key: string }>> {
    const listed = await this.args.docker.listVolumes({
      label: [
        key ? `${PREPARED_LABEL}=${key}` : PREPARED_LABEL,
        `${this.args.owner.label}=${this.args.owner.value}`,
      ],
    });
    return listed.flatMap((volume) => {
      const name: unknown = volume.Name;
      const labels: unknown = volume.Labels;
      const labelled: unknown =
        typeof labels === "object" && labels !== null
          ? Reflect.get(labels, PREPARED_LABEL)
          : undefined;
      return typeof name === "string" && typeof labelled === "string"
        ? [{ name, key: labelled }]
        : [];
    });
  }
}
