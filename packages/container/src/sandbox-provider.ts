import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type {
  CreateSandboxOpts,
  DeploymentRuntimeProvider,
  ExecOpts,
  ExecResult,
  GitCloneOpts,
  PreparedDeploymentProvider,
  SandboxCapability,
  SandboxDiskProvider,
  SandboxEgress,
  SandboxFileOpts,
  SandboxHandle,
  SandboxProcessProvider,
  SandboxProvider,
  SandboxSide,
  SandboxStatus,
  SandboxVolumeProvider,
  SupervisorProcessHandle,
  VolumeArchive,
  VolumeTransfer,
} from "@catamorphic/sandbox";
import {
  assertSandboxResources,
  assertSandboxVolumes,
  COMMAND_RETURN_LIMIT,
  commandShellFiles,
  dockerfileImageReference,
  gitCloneFailure,
  gitCloneUrl,
  imageUserHome,
  isAgentProcessId,
  machineSignInHome,
  openTransfer,
  parseCacheVolumeKey,
  pendingSignInHome,
  SANDBOX_CAPABILITIES,
  SANDBOX_VOLUME_KEY_PATTERN,
  type SandboxesByLabel,
  type SandboxLabel,
  SandboxLabelLedger,
  SEPARATE_AGENT_DEFAULT_RESOURCES,
  SEPARATE_COMMANDS_SOCKET,
  SEPARATE_HARNESS,
  StdioDeploymentRuntimeProvider,
  sealTransfer,
  shellSandboxProcesses,
  signInHomePath,
  VolumeUsageLog,
  volumeMountPath,
} from "@catamorphic/sandbox";
import {
  APP_DATA_ENV,
  APP_DATA_MOUNT,
} from "@catamorphic/workflow/project-layout";
import {
  type CommandChannel,
  type CommandSession,
  startCommandChannel,
} from "./command-channel.js";
import { DockerApiError, DockerClient, withTag } from "./docker-client.js";
import {
  type EgressLookup,
  type EgressPolicy,
  type EgressProxy,
  FORWARDER_SOURCE,
  samePolicy,
  startEgressProxy,
} from "./egress-proxy.js";
import {
  type HostPathOf,
  hostPathResolver,
  ownContainerId,
} from "./host-paths.js";
import { ContainerPreparedDeployments } from "./prepared-deployments.js";
import type { ContainerRuntime } from "./support.js";
import { tarArchive } from "./tar.js";

const DEFAULT_IMAGE = "oven/bun";
const DEFAULT_MEMORY_MB = 1024;
const DEFAULT_CPU_MILLIS = 1000;
/** Processes one sandbox may run at once: a fork bomb stays in its sandbox. */
const DEFAULT_PIDS_LIMIT = 4096;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Every sandbox container carries it; its value is always `1`. */
export const SANDBOX_LABEL = "work.sandbox";
/**
 * Which provider made a container or volume: a digest of its state
 * directory, so two providers sharing one daemon (a server and a worker on
 * one machine) never reclaim or remove each other's.
 */
const OWNER_LABEL = "work.sandbox.owner";
/**
 * The bridge network open sandboxes join, created on demand: containers on
 * it cannot reach each other (inter-container traffic is off), so open
 * sandboxes of different people on one machine stay apart (ADR 0204).
 */
export const SANDBOX_NETWORK = "work-sandboxes";
const NETWORK_LABEL = "work.network";
const NO_ICC = "com.docker.network.bridge.enable_icc";
/** Docker's own fallback when the machine names only local resolvers. */
const FALLBACK_NAMESERVERS = ["8.8.8.8", "8.8.4.4"];
/** The sandbox's egress proxy policy, as JSON; absent when it has none. */
const EGRESS_LABEL = "work.sandbox.egress";
/** Present when the sandbox runs its own Docker daemon. */
const CONTAINERS_LABEL = "work.sandbox.containers";
/** Marks Work's own sandbox: no network, no setup (ADR 0334). */
const INTERNAL_LABEL = "work.sandbox.internal";
/** A container that only holds a cache generation while its archive streams. */
const ARCHIVE_LABEL = "work.sandbox.archive";
/** Where that container mounts the generation. */
const ARCHIVE_MOUNT = "/work-cache";
/** The persistent volumes it mounts, comma-separated keys. */
const VOLUMES_LABEL = "work.sandbox.volumes";
/** Names a Docker volume as one of this machine's sandbox volumes. */
export const VOLUME_LABEL = "work.volume";
/**
 * Where each machine sharing a daemon keeps a reference of its own to an
 * image it uses (ADR 0336): an image another machine claims is kept.
 */
const CLAIM_REPOSITORY = "work.local/claims";
/** A claim no machine renewed for this many days is ignored and removed. */
const CLAIM_STALE_DAYS = 7;

/** The day a claim is made on, `yyyymmdd` in UTC. */
function claimDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10).replaceAll("-", "");
}

/** The day a claim reference names, or undefined for one that names none. */
function dayOfClaim(tag: string): string | undefined {
  const day = tag.slice(tag.lastIndexOf("-") + 1);
  return /^\d{8}$/.test(day) ? day : undefined;
}

/** A reference's repository and tag (`latest` when it names none). */
function splitReference(reference: string): [string, string] {
  const tagged = withTag(reference);
  const at = tagged.lastIndexOf(":");
  return [tagged.slice(0, at), tagged.slice(at + 1)];
}
const VOLUME_PREFIX = "work-volume-";
/**
 * The agent container of a sandbox whose commands run apart (ADR 0332)
 * names its pair, the command container, which keeps the sandbox's id.
 */
const AGENT_OF_LABEL = "work.sandbox.agent-of";
/** On a command container whose agent runs apart: what its commands load, as JSON. */
const SEPARATE_LABEL = "work.sandbox.separate";
/** A directory both sides of a sandbox share, named for the sandbox. */
const SHARED_LABEL = "work.shared";
const SHARED_PREFIX = "work-shared-";
/** Where the agent side sees its command socket's folder. */
const COMMANDS_MOUNT = path.posix.dirname(SEPARATE_COMMANDS_SOCKET);
/**
 * On the agent side (ADR 0332) Work's runner and operations run as root
 * and the harness as a user of its own ({@link SEPARATE_HARNESS}), which
 * owns none of the checkout (Git there refuses a repository it does not
 * own), reads no grant or runner state, and writes none of the shim. It
 * edits the checkout through the group both sides share, which every
 * checkout folder passes on (setgid) and every command writes for (umask
 * 002).
 */
const HARNESS_UID = SEPARATE_HARNESS.uid;
const SHARED_GID = SEPARATE_HARNESS.gid;
/** Root's alone on the agent side: grants, the runner and its state. */
const AGENT_SESSION = "/workspace/.work-session";

/**
 * Lays out the agent side for its harness (ADR 0332): the session folder
 * root's alone, the harness's own home and temporary folder, the shim
 * root's (its files written beforehand), and every Git the image has
 * replaced by the shim's, so even a Git named by its absolute path runs
 * where commands run; Git's own helper folders are root's alone. Arguments:
 * the harness's user and group, then the Git shim.
 */
const AGENT_LAYOUT = [
  'u="$1"; g="$2"; shim_git="$3"',
  `mkdir -p ${AGENT_SESSION} && chown 0:0 ${AGENT_SESSION} && chmod 700 ${AGENT_SESSION}`,
  // The harness's folder is root's: it writes its home and temporary
  // folder, and only reads its media and configuration home.
  `mkdir -p ${SEPARATE_HARNESS.home} ${SEPARATE_HARNESS.temporary} ${SEPARATE_HARNESS.media} ${SEPARATE_HARNESS.config}`,
  `chown 0:0 ${path.posix.dirname(SEPARATE_HARNESS.home)} ${SEPARATE_HARNESS.config} && chmod 755 ${path.posix.dirname(SEPARATE_HARNESS.home)} ${SEPARATE_HARNESS.config}`,
  `chown "0:$g" ${SEPARATE_HARNESS.media} && chmod 750 ${SEPARATE_HARNESS.media}`,
  `chown "$u:$g" ${SEPARATE_HARNESS.home} ${SEPARATE_HARNESS.temporary} && chmod 700 ${SEPARATE_HARNESS.home} ${SEPARATE_HARNESS.temporary}`,
  // The shim is root's: the harness reads and runs it, never rewrites it.
  `chown -R 0:0 ${SEPARATE_HARNESS.shim} && chmod -R a+rX,go-w ${SEPARATE_HARNESS.shim} && chmod 755 ${SEPARATE_HARNESS.shim}/bin/bash "$shim_git"`,
  'for d in $(printf %s "$PATH" | tr : " ") /usr/bin /usr/local/bin /bin /usr/sbin /usr/local/sbin; do',
  '  [ -e "$d/git" ] || [ -L "$d/git" ] || continue',
  '  [ "$d/git" = "$shim_git" ] && continue',
  '  rm -f "$d/git" && cp "$shim_git" "$d/git" && chmod 755 "$d/git" || exit 1',
  "done",
  "for d in /usr/lib/git-core /usr/libexec/git-core /usr/local/libexec/git-core; do",
  '  [ -d "$d" ] && chown 0:0 "$d" && chmod 700 "$d"',
  "done",
  "exit 0",
].join("\n");

/**
 * The end of the command side's /etc/profile when it shares the checkout
 * (ADR 0332): what login shells make there stays group-writable.
 */
const SHARED_PROFILE = [
  "grep -qxF '# Work: the checkout is shared with the agent side (ADR 0332).' /etc/profile 2>/dev/null && exit 0",
  "printf '\\n%s\\numask 002\\n' '# Work: the checkout is shared with the agent side (ADR 0332).' >> /etc/profile",
].join("\n");

/**
 * The longest a sandbox stays widened (ADR 0257): the longest setup, 240
 * minutes, and a margin.
 */
const MAX_WIDENING_MS = 245 * 60_000;
/** Where a sandbox sees its proxy's socket and forwarder. */
const PROXY_MOUNT = "/run/work";
const PROXY_PORT = 3128;
/** The most output one of an agent's separated commands sends back (ADR 0332). */
const SEPARATE_COMMAND_OUTPUT_BYTES = 64 * 1024 * 1024;
/**
 * Every tracked command carries its token in its environment, so a root
 * kill reads its group's leader back from `/proc` before it signals.
 */
const TRACKED_TOKEN = "WORK_TRACKED";
/** Process state of tracked commands, inside the sandbox. */
const EXEC_STATE = "/tmp/.work-exec";

/** The same preparation microsandbox runs (git, bash, Bun or Node 20+). */
const DEFAULT_SETUP_COMMAND =
  "{ command -v git && command -v bash && { command -v bun || command -v node; }; } >/dev/null 2>&1 || " +
  "if command -v apt-get >/dev/null 2>&1; then " +
  "apt-get update -qq && apt-get install -y -qq git bash && " +
  "{ command -v bun >/dev/null 2>&1 || command -v node >/dev/null 2>&1 || apt-get install -y -qq nodejs; }; " +
  "elif command -v apk >/dev/null 2>&1; then apk add --no-cache -q git bash && " +
  "{ command -v bun >/dev/null 2>&1 || command -v node >/dev/null 2>&1 || apk add --no-cache -q nodejs; }; " +
  "else echo 'The image has neither git nor a known package manager' >&2; exit 1; fi; " +
  "command -v bun >/dev/null 2>&1 || node -e 'process.exit(Number(process.versions.node.split(\".\")[0]) >= 20 ? 0 : 1)' || " +
  "{ echo 'The agent runner needs Bun, or Node 20 or later, and this image has an older Node: use an image with Bun or Node 20+' >&2; exit 1; }";

/**
 * Runs a command in its own process group and records the group, so a
 * timeout or cancellation stops everything it started. A command that ends
 * normally leaves what it detached running, as on microsandbox: stopping
 * its group then would race with children still on their way into a
 * session of their own (`setsid`), which is how background processes
 * start. Arguments: a token naming the record, the working directory, then
 * the command's argv.
 */
const TRACKED = [
  't="$1"; d="$2"; shift 2',
  `mkdir -p -m 1777 ${EXEC_STATE} 2>/dev/null`,
  'if [ -n "$d" ]; then mkdir -p "$d" 2>/dev/null; cd "$d" || exit 1; fi',
  "exec 3<&0",
  "if command -v setsid >/dev/null 2>&1; then",
  '  setsid "$@" <&3 3<&- &',
  "else",
  "  set -m",
  '  "$@" <&3 3<&- &',
  "fi",
  "p=$!",
  `echo "$p" > "${EXEC_STATE}/$t" 2>/dev/null`,
  'wait "$p"; s=$?',
  `rm -f "${EXEC_STATE}/$t"`,
  'exit "$s"',
].join("\n");

/**
 * A command of the agent's, on the command side (ADR 0332). Arguments: the
 * session files to load (colon-separated), the folder its returned files
 * go in (or empty), then argv. Its input arrives as base64 lines, an empty
 * line ending it, through a pipe a relay fills, so a command that never
 * reads it still ends.
 */
const SEPARATED_COMMAND = [
  'files="$1"; back="$2"; shift 2',
  // bash as the harness asked; an image without it still runs commands.
  'if [ "$1" = bash ] && ! command -v bash >/dev/null 2>&1; then shift; set -- sh "$@"; fi',
  "old_ifs=$IFS; IFS=:",
  'for f in $files; do IFS=$old_ifs; [ -f "$f" ] && . "$f"; IFS=:; done',
  "IFS=$old_ifs",
  '[ -n "$back" ] && mkdir -p "$back" 2>/dev/null',
  'p="/tmp/.work-command-$$"',
  'rm -f "$p"; mkfifo "$p" || { echo "Work could not pass this command its input" >&2; exit 126; }',
  '{ while IFS= read -r l; do [ -n "$l" ] || break; printf %s "$l" | base64 -d 2>/dev/null; done; } > "$p" &',
  "relay=$!",
  '"$@" < "$p"; s=$?',
  'kill "$relay" 2>/dev/null; rm -f "$p"',
  'exit "$s"',
].join("\n");

/** Sends a signal to a tracked command's process group (ADR 0332). */
const SIGNAL_TRACKED = [
  `f="${EXEC_STATE}/$1"`,
  'i=0; while [ ! -s "$f" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done',
  'p=$(cat "$f" 2>/dev/null)',
  // The pid comes from a folder commands can write: signal only the group
  // whose leader carries this command's own token (ADR 0332).
  'case "$p" in ""|*[!0-9]*) exit 0;; esac',
  `tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null | grep -qxF "${TRACKED_TOKEN}=$1" || exit 0`,
  'kill -"$2" -"$p" 2>/dev/null',
  "exit 0",
].join("\n");

/** Returned files (ADR 0332): each regular one, base64, then removed. */
const COLLECT_RETURNS = [
  'for f in "$@"; do',
  '  if [ -f "$f" ] && [ ! -L "$f" ]; then',
  `    printf 'file\\t%s\\t' "$f"; head -c ${COMMAND_RETURN_LIMIT.bytes + 1} "$f" | base64 | tr -d '\\n'; printf '\\n'; rm -f "$f"`,
  "  fi",
  "done",
  "exit 0",
].join("\n");

/** Stops a tracked command's process group (it may not have recorded it yet). */
const KILL_TRACKED = [
  `f="${EXEC_STATE}/$1"`,
  'i=0; while [ ! -s "$f" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done',
  'p=$(cat "$f" 2>/dev/null)',
  // The pid comes from a folder commands can write: signal only the group
  // whose leader carries this command's own token (ADR 0332).
  'case "$p" in ""|*[!0-9]*) exit 0;; esac',
  `tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null | grep -qxF "${TRACKED_TOKEN}=$1" || exit 0`,
  'kill -9 -"$p" 2>/dev/null',
  "exit 0",
].join("\n");

export interface ContainerProviderConfig {
  /**
   * The Docker Engine API; `/var/run/docker.sock` by default. Hosts pass
   * a client for `DOCKER_HOST` (see `dockerEndpoint`).
   */
  docker?: DockerClient;
  /**
   * The runtime every sandbox runs under, as {@link probeContainerSupport}
   * found it: gVisor (`runsc`, isolation `sandbox`) or runc (`process`).
   */
  runtime: ContainerRuntime;
  /**
   * The provider's own state on this machine: egress sockets and volume
   * usage. Its sockets are bind-mounted, so it must be on the machine's
   * disk (or a mount from it) when the worker runs in a container.
   */
  stateDirectory: string;
  /** Image when an Environment names none. Default `oven/bun`. */
  image?: string;
  /** Default limits per sandbox: one core and 1024 MiB. */
  cpuMillis?: number;
  memoryMb?: number;
  /** Processes one sandbox may run at once; 4096 by default. */
  pidsLimit?: number;
  namePrefix?: string;
  /**
   * Shell command run once, as root, in every new sandbox before it is
   * handed over: microsandbox's default (git, bash, Bun or Node). An
   * empty string disables it.
   */
  setupCommand?: string;
  /** Build project Dockerfiles with the daemon (ADR 0176). Default on. */
  imageBuild?: boolean;
  /** Offer nested containers where the runtime supports them. Default on. */
  containers?: boolean;
  /**
   * Under runc, nested Docker needs a privileged container, which the
   * operator must accept explicitly. gVisor needs no such thing. A
   * privileged container can leave its network namespace and reach the
   * machine, so a machine that runs them does not enforce egress policies.
   */
  privilegedContainers?: boolean;
  /**
   * Name servers for sandboxes on the sandbox network. By default those
   * of this process's own `/etc/resolv.conf` that are not local, else
   * Docker's own fallback.
   */
  nameservers?: readonly string[];
  /** Members' own sign-ins on this machine (ADR 0199); see microsandbox. */
  signInRoot?: string;
  /** Host-owned persistent data for a project's deployment runtimes. */
  projectDataDirectory?: (input: {
    projectId: string;
  }) => Promise<string | undefined>;
  /**
   * How mount sources name this process's files on the daemon's machine.
   * Found by inspecting the worker's own container when it runs in one.
   */
  hostPathOf?: HostPathOf;
  /** Name resolution for egress proxies; the system resolver by default. */
  lookup?: EgressLookup;
  /**
   * The most output one of an agent's separated commands sends back
   * (ADR 0332); 64 MiB by default.
   */
  separateCommandOutputBytes?: number;
  /** Machine log lines: refused egress, for example. */
  log?: (line: string) => void;
  /**
   * How the machine reaches the control plane to stream a cache archive
   * (ADR 0360); the runtime's own `fetch` by default.
   */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

/** What the provider knows about one sandbox, rebuilt from its labels. */
interface SandboxRecord {
  proxy?: EgressPolicy;
  containers: boolean;
  /** Work's own sandbox: no network and no setup (ADR 0334). */
  internal?: boolean;
  volumes: string[];
  /** Whether this process saw it running and started what it needs. */
  ready: boolean;
  /**
   * A command container whose agent runs apart (ADR 0332): the session
   * files the agent's commands load.
   */
  separate?: { envFiles: string[] };
  /** An agent container (ADR 0332): the sandbox it is the agent side of. */
  agentOf?: string;
}

/**
 * Sandboxes as OCI containers through the Docker Engine API (ADR 0204):
 * one long-running container per sandbox under gVisor or runc, with the
 * workspace on a Docker volume of its own. It offers images and
 * Dockerfile builds, CPU and memory limits, members' sign-ins, volumes,
 * background processes, egress policy through a proxy on a mounted socket,
 * and nested Docker run by the image's own daemon.
 */
export class ContainerSandboxProvider implements SandboxProvider {
  readonly workspaceRoot = "/workspace";
  readonly isolation: "process" | "sandbox";
  readonly resourceLimits = ["cpuMillis", "memoryMb"] as const;
  readonly capabilities: readonly SandboxCapability[];
  readonly deploymentRuntime: DeploymentRuntimeProvider;
  /**
   * Background processes (ADR 0174) run inside the container in their own
   * session; their output and state live there, so they end with it. In a
   * sandbox that runs commands apart (ADR 0332) a process lives on the side
   * it was started on, which its id names: the runner beside the agent,
   * everything else where commands run.
   */
  readonly processes: SandboxProcessProvider;
  /** Docker volumes named for their keys (ADR 0208). */
  readonly volumes: SandboxVolumeProvider = {
    prune: (args) => this.pruneVolumes(args),
    removeAll: (args) => this.removeAllVolumes(args),
  };
  /**
   * Its state and Docker's data root, and what it leaves there (ADR 0336):
   * images it built or pulled, and the Docker data inside sandboxes with
   * containers.
   */
  readonly disk: Required<SandboxDiskProvider> = {
    paths: () => this.diskPaths(),
    clean: (args) => this.cleanDisk(args),
  };

  /**
   * Prepared deployments (ADR 0365), on a machine whose sandboxes cannot
   * remount a read-only volume: present with `deployments.prepared`.
   */
  readonly preparedDeployments?: PreparedDeploymentProvider;
  private readonly prepared: ContainerPreparedDeployments;

  private readonly docker: DockerClient;
  private readonly config: ContainerProviderConfig;
  private readonly usage: VolumeUsageLog;
  /** When a sandbox was last made from each image this machine used. */
  private readonly imageUsage: VolumeUsageLog;
  /** The images this machine pulled itself, which are its to remove. */
  private readonly pulledImages: VolumeUsageLog;
  private readonly creations: CreationRegistry;
  /** Its creates in flight and the labels it answered `none` for (ADR 0373). */
  private readonly labelled = new SandboxLabelLedger();
  private readonly owner: string;
  private readonly records = new Map<string, SandboxRecord>();
  private readonly proxies = new Map<string, Promise<EgressProxy>>();
  /** Each separated sandbox's command socket (ADR 0332), served by this process. */
  private readonly channels = new Map<string, Promise<CommandChannel>>();
  /** Each sandbox's current widening (ADR 0257), ended when its time is up. */
  private readonly widenings = new Map<
    string,
    { id: string; timer: ReturnType<typeof setTimeout> }
  >();
  /** Widenings each sandbox has seen end, refused should they arrive late. */
  private readonly endedWidenings = new Map<string, string[]>();
  private readonly images = new Map<string, Promise<void>>();
  /** Each image's lock on this machine (ADR 0336). */
  private readonly imageLocks = new Map<string, Promise<void>>();
  /** Each cache's lock on this machine, by family (ADR 0334). */
  private readonly cacheLocks = new Map<string, Promise<void>>();
  private hostPaths: Promise<HostPathOf> | undefined;
  private network: Promise<void> | undefined;
  /** Sandboxes an earlier process left half made, removed once (see {@link reclaim}). */
  private readonly reclaimed: Promise<void>;
  /** Whether egress through a mounted socket can be enforced here. */
  private readonly hostSockets: boolean;
  private readonly nested: boolean;

  constructor(config: ContainerProviderConfig) {
    this.config = config;
    this.docker = config.docker ?? new DockerClient();
    this.usage = new VolumeUsageLog(
      path.join(config.stateDirectory, "volumes.json"),
    );
    this.imageUsage = new VolumeUsageLog(
      path.join(config.stateDirectory, "images.json"),
    );
    this.pulledImages = new VolumeUsageLog(
      path.join(config.stateDirectory, "pulled-images.json"),
    );
    this.creations = new CreationRegistry(
      path.join(config.stateDirectory, "creating.json"),
    );
    this.owner = createHash("sha256")
      .update(path.resolve(config.stateDirectory))
      .digest("hex")
      .slice(0, 16);
    this.prepared = new ContainerPreparedDeployments({
      docker: this.docker,
      owner: { label: OWNER_LABEL, value: this.owner },
      stateDirectory: config.stateDirectory,
      lock: (key) => this.lockCaches([key]),
    });
    const runtime = config.runtime;
    // A privileged runc container's root could remount a read-only volume.
    const readOnlyHolds = !(
      runtime.kind === "runc" && config.privilegedContainers
    );
    if (readOnlyHolds)
      this.preparedDeployments = {
        has: ({ key }) => this.prepared.has(key),
        seal: (args) =>
          this.prepared.seal({
            ...args,
            stop: () => this.stopSandbox(args.sandboxId),
          }),
        remove: ({ deploymentArtifactId }) =>
          this.prepared.remove(deploymentArtifactId),
      };
    this.isolation = runtime.kind === "runsc" ? "sandbox" : "process";
    // A privileged runc container can leave its network namespace.
    this.hostSockets =
      runtime.kind === "runc"
        ? !config.privilegedContainers
        : runtime.hostSockets;
    this.nested =
      (config.containers ?? true) &&
      (runtime.kind === "runsc"
        ? runtime.netRaw
        : Boolean(config.privilegedContainers));
    const commandProcesses = shellSandboxProcesses({
      executeCommand: (sandboxId, command, opts) =>
        this.executeCommand(sandboxId, command, { ...opts, side: "commands" }),
      workspaceRoot: this.workspaceRoot,
    });
    const agentProcesses = shellSandboxProcesses({
      executeCommand: (sandboxId, command, opts) =>
        this.executeCommand(sandboxId, command, { ...opts, side: "agent" }),
      workspaceRoot: this.workspaceRoot,
      side: "agent",
    });
    const owning = (processId: string) =>
      isAgentProcessId(processId) ? agentProcesses : commandProcesses;
    this.processes = {
      startProcess: (args) =>
        (args.side === "agent"
          ? agentProcesses
          : commandProcesses
        ).startProcess(args),
      readProcessOutput: (args) =>
        owning(args.processId).readProcessOutput(args),
      signalProcess: (args) => owning(args.processId).signalProcess(args),
      writeProcessInput: (args) =>
        owning(args.processId).writeProcessInput(args),
      // One side lists everything when both are one container.
      listProcesses: async (args) =>
        (await this.record(args.sandboxId)).separate
          ? [
              ...(await commandProcesses.listProcesses(args)),
              ...(await agentProcesses.listProcesses(args)),
            ]
          : commandProcesses.listProcesses(args),
    };
    this.capabilities = [
      SANDBOX_CAPABILITIES.images,
      ...((config.imageBuild ?? true) ? [SANDBOX_CAPABILITIES.imageBuild] : []),
      // The proxy that enforces a policy switches it too (ADR 0257), and
      // the socket that carries an agent's commands needs the same host
      // sockets and a container that cannot leave its namespace (ADR 0332).
      ...(this.hostSockets
        ? [
            SANDBOX_CAPABILITIES.egressPolicy,
            SANDBOX_CAPABILITIES.setupNetwork,
            SANDBOX_CAPABILITIES.separateCommands,
          ]
        : []),
      ...(this.nested ? [SANDBOX_CAPABILITIES.containers] : []),
      SANDBOX_CAPABILITIES.volumes,
      SANDBOX_CAPABILITIES.sandboxesByLabel,
      // Read-only mounts the sandbox's root cannot remount (ADR 0334). A
      // machine that runs privileged runc containers could, so it offers
      // none, and createSandbox refuses them in such a sandbox anyway.
      ...(readOnlyHolds
        ? [
            SANDBOX_CAPABILITIES.caches,
            SANDBOX_CAPABILITIES.cacheArchives,
            SANDBOX_CAPABILITIES.preparedDeployments,
          ]
        : []),
    ];
    this.deploymentRuntime = new StdioDeploymentRuntimeProvider({
      uploadFiles: (sandboxId, files, basePath) =>
        this.uploadFiles(sandboxId, files, basePath),
      mkdirp: async (sandboxId, directory) => {
        const made = await this.execRunning(sandboxId, {
          cmd: ["mkdir", "-p", directory],
        });
        if (made.exitCode !== 0)
          throw new Error(`mkdir ${directory} failed: ${made.stderr}`);
      },
      openSupervisor: (args) => this.openSupervisor(args),
    });
    this.reclaimed = this.reclaim().catch((error: unknown) =>
      config.log?.(
        `Removing sandboxes an earlier worker left half made failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }

  /**
   * Remove sandboxes whose creation never finished: the process creating
   * them died before handing them over, so nothing will ever destroy them
   * and they would hold their volumes forever. Their anonymous volumes
   * (workspace, temporary volumes) go with them.
   */
  private async reclaim(): Promise<void> {
    for (const id of this.creations.abandoned()) {
      await this.removePair(id);
      this.creations.end(id);
      this.config.log?.(`Removed sandbox ${id}, left half made`);
    }
    // A holder an earlier process left while it streamed an archive (ADR
    // 0360) keeps its cache generation from being retired.
    for (const container of await this.docker.listContainers({
      label: [`${ARCHIVE_LABEL}=1`, `${OWNER_LABEL}=${this.owner}`],
    }))
      if (typeof container.Id === "string")
        await this.docker.removeContainer(container.Id).catch(() => {});
  }

  /**
   * Stream a cache generation out as a tar archive (ADR 0360), PUT to `to`
   * as Docker reads it. A container that never starts holds the generation
   * read only while it streams, so nothing retires or prunes it meanwhile;
   * the cache's lock is held only while that holder is made.
   */
  async saveVolume(args: {
    key: string;
    to: VolumeTransfer;
  }): Promise<VolumeArchive> {
    return this.withArchiveHolder(
      { key: args.key, write: false },
      async (id) => {
        const counted = countingArchive(
          await this.docker.getArchive({
            container: id,
            path: `${ARCHIVE_MOUNT}/.`,
          }),
        );
        const response = await this.fetch(args.to.url, {
          method: "PUT",
          headers: { ...args.to.headers, "content-type": "application/x-tar" },
          // Sealed with the transfer's own key (ADR 0375).
          body: streamOf(
            sealTransfer({
              key: args.to.key,
              transferId: args.to.id,
              direction: "upload",
              plaintext: counted.stream,
            }),
          ),
          duplex: "half",
        });
        const said = await response.text().catch(() => "");
        if (!response.ok)
          throw new Error(
            `The control plane answered ${response.status} to a cache archive: ${said.slice(0, 500)}`,
          );
        return counted.result();
      },
    );
  }

  /**
   * Fill a new cache generation from a tar archive (ADR 0360), extracted
   * as it arrives from `from`. The generation is made here when the
   * machine does not have it, as a fill's sandbox would make it, and must
   * hold nothing: what a restore writes is checked by its caller, which
   * empties it when the bytes are not the ones it expected.
   */
  async restoreVolume(args: {
    key: string;
    from: VolumeTransfer;
  }): Promise<VolumeArchive> {
    return this.withArchiveHolder(
      { key: args.key, write: true },
      async (id) => {
        const response = await this.fetch(args.from.url, {
          headers: { ...args.from.headers },
        });
        if (!response.ok || !response.body) {
          const said = await response.text().catch(() => "");
          throw new Error(
            response.status === 404
              ? "The store has no archive of this cache"
              : `The control plane answered ${response.status} for a cache archive: ${said.slice(0, 500)}`,
          );
        }
        const counted = countingArchive(
          openTransfer({
            key: args.from.key,
            transferId: args.from.id,
            direction: "download",
            sealed: chunksOf(response.body),
          }),
        );
        await this.docker.putArchive({
          container: id,
          path: ARCHIVE_MOUNT,
          archive: counted.stream,
        });
        return counted.result();
      },
    );
  }

  /**
   * A container that never starts, mounting one cache generation at
   * {@link ARCHIVE_MOUNT} for Docker to archive or extract: no network, no
   * command of anyone's. Made under the cache's lock and removed when
   * `run` ends.
   */
  private async withArchiveHolder<T>(
    args: { key: string; write: boolean },
    run: (container: string) => Promise<T>,
  ): Promise<T> {
    const family = parseCacheVolumeKey(args.key)?.family;
    if (!family)
      throw new Error(
        "Only a cache generation is archived; this is another volume",
      );
    await this.reclaimed;
    const image = await this.imageFor({});
    const name = `${VOLUME_PREFIX}${args.key}`;
    const labels = [
      `${VOLUME_LABEL}=${args.key}`,
      `${OWNER_LABEL}=${this.owner}`,
    ];
    const release = await this.lockCaches([family]);
    let container: string;
    try {
      const existing = await this.docker.listVolumes({ label: labels });
      if (!args.write && existing.length === 0)
        throw new Error("This machine no longer has that cache generation");
      if (args.write)
        await this.docker.createVolume({
          name,
          labels: { [VOLUME_LABEL]: args.key, [OWNER_LABEL]: this.owner },
        });
      this.usage.touch([args.key]);
      container = await this.docker.createContainer({
        name: `${this.config.namePrefix ?? "work"}-archive-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        body: {
          Image: image,
          Cmd: ["true"],
          NetworkDisabled: true,
          Labels: { [ARCHIVE_LABEL]: "1", [OWNER_LABEL]: this.owner },
          HostConfig: {
            NetworkMode: "none",
            Mounts: [
              {
                Type: "volume",
                Source: name,
                Target: ARCHIVE_MOUNT,
                ReadOnly: !args.write,
              },
            ],
          },
        },
      });
    } finally {
      release();
    }
    try {
      return await run(container);
    } finally {
      await this.docker.removeContainer(container).catch(() => {});
    }
  }

  private fetch(input: string, init: RequestInit): Promise<Response> {
    return (this.config.fetch ?? fetch)(input, init);
  }

  async createSandbox(opts: CreateSandboxOpts): Promise<SandboxHandle> {
    // Begun before anything is made, an image build included (ADR 0373):
    // a label answered `none` refuses it, and while it runs its labels
    // answer `creating`.
    const end = this.labelled.begin({ labels: opts.labels });
    try {
      return await this.makeSandbox(opts);
    } finally {
      end();
    }
  }

  /**
   * The sandboxes carrying a label, and whether a create with it runs here
   * (ADR 0373), from their containers' labels. A companion agent container
   * carries its sandbox's labels too; only sandboxes are named. Read after
   * the sandboxes an earlier process left half made are removed.
   */
  sandboxesByLabel(label: SandboxLabel): Promise<SandboxesByLabel> {
    return this.labelled.answer({
      label,
      find: async ({ key, value }) => {
        await this.reclaimed;
        const found = await this.docker.listContainers({
          label: [
            `${SANDBOX_LABEL}=1`,
            `${OWNER_LABEL}=${this.owner}`,
            `${key}=${value}`,
          ],
        });
        return found.flatMap((container) => {
          const names = container.Names;
          const name = Array.isArray(names)
            ? String(names[0] ?? "").replace(/^\//, "")
            : "";
          return name ? [name] : [];
        });
      },
    });
  }

  private async makeSandbox(opts: CreateSandboxOpts): Promise<SandboxHandle> {
    if (opts.resources?.storageMb !== undefined)
      throw new Error(
        "The container backend cannot limit a sandbox's disk ('storageMb'); place the Environment on a machine that does, or remove the limit",
      );
    assertSandboxResources(opts.resources, this.resourceLimits);
    if (opts.containers && !this.nested)
      throw new Error(
        this.config.runtime.kind === "runsc"
          ? "This machine's gVisor runtime has no --net-raw, so its sandboxes cannot run containers"
          : "This machine runs containers in sandboxes only when its operator accepts privileged containers (WORK_CONTAINER_PRIVILEGED=1)",
      );
    // Work's own sandbox, for its own commands alone (ADR 0334): no network
    // of any kind, no setup, nothing an Environment asks for.
    const internal = opts.internal === true;
    if (
      internal &&
      (opts.egress ||
        opts.containers ||
        opts.signIns?.length ||
        opts.signInLogin ||
        opts.separateCommands)
    )
      throw new Error(
        "A sandbox Work makes for its own commands takes no egress, containers, sign-ins or separated commands",
      );
    const restricted = opts.egress?.mode === "allowlist";
    if (restricted && !this.hostSockets)
      throw new Error(
        this.config.runtime.kind === "runsc"
          ? "This machine's gVisor runtime cannot open host sockets (--host-uds=open), so it cannot enforce an egress policy"
          : "This machine runs privileged containers, which can leave their network, so it cannot enforce an egress policy",
      );
    assertSandboxVolumes(opts.volumes);
    const privileged =
      Boolean(opts.containers) && this.config.runtime.kind === "runc";
    // A privileged container's root can remount anything writable.
    if (privileged && opts.volumes?.some((volume) => volume.readOnly))
      throw new Error(
        "This machine runs containers in sandboxes as privileged runc containers, which could remount a read-only cache writable; run gVisor (runsc) to give such an Environment caches",
      );
    if (opts.preparedDeployment && !this.preparedDeployments)
      throw new Error(
        "This machine runs privileged runc containers, which could remount a prepared deployment writable; it installs each run's deployment in the run's own sandbox",
      );
    const signIns = this.signInMounts(opts);
    await this.reclaimed;
    const image = await this.imageFor(opts);
    const inspected = await this.docker.inspectImage(image);
    const imageConfig = objectField(inspected, "Config");
    const user = typeof imageConfig.User === "string" ? imageConfig.User : "";
    const home = imageUserHome({ user, env: stringList(imageConfig.Env) });
    // Each cache's generations are checked, mounted and retired one
    // sandbox at a time on this machine (ADR 0334): a generation found here
    // cannot be removed before the container holding it exists.
    const releaseCaches = await this.lockCaches([
      ...(opts.volumes ?? []).flatMap(
        (volume) => parseCacheVolumeKey(volume.key)?.family ?? [],
      ),
      // A prepared deployment likewise (ADR 0365): found and mounted
      // before cleanup may remove it.
      ...(opts.preparedDeployment ? [opts.preparedDeployment.key] : []),
    ]);
    // A cache generation this machine no longer has (pruned, or the
    // machine was reset) is not mounted, never created: an empty one would
    // read as a cache. Only a fill, which mounts it writable, makes one.
    // The handle reports it, so the control plane fills the machine again.
    const absent = new Set<string>();
    try {
      for (const volume of opts.volumes ?? [])
        if (
          volume.readOnly &&
          (
            await this.docker.listVolumes({
              label: [
                `${VOLUME_LABEL}=${volume.key}`,
                `${OWNER_LABEL}=${this.owner}`,
              ],
            })
          ).length === 0
        )
          absent.add(volume.key);
      const volumes = (opts.volumes ?? [])
        .filter((volume) => !absent.has(volume.key))
        .map((volume) => ({
          ...volume,
          target: volumeMountPath({ path: volume.path, home }),
        }));
      // `~/x` and `/root/x` are one place once the home is known.
      assertSandboxVolumes(
        volumes.map((volume) => ({ ...volume, path: volume.target })),
      );
      // By the image's id: a tag may move between two sandboxes.
      const preparedMount = opts.preparedDeployment
        ? await this.prepared.mountFor(opts.preparedDeployment, {
            image: typeof inspected?.Id === "string" ? inspected.Id : image,
          })
        : undefined;
      const separate = this.separateOf(opts);
      const hostPathOf = await this.hostPathOf();
      if (!restricted && !internal) await this.ensureNetwork();
      const id = `${this.config.namePrefix ?? "work"}-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      // Nested containers under gVisor have no route but the proxy, so an
      // open sandbox that runs containers gets one that admits anything.
      const proxy: EgressPolicy | undefined =
        opts.egress?.mode === "allowlist"
          ? { allow: opts.egress.allow }
          : opts.containers &&
              this.config.runtime.kind === "runsc" &&
              this.hostSockets
            ? { any: true }
            : undefined;
      // The agent side runs no containers: only a restricted policy needs
      // its own proxy there.
      const agentProxy: EgressPolicy | undefined =
        opts.egress?.mode === "allowlist"
          ? { allow: opts.egress.allow }
          : undefined;
      const persistent = volumes.filter((volume) => !volume.temporary);
      for (const volume of persistent)
        await this.docker.createVolume({
          name: `${VOLUME_PREFIX}${volume.key}`,
          labels: { [VOLUME_LABEL]: volume.key, [OWNER_LABEL]: this.owner },
        });
      this.usage.touch(persistent.map((volume) => volume.key));
      const dataDirectory =
        opts.labels?.purpose === "deployment-runtime" && opts.labels.projectId
          ? await this.config.projectDataDirectory?.({
              projectId: opts.labels.projectId,
            })
          : undefined;
      const env: Record<string, string> = {
        ...opts.envVars,
        ...(dataDirectory ? { [APP_DATA_ENV]: APP_DATA_MOUNT } : {}),
        ...(restricted ? PROXY_ENV : {}),
      };
      // What both sides of a sandbox that runs commands apart share: each
      // directory one volume of its own (ADR 0332), removed with the sandbox.
      const shared = (separate?.shared ?? []).map((target, index) => ({
        Type: "volume",
        Source: `${SHARED_PREFIX}${id}-${index}`,
        Target: target,
      }));
      const signInMounts = signIns.map((signIn) => ({
        Type: "bind",
        Source: hostPathOf(signIn.host),
        Target: signIn.guest,
      }));
      const resolverMounts =
        restricted || internal
          ? []
          : [
              // The sandbox network's own resolver may not answer inside
              // gVisor; sandboxes ask the machine's name servers, as on
              // Docker's bridge.
              {
                Type: "bind",
                Source: hostPathOf(this.resolvConf()),
                Target: "/etc/resolv.conf",
                ReadOnly: true,
              },
            ];
      const proxyMount = (name: string) => ({
        Type: "bind",
        Source: hostPathOf(this.egressDirectory(name)),
        Target: PROXY_MOUNT,
        ReadOnly: true,
      });
      const mounts: unknown[] = [
        // The workspace is a volume of the container's own, removed with it:
        // gVisor's root filesystem does not survive a restart.
        { Type: "volume", Target: this.workspaceRoot },
        ...shared,
        ...volumes.map((volume) => ({
          Type: "volume",
          Target: volume.target,
          ...(volume.temporary
            ? {}
            : { Source: `${VOLUME_PREFIX}${volume.key}` }),
          ...(volume.readOnly ? { ReadOnly: true } : {}),
        })),
        // A member's sign-in is the harness's, which runs beside the agent.
        ...(separate ? [] : signInMounts),
        ...(dataDirectory
          ? [
              {
                Type: "bind",
                Source: hostPathOf(dataDirectory),
                Target: APP_DATA_MOUNT,
              },
            ]
          : []),
        ...(proxy ? [proxyMount(id)] : []),
        ...resolverMounts,
        ...(preparedMount?.mount ? [preparedMount.mount] : []),
      ];
      const cpuMillis =
        opts.resources?.cpuMillis ??
        this.config.cpuMillis ??
        DEFAULT_CPU_MILLIS;
      const memoryMb =
        opts.resources?.memoryMb ?? this.config.memoryMb ?? DEFAULT_MEMORY_MB;
      const runtime = this.config.runtime;
      const limitsOf = (cpu: number, memory: number) => ({
        ...(runtime.name ? { Runtime: runtime.name } : {}),
        Init: true,
        NanoCpus: cpu * 1_000_000,
        Memory: memory * 1024 * 1024,
        MemorySwap: memory * 1024 * 1024,
        PidsLimit: this.config.pidsLimit ?? DEFAULT_PIDS_LIMIT,
        NetworkMode: restricted || internal ? "none" : SANDBOX_NETWORK,
      });
      // The command side runs the change's tests and services: the
      // Environment's limits. The agent side runs the harness: its own
      // share, which the Allocation reserves on top (ADR 0332).
      const limits = limitsOf(cpuMillis, memoryMb);
      const agentLimits = limitsOf(
        separate?.agentResources?.cpuMillis ??
          SEPARATE_AGENT_DEFAULT_RESOURCES.cpuMillis,
        separate?.agentResources?.memoryMb ??
          SEPARATE_AGENT_DEFAULT_RESOURCES.memoryMb,
      );
      const labels: Record<string, string> = {
        ...opts.labels,
        [SANDBOX_LABEL]: "1",
        [OWNER_LABEL]: this.owner,
        ...(proxy ? { [EGRESS_LABEL]: JSON.stringify(proxy) } : {}),
        ...(opts.containers ? { [CONTAINERS_LABEL]: "1" } : {}),
        ...(internal ? { [INTERNAL_LABEL]: "1" } : {}),
        ...(persistent.length > 0
          ? {
              [VOLUMES_LABEL]: persistent.map((volume) => volume.key).join(","),
            }
          : {}),
        ...(separate
          ? {
              [SEPARATE_LABEL]: JSON.stringify({
                envFiles: separate.envFiles ?? [],
              }),
            }
          : {}),
      };
      const record: SandboxRecord = {
        ...(proxy ? { proxy } : {}),
        containers: Boolean(opts.containers),
        ...(internal ? { internal: true } : {}),
        volumes: persistent.map((volume) => volume.key),
        ready: false,
        ...(separate
          ? { separate: { envFiles: [...(separate.envFiles ?? [])] } }
          : {}),
      };
      const agent = agentName(id);
      // Recorded before the container exists: a process that dies before it
      // hands the sandbox over leaves a record the next one reclaims.
      this.creations.begin(id);
      // The volume a preparing sandbox fills is this sandbox's from here,
      // where everything that fails ends in its destruction, which
      // removes the volume (ADR 0365). Still under its copy's lock, and
      // before its container exists.
      preparedMount?.preparing(id);
      try {
        if (proxy) await this.ensureProxy(id, proxy);
        for (const volume of shared)
          await this.docker.createVolume({
            name: volume.Source,
            labels: { [SHARED_LABEL]: id, [OWNER_LABEL]: this.owner },
          });
        await this.docker.createContainer({
          name: id,
          body: {
            Image: image,
            // The sandbox stays up until stopped; tini reaps what commands
            // leave behind and forwards the stop signal.
            Entrypoint: ["sleep"],
            Cmd: ["infinity"],
            WorkingDir: this.workspaceRoot,
            Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
            Labels: labels,
            HostConfig: {
              ...limits,
              Mounts: mounts,
              // Writes what the agent side made, through the shared group.
              ...(separate ? { GroupAdd: [String(SHARED_GID)] } : {}),
              ...(opts.containers
                ? runtime.kind === "runsc"
                  ? { CapAdd: ["ALL"] }
                  : privileged
                    ? { Privileged: true }
                    : {}
                : {}),
            },
          },
        });
        // Created: Docker now keeps its volumes, so others may retire.
        releaseCaches();
        this.records.set(id, record);
        if (separate) {
          // The agent's side (ADR 0332): the harness, its grants and state,
          // the checkout it shares, and the command socket, nothing else.
          if (agentProxy) await this.ensureProxy(agent, agentProxy);
          await this.ensureChannel(id);
          await this.docker.createContainer({
            name: agent,
            body: {
              Image: image,
              Entrypoint: ["sleep"],
              Cmd: ["infinity"],
              WorkingDir: this.workspaceRoot,
              // Work's runner as root; the harness as its own user (see
              // HARNESS_UID), whatever the image's own user is.
              User: "0:0",
              Env: Object.entries({
                ...opts.envVars,
                ...(restricted ? PROXY_ENV : {}),
              }).map(([name, value]) => `${name}=${value}`),
              Labels: {
                ...opts.labels,
                [AGENT_OF_LABEL]: id,
                [OWNER_LABEL]: this.owner,
                ...(agentProxy
                  ? { [EGRESS_LABEL]: JSON.stringify(agentProxy) }
                  : {}),
              },
              HostConfig: {
                ...agentLimits,
                // No program raises the harness: a setuid copy the command
                // side's root leaves in the checkout runs as the harness.
                SecurityOpt: ["no-new-privileges:true"],
                Mounts: [
                  { Type: "volume", Target: this.workspaceRoot },
                  ...shared,
                  ...signInMounts,
                  ...(agentProxy ? [proxyMount(agent)] : []),
                  ...resolverMounts,
                  {
                    Type: "bind",
                    Source: hostPathOf(this.channelDirectory(id)),
                    Target: COMMANDS_MOUNT,
                    ReadOnly: true,
                  },
                ],
              },
            },
          });
          this.records.set(agent, {
            ...(agentProxy ? { proxy: agentProxy } : {}),
            containers: false,
            volumes: [],
            ready: false,
            agentOf: id,
          });
        }
        await this.docker.startContainer(id);
        await this.prepare({ id, record, fresh: true });
        if (separate) {
          const agentRecord = await this.record(agent);
          await this.docker.startContainer(agent);
          await this.prepare({ id: agent, record: agentRecord, fresh: true });
        }
      } catch (error) {
        releaseCaches();
        // One that cannot be removed now stays recorded, for reclaiming.
        await this.destroySandbox(id).catch(() => {});
        throw error;
      }
      this.creations.end(id);
      await this.retireCacheGenerations(volumes);
      return {
        id,
        providerId: id,
        sandboxType: "execution",
        status: "started",
        ...(absent.size > 0 ? { skippedVolumes: [...absent] } : {}),
        ...(preparedMount?.status
          ? { preparedDeployment: preparedMount.status }
          : {}),
      };
    } finally {
      releaseCaches();
    }
  }

  /**
   * Hold each named cache's lock (ADR 0334), in one order so two sandboxes
   * never wait on each other. Answers the release, safe to call twice.
   */
  private async lockCaches(families: readonly string[]): Promise<() => void> {
    const releases: Array<() => void> = [];
    for (const family of [...new Set(families)].sort()) {
      const previous = this.cacheLocks.get(family) ?? Promise.resolve();
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const chained = previous.then(() => held);
      this.cacheLocks.set(family, chained);
      await previous;
      releases.push(() => {
        release();
        if (this.cacheLocks.get(family) === chained)
          this.cacheLocks.delete(family);
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const release of releases.reverse()) release();
    };
  }

  /**
   * Remove the generations of a cache the control plane named as neither
   * published nor being filled (ADR 0334), under that cache's lock, once
   * no sandbox mounts them: Docker keeps one a sandbox still mounts, even a
   * stopped one. Never a key of another cache, nor one this sandbox mounts.
   */
  private async retireCacheGenerations(
    volumes: ReadonlyArray<{ key: string; retire?: readonly string[] }>,
  ): Promise<void> {
    const mounted = new Set(volumes.map((volume) => volume.key));
    const removed: string[] = [];
    for (const volume of volumes) {
      const family = parseCacheVolumeKey(volume.key)?.family;
      if (!family || !volume.retire?.length) continue;
      const release = await this.lockCaches([family]);
      try {
        for (const key of volume.retire) {
          if (mounted.has(key) || parseCacheVolumeKey(key)?.family !== family)
            continue;
          if (
            await this.docker
              .removeVolume(`${VOLUME_PREFIX}${key}`)
              .catch(() => false)
          )
            removed.push(key);
        }
      } finally {
        release();
      }
    }
    this.usage.forget(removed);
  }

  /**
   * The network open sandboxes join (see {@link SANDBOX_NETWORK}), made
   * once. One by that name without inter-container traffic off is refused
   * rather than used.
   */
  private ensureNetwork(): Promise<void> {
    this.network ??= (async () => {
      const existing =
        (await this.docker.inspectNetwork(SANDBOX_NETWORK)) ??
        (await this.docker
          .createNetwork({
            name: SANDBOX_NETWORK,
            labels: { [NETWORK_LABEL]: "1" },
            options: { [NO_ICC]: "false" },
          })
          .then(() => this.docker.inspectNetwork(SANDBOX_NETWORK)));
      if (objectField(existing, "Options")[NO_ICC] !== "false")
        throw new Error(
          `The Docker network ${SANDBOX_NETWORK} lets its containers reach each other; remove it (docker network rm ${SANDBOX_NETWORK}) and Work makes it again with that traffic off`,
        );
    })().catch((error: unknown) => {
      this.network = undefined;
      throw error;
    });
    return this.network;
  }

  /**
   * The resolver configuration open sandboxes read: the machine's name
   * servers that are not local (a stub resolver on loopback, such as
   * systemd-resolved's, answers nowhere else, so its upstream file is read
   * next), or Docker's own fallback.
   */
  private resolvConf(): string {
    const file = path.join(this.config.stateDirectory, "resolv.conf");
    const nameservers =
      this.config.nameservers ??
      ["/etc/resolv.conf", "/run/systemd/resolve/resolv.conf"]
        .map(remoteNameservers)
        .find((found) => found.length > 0) ??
      FALLBACK_NAMESERVERS;
    const content = `${nameservers.map((server) => `nameserver ${server}`).join("\n")}\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.readFileSync(file, { encoding: "utf8", flag: "a+" }) !== content)
      fs.writeFileSync(file, content, { mode: 0o644 });
    return file;
  }

  /**
   * Start a stopped sandbox and what does not survive a stop. One still
   * running (this process restarted, the sandbox did not) only gets its
   * proxy served again. A sandbox whose commands run apart (ADR 0332)
   * starts both its sides and serves its command socket.
   */
  async startSandbox(sandboxId: string): Promise<void> {
    const record = await this.record(sandboxId);
    // An agent side starts with its pair.
    if (record.agentOf) return this.startSandbox(record.agentOf);
    await this.startContainer(sandboxId, record);
    if (record.separate) {
      await this.ensureChannel(sandboxId);
      const agent = agentName(sandboxId);
      await this.startContainer(agent, await this.record(agent));
    }
  }

  private async startContainer(
    name: string,
    record: SandboxRecord,
  ): Promise<void> {
    const proxy = record.proxy
      ? await this.ensureProxy(name, record.proxy)
      : undefined;
    const inspected = await this.docker.inspectContainer(name);
    if (!inspected) throw new Error(`Sandbox '${name}' does not exist`);
    if (objectField(inspected, "State").Running !== true) {
      // A sandbox that starts again starts with its own policy (ADR 0257),
      // whatever it was widened to before it stopped.
      this.endWidening(name);
      if (proxy && record.proxy && !samePolicy(proxy.policy, record.proxy))
        proxy.setPolicy(record.proxy);
      await this.docker.startContainer(name);
      await this.prepare({ id: name, record, fresh: false });
    }
    record.ready = true;
    this.usage.touch(record.volumes);
  }

  async stopSandbox(sandboxId: string): Promise<void> {
    // Read from the container's labels, so a process that restarted still
    // stops the pair (ADR 0332).
    const record = await this.record(sandboxId).catch(() => undefined);
    if (record?.agentOf) return this.stopSandbox(record.agentOf);
    for (const name of [sandboxId, agentName(sandboxId)]) {
      const known = this.records.get(name);
      if (known) known.ready = false;
    }
    this.endWidening(sandboxId);
    await this.closeChannel(sandboxId);
    for (const name of [sandboxId, agentName(sandboxId)]) {
      await this.docker.stopContainer(name, 5).catch((error: unknown) => {
        if (!(error instanceof DockerApiError && error.status === 404))
          throw error;
      });
      await this.closeProxy(name);
    }
    await this.deploymentRuntime.releaseSandbox?.({ sandboxId });
  }

  /**
   * Widen a restricted sandbox's proxy to another allowlist for one setup
   * (ADR 0257), closing every connection through it. This process narrows
   * it again at `until` (at most 245 minutes ahead) by itself. The widening
   * lives in this process's memory only: the container's label keeps the
   * policy it was created with, so a sandbox started again, or one this
   * process finds after a restart, has that one. Nested containers reach
   * out through the same proxy.
   */
  async widenEgress(args: {
    sandboxId: string;
    egress: SandboxEgress;
    id: string;
    until: string;
  }): Promise<void> {
    const { sandboxId, egress, id } = args;
    const ended = () => this.endedWidenings.get(sandboxId)?.includes(id);
    if (ended()) throw new Error("This widening already ended");
    const until = Date.parse(args.until);
    if (!Number.isFinite(until) || until <= Date.now())
      throw new Error("This widening's time has passed");
    const record = await this.record(sandboxId);
    if (!record.proxy || !("allow" in record.proxy))
      throw new Error(
        "This sandbox was created with open egress, so its network cannot be widened",
      );
    if (egress.mode !== "allowlist")
      throw new Error(
        "A sandbox created with an egress policy widens only to another allowlist",
      );
    await this.ready(sandboxId);
    const proxy = await this.ensureProxy(sandboxId, record.proxy);
    // A narrowing may have arrived while this waited: it wins.
    if (ended()) throw new Error("This widening already ended");
    const current = this.widenings.get(sandboxId);
    if (current && current.id !== id)
      throw new Error("Another setup has this sandbox's network widened");
    if (current) clearTimeout(current.timer);
    const timer = setTimeout(
      () =>
        void this.narrowEgress({ sandboxId, id }).catch((error: unknown) =>
          this.config.log?.(
            `Sandbox ${sandboxId}: narrowing its network when its widening ran out failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        ),
      Math.min(until - Date.now(), MAX_WIDENING_MS),
    );
    timer.unref?.();
    this.widenings.set(sandboxId, { id, timer });
    const policy: EgressPolicy = { allow: egress.allow };
    if (!samePolicy(proxy.policy, policy)) proxy.setPolicy(policy);
  }

  /**
   * Return a sandbox's proxy to the policy on its label, closing every
   * connection through it, and remember `id` as ended (ADR 0257). A proxy
   * this process does not serve starts with that policy anyway.
   */
  async narrowEgress(args: { sandboxId: string; id: string }): Promise<void> {
    const { sandboxId, id } = args;
    const ended = this.endedWidenings.get(sandboxId) ?? [];
    this.endedWidenings.set(sandboxId, [...ended.slice(-63), id]);
    this.endWidening(sandboxId);
    const proxy = await this.proxies.get(sandboxId)?.catch(() => undefined);
    if (!proxy) return;
    const record = await this.record(sandboxId);
    if (record.proxy && !samePolicy(proxy.policy, record.proxy))
      proxy.setPolicy(record.proxy);
  }

  /** Forget a sandbox's widening and its timer; its proxy is the caller's. */
  private endWidening(sandboxId: string): void {
    const current = this.widenings.get(sandboxId);
    if (current) clearTimeout(current.timer);
    this.widenings.delete(sandboxId);
  }

  /** Remove the container and its temporary volumes; a missing one is gone already. */
  async destroySandbox(sandboxId: string): Promise<void> {
    const pair = (await this.record(sandboxId).catch(() => undefined))?.agentOf;
    if (pair) return this.destroySandbox(pair);
    this.endedWidenings.delete(sandboxId);
    await this.removePair(sandboxId);
    // The volume it was preparing, unless sealed (ADR 0365).
    await this.prepared.released(sandboxId);
    this.creations.end(sandboxId);
    await this.deploymentRuntime.releaseSandbox?.({ sandboxId });
  }

  /**
   * Remove a sandbox's containers (its agent side too, ADR 0332), what
   * serves them, and the directories they shared.
   */
  private async removePair(sandboxId: string): Promise<void> {
    this.endWidening(sandboxId);
    await this.closeChannel(sandboxId);
    for (const name of [sandboxId, agentName(sandboxId)]) {
      this.records.delete(name);
      await this.docker.removeContainer(name);
      await this.closeProxy(name);
      fs.rmSync(this.egressDirectory(name), { recursive: true, force: true });
    }
    fs.rmSync(this.channelDirectory(sandboxId), {
      recursive: true,
      force: true,
    });
    for (const volume of await this.docker.listVolumes({
      label: [`${SHARED_LABEL}=${sandboxId}`, `${OWNER_LABEL}=${this.owner}`],
    }))
      await this.docker.removeVolume(String(volume.Name));
  }

  async getSandboxStatus(sandboxId: string): Promise<SandboxStatus> {
    const record = await this.record(sandboxId);
    if (record.agentOf) return this.getSandboxStatus(record.agentOf);
    const status = await this.containerStatus(sandboxId);
    if (!record.separate || status !== "started") return status;
    // Both sides run, or the sandbox is stopped and starts whole again.
    const agent = await this.containerStatus(agentName(sandboxId)).catch(
      () => "error" as const,
    );
    return agent === "started"
      ? status
      : agent === "error"
        ? "error"
        : "stopped";
  }

  private async containerStatus(sandboxId: string): Promise<SandboxStatus> {
    const inspected = await this.docker.inspectContainer(sandboxId);
    if (!inspected) throw new Error(`Sandbox '${sandboxId}' does not exist`);
    const state = objectField(inspected, "State");
    switch (state.Status) {
      case "running":
        return "started";
      case "restarting":
        return "creating";
      case "created":
      case "paused":
      case "exited":
        return "stopped";
      default:
        return "error";
    }
  }

  async executeCommand(
    sandboxId: string,
    command: string,
    opts?: ExecOpts,
  ): Promise<ExecResult> {
    const target = await this.sideContainer(sandboxId, opts?.side);
    const output = await this.tracked(target, {
      // bash as on microsandbox; an image without it still runs commands.
      argv: [
        "sh",
        "-c",
        'command -v bash >/dev/null 2>&1 && exec bash -lc "$1"; exec sh -lc "$1"',
        "work-shell",
        command,
      ],
      cwd: opts?.cwd ?? this.workspaceRoot,
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.timeout ? { timeoutSeconds: opts.timeout } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    const result =
      output.stderr.length > 0
        ? `${output.stdout}${output.stdout ? "\n" : ""}${output.stderr}`
        : output.stdout;
    if (output.ended === "timeout")
      return {
        exitCode: 124,
        result: `${result}\n[container] command timed out after ${opts?.timeout}s`,
      };
    if (output.ended === "cancelled")
      return {
        exitCode: 130,
        result: `${result}\n[container] command was cancelled`,
      };
    if (output.exitCode !== 0) {
      const died = await this.diedUnder(target, output.stderr);
      if (died)
        return {
          exitCode: 137,
          result: `${result}\n[container] the sandbox ${died.outOfMemory ? "ran out of memory" : "stopped"}, which ended every process in it; the next command starts it again`,
        };
    }
    return { exitCode: output.exitCode, result };
  }

  /**
   * Whether a failed command's sandbox stopped under it. Under gVisor the
   * kernel kills a sandbox past its memory limit whole, not just the
   * process that used the memory (runc kills only that process), and
   * runsc reports the lost sandbox as a failed `urpc` call; Docker may
   * notice it a moment later. The next call starts it again.
   */
  private async diedUnder(
    sandboxId: string,
    stderr: string,
  ): Promise<{ outOfMemory: boolean } | undefined> {
    const attempts = /urpc method/.test(stderr) ? 10 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await new Promise((wake) => setTimeout(wake, 200));
      const inspected = await this.docker
        .inspectContainer(sandboxId)
        .catch(() => undefined);
      if (!inspected) return undefined;
      const state = objectField(inspected, "State");
      if (state.Running === true) continue;
      (await this.record(sandboxId)).ready = false;
      return { outOfMemory: state.OOMKilled === true };
    }
    return undefined;
  }

  /** One `tar -x` of an in-memory archive (Bun cannot half-close, so `head -c` bounds it). */
  async uploadFiles(
    sandboxId: string,
    files: Record<string, string>,
    basePath: string,
    opts?: SandboxFileOpts,
  ): Promise<void> {
    const entries = Object.entries(files);
    if (entries.length === 0) return;
    const archive = tarArchive(
      entries.map(([filePath, content]) => ({ path: filePath, content })),
    );
    const target = await this.sideContainer(sandboxId, opts?.side);
    const extracted = await this.execRunning(target, {
      cmd: [
        "sh",
        "-c",
        `${(await this.sharesCheckout(target)) ? "umask 002; " : ""}mkdir -p "$2" && head -c "$1" | tar -xof - -C "$2"`,
        "work-upload",
        String(archive.length),
        basePath || "/",
      ],
      input: archive,
    });
    if (extracted.exitCode !== 0)
      throw new Error(
        `Upload to ${basePath || "/"} failed: ${extracted.stderr}`,
      );
  }

  async downloadFile(
    sandboxId: string,
    filePath: string,
    opts?: SandboxFileOpts,
  ): Promise<string> {
    const target = await this.sideContainer(sandboxId, opts?.side);
    const read = await this.execRunning(target, {
      cmd: ["cat", "--", filePath],
    });
    if (read.exitCode !== 0)
      throw new Error(`Reading ${filePath} failed: ${read.stderr.trim()}`);
    return read.stdout;
  }

  async gitClone(
    sandboxId: string,
    url: string,
    clonePath: string,
    opts?: GitCloneOpts,
  ): Promise<void> {
    const cloneUrl = gitCloneUrl(url, opts);
    const branchArg = opts?.branch
      ? ` --branch ${shellQuote(opts.branch)}`
      : "";
    const clone = await this.executeCommand(
      sandboxId,
      `git clone${branchArg} ${shellQuote(cloneUrl)} ${shellQuote(clonePath)}`,
      { timeout: 120 },
    );
    if (clone.exitCode !== 0)
      throw gitCloneFailure({
        output: clone.result,
        ...(opts ? { opts } : {}),
      });
    if (opts?.commitId)
      await this.gitCheckout(sandboxId, clonePath, opts.commitId);
  }

  async gitCheckout(
    sandboxId: string,
    repoPath: string,
    ref: string,
  ): Promise<void> {
    const result = await this.executeCommand(
      sandboxId,
      `git -C ${shellQuote(repoPath)} checkout ${shellQuote(ref)}`,
      { timeout: 60 },
    );
    if (result.exitCode !== 0)
      throw new Error(`git checkout failed: ${result.result}`);
  }

  /**
   * Make a started sandbox ready: its forwarder, the setup command, the
   * workspace and mount points for a non-root image user, and its Docker
   * daemon. A new sandbox runs all of it. A restarted one runs what does
   * not survive a stop: under gVisor the root filesystem starts over from
   * the image (only the workspace and volumes persist), so setup runs again.
   */
  private async prepare(args: {
    id: string;
    record: SandboxRecord;
    fresh: boolean;
  }): Promise<void> {
    const { id, record } = args;
    const inspected = await this.docker.inspectContainer(id);
    if (!inspected) throw new Error(`Sandbox '${id}' does not exist`);
    const config = objectField(inspected, "Config");
    const user = typeof config.User === "string" ? config.User : "";
    const home = imageUserHome({ user, env: stringList(config.Env) });
    const restricted = record.proxy !== undefined && "allow" in record.proxy;
    // A restricted sandbox's setup may reach only what the proxy admits;
    // an open one installs Bun or Node for its forwarder first.
    if (restricted) await this.startForwarder(id);
    // Work's own sandbox runs no setup: its commands need only the image's
    // shell utilities, and it has no network to install anything with.
    const setup = record.internal
      ? ""
      : (this.config.setupCommand ?? DEFAULT_SETUP_COMMAND);
    if (setup && (args.fresh || this.config.runtime.kind === "runsc")) {
      const prepared = await this.exec(id, {
        cmd: ["sh", "-c", setup],
        user: "0",
        timeoutSeconds: 300,
      });
      if (prepared.exitCode !== 0)
        throw new Error(
          `${
            restricted
              ? "Sandbox setup command (egress is restricted, so the image must already have git, bash, and Bun or Node)"
              : "Sandbox setup command"
          } failed: ${prepared.stdout}${prepared.stderr}`,
        );
    }
    if (record.proxy && !restricted) await this.startForwarder(id);
    const mounts = Array.isArray(inspected.Mounts) ? inspected.Mounts : [];
    const sharedTargets = mounts.flatMap((mount: unknown) => {
      if (typeof mount !== "object" || mount === null) return [];
      const name = Reflect.get(mount, "Name");
      const destination = Reflect.get(mount, "Destination");
      return typeof name === "string" &&
        name.startsWith(SHARED_PREFIX) &&
        typeof destination === "string"
        ? [destination]
        : [];
    });
    // The checkout both sides share (ADR 0332): its group the shared one,
    // passed on to everything made in it, and writable through it.
    if (args.fresh && record.separate && sharedTargets.length > 0) {
      const shared = await this.exec(id, {
        cmd: [
          "sh",
          "-c",
          'g="$1"; shift; for d in "$@"; do chgrp "$g" "$d" && chmod 2775 "$d" || exit 1; done',
          "work-share",
          String(SHARED_GID),
          ...sharedTargets,
        ],
        user: "0",
      });
      if (shared.exitCode !== 0)
        throw new Error(`Sharing the checkout failed: ${shared.stderr}`);
    }
    // Login shells (setup, exec, Work's Git) read /etc/profile, which on
    // Alpine sets umask 022 over the one Work gives each command, so the
    // agent's side could not edit what they make in the checkout. At every
    // start: gVisor's root filesystem starts over.
    if (record.separate && sharedTargets.length > 0) {
      const profiled = await this.exec(id, {
        cmd: ["sh", "-c", SHARED_PROFILE],
        user: "0",
      });
      if (profiled.exitCode !== 0)
        throw new Error(
          `Sharing the checkout failed: ${profiled.stderr || profiled.stdout}`,
        );
    }
    if (record.agentOf) await this.layOutAgentSide(id);
    if (user && !isRoot(user)) {
      // Docker creates volumes (the workspace's included) and the
      // directories leading to them as root; the image's user owns them.
      // Bind mounts (sign-ins, project data) are the machine's own files.
      // The shared checkout stays the command side's (see HARNESS_UID).
      const volumes = mounts.flatMap((mount: unknown) => {
        if (typeof mount !== "object" || mount === null) return [];
        const destination = Reflect.get(mount, "Destination");
        return Reflect.get(mount, "Type") === "volume" &&
          typeof destination === "string" &&
          !(record.agentOf && sharedTargets.includes(destination))
          ? [destination]
          : [];
      });
      const owned = await this.exec(id, {
        cmd: [
          "sh",
          "-c",
          'u="$1"; shift; for d in "$@"; do chown "$u" "$d" 2>/dev/null; done; exit 0',
          "work-own",
          user,
          ...new Set([
            ...volumes,
            ...parentsWithin(home, volumes),
            // A prepared deployment sits below the workspace (ADR 0365).
            ...parentsWithin(this.workspaceRoot, volumes),
          ]),
        ],
        user: "0",
      });
      if (owned.exitCode !== 0)
        throw new Error(`Preparing the workspace failed: ${owned.stderr}`);
    }
    if (record.containers) await this.ensureDocker(id, record, home);
    record.ready = true;
  }

  /**
   * The agent side's folders and shim for its harness (ADR 0332): written
   * as root at every start, since gVisor's root filesystem starts over.
   */
  private async layOutAgentSide(name: string): Promise<void> {
    const runtime = await this.exec(name, {
      // Node first: it loads nothing from where it starts. Bun runs the
      // shim with an empty configuration and no .env files.
      cmd: ["sh", "-c", "command -v node || command -v bun"],
      user: "0",
    });
    const runtimePath = runtime.stdout.trim();
    if (runtime.exitCode !== 0 || !runtimePath)
      throw new Error(
        "The agent's side needs Bun or Node to run its harness's shell",
      );
    const shim = commandShellFiles({
      directory: SEPARATE_HARNESS.shim,
      socket: SEPARATE_COMMANDS_SOCKET,
      runtime: runtimePath,
      returnFolder: SEPARATE_HARNESS.temporary,
    });
    // Written directly: the side is still being prepared.
    const archive = tarArchive(
      Object.entries(shim.files).map(([file, { content }]) => ({
        path: path.posix.relative(SEPARATE_HARNESS.shim, file),
        content,
      })),
    );
    const written = await this.exec(name, {
      cmd: [
        "sh",
        "-c",
        'mkdir -p "$2" && head -c "$1" | tar -xof - -C "$2"',
        "work-shim",
        String(archive.length),
        SEPARATE_HARNESS.shim,
      ],
      input: archive,
      user: "0",
    });
    if (written.exitCode !== 0)
      throw new Error(`Writing the agent's shell failed: ${written.stderr}`);
    const laid = await this.exec(name, {
      cmd: [
        "sh",
        "-c",
        AGENT_LAYOUT,
        "work-agent-layout",
        String(HARNESS_UID),
        String(SHARED_GID),
        path.posix.join(shim.path, "git"),
      ],
      user: "0",
    });
    if (laid.exitCode !== 0)
      throw new Error(
        `Preparing the agent's side failed: ${laid.stderr || laid.stdout}`,
      );
  }

  /**
   * The sandbox's way out (ADR 0204): its own Bun or Node pipes
   * `127.0.0.1:3128` to the mounted proxy socket. Nested containers get a
   * second forwarder on their bridge's gateway ({@link ensureDocker}); no
   * forwarder listens on an address other sandboxes reach.
   */
  private async startForwarder(sandboxId: string): Promise<void> {
    const started = await this.exec(sandboxId, {
      cmd: ["sh", "-c", forwarderScript({ listen: "127.0.0.1", name: "lo" })],
      user: "0",
      timeoutSeconds: 60,
    });
    if (started.exitCode !== 0)
      throw new Error(
        `The sandbox's egress forwarder did not start: ${started.stderr || started.stdout}`,
      );
  }

  /**
   * Start the image's Docker daemon unless it answers (ADR 0176). Under
   * gVisor it runs without iptables; when the sandbox has a proxy, the
   * daemon pulls through it, a forwarder listens on the bridge's gateway
   * (that address only), and the Docker CLI hands it to every nested
   * container and build.
   */
  private async ensureDocker(
    sandboxId: string,
    record: SandboxRecord,
    home: string,
  ): Promise<void> {
    const gvisor = this.config.runtime.kind === "runsc";
    const restricted = record.proxy !== undefined && "allow" in record.proxy;
    const script = [
      "if ! docker info >/dev/null 2>&1; then",
      "command -v dockerd >/dev/null 2>&1 || { echo 'This image has no Docker daemon: use an image with Docker (docker:dind, or a Dockerfile FROM it)' >&2; exit 1; }",
      ...(restricted
        ? [
            `export HTTP_PROXY=http://127.0.0.1:${PROXY_PORT} HTTPS_PROXY=http://127.0.0.1:${PROXY_PORT} NO_PROXY=localhost,127.0.0.1,::1`,
          ]
        : []),
      `set -- dockerd${gvisor ? " --iptables=false --ip6tables=false" : ""}`,
      "if command -v setsid >/dev/null 2>&1; then",
      '  setsid "$@" >/var/log/dockerd.log 2>&1 </dev/null &',
      "else",
      '  ("$@" >/var/log/dockerd.log 2>&1 </dev/null &)',
      "fi",
      "i=0; while [ $i -lt 240 ]; do docker info >/dev/null 2>&1 && break; i=$((i+1)); sleep 0.5; done",
      "docker info >/dev/null 2>&1 || { tail -20 /var/log/dockerd.log >&2; exit 1; }",
      "fi",
      ...(record.proxy
        ? [
            // Nested containers reach a forwarder at their gateway.
            "gw=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null)",
            '[ -n "$gw" ] || { echo "The sandbox Docker bridge has no gateway" >&2; exit 1; }',
            `( ${forwarderScript({ listen: '"$gw"', name: "gateway" })} ) || exit 1`,
            `proxy=http://$gw:${PROXY_PORT}`,
            'for h in "$1" /root; do',
            '  [ -f "$h/.docker/config.json" ] && continue',
            '  mkdir -p "$h/.docker"',
            '  printf \'{"proxies":{"default":{"httpProxy":"%s","httpsProxy":"%s","noProxy":"localhost,127.0.0.1,::1"}}}\\n\' "$proxy" "$proxy" > "$h/.docker/config.json"',
            "done",
          ]
        : []),
      "exit 0",
    ].join("\n");
    const started = await this.exec(sandboxId, {
      cmd: ["sh", "-c", script, "work-docker", home],
      user: "0",
      timeoutSeconds: 180,
    });
    if (started.exitCode !== 0)
      throw new Error(
        `The sandbox's container runtime did not start: ${started.stderr || started.stdout}`,
      );
  }

  /**
   * What a sandbox that runs commands apart asks for (ADR 0332), checked:
   * this machine must serve host sockets into sandboxes and run no
   * privileged ones, and every shared directory lies inside the workspace.
   */
  private separateOf(
    opts: CreateSandboxOpts,
  ): CreateSandboxOpts["separateCommands"] {
    const separate = opts.separateCommands;
    if (!separate) return undefined;
    if (!this.hostSockets)
      throw new Error(
        this.config.runtime.kind === "runsc"
          ? "This machine's gVisor runtime cannot open host sockets (--host-uds=open), so it cannot run an agent's commands apart from the agent"
          : "This machine runs privileged containers, which can leave their namespaces, so it cannot run an agent's commands apart from the agent",
      );
    if (opts.labels?.purpose === "deployment-runtime")
      throw new Error(
        "A deployment runtime has no agent to run commands apart from",
      );
    if (separate.shared.length === 0 || separate.shared.length > 4)
      throw new Error(
        "A sandbox that runs commands apart shares one to four directories",
      );
    for (const shared of separate.shared)
      if (
        !shared.startsWith(`${this.workspaceRoot}/`) ||
        shared.split("/").some((part) => part === ".." || part === ".") ||
        /[\0\n:]/.test(shared)
      )
        throw new Error(
          `'${shared}' is not a directory of the workspace to share`,
        );
    assertSandboxResources(separate.agentResources, this.resourceLimits);
    for (const file of separate.envFiles ?? [])
      if (!path.posix.isAbsolute(file) || /[\0\n:]/.test(file))
        throw new Error(`'${file}' is not a session file for commands to load`);
    return separate;
  }

  /**
   * The container an operation on `side` runs in: the agent container of
   * a sandbox whose commands run apart for `agent`, else the sandbox's own
   * (ADR 0332).
   */
  private async sideContainer(
    sandboxId: string,
    side: SandboxSide | undefined,
  ): Promise<string> {
    if (side !== "agent") return sandboxId;
    return (await this.record(sandboxId)).separate
      ? agentName(sandboxId)
      : sandboxId;
  }

  private channelDirectory(sandboxId: string): string {
    return path.join(this.config.stateDirectory, "commands", sandboxId);
  }

  /** A separated sandbox's command socket, served once per process (ADR 0332). */
  private ensureChannel(sandboxId: string): Promise<CommandChannel> {
    const running = this.channels.get(sandboxId);
    if (running) return running;
    const socketPath = path.join(
      this.channelDirectory(sandboxId),
      path.posix.basename(SEPARATE_COMMANDS_SOCKET),
    );
    if (Buffer.byteLength(socketPath) > 100)
      throw new Error(
        `The command socket path ${socketPath} is too long for a Unix socket; use a shorter data directory`,
      );
    const starting = startCommandChannel({
      socketPath,
      run: (session) => this.runSeparated(sandboxId, session),
      ...(this.config.log ? { log: this.config.log } : {}),
    });
    this.channels.set(sandboxId, starting);
    starting.catch(() => this.channels.delete(sandboxId));
    return starting;
  }

  private async closeChannel(sandboxId: string): Promise<void> {
    const channel = this.channels.get(sandboxId);
    this.channels.delete(sandboxId);
    await (await channel?.catch(() => undefined))?.close();
  }

  /**
   * Run one of the agent's commands on the command side (ADR 0332): in its
   * own process group, after the command side's session files, its output
   * streamed back as it comes and its exit code at the end. A signal goes
   * to the group; a shim that went away stops the group. Files it was
   * asked to return come back once it ended.
   */
  private async runSeparated(
    sandboxId: string,
    session: CommandSession,
  ): Promise<void> {
    const record = await this.record(sandboxId);
    if (!record.separate)
      throw new Error("This sandbox does not run commands apart");
    const { request } = session;
    const back = request.returns[0]
      ? path.posix.dirname(request.returns[0])
      : "";
    const token = randomUUID();
    const script = await this.trackedScript(sandboxId);
    const exec = await this.whileRunning(sandboxId, () =>
      this.docker.openExec({
        container: sandboxId,
        cmd: [
          "sh",
          "-c",
          script,
          "work-command",
          token,
          request.cwd,
          "sh",
          "-c",
          SEPARATED_COMMAND,
          "work-command",
          record.separate?.envFiles.join(":") ?? "",
          back,
          ...request.argv,
        ],
        env: { ...request.env, [TRACKED_TOKEN]: token },
        stdin: true,
      }),
    );
    const stop = () => {
      void this.killTracked(sandboxId, token).catch(() => {});
      exec.close();
    };
    if (session.aborted.aborted) stop();
    session.aborted.addEventListener("abort", stop, { once: true });
    let writing: Promise<void> = Promise.resolve();
    session.onInput((data) => {
      if (data !== null && data.length === 0) return;
      const line = data === null ? "\n" : `${data.toString("base64")}\n`;
      writing = writing.then(() => exec.write(line)).catch(() => {});
    });
    session.onSignal((signal) => {
      void this.docker
        .exec({
          container: sandboxId,
          // As root, only to the group that carries its token, like a kill.
          cmd: [
            "sh",
            "-c",
            SIGNAL_TRACKED,
            "work-signal",
            token,
            signal.slice(3),
          ],
          user: "0",
        })
        .catch(() => {});
    });
    // Output crosses this process to the shim: past its budget the command
    // is stopped, group and all.
    const budget =
      this.config.separateCommandOutputBytes ?? SEPARATE_COMMAND_OUTPUT_BYTES;
    let forwarded = 0;
    let overflowed = false;
    try {
      for await (const frame of exec.frames) {
        forwarded += frame.data.length;
        if (forwarded > budget) {
          overflowed = true;
          void this.killTracked(sandboxId, token).catch(() => {});
          break;
        }
        // Held until the shim takes it in: a slow reader slows the command.
        if (frame.stream === "stdout") await session.stdout(frame.data);
        else if (frame.stream === "stderr") await session.stderr(frame.data);
      }
    } finally {
      session.aborted.removeEventListener("abort", stop);
      exec.close();
    }
    if (session.aborted.aborted) return;
    if (overflowed) {
      await session.stderr(
        Buffer.from(
          `\n[container] the command printed more than ${budget} bytes, so it was stopped with everything it started\n`,
        ),
      );
      session.exit(137);
      return;
    }
    let code = await this.docker.settledExitCode(exec.execId);
    if (code !== 0) {
      const died = await this.diedUnder(sandboxId, "");
      if (died) {
        await session.stderr(
          Buffer.from(
            `\n[container] the command container ${died.outOfMemory ? "ran out of memory" : "stopped"}, which ended every process in it; the next command starts it again\n`,
          ),
        );
        code = 137;
      }
    }
    if (request.returns.length > 0)
      session.returned(await this.collectReturns(sandboxId, request.returns));
    session.exit(code);
  }

  /** Whether a container is one side of a sandbox that runs commands apart. */
  private async sharesCheckout(name: string): Promise<boolean> {
    const record = await this.record(name);
    return Boolean(record.separate || record.agentOf);
  }

  /**
   * {@link TRACKED}, writing for the shared group on either side of a
   * sandbox that runs commands apart (ADR 0332), so what one side makes in
   * the checkout the other can change.
   */
  private async trackedScript(name: string): Promise<string> {
    return (await this.sharesCheckout(name))
      ? `umask 002\n${TRACKED}`
      : TRACKED;
  }

  /** The files a command was asked to return, removed where it wrote them. */
  private async collectReturns(
    sandboxId: string,
    files: readonly string[],
  ): Promise<Record<string, Buffer>> {
    const listed = await this.docker
      .exec({
        container: sandboxId,
        cmd: ["sh", "-c", COLLECT_RETURNS, "work-returns", ...files],
      })
      .catch(() => undefined);
    const returned: Record<string, Buffer> = {};
    for (const line of listed?.stdout.split("\n") ?? []) {
      const [kind, file, content] = line.split("\t");
      if (kind !== "file" || !file || !files.includes(file)) continue;
      const data = Buffer.from(content ?? "", "base64");
      if (data.length <= COMMAND_RETURN_LIMIT.bytes) returned[file] = data;
    }
    return returned;
  }

  /** The proxy server for a sandbox, started once per process. */
  private ensureProxy(
    sandboxId: string,
    policy: EgressPolicy,
  ): Promise<EgressProxy> {
    const running = this.proxies.get(sandboxId);
    if (running) return running;
    const directory = this.egressDirectory(sandboxId);
    fs.mkdirSync(directory, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(directory, "forwarder.mjs"), FORWARDER_SOURCE, {
      mode: 0o644,
    });
    const socketPath = path.join(directory, "proxy.sock");
    if (Buffer.byteLength(socketPath) > 100)
      throw new Error(
        `The egress socket path ${socketPath} is too long for a Unix socket; use a shorter data directory`,
      );
    const starting = startEgressProxy({
      socketPath,
      policy,
      ...(this.config.lookup ? { lookup: this.config.lookup } : {}),
      onRefused: (_target, reason) =>
        this.config.log?.(`Sandbox ${sandboxId}: ${reason}`),
    });
    this.proxies.set(sandboxId, starting);
    starting.catch(() => this.proxies.delete(sandboxId));
    return starting;
  }

  private async closeProxy(sandboxId: string): Promise<void> {
    const proxy = this.proxies.get(sandboxId);
    this.proxies.delete(sandboxId);
    await (await proxy?.catch(() => undefined))?.close();
  }

  private egressDirectory(sandboxId: string): string {
    return path.join(this.config.stateDirectory, "egress", sandboxId);
  }

  /** The record of a sandbox, from memory or its container's labels. */
  private async record(sandboxId: string): Promise<SandboxRecord> {
    const known = this.records.get(sandboxId);
    if (known) return known;
    const inspected = await this.docker.inspectContainer(sandboxId);
    if (!inspected) throw new Error(`Sandbox '${sandboxId}' does not exist`);
    const labels = objectField(objectField(inspected, "Config"), "Labels");
    const egress =
      typeof labels[EGRESS_LABEL] === "string"
        ? parsePolicy(labels[EGRESS_LABEL])
        : undefined;
    const separate =
      typeof labels[SEPARATE_LABEL] === "string"
        ? parseSeparate(labels[SEPARATE_LABEL])
        : undefined;
    const agentOf = labels[AGENT_OF_LABEL];
    const record: SandboxRecord = {
      ...(egress ? { proxy: egress } : {}),
      containers: labels[CONTAINERS_LABEL] === "1",
      ...(labels[INTERNAL_LABEL] === "1" ? { internal: true } : {}),
      volumes:
        typeof labels[VOLUMES_LABEL] === "string"
          ? labels[VOLUMES_LABEL].split(",").filter(Boolean)
          : [],
      ready: false,
      ...(separate ? { separate } : {}),
      ...(typeof agentOf === "string" && agentOf ? { agentOf } : {}),
    };
    this.records.set(sandboxId, record);
    return record;
  }

  /**
   * A sandbox ready for commands: running, with its proxy served. One this
   * process has not seen running (after a restart of the worker) is
   * started as microsandbox boots a stopped VM.
   */
  private async ready(sandboxId: string): Promise<void> {
    const record = await this.record(sandboxId);
    if (record.ready) return;
    // Either side not ready starts the sandbox whole (ADR 0332).
    await this.startSandbox(record.agentOf ?? sandboxId);
  }

  /**
   * Run against a sandbox believed ready. One that stopped behind this
   * process's back (the daemon restarted) answers that it is not running:
   * it is started, once, and the call made again.
   */
  private async whileRunning<T>(
    sandboxId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    await this.ready(sandboxId);
    try {
      return await run();
    } catch (error) {
      if (
        !(
          error instanceof DockerApiError &&
          error.status === 409 &&
          /not running|is paused|is restarting/i.test(error.message)
        )
      )
        throw error;
      const record = await this.record(sandboxId);
      record.ready = false;
      await this.startSandbox(record.agentOf ?? sandboxId);
      return run();
    }
  }

  /** {@link exec} on a sandbox made ready first (see {@link whileRunning}). */
  private execRunning(
    sandboxId: string,
    args: Parameters<ContainerSandboxProvider["exec"]>[1],
  ): ReturnType<ContainerSandboxProvider["exec"]> {
    return this.whileRunning(sandboxId, () => this.exec(sandboxId, args));
  }

  /**
   * Run a command to its end, untracked: the provider's own short
   * commands. Callers make sure the sandbox is {@link ready} first.
   */
  private async exec(
    sandboxId: string,
    args: {
      cmd: readonly string[];
      user?: string;
      input?: Buffer;
      timeoutSeconds?: number;
    },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const run = this.docker.exec({
      container: sandboxId,
      cmd: args.cmd,
      ...(args.user ? { user: args.user } : {}),
      ...(args.input ? { input: args.input } : {}),
    });
    if (!args.timeoutSeconds) return run;
    const seconds = args.timeoutSeconds;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        run,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(`A sandbox command took longer than ${seconds}s`),
              ),
            seconds * 1000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run a command in its own process group (see {@link TRACKED}), stopping
   * the group on timeout or cancellation.
   */
  private async tracked(
    sandboxId: string,
    args: {
      argv: readonly string[];
      cwd: string;
      env?: Record<string, string>;
      timeoutSeconds?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    ended: "exited" | "timeout" | "cancelled";
  }> {
    const token = randomUUID();
    const script = await this.trackedScript(sandboxId);
    const session = await this.whileRunning(sandboxId, () =>
      this.docker.openExec({
        container: sandboxId,
        cmd: ["sh", "-c", script, "work-exec", token, args.cwd, ...args.argv],
        env: { ...args.env, [TRACKED_TOKEN]: token },
      }),
    );
    let ended: "exited" | "timeout" | "cancelled" = "exited";
    const stop = (reason: "timeout" | "cancelled") => {
      if (ended !== "exited") return;
      ended = reason;
      void this.killTracked(sandboxId, token).catch(() => {});
    };
    const timer = args.timeoutSeconds
      ? setTimeout(() => stop("timeout"), args.timeoutSeconds * 1000)
      : undefined;
    const onAbort = () => stop("cancelled");
    if (args.signal?.aborted) onAbort();
    args.signal?.addEventListener("abort", onAbort, { once: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const frame of session.frames) {
        bytes += frame.data.length;
        if (bytes > MAX_OUTPUT_BYTES) continue;
        (frame.stream === "stdout" ? out : err).push(frame.data);
      }
    } finally {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", onAbort);
    }
    return {
      exitCode: await this.docker.settledExitCode(session.execId),
      stdout: Buffer.concat(out).toString("utf8"),
      stderr: Buffer.concat(err).toString("utf8"),
      ended,
    };
  }

  /**
   * Stop a tracked command's group, as root, so what it started under
   * another user (sudo) stops too. The pid comes from a folder commands can
   * write, so {@link KILL_TRACKED} signals it only when that process
   * carries the command's own token.
   */
  private async killTracked(sandboxId: string, token: string): Promise<void> {
    await this.docker.exec({
      container: sandboxId,
      cmd: ["sh", "-c", KILL_TRACKED, "work-kill", token],
      user: "0",
    });
  }

  /** `bun run entry.mjs` with its stdin and stdout as the supervisor's channel. */
  private async openSupervisor(args: {
    sandboxId: string;
    runtimeDirectory: string;
    env: Record<string, string>;
  }): Promise<SupervisorProcessHandle> {
    const token = randomUUID();
    const session = await this.whileRunning(args.sandboxId, () =>
      this.docker.openExec({
        container: args.sandboxId,
        cmd: [
          "sh",
          "-c",
          TRACKED,
          "work-supervisor",
          token,
          args.runtimeDirectory,
          "bun",
          "run",
          "entry.mjs",
        ],
        env: { ...args.env, [TRACKED_TOKEN]: token },
        stdin: true,
      }),
    );
    return {
      write: (data) => session.write(data),
      kill: async () => {
        await this.killTracked(args.sandboxId, token);
        session.close();
      },
      stdout: stdoutOf(session.frames),
    };
  }

  /** The image reference to boot, pulling or building it when missing. */
  private async imageFor(opts: CreateSandboxOpts): Promise<string> {
    const image = opts.image;
    if (!image || image.kind === "oci") {
      const reference =
        image?.reference ??
        opts.snapshotName ??
        this.config.image ??
        DEFAULT_IMAGE;
      // Under the image's lock on this machine: cleanup never removes it
      // between this sandbox finding it and claiming it (ADR 0336).
      await this.withImageLock(reference, async () => {
        await this.once(reference, async () => {
          if (!(await this.docker.inspectImage(reference))) {
            await this.docker.pullImage(reference);
            // Pulled by this machine: its to remove once unused.
            this.pulledImages.touch([reference]);
          }
        });
        await this.claimImage(reference);
      });
      return reference;
    }
    if (!(this.config.imageBuild ?? true))
      throw new Error(
        `This machine cannot build ${image.path}; place the Environment on a machine that builds images`,
      );
    const reference = dockerfileImageReference(image.digest);
    await this.withImageLock(reference, async () => {
      await this.once(reference, async () => {
        if (!(await this.docker.inspectImage(reference)))
          await this.docker.buildImage({
            tag: reference,
            dockerfile: image.content,
            // Which machine built it, so another sharing the daemon never
            // removes it (ADR 0336).
            labels: { [OWNER_LABEL]: this.owner },
          });
      });
      await this.claimImage(reference);
    });
    return reference;
  }

  /** One image's lock on this machine: sandboxes using it, and cleanup. */
  private async withImageLock<T>(
    reference: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const before = this.imageLocks.get(reference) ?? Promise.resolve();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mine = before.then(() => held);
    this.imageLocks.set(reference, mine);
    await before;
    try {
      return await run();
    } finally {
      release();
      if (this.imageLocks.get(reference) === mine)
        this.imageLocks.delete(reference);
    }
  }

  /**
   * Record that this machine uses an image (ADR 0336): when, in its own
   * log, and on the daemon a reference of its own to the image, so
   * another machine sharing the daemon keeps an image while this one uses
   * it. The machine's default image is its own, never claimed or removed.
   */
  private async claimImage(reference: string): Promise<void> {
    if (this.defaultImages().has(reference)) return;
    this.imageUsage.touch([reference]);
    // Today's claim, and none of this machine's older ones: a claim is
    // renewed as long as the machine uses the image (ADR 0336).
    const today = claimDay(Date.now());
    await this.docker
      .tagImage({
        source: reference,
        repo: CLAIM_REPOSITORY,
        tag: `${this.claimPrefix(reference)}${today}`,
      })
      .catch(() => {});
    const inspected = await this.docker
      .inspectImage(reference)
      .catch(() => undefined);
    for (const tag of stringList(inspected?.RepoTags))
      if (
        tag.startsWith(`${CLAIM_REPOSITORY}:${this.claimPrefix(reference)}`) &&
        !tag.endsWith(`-${today}`)
      )
        await this.docker.removeImage(tag).catch(() => {});
  }

  /** The start of this machine's claims on an image, before their day. */
  private claimPrefix(reference: string): string {
    return `${this.owner}-${createHash("sha256").update(reference).digest("hex").slice(0, 24)}-`;
  }

  private defaultImages(): Set<string> {
    return new Set(
      [this.config.image ?? DEFAULT_IMAGE].flatMap((reference) => [
        reference,
        withTag(reference),
      ]),
    );
  }

  /**
   * Let go of an image this machine stopped using (ADR 0336), under its
   * lock: its claims go, and it is removed if this machine pulled or built
   * it and no other machine's live claim remains. A claim no machine
   * renewed for {@link CLAIM_STALE_DAYS} is a machine that left: ignored,
   * and removed. A claim made while this machine removed the image gets
   * the image's name back.
   */
  private async releaseImage(
    reference: string,
  ): Promise<"removed" | "forgotten" | "kept"> {
    const inspected = await this.docker.inspectImage(reference);
    if (!inspected) return "forgotten";
    const tags = stringList(inspected.RepoTags);
    const claims = tags.filter((tag) => tag.startsWith(`${CLAIM_REPOSITORY}:`));
    const mineClaims = claims.filter((tag) =>
      tag.startsWith(`${CLAIM_REPOSITORY}:${this.claimPrefix(reference)}`),
    );
    for (const tag of mineClaims)
      await this.docker.removeImage(tag).catch(() => {});
    const oldest = claimDay(Date.now() - CLAIM_STALE_DAYS * 86_400_000);
    const others = claims.filter((tag) => !mineClaims.includes(tag));
    const live = others.filter((tag) => (dayOfClaim(tag) ?? "") >= oldest);
    for (const tag of others)
      if (!live.includes(tag))
        await this.docker.removeImage(tag).catch(() => {});
    // Only an image this machine pulled or built is its to remove; one it
    // found on the daemon never is.
    const builder = objectField(objectField(inspected, "Config"), "Labels")[
      OWNER_LABEL
    ];
    const mine =
      this.pulledImages.lastUsed(reference) !== undefined ||
      builder === this.owner;
    if (!mine) return "forgotten";
    // Another machine sharing the daemon still uses it: kept, and asked
    // again on a later pass.
    if (live.length > 0) return "kept";
    const id = typeof inspected.Id === "string" ? inspected.Id : undefined;
    if ((await this.docker.removeImage(reference)) !== "gone") return "kept";
    // Another machine claimed it meanwhile: it keeps its name (a digest
    // reference cannot be named again; the claim keeps the image, and its
    // next use pulls the name back without downloading it).
    if (id && !reference.includes("@")) {
      const claimed = (
        await this.docker.listImages({ reference: CLAIM_REPOSITORY })
      ).some((image) => image.Id === id);
      if (claimed) {
        const [repo = reference, tag = "latest"] = splitReference(reference);
        await this.docker.tagImage({ source: id, repo, tag }).catch(() => {});
        return "kept";
      }
    }
    return "removed";
  }

  /**
   * A path on each filesystem this provider writes to that this process
   * can measure (ADR 0336): its state directory, and Docker's data root
   * (volumes, images, containers) where this process sees it at the same
   * path, which a worker in a container of its own does not.
   */
  private async diskPaths(): Promise<string[]> {
    // There from a machine's first measurement, before anything was
    // written to it: a new machine reports its disk when it connects.
    fs.mkdirSync(this.config.stateDirectory, { recursive: true });
    const paths = [this.config.stateDirectory];
    const root = await this.docker
      .info()
      .then((info) =>
        typeof info.DockerRootDir === "string" ? info.DockerRootDir : "",
      )
      .catch(() => "");
    if (!root) return paths;
    const inContainer = (() => {
      try {
        return Boolean(
          ownContainerId(fs.readFileSync("/proc/self/mountinfo", "utf8")),
        );
      } catch {
        return false;
      }
    })();
    const same = await this.hostPathOf()
      .then((hostPathOf) => hostPathOf(root) === path.resolve(root))
      .catch(() => false);
    if ((!inContainer || same) && fs.existsSync(root)) paths.push(root);
    return paths;
  }

  /**
   * Remove what Work left on this machine that nothing used for
   * `graceMs` (ADR 0336): images this machine pulled or built itself that
   * no sandbox of its was made from since, no other machine sharing the
   * daemon claims and no container uses (Docker refuses those), never the
   * machine's own default image nor one it found; its claim on any other
   * image it stopped using goes. And in each running sandbox with
   * containers, its Docker's dangling images and build cache that old,
   * never a tagged image, a container or a volume. Work builds with the
   * classic builder, so the machine's daemon holds no build cache of
   * Work's, and one shared with other software keeps its own.
   */
  private async cleanDisk(args: { graceMs: number }): Promise<string[]> {
    await this.reclaimed;
    const done: string[] = [];
    const own = this.defaultImages();
    // Builds carry their builder's label: this machine's are its own even
    // where its log lost them. Another's, and unlabeled ones, never are.
    const repository = dockerfileImageReference("").slice(0, -1);
    const built = new Map<string, number>();
    for (const image of await this.docker.listImages({
      reference: repository,
    })) {
      if (objectField(image, "Labels")[OWNER_LABEL] !== this.owner) continue;
      for (const tag of stringList(image.RepoTags))
        if (tag.startsWith(`${repository}:`))
          built.set(tag, Number(image.Created) * 1000);
    }
    const removed: string[] = [];
    const forgotten: string[] = [];
    for (const reference of new Set([
      ...Object.keys(this.imageUsage.entries()),
      ...built.keys(),
    ])) {
      if (own.has(reference)) continue;
      const since = built.get(reference);
      if (
        !this.imageUsage.unused({
          key: reference,
          unusedForMs: args.graceMs,
          ...(since !== undefined && Number.isFinite(since) ? { since } : {}),
        })
      )
        continue;
      const outcome = await this.withImageLock(reference, () =>
        this.releaseImage(reference),
      );
      if (outcome === "removed") removed.push(reference);
      if (outcome === "forgotten") forgotten.push(reference);
    }
    this.imageUsage.forget([...removed, ...forgotten]);
    this.pulledImages.forget([...removed, ...forgotten]);
    if (removed.length > 0)
      done.push(
        `Removed ${removed.length} unused image${removed.length === 1 ? "" : "s"}: ${removed.join(", ")}`,
      );
    const hours = Math.max(0, Math.floor(args.graceMs / 3_600_000));
    let pruned = 0;
    for (const container of await this.docker.listContainers({
      label: [
        `${SANDBOX_LABEL}=1`,
        `${OWNER_LABEL}=${this.owner}`,
        `${CONTAINERS_LABEL}=1`,
      ],
    })) {
      if (container.State !== "running") continue;
      const names = container.Names;
      const name = Array.isArray(names)
        ? String(names[0] ?? "").replace(/^\//, "")
        : "";
      if (!name) continue;
      // The sandbox's own Docker, which Work started: what no image names
      // and no build uses any more. Its output is the sandbox's, so only
      // its status is read.
      const result = await this.exec(name, {
        cmd: [
          "sh",
          "-c",
          [
            "docker info >/dev/null 2>&1 || exit 0",
            `docker image prune --force --filter until=${hours}h >/dev/null 2>&1`,
            `docker builder prune --force --filter until=${hours}h >/dev/null 2>&1`,
            "exit 0",
          ].join("\n"),
        ],
        user: "0",
        timeoutSeconds: 120,
      }).catch(() => undefined);
      if (result?.exitCode === 0) pruned += 1;
    }
    if (pruned > 0)
      done.push(
        `Pruned dangling images and build cache in ${pruned} sandbox${pruned === 1 ? "" : "es"} with containers`,
      );
    // Prepared deployments nothing started from for as long (ADR 0365).
    done.push(...(await this.prepared.clean(args)));
    return done;
  }

  /** One pull or build per reference at a time. */
  private once(reference: string, run: () => Promise<void>): Promise<void> {
    const running = this.images.get(reference);
    if (running) return running;
    const started = run().finally(() => this.images.delete(reference));
    this.images.set(reference, started);
    return started;
  }

  private hostPathOf(): Promise<HostPathOf> {
    if (this.config.hostPathOf) return Promise.resolve(this.config.hostPathOf);
    // A failed inspection is asked again next time, not remembered.
    this.hostPaths ??= hostPathResolver({ docker: this.docker }).catch(
      (error: unknown) => {
        this.hostPaths = undefined;
        throw error;
      },
    );
    return this.hostPaths;
  }

  /**
   * The sign-in homes a sandbox mounts (ADR 0199): each one this machine
   * keeps for the member named, nothing else of the sign-in root.
   */
  private signInMounts(
    opts: CreateSandboxOpts,
  ): Array<{ host: string; guest: string }> {
    const requested = opts.signIns ?? [];
    const login = opts.signInLogin;
    if (requested.length === 0 && !login) return [];
    const root = this.config.signInRoot;
    if (!root)
      throw new Error(
        "This machine keeps no members' sign-ins, so its sandboxes cannot run on one",
      );
    // A login's own pending home (ADR 0363), where a turn finds the placed one.
    const pending = login
      ? [
          {
            host: pendingSignInHome({ root, name: login.pending }),
            guest: signInHomePath({
              workspaceRoot: this.workspaceRoot,
              harness: login.harness,
            }),
          },
        ]
      : [];
    if (
      pending[0] &&
      !fs.statSync(pending[0].host, { throwIfNoEntry: false })?.isDirectory()
    )
      throw new Error("This machine has no such pending sign-in");
    return [
      ...pending,
      ...requested.map((signIn) => {
        const host = machineSignInHome({ root, ...signIn });
        if (!fs.statSync(host, { throwIfNoEntry: false })?.isDirectory())
          throw new Error(
            `This machine has no ${signIn.harness} sign-in for ${signIn.member}. Sign in on it with: work worker sign-in ${signIn.harness} --member ${signIn.member}`,
          );
        return {
          host,
          guest: signInHomePath({
            workspaceRoot: this.workspaceRoot,
            harness: signIn.harness,
          }),
        };
      }),
    ];
  }

  private async pruneVolumes(args: { unusedForMs: number }): Promise<string[]> {
    const removed: string[] = [];
    for (const volume of await this.docker.listVolumes({
      label: [VOLUME_LABEL, `${OWNER_LABEL}=${this.owner}`],
    })) {
      const key = volumeKeyOf(volume);
      if (!key) continue;
      const created = Date.parse(String(volume.CreatedAt ?? ""));
      if (
        !this.usage.unused({
          key,
          unusedForMs: args.unusedForMs,
          ...(Number.isFinite(created) ? { since: created } : {}),
        })
      )
        continue;
      // A sandbox that still exists, even stopped, keeps its volumes. A
      // cache generation goes under its cache's lock, never between a
      // sandbox finding it and mounting it (ADR 0334).
      const family = parseCacheVolumeKey(key)?.family;
      const release = await this.lockCaches(family ? [family] : []);
      try {
        if (await this.docker.removeVolume(String(volume.Name)))
          removed.push(key);
      } finally {
        release();
      }
    }
    this.usage.forget(removed);
    return removed;
  }

  /**
   * Remove every volume this provider made. With `destroySandboxes`, every
   * sandbox it made goes first, those no caller knows of included (a
   * pooled machine's reset, ADR 0205); without, a volume a sandbox still
   * mounts is kept and named.
   */
  private async removeAllVolumes(args?: {
    destroySandboxes?: boolean;
  }): Promise<void> {
    await this.reclaimed;
    if (args?.destroySandboxes)
      for (const container of await this.docker.listContainers({
        label: [`${SANDBOX_LABEL}=1`, `${OWNER_LABEL}=${this.owner}`],
      })) {
        const names = container.Names;
        const name = Array.isArray(names)
          ? String(names[0] ?? "").replace(/^\//, "")
          : "";
        await this.destroySandbox(name || String(container.Id));
      }
    if (args?.destroySandboxes) {
      // An agent side whose pair is gone, and what pairs shared (ADR 0332).
      for (const container of await this.docker.listContainers({
        label: [AGENT_OF_LABEL, `${OWNER_LABEL}=${this.owner}`],
      }))
        await this.docker.removeContainer(String(container.Id));
      for (const volume of await this.docker.listVolumes({
        label: [SHARED_LABEL, `${OWNER_LABEL}=${this.owner}`],
      }))
        await this.docker.removeVolume(String(volume.Name));
    }
    const kept: string[] = [];
    const removed: string[] = [];
    for (const volume of await this.docker.listVolumes({
      label: [VOLUME_LABEL, `${OWNER_LABEL}=${this.owner}`],
    })) {
      const key = volumeKeyOf(volume);
      if (!key) continue;
      // Under its cache's lock, like retiring and pruning (ADR 0334).
      const family = parseCacheVolumeKey(key)?.family;
      const release = await this.lockCaches(family ? [family] : []);
      try {
        if (await this.docker.removeVolume(String(volume.Name)))
          removed.push(key);
        else kept.push(key);
      } finally {
        release();
      }
    }
    this.usage.forget(removed);
    if (kept.length > 0)
      throw new Error(
        `Volumes still mounted by sandboxes were kept: ${kept.join(", ")}. Destroy those sandboxes first.`,
      );
  }
}

const PROXY_ENV: Readonly<Record<string, string>> = {
  HTTP_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
  HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
  http_proxy: `http://127.0.0.1:${PROXY_PORT}`,
  https_proxy: `http://127.0.0.1:${PROXY_PORT}`,
  NO_PROXY: "localhost,127.0.0.1,::1",
  no_proxy: "localhost,127.0.0.1,::1",
  NODE_USE_ENV_PROXY: "1",
};

/**
 * Start a forwarder (see {@link FORWARDER_SOURCE}) listening on `listen`
 * (an address, or a shell expression for one), once per boot: one whose
 * pid its ready file names is left running.
 */
function forwarderScript(args: { listen: string; name: string }): string {
  const ready = `/tmp/.work/forwarder-${args.name}.ready`;
  const log = `/tmp/.work/forwarder-${args.name}.log`;
  return [
    "mkdir -p /tmp/.work",
    `p="$(cat ${ready} 2>/dev/null)"`,
    '[ -n "$p" ] && grep -q forwarder.mjs "/proc/$p/cmdline" 2>/dev/null && exit 0',
    'runner="$(command -v bun || command -v node)" || { echo "The egress forwarder needs Bun or Node in the image" >&2; exit 1; }',
    `rm -f ${ready}`,
    `set -- "$runner" ${PROXY_MOUNT}/forwarder.mjs ${PROXY_MOUNT}/proxy.sock ${args.listen} ${PROXY_PORT} ${ready}`,
    "if command -v setsid >/dev/null 2>&1; then",
    `  setsid "$@" >${log} 2>&1 </dev/null &`,
    "else",
    `  ("$@" >${log} 2>&1 </dev/null &)`,
    "fi",
    `i=0; while [ $i -lt 100 ]; do [ -s ${ready} ] && exit 0; i=$((i+1)); sleep 0.1; done`,
    `cat ${log} >&2; exit 1`,
  ].join("\n");
}

/** The IPv4 name servers a resolv.conf names that are not on loopback. */
function remoteNameservers(file: string): string[] {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line) => {
        const [key, value] = line.trim().split(/\s+/);
        return key === "nameserver" &&
          value &&
          net.isIPv4(value) &&
          !value.startsWith("127.")
          ? [value]
          : [];
      });
  } catch {
    return [];
  }
}

/** Live provider instances of this process, by the token each records. */
const liveInstances = new Set<string>();

/**
 * Sandboxes being created, in a small file in the provider's state
 * directory (ADR 0204): each with the process and provider instance making
 * it. A sandbox whose maker is gone was never handed over.
 */
export class CreationRegistry {
  private readonly instance = randomUUID();

  constructor(private readonly file: string) {
    liveInstances.add(this.instance);
  }

  begin(id: string): void {
    this.write([
      ...this.entries().filter((entry) => entry.id !== id),
      { id, pid: process.pid, instance: this.instance },
    ]);
  }

  end(id: string): void {
    const entries = this.entries();
    if (entries.some((entry) => entry.id === id))
      this.write(entries.filter((entry) => entry.id !== id));
  }

  /**
   * Sandboxes whose maker died: a process no longer running, or an earlier
   * one that had this process's pid (a worker is often pid 1 in its
   * container), whose instance this process never made.
   */
  abandoned(): string[] {
    return this.entries()
      .filter((entry) =>
        entry.pid === process.pid
          ? !liveInstances.has(entry.instance)
          : !processAlive(entry.pid),
      )
      .map((entry) => entry.id);
  }

  private entries(): Array<{ id: string; pid: number; instance: string }> {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return Array.isArray(parsed)
        ? parsed.flatMap((entry: unknown) => {
            if (typeof entry !== "object" || entry === null) return [];
            const id = Reflect.get(entry, "id");
            const pid = Reflect.get(entry, "pid");
            const instance = Reflect.get(entry, "instance");
            return typeof id === "string" &&
              typeof pid === "number" &&
              typeof instance === "string"
              ? [{ id, pid, instance }]
              : [];
          })
        : [];
    } catch {
      return [];
    }
  }

  private write(
    entries: Array<{ id: string; pid: number; instance: string }>,
  ): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(entries), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive, someone else's.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function isRoot(user: string): boolean {
  const name = user.split(":")[0];
  return name === "root" || name === "0";
}

/** Each directory from just below `home` down to every mount point. */
function parentsWithin(home: string, targets: readonly string[]): string[] {
  const directories = new Set<string>();
  for (const target of targets) {
    let current = target;
    while (current.startsWith(`${home}/`)) {
      directories.add(current);
      current = path.posix.dirname(current);
    }
  }
  return [...directories].sort();
}

/** The agent container of a sandbox whose commands run apart (ADR 0332). */
function agentName(sandboxId: string): string {
  return `${sandboxId}-agent`;
}

function parseSeparate(raw: string): { envFiles: string[] } | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const envFiles = Reflect.get(parsed, "envFiles");
    return {
      envFiles: Array.isArray(envFiles)
        ? envFiles.filter((file): file is string => typeof file === "string")
        : [],
    };
  } catch {
    return undefined;
  }
}

function parsePolicy(raw: string): EgressPolicy | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    if (Reflect.get(parsed, "any") === true) return { any: true };
    const allow = Reflect.get(parsed, "allow");
    return Array.isArray(allow) ? { allow: allow.map(String) } : undefined;
  } catch {
    return undefined;
  }
}

function volumeKeyOf(volume: Record<string, unknown>): string | undefined {
  const labels = objectField(volume, "Labels");
  const key = labels[VOLUME_LABEL];
  return typeof key === "string" && SANDBOX_VOLUME_KEY_PATTERN.test(key)
    ? key
    : undefined;
}

function objectField(
  value: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> {
  const field = value?.[key];
  return typeof field === "object" && field !== null && !Array.isArray(field)
    ? Object.fromEntries(Object.entries(field))
    : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

async function* stdoutOf(
  frames: AsyncIterable<{ stream: string; data: Buffer }>,
): AsyncGenerator<Uint8Array> {
  for await (const frame of frames)
    if (frame.stream === "stdout") yield frame.data;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A stream that counts and hashes what passes through it (ADR 0360). */
function countingArchive(source: AsyncIterable<Uint8Array>): {
  stream: AsyncIterable<Uint8Array>;
  result: () => VolumeArchive;
} {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let digest: string | undefined;
  return {
    stream: (async function* () {
      for await (const chunk of source) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        yield chunk;
      }
      digest = hash.digest("hex");
    })(),
    result: () => {
      if (digest === undefined)
        throw new Error("The archive's stream ended before its last byte");
      return { digest, sizeBytes };
    },
  };
}

/** An async iterable as a web stream, pulled one chunk at a time. */
function streamOf(
  source: AsyncIterable<Uint8Array>,
): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

/** A web stream's chunks, read one at a time. */
async function* chunksOf(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
