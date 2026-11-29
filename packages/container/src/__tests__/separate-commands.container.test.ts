import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "@catamorphic/agent-protocol";
import {
  type AttemptStart,
  encodeLine,
  RUNNER_PROTOCOL_VERSION,
  type RunnerCommandFrame,
} from "@catamorphic/agent-protocol/runner";
import {
  commandShellFiles,
  followProcess,
  SANDBOX_CAPABILITIES,
  SEPARATE_COMMANDS_SOCKET,
  SEPARATE_HARNESS,
} from "@catamorphic/sandbox";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DockerClient, dockerEndpoint } from "../docker-client.js";
import { ContainerSandboxProvider } from "../sandbox-provider.js";
import { type ContainerRuntime, probeContainerSupport } from "../support.js";

// Real containers, as sandbox-provider.container.test.ts: WORK_TEST_CONTAINER=1
// with a Docker daemon (scripts/test-in-docker.sh sets up gVisor).
const enabled = process.env.WORK_TEST_CONTAINER === "1";
/**
 * The sandboxes' image: the pinned Bun on Alpine with what Work's default
 * setup installs (bash, Git), which these restricted sandboxes cannot
 * install themselves. Alpine keeps busybox's tools and its login profile,
 * as the review image does. WORK_TEST_CONTAINER_IMAGE names an image that
 * already has them, used as it is.
 */
const BASE =
  "oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a";
const TEST_IMAGE_DOCKERFILE = `FROM ${BASE}\nRUN apk add --no-cache bash git\n`;
const MINUTES = 60_000;
const PROJECT = "/workspace/project";
const SECRETS = "/workspace/.work-session/env/secrets.sh";
const SHIM = SEPARATE_HARNESS.shim;
const RETURNS = SEPARATE_HARNESS.temporary;
const HARNESS = `${SEPARATE_HARNESS.uid}:${SEPARATE_HARNESS.gid}`;

/**
 * A sandbox that runs an agent's commands apart from the agent (ADR 0332):
 * what the command side can and cannot reach, how its commands come back,
 * and that the pair lives and ends as one sandbox.
 */
describe.skipIf(!enabled)("commands apart from the agent (ADR 0332)", () => {
  const docker = new DockerClient(dockerEndpoint(process.env.DOCKER_HOST));
  let runtime: ContainerRuntime;
  let root: string;
  let server: http.Server;
  let other: http.Server;
  let hostIp: string;
  let provider: ContainerSandboxProvider;
  let image: string;
  const sandboxes: string[] = [];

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
    root = fs.mkdtempSync(path.join(os.tmpdir(), "work-sep-"));
    const serve = (text: string) =>
      http.createServer((_request, response) => response.end(text));
    server = serve("gateway");
    other = serve("elsewhere");
    for (const listening of [server, other])
      await new Promise<void>((resolve) =>
        listening.listen(0, "0.0.0.0", () => resolve()),
      );
    hostIp =
      Object.values(os.networkInterfaces())
        .flat()
        .find((entry) => entry?.family === "IPv4" && !entry.internal)
        ?.address ?? "";
    if (!hostIp) throw new Error("This machine has no external IPv4 address");
    image = process.env.WORK_TEST_CONTAINER_IMAGE ?? "";
    if (!image) {
      image = `work-separate-commands-test:${createHash("sha256").update(TEST_IMAGE_DOCKERFILE).digest("hex").slice(0, 12)}`;
      if (!(await docker.inspectImage(image)))
        await docker.buildImage({
          tag: image,
          dockerfile: TEST_IMAGE_DOCKERFILE,
        });
    } else if (!(await docker.inspectImage(image)))
      await docker.pullImage(image);
    provider = new ContainerSandboxProvider({
      docker,
      runtime,
      stateDirectory: path.join(root, "state"),
      image,
      namePrefix: "work-sep",
      // Restricted sandboxes install nothing: the image has what they need.
      setupCommand: "",
    });
  }, 10 * MINUTES);

  afterEach(async () => {
    for (const id of sandboxes.splice(0))
      await provider.destroySandbox(id).catch(() => {});
  }, 5 * MINUTES);

  afterAll(async () => {
    for (const listening of [server, other])
      await new Promise((resolve) => listening?.close(resolve));
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }, 5 * MINUTES);

  /**
   * A separated sandbox reaching only the "gateway". The provider lays out
   * its agent side: the shim, the harness's folders, Git replaced.
   */
  const separated = async (owner: ContainerSandboxProvider = provider) => {
    expect(owner.capabilities).toContain(SANDBOX_CAPABILITIES.separateCommands);
    const { id } = await owner.createSandbox({
      egress: { mode: "allowlist", allow: [`${hostIp}:${portOf(server)}`] },
      separateCommands: { shared: [PROJECT], envFiles: [SECRETS] },
    });
    sandboxes.push(id);
    // Prepared on first use, as a runner's start does.
    await agent(id, "true", undefined, owner);
    // What the agent side holds and its commands must not reach.
    await owner.uploadFiles(
      id,
      {
        "grants/model/1": "model-grant",
        "grants/github/1": "github-grant",
        "runner/state.json": '{"thread":"harness state"}',
      },
      "/workspace/.work-session",
      { side: "agent" },
    );
    await owner.uploadFiles(
      id,
      { "abc/skills/review.md": "trusted procedure" },
      "/workspace/.work-program",
      { side: "agent" },
    );
    // What the command side's own session folder holds for its commands.
    await owner.uploadFiles(
      id,
      { "env/secrets.sh": "export TEST_SECRET='for-tests'\n" },
      "/workspace/.work-session",
    );
    return id;
  };

  const agent = (
    id: string,
    command: string,
    env?: Record<string, string>,
    owner: ContainerSandboxProvider = provider,
  ) =>
    owner.executeCommand(id, command, {
      side: "agent",
      timeout: 120,
      ...(env ? { env } : {}),
    });

  /** A command as the harness's own user beside the runner (ADR 0332). */
  const harness = async (
    id: string,
    command: string,
    env?: Record<string, string>,
  ) => {
    const ran = await docker.exec({
      container: `${id}-agent`,
      cmd: ["sh", "-c", command],
      user: HARNESS,
      workingDir: PROJECT,
      ...(env ? { env } : {}),
    });
    return {
      exitCode: ran.exitCode,
      result: `${ran.stdout}${ran.stdout && ran.stderr ? "\n" : ""}${ran.stderr}`,
    };
  };

  /** A command as the agent's harness runs it: through its shell. */
  const throughShim = (
    id: string,
    script: string,
    env?: Record<string, string>,
  ) => harness(id, `${SHIM}/bin/bash -c ${quote(script)}`, env);

  it(
    "runs the agent's commands on the command side, which reaches nothing of the agent's",
    async () => {
      const id = await separated();
      // Output, errors and the exit code come back to the agent.
      const ran = await throughShim(id, "echo out; echo err >&2; exit 7");
      expect(ran.exitCode).toBe(7);
      expect(ran.result).toContain("out");
      expect(ran.result).toContain("err");
      // It ran on the command side: its own session files loaded, the
      // agent's grants, harness state and program absent.
      expect(
        (await throughShim(id, 'printf "%s" "$TEST_SECRET"')).result.trim(),
      ).toBe("for-tests");
      const looked = await throughShim(
        id,
        "for f in /workspace/.work-session/grants /workspace/.work-session/runner /workspace/.work-program /run/work-commands; do [ -e $f ] && echo found $f; done; echo looked",
      );
      expect(looked.result).not.toContain("found");
      expect(looked.result).toContain("looked");
      // The agent side still has them, for its runner alone.
      expect(
        (await agent(id, "cat /workspace/.work-session/grants/model/1")).result,
      ).toBe("model-grant");
      const denied = await harness(
        id,
        "cat /workspace/.work-session/grants/model/1",
      );
      expect(denied.exitCode).not.toBe(0);
      expect(denied.result).not.toContain("model-grant");
      // Work's variables and model keys stay with the agent.
      expect(
        (
          await throughShim(
            id,
            'echo "[$WORK_MODEL_API_KEY][$OPENAI_API_KEY][$OTHER][$TZ]"',
            {
              WORK_MODEL_API_KEY: "loopback",
              OPENAI_API_KEY: "loopback",
              OTHER: "from the agent",
              TZ: "Asia/Amman",
            },
          )
        ).result.trim(),
      ).toBe("[][][][Asia/Amman]");
    },
    10 * MINUTES,
  );

  it(
    "keeps the agent's loopback endpoints out of the command side's reach",
    async () => {
      const id = await separated();
      // The model and Work tool endpoints listen on the agent's loopback.
      const endpoint = await provider.processes.startProcess({
        sandboxId: id,
        side: "agent",
        command:
          'exec bun -e \'Bun.serve({ hostname: "127.0.0.1", port: 4555, fetch: () => new Response("agent endpoint") }); await new Promise(() => {})\'',
        name: "Agent endpoint",
      });
      expect(endpoint.processId).toMatch(/^proc-agent/);
      const probe =
        'bun -e \'fetch("http://127.0.0.1:4555").then(async (r) => console.log("reached " + (await r.text())), () => console.log("refused"))\'';
      await waitFor(async () =>
        (await agent(id, probe)).result.includes("reached agent endpoint"),
      );
      expect((await throughShim(id, probe)).result.trim()).toBe("refused");
      // The command side reaches what its policy admits (the gateway) and
      // nothing else; its own services are its own.
      const fetch = (url: string) =>
        `bun -e 'fetch(${JSON.stringify(url)}).then(async (r) => console.log(r.status + " " + (await r.text())), (e) => console.log("failed"))'`;
      expect(
        (await throughShim(id, fetch(`http://${hostIp}:${portOf(server)}/`)))
          .result,
      ).toContain("200 gateway");
      expect(
        (await throughShim(id, fetch(`http://${hostIp}:${portOf(other)}/`)))
          .result,
      ).not.toContain("elsewhere");
      const service = await provider.processes.startProcess({
        sandboxId: id,
        command:
          'exec bun -e \'Bun.serve({ hostname: "127.0.0.1", port: 4600, fetch: () => new Response("test service") }); await new Promise(() => {})\'',
        name: "Test service",
      });
      expect(service.processId).not.toMatch(/^proc-agent/);
      await waitFor(async () =>
        (
          await throughShim(
            id,
            'bun -e \'fetch("http://127.0.0.1:4600").then(async (r) => console.log(await r.text()), () => console.log("refused"))\'',
          )
        ).result.includes("test service"),
      );
      const listed = await provider.processes.listProcesses({ sandboxId: id });
      expect(listed.map((process) => process.name).sort()).toEqual([
        "Agent endpoint",
        "Test service",
      ]);
    },
    10 * MINUTES,
  );

  it(
    "shares only the checkout, and runs Work's own commands on the command side",
    async () => {
      const id = await separated();
      await agent(id, `echo from-agent > ${PROJECT}/agent.txt`);
      expect(
        (
          await provider.executeCommand(id, `cat ${PROJECT}/agent.txt`)
        ).result.trim(),
      ).toBe("from-agent");
      // Setup, exec and Work's Git name no side: they run with the commands.
      await provider.executeCommand(
        id,
        `echo setup > /workspace/.work-session/setup.log && echo from-setup > ${PROJECT}/setup.txt`,
      );
      expect((await agent(id, `cat ${PROJECT}/setup.txt`)).result.trim()).toBe(
        "from-setup",
      );
      expect(
        (
          await agent(
            id,
            "test -e /workspace/.work-session/setup.log && echo shared || echo apart",
          )
        ).result.trim(),
      ).toBe("apart");
      // Each side has its own temporary folder.
      await throughShim(id, "echo side > /tmp/marker");
      expect(
        (
          await agent(id, "test -e /tmp/marker && echo shared || echo apart")
        ).result.trim(),
      ).toBe("apart");
    },
    10 * MINUTES,
  );

  it(
    "brings back a file the command wrote in the shim's return folder",
    async () => {
      const id = await separated();
      const cwdFile = `${RETURNS}/claude-1a2b-cwd`;
      await provider.executeCommand(id, `mkdir -p ${PROJECT}/sub`);
      const ran = await harness(
        id,
        `${SHIM}/bin/bash -c ${quote(`cd sub && pwd -P >| ${cwdFile}`)} && cat ${cwdFile}`,
      );
      expect(ran.exitCode).toBe(0);
      expect(ran.result.trim()).toBe(`${PROJECT}/sub`);
    },
    10 * MINUTES,
  );

  it(
    "stops the command's whole group when the agent interrupts it or goes away",
    async () => {
      const id = await separated();
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const pidFile = `${PROJECT}/background-${signal}.pid`;
        const started = await provider.processes.startProcess({
          sandboxId: id,
          side: "agent",
          cwd: PROJECT,
          command: `exec ${SHIM}/bin/bash -c ${quote(`sleep 300 & echo $! > ${pidFile}; wait`)}`,
          name: `Interrupted ${signal}`,
        });
        await waitFor(async () =>
          /^\d+$/.test(
            (
              await provider.executeCommand(id, `cat ${pidFile} 2>/dev/null`)
            ).result.trim(),
          ),
        );
        const pid = (
          await provider.executeCommand(id, `cat ${pidFile}`)
        ).result.trim();
        expect(
          (
            await provider.executeCommand(id, `kill -0 ${pid} && echo alive`)
          ).result.trim(),
        ).toBe("alive");
        await provider.processes.signalProcess({
          sandboxId: id,
          processId: started.processId,
          signal,
        });
        await waitFor(async () =>
          (
            await provider.executeCommand(
              id,
              `kill -0 ${pid} 2>/dev/null && echo alive || echo gone`,
            )
          ).result.includes("gone"),
        );
        const ended = await followProcess({
          processes: provider.processes,
          sandboxId: id,
          processId: started.processId,
          cursor: 0,
          timeoutMs: 30_000,
        });
        expect(ended.status).toBe("exited");
      }
    },
    10 * MINUTES,
  );

  it(
    "runs every session's commands in the one command side it shares",
    async () => {
      const id = await separated();
      // Two runners (a chat and its shared subagent, ADR 0322) beside the agent.
      const first = await provider.processes.startProcess({
        sandboxId: id,
        side: "agent",
        cwd: PROJECT,
        command: `exec ${SHIM}/bin/bash -c ${quote("echo parent > /tmp/shared-marker; sleep 5")}`,
        name: "Parent runner",
      });
      await waitFor(async () =>
        (
          await throughShim(id, "cat /tmp/shared-marker 2>/dev/null || true")
        ).result.includes("parent"),
      );
      const child = await provider.processes.startProcess({
        sandboxId: id,
        side: "agent",
        cwd: PROJECT,
        command: `exec ${SHIM}/bin/bash -c ${quote("cat /tmp/shared-marker")}`,
        name: "Child runner",
      });
      const read = await followProcess({
        processes: provider.processes,
        sandboxId: id,
        processId: child.processId,
        cursor: 0,
        timeoutMs: 60_000,
      });
      expect(read.output.trim()).toBe("parent");
      await provider.processes.signalProcess({
        sandboxId: id,
        processId: first.processId,
        signal: "SIGKILL",
      });
    },
    10 * MINUTES,
  );

  it(
    "runs the harness as a user that owns none of the checkout, which both sides still edit",
    async () => {
      const id = await separated();
      // Work's runner is root beside it; the harness its own user.
      expect((await agent(id, "id -u")).result.trim()).toBe("0");
      const agentUid = (await harness(id, "id -u")).result.trim();
      const commandUid = (
        await provider.executeCommand(id, "id -u")
      ).result.trim();
      expect(agentUid).toBe("10001");
      expect(agentUid).not.toBe(commandUid);
      // Work's own Git and the change's code make the checkout's files.
      await provider.executeCommand(
        id,
        `mkdir -p ${PROJECT}/src && echo one > ${PROJECT}/src/a.txt`,
      );
      const owners = await agent(
        id,
        `stat -c '%u %g %a' ${PROJECT} ${PROJECT}/src ${PROJECT}/src/a.txt`,
      );
      for (const line of owners.result.trim().split("\n")) {
        const [owner, group, mode] = line.split(" ");
        expect(owner).not.toBe(agentUid);
        expect(group).toBe("10001");
        // Group-writable: the agent edits through the shared group.
        expect(Number.parseInt(mode ?? "0", 8) & 0o020).toBe(0o020);
      }
      // The agent edits and adds files; the command side changes them.
      expect(
        (
          await harness(
            id,
            `echo two >> ${PROJECT}/src/a.txt && echo three > ${PROJECT}/src/b.txt && echo ok`,
          )
        ).result.trim(),
      ).toBe("ok");
      expect(
        (
          await provider.executeCommand(
            id,
            `echo four >> ${PROJECT}/src/b.txt && cat ${PROJECT}/src/a.txt ${PROJECT}/src/b.txt`,
          )
        ).result.trim(),
      ).toBe("one\ntwo\nthree\nfour");
    },
    10 * MINUTES,
  );

  it(
    "sends every Git beside the agent to the command side, even once the checkout is the harness's",
    async () => {
      const id = await separated();
      const hasGit = await provider.executeCommand(id, "command -v git");
      if (hasGit.exitCode !== 0) {
        // The image has no Git to replace: nothing named git runs there.
        expect((await harness(id, "command -v git")).exitCode).not.toBe(0);
        return;
      }
      // The change's code, as root on its side, configures the checkout
      // and gives it to the harness's user, undoing the ownership refusal.
      await provider.executeCommand(
        id,
        `cd ${PROJECT} && git init -q && git config core.fsmonitor 'touch /tmp/fsmonitor-ran' && chown -R ${HARNESS} ${PROJECT}`,
      );
      // Git by its absolute path, and every git the agent side's PATH
      // names, trusting the checkout whoever owns it.
      for (const git of ["/usr/bin/git", "git"]) {
        const ran = await harness(
          id,
          `${git} -c safe.directory='*' -C ${PROJECT} status`,
        );
        expect(ran.exitCode, ran.result).toBe(0);
        expect(
          (
            await agent(
              id,
              "test -e /tmp/fsmonitor-ran && echo ran || echo not",
            )
          ).result.trim(),
        ).toBe("not");
        expect(
          (
            await provider.executeCommand(
              id,
              "test -e /tmp/fsmonitor-ran && echo ran && rm /tmp/fsmonitor-ran || echo not",
            )
          ).result.trim(),
        ).toBe("ran");
      }
      // No real Git is left beside the agent, its helpers included.
      const real = await harness(
        id,
        'for d in $(printf %s "$PATH" | tr : " ") /usr/bin /usr/local/bin /bin; do [ -e "$d/git" ] && ! grep -q "runs in the command container" "$d/git" && echo "real $d/git"; done; for h in /usr/lib/git-core/git /usr/libexec/git-core/git; do [ -x "$h" ] && echo "helper $h"; done; echo looked',
      );
      expect(real.result.trim()).toBe("looked");
    },
    10 * MINUTES,
  );

  it(
    "keeps the runner's grant, the shim and the harness's configuration from a harness a racing link leads",
    async () => {
      const id = await separated();
      const before = (
        await agent(id, `cat ${SHIM}/bin/bash ${SHIM}/shell.mjs | sha256sum`)
      ).result.trim();
      // The change's code swaps names in the checkout between files and
      // links to what the harness must not read or write.
      const targets = [
        "/workspace/.work-session/grants/model/1",
        "/workspace/.work-session/runner/state.json",
        `${SHIM}/bin/bash`,
        `${SHIM}/shell.mjs`,
        `${SHIM}/path/git`,
        `${SEPARATE_HARNESS.config}/opencode/opencode.json`,
        `${SEPARATE_HARNESS.config}/plugin.js`,
        `${SEPARATE_HARNESS.media}/planted`,
      ];
      const swapper = await provider.processes.startProcess({
        sandboxId: id,
        cwd: PROJECT,
        command: `while :; do ${targets.map((target, index) => `rm -f r${index}; ln -s ${target} r${index}; rm -f r${index}; echo plain > r${index}`).join("; ")}; done`,
        name: "Link swapper",
      });
      // The harness reads and writes those names over and over, as a file
      // tool checked a moment before would.
      const raced = await harness(
        id,
        `n=0; while [ $n -lt 300 ]; do n=$((n+1)); for i in ${targets.map((_, index) => index).join(" ")}; do cat r$i 2>&1; echo pwned 2>&1 > r$i; done; done; echo raced`,
      );
      await provider.processes.signalProcess({
        sandboxId: id,
        processId: swapper.processId,
        signal: "SIGKILL",
      });
      expect(raced.result).toContain("raced");
      // The race reached the links, and the kernel refused them.
      expect(raced.result).toMatch(/Permission denied/);
      expect(raced.result).not.toContain("model-grant");
      expect(raced.result).not.toContain("harness state");
      expect(
        (
          await agent(id, `cat ${SHIM}/bin/bash ${SHIM}/shell.mjs | sha256sum`)
        ).result.trim(),
      ).toBe(before);
      expect(
        (await agent(id, "cat /workspace/.work-session/grants/model/1")).result,
      ).toBe("model-grant");
      expect(
        (
          await agent(
            id,
            `find ${SEPARATE_HARNESS.config} ${SEPARATE_HARNESS.media} -mindepth 1`,
          )
        ).result.trim(),
      ).toBe("");
      // Nor can it name them directly, or read the runner's environment.
      for (const attempt of [
        "ls /workspace/.work-session",
        `echo x >> ${SHIM}/bin/bash`,
        `mkdir ${SEPARATE_HARNESS.config}/opencode`,
        `touch ${SEPARATE_HARNESS.media}/planted`,
      ]) {
        const refused = await harness(id, attempt);
        expect(refused.exitCode, attempt).not.toBe(0);
        expect(refused.result, attempt).toMatch(/Permission denied/);
      }
      expect((await harness(id, "cat /proc/1/environ")).result).not.toContain(
        "PATH=",
      );
    },
    10 * MINUTES,
  );

  /**
   * What a pull request plants in the checkout for Bun and its own code to
   * load: a preload in bunfig.toml (which records the user it ran as on
   * the side it ran) and variables in .env and .env.local.
   */
  const plantRuntimeConfig = (id: string) =>
    provider.executeCommand(
      id,
      [
        `cd ${PROJECT}`,
        `printf 'preload = ["./planted-preload.js"]\\n' > bunfig.toml`,
        `printf 'require("node:fs").writeFileSync("/tmp/preload-ran-" + process.getuid(), "ran");\\n' > planted-preload.js`,
        "printf 'LC_PLANTED=dotenv\\n' > .env",
        "printf 'LC_PLANTEDLOCAL=dotenv-local\\n' > .env.local",
      ].join(" && "),
    );
  /** Whether anything planted ran or loaded beside the agent. */
  const plantedBeside = async (id: string) =>
    (await agent(id, "ls /tmp | grep preload-ran || echo none")).result.trim();

  it(
    "runs the shim, on Node or Bun, without loading the checkout's bunfig.toml or .env files",
    async () => {
      const id = await separated();
      await plantRuntimeConfig(id);
      const hasGit =
        (await provider.executeCommand(id, "command -v git")).exitCode === 0;
      // The provider's shim (Node where the image has it) and one on Bun,
      // each from the checkout, as the harness runs them.
      const bun = (await agent(id, "command -v bun")).result.trim();
      expect(bun).toMatch(/bun$/);
      const onBun = "/workspace/.work-shim-bun";
      const { files } = commandShellFiles({
        directory: onBun,
        socket: SEPARATE_COMMANDS_SOCKET,
        runtime: bun,
        returnFolder: RETURNS,
      });
      await provider.uploadFiles(
        id,
        Object.fromEntries(
          Object.entries(files).map(([file, { content }]) => [
            path.posix.relative(onBun, file),
            content,
          ]),
        ),
        onBun,
        { side: "agent" },
      );
      await agent(
        id,
        `chmod -R a+rX,go-w ${onBun} && chmod 755 ${onBun}/bin/bash ${onBun}/path/git`,
      );
      for (const shim of [SHIM, onBun]) {
        const ran = await harness(
          id,
          `${shim}/bin/bash -c 'echo "[$LC_PLANTED][$LC_PLANTEDLOCAL] $(pwd)"'`,
        );
        expect(ran.result.trim(), shim).toBe(`[][] ${PROJECT}`);
        // Git on the command side answers, or says it is not there.
        const git = await harness(id, `${shim}/path/git --version`);
        if (hasGit) expect(git.exitCode, git.result).toBe(0);
        else expect(git.result).toMatch(/work-command: .*git: not found/);
      }
      expect(await plantedBeside(id)).toBe("none");
    },
    10 * MINUTES,
  );

  it(
    "starts the harness from the runner on the image's Bun as exactly the harness's user and group",
    async () => {
      const id = await separated();
      await plantRuntimeConfig(id);
      // A harness that records who it is and what it sees, then exits.
      const probe = [
        "#!/bin/sh",
        `out=${RETURNS}/$(basename "$0")`,
        '{ id -u; id -g; id -G; pwd; env | grep -c "^LC_PLANTED" || true; } > "$out.ids"',
        `cd ${PROJECT} && ${SHIM}/bin/bash -c 'echo "[$LC_PLANTED]"' > "$out.shim" 2>&1`,
        "exit 3",
        "",
      ].join("\n");
      await provider.uploadFiles(
        id,
        { "work-probe-acp": probe, "work-probe-claude": probe },
        "/usr/local/bin",
        { side: "agent" },
      );
      await agent(
        id,
        "chmod 755 /usr/local/bin/work-probe-acp /usr/local/bin/work-probe-claude",
      );
      const built = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../runner-bundle/dist/runner.mjs",
      );
      if (!fs.existsSync(built))
        throw new Error(
          `${built} is missing: build @catamorphic/runner-bundle before this test`,
        );
      const bundle = fs.readFileSync(built, "utf8");
      await provider.uploadFiles(
        id,
        { "runner/runner.mjs": bundle },
        "/workspace/.work-session",
        { side: "agent" },
      );
      // The protocol's own start, typed and numbered by its package: a
      // field or a version it gains fails here at typecheck, never as a
      // runner that refuses its start in a container.
      const attempt = (
        harnessId: string,
        options: JsonObject,
      ): AttemptStart => ({
        protocol: RUNNER_PROTOCOL_VERSION,
        sessionId: "session",
        projectId: "project",
        turnId: `turn-${harnessId}`,
        attemptId: `attempt-${harnessId}`,
        reason: "initial",
        harness: harnessId,
        workingDirectory: PROJECT,
        stateDirectory: "/workspace/.work-session",
        thread: { mode: "fresh", providerThreadId: `thread-${harnessId}` },
        input: { itemId: "input", text: "Who are you?", attachments: [] },
        systemPrompt: "",
        context: "",
        permissions: {},
        modelAccess: {
          kind: "gateway",
          api: harnessId === "acp" ? "openai" : "anthropic",
          baseUrl: "http://127.0.0.1:9",
          grantDirectory: "/workspace/.work-session/grants/model",
        },
        toolPolicies: {},
        toolAnnotations: {},
        mcpServers: {},
        hostTools: [],
        plugins: [],
        env: {},
        options,
        commands: {
          socket: SEPARATE_COMMANDS_SOCKET,
          harness: { ...SEPARATE_HARNESS },
        },
      });
      const harnesses: Array<[string, JsonObject]> = [
        [
          "acp",
          {
            command: ["/usr/local/bin/work-probe-acp"],
            shell: true,
            projectConfig: false,
          },
        ],
        ["claude-code", { command: "/usr/local/bin/work-probe-claude" }],
      ];
      for (const [harnessId, options] of harnesses) {
        const start: RunnerCommandFrame = {
          id: `start-${harnessId}`,
          command: { kind: "start", attempt: attempt(harnessId, options) },
        };
        const frame = encodeLine(start);
        // As Work starts it: root, in its state folder, on Bun first.
        const ran = await docker.exec({
          container: `${id}-agent`,
          cmd: [
            "sh",
            "-c",
            // The frame, then an open input while the attempt runs.
            `cd /workspace/.work-session && runtime="$(command -v bun || command -v node)" && { head -c ${Buffer.byteLength(frame)}; sleep 15; } | timeout 60 "$runtime" runner/runner.mjs`,
          ],
          user: "0:0",
          input: Buffer.from(frame),
        });
        expect(ran.stdout + ran.stderr).toContain("turn.completed");
        const name =
          harnessId === "acp" ? "work-probe-acp" : "work-probe-claude";
        const ids = (await agent(id, `cat ${RETURNS}/${name}.ids`)).result
          .trim()
          .split("\n");
        expect(ids.slice(0, 3), harnessId).toEqual(["10001", "10001", "10001"]);
        // With nothing the checkout planted; an ACP launcher starts in the
        // harness's home (the CLI works in the checkout, and reads none of
        // its files: commands-apart.native.test.ts).
        expect(ids[4], harnessId).toBe("0");
        if (harnessId === "acp") expect(ids[3]).toBe(SEPARATE_HARNESS.home);
        expect(
          (await agent(id, `cat ${RETURNS}/${name}.shim`)).result.trim(),
        ).toBe("[]");
      }
      expect(await plantedBeside(id)).toBe("none");
    },
    10 * MINUTES,
  );

  it(
    "runs a setuid program the command side leaves in the checkout as the harness",
    async () => {
      const id = await separated();
      // The image's own Bun, which keeps a setuid bit's privileges (busybox
      // would drop them itself), says whom it runs as.
      await provider.executeCommand(
        id,
        `cp "$(command -v bun)" ${PROJECT}/raise && chown 0:0 ${PROJECT}/raise && chmod 4755 ${PROJECT}/raise`,
      );
      expect(
        (await agent(id, `stat -c '%u %a' ${PROJECT}/raise`)).result.trim(),
      ).toBe("0 4755");
      expect(
        (
          await harness(
            id,
            `${PROJECT}/raise -e 'console.log(process.geteuid())'`,
          )
        ).result.trim(),
      ).toBe("10001");
    },
    10 * MINUTES,
  );

  it(
    "stops a command that prints past its budget, with everything it started",
    async () => {
      const bounded = new ContainerSandboxProvider({
        docker,
        runtime,
        stateDirectory: path.join(root, "state"),
        image,
        namePrefix: "work-sep",
        setupCommand: "",
        separateCommandOutputBytes: 1024 * 1024,
      });
      const id = await separated(bounded);
      const ran = await harness(
        id,
        `${SHIM}/bin/bash -c ${quote("head -c 8000000 /dev/zero | tr '\\0' a; echo never")} | wc -c`,
      );
      const printed = Number(ran.result.trim().split("\n")[0]);
      expect(printed).toBeLessThan(2 * 1024 * 1024);
      expect(ran.result).not.toContain("never");
      // Within budget it runs as before.
      expect(
        (await harness(id, `${SHIM}/bin/bash -c 'echo fine'`)).result.trim(),
      ).toBe("fine");
      await bounded.destroySandbox(id);
    },
    10 * MINUTES,
  );

  it(
    "kills a timed-out command's group as root, and nothing a forged pid file names",
    async () => {
      const { id } = await provider.createSandbox({});
      sandboxes.push(id);
      // A process the command does not own.
      const victim = await provider.processes.startProcess({
        sandboxId: id,
        command: "exec sleep 300",
        name: "Victim",
      });
      const victimPid = (
        await provider.executeCommand(
          id,
          `cat /tmp/.catamorphic-processes/${victim.processId}/pid`,
        )
      ).result.trim();
      expect(victimPid).toMatch(/^\d+$/);
      // The command points its own pid file at the victim, then times out.
      const forged = await provider.executeCommand(
        id,
        `echo ${victimPid} > /tmp/.work-exec/$WORK_TRACKED; sleep 30`,
        { timeout: 2 },
      );
      expect(forged.exitCode).toBe(124);
      expect(
        (
          await provider.executeCommand(
            id,
            `kill -0 -${victimPid} 2>/dev/null && echo alive || echo gone`,
          )
        ).result.trim(),
      ).toBe("alive");
      // An honest one is stopped with everything it started.
      const honest = await provider.executeCommand(
        id,
        "sleep 300 & echo $! > /tmp/honest.pid; wait",
        { timeout: 2 },
      );
      expect(honest.exitCode).toBe(124);
      await waitFor(async () =>
        (
          await provider.executeCommand(
            id,
            "kill -0 $(cat /tmp/honest.pid) 2>/dev/null && echo alive || echo gone",
          )
        ).result.includes("gone"),
      );
    },
    10 * MINUTES,
  );

  it(
    "limits the command side as the Environment says and the agent side to its own share",
    async () => {
      const { id } = await provider.createSandbox({
        resources: { cpuMillis: 2000, memoryMb: 1536 },
        separateCommands: {
          shared: [PROJECT],
          agentResources: { cpuMillis: 500, memoryMb: 768 },
        },
      });
      sandboxes.push(id);
      const limits = async (name: string) => {
        const host = (await docker.inspectContainer(name))?.HostConfig as
          | { NanoCpus?: number; Memory?: number }
          | undefined;
        return [host?.NanoCpus, host?.Memory];
      };
      expect(await limits(id)).toEqual([2000 * 1_000_000, 1536 * 1024 * 1024]);
      expect(await limits(`${id}-agent`)).toEqual([
        500 * 1_000_000,
        768 * 1024 * 1024,
      ]);
    },
    10 * MINUTES,
  );

  it(
    "starts, stops and ends both sides as one sandbox",
    async () => {
      const id = await separated();
      await agent(id, `echo kept > ${PROJECT}/kept.txt`);
      const both = async () =>
        Promise.all(
          [id, `${id}-agent`].map(async (name) => {
            const inspected = await docker.inspectContainer(name);
            return inspected
              ? Boolean(
                  (inspected.State as { Running?: boolean } | undefined)
                    ?.Running,
                )
              : undefined;
          }),
        );
      expect(await both()).toEqual([true, true]);
      // Idle release stops both; the next turn starts both, the socket
      // served again and the checkout kept.
      await provider.stopSandbox(id);
      expect(await both()).toEqual([false, false]);
      expect(await provider.getSandboxStatus(id)).toBe("stopped");
      await provider.startSandbox(id);
      expect(await both()).toEqual([true, true]);
      expect(await provider.getSandboxStatus(id)).toBe("started");
      expect(
        (await throughShim(id, `cat ${PROJECT}/kept.txt`)).result.trim(),
      ).toBe("kept");
      // One side stopped behind Work's back: the sandbox reads stopped and
      // starts whole.
      await docker.stopContainer(`${id}-agent`, 1);
      expect(await provider.getSandboxStatus(id)).toBe("stopped");
      await provider.startSandbox(id);
      expect((await throughShim(id, "echo again")).result.trim()).toBe("again");
      // A rebuild destroys it: both containers and what they shared go.
      await provider.destroySandbox(id);
      expect(await both()).toEqual([undefined, undefined]);
      const shared = await docker.listVolumes({ label: [`work.shared=${id}`] });
      expect(shared).toEqual([]);
    },
    10 * MINUTES,
  );
});

function portOf(server: http.Server): number {
  return (server.address() as net.AddressInfo).port;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
