import { normalizeWorkflowDocuments } from "@catamorphic/workflow/document-access";
import {
  isProjectPathWithin,
  PROJECT_APPS_DIR,
  PROJECT_CONTRACTS_DIR,
  PROJECT_TRIGGERS_DIR,
  PROJECT_WORKFLOWS_DIR,
} from "@catamorphic/workflow/project-layout";
import {
  type ArrowFunction,
  type CallExpression,
  type ForInStatement,
  type ForOfStatement,
  type ForStatement,
  type FunctionDeclaration,
  type FunctionExpression,
  type IfStatement,
  type MethodDeclaration,
  Node,
  type ObjectLiteralExpression,
  Project,
  type SourceFile,
  type Statement,
  SyntaxKind,
  type VariableDeclaration,
  type VariableStatement,
  type WhileStatement,
} from "ts-morph";
import { extractJsDocMetadata, extractParameterInfo } from "./jsdoc.js";
import { resolveTriggerBinding } from "./project-triggers.js";
import {
  jsonSchemaFromBoundaryReturn,
  jsonSchemaFromType,
  WORKFLOW_STUB_DTS,
} from "./schema-extract.js";
import {
  evaluateStaticValue,
  findStaticProperty,
  isStaticRecord,
  resolveStaticObject,
} from "./static-policy.js";
import { transitionCallName } from "./transition-calls.js";
import { whereErrors } from "./trigger-where.js";
import type {
  AppApiEntry,
  AppApiSurface,
  BatchExecutionDescriptor,
  BoundaryExecutionDescriptor,
  BoundaryRateLimitDescriptor,
  BoundaryRetryDescriptor,
  DeclaredSecret,
  DiscoveredWorkflow,
  JsonConstant,
  ParameterInfo,
  ParseError,
  PhysicalBatchStepPolicyDescriptor,
  ProjectParseResult,
  ProjectTriggerKind,
  SourceRange,
  StepArgument,
  StepArgumentSource,
  WorkflowCallTargetDescriptor,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
  WorkflowTriggerBinding,
} from "./types.js";
import { APP_API_SOURCE_PATH } from "./types.js";

let nodeCounter = 0;
let currentWorkflowFile: string | undefined;

function nextId(): string {
  return `node_${++nodeCounter}`;
}

/**
 * ts-morph's in-memory file system normalizes every path to an absolute one
 * (e.g. "src/a.ts" becomes "/src/a.ts"). Callers on the outside pass and
 * expect repo-relative paths, so strip the leading slash before letting any
 * path escape this module.
 */
function normalizePath(p: string): string {
  return p.startsWith("/") ? p.slice(1) : p;
}

function getSourceRange(node: Node): SourceRange {
  const sf = node.getSourceFile();
  const start = node.getStart();
  const end = node.getEnd();
  const startPos = sf.getLineAndColumnAtPos(start);
  const endPos = sf.getLineAndColumnAtPos(end);
  const filePath = normalizePath(sf.getFilePath());
  const file =
    currentWorkflowFile && filePath !== currentWorkflowFile
      ? filePath
      : undefined;
  return {
    start,
    end,
    startLine: startPos.line,
    startColumn: startPos.column,
    endLine: endPos.line,
    endColumn: endPos.column,
    file,
  };
}

function getCallName(node: CallExpression): string {
  return node.getExpression().getText();
}

function extractAwaitedCall(statement: Statement): CallExpression | undefined {
  if (Node.isExpressionStatement(statement)) {
    const expr = statement.getExpression();
    if (Node.isAwaitExpression(expr)) {
      const inner = expr.getExpression();
      return Node.isCallExpression(inner) ? inner : undefined;
    }
    return Node.isCallExpression(expr) ? expr : undefined;
  }

  if (Node.isVariableStatement(statement)) {
    for (const decl of statement.getDeclarationList().getDeclarations()) {
      const init = decl.getInitializer();
      if (init && Node.isAwaitExpression(init)) {
        const inner = init.getExpression();
        return Node.isCallExpression(inner) ? inner : undefined;
      }
    }
  }

  return undefined;
}

interface VariableInfo {
  displayName?: string;
  sourceNodeId?: string;
  sourceStepLabel?: string;
}

type StepFunction =
  | FunctionDeclaration
  | FunctionExpression
  | ArrowFunction
  | MethodDeclaration;

interface StepDefinition {
  fn: StepFunction;
  metadataSource?: VariableStatement;
  batchMetadata?: Record<string, string>;
  batch?: {
    exported: boolean;
    exportName: string;
    modulePath: string;
    policy: Partial<PhysicalBatchStepPolicyDescriptor>;
    /** Why `batch` could not be read, when it could not (ADR 0382). */
    policyProblem?: { path: string; reason: string };
  };
}

interface ParseContext {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  returnNodeIds: string[];
  sourceFile: SourceFile;
  stepFunctions: Map<string, StepDefinition>;
  variables: Map<string, VariableInfo>;
  /** The workflow being parsed, named in policy errors. */
  workflowName: string;
  workflowFile?: string;
  returnLabel?: string;
  statementMode?: "boundary" | "batch-process";
  workflowStack?: Set<string>;
}

type DurableCallback = ArrowFunction | FunctionExpression | MethodDeclaration;

function lookupStepMetadata(
  ctx: ParseContext,
  fnName: string,
): {
  displayName?: string;
  description?: string;
  metadata: Record<string, string>;
} {
  if (fnName === "skipBatchItem") {
    return {
      displayName: "Skip item",
      metadata: { icon: "circle-slash-2" },
    };
  }
  const fn = ctx.stepFunctions.get(fnName);
  if (!fn) {
    const host = hostCallLabel(fnName);
    return host
      ? { displayName: host.label, metadata: { icon: host.icon } }
      : { metadata: {} };
  }
  const jsdoc = extractJsDocMetadata(fn.metadataSource ?? fn.fn);
  return {
    displayName: jsdoc.displayName,
    description: jsdoc.description,
    metadata: { ...jsdoc.tags, ...fn.batchMetadata },
  };
}

/** Chat operations a workflow asks the host for (catamorphic.sessions). */
const SESSION_OPERATION_LABELS: Record<string, string> = {
  deliver: "Message a chat",
  start: "Start a chat",
  send: "Message a chat",
  wait: "Wait for a chat",
  read: "Read a chat",
  changedPaths: "List changed files",
  answer: "Answer a chat",
  list: "List chats",
  fork: "Fork a chat",
  spawn: "Start a subsession",
  archive: "Archive a chat",
  unarchive: "Restore a chat",
  interrupt: "Interrupt a chat",
  restart: "Restart a chat's turn",
  complete: "Mark a chat's work done",
  reopen: "Reopen a chat's work",
  stopWatcher: "Stop a watcher",
  exec: "Run a command in a chat's workspace",
  refuseResult: "Refuse a result",
  stop: "Stop this automation",
  close: "Close a chat",
  setMetadata: "Set chat metadata",
};

/**
 * A readable label for a host call such as
 * `context.host["catamorphic.sessions"].deliver` or
 * `context.connections.gmail.search`, so the canvas never shows code.
 */
function hostCallLabel(
  fnName: string,
): { label: string; icon: string } | undefined {
  const sessions = /host\[\s*["'`]catamorphic\.sessions["'`]\s*\]\.(\w+)$/.exec(
    fnName,
  );
  if (sessions?.[1])
    return {
      label: SESSION_OPERATION_LABELS[sessions[1]] ?? humanize(sessions[1]),
      icon: "message-square",
    };
  const connection = /connections\.(\w+)\.(\w+)$/.exec(fnName);
  if (connection?.[1] && connection[2])
    return {
      label: `${humanize(connection[1])}: ${humanize(connection[2]).toLowerCase()}`,
      icon: "plug",
    };
  return undefined;
}

function humanize(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function lookupStepParams(ctx: ParseContext, fnName: string) {
  const fn = ctx.stepFunctions.get(fnName);
  if (!fn) return undefined;
  const jsdoc = extractJsDocMetadata(fn.fn);
  const params = extractParameterInfo(fn.fn, jsdoc.paramMetadata);
  return params.length > 0 ? params : undefined;
}

function validateStepCall(ctx: ParseContext, fnName: string): void {
  const step = ctx.stepFunctions.get(fnName);
  if (step?.batch && ctx.statementMode !== "batch-process") {
    throw new Error(
      `Batch step '${fnName}' may only be called inside defineBatch.process`,
    );
  }
}

function validateBatchStepCallLocations(opts: {
  root: Node;
  stepFunctions: Map<string, StepDefinition>;
  processCallbacks: BatchCallback[];
}): void {
  const processRanges = opts.processCallbacks.map((callback) => ({
    start: callback.getStart(),
    end: callback.getEnd(),
  }));
  for (const call of opts.root.getDescendantsOfKind(
    SyntaxKind.CallExpression,
  )) {
    const fnName = getCallName(call);
    if (!opts.stepFunctions.get(fnName)?.batch) continue;
    const inProcess = processRanges.some(
      (range) => call.getStart() >= range.start && call.getEnd() <= range.end,
    );
    if (!inProcess) {
      throw new Error(
        `Batch step '${fnName}' may only be called inside defineBatch.process`,
      );
    }
  }
}

function addEdgesFromPrevious(
  ctx: ParseContext,
  previousIds: string[],
  targetId: string,
  type: WorkflowEdge["type"] = "sequential",
): void {
  for (const prev of previousIds) {
    ctx.edges.push({
      id: `${prev}->${targetId}`,
      source: prev,
      target: targetId,
      type,
    });
  }
}

function extractLeadingDisplayName(stmt: Statement): string | undefined {
  const ranges = stmt.getLeadingCommentRanges();
  for (const range of ranges) {
    const text = range.getText();
    const match = text.match(/@displayname\s+(.+?)(?:\s*\*\/|\s*$)/i);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return undefined;
}

function extractLeadingJsDocMetadata(node: Node): {
  displayName?: string;
  description?: string;
  icon?: string;
  tags: Record<string, string>;
  paramMetadata: Map<string, { displayName?: string; description?: string }>;
} {
  const result: {
    displayName?: string;
    description?: string;
    icon?: string;
    tags: Record<string, string>;
    paramMetadata: Map<string, { displayName?: string; description?: string }>;
  } = { tags: {}, paramMetadata: new Map() };
  const text = node
    .getLeadingCommentRanges()
    .map((range) => range.getText())
    .reverse()
    .find((comment) => comment.startsWith("/**"));
  if (!text) return result;

  const readTag = (tagName: string): string | undefined =>
    text.match(new RegExp(`@${tagName}\\s+([^\\n*]+)`, "i"))?.[1]?.trim();
  result.displayName = readTag("displayname");
  result.description = readTag("description");
  result.icon = readTag("icon");
  if (result.displayName) result.tags.displayname = result.displayName;
  if (result.description) result.tags.description = result.description;
  if (result.icon) result.tags.icon = result.icon;

  const paramPattern = /@param\s+(\w+)\s*-?\s*([^\n*]*)/gi;
  for (const match of text.matchAll(paramPattern)) {
    const name = match[1];
    if (!name) continue;
    const content = match[2]?.trim() ?? "";
    const displayName = content.match(/@displayname\s+([^|@]+)/i)?.[1]?.trim();
    const description = content.match(/@description\s+([^|@]+)/i)?.[1]?.trim();
    result.paramMetadata.set(name, {
      displayName,
      description:
        description ?? (!displayName && content ? content : undefined),
    });
    result.tags[`param:${name}`] = content;
  }
  return result;
}

function resolveArgumentSource(
  expression: string,
  ctx: ParseContext,
): StepArgumentSource | undefined {
  if (
    /^["'`]/.test(expression) ||
    /^-?\d/.test(expression) ||
    expression === "true" ||
    expression === "false" ||
    expression === "null" ||
    expression === "undefined"
  ) {
    return undefined;
  }

  const rootVar = expression.split(".")[0]?.split("[")[0]?.trim();
  if (!rootVar) return undefined;

  const info = ctx.variables.get(rootVar);
  if (!info) return undefined;

  return {
    variable: rootVar,
    variableDisplayName: info.displayName,
    stepNodeId: info.sourceNodeId,
    stepLabel: info.sourceStepLabel,
  };
}

function extractCallArgumentsAt(
  callNode: CallExpression,
  ctx: ParseContext,
  fnName: string,
  argumentIndex: number,
): StepArgument[] | undefined {
  const args = callNode.getArguments();
  const objectArgument = args[argumentIndex];
  if (!objectArgument || !Node.isObjectLiteralExpression(objectArgument)) {
    return undefined;
  }

  const fn = ctx.stepFunctions.get(fnName);
  const paramMeta = fn
    ? extractJsDocMetadata(fn.fn).paramMetadata
    : new Map<string, { displayName?: string; description?: string }>();

  const result: StepArgument[] = [];

  for (const prop of objectArgument.getProperties()) {
    if (Node.isPropertyAssignment(prop)) {
      const name = prop.getName();
      const init = prop.getInitializer();
      if (!init) continue;
      const value = init.getText();
      const meta = paramMeta.get(name);
      result.push({
        name,
        displayName: meta?.displayName,
        value,
        source: resolveArgumentSource(value, ctx),
      });
    } else if (Node.isShorthandPropertyAssignment(prop)) {
      const name = prop.getName();
      const meta = paramMeta.get(name);
      result.push({
        name,
        displayName: meta?.displayName,
        value: name,
        source: resolveArgumentSource(name, ctx),
      });
    }
  }

  return result.length > 0 ? result : undefined;
}

function extractCallArguments(
  callNode: CallExpression,
  ctx: ParseContext,
  fnName: string,
): StepArgument[] | undefined {
  return extractCallArgumentsAt(callNode, ctx, fnName, 0);
}

function registerVariablesFromStatement(
  ctx: ParseContext,
  stmt: Statement,
  sourceNodeId?: string,
  sourceStepLabel?: string,
): void {
  if (!Node.isVariableStatement(stmt)) return;

  const varDisplayName = extractLeadingDisplayName(stmt);

  for (const decl of stmt.getDeclarationList().getDeclarations()) {
    const nameNode = decl.getNameNode();
    if (Node.isIdentifier(nameNode)) {
      ctx.variables.set(nameNode.getText(), {
        displayName: varDisplayName,
        sourceNodeId,
        sourceStepLabel,
      });
    }
  }
}

interface IfBranch {
  condition: string | undefined;
  statements: Statement[];
  sourceNode: Node;
}

function collectIfBranches(stmt: IfStatement): IfBranch[] {
  const branches: IfBranch[] = [];

  const thenBlock = stmt.getThenStatement();
  const thenStatements = Node.isBlock(thenBlock)
    ? thenBlock.getStatements()
    : [thenBlock];
  branches.push({
    condition: stmt.getExpression().getText(),
    statements: thenStatements,
    sourceNode: stmt,
  });

  const elseStatement = stmt.getElseStatement();
  if (elseStatement) {
    if (Node.isIfStatement(elseStatement)) {
      branches.push(...collectIfBranches(elseStatement));
    } else if (Node.isBlock(elseStatement)) {
      branches.push({
        condition: undefined,
        statements: elseStatement.getStatements(),
        sourceNode: elseStatement,
      });
    } else {
      branches.push({
        condition: undefined,
        statements: [elseStatement],
        sourceNode: elseStatement,
      });
    }
  }

  return branches;
}

function extractIIFECall(expr: Node): { body: Node; stmt: Node } | undefined {
  let callExpr: CallExpression | undefined;
  if (Node.isAwaitExpression(expr)) {
    const inner = expr.getExpression();
    if (Node.isCallExpression(inner)) callExpr = inner;
  } else if (Node.isCallExpression(expr)) {
    callExpr = expr;
  }
  if (!callExpr) return undefined;

  const callee = callExpr.getExpression();
  if (Node.isParenthesizedExpression(callee)) {
    const inner = callee.getExpression();
    if (Node.isArrowFunction(inner) || Node.isFunctionExpression(inner)) {
      const body = inner.getBody();
      if (Node.isBlock(body)) {
        return { body, stmt: expr };
      }
    }
  }
  if (Node.isArrowFunction(callee) || Node.isFunctionExpression(callee)) {
    const body = callee.getBody();
    if (Node.isBlock(body)) {
      return { body, stmt: expr };
    }
  }
  return undefined;
}

function parseScopeBlock(
  ctx: ParseContext,
  block: Node,
  previousIds: string[],
  parentId?: string,
  sourceNode?: Node,
): string[] {
  const stmtNode = sourceNode ?? block;
  const displayName = Node.isStatement(stmtNode)
    ? extractLeadingDisplayName(stmtNode)
    : undefined;
  const blockId = nextId();
  ctx.nodes.push({
    id: blockId,
    type: "scope-block",
    label: displayName ?? "Block",
    sourceRange: getSourceRange(stmtNode),
    metadata: {},
    parentId,
  });

  addEdgesFromPrevious(ctx, previousIds, blockId);

  if (Node.isBlock(block)) {
    const stmts = block.getStatements();
    if (stmts.length > 0) {
      parseStatements(ctx, stmts, [], blockId);
    }
  }

  return [blockId];
}

function parseStatements(
  ctx: ParseContext,
  statements: Statement[],
  previousIds: string[],
  parentId?: string,
): string[] {
  let currentIds = [...previousIds];

  for (const stmt of statements) {
    if (Node.isIfStatement(stmt)) {
      currentIds = parseIfStatement(ctx, stmt, currentIds, parentId);
      continue;
    }

    if (
      Node.isForStatement(stmt) ||
      Node.isForOfStatement(stmt) ||
      Node.isForInStatement(stmt) ||
      Node.isWhileStatement(stmt)
    ) {
      currentIds = parseLoopStatement(ctx, stmt, currentIds, parentId);
      continue;
    }

    if (Node.isReturnStatement(stmt)) {
      const expression = stmt.getExpression();
      const returnedExpression =
        expression && Node.isAwaitExpression(expression)
          ? expression.getExpression()
          : expression;
      if (
        ctx.statementMode === "boundary" &&
        returnedExpression &&
        parseDurableTransitionExpression(
          ctx,
          returnedExpression,
          currentIds,
          parentId,
        )
      ) {
        currentIds = [];
        break;
      }
      if (returnedExpression && Node.isCallExpression(returnedExpression)) {
        const fnName = getCallName(returnedExpression);
        validateStepCall(ctx, fnName);
        const stepMeta = lookupStepMetadata(ctx, fnName);
        const stepNodeId = nextId();
        ctx.nodes.push({
          id: stepNodeId,
          type: "step",
          label: stepMeta.displayName ?? fnName,
          sourceRange: getSourceRange(returnedExpression),
          metadata: stepMeta.metadata,
          description: stepMeta.description,
          functionName: fnName,
          parameters: lookupStepParams(ctx, fnName),
          arguments: extractCallArguments(returnedExpression, ctx, fnName),
          parentId,
        });
        addEdgesFromPrevious(ctx, currentIds, stepNodeId);
        currentIds = [stepNodeId];
      }
      if (ctx.statementMode === "boundary") {
        currentIds = [];
        break;
      }
      const returnExpr = expression?.getText() ?? "";
      const nodeId = nextId();
      ctx.nodes.push({
        id: nodeId,
        type: "return",
        label: ctx.returnLabel ?? "Return",
        sourceRange: getSourceRange(stmt),
        metadata: {},
        returnExpression: returnExpr,
        parentId,
      });
      ctx.returnNodeIds.push(nodeId);
      addEdgesFromPrevious(ctx, currentIds, nodeId);
      currentIds = [];
      break;
    }

    const callNode = extractAwaitedCall(stmt);
    if (callNode) {
      if (callNode.getExpression().getText() === "Promise.all") {
        currentIds = parsePromiseAll(ctx, callNode, stmt, currentIds, parentId);
        continue;
      }

      const fnName = getCallName(callNode);
      validateStepCall(ctx, fnName);
      const stepMeta = lookupStepMetadata(ctx, fnName);
      const nodeId = nextId();
      const stepArgs = extractCallArguments(callNode, ctx, fnName);
      ctx.nodes.push({
        id: nodeId,
        type: "step",
        label: stepMeta.displayName ?? fnName,
        sourceRange: getSourceRange(stmt),
        metadata: stepMeta.metadata,
        description: stepMeta.description,
        functionName: fnName,
        parameters: lookupStepParams(ctx, fnName),
        arguments: stepArgs,
        parentId,
      });
      addEdgesFromPrevious(ctx, currentIds, nodeId);
      registerVariablesFromStatement(
        ctx,
        stmt,
        nodeId,
        stepMeta.displayName ?? fnName,
      );
      currentIds = [nodeId];
      continue;
    }

    if (Node.isBlock(stmt)) {
      currentIds = parseScopeBlock(ctx, stmt, currentIds, parentId);
      continue;
    }

    if (Node.isExpressionStatement(stmt)) {
      const expr = stmt.getExpression();
      const iifeCall = extractIIFECall(expr);
      if (iifeCall) {
        currentIds = parseScopeBlock(
          ctx,
          iifeCall.body,
          currentIds,
          parentId,
          iifeCall.stmt,
        );
        continue;
      }
    }

    if (Node.isVariableStatement(stmt)) {
      registerVariablesFromStatement(ctx, stmt);
    }
  }

  return currentIds;
}

function unwrapExpression(expression: Node): Node {
  if (Node.isParenthesizedExpression(expression)) {
    return unwrapExpression(expression.getExpression());
  }
  if (Node.isAwaitExpression(expression)) {
    return unwrapExpression(expression.getExpression());
  }
  return expression;
}

function unquoteExpression(value: string): string | undefined {
  const trimmed = value.trim();
  const quoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"));
  const unquoted = quoted ? trimmed.slice(1, -1) : trimmed;
  return unquoted.length > 0 ? unquoted : undefined;
}

function readObjectPropertyText(
  object: ObjectLiteralExpression | undefined,
  propertyName: string,
): string | undefined {
  const property = object?.getProperty(propertyName);
  return property && Node.isPropertyAssignment(property)
    ? property.getInitializer()?.getText()
    : undefined;
}

function durableTransitionKind(
  expression: Node,
): "pause" | "callWorkflow" | "conditional" | undefined {
  const unwrapped = unwrapExpression(expression);
  if (Node.isConditionalExpression(unwrapped)) return "conditional";
  if (!Node.isCallExpression(unwrapped)) return undefined;
  return transitionCallName(unwrapped);
}

function workflowCallLabel(ctx: ParseContext, workflowName: string): string {
  for (const sourceFile of ctx.sourceFile.getProject().getSourceFiles()) {
    const declaration = sourceFile
      .getVariableDeclarations()
      .find((candidate) => candidate.getName() === workflowName);
    const statement = declaration?.getVariableStatement();
    if (statement) {
      const displayName = extractJsDocMetadata(statement).displayName;
      if (displayName) return `Call ${displayName}`;
    }
    const fn = sourceFile
      .getFunctions()
      .find((candidate) => candidate.getName() === workflowName);
    if (fn) {
      const displayName = extractJsDocMetadata(fn).displayName;
      if (displayName) return `Call ${displayName}`;
    }
  }
  const readable = workflowName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (character) => character.toUpperCase());
  return `Call ${readable}`;
}

function findWorkflowCallTarget(
  ctx: ParseContext,
  workflowName: string,
): FoundDefinedWorkflow | undefined {
  for (const sourceFile of ctx.sourceFile.getProject().getSourceFiles()) {
    for (const statement of sourceFile.getVariableStatements()) {
      if (!statement.isExported()) continue;
      for (const declaration of statement.getDeclarations()) {
        const initializer = declaration.getInitializer();
        if (
          declaration.getName() !== workflowName ||
          !initializer ||
          !Node.isCallExpression(initializer) ||
          getCallName(initializer) !== "defineWorkflow"
        ) {
          continue;
        }
        return {
          type: "defined",
          declaration,
          sourceFile,
          filePath: normalizePath(sourceFile.getFilePath()),
          name: workflowName,
        };
      }
    }
  }
  return undefined;
}

function workflowTargetMetadataSource(
  workflow: FoundDefinedWorkflow,
): VariableStatement | undefined {
  return workflow.declaration.getVariableStatement();
}

function workflowTargetName(workflow: FoundDefinedWorkflow): string {
  return workflow.name;
}

/** Whether a workflow's `controls.cancel` is set, read statically. */
function workflowCancellation(args: {
  definition: DurableWorkflowDefinition;
  workflowName: string;
}): boolean {
  const step = `Workflow '${args.workflowName}'`;
  const controls = policyRecord({
    value: readStaticPolicy({
      config: args.definition.config,
      name: "controls",
      step,
    }),
    step,
    path: "controls",
  });
  const cancel = controls?.cancel;
  if (cancel !== undefined && typeof cancel !== "boolean") {
    throw policyShapeError({
      step,
      path: "controls.cancel",
      expected: "true or false",
    });
  }
  return cancel === true;
}

function parseWorkflowCallTarget(opts: {
  ctx: ParseContext;
  workflow: FoundDefinedWorkflow;
  parentId: string;
}): WorkflowCallTargetDescriptor {
  const exportName = workflowTargetName(opts.workflow);
  const exportTarget = {
    modulePath: opts.workflow.filePath,
    exportName,
  };
  const definition = parseDurableDefinition(opts.workflow);
  // The called workflow's steps are its own: policy errors name it.
  const callerName = opts.ctx.workflowName;
  opts.ctx.workflowName = opts.workflow.name;
  const parsed = parseWorkflowSteps({
    ctx: opts.ctx,
    definitions: definition.steps,
    parentId: opts.parentId,
    previousIds: [],
  });
  opts.ctx.workflowName = callerName;
  const capabilities = {
    batchProcessing: definition.steps.some((step) => step.type === "batch"),
    cancellation: workflowCancellation({
      definition,
      workflowName: opts.workflow.name,
    }),
  };
  return {
    exportTarget,
    capabilities,
    execution: { exportTarget, steps: parsed.descriptors },
  };
}

/**
 * An expression a boundary returns: a transition (pause, child workflow, a
 * conditional of either) or one step or host call. Returns whether it drew
 * anything.
 */
function parseBoundaryExpression(
  ctx: ParseContext,
  expression: Node,
  previousIds: string[],
  parentId?: string,
): boolean {
  if (parseDurableTransitionExpression(ctx, expression, previousIds, parentId))
    return true;
  const unwrapped = unwrapExpression(expression);
  const call = Node.isAwaitExpression(unwrapped)
    ? unwrapExpression(unwrapped.getExpression())
    : unwrapped;
  if (!Node.isCallExpression(call)) return false;
  const fnName = getCallName(call);
  validateStepCall(ctx, fnName);
  const stepMeta = lookupStepMetadata(ctx, fnName);
  const stepNodeId = nextId();
  ctx.nodes.push({
    id: stepNodeId,
    type: "step",
    label: stepMeta.displayName ?? fnName,
    sourceRange: getSourceRange(call),
    metadata: stepMeta.metadata,
    description: stepMeta.description,
    functionName: fnName,
    parameters: lookupStepParams(ctx, fnName),
    arguments: extractCallArguments(call, ctx, fnName),
    parentId,
  });
  addEdgesFromPrevious(ctx, previousIds, stepNodeId);
  return true;
}

function parseDurableTransitionExpression(
  ctx: ParseContext,
  expression: Node,
  previousIds: string[],
  parentId?: string,
): boolean {
  const unwrapped = unwrapExpression(expression);
  const kind = durableTransitionKind(unwrapped);
  if (!kind) return false;

  if (kind === "conditional" && Node.isConditionalExpression(unwrapped)) {
    const ifBlockId = nextId();
    ctx.nodes.push({
      id: ifBlockId,
      type: "if-block",
      label: "",
      sourceRange: getSourceRange(unwrapped),
      metadata: {},
      parentId,
    });

    const arms = [
      {
        condition: unwrapped.getCondition().getText(),
        expression: unwrapped.getWhenTrue(),
        branchType: "if",
      },
      {
        condition: undefined,
        expression: unwrapped.getWhenFalse(),
        branchType: "else",
      },
    ] as const;
    for (const arm of arms) {
      const branchId = nextId();
      ctx.nodes.push({
        id: branchId,
        type: "branch",
        label: arm.condition ?? "Otherwise",
        condition: arm.condition,
        sourceRange: getSourceRange(arm.expression),
        metadata: { branchType: arm.branchType },
        parentId: ifBlockId,
      });
      addEdgesFromPrevious(ctx, previousIds, branchId);
      const drawn = parseBoundaryExpression(ctx, arm.expression, [], branchId);
      // `cond ? act() : { skipped: true }`: a value-only else draws nothing,
      // so it gets no empty box.
      if (!drawn && arm.branchType === "else") {
        ctx.nodes.splice(
          ctx.nodes.findIndex((node) => node.id === branchId),
          1,
        );
        ctx.edges = ctx.edges.filter((edge) => edge.target !== branchId);
      }
    }
    return true;
  }

  if (!Node.isCallExpression(unwrapped)) return false;
  if (kind === "pause") {
    const options = unwrapped.getArguments()[0];
    const object =
      options && Node.isObjectLiteralExpression(options) ? options : undefined;
    const timeout = readObjectPropertyText(object, "timeout");
    const stateExpression = readObjectPropertyText(object, "state");
    const signalExpression = readObjectPropertyText(object, "signal");
    const signalName = signalExpression
      ? unquoteExpression(signalExpression)
      : undefined;
    const nodeId = nextId();
    ctx.nodes.push({
      id: nodeId,
      type: "pause",
      label: signalName
        ? `Wait for '${signalName}'`
        : timeout
          ? "Pause with timeout"
          : "Pause until resumed",
      sourceRange: getSourceRange(unwrapped),
      metadata: signalName ? { signal: signalName } : {},
      functionName: "pause",
      arguments: extractCallArgumentsAt(unwrapped, ctx, "pause", 0),
      duration: timeout,
      stateExpression,
      parentId,
    });
    addEdgesFromPrevious(ctx, previousIds, nodeId);
    return true;
  }

  const target = unwrapped.getArguments()[0]?.getText() ?? "workflow";
  const options = unwrapped.getArguments()[1];
  const object =
    options && Node.isObjectLiteralExpression(options) ? options : undefined;
  const workflowInputExpression = readObjectPropertyText(object, "input");
  const childWorkflow = findWorkflowCallTarget(ctx, target);
  const childMetadataSource = childWorkflow
    ? workflowTargetMetadataSource(childWorkflow)
    : undefined;
  const childJsDoc = childMetadataSource
    ? extractJsDocMetadata(childMetadataSource)
    : undefined;
  const nodeId = nextId();
  const stack = ctx.workflowStack ?? new Set<string>();
  const childKey = childWorkflow
    ? `${childWorkflow.filePath}#${workflowTargetName(childWorkflow)}`
    : undefined;
  const isRecursive = childKey !== undefined && stack.has(childKey);
  const callNode: WorkflowNode = {
    id: nodeId,
    type: "call-workflow",
    label: workflowCallLabel(ctx, target),
    sourceRange: getSourceRange(unwrapped),
    description: childJsDoc?.description,
    metadata: {
      ...(childJsDoc?.tags ?? {}),
      workflowScope: "true",
      ...(childWorkflow
        ? {
            childModulePath: childWorkflow.filePath,
            childExportName: workflowTargetName(childWorkflow),
          }
        : {}),
      ...(isRecursive ? { recursiveWorkflow: "true" } : {}),
    },
    functionName: "callWorkflow",
    arguments: extractCallArgumentsAt(unwrapped, ctx, "callWorkflow", 1),
    workflowName: target,
    workflowInputExpression,
    parentId,
  };
  ctx.nodes.push(callNode);
  addEdgesFromPrevious(ctx, previousIds, nodeId);

  if (childWorkflow && childKey && !isRecursive) {
    stack.add(childKey);
    try {
      callNode.workflowTarget = parseWorkflowCallTarget({
        ctx,
        workflow: childWorkflow,
        parentId: nodeId,
      });
    } finally {
      stack.delete(childKey);
    }
  }

  return true;
}

function parseIfStatement(
  ctx: ParseContext,
  stmt: IfStatement,
  previousIds: string[],
  parentId?: string,
): string[] {
  const branches = collectIfBranches(stmt);
  const allExitIds: string[] = [];
  let hasElse = false;

  const ifBlockId = nextId();
  ctx.nodes.push({
    id: ifBlockId,
    type: "if-block",
    label: "",
    sourceRange: getSourceRange(stmt),
    metadata: {},
    parentId,
  });

  branches.forEach((branch, i) => {
    if (!branch.condition) hasElse = true;

    if (branch.statements.length === 0) {
      allExitIds.push(...previousIds);
      return;
    }

    const branchType = !branch.condition ? "else" : i === 0 ? "if" : "else if";
    const branchId = nextId();
    ctx.nodes.push({
      id: branchId,
      type: "branch",
      label: branch.condition ?? "Otherwise",
      sourceRange: getSourceRange(branch.sourceNode),
      metadata: { branchType },
      condition: branch.condition ?? undefined,
      parentId: ifBlockId,
    });

    addEdgesFromPrevious(ctx, previousIds, branchId);
    const branchExits = parseStatements(ctx, branch.statements, [], branchId);
    if (branchExits.length > 0) {
      allExitIds.push(branchId);
    }
  });

  if (!hasElse && allExitIds.length === 0) {
    allExitIds.push(...previousIds);
  }

  return allExitIds;
}

function parseLoopStatement(
  ctx: ParseContext,
  stmt: ForStatement | ForOfStatement | ForInStatement | WhileStatement,
  previousIds: string[],
  parentId?: string,
): string[] {
  const loopId = nextId();
  let loopVariable = "";
  let loopIterable = "";

  if (Node.isForOfStatement(stmt)) {
    const initText = stmt.getInitializer().getText();
    loopVariable = initText.replace(/^(const|let|var)\s+/, "");
    loopIterable = stmt.getExpression().getText();
  } else if (Node.isForInStatement(stmt)) {
    const initText = stmt.getInitializer().getText();
    loopVariable = initText.replace(/^(const|let|var)\s+/, "");
    loopIterable = stmt.getExpression().getText();
  }

  ctx.nodes.push({
    id: loopId,
    type: "loop-block",
    label: loopVariable ? `for ${loopVariable} of ${loopIterable}` : "loop",
    sourceRange: getSourceRange(stmt),
    metadata: {},
    loopVariable,
    loopIterable,
    parentId,
  });

  addEdgesFromPrevious(ctx, previousIds, loopId);

  const body = stmt.getStatement();
  if (Node.isBlock(body)) {
    const bodyStatements = body.getStatements();
    if (bodyStatements.length > 0) {
      parseStatements(ctx, bodyStatements, [], loopId);
    }
  }

  return [loopId];
}

function parsePromiseAll(
  ctx: ParseContext,
  callNode: CallExpression,
  stmt: Statement,
  previousIds: string[],
  parentId?: string,
): string[] {
  const blockId = nextId();
  const displayName = extractLeadingDisplayName(stmt);
  ctx.nodes.push({
    id: blockId,
    type: "parallel-block",
    label: displayName ?? "Parallel",
    sourceRange: getSourceRange(stmt),
    metadata: {},
    parentId,
  });

  addEdgesFromPrevious(ctx, previousIds, blockId);

  const args = callNode.getArguments();
  const arrayArg = args[0];
  const branchExitIds: string[] = [];

  if (arrayArg && Node.isArrayLiteralExpression(arrayArg)) {
    for (const element of arrayArg.getElements()) {
      const iifeCall = extractIIFECall(element);
      if (iifeCall) {
        const scopeId = nextId();
        ctx.nodes.push({
          id: scopeId,
          type: "scope-block",
          label: "Block",
          sourceRange: getSourceRange(element),
          metadata: {},
          parentId: blockId,
        });
        if (Node.isBlock(iifeCall.body)) {
          const stmts = iifeCall.body.getStatements();
          if (stmts.length > 0) {
            parseStatements(ctx, stmts, [], scopeId);
          }
        }
        branchExitIds.push(scopeId);
        continue;
      }

      let fnName = element.getText();
      let actualCall: CallExpression | undefined;
      if (Node.isCallExpression(element)) {
        fnName = getCallName(element);
        actualCall = element;
      } else if (Node.isAwaitExpression(element)) {
        const inner = element.getExpression();
        if (Node.isCallExpression(inner)) {
          fnName = getCallName(inner);
          actualCall = inner;
        }
      }

      const stepMeta = lookupStepMetadata(ctx, fnName);
      validateStepCall(ctx, fnName);
      const stepArgs = actualCall
        ? extractCallArguments(actualCall, ctx, fnName)
        : undefined;
      const stepId = nextId();
      ctx.nodes.push({
        id: stepId,
        type: "step",
        label: stepMeta.displayName ?? fnName,
        sourceRange: getSourceRange(element),
        metadata: stepMeta.metadata,
        description: stepMeta.description,
        functionName: fnName,
        arguments: stepArgs,
        parentId: blockId,
      });

      branchExitIds.push(stepId);
    }
  }

  if (Node.isVariableStatement(stmt)) {
    const decls = stmt.getDeclarationList().getDeclarations();
    for (const decl of decls) {
      const nameNode = decl.getNameNode();
      if (Node.isArrayBindingPattern(nameNode)) {
        const elements = nameNode.getElements();
        elements.forEach((el, i) => {
          if (Node.isBindingElement(el)) {
            const varName = el.getName();
            const correspondingId = branchExitIds[i];
            const correspondingNode = correspondingId
              ? ctx.nodes.find((n) => n.id === correspondingId)
              : undefined;
            ctx.variables.set(varName, {
              sourceNodeId: correspondingId,
              sourceStepLabel: correspondingNode?.label,
            });
          }
        });
      }
    }
  }

  return [blockId];
}

function collectStepFunctions(
  sourceFiles: readonly SourceFile[],
): Map<string, StepDefinition> {
  const map = new Map<string, StepDefinition>();
  for (const sf of sourceFiles) {
    for (const fn of sf.getFunctions()) {
      const name = fn.getName();
      if (!name) continue;
      map.set(name, { fn });
    }
    for (const declaration of sf.getVariableDeclarations()) {
      const initializer = declaration.getInitializer();
      if (
        !initializer ||
        !Node.isCallExpression(initializer) ||
        initializer.getExpression().getText() !== "defineBatchStep"
      ) {
        continue;
      }
      const definition = initializer.getArguments()[0];
      if (!definition || !Node.isObjectLiteralExpression(definition)) continue;
      const runProperty = definition.getProperty("run");
      const run =
        runProperty && Node.isPropertyAssignment(runProperty)
          ? runProperty.getInitializer()
          : runProperty && Node.isMethodDeclaration(runProperty)
            ? runProperty
            : undefined;
      if (
        run &&
        (Node.isArrowFunction(run) ||
          Node.isFunctionExpression(run) ||
          Node.isMethodDeclaration(run))
      ) {
        const variableStatement = declaration.getVariableStatement();
        const { texts, problem } = batchStepPolicyTexts(definition);
        map.set(declaration.getName(), {
          fn: run,
          metadataSource: variableStatement,
          batchMetadata: readBatchStepMetadata({
            texts,
            exported: variableStatement?.isExported() ?? false,
          }),
          batch: {
            exported: variableStatement?.isExported() ?? false,
            exportName: declaration.getName(),
            modulePath: normalizePath(sf.getFilePath()),
            policy: readBatchStepPolicy({ definition, texts }),
            ...(problem ? { policyProblem: problem } : {}),
          },
        });
      }
    }
  }
  return map;
}

/**
 * A physical batch step's `batch` policy as source texts, for the graph and
 * the descriptor's presence checks. The runtime reads the real values, so a
 * computed value still works there; consts and `as const` resolve to their
 * literals here (ADR 0382) so a policy held in a constant is seen as set.
 */
type BatchStepPolicyTexts = Partial<
  Record<"maxItems" | "maxWaitMs" | "maxBytes" | "rateLimits", string>
>;

function batchStepPolicyTexts(definition: ObjectLiteralExpression): {
  texts: BatchStepPolicyTexts;
  /** Why the policy object itself could not be read, if it could not. */
  problem?: { path: string; reason: string };
} {
  const property = findStaticProperty({ object: definition, name: "batch" });
  if (!property.ok) {
    return { texts: {}, problem: property };
  }
  if (!property.value) return { texts: {} };
  const policy = resolveStaticObject({ node: property.value, path: "batch" });
  if (!policy.ok) return { texts: {}, problem: policy };
  const texts: BatchStepPolicyTexts = {};
  for (const name of [
    "maxItems",
    "maxWaitMs",
    "maxBytes",
    "rateLimits",
  ] as const) {
    const found = findStaticProperty({ object: policy.value, name });
    if (!found.ok) {
      return { texts, problem: { ...found, path: `batch.${found.path}` } };
    }
    if (!found.value) continue;
    const value = evaluateStaticValue({ node: found.value, path: name });
    texts[name] = value.ok
      ? JSON.stringify(value.value)
      : found.value.getText();
  }
  return { texts };
}

function readBatchStepPolicy(args: {
  definition: ObjectLiteralExpression;
  texts: BatchStepPolicyTexts;
}): Partial<PhysicalBatchStepPolicyDescriptor> {
  const { texts } = args;
  const partitionByProperty = args.definition.getProperty("partitionBy");
  const partitionBy =
    partitionByProperty && Node.isPropertyAssignment(partitionByProperty)
      ? partitionByProperty.getInitializer()?.getText()
      : undefined;
  return {
    ...(texts.maxItems ? { maxItemsExpression: texts.maxItems } : {}),
    ...(texts.maxWaitMs ? { maxWaitMsExpression: texts.maxWaitMs } : {}),
    ...(texts.maxBytes ? { maxBytesExpression: texts.maxBytes } : {}),
    ...(texts.rateLimits ? { rateLimitsExpression: texts.rateLimits } : {}),
    ...(partitionBy ? { partitionByExpression: partitionBy } : {}),
  };
}

function readBatchStepMetadata(args: {
  texts: BatchStepPolicyTexts;
  exported: boolean;
}): Record<string, string> {
  const { texts } = args;
  return {
    batchStep: "true",
    batchStepExported: String(args.exported),
    ...(texts.maxItems ? { "batch:maxItems": texts.maxItems } : {}),
    ...(texts.maxWaitMs ? { "batch:maxWaitMs": texts.maxWaitMs } : {}),
    ...(texts.maxBytes ? { "batch:maxBytes": texts.maxBytes } : {}),
    ...(texts.rateLimits ? { "batch:rateLimits": texts.rateLimits } : {}),
  };
}

interface FoundDefinedWorkflow {
  type: "defined";
  declaration: VariableDeclaration;
  sourceFile: SourceFile;
  filePath: string;
  name: string;
}

interface FoundObsoleteBatchWorkflow {
  type: "obsolete-batch";
  sourceFile: SourceFile;
  filePath: string;
  name: string;
}

type FoundWorkflow = FoundDefinedWorkflow | FoundObsoleteBatchWorkflow;

/** Matches project convention: `.work/workflows/src/<kebab>.ts` for a workflow identifier. */
export function defaultWorkflowSourcePath(workflowName: string): string {
  const fileSafe = workflowName
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^a-zA-Z0-9-]/g, "-")
    .toLowerCase();
  return `${PROJECT_WORKFLOWS_DIR}/src/${fileSafe}.ts`;
}

function normalizeProjectPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

/**
 * Frontend app sources are excluded from workflow parsing. Step functions are
 * collected into one flat name-keyed map, so an app-side function sharing a
 * name with a step would otherwise override it in both the rendered graph and
 * the execution transform.
 */
function isAppSourcePath(filePath: string): boolean {
  return isProjectPathWithin(normalizeProjectPath(filePath), PROJECT_APPS_DIR);
}

function projectPathsEqual(a: string, b: string): boolean {
  return normalizeProjectPath(a) === normalizeProjectPath(b);
}

/**
 * When the workflow was renamed in source but the route still uses the
 * original identifier, resolve the graph from the expected workflow file
 * (single workflow definition in that file).
 */
function resolveWorkflowByFilePathHint(
  workflows: FoundWorkflow[],
  workflowName: string,
  preferredFilePath: string | undefined,
  files: Record<string, string>,
): FoundWorkflow | undefined {
  const hintsInOrder: string[] = [];
  if (preferredFilePath) hintsInOrder.push(preferredFilePath);
  hintsInOrder.push(defaultWorkflowSourcePath(workflowName));

  const uniqueHints = [...new Set(hintsInOrder.map(normalizeProjectPath))];

  for (const hint of uniqueHints) {
    const matches = workflows.filter((w) =>
      projectPathsEqual(w.filePath, hint),
    );
    if (matches.length === 1) return matches[0];

    const fileKey = Object.keys(files).find((k) => projectPathsEqual(k, hint));
    if (fileKey) {
      const keyMatches = workflows.filter((w) =>
        projectPathsEqual(w.filePath, fileKey),
      );
      if (keyMatches.length === 1) return keyMatches[0];
    }
  }

  return undefined;
}

function findAllWorkflows(sourceFiles: readonly SourceFile[]): FoundWorkflow[] {
  const results: FoundWorkflow[] = [];
  for (const sf of sourceFiles) {
    for (const statement of sf.getVariableStatements()) {
      if (!statement.isExported()) continue;

      for (const declaration of statement.getDeclarations()) {
        const nameNode = declaration.getNameNode();
        const initializer = declaration.getInitializer();
        if (
          !Node.isIdentifier(nameNode) ||
          !initializer ||
          !Node.isCallExpression(initializer)
        ) {
          continue;
        }

        const helper = initializer.getExpression();
        if (!Node.isIdentifier(helper)) {
          continue;
        }

        const helperName = helper.getText();
        if (helperName === "defineBatchWorkflow") {
          results.push({
            type: "obsolete-batch",
            sourceFile: sf,
            filePath: normalizePath(sf.getFilePath()),
            name: nameNode.getText(),
          });
          continue;
        }
        if (helperName !== "defineWorkflow") {
          continue;
        }

        results.push({
          type: "defined",
          declaration,
          sourceFile: sf,
          filePath: normalizePath(sf.getFilePath()),
          name: nameNode.getText(),
        });
      }
    }
  }
  return results;
}

type BatchCallback = ArrowFunction | FunctionExpression | MethodDeclaration;

function extractCallbackParameters(callback: BatchCallback): ParameterInfo[] {
  const extracted = extractParameterInfo(callback, new Map());
  const parameter = callback.getParameters()[0];
  const nameNode = parameter?.getNameNode();
  if (!nameNode || !Node.isObjectBindingPattern(nameNode)) return extracted;

  if (parameter?.getTypeNode()) return extracted;

  return nameNode.getElements().map((element) => ({
    name: element.getName(),
    type: "unknown",
    optional: false,
    defaultValue: element.getInitializer()?.getText(),
  }));
}

function registerCallbackVariables(opts: {
  ctx: ParseContext;
  callback: BatchCallback;
  sourceNodeId: string;
  sourceLabel: string;
}): void {
  for (const parameter of extractCallbackParameters(opts.callback)) {
    opts.ctx.variables.set(parameter.name, {
      sourceNodeId: opts.sourceNodeId,
      sourceStepLabel: opts.sourceLabel,
    });
  }
}

interface DurableBoundaryDefinition {
  type: "boundary";
  topLevelIndex: number;
  call: CallExpression;
  config: ObjectLiteralExpression;
  run: DurableCallback;
  jsdoc: ReturnType<typeof extractLeadingJsDocMetadata>;
}

interface BatchScopeDefinition {
  type: "batch";
  topLevelIndex: number;
  call: CallExpression;
  config: ObjectLiteralExpression;
  source: BatchCallback;
  process: BatchCallback;
  sink?: Node;
  jsdoc: ReturnType<typeof extractLeadingJsDocMetadata>;
}

type WorkflowStepDefinition = DurableBoundaryDefinition | BatchScopeDefinition;

interface DurableWorkflowDefinition {
  builder: ArrowFunction | FunctionExpression;
  config: ObjectLiteralExpression;
  steps: WorkflowStepDefinition[];
}

function requireReturnedObjectLiteral(opts: {
  callback: ArrowFunction | FunctionExpression;
  workflowName: string;
}): ObjectLiteralExpression {
  const body = opts.callback.getBody();
  if (!Node.isBlock(body)) {
    const expression = unwrapExpression(body);
    if (Node.isObjectLiteralExpression(expression)) return expression;
  } else {
    const returnStatement = body
      .getStatements()
      .find((statement) => Node.isReturnStatement(statement));
    const expression =
      returnStatement && Node.isReturnStatement(returnStatement)
        ? returnStatement.getExpression()
        : undefined;
    const unwrapped = expression ? unwrapExpression(expression) : undefined;
    if (unwrapped && Node.isObjectLiteralExpression(unwrapped))
      return unwrapped;
  }
  throw new Error(
    `Workflow '${opts.workflowName}' builder must return an object literal`,
  );
}

function requireDurableRun(opts: {
  config: ObjectLiteralExpression;
  workflowName: string;
  boundaryIndex: number;
}): DurableCallback {
  const property = opts.config.getProperty("run");
  const run =
    property && Node.isPropertyAssignment(property)
      ? property.getInitializer()
      : property && Node.isMethodDeclaration(property)
        ? property
        : undefined;
  if (
    !run ||
    (!Node.isArrowFunction(run) &&
      !Node.isFunctionExpression(run) &&
      !Node.isMethodDeclaration(run))
  ) {
    throw new Error(
      `Workflow '${opts.workflowName}' boundary ${opts.boundaryIndex + 1} must define 'run' as an inline function`,
    );
  }
  return run;
}

function requireBatchCallback(opts: {
  config: ObjectLiteralExpression;
  propertyName: "source" | "process";
  workflowName: string;
  topLevelIndex: number;
}): BatchCallback {
  const property = opts.config.getProperty(opts.propertyName);
  const callback =
    property && Node.isPropertyAssignment(property)
      ? property.getInitializer()
      : property && Node.isMethodDeclaration(property)
        ? property
        : undefined;
  if (
    !callback ||
    (!Node.isArrowFunction(callback) &&
      !Node.isFunctionExpression(callback) &&
      !Node.isMethodDeclaration(callback))
  ) {
    throw new Error(
      `Workflow '${opts.workflowName}' batch ${opts.topLevelIndex + 1} must define '${opts.propertyName}' as an inline function`,
    );
  }
  return callback;
}

/**
 * Evaluates an expression that must be a JSON constant. Trigger configs are
 * introspected by hosts without running project code, so anything computed —
 * identifiers, calls, spreads, template substitutions — is rejected.
 */
function evaluateConstantExpression(
  node: Node,
  path: string,
): { ok: true; value: JsonConstant } | { ok: false; reason: string } {
  const expression = unwrapExpression(node);
  if (Node.isStringLiteral(expression)) {
    return { ok: true, value: expression.getLiteralValue() };
  }
  if (Node.isNoSubstitutionTemplateLiteral(expression)) {
    return { ok: true, value: expression.getLiteralValue() };
  }
  if (Node.isNumericLiteral(expression)) {
    return { ok: true, value: expression.getLiteralValue() };
  }
  if (Node.isPrefixUnaryExpression(expression)) {
    const operand = expression.getOperand();
    if (
      expression.getOperatorToken() === SyntaxKind.MinusToken &&
      Node.isNumericLiteral(operand)
    ) {
      return { ok: true, value: -operand.getLiteralValue() };
    }
    return { ok: false, reason: `${path} must be a constant expression` };
  }
  if (expression.getKind() === SyntaxKind.TrueKeyword) {
    return { ok: true, value: true };
  }
  if (expression.getKind() === SyntaxKind.FalseKeyword) {
    return { ok: true, value: false };
  }
  if (expression.getKind() === SyntaxKind.NullKeyword) {
    return { ok: true, value: null };
  }
  if (Node.isArrayLiteralExpression(expression)) {
    const values: JsonConstant[] = [];
    for (const [index, element] of expression.getElements().entries()) {
      const result = evaluateConstantExpression(element, `${path}[${index}]`);
      if (!result.ok) return result;
      values.push(result.value);
    }
    return { ok: true, value: values };
  }
  if (Node.isObjectLiteralExpression(expression)) {
    const value: { [key: string]: JsonConstant } = {};
    for (const property of expression.getProperties()) {
      if (!Node.isPropertyAssignment(property)) {
        return {
          ok: false,
          reason: `${path} must use plain 'key: value' properties`,
        };
      }
      const nameNode = property.getNameNode();
      const key = Node.isStringLiteral(nameNode)
        ? nameNode.getLiteralValue()
        : Node.isIdentifier(nameNode)
          ? nameNode.getText()
          : undefined;
      if (key === undefined) {
        return {
          ok: false,
          reason: `${path} must use identifier or string-literal keys`,
        };
      }
      const initializer = property.getInitializer();
      if (!initializer) {
        return { ok: false, reason: `${path}.${key} must have a value` };
      }
      const result = evaluateConstantExpression(initializer, `${path}.${key}`);
      if (!result.ok) return result;
      value[key] = result.value;
    }
    return { ok: true, value };
  }
  return { ok: false, reason: `${path} must be a constant expression` };
}

function parseTriggerBindings(opts: {
  config: ObjectLiteralExpression;
  workflowName: string;
}): WorkflowTriggerBinding[] {
  requireWrittenInPlace({
    config: opts.config,
    name: "triggers",
    step: `Workflow '${opts.workflowName}'`,
  });
  const triggersProperty = opts.config.getProperty("triggers");
  if (!triggersProperty) return [];
  if (!Node.isPropertyAssignment(triggersProperty)) {
    throw new Error(
      `Workflow '${opts.workflowName}' must define 'triggers' as a property assignment`,
    );
  }
  const initializer = unwrapExpression(
    triggersProperty.getInitializerOrThrow(),
  );
  if (!Node.isArrayLiteralExpression(initializer)) {
    throw new Error(
      `Workflow '${opts.workflowName}' must define 'triggers' as an inline array of trigger(...) calls`,
    );
  }
  const bindings: WorkflowTriggerBinding[] = [];
  for (const [index, element] of initializer.getElements().entries()) {
    bindings.push(
      parseTriggerCall({
        node: element,
        label: `Workflow '${opts.workflowName}' trigger ${index + 1}`,
        importHint: `Workflow '${opts.workflowName}' uses a trigger(...) that is not imported`,
      }),
    );
  }
  return bindings;
}

/**
 * Reads one `trigger("kind", config)` call: a string-literal kind and a
 * constant config whose reserved `where` key is split off and checked
 * (ADR 0171), so kinds validate only their own config.
 */
function parseTriggerCall(opts: {
  node: Node;
  label: string;
  importHint: string;
}): WorkflowTriggerBinding {
  const call = unwrapExpression(opts.node);
  if (!Node.isCallExpression(call) || getCallName(call) !== "trigger") {
    throw new Error(`${opts.label} must be a direct trigger(...) call`);
  }
  const kindArgument = call.getArguments()[0]
    ? unwrapExpression(call.getArguments()[0]!)
    : undefined;
  if (
    !kindArgument ||
    (!Node.isStringLiteral(kindArgument) &&
      !Node.isNoSubstitutionTemplateLiteral(kindArgument))
  ) {
    throw new Error(`${opts.label} must name its kind as a string literal`);
  }
  const kind = kindArgument.getLiteralValue();
  const configArgument = call.getArguments()[1];
  let config: JsonConstant = {};
  if (configArgument) {
    const result = evaluateConstantExpression(
      configArgument,
      `trigger('${kind}') config`,
    );
    if (!result.ok) {
      throw new Error(
        `${opts.label}: ${result.reason}. Trigger config is introspected by the host, so it must be written as a constant.`,
      );
    }
    config = result.value;
  }
  // `trigger` is a package import, not a builder argument: a local or
  // destructured binding parses here and is undefined when the run starts.
  const callee = call.getExpression();
  const declarations = Node.isIdentifier(callee)
    ? (callee.getSymbol()?.getDeclarations() ?? [])
    : [];
  if (
    declarations.length > 0 &&
    !declarations.some((declaration) => Node.isImportSpecifier(declaration))
  ) {
    throw new Error(
      `${opts.importHint}: add \`import { trigger } from "@catamorphic/workflow"\``,
    );
  }
  if (
    typeof config === "object" &&
    config !== null &&
    !Array.isArray(config) &&
    "where" in config
  ) {
    const { where, ...own } = config;
    const errors = whereErrors(where, `trigger('${kind}') where`);
    if (errors.length > 0) {
      throw new Error(`${opts.label}: ${errors.join("; ")}`);
    }
    return { kind, config: own, where, sourceRange: getSourceRange(call) };
  }
  return { kind, config, sourceRange: getSourceRange(call) };
}

/** Kind names hosts accept; project kinds follow the same rule. */
const TRIGGER_KIND_NAME = /^[a-z0-9][a-z0-9._-]{0,199}$/i;

/**
 * Project trigger kinds (ADR 0171): every `defineTrigger({...})` exported
 * from `.work/triggers/`. Read statically like workflow bindings: the name
 * and description are string literals, `from` is a direct `trigger(...)`
 * call, and `where` is a constant filter.
 */
function findProjectTriggerKinds(
  sourceFiles: readonly SourceFile[],
  errors: ParseError[],
): ProjectTriggerKind[] {
  const byName = new Map<string, ProjectTriggerKind>();
  for (const sf of sourceFiles) {
    const filePath = normalizePath(sf.getFilePath());
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isIdentifier(callee) || callee.getText() !== "defineTrigger")
        continue;
      const declarations = callee.getSymbol()?.getDeclarations() ?? [];
      // A project's own helper that happens to share the name is not ours.
      if (
        declarations.length > 0 &&
        !declarations.some((declaration) => Node.isImportSpecifier(declaration))
      )
        continue;
      try {
        const kind = parseProjectTriggerKind({ call, filePath });
        const existing = byName.get(kind.name);
        if (existing) {
          errors.push({
            file: filePath,
            message: `Trigger kind '${kind.name}' is defined twice (also in ${existing.filePath})`,
          });
          continue;
        }
        byName.set(kind.name, kind);
      } catch (error) {
        errors.push({
          file: filePath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  const kinds = [...byName.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const kind of kinds) {
    const resolved = resolveTriggerBinding({
      binding: { kind: kind.name, config: {} },
      projectKinds: kinds,
    });
    if (!resolved.ok)
      errors.push({ file: kind.filePath, message: resolved.error });
  }
  return kinds;
}

function parseProjectTriggerKind(opts: {
  call: CallExpression;
  filePath: string;
}): ProjectTriggerKind {
  const { call, filePath } = opts;
  if (!isProjectPathWithin(filePath, PROJECT_TRIGGERS_DIR)) {
    throw new Error(
      `Define trigger kinds in ${PROJECT_TRIGGERS_DIR}/, not ${filePath}`,
    );
  }
  const declaration = call.getParentIfKind(SyntaxKind.VariableDeclaration);
  const statement = declaration?.getVariableStatement();
  const exportName = declaration?.getName();
  if (!declaration || !statement?.isExported() || !exportName) {
    throw new Error(
      "A trigger kind must be exported as `export const name = defineTrigger({ ... })`",
    );
  }
  const [argument] = call.getArguments();
  const literal = argument ? unwrapExpression(argument) : undefined;
  if (!literal || !Node.isObjectLiteralExpression(literal)) {
    throw new Error(
      `Trigger kind '${exportName}' must pass an inline object to defineTrigger`,
    );
  }
  let name: string | undefined;
  let description: string | undefined;
  let from: WorkflowTriggerBinding | undefined;
  let where: JsonConstant | undefined;
  let recordable = false;
  for (const property of literal.getProperties()) {
    const key = Node.isPropertyAssignment(property)
      ? readPropertyName(property.getNameNode())
      : undefined;
    const initializer = Node.isPropertyAssignment(property)
      ? property.getInitializer()
      : undefined;
    if (!key || !initializer) {
      throw new Error(
        `Trigger kind '${exportName}' must use plain 'key: value' properties`,
      );
    }
    const value = unwrapExpression(initializer);
    if (key === "name" || key === "description") {
      if (
        !Node.isStringLiteral(value) &&
        !Node.isNoSubstitutionTemplateLiteral(value)
      ) {
        throw new Error(
          `Trigger kind '${exportName}' must write its ${key} as a string literal`,
        );
      }
      if (key === "name") name = value.getLiteralValue();
      else description = value.getLiteralValue();
    } else if (key === "from") {
      from = parseTriggerCall({
        node: value,
        label: `Trigger kind '${exportName}' from`,
        importHint: `Trigger kind '${exportName}' uses a trigger(...) that is not imported`,
      });
    } else if (key === "where") {
      const result = evaluateConstantExpression(value, "where");
      if (!result.ok) {
        throw new Error(
          `Trigger kind '${exportName}': ${result.reason}. Filters are read by the host, so they must be written as constants.`,
        );
      }
      const errors = whereErrors(result.value);
      if (errors.length > 0) {
        throw new Error(`Trigger kind '${exportName}': ${errors.join("; ")}`);
      }
      where = result.value;
    } else if (key === "recordable") {
      if (
        value.getKind() !== SyntaxKind.TrueKeyword &&
        value.getKind() !== SyntaxKind.FalseKeyword
      ) {
        throw new Error(
          `Trigger kind '${exportName}' must write recordable as true or false`,
        );
      }
      recordable = value.getKind() === SyntaxKind.TrueKeyword;
    } else {
      throw new Error(
        `Trigger kind '${exportName}' has an unknown property '${key}' (use name, description, from, where and recordable)`,
      );
    }
  }
  if (!name || !TRIGGER_KIND_NAME.test(name)) {
    throw new Error(
      `Trigger kind '${exportName}' needs a name of 1-200 letters, digits, '.', '_' or '-'`,
    );
  }
  if (!from) {
    throw new Error(
      `Trigger kind '${name}' needs from: trigger("kind", config), the kind it builds on`,
    );
  }
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    exportName,
    filePath,
    from: {
      kind: from.kind,
      config: from.config,
      ...(from.where !== undefined ? { where: from.where } : {}),
    },
    ...(where !== undefined ? { where } : {}),
    ...(recordable ? { recordable: true as const } : {}),
    sourceRange: getSourceRange(call),
  };
}

function parseDurableDefinition(
  workflow: FoundDefinedWorkflow,
): DurableWorkflowDefinition {
  const initializer = workflow.declaration.getInitializer();
  if (!initializer || !Node.isCallExpression(initializer)) {
    throw new Error(
      `Workflow '${workflow.name}' must be initialized with defineWorkflow`,
    );
  }
  const builderExpression = initializer.getArguments()[0];
  if (
    !builderExpression ||
    (!Node.isArrowFunction(builderExpression) &&
      !Node.isFunctionExpression(builderExpression))
  ) {
    throw new Error(
      `Workflow '${workflow.name}' must use an inline builder function`,
    );
  }
  const config = requireReturnedObjectLiteral({
    callback: builderExpression,
    workflowName: workflow.name,
  });
  const stepsProperty = config.getProperty("steps");
  const steps =
    stepsProperty && Node.isPropertyAssignment(stepsProperty)
      ? stepsProperty.getInitializer()
      : undefined;
  if (!steps || !Node.isArrayLiteralExpression(steps)) {
    throw new Error(
      `Workflow '${workflow.name}' must define 'steps' as an inline array`,
    );
  }
  if (steps.getElements().length === 0) {
    throw new Error(
      `Workflow '${workflow.name}' must contain at least one boundary or batch`,
    );
  }

  const definitions = steps.getElements().map((element, topLevelIndex) => {
    const call = unwrapExpression(element);
    if (!Node.isCallExpression(call)) {
      throw new Error(
        `Workflow '${workflow.name}' step ${topLevelIndex + 1} must be a direct defineBoundary or defineBatch call`,
      );
    }
    const helperName = getCallName(call);
    if (helperName !== "defineBoundary" && helperName !== "defineBatch") {
      throw new Error(
        `Workflow '${workflow.name}' step ${topLevelIndex + 1} must be a direct defineBoundary or defineBatch call`,
      );
    }
    const configExpression = call.getArguments()[0];
    if (
      !configExpression ||
      !Node.isObjectLiteralExpression(configExpression)
    ) {
      throw new Error(
        `Workflow '${workflow.name}' ${helperName === "defineBoundary" ? "boundary" : "batch"} ${topLevelIndex + 1} must use an object literal`,
      );
    }
    if (helperName === "defineBatch") {
      const process = requireBatchCallback({
        config: configExpression,
        propertyName: "process",
        workflowName: workflow.name,
        topLevelIndex,
      });
      requireWrittenInPlace({
        config: configExpression,
        name: "sink",
        step: `Workflow '${workflow.name}' batch ${topLevelIndex + 1}`,
      });
      const sinkProperty = configExpression.getProperty("sink");
      if (sinkProperty && !Node.isPropertyAssignment(sinkProperty)) {
        throw new Error(
          `Workflow '${workflow.name}' batch ${topLevelIndex + 1} must define 'sink' as a property`,
        );
      }
      return {
        type: "batch",
        topLevelIndex,
        call,
        config: configExpression,
        jsdoc: extractLeadingJsDocMetadata(call),
        source: requireBatchCallback({
          config: configExpression,
          propertyName: "source",
          workflowName: workflow.name,
          topLevelIndex,
        }),
        process,
        sink: sinkProperty?.getInitializer(),
      } satisfies BatchScopeDefinition;
    }
    return {
      type: "boundary",
      topLevelIndex,
      call,
      config: configExpression,
      jsdoc: extractLeadingJsDocMetadata(call),
      run: requireDurableRun({
        config: configExpression,
        workflowName: workflow.name,
        boundaryIndex: topLevelIndex,
      }),
    } satisfies DurableBoundaryDefinition;
  });
  return { builder: builderExpression, config, steps: definitions };
}

function extractDurableInputParameters(
  callback: DurableCallback,
  paramMetadata: Map<string, { displayName?: string; description?: string }>,
): ParameterInfo[] {
  const parameter = callback.getParameters()[0];
  const typeNode = parameter?.getTypeNode();
  if (!parameter || !typeNode || !Node.isTypeReference(typeNode)) return [];
  if (typeNode.getTypeName().getText() !== "BoundaryContext") return [];
  const inputTypeNode = typeNode.getTypeArguments()[0];
  if (!inputTypeNode) return [];

  const properties = inputTypeNode.getType().getProperties();
  if (properties.length === 0) {
    return [
      {
        name: "input",
        type: inputTypeNode.getText(),
        optional: false,
        displayName: paramMetadata.get("input")?.displayName,
        description: paramMetadata.get("input")?.description,
      },
    ];
  }
  return properties.map((property) => {
    const declaration = property.getDeclarations()[0];
    const metadata = paramMetadata.get(property.getName());
    return {
      name: property.getName(),
      type: declaration
        ? property.getTypeAtLocation(declaration).getText(declaration)
        : "unknown",
      optional: property.isOptional(),
      displayName: metadata?.displayName,
      description: metadata?.description,
      ...(declaration
        ? {
            schema: jsonSchemaFromType(
              property.getTypeAtLocation(declaration),
              declaration,
            ),
          }
        : {}),
    };
  });
}

/**
 * Reads one policy property of a workflow, boundary or batch config
 * statically (ADR 0382): inline literals, or consts bound to literals in the
 * project. Absent is `undefined`. Present but unreadable throws, naming the
 * step and property, so a policy is never silently dropped to its default.
 */
function readStaticPolicy(args: {
  config: ObjectLiteralExpression;
  name: string;
  /** Names the step in errors, e.g. `Workflow 'sync' boundary 1`. */
  step: string;
}): JsonConstant | undefined {
  const property = findStaticProperty({ object: args.config, name: args.name });
  if (!property.ok) throw staticPolicyError({ step: args.step, ...property });
  if (!property.value) return undefined;
  const value = evaluateStaticValue({ node: property.value, path: args.name });
  if (!value.ok) throw staticPolicyError({ step: args.step, ...value });
  return value.value;
}

function staticPolicyError(args: {
  step: string;
  path: string;
  reason: string;
}): Error {
  return new Error(
    `${args.step} '${args.path}' must be a literal or a const bound to one, so it is known before the workflow runs: ${args.reason}`,
  );
}

/**
 * A property that must be written in the config itself (code, or a value
 * whose exact source text matters) is refused when it would arrive through a
 * spread, rather than silently missing.
 */
function requireWrittenInPlace(args: {
  config: ObjectLiteralExpression;
  name: string;
  step: string;
}): void {
  const found = findStaticProperty({ object: args.config, name: args.name });
  const direct = args.config.getProperty(args.name);
  const writtenInPlace =
    found.ok &&
    (!found.value ||
      (direct !== undefined && direct === found.value.getParent()));
  if (writtenInPlace) return;
  throw new Error(
    `${args.step} '${args.name}' must be written in its config, not spread into it${found.ok ? "" : `: ${found.reason}`}`,
  );
}

function policyShapeError(args: {
  step: string;
  path: string;
  expected: string;
}): Error {
  return new Error(`${args.step} '${args.path}' must be ${args.expected}`);
}

/** The policy record at `path`, or `undefined` when absent. */
function policyRecord(args: {
  value: JsonConstant | undefined;
  step: string;
  path: string;
}): { [key: string]: JsonConstant } | undefined {
  if (args.value === undefined) return undefined;
  if (isStaticRecord(args.value)) return args.value;
  throw policyShapeError({ ...args, expected: "an object" });
}

function policyString(args: {
  value: JsonConstant | undefined;
  step: string;
  path: string;
}): string | undefined {
  if (args.value === undefined) return undefined;
  if (typeof args.value === "string" && args.value.length > 0)
    return args.value;
  throw policyShapeError({ ...args, expected: "a non-empty string" });
}

function policyNumber(args: {
  value: JsonConstant | undefined;
  step: string;
  path: string;
  integer?: boolean;
}): number | undefined {
  if (args.value === undefined) return undefined;
  if (
    typeof args.value === "number" &&
    Number.isFinite(args.value) &&
    args.value > 0 &&
    (!args.integer || Number.isInteger(args.value))
  ) {
    return args.value;
  }
  throw policyShapeError({
    ...args,
    expected: args.integer ? "a positive integer" : "a positive number",
  });
}

/**
 * A boundary's retry and rate-limit policy, read once for both the graph's
 * metadata and the execution descriptor. Expressions are the resolved
 * literals' source form, so `retry: RETRY` reads as if written inline.
 */
function boundaryPolicyDescriptor(args: {
  config: ObjectLiteralExpression;
  step: string;
}): {
  retry: BoundaryRetryDescriptor;
  rateLimits: BoundaryRateLimitDescriptor[];
} {
  const { step } = args;
  const retry = policyRecord({
    value: readStaticPolicy({ config: args.config, name: "retry", step }),
    step,
    path: "retry",
  });
  const maxAttempts = policyNumber({
    value: retry?.maxAttempts,
    step,
    path: "retry.maxAttempts",
    integer: true,
  });
  if (retry && maxAttempts === undefined) {
    throw policyShapeError({
      step,
      path: "retry.maxAttempts",
      expected: "set when 'retry' is",
    });
  }
  const backoff = policyRecord({
    value: retry?.backoff,
    step,
    path: "retry.backoff",
  });
  const initial = policyString({
    value: backoff?.initial,
    step,
    path: "retry.backoff.initial",
  });
  const maximum = policyString({
    value: backoff?.maximum,
    step,
    path: "retry.backoff.maximum",
  });
  const multiplier = policyNumber({
    value: backoff?.multiplier,
    step,
    path: "retry.backoff.multiplier",
  });
  const backoffDescriptor = {
    ...(initial !== undefined
      ? { initialExpression: JSON.stringify(initial) }
      : {}),
    ...(maximum !== undefined
      ? { maximumExpression: JSON.stringify(maximum) }
      : {}),
    ...(multiplier !== undefined
      ? { multiplierExpression: String(multiplier) }
      : {}),
  };

  const rateLimits = readStaticPolicy({
    config: args.config,
    name: "rateLimits",
    step,
  });
  if (rateLimits !== undefined && !Array.isArray(rateLimits)) {
    throw policyShapeError({ step, path: "rateLimits", expected: "an array" });
  }
  return {
    retry: {
      ...(maxAttempts !== undefined
        ? { maxAttemptsExpression: String(maxAttempts) }
        : {}),
      ...(Object.keys(backoffDescriptor).length > 0
        ? { backoff: backoffDescriptor }
        : {}),
    },
    rateLimits: (rateLimits ?? []).map((entry, index) =>
      boundaryRateLimitDescriptor({
        value: entry,
        step,
        path: `rateLimits[${index}]`,
      }),
    ),
  };
}

function boundaryRateLimitDescriptor(args: {
  value: JsonConstant;
  step: string;
  path: string;
}): BoundaryRateLimitDescriptor {
  const { step, path } = args;
  const limit = policyRecord({ value: args.value, step, path }) ?? {};
  const globalKey = policyString({
    value: limit.globalKey,
    step,
    path: `${path}.globalKey`,
  });
  const capacity = policyNumber({
    value: limit.capacity,
    step,
    path: `${path}.capacity`,
  });
  const refillRatePerSecond = policyNumber({
    value: limit.refillRatePerSecond,
    step,
    path: `${path}.refillRatePerSecond`,
  });
  if (
    globalKey === undefined ||
    capacity === undefined ||
    refillRatePerSecond === undefined
  ) {
    throw new Error(
      `${step} '${path}' requires globalKey, capacity, and refillRatePerSecond`,
    );
  }
  const partitionKey = policyString({
    value: limit.partitionKey,
    step,
    path: `${path}.partitionKey`,
  });
  const cost = policyNumber({
    value: limit.cost,
    step,
    path: `${path}.cost`,
  });
  return {
    globalKeyExpression: JSON.stringify(globalKey),
    ...(partitionKey !== undefined
      ? { partitionKeyExpression: JSON.stringify(partitionKey) }
      : {}),
    capacityExpression: String(capacity),
    refillRatePerSecondExpression: String(refillRatePerSecond),
    ...(cost !== undefined ? { costExpression: String(cost) } : {}),
  };
}

/** Graph metadata mirroring a boundary's resolved retry policy. */
function boundaryRetryMetadata(args: {
  retry: BoundaryRetryDescriptor;
}): Record<string, string> {
  const { retry } = args;
  return {
    ...(retry.maxAttemptsExpression
      ? { "retry:maxAttempts": retry.maxAttemptsExpression }
      : {}),
    ...(retry.backoff?.initialExpression
      ? { "retry:backoff.initial": retry.backoff.initialExpression }
      : {}),
    ...(retry.backoff?.maximumExpression
      ? { "retry:backoff.maximum": retry.backoff.maximumExpression }
      : {}),
    ...(retry.backoff?.multiplierExpression
      ? { "retry:backoff.multiplier": retry.backoff.multiplierExpression }
      : {}),
  };
}

function batchFailurePolicyDescriptor(args: {
  config: ObjectLiteralExpression;
  step: string;
}): BatchExecutionDescriptor["failurePolicy"] {
  const { step } = args;
  const policy = policyRecord({
    value: readStaticPolicy({
      config: args.config,
      name: "failurePolicy",
      step,
    }),
    step,
    path: "failurePolicy",
  });
  if (!policy) return { mode: "continue" };
  const mode = policy.mode;
  if (mode !== "continue" && mode !== "fail_fast") {
    throw policyShapeError({
      step,
      path: "failurePolicy.mode",
      expected: "'continue' or 'fail_fast'",
    });
  }
  const maxFailures = policyNumber({
    value: policy.maxFailures,
    step,
    path: "failurePolicy.maxFailures",
    integer: true,
  });
  return {
    mode,
    ...(maxFailures !== undefined ? { maxFailures } : {}),
  };
}

function extractDurableBoundaryParameters(
  callback: DurableCallback,
  paramMetadata: Map<string, { displayName?: string; description?: string }>,
): ParameterInfo[] | undefined {
  const parameters = extractDurableInputParameters(callback, paramMetadata);
  return parameters.length > 0 ? parameters : undefined;
}

function registerDurableInputVariable(opts: {
  ctx: ParseContext;
  callback: DurableCallback;
  sourceNodeId: string;
}): void {
  const parameter = opts.callback.getParameters()[0];
  const nameNode = parameter?.getNameNode();
  if (!nameNode || !Node.isObjectBindingPattern(nameNode)) return;
  for (const element of nameNode.getElements()) {
    if (element.getName() === "input") {
      opts.ctx.variables.set("input", {
        sourceNodeId: opts.sourceNodeId,
        sourceStepLabel: (() => {
          const source = opts.ctx.nodes.find(
            (node) => node.id === opts.sourceNodeId,
          );
          return source?.type === "input"
            ? "Starting information"
            : source?.label || "Previous group";
        })(),
      });
    }
  }
}

function parseWorkflowSteps(opts: {
  ctx: ParseContext;
  definitions: WorkflowStepDefinition[];
  previousIds: string[];
  parentId?: string;
}): {
  previousIds: string[];
  descriptors: Array<BoundaryExecutionDescriptor | BatchExecutionDescriptor>;
} {
  let previousIds = opts.previousIds;
  const descriptors: Array<
    BoundaryExecutionDescriptor | BatchExecutionDescriptor
  > = [];
  for (const definition of opts.definitions) {
    if (definition.type === "batch") {
      const parsed = parseBatchScope({
        ctx: opts.ctx,
        definition,
        previousIds,
        parentId: opts.parentId,
      });
      previousIds = [parsed.nodeId];
      descriptors.push(parsed.descriptor);
      continue;
    }

    const boundary = definition;
    const boundaryId = nextId();
    const policy = boundaryPolicyDescriptor({
      config: boundary.config,
      step: `Workflow '${opts.ctx.workflowName}' boundary ${boundary.topLevelIndex + 1}`,
    });
    opts.ctx.nodes.push({
      id: boundaryId,
      type: "durable-boundary",
      label: boundary.jsdoc.displayName ?? "",
      description: boundary.jsdoc.description,
      sourceRange: getSourceRange(boundary.call),
      metadata: {
        ...boundary.jsdoc.tags,
        ...boundaryRetryMetadata({ retry: policy.retry }),
      },
      parameters: extractDurableBoundaryParameters(
        boundary.run,
        boundary.jsdoc.paramMetadata,
      ),
      parentId: opts.parentId,
    });
    addEdgesFromPrevious(opts.ctx, previousIds, boundaryId);
    registerDurableInputVariable({
      ctx: opts.ctx,
      callback: boundary.run,
      sourceNodeId: previousIds.at(-1) ?? boundaryId,
    });

    const body = boundary.run.getBody();
    const previousMode = opts.ctx.statementMode;
    opts.ctx.statementMode = "boundary";
    if (Node.isBlock(body)) {
      parseStatements(opts.ctx, body.getStatements(), [], boundaryId);
    } else if (body) {
      parseBoundaryExpression(opts.ctx, body, [], boundaryId);
    }
    opts.ctx.statementMode = previousMode;
    descriptors.push({
      type: "boundary",
      topLevelIndex: boundary.topLevelIndex,
      nodeId: boundaryId,
      sourceRange: getSourceRange(boundary.call),
      runRange: getSourceRange(boundary.run),
      retry: policy.retry,
      ...(policy.rateLimits.length > 0
        ? { rateLimits: policy.rateLimits }
        : {}),
    });
    previousIds = [boundaryId];
  }
  return { previousIds, descriptors };
}

function parseBatchScope(opts: {
  ctx: ParseContext;
  definition: BatchScopeDefinition;
  previousIds: string[];
  parentId?: string;
}): { nodeId: string; descriptor: BatchExecutionDescriptor } {
  const { ctx, definition } = opts;
  const batchId = nextId();
  ctx.nodes.push({
    id: batchId,
    type: "batch",
    label: definition.jsdoc.displayName ?? "Batch",
    description: definition.jsdoc.description,
    sourceRange: getSourceRange(definition.call),
    metadata: definition.jsdoc.tags,
    parentId: opts.parentId,
  });
  addEdgesFromPrevious(ctx, opts.previousIds, batchId);

  const sourceParameters = extractCallbackParameters(definition.source);
  const sourceId = nextId();
  ctx.nodes.push({
    id: sourceId,
    type: "source",
    label: "Source",
    sourceRange: getSourceRange(definition.source),
    metadata: {},
    parameters: sourceParameters,
    parentId: batchId,
  });
  registerCallbackVariables({
    ctx,
    callback: definition.source,
    sourceNodeId: sourceId,
    sourceLabel: "Source",
  });
  registerCallbackVariables({
    ctx,
    callback: definition.process,
    sourceNodeId: sourceId,
    sourceLabel: "Source",
  });

  const nodeStart = ctx.nodes.length;
  const returnStart = ctx.returnNodeIds.length;
  const previousMode = ctx.statementMode;
  const previousReturnLabel = ctx.returnLabel;
  ctx.statementMode = "batch-process";
  ctx.returnLabel = "Item result";
  const processBody = definition.process.getBody();
  if (!processBody) {
    throw new Error(
      `Workflow batch ${definition.topLevelIndex + 1} 'process' must have a body`,
    );
  }
  const processExits = Node.isBlock(processBody)
    ? parseStatements(ctx, processBody.getStatements(), [sourceId], batchId)
    : parseBatchProcessExpression({
        ctx,
        expression: processBody,
        previousIds: [sourceId],
        parentId: batchId,
      });
  ctx.statementMode = previousMode;
  ctx.returnLabel = previousReturnLabel;

  const processNodes = ctx.nodes.slice(nodeStart);
  const stepNodes = processNodes.filter(
    (node) => node.type === "step" && node.functionName,
  );
  const physicalSteps = stepNodes.flatMap((node) => {
    if (!node.functionName) return [];
    const batchStep = ctx.stepFunctions.get(node.functionName)?.batch;
    if (!batchStep) return [];
    if (!batchStep.exported) {
      throw new Error(`Batch step '${node.functionName}' must be exported`);
    }
    if (batchStep.policyProblem) {
      throw staticPolicyError({
        step: `Batch step '${node.functionName}'`,
        ...batchStep.policyProblem,
      });
    }
    if (
      !batchStep.policy.maxItemsExpression ||
      !batchStep.policy.maxWaitMsExpression
    ) {
      throw new Error(
        `Batch step '${node.functionName}' must define maxItems and maxWaitMs`,
      );
    }
    return [
      {
        nodeId: node.id,
        functionName: node.functionName,
        sourceRange: node.sourceRange,
        policy: {
          maxItemsExpression: batchStep.policy.maxItemsExpression,
          maxWaitMsExpression: batchStep.policy.maxWaitMsExpression,
          ...(batchStep.policy.maxBytesExpression
            ? { maxBytesExpression: batchStep.policy.maxBytesExpression }
            : {}),
          ...(batchStep.policy.rateLimitsExpression
            ? { rateLimitsExpression: batchStep.policy.rateLimitsExpression }
            : {}),
          ...(batchStep.policy.partitionByExpression
            ? { partitionByExpression: batchStep.policy.partitionByExpression }
            : {}),
        },
        exportTarget: {
          modulePath: batchStep.modulePath,
          exportName: batchStep.exportName,
        },
      },
    ];
  });

  let sinkDescriptor: BatchExecutionDescriptor["sink"];
  if (definition.sink) {
    const sinkId = nextId();
    ctx.nodes.push({
      id: sinkId,
      type: "sink",
      label: "Sink",
      sourceRange: getSourceRange(definition.sink),
      metadata: {},
      parentId: batchId,
    });
    const returnIds = ctx.returnNodeIds.slice(returnStart);
    const sinkPreviousIds =
      processExits.length > 0
        ? processExits
        : returnIds.length > 0
          ? returnIds
          : [sourceId];
    addEdgesFromPrevious(ctx, sinkPreviousIds, sinkId);
    sinkDescriptor = { sourceRange: getSourceRange(definition.sink) };
  }

  return {
    nodeId: batchId,
    descriptor: {
      type: "batch",
      topLevelIndex: definition.topLevelIndex,
      nodeId: batchId,
      sourceRange: getSourceRange(definition.call),
      source: { sourceRange: getSourceRange(definition.source) },
      process: {
        sourceRange: getSourceRange(definition.process),
        stepNodeIds: stepNodes.map((node) => node.id),
        physicalSteps,
      },
      failurePolicy: batchFailurePolicyDescriptor({
        config: definition.config,
        step: `Workflow '${ctx.workflowName}' batch ${definition.topLevelIndex + 1}`,
      }),
      ...(sinkDescriptor ? { sink: sinkDescriptor } : {}),
    },
  };
}

function parseBatchProcessExpression(opts: {
  ctx: ParseContext;
  expression: Node;
  previousIds: string[];
  parentId: string;
}): string[] {
  const expression = unwrapExpression(opts.expression);
  let previousIds = opts.previousIds;
  if (Node.isCallExpression(expression)) {
    const fnName = getCallName(expression);
    validateStepCall(opts.ctx, fnName);
    const stepMeta = lookupStepMetadata(opts.ctx, fnName);
    const stepId = nextId();
    opts.ctx.nodes.push({
      id: stepId,
      type: "step",
      label: stepMeta.displayName ?? fnName,
      sourceRange: getSourceRange(expression),
      metadata: stepMeta.metadata,
      description: stepMeta.description,
      functionName: fnName,
      parameters: lookupStepParams(opts.ctx, fnName),
      arguments: extractCallArguments(expression, opts.ctx, fnName),
      parentId: opts.parentId,
    });
    addEdgesFromPrevious(opts.ctx, previousIds, stepId);
    previousIds = [stepId];
  }

  const returnId = nextId();
  opts.ctx.nodes.push({
    id: returnId,
    type: "return",
    label: "Item result",
    sourceRange: getSourceRange(opts.expression),
    metadata: {},
    returnExpression: opts.expression.getText(),
    parentId: opts.parentId,
  });
  opts.ctx.returnNodeIds.push(returnId);
  addEdgesFromPrevious(opts.ctx, previousIds, returnId);
  return [];
}

function buildDefinedWorkflowGraph(
  workflow: FoundDefinedWorkflow,
  stepFunctions: Map<string, StepDefinition>,
  opts?: { filePath?: string; projectFiles?: string[]; sourceCode?: string },
): WorkflowGraph {
  const definition = parseDurableDefinition(workflow);
  validateBatchStepCallLocations({
    root: definition.builder,
    stepFunctions,
    processCallbacks: definition.steps.flatMap((step) =>
      step.type === "batch" ? [step.process] : [],
    ),
  });
  const sourceFile = workflow.sourceFile;
  const metadataSource = workflow.declaration.getVariableStatement();
  const jsdoc = metadataSource
    ? extractJsDocMetadata(metadataSource)
    : { tags: {}, paramMetadata: new Map<string, never>() };
  const firstStep = definition.steps[0];
  const inputParameters =
    firstStep?.type === "boundary"
      ? extractDurableInputParameters(firstStep.run, jsdoc.paramMetadata)
      : firstStep?.type === "batch"
        ? extractCallbackParameters(firstStep.source)
        : [];
  const triggerBindings = parseTriggerBindings({
    config: definition.config,
    workflowName: workflow.name,
  });
  const { inputSchema, outputSchema } = extractIoSchemas(definition);
  const cancellation = workflowCancellation({
    definition,
    workflowName: workflow.name,
  });
  const ctx: ParseContext = {
    nodes: [],
    edges: [],
    returnNodeIds: [],
    sourceFile,
    stepFunctions,
    variables: new Map(),
    workflowName: workflow.name,
    workflowFile: normalizePath(sourceFile.getFilePath()),
    statementMode: "boundary",
    workflowStack: new Set([
      `${normalizePath(sourceFile.getFilePath())}#${workflow.name}`,
    ]),
  };
  currentWorkflowFile = ctx.workflowFile;

  const inputId = nextId();
  const inputLabel = jsdoc.displayName ?? workflow.name;
  ctx.nodes.push({
    id: inputId,
    type: "input",
    label: inputLabel,
    description: jsdoc.description,
    sourceRange: getSourceRange(workflow.declaration),
    metadata: jsdoc.tags,
    parameters: inputParameters,
    ...(triggerBindings.length > 0 ? { triggerBindings } : {}),
  });
  for (const parameter of inputParameters) {
    ctx.variables.set(parameter.name, {
      sourceNodeId: inputId,
      sourceStepLabel: inputLabel,
    });
  }

  const parsedSteps = parseWorkflowSteps({
    ctx,
    definitions: definition.steps,
    previousIds: [inputId],
  });
  const hasBatch = definition.steps.some((step) => step.type === "batch");
  // Conservative over-approximation of every durable-wait source. `false`
  // guarantees a sync trigger firing completes inline.
  const canSuspend =
    hasBatch ||
    parsedSteps.descriptors.some(
      (step) =>
        step.type === "boundary" &&
        (Object.keys(step.retry).length > 0 || step.rateLimits !== undefined),
    ) ||
    ctx.nodes.some(
      (node) => node.type === "pause" || node.type === "call-workflow",
    );

  return {
    name: workflow.name,
    capabilities: {
      batchProcessing: hasBatch,
      cancellation,
    },
    execution: {
      exportTarget: {
        modulePath: opts?.filePath
          ? normalizePath(opts.filePath)
          : normalizePath(sourceFile.getFilePath()),
        exportName: workflow.name,
      },
      steps: parsedSteps.descriptors,
    },
    displayName: jsdoc.displayName,
    description: jsdoc.description,
    controls: cancellation ? { cancel: true } : undefined,
    input: { parameters: inputParameters },
    inputSchema,
    outputSchema,
    triggers: triggerBindings,
    ...concurrencyOf({
      config: definition.config,
      workflowName: workflow.name,
    }),
    connections: parseWorkflowConnections({
      config: definition.config,
      workflowName: workflow.name,
    }),
    permissions: parseWorkflowPermissions({
      config: definition.config,
      workflowName: workflow.name,
    }),
    documents: parseWorkflowDocuments({
      config: definition.config,
      workflowName: workflow.name,
    }),
    canSuspend,
    nodes: ctx.nodes,
    edges: ctx.edges,
    sourceCode: opts?.sourceCode ?? sourceFile.getFullText(),
    filePath: opts?.filePath ? normalizePath(opts.filePath) : undefined,
    projectFiles: opts?.projectFiles?.map(normalizePath),
  };
}

const CONNECTION_PRINCIPALS = ["member", "service", "either"] as const;

/**
 * `connections` as written in place (ADR 0335): constant literals only, so
 * the access a person approves is visible in this workflow's source.
 */
function parseWorkflowConnections(args: {
  config: ObjectLiteralExpression;
  workflowName: string;
}): import("./types.js").WorkflowConnectionRequirement[] {
  requireWrittenInPlace({
    config: args.config,
    name: "connections",
    step: `Workflow '${args.workflowName}'`,
  });
  const property = args.config.getProperty("connections");
  if (!property) return [];
  if (!Node.isPropertyAssignment(property)) {
    throw new Error("Workflow 'connections' must be a constant array property");
  }
  const initializer = property.getInitializer();
  if (!initializer || !Node.isArrayLiteralExpression(initializer)) {
    throw new Error("Workflow 'connections' must be a constant array");
  }
  return initializer.getElements().map((element) => {
    const value = workflowConnectionLiteral(element);
    if (typeof value === "string") {
      assertWorkflowConnectionAlias(value);
      return { alias: value };
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Workflow connection entries must be strings or objects");
    }
    const alias = "alias" in value ? value.alias : undefined;
    if (typeof alias !== "string" || alias.length === 0) {
      throw new Error("Workflow connection entries require an alias");
    }
    assertWorkflowConnectionAlias(alias);
    const principal = "principal" in value ? value.principal : undefined;
    const capabilities =
      "capabilities" in value ? value.capabilities : undefined;
    const optional = "optional" in value ? value.optional : undefined;
    const knownPrincipal = CONNECTION_PRINCIPALS.find(
      (candidate) => candidate === principal,
    );
    if (principal !== undefined && knownPrincipal === undefined) {
      throw new Error(
        `Workflow connection '${alias}' has an invalid principal`,
      );
    }
    if (
      capabilities !== undefined &&
      (!Array.isArray(capabilities) ||
        capabilities.some((item) => typeof item !== "string"))
    ) {
      throw new Error(
        `Workflow connection '${alias}' capabilities must be strings`,
      );
    }
    if (optional !== undefined && typeof optional !== "boolean") {
      throw new Error(
        `Workflow connection '${alias}' optional must be boolean`,
      );
    }
    return {
      alias,
      ...(knownPrincipal ? { principal: knownPrincipal } : {}),
      ...(Array.isArray(capabilities) ? { capabilities } : {}),
      ...(typeof optional === "boolean" ? { optional } : {}),
    };
  });
}

/** A dot path into the run input: identifiers joined by dots. */
const CONCURRENCY_KEY_PATH = /^[A-Za-z_$][\w$-]*(\.[A-Za-z_$][\w$-]*)*$/;
const CONFLICT_POLICIES = ["queue", "ignore", "restart", "error"] as const;

/** `concurrency` as constant data (ADR 0325), or nothing when undeclared. */
function concurrencyOf(args: {
  config: ObjectLiteralExpression;
  workflowName: string;
}): {
  concurrency?: import("./types.js").WorkflowConcurrency;
} {
  const value = readStaticPolicy({
    config: args.config,
    name: "concurrency",
    step: `Workflow '${args.workflowName}'`,
  });
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      "Workflow 'concurrency' must be a constant object: { key, onConflict }",
    );
  }
  const extra = Object.keys(value).filter(
    (name) => name !== "key" && name !== "onConflict" && name !== "coalesce",
  );
  if (extra.length > 0) {
    throw new Error(
      `Workflow 'concurrency' takes only key, onConflict and coalesce, not ${extra.join(", ")}`,
    );
  }
  const key = "key" in value ? value.key : undefined;
  if (
    typeof key !== "string" ||
    key.length > 200 ||
    !CONCURRENCY_KEY_PATH.test(key)
  ) {
    throw new Error(
      "Workflow concurrency 'key' must be a dot path into the run input, such as payload.session.key",
    );
  }
  const onConflict = "onConflict" in value ? value.onConflict : undefined;
  const policy = CONFLICT_POLICIES.find(
    (candidate) => candidate === onConflict,
  );
  if (!policy) {
    throw new Error(
      "Workflow concurrency 'onConflict' must be queue, ignore, restart or error",
    );
  }
  if (!("coalesce" in value))
    return { concurrency: { key, onConflict: policy } };
  // Queued runs that wait for the same thing join (ADR 0337).
  const coalesce = value.coalesce;
  if (
    policy !== "queue" ||
    !Array.isArray(coalesce) ||
    coalesce.length < 1 ||
    coalesce.length > 4 ||
    coalesce.some(
      (path) =>
        typeof path !== "string" ||
        path.length > 200 ||
        !CONCURRENCY_KEY_PATH.test(path),
    )
  ) {
    throw new Error(
      "Workflow concurrency 'coalesce' takes one to four dot paths into the run input, with onConflict queue",
    );
  }
  return {
    concurrency: {
      key,
      onConflict: policy,
      coalesce: coalesce.filter((path) => typeof path === "string"),
    },
  };
}

/** A concrete `thing:action` permission; wildcards are for roles only. */
const WORKFLOW_PERMISSION = /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/;

function parseWorkflowPermissions(args: {
  config: ObjectLiteralExpression;
  workflowName: string;
}): string[] {
  requireWrittenInPlace({
    config: args.config,
    name: "permissions",
    step: `Workflow '${args.workflowName}'`,
  });
  const property = args.config.getProperty("permissions");
  if (!property) return [];
  if (!Node.isPropertyAssignment(property)) {
    throw new Error("Workflow 'permissions' must be a constant array property");
  }
  const initializer = property.getInitializer();
  const value = initializer
    ? workflowConnectionLiteral(initializer)
    : undefined;
  if (!Array.isArray(value)) {
    throw new Error("Workflow 'permissions' must be a constant array");
  }
  const permissions = value.map((permission) => {
    if (
      typeof permission !== "string" ||
      !WORKFLOW_PERMISSION.test(permission)
    ) {
      throw new Error(
        `Workflow permission '${String(permission)}' must name one permission, such as sessions:write`,
      );
    }
    return permission;
  });
  return [...new Set(permissions)].sort();
}

const DOCUMENT_ENTRY =
  '{ path: "store/…", access: "read" } or { path: "store/…", access: "write" }';

/**
 * `documents` as written (ADR 0335): an array literal of object literals
 * whose path and access are string literals, so the paths a person
 * consents to are the paths in the source, never computed.
 */
function parseWorkflowDocuments(args: {
  config: ObjectLiteralExpression;
  workflowName: string;
}): import("./types.js").WorkflowDocumentAccess[] {
  requireWrittenInPlace({
    config: args.config,
    name: "documents",
    step: `Workflow '${args.workflowName}'`,
  });
  const property = args.config.getProperty("documents");
  if (!property) return [];
  const initializer = Node.isPropertyAssignment(property)
    ? property.getInitializer()
    : undefined;
  const list = initializer ? unwrapExpression(initializer) : undefined;
  if (!list || !Node.isArrayLiteralExpression(list)) {
    throw new Error(
      `Workflow 'documents' must be an array written in place, each entry ${DOCUMENT_ENTRY}`,
    );
  }
  const entries = list.getElements().map((element) => {
    const entry = unwrapExpression(element);
    if (!Node.isObjectLiteralExpression(entry)) {
      throw new Error(
        `Workflow 'documents' entries must be written in place as ${DOCUMENT_ENTRY}, not ${element.getText()}`,
      );
    }
    const fields: { path?: string; access?: string } = {};
    for (const field of entry.getProperties()) {
      const name = Node.isPropertyAssignment(field)
        ? field.getName().replace(/^["']|["']$/g, "")
        : field.getText();
      if (name !== "path" && name !== "access") {
        throw new Error(
          `Workflow document entries take only path and access, not ${name}`,
        );
      }
      const value = Node.isPropertyAssignment(field)
        ? field.getInitializer()
        : undefined;
      const literal = value ? unwrapExpression(value) : undefined;
      if (
        !literal ||
        !(
          Node.isStringLiteral(literal) ||
          Node.isNoSubstitutionTemplateLiteral(literal)
        )
      ) {
        throw new Error(
          `Workflow document ${name} must be a string written in place, not ${value?.getText() ?? field.getText()}: the paths turned on are the paths in the source`,
        );
      }
      fields[name] = literal.getLiteralValue();
    }
    if (fields.path === undefined)
      throw new Error(
        `Workflow document entries need a path: ${DOCUMENT_ENTRY}`,
      );
    if (fields.access === undefined)
      throw new Error(
        `Workflow document '${fields.path}' needs access: "read" or "write"`,
      );
    return { path: fields.path, access: fields.access };
  });
  return normalizeWorkflowDocuments(entries);
}

function assertWorkflowConnectionAlias(alias: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(alias)) {
    throw new Error(
      `Workflow connection alias '${alias}' must use letters, numbers, underscores, and hyphens`,
    );
  }
}

function workflowConnectionLiteral(node: Node): unknown {
  const value = unwrapExpression(node);
  if (
    Node.isStringLiteral(value) ||
    Node.isNoSubstitutionTemplateLiteral(value)
  ) {
    return value.getLiteralValue();
  }
  if (Node.isTrueLiteral(value)) return true;
  if (Node.isFalseLiteral(value)) return false;
  if (Node.isArrayLiteralExpression(value)) {
    return value.getElements().map(workflowConnectionLiteral);
  }
  if (Node.isObjectLiteralExpression(value)) {
    return Object.fromEntries(
      value.getProperties().map((property) => {
        if (!Node.isPropertyAssignment(property)) {
          throw new Error(
            "Workflow connection metadata must use constant properties",
          );
        }
        const initializer = property.getInitializer();
        if (!initializer)
          throw new Error("Workflow connection property is missing a value");
        return [property.getName(), workflowConnectionLiteral(initializer)];
      }),
    );
  }
  throw new Error(
    "Workflow connection metadata must contain constant JSON values",
  );
}

/**
 * JSON Schemas for a workflow's input (what a trigger/run delivers) and
 * output (what the last step resolves to). Batch inputs come from the
 * source callback's input parameter; batch outputs are summaries whose
 * shape the runtime owns, so they stay permissive.
 */
function extractIoSchemas(definition: DurableWorkflowDefinition): {
  inputSchema: unknown;
  outputSchema: unknown;
} {
  const permissive: { inputSchema: unknown; outputSchema: unknown } = {
    inputSchema: {},
    outputSchema: {},
  };
  const firstStep = definition.steps[0];
  const lastStep = definition.steps[definition.steps.length - 1];
  if (!firstStep || !lastStep) return permissive;

  let inputSchema: unknown = {};
  if (firstStep.type === "boundary") {
    const parameter = firstStep.run.getParameters()[0];
    const typeNode = parameter?.getTypeNode();
    if (
      parameter &&
      typeNode &&
      Node.isTypeReference(typeNode) &&
      typeNode.getTypeName().getText() === "BoundaryContext"
    ) {
      const inputTypeNode = typeNode.getTypeArguments()[0];
      if (inputTypeNode) {
        inputSchema = jsonSchemaFromType(
          inputTypeNode.getType(),
          inputTypeNode,
        );
      }
    }
  } else if (firstStep.type === "batch") {
    const parameter = firstStep.source.getParameters()[0];
    const typeNode = parameter?.getTypeNode();
    if (parameter && typeNode) {
      const inputProperty = typeNode
        .getType()
        .getProperties()
        .find((property) => property.getName() === "input");
      const declaration = inputProperty?.getDeclarations()[0];
      if (inputProperty && declaration) {
        inputSchema = jsonSchemaFromType(
          inputProperty.getTypeAtLocation(declaration),
          declaration,
        );
      }
    }
  }

  let outputSchema: unknown = {};
  if (lastStep.type === "boundary") {
    const run = lastStep.run;
    outputSchema = jsonSchemaFromBoundaryReturn(run.getReturnType(), run);
  }
  return { inputSchema, outputSchema };
}

/** In-memory home of the injected `@catamorphic/workflow` type surface. */
const WORKFLOW_STUB_PATH = "/node_modules/@catamorphic/workflow/index.d.ts";

function createMultiFileProject(files: Record<string, string>): Project {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: {
      strict: true,
      target: 99, // ts.ScriptTarget.ESNext
      module: 99, // ts.ModuleKind.ESNext
      moduleResolution: 100, // ts.ModuleResolutionKind.Bundler
      esModuleInterop: true,
      skipLibCheck: true,
      baseUrl: "/",
      // Resolve the two cross-package imports workflow files use, so
      // BoundaryContext type arguments and contracts types feed the type
      // checker instead of degrading to `any`.
      paths: {
        "@catamorphic/workflow": [WORKFLOW_STUB_PATH],
        "@project/contracts": [`/${PROJECT_CONTRACTS_DIR}/src/index.ts`],
      },
    },
  });

  project.createSourceFile(WORKFLOW_STUB_PATH, WORKFLOW_STUB_DTS, {
    overwrite: true,
  });

  // Callers occasionally pass both "src/a.ts" and "/src/a.ts" (e.g. after
  // legacy drafts). ts-morph normalizes these to the same absolute path and
  // throws on the second createSourceFile call, so dedupe by normalized key
  // and use overwrite: true for safety.
  const seen = new Set<string>();
  for (const [filePath, content] of Object.entries(files)) {
    if (!filePath.endsWith(".ts") && !filePath.endsWith(".tsx")) continue;
    if (isAppSourcePath(filePath)) continue;
    const key = normalizePath(filePath);
    if (seen.has(key)) continue;
    seen.add(key);
    project.createSourceFile(key, content, { overwrite: true });
  }

  project.resolveSourceFileDependencies();
  return project;
}

function getWorkflowName(workflow: FoundWorkflow): string {
  return workflow.name;
}

function buildFoundWorkflowGraph(opts: {
  workflow: FoundWorkflow;
  stepFunctions: Map<string, StepDefinition>;
  fileNames: string[];
}): WorkflowGraph {
  const graphOptions = {
    filePath: opts.workflow.filePath,
    projectFiles: opts.fileNames,
    sourceCode: opts.workflow.sourceFile.getFullText(),
  };
  switch (opts.workflow.type) {
    case "defined":
      return buildDefinedWorkflowGraph(
        opts.workflow,
        opts.stepFunctions,
        graphOptions,
      );
    case "obsolete-batch":
      throw new Error(
        `Workflow '${opts.workflow.name}' uses removed defineBatchWorkflow; wrap defineBatch(...) in an exported defineWorkflow(({ defineBatch }) => ({ steps: [...] })) definition`,
      );
  }
}

export function parseProject(
  files: Record<string, string>,
): ProjectParseResult {
  nodeCounter = 0;

  const project = createMultiFileProject(files);
  const sourceFiles = project
    .getSourceFiles()
    .filter((sf) => !sf.getFilePath().endsWith("tsconfig.json"));
  const fileNames = Object.keys(files);

  const allSteps = collectStepFunctions(sourceFiles);
  const workflows = findAllWorkflows(sourceFiles);

  const discovered: DiscoveredWorkflow[] = [];
  const errors: ParseError[] = [];

  for (const wf of workflows) {
    try {
      nodeCounter = 0;
      const graph = buildFoundWorkflowGraph({
        workflow: wf,
        stepFunctions: allSteps,
        fileNames,
      });
      discovered.push({
        functionName: getWorkflowName(wf),
        capabilities: graph.capabilities,
        filePath: wf.filePath,
        graph,
      });
    } catch (err) {
      errors.push({
        file: wf.filePath,
        message: err instanceof Error ? err.message : String(err),
        workflowName: getWorkflowName(wf),
      });
    }
  }

  const secrets = findDeclaredSecrets(sourceFiles, errors);
  const triggerKinds = findProjectTriggerKinds(sourceFiles, errors);
  const appApi = resolveAppApi({
    sourceFiles,
    workflows: discovered,
    unparsedWorkflows: new Set(
      errors.flatMap((error) =>
        error.workflowName === undefined ? [] : [error.workflowName],
      ),
    ),
    errors,
  });
  if (appApi) {
    // Join each contract entry with its workflow's IO schemas so consumers
    // (typed app clients, MCP tools) never re-derive them.
    const byName = new Map(
      discovered.map((workflow) => [workflow.functionName, workflow.graph]),
    );
    for (const entry of appApi.entries) {
      const graph = byName.get(entry.workflowName);
      if (graph) {
        entry.inputSchema = graph.inputSchema;
        entry.outputSchema = graph.outputSchema;
      }
    }
  }

  return { workflows: discovered, secrets, appApi, triggerKinds, errors };
}

/**
 * Resolves the app-facing contract surface: `.work/workflows/src/app-api.ts` exports
 * an object literal (conventionally `appApi`) whose property values reference
 * workflow functions. The property names become the callable set apps are
 * authorized against, so resolution is strict — every value must resolve, via
 * ts-morph bindings rather than text matching, to a workflow discovered in
 * this parse. Anything else is an error, not a skip: an entry that silently
 * failed to resolve would silently widen or narrow an authorization surface.
 */
function resolveAppApi(opts: {
  sourceFiles: readonly SourceFile[];
  workflows: readonly DiscoveredWorkflow[];
  /** Workflows whose source does not parse, by name. */
  unparsedWorkflows: ReadonlySet<string>;
  errors: ParseError[];
}): AppApiSurface | null {
  const appApiFile = opts.sourceFiles.find((sf) =>
    projectPathsEqual(sf.getFilePath(), APP_API_SOURCE_PATH),
  );
  if (!appApiFile) return null;
  const filePath = normalizePath(appApiFile.getFilePath());

  const surfaces: AppApiEntry[][] = [];
  for (const statement of appApiFile.getVariableStatements()) {
    if (!statement.isExported()) continue;
    for (const declaration of statement.getDeclarations()) {
      const initializer = declaration.getInitializer();
      if (!initializer) continue;
      const literal = Node.isObjectLiteralExpression(initializer)
        ? initializer
        : Node.isSatisfiesExpression(initializer) &&
            Node.isObjectLiteralExpression(initializer.getExpression())
          ? initializer.getExpression()
          : undefined;
      if (!literal || !Node.isObjectLiteralExpression(literal)) continue;
      const entries = collectAppApiEntries({
        literal,
        workflows: opts.workflows,
        unparsedWorkflows: opts.unparsedWorkflows,
        filePath,
        errors: opts.errors,
      });
      if (entries) surfaces.push(entries);
    }
  }

  if (surfaces.length === 0) {
    opts.errors.push({
      file: filePath,
      message:
        "app-api.ts must export an object literal mapping names to workflow functions.",
    });
    return null;
  }
  if (surfaces.length > 1) {
    opts.errors.push({
      file: filePath,
      message:
        "app-api.ts must export exactly one contract object; found several.",
    });
    return null;
  }
  const entries = surfaces[0] ?? [];
  return { filePath, entries };
}

function collectAppApiEntries(opts: {
  literal: ObjectLiteralExpression;
  workflows: readonly DiscoveredWorkflow[];
  unparsedWorkflows: ReadonlySet<string>;
  filePath: string;
  errors: ParseError[];
}): AppApiEntry[] | null {
  const byName = new Map(
    opts.workflows.map((workflow) => [workflow.functionName, workflow]),
  );
  const entries: AppApiEntry[] = [];
  let failed = false;

  for (const property of opts.literal.getProperties()) {
    let exposedName: string | undefined;
    let valueNode: Node | undefined;
    let shorthand = false;
    if (Node.isShorthandPropertyAssignment(property)) {
      exposedName = property.getName();
      valueNode = property.getNameNode();
      shorthand = true;
    } else if (Node.isPropertyAssignment(property)) {
      exposedName = readPropertyName(property.getNameNode());
      valueNode = property.getInitializer();
    }
    if (!exposedName || !valueNode || !Node.isIdentifier(valueNode)) {
      opts.errors.push({
        file: opts.filePath,
        message:
          "app-api.ts entries must be plain identifier references to workflow functions.",
      });
      failed = true;
      continue;
    }

    // Follow the binding to its declaration; import specifiers resolve
    // across files, so a renamed import still lands on the real function.
    const workflowName = resolveWorkflowBinding(
      valueNode,
      {
        has: (name) => byName.has(name) || opts.unparsedWorkflows.has(name),
      },
      shorthand,
    );
    if (workflowName && opts.unparsedWorkflows.has(workflowName)) {
      // The workflow's own error stops it; the contract leaves it out and
      // keeps the rest callable (ADR 0382).
      opts.errors.push({
        file: opts.filePath,
        message: `app-api.ts entry '${exposedName}' names workflow '${workflowName}', which does not parse.`,
        workflowName,
      });
      continue;
    }
    if (!workflowName) {
      opts.errors.push({
        file: opts.filePath,
        message: `app-api.ts entry '${exposedName}' does not resolve to a workflow in this project.`,
      });
      failed = true;
      continue;
    }
    const workflow = byName.get(workflowName);
    if (!workflow) {
      failed = true;
      continue;
    }
    entries.push({
      exposedName,
      workflowName,
      capabilities: workflow.capabilities,
    });
  }

  return failed ? null : entries;
}

function resolveWorkflowBinding(
  identifier: Node,
  workflowsByName: { has(name: string): boolean },
  shorthand: boolean,
): string | undefined {
  if (!Node.isIdentifier(identifier)) return undefined;
  // In `{ listOrders }` the identifier's own symbol is the *property*; the
  // value binding lives behind the checker's shorthand-assignment lookup.
  const symbol = shorthand
    ? identifier
        .getProject()
        .getTypeChecker()
        .getShorthandAssignmentValueSymbol(identifier.getParent())
    : identifier.getSymbol();
  for (const declaration of symbol?.getDeclarations() ?? []) {
    if (Node.isImportSpecifier(declaration)) {
      // getNameNode() is the original exported name even when the import is
      // aliased, and the workflow is discovered under its exported name.
      const original = declaration.getNameNode().getText();
      if (workflowsByName.has(original)) return original;
      continue;
    }
    if (Node.isFunctionDeclaration(declaration)) {
      const name = declaration.getName();
      if (name && workflowsByName.has(name)) return name;
      continue;
    }
    if (Node.isVariableDeclaration(declaration)) {
      const name = declaration.getNameNode().getText();
      if (workflowsByName.has(name)) return name;
    }
  }
  return undefined;
}

/**
 * Collects `defineSecrets({ ... })` declarations. Only statically analyzable
 * object literals are recognized: the declared set gates which secret values a
 * project may store, so a name that cannot be read from source must not be
 * silently granted.
 */
function findDeclaredSecrets(
  sourceFiles: readonly SourceFile[],
  errors: ParseError[],
): DeclaredSecret[] {
  const byName = new Map<string, DeclaredSecret>();

  for (const sf of sourceFiles) {
    const filePath = normalizePath(sf.getFilePath());
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isIdentifier(callee) || callee.getText() !== "defineSecrets") {
        continue;
      }
      const [argument] = call.getArguments();
      if (!argument || !Node.isObjectLiteralExpression(argument)) {
        errors.push({
          file: filePath,
          message:
            "defineSecrets requires an inline object literal so declared secrets can be read from source.",
        });
        continue;
      }

      for (const property of argument.getProperties()) {
        if (!Node.isPropertyAssignment(property)) continue;
        const name = readPropertyName(property.getNameNode());
        if (!name) continue;
        const initializer = property.getInitializer();
        const options =
          initializer && Node.isObjectLiteralExpression(initializer)
            ? initializer
            : undefined;
        const use = readSecretUse({ name, options });
        if (!use.ok) errors.push({ file: filePath, message: use.message });
        // A secret whose use cannot be read never reaches a run, and a
        // webhook declaration anywhere wins over a run one of the same name.
        const previous = byName.get(name);
        byName.set(name, {
          name,
          label: readStringProperty(options, "label"),
          description: readStringProperty(options, "description"),
          required: readBooleanProperty(options, "required") ?? true,
          default: readStringProperty(options, "default"),
          use:
            !use.ok || use.use === "webhook" || previous?.use === "webhook"
              ? "webhook"
              : "run",
          filePath,
        });
      }
    }
  }

  return [...byName.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

/**
 * A secret's `use`, read as the constant its declaration evaluates to:
 * `"run"` (also when absent) or `"webhook"`. Anything the parser cannot
 * prove is one of the two is an error, because a webhook signing secret
 * misread as `run` would be injected into every run.
 */
function readSecretUse(input: {
  name: string;
  options: ObjectLiteralExpression | undefined;
}): { ok: true; use: "run" | "webhook" } | { ok: false; message: string } {
  if (
    !input.options ||
    input.options
      .getProperties()
      .some((property) => !Node.isPropertyAssignment(property))
  )
    return {
      ok: false,
      message: `defineSecrets: declare '${input.name}' with an inline object of plain 'key: value' properties.`,
    };
  const property = input.options.getProperty("use");
  if (!property) return { ok: true, use: "run" };
  const initializer = Node.isPropertyAssignment(property)
    ? property.getInitializer()
    : undefined;
  const value = initializer
    ? evaluateConstantExpression(stripTypeAssertions(initializer), "use")
    : undefined;
  if (value?.ok && (value.value === "run" || value.value === "webhook"))
    return { ok: true, use: value.value };
  return {
    ok: false,
    message: `defineSecrets: '${input.name}' use must be the literal "run" or "webhook".`,
  };
}

/** `x as const`, `x satisfies T` and `<T>x` evaluate to `x`. */
function stripTypeAssertions(node: Node): Node {
  const inner = unwrapExpression(node);
  if (
    Node.isAsExpression(inner) ||
    Node.isSatisfiesExpression(inner) ||
    Node.isTypeAssertion(inner) ||
    Node.isNonNullExpression(inner)
  )
    return stripTypeAssertions(inner.getExpression());
  return inner;
}

function readPropertyName(nameNode: Node): string | undefined {
  if (Node.isIdentifier(nameNode)) return nameNode.getText();
  if (Node.isStringLiteral(nameNode)) return nameNode.getLiteralValue();
  return undefined;
}

function readStringProperty(
  object: ObjectLiteralExpression | undefined,
  name: string,
): string | undefined {
  const property = object?.getProperty(name);
  if (!property || !Node.isPropertyAssignment(property)) return undefined;
  const initializer = property.getInitializer();
  return initializer && Node.isStringLiteral(initializer)
    ? initializer.getLiteralValue()
    : undefined;
}

function readBooleanProperty(
  object: ObjectLiteralExpression | undefined,
  name: string,
): boolean | undefined {
  const property = object?.getProperty(name);
  if (!property || !Node.isPropertyAssignment(property)) return undefined;
  const initializer = property.getInitializer();
  if (!initializer) return undefined;
  if (initializer.getKind() === SyntaxKind.TrueKeyword) return true;
  if (initializer.getKind() === SyntaxKind.FalseKeyword) return false;
  return undefined;
}

export function parseWorkflowFromProject(
  files: Record<string, string>,
  workflowName: string,
  options?: { preferredFilePath?: string },
): WorkflowGraph | null {
  nodeCounter = 0;

  const project = createMultiFileProject(files);
  const sourceFiles = project
    .getSourceFiles()
    .filter((sf) => !sf.getFilePath().endsWith("tsconfig.json"));
  const fileNames = Object.keys(files);

  const allSteps = collectStepFunctions(sourceFiles);
  const workflows = findAllWorkflows(sourceFiles);

  const target =
    workflows.find((workflow) => getWorkflowName(workflow) === workflowName) ??
    resolveWorkflowByFilePathHint(
      workflows,
      workflowName,
      options?.preferredFilePath,
      files,
    );
  if (!target) return null;

  return buildFoundWorkflowGraph({
    workflow: target,
    stepFunctions: allSteps,
    fileNames,
  });
}

export function parseWorkflow(source: string): WorkflowGraph {
  nodeCounter = 0;
  currentWorkflowFile = undefined;

  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { strict: true },
  });
  const sourceFile = project.createSourceFile("workflow.ts", source);

  const definitionWorkflow = findAllWorkflows([sourceFile])[0];
  if (!definitionWorkflow) {
    throw new Error("No workflow definition found");
  }

  const stepFunctions = collectStepFunctions([sourceFile]);
  return buildFoundWorkflowGraph({
    workflow: definitionWorkflow,
    stepFunctions,
    fileNames: ["workflow.ts"],
  });
}
