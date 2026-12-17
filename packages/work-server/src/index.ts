/**
 * The Work server as a library (ADRs 0160, 0294). A deployment owns its
 * entry point and image, calling `createWorkServer({ config, hooks })`.
 * `apps/server/src/index.ts` is reference source; config is typed data,
 * hooks are code (ADR 0183).
 */
// What a company's own server file needs (ADR 0261), from one package.
export {
  type CacheArchiveKey,
  type CacheStore,
  type ConnectionActionContext,
  type ConnectionActionGuard,
  ConnectionActionRefusedError,
  type ConnectionGuardVerdict,
  type ConnectionProvider,
  type ModelRequest,
  type ModelRequestRewrite,
} from "@catamorphic/core";
export {
  SIGN_IN_HARNESSES,
  SIGN_IN_SPECS,
  type SignInHarness,
  signInHarness,
} from "@catamorphic/sandbox";
export {
  defineCapability,
  defineGitConnectionProvider,
  defineHttpApiConnectionProvider,
  defineModelConnectionProvider,
  definePostgresConnectionProvider,
} from "@catamorphic/server-sdk";
export {
  type WorkAuthConfig,
  WorkAuthConfigSchema,
} from "./auth/auth-config.js";
export {
  isSecurePublicUrl,
  type WorkAgentEffort,
  type WorkAgentSettings,
  type WorkServerConfig,
  workServerConfigFromEnv,
} from "./config.js";
export {
  type ExecutionProbes,
  executionSettingsFromEnv,
  type ResolvedExecutionSettings,
  resolveExecutionSettings,
  type WorkExecutionSettings,
  type WorkSandboxBackend,
} from "./execution-config.js";
export {
  type GatewayConfig,
  GatewayConfigSchema,
  type GatewayConnectionConfig,
} from "./gateway/gateway-config.js";
export type { AccountStanding } from "./identity/account-lifecycle.js";
export {
  type DirectoryAccountStatus,
  type DirectoryInactiveReason,
  type DirectoryProvider,
  DirectoryUnavailableError,
} from "./identity/directory.js";
export {
  type GoogleDirectoryCredentials,
  type GoogleServiceAccountKey,
  GoogleWorkspaceDirectory,
} from "./identity/google-directory.js";
export {
  DEFAULT_LOST_AFTER_MINUTES,
  type DesiredMachine,
  DesiredMachineSchema,
  handedOffKey,
  MACHINE_EVENT_KINDS,
  type MachineConnected,
  type MachineCreateRequest,
  type MachineCreateResult,
  type MachineEvent,
  type MachineEventKind,
  type MachineFacts,
  type MachinePlanFacts,
  type MachinePreparation,
  type MachinePrincipal,
  type MachineState,
  type MachinesHook,
  type MachineTarget,
  type MachineVerb,
  type PersonFacts,
  preparedFor,
  spareProject,
  type WaitingWork,
} from "./machines/contract.js";
export type { MachinePassSummary } from "./machines/sequencer.js";
export {
  lanAddresses,
  type MdnsResponder,
  startMdnsResponder,
} from "./mdns.js";
export {
  handleRoutineTurn,
  matchSlackTopic,
  type RoutineInference,
} from "./routines/agent.js";
export {
  type RoutineCheck,
  type RoutineCommand,
  RoutineCommandSchema,
  type RoutineRecord,
  type RoutineRun,
  type RoutineSnapshot,
  RoutineSnapshotSchema,
  type RoutineWorkflow,
  RoutineWorkflowSchema,
} from "./routines/contract.js";
export {
  createRoutineControls,
  type RoutineMember,
  type RoutineOptions,
} from "./routines/controls.js";
export { handleRoutineMessage } from "./routines/slack.js";
export { createSlackChannelClient } from "./routines/slack-channel.js";
export { resolveSlackMember } from "./routines/slack-membership.js";
export { createSlackMonitor } from "./routines/slack-monitor.js";
export { createWatcherChannel } from "./routines/watcher-channel.js";
export {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
  type WorkServerHooks,
  type WorkServerOptions,
} from "./server.js";
export {
  listMachineSignIns,
  MachineHeldError,
  type MachineSignIn,
  signInOnMachine,
  signInRoot,
  signOutOnMachine,
} from "./workers/sign-ins.js";
export {
  WORKER_PROTOCOL,
  WORKER_PROTOCOL_HEADER,
} from "./workers/worker-protocol.js";
export {
  startWorkWorker,
  WorkerUpgradeRequiredError,
  type WorkWorkerOptions,
} from "./workers/worker-runtime.js";
