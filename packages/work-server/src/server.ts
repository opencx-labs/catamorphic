import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ACTIVE_TURN_STATUSES } from "@catamorphic/agent-protocol";
import type { AgentCapabilityOptions } from "@catamorphic/core";
import {
  type CacheStore,
  type ConnectionActionGuard,
  type ConnectionProvider,
  FULL_TOKEN_SCOPE,
  hasTokenScope,
  type Identity,
  type ModelRequestRewrite,
  projectPrincipalIdentity,
  startEventDispatcher,
  TransfersService,
  tokenScopesOf,
  WorkerNodesService,
  withTokenScopes,
} from "@catamorphic/core";
import {
  createDatabase,
  type DB,
  DEFAULT_SCHEMA,
  migrateToLatest,
  withStorableParameters,
} from "@catamorphic/db";
import {
  catamorphicPlugin,
  createApp,
  identityFromBearer,
  instrumentHttpServer,
  serveSpaDist,
} from "@catamorphic/fastify-plugin";
import { gatewayHostOf, MACHINE_CAPABILITIES } from "@catamorphic/sandbox";
import {
  aiToolCall,
  aiToolKind,
  assertNativeGit,
  builtinModelConnectionProviders,
  type Catamorphic,
  type CreateCatamorphicConfig,
  connectionAuthorizationPage,
  createCatamorphic,
  DIRECTORY_TRIGGER_KINDS,
  defineGithubConnectionProvider,
  EncryptedCredentialVault,
  FsBackend,
  FsBundleStore,
  type GithubConnectionOptions,
  githubCodeHost,
  MACHINE_TRIGGER_KINDS,
  machineEventProjects,
  machineProjectEvent,
  ObjectRemoteBackend,
  type ObjectStore,
  PostgresObjectStore,
  PROJECT_TRIGGER_KINDS,
  ProjectManager,
  prepareScratchRoot,
  SESSION_TRIGGER_KINDS,
  schedule,
  webhook,
} from "@catamorphic/server-sdk";
import { createPushTransport } from "@catamorphic/server-sdk/web-push";
import { PROJECT_AGENTS_DIR } from "@catamorphic/workflow/project-layout";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { Kysely, PGliteDialect, sql, WithSchemaPlugin } from "kysely";
import { z } from "zod";
import { WorkAdmissionService } from "./admission/admission-service.js";
import { registerWorkAdmissionRoutes } from "./admission/routes.js";
import { workAgentCapabilities } from "./agent-capabilities.js";
import { buildAgentRegistry } from "./agents.js";
import { parseWorkAuthConfig } from "./auth/auth-config.js";
import { openWorkAuthDatabase } from "./auth/auth-database.js";
import { trustedProxies } from "./auth/client-address.js";
import { registerWorkAuthRoutes } from "./auth/fastify-auth.js";
import {
  createWorkAuth,
  loadWorkAuthSecret,
  verifiedUserIdForEmail,
} from "./auth/work-auth.js";
import type { WorkAuth } from "./auth/work-auth-types.js";
import { workMark } from "./brand.js";
import {
  registerWorkMachine,
  workAuthorityId,
  workPushKeys,
} from "./cluster.js";
import { startCompanyProjectSync } from "./company-sync.js";
import type { WorkServerConfig } from "./config.js";
import { EncryptedFileCredentialVault } from "./credential-vault.js";
import {
  agentsReachMachine,
  resolveExecutionSettings,
  workExecution,
} from "./execution-config.js";
import {
  gatewayProviders,
  parseGatewayConfig,
} from "./gateway/gateway-config.js";
import { AccountLifecycle } from "./identity/account-lifecycle.js";
import { registerAdministratorRoutes } from "./identity/administrator-routes.js";
import { WorkAdministrators } from "./identity/administrators.js";
import type { DirectoryProvider } from "./identity/directory.js";
import { GoogleWorkspaceDirectory } from "./identity/google-directory.js";
import type {
  MachineEvent,
  MachinesHook,
  PersonFacts,
} from "./machines/contract.js";
import { WorkMachines, workMachineWorld } from "./machines/work-machines.js";
import { originBytesStore, registerOriginSetup } from "./origin-storage.js";
import { registerConnectionSetup } from "./setup/connections.js";
import { registerGithubAppSetup } from "./setup/github-app.js";
import {
  registerMachineAdministration,
  registerMachineSetup,
} from "./setup/machines.js";
import {
  loadWorkOperatorSecret,
  verifyWorkOperatorSecret,
} from "./setup/operator-access.js";
import {
  GrantWorkMembershipInputSchema,
  grantWorkMembership,
  ProvisionWorkUserInputSchema,
  provisionWorkUser,
} from "./setup/provision.js";
import {
  ProvisionWorkProjectInputSchema,
  provisionWorkProject,
} from "./setup/provision-project.js";
import { registerShareRoutes } from "./shares/share-routes.js";
import { shareTools } from "./shares/share-tools.js";
import { WorkSharesService } from "./shares/shares-service.js";
import { RUNNING_TIME_FILE, startDiskCare } from "./workers/disk-care.js";
import { HarnessSignIns } from "./workers/harness-sign-ins.js";
import { registerMemberMachineRoutes } from "./workers/member-machine-routes.js";
import { MemberMachines } from "./workers/member-machines.js";
import { signInCapabilities } from "./workers/sign-ins.js";
import {
  listeningUrl,
  registerTransferRoutes,
  transferUrl,
} from "./workers/transfer-routes.js";
import { startVolumePruning } from "./workers/volume-pruning.js";
import {
  WORKER_NODE_PREFIX,
  WorkWorkerRegistry,
} from "./workers/worker-registry.js";
import { registerWorkerRoutes } from "./workers/worker-routes.js";

/**
 * The Work server, a composable Catamorphic host (ADR 0059, 0159): everything on disk under one
 * data dir, zero external services. PGlite for the database, bare git
 * repos for project origins, local-process execution (the container is
 * the sandbox, single-tenant only per ADR 0047), Work server OAuth, and ordinary
 * project-role administration.
 */

/** Single-tenant, like the desktop: one fixed tenant for the machine. */
export const SERVER_TENANT_ID = "00000000-0000-4000-8000-0000000005e1";

const SETUP_AGENT_USER = "work-setup-agent";
/**
 * How long a stopping server lets the model calls it took finish (ADR
 * 0367), inside the time its turns have to stop: one still streaming then
 * ends with the process.
 */
const MODEL_CALLS_FINISH_MS = 10_000;

/**
 * Extension points for a custom Work server (ADR 0160). Hooks add behavior;
 * they cannot bypass sign-in, admission, membership resolution, or fencing.
 */
export interface WorkServerHooks {
  agentCapabilities?: AgentCapabilityOptions;
  /** Workflow host calls and run capabilities, using the existing SDK contract. */
  capabilityProviders?: CreateCatamorphicConfig["capabilityProviders"];
  /** Added to the connections declared in `config.gateway`. */
  connectionProviders?: readonly ConnectionProvider[];
  /**
   * The built-in `github` connection provider (ADR 0177): an Enterprise
   * Server's URLs, the App's OAuth client for members' own connections, or
   * a `fetch` for tests. GitHub is always available as a connection; its
   * App installation is the `github` service connection an administrator
   * connects.
   */
  github?: GithubConnectionOptions;
  /**
   * Host code run when a project is created and deleted (ADRs 0046, 0331):
   * provision what the project needs (a schema, a bucket) and return its
   * credentials as project secrets, then clean it up on delete. Work
   * retries a cleanup until it reports done.
   */
  projectHooks?: CreateCatamorphicConfig["projectHooks"];
  /** Replace or extend the files seeded into new projects (ADR 0049). */
  projectSeeds?: (
    defaults: Readonly<Record<string, string>>,
  ) => Record<string, string>;
  /**
   * Checks on every brokered connection action from agents and workflows
   * (ADR 0162): a query policy, a model classifier, a rate limit. Guards
   * are host code; Work ships none (ADR 0183). A throwing guard denies; one
   * slower than `config.connectionGuardTimeoutMs` escalates to a person.
   */
  connectionGuards?: readonly ConnectionActionGuard[];
  /**
   * Rewrites of model request bodies through the gateway, in order, before
   * its policy reads them and after nothing else (ADR 0256): pin the
   * providers OpenRouter may route to, per project or session. They apply
   * to every model connection of their `kinds`, configured or built in; a
   * connection's own `override` in WORK_GATEWAY_CONFIG has the last word.
   */
  modelRequestRewrites?: readonly ModelRequestRewrite[];
  /**
   * Credential vault keys from a key service (for example a KMS unwrap at
   * boot), current first. Overrides `config.vaultKeys`.
   */
  vaultKeys?: () => Promise<Uint8Array[]>;
  /**
   * Upstream directories beyond the configured Google Workspace ones, each
   * governing the accounts of one sign-in provider (ADR 0161).
   */
  directories?: readonly DirectoryProvider[];
  /**
   * The host's machines (ADR 0349): `plan` decides which machines should
   * exist from the facts Work gives it, and `create`, `destroy`, `stop`,
   * `start` and `describe` are the calls that touch the host's cloud.
   * Work sequences them and keeps them safe; it integrates with no cloud
   * and no directory itself. Recipes for common clouds and policies are
   * registry packs. With no hook, machines are enrolled by hand.
   */
  machines?: MachinesHook;
  /**
   * The host's cache store (ADR 0360): where every machine's copy of an
   * Environment cache can come from. After a trusted fill publishes a cache
   * on one machine Work saves it there, and a machine that lacks the cache
   * restores it from there before it fills from nothing. Two verbs, `save`
   * and `restore`, over streams; the registry ships one for a shared
   * directory. Archives pass through this server on their way, a cache's
   * size at a time. With no store, every machine fills its own.
   */
  cacheStore?: CacheStore;
  /**
   * Where projects' Git bytes go on a server with network Postgres (ADR
   * 0376): single objects and the parts of packs, which are most of an
   * origin's size. Refs, pack descriptions and the records of where
   * histories end stay in Postgres, which compares and swaps them. It
   * overrides `config.originBucket`. With neither, Postgres keeps the
   * bytes too. Bytes written before it was set are read from Postgres
   * until the operator moves them (`POST /_work/operator/origins/move-bytes`).
   */
  originBytes?: ObjectStore;
  /** Mount additional host routes on the public application. */
  routes?: (args: {
    app: FastifyInstance;
    catamorphic: Catamorphic;
  }) => void | Promise<void>;
}

export interface WorkServerOptions {
  config: WorkServerConfig;
  hooks?: WorkServerHooks;
  log?: (line: string) => void;
}

export interface WorkServer {
  /** Public application, OAuth, PWA, and scoped Catamorphic API. */
  app: FastifyInstance;
  /** Machine-local setup API. The host must bind this only to loopback. */
  operatorApp: FastifyInstance;
  catamorphic: Catamorphic;
  /** Work server authentication and OAuth authorization server. */
  workAuth: WorkAuth;
  /** Account lifecycle: directory standing, disabling, sweeps (ADR 0161). */
  accounts: AccountLifecycle;
  /** Guest-provider accounts may view shares only (ADR 0165). */
  isGuest(userId: string): Promise<boolean>;
  agentsDescription: string;
  /**
   * Resolves when a replica's machine lease is lost: lapsed or disabled,
   * it can never be renewed, so the host should shut down and let its
   * supervisor start a fresh process (ADR 0190). A single server never
   * loses its lease; it takes it again after a lapse.
   */
  lost: Promise<void>;
  shutdown(): Promise<void>;
}

export async function createWorkServer(
  options: WorkServerOptions,
): Promise<WorkServer> {
  const disposers: Array<() => Promise<unknown>> = [];
  // What stops while everything else still serves (ADR 0367), whatever
  // order the rest was built in: this process's turns are handed back or
  // settled, and the model calls it took finish, before the listener stops
  // answering workers and sandboxes and before any database closes.
  const leaving: Array<() => Promise<unknown>> = [];
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      const errors: unknown[] = [];
      for (const dispose of [...leaving, ...disposers.reverse()]) {
        try {
          await dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length)
        throw new AggregateError(errors, "Server cleanup failed");
    })());
  try {
    return await createWorkServerInner(options, disposers, close, leaving);
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function createWorkServerInner(
  options: WorkServerOptions,
  disposers: Array<() => Promise<unknown>>,
  close: () => Promise<void>,
  leaving: Array<() => Promise<unknown>>,
): Promise<WorkServer> {
  const { config, hooks = {} } = options;
  const log = options.log ?? (() => {});
  const data = config.dataDir;
  const publicBase = config.publicBases[0] ?? "http://127.0.0.1:4700";
  // A replica's own address, for the others to relay transfers to (ADR
  // 0375): never the address every replica shares behind a balancer.
  if (
    config.replicaUrl &&
    config.publicBases.some(
      (base) => base.replace(/\/+$/, "") === config.replicaUrl,
    )
  )
    throw new Error(
      "WORK_REPLICA_URL is this replica's own address, which the other replicas reach it on; it cannot be the public URL every replica shares",
    );
  // Every project is kept with the Git program (ADR 0356): a server
  // without one, or with one too old, says so now instead of failing its
  // first project.
  const git = await assertNativeGit();
  log(`Git ${git.version}`);
  // Every operation's temporary repositories and files go on the data
  // disk, never in a temporary folder that may be memory, and what a
  // stopped process left there goes now (ADR 0374).
  await prepareScratchRoot({ directory: path.join(data, "tmp") });
  // Config is data, validated by the schemas the image's files use; only
  // the image's environment layer reads files for it (ADR 0183).
  const workAuthConfig = parseWorkAuthConfig(config.auth ?? {});
  // Validated here too, for servers that build their config in code.
  trustedProxies(config.trustedProxies ?? []);
  if (config.authRateLimit === false) {
    log(
      "Warning: sign-in rate limits are off (WORK_AUTH_RATE_LIMIT=off). Passwords can be guessed without limit; use this only for tests.",
    );
  }
  const gateway = config.gateway ? parseGatewayConfig(config.gateway) : null;
  if (
    config.connectionGuardTimeoutMs !== undefined &&
    !(
      Number.isSafeInteger(config.connectionGuardTimeoutMs) &&
      config.connectionGuardTimeoutMs > 0
    )
  ) {
    throw new Error(
      "config.connectionGuardTimeoutMs must be a positive whole number of milliseconds",
    );
  }
  if (config.databaseUrl && !config.secret) {
    throw new Error(
      "Postgres deployments require the same WORK_SECRET on every instance",
    );
  }
  // Every replica must answer the same loopback operator credential; one
  // generated into a replica's disposable data directory would not.
  if (config.databaseUrl && !config.operatorSecret) {
    throw new Error(
      "Postgres deployments require the same WORK_OPERATOR_SECRET on every instance",
    );
  }

  // A replica on network Postgres is disposable (ADR 0190): everything
  // durable lives in the database, so its node is new at every start and
  // its disk holds only working copies and sandboxes. Sandboxes a previous
  // process left behind belong to a node that no longer exists. A single
  // server keeps its PGlite database, origins, and machine identity here.
  if (config.databaseUrl) {
    fs.rmSync(path.join(data, "sandboxes"), { recursive: true, force: true });
  }
  const dirs = config.databaseUrl
    ? ["projects", "sandboxes"]
    : ["db", "projects", "remotes", "app-bundles", "sandboxes"];
  for (const dir of dirs) {
    fs.mkdirSync(path.join(data, dir), { recursive: true });
  }
  const disposable = Boolean(config.databaseUrl);
  const hostId = config.databaseUrl
    ? workAuthorityId(publicBase)
    : loadOrCreateHostId(path.join(data, "host-id"));
  const nodeId = disposable
    ? `node.${randomUUID()}`
    : `node.${createHash("sha256").update(hostId).digest("hex").slice(0, 24)}`;
  const authSecret = loadWorkAuthSecret({
    dataDir: data,
    ...(config.secret ? { configuredSecret: config.secret } : {}),
  });

  // --- database: PGlite on disk, or DATABASE_URL for teams ------------
  // PGlite is the zero-dependency default (one serialized connection);
  // pointing DATABASE_URL at real Postgres is the scale-up path — the
  // rest of the server is identical.
  let ownDb: Kysely<DB> | undefined;
  let workerConcurrency = 1;
  let databaseConfig: { db: Kysely<DB> } | { connectionString: string };
  if (config.databaseUrl) {
    // Name the schema: the database user's default `"$user", public`
    // search path only finds Catamorphic's tables for a user named after it.
    ownDb = createDatabase({
      connectionString: config.databaseUrl,
      schema: DEFAULT_SCHEMA,
    });
    disposers.push(() => ownDb!.destroy());
    databaseConfig = { db: ownDb };
    workerConcurrency = 4;
  } else {
    const pglite = new PGlite(path.join(data, "db"), {
      extensions: { pgcrypto },
    });
    ownDb = withStorableParameters(
      new Kysely<DB>({
        dialect: new PGliteDialect({ pglite }),
        plugins: [new WithSchemaPlugin(DEFAULT_SCHEMA)],
      }),
    );
    disposers.push(() => ownDb!.destroy());
    // WithSchemaPlugin only rewrites built queries; core's raw-SQL paths
    // (the worker's claim CTE) resolve tables via search_path. PGlite is
    // one session for the process's lifetime, so set it once here.
    await sql
      .raw(`SET search_path TO "${DEFAULT_SCHEMA}", public`)
      .execute(ownDb);
    databaseConfig = { db: ownDb };
  }

  // --- execution: the best backend this machine offers (ADR 0204) ------
  // A shared control plane holds every member's credentials. Agent code run
  // as its plain subprocess could read them from the server's environment,
  // so it needs a VM or container sandbox, enrolled workers, or an explicit
  // opt-in. The policy is known before the machine is probed.
  const agentsHere =
    config.execution.workloads.includes("agent") &&
    !config.execution.trustControlPlaneAgents;
  const agentRefusal =
    "A Postgres deployment runs agents on the control plane only in a sandbox: set WORK_SANDBOX=microsandbox or container (or auto on a machine that offers one) without privileged runc containers, or WORK_CONTROL_PLANE_WORKLOADS=workflow and enroll workers (ADR 0164).";
  if (
    config.databaseUrl &&
    agentsHere &&
    config.execution.backend === "local-process"
  )
    throw new Error(agentRefusal);
  const resolvedExecution = await resolveExecutionSettings({
    settings: config.execution,
  });
  log(`Sandboxes: ${resolvedExecution.backend} (${resolvedExecution.reason})`);
  // A privileged runc container can reach the machine as a process can.
  if (config.databaseUrl && agentsHere && agentsReachMachine(resolvedExecution))
    throw new Error(agentRefusal);
  const execution = workExecution({
    settings: resolvedExecution,
    dataDir: data,
    log,
  });
  const sandboxProvider = execution.provider;
  // Volumes nobody used for long leave this machine too (ADR 0208).
  const stopVolumePruning = startVolumePruning({
    provider: sandboxProvider,
    retentionMs: execution.volumeRetentionMs,
    log,
  });
  disposers.push(async () => stopVolumePruning());
  // This machine measures its disk and removes what Work left (ADR 0336).
  // Run as local processes, its work shares one disk with the server's
  // database and its people's files, where holding chats back frees
  // nothing: it keeps only the critical floor unless the operator sets one.
  // Sandboxes many workspaces share keep the full floor, as workers do.
  const diskCare = startDiskCare({
    provider: sandboxProvider,
    defaultFloor:
      resolvedExecution.backend === "local-process" ? "critical" : "workspaces",
    ...(execution.diskFloorMb !== undefined
      ? { floorMb: execution.diskFloorMb }
      : {}),
    ...(execution.diskCriticalMb !== undefined
      ? { criticalMb: execution.diskCriticalMb }
      : {}),
    graceMs: execution.imageRetentionMs,
    runningFile: path.join(data, RUNNING_TIME_FILE),
    log,
  });
  disposers.push(async () => diskCare.stop());
  await diskCare.measure();
  if (!ownDb) throw new Error("Database was not initialized");
  await migrateToLatest({ db: ownDb });
  const objectStore = config.databaseUrl
    ? new PostgresObjectStore(ownDb)
    : undefined;
  const originBytes = await originBytesStore({ config, hooks, objectStore });
  // Every replica's origins: refs and records in Postgres, Git's bytes in
  // the bucket when one is set (ADR 0376).
  const origins = objectStore
    ? new ObjectRemoteBackend({
        store: objectStore,
        ...(originBytes ? { bytes: originBytes } : {}),
        keyPrefix: "origins/",
        // Large histories are stored as packs; this replica reads
        // them here, beside the copies that borrow from them.
        cachePath: path.join(data, "projects", ".origins"),
      })
    : undefined;
  // Its refills stop, and are awaited, once requests have, before the
  // database goes (disposers run last pushed first).
  if (origins) disposers.push(() => origins.close());
  // The credential vault key is its own secret (ADR 0162): never derived
  // from the sign-in secret, and supplied by a key service through a hook
  // when the deployment has one.
  const vaultKeys = (await hooks.vaultKeys?.()) ?? config.vaultKeys ?? [];
  if (objectStore && vaultKeys.length === 0) {
    throw new Error(
      "Postgres deployments require WORK_VAULT_KEY (or the vaultKeys hook) on every instance",
    );
  }
  const credentialVault = objectStore
    ? new EncryptedCredentialVault({ store: objectStore, keys: vaultKeys })
    : new EncryptedFileCredentialVault(
        path.join(data, "credentials"),
        vaultKeys,
      );
  if (objectStore) {
    const key = "work/deployment-fingerprint";
    const fingerprint = createHash("sha256")
      .update(publicBase)
      .update("\0")
      .update(authSecret)
      .update("\0")
      .update(
        JSON.stringify({
          local: workAuthConfig.local,
          providers: workAuthConfig.providers,
          sessions: workAuthConfig.sessions,
          directory: workAuthConfig.directory,
        }),
      )
      .digest("hex");
    await objectStore
      .put(key, Buffer.from(fingerprint), { ifNoneMatch: "*" })
      .catch(async (error) => {
        const current = await objectStore.get(key);
        if (!current || Buffer.from(current.data).toString() !== fingerprint) {
          throw new Error(
            "Server origin, signing secret, or authentication configuration does not match this Postgres deployment",
            { cause: error },
          );
        }
      });
    // Vault keys rotate (ADR 0162): an instance must open at least one key
    // the deployment already knows; its current key then joins the set.
    const keysRecord = "work/vault-key-ids";
    const known = await objectStore
      .get(keysRecord)
      .then((record) =>
        record
          ? z
              .array(z.string())
              .parse(JSON.parse(Buffer.from(record.data).toString()))
          : [],
      );
    const ids = credentialVault.keyIds;
    if (known.length > 0 && !ids.some((id) => known.includes(id))) {
      throw new Error(
        "WORK_VAULT_KEY and WORK_VAULT_PREVIOUS_KEYS share no key with this Postgres deployment",
      );
    }
    if (!known.includes(credentialVault.currentKeyId)) {
      await objectStore.put(
        keysRecord,
        Buffer.from(JSON.stringify([...new Set([...known, ...ids])])),
      );
    }
  }
  // A worker that connects may take chats waiting for a machine (ADR
  // 0258): this process's agent sweep hears it once the core is up.
  let workerConnected = () => {};
  // Work retired from a machine that is gone (ADR 0348) is admitted again
  // by the same sweep.
  let workRetired = () => {};
  // A machine gave a workspace's room back: queued runs that found no room
  // are tried at once, by this process's queue.
  let roomFreed = () => {};
  // Something happened to a machine (ADR 0349): delivered once the core
  // is up, to the projects it is for and to the host's own listener.
  let machineEvent: (event: MachineEvent) => Promise<void> = async () => {};
  // Bytes sized by a repository, a file set or a build stream between this
  // server and its machines on one-time URLs, never through the operations
  // queue (ADR 0375).
  const transfers = new TransfersService({
    db: ownDb,
    url: ({ transferId }) => transferUrl({ base: publicBase, transferId }),
    // Every replica derives each transfer's key from the secret they share,
    // kept apart from its other uses by its own derivation (ADR 0375).
    secret: createHash("sha256")
      .update("work-transfers\0")
      .update(authSecret)
      .digest("base64url"),
    // A transfer this replica holds dies with its node's lease.
    node: nodeId,
    // And is relayed here when a machine's request reaches another replica.
    replicaUrl: () => config.replicaUrl ?? listeningUrl(app.server),
  });
  // Enrolled remote workers (ADR 0164). Each worker owns its node lease
  // (ADR 0192), so any replica serves its calls and runs its agents.
  const workers = new WorkWorkerRegistry({
    db: ownDb,
    transfers,
    nodes: new WorkerNodesService(ownDb),
    tenantId: SERVER_TENANT_ID,
    authorityId: hostId,
    // Every replica derives the same enrollment codes (ADR 0349).
    enrollmentSecret: authSecret,
    connected: () => workerConnected(),
    retired: () => workRetired(),
    roomFreed: () => roomFreed(),
    event: (event) => machineEvent(event),
    log,
  });
  // A single person's server whose operator accepted personal credentials
  // holds its members' own sign-ins (ADR 0213); a replica never does.
  const singleServerSignIns =
    !disposable &&
    execution.machineCapabilities.includes(
      MACHINE_CAPABILITIES.personalCredentials,
    );
  const machine = await registerWorkMachine({
    db: ownDb,
    tenantId: SERVER_TENANT_ID,
    authorityId: hostId,
    nodeId,
    disposable,
    label: config.machineName,
    labels: config.machineLabels,
    capacity: execution.capacity,
    defaults: execution.defaults,
    isolation: execution.isolation,
    workloads: config.execution.workloads,
    capabilities: execution.machineCapabilities,
    backend: execution.backend,
    signIns: () => signInCapabilities(execution.signInRoot),
    ownSignIns: singleServerSignIns,
    disk: () => diskCare.latest(),
    sandboxProvider,
    transfers,
    placement: { workers: () => workers.placements() },
    roomFreed: () => roomFreed(),
    machinesOnDemand: Boolean(hooks.machines),
  });
  disposers.push(() => machine.stop());
  // A process on a shared database is a full replica from its first second,
  // whatever it was started for (ADR 0370): when it joins others, one line
  // says what it will do, so one started for a setup task is seen for what
  // it is.
  if (disposable)
    await announceReplica({
      nodeId,
      backend: resolvedExecution.backend,
      plansMachines: Boolean(hooks.machines),
      log,
      others: async () => {
        const { count } = await ownDb
          .selectFrom("worker_nodes")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .where("tenant_id", "=", SERVER_TENANT_ID)
          .where("authority_id", "=", hostId)
          .where("id", "!=", nodeId)
          .where("id", "not like", `${WORKER_NODE_PREFIX}%`)
          .where("enabled", "=", true)
          .where("lease_expires_at", ">", sql<Date>`now()`)
          .executeTakeFirstOrThrow();
        return Number(count);
      },
    });
  let maintaining: Promise<void> | undefined;
  const workerTimer = setInterval(() => {
    maintaining ??= workers
      .maintain()
      .catch((error) =>
        log(
          `Worker maintenance failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      )
      .finally(() => {
        maintaining = undefined;
      });
  }, 10_000);
  workerTimer.unref();
  disposers.push(async () => {
    clearInterval(workerTimer);
    await maintaining;
    await workers.settle();
  });
  const environmentProvider = machine.environmentProvider;
  const agents = buildAgentRegistry({ settings: config.agent });
  // GitHub is an ordinary connection (ADR 0177): built in, always offered,
  // backed by the `github` service connection an administrator connects.
  const github = defineGithubConnectionProvider(hooks.github);

  const gatewayConnectionProviders = gateway ? gatewayProviders(gateway) : [];
  disposers.push(() =>
    Promise.all(
      gatewayConnectionProviders.map((provider) => provider.close?.()),
    ),
  );
  const catamorphic = createCatamorphic({
    hostId,
    // The chat as the web client opens it, for whoever is handed its state.
    ...(isLoopbackBase(publicBase)
      ? {}
      : {
          sessionUrl: (chat: { projectId: string; sessionId: string }) =>
            `${publicBase}/?project=${encodeURIComponent(chat.projectId)}&session=${encodeURIComponent(chat.sessionId)}`,
        }),
    ...(hooks.capabilityProviders
      ? { capabilityProviders: hooks.capabilityProviders }
      : {}),
    ...(hooks.projectHooks ? { projectHooks: hooks.projectHooks } : {}),
    agentCapabilities: workAgentCapabilities({
      core: () => catamorphic.core,
      auth: () => workAuth,
      custom: hooks.agentCapabilities,
    }),
    // Unattended work re-resolves its member on every dispatch; a disabled
    // account (ADR 0161) has no authority left to lend.
    resolveMemberIdentity: async ({ tenantId, externalUserId }) => {
      if (tenantId !== SERVER_TENANT_ID) return null;
      // The machine-local operator and setup agent use this host-owned
      // service principal, which has no person account or project roles.
      if (externalUserId === SETUP_AGENT_USER)
        return { tenantId, externalUserId };
      if (!(await accountLifecycle.isActive(externalUserId))) return null;
      return administrators.withPermissions(
        await catamorphic.core.memberships.identityForUser({
          tenantId,
          externalUserId,
        }),
      );
    },
    // Workflows name members by the email they sign in with (ADR 0210).
    // Only a verified email names someone (ADR 0210).
    memberIdForEmail: ({ email }) =>
      verifiedUserIdForEmail({ auth: workAuth, email }),
    workerNode: machine.lease,
    // Files, packs and archives stream on one-time URLs (ADR 0375).
    transfers,
    // A cache copy nobody mounted is evicted when its volume would be
    // pruned (ADR 0334).
    caches: {
      retentionDays: Math.round(
        execution.volumeRetentionMs / (24 * 60 * 60 * 1000),
      ),
      // A fill or a preparation names only a machine that takes its
      // project's work (ADR 0360).
      machineAdmits: ({ projectId, machine }) =>
        workers.machines.admitsProjectWork({ nodeId: machine, projectId }),
      // Machines stream archives to and from this server (ADR 0360).
      ...(hooks.cacheStore ? { store: hooks.cacheStore } : {}),
    },
    // A spare is handed to the first chat key placed on it, under its
    // machine's lock (ADR 0360).
    allocationPlaced: async ({
      transaction,
      workerNodeId,
      projectId,
      policy,
    }) => {
      await workers.machines.claimSpare({
        transaction,
        nodeId: workerNodeId,
        projectId,
        chatKey: policy.chatKey,
      });
    },
    clientExecution: true,
    database: databaseConfig,
    storage: origins
      ? {
          projectManager: new ProjectManager(
            new FsBackend(path.join(data, "projects")),
            origins,
          ),
        }
      : {
          projectsPath: path.join(data, "projects"),
          remotesPath: path.join(data, "remotes"),
        },
    sandboxProvider,
    environmentProvider,
    credentialVault,
    ...(hooks.connectionGuards
      ? { connectionGuards: hooks.connectionGuards }
      : {}),
    ...(hooks.modelRequestRewrites
      ? { modelRequestRewrites: hooks.modelRequestRewrites }
      : {}),
    ...(config.connectionGuardTimeoutMs
      ? { connectionGuardTimeoutMs: config.connectionGuardTimeoutMs }
      : {}),
    connectionProviders: [
      github,
      // Model keys are connections too (ADR 0180): harnesses in sandboxes
      // reach them through the gateway's model routes.
      ...builtinModelConnectionProviders().filter(
        (provider) =>
          !gatewayConnectionProviders.some(
            (configured) => configured.kind === provider.kind,
          ),
      ),
      ...gatewayConnectionProviders,
      ...(hooks.connectionProviders ?? []),
    ],
    codeHosts: [githubCodeHost(github)],
    connectionMcpUrl: () => `${publicBase}/api/connection-mcp`,
    // Sandboxes with restricted egress still reach the gateway (ADR 0176).
    gatewayHosts: config.publicBases.map((base) => gatewayHostOf(base)),
    // A host that makes machines for waiting work lets a new chat wait for
    // its machine instead of failing at once (ADR 0349); a project's own
    // `waitMinutes` still bounds its Environment.
    ...(hooks.machines
      ? { placementWaitMinutes: config.machineWaitMinutes ?? 30 }
      : {}),
    gatewayUrl: () => `${publicBase}/api/gateway`,
    ...(agents.registry ? { codingAgent: agents.registry } : {}),
    appBundleStore:
      objectStore ?? new FsBundleStore(path.join(data, "app-bundles")),
    documentBlobStore:
      objectStore ?? new FsBundleStore(path.join(data, "document-blobs")),
    // Directory events (ADR 0210) start onboarding and offboarding
    // automations; the account lifecycle below appends them.
    triggerKinds: [
      aiToolCall,
      schedule,
      webhook,
      ...SESSION_TRIGGER_KINDS,
      // A revision's deploy is an event workflows bind (ADR 0355).
      ...PROJECT_TRIGGER_KINDS,
      ...DIRECTORY_TRIGGER_KINDS,
      // What happens to machines, for projects' own workflows (ADR 0349).
      ...MACHINE_TRIGGER_KINDS,
    ],
    // Workflows bound to `ai.tool-call` are tools on the project MCP, for
    // project agents and members' own MCP clients alike.
    mcpToolKinds: [aiToolKind],
    ...(config.webhookMaxBodyBytes
      ? { webhooks: { maxBodyBytes: config.webhookMaxBodyBytes } }
      : {}),
    projectSeeds: (defaults) => {
      const seeds = {
        ...defaults,
        [`${PROJECT_AGENTS_DIR}/assistant.json`]: JSON.stringify({
          version: 1,
          name: "Assistant",
          kind: "builtin",
          description: "Work with your project",
        }),
      };
      return hooks.projectSeeds ? hooks.projectSeeds(seeds) : seeds;
    },
    pushNotifications: createPushTransport({
      dataDir: data,
      keys: workPushKeys(authSecret),
      subject: config.webPushSubject,
    }),
  });
  disposers.push(() => catamorphic.close());
  await catamorphic.migrate();
  // Copies an earlier version kept for chats are nobody's now (ADR 0374):
  // removed in the background, so a large one never holds up the boot.
  void catamorphic.core.projectManager.removeSessionCopies().then(
    (removed) => {
      if (removed > 0)
        log(`Removed ${removed} chat copies an earlier version kept`);
    },
    (error: unknown) =>
      log(`Could not remove the chat copies an earlier version kept: ${error}`),
  );
  // Members draft in the project origin (ADR 0191); an origin that cannot
  // keep drafts safely stops the boot instead of failing a member later.
  const drafts = await catamorphic.core.projectManager.draftSupport();
  if (!drafts.supported)
    throw new Error(`Project storage cannot keep drafts: ${drafts.reason}`);

  // Better Auth is a Work server concern. Its PGlite database is separate
  // from Catamorphic's long-lived PGlite session; network Postgres uses the
  // dedicated catamorphic_auth schema.
  const workAuthDatabase = await openWorkAuthDatabase({
    dataDir: data,
    ...(config.databaseUrl ? { databaseUrl: config.databaseUrl } : {}),
  });
  disposers.push(() => workAuthDatabase.close());
  const workAuth = createWorkAuth({
    database: workAuthDatabase,
    baseURL: publicBase,
    secret: authSecret,
    config: workAuthConfig,
    signInGate: (account) => accountLifecycle.admitSignIn(account),
    rateLimit: config.authRateLimit ?? true,
  });
  await workAuth.migrate();
  // Organization administrators hold the host-issued connections
  // permissions on the API they call (ADR 0172); roles never grant them.
  const administrators = new WorkAdministrators({
    db: ownDb,
    auth: workAuth,
  });

  // Stopping gives the node back for good once the workers below stopped
  // claiming, and moves its work to a live replica at once rather than
  // after its lease would have lapsed (ADR 0190). Placement still reads
  // sign-in, so this runs before that database closes.
  let recoverOwnNode: (() => Promise<void>) | undefined;
  disposers.push(async () => {
    await machine.stop();
    await recoverOwnNode?.();
  });
  // PGlite is a single serialized connection: one worker lane there;
  // real Postgres gets a few.
  const worker = catamorphic.startExecutionWorker({
    name: "work-server",
    concurrency: workerConcurrency,
  });
  disposers.push(() => worker.stop());
  const core = catamorphic.core;
  // Each project's origin keeps only what something still reaches (ADR
  // 0376): every replica looks, and one compacts each origin a day.
  const stopCompaction = core.originCompaction.start({ log });
  disposers.push(async () => stopCompaction());
  workerConnected = () => core.wakeups.notify("agent");
  workRetired = () => core.wakeups.notify("agent");
  roomFreed = () => core.wakeups.notify("capacity");
  // Any replica recovers the work of replicas that are gone for good: runs
  // move to a live machine, chats are admitted again on their next turn.
  {
    const recover = (nodeIds?: readonly string[]) =>
      core.nodeRecovery
        .recoverLostNodes({
          authorityId: hostId,
          ...(nodeIds ? { nodeIds } : {}),
        })
        .then((result) => {
          if (
            result.movedRuns +
              result.failedRuns +
              result.releasedChats +
              result.deletedNodes >
            0
          )
            log(
              `Recovered ${result.nodes} stopped machine(s): ${result.movedRuns} run(s) moved, ${result.releasedChats} chat(s) released, ${result.failedRuns} run(s) failed, ${result.waitingRuns} run(s) waiting for a machine`,
            );
        })
        .catch((error) =>
          log(
            `Machine recovery failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
    if (disposable)
      recoverOwnNode = async () => {
        await recover([machine.lease.id]);
        // Every sandbox this machine still holds (moved off, released idle
        // or retired but not yet cleaned) lives here and no Allocation will
        // use it again: remove them before the process ends.
        const sandboxes = await core.db
          .selectFrom("execution_allocations")
          .select("sandbox_provider_id")
          .where("worker_node_id", "=", machine.lease.id)
          .where("sandbox_provider_id", "is not", null)
          .where((eb) =>
            eb.or([
              eb("capacity_released_at", "is", null),
              eb("release_reason", "=", "node_lost"),
            ]),
          )
          .execute();
        await Promise.allSettled(
          sandboxes.flatMap((row) =>
            row.sandbox_provider_id
              ? [sandboxProvider.destroySandbox(row.sandbox_provider_id)]
              : [],
          ),
        );
      };
    let recovering: Promise<void> | undefined;
    const tick = () => {
      recovering ??= recover().finally(() => {
        recovering = undefined;
      });
    };
    const timer = setInterval(tick, 10_000);
    timer.unref();
    disposers.push(async () => {
      clearInterval(timer);
      await recovering;
    });
    tick();
  }
  // Webhooks, chat and polled events start workflows whether or not
  // coding agents are configured.
  const eventDispatcher = startEventDispatcher({ core });
  disposers.push(() => eventDispatcher.stop());
  // Company projects attached to a code host receive what their default
  // branch accepts, through the organization's service connection.
  const rootIdentity: Identity = {
    tenantId: SERVER_TENANT_ID,
    externalUserId: SETUP_AGENT_USER,
  };
  const companySync = startCompanyProjectSync({
    services: core,
    identity: rootIdentity,
    holder: nodeId,
  });
  disposers.push(() => companySync.stop());
  const admission = new WorkAdmissionService({
    db: core.db,
    membershipWriterIdentity: rootIdentity,
    roles: core.roles,
    memberships: core.memberships,
  });
  const directories: DirectoryProvider[] = [
    ...workAuthConfig.providers.flatMap((provider) =>
      provider.directory
        ? [
            new GoogleWorkspaceDirectory({
              providerId: provider.id,
              credentials: provider.directory.credentials,
              requiredGroups: provider.directory.requiredGroups,
            }),
          ]
        : [],
    ),
    ...(hooks.directories ?? []),
  ];
  const shares = new WorkSharesService({
    db: core.db,
    core,
    auth: workAuth,
    guestProviderIds: () => workAuthConfig.guestProviderIds(),
    tenantId: SERVER_TENANT_ID,
    publicBase,
  });
  // A machine event reaches the project the machine names and the projects
  // it is for, as a project event their workflows may trigger on, and the
  // host's own listener. Work itself depends on neither (ADRs 0349, 0364).
  machineEvent = async (event) => {
    const projects = machineEventProjects(event.machine);
    const record = machineProjectEvent({
      kind: event.kind,
      at: event.at,
      machine: {
        ...event.machine,
        for: event.machine.for ? [...event.machine.for] : null,
        ...(event.disk ? { disk: event.disk } : {}),
      },
    });
    const failures: unknown[] = [];
    for (const projectId of projects)
      await core.projectEvents
        .append({ projectId, ...record })
        .catch((error: unknown) => failures.push(error));
    await Promise.resolve(hooks.machines?.onEvent?.(event)).catch(
      (error: unknown) => failures.push(error),
    );
    if (failures.length > 0) throw failures[0];
  };
  /** The server's accounts with their project roles, for the plan. */
  const people = async (): Promise<PersonFacts[]> => {
    const [users, accounts, memberships] = await Promise.all([
      workAuth.listUsers(),
      core.db
        .selectFrom("work_accounts")
        .select(["user_id", "disabled_at", "administrator"])
        .execute(),
      core.db
        .selectFrom("memberships")
        .select(["external_user_id", "project_id", "roles"])
        .execute(),
    ]);
    const accountOf = new Map(accounts.map((row) => [row.user_id, row]));
    const rolesOf = new Map<string, Record<string, string[]>>();
    for (const row of memberships) {
      const roles = rolesOf.get(row.external_user_id) ?? {};
      roles[row.project_id] = Array.isArray(row.roles)
        ? row.roles.filter((role): role is string => typeof role === "string")
        : [];
      rolesOf.set(row.external_user_id, roles);
    }
    return users
      .map((user) => ({
        id: user.id,
        email: user.emailVerified ? user.email.toLowerCase() : null,
        name: user.name || null,
        active: !accountOf.get(user.id)?.disabled_at,
        administrator: Boolean(accountOf.get(user.id)?.administrator),
        roles: rolesOf.get(user.id) ?? {},
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  };
  const machineSessions = core.agentSessions;
  const workMachines = hooks.machines
    ? new WorkMachines({
        db: core.db,
        tenantId: SERVER_TENANT_ID,
        hook: hooks.machines,
        workers,
        world: workMachineWorld({
          db: core.db,
          tenantId: SERVER_TENANT_ID,
          workers,
          controlPlaneUrl: publicBase,
          people,
          // A machine stops with its quiet workspaces kept (ADR 0361).
          ...(machineSessions
            ? {
                stopQuietWorkspaces: (args: { workerNodeId: string }) =>
                  machineSessions.stopQuietWorkspaces(args),
              }
            : {}),
          prepare: async ({ name, project, environment, commit }) => {
            const preparation = await core.machinePreparations.request({
              identity: projectPrincipalIdentity({
                tenantId: SERVER_TENANT_ID,
                projectId: project,
                environment,
              }),
              projectId: project,
              environment,
              machine: `${WORKER_NODE_PREFIX}${name}`,
              ...(commit !== undefined ? { commit } : {}),
            });
            return {
              project,
              environment,
              status:
                preparation.status === "succeeded"
                  ? "prepared"
                  : preparation.status === "failed"
                    ? "failed"
                    : "preparing",
              commit: preparation.commit,
              error: preparation.error,
              since: preparation.finishedAt ?? preparation.createdAt,
            };
          },
          event: async (event) => {
            await machineEvent(event).catch((error: unknown) =>
              log(
                `Recording ${event.kind} for machine ${event.machine.name} failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              ),
            );
          },
        }),
        log,
      })
    : undefined;
  const planMachines = () => workMachines?.passSoon();
  if (workMachines) {
    // A pass every minute, and at once when what a plan reads changed:
    // waiting work, what machines hold, a machine connecting or going
    // unseen, accounts and roles. That is one cheap look every few seconds,
    // and one as soon as work begins waiting for a machine on this replica.
    const machineTimer = setInterval(planMachines, 60_000);
    machineTimer.unref();
    const watching = new AbortController();
    const watched = workMachines.watch({
      signal: watching.signal,
      wakeups: core.wakeups,
    });
    planMachines();
    disposers.push(async () => {
      clearInterval(machineTimer);
      watching.abort();
      await watched;
      await workMachines.settle();
    });
  }
  const accountLifecycle = new AccountLifecycle({
    db: core.db,
    auth: workAuth,
    directories,
    sessions: workAuthConfig.sessions,
    directory: workAuthConfig.directory,
    tenantId: SERVER_TENANT_ID,
    projectEvents: core.projectEvents,
    // Groups that decide roles. Machines know no groups: a host that
    // wants a group's members to have machines expands it in its plan.
    mappedGroups: () => admission.mappedDirectoryGroups(),
    reconcileRoles: (args) => admission.reconcileDirectoryRoles(args),
    onDisabled: async ({ userId }) => {
      await stopMemberWork({ core, identity: rootIdentity, userId, log });
      // The plan hears the account is disabled on its next pass.
      planMachines();
    },
    // Guests view shares in the browser; they never hold API tokens.
    refuseTokens: async (userId) =>
      (await shares.isGuest(userId))
        ? "guest accounts open shared links in a browser only"
        : undefined,
    log,
  });
  const agentSessions = core.agentSessions;
  if (agentSessions) {
    const agentWorker = catamorphic.startAgentWorker({
      resolveIdentity: async (args) =>
        (await accountLifecycle.isActive(args.externalUserId))
          ? core.memberships.identityFor(args)
          : null,
    });
    // Stopping: this process's turns finish, stop or are handed back
    // before its machine and their sandboxes go away (ADR 0190), and first
    // of all (ADR 0367): while the listener still answers the workers their
    // runners are on and the sandboxes' model calls.
    leaving.push(async () => {
      await agentWorker.stop();
      // A lost machine's turns may already belong to another replica: stop
      // them at once rather than letting them finish.
      if (machine.isLost()) {
        await agentSessions.stopLocalTurns({ timeoutMs: 0 });
        return;
      }
      // No more model calls are taken: a sandbox's endpoint sends its next
      // one again to the process that serves next. Those taken finish
      // while this process still answers its turns' tool calls.
      const finished = core.modelGateway?.stop({
        timeoutMs: MODEL_CALLS_FINISH_MS,
      });
      await agentSessions.stopLocalTurns(
        finished ? { serveUntil: finished } : {},
      );
      await finished;
    });
  }
  if (directories.length > 0) {
    let sweeping: Promise<unknown> | undefined;
    const sweepTimer = setInterval(() => {
      sweeping ??= accountLifecycle
        .sweep()
        .catch((error) =>
          log(
            `Account sweep failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        )
        .finally(() => {
          sweeping = undefined;
        });
    }, workAuthConfig.directory.checkIntervalMs);
    sweepTimer.unref();
    disposers.push(async () => {
      clearInterval(sweepTimer);
      await sweeping;
    });
  }
  // Directory events a transition could not deliver at once retry here
  // (ADR 0210); replicas share the queue through Postgres.
  let announcing: Promise<unknown> | undefined;
  const announceTimer = setInterval(() => {
    announcing ??= accountLifecycle
      .deliverAnnouncements()
      .catch((error) =>
        log(
          `Directory event delivery failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      )
      .finally(() => {
        announcing = undefined;
      });
  }, 15_000);
  announceTimer.unref();
  disposers.push(async () => {
    clearInterval(announceTimer);
    await announcing;
  });
  const notificationWorkerId = `work-notifications:${nodeId}`;
  let notificationWork: Promise<void> | undefined;
  const notificationTimer = setInterval(() => {
    if (notificationWork) return;
    notificationWork = core.notifications
      .publishFailedAgentTurns({ authorityHostId: hostId })
      .then(() =>
        core.notifications.publishPausedSessions({ authorityHostId: hostId }),
      )
      .then(() => core.notifications.drain(notificationWorkerId))
      .catch((error) => {
        log(
          `Notification delivery failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .then(() => {})
      .finally(() => {
        notificationWork = undefined;
      });
  }, 15_000);
  notificationTimer.unref();
  disposers.push(async () => {
    clearInterval(notificationTimer);
    await notificationWork;
  });
  let scheduleWork: Promise<void> | undefined;
  const scheduleTimer = setInterval(() => {
    if (scheduleWork) return;
    scheduleWork = core.projects
      .list(rootIdentity, { limit: 1_000 })
      .then(async ({ items }) => {
        for (const project of items) {
          await core.schedules.tick({
            identity: rootIdentity,
            projectId: project.id,
          });
        }
      })
      .catch((error) =>
        log(
          `Schedule dispatch failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      )
      .finally(() => {
        scheduleWork = undefined;
      });
  }, 15_000);
  scheduleTimer.unref();
  disposers.push(async () => {
    clearInterval(scheduleTimer);
    await scheduleWork;
  });

  const operatorSecret = loadWorkOperatorSecret({
    dataDir: data,
    ...(config.operatorSecret
      ? { configuredSecret: config.operatorSecret }
      : {}),
  });
  // --- HTTP: the standard API app + the server's own routes -----------
  // A signed-in member's identity: their roles, plus the administrator's
  // connections permissions when they hold that flag.
  const memberIdentity = async (
    authorization: string,
  ): Promise<Identity | null> => {
    const authenticated = await workAuth.resolveAccessToken({ authorization });
    if (!authenticated) return null;
    if (!(await accountLifecycle.isActive(authenticated.userId))) return null;
    if (await shares.isGuest(authenticated.userId)) return null;
    // A grant that names none of Work's scopes holds nothing here: its
    // client signs in again and is asked what it may do.
    if (tokenScopesOf(authenticated.scopes).length === 0) return null;
    // A client holds what its person consented to: the member's roles,
    // narrowed by the grant's scopes (ADR 0347). Only `work:full`, which
    // Work's own apps ask for, is the person themself.
    return withTokenScopes(
      await administrators.withPermissions(
        await core.memberships.identityForUser({
          tenantId: SERVER_TENANT_ID,
          externalUserId: authenticated.userId,
        }),
      ),
      authenticated.scopes,
    );
  };
  const app = createApp({
    core,
    identity: identityFromBearer((token) => memberIdentity(`Bearer ${token}`)),
    features: { publications: "members" },
    mcp: {
      // Every replica signs with the deployment's secret, under a label of
      // its own: a state one replica handed out, another accepts.
      stateSecret: createHash("sha256")
        .update(`mcp-request-state:${authSecret}`)
        .digest("hex"),
      resourceMetadataUrl: `${publicBase}/.well-known/oauth-protected-resource`,
    },
    projectMcp: {
      serverInfo: { name: "work", title: "Work" },
      instructions:
        "- Share with people outside the company: share_create gives a document, folder, or app its own sign-in link; shares_list and share_revoke manage them.",
      tools: (scope) => shareTools(shares, scope),
    },
    // Webhook URLs name the public origin when one is configured; without
    // one they follow the address the builder reached the server on.
    ...(isLoopbackBase(publicBase)
      ? {}
      : { publicApiBase: `${publicBase}/api` }),
  });
  disposers.push(() => app.close());
  app.addHook("onSend", (request, reply, payload, done) => {
    if (
      request.method === "GET" &&
      request.url.startsWith("/api/connection-authorizations/callback?") &&
      request.headers.accept?.includes("text/html")
    ) {
      reply
        .type("text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .header(
          "content-security-policy",
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
      done(
        null,
        connectionAuthorizationPage({ success: reply.statusCode < 400 }),
      );
    } else done(null, payload);
  });
  instrumentHttpServer(app);
  app.addHook("onSend", (request, reply, payload, done) => {
    // The Git gateway answers its own challenge (Basic, for Git's
    // credential helpers, ADR 0175).
    if (
      reply.statusCode !== 401 ||
      !request.url.startsWith("/api/") ||
      request.url.startsWith("/api/gateway/")
    ) {
      done(null, payload);
      return;
    }
    const authorization = request.headers.authorization;
    const hasBearer = /^Bearer\s+\S+/i.test(
      Array.isArray(authorization)
        ? (authorization[0] ?? "")
        : (authorization ?? ""),
    );
    const resourceMetadata = `${publicBase}/.well-known/oauth-protected-resource`;
    // The scopes a client should ask for (RFC 6750): reading, and
    // running chats. Approving is never asked for on its behalf.
    reply.header(
      "www-authenticate",
      `Bearer resource_metadata="${resourceMetadata}", scope="${MCP_CHALLENGE_SCOPES.join(" ")}"${
        hasBearer ? ', error="invalid_token"' : ""
      }`,
    );
    done(null, payload);
  });
  registerWorkerRoutes(app, workers);
  registerTransferRoutes(app, transfers);
  // Where the other replicas relay this replica's transfers (ADR 0375),
  // said once it listens: a guessed address on a machine with several
  // networks may be one they cannot reach.
  app.addHook("onListen", async () => {
    const own = config.replicaUrl ?? listeningUrl(app.server);
    log(
      own
        ? `Other replicas relay this replica's transfers to ${own}${config.replicaUrl ? "" : " (guessed from where it listens: set WORK_REPLICA_URL when there is more than one replica)"}`
        : "This replica has no address other replicas reach it on; set WORK_REPLICA_URL when there is more than one replica",
    );
  });
  // Machines: the operator on the loopback listener, and organization
  // administrators through the API (ADR 0205).
  const machineManagement = {
    nodes: machine.nodes,
    workers,
    tenantId: SERVER_TENANT_ID,
    authorityId: hostId,
    publicBase,
    userIdForEmail: async (email: string) =>
      (await verifiedUserIdForEmail({ auth: workAuth, email })) ?? undefined,
    ...(workMachines ? { machines: workMachines } : {}),
  };
  registerWorkAuthRoutes(app, {
    auth: workAuth,
    baseURL: publicBase,
    methods: workAuthConfig.publicMethods(),
    shareMethods: workAuthConfig.publicMethods("shares"),
    tokenGate: accountLifecycle,
    trustedProxies: config.trustedProxies ?? [],
    log,
  });
  const memberCaller = async (request: FastifyRequest) => {
    const header = request.headers.authorization;
    const authorization = Array.isArray(header) ? header[0] : header;
    return authorization ? memberIdentity(authorization) : null;
  };
  registerShareRoutes(app, {
    core,
    auth: workAuth,
    shares,
    publicBase,
    isActive: (userId) => accountLifecycle.isActive(userId),
    caller: memberCaller,
  });
  const administratorAccess = {
    administrators,
    caller: async (request: FastifyRequest) => {
      const identity = await memberCaller(request);
      return identity && hasTokenScope(identity, FULL_TOKEN_SCOPE)
        ? identity
        : null;
    },
  };
  registerAdministratorRoutes(app, administratorAccess);
  registerMachineAdministration({
    app,
    ...administratorAccess,
    ...machineManagement,
  });
  // Members sign in to Claude Code and Codex on machines of their own from
  // the app (ADRs 0213, 0342). A single server whose operator accepted
  // personal credentials is one of them for the first member to sign in
  // there; a replica's own machine never is.
  const ownSignIns = singleServerSignIns
    ? new HarnessSignIns({
        signInRoot: execution.signInRoot,
        dataDir: data,
        env: { ...process.env, PATH: config.execution.path },
        onChange: () => machine.refreshSignIns(),
        // Where its sandboxes run images, a login runs in one (ADR 0363).
        provider: sandboxProvider,
      })
    : undefined;
  if (ownSignIns) disposers.push(async () => ownSignIns.stop());
  const memberNodes = new WorkerNodesService(ownDb);
  registerMemberMachineRoutes(app, {
    caller: administratorAccess.caller,
    machines: new MemberMachines({
      nodes: () =>
        memberNodes.list({ tenantId: SERVER_TENANT_ID, authorityId: hostId }),
      machines: async () =>
        (await workers.machines.records()).map((record) => record.facts),
      ...(ownSignIns
        ? { ownMachine: { nodeId: machine.lease.id, signIns: ownSignIns } }
        : {}),
      worker: (args) => workers.harnessSignIn(args),
      environments: core.executionEnvironments,
      signIns: workers.machines.signIns,
    }),
  });
  registerWorkAdmissionRoutes(app, {
    publicBases: config.publicBases,
    auth: workAuth,
    identityForUser: ({ externalUserId }) =>
      core.memberships.identityForUser({
        tenantId: SERVER_TENANT_ID,
        externalUserId,
      }),
    mayAct: async (userId) =>
      (await accountLifecycle.isActive(userId)) &&
      !(await shares.isGuest(userId)),
    admission,
  });

  // Liveness and readiness (ADR 0190). `/healthz` fails only once the
  // machine's lease is lost for good, so a database failover shorter than
  // the lease never restarts a replica. `/readyz` fails while renewals fail
  // or hang, or the machine is disabled, so a balancer can route around it.
  const health = () => ({
    machine: {
      id: nodeId,
      label: config.machineName,
      capacity: execution.capacity,
      defaults: execution.defaults,
      isolation: execution.isolation,
    },
    agentSessions: Boolean(core.agentSessions),
  });
  app.get("/healthz", async (_request, reply) => {
    const ok = !machine.isLost();
    return reply.status(ok ? 200 : 503).send({ ok, ...health() });
  });
  app.get("/readyz", async (_request, reply) => {
    const ok = !machine.isLost() && machine.ready();
    return reply.status(ok ? 200 : 503).send({ ok, ...health() });
  });

  // Machine-local setup authority lives on a separate server, not merely a
  // guarded route on the public app. Binding this app only to loopback keeps
  // reverse proxies and other public ingress from reaching the operations.
  // It is deliberately not an application user or role: a setup agent reads
  // the owner-only credential from the mounted data directory and invokes it
  // from the same machine or container.
  const operatorApp = Fastify();
  instrumentHttpServer(operatorApp);
  disposers.push(() => operatorApp.close());
  registerMachineSetup({
    app: operatorApp,
    operatorSecret,
    ...machineManagement,
  });
  registerOriginSetup({
    app: operatorApp,
    operatorSecret,
    compaction: () => core.originCompaction,
    projects: async ({ projectId }) => {
      let query = core.db
        .selectFrom("projects")
        .select(["id as projectId", "tenant_id as tenantId"]);
      if (projectId) query = query.where("id", "=", projectId);
      return query.execute();
    },
    origins,
  });
  registerConnectionSetup({
    app: operatorApp,
    operatorSecret,
    operatorIdentity: rootIdentity,
    connections: () => core.connections,
    administrators,
    publicBase,
  });
  registerGithubAppSetup({
    operatorApp,
    publicApp: app,
    operatorSecret,
    operatorIdentity: rootIdentity,
    core: () => core,
    provider: github,
    publicBase,
    db: ownDb,
    vault: credentialVault,
  });
  // Project setup is the project API itself (ADR 0370): the plugin members
  // reach, mounted again for the setup identity. It serves only the routes
  // that opt in, each behind the operator credential, so no setup step
  // ever needs a second server process.
  operatorApp.register(catamorphicPlugin, {
    core,
    callers: "setup",
    identity: (request) => {
      const authorization = request.headers.authorization;
      return verifyWorkOperatorSecret(
        Array.isArray(authorization) ? authorization[0] : authorization,
        operatorSecret,
      )
        ? rootIdentity
        : null;
    },
    // Webhook URLs name where senders reach the server, never this
    // loopback listener.
    publicApiBase: `${publicBase}/api`,
    prefix: "/api",
  });
  operatorApp.post("/_work/operator/projects", async (request, reply) => {
    const authorization = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;
    if (!verifyWorkOperatorSecret(authorization, operatorSecret)) {
      return reply.status(401).send({ error: "Operator credential required" });
    }
    const parsed = ProvisionWorkProjectInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid project setup input",
        issues: parsed.error.issues,
      });
    }
    try {
      const result = await provisionWorkProject({
        services: {
          codeHosts: core.codeHosts,
          projects: core.projects,
          deployment: core.deployment,
          roles: core.roles,
          proposals: core.proposals,
          admission,
        },
        operatorIdentity: rootIdentity,
        input: parsed.data,
      });
      return reply.status(201).send(result);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Project setup failed";
      return reply.status(400).send({ error: message });
    }
  });

  operatorApp.post("/_work/operator/users", async (request, reply) => {
    const authorization = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;
    if (!verifyWorkOperatorSecret(authorization, operatorSecret)) {
      return reply.status(401).send({ error: "Operator credential required" });
    }
    const parsed = ProvisionWorkUserInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid provisioning input",
        issues: parsed.error.issues,
      });
    }
    try {
      const result = await provisionWorkUser({
        auth: workAuth,
        services: core,
        operatorIdentity: rootIdentity,
        input: parsed.data,
      });
      if (parsed.data.administrator) {
        await administrators.set({
          userId: result.user.id,
          administrator: true,
        });
      }
      return reply.status(201).send({
        ...result,
        administrator: parsed.data.administrator ?? false,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Provision failed";
      return reply.status(400).send({ error: message });
    }
  });

  operatorApp.post("/_work/operator/memberships", async (request, reply) => {
    const authorization = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;
    if (!verifyWorkOperatorSecret(authorization, operatorSecret)) {
      return reply.status(401).send({ error: "Operator credential required" });
    }
    const parsed = GrantWorkMembershipInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid membership input",
        issues: parsed.error.issues,
      });
    }
    try {
      const result = await grantWorkMembership({
        auth: workAuth,
        services: core,
        operatorIdentity: rootIdentity,
        input: parsed.data,
      });
      return reply.status(201).send(result);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Membership grant failed";
      return reply.status(400).send({ error: message });
    }
  });

  // The mobile PWA, served from THIS origin (workspace sibling in dev,
  // WORK_PWA_DIST in the Docker image). Serving it here is what
  // makes phones work away from any LAN: invitation links can point at
  // `https://server/?server=…&project=…&invitation=…`, the app installs from a stable
  // (ideally https) origin, and its service worker caches the shell.
  // Without a bundle, a minimal landing page answers instead.
  const pwaDist =
    config.pwaDist ??
    path.resolve(import.meta.dirname, "../../../apps/pwa/dist");
  serveSpaDist(
    app,
    () => pwaDist,
    (reply) => reply.type("text/html").send(LANDING_PAGE),
  );

  await hooks.routes?.({ app, catamorphic });

  log(`agents: ${agents.description}`);

  return {
    app,
    operatorApp,
    catamorphic,
    workAuth,
    accounts: accountLifecycle,
    isGuest: (userId) => shares.isGuest(userId),
    agentsDescription: agents.description,
    lost: machine.lost,
    shutdown: close,
  };
}

/**
 * Stop a disabled member's live work: in-flight agent turns end at once;
 * queued turns and unattended workflows fail their next identity check.
 */
async function stopMemberWork(args: {
  core: Catamorphic["core"];
  identity: Identity;
  userId: string;
  log: (line: string) => void;
}): Promise<void> {
  const running = await args.core.db
    .selectFrom("agent_turns as turn")
    .innerJoin("agent_sessions as session", "session.id", "turn.session_id")
    .select(["session.id", "session.project_id"])
    .distinct()
    .where("session.external_user_id", "=", args.userId)
    .where("turn.status", "in", [...ACTIVE_TURN_STATUSES])
    .execute();
  for (const session of running) {
    try {
      await args.core.agentSessions?.interrupt(
        args.identity,
        session.project_id,
        session.id,
      );
    } catch (error) {
      args.log(
        `Could not interrupt session ${session.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/**
 * Say what a process on a shared database does from its first second (ADR
 * 0370), in one line an operator reads at boot, when it joins at least one
 * other live server process. A deployment's only server says nothing, and
 * a count that fails never fails the boot.
 */
export async function announceReplica(args: {
  nodeId: string;
  /** Other server processes holding a live lease on this database. */
  others: () => Promise<number>;
  backend: string;
  plansMachines: boolean;
  log: (line: string) => void;
}): Promise<void> {
  let others: number;
  try {
    others = await args.others();
  } catch (error) {
    args.log(
      `Could not count the other server processes on this database: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return;
  }
  if (others < 1) return;
  args.log(
    `Replica ${args.nodeId} joins ${others} other live server process(es) on this database as a full member: it runs queued automations and chat turns in its own sandboxes (${args.backend}), fires schedules, delivers events${
      args.plansMachines ? ", starts, stops and replaces machines" : ""
    } and moves the work of server processes that stopped. Never start one for a setup task: call the running server's operator listener instead.`,
  );
}

function loadOrCreateHostId(file: string): string {
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // First boot creates a stable identity below.
  }
  const hostId = `server:${randomUUID()}`;
  fs.writeFileSync(file, `${hostId}\n`, { mode: 0o600 });
  return hostId;
}

const LANDING_PAGE = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Work server</title>
<body style="margin:0;display:grid;place-items:center;min-height:100dvh;background:#0a0a0b;color:#e6e6e9;font-family:system-ui">
<div style="text-align:center;padding:2rem">
${workMark({ size: 72 })}
<h1 style="font-size:1.2rem;margin:.7rem 0 .3rem">Work server</h1>
<p style="color:#9a9aa3;font-size:.9rem;margin:0">Running. Sign in here or connect from the Work app or an MCP client.</p>
</div>
`;

/**
 * The scopes an MCP client is told to ask for when it has no token (ADR
 * 0347): the least that runs a chat. More is granted by stepping up.
 */
const MCP_CHALLENGE_SCOPES = ["work:read", "sessions:run"] as const;

function isLoopbackBase(base: string): boolean {
  const { hostname } = new URL(base);
  return (
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]"
  );
}
