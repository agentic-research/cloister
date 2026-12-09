// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the gateway's code reads from its environment, read by TypeScript's
// checker (ADR-0090 §8, amended 2026-12-09).
//
// The environment is two interfaces: `CoreEnv` (src/core-env.ts), what core
// reads, and `Env` (src/types.ts), which extends it with what the workerd
// gateway's features read. A read is a property access, an element access by a
// literal, or a destructuring, of a property one of them declares, also through
// a type that takes its properties from them (`Pick`, `Partial`, an
// intersection). lint:binding-parity took these names from the text, by a
// pattern, which counted a name written in a comment and missed every read
// through a value whose type had lost the interfaces' properties.
//
// A value of either type loses them where it reaches a type that does not keep
// them: a cast, an argument, a return, an initializer or an assignment whose
// type is not a view of the two (every property one of theirs, and no index
// signature). Past that point a read names no property of either, so nothing
// holds it to a deployment path. That is an erasure, and the code has one:
// `bindingNamed` (src/core-env.ts), the reader of a binding whose name the code
// computes.

import { relative, resolve } from "node:path";

import ts from "typescript";

/** The interfaces the environment is, by file and name. */
export const ENV_INTERFACES = Object.freeze([
  Object.freeze({ file: "src/core-env.ts", name: "CoreEnv" }),
  Object.freeze({ file: "src/types.ts", name: "Env" }),
]);

/** The function that reads a binding by a computed name: the one erasure. */
export const COMPUTED_READER = Object.freeze({ file: "src/core-env.ts", name: "bindingNamed" });

/** The directories whose files are read: the gateway's code, the vault's included, without their tests. */
export const READ_DIRS = Object.freeze(["src", "vault/src"]);

const NULLISH = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const NOT_A_VIEW = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive | ts.TypeFlags.Never;

/** What `envReads` found for each checkout, by its resolved path: one program per checkout and process. */
const found = new Map();

/**
 * Every read of the environment in the gateway's code, and every erasure.
 *
 * @param {string} root the checkout, whose tsconfig.json builds the program
 * @returns {{
 *   reads: Map<string, { kind: "text" | "namespace" | "service" | null, at: string[] }>,
 *   erasures: { at: string, text: string, to: string, allowed: boolean }[],
 * }} `kind` is the kind of value the property's declared type is: "text", a
 *   string; "namespace", a Durable Object namespace; "service", a value that
 *   answers `fetch`; or null, a type that is none of them. `at` is `file:line`.
 *   An erasure is `allowed` inside `bindingNamed` alone.
 */
export function envReads(root) {
  const key = resolve(root);
  if (!found.has(key)) found.set(key, readProgram(key));
  return found.get(key);
}

function readProgram(root) {
  const configPath = resolve(root, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(`env-reads: ${ts.flattenDiagnosticMessageText(config.error.messageText, "\n")}`);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, undefined, configPath);
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, noEmit: true } });
  const checker = program.getTypeChecker();

  const interfaces = new Set(ENV_INTERFACES.map(({ file, name }) => `${resolve(root, file)}\0${name}`));
  const isEnvInterface = (node) =>
    node !== undefined && ts.isInterfaceDeclaration(node) && interfaces.has(`${resolve(node.getSourceFile().fileName)}\0${node.name.text}`);

  /** The Env or CoreEnv property declaration `symbol` names, through a view of them, or undefined. */
  const envDeclaration = (symbol) =>
    (symbol?.declarations ?? []).find((d) => ts.isPropertySignature(d) && isEnvInterface(d.parent));

  /** Whether every property of `type` is one Env or CoreEnv declares, it has one, and no index signature. */
  const isView = (type) => {
    if (type.flags & NOT_A_VIEW) return false;
    if (type.flags & ts.TypeFlags.TypeParameter) {
      const constraint = checker.getBaseConstraintOfType(type);
      return constraint !== undefined && constraint !== type && keepsEnv(constraint);
    }
    if (type.isUnion()) return false;
    if (checker.getIndexInfosOfType(type).length > 0) return false;
    if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return false;
    const properties = checker.getPropertiesOfType(type);
    return properties.length > 0 && properties.every((p) => envDeclaration(p) !== undefined);
  };
  const nonNullish = (type) => (type.isUnion() ? type.types : [type]).filter((t) => !(t.flags & NULLISH));
  /** Whether a value reaching `type` keeps the environment's properties. */
  const keepsEnv = (type) => {
    const members = nonNullish(type);
    return members.length > 0 && members.every(isView);
  };
  /** Whether a value of `type` is the environment, or may be. */
  const carriesEnv = (type) =>
    nonNullish(type).some((t) => isView(t) || (t.isIntersection() && t.types.some(carriesEnv)));

  /** The kind of value a property's declared type is, or null. */
  const kindOf = (declaration) => {
    const members = declaration.type ? nonNullish(checker.getTypeFromTypeNode(declaration.type)) : [];
    if (members.length === 0) return null;
    if (members.every((t) => t.flags & ts.TypeFlags.StringLike)) return "text";
    if (members.length !== 1) return null;
    const [type] = members;
    if ((type.aliasSymbol ?? type.getSymbol())?.getName() === "DurableObjectNamespace") return "namespace";
    const fetch = type.getProperty("fetch");
    if (fetch !== undefined && checker.getTypeOfSymbol(fetch).getCallSignatures().length > 0) return "service";
    return null;
  };

  const reads = new Map();
  const erasures = [];
  const declared = new Set();
  let readerFound = false;
  const inside = (file) => READ_DIRS.some((dir) => file.startsWith(`${resolve(root, dir)}/`)) && !file.includes("/__tests__/");

  for (const sourceFile of program.getSourceFiles()) {
    const file = resolve(sourceFile.fileName);
    for (const node of sourceFile.statements) if (isEnvInterface(node)) declared.add(`${file}\0${node.name.text}`);
    if (!inside(file) || sourceFile.isDeclarationFile) continue;
    const rel = relative(root, file);
    const at = (node) => `${rel}:${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`;
    const read = (symbol, node) => {
      const declaration = envDeclaration(symbol);
      if (declaration === undefined) return;
      const name = declaration.name.getText();
      const entry = reads.get(name) ?? reads.set(name, { kind: kindOf(declaration), at: [] }).get(name);
      entry.at.push(at(node));
    };
    /** Whether `node` lies in the body of `bindingNamed`, in the file that declares it. */
    const inReader = (node) => {
      if (rel !== COMPUTED_READER.file) return false;
      for (let n = node; n !== undefined; n = n.parent) {
        if (ts.isFunctionDeclaration(n) && n.name?.text === COMPUTED_READER.name) return true;
      }
      return false;
    };
    const inType = (node) => {
      for (let n = node.parent; n !== undefined; n = n.parent) if (ts.isTypeNode(n)) return true;
      return false;
    };
    const seen = new Set();

    /** Records `node` when it is the environment and reaches a type that does not keep it. */
    const erasure = (node) => {
      const parent = node.parent;
      // A read through it, and the name of a property, are not a value moving.
      if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) return;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
      if (!carriesEnv(checker.getTypeAtLocation(node))) return;
      let to;
      if ((ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) && parent.expression === node) {
        to = checker.getTypeFromTypeNode(parent.type);
      } else {
        // A destructuring reads the properties it names.
        if (ts.isVariableDeclaration(parent) && parent.initializer === node && !ts.isIdentifier(parent.name)) return;
        if (ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
          && (ts.isObjectLiteralExpression(parent.left) || ts.isArrayLiteralExpression(parent.left))) return;
        to = checker.getContextualType(node);
      }
      if (to === undefined || keepsEnv(to)) return;
      const where = at(node);
      if (seen.has(where)) return;
      seen.add(where);
      erasures.push({
        at: where,
        text: parent.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120),
        to: checker.typeToString(to, undefined, ts.TypeFormatFlags.UseFullyQualifiedType),
        allowed: inReader(node),
      });
    };

    const visit = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === COMPUTED_READER.name && rel === COMPUTED_READER.file) readerFound = true;
      if (ts.isPropertyAccessExpression(node)) read(checker.getSymbolAtLocation(node.name), node);
      else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
        read(checker.getTypeAtLocation(node.expression).getProperty(node.argumentExpression.text), node);
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
        const name = node.propertyName ?? node.name;
        if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) read(checker.getTypeAtLocation(node.parent).getProperty(name.text), node);
      }
      if (ts.isExpression(node) && !inType(node)) erasure(node);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  const missing = ENV_INTERFACES.filter(({ file, name }) => !declared.has(`${resolve(root, file)}\0${name}`)).map(({ file, name }) => `\`interface ${name}\` in ${file}`);
  if (!readerFound) missing.push(`\`function ${COMPUTED_READER.name}\` in ${COMPUTED_READER.file}`);
  if (missing.length > 0) {
    throw new Error(
      `env-reads: the program built from tsconfig.json declares no ${missing.join(", and no ")}: ` +
        "the environment's declaration and its one reader by a computed name, without which no read of it can be found",
    );
  }
  return { reads, erasures };
}
