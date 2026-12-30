// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A gateway serves what its cluster declares, so its declaration is made of the
// cluster's own types: manifest/cloister.capnp defines `Gateway` alone, and
// imports the rest from manifest/cluster.capnp (ADR-0031, amended 2026-12-30).
// Until then each file defined the routes, the backends, the actor, the policy
// and the vault's services, and the two had come to differ: the gateway's held
// two kinds no cluster.toml can write, and their comments said different things
// of one field.
//
// The two schemas are read as schema-bridge writes them, which `schemas:check`
// holds to the schemas: a zod reader and an interface for each struct. A type of
// the gateway's reader is the cluster's where the two files write it alike.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The fields of `Gateway` no cluster.toml gives yet, each with what decides it. */
const WAITS = {
  supportedProtocolVersions: "whether the gateway serves an older MCP revision at all (ADR-0015 Phase 2)",
};

const generated = (name) => readFileSync(resolve(ROOT, "src/generated", name), "utf8");

/** What `text`, a generated reader, exports, by name, as it is written there, and the fields of each interface. */
function readerOf(text) {
  const file = ts.createSourceFile("reader.ts", text, ts.ScriptTarget.Latest, true);
  const exported = new Map();
  const fields = new Map();
  for (const statement of file.statements) {
    if (ts.isInterfaceDeclaration(statement)) {
      fields.set(statement.name.text, new Map(statement.members.map((m) => [m.name.getText(file), m.getText(file)])));
    }
    const names = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.map((d) => d.name.getText(file))
      : [statement.name?.getText(file)].filter((name) => name !== undefined);
    for (const name of names) exported.set(`${ts.isVariableStatement(statement) ? "const" : "type"} ${name}`, statement.getText(file));
  }
  return { exported, fields };
}

/** Where the gateway's reader, `gateway`, is not made of `cluster`'s types, but for the fields `waits` names. */
function problems(gateway, cluster, waits) {
  const its = readerOf(gateway);
  const theirs = readerOf(cluster);
  const found = [];
  for (const [name, text] of its.exported) {
    if (name === "type Gateway" || name === "const GatewaySchema") continue;
    if (theirs.exported.get(name) !== text) {
      found.push(`${name}: not the cluster's. Define it in manifest/cluster.capnp, and import it in manifest/cloister.capnp`);
    }
  }
  // An operator writes the routes beside the bundles, and the rest in [gateway].
  const declared = new Map([...(theirs.fields.get("Cluster") ?? []), ...(theirs.fields.get("Gateway") ?? [])]);
  for (const [name, text] of its.fields.get("Gateway") ?? []) {
    const given = declared.get(name) === text;
    if (given && Object.hasOwn(waits, name)) found.push(`Gateway.${name}: a cluster.toml gives it now. Take it out of WAITS`);
    if (!given && !Object.hasOwn(waits, name)) found.push(`Gateway.${name}: no cluster.toml gives it, so no gateway is ever told it`);
  }
  for (const name of Object.keys(waits)) {
    if (its.fields.get("Gateway")?.has(name) !== true) found.push(`WAITS names ${name}, which Gateway does not have`);
  }
  return found;
}

test("the gateway's declaration is made of what a cluster declares", () => {
  assert.deepEqual(problems(generated("cloister.zod.ts"), generated("cluster.zod.ts"), WAITS), []);
});

test("a type the gateway's schema defines, a field no cluster gives, and a wait that has ended are each named", () => {
  const cluster = `
    export interface Cluster { name: string; routes: readonly Route[]; }
    export const RouteSchema = z.object({ path: z.string() });
    export interface Route { path: string; }
    export interface Gateway { actor: string; skills: string; }
    export type Mode = "a" | "b";
  `;
  const gateway = (own, fields) => `
    export const GatewaySchema = z.object({});
    export interface Gateway { routes: readonly Route[]; actor: string; ${fields} }
    ${own}
  `;
  const alike = `
    export const RouteSchema = z.object({ path: z.string() });
    export interface Route { path: string; }
    export type Mode = "a" | "b";
  `;
  assert.deepEqual(problems(gateway(alike, ""), cluster, {}), []);
  assert.deepEqual(problems(gateway(alike, "later: string;"), cluster, { later: "a decision" }), []);

  const define = (name) => `${name}: not the cluster's. Define it in manifest/cluster.capnp, and import it in manifest/cloister.capnp`;
  assert.deepEqual(problems(gateway(alike.replace('"a" | "b"', '"a" | "b" | "c"'), ""), cluster, {}), [define("type Mode")]);
  assert.deepEqual(problems(gateway(`${alike} export interface Own { x: string; }`, ""), cluster, {}), [define("type Own")]);
  assert.deepEqual(
    problems(gateway("export const RouteSchema = z.object({ path: z.string(), more: z.string() }); export interface Route { path: string; }", ""), cluster, {}),
    [define("const RouteSchema")],
  );
  assert.deepEqual(problems(gateway(alike, "later: string;"), cluster, {}), ["Gateway.later: no cluster.toml gives it, so no gateway is ever told it"]);
  // A cluster's own field of the name, of another type, does not give it.
  assert.deepEqual(problems(gateway(alike, "name: number;"), cluster, {}), ["Gateway.name: no cluster.toml gives it, so no gateway is ever told it"]);
  assert.deepEqual(problems(gateway(alike, ""), cluster, { actor: "a decision", gone: "a decision" }), [
    "Gateway.actor: a cluster.toml gives it now. Take it out of WAITS",
    "WAITS names gone, which Gateway does not have",
  ]);
});
