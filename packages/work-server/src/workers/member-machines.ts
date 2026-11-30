import type {
  Identity,
  SignInEnvironment,
  WorkerNode,
} from "@catamorphic/core";
import {
  accessTier,
  MACHINE_CAPABILITIES,
  parseSignInCapability,
  SIGN_IN_HARNESSES,
  type SignInHarness,
  signInCapability,
} from "@catamorphic/sandbox";
import { z } from "zod";
import type { MachineFacts, MachineState } from "../machines/contract.js";
import {
  HarnessSignedOutSchema,
  HarnessSignInRefusedError,
  HarnessSignInRefusedSchema,
  type HarnessSignInRequest,
  type HarnessSignInStarted,
  HarnessSignInStartedSchema,
  type HarnessSignInStatus,
  HarnessSignInStatusSchema,
  type HarnessSignIns,
  type SignInSandbox,
} from "./harness-sign-ins.js";
import { WORKER_NODE_PREFIX } from "./machine-store.js";
import { nodeAccess } from "./placement.js";
import type { SignInMade, SignInStore } from "./sign-in-store.js";

/*
 * A member's own machines, as the app shows them for Claude Code and Codex
 * sign-ins (ADRs 0213, 0342): workers whose access names only that member,
 * and a single server's own machine when its operator accepted personal
 * credentials there and no one else signed in on it first. A sign-in on
 * any other machine would show the provider several people's accounts
 * from one machine, so it is never offered, and placement would not run
 * on it.
 */

export type MemberSignInState = "signed-in" | "signed-out";

export interface MemberMachine {
  id: string;
  name: string;
  /** Connected and taking work now. */
  available: boolean;
  /**
   * Where the machine stands (ADRs 0349, 0350), so its owner sees that it
   * is starting, stopped or coming back rather than only "unavailable".
   * `serving` for a single server's own machine.
   */
  state: MachineState;
  /** Why it exists or was stopped, when its host says. */
  reason: string | null;
  /** Whether the member is signed in to each harness on this machine. */
  signIns: Record<SignInHarness, MemberSignInState>;
  /**
   * How each sign-in there was made (ADR 0363): the Environment and image
   * it was begun with. A turn in any Environment on the machine uses it.
   */
  made: Partial<Record<SignInHarness, SignInMade>>;
  /**
   * The project's Environments a sign-in here may be made with, when the
   * list was asked for a project: ones that allow personal credentials,
   * that the member may use, and that this machine serves.
   */
  environments?: Array<{ name: string; image: string | null }>;
}

/** A sign-in begun on a machine that was stopped: it is starting (ADR 0363). */
export interface MachineStarting {
  state: "starting";
}

/**
 * Where a machine of the member's own does not serve yet, so a sign-in
 * there waits for it to start instead of failing (ADR 0363).
 * Replica memory (c): a constant, the same on every replica.
 */
const NOT_YET_SERVING: ReadonlySet<MachineState> = new Set([
  "starting",
  "stopping",
  "stopped",
  "resuming",
]);

/** The machine is not one the member may sign in on. */
export class NotYourMachineError extends Error {
  constructor() {
    super("This is not a machine of your own, so your sign-in cannot go on it");
    this.name = "NotYourMachineError";
  }
}

/** One of the member's machines and a harness on it. */
interface Target {
  identity: Identity;
  machineId: string;
  harness: SignInHarness;
}

export class MemberMachines {
  constructor(
    private readonly deps: {
      nodes: () => Promise<readonly WorkerNode[]>;
      /** Every machine Work knows, with whom it is for and where it stands. */
      machines: () => Promise<readonly MachineFacts[]>;
      /**
       * The server's own machine, when it may hold a member's sign-in: a
       * single server whose operator accepted personal credentials.
       */
      ownMachine?: { nodeId: string; signIns: HarnessSignIns };
      /** A request to a worker through the operation queue. */
      worker: (args: {
        nodeId: string;
        request: HarnessSignInRequest;
      }) => Promise<unknown>;
      /** A project's Environments as a sign-in reads them (ADR 0363). */
      environments: {
        signInEnvironments(args: {
          identity: Identity;
          projectId: string;
        }): Promise<SignInEnvironment[]>;
        signInSandbox(args: {
          identity: Identity;
          projectId: string;
          environment: string;
        }): Promise<SignInEnvironment & { sandbox: SignInSandbox }>;
      };
      /** Sign-ins waiting for their machine, and how each was made. */
      signIns: Pick<
        SignInStore,
        "wait" | "began" | "begun" | "signedIn" | "signedOut" | "made"
      >;
    },
  ) {}

  async list(
    identity: Identity,
    options: { projectId?: string } = {},
  ): Promise<MemberMachine[]> {
    const own = await this.own(identity);
    const nodes = new Map(
      (await this.deps.nodes()).map((node) => [node.id, node]),
    );
    const member = identity.externalUserId;
    const made = await this.deps.signIns.made({ member });
    const environments = options.projectId
      ? await this.deps.environments.signInEnvironments({
          identity,
          projectId: options.projectId,
        })
      : undefined;
    return [...own].map(([id, machine]) => {
      const node = nodes.get(id);
      const signIns = signInStates((harness) =>
        node?.descriptor.capabilities.includes(
          signInCapability({ harness, member }),
        )
          ? "signed-in"
          : "signed-out",
      );
      return {
        id,
        name: machine?.name ?? node?.descriptor.label ?? id,
        available: machine
          ? machine.state === "serving"
          : Boolean(node?.available),
        state: machine?.state ?? "serving",
        reason: machine?.reason ?? null,
        signIns,
        // Only for a sign-in the machine still holds.
        made: Object.fromEntries(
          SIGN_IN_HARNESSES.flatMap((harness) => {
            const entry = made.get(id)?.[harness];
            return entry && signIns[harness] === "signed-in"
              ? [[harness, entry]]
              : [];
          }),
        ),
        ...(environments
          ? {
              environments: environments
                .filter((environment) => serves(machine, environment))
                .map(({ name, image }) => ({ name, image })),
            }
          : {}),
      };
    });
  }

  /**
   * Begin a harness's sign-in on one of the member's machines, made with
   * the image of the Environment named (ADR 0363). On a machine that is
   * stopped or on its way, the sign-in waits for it and the plan starts it:
   * the answer is {@link MachineStarting}, and the app begins again once
   * the machine serves. Throws {@link HarnessSignInRefusedError} with the
   * machine's reason.
   */
  async begin(
    args: Target & { projectId: string; environment: string },
  ): Promise<HarnessSignInStarted | MachineStarting> {
    const own = await this.own(args.identity);
    if (!own.has(args.machineId)) throw new NotYourMachineError();
    const machine = own.get(args.machineId);
    const resolved = await this.deps.environments.signInSandbox({
      identity: args.identity,
      projectId: args.projectId,
      environment: args.environment,
    });
    if (!serves(machine, resolved))
      throw new HarnessSignInRefusedError(
        `Environment '${args.environment}' does not run on this machine. Choose one that does`,
      );
    const member = args.identity.externalUserId;
    if (machine && NOT_YET_SERVING.has(machine.state)) {
      await this.deps.signIns.wait({
        machine: machine.name,
        member,
        harness: args.harness,
        project: args.projectId,
        environment: args.environment,
      });
      return { state: "starting" };
    }
    const answer = z
      .union([HarnessSignInStartedSchema, HarnessSignInRefusedSchema])
      .parse(
        await this.send(args, {
          action: "begin",
          harness: args.harness,
          member,
          sandbox: resolved.sandbox,
        }),
      );
    // It reached the machine: it waits for it no more, begun or refused.
    if (machine)
      await this.deps.signIns.began({ machine: machine.name, member });
    if ("refused" in answer)
      throw new HarnessSignInRefusedError(answer.refused);
    await this.deps.signIns.begun({
      attempt: answer.attempt,
      nodeId: args.machineId,
      member,
      harness: args.harness,
      made: {
        project: args.projectId,
        environment: resolved.name,
        image: resolved.image,
      },
    });
    return answer;
  }

  /**
   * Where a sign-in stands. Signed in means usable: the machine placed the
   * login and placement sees it, so a chat started at once finds it.
   */
  async status(
    args: Target & { attempt: string },
  ): Promise<HarnessSignInStatus> {
    return this.usable(
      args,
      HarnessSignInStatusSchema.parse(
        await this.send(args, {
          action: "status",
          harness: args.harness,
          member: args.identity.externalUserId,
          attempt: args.attempt,
        }),
      ),
    );
  }

  /**
   * Hand a waiting login the code the member copied from their browser.
   * Answers where the sign-in stands, never the code. Throws
   * {@link HarnessSignInRefusedError} when the machine would not take it.
   */
  async input(
    args: Target & { attempt: string; text: string },
  ): Promise<HarnessSignInStatus> {
    const answer = z
      .union([HarnessSignInStatusSchema, HarnessSignInRefusedSchema])
      .parse(
        await this.send(args, {
          action: "input",
          harness: args.harness,
          member: args.identity.externalUserId,
          attempt: args.attempt,
          text: args.text,
        }),
      );
    if ("refused" in answer)
      throw new HarnessSignInRefusedError(answer.refused);
    return this.usable(args, answer);
  }

  async cancel(args: Target & { attempt: string }): Promise<void> {
    await this.send(args, {
      action: "cancel",
      harness: args.harness,
      member: args.identity.externalUserId,
      attempt: args.attempt,
    });
  }

  async signOut(args: Target): Promise<{ signedOut: boolean }> {
    const answer = HarnessSignedOutSchema.parse(
      await this.send(args, {
        action: "signOut",
        harness: args.harness,
        member: args.identity.externalUserId,
      }),
    );
    await this.deps.signIns.signedOut({
      nodeId: args.machineId,
      member: args.identity.externalUserId,
      harness: args.harness,
    });
    return answer;
  }

  /** A machine's "signed in" counts once placement sees the sign-in too. */
  private async usable(
    args: Target & { attempt: string },
    status: HarnessSignInStatus,
  ): Promise<HarnessSignInStatus> {
    if (status.state !== "signed-in") return status;
    const node = (await this.deps.nodes()).find(
      (entry) => entry.id === args.machineId,
    );
    const reported = node?.descriptor.capabilities.includes(
      signInCapability({
        harness: args.harness,
        member: args.identity.externalUserId,
      }),
    );
    if (!reported) return { state: "waiting" };
    await this.deps.signIns.signedIn({
      attempt: args.attempt,
      nodeId: args.machineId,
      member: args.identity.externalUserId,
      harness: args.harness,
    });
    return status;
  }

  /** The member's own machine gets the request, and only then. */
  private async send(
    args: { identity: Identity; machineId: string },
    request: HarnessSignInRequest,
  ): Promise<unknown> {
    const own = await this.own(args.identity);
    if (!own.has(args.machineId)) throw new NotYourMachineError();
    const ownMachine = this.deps.ownMachine;
    if (ownMachine && args.machineId === ownMachine.nodeId)
      return ownMachine.signIns.handle(request);
    return this.deps.worker({ nodeId: args.machineId, request });
  }

  /**
   * The machines that are the member's own, by node id: workers for that
   * member alone (with their facts), and a single server's own machine.
   */
  private async own(
    identity: Identity,
  ): Promise<Map<string, MachineFacts | undefined>> {
    const owner = { userId: identity.externalUserId };
    const own = new Map<string, MachineFacts | undefined>();
    for (const machine of await this.deps.machines()) {
      // One being destroyed, or dropped by the plan, is theirs no more.
      if (machine.state === "destroying" || machine.state === "draining")
        continue;
      if (accessTier({ access: nodeAccess(machine.for), owner }) === 1)
        own.set(`${WORKER_NODE_PREFIX}${machine.name}`, machine);
    }
    const ownMachine = this.deps.ownMachine;
    if (ownMachine) {
      const node = (await this.deps.nodes()).find(
        (entry) => entry.id === ownMachine.nodeId,
      );
      const capabilities = node?.descriptor.capabilities ?? [];
      const heldByOther = capabilities.some(
        (capability) =>
          (parseSignInCapability(capability)?.member ??
            identity.externalUserId) !== identity.externalUserId,
      );
      if (
        capabilities.includes(MACHINE_CAPABILITIES.personalCredentials) &&
        !heldByOther
      )
        own.set(ownMachine.nodeId, undefined);
    }
    return own;
  }
}

/**
 * Whether a machine serves an Environment: it carries the Environment's
 * pool labels. A single server's own machine serves every one.
 */
function serves(
  machine: MachineFacts | undefined,
  environment: Pick<SignInEnvironment, "pool">,
): boolean {
  if (!machine) return true;
  const labels: Record<string, string> = { ...machine.labels, plane: "worker" };
  return Object.entries(environment.pool).every(
    ([key, value]) => labels[key] === value,
  );
}

/** One state per harness a member signs in to. */
function signInStates(
  state: (harness: SignInHarness) => MemberSignInState,
): Record<SignInHarness, MemberSignInState> {
  return {
    "claude-code": state("claude-code"),
    codex: state("codex"),
  };
}
