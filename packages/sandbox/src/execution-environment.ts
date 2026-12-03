import type { MachineDisk } from "./disk.js";
import {
  isSignInCapability,
  type SandboxProvider,
  type SignInHarness,
} from "./types.js";

export type WorkloadKind = "agent" | "workflow";
export type EnvironmentTrust = "local" | "managed";
export type EnvironmentIsolation = "none" | "process" | "sandbox";
export type AgentExecutionTopology =
  | "controller"
  | "contained"
  | "native"
  | "external";

export interface EnvironmentResourcePolicy {
  cpuMillis?: number;
  memoryMb?: number;
  storageMb?: number;
  gpu?: boolean;
  /**
   * The longest one foreground command may run (ADR 0174): an agent's
   * shell command, a workflow step's sandbox command. Background processes
   * are bounded by their sandbox's lifetime instead.
   */
  commandTimeoutSeconds?: number;
  maxConcurrency?: number;
}

/** Public, non-secret description of one host-owned Environment binding. */
export interface EnvironmentBinding {
  id: string;
  label: string;
  description?: string;
  trust: EnvironmentTrust;
  isolation: EnvironmentIsolation;
  workloads: readonly WorkloadKind[];
  agentTopologies: readonly AgentExecutionTopology[];
  capabilities: readonly string[];
  resources: EnvironmentResourcePolicy;
  resourceLimits?: readonly ("cpuMillis" | "memoryMb" | "storageMb" | "gpu")[];
  /** Host-assigned labels an Environment's `pool` selects on (ADR 0167). */
  labels?: Readonly<Record<string, string>>;
  /** Host placement revision, checked again when capacity is reserved. */
  admissionRevision?: string;
  /**
   * What runs the machine's sandboxes and why it was chosen (ADR 0204),
   * for operators: `microsandbox`, `container` with its runtime (`runsc`,
   * `runc`), or `local-process`.
   */
  backend?: { kind: string; runtime?: string; reason?: string };
}

/** Internal realization. Provider objects never cross an API boundary. */
export interface EnvironmentRuntimeBinding {
  descriptor: EnvironmentBinding;
  /** Physical placement selected by the host, never a user-supplied endpoint. */
  workerNodeId?: string;
  workerLeaseToken?: string;
  sandboxProvider?: SandboxProvider;
  /**
   * The host placed the owner's work on a machine no one else's work
   * reaches (ADR 0167 access naming only that person, or for a project's
   * own work only that project), so it may hold the owner's personal
   * credentials (ADR 0184) and the Environment's secrets (ADR 0206).
   */
  servesOnlyOwner?: boolean;
  /**
   * The host lets this placement hold its owner's own harness sign-in (ADR
   * 0213): a machine of theirs alone, or a single person's server whose
   * operator accepted personal credentials on it. Never a machine several
   * people's sign-ins would share.
   */
  ownSignIns?: boolean;
  /**
   * What a sandbox placed here may use when its Environment names no
   * `limits` (ADR 0362): the machine's whole budget on a machine whose
   * principals name one owner, set by the host that knows whom the machine
   * serves. Absent, a sandbox's ceiling is what its work reserves.
   */
  ceiling?: EnvironmentLimits;
}

/**
 * What a machine offers beside its sandbox provider's own capabilities
 * (ADR 0184), advertised in its binding descriptor like them.
 */
export const MACHINE_CAPABILITIES = {
  /**
   * The operator lets members' own sign-ins run on this machine although
   * it runs several people's work as processes (ADR 0199).
   */
  personalCredentials: "credentials.personal",
  /** The machine's sandboxes can mount members' own sign-ins (ADR 0199). */
  signIns: "sign-ins",
  /** The Claude Code CLI is on the machine's path. */
  claudeCode: "harness.claude-code",
  /** The Codex CLI is on the machine's path. */
  codex: "harness.codex",
  /**
   * The machine reports its disk (ADR 0336), so admission keeps its floor
   * and reserves an Environment's `storageMb` there.
   */
  disk: "disk",
  /**
   * The machine measures its disk and has no measurement yet (ADR 0369):
   * `disk` follows with its first report. Work that reserves storage waits
   * for that report, rather than finding the machine unable to run it.
   */
  diskPending: "disk.pending",
} as const;

export type MachineCapability =
  (typeof MACHINE_CAPABILITIES)[keyof typeof MACHINE_CAPABILITIES];

/** The machine capability saying a harness's CLI is installed. */
export function harnessCapability(harness: SignInHarness): string {
  return harness === "codex"
    ? MACHINE_CAPABILITIES.codex
    : MACHINE_CAPABILITIES.claudeCode;
}

/**
 * A sandbox's ceiling (ADR 0362): what it may use, as opposed to what its
 * work reserves (`resources`). Same units and provider rules as resources.
 */
export interface EnvironmentLimits {
  cpuMillis?: number;
  memoryMb?: number;
}

export interface EnvironmentRequirements {
  workload: WorkloadKind;
  topology?: AgentExecutionTopology;
  trust?: EnvironmentTrust;
  isolation?: EnvironmentIsolation;
  capabilities?: readonly string[];
  /** What admission reserves against a machine's budget. */
  resources?: EnvironmentResourcePolicy;
  /**
   * The sandbox's ceiling (ADR 0362), at least what it reserves. Placement
   * never gives more than the machine's budget.
   */
  limits?: EnvironmentLimits;
}

/**
 * Why a machine's disk refused work (ADR 0336): its report, what the work
 * reserves of it, and the floor that held it (the critical floor for a
 * workflow run).
 */
export interface DiskShortfall {
  disk: MachineDisk;
  storageMb?: number;
  floorBytes: number;
}

/**
 * Machines that are online and open to a piece of work and cannot run it
 * (ADR 0369): how many were judged, the one closest to fitting, and what it
 * lacks, in words a person can act on.
 */
export interface EnvironmentUnfit {
  /** The machine the reasons were judged against: the closest to fitting. */
  machine: { id: string; label: string };
  /** How many machines online and open to the work were judged. */
  machines: number;
  reasons: readonly string[];
}

/**
 * A host's answer to where a piece of work runs (ADR 0369). Exactly one of:
 *
 * - `placed`: on this machine.
 * - `absent`: no machine online and open to the work can take it yet, and
 *   one may still come (a machine is starting, a host makes machines for
 *   waiting work, a member has not signed in on theirs). The work may wait.
 *   `unfit` says why the machines that are online do not fit, when some are.
 * - `full`: a machine that can run it is online and has no room now. The
 *   work may wait.
 * - `incompatible`: machines open to the work are online, none can ever run
 *   it, and no other will come. Waiting would never end.
 */
export type EnvironmentPlacement =
  | { kind: "placed"; binding: EnvironmentRuntimeBinding }
  | { kind: "absent"; unfit?: EnvironmentUnfit }
  | {
      kind: "full";
      /** The machine that had no room. */
      machine: { id: string };
      /** Its disk was what refused the work (ADR 0336). */
      short?: DiskShortfall;
    }
  | { kind: "incompatible"; unfit: EnvironmentUnfit };

export interface EnvironmentProvider {
  get(args: {
    tenantId: string;
    projectId?: string;
    /**
     * Whose work this is: the session owner. Absent for project-owned work,
     * which only nodes open to anyone or to `projectId` take (ADR 0167,
     * 0173).
     */
    ownerUserId?: string;
    /**
     * The chat key of a project's own chat (ADR 0173), so a node that is
     * for one key of the project takes it (ADR 0349).
     */
    chatKey?: string;
    clientRunnerId?: string;
    /** Resolve an existing Allocation's binding again, by its id. */
    allocationBindingId?: string;
    /** Node labels the Environment selects; every key must match. */
    pool: Readonly<Record<string, string>>;
    /** Never fall back past the narrowest nodes open to the owner. */
    strict?: boolean;
    requirements?: EnvironmentRequirements;
    /** Preserve an existing Allocation's physical owner when resolving a pool. */
    workerNodeId?: string;
    /**
     * A machine preparation (ADR 0360, 0372): the project's own trusted
     * work with no chat key, naming its machine (`workerNodeId`). A machine
     * for one of the project's chat keys, or a spare, takes it too, held
     * to its full disk floor whatever the workload.
     */
    prepare?: boolean;
    /**
     * The Environment's name, so a host can prefer a machine prepared for
     * it (ADR 0360). Never a requirement.
     */
    environment?: string;
  }): Promise<EnvironmentPlacement> | EnvironmentPlacement;
}

/**
 * The placement answer of a host whose machines are a fixed set (ADR 0369):
 * the first candidate that satisfies the requirements; `incompatible` when
 * there are candidates and none does, since no other machine will come;
 * `absent` when there are none.
 */
export function placeAmong(args: {
  candidates: readonly EnvironmentRuntimeBinding[];
  requirements?: EnvironmentRequirements;
}): EnvironmentPlacement {
  const { requirements } = args;
  const judged = args.candidates
    .filter((binding) => takesWorkload(binding.descriptor, requirements))
    .map((binding) => ({
      binding,
      reasons: unfitReasons(binding.descriptor, requirements),
      ready: !notYet(binding.descriptor, requirements),
    }));
  const fits = judged.find(
    (entry) => entry.ready && entry.reasons.length === 0,
  );
  if (fits) return { kind: "placed", binding: fits.binding };
  const unfit = closestUnfit(
    judged
      .filter((entry) => entry.reasons.length > 0)
      .map((entry) => ({
        machine: {
          id: entry.binding.descriptor.id,
          label: entry.binding.descriptor.label,
        },
        reasons: entry.reasons,
      })),
  );
  // One that lacks only its owner's sign-in or its first disk report may
  // yet take it.
  if (judged.some((entry) => entry.reasons.length === 0) || !unfit)
    return { kind: "absent", ...(unfit ? { unfit } : {}) };
  return { kind: "incompatible", unfit };
}

/**
 * Whether a machine takes this kind of work at all (ADR 0164): a machine
 * kept for workflow runs is not one an agent's work is judged against, any
 * more than one of another pool.
 */
export function takesWorkload(
  binding: EnvironmentBinding,
  requirements: EnvironmentRequirements | undefined,
): boolean {
  return !requirements || binding.workloads.includes(requirements.workload);
}

/**
 * Whether a machine lacks only time for this work: its owner's sign-in is
 * required and not reported there yet (ADR 0199). Such a machine is not
 * open to the work yet, rather than unable to run it: a sign-in comes and
 * goes, unlike what a machine is.
 */
export function awaitsSignIn(
  binding: EnvironmentBinding,
  requirements: EnvironmentRequirements | undefined,
): boolean {
  return (requirements?.capabilities ?? []).some(
    (capability) =>
      isSignInCapability(capability) &&
      !binding.capabilities.includes(capability),
  );
}

/**
 * Whether a machine lacks only its first disk report for this work (ADR
 * 0369): the work reserves storage, the machine cannot limit it, and it
 * measures its disk and has not reported yet.
 */
export function awaitsDiskReport(
  binding: EnvironmentBinding,
  requirements: EnvironmentRequirements | undefined,
): boolean {
  return (
    Boolean(requirements?.resources?.storageMb) &&
    !binding.resourceLimits?.includes("storageMb") &&
    !binding.capabilities.includes(MACHINE_CAPABILITIES.disk) &&
    binding.capabilities.includes(MACHINE_CAPABILITIES.diskPending)
  );
}

/**
 * Whether a machine that could run the work does not take it yet, for a
 * reason that passes by itself: its owner's sign-in, or its first disk
 * report. Such a machine is neither placed on nor called unfit.
 */
export function notYet(
  binding: EnvironmentBinding,
  requirements: EnvironmentRequirements | undefined,
): boolean {
  return (
    awaitsSignIn(binding, requirements) ||
    awaitsDiskReport(binding, requirements)
  );
}

/**
 * What a machine lacks for a piece of work for as long as it is the machine
 * it is (ADR 0369): every reason {@link environmentSatisfies} gives but
 * those {@link notYet} tells, a missing sign-in and a disk not reported
 * yet. None when it could run the work.
 */
export function unfitReasons(
  binding: EnvironmentBinding,
  requirements: EnvironmentRequirements | undefined,
): readonly string[] {
  if (!requirements) return [];
  // Judged as it will be once its disk is reported.
  const judged = awaitsDiskReport(binding, requirements)
    ? {
        ...binding,
        capabilities: [...binding.capabilities, MACHINE_CAPABILITIES.disk],
      }
    : binding;
  const compatibility = environmentSatisfies(judged, {
    ...requirements,
    capabilities: (requirements.capabilities ?? []).filter(
      (capability) => !isSignInCapability(capability),
    ),
  });
  return compatibility.compatible ? [] : compatibility.reasons;
}

/**
 * Of machines that cannot run a piece of work, the one closest to fitting
 * (the fewest reasons; the first of equals), with how many were judged.
 */
export function closestUnfit(
  judged: readonly {
    machine: { id: string; label: string };
    reasons: readonly string[];
  }[],
): EnvironmentUnfit | undefined {
  const [first, ...rest] = judged;
  if (!first) return undefined;
  const closest = rest.reduce(
    (best, entry) =>
      entry.reasons.length < best.reasons.length ? entry : best,
    first,
  );
  return {
    machine: closest.machine,
    machines: judged.length,
    reasons: closest.reasons,
  };
}

/**
 * What an unfit answer says to a person: which machine was judged and what
 * it lacks.
 */
export function describeUnfit(unfit: EnvironmentUnfit): string {
  const reasons = unfit.reasons.join("; ");
  return unfit.machines === 1
    ? `'${unfit.machine.label}', the only machine online and open to this work, cannot run it: ${reasons}`
    : `none of the ${unfit.machines} machines online and open to this work can run it. The closest, '${unfit.machine.label}': ${reasons}`;
}

/** Whether a binding's labels satisfy an Environment's pool selector. */
export function poolMatches(
  labels: Readonly<Record<string, string>> | undefined,
  pool: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(pool).every(([key, value]) => labels?.[key] === value);
}

/**
 * Whose work a node takes (ADRs 0167, 0349): anyone's, or named users'
 * work, named projects' own work (project chats and automations, ADR
 * 0173), and single chats of a project by their chat key. Host state,
 * never declared by the node itself. All three lists empty: nobody's.
 */
export type NodeAccess =
  | { everyone: true }
  | {
      everyone?: false;
      users: readonly string[];
      /** Projects whose own work (project chats, automations) it takes. */
      projects: readonly string[];
      /** Single chats of a project it takes, by their chat key. */
      keys: readonly { project: string; key: string }[];
    };

/**
 * How narrowly a node serves a piece of work, narrowest first: 0 for a
 * node of this one chat key alone, 1 for a node of the owner's alone (one
 * user, or for a project's own work that one project), 2 for one shared
 * with other named users, projects or keys, 3 for a node open to anyone,
 * undefined when the node does not take the work. A member's work never
 * lands on a node opened only to projects or keys. A machine preparation
 * (`prepare`) is the project's own trusted work with no chat key: a node
 * that is for one of the project's keys takes it too, since that key's
 * sandboxes use what it prepares (ADRs 0360, 0372).
 */
export type AccessTier = 0 | 1 | 2 | 3;

export function accessTier(args: {
  access: NodeAccess;
  /** The work's owner; absent for a project's own work. */
  owner: { userId: string } | undefined;
  projectId?: string;
  /** The chat key of a project's own chat. */
  chatKey?: string;
  /** A machine preparation of the project (ADR 0360). */
  prepare?: boolean;
}): AccessTier | undefined {
  const { access, owner } = args;
  if (access.everyone) return 3;
  const principals =
    access.users.length + access.projects.length + access.keys.length;
  if (owner) {
    if (!access.users.includes(owner.userId)) return undefined;
    return principals === 1 ? 1 : 2;
  }
  if (!args.projectId) return undefined;
  const keyed =
    args.chatKey !== undefined &&
    access.keys.some(
      (entry) => entry.project === args.projectId && entry.key === args.chatKey,
    );
  const project = access.projects.includes(args.projectId);
  const prepared =
    args.prepare === true &&
    access.keys.some((entry) => entry.project === args.projectId);
  if (!keyed && !project && !prepared) return undefined;
  if (principals > 1) return 2;
  return keyed ? 0 : 1;
}

/**
 * The node takes no one else's work (ADRs 0184, 0206): it is for this
 * owner alone, or for this one chat key alone.
 */
export function servesOnlyThisOwner(tier: AccessTier | undefined): boolean {
  return tier === 0 || tier === 1;
}

/**
 * Candidates the owner may use, narrowest first. `strict` keeps only the
 * narrowest tier present, so a full dedicated machine never spills onto a
 * shared one.
 */
export function placementOrder<T>(
  candidates: readonly T[],
  tier: (candidate: T) => AccessTier | undefined,
  options?: { strict?: boolean },
): T[] {
  const ranked = candidates
    .map((candidate) => ({ candidate, tier: tier(candidate) }))
    .filter(
      (entry): entry is { candidate: T; tier: AccessTier } =>
        entry.tier !== undefined,
    )
    .sort((left, right) => left.tier - right.tier);
  const narrowest = ranked[0]?.tier;
  return ranked
    .filter((entry) => !options?.strict || entry.tier === narrowest)
    .map((entry) => entry.candidate);
}

export type EnvironmentCompatibility =
  | { compatible: true }
  | { compatible: false; reasons: string[] };

const trustRank: Record<EnvironmentTrust, number> = {
  local: 0,
  managed: 1,
};

const isolationRank: Record<EnvironmentIsolation, number> = {
  none: 0,
  process: 1,
  sandbox: 2,
};

export function environmentSatisfies(
  binding: EnvironmentBinding,
  requirements: EnvironmentRequirements,
): EnvironmentCompatibility {
  const reasons: string[] = [];
  if (
    requirements.topology === "native" &&
    (["cpuMillis", "memoryMb", "storageMb", "gpu"].some((key) =>
      Object.entries(requirements.resources ?? {}).some(
        ([name, value]) => name === key && Boolean(value),
      ),
    ) ||
      Object.values(requirements.limits ?? {}).some(Boolean))
  ) {
    reasons.push(
      "Native agent execution does not enforce sandbox resource limits; choose a controller agent",
    );
  }
  for (const key of ["cpuMillis", "memoryMb", "storageMb", "gpu"] as const) {
    if (
      requirements.resources?.[key] &&
      !binding.resourceLimits?.includes(key) &&
      // Storage is reserved where it cannot be enforced, on a machine that
      // reports its disk (ADR 0336).
      !(key === "storageMb" && binding.capabilities.includes("disk"))
    ) {
      reasons.push(
        key === "storageMb"
          ? `It asks for ${amount(requirements.resources.storageMb ?? 0)} MB of storage, which this machine can neither limit nor reserve (it reports no disk)`
          : cannotLimit(key),
      );
    }
  }
  for (const key of ["cpuMillis", "memoryMb"] as const) {
    if (
      requirements.limits?.[key] &&
      !requirements.resources?.[key] &&
      !binding.resourceLimits?.includes(key)
    )
      reasons.push(cannotLimit(key));
  }
  if (!binding.workloads.includes(requirements.workload)) {
    reasons.push(`Workload '${requirements.workload}' is not supported`);
  }
  if (
    requirements.topology &&
    !binding.agentTopologies.includes(requirements.topology)
  ) {
    reasons.push(`Agent topology '${requirements.topology}' is not supported`);
  }
  if (
    requirements.trust &&
    trustRank[binding.trust] < trustRank[requirements.trust]
  ) {
    reasons.push(`Trust level '${requirements.trust}' is required`);
  }
  if (
    requirements.isolation &&
    isolationRank[binding.isolation] < isolationRank[requirements.isolation]
  ) {
    reasons.push(`Isolation level '${requirements.isolation}' is required`);
  }
  for (const capability of requirements.capabilities ?? []) {
    if (!binding.capabilities.includes(capability)) {
      reasons.push(`Capability '${capability}' is not available`);
    }
  }
  compareResource({
    requested: requirements.resources?.cpuMillis,
    ceiling: binding.resources.cpuMillis,
    asks: (value) => `${value} millicores of CPU`,
    offers: (value) => `offers ${value} millicores`,
    reasons,
  });
  compareResource({
    requested: requirements.resources?.memoryMb,
    ceiling: binding.resources.memoryMb,
    asks: (value) => `${value} MB of memory`,
    offers: (value) => `offers ${value} MB`,
    reasons,
  });
  compareResource({
    requested: requirements.resources?.storageMb,
    ceiling: binding.resources.storageMb,
    asks: (value) => `${value} MB of storage`,
    offers: (value) => `can reserve ${value} MB`,
    reasons,
  });
  compareResource({
    requested: requirements.resources?.commandTimeoutSeconds,
    ceiling: binding.resources.commandTimeoutSeconds,
    asks: (value) => `commands that run up to ${value} seconds`,
    offers: (value) => `allows ${value} seconds`,
    reasons,
  });
  compareResource({
    requested: requirements.resources?.maxConcurrency,
    ceiling: binding.resources.maxConcurrency,
    asks: (value) => `${value} at once`,
    offers: (value) => `allows ${value}`,
    reasons,
  });
  if (requirements.resources?.gpu && !binding.resources.gpu) {
    reasons.push("A GPU is required but unavailable");
  }
  return reasons.length === 0
    ? { compatible: true }
    : { compatible: false, reasons };
}

/** A requested amount over a machine's ceiling, said as both numbers. */
function compareResource(args: {
  requested: number | undefined;
  ceiling: number | undefined;
  asks: (value: string) => string;
  offers: (value: string) => string;
  reasons: string[];
}): void {
  if (
    args.requested !== undefined &&
    args.ceiling !== undefined &&
    args.requested > args.ceiling
  ) {
    args.reasons.push(
      `It asks for ${args.asks(amount(args.requested))} and this machine ${args.offers(amount(args.ceiling))}`,
    );
  }
}

const RESOURCE_NAMES = {
  cpuMillis: "CPU (cpuMillis)",
  memoryMb: "memory (memoryMb)",
  storageMb: "storage (storageMb)",
  gpu: "a GPU (gpu)",
} as const;

/** A limit the machine's sandboxes cannot hold work to. */
function cannotLimit(key: keyof typeof RESOURCE_NAMES): string {
  return `It sets ${RESOURCE_NAMES[key]}, which this machine's sandboxes cannot limit`;
}

/** A number as a person reads it: 57,344. */
function amount(value: number): string {
  return value.toLocaleString("en-US");
}
