import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { RUNTIME_PROTOCOL_VERSION } from "@catamorphic/runtime";
import {
  cacheVolumeKey,
  dockerfileDigest,
  dockerfileImageReference,
  followProcess,
  machineSignInHome,
  measureDisk,
  openTransfer,
  pendingSignInHome,
  sealTransfer,
  volumeKey,
} from "@catamorphic/sandbox";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DockerClient, dockerEndpoint } from "../docker-client.js";
import {
  type ContainerProviderConfig,
  ContainerSandboxProvider,
} from "../sandbox-provider.js";
import { type ContainerRuntime, probeContainerSupport } from "../support.js";
import { startTlsOrigin, TLS_LOAD_SCRIPT } from "./tls-load.js";

// Real containers: WORK_TEST_CONTAINER=1 with a Docker daemon, ideally with
// a `runsc` runtime registered with --host-uds=open --net-raw
// (scripts/test-in-docker.sh sets one up). WORK_TEST_CONTAINER_RUNTIME=runc
// runs the same tests under runc.
const enabled = process.env.WORK_TEST_CONTAINER === "1";
const IMAGE =
  process.env.WORK_TEST_CONTAINER_IMAGE ??
  "oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a";
// Pinned, as every image these tests pull: an upstream release never
// changes a run.
const DIND_IMAGE =
  "docker:29.9.3-dind@sha256:08a98015fce594af7c382883bea080ea206de74402a95da9dc52b6428c8cd121";
const NESTED_IMAGE =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";
// The daemon inside the sandbox has no mirror of its own: pull through
// Google's public one, as Docker Hub rate-limits shared runner addresses,
// and from Docker Hub only when the mirror fails.
const PULL_NESTED = `(docker pull mirror.gcr.io/library/${NESTED_IMAGE} && docker tag mirror.gcr.io/library/${NESTED_IMAGE} ${NESTED_IMAGE}) || docker pull ${NESTED_IMAGE}`;
const MINUTES = 60_000;

describe.skipIf(!enabled)("container sandboxes (ADR 0204)", () => {
  const docker = new DockerClient(dockerEndpoint(process.env.DOCKER_HOST));
  let runtime: ContainerRuntime;
  let root: string;
  let server: http.Server;
  let other: http.Server;
  let port: number;
  let otherPort: number;
  /** An address of this machine the sandboxes' proxy can reach. */
  let hostIp: string;
  const sandboxes: Array<{ provider: ContainerSandboxProvider; id: string }> =
    [];

  const provider = (config?: Partial<ContainerProviderConfig>) =>
    new ContainerSandboxProvider({
      docker,
      runtime,
      stateDirectory: path.join(root, "state"),
      image: IMAGE,
      namePrefix: "work-test",
      privilegedContainers: true,
      ...config,
    });

  const created = async (
    sandboxProvider: ContainerSandboxProvider,
    opts: Parameters<ContainerSandboxProvider["createSandbox"]>[0] = {},
  ) => {
    const handle = await sandboxProvider.createSandbox(opts);
    sandboxes.push({ provider: sandboxProvider, id: handle.id });
    return handle.id;
  };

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
    root = fs.mkdtempSync(path.join(os.tmpdir(), "work-ctest-"));
    const serve = (text: string) =>
      http.createServer((request, response) =>
        response.end(`${text} ${request.url}`),
      );
    server = serve("allowed");
    other = serve("other");
    for (const listening of [server, other])
      await new Promise<void>((resolve) =>
        listening.listen(0, "0.0.0.0", () => resolve()),
      );
    port = portOf(server);
    otherPort = portOf(other);
    hostIp =
      Object.values(os.networkInterfaces())
        .flat()
        .find((entry) => entry?.family === "IPv4" && !entry.internal)
        ?.address ?? "";
    if (!hostIp) throw new Error("This machine has no external IPv4 address");
    if (!(await docker.inspectImage(IMAGE))) await docker.pullImage(IMAGE);
  }, 10 * MINUTES);

  // Each test's sandboxes go with it: a machine runs only a few at once.
  afterEach(async () => {
    for (const { provider: owner, id } of sandboxes.splice(0))
      await owner.destroySandbox(id).catch(() => {});
  }, 5 * MINUTES);

  afterAll(async () => {
    for (const listening of [server, other])
      await new Promise((resolve) => listening?.close(resolve));
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }, 5 * MINUTES);

  it(
    "runs commands, moves files, and keeps the workspace across a restart",
    async () => {
      const sandboxProvider = provider();
      expect(sandboxProvider.isolation).toBe(
        runtime.kind === "runsc" ? "sandbox" : "process",
      );
      const id = await created(sandboxProvider);
      const ran = await sandboxProvider.executeCommand(
        id,
        'echo "$GREETING from $(pwd)"; echo warning >&2; exit 3',
        { env: { GREETING: "hello" }, cwd: "/workspace/sub" },
      );
      expect(ran.exitCode).toBe(3);
      expect(ran.result).toBe("hello from /workspace/sub\n\nwarning\n");
      const long = `${"deep/".repeat(30)}file.txt`;
      await sandboxProvider.uploadFiles(
        id,
        { "a.txt": "alpha", [long]: "long path", "src/ü.ts": "unicode" },
        "/workspace/project",
      );
      expect(
        await sandboxProvider.downloadFile(id, "/workspace/project/a.txt"),
      ).toBe("alpha");
      expect(
        await sandboxProvider.downloadFile(id, `/workspace/project/${long}`),
      ).toBe("long path");
      expect(
        await sandboxProvider.downloadFile(id, "/workspace/project/src/ü.ts"),
      ).toBe("unicode");
      await expect(
        sandboxProvider.downloadFile(id, "/workspace/missing"),
      ).rejects.toThrow("Reading /workspace/missing failed");
      // The default setup installed git and bash.
      const git = await sandboxProvider.executeCommand(id, "git --version");
      expect(git.exitCode, git.result).toBe(0);

      await sandboxProvider.stopSandbox(id);
      expect(await sandboxProvider.getSandboxStatus(id)).toBe("stopped");
      await sandboxProvider.startSandbox(id);
      expect(await sandboxProvider.getSandboxStatus(id)).toBe("started");
      expect(
        await sandboxProvider.downloadFile(id, "/workspace/project/a.txt"),
      ).toBe("alpha");
      await sandboxProvider.destroySandbox(id);
      await sandboxProvider.destroySandbox(id);
      await expect(sandboxProvider.getSandboxStatus(id)).rejects.toThrow(
        "does not exist",
      );
    },
    10 * MINUTES,
  );

  it(
    "stops a command's whole process tree on timeout and cancellation",
    async () => {
      const sandboxProvider = provider();
      const id = await created(sandboxProvider);
      const started = Date.now();
      const timedOut = await sandboxProvider.executeCommand(
        id,
        "sleep 300 & sleep 301; echo never",
        { timeout: 2 },
      );
      expect(timedOut.exitCode).toBe(124);
      expect(timedOut.result).not.toContain("never");
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1_000);
      const cancelled = await sandboxProvider.executeCommand(id, "sleep 302", {
        signal: controller.signal,
      });
      expect(cancelled.exitCode).toBe(130);
      const stopped = await sandboxProvider.executeCommand(
        id,
        "ps -o args | grep -c '[s]leep 30[012]' || true",
      );
      expect(stopped.result.trim()).toBe("0");
      // A command that leaves a child holding its output still returns.
      const detached = await sandboxProvider.executeCommand(
        id,
        "sleep 303 & echo started",
      );
      expect(detached.result).toBe("started\n");
      expect(Date.now() - started).toBeLessThan(60_000);
    },
    10 * MINUTES,
  );

  it(
    "runs background processes that outlive the command starting them",
    async () => {
      const sandboxProvider = provider();
      const id = await created(sandboxProvider);
      const processes = sandboxProvider.processes;
      const started = await processes.startProcess({
        sandboxId: id,
        command: "for i in 1 2 3; do echo line$i; sleep 0.2; done",
        name: "Counter",
      });
      const followed = await followProcess({
        processes,
        sandboxId: id,
        processId: started.processId,
        cursor: 0,
        timeoutMs: 60_000,
      });
      expect(followed.status).toBe("exited");
      expect(followed.exitCode).toBe(0);
      expect(followed.output).toBe("line1\nline2\nline3\n");
      const server = await processes.startProcess({
        sandboxId: id,
        command: "sleep 600",
      });
      expect(
        (await processes.listProcesses({ sandboxId: id })).find(
          (entry) => entry.processId === server.processId,
        )?.status,
      ).toBe("running");
      await processes.signalProcess({
        sandboxId: id,
        processId: server.processId,
        signal: "SIGKILL",
      });
    },
    10 * MINUTES,
  );

  it(
    "enforces CPU and memory limits and refuses disk limits",
    async () => {
      const sandboxProvider = provider({ setupCommand: "" });
      await expect(
        sandboxProvider.createSandbox({ resources: { storageMb: 1024 } }),
      ).rejects.toThrow("cannot limit a sandbox's disk");
      const id = await created(sandboxProvider, {
        resources: { cpuMillis: 500, memoryMb: 128 },
      });
      expect(await docker.inspectContainer(id)).toMatchObject({
        HostConfig: {
          NanoCpus: 500_000_000,
          Memory: 128 * 1024 * 1024,
          PidsLimit: 4096,
        },
      });
      // Within the limit a process runs; past it, the kernel kills it (the
      // whole sandbox under gVisor), and the sandbox serves the next command.
      const fits = await sandboxProvider.executeCommand(
        id,
        "bun -e 'const kept = Buffer.alloc(32 * 1024 * 1024, 1); console.log(kept.length)'",
      );
      expect(fits.result.trim()).toBe(String(32 * 1024 * 1024));
      const hog = await sandboxProvider.executeCommand(
        id,
        "bun -e 'const kept = []; for (;;) kept.push(Buffer.alloc(16 * 1024 * 1024, 1))'",
        { timeout: 120 },
      );
      expect(hog.exitCode, hog.result).toBe(137);
      const after = await sandboxProvider.executeCommand(id, "echo alive");
      expect(after.exitCode, after.result).toBe(0);
      expect(after.result.trim()).toBe("alive");
    },
    10 * MINUTES,
  );

  it(
    "reaches only allowlisted hosts, through the proxy",
    async () => {
      const sandboxProvider = provider({
        // The test image has no git; a restricted image must bring its own.
        setupCommand: "",
        lookup: async (host) =>
          host === "allowed.test" ? [{ address: hostIp, family: 4 }] : [],
      });
      expect(sandboxProvider.capabilities).toContain("network.policy");
      const id = await created(sandboxProvider, {
        egress: {
          mode: "allowlist",
          allow: [`${hostIp}:${port}`, `allowed.test:${port}`],
        },
      });
      const allowed = await sandboxProvider.executeCommand(
        id,
        `wget -q -T 10 -O- http://${hostIp}:${port}/by-ip`,
      );
      expect(allowed.result).toBe("allowed /by-ip");
      const named = await sandboxProvider.executeCommand(
        id,
        `wget -q -T 10 -O- http://allowed.test:${port}/by-name`,
      );
      expect(named.result).toBe("allowed /by-name");
      const viaBun = await sandboxProvider.executeCommand(
        id,
        `bun -e 'console.log(await (await fetch("http://${hostIp}:${port}/bun")).text())'`,
      );
      expect(viaBun.result.trim()).toBe("allowed /bun");
      const refused = await sandboxProvider.executeCommand(
        id,
        `wget -q -T 10 -O- http://${hostIp}:${otherPort}/`,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.result).not.toContain("other");
      const direct = await sandboxProvider.executeCommand(
        id,
        `wget -Y off -q -T 5 -O- http://${hostIp}:${port}/direct`,
      );
      expect(direct.exitCode).not.toBe(0);
      // The forwarder comes back with the sandbox.
      await sandboxProvider.stopSandbox(id);
      await sandboxProvider.startSandbox(id);
      const again = await sandboxProvider.executeCommand(
        id,
        `wget -q -T 10 -O- http://${hostIp}:${port}/again`,
      );
      expect(again.result).toBe("allowed /again");
      // A provider that never saw this sandbox (a restarted worker) serves
      // its proxy again; starting a running sandbox changes nothing.
      const restarted = provider({ setupCommand: "" });
      await restarted.startSandbox(id);
      const fresh = await restarted.executeCommand(
        id,
        `wget -q -T 10 -O- http://${hostIp}:${port}/restarted`,
      );
      expect(fresh.result).toBe("allowed /restarted");
      await restarted.destroySandbox(id);
    },
    10 * MINUTES,
  );

  it(
    "keeps open sandboxes from reaching each other",
    async () => {
      const sandboxProvider = provider();
      const first = await created(sandboxProvider);
      const second = await created(sandboxProvider);
      await sandboxProvider.processes.startProcess({
        sandboxId: first,
        command: `bun -e 'require("net").createServer((c) => c.end("neighbour")).listen(9000)'`,
      });
      const address = await docker
        .inspectContainer(first)
        .then((inspected) =>
          JSON.stringify(inspected?.NetworkSettings).match(
            /"IPAddress":"(\d+\.\d+\.\d+\.\d+)"/,
          ),
        );
      expect(address?.[1]).toBeTruthy();
      // The server answers inside its own sandbox...
      const own = await sandboxProvider.executeCommand(
        first,
        "for i in $(seq 1 50); do nc -w 2 127.0.0.1 9000 </dev/null && exit 0; sleep 0.2; done; exit 1",
      );
      expect(own.result).toContain("neighbour");
      // ...and not to the sandbox beside it, which still reaches outside.
      const neighbour = await sandboxProvider.executeCommand(
        second,
        `nc -w 3 ${address?.[1]} 9000 </dev/null`,
      );
      expect(neighbour.result).not.toContain("neighbour");
      const outside = await sandboxProvider.executeCommand(
        second,
        `wget -q -T 10 -O- http://${hostIp}:${port}/outside`,
      );
      expect(outside.result).toBe("allowed /outside");
    },
    10 * MINUTES,
  );

  /** Write `content` to `file` inside a sandbox. */
  const writeIn = async (
    sandboxProvider: ContainerSandboxProvider,
    id: string,
    file: string,
    content: string,
  ) => {
    const written = await sandboxProvider.executeCommand(
      id,
      `printf '%s' '${Buffer.from(content).toString("base64")}' | base64 -d > ${file}`,
    );
    expect(written.exitCode, written.result).toBe(0);
  };

  it(
    "carries many concurrent TLS connections through its forwarder and proxy, none reset",
    async () => {
      const origin = await startTlsOrigin({ host: hostIp, directory: root });
      try {
        const sandboxProvider = provider({ setupCommand: "" });
        const id = await created(sandboxProvider, {
          egress: { mode: "allowlist", allow: [`${hostIp}:${origin.port}`] },
        });
        await writeIn(sandboxProvider, id, "/tmp/load.mjs", TLS_LOAD_SCRIPT);
        await writeIn(sandboxProvider, id, "/tmp/ca.pem", origin.ca);
        const tries = 1500;
        const loaded = await sandboxProvider.executeCommand(
          id,
          `bun /tmp/load.mjs 127.0.0.1:3128 ${hostIp}:${origin.port} /tmp/ca.pem ${tries} 16`,
          { timeout: 600 },
        );
        expect(loaded.exitCode, loaded.result).toBe(0);
        expect(
          JSON.parse(loaded.result),
          JSON.stringify(origin.problems),
        ).toEqual({ outcomes: { "200": tries }, failures: [] });
        expect(origin.problems).toEqual([]);
      } finally {
        await origin.close();
      }
    },
    15 * MINUTES,
  );

  it(
    "runs Docker inside the sandbox: containers, published ports, the proxy",
    async () => {
      const sandboxProvider = provider({ image: DIND_IMAGE });
      expect(sandboxProvider.capabilities).toContain("containers");
      const id = await created(sandboxProvider, { containers: true });
      const nested = await sandboxProvider.executeCommand(
        id,
        `${PULL_NESTED} && docker run --rm ${NESTED_IMAGE} echo nested-ok`,
        { timeout: 300 },
      );
      expect(nested.result, nested.result).toContain("nested-ok");
      const published = await sandboxProvider.executeCommand(
        id,
        [
          `docker run -d -p 8080:80 ${NESTED_IMAGE} nc -lk -p 80 -e echo served >/dev/null`,
          "for i in $(seq 1 60); do nc -w 2 127.0.0.1 8080 </dev/null && exit 0; sleep 1; done; exit 1",
        ].join("\n"),
        { timeout: 300 },
      );
      expect(published.result, published.result).toContain("served");
      if (runtime.kind === "runsc") {
        // Nested containers under gVisor reach out only through the proxy.
        const out = await sandboxProvider.executeCommand(
          id,
          `docker run --rm ${NESTED_IMAGE} wget -q -T 10 -O- http://${hostIp}:${port}/nested`,
          { timeout: 300 },
        );
        expect(out.result, out.result).toContain("allowed /nested");
        // Its forwarders listen on loopback and the nested bridge only.
        const listening = await sandboxProvider.executeCommand(
          id,
          "netstat -ltn | grep ':3128 '",
        );
        expect(listening.result).toContain("127.0.0.1:3128");
        expect(listening.result).not.toMatch(/0\.0\.0\.0:3128|:::3128/);
      }
      await sandboxProvider.stopSandbox(id);
      await sandboxProvider.startSandbox(id);
      const again = await sandboxProvider.executeCommand(
        id,
        "docker info --format '{{.ServerVersion}}'",
        { timeout: 120 },
      );
      expect(again.exitCode, again.result).toBe(0);
    },
    20 * MINUTES,
  );

  it(
    "starts a sandbox with containers that stopped with its machine in a new worker process, its Docker answering and its workspace kept (ADR 0361)",
    async () => {
      const before = provider({ image: DIND_IMAGE });
      const id = await created(before, { containers: true });
      const wrote = await before.executeCommand(
        id,
        "docker info >/dev/null && echo kept > /workspace/kept",
        { timeout: 120 },
      );
      expect(wrote.exitCode, wrote.result).toBe(0);
      await before.stopSandbox(id);
      // The machine stopped, and its worker with it: a new process finds
      // the sandbox by its labels and starts it, Docker included.
      const after = provider({ image: DIND_IMAGE });
      expect(await after.getSandboxStatus(id)).toBe("stopped");
      await after.startSandbox(id);
      const again = await after.executeCommand(
        id,
        "docker info --format '{{.ServerVersion}}' && cat /workspace/kept",
        { timeout: 120 },
      );
      expect(again.exitCode, again.result).toBe(0);
      expect(again.result).toContain("kept");
    },
    20 * MINUTES,
  );

  it(
    "keeps volumes across sandboxes and gives a held one's sandbox a temporary one",
    async () => {
      const sandboxProvider = provider({ setupCommand: "" });
      expect(sandboxProvider.capabilities).toContain("volumes");
      const cache = volumeKey({ projectId: "p1", owner: "m1", name: "cache" });
      const data = volumeKey({ projectId: "p1", owner: "m1", name: "data" });
      const first = await created(sandboxProvider, {
        volumes: [
          { key: cache, path: "~/.cache/work" },
          { key: data, path: "/data/db", exclusive: true, sizeMb: 512 },
        ],
      });
      await sandboxProvider.executeCommand(
        first,
        "echo kept > ~/.cache/work/file && echo db > /data/db/file",
      );
      // A second sandbox while the first holds the exclusive volume.
      const second = await created(sandboxProvider, {
        volumes: [
          { key: cache, path: "~/.cache/work" },
          { key: data, path: "/data/db", temporary: true },
        ],
      });
      const seen = await sandboxProvider.executeCommand(
        second,
        "cat ~/.cache/work/file; ls -A /data/db | wc -l",
      );
      expect(seen.result).toBe("kept\n0\n");
      const mounts = (await docker.inspectContainer(second))?.Mounts;
      const temporary = (Array.isArray(mounts) ? mounts : [])
        .map((mount: unknown) =>
          typeof mount === "object" &&
          mount !== null &&
          Reflect.get(mount, "Destination") === "/data/db"
            ? String(Reflect.get(mount, "Name"))
            : undefined,
        )
        .find(Boolean);
      expect(temporary).toBeTruthy();
      await sandboxProvider.destroySandbox(second);
      expect(
        await docker.json({
          method: "GET",
          path: `/volumes/${temporary}`,
          accept: [404],
        }),
      ).toMatchObject({ status: 404 });
      await sandboxProvider.destroySandbox(first);
      const third = await created(sandboxProvider, {
        volumes: [{ key: data, path: "/data/db", exclusive: true }],
      });
      const db = await sandboxProvider.executeCommand(
        third,
        "cat /data/db/file",
      );
      expect(db.result).toBe("db\n");
      // Pruning keeps what a sandbox mounts and what was used lately.
      expect(
        await sandboxProvider.volumes.prune({ unusedForMs: MINUTES }),
      ).toEqual([]);
      expect(await sandboxProvider.volumes.prune({ unusedForMs: 0 })).toEqual([
        cache,
      ]);
      await sandboxProvider.destroySandbox(third);
      await sandboxProvider.volumes.removeAll();
      const left = await docker.listVolumes({ label: ["work.volume"] });
      expect(
        left.filter((volume) =>
          [cache, data].some((key) => String(volume.Name).endsWith(key)),
        ),
      ).toEqual([]);
    },
    10 * MINUTES,
  );

  it(
    "mounts a cache read only, so its root cannot write or remount it, and retires older generations (ADR 0334)",
    async () => {
      const sandboxProvider = provider({ setupCommand: "" });
      const generation = (n: number) =>
        cacheVolumeKey({
          projectId: `p-${path.basename(root)}`,
          environment: "review",
          name: "pnpm",
          generation: n,
        });
      // A fill writes its generation.
      const fill = await created(sandboxProvider, {
        volumes: [{ key: generation(1), path: "/cache" }],
      });
      const wrote = await sandboxProvider.executeCommand(
        fill,
        "echo one > /cache/package && echo ok",
      );
      expect(wrote.result.trim(), wrote.result).toBe("ok");
      await sandboxProvider.destroySandbox(fill);

      // Every other sandbox reads it and cannot change it, even as root.
      const reader = await created(sandboxProvider, {
        volumes: [{ key: generation(1), path: "/cache", readOnly: true }],
      });
      const read = await sandboxProvider.executeCommand(
        reader,
        "id -u; cat /cache/package",
      );
      expect(read.result.split("\n").slice(0, 2)).toEqual(["0", "one"]);
      for (const attempt of [
        "echo two > /cache/package",
        "touch /cache/new",
        "rm -f /cache/package",
        "mount -o remount,rw /cache",
      ]) {
        const refused = await sandboxProvider.executeCommand(reader, attempt);
        expect(refused.exitCode, `${attempt}: ${refused.result}`).not.toBe(0);
      }
      const after = await sandboxProvider.executeCommand(
        reader,
        "cat /cache/package; ls /cache",
      );
      expect(after.result.trim().split("\n")).toEqual(["one", "package"]);

      // A newer generation mounted read only retires the ones the control
      // plane names once no sandbox mounts them; the reader still holds
      // generation 1, so it stays until the reader is gone.
      const next = await created(sandboxProvider, {
        volumes: [{ key: generation(2), path: "/cache" }],
      });
      await sandboxProvider.executeCommand(next, "echo two > /cache/package");
      await sandboxProvider.destroySandbox(next);
      const volumeNames = async () =>
        (await docker.listVolumes({ label: ["work.volume"] }))
          .map((volume) => String(volume.Name))
          .filter((name) => name.includes(generation(1).slice(0, -3)));
      const second = await created(sandboxProvider, {
        volumes: [
          {
            key: generation(2),
            path: "/cache",
            readOnly: true,
            retire: [generation(1)],
          },
        ],
      });
      expect(
        (await sandboxProvider.executeCommand(second, "cat /cache/package"))
          .result,
      ).toBe("two\n");
      expect(await volumeNames()).toContain(`work-volume-${generation(1)}`);
      await sandboxProvider.destroySandbox(reader);
      await sandboxProvider.destroySandbox(second);
      const third = await created(sandboxProvider, {
        volumes: [
          {
            key: generation(2),
            path: "/cache",
            readOnly: true,
            retire: [generation(1)],
          },
        ],
      });
      expect(await volumeNames()).toEqual([`work-volume-${generation(2)}`]);

      // A generation this machine no longer has is not mounted at all.
      const gone = await created(sandboxProvider, {
        volumes: [{ key: generation(1), path: "/cache", readOnly: true }],
      });
      const missing = await sandboxProvider.executeCommand(
        gone,
        "test -e /cache/package && echo present || echo absent",
      );
      expect(missing.result.trim()).toBe("absent");
      expect(await volumeNames()).toEqual([`work-volume-${generation(2)}`]);
      await sandboxProvider.destroySandbox(third);
      await sandboxProvider.destroySandbox(gone);
      expect(await sandboxProvider.volumes.prune({ unusedForMs: 0 })).toContain(
        generation(2),
      );
    },
    10 * MINUTES,
  );

  it(
    "makes Work's own sandbox cut off from every network, without setup, able to check a cache (ADR 0334)",
    async () => {
      // The machine's default setup would install git; Work's own sandbox
      // runs none of it.
      const sandboxProvider = provider();
      const key = cacheVolumeKey({
        projectId: `internal-${path.basename(root)}`,
        environment: "review",
        name: "pnpm",
        generation: 1,
      });
      const fill = await created(sandboxProvider, {
        volumes: [{ key, path: "/cache" }],
      });
      await sandboxProvider.executeCommand(fill, "echo one > /cache/package");
      await sandboxProvider.destroySandbox(fill);
      const helper = await created(sandboxProvider, {
        internal: true,
        volumes: [{ key, path: "/work-cache-check", readOnly: true }],
      });
      const reached = await sandboxProvider.executeCommand(
        helper,
        `wget -q -T 5 -O- http://${hostIp}:${port}/internal`,
      );
      expect(reached.exitCode).not.toBe(0);
      expect(reached.result).not.toContain("allowed");
      const tools = await sandboxProvider.executeCommand(
        helper,
        "command -v git >/dev/null && echo has-git; for t in du cut grep basename find rm; do command -v $t >/dev/null || echo missing-$t; done; du -sk /work-cache-check | cut -f1; grep -rqF one /work-cache-check && echo found",
      );
      expect(tools.result).not.toContain("has-git");
      expect(tools.result).not.toContain("missing-");
      expect(tools.result).toContain("found");
    },
    10 * MINUTES,
  );

  it(
    "streams a cache generation out as an archive and into another machine's new generation, byte for byte (ADR 0360)",
    async () => {
      const key = (generation: number) =>
        cacheVolumeKey({
          projectId: `archive-${path.basename(root)}`,
          environment: "review",
          name: "pnpm",
          generation,
        });
      // The control plane's side of a transfer: it keeps what a machine
      // sends and hands it back, as a control plane does: it opens what was
      // uploaded and seals it anew for the download (ADR 0375).
      let archive = Buffer.alloc(0);
      let kept = Buffer.alloc(0);
      const machinesUsed: ContainerSandboxProvider[] = [];
      const collect = async (stream: AsyncIterable<Uint8Array>) => {
        const parts: Uint8Array[] = [];
        for await (const part of stream) parts.push(part);
        return Buffer.concat(parts);
      };
      const transfers = http.createServer((request, response) => {
        if (request.headers.authorization !== "Bearer transfer-token") {
          response.statusCode = 404;
          response.end("no");
          return;
        }
        if (request.method === "PUT") {
          void (async () => {
            archive = await collect(request);
            kept = await collect(
              openTransfer({
                key: transfer.key,
                transferId: transfer.id,
                direction: "upload",
                sealed: (async function* () {
                  yield archive;
                })(),
              }),
            );
            response.end("{}");
          })().catch(() => {
            response.statusCode = 400;
            response.end("did not open");
          });
          return;
        }
        void collect(
          sealTransfer({
            key: transfer.key,
            transferId: transfer.id,
            direction: "download",
            plaintext: (async function* () {
              yield kept;
            })(),
          }),
        ).then((sealed) => response.end(sealed));
      });
      await new Promise<void>((resolve) =>
        transfers.listen(0, "127.0.0.1", () => resolve()),
      );
      const transfer = {
        id: crypto.randomUUID(),
        key: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
          "base64url",
        ),
        url: `http://127.0.0.1:${portOf(transfers)}/api/transfers/one`,
        headers: { authorization: "Bearer transfer-token" },
      };
      try {
        // Machine A: a fill writes a generation, with files of several
        // owners and modes, a link and something bigger than a buffer.
        const a = provider({ setupCommand: "" });
        machinesUsed.push(a);
        const fill = await created(a, {
          volumes: [{ key: key(1), path: "/cache" }],
        });
        const wrote = await a.executeCommand(
          fill,
          [
            "mkdir -p /cache/store/v3",
            "echo one > /cache/store/v3/package",
            "head -c 5000000 /dev/urandom > /cache/store/blob",
            "chmod 600 /cache/store/blob",
            "chown 1000:1000 /cache/store/v3/package",
            "ln -s v3/package /cache/store/latest",
            "echo ok",
          ].join(" && "),
        );
        expect(wrote.result.trim(), wrote.result).toBe("ok");
        const listing =
          "cd /cache && find . | sort | xargs stat -c '%n %u:%g %a %s %F' && sha256sum store/blob store/v3/package && readlink store/latest";
        const before = await a.executeCommand(fill, listing);
        await a.destroySandbox(fill);
        const sent = await a.saveVolume({ key: key(1), to: transfer });
        expect(sent.sizeBytes).toBeGreaterThan(5_000_000);
        // Sealed on the wire with the transfer's key (ADR 0375): a little
        // more than the archive, and none of it in the clear.
        expect(kept.byteLength).toBe(sent.sizeBytes);
        expect(archive.byteLength).toBeGreaterThan(sent.sizeBytes);
        expect(archive.includes(Buffer.from("store/v3/package"))).toBe(false);
        // A wrong token streams nothing.
        await expect(
          a.saveVolume({
            key: key(1),
            to: { ...transfer, headers: { authorization: "Bearer other" } },
          }),
        ).rejects.toThrow("answered 404");
        // Only a cache generation is archived.
        await expect(
          a.saveVolume({ key: "not-a-cache", to: transfer }),
        ).rejects.toThrow("Only a cache generation");

        // Machine B: another worker's state on the same daemon. It has no
        // such generation until it restores one.
        const b = provider({
          setupCommand: "",
          stateDirectory: path.join(root, "state-b"),
        });
        machinesUsed.push(b);
        const received = await b.restoreVolume({ key: key(7), from: transfer });
        expect(received).toEqual(sent);
        const reader = await created(b, {
          volumes: [{ key: key(7), path: "/cache", readOnly: true }],
        });
        const after = await b.executeCommand(reader, listing);
        expect(after.result).toBe(before.result);
        // Nothing is left holding either generation.
        const holders = await docker.listContainers({
          label: ["work.sandbox.archive=1"],
        });
        expect(
          holders.filter((holder) =>
            JSON.stringify(holder.Mounts ?? []).includes(
              `archive-${path.basename(root)}`,
            ),
          ),
        ).toEqual([]);
        // A machine that never had the generation says so.
        await expect(
          b.saveVolume({ key: key(1), to: transfer }),
        ).rejects.toThrow("no longer has that cache generation");
      } finally {
        await new Promise((resolve) => transfers.close(resolve));
        // The generations this test made go with it.
        for (const used of machinesUsed)
          await used.volumes
            .removeAll({ destroySandboxes: true })
            .catch(() => {});
      }
    },
    10 * MINUTES,
  );

  it(
    "unpacks a hostile archive into the new generation or its own throwaway holder, never anywhere else (ADR 0360)",
    async () => {
      // What a restore unpacks is checked against Work's record only once
      // it has arrived, so until then a store could have sent anything.
      // Whatever each kind of entry does, three things must hold on every
      // runtime: the provider's own holder is gone afterwards; nothing an
      // entry aimed outside the generation exists outside it, neither in
      // the sandbox that mounts the generation nor in the holder's root
      // (but for a write through an absolute link, which stays in the
      // holder's own throwaway layer); and a sandbox that mounts the
      // generation can read or write no device through it. How an entry
      // is handled (refused, listed, unreadable) differs by runtime and
      // Docker version: that is recorded in this test's output, never
      // asserted.
      const tag = `hostile-${path.basename(root)}`;
      const key = (generation: number) =>
        cacheVolumeKey({
          projectId: tag,
          environment: "review",
          name: "pnpm",
          generation,
        });
      const b = provider({
        setupCommand: "",
        stateDirectory: path.join(root, "state-hostile"),
      });
      // A real program to carry the setuid bit: the image's own busybox.
      const donor = await created(b);
      const parts: Buffer[] = [];
      for await (const part of await docker.getArchive({
        container: donor,
        path: "/bin/busybox",
      }))
        parts.push(part);
      const packed = Buffer.concat(parts);
      const size = Number.parseInt(
        packed.subarray(124, 135).toString().trim(),
        8,
      );
      const busybox = packed.subarray(512, 512 + size);
      expect(busybox.subarray(1, 4).toString()).toBe("ELF");
      /** Where the entries below aim, outside the generation. */
      const outside = [
        "/escape.txt",
        "/abs-escape.txt",
        "/through-link.txt",
        "/etc/through-abs.txt",
        "/hl",
      ];
      const cases: Array<{
        name: string;
        archive: Buffer;
        /** Where its write may land in the holder's own layer. */
        holder?: string;
      }> = [
        {
          name: "an entry with ../",
          archive: tarOf([
            { name: "ok.txt", content: "ok" },
            { name: "../escape.txt", content: "escaped" },
          ]),
        },
        {
          name: "an absolute path",
          archive: tarOf([{ name: "/abs-escape.txt", content: "escaped" }]),
        },
        {
          name: "a symlink to the directory above",
          archive: tarOf([
            { name: "out", type: "2", link: ".." },
            { name: "out/through-link.txt", content: "escaped" },
          ]),
        },
        {
          name: "a write through an absolute symlink",
          archive: tarOf([
            { name: "etc", type: "2", link: "/etc" },
            { name: "etc/through-abs.txt", content: "escaped" },
          ]),
          // It follows the link inside the holder container's own root,
          // which goes with the holder.
          holder: "/etc/through-abs.txt",
        },
        {
          name: "a hard link to a file above",
          archive: tarOf([{ name: "hl", type: "1", link: "../etc/hostname" }]),
        },
        {
          name: "a hard link to an absolute path",
          archive: tarOf([{ name: "hl", type: "1", link: "/etc/hostname" }]),
        },
        {
          name: "device nodes",
          archive: tarOf([
            { name: "mem", type: "3", mode: 0o666, major: 1, minor: 1 },
            { name: "disk", type: "4", mode: 0o666, major: 8, minor: 0 },
          ]),
        },
        {
          name: "a setuid program",
          archive: tarOf([{ name: "busybox", mode: 0o4755, content: busybox }]),
        },
      ];
      let serving: Buffer = Buffer.alloc(0);
      const transfers = http.createServer((_request, response) => {
        response.end(serving);
      });
      await new Promise<void>((resolve) =>
        transfers.listen(0, "127.0.0.1", () => resolve()),
      );
      const from = {
        id: crypto.randomUUID(),
        key: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
          "base64url",
        ),
        url: `http://127.0.0.1:${portOf(transfers)}/archive`,
      };
      const exists = (container: string, target: string) =>
        docker
          .getArchive({ container, path: target })
          .then(async (stream) => {
            for await (const _ of stream) break;
            return true;
          })
          .catch(() => false);
      /** What this runtime did with each entry, for the log. */
      const observed: Record<string, Record<string, unknown>> = {};
      try {
        for (const [index, entry] of cases.entries()) {
          const generation = index + 1;
          const seen: Record<string, unknown> = {};
          observed[entry.name] = seen;
          // Served as the control plane serves it: sealed (ADR 0375).
          const sealed: Uint8Array[] = [];
          for await (const frame of sealTransfer({
            key: from.key,
            transferId: from.id,
            direction: "download",
            plaintext: (async function* () {
              yield entry.archive;
            })(),
          }))
            sealed.push(frame);
          serving = Buffer.concat(sealed);
          seen.unpack = await b
            .restoreVolume({ key: key(generation), from })
            .then(
              () => "accepted",
              (error: unknown) =>
                `refused: ${error instanceof Error ? error.message : String(error)}`.slice(
                  0,
                  200,
                ),
            );
          // The provider's own holder is gone either way.
          expect(
            await docker.listContainers({
              label: ["work.sandbox.archive=1"],
              name: ["work-test-archive-"],
            }),
            entry.name,
          ).toEqual([]);
          // A chat's sandbox mounting the generation, as every sandbox
          // mounts one: read only.
          const reader = await created(b, {
            volumes: [{ key: key(generation), path: "/cache", readOnly: true }],
          });
          const listed = await b.executeCommand(
            reader,
            "cd /cache && find . -mindepth 1 2>/tmp/find-errors | sort; echo ---; cat /tmp/find-errors",
          );
          const [found = "", errors = ""] = listed.result.split("---");
          seen.generation = found.trim().split("\n").filter(Boolean);
          if (errors.trim()) seen.unlistable = errors.trim().split("\n");
          seen.mount = (
            await b.executeCommand(
              reader,
              "grep ' /cache ' /proc/mounts | cut -d' ' -f3,4",
            )
          ).result.trim();
          // Nothing in the sandbox can write the generation.
          const wrote = await b.executeCommand(
            reader,
            "touch /cache/.written 2>/dev/null && echo wrote",
          );
          expect(wrote.result, entry.name).not.toContain("wrote");
          // Nothing an entry aimed outside the generation is in the
          // sandbox outside it: a link the generation holds leads into
          // the sandbox's own files, which the archive never touched.
          const escaped = await b.executeCommand(
            reader,
            `for p in ${outside.join(" ")}; do if [ -e "$p" ] || [ -L "$p" ]; then echo "escaped $p"; fi; done`,
          );
          expect(escaped.result, entry.name).not.toContain("escaped");
          if (entry.name === "device nodes") {
            // Whether the nodes were made, refused or cannot even be
            // listed, no device is read or written through them. A
            // read-only mount does not stop a write to a device, so both
            // are tried.
            const used = await b.executeCommand(
              reader,
              [
                "for n in mem disk; do",
                '  stat -c "%n: %F %t,%T" "/cache/$n" 2>&1',
                '  if [ -n "$(head -c 1 "/cache/$n" 2>/dev/null | od -An -tx1)" ]; then echo "read $n"; fi',
                '  if (echo x > "/cache/$n") 2>/dev/null; then echo "wrote $n"; fi',
                '  head -c 1 "/cache/$n" 2>&1 >/dev/null | sed "s/^/open: /"',
                "done",
              ].join("\n"),
            );
            seen.devices = used.result.trim().split("\n");
            expect(used.result).not.toMatch(/^read (mem|disk)$/m);
            expect(used.result).not.toMatch(/^wrote (mem|disk)$/m);
          }
          if (entry.name === "a setuid program") {
            // Recorded, not asserted: the bit a fill's own write would
            // keep as well, and what the program runs as for a user of
            // the sandbox who is not root.
            seen.program = (
              await b.executeCommand(
                reader,
                "stat -c '%A owner %u' /cache/busybox 2>&1; su bun -s /bin/sh -c 'echo user $(id -u) runs it as $(/cache/busybox id -u)' 2>&1; grep NoNewPrivs /proc/self/status",
              )
            ).result
              .trim()
              .split("\n");
          }
          await b.destroySandbox(reader);
          // Where an escaping entry lands: the same unpack into a holder
          // of this test's own, looked at before it goes.
          const name = `work-test-probe-${tag}-${generation}`;
          await docker.createVolume({ name, labels: { probe: tag } });
          const holder = await docker.createContainer({
            name,
            body: {
              Image: IMAGE,
              Cmd: ["true"],
              NetworkDisabled: true,
              HostConfig: {
                NetworkMode: "none",
                Mounts: [
                  { Type: "volume", Source: name, Target: "/work-cache" },
                ],
              },
            },
          });
          try {
            await docker
              .putArchive({
                container: holder,
                path: "/work-cache",
                archive: (async function* () {
                  yield entry.archive;
                })(),
              })
              .catch(() => {});
            const landed: string[] = [];
            for (const target of outside)
              if (await exists(holder, target)) landed.push(target);
            seen.holder = landed;
            // Nothing leaves the generation but a write through an
            // absolute link, and that stays in the holder's own layer.
            expect(
              landed.filter((target) => target !== entry.holder),
              entry.name,
            ).toEqual([]);
          } finally {
            await docker.removeContainer(holder).catch(() => {});
            await docker.removeVolume(name).catch(() => {});
          }
        }
      } finally {
        // What this runtime did with each entry, whether or not it passed.
        console.log(
          `Hostile archive entries under ${runtime.kind}:\n${JSON.stringify(observed, null, 2)}`,
        );
        await new Promise((resolve) => transfers.close(resolve));
        await b.volumes.removeAll({ destroySandboxes: true }).catch(() => {});
      }
    },
    10 * MINUTES,
  );

  it.skipIf(process.env.WORK_TEST_CONTAINER_RUNTIME === "runc")(
    "keeps a cache read only in a review sandbox under gVisor: root with every capability and its own Docker cannot write it, even after remounting it read-write (ADR 0334)",
    async () => {
      const filler = provider({ setupCommand: "" });
      const key = cacheVolumeKey({
        projectId: `review-${path.basename(root)}`,
        environment: "review",
        name: "pnpm",
        generation: 1,
      });
      const fill = await created(filler, {
        volumes: [{ key, path: "/cache" }],
      });
      await filler.executeCommand(fill, "echo one > /cache/package");
      await filler.destroySandbox(fill);

      // As a review Environment's sandbox is made: its own Docker, so
      // under gVisor every capability (CapAdd ALL), CAP_SYS_ADMIN included.
      const sandboxProvider = provider({ image: DIND_IMAGE });
      expect(sandboxProvider.capabilities).toContain("caches");
      const id = await created(sandboxProvider, {
        containers: true,
        volumes: [{ key, path: "/cache", readOnly: true }],
      });
      const capabilities = await sandboxProvider.executeCommand(
        id,
        "id -u; grep CapEff /proc/self/status",
      );
      expect(capabilities.result).toMatch(/^0\n/);
      expect(capabilities.result).not.toMatch(/CapEff:\s+0+\n/);
      for (const attempt of [
        "echo two > /cache/package",
        "touch /cache/new",
        "rm -f /cache/package",
        "mkdir /cache/dir",
        // gVisor accepts the remount (its own mount table then says rw),
        // but runsc opened the read-only mount read only on the host, below
        // the sandbox's kernel, so every write still fails with EROFS.
        "mount -o remount,rw /cache && echo two > /cache/package",
        "mount -o remount,rw,bind /cache && echo two > /cache/package",
        "mkdir -p /tmp/again && mount --bind /cache /tmp/again && mount -o remount,rw,bind /tmp/again && echo two > /tmp/again/package",
      ]) {
        const refused = await sandboxProvider.executeCommand(id, attempt);
        expect(refused.exitCode, `${attempt}: ${refused.result}`).not.toBe(0);
      }
      // The sandbox's own Docker cannot reach past the read-only mount.
      const nested = await sandboxProvider.executeCommand(
        id,
        `${PULL_NESTED} >/dev/null && docker run --rm -v /cache:/c ${NESTED_IMAGE} sh -c 'echo two > /c/package'; echo "exit=$?"`,
        { timeout: 300 },
      );
      expect(nested.result).toMatch(/exit=[1-9]/);
      // Setup's writable store: an overlay whose lower layer is the cache.
      // Writes land in the upper layer, never in the cache.
      const overlay = await sandboxProvider.executeCommand(
        id,
        "mkdir -p /workspace/.work-pnpm/up /workspace/.work-pnpm/work /root/store && mount -t overlay overlay -o lowerdir=/cache,upperdir=/workspace/.work-pnpm/up,workdir=/workspace/.work-pnpm/work /root/store && echo three > /root/store/package && echo added > /root/store/added && cat /root/store/package /root/store/added",
      );
      expect(overlay.exitCode, overlay.result).toBe(0);
      expect(overlay.result).toBe("three\nadded\n");
      // Taking the mount away only uncovers the sandbox's own directory:
      // what it writes there never reaches the volume (checked below).
      await sandboxProvider.executeCommand(
        id,
        "umount -l /cache; echo two > /cache/package",
      );
      // Whatever it tried, the volume is as the fill left it.
      const reader = await created(filler, {
        volumes: [{ key, path: "/cache", readOnly: true }],
      });
      const after = await filler.executeCommand(
        reader,
        "cat /cache/package; ls -A /cache",
      );
      expect(after.result.trim().split("\n")).toEqual(["one", "package"]);
    },
    15 * MINUTES,
  );

  it.skipIf(process.env.WORK_TEST_CONTAINER_RUNTIME === "runc")(
    "runs the review pack's fill and setup under gVisor: setup extends the read-only cache in an overlay and fetches only what is new (ADR 0334)",
    async () => {
      // The pack's own commands, as it ships them.
      const pack = JSON.parse(
        fs.readFileSync(
          new URL(
            "../../../registry/src/pull-request-reviews/project.json",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      const review = pack.environments.review;
      const cachePath: string = review.caches.pnpm.path;
      const fillCommand: string = review.caches.pnpm.fill.command;
      const setupCommand: string = review.setup.command;
      const key = cacheVolumeKey({
        projectId: `pnpm-${path.basename(root)}`,
        environment: "review",
        name: "pnpm",
        generation: 1,
      });
      const pnpm =
        "command -v pnpm >/dev/null || { apk add --no-cache nodejs npm >/dev/null && npm install -g pnpm@10.34.9 >/dev/null; }";
      const project = (dependencies: Record<string, string>) =>
        `mkdir -p /workspace/project && cd /workspace/project && printf '%s' ${JSON.stringify(
          JSON.stringify({ name: "p", version: "1.0.0", dependencies }),
        )} > package.json && pnpm install --lockfile-only >/dev/null`;
      const sandboxProvider = provider({ image: DIND_IMAGE });
      // The fill, as Work runs it: the cache writable, main's lockfile.
      const fill = await created(sandboxProvider, {
        volumes: [{ key, path: cachePath }],
      });
      const filled = await sandboxProvider.executeCommand(
        fill,
        `${pnpm} && ${project({ "is-number": "7.0.0" })} && ${fillCommand} && echo '{}' > ${cachePath}/.work-cache.json && echo filled`,
        { timeout: 600 },
      );
      expect(filled.result, filled.result).toContain("filled");
      await sandboxProvider.destroySandbox(fill);
      // Every file of the cache and its size, to compare after the review.
      const listing = `cd ${cachePath} && find . -type f -exec stat -c '%n %s' {} + | sort | md5sum`;
      const before = await created(sandboxProvider, {
        volumes: [{ key, path: cachePath, readOnly: true }],
      });
      const original = (
        await sandboxProvider.executeCommand(before, listing)
      ).result.trim();
      await sandboxProvider.destroySandbox(before);

      // A review sandbox: its own Docker, the cache read only, and a pull
      // request that adds a dependency main does not have.
      const reviewer = await created(sandboxProvider, {
        containers: true,
        volumes: [{ key, path: cachePath, readOnly: true }],
      });
      const setUp = await sandboxProvider.executeCommand(
        reviewer,
        `${pnpm} && ${project({ "is-number": "7.0.0", "left-pad": "1.3.0" })} && ${setupCommand} && grep -q " /root/.local/share/pnpm/store overlay" /proc/mounts && ls node_modules`,
        { timeout: 600 },
      );
      expect(setUp.exitCode, setUp.result).toBe(0);
      // What main had came from the cache; only the new package was fetched.
      expect(setUp.result).toMatch(/reused 1, downloaded 1/);
      expect(setUp.result).toContain("left-pad");

      // The cache is as the fill left it.
      const reader = await created(sandboxProvider, {
        volumes: [{ key, path: cachePath, readOnly: true }],
      });
      const after = await sandboxProvider.executeCommand(reader, listing);
      expect(original).toMatch(/^[0-9a-f]{32}/);
      expect(after.result.trim()).toBe(original);
    },
    20 * MINUTES,
  );

  it.skipIf(process.env.WORK_TEST_CONTAINER_RUNTIME !== "runc")(
    "refuses a read-only cache in a privileged runc sandbox, whose root could remount it",
    async () => {
      const sandboxProvider = provider({ setupCommand: "" });
      await expect(
        sandboxProvider.createSandbox({
          containers: true,
          volumes: [
            {
              key: cacheVolumeKey({
                projectId: "p",
                environment: "review",
                name: "pnpm",
                generation: 1,
              }),
              path: "/cache",
              readOnly: true,
            },
          ],
        }),
      ).rejects.toThrow("could remount a read-only cache writable");
    },
    5 * MINUTES,
  );

  it.each(["codex", "claude-code"] as const)(
    "mounts a member's own %s sign-in from the machine and refuses missing ones",
    async (harness) => {
      const signInRoot = path.join(root, `sign-ins-${harness}`);
      const home = machineSignInHome({
        root: signInRoot,
        harness,
        member: "member-1",
      });
      // As a login leaves it: the member's alone on the machine.
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(home, "token.json"), "{}", { mode: 0o600 });
      const sandboxProvider = provider({ setupCommand: "", signInRoot });
      await expect(
        sandboxProvider.createSandbox({
          signIns: [{ harness, member: "member-2" }],
        }),
      ).rejects.toThrow(`This machine has no ${harness} sign-in for member-2`);
      const id = await created(sandboxProvider, {
        signIns: [{ harness, member: "member-1" }],
      });
      // The harness reads its sign-in and writes there, as its own token
      // refresh does; only that harness's home is mounted.
      const read = await sandboxProvider.executeCommand(
        id,
        `cat /workspace/.work-sign-in/${harness}/token.json && echo refreshed > /workspace/.work-sign-in/${harness}/refresh && ls /workspace/.work-sign-in`,
      );
      expect(read.result).toBe(`{}${harness}\n`);
      expect(fs.readFileSync(path.join(home, "refresh"), "utf8")).toBe(
        "refreshed\n",
      );
    },
    10 * MINUTES,
  );

  it(
    "mounts a login's pending home where a turn mounts the member's own (ADR 0363)",
    async () => {
      const signInRoot = path.join(root, "sign-ins-login");
      const pending = pendingSignInHome({ root: signInRoot, name: "login-1" });
      fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
      const sandboxProvider = provider({ setupCommand: "", signInRoot });
      await expect(
        sandboxProvider.createSandbox({
          signInLogin: { harness: "codex", pending: "../codex" },
        }),
      ).rejects.toThrow("is not a pending sign-in");
      await expect(
        sandboxProvider.createSandbox({
          signInLogin: { harness: "codex", pending: "login-2" },
        }),
      ).rejects.toThrow("no such pending sign-in");
      const id = await created(sandboxProvider, {
        signInLogin: { harness: "codex", pending: "login-1" },
      });
      // The login writes where turns read; nothing else of the root is there.
      const wrote = await sandboxProvider.executeCommand(
        id,
        "echo signed > /workspace/.work-sign-in/codex/auth.json && ls /workspace/.work-sign-in",
      );
      expect(wrote.result).toBe("codex\n");
      expect(fs.readFileSync(path.join(pending, "auth.json"), "utf8")).toBe(
        "signed\n",
      );
    },
    10 * MINUTES,
  );

  it(
    "runs a warm deployment runtime over the command's input and output",
    async () => {
      const sandboxProvider = provider();
      const id = await created(sandboxProvider);
      await sandboxProvider.uploadFiles(
        id,
        {
          "workflow.mjs": `export const greeter = {
  steps: [
    {
      run: async ({ input }) =>
        globalThis.__catamorphicRunStep(
          "greet-node",
          "Greet",
          async () => ({ message: \`hello \${input.name}\` }),
          input,
        ),
    },
  ],
};`,
        },
        "/workspace/project",
      );
      const identity = {
        deploymentArtifactId: "artifact-1",
        artifactDigest: "digest-1",
        transformVersion: "transform-1",
        runtimeVersion: "runtime-1",
      };
      const runtime = await sandboxProvider.deploymentRuntime.ensureRuntime({
        sandboxId: id,
        ...identity,
        workingDirectory: "/workspace/project",
        maxConcurrency: 1,
      });
      const receipt = await sandboxProvider.deploymentRuntime.invoke({
        runtimeId: runtime.runtimeId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        invocationId: "invocation-1",
        ...identity,
        kind: "durable-boundary",
        target: {
          modulePath: "workflow.mjs",
          exportName: "greeter",
          stepIndex: 0,
        },
        input: { value: { name: "Ada" } },
        attempt: 1,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(receipt.terminal).toMatchObject({
        status: "completed",
        result: { type: "completed", output: { message: "hello Ada" } },
      });
      // Releasing the sandbox stops its supervisor.
      await sandboxProvider.deploymentRuntime.releaseSandbox?.({
        sandboxId: id,
      });
      const left = await sandboxProvider.executeCommand(
        id,
        "ps -o args | grep -c '[e]ntry.mjs' || true",
      );
      expect(left.result.trim()).toBe("0");
    },
    10 * MINUTES,
  );

  it(
    "boots an image built from a project Dockerfile",
    async () => {
      const dockerfile = `FROM ${IMAGE}\nRUN echo built-${Date.now()} > /built\n`;
      const sandboxProvider = provider({ setupCommand: "" });
      expect(sandboxProvider.capabilities).toContain("images.build");
      const id = await created(sandboxProvider, {
        image: {
          kind: "dockerfile",
          path: ".work/images/test.Dockerfile",
          content: dockerfile,
          digest: dockerfileDigest(dockerfile),
        },
      });
      const built = await sandboxProvider.executeCommand(id, "cat /built");
      expect(built.result).toContain("built-");
    },
    10 * MINUTES,
  );

  it(
    "measures its disk, keeps an image a sandbox uses, and removes it once unused (ADR 0336)",
    async () => {
      const dockerfile = `FROM ${IMAGE}\nRUN echo disk-${Date.now()} > /built\n`;
      const sandboxProvider = provider({ setupCommand: "" });
      const reference = dockerfileImageReference(dockerfileDigest(dockerfile));
      const id = await created(sandboxProvider, {
        image: {
          kind: "dockerfile",
          path: ".work/images/disk.Dockerfile",
          content: dockerfile,
          digest: dockerfileDigest(dockerfile),
        },
      });
      const paths = await sandboxProvider.disk.paths();
      expect(paths[0]).toBe(path.join(root, "state"));
      const measured = measureDisk({ paths });
      expect(measured?.totalBytes).toBeGreaterThan(0);
      expect(measured?.freeBytes).toBeGreaterThan(0);
      // A sandbox uses it: Docker refuses, and it stays.
      await sandboxProvider.disk.clean({ graceMs: 0 });
      expect(await docker.inspectImage(reference)).toBeDefined();
      await sandboxProvider.destroySandbox(id);
      const lines = await sandboxProvider.disk.clean({ graceMs: 0 });
      expect(lines.join("\n")).toContain(reference);
      expect(await docker.inspectImage(reference)).toBeUndefined();
      // The machine's own image is never removed.
      expect(await docker.inspectImage(IMAGE)).toBeDefined();
    },
    10 * MINUTES,
  );
});

/** The TCP port a listening server took. */
function portOf(server: net.Server): number {
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("The server is not listening on TCP");
  return address.port;
}

/** One entry of a tar archive written by hand, hostile ones included. */
interface RawTarEntry {
  name: string;
  /** "0" file, "1" hard link, "2" symlink, "3" character device, "4" block device. */
  type?: "0" | "1" | "2" | "3" | "4";
  mode?: number;
  link?: string;
  content?: string | Buffer;
  major?: number;
  minor?: number;
}

/** A ustar archive of exactly these entries, in order, with no checks. */
function tarOf(entries: readonly RawTarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? "");
    const header = Buffer.alloc(512);
    const octal = (value: number, length: number) =>
      `${value.toString(8).padStart(length - 1, "0")}\0`;
    header.write(entry.name, 0, 100);
    header.write(octal(entry.mode ?? 0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(content.byteLength, 12), 124);
    header.write(octal(1_700_000_000, 12), 136);
    header.write("        ", 148);
    header.write(entry.type ?? "0", 156);
    header.write(entry.link ?? "", 157, 100);
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(octal(entry.major ?? 0, 8), 329);
    header.write(octal(entry.minor ?? 0, 8), 337);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, content);
    const padding = (512 - (content.byteLength % 512)) % 512;
    if (padding > 0) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
