/**
 * A member's own machines on a project's server and their Claude Code and
 * Codex sign-ins on them (ADRs 0213, 0342). Each harness signs in on the
 * machine with its own login, so the sign-in never leaves it: the desktop
 * shows the login's link, and either the one-time code it printed (Codex)
 * or a field for the code the sign-in page gives back (Claude Code).
 * Plain data shared by main and renderer.
 */

/** A harness a member signs in to on a machine. */
export type SignInHarness = "claude-code" | "codex";

export const SIGN_IN_HARNESSES: readonly SignInHarness[] = [
  "claude-code",
  "codex",
];

/** A harness as people read it, and the account its sign-in is of. */
export const SIGN_IN_HARNESS_NAMES: Record<
  SignInHarness,
  { name: string; account: string }
> = {
  "claude-code": { name: "Claude Code", account: "Claude" },
  codex: { name: "Codex", account: "ChatGPT" },
};

export type RemoteSignInState = "signed-in" | "signed-out";

export const REMOTE_MACHINE_STATE_LABELS = {
  starting: "Starting",
  stopping: "Stopping",
  stopped: "Stopped",
  resuming: "Resuming",
  disabled: "Disabled",
  lost: "Lost",
} as const;

export type RemoteMachineState = keyof typeof REMOTE_MACHINE_STATE_LABELS;

export function remoteMachineState(
  value: unknown,
): RemoteMachineState | undefined {
  if (
    value === "starting" ||
    value === "stopping" ||
    value === "stopped" ||
    value === "resuming" ||
    value === "disabled" ||
    value === "lost"
  )
    return value;
  return undefined;
}

/**
 * A project Environment a sign-in can be made with (ADR 0363): the image a
 * turn there runs makes the sign-in, so the CLI that signs in is the one
 * that runs. `image` is null for the machine's own.
 */
export interface SignInEnvironmentChoice {
  name: string;
  image: string | null;
}

/** A machine that runs only this member's work. */
export interface RemoteMachine {
  id: string;
  name: string;
  /** Connected to the server now. */
  available: boolean;
  state?: RemoteMachineState;
  /** Whether the member is signed in to each harness there. */
  signIns: Record<SignInHarness, RemoteSignInState>;
  /** The project's Environments a sign-in here can be made with. */
  environments: SignInEnvironmentChoice[];
  /** The Environment each sign-in there was made with. */
  made: Partial<Record<SignInHarness, SignInEnvironmentChoice>>;
}

/**
 * Whether a sign-in can begin on a machine now or once it starts (ADR
 * 0363): a stopped machine starts for it.
 */
export function machineTakesSignIn(machine: RemoteMachine): boolean {
  return (
    machine.available ||
    machine.state === "starting" ||
    machine.state === "stopping" ||
    machine.state === "stopped" ||
    machine.state === "resuming"
  );
}

/** A sign-in begun on a stopped machine: it waits while the machine starts. */
export interface MachineStarting {
  state: "starting";
}

/** A started sign-in: where to finish it, how, and until when. */
export interface HarnessSignIn {
  attempt: string;
  verificationUrl: string;
  /** The one-time code to enter on the page, when the login printed one. */
  userCode?: string;
  /** The login waits for the code the page gives back. */
  expects?: "code";
  /** ISO time. */
  expiresAt: string;
}

export type HarnessSignInState =
  | "waiting"
  | "signed-in"
  | "failed"
  | "expired"
  | "cancelled";

export interface HarnessSignInStatus {
  state: HarnessSignInState;
  message?: string;
}
