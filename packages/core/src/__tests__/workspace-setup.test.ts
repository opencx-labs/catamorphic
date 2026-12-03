import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalProcessSandboxProvider } from "@catamorphic/local-process";
import type { SandboxProvider } from "@catamorphic/sandbox";
import { TestSandboxes } from "@catamorphic/sandbox/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandboxSecretsPrelude } from "../services/sandbox-secrets.js";
import {
  environmentSetupCause,
  environmentSetupDue,
  parseSetupRecord,
  planWorkspaceSetup,
  runWorkspaceSetup,
  SETUP_LOG_KEEP_BYTES,
  SETUP_PROCESS_NAME,
  type SetupCause,
  type SetupHookOutcome,
  SetupNetworkError,
  setupCause,
  setupClaimWaitMs,
  setupFingerprint,
  setupRecordAfter,
  setupVariables,
  workspaceSetupFailedNote,
  workspaceSetupNetworkRefusedNote,
  workspaceSetupScript,
  workspaceSetupUnavailableNote,
} from "../services/workspace-setup.js";

const ownedSandboxes = new TestSandboxes();

/*
 * Workspace setup (ADRs 0208, 0257): what runs when, the script that runs
 * it, and running it in a local-process sandbox, on its own network.
 */

describe("planning a workspace's setup", () => {
  const env = "pnpm install --frozen-lockfile";
  const mine = "mise install";

  it("fingerprints commands, and none without one", () => {
    expect(setupFingerprint(env)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(setupFingerprint(env)).toBe(setupFingerprint(env));
    expect(setupFingerprint(`${env} `)).not.toBe(setupFingerprint(env));
    expect(setupFingerprint(undefined)).toBe("none");
    expect(setupFingerprint("  \n")).toBe("none");
  });

  it("reads back only what a setup wrote", () => {
    const record = {
      environment: setupFingerprint(env),
      personal: "none",
      base: "none",
    };
    expect(parseSetupRecord(JSON.stringify(record))).toEqual(record);
    for (const text of [
      "",
      "{",
      "[]",
      '{"environment":1,"personal":"none","base":"none"}',
      // Written before records named their base: set up again.
      '{"environment":"none","personal":"none"}',
    ])
      expect(parseSetupRecord(text)).toBeNull();
  });

  it("runs a new workspace's setup once, and again when a command changes", () => {
    const first = planWorkspaceSetup({
      environment: env,
      personalAllowed: false,
      recorded: null,
    });
    expect(first).toEqual({
      record: {
        environment: setupFingerprint(env),
        personal: "none",
        base: "none",
      },
      environment: env,
    });
    expect(
      planWorkspaceSetup({
        environment: env,
        personalAllowed: false,
        recorded: first?.record ?? null,
      }),
    ).toBeNull();
    expect(
      planWorkspaceSetup({
        environment: `${env} --prefer-offline`,
        personalAllowed: false,
        recorded: first?.record ?? null,
      }),
    ).toMatchObject({ environment: `${env} --prefer-offline` });
  });

  it("plans a setup's event after the command, and leaves the command's fingerprint as it was (ADR 0355)", () => {
    const plan = planWorkspaceSetup({
      environment: env,
      hook: true,
      personalAllowed: false,
      recorded: null,
    });
    expect(plan).toEqual({
      record: {
        environment: setupFingerprint(env),
        personal: "none",
        base: "none",
      },
      environment: env,
      hook: true,
    });
    // A listener that appears, or goes, sets nothing up again by itself.
    const done = {
      environment: setupFingerprint(env),
      personal: "none",
      base: "none",
    };
    for (const hook of [true, false])
      expect(
        planWorkspaceSetup({
          environment: env,
          hook,
          personalAllowed: false,
          recorded: done,
        }),
      ).toBeNull();
    if (!plan) throw new Error("unreachable");
    // The command alone is not done until its event's runs are.
    expect(setupRecordAfter({ plan, part: "environment" })).toEqual({
      environment: "pending",
      personal: "none",
      base: "none",
    });
    expect(setupRecordAfter({ plan, part: "hook" })).toEqual({
      ...plan.record,
      personal: "none",
    });
    // A command that was run and never followed by its runs is due again.
    expect(
      environmentSetupDue({
        environment: env,
        recorded: { environment: "pending", personal: "none", base: "none" },
      }),
    ).toBe(true);
  });

  it("leaves the command out in a kept sandbox, and still records it done for the new base (ADR 0355)", () => {
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    const recorded = {
      environment: setupFingerprint(env),
      personal: setupFingerprint(mine),
      base: first,
    };
    const plan = planWorkspaceSetup({
      environment: env,
      hook: true,
      kept: true,
      personalAllowed: false,
      base: second,
      recorded,
    });
    expect(plan).toEqual({
      record: {
        environment: setupFingerprint(env),
        personal: "none",
        base: second,
      },
      hook: true,
    });
    // Kept means nothing without a listener: the command runs as before.
    expect(
      planWorkspaceSetup({
        environment: env,
        kept: true,
        personalAllowed: false,
        base: second,
        recorded,
      }),
    ).toMatchObject({ environment: env });
    // A changed command is not run by itself there either.
    expect(
      planWorkspaceSetup({
        environment: `${env} --prefer-offline`,
        hook: true,
        kept: true,
        personalAllowed: false,
        base: first,
        recorded,
      }),
    ).toEqual({
      record: {
        environment: setupFingerprint(`${env} --prefer-offline`),
        personal: "none",
        base: first,
      },
      hook: true,
    });
  });

  it("records an Environment with no command as set up by its event's runs, and keeps that (ADR 0355)", () => {
    const base = "a".repeat(40);
    const plan = planWorkspaceSetup({
      hook: true,
      personalAllowed: false,
      base,
      recorded: null,
    });
    expect(plan).toEqual({
      record: { environment: "hook", personal: "none", base },
      hook: true,
    });
    if (!plan) throw new Error("unreachable");
    // Done on this base, with or without a listener now.
    expect(environmentSetupDue({ base, recorded: plan.record })).toBe(false);
    // The owner's own part alone keeps what the record says of the
    // Environment's.
    expect(
      planWorkspaceSetup({
        personal: mine,
        personalAllowed: true,
        base,
        recorded: plan.record,
      }),
    ).toEqual({
      record: {
        environment: "hook",
        personal: setupFingerprint(mine),
        base,
      },
      personal: mine,
    });
    // The base moved: its last setup here is what the event says.
    expect(
      environmentSetupCause({
        base: "b".repeat(40),
        recorded: plan.record,
        rebuilt: false,
        moved: true,
      }),
    ).toEqual({ reason: "base-moved", previousBase: base });
  });

  it("says why an Environment's setup is due before anything runs, or that it is not (ADR 0355)", () => {
    const base = "a".repeat(40);
    const flags = { rebuilt: false, moved: false };
    const done = {
      environment: setupFingerprint(env),
      personal: "none",
      base,
    };
    expect(
      environmentSetupCause({
        environment: env,
        base,
        recorded: done,
        ...flags,
      }),
    ).toBeNull();
    expect(
      environmentSetupCause({
        environment: env,
        base,
        recorded: null,
        ...flags,
      }),
    ).toEqual({ reason: "created" });
    expect(
      environmentSetupCause({
        environment: env,
        base,
        recorded: null,
        rebuilt: true,
        moved: false,
      }),
    ).toEqual({ reason: "rebuilt" });
    expect(
      environmentSetupCause({
        environment: `${env} --offline`,
        base,
        recorded: done,
        ...flags,
      }),
    ).toEqual({ reason: "changed", previousBase: base });
    // A command its runs never followed set nothing up: no earlier base.
    expect(
      environmentSetupCause({
        environment: env,
        base,
        recorded: { ...done, environment: "pending" },
        ...flags,
      }),
    ).toEqual({ reason: "created" });
  });

  it("runs the Environment's part again when the workspace's base moves", () => {
    const first = planWorkspaceSetup({
      environment: env,
      personal: mine,
      personalAllowed: true,
      base: "a".repeat(40),
      recorded: null,
    });
    expect(first?.record.base).toBe("a".repeat(40));
    const recorded = first?.record ?? null;
    expect(
      planWorkspaceSetup({
        environment: env,
        personal: mine,
        personalAllowed: true,
        base: "a".repeat(40),
        recorded,
      }),
    ).toBeNull();
    expect(
      environmentSetupDue({ environment: env, base: "a".repeat(40), recorded }),
    ).toBe(false);
    // A review chat's next push: everything runs again on the new head.
    expect(
      planWorkspaceSetup({
        environment: env,
        personal: mine,
        personalAllowed: true,
        base: "b".repeat(40),
        recorded,
      }),
    ).toEqual({
      record: { ...recorded, base: "b".repeat(40) },
      environment: env,
      personal: mine,
    });
    // Someone else's turn on the new head runs the Environment's part and
    // leaves the owner's to run again on their next turn.
    const moved = planWorkspaceSetup({
      environment: env,
      personal: mine,
      personalAllowed: false,
      base: "b".repeat(40),
      recorded,
    });
    expect(moved?.record.personal).toBe("none");
    expect(
      planWorkspaceSetup({
        environment: env,
        personal: mine,
        personalAllowed: true,
        base: "b".repeat(40),
        recorded: moved?.record ?? null,
      }),
    ).toMatchObject({ personal: mine });
    expect(
      environmentSetupDue({ environment: env, base: "b".repeat(40), recorded }),
    ).toBe(true);
  });

  it("adds the owner's own setup only where it may run, and never reruns for its absence", () => {
    const both = planWorkspaceSetup({
      environment: env,
      personal: mine,
      personalAllowed: true,
      recorded: null,
    });
    expect(both).toEqual({
      record: {
        environment: setupFingerprint(env),
        personal: setupFingerprint(mine),
        base: "none",
      },
      environment: env,
      personal: mine,
    });
    // Someone else's turn keeps what the owner's turn set up.
    expect(
      planWorkspaceSetup({
        environment: env,
        personal: mine,
        personalAllowed: false,
        recorded: both?.record ?? null,
      }),
    ).toBeNull();
    // And never runs the owner's setup itself.
    expect(
      planWorkspaceSetup({
        environment: env,
        personal: mine,
        personalAllowed: false,
        recorded: null,
      }),
    ).toEqual({
      record: {
        environment: setupFingerprint(env),
        personal: "none",
        base: "none",
      },
      environment: env,
    });
    // The owner's next turn adds theirs alone: the Environment's is current.
    expect(
      planWorkspaceSetup({
        environment: env,
        personal: mine,
        personalAllowed: true,
        recorded: {
          environment: setupFingerprint(env),
          personal: "none",
          base: "none",
        },
      }),
    ).toEqual({
      record: {
        environment: setupFingerprint(env),
        personal: setupFingerprint(mine),
        base: "none",
      },
      personal: mine,
    });
  });

  it("records each part as it succeeds, the owner's still to run after the Environment's", () => {
    const plan = {
      record: {
        environment: setupFingerprint(env),
        personal: setupFingerprint(mine),
        base: "none",
      },
      environment: env,
      personal: mine,
    };
    expect(setupRecordAfter({ plan, part: "environment" })).toEqual({
      ...plan.record,
      personal: "none",
    });
    // Even with no owner's part to follow: theirs runs again on their turn.
    expect(
      setupRecordAfter({
        plan: { record: plan.record, environment: env },
        part: "environment",
      }),
    ).toEqual({ ...plan.record, personal: "none" });
    expect(setupRecordAfter({ plan, part: "personal" })).toEqual(plan.record);
    const cause = { reason: "created" as const };
    const environmentOnly = workspaceSetupScript({
      plan,
      cause,
      parts: ["environment"],
    });
    expect(environmentOnly).toContain(`'Environment setup'`);
    expect(environmentOnly).not.toContain(`'Personal setup'`);
    expect(environmentOnly).toContain(
      JSON.stringify(setupRecordAfter({ plan, part: "environment" })),
    );
    expect(environmentOnly).not.toContain(JSON.stringify(plan.record));
    const both = workspaceSetupScript({ plan, cause });
    expect(both.indexOf(`'Personal setup'`)).toBeLessThan(
      both.indexOf(JSON.stringify(plan.record)),
    );
  });

  it("writes a script that loads secrets, stops each part at its first failure, and records only success", () => {
    const script = workspaceSetupScript({
      plan: {
        record: {
          environment: setupFingerprint(env),
          personal: "none",
          base: "none",
        },
        environment: env,
      },
      cause: { reason: "created" },
    });
    expect(script).toContain(sandboxSecretsPrelude());
    expect(script).toContain('bash -e "$2"');
    expect(script).toContain(`'Environment setup'`);
    expect(script).not.toContain(`'Personal setup'`);
    expect(script).toContain('rm -f "$work_session/setup/personal.sh"');
    expect(script.indexOf("work_part ")).toBeLessThan(
      script.indexOf("setup.done.next"),
    );
  });

  it("says why a setup runs and which base it last ran on (ADR 0354)", () => {
    const base = "a".repeat(40);
    const next = "b".repeat(40);
    const plan = (
      on: string,
      recorded: Parameters<typeof setupCause>[0]["recorded"],
    ) => {
      const planned = planWorkspaceSetup({
        environment: env,
        personalAllowed: false,
        base: on,
        recorded,
      });
      if (!planned) throw new Error("Nothing to set up");
      return planned;
    };
    const flags = { rebuilt: false, moved: false };
    // A new workspace: nothing set up here, so no earlier base.
    const first = plan(base, null);
    expect(setupCause({ plan: first, recorded: null, ...flags })).toEqual({
      reason: "created",
    });
    expect(
      setupCause({ plan: first, recorded: null, rebuilt: true, moved: false }),
    ).toEqual({ reason: "rebuilt" });
    expect(
      setupCause({ plan: first, recorded: null, rebuilt: true, moved: true }),
    ).toEqual({ reason: "base-moved" });
    // Set up before, on another base: the base it ran on then.
    const moved = plan(next, first.record);
    expect(
      setupCause({ plan: moved, recorded: first.record, ...flags }),
    ).toEqual({ reason: "base-moved", previousBase: base });
    // Set up before on this base, with another command.
    const changed = planWorkspaceSetup({
      environment: `${env} --prefer-offline`,
      personalAllowed: false,
      base,
      recorded: first.record,
    });
    if (!changed) throw new Error("Nothing to set up");
    expect(
      setupCause({ plan: changed, recorded: first.record, ...flags }),
    ).toEqual({ reason: "changed", previousBase: base });
    // An earlier try whose event's runs did not finish left no setup behind.
    const unfinished = { ...first.record, environment: "pending" };
    expect(
      setupCause({
        plan: plan(base, unfinished),
        recorded: unfinished,
        ...flags,
      }),
    ).toEqual({ reason: "created" });
    // The owner's own setup alone: about theirs, not the Environment's.
    const personal = planWorkspaceSetup({
      personal: mine,
      personalAllowed: true,
      base,
      recorded: { environment: "none", personal: "none", base },
    });
    if (!personal) throw new Error("Nothing to set up");
    expect(
      setupCause({
        plan: personal,
        recorded: { environment: "none", personal: "none", base },
        ...flags,
      }),
    ).toEqual({ reason: "created" });
    const personalChanged = planWorkspaceSetup({
      personal: `${mine} --quiet`,
      personalAllowed: true,
      base,
      recorded: personal.record,
    });
    if (!personalChanged) throw new Error("Nothing to set up");
    expect(
      setupCause({
        plan: personalChanged,
        recorded: personal.record,
        ...flags,
      }),
    ).toEqual({ reason: "changed", previousBase: base });

    expect(
      setupVariables({
        plan: moved,
        cause: { reason: "base-moved", previousBase: base },
      }),
    ).toEqual({
      WORK_BASE: next,
      WORK_PREVIOUS_BASE: base,
      WORK_SETUP_REASON: "base-moved",
    });
    // A folder that stands on no base, set up for the first time.
    const script = workspaceSetupScript({
      plan: {
        record: {
          environment: setupFingerprint(env),
          personal: "none",
          base: "none",
        },
        environment: env,
      },
      cause: { reason: "created" },
    });
    expect(script).toContain("unset WORK_BASE\n");
    expect(script).toContain("unset WORK_PREVIOUS_BASE\n");
    expect(script).toContain("export WORK_SETUP_REASON='created'\n");
    // After the secrets are loaded, before any part runs.
    expect(script.indexOf(sandboxSecretsPrelude())).toBeLessThan(
      script.indexOf("export WORK_SETUP_REASON"),
    );
    expect(script.indexOf("export WORK_SETUP_REASON")).toBeLessThan(
      script.indexOf("work_part '"),
    );
  });

  it("tells the agent what failed, where it is set, and the end of the log", () => {
    const note = workspaceSetupFailedNote({
      outcome: {
        status: "failed",
        exitCode: 3,
        timedOut: false,
        log: "installing\nboom\n",
        parts: ["environment", "personal"],
      },
      timeoutMinutes: 30,
      logPath: "/workspace/.work-session/setup.log",
    });
    expect(note).toContain("failed with exit code 3");
    expect(note).toContain("runs again before the next turn");
    expect(note).toContain(".work/project.json");
    expect(note).toContain(".work/personal/environment.json");
    expect(note).toContain("boom");
    expect(note).toContain("The commands are");
    const timedOut = workspaceSetupFailedNote({
      outcome: {
        status: "failed",
        exitCode: null,
        timedOut: true,
        log: "",
        parts: ["environment"],
      },
      timeoutMinutes: 1,
      logPath: "/workspace/.work-session/setup.log",
    });
    expect(timedOut).toContain(
      "did not finish within 1 minute and was stopped",
    );
    expect(timedOut).toContain("The command is the Environment's `setup`");
    expect(timedOut).toContain(
      "Its output is in /workspace/.work-session/setup.log",
    );
    expect(
      workspaceSetupUnavailableNote({ reason: "The machine did not answer" }),
    ).toBe(
      "[Workspace] Setting up this workspace could not run (The machine did not answer), so what it installs may be missing. It runs again before the next turn.",
    );
    const refusals = (["folder", "sign-in", "not-admitted"] as const).map(
      (reason) => workspaceSetupNetworkRefusedNote({ reason }),
    );
    for (const refusal of refusals) expect(refusal).toContain("setup.network");
    for (const text of [note, timedOut, ...refusals])
      expect(text).not.toMatch(/[–—]/);
  });
});

describe("waiting for another session's setup (ADRs 0322, 0324)", () => {
  const minutes = (ms: number) => ms / 60_000;

  it("waits as long as every part the holder may run, each bounded by the setup's timeout", () => {
    // Following an earlier run, the command, its event's runs and the
    // owner's part: four times 10 minutes, past the 25 a command alone needs.
    expect(
      minutes(
        setupClaimWaitMs({
          timeoutMinutes: 10,
          command: "pnpm install",
          hook: true,
          personalAllowed: true,
        }),
      ),
    ).toBe(45);
    expect(
      minutes(
        setupClaimWaitMs({
          timeoutMinutes: 10,
          command: "pnpm install",
          hook: true,
          personalAllowed: false,
        }),
      ),
    ).toBeGreaterThan(10 * 2 + 5);
  });

  it("waits for the holder's cache fills too, when it makes the workspace (ADR 0372)", () => {
    expect(
      minutes(
        setupClaimWaitMs({
          timeoutMinutes: 10,
          command: "pnpm install",
          personalAllowed: false,
          cacheFillMs: 32 * 60_000,
        }),
      ),
    ).toBe(25 + 32);
  });

  it("waits no longer than the parts there are", () => {
    expect(
      minutes(
        setupClaimWaitMs({
          timeoutMinutes: 10,
          command: "pnpm install",
          personalAllowed: false,
        }),
      ),
    ).toBe(25);
    expect(
      minutes(setupClaimWaitMs({ timeoutMinutes: 10, personalAllowed: false })),
    ).toBe(15);
  });
});

describe("running a workspace's setup", () => {
  let root: string;
  let provider: LocalProcessSandboxProvider;
  const projectDir = "/workspace/project";
  const read = async (sandboxId: string, file: string) =>
    (
      await provider.executeCommand(sandboxId, `cat ${file} 2>/dev/null`, {
        cwd: projectDir,
      })
    ).result;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "catamorphic-setup-"));
    provider = ownedSandboxes.track(new LocalProcessSandboxProvider({ root }));
  });

  afterAll(async () => {
    await ownedSandboxes.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("leaves the agent a masked log and no raw one, and nothing of a value the cut went through (ADR 0358)", async () => {
    const { id } = await provider.createSandbox({});
    // Letters nothing else in a setup's log uses.
    const token = "QZQZQZQZQZQZQZQZQZ";
    const setup = {
      provider,
      sandboxId: id,
      projectDir,
      personalAllowed: false,
      timeoutMinutes: 1,
      // The secret the setup runs with: masked in its log whatever else is.
      isolated: { env: { REGISTRY_TOKEN: token } },
    };
    // A setup that prints its secret, as a package's install script might.
    expect(
      await runWorkspaceSetup({
        ...setup,
        environment: 'echo "token is $REGISTRY_TOKEN"',
      }),
    ).toEqual({ status: "succeeded" });
    const log = await read(id, "../.work-session/setup.log");
    expect(log).toContain("token is [secret REGISTRY_TOKEN]");
    expect(log).not.toContain(token);
    expect(await read(id, "../.work-session/setup.log.raw")).toBe("");
    // One whose output is longer than the log keeps, one long line of the
    // value over and over: wherever the cut falls, it goes through one. The
    // line the cut went through is left out whole.
    expect(
      await runWorkspaceSetup({
        ...setup,
        environment: `printf 'start\\n'; yes "$REGISTRY_TOKEN" | tr -d '\\n' | head -c ${SETUP_LOG_KEEP_BYTES + 100}; printf '\\nlast line\\n'`,
      }),
    ).toEqual({ status: "succeeded" });
    const after = await read(id, "../.work-session/setup.log");
    expect(after).toContain("the start of this setup's output is left out");
    expect(after).toContain("last line");
    expect(after).not.toMatch(/[QZ]/);
    expect(await read(id, "../.work-session/setup.log.raw")).toBe("");
  });

  it("runs once per workspace, in the project folder, logging to the session directory", async () => {
    const { id } = await provider.createSandbox({});
    const setup = {
      provider,
      sandboxId: id,
      projectDir,
      environment: 'echo "ran in $(basename "$PWD")" >> ../runs',
      personalAllowed: false,
      timeoutMinutes: 1,
    };
    const shown: string[] = [];
    const onRun = async () => {
      shown.push("shown");
    };
    expect(await runWorkspaceSetup({ ...setup, onRun })).toEqual({
      status: "succeeded",
    });
    expect(await runWorkspaceSetup({ ...setup, onRun })).toEqual({
      status: "current",
    });
    expect(shown).toEqual(["shown"]);
    expect(await read(id, "../runs")).toBe("ran in project\n");
    expect(await read(id, "../.work-session/setup.log")).toContain(
      "== Workspace setup finished",
    );
    expect(
      parseSetupRecord(await read(id, "../.work-session/setup.done")),
    ).toEqual({
      environment: setupFingerprint(setup.environment),
      personal: "none",
      base: "none",
    });
    // The workspace's base moved: it sets up again on the new one.
    expect(
      await runWorkspaceSetup({ ...setup, base: "c".repeat(40), onRun }),
    ).toEqual({ status: "succeeded" });
    expect(await read(id, "../runs")).toBe("ran in project\nran in project\n");
  }, 30_000);

  it("records the setup's event after the command and before the owner's part, done only once its runs succeeded (ADR 0355)", async () => {
    const { id } = await provider.createSandbox({});
    const causes: SetupCause[] = [];
    let fails = true;
    const hook = {
      kept: false,
      run: async ({ cause }: { cause: SetupCause }) => {
        causes.push(cause);
        await provider.executeCommand(id, "echo hook >> ../runs", {
          cwd: projectDir,
        });
        return fails
          ? {
              status: "failed" as const,
              error: "prepareReview (run r1) failed: no trusted files",
              timedOut: false,
            }
          : { status: "succeeded" as const };
      },
    };
    const first = "c".repeat(40);
    const second = "d".repeat(40);
    const setup = {
      provider,
      sandboxId: id,
      projectDir,
      environment: "echo command >> ../runs",
      personal: "echo personal >> ../runs",
      personalAllowed: true,
      timeoutMinutes: 1,
      base: first,
      hook,
    };
    const failed = await runWorkspaceSetup(setup);
    expect(failed).toMatchObject({
      status: "failed",
      hook: true,
      log: "prepareReview (run r1) failed: no trusted files",
      parts: ["environment", "hook", "personal"],
    });
    expect(await read(id, "../runs")).toBe("command\nhook\n");
    if (failed.status !== "failed") throw new Error("unreachable");
    const note = workspaceSetupFailedNote({
      outcome: failed,
      timeoutMinutes: 30,
      logPath: "/workspace/.work-session/setup.log",
    });
    expect(note).toContain(
      "failed in the project's setup workflows (bound to the `session.workspace-setup` trigger)",
    );
    expect(note).toContain("prepareReview (run r1) failed: no trusted files");
    expect(note).not.toMatch(/[–—]/);
    // Not recorded: the next preparation runs all of it again.
    fails = false;
    expect(await runWorkspaceSetup(setup)).toEqual({ status: "succeeded" });
    expect(await read(id, "../runs")).toBe(
      "command\nhook\ncommand\nhook\npersonal\n",
    );
    expect(await runWorkspaceSetup(setup)).toEqual({ status: "current" });
    // The base moved: the event says why it is set up again, and on what.
    expect(await runWorkspaceSetup({ ...setup, base: second })).toEqual({
      status: "succeeded",
    });
    expect(causes).toEqual([
      { reason: "created" },
      { reason: "created" },
      { reason: "base-moved", previousBase: first },
    ]);
    // A changed command is a changed setup.
    expect(
      await runWorkspaceSetup({
        ...setup,
        base: second,
        environment: "echo command two >> ../runs",
      }),
    ).toEqual({ status: "succeeded" });
    expect(causes.at(-1)).toEqual({ reason: "changed", previousBase: second });
  }, 30_000);

  it("runs nothing by itself in a kept sandbox: the event alone, then done for the new base (ADR 0355)", async () => {
    const { id } = await provider.createSandbox({});
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    const setup = {
      provider,
      sandboxId: id,
      projectDir,
      environment: "echo command >> ../runs",
      personalAllowed: false,
      timeoutMinutes: 1,
    };
    expect(await runWorkspaceSetup({ ...setup, base: first })).toEqual({
      status: "succeeded",
    });
    const causes: SetupCause[] = [];
    const outcomes: SetupHookOutcome[] = [
      { status: "failed", error: "it failed", timedOut: false },
      { status: "succeeded" },
    ];
    const hook = {
      kept: true,
      run: async ({ cause }: { cause: SetupCause }) => {
        causes.push(cause);
        return outcomes.shift() ?? { status: "succeeded" as const };
      },
    };
    // A failed run leaves the earlier setup's record: asked again as it was.
    expect(
      await runWorkspaceSetup({ ...setup, base: second, hook }),
    ).toMatchObject({ status: "failed", hook: true, parts: ["hook"] });
    expect(
      parseSetupRecord(await read(id, "../.work-session/setup.done")),
    ).toMatchObject({ base: first });
    expect(await runWorkspaceSetup({ ...setup, base: second, hook })).toEqual({
      status: "succeeded",
    });
    expect(causes).toEqual([
      { reason: "base-moved", previousBase: first },
      { reason: "base-moved", previousBase: first },
    ]);
    // The command ran once, on the first base only.
    expect(await read(id, "../runs")).toBe("command\n");
    expect(
      parseSetupRecord(await read(id, "../.work-session/setup.done")),
    ).toEqual({
      environment: setupFingerprint(setup.environment),
      personal: "none",
      base: second,
    });
    expect(await runWorkspaceSetup({ ...setup, base: second, hook })).toEqual({
      status: "current",
    });
  }, 30_000);

  it("records a setup done in the sandbox its event's runs left the chat with (ADR 0355)", async () => {
    const kept = await provider.createSandbox({});
    const made = await provider.createSandbox({});
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    const setup = {
      provider,
      projectDir,
      environment: "echo command >> ../runs",
      personalAllowed: false,
      timeoutMinutes: 1,
    };
    expect(
      await runWorkspaceSetup({ ...setup, sandboxId: kept.id, base: first }),
    ).toEqual({ status: "succeeded" });
    expect(
      await runWorkspaceSetup({
        ...setup,
        sandboxId: kept.id,
        base: second,
        hook: {
          kept: true,
          // One of its runs asked for the setup's network: the command ran
          // in a new sandbox while they waited, not done until they are.
          run: async () => {
            await provider.executeCommand(made.id, "mkdir -p project", {
              cwd: "/workspace",
            });
            expect(
              await runWorkspaceSetup({
                ...setup,
                sandboxId: made.id,
                base: second,
                hook: "under-way",
              }),
            ).toEqual({ status: "succeeded" });
            expect(
              parseSetupRecord(
                await read(made.id, "../.work-session/setup.done"),
              ),
            ).toEqual({
              environment: "pending",
              personal: "none",
              base: second,
            });
            return { status: "succeeded" as const, sandboxId: made.id };
          },
        },
      }),
    ).toEqual({ status: "succeeded" });
    expect(await read(made.id, "../runs")).toBe("command\n");
    expect(
      parseSetupRecord(await read(made.id, "../.work-session/setup.done")),
    ).toEqual({
      environment: setupFingerprint(setup.environment),
      personal: "none",
      base: second,
    });
    // The kept one, gone by then in a real preparation, was not written to.
    expect(
      parseSetupRecord(await read(kept.id, "../.work-session/setup.done")),
    ).toMatchObject({ base: first });
  }, 30_000);

  it("runs a setup that is only its event", async () => {
    const { id } = await provider.createSandbox({});
    const causes: SetupCause[] = [];
    const base = "a".repeat(40);
    const setup = {
      provider,
      sandboxId: id,
      projectDir,
      personalAllowed: false,
      timeoutMinutes: 1,
      rebuilt: true,
      base,
      hook: {
        kept: false,
        run: async ({ cause }: { cause: SetupCause }) => {
          causes.push(cause);
          return { status: "succeeded" as const };
        },
      },
    };
    expect(await runWorkspaceSetup(setup)).toEqual({ status: "succeeded" });
    expect(await runWorkspaceSetup(setup)).toEqual({ status: "current" });
    expect(causes).toEqual([{ reason: "rebuilt" }]);
    expect(
      parseSetupRecord(await read(id, "../.work-session/setup.done")),
    ).toEqual({ environment: "hook", personal: "none", base });
    // With nobody listening any more it is still set up.
    const { hook: _hook, ...alone } = setup;
    expect(await runWorkspaceSetup(alone)).toEqual({ status: "current" });
  }, 30_000);

  it("tells each command the commit it runs on, the one it last ran on, and why (ADR 0354)", async () => {
    const { id } = await provider.createSandbox({});
    const told = (file: string) =>
      `echo "$WORK_SETUP_REASON \${WORK_BASE:-unset} \${WORK_PREVIOUS_BASE:-unset}" >> ../${file}`;
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    const setup = {
      provider,
      sandboxId: id,
      projectDir,
      environment: told("environment"),
      personal: told("personal"),
      personalAllowed: true,
      timeoutMinutes: 1,
      base: first,
    };
    // A variable of the same name left in the sandbox is not believed.
    await provider.uploadFiles(
      id,
      { "secrets.sh": "export WORK_PREVIOUS_BASE=stale\n" },
      "/workspace/.work-session/env",
    );
    expect(await runWorkspaceSetup(setup)).toEqual({ status: "succeeded" });
    // The base moved: both parts run again, told where they last ran.
    expect(await runWorkspaceSetup({ ...setup, base: second })).toEqual({
      status: "succeeded",
    });
    // The Environment's command changed on the same base.
    expect(
      await runWorkspaceSetup({
        ...setup,
        base: second,
        environment: `${told("environment")} # changed`,
      }),
    ).toEqual({ status: "succeeded" });
    expect(await read(id, "../environment")).toBe(
      [
        `created ${first} unset`,
        `base-moved ${second} ${first}`,
        `changed ${second} ${second}`,
        "",
      ].join("\n"),
    );
    // The owner's own part, run after it, hears the same.
    expect(await read(id, "../personal")).toBe(
      await read(id, "../environment"),
    );
    // Only the owner's own command changed: about theirs.
    expect(
      await runWorkspaceSetup({
        ...setup,
        base: second,
        environment: `${told("environment")} # changed`,
        personal: `${told("personal")} # changed`,
      }),
    ).toEqual({ status: "succeeded" });
    expect((await read(id, "../personal")).trim().split("\n").at(-1)).toBe(
      `changed ${second} ${second}`,
    );
    expect((await read(id, "../environment")).trim().split("\n")).toHaveLength(
      3,
    );

    // A workspace made again, and one whose base this preparation moved.
    const again = await provider.createSandbox({});
    expect(
      await runWorkspaceSetup({ ...setup, sandboxId: again.id, rebuilt: true }),
    ).toEqual({ status: "succeeded" });
    expect(await read(again.id, "../environment")).toBe(
      `rebuilt ${first} unset\n`,
    );
    const moved = await provider.createSandbox({});
    expect(
      await runWorkspaceSetup({
        ...setup,
        sandboxId: moved.id,
        rebuilt: true,
        moved: true,
      }),
    ).toEqual({ status: "succeeded" });
    expect(await read(moved.id, "../environment")).toBe(
      `base-moved ${first} unset\n`,
    );
  }, 60_000);

  it("times each part as a phase of its own, in order (ADR 0354)", async () => {
    const { id } = await provider.createSandbox({});
    const timeline: string[] = [];
    const phases = {
      run: async <T>(phase: string, work: () => Promise<T>) => {
        timeline.push(`start ${phase}`);
        try {
          return await work();
        } finally {
          timeline.push(`end ${phase}`);
        }
      },
      start: async () => async () => {},
    };
    const setup = {
      provider,
      sandboxId: id,
      projectDir,
      environment: "echo command >> ../runs",
      personal: "echo personal >> ../runs",
      personalAllowed: true,
      timeoutMinutes: 1,
      phases,
      // The wait for the event's runs is timed by whoever waits for them.
      hook: {
        kept: false,
        run: async () => {
          timeline.push("the event's runs");
          return { status: "succeeded" as const };
        },
      },
    };
    expect(await runWorkspaceSetup(setup)).toEqual({ status: "succeeded" });
    expect(timeline).toEqual([
      "start setup.environment",
      "end setup.environment",
      "the event's runs",
      "start setup.personal",
      "end setup.personal",
    ]);
    expect(await read(id, "../runs")).toBe("command\npersonal\n");
    // Nothing to run times nothing.
    timeline.length = 0;
    expect(await runWorkspaceSetup(setup)).toEqual({ status: "current" });
    expect(timeline).toEqual([]);
    // A part that fails still ends, and the parts after it never start.
    expect(
      await runWorkspaceSetup({
        ...setup,
        environment: "exit 3",
        base: "c".repeat(40),
      }),
    ).toMatchObject({ status: "failed", exitCode: 3 });
    expect(timeline).toEqual([
      "start setup.environment",
      "end setup.environment",
    ]);
  }, 30_000);

  it("stops a part at its first failing command and does not record it", async () => {
    const { id } = await provider.createSandbox({});
    const outcome = await runWorkspaceSetup({
      provider,
      sandboxId: id,
      projectDir,
      environment: "echo before\nfalse\necho after",
      personalAllowed: false,
      timeoutMinutes: 1,
    });
    expect(outcome).toMatchObject({ status: "failed", exitCode: 1 });
    if (outcome.status !== "failed") throw new Error("unreachable");
    expect(outcome.log).toContain("before");
    expect(outcome.log).not.toContain("after");
    expect(outcome.log).toContain("Environment setup failed with exit code 1");
    expect(await read(id, "../.work-session/setup.done")).toBe("");
  }, 30_000);

  it("loads the session's secrets for every part, and runs the owner's part after the Environment's", async () => {
    const { id } = await provider.createSandbox({});
    await provider.uploadFiles(
      id,
      { "secrets.sh": "export DEMO_TOKEN=from-secrets\n" },
      "/workspace/.work-session/env",
    );
    expect(
      await runWorkspaceSetup({
        provider,
        sandboxId: id,
        projectDir,
        environment: "sh -c 'echo \"env $DEMO_TOKEN\"' >> ../order",
        personal: "sh -c 'echo \"mine $DEMO_TOKEN\"' >> ../order",
        personalAllowed: true,
        timeoutMinutes: 1,
      }),
    ).toEqual({ status: "succeeded" });
    expect(await read(id, "../order")).toBe(
      "env from-secrets\nmine from-secrets\n",
    );
  }, 30_000);

  it("runs in the foreground where the provider has no background processes", async () => {
    const { id } = await provider.createSandbox({});
    const foreground = new Proxy(provider, {
      get(target, property) {
        if (property === "processes") return undefined;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) satisfies SandboxProvider;
    expect(
      await runWorkspaceSetup({
        provider: foreground,
        sandboxId: id,
        projectDir,
        environment: "echo foreground > ../where",
        personalAllowed: false,
        timeoutMinutes: 1,
      }),
    ).toEqual({ status: "succeeded" });
    expect(await read(id, "../where")).toBe("foreground\n");
  }, 30_000);

  it("stops the setup when the turn stops", async () => {
    const { id } = await provider.createSandbox({});
    const abort = new AbortController();
    const started = runWorkspaceSetup({
      provider,
      sandboxId: id,
      projectDir,
      environment: "sleep 30",
      personalAllowed: false,
      timeoutMinutes: 1,
      signal: abort.signal,
      onRun: async () => {
        setTimeout(() => abort.abort(), 200);
      },
    });
    expect(await started).toEqual({ status: "aborted" });
    const deadline = Date.now() + 10_000;
    for (;;) {
      const listed = await provider.processes.listProcesses({ sandboxId: id });
      const setup = listed.find(
        (process) => process.name === SETUP_PROCESS_NAME,
      );
      if (setup?.status === "exited") break;
      if (Date.now() > deadline) throw new Error("The setup kept running");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, 30_000);

  it("waits for a setup an interrupted preparation started instead of starting another", async () => {
    const { id } = await provider.createSandbox({});
    const environment = "sleep 1; echo once >> ../count";
    const first = new AbortController();
    // The first preparation goes away without stopping its setup.
    const preparing = runWorkspaceSetup({
      provider,
      sandboxId: id,
      projectDir,
      environment,
      personalAllowed: false,
      timeoutMinutes: 1,
      signal: first.signal,
    });
    // Attach immediately; the finally below still surfaces any failure.
    void preparing.catch(() => {});
    try {
      const deadline = Date.now() + 10_000;
      while (
        !(await provider.processes.listProcesses({ sandboxId: id })).some(
          (process) => process.name === SETUP_PROCESS_NAME,
        )
      ) {
        if (Date.now() > deadline) throw new Error("The setup never started");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(
        await runWorkspaceSetup({
          provider,
          sandboxId: id,
          projectDir,
          environment,
          personalAllowed: false,
          timeoutMinutes: 1,
        }),
      ).toEqual({ status: "current" });
      expect(await read(id, "../count")).toBe("once\n");
    } finally {
      first.abort();
      await preparing;
    }
  }, 30_000);
});

describe("a setup on its own network (ADR 0257)", () => {
  let root: string;
  let machine: LocalProcessSandboxProvider;
  const projectDir = "/workspace/project";
  const wide = { mode: "allowlist" as const, allow: ["registry.npmjs.org"] };
  const network = { egress: wide, env: { SETUP_TOKEN: "named-secret" } };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "catamorphic-setup-net-"));
    machine = ownedSandboxes.track(
      new LocalProcessSandboxProvider({
        root,
        acceptUnenforcedEgress: true,
      }),
    );
  });

  afterAll(async () => {
    await ownedSandboxes.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * The machine, with every widening and narrowing written into the
   * sandbox's `../order` beside what setup writes there, and stops
   * recorded.
   */
  const switching = (options?: { failNarrow?: boolean }) => {
    const widenings: Array<{ id: string; until: string; allow: string[] }> = [];
    const narrowed: string[] = [];
    const stopped: string[] = [];
    const provider = new Proxy(machine, {
      get(target, property) {
        if (property === "widenEgress")
          return async (args: {
            sandboxId: string;
            egress: { mode: "allowlist"; allow: string[] };
            id: string;
            until: string;
          }) => {
            widenings.push({
              id: args.id,
              until: args.until,
              allow: args.egress.allow,
            });
            await target.executeCommand(
              args.sandboxId,
              "echo wide >> ../order",
              {
                cwd: projectDir,
              },
            );
          };
        if (property === "narrowEgress")
          return async (args: { sandboxId: string; id: string }) => {
            if (options?.failNarrow)
              throw new Error("The machine did not answer");
            narrowed.push(args.id);
            await target.executeCommand(
              args.sandboxId,
              "echo narrow >> ../order",
              { cwd: projectDir },
            );
          };
        if (property === "stopSandbox")
          return async (sandboxId: string) => {
            stopped.push(sandboxId);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) satisfies SandboxProvider;
    return { provider, widenings, narrowed, stopped };
  };
  const order = async (sandboxId: string) =>
    (
      await machine.executeCommand(sandboxId, "cat ../order 2>/dev/null", {
        cwd: projectDir,
      })
    ).result
      .split("\n")
      .filter(Boolean);

  it("runs the Environment's part alone, widened, with only the secrets it names", async () => {
    const { id } = await machine.createSandbox({});
    // Even a secrets file that should not be there is not loaded.
    await machine.uploadFiles(
      id,
      { "secrets.sh": "export OTHER_SECRET=from-file\n" },
      "/workspace/.work-session/env",
    );
    const { provider, widenings, narrowed } = switching();
    const before = Date.now();
    expect(
      await runWorkspaceSetup({
        provider,
        sandboxId: id,
        projectDir,
        environment: `echo "environment \${SETUP_TOKEN:-none} \${OTHER_SECRET:-none} $WORK_SETUP_REASON $WORK_BASE \${WORK_PREVIOUS_BASE:-unset}" >> ../order`,
        personal: "echo personal >> ../order",
        personalAllowed: true,
        timeoutMinutes: 1,
        base: "a".repeat(40),
        rebuilt: true,
        network,
      }),
    ).toEqual({ status: "succeeded" });
    // The owner's part is not this call's: it runs once the sandbox is
    // narrow. The command hears what it runs on and why (ADR 0354).
    expect(await order(id)).toEqual([
      "wide",
      `environment named-secret none rebuilt ${"a".repeat(40)} unset`,
      "narrow",
    ]);
    expect(widenings).toHaveLength(1);
    expect(widenings[0]?.allow).toEqual(["registry.npmjs.org"]);
    expect(narrowed).toEqual([widenings[0]?.id]);
    // The machine narrows by itself a minute after the setup's own time.
    const until = Date.parse(widenings[0]?.until ?? "");
    expect(until - before).toBeGreaterThanOrEqual(120_000);
    expect(until - Date.now()).toBeLessThanOrEqual(120_000);
    expect(
      parseSetupRecord(
        (
          await machine.executeCommand(id, "cat ../.work-session/setup.done", {
            cwd: projectDir,
          })
        ).result,
      ),
    ).toMatchObject({ personal: "none" });
  }, 30_000);

  it("narrows once the part ended however it ended: failed, timed out or stopped", async () => {
    const failing = await machine.createSandbox({});
    const failed = switching();
    expect(
      await runWorkspaceSetup({
        provider: failed.provider,
        sandboxId: failing.id,
        projectDir,
        environment: "echo environment >> ../order\nexit 3",
        personalAllowed: false,
        timeoutMinutes: 1,
        network,
      }),
    ).toMatchObject({
      status: "failed",
      exitCode: 3,
      parts: ["environment"],
    });
    expect(await order(failing.id)).toEqual(["wide", "environment", "narrow"]);

    const slow = await machine.createSandbox({});
    const timed = switching();
    expect(
      await runWorkspaceSetup({
        provider: timed.provider,
        sandboxId: slow.id,
        projectDir,
        environment: "sleep 30",
        personalAllowed: false,
        timeoutMinutes: 0.02,
        network,
      }),
    ).toMatchObject({ status: "failed", timedOut: true });
    expect(await order(slow.id)).toEqual(["wide", "narrow"]);

    const stopping = await machine.createSandbox({});
    const stopped = switching();
    const abort = new AbortController();
    expect(
      await runWorkspaceSetup({
        provider: stopped.provider,
        sandboxId: stopping.id,
        projectDir,
        environment: "sleep 30",
        personalAllowed: false,
        timeoutMinutes: 1,
        network,
        signal: abort.signal,
        onRun: async () => {
          setTimeout(() => abort.abort(), 200);
        },
      }),
    ).toEqual({ status: "aborted" });
    expect(await order(stopping.id)).toEqual(["wide", "narrow"]);
  }, 30_000);

  it("stops the sandbox and fails when it cannot be narrowed again", async () => {
    const { id } = await machine.createSandbox({});
    const { provider, stopped } = switching({ failNarrow: true });
    const ran = runWorkspaceSetup({
      provider,
      sandboxId: id,
      projectDir,
      environment: "echo environment >> ../order",
      personalAllowed: false,
      timeoutMinutes: 1,
      network,
    });
    await expect(ran).rejects.toBeInstanceOf(SetupNetworkError);
    await expect(ran).rejects.toThrow("The machine did not answer");
    expect(stopped).toEqual([id]);
    expect(await order(id)).toEqual(["wide", "environment"]);
  }, 30_000);

  it("never widens a sandbox in which a setup is already running", async () => {
    const { id } = await machine.createSandbox({});
    const earlier = new AbortController();
    const preparing = runWorkspaceSetup({
      provider: machine,
      sandboxId: id,
      projectDir,
      environment: "sleep 1; echo earlier >> ../order",
      personalAllowed: false,
      timeoutMinutes: 1,
      signal: earlier.signal,
    });
    // Attach immediately; the finally below still surfaces any failure.
    void preparing.catch(() => {});
    try {
      const deadline = Date.now() + 10_000;
      while (
        !(await machine.processes.listProcesses({ sandboxId: id })).some(
          (process) => process.name === SETUP_PROCESS_NAME,
        )
      ) {
        if (Date.now() > deadline) throw new Error("The setup never started");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const { provider, widenings } = switching();
      await expect(
        runWorkspaceSetup({
          provider,
          sandboxId: id,
          projectDir,
          environment: "echo later >> ../order",
          personalAllowed: false,
          timeoutMinutes: 1,
          network,
        }),
      ).rejects.toThrow("already running");
      expect(widenings).toEqual([]);
    } finally {
      earlier.abort();
      await preparing;
    }
  }, 30_000);
});
