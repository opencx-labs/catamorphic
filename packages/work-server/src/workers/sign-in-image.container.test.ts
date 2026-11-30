import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ContainerSandboxProvider,
  DockerClient,
  dockerEndpoint,
  probeContainerSupport,
} from "@catamorphic/container";
import { dockerfileDigest, machineSignInHome } from "@catamorphic/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HarnessSignIns } from "./harness-sign-ins.js";
import { listMachineSignIns, signInRoot } from "./sign-ins.js";

/*
 * A sign-in is made by the image that uses it (ADR 0363), on real
 * containers: the worker has no `claude` on its PATH; the Environment's
 * image does. The login runs in a sign-in sandbox of that image with the
 * member's pending home mounted where turns mount the placed one, takes the
 * pasted code through the process's input, and a turn's sandbox then reads
 * the sign-in the login wrote. WORK_TEST_CONTAINER=1 with a Docker daemon
 * (runsc by default, WORK_TEST_CONTAINER_RUNTIME=runc for runc).
 */
const enabled = process.env.WORK_TEST_CONTAINER === "1";
const BASE =
  process.env.WORK_TEST_CONTAINER_IMAGE ??
  "oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a";
const MINUTES = 60_000;
/** The code the stand-in Claude Code login takes, and the token it issues. */
const CODE = "TEST-CLAUDE-CODE#state";
const TOKEN = "claude-access-test";

/** The Environment's Dockerfile: its image carries Claude Code (a stand-in). */
function environmentDockerfile(): string {
  const cli = fs
    .readFileSync(path.join(import.meta.dirname, "fake-claude-cli.ts"))
    .toString("base64");
  return [
    `FROM ${BASE}`,
    "LABEL work.test=sign-in-image",
    `RUN echo '${cli}' | base64 -d > /usr/local/bin/claude && chmod 755 /usr/local/bin/claude`,
    "",
  ].join("\n");
}

describe.skipIf(!enabled)(
  "a sign-in made in the Environment's image (ADR 0363)",
  () => {
    const docker = new DockerClient(dockerEndpoint(process.env.DOCKER_HOST));
    let root = "";
    let provider: ContainerSandboxProvider;

    beforeAll(async () => {
      const support = await probeContainerSupport(docker);
      if (!support.ok) throw new Error(support.reason);
      const wanted = process.env.WORK_TEST_CONTAINER_RUNTIME ?? "runsc";
      if (wanted === "runsc" && !support.runsc)
        throw new Error(
          "The daemon has no runsc runtime; set WORK_TEST_CONTAINER_RUNTIME=runc",
        );
      root = fs.mkdtempSync(path.join(os.tmpdir(), "work-sign-in-image-"));
      provider = new ContainerSandboxProvider({
        docker,
        runtime:
          wanted === "runsc" && support.runsc
            ? support.runsc
            : { kind: "runc", ...support.runc },
        stateDirectory: path.join(root, "state"),
        image: BASE,
        namePrefix: "work-test-sign-in",
        privilegedContainers: true,
        signInRoot: signInRoot(root),
      });
    }, 5 * MINUTES);

    afterAll(() => {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it(
      "runs the image's own login into the member's home, and a turn's mount sees it",
      async () => {
        // The worker's own PATH has no Claude Code.
        const bare = path.join(root, "bare-bin");
        fs.mkdirSync(bare);
        const signIns = new HarnessSignIns({
          signInRoot: signInRoot(root),
          dataDir: root,
          env: { PATH: bare },
          provider,
        });
        const dockerfile = environmentDockerfile();
        const started = await signIns.begin({
          harness: "claude-code",
          member: "member-1",
          sandbox: {
            image: {
              kind: "dockerfile",
              path: ".work/Dockerfile",
              content: dockerfile,
              digest: dockerfileDigest(dockerfile),
            },
          },
        });
        expect(started).toMatchObject({ expects: "code" });
        expect(new URL(started.verificationUrl).hostname).toBe("claude.com");
        // A sign-in sandbox runs, made for this login alone.
        const pending = fs.readdirSync(path.join(signInRoot(root), ".pending"));
        expect(
          pending.filter((name) => name.endsWith(".sandbox")),
        ).toHaveLength(1);

        // The pasted code reaches the login through the process's input.
        signIns.input({
          harness: "claude-code",
          member: "member-1",
          attempt: started.attempt,
          text: CODE,
        });
        const deadline = Date.now() + 2 * MINUTES;
        while (
          signIns.status({
            harness: "claude-code",
            member: "member-1",
            attempt: started.attempt,
          }).state === "waiting"
        ) {
          if (Date.now() > deadline)
            throw new Error("The login did not finish");
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        expect(
          signIns.status({
            harness: "claude-code",
            member: "member-1",
            attempt: started.attempt,
          }),
        ).toEqual({ state: "signed-in" });
        // Placed as the member's home; the sign-in sandbox and its note went.
        expect(listMachineSignIns(signInRoot(root))).toEqual([
          {
            harness: "claude-code",
            member: "member-1",
            home: machineSignInHome({
              root: signInRoot(root),
              harness: "claude-code",
              member: "member-1",
            }),
          },
        ]);
        expect(fs.readdirSync(path.join(signInRoot(root), ".pending"))).toEqual(
          [],
        );

        // A turn's sandbox mounts the placed home and reads what the login wrote.
        const turn = await provider.createSandbox({
          signIns: [{ harness: "claude-code", member: "member-1" }],
        });
        try {
          const read = await provider.executeCommand(
            turn.id,
            "cat /workspace/.work-sign-in/claude-code/.credentials.json",
          );
          expect(read.exitCode).toBe(0);
          expect(read.result).toContain(TOKEN);
        } finally {
          await provider.destroySandbox(turn.id).catch(() => {});
        }
      },
      20 * MINUTES,
    );
  },
);
