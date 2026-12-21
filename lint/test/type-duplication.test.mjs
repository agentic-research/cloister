// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cluster-types.ts must not DIVERGE from cluster.zod.ts (cloister-204ac9).
//
// Both mirror the same schema — `manifest/cluster.capnp`. One is generated
// (`src/generated/cluster.zod.ts`), one is hand-written
// (`src/manifest/cluster-types.ts`), and most of the schema's types are
// declared in both.
//
// ── Why the duplication cannot simply be deleted ──────────────────────────
//
// The obvious fix is to re-export the generated types and delete the hand
// copies. schema-bridge carries a field's `$Traits.doc` line into the
// generated file, but none of the schema's `#` comments, which say why a
// field is as it is. capnp's schema.capnp declares `docComment` on nodes and
// members, and `capnp compile` fills it in, so the comments reach
// schema-bridge, and its emitters drop them.
//
// So the hand file is the only TypeScript that says why. Deleting it would
// trade a duplication problem for a documentation loss. Filed upstream as
// ley-line-open-d554a0; when that lands, consolidation becomes safe and this
// rail can be replaced by re-exports.
//
// ── Why this is a divergence rail, not a duplication ban ──────────────────
//
// Until then the real risk is not that two files say the same thing — it is
// that they STOP saying the same thing, silently. So the rail asserts
// agreement rather than forbidding a duplication we cannot yet remove.
//
// ── What it reads ─────────────────────────────────────────────────────────
//
// TypeScript's checker reads both files, with the options the gate's tsc
// reads them with, and the test walks each file's `Cluster`: every field it
// holds, at every depth, written as the path to it
// (`Cluster.gateway.harnessTargets[].name`). The two sets of paths are
// equal. The walk pairs types by where a Cluster holds them, not by
// name, so it compares the types the two files name differently: the hand
// file's `McpToolSpec`, `VaultProxyServiceConfig`, `HarnessTargetConfig` and
// `SkillDeclarationConfig` are the schema's `McpTool`, `VaultProxyService`,
// `HarnessTarget` and `SkillDeclaration`. A comparison of the types each file
// names alike read none of those four, so a field the schema added to one
// failed nothing.
//
// ── Field names here, types where TypeScript reads them ───────────────────
//
// This test reads field names, so it cannot see a type: a union member one
// side lacks, or a field one side makes optional or writable.
// src/manifest/bundle-drift-guard.ts holds the types, where `task lint`'s tsc
// evaluates them: a Bundle is the same type in both files, and every Cluster
// the schema parses is one the hand types describe.
//
// ── On the naming ─────────────────────────────────────────────────────────
//
// The `*Spec` / `*Config` suffixes are not accidental renames to be
// reconciled. cloister has TWO capnp schemas and BOTH declare `struct McpTool`
// and `struct VaultProxyService` (manifest/cluster.capnp and
// manifest/cloister.capnp). `src/manifest/types.ts` mirrors
// manifest/cloister.capnp and also declares `McpToolSpec`. The suffix
// disambiguates two schemas that reuse struct names; renaming to match the
// generated side would reintroduce the collision it avoids.

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HAND = resolve(ROOT, "src/manifest/cluster-types.ts");
const GEN = resolve(ROOT, "src/generated/cluster.zod.ts");

/**
 * The two files, read by TypeScript's checker with the compiler options of
 * `tsconfig.json`, the gate's tsc's. Each file is the map of what it exports,
 * by name. Read once for both tests.
 */
let read;
const readTypes = () => (read ??= readProgram());

function readProgram() {
  const configPath = resolve(ROOT, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT, undefined, configPath);
  const program = ts.createProgram({ rootNames: [HAND, GEN], options: { ...parsed.options, noEmit: true } });
  const checker = program.getTypeChecker();
  const exportsOf = (file) => {
    const module = checker.getSymbolAtLocation(program.getSourceFile(file));
    return new Map(checker.getExportsOfModule(module).map((symbol) => [symbol.name, symbol]));
  };
  return { checker, hand: exportsOf(HAND), gen: exportsOf(GEN) };
}

/** Whether `type` is one the two files declare: an interface, an alias or a literal written in one of them. */
function declaredHere(type) {
  const declarations = (type.aliasSymbol ?? type.getSymbol())?.declarations ?? [];
  return (
    declarations.length > 0 &&
    declarations.every((d) => [HAND, GEN].includes(resolve(d.getSourceFile().fileName)))
  );
}

/**
 * Every field `type` holds, at every depth, added to `paths` as the path to
 * it from `path`: a property is `.name`, an array's element `[]`, a record's
 * value `{}`, and a union holds what each of its members holds. The walk
 * enters each type the two files declare, adding it to `entered`, and stops
 * at any other (a string, a literal) and at a type it is already inside.
 */
function fieldPaths(checker, type, path, paths, entered, inside = new Set()) {
  if (type.isUnion()) {
    for (const member of type.types) fieldPaths(checker, member, path, paths, entered, inside);
    return;
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    for (const element of checker.getTypeArguments(type)) {
      fieldPaths(checker, element, `${path}[]`, paths, entered, inside);
    }
    return;
  }
  if (!(type.flags & ts.TypeFlags.Object) || !declaredHere(type) || inside.has(type)) return;
  entered.add(type);
  const within = new Set(inside).add(type);
  for (const index of checker.getIndexInfosOfType(type)) {
    fieldPaths(checker, index.type, `${path}{}`, paths, entered, within);
  }
  for (const property of checker.getPropertiesOfType(type)) {
    const at = `${path}.${property.name}`;
    paths.add(at);
    fieldPaths(checker, checker.getTypeOfSymbol(property), at, paths, entered, within);
  }
}

/** The object types `symbol` declares: an interface's, or each object member of an alias's union. */
function objectTypes(checker, symbol) {
  if (!(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias))) return [];
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  return (type.isUnion() ? type.types : [type]).filter((t) => t.flags & ts.TypeFlags.Object);
}

test("hand-maintained and generated cluster types do not diverge", () => {
  const { checker, hand, gen } = readTypes();
  const entered = new Set();
  const walk = (exports) => {
    const paths = new Set();
    fieldPaths(checker, checker.getDeclaredTypeOfSymbol(exports.get("Cluster")), "Cluster", paths, entered);
    return paths;
  };
  const handPaths = walk(hand);
  const genPaths = walk(gen);

  // Non-vacuity. The walk enters every object type the hand file declares, so
  // none of them escapes the comparison: a walk that stopped short, or a hand
  // type no Cluster holds, fails here.
  const unread = [...hand.values()]
    .filter((symbol) => objectTypes(checker, symbol).some((t) => !entered.has(t)))
    .map((symbol) => symbol.name);
  assert.deepEqual(
    unread,
    [],
    `the walk from Cluster does not reach ${unread.join(", ")} in src/manifest/cluster-types.ts, ` +
      `so nothing compares it with the schema. A type there mirrors one the schema's Cluster holds.`,
  );

  const onlyHand = [...handPaths].filter((p) => !genPaths.has(p)).sort();
  const onlyGen = [...genPaths].filter((p) => !handPaths.has(p)).sort();
  assert.deepEqual(
    { onlyHand, onlyGen },
    { onlyHand: [], onlyGen: [] },
    `the hand types and the schema's hold different fields (onlyHand: in ` +
      `src/manifest/cluster-types.ts alone; onlyGen: in the generated projection alone). The ` +
      `hand file mirrors manifest/cluster.capnp by hand; update it to match the generated ` +
      `projection, or (better) wait for ley-line-open-d554a0 and re-export instead of mirroring.`,
  );
});

test("cluster-types.ts still owns what the projection cannot express", () => {
  // Guards over-correction. `validateCluster` is a runtime check capnp cannot
  // state (no cross-field validation in the schema language), so this module
  // must keep existing. The goal is to stop it MIRRORING types, not delete it.
  const { hand } = readTypes();
  const validate = hand.get("validateCluster");
  assert.ok(validate && validate.flags & ts.SymbolFlags.Function, "cluster-types.ts exports a function validateCluster");
});
