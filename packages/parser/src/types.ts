import {
  hasProjectLockfile,
  isProjectPathWithin,
  isProjectSourcePath,
  PROJECT_APPS_DIR,
  PROJECT_PACKAGE_PATH,
  PROJECT_WORKFLOWS_DIR,
} from "@catamorphic/workflow/project-layout";

/** Guest runtime package; frontend-only, never resolvable in execution installs. */
export const APP_RUNTIME_PACKAGE = "@catamorphic/app";

/**
 * The project's dev-time tooling package (the seeded `scripts/check.ts`
 * imports it). Execution production installs omit this dev dependency; unlocked
 * execution and build manifests strip it alongside the app runtime.
 */
export const PROJECT_TOOLING_PACKAGE = "@catamorphic/parser";

/** Packages stripped when preparing sandbox manifests without a frozen lock. */
export const SANDBOX_STRIPPED_PACKAGES: readonly string[] = [
  APP_RUNTIME_PACKAGE,
  PROJECT_TOOLING_PACKAGE,
];

/** The workflow authoring package, which no public registry serves yet. */
const WORKFLOW_AUTHORING_PACKAGE = "@catamorphic/workflow";

/**
 * Also stripped from the workspace root manifest, which declares the workflow
 * package only so `.work/triggers/` resolves it for types. The workflows
 * package keeps its declaration: that is what selects the host's local copy,
 * uploaded into the execution's node_modules.
 */
const WORKSPACE_ROOT_STRIPPED_PACKAGES: readonly string[] = [
  ...SANDBOX_STRIPPED_PACKAGES,
  WORKFLOW_AUTHORING_PACKAGE,
];

/**
 * Drops frontend app sources from a project file set, and strips the
 * frontend-only `@catamorphic/app` dependency from remaining manifests
 * (contracts declares it for types). Apps never execute in a workflow
 * sandbox, so excluding them keeps app edits from invalidating the execution
 * artifact digest and keeps frontend dependencies out of the execution
 * sandbox. Locked snapshots retain unmodified dependency manifests, including
 * app manifests, so frozen lockfile validation remains sound. A filtered
 * production install omits their frontend and dev packages. Unlocked snapshots
 * strip registry-less dependencies before the local package fallback is staged.
 */
export function executionFiles(
  files: Record<string, string>,
): Record<string, string> {
  const locked = hasProjectLockfile(files);
  return Object.fromEntries(
    Object.entries(files)
      .filter(
        ([filePath]) =>
          isProjectSourcePath(filePath) &&
          (!isProjectPathWithin(filePath, PROJECT_APPS_DIR) ||
            (locked && filePath.endsWith("/package.json"))),
      )
      .map(([filePath, content]) => [
        filePath,
        !locked && filePath.endsWith("package.json")
          ? stripSandboxUnresolvableDependencies({
              packageJson: content,
              packageNames:
                filePath === PROJECT_PACKAGE_PATH
                  ? WORKSPACE_ROOT_STRIPPED_PACKAGES
                  : SANDBOX_STRIPPED_PACKAGES,
            })
          : content,
      ]),
  );
}

function stripSandboxUnresolvableDependencies({
  packageJson,
  packageNames,
}: {
  packageJson: string;
  packageNames: readonly string[];
}): string {
  if (!packageNames.some((name) => packageJson.includes(name))) {
    return packageJson;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson);
  } catch {
    return packageJson;
  }
  if (typeof parsed !== "object" || parsed === null) return packageJson;
  const manifest = parsed as Record<string, unknown>;
  for (const section of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
  ]) {
    const deps = manifest[section];
    if (typeof deps === "object" && deps !== null) {
      for (const name of packageNames) {
        delete (deps as Record<string, unknown>)[name];
      }
    }
  }
  return JSON.stringify(manifest, null, 2);
}

export type WorkflowNodeType =
  | "input"
  | "source"
  | "sink"
  | "step"
  | "branch"
  | "if-block"
  | "loop-block"
  | "parallel-block"
  | "scope-block"
  | "durable-boundary"
  | "batch"
  | "pause"
  | "call-workflow"
  | "return";

export interface SourceRange {
  start: number;
  end: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  file?: string;
}

export interface ParameterInfo {
  name: string;
  type: string;
  optional: boolean;
  displayName?: string;
  description?: string;
  defaultValue?: string;
  /** JSON Schema of this parameter's type, when statically derivable. */
  schema?: unknown;
}

export interface StepArgumentSource {
  variable: string;
  variableDisplayName?: string;
  stepNodeId?: string;
  stepLabel?: string;
}

export interface StepArgument {
  name: string;
  displayName?: string;
  value: string;
  source?: StepArgumentSource;
}

/**
 * How a host wants a trigger kind rendered. Filled in by the serving layer
 * from the host's registered kinds — the parser only knows kind names.
 */
export interface TriggerKindDisplay {
  label?: string;
  icon?: string;
  color?: string;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  label: string;
  description?: string;
  sourceRange: SourceRange;
  metadata: Record<string, string>;
  /** Present on the entry `input` node when the workflow declares triggers. */
  triggerBindings?: Array<{
    kind: string;
    /** Always a JsonConstant; see {@link WorkflowTriggerBinding.config}. */
    config: unknown;
    where?: unknown;
    display?: TriggerKindDisplay;
  }>;
  parameters?: ParameterInfo[];
  arguments?: StepArgument[];
  condition?: string;
  loopVariable?: string;
  loopIterable?: string;
  duration?: string;
  stateExpression?: string;
  workflowName?: string;
  workflowInputExpression?: string;
  workflowTarget?: WorkflowCallTargetDescriptor;
  returnExpression?: string;
  functionName?: string;
  parentId?: string;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  type: "sequential" | "branch-true" | "branch-false";
}

export interface WorkflowCapabilities {
  batchProcessing: boolean;
  cancellation: boolean;
}

export interface WorkflowExportTarget {
  modulePath: string;
  exportName: string;
}

export interface BoundaryRetryDescriptor {
  maxAttemptsExpression?: string;
  backoff?: {
    initialExpression?: string;
    maximumExpression?: string;
    multiplierExpression?: string;
  };
}

export interface BoundaryRateLimitDescriptor {
  globalKeyExpression: string;
  partitionKeyExpression?: string;
  capacityExpression: string;
  refillRatePerSecondExpression: string;
  costExpression?: string;
}

export interface BoundaryExecutionDescriptor {
  type: "boundary";
  topLevelIndex: number;
  nodeId: string;
  sourceRange: SourceRange;
  runRange: SourceRange;
  retry: BoundaryRetryDescriptor;
  rateLimits?: BoundaryRateLimitDescriptor[];
}

export interface PhysicalBatchStepPolicyDescriptor {
  maxItemsExpression: string;
  maxWaitMsExpression: string;
  maxBytesExpression?: string;
  rateLimitsExpression?: string;
  partitionByExpression?: string;
}

export interface PhysicalBatchStepDescriptor {
  nodeId: string;
  functionName: string;
  sourceRange: SourceRange;
  policy: PhysicalBatchStepPolicyDescriptor;
  exportTarget: WorkflowExportTarget;
}

export interface BatchFailurePolicyDescriptor {
  mode: "continue" | "fail_fast";
  maxFailures?: number;
}

export interface BatchExecutionDescriptor {
  type: "batch";
  topLevelIndex: number;
  nodeId: string;
  sourceRange: SourceRange;
  source: { sourceRange: SourceRange };
  process: {
    sourceRange: SourceRange;
    stepNodeIds: string[];
    physicalSteps: PhysicalBatchStepDescriptor[];
  };
  failurePolicy: BatchFailurePolicyDescriptor;
  sink?: { sourceRange: SourceRange };
}

export type WorkflowExecutionUnitDescriptor =
  | BoundaryExecutionDescriptor
  | BatchExecutionDescriptor;

export interface WorkflowExecutionDescriptor {
  exportTarget: WorkflowExportTarget;
  steps: WorkflowExecutionUnitDescriptor[];
}

export interface WorkflowCallTargetDescriptor {
  exportTarget: WorkflowExportTarget;
  capabilities: WorkflowCapabilities;
  execution: WorkflowExecutionDescriptor;
}

/** A JSON value that was written as a constant expression in source. */
export type JsonConstant =
  | null
  | boolean
  | number
  | string
  | JsonConstant[]
  | { [key: string]: JsonConstant };

/**
 * A workflow's declared subscription to a host trigger kind, extracted
 * statically from `defineWorkflow`'s `triggers` list. `config` always holds
 * a {@link JsonConstant} — the parser rejects computed expressions — so
 * hosts can introspect bindings without executing project code. Typed
 * `unknown` so the OpenAPI-derived response types stay assignable.
 */
export interface WorkflowTriggerBinding {
  /** The kind as written: a host kind or a project trigger kind. */
  kind: string;
  /** The config as written, without `where`. */
  config: unknown;
  /** The binding's own filter (ADR 0171), when it declares one. */
  where?: unknown;
  sourceRange: SourceRange;
}

/**
 * A trigger kind the project defines (ADR 0171): an exported
 * `defineTrigger({ name, from: trigger(...), where })` in `.work/triggers/`.
 * Read statically, like workflow bindings; nothing about it runs.
 */
export interface ProjectTriggerKind {
  name: string;
  description?: string;
  /** The exported constant holding the kind, for generated types. */
  exportName: string;
  filePath: string;
  /** The kind it builds on, as written in `from: trigger(...)`. */
  from: { kind: string; config: unknown; where?: unknown };
  where?: unknown;
  /**
   * Workflows may record this kind's events although a kind it builds on
   * verifies senders (ADR 0326).
   */
  recordable?: true;
  sourceRange: SourceRange;
}

/**
 * A binding as the host stores it: the host kind at the root of any chain
 * of project kinds, that kind's config, and every filter along the way,
 * all of which must match.
 */
export interface ResolvedTriggerBinding {
  kind: string;
  config: unknown;
  where: unknown[];
  /** The project kind the workflow bound, kept for display. */
  projectKind?: string;
  /** A kind along the chain lets workflows record its events (ADR 0326). */
  recordable?: true;
}

export interface WorkflowGraph {
  name: string;
  capabilities: WorkflowCapabilities;
  execution: WorkflowExecutionDescriptor;
  displayName?: string;
  description?: string;
  controls?: { cancel?: true };
  input: { parameters: ParameterInfo[] };
  /**
   * JSON Schema of the workflow input (the first step's input type). `{}`
   * when the type could not be derived — permissive, never rejecting.
   */
  inputSchema: unknown;
  /** JSON Schema of the last step's resolved output. `{}` when unknown. */
  outputSchema: unknown;
  /** Host trigger kinds this workflow subscribes to. */
  triggers: WorkflowTriggerBinding[];
  /**
   * Runs about one subject take turns (ADR 0325): the dot path into the
   * run input naming the subject, and what a run does while another is live
   * for it. Absent when the workflow declares none.
   */
  concurrency?: WorkflowConcurrency;
  connections: WorkflowConnectionRequirement[];
  /**
   * Project permissions the workflow declares (ADR 0158): its runs get only
   * these, and turning it on needs someone who holds them. Sorted, unique.
   */
  permissions: string[];
  /**
   * Project store paths the workflow's runs read or write (ADR 0335): a
   * path ending in `/` is a folder. Turning it on consents to these, and
   * its runs reach nothing else of the store. Sorted, unique by path.
   */
  documents: WorkflowDocumentAccess[];
  /**
   * Whether any execution path can leave the run waiting on the clock or the
   * queue — a pause, a retry policy, a rate limit, a batch, or a child
   * workflow call. `false` is a hard guarantee that a sync trigger firing
   * returns a completed result.
   */
  canSuspend: boolean;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  sourceCode: string;
  filePath?: string;
  projectFiles?: string[];
}

export interface WorkflowDocumentAccess {
  path: string;
  access: "read" | "write";
}

export interface WorkflowConcurrency {
  key: string;
  onConflict: "queue" | "ignore" | "restart" | "error";
  /** Paths whose values make queued runs alike, which join (ADR 0337). */
  coalesce?: string[];
}

export interface WorkflowConnectionRequirement {
  alias: string;
  principal?: "member" | "service" | "either";
  capabilities?: string[];
  optional?: boolean;
}

export interface DiscoveredWorkflow {
  functionName: string;
  capabilities: WorkflowCapabilities;
  filePath: string;
  graph: WorkflowGraph;
}

export interface ParseError {
  file?: string;
  message: string;
  /**
   * The workflow the error belongs to, when it stops only that workflow
   * (its definition or a policy it cannot read). Absent for project-level
   * errors, which stop every workflow.
   */
  workflowName?: string;
}

export interface ProjectParseResult {
  workflows: DiscoveredWorkflow[];
  secrets: DeclaredSecret[];
  /**
   * The app-facing contract surface, when `.work/workflows/src/app-api.ts` exists.
   * Property names on the exported contract object become the callable set
   * apps are authorized against.
   */
  appApi: AppApiSurface | null;
  /** Project trigger kinds from `.work/triggers/`, sorted by name. */
  triggerKinds: ProjectTriggerKind[];
  errors: ParseError[];
}

/** Conventional location of the app contract surface inside a project. */
export const APP_API_SOURCE_PATH = `${PROJECT_WORKFLOWS_DIR}/src/app-api.ts`;

export interface AppApiSurface {
  filePath: string;
  entries: AppApiEntry[];
}

export interface AppApiEntry {
  /** Name apps call — the property name on the contract object. */
  exposedName: string;
  /** The workflow function it resolves to. */
  workflowName: string;
  capabilities: WorkflowCapabilities;
  /** JSON Schema of the workflow's input, joined from its parsed graph. */
  inputSchema?: unknown;
  /** JSON Schema of the workflow's resolved output. */
  outputSchema?: unknown;
}

/** A secret declared in project code via `defineSecrets({ ... })`. */
export interface DeclaredSecret {
  name: string;
  label?: string;
  description?: string;
  required: boolean;
  default?: string;
  /** `webhook`: verifies incoming webhooks only and never reaches a run. */
  use: "run" | "webhook";
  filePath: string;
}
