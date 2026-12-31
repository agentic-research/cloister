// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The types of a gateway's declaration are the ones generated from the schemas
// in manifest/. The files below add by hand only what a Cap'n Proto schema has
// no way to say:
//
//   - which fields name a binding, the kind it is read as and the deployment
//     paths that bind it (`BindingName`, src/core-env.ts);
//   - which fields the schema keeps for their ordinals alone, which no reader
//     takes a value of (`WITHHELD`, cli/lib/cluster/withheld-fields.mjs);
//   - which fields of a struct go together, where a declaration gives it in one
//     of several ways: a union of the ways, each made of the struct, which
//     leaves out what another way holds.
//
// Anything more is a copy of what the schema says, and goes stale in the copy
// first (ADR-0025, amended 2026-12-30). TypeScript holds a field written here to
// the type of the generated one it stands for, and the code to every kind of
// route and backend the schema has. What it lets by is held here.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { WITHHELD } from "../../cli/lib/cluster/withheld-fields.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The files that add to generated types, each with the file it takes as `Declared`. */
const FILES = [
  ["src/manifest/types.ts", "src/generated/cloister.zod.ts"],
  ["src/routes/vault-service.ts", "src/generated/cluster.zod.ts"],
];

/** The interfaces and the type aliases a file writes, by name. */
function writtenIn(text) {
  const file = ts.createSourceFile("types.ts", text, ts.ScriptTarget.Latest, true);
  const types = file.statements.filter((s) => ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s));
  return new Map(types.map((type) => [type.name.text, type]));
}

/** An interface's own fields, each with its type. */
const fieldsOf = (type) => new Map(type.members.map((member) => [member.name.text, member.type]));

/** A union's kinds, each an object of one key, its name: `{ mcp: McpRouteSpec }`. */
const kindsOf = (type) =>
  new Map((ts.isUnionTypeNode(type) ? [...type.types] : [type]).filter(ts.isTypeLiteralNode).flatMap((kind) => [...fieldsOf(kind)]));

/** The types a union names, each a way to give one struct, or none for a type that is no union of names. */
const waysOf = (type) => (ts.isUnionTypeNode(type) && type.types.every(ts.isTypeReferenceNode) ? type.types.map((way) => way.getText()) : []);

/** The struct an interface is made of, `Declared.<struct>` or an `Omit` of it, and what it leaves out, each as it is written. */
function madeOf(type) {
  const [base, ...more] = (type.heritageClauses ?? []).flatMap((clause) => [...clause.types]);
  if (base === undefined || more.length > 0) return null;
  const [of, without] = base.expression.getText() === "Omit" ? base.typeArguments : [base.expression];
  const [from, struct] = of.getText().split(".");
  if (from !== "Declared") return null;
  const left = without === undefined ? [] : ts.isUnionTypeNode(without) ? [...without.types] : [without];
  return { struct, leftOut: left.map((name) => (ts.isLiteralTypeNode(name) ? name.literal.text : name.getText())) };
}

/** Where `files`, each `{ text, generated }`, say by hand what a schema says, or what it does not. */
function problems(files, withheld) {
  const written = new Map(files.flatMap(({ text, generated }) => {
    const schema = writtenIn(generated);
    return [...writtenIn(text)].map(([name, type]) => [name, { type, schema }]);
  }));
  /** Whether a type names a binding, or holds a type written in these files. */
  const adds = (type) =>
    ts.isUnionTypeNode(type) ? type.types.some(adds)
      : ts.isTypeOperatorNode(type) ? adds(type.type)
        : ts.isArrayTypeNode(type) ? adds(type.elementType)
          : ts.isTypeReferenceNode(type) && (type.typeName.getText() === "BindingName" || written.has(type.typeName.getText()));
  const made = new Map([...written].map(([name, { type }]) => [name, ts.isInterfaceDeclaration(type) ? madeOf(type) : null]));
  /** Whether an interface has a field of the struct it is made of. */
  const holds = (name, field) => !made.get(name).leftOut.includes(field) || fieldsOf(written.get(name).type).has(field);
  /** The ways to give the struct `name` is made of, by each union that names it. */
  const waysBeside = (name) =>
    [...written.values()]
      .map(({ type }) => (ts.isTypeAliasDeclaration(type) ? waysOf(type.type) : []))
      .flatMap((ways) => (ways.includes(name) ? ways : []))
      .filter((way) => made.get(way)?.struct === made.get(name).struct);
  const found = [];
  for (const [name, { type, schema }] of written) {
    if (ts.isTypeAliasDeclaration(type)) {
      const ways = waysOf(type.type);
      if (ways.length > 0) {
        const structs = new Set(ways.map((way) => made.get(way)?.struct));
        if (structs.size !== 1 || structs.has(undefined)) found.push(`${name}: its types are not each a way to give one struct`);
        continue;
      }
      const kinds = kindsOf(type.type);
      if (kinds.size === 0) found.push(`${name}: written by hand. Take the generated type`);
      for (const [kind, spec] of kinds) if (!adds(spec)) found.push(`${name}.${kind}: the schema says as much. Take it out`);
      continue;
    }
    const from = made.get(name);
    if (from === null) {
      found.push(`${name}: written by hand. Make it of the generated type`);
      continue;
    }
    const declared = fieldsOf(schema.get(from.struct));
    const own = fieldsOf(type);
    for (const [field, fieldType] of own) {
      if (!declared.has(field)) found.push(`${name}.${field}: the schema has no such field, so no declaration gives it`);
      else if (!adds(fieldType)) found.push(`${name}.${field}: the schema says as much. Take it out`);
      const union = written.get(fieldType.getText())?.type;
      if (union === undefined || !ts.isTypeAliasDeclaration(union) || !declared.has(field)) continue;
      const its = kindsOf(declared.get(field));
      for (const kind of kindsOf(union.type).keys()) {
        if (!its.has(kind)) found.push(`${union.name.text}.${kind}: the schema has no such kind, so no declaration gives it`);
      }
    }
    for (const field of from.leftOut) {
      if (Object.hasOwn(withheld, `${from.struct}.${field}`) || [name, ...waysBeside(name)].some((way) => holds(way, field))) continue;
      found.push(`${name}.${field}: left out, and a declaration may give it`);
    }
  }
  return found;
}

const read = (path) => readFileSync(resolve(ROOT, path), "utf8");

test("the types of a declaration are the generated ones, and what is added to them is what a schema cannot say", () => {
  assert.deepEqual(problems(FILES.map(([hand, generated]) => ({ text: read(hand), generated: read(generated) })), WITHHELD), []);
});

test("a type written by hand, and a field or a kind that says what the schema says, or what it does not, is named", () => {
  const generated = `
    export interface Gateway { name: string; routes: readonly Route[]; old: string; }
    export interface Route { path: string; kind: | { mcp: Spec } | { health: null }; }
    export interface Spec { binding: string; mode: Mode; }
    export type Mode = "a" | "b";
  `;
  const sound = {
    Gateway: 'extends Omit<Declared.Gateway, "routes" | "old"> { routes: readonly Route[] }',
    Route: 'extends Omit<Declared.Route, "kind"> { kind: RouteKind }',
    Spec: 'extends Declared.Spec { binding: BindingName<"text"> | "" }',
  };
  const kinds = "{ mcp: Spec } | Exclude<Declared.Route[\"kind\"], { mcp: unknown }>";
  const text = (over = {}, union = kinds, more = "") =>
    `${Object.entries({ ...sound, ...over }).map(([name, made]) => `export interface ${name} ${made}`).join("\n")}
     export type RouteKind = ${union};
     ${more}`;
  const found = (...written) => problems([{ text: text(...written), generated }], { "Gateway.old": {} });

  assert.deepEqual(found(), []);
  const whole = (name) => `${name}: written by hand. Make it of the generated type`;
  assert.deepEqual(found({ Spec: '{ binding: BindingName<"text">; mode: string }' }), [whole("Spec")]);
  assert.deepEqual(found({}, kinds, "export interface More extends Spec { mode: string }"), [whole("More")]);
  assert.deepEqual(found({}, kinds, "export interface More extends Declared.Spec, Spec {}"), [whole("More")]);
  assert.deepEqual(found({}, kinds, 'export type Mode = "a" | "b";'), ["Mode: written by hand. Take the generated type"]);
  assert.deepEqual(found({ Spec: 'extends Declared.Spec { binding: BindingName<"text">; mode: "a" }' }), [
    "Spec.mode: the schema says as much. Take it out",
  ]);
  assert.deepEqual(found({ Spec: 'extends Declared.Spec { url: BindingName<"text"> }' }), [
    "Spec.url: the schema has no such field, so no declaration gives it",
  ]);
  assert.deepEqual(found({ Gateway: 'extends Omit<Declared.Gateway, "routes" | "name"> { routes: readonly Route[] }' }), [
    "Gateway.name: left out, and a declaration may give it",
  ]);
  assert.deepEqual(found({}, kinds, "export interface More extends Omit<Declared.Spec, keyof Spec> {}"), [
    "More.keyof Spec: left out, and a declaration may give it",
  ]);
  // A struct given in one of several ways: what one way leaves out, another holds.
  const ways = (one, two, union = "One | Two") => found({}, kinds, `export type Way = ${union}; export interface One ${one} export interface Two ${two}`);
  const [bound, moded] = ['extends Omit<Declared.Spec, "mode"> { binding: BindingName<"text"> }', 'extends Omit<Declared.Spec, "binding"> {}'];
  const leftOut = (field) => `${field}: left out, and a declaration may give it`;
  assert.deepEqual(ways(bound, moded), []);
  assert.deepEqual(ways(bound, 'extends Omit<Declared.Spec, "binding" | "mode"> {}'), [leftOut("One.mode"), leftOut("Two.mode")]);
  assert.deepEqual(ways(bound, moded, "One | Spec"), [leftOut("Two.binding")]);
  const oneStruct = "Way: its types are not each a way to give one struct";
  assert.deepEqual(ways(bound, 'extends Omit<Declared.Route, "path"> {}'), [oneStruct, leftOut("One.mode"), leftOut("Two.path")]);
  assert.deepEqual(ways(bound, moded, "One | Two | RouteKind"), [oneStruct]);
  assert.deepEqual(ways(bound, moded, "One | Two | Declared.Spec"), [oneStruct]);
  assert.deepEqual(found({}, `{ proxy: Spec } | ${kinds}`), ["RouteKind.proxy: the schema has no such kind, so no declaration gives it"]);
  assert.deepEqual(found({}, `{ health: null } | ${kinds}`), ["RouteKind.health: the schema says as much. Take it out"]);
});
