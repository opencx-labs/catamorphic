import { createHash } from "node:crypto";

/**
 * What a sandbox provider gives each sandbox beyond running commands (ADR
 * 0176). Machines advertise these in their Environment binding descriptors
 * and Environments require them, so placement matches both.
 */
export const SANDBOX_CAPABILITIES = {
  /** Boots the OCI image an Environment names. */
  images: "images",
  /** Builds an image from a project Dockerfile on this machine. */
  imageBuild: "images.build",
  /** Gives each sandbox its own container runtime (`docker`, `docker compose`). */
  containers: "containers",
  /** Enforces an Environment's egress policy. */
  egressPolicy: "network.policy",
  /**
   * Widens a running sandbox's egress for a while and narrows it again,
   * closing its connections at each switch (ADR 0257): what lets a setup
   * reach its own hosts while it runs.
   */
  setupNetwork: "network.setup",
  /** Keeps volumes on the machine across sandboxes (ADR 0208). */
  volumes: "volumes",
  /**
   * Mounts an Environment's caches read only, enforced so a sandbox's root
   * cannot remount them, and fills them in a sandbox of their own (ADR 0334).
   */
  caches: "caches",
  /**
   * Streams a cache generation out as an archive and in from one (ADR
   * 0360): what lets a host's cache store keep what a trusted fill wrote
   * and bring it back on another machine.
   */
  cacheArchives: "caches.archive",
  /**
   * Runs an agent's commands in a container of their own beside the
   * agent's, sharing only the checkout (ADR 0332).
   */
  separateCommands: "commands.separate",
  /**
   * Keeps one prepared copy of each deployment and starts every run's
   * sandbox from it, so only a deployment's first run on the machine
   * installs (ADR 0365).
   */
  preparedDeployments: "deployments.prepared",
  /**
   * Says which sandboxes carry a label, from the backend's own labels, and
   * refuses a create carrying a label it answered `none` for (ADR 0373):
   * what lets a create whose answer was lost be resolved by asking.
   */
  sandboxesByLabel: "sandboxes.byLabel",
} as const;

export type SandboxCapability =
  (typeof SANDBOX_CAPABILITIES)[keyof typeof SANDBOX_CAPABILITIES];

/** A capability one machine tells another about; see {@link offeredCapabilities}. */
export type OfferedSandboxCapability = Exclude<
  SandboxCapability,
  typeof SANDBOX_CAPABILITIES.preparedDeployments
>;

/**
 * What a machine offers to work placed on it from elsewhere (a remote
 * worker's connect offer, a member's own machine): everything its provider
 * lists but prepared deployments (ADR 0365), which only the process that
 * owns the provider can use. Workflow runs stay on the control plane, so a
 * machine that is driven from afar is never asked for a copy.
 */
export function offeredCapabilities(
  capabilities: readonly SandboxCapability[] | undefined,
): OfferedSandboxCapability[] {
  return (capabilities ?? []).filter(
    (capability): capability is OfferedSandboxCapability =>
      capability !== SANDBOX_CAPABILITIES.preparedDeployments,
  );
}

/** The image a sandbox boots: a registry reference, or a reviewed Dockerfile. */
export type SandboxImage =
  | { kind: "oci"; reference: string }
  | {
      kind: "dockerfile";
      /** Project path, for messages and audit. */
      path: string;
      content: string;
      /** sha256 of `content`; names the built image in each machine's cache. */
      digest: string;
    };

/** Outbound network reach, resolved for one sandbox. */
export type SandboxEgress =
  | { mode: "open" }
  | {
      mode: "allowlist";
      /**
       * Domains, `*.suffix` patterns, or IP literals, each optionally with a
       * port (`host:443`, `[fd00::1]:8080`) that narrows it to that TCP
       * port. DNS is always allowed.
       */
      allow: readonly string[];
    };

/** An Environment's egress policy as a project declares it. */
export type EnvironmentNetworkPolicy =
  | { egress: "open" }
  | { egress: "gateway" }
  | { egress: "allowlist"; allow: readonly string[] };

const DOMAIN =
  /^(\*\.)?(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4 = /^(\d{1,3})(\.\d{1,3}){3}$/;

/** A domain, a `*.suffix` pattern, or an IPv4 literal. */
export function isEgressPattern(value: string): boolean {
  if (IPV4.test(value))
    return value.split(".").every((part) => Number(part) <= 255);
  return DOMAIN.test(value);
}

/**
 * Resolve a declared policy for a sandbox. `gateway` reaches only the
 * control plane; `allowlist` reaches the listed hosts and the control plane,
 * which is always reachable so gateway grants keep working (ADR 0175).
 */
export function resolveEgress(args: {
  policy: EnvironmentNetworkPolicy | undefined;
  gatewayHosts: readonly string[];
}): SandboxEgress {
  const policy = args.policy;
  if (!policy || policy.egress === "open") return { mode: "open" };
  const allow = [
    ...args.gatewayHosts,
    ...(policy.egress === "allowlist" ? policy.allow : []),
  ].map((host) => host.toLowerCase());
  return { mode: "allowlist", allow: [...new Set(allow)] };
}

/**
 * The policy a workspace's setup runs under (ADR 0257): the hosts its
 * `setup.network` lists and nothing else, not even the gateway or the
 * Environment's own allowlist. DNS goes through the sandbox's proxy, as
 * for any restricted policy.
 */
export function resolveSetupEgress(args: {
  allow: readonly string[];
}): SandboxEgress {
  return {
    mode: "allowlist",
    allow: [...new Set(args.allow.map((host) => host.toLowerCase()))],
  };
}

/** Whether two resolved policies admit the same hosts, whatever their order. */
export function sameEgress(left: SandboxEgress, right: SandboxEgress): boolean {
  if (left.mode === "open" || right.mode === "open")
    return left.mode === right.mode;
  const hosts = new Set(left.allow);
  return (
    hosts.size === new Set(right.allow).size &&
    right.allow.every((host) => hosts.has(host))
  );
}

/**
 * The host and port of a URL (`work.acme.com:443`, `[::1]:8787`), for
 * `gatewayHosts`: sandboxes reach the gateway there and nowhere else on
 * that host.
 */
export function gatewayHostOf(url: string): string {
  const parsed = new URL(url);
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return `${parsed.hostname}:${port}`.toLowerCase();
}

export function dockerfileDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** The reference a built Dockerfile image carries in a machine's cache. */
export function dockerfileImageReference(digest: string): string {
  return `work.local/images:${digest.slice(0, 40)}`;
}

/**
 * Sandboxing: what may leave an agent's sandbox (ADR 0176, named in ADR 0182).
 * Ordered from narrowest to widest. An agent may run anything inside its own
 * sandbox at every level; the level governs what crosses the boundary.
 * - `contained`: nothing leaves (no checkpoint, store upload, proposal or
 *   push; connection actions only read).
 * - `propose`: may propose changes, never deploy or publish.
 * - `publish`: everything bindings and roles allow.
 */
export const SANDBOXING_LEVELS = ["contained", "propose", "publish"] as const;
export type Sandboxing = (typeof SANDBOXING_LEVELS)[number];

/** Whether an agent at `sandboxing` may take an action that needs `required`. */
export function sandboxingAllows(args: {
  sandboxing: Sandboxing;
  required: Sandboxing;
}): boolean {
  return (
    SANDBOXING_LEVELS.indexOf(args.sandboxing) >=
    SANDBOXING_LEVELS.indexOf(args.required)
  );
}

/** The readable refusal an agent sees at a boundary its sandboxing keeps closed. */
export function sandboxingRefusal(args: {
  sandboxing: Sandboxing;
  action: string;
}): string {
  return args.sandboxing === "contained"
    ? `This agent's sandboxing is contained: it may inspect and run anything inside its own sandbox, but not ${args.action}. Report what you found instead.`
    : `This agent's sandboxing is propose: it may propose changes, but not ${args.action}. Propose the change for someone who may publish it.`;
}
