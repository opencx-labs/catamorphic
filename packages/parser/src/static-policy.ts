import {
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
 * parentheses, shorthand properties, spreads of such constants and property
 * access on them (`POLICIES.fast`) resolve the same way. Anything else is
 * not guessed at: the read fails, naming the property and what was found.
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
 * Evaluates an expression to a JSON constant, following const bindings.
 * Use for a policy value that must be known before any code runs.
 */
export function evaluateStaticValue(args: {
  node: Node;
  /** Names the value in a failure, e.g. `retry`. */
  path: string;
}): StaticRead<JsonConstant> {
  return evaluate({ node: args.node, path: args.path, depth: 0 });
}

/**
 * Finds the expression that supplies `name` on an object literal whose other
 * properties may be code (a boundary config holds its `run` function). The
 * last plain, shorthand or spread contribution wins, as at runtime. A spread
 * that cannot be read statically makes the answer unknown, so the read fails
 * rather than reporting the property absent.
 */
export function findStaticProperty(args: {
  object: ObjectLiteralExpression;
  name: string;
}): StaticRead<Node | undefined> {
  return findProperty({ object: args.object, name: args.name, depth: 0 });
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
  const resolved = resolveBinding({
    node: args.node,
    path: args.path,
    depth: 0,
  });
  if (!resolved.ok) return resolved;
  const object = resolved.value;
  if (Node.isObjectLiteralExpression(object))
    return { ok: true, value: object };
  return unreadable(args.path, `${describe(resolved.value)} is not an object`);
}

function findProperty(args: {
  object: ObjectLiteralExpression;
  name: string;
  depth: number;
}): StaticRead<Node | undefined> {
  if (args.depth > MAX_RESOLUTION_DEPTH) return tooDeep(args.name, args.object);
  for (const property of [...args.object.getProperties()].reverse()) {
    if (Node.isSpreadAssignment(property)) {
      const spread = resolveStaticObject({
        node: property.getExpression(),
        path: args.name,
      });
      if (!spread.ok) {
        return unreadable(
          args.name,
          `it may come from the spread '...${property.getExpression().getText()}', and ${spread.reason}`,
        );
      }
      const found = findProperty({
        object: spread.value,
        name: args.name,
        depth: args.depth + 1,
      });
      if (!found.ok || found.value) return found;
      continue;
    }
    if (propertyKey(property) !== args.name) continue;
    if (Node.isPropertyAssignment(property)) {
      const initializer = property.getInitializer();
      return initializer
        ? { ok: true, value: initializer }
        : unreadable(args.name, "it has no value");
    }
    if (Node.isShorthandPropertyAssignment(property)) {
      return { ok: true, value: property.getNameNode() };
    }
    return unreadable(args.name, "it is a method or accessor, not a value");
  }
  return { ok: true, value: undefined };
}

function evaluate(args: {
  node: Node;
  path: string;
  depth: number;
}): StaticRead<JsonConstant> {
  const resolved = resolveBinding(args);
  if (!resolved.ok) return resolved;
  const expression = resolved.value;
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
    const values: JsonConstant[] = [];
    for (const element of expression.getElements()) {
      const path = `${args.path}[${values.length}]`;
      if (Node.isSpreadElement(element)) {
        const spread = evaluate({
          node: element.getExpression(),
          path,
          depth: args.depth + 1,
        });
        if (!spread.ok) return spread;
        if (!Array.isArray(spread.value)) {
          return unreadable(path, `${describe(element)} is not an array`);
        }
        values.push(...spread.value);
        continue;
      }
      const value = evaluate({ node: element, path, depth: args.depth + 1 });
      if (!value.ok) return value;
      values.push(value.value);
    }
    return { ok: true, value: values };
  }
  if (Node.isObjectLiteralExpression(expression)) {
    return evaluateObject({
      object: expression,
      path: args.path,
      depth: args.depth,
    });
  }
  if (Node.isPropertyAccessExpression(expression)) {
    const owner = evaluate({
      node: expression.getExpression(),
      path: args.path,
      depth: args.depth + 1,
    });
    if (!owner.ok) return owner;
    const value = isStaticRecord(owner.value)
      ? owner.value[expression.getName()]
      : undefined;
    return value === undefined
      ? unreadable(args.path, `${describe(expression)} names no value`)
      : { ok: true, value };
  }
  return unreadable(args.path, `${describe(expression)} is computed`);
}

function evaluateObject(args: {
  object: ObjectLiteralExpression;
  path: string;
  depth: number;
}): StaticRead<JsonConstant> {
  const value: { [key: string]: JsonConstant } = {};
  for (const property of args.object.getProperties()) {
    if (Node.isSpreadAssignment(property)) {
      const spread = evaluate({
        node: property.getExpression(),
        path: args.path,
        depth: args.depth + 1,
      });
      if (!spread.ok) return spread;
      if (!isStaticRecord(spread.value)) {
        return unreadable(args.path, `${describe(property)} is not an object`);
      }
      Object.assign(value, spread.value);
      continue;
    }
    const key = propertyKey(property);
    if (key === undefined) {
      return unreadable(args.path, `${describe(property)} has a computed key`);
    }
    const path = `${args.path}.${key}`;
    const source = Node.isPropertyAssignment(property)
      ? property.getInitializer()
      : Node.isShorthandPropertyAssignment(property)
        ? property.getNameNode()
        : undefined;
    if (!source) {
      return unreadable(path, "it is a method or accessor, not a value");
    }
    const read = evaluate({ node: source, path, depth: args.depth + 1 });
    if (!read.ok) return read;
    value[key] = read.value;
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
  return tooDeep(args.path, args.node);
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
  const declaration = aliasTarget(symbol)
    ?.getDeclarations()
    .find((candidate) => Node.isVariableDeclaration(candidate));
  if (!declaration || !Node.isVariableDeclaration(declaration)) {
    return unreadable(
      args.path,
      symbol
        ? `'${name}' is not a const declared in a project file`
        : `'${name}' is not declared in a project file`,
    );
  }
  const list = declaration.getParent();
  if (
    !Node.isVariableDeclarationList(list) ||
    list.getDeclarationKind() !== VariableDeclarationKind.Const
  ) {
    return unreadable(args.path, `'${name}' is not declared with const`);
  }
  const initializer = declaration.getInitializer();
  return initializer
    ? { ok: true, value: initializer }
    : unreadable(args.path, `'${name}' has no initializer`);
}

function aliasTarget(symbol: MorphSymbol | undefined): MorphSymbol | undefined {
  return symbol?.isAlias() ? symbol.getAliasedSymbol() : symbol;
}

function propertyKey(property: Node): string | undefined {
  if (
    !Node.isPropertyAssignment(property) &&
    !Node.isShorthandPropertyAssignment(property) &&
    !Node.isMethodDeclaration(property) &&
    !Node.isGetAccessorDeclaration(property) &&
    !Node.isSetAccessorDeclaration(property)
  ) {
    return undefined;
  }
  const nameNode = property.getNameNode();
  if (Node.isIdentifier(nameNode)) return nameNode.getText();
  if (Node.isStringLiteral(nameNode) || Node.isNumericLiteral(nameNode)) {
    return String(nameNode.getLiteralValue());
  }
  if (Node.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.getLiteralValue();
  }
  return undefined;
}

/** Whether a static value is a plain object. */
export function isStaticRecord(
  value: JsonConstant,
): value is { [key: string]: JsonConstant } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(node: Node): string {
  const text = node.getText().replace(/\s+/g, " ");
  return `'${text.length > 60 ? `${text.slice(0, 57)}...` : text}'`;
}

function unreadable(path: string, reason: string): StaticRead<never> {
  return { ok: false, path, reason };
}

function tooDeep(path: string, node: Node): StaticRead<never> {
  return unreadable(
    path,
    `${describe(node)} resolves through too many constants`,
  );
}
