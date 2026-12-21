#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:vault-id-source — a vault is reached by its name (ADR-0021).
//
// Each bundle's vault is the Durable Object its name names,
// `idFromName(bundleIdName)` (src/routes/vault-do-credential-store.ts), and
// under VAULT_KEK_TENANT_SCOPED its key is derived from that name (ADR-0030
// §A3). workerd gives an instance the name of the stub that woke it, when that
// stub was made by name. One woken through an id with none has none, even when
// the id is a name's, and it derives no key (`vaultKekSource`,
// src/vault-store.ts; ADR-0030 §A3, amended 2026-12-21). So the gateway's code
// makes a vault's id by its name, and never by `newUniqueId` or `idFromString`
// (cloister-93b0c2, threat-model §13.7.3).
//
// The rail reads the gateway's code (`gatewayCode`,
// lint/lib/gateway-program.mjs) with TypeScript's checker:
//
//   - The vault's namespace is the type `Env` declares its binding as
//     (VAULT_BINDING), and the class that type is an instance of is
//     `DurableObjectNamespace`, as @cloudflare/workers-types declares it.
//   - Each member of that class is classified (NAMESPACE_MEMBERS): it makes an
//     id or a stub by a name, an id with none, or neither. A member the class
//     declares and the table does not classify is refused, and so is an entry
//     the class no longer declares, so a workers-types that adds a way to make
//     an id fails here until it is read.
//   - A member is read by its name, so a read gives, from the vault's
//     namespace, its member of that name. A read that may give one that makes
//     an id with none is refused when the value it reads from may be the
//     vault's namespace. A read is a property access, an element access or a
//     destructuring, in a declaration or an assignment, called or not. Its
//     name is the one written, a key's literal type, or each name a generic
//     key's constraint admits, and a key of any other type (`string`) may be
//     any name.
//   - A value may be the vault's namespace when its type is a namespace whose
//     class may be the vault's: the vault's, one not written
//     (`DurableObjectNamespace` alone, as a namespace a declaration binds by
//     name is read), `any`, or a type the vault's class is a value of. So may
//     a value of a type the vault's namespace is a value of (a parameter's
//     structural type), of one that is the vault's namespace and more (an
//     interface that extends it, which a type guard narrows to), and of a
//     generic type whose constraint is one of these. A namespace of another
//     class is left alone, so a binding that holds another class says so in
//     its type (`DurableObjectNamespace<TrustStore>`), and lint:binding-parity
//     holds every deployment path to bind the class that type writes
//     (ADR-0090 §8, amended 2026-12-21, a second time).
//
// The rail reads the code's types. What the checker types as `any` is outside
// it: a cast to `any`, a function that returns it, and a read through
// reflection (`Reflect.get`), which is no member read. A cast to another type
// is read as the type it writes. The vault refuses to derive a tenant's key
// without a name whatever the code's shape, so what the rail cannot see fails
// at the first call that needs the vault's key, not silently.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { gatewayCode } from "./lib/gateway-program.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where the vault's namespace is declared: the binding `Env` (src/types.ts) holds it in. */
export const VAULT_BINDING = Object.freeze({ file: "src/types.ts", interface: "Env", property: "VAULT_STORE" });

/**
 * What each member of `DurableObjectNamespace` makes: an id or a stub by a
 * name ("named"), an id with none ("nameless"), or neither, as `get` reaches
 * what an id names and `jurisdiction` is a namespace whose ids its own members
 * make.
 */
export const NAMESPACE_MEMBERS = Object.freeze({
  idFromName: "named",
  getByName: "named",
  newUniqueId: "nameless",
  idFromString: "nameless",
  get: "neither",
  jurisdiction: "neither",
});

/**
 * Every use of a member that makes a nameless id on what may be the vault's
 * namespace, in the gateway's code at `root`.
 *
 * @param {string} [root]
 * @returns {{ violations: { at: string, text: string }[], problems: string[], unread: string[], files: number }}
 *   `problems` are what keeps the rail from reading: an anchor it cannot find,
 *   and a member it has not classified. `files` is how many files it read.
 */
export function collectVaultIdSources(root = REPO_ROOT) {
  const { checker, files, unread } = gatewayCode(root);
  const problems = [];

  const declared = files.find(({ rel }) => rel === VAULT_BINDING.file);
  const envDeclaration = declared?.sourceFile.statements.find(
    (node) => ts.isInterfaceDeclaration(node) && node.name.text === VAULT_BINDING.interface,
  );
  const binding = envDeclaration && checker.getTypeAtLocation(envDeclaration.name).getProperty(VAULT_BINDING.property);
  const vaultNamespace = binding && checker.getNonNullableType(checker.getTypeOfSymbol(binding));
  const namespaceClass = vaultNamespace?.getSymbol();
  const classDeclaration = namespaceClass?.declarations?.find((d) => ts.isClassDeclaration(d));
  if (classDeclaration === undefined || checker.getTypeArguments(vaultNamespace).length !== 1) {
    problems.push(
      `${VAULT_BINDING.file}: \`${VAULT_BINDING.interface}.${VAULT_BINDING.property}\` is the vault's binding, and the rail reads it as ` +
        "a Durable Object namespace of the vault's class, `DurableObjectNamespace<CredentialVault>`; it found " +
        (vaultNamespace ? `\`${checker.typeToString(vaultNamespace)}\`` : "no such property"),
    );
    return { violations: [], problems, unread, files: files.length };
  }

  const members = checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(namespaceClass)).map((member) => member.getName());
  for (const name of members) {
    if (!Object.hasOwn(NAMESPACE_MEMBERS, name)) {
      problems.push(
        `\`${namespaceClass.getName()}\` declares \`${name}\`, which NAMESPACE_MEMBERS does not classify: ` +
          "say whether it makes an id or a stub by a name, an id with none, or neither",
      );
    }
  }
  for (const name of Object.keys(NAMESPACE_MEMBERS)) {
    if (!members.includes(name)) {
      problems.push(`NAMESPACE_MEMBERS classifies \`${name}\`, which \`${namespaceClass.getName()}\` no longer declares`);
    }
  }

  /** The names of the vault's namespace's members that make a nameless id. */
  const nameless = new Set(members.filter((name) => Object.hasOwn(NAMESPACE_MEMBERS, name) && NAMESPACE_MEMBERS[name] === "nameless"));
  /** Whether a read by one of `names` may give one of them; `null` is a read by a name that may be any. */
  const readsNameless = (names) => names === null || names.some((name) => nameless.has(name));

  /** What a generic type admits: its constraint, or `undefined` for one that admits anything. */
  const constraintOf = (type) => {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint === undefined || constraint === type ? undefined : constraint;
  };
  const [vaultClass] = checker.getTypeArguments(vaultNamespace);
  /**
   * Whether a namespace whose class is `type` may be the vault's: its class
   * is not written (`undefined`, the parameter's default), is `any` or
   * `unknown`, is generic with a constraint that admits the vault's, or is a
   * type the vault's class is a value of. The parameter is invariant to the
   * checker, so the namespaces are not compared whole.
   */
  const classMayBeVault = (type) => {
    if (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
    if (type.flags & ts.TypeFlags.Instantiable) {
      const constraint = constraintOf(type);
      return constraint === undefined || classMayBeVault(constraint);
    }
    if (type.isUnion()) return type.types.some(classMayBeVault);
    return checker.isTypeAssignableTo(vaultClass, type);
  };
  const isNamespace = (type) => type.getSymbol() === namespaceClass;
  /** Whether a value of `type` may be the vault's namespace. */
  const mayBeVault = (type) => {
    // A value the checker cannot type is outside what this reads, and `never` is no value.
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) return false;
    if (type.flags & ts.TypeFlags.Instantiable) {
      const constraint = constraintOf(type);
      return constraint === undefined || mayBeVault(constraint);
    }
    if (type.isUnion()) return type.types.some(mayBeVault);
    if (isNamespace(type)) return classMayBeVault(checker.getTypeArguments(type)[0]);
    // An intersection with the class: the namespaces it holds.
    if (type.isIntersection() && type.types.some(isNamespace)) return type.types.filter(isNamespace).some(mayBeVault);
    // Any other type: one the vault's namespace is a value of, or one that is
    // the vault's namespace and more.
    return checker.isTypeAssignableTo(vaultNamespace, type) || checker.isTypeAssignableTo(type, vaultNamespace);
  };
  /**
   * The names a key of `type` may be: a string or number literal's value, each
   * member's of a union, and a generic key's constraint's. A symbol or a number
   * names no member a name does. `null` is any name: a key of any other type
   * (`string`, a template literal) may be.
   */
  const keyNames = (type) => {
    if (type.isUnion()) {
      const each = type.types.map(keyNames);
      return each.includes(null) ? null : each.flat();
    }
    if (type.isStringLiteral() || type.isNumberLiteral()) return [String(type.value)];
    if (type.flags & (ts.TypeFlags.ESSymbolLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Never)) return [];
    if (type.flags & ts.TypeFlags.Instantiable) {
      const constraint = constraintOf(type);
      return constraint === undefined ? null : keyNames(constraint);
    }
    return null;
  };
  /** The names a property name gives: the one written, or a computed one's key names. */
  const namesOf = (name) => (ts.isComputedPropertyName(name) ? keyNames(checker.getTypeAtLocation(name.expression)) : [name.text]);

  /** Whether the object literal `node` is a destructuring assignment's target, or lies in one. */
  const assignedTo = (node) => {
    const parent = node.parent;
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === node;
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === node;
    if (ts.isPropertyAssignment(parent) && parent.initializer === node) return assignedTo(parent.parent);
    if (ts.isShorthandPropertyAssignment(parent) || ts.isSpreadAssignment(parent)) return assignedTo(parent.parent);
    if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) return assignedTo(parent);
    return false;
  };

  const violations = [];
  for (const { rel, sourceFile } of files) {
    const report = (node) => {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      violations.push({ at: `${rel}:${line}`, text: node.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120) });
    };
    /** Reports `node` when it reads, by one of `names`, a member that makes a nameless id from a value of `type` that may be the vault's namespace. */
    const read = (node, type, names) => {
      if (readsNameless(names) && mayBeVault(checker.getNonNullableType(type))) report(node);
    };
    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node)) {
        read(node, checker.getTypeAtLocation(node.expression), [node.name.text]);
      } else if (ts.isElementAccessExpression(node)) {
        read(node, checker.getTypeAtLocation(node.expression), keyNames(checker.getTypeAtLocation(node.argumentExpression)));
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
        read(node, checker.getTypeAtLocation(node.parent), namesOf(node.propertyName ?? node.name));
      } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && assignedTo(node.parent)) {
        read(node, checker.getTypeOfAssignmentPattern(node.parent), namesOf(node.name));
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { violations, problems, unread, files: files.length };
}

if (startedAsScript(import.meta)) {
  let found;
  try {
    found = collectVaultIdSources();
  } catch (error) {
    console.error(`lint-vault-id-source: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  const { violations, problems, unread, files } = found;
  if (violations.length > 0 || problems.length > 0 || unread.length > 0) {
    console.error("\n✗ lint-vault-id-source\n");
    for (const problem of problems) console.error(`  ${problem}`);
    for (const rel of unread) console.error(`  ${rel}: a script of the gateway's code that its program does not hold, so the rail cannot read it`);
    for (const { at, text } of violations) console.error(`  ${at}: ${text}`);
    if (violations.length > 0) {
      console.error("");
      console.error("A vault is reached by its name, idFromName(bundleIdName) or getByName (ADR-0021). workerd gives an");
      console.error("instance woken through an id from newUniqueId or idFromString no name, and under VAULT_KEK_TENANT_SCOPED");
      console.error("a vault with no name derives no key (ADR-0030 §A3, amended 2026-12-21; cloister-93b0c2).");
    }
    console.error("");
    process.exit(1);
  }
  console.log(`lint-vault-id-source: OK — every vault id in the gateway's code is made by name (${files} file(s) read).`);
}
