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
// does not know.
//
// The names it reads are the declaration's: a field of the declaration's types
// (src/manifest/types.ts), or of an interface one of them extends, that holds
// one is typed `BindingName<K, P>` (src/core-env.ts), `K` the kind the code
// reads it as and `P` the deployment paths that bind it. To TypeScript that is
// `string`, so the checker does not keep a name from coming from anywhere
// else, and this reads each place one moves instead. A value given to a
// parameter of that type is a field of it, or a parameter of it of a function,
// method or constructor, whose own callers are read the same way, or a
// `readonly` field its class's constructor sets once from such a parameter (a
// parameter property written out, which Node does not strip); a name a
// configuration value gives (`ConfiguredName`) is admitted where
// CONFIGURED_READS lists, and nowhere else; and a field of it is never set in
// the code, so only the declaration the gateway reads gives one.
// `declaredNames` then reads a declaration as the gateway's type, `Gateway`,
// for the names those fields give. A field typed `BindingName<K, P> | ""` may
// be left out: its reader takes no name as the binding unset, as it takes an
// empty value.
//
// A Durable Object namespace's type may write its class,
// `DurableObjectNamespace<TrustStore>`, which types the stubs it makes by that
// class, and lint:vault-id-source reads a namespace of another class than the
// vault's as no way to the vault. So a read of a namespace carries the class
// its type writes, followed to the class's declaration, and `exportedClass`
// follows the name a module exports a class under to that declaration, so
// lint:binding-parity holds each deployment path to the class the code types
// (ADR-0090 §8, amended 2026-12-21, a second time).

import { relative, resolve, sep } from "node:path";

import ts from "typescript";

import { gatewayProgram, isGatewayPath } from "./gateway-program.mjs";

/** The interfaces the environment is, by file and name. */
export const ENV_INTERFACES = Object.freeze([
  Object.freeze({ file: "src/core-env.ts", name: "CoreEnv" }),
  Object.freeze({ file: "src/types.ts", name: "Env" }),
]);

/** The function that reads a binding by a computed name: the one erasure. */
export const COMPUTED_READER = Object.freeze({ file: "src/core-env.ts", name: "bindingNamed" });

/** The types a binding's name is written as: one the declaration gives, and one a configuration value gives. */
export const NAME_TYPES = Object.freeze({ file: "src/core-env.ts", declared: "BindingName", configured: "ConfiguredName" });

/** The type the gateway reads its declaration, gateway/gateway.json, as (`readGatewayDeclaration`, src/manifest/declaration.ts). */
export const DECLARATION_TYPE = Object.freeze({ file: "src/manifest/types.ts", name: "Gateway" });

/**
 * The files where a name a configuration value gives may be read: the vault's
 * key source, whose env:// spec names the variable it reads (ADR-0090 §8,
 * amended 2026-12-09). The list only shrinks: an entry where no such name is
 * read is refused (lint/test/binding-parity.test.mjs).
 */
export const CONFIGURED_READS = Object.freeze(["src/vault-store.ts"]);

const NULLISH = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const NOT_A_VIEW = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive | ts.TypeFlags.Never;

/** What `envReads` found for each checkout, by its resolved path: one program per checkout and process. */
const found = new Map();

/**
 * Every read of the environment in the gateway's code, every erasure, and
 * where a binding's name moves.
 *
 * @param {string} root the checkout, whose tsconfig.json builds the program
 * @returns {{
 *   reads: Map<string, { kind: "text" | "namespace" | "service" | null, class: DeclaredClass | null, at: string[] }>,
 *   erasures: { at: string, text: string, to: string, allowed: boolean }[],
 *   names: { at: string, text: string, problem: string }[],
 *   configured: string[],
 *   declaredNames: (value: unknown, file: string) => DeclaredName[],
 *   exportedClass: (entry: string, name: string) => { class: DeclaredClass } | { problem: string },
 * }} `kind` is the kind of value the property's declared type is: "text", a
 *   string; "namespace", a Durable Object namespace; "service", a value that
 *   answers `fetch`; or null, a type that is none of them. `class` is the
 *   class a namespace's type writes (`DurableObjectNamespace<TrustStore>`), or
 *   null where it writes none, the type parameter's default; a type it writes
 *   that is no one class (a union, an interface) is given as written, with a
 *   null `id`. `at` is `file:line`.
 *   An erasure is `allowed` inside `bindingNamed` alone. `names` are the places
 *   a binding's name comes from somewhere other than the declaration, and
 *   `configured` the reads of a name a configuration value gives, each in a
 *   file CONFIGURED_READS lists. `exportedClass(entry, name)` is the class
 *   the module `entry`, a path in the checkout, exports as `name`, followed
 *   through each re-export to its declaration, or why there is none: the
 *   program holds no module of that path, it exports nothing of that name, or
 *   what it exports is no class.
 *
 * @typedef {{ name: string, at: string | null, id: string | null }} DeclaredClass
 *   a class: its name; where it is declared, `file:line`; and an id no other
 *   declaration has, so two classes are one only when their ids are
 *
 * @typedef {{ name: string, kind: string, paths: string[], leftOut: boolean, at: string, field: string }} DeclaredName
 *   one field of type `BindingName` in a declaration: the name it gives, empty
 *   when the declaration leaves it out; the kind the code reads it as; the
 *   deployment paths that bind it; whether its type admits leaving it out
 *   (`| ""`); where it is in the declaration; and the field, as `Type.field`
 */
export function envReads(root) {
  const key = resolve(root);
  if (!found.has(key)) found.set(key, readProgram(key));
  return found.get(key);
}

function readProgram(root) {
  const { program, checker } = gatewayProgram(root);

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

  /** A class, as `DeclaredClass` names it, by its symbol and its declaration. */
  const describeClass = (symbol, declaration) => {
    const sourceFile = declaration.getSourceFile();
    const file = relative(root, resolve(sourceFile.fileName)).split(sep).join("/");
    const start = declaration.getStart(sourceFile);
    return { name: symbol.getName(), at: `${file}:${sourceFile.getLineAndCharacterOfPosition(start).line + 1}`, id: `${file}@${start}` };
  };

  /**
   * The class the type of `declaration`, a Durable Object namespace, writes as
   * its argument, or null where it writes none: the type parameter's default,
   * `undefined`. An argument that is not one class's instance type is given as
   * written, with no declaration.
   */
  const classOf = (declaration) => {
    const [type] = nonNullish(checker.getTypeFromTypeNode(declaration.type));
    const written = type.aliasSymbol !== undefined
      ? type.aliasTypeArguments?.[0]
      : type.flags & ts.TypeFlags.Object && type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type)[0] : undefined;
    if (written === undefined || written.flags & ts.TypeFlags.Undefined) return null;
    const symbol = written.getSymbol();
    const declared = symbol?.declarations?.find((d) => ts.isClassDeclaration(d));
    if (declared !== undefined && checker.getDeclaredTypeOfSymbol(symbol) === written) return describeClass(symbol, declared);
    return { name: checker.typeToString(written), at: null, id: null };
  };

  /** The class the module `entry` exports as `name`, followed through each re-export to its declaration, or why there is none. */
  const exportedClass = (entry, name) => {
    const sourceFile = program.getSourceFile(resolve(root, entry));
    if (sourceFile === undefined) return { problem: `${entry} is no module of the program tsconfig.json builds` };
    const module = checker.getSymbolAtLocation(sourceFile);
    const exported = module === undefined ? undefined : checker.getExportsOfModule(module).find((symbol) => symbol.getName() === name);
    if (exported === undefined) return { problem: `${entry} exports nothing named ${name}` };
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    const declaration = symbol.declarations?.find((d) => ts.isClassDeclaration(d));
    if (declaration === undefined) return { problem: `${entry} exports ${name}, which is no class` };
    return { class: describeClass(symbol, declaration) };
  };

  // ── A binding's name: the two types it is written as, and the declaration's ──

  /** Each of NAME_TYPES' aliases, by its symbol, and the declaration's type. */
  const aliases = new Map();
  let gatewayType;
  for (const sourceFile of program.getSourceFiles()) {
    const rel = relative(root, resolve(sourceFile.fileName));
    for (const node of sourceFile.statements) {
      if (rel === NAME_TYPES.file && ts.isTypeAliasDeclaration(node)) {
        if (node.name.text === NAME_TYPES.declared) aliases.set(checker.getSymbolAtLocation(node.name), { which: "declared", node });
        if (node.name.text === NAME_TYPES.configured) aliases.set(checker.getSymbolAtLocation(node.name), { which: "configured", node });
      }
      if (rel === DECLARATION_TYPE.file && ts.isInterfaceDeclaration(node) && node.name.text === DECLARATION_TYPE.name) {
        gatewayType = checker.getTypeAtLocation(node.name);
      }
    }
  }

  /** The string literals `type` is, or one of: the values a type argument of `BindingName` names. */
  const literals = (type, where) => {
    const values = (type.isUnion() ? type.types : [type]).map((t) => (t.isStringLiteral() ? t.value : null));
    if (values.includes(null)) throw new Error(`env-reads: ${where} names a ${NAME_TYPES.declared} by ${checker.typeToString(type)}, which is not a string literal or a union of them`);
    return values;
  };

  /** Whether the type node `m` is the empty string's literal type, `""`. */
  const isEmptyLiteral = (m) => ts.isLiteralTypeNode(m) && ts.isStringLiteral(m.literal) && m.literal.text === "";

  /**
   * What the type `node` writes of a binding's name, or undefined: which of
   * NAME_TYPES' aliases it is (alone, or beside undefined or `""`), and, for
   * `BindingName`, the kinds and paths its arguments name, or their defaults,
   * and whether `""` beside it admits leaving the name out.
   */
  const nameTypeOf = (node) => {
    if (node === undefined) return undefined;
    const all = ts.isUnionTypeNode(node) ? node.types : [node];
    const members = all.filter((m) => m.kind !== ts.SyntaxKind.UndefinedKeyword && !isEmptyLiteral(m));
    if (members.length !== 1 || !ts.isTypeReferenceNode(members[0])) return undefined;
    const [ref] = members;
    let symbol = checker.getSymbolAtLocation(ref.typeName);
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const alias = aliases.get(symbol);
    if (alias === undefined) return undefined;
    if (alias.which === "configured") return { which: "configured" };
    const parameters = alias.node.typeParameters ?? [];
    const where = `${relative(root, resolve(ref.getSourceFile().fileName))}:${ref.getSourceFile().getLineAndCharacterOfPosition(ref.getStart()).line + 1}`;
    const valuesAt = (i) => literals(checker.getTypeFromTypeNode(ref.typeArguments?.[i] ?? parameters[i].default), where);
    return { which: "declared", kinds: valuesAt(0), paths: valuesAt(1), leftOut: all.some(isEmptyLiteral) };
  };

  /**
   * The object types that write the declaration's fields, as `Gateway` reaches
   * them, by the node that declares each. A field one of them inherits is
   * written in the interface it extends.
   */
  const declarationTypes = new Set();
  const reach = (type, seen) => {
    for (const t of type.isUnion() || type.isIntersection() ? type.types : [type]) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (checker.isArrayType(t) || checker.isTupleType(t)) {
        for (const argument of checker.getTypeArguments(t)) reach(argument, seen);
        continue;
      }
      if (!(t.flags & ts.TypeFlags.Object)) continue;
      for (const property of checker.getPropertiesOfType(t)) {
        for (const d of property.declarations ?? []) if (ts.isPropertySignature(d)) declarationTypes.add(d.parent);
        reach(checker.getTypeOfSymbol(property), seen);
      }
    }
  };
  if (gatewayType !== undefined) reach(gatewayType, new Set());

  /** The field `symbol` is when it is one of the declaration's, of type `BindingName`, with what the type names; else undefined. */
  const declaredField = (symbol) => {
    const declaration = (symbol?.declarations ?? []).find((d) => ts.isPropertySignature(d));
    if (declaration === undefined || !declarationTypes.has(declaration.parent)) return undefined;
    const type = nameTypeOf(declaration.type);
    return type?.which === "declared" ? { ...type, declaration } : undefined;
  };

  /** Whether a function of `node`'s kind has callers this reads: one that is declared, not a value made where it is passed. */
  const namedCallee = (node) => ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node);

  /**
   * The constructor parameter the class field `symbol` holds, or undefined:
   * a `readonly` field with no initializer, which its class's constructor
   * sets once, from one of its own parameters. That is a parameter property
   * written out, which Node does not strip, so it is read as one: the field
   * holds the parameter's value, whose callers are read where they call.
   */
  const heldParameter = (symbol) => {
    const field = (symbol?.declarations ?? []).find((d) => ts.isPropertyDeclaration(d));
    if (field === undefined || field.initializer !== undefined) return undefined;
    if (!(field.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)) return undefined;
    const constructor = field.parent.members.find((m) => ts.isConstructorDeclaration(m) && m.body !== undefined);
    if (constructor === undefined) return undefined;
    const sets = [];
    const visit = (node) => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)
        && node.left.expression.kind === ts.SyntaxKind.ThisKeyword && checker.getSymbolAtLocation(node.left.name) === symbol) sets.push(node.right);
      ts.forEachChild(node, visit);
    };
    visit(constructor.body);
    if (sets.length !== 1) return undefined;
    let value = sets[0];
    while (ts.isParenthesizedExpression(value)) value = value.expression;
    if (!ts.isIdentifier(value)) return undefined;
    const parameter = (checker.getSymbolAtLocation(value)?.declarations ?? []).find((d) => ts.isParameter(d));
    return parameter?.parent === constructor ? parameter : undefined;
  };

  /**
   * Why the value `argument` is not a name the declaration gives, of one of
   * `kinds`, or "configured" when it is a name a configuration value gives,
   * or undefined when it is a field or a parameter of type `BindingName`.
   */
  const custody = (argument, kinds, rel) => {
    let node = argument;
    while (ts.isParenthesizedExpression(node)) node = node.expression;
    const symbol = ts.isPropertyAccessExpression(node)
      ? checker.getSymbolAtLocation(node.name)
      : ts.isIdentifier(node) ? checker.getSymbolAtLocation(node) : undefined;
    const field = declaredField(symbol);
    const parameter = (symbol?.declarations ?? []).find((d) => ts.isParameter(d)) ?? heldParameter(symbol);
    const type = field ?? (parameter !== undefined ? nameTypeOf(parameter.type) : undefined);
    if (type?.which === "configured") {
      return CONFIGURED_READS.includes(rel) ? "configured"
        : `is a name a configuration value gives (${NAME_TYPES.configured}), read in a file CONFIGURED_READS does not list`;
    }
    if (type === undefined || (field === undefined && !namedCallee(parameter.parent))) {
      return `is not a field of the declaration's types of type ${NAME_TYPES.declared}, a parameter of that type of a declared function, ` +
        `method or constructor, or a readonly field its constructor sets once from such a parameter, so no declaration gives the name it reads`;
    }
    const others = type.kinds.filter((k) => !kinds.includes(k));
    return others.length === 0 ? undefined : `names a binding read as ${others.join(" or ")}, and is given to a parameter that reads ${kinds.join(" or ")}`;
  };

  /**
   * Every field of type `BindingName` in `value`, a declaration read as the
   * gateway's type: the name each gives, or the empty name for one `value`
   * leaves out (a declaration written in its minimal form leaves out every
   * empty field). A member of a union is the one that declares every key the
   * value has. Throws, naming `file` and the place, for a part of `value` the
   * type does not declare, and for a field whose type names more than one
   * kind, since a path binds a name as one.
   *
   * @returns {DeclaredName[]}
   */
  const declaredNames = (value, file) => {
    const out = [];
    const walk = (v, type, path) => {
      if (v === null || v === undefined || typeof v !== "object") return;
      const members = type.isUnion() ? type.types : [type];
      if (Array.isArray(v)) {
        const lists = members.filter((t) => checker.isArrayType(t));
        if (lists.length !== 1) throw new Error(`${file}: ${path} is a list, and ${checker.typeToString(type)}, the type it is read as, is not one`);
        const [element] = checker.getTypeArguments(lists[0]);
        v.forEach((item, i) => walk(item, element, `${path}[${i}]`));
        return;
      }
      const keys = Object.keys(v);
      const objects = members.filter((t) => t.flags & ts.TypeFlags.Object && !checker.isArrayType(t) && keys.every((k) => t.getProperty(k) !== undefined));
      if (objects.length !== 1) {
        throw new Error(
          `${file}: ${path === "" ? "the declaration" : path} has the keys ${keys.join(", ")}, and ${objects.length === 0 ? "no" : "more than one"} ` +
            `member of ${checker.typeToString(type)}, the type it is read as, declares them all`,
        );
      }
      for (const property of checker.getPropertiesOfType(objects[0])) {
        const key = property.getName();
        const at = path === "" ? key : `${path}.${key}`;
        const field = declaredField(property);
        if (field === undefined) {
          if (Object.hasOwn(v, key)) walk(v[key], checker.getTypeOfSymbol(property), at);
          continue;
        }
        if (field.kinds.length !== 1) throw new Error(`env-reads: ${field.declaration.parent.name?.text}.${key} is a binding's name read as ${field.kinds.join(" or ")}, and a path binds a name as one kind`);
        const given = Object.hasOwn(v, key) ? v[key] : "";
        if (typeof given !== "string") throw new Error(`${file}: ${at} is a binding's name, and is not a string`);
        out.push({ name: given, kind: field.kinds[0], paths: field.paths, leftOut: field.leftOut, at, field: `${field.declaration.parent.name?.text}.${key}` });
      }
    };
    walk(value, gatewayType, "");
    return out;
  };

  const reads = new Map();
  const erasures = [];
  const names = [];
  const configured = [];
  const declared = new Set();
  let readerFound = false;

  for (const sourceFile of program.getSourceFiles()) {
    const file = resolve(sourceFile.fileName);
    for (const node of sourceFile.statements) if (isEnvInterface(node)) declared.add(`${file}\0${node.name.text}`);
    const rel = relative(root, file);
    if (!isGatewayPath(rel.split(sep).join("/")) || sourceFile.isDeclarationFile) continue;
    const at = (node) => `${rel}:${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`;
    const read = (symbol, node) => {
      const declaration = envDeclaration(symbol);
      if (declaration === undefined) return;
      const name = declaration.name.getText();
      if (!reads.has(name)) {
        const kind = kindOf(declaration);
        reads.set(name, { kind, class: kind === "namespace" ? classOf(declaration) : null, at: [] });
      }
      reads.get(name).at.push(at(node));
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
    const text = (node) => node.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120);

    /** Records each value `node`, a call, gives a parameter of type `BindingName`, that no declaration gives. */
    const nameArguments = (node) => {
      const callee = checker.getResolvedSignature(node)?.declaration;
      if (callee === undefined || ts.isJSDocSignature(callee)) return;
      callee.parameters.forEach((parameter, i) => {
        const type = nameTypeOf(parameter.type);
        const argument = node.arguments?.[i];
        if (type?.which !== "declared" || parameter.dotDotDotToken || argument === undefined) return;
        const problem = custody(argument, type.kinds, rel);
        if (problem === "configured") configured.push(at(argument));
        else if (problem !== undefined) names.push({ at: at(argument), text: text(argument), problem: `\`${text(argument)}\`, given to \`${parameter.name.getText()}\`, ${problem}` });
      });
    };

    /** Records `node` when it sets a field of the declaration's of type `BindingName`, which only the declaration the gateway reads may. */
    const nameSet = (node) => {
      let fields = [];
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent)
        && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name))) {
        const contextual = checker.getContextualType(node.parent);
        const members = contextual === undefined ? [] : contextual.isUnion() ? contextual.types : [contextual];
        fields = members.map((t) => declaredField(t.getProperty(node.name.text))).filter((f) => f !== undefined);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
        fields = [declaredField(checker.getSymbolAtLocation(node.left.name))].filter((f) => f !== undefined);
      }
      if (fields.length > 0) {
        names.push({
          at: at(node),
          text: text(node),
          problem: `\`${text(node)}\` sets ${fields[0].declaration.parent.name?.text}.${fields[0].declaration.name.getText()}, a binding's name: ` +
            `only the declaration the gateway reads gives one, so the rail can hold it to each path that binds it`,
        });
      }
    };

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
        text: text(parent),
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
      if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && !inType(node)) nameArguments(node);
      nameSet(node);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  const missing = ENV_INTERFACES.filter(({ file, name }) => !declared.has(`${resolve(root, file)}\0${name}`)).map(({ file, name }) => `\`interface ${name}\` in ${file}`);
  if (!readerFound) missing.push(`\`function ${COMPUTED_READER.name}\` in ${COMPUTED_READER.file}`);
  for (const which of ["declared", "configured"]) {
    if (![...aliases.values()].some((a) => a.which === which)) missing.push(`\`type ${NAME_TYPES[which]}\` in ${NAME_TYPES.file}`);
  }
  if (gatewayType === undefined) missing.push(`\`interface ${DECLARATION_TYPE.name}\` in ${DECLARATION_TYPE.file}`);
  if (missing.length > 0) {
    throw new Error(
      `env-reads: the program built from tsconfig.json declares no ${missing.join(", and no ")}: ` +
        "the environment's declaration, its one reader by a name the code does not know, the types such a name is written as, " +
        "and the declaration's, without which no read of it can be found",
    );
  }
  return { reads, erasures, names, configured, declaredNames, exportedClass };
}
