import {
  type ArrayLiteralExpression,
  type Identifier,
  type Symbol as MorphSymbol,
  Node,
  type ObjectLiteralExpression,
  SyntaxKind,
  VariableDeclarationKind,
} from "ts-morph";
import type { JsonConstant } from "./types.js";

/**
 * Static reads of policy configuration (ADR 0382).
 *
 * Retry, rate-limit and failure policies are read from source without
 * running project code, so the parser resolves exactly what a reader can
 * see: literals, and `const` bindings whose initializers are literals, in
 * the same module or imported from a project file. `as const`, `satisfies`,
 * parentheses, shorthand properties, computed keys that are themselves
 * constants, spreads of such constants and property access on them
 * (`POLICIES.fast`) resolve the same way. Anything else is not guessed at:
 * the read fails, naming the property and what was found.
 */
export type StaticRead<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /** The property that could not be read, e.g. `retry.maxAttempts`. */
      path: string;
      /** What was found there instead of a constant. */
      reason: string;
    };

/** A const binding chain longer than this is treated as unreadable. */
const MAX_RESOLUTION_DEPTH = 32;

/**
 * Nodes one read may visit. Constants referring to constants are memoized,
 * so this bounds a policy built from many large constants, not one whose
 * constants are merely shared.
 */
const MAX_VISITED_NODES = 10_000;

/** The work one top-level read may do, and what it has already resolved. */
interface ReadState {
  visited: number;
  /** Const initializers already evaluated in this read. */
  memo: Map<Node, JsonConstant>;
  /** Values being evaluated or searched now; meeting one again is a cycle. */
  active: Set<Node>;
}

/**
 * Evaluates an expression to a JSON constant, following const bindings.
 * Use for a policy value that must be known before any code runs.
 */
export function evaluateStaticValue(args: {
  node: Node;
  /** Names the value in a failure, e.g. `retry`. */
  path: string;
}): StaticRead<JsonConstant> {
  return evaluate({ node: args.node, path: args.path, state: newState() });
}

/**
 * Finds the expression that supplies `name` on an object literal whose other
 * properties may be code (a boundary config holds its `run` function). The
 * last plain, shorthand, computed-key or spread contribution wins, as at
 * runtime. A spread or computed key that cannot be read statically makes the
 * answer unknown, so the read fails rather than reporting the property absent.
 */
export function findStaticProperty(args: {
  object: ObjectLiteralExpression;
  name: string;
}): StaticRead<Node | undefined> {
  return findProperty({
    object: args.object,
    name: args.name,
    depth: 0,
    state: newState(),
  });
}

/**
 * Resolves an expression to the object literal it denotes, following const
 * bindings, so its properties can be read with {@link findStaticProperty}.
 */
export function resolveStaticObject(args: {
  node: Node;
  /** Names the value in a failure, e.g. `batch`. */
  path: string;
}): StaticRead<ObjectLiteralExpression> {
  return resolveObject({ ...args, state: newState() });
}

/** Whether a static value is a plain object. */
export function isStaticRecord(
  value: JsonConstant,
): value is { [key: string]: JsonConstant } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function newState(): ReadState {
  return { visited: 0, memo: new Map(), active: new Set() };
}

function resolveObject(args: {
  node: Node;
  path: string;
  state: ReadState;
}): StaticRead<ObjectLiteralExpression> {
  const resolved = resolveBinding({ ...args, depth: 0 });
  if (!resolved.ok) return resolved;
  const object = resolved.value;
  if (Node.isObjectLiteralExpression(object))
    return { ok: true, value: object };
  return unreadable({
    path: args.path,
    reason: `${describe({ node: object })} is not an object`,
  });
}

function findProperty(args: {
  object: ObjectLiteralExpression;
  name: string;
  depth: number;
  state: ReadState;
}): StaticRead<Node | undefined> {
  if (args.depth > MAX_RESOLUTION_DEPTH) {
    return tooDeep({ path: args.name, node: args.object });
  }
  for (const property of [...args.object.getProperties()].reverse()) {
    if (Node.isSpreadAssignment(property)) {
      const spread = resolveObject({
        node: property.getExpression(),
        path: args.name,
        state: args.state,
      });
      if (!spread.ok) {
        return unreadable({
          path: args.name,
          reason: `it may come from the spread '...${property.getExpression().getText()}', and ${spread.reason}`,
        });
      }
      if (args.state.active.has(spread.value)) {
        return unreadable({
          path: args.name,
          reason: `'...${property.getExpression().getText()}' refers to itself`,
        });
      }
      args.state.active.add(spread.value);
      const found = findProperty({
        ...args,
        object: spread.value,
        depth: args.depth + 1,
      });
      args.state.active.delete(spread.value);
      if (!found.ok || found.value) return found;
      continue;
    }
    const key = propertyKey({ property, state: args.state });
    if (!key.ok) {
      return unreadable({
        path: args.name,
        reason: `a computed key may set it, and ${key.reason}`,
      });
    }
    if (key.value !== args.name) continue;
    if (Node.isPropertyAssignment(property)) {
      const initializer = property.getInitializer();
      return initializer
        ? { ok: true, value: initializer }
        : unreadable({ path: args.name, reason: "it has no value" });
    }
    if (Node.isShorthandPropertyAssignment(property)) {
      return { ok: true, value: property.getNameNode() };
    }
    return unreadable({
      path: args.name,
      reason: "it is a method or accessor, not a value",
    });
  }
  return { ok: true, value: undefined };
}

function evaluate(args: {
  node: Node;
  path: string;
  state: ReadState;
}): StaticRead<JsonConstant> {
  args.state.visited += 1;
  if (args.state.visited > MAX_VISITED_NODES) {
    return unreadable({
      path: args.path,
      reason: "the policy is too large to read",
    });
  }
  const resolved = resolveBinding({ ...args, depth: 0 });
  if (!resolved.ok) return resolved;
  const expression = resolved.value;
  const memoized = args.state.memo.get(expression);
  if (memoized !== undefined) return { ok: true, value: memoized };
  if (args.state.active.has(expression)) {
    return unreadable({
      path: args.path,
      reason: `${describe({ node: args.node })} refers to itself`,
    });
  }
  args.state.active.add(expression);
  const value = evaluateResolved({ ...args, expression });
  args.state.active.delete(expression);
  if (value.ok && expression !== args.node) {
    args.state.memo.set(expression, value.value);
  }
  return value;
}

function evaluateResolved(args: {
  expression: Node;
  path: string;
  state: ReadState;
}): StaticRead<JsonConstant> {
  const { expression } = args;
  if (
    Node.isStringLiteral(expression) ||
    Node.isNoSubstitutionTemplateLiteral(expression) ||
    Node.isNumericLiteral(expression)
  ) {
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
    return evaluateArray({ ...args, array: expression });
  }
  if (Node.isObjectLiteralExpression(expression)) {
    return evaluateObject({ ...args, object: expression });
  }
  if (Node.isPropertyAccessExpression(expression)) {
    const owner = evaluate({
      node: expression.getExpression(),
      path: args.path,
      state: args.state,
    });
    if (!owner.ok) return owner;
    const name = expression.getName();
    return isStaticRecord(owner.value) && Object.hasOwn(owner.value, name)
      ? { ok: true, value: owner.value[name] ?? null }
      : unreadable({
          path: args.path,
          reason: `${describe({ node: expression })} names no value`,
        });
  }
  return unreadable({
    path: args.path,
    reason: `${describe({ node: expression })} is computed`,
  });
}

function evaluateArray(args: {
  array: ArrayLiteralExpression;
  path: string;
  state: ReadState;
}): StaticRead<JsonConstant> {
  const values: JsonConstant[] = [];
  for (const element of args.array.getElements()) {
    const path = `${args.path}[${values.length}]`;
    if (Node.isSpreadElement(element)) {
      const spread = evaluate({
        node: element.getExpression(),
        path,
        state: args.state,
      });
      if (!spread.ok) return spread;
      if (!Array.isArray(spread.value)) {
        return unreadable({
          path,
          reason: `${describe({ node: element })} is not an array`,
        });
      }
      values.push(...spread.value);
      continue;
    }
    const value = evaluate({ node: element, path, state: args.state });
    if (!value.ok) return value;
    values.push(value.value);
  }
  return { ok: true, value: values };
}

function evaluateObject(args: {
  object: ObjectLiteralExpression;
  path: string;
  state: ReadState;
}): StaticRead<JsonConstant> {
  const value: { [key: string]: JsonConstant } = {};
  for (const property of args.object.getProperties()) {
    if (Node.isSpreadAssignment(property)) {
      const spread = evaluate({
        node: property.getExpression(),
        path: args.path,
        state: args.state,
      });
      if (!spread.ok) return spread;
      if (!isStaticRecord(spread.value)) {
        return unreadable({
          path: args.path,
          reason: `${describe({ node: property })} is not an object`,
        });
      }
      Object.assign(value, spread.value);
      continue;
    }
    const key = propertyKey({ property, state: args.state });
    if (!key.ok) {
      return unreadable({ path: args.path, reason: key.reason });
    }
    if (key.value === undefined) {
      return unreadable({
        path: args.path,
        reason: `${describe({ node: property })} is not a property`,
      });
    }
    // Assigning `__proto__` would replace the object's prototype.
    if (key.value === "__proto__") {
      return unreadable({
        path: args.path,
        reason: "'__proto__' is not a policy property",
      });
    }
    const path = `${args.path}.${key.value}`;
    const source = Node.isPropertyAssignment(property)
      ? property.getInitializer()
      : Node.isShorthandPropertyAssignment(property)
        ? property.getNameNode()
        : undefined;
    if (!source) {
      return unreadable({
        path,
        reason: "it is a method or accessor, not a value",
      });
    }
    const read = evaluate({ node: source, path, state: args.state });
    if (!read.ok) return read;
    value[key.value] = read.value;
  }
  return { ok: true, value };
}

/**
 * Strips type-only wrappers and follows identifiers to the initializer of the
 * const they name, until something else is reached.
 */
function resolveBinding(args: {
  node: Node;
  path: string;
  depth: number;
}): StaticRead<Node> {
  let current = args.node;
  for (let depth = args.depth; depth <= MAX_RESOLUTION_DEPTH; depth += 1) {
    if (
      Node.isParenthesizedExpression(current) ||
      Node.isAsExpression(current) ||
      Node.isSatisfiesExpression(current) ||
      Node.isTypeAssertion(current) ||
      Node.isNonNullExpression(current)
    ) {
      current = current.getExpression();
      continue;
    }
    if (!Node.isIdentifier(current)) return { ok: true, value: current };
    const initializer = constInitializer({
      identifier: current,
      path: args.path,
    });
    if (!initializer.ok) return initializer;
    current = initializer.value;
  }
  return tooDeep({ path: args.path, node: args.node });
}

function constInitializer(args: {
  identifier: Identifier;
  path: string;
}): StaticRead<Node> {
  const name = args.identifier.getText();
  const parent = args.identifier.getParent();
  const symbol =
    parent &&
    Node.isShorthandPropertyAssignment(parent) &&
    parent.getNameNode() === args.identifier
      ? parent.getValueSymbol()
      : args.identifier.getSymbol();
  const declarations = aliasTarget({ symbol })?.getDeclarations() ?? [];
  const declaration = declarations.find((candidate) =>
    Node.isVariableDeclaration(candidate),
  );
  if (!declaration || !Node.isVariableDeclaration(declaration)) {
    return unreadable({
      path: args.path,
      reason: missingConstReason({
        name,
        declared: symbol !== undefined,
        declarations,
      }),
    });
  }
  const list = declaration.getParent();
  if (
    !Node.isVariableDeclarationList(list) ||
    list.getDeclarationKind() !== VariableDeclarationKind.Const
  ) {
    return unreadable({
      path: args.path,
      reason: `'${name}' is not declared with const`,
    });
  }
  const initializer = declaration.getInitializer();
  return initializer
    ? { ok: true, value: initializer }
    : unreadable({ path: args.path, reason: `'${name}' has no initializer` });
}

function missingConstReason(args: {
  name: string;
  declared: boolean;
  declarations: Node[];
}): string {
  const { name } = args;
  if (args.declarations.some((node) => Node.isBindingElement(node))) {
    return `'${name}' is destructured from another value; declare it as its own const, or import it by name`;
  }
  if (args.declarations.some((node) => Node.isSourceFile(node))) {
    return `'${name}' is a module namespace; import the const by name instead`;
  }
  return args.declared
    ? `'${name}' is not a const declared in a project file`
    : `'${name}' is not declared in a project file`;
}

function aliasTarget(args: {
  symbol: MorphSymbol | undefined;
}): MorphSymbol | undefined {
  return args.symbol?.isAlias() ? args.symbol.getAliasedSymbol() : args.symbol;
}

/**
 * The key a property contributes. `undefined` for a spread, which has none;
 * a failure for a computed key that does not evaluate to a string or number.
 */
function propertyKey(args: {
  property: Node;
  state: ReadState;
}): StaticRead<string | undefined> {
  const { property } = args;
  if (
    !Node.isPropertyAssignment(property) &&
    !Node.isShorthandPropertyAssignment(property) &&
    !Node.isMethodDeclaration(property) &&
    !Node.isGetAccessorDeclaration(property) &&
    !Node.isSetAccessorDeclaration(property)
  ) {
    return { ok: true, value: undefined };
  }
  const nameNode = property.getNameNode();
  if (Node.isIdentifier(nameNode)) {
    return { ok: true, value: nameNode.getText() };
  }
  if (
    Node.isStringLiteral(nameNode) ||
    Node.isNumericLiteral(nameNode) ||
    Node.isNoSubstitutionTemplateLiteral(nameNode)
  ) {
    return { ok: true, value: String(nameNode.getLiteralValue()) };
  }
  if (Node.isComputedPropertyName(nameNode)) {
    const key = evaluate({
      node: nameNode.getExpression(),
      path: nameNode.getText(),
      state: args.state,
    });
    if (
      key.ok &&
      (typeof key.value === "string" || typeof key.value === "number")
    ) {
      return { ok: true, value: String(key.value) };
    }
    return unreadable({
      path: nameNode.getText(),
      reason: `the key ${describe({ node: nameNode })} cannot be read statically`,
    });
  }
  return unreadable({
    path: nameNode.getText(),
    reason: `the key ${describe({ node: nameNode })} cannot be read statically`,
  });
}

function describe(args: { node: Node }): string {
  const text = args.node.getText().replace(/\s+/g, " ");
  return `'${text.length > 60 ? `${text.slice(0, 57)}...` : text}'`;
}

function unreadable(args: { path: string; reason: string }): StaticRead<never> {
  return { ok: false, path: args.path, reason: args.reason };
}

function tooDeep(args: { path: string; node: Node }): StaticRead<never> {
  return unreadable({
    path: args.path,
    reason: `${describe({ node: args.node })} resolves through too many constants`,
  });
}
