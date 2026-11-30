import {
  FileText,
  Plus,
  RefreshCw,
  Server,
  ServerCog,
  Terminal,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  PersonalEnvironmentServerState,
  PersonalEnvironmentView,
} from "../../shared/personal-environment.js";
import {
  machineTakesSignIn,
  REMOTE_MACHINE_STATE_LABELS,
  type RemoteMachine,
  type RemoteSignInState,
  SIGN_IN_HARNESS_NAMES,
  SIGN_IN_HARNESSES,
  type SignInHarness,
} from "../../shared/remote-machines.js";
import { desktopApi } from "../lib/desktop-api.js";
import { ipcErrorText } from "../lib/remote-workspace.js";
import {
  HarnessSignInDialog,
  useHarnessSignIn,
} from "./harness-sign-in-dialog.js";
import { Modal } from "./modal.js";
import { PendingButton } from "./pending-button.js";
import { refreshRemoteAgentCatalog } from "./project-authority-provider.js";

const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const SERVER_NOTE: Record<PersonalEnvironmentServerState, string | null> = {
  unknown: "Checking the project's server.",
  allowed: null,
  "not-allowed":
    'No Environment in this project allows personal credentials yet, so nothing is sent. Set "personalCredentials": true on an Environment in .work/project.json.',
  unsupported: "This project's server does not support remote environments.",
  "sign-in": "Sign in to this project's server again to send your environment.",
  unreachable:
    "The project's server could not be reached. Work tries again in a few minutes.",
};

/** Where a setup command the server does not have yet stands. */
const SETUP_NOT_SENT: Record<PersonalEnvironmentServerState, string> = {
  unknown: "Checking the project's server",
  allowed: "Not sent yet",
  "not-allowed": "Not sent: no Environment allows personal credentials",
  unsupported: "Not sent: the server does not support remote environments",
  "sign-in": "Not sent: sign in to the project's server again",
  unreachable: "Not sent: the project's server could not be reached",
};

/**
 * The member's remote environment for a linked project (ADR 0184): which
 * project files reach their sessions on the server, and their own setup
 * command for new workspaces there (ADR 0208), shown as the config says it.
 * Sign-ins never leave the machine they were made on (ADR 0199): Claude
 * Code and Codex sign in on each of the member's own machines with their
 * own logins (ADRs 0213, 0342). Files and setup edit
 * `.work/personal/environment.json`.
 */
export function RemoteEnvironmentModal({
  open,
  projectId,
  onClose,
  onOpenFile,
}: {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onOpenFile: (path: string) => void;
}) {
  const [view, setView] = useState<PersonalEnvironmentView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  // Undefined while loading; null when the server has no machines route.
  const [machines, setMachines] = useState<RemoteMachine[] | null>();
  const [machinesError, setMachinesError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setView(await desktopApi.personalEnvironment(projectId));
  }, [projectId]);

  const loadMachines = useCallback(async () => {
    setMachinesError(null);
    try {
      setMachines(await desktopApi.remoteMachines(projectId));
    } catch (cause) {
      setMachinesError(ipcErrorText(cause));
    }
  }, [projectId]);

  const setSignIn = (input: {
    machineId: string;
    harness: SignInHarness;
    state: RemoteSignInState;
    /** The Environment a new sign-in was made with. */
    environment?: string | undefined;
  }) => {
    setMachines((current) =>
      current?.map((machine) => {
        if (machine.id !== input.machineId) return machine;
        const { [input.harness]: _gone, ...made } = machine.made;
        const environment = machine.environments.find(
          (entry) => entry.name === input.environment,
        );
        return {
          ...machine,
          signIns: { ...machine.signIns, [input.harness]: input.state },
          made:
            input.state === "signed-in" && environment
              ? { ...made, [input.harness]: environment }
              : made,
        };
      }),
    );
    // The harness in a new chat's agent list follows at once.
    refreshRemoteAgentCatalog(projectId);
  };
  const harnessSignIn = useHarnessSignIn({
    projectId,
    onSignedIn: (target) => setSignIn({ ...target, state: "signed-in" }),
  });
  const closeHarnessSignIn = harnessSignIn.close;

  useEffect(() => {
    if (!open) {
      closeHarnessSignIn();
      return;
    }
    setError(null);
    void load().catch((cause: unknown) => setError(message(cause)));
    void loadMachines();
    return desktopApi.onPersonalEnvironmentChanged((change) => {
      if (change.projectId === projectId)
        void load().catch((cause: unknown) => setError(message(cause)));
    });
  }, [open, projectId, load, loadMachines, closeHarnessSignIn]);

  const signOut = async (machine: RemoteMachine, harness: SignInHarness) => {
    setBusy(`sign-out:${machine.id}:${harness}`);
    setError(null);
    try {
      await desktopApi.remoteHarnessSignOut({
        projectId,
        machineId: machine.id,
        harness,
      });
      setSignIn({ machineId: machine.id, harness, state: "signed-out" });
    } catch (cause) {
      setError(ipcErrorText(cause));
    } finally {
      setBusy(null);
    }
  };

  const act = async (
    name: string,
    action: () => Promise<PersonalEnvironmentView | null>,
  ) => {
    setBusy(name);
    setError(null);
    try {
      const next = await action();
      if (next) setView(next);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(null);
    }
  };

  const editConfig = async () => {
    setBusy("edit");
    setError(null);
    try {
      const configPath =
        await desktopApi.personalEnvironmentConfigFile(projectId);
      onOpenFile(configPath);
      onClose();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(null);
    }
  };

  const now = Date.now();
  const serverNote = view ? SERVER_NOTE[view.server] : null;
  const waitReason = "Wait for the current action to finish";
  const status =
    error ??
    view?.configError ??
    view?.error ??
    (view?.syncing
      ? busy === "sync"
        ? "Sending…"
        : "Checking…"
      : view?.lastSyncAt
        ? `Sent ${ago(view.lastSyncAt, now)}`
        : view?.lastCheckedAt
          ? `Checked ${ago(view.lastCheckedAt, now)}`
          : null);
  const statusIsError = Boolean(error ?? view?.configError ?? view?.error);

  return (
    <Modal open={open} onClose={onClose} width={520} labelledBy={titleId}>
      <div className="flex max-h-[min(680px,80vh)] flex-col">
        <header className="border-b border-border px-5 py-4">
          <div className="flex items-center gap-2">
            <ServerCog className="size-4 text-fg-muted" />
            <h2 id={titleId} className="text-[15px] font-semibold text-fg">
              Remote environment
            </h2>
          </div>
          <p className="mt-1 text-xs leading-5 text-fg-muted">
            Files you choose and your own setup, for your sessions on this
            project's server. Only your sessions receive them, and they are
            never committed or shared with other members. Keys and other values
            your sessions need as environment variables belong under Secrets.
          </p>
        </header>

        <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
          {serverNote && (
            <p
              className="rounded-md bg-bg-inset px-3 py-2 text-xs leading-5 text-fg-muted"
              data-testid="remote-environment-server"
            >
              {serverNote}
            </p>
          )}

          <section
            className="flex flex-col gap-2"
            data-testid="remote-environment-sign-ins"
          >
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-fg-faint">
              Sign-ins
            </h3>
            <p className="text-xs leading-5 text-fg-muted">
              Claude Code and Codex can run on your own subscriptions on a
              machine of your own. Each signs in on the machine itself, so your
              sign-in stays there.
            </p>
            {machines !== null &&
              (machines !== undefined || machinesError !== null) && (
                <div
                  className="mt-1 flex flex-col gap-2"
                  data-testid="remote-machines"
                >
                  <h4 className="text-xs font-medium text-fg">Your machines</h4>
                  {machinesError ? (
                    <div className="flex items-center gap-3">
                      <p className="min-w-0 flex-1 text-xs leading-5 text-fg-muted">
                        Your machines could not be listed. {machinesError}
                      </p>
                      <button
                        type="button"
                        onClick={() => void loadMachines()}
                        className="button-ghost button-sm"
                      >
                        Try again
                      </button>
                    </div>
                  ) : machines?.length === 0 ? (
                    <p className="text-xs leading-5 text-fg-muted">
                      Sign-ins need a machine of your own: ask an administrator
                      for one. Claude Code and Codex on this computer use this
                      computer's sign-ins.
                    </p>
                  ) : (
                    machines?.map((machine) => (
                      <MachineCard
                        key={machine.id}
                        machine={machine}
                        pending={(harness) =>
                          busy === `sign-out:${machine.id}:${harness}`
                        }
                        disabled={busy !== null}
                        onSignIn={(harness, environment) =>
                          harnessSignIn.start({
                            id: machine.id,
                            name: machine.name,
                            harness,
                            environment,
                          })
                        }
                        onSignOut={(harness) => void signOut(machine, harness)}
                      />
                    ))
                  )}
                </div>
              )}
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <h3 className="flex-1 text-[11px] font-semibold uppercase tracking-wider text-fg-faint">
                Files
              </h3>
              <PendingButton
                type="button"
                pending={busy === "add"}
                disabled={busy !== null || Boolean(view?.configError)}
                data-disabled-reason={
                  view?.configError ? "Fix the config file first" : waitReason
                }
                onClick={() =>
                  void act("add", () =>
                    desktopApi.personalEnvironmentAddFiles(projectId),
                  )
                }
                className="button-primary button-sm"
                data-testid="remote-environment-add-files"
              >
                <Plus className="size-3.5" />
                Add files
              </PendingButton>
            </div>
            {view && view.files.length === 0 && (
              <p className="text-xs text-fg-muted">
                No files yet. Add files such as .env that your sessions on the
                server need but the repository does not contain.
              </p>
            )}
            {view?.files.map((file) => (
              <article
                key={file.path}
                className="flex items-center gap-3 rounded-xl border border-border p-3"
                data-testid="remote-environment-file"
              >
                <FileText className="size-4 shrink-0 text-fg-faint" />
                <div className="min-w-0 flex-1">
                  <p
                    className="truncate font-mono text-[12px] text-fg"
                    title={file.path}
                  >
                    {file.path}
                  </p>
                  <p
                    className={`truncate text-xs ${file.problem ? "text-warning" : "text-fg-faint"}`}
                  >
                    {file.problem ??
                      [
                        file.bytes === null ? null : size(file.bytes),
                        file.server
                          ? `on the server, sent ${ago(file.server.updatedAt, now)}`
                          : view.server === "allowed"
                            ? "not sent yet"
                            : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                  </p>
                </div>
                <PendingButton
                  type="button"
                  pending={busy === `remove:${file.path}`}
                  disabled={busy !== null}
                  data-disabled-reason={waitReason}
                  onClick={() =>
                    void act(`remove:${file.path}`, () =>
                      desktopApi.personalEnvironmentRemoveFile({
                        projectId,
                        path: file.path,
                      }),
                    )
                  }
                  className="button-ghost button-sm"
                  aria-label={`Remove ${file.path}`}
                >
                  Remove
                </PendingButton>
              </article>
            ))}
          </section>

          <section
            className="flex flex-col gap-2"
            data-testid="remote-environment-setup"
          >
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-fg-faint">
              Setup
            </h3>
            {view?.setup ? (
              <article className="flex items-start gap-3 rounded-xl border border-border p-3">
                <Terminal className="mt-0.5 size-4 shrink-0 text-fg-faint" />
                <div className="min-w-0 flex-1">
                  <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[12px] text-fg">
                    {view.setup.command}
                  </pre>
                  <p className="mt-1 truncate text-xs text-fg-faint">
                    {view.setup.server
                      ? `On the server, sent ${ago(view.setup.server.updatedAt, now)}`
                      : SETUP_NOT_SENT[view.server]}
                  </p>
                </div>
              </article>
            ) : (
              <p className="text-xs leading-5 text-fg-muted">
                No setup command. Add <code className="font-mono">"setup"</code>{" "}
                to the config to install your own tools in each new workspace,
                after the project's setup runs.
              </p>
            )}
          </section>
        </div>

        <footer className="flex items-center gap-2 border-t border-border px-5 py-3.5">
          <p
            className={`min-h-5 min-w-0 flex-1 truncate text-xs leading-5 ${statusIsError ? "text-danger" : "text-fg-faint"}`}
            role={statusIsError ? "alert" : undefined}
            data-testid="remote-environment-status"
          >
            {status}
          </p>
          <PendingButton
            type="button"
            pending={busy === "edit"}
            disabled={busy !== null}
            data-disabled-reason={waitReason}
            onClick={() => void editConfig()}
            className="button-secondary"
          >
            Edit config
          </PendingButton>
          <PendingButton
            type="button"
            pending={busy === "sync" || Boolean(view?.syncing)}
            disabled={busy !== null}
            data-disabled-reason={waitReason}
            onClick={() =>
              void act("sync", () =>
                desktopApi.personalEnvironmentSync(projectId),
              )
            }
            className="button-secondary"
          >
            <RefreshCw className="size-3.5" />
            Send now
          </PendingButton>
          <button type="button" onClick={onClose} className="button-ghost">
            Done
          </button>
        </footer>
      </div>
      <HarnessSignInDialog signIn={harnessSignIn} />
    </Modal>
  );
}

/**
 * One of the member's machines: whether it is online, and a row for each
 * harness they can sign in to there. A sign-in is made with the image of a
 * project Environment that runs on the machine (ADR 0363): the only one
 * without asking, else the one the member chooses here.
 */
function MachineCard({
  machine,
  pending,
  disabled,
  onSignIn,
  onSignOut,
}: {
  machine: RemoteMachine;
  pending: (harness: SignInHarness) => boolean;
  disabled: boolean;
  onSignIn: (harness: SignInHarness, environment: string) => void;
  onSignOut: (harness: SignInHarness) => void;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const environment =
    machine.environments.find((entry) => entry.name === chosen)?.name ??
    machine.environments[0]?.name ??
    null;
  const selectId = useId();
  return (
    <article
      className="flex flex-col rounded-xl border border-border"
      data-testid="remote-machine"
    >
      <header className="flex items-center gap-3 px-3 pt-3 pb-2">
        <Server className="size-4 shrink-0 text-fg-faint" />
        <p className="min-w-0 flex-1 truncate text-[13px] text-fg">
          {machine.name}
        </p>
        <p className="shrink-0 text-xs text-fg-faint">
          {machine.state
            ? REMOTE_MACHINE_STATE_LABELS[machine.state]
            : machine.available
              ? "Online"
              : "Offline"}
        </p>
      </header>
      {machine.environments.length > 1 && (
        <div className="flex items-center gap-3 px-3 pb-2">
          <label htmlFor={selectId} className="text-xs text-fg-muted">
            Sign in with
          </label>
          <select
            id={selectId}
            value={environment ?? ""}
            onChange={(event) => setChosen(event.target.value)}
            data-testid="remote-machine-environment"
            className="field h-7 min-w-0 flex-1 px-2 text-xs text-fg"
          >
            {machine.environments.map((entry) => (
              <option key={entry.name} value={entry.name}>
                {entry.image ? `${entry.name} (${entry.image})` : entry.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {machine.environments.length === 0 && (
        <p className="px-3 pb-2 text-xs leading-5 text-fg-faint">
          No Environment of this project that allows your own sign-in runs on
          this machine.
        </p>
      )}
      {SIGN_IN_HARNESSES.map((harness) => (
        <SignInRow
          key={harness}
          machine={machine}
          harness={harness}
          environment={environment}
          pending={pending(harness)}
          disabled={disabled}
          onSignIn={() => {
            if (environment) onSignIn(harness, environment);
          }}
          onSignOut={() => onSignOut(harness)}
        />
      ))}
    </article>
  );
}

/**
 * One harness on one of the member's machines: whether they are signed in
 * to it there. Signing out asks first, in place.
 */
function SignInRow({
  machine,
  harness,
  environment,
  pending,
  disabled,
  onSignIn,
  onSignOut,
}: {
  machine: RemoteMachine;
  harness: SignInHarness;
  /** The Environment a sign-in here is made with; null when none applies. */
  environment: string | null;
  pending: boolean;
  disabled: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const { name } = SIGN_IN_HARNESS_NAMES[harness];
  const signedIn = machine.signIns[harness] === "signed-in";
  const made = machine.made[harness];
  // A stopped machine starts for a sign-in (ADR 0363).
  const takesSignIn = machineTakesSignIn(machine);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!signedIn) setConfirming(false);
  }, [signedIn]);
  const questionId = useId();
  const rowRef = useRef<HTMLDivElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const refocusAction = useRef(false);
  useEffect(() => {
    // Keyboard focus follows the question in and back out.
    if (confirming) {
      keepButton.current?.focus();
      return;
    }
    if (!refocusAction.current) return;
    refocusAction.current = false;
    rowRef.current
      ?.querySelector<HTMLButtonElement>("[data-row-action]")
      ?.focus();
  }, [confirming]);
  const waitReason = "Wait for the current action to finish";

  return (
    <div
      ref={rowRef}
      className="flex min-h-12 items-center gap-3 border-t border-border px-3 py-2"
      data-testid="remote-machine-sign-in"
      data-harness={harness}
    >
      {confirming ? (
        <>
          <p
            id={questionId}
            className="min-w-0 flex-1 text-[13px] leading-5 text-fg"
          >
            Sign out of {name} on {machine.name}? {name} chats there need you to
            sign in again.
          </p>
          <button
            ref={keepButton}
            type="button"
            disabled={pending}
            data-disabled-reason={waitReason}
            aria-describedby={questionId}
            onClick={() => {
              refocusAction.current = true;
              setConfirming(false);
            }}
            className="button-ghost button-sm"
          >
            Cancel
          </button>
          <PendingButton
            type="button"
            pending={pending}
            disabled={disabled}
            data-disabled-reason={waitReason}
            aria-describedby={questionId}
            onClick={() => {
              refocusAction.current = true;
              onSignOut();
            }}
            className="button-danger button-sm"
          >
            Sign out
          </PendingButton>
        </>
      ) : (
        <>
          <p
            className="min-w-0 flex-1 truncate text-xs text-fg-muted"
            title={made?.image ?? undefined}
          >
            {name} {signedIn ? "signed in" : "not signed in"}
            {signedIn && made ? (
              <span className="text-fg-faint"> with {made.name}</span>
            ) : null}
          </p>
          {signedIn ? (
            <button
              type="button"
              disabled={disabled}
              data-disabled-reason={waitReason}
              data-row-action=""
              onClick={() => setConfirming(true)}
              aria-label={`Sign out of ${name} on ${machine.name}`}
              className="button-ghost button-sm"
            >
              Sign out
            </button>
          ) : (
            <button
              type="button"
              disabled={disabled || !takesSignIn || !environment}
              data-disabled-reason={
                !takesSignIn
                  ? `This machine is ${machine.state ?? "offline"}`
                  : !environment
                    ? "No Environment of this project allows your own sign-in on this machine"
                    : waitReason
              }
              data-row-action=""
              onClick={onSignIn}
              aria-label={`Sign in to ${name} on ${machine.name}`}
              className="button-secondary button-sm"
            >
              Sign in to {name}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function ago(iso: string, now: number): string {
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.round(bytes / 102.4) / 10} KB`;
}
