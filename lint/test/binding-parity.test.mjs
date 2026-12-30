// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint:binding-parity (cloister-9aeb3f).
//
// The rail asserts that a binding the gateway's code reads resolves on BOTH
// deployment paths, as the kind the code reads it as. These tests assert the
// rail itself: that it holds against the SHIPPED tree, that its readers
// actually read, and that it would catch the drift it was written for rather
// than passing vacuously.

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";

import {
  bindingsOnWorkerd,
  bindingsInWrangler,
  directoryPaths,
  declaredNameViolations,
  findViolations,
  DECLARED_ASYMMETRY,
  isDevModeName,
  keyVariables,
  namespaceClassViolations,
  unreadBindingViolations,
} from "../binding-parity.mjs";
import { COMPUTED_READER, CONFIGURED_READS, envReads } from "../lib/env-reads.mjs";
import { GATEWAY_BINDINGS, GATEWAY_CONFIG_FILE, KEY_SOURCE_BINDING, WORKER_ENTRY, renderGatewayConfig } from "../../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_FILES, GATEWAY_WORKER } from "../../cli/lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { bundleIn, editToml } from "../../cli/test/fixtures/parsed.mjs";
import { SECRET_BINDINGS } from "../../src/core-env.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** `text` with `from`, which it holds once, replaced by `to`. */
function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `the text holds ${JSON.stringify(from)} once`);
  return text.replace(from, () => to);
}

/** wrangler.toml `text` that also declares each of `names` in [vars]. */
const addingVars = (text, ...names) => editToml(text, (doc) => {
  doc.vars = { ...doc.vars, ...Object.fromEntries(names.map((name) => [name, ""])) };
});

/** wrangler.toml declaring each of `names` in [vars], as text. */
const vars = (...names) => `[vars]\n${names.map((name) => `${name} = ""\n`).join("")}`;

/** A declaration whose type declares nothing: the gateway's type, and a value of it. */
const EMPTY_DECLARATION = Object.freeze({ types: "export interface Gateway {}\n", value: {} });

/**
 * A checkout in a scratch directory. src/types.ts declares `Env`, with a
 * property of each name in `env`, typed as its value; it extends `CoreEnv`,
 * which src/core-env.ts declares beside `bindingNamed`, whose name is typed
 * `readerName`, and the types a binding's name is written as. src/x.ts is
 * `code`, which by default reads each name in `env`. wrangler.toml is
 * `wrangler`. src/manifest/types.ts is `declaration.types`, which declares
 * the gateway's type, `Gateway`, and gateway/gateway.json is
 * `declaration.value`. config.capnp is this repository's template after
 * `template`, and gateway/config.capnp is what `cloister cluster generate`
 * renders (renderGatewayConfig) from the template after `renderFrom` (by
 * default the one written) and `cluster`, the cluster.toml written beside it
 * (by default this repository's), then `rendered`. `files` are written last, by
 * path. `render: false` writes no gateway/, `reader: false` no
 * `bindingNamed`, `nameTypes: false` none of the name types, and
 * `declaration: null` no src/manifest/types.ts. Its node_modules is this
 * repository's, for TypeScript and workerd's schema. The caller removes the
 * directory.
 */
async function checkout({
  env = {}, code, wrangler = "", template = (t) => t, renderFrom = template, rendered = (t) => t, render = true, reader = true,
  readerName = "string", nameTypes = true, declaration = EMPTY_DECLARATION, files = {}, cluster: clusterToml = readFileSync(resolve(ROOT, "cluster.toml"), "utf8"),
} = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "binding-parity-"));
  symlinkSync(resolve(ROOT, "node_modules"), resolve(dir, "node_modules"));
  writeFileSync(resolve(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2022", lib: ["ES2022"], module: "ES2022", moduleResolution: "Bundler", strict: true, noEmit: true, types: [] },
    include: ["src/**/*.ts", "vault/src/**/*.ts"],
  }));
  mkdirSync(resolve(dir, "src"));
  writeFileSync(resolve(dir, "src/core-env.ts"), [
    "export interface CoreEnv { CORE_UNREAD?: string }",
    ...(reader ? [
      `export function bindingNamed(env: CoreEnv, name: ${readerName}): unknown {`,
      "  return name === undefined ? undefined : (env as unknown as Readonly<Record<string, unknown>>)[name];",
      "}",
    ] : []),
    ...(nameTypes ? [
      'export type BindingKind = "text" | "secret" | "namespace" | "service";',
      'export type DeploymentPath = "workerd" | "cloudflare";',
      "export type BindingName<K extends BindingKind = BindingKind, P extends DeploymentPath = DeploymentPath> = string;",
      "export type ConfiguredName = string;",
    ] : []),
    "",
  ].join("\n"));
  if (declaration !== null) {
    mkdirSync(resolve(dir, "src/manifest"));
    writeFileSync(resolve(dir, "src/manifest/types.ts"), declaration.types);
  }
  writeFileSync(resolve(dir, "src/types.ts"), [
    'import type { CoreEnv } from "./core-env.js";',
    "export interface HttpEndpoint { fetch(request: unknown): Promise<unknown> }",
    "export interface DurableObjectNamespace { idFromName(name: string): unknown; get(id: unknown): unknown }",
    "export interface Env extends CoreEnv {",
    ...Object.entries(env).map(([name, type]) => `  ${name}?: ${type};`),
    "}",
    "",
  ].join("\n"));
  writeFileSync(resolve(dir, "src/x.ts"), code ?? [
    'import type { Env } from "./types.js";',
    ...Object.keys(env).map((name) => `export const read_${name.toLowerCase()} = (env: Env) => env.${name};`),
    "",
  ].join("\n"));
  writeFileSync(resolve(dir, "wrangler.toml"), wrangler);
  const original = readFileSync(resolve(ROOT, "config.capnp"), "utf8");
  writeFileSync(resolve(dir, "config.capnp"), template(original));
  if (render) {
    const cluster = await parseTomlToCluster(clusterToml);
    writeFileSync(resolve(dir, "cluster.toml"), clusterToml);
    const value = declaration?.value ?? {};
    mkdirSync(resolve(dir, GATEWAY_DIRECTORY));
    writeFileSync(resolve(dir, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), `${JSON.stringify(value)}\n`);
    writeFileSync(resolve(dir, GATEWAY_CONFIG_FILE), rendered(renderGatewayConfig(renderFrom(original), cluster, value)));
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(resolve(dir, path)), { recursive: true });
    writeFileSync(resolve(dir, path), text);
  }
  return dir;
}

/** Runs `check` on a checkout of `options`, and removes it. */
async function inCheckout(options, check) {
  const dir = await checkout(options);
  try {
    await check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A template edit: GHOST_BINDING declared on the gateway's Worker, as empty text. */
const declareGhost = (text) => replaceOnce(text, '    ( name = "RECEIPT_EPOCH",', '    ( name = "GHOST_BINDING",\n      text = "",\n    ),\n    ( name = "RECEIPT_EPOCH",');

/** Each violation as `name: problem`. */
const lines = (violations) => violations.map((v) => `${v.name}: ${v.problem}`);

// ── The rail holds against the real tree ──────────────────────────────────

test("the shipped tree has binding parity", () => {
  assert.deepEqual(lines(findViolations(ROOT)), []);
});

// ── Each reader actually reads ────────────────────────────────────────────
//
// Guards the vacuous pass three ways: a rail comparing two empty sets reports
// clean forever, and that is precisely the failure this rail exists to catch
// one layer down.

test("the code's reads are read by type, each with the kind its property is", () => {
  const { reads } = envReads(ROOT);
  assert.ok(reads.size > 20, `expected many bindings read, got ${reads.size}`);
  const kinds = Object.fromEntries([...reads].map(([name, { kind }]) => [name, kind]));
  // The trust-surface one this rail was written for, a Durable Object
  // namespace, and two services: one core calls, and the vault's key helper,
  // which the vault reads by its name and hands its key source through a port.
  assert.equal(kinds.INTERLACE_ROOT_PUBKEY, "text");
  assert.equal(kinds.TRUST_STORE, "namespace");
  assert.equal(kinds.NOTME, "service");
  assert.equal(kinds.KEK_HELPER, "service");
  assert.ok(reads.get("KEK_HELPER").at.every((at) => at.startsWith("src/vault-store.ts:")), reads.get("KEK_HELPER").at.join(", "));
});

test("the shipped code loses the environment's types in one place, the reader of a computed name", () => {
  const { erasures } = envReads(ROOT);
  assert.equal(erasures.length, 1, erasures.map((e) => `${e.at} ${e.text}`).join("\n"));
  assert.equal(erasures[0].allowed, true);
  assert.match(erasures[0].at, new RegExp(`^${COMPUTED_READER.file.replace(/[.]/g, "\\.")}:\\d+$`));
});

test("a name in a comment is not a read; a read through a view, a destructuring, a literal element access or an optional chain is", async () => {
  // The pattern this rail read the code with counted COMPANION_URL from a
  // comment that named it, while the code read it by a computed name.
  const code = [
    'import type { Env } from "./types.js";',
    "// env.A is named here, in a comment, and read nowhere.",
    "export const viaView = (env: Pick<Env, \"B\">) => env.B;",
    "export const viaDestructuring = ({ C }: Env) => C;",
    'export const viaElement = (env: Env) => env["D"];',
    "export const viaOptional = (env?: Env) => env?.E;",
    "",
  ].join("\n");
  await inCheckout({ env: { A: "string", B: "string", C: "string", D: "string", E: "string" }, code }, (dir) => {
    const { reads, erasures } = envReads(dir);
    assert.deepEqual([...reads.keys()].sort(), ["B", "C", "D", "E"]);
    assert.deepEqual(reads.get("C").at, ["src/x.ts:4"]);
    assert.deepEqual(erasures.map((e) => [e.at, e.allowed]), [["src/core-env.ts:3", true]]);
  });
});

test("a value of the environment's types that loses them is refused, wherever it goes; inside bindingNamed it is the reader", async () => {
  const code = [
    'import type { Env } from "./types.js";',
    'import { bindingNamed } from "./core-env.js";',
    'export const cast = (env: Env) => (env as unknown as Record<string, unknown>)["A"];',
    "export const argument = (env: Env) => JSON.stringify(env);",
    "export const returned = (env: Env): unknown => env;",
    'export const named = (env: Env) => bindingNamed(env, "A");',
    'export const narrowed = (env: Env) => { const core: Pick<Env, "A"> = env; return core.A; };',
    "",
  ].join("\n");
  await inCheckout({ env: { A: "string" }, code, wrangler: vars("A"), template: (t) => replaceOnce(t, '    ( name = "RECEIPT_EPOCH",', '    ( name = "A",\n      text = "",\n    ),\n    ( name = "RECEIPT_EPOCH",') }, (dir) => {
    const { erasures } = envReads(dir);
    assert.deepEqual(erasures.map((e) => [e.at, e.allowed]).sort(), [
      ["src/core-env.ts:3", true],
      ["src/x.ts:3", false],
      ["src/x.ts:4", false],
      ["src/x.ts:5", false],
    ]);
    const violations = findViolations(dir, {});
    assert.deepEqual(violations.map((v) => v.name), ["src/x.ts:3", "src/x.ts:4", "src/x.ts:5"]);
    assert.match(violations[0].problem, /gives a value of CoreEnv or Env to the type unknown, which loses their properties.*through bindingNamed \(src\/core-env\.ts\)/);
  });
});

// ── The rail would catch real drift ───────────────────────────────────────

test("a binding read and present on only one path is a violation", async () => {
  // src reads GHOST_BINDING and wrangler declares it; the workerd path does
  // not. That is exactly the shape of the drift this rail was written for
  // (six trust-surface vars, CF-only).
  await inCheckout({ env: { GHOST_BINDING: "string" }, wrangler: vars("GHOST_BINDING") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      `GHOST_BINDING: read at src/x.ts:2, declared as text in wrangler.toml, and missing from ${GATEWAY_CONFIG_FILE}`,
    ]);
  });
  await inCheckout({ env: { GHOST_BINDING: "string" }, template: declareGhost }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      `GHOST_BINDING: read at src/x.ts:2, declared as text in ${GATEWAY_CONFIG_FILE}, and missing from wrangler.toml`,
    ]);
  });
});

test("a binding read and declared on neither path is a violation, unless it is one of dev mode's names", async () => {
  // Four values were read and declared nowhere, while the rail skipped such a
  // name: no deployment could set them. DEVICE_ID is not one of dev mode's
  // names, though it starts like one: lint:no-dev-mode reads DEV_*.
  await inCheckout({ env: { GHOST_BINDING: "string", CLOISTER_MODE: "string", DEV_GHOST: "string", DEVICE_ID: "string" } }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      "DEVICE_ID: read at src/x.ts:5, and declared on neither path, so no deployment can set it",
      "GHOST_BINDING: read at src/x.ts:2, and declared on neither path, so no deployment can set it",
    ]);
  });
});

test("a secret is a text of the workerd path's, and no entry of wrangler.toml's: a deploy replaces the secret with the entry of its name", async () => {
  const env = { GHOST_BINDING: "string" };
  const secrets = ["GHOST_BINDING"];
  await inCheckout({ env, template: declareGhost }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {}, secrets)), []);
    assert.deepEqual(lines(findViolations(dir, { GHOST_BINDING: "a reason that is long enough to read" }, secrets)), [
      "GHOST_BINDING: carries a declared asymmetry, and is a secret, which is held as one: delete the entry",
    ]);
  });
  // At the top, and in an environment of the deployment's.
  for (const wrangler of [vars("GHOST_BINDING"), '[env.production.vars]\nGHOST_BINDING = ""\n']) {
    await inCheckout({ env, wrangler, template: declareGhost }, (dir) => {
      assert.deepEqual(lines(findViolations(dir, {}, secrets)), [
        "GHOST_BINDING: read at src/x.ts:2, is a secret, and declared in wrangler.toml: a deploy replaces the secret of that name " +
          "with the entry, an empty one too. Remove the entry, and give the secret with `wrangler secret put`",
      ]);
    });
  }
  await inCheckout({ env }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {}, secrets)), [`GHOST_BINDING: read at src/x.ts:2, is a secret, and missing from ${GATEWAY_CONFIG_FILE}`]);
  });
  await inCheckout({ env, template: (text) => replaceOnce(declareGhost(text), '"GHOST_BINDING",\n      text = ""', '"GHOST_BINDING",\n      json = "{}"') }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {}, secrets)), [
      `GHOST_BINDING: read at src/x.ts:2, is a secret, and declared as json in ${GATEWAY_CONFIG_FILE}, where a secret is a text`,
    ]);
  });
});

test("each secret of the shipped code is read, as a text", () => {
  const { reads } = envReads(ROOT);
  assert.ok(SECRET_BINDINGS.length >= 2, SECRET_BINDINGS.join(", "));
  for (const name of SECRET_BINDINGS) assert.equal(reads.get(name)?.kind, "text", name);
});

test("a binding declared as another kind than the code reads it as is a violation, on each path", async () => {
  // Read as a service, declared on both paths as text: a fetch through it
  // would call a method a string does not have, wherever the gateway runs.
  await inCheckout({ env: { GHOST_BINDING: "HttpEndpoint" }, wrangler: vars("GHOST_BINDING"), template: declareGhost }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      "GHOST_BINDING: read at src/x.ts:2 as service, and declared as text in wrangler.toml",
      `GHOST_BINDING: read at src/x.ts:2 as service, and declared as text in ${GATEWAY_CONFIG_FILE}`,
    ]);
  });
  // Read as a namespace, declared as one on the Cloudflare path and as text
  // under workerd.
  const namespace = '[[durable_objects.bindings]]\nname = "GHOST_BINDING"\nclass_name = "Ghost"\n';
  await inCheckout({ env: { GHOST_BINDING: "DurableObjectNamespace" }, wrangler: namespace, template: declareGhost }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      `GHOST_BINDING: read at src/x.ts:2 as namespace, and declared as text in ${GATEWAY_CONFIG_FILE}`,
    ]);
  });
});

test("a read whose type is no kind the rail reads is refused on both paths, and holds through a declared asymmetry", async () => {
  // An RPC entrypoint's type answers no fetch, and is no namespace or text.
  const env = { GHOST_BINDING: "{ sign(payload: string): Promise<string> }" };
  await inCheckout({ env, wrangler: vars("GHOST_BINDING"), template: declareGhost }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      "GHOST_BINDING: read at src/x.ts:2 as a type that is no kind this rail reads (a text, a Durable Object namespace, a service), so it cannot hold the two paths to it",
    ]);
  });
  await inCheckout({ env, wrangler: '[[services]]\nbinding = "GHOST_BINDING"\nservice = "ghost"\nentrypoint = "Signer"\n' }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, { GHOST_BINDING: "an RPC entrypoint the Cloudflare path binds" })), []);
  });
});

test("a declared asymmetry holds only while the code reads the name and one path declares it, as the kind it is read as", async () => {
  const asymmetry = { GHOST_BINDING: "a reason that is long enough to read" };
  // One path, the kind it is read as: it holds.
  await inCheckout({ env: { GHOST_BINDING: "string" }, wrangler: vars("GHOST_BINDING") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, asymmetry)), []);
  });
  // Both paths: the entry is stale.
  await inCheckout({ env: { GHOST_BINDING: "string" }, wrangler: vars("GHOST_BINDING"), template: declareGhost }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, asymmetry)), [
      "GHOST_BINDING: read at src/x.ts:2, carries a declared asymmetry, and is declared on both paths: delete the entry",
    ]);
  });
  // Neither path.
  await inCheckout({ env: { GHOST_BINDING: "string" } }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, asymmetry)), [
      "GHOST_BINDING: read at src/x.ts:2, carries a declared asymmetry, and is declared on neither path",
    ]);
  });
  // Another kind than the code reads.
  await inCheckout({ env: { GHOST_BINDING: "HttpEndpoint" }, wrangler: vars("GHOST_BINDING") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, asymmetry)), [
      "GHOST_BINDING: read at src/x.ts:2 as service, and declared as text in wrangler.toml",
    ]);
  });
  // Not read: the entry is stale.
  await inCheckout({ wrangler: vars("GHOST_BINDING") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, asymmetry)), [
      "GHOST_BINDING: carries a declared asymmetry, and the code reads no binding of that name: delete the entry",
    ]);
  });
});

test("without the environment's interfaces or its reader, the rail does not guess", async () => {
  await inCheckout({ reader: false, render: false }, (dir) => {
    assert.throws(() => envReads(dir), /declares no `function bindingNamed` in src\/core-env\.ts/);
  });
  // Nor without the types a binding's name is written as, or the
  // declaration's: no name the declaration gives could be read.
  await inCheckout({ nameTypes: false, declaration: null, render: false }, (dir) => {
    assert.throws(() => envReads(dir), /no `type BindingName` in src\/core-env\.ts, and no `type ConfiguredName` in src\/core-env\.ts, and no `interface Gateway` in src\/manifest\/types\.ts/);
  });
});

// ── A name the declaration gives ──────────────────────────────────────────
//
// The code reads a backend's binding, the actor's key and a tenant's binding
// by a name the declaration gives (gateway/gateway.json). Each field that
// holds one is typed BindingName<K, P> (src/core-env.ts): K the kind its
// reader takes, P the deployment paths that bind it.

/** A declaration type with a field of each shape: a name both paths bind, one each binds alone, and one that may be left out. */
const BACKENDS_TYPES = [
  'import type { BindingName } from "../core-env.js";',
  "export interface Backend {",
  '  binding: BindingName<"service">;',
  '  url: BindingName<"text", "cloudflare">;',
  '  peer?: BindingName<"service", "workerd">;',
  '  key?: BindingName<"text"> | "";',
  "}",
  "export interface Gateway { backends: Backend[] }",
  "",
].join("\n");

/** wrangler.toml declaring LLO_MCP_URL as text and NOTME as a service. */
const BACKENDS_WRANGLER = '[vars]\nLLO_MCP_URL = ""\n\n[[services]]\nbinding = "NOTME"\nservice = "notme"\n';

test("the shipped declarations name bindings of each kind, on each path, and the rail holds each", () => {
  const { declaredNames } = envReads(ROOT);
  const given = declaredNames(JSON.parse(readFileSync(resolve(ROOT, "gateway/gateway.json"), "utf8")), "gateway/gateway.json");
  const shapes = new Set(given.filter((g) => g.name !== "").map((g) => `${g.kind}:${g.paths.join("+")}`));
  for (const shape of ["service:workerd+cloudflare", "namespace:workerd+cloudflare", "text:cloudflare", "service:workerd", "text:workerd+cloudflare", "secret:workerd+cloudflare"]) {
    assert.ok(shapes.has(shape), `the root's declaration names no binding of the shape ${shape}; got ${[...shapes].join(", ")}`);
  }
  const directories = directoryPaths(ROOT);
  assert.ok(directories.length > 1, "no recipe was read");
  assert.ok(directories.filter((d) => d.directory !== ".").every((d) => d.paths.every((p) => p.path === "workerd")), "a recipe has a Cloudflare path");
  const { violations, held } = declaredNameViolations(ROOT, directories, declaredNames);
  assert.deepEqual(lines(violations), []);
  assert.ok(held > 10, `only ${held} bindings held`);
});

test("the shipped code takes each binding's name from the declaration, and a configured one only where CONFIGURED_READS lists", () => {
  const { names, configured } = envReads(ROOT);
  assert.deepEqual(names, []);
  for (const file of CONFIGURED_READS) {
    assert.ok(configured.some((at) => at.startsWith(`${file}:`)), `CONFIGURED_READS lists ${file}, where no name a configuration value gives is read: remove it (the list only shrinks)`);
  }
  for (const at of configured) assert.ok(CONFIGURED_READS.some((file) => at.startsWith(`${file}:`)), at);
});

test("a name the declaration gives is held on each path its field's type names, as the kind its reader takes", async () => {
  const value = { backends: [{ binding: "NOTME", url: "LLO_MCP_URL", peer: "MACHE_MCP" }] };
  await inCheckout({ wrangler: BACKENDS_WRANGLER, declaration: { types: BACKENDS_TYPES, value } }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), []);
  });
  // Another kind on workerd, and missing on Cloudflare; and a name Cloudflare
  // lacks, given twice, reported once.
  const drifted = { backends: [{ binding: "INTERLACE_ROOT_PUBKEY", url: "NOPE_URL", peer: "MACHE_MCP" }, { binding: "NOTME", url: "NOPE_URL", peer: "MACHE_MCP" }] };
  await inCheckout({ wrangler: BACKENDS_WRANGLER, declaration: { types: BACKENDS_TYPES, value: drifted } }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      `gateway/gateway.json at backends[0].binding: names INTERLACE_ROOT_PUBKEY as Backend.binding, which workerd reads as a service, and ${GATEWAY_CONFIG_FILE} declares it as text`,
      "gateway/gateway.json at backends[0].binding: names INTERLACE_ROOT_PUBKEY as Backend.binding, which cloudflare reads as a service, and wrangler.toml declares no binding of that name",
      "gateway/gateway.json at backends[0].url and 1 more: names NOPE_URL as Backend.url, which cloudflare reads as a text, and wrangler.toml declares no binding of that name",
    ]);
  });
});

test("a secret the declaration names is held as one the code names is: a text of the workerd path's, and no entry of wrangler.toml's", async () => {
  const types = [
    'import type { BindingName } from "../core-env.js";',
    'export interface Gateway { key?: BindingName<"secret"> | "" }',
    "",
  ].join("\n");
  const declaration = { types, value: { key: "GHOST_BINDING" } };
  const named = "gateway/gateway.json at key: names GHOST_BINDING as Gateway.key, a secret, and it is";
  const cases = [
    ["a text under workerd alone", { template: declareGhost }, []],
    ["an entry of wrangler.toml's too", { template: declareGhost, wrangler: vars("GHOST_BINDING") }, [
      `${named} declared in wrangler.toml: a deploy replaces the secret of that name with the entry, an empty one too. ` +
        "Remove the entry, and give the secret with `wrangler secret put`",
    ]],
    ["no binding under workerd", {}, [`${named} missing from ${GATEWAY_CONFIG_FILE}`]],
    ["another kind under workerd", { template: (text) => replaceOnce(declareGhost(text), '"GHOST_BINDING",\n      text = ""', '"GHOST_BINDING",\n      json = "{}"') }, [
      `${named} declared as json in ${GATEWAY_CONFIG_FILE}, where a secret is a text`,
    ]],
    ["a declaration that names none", { declaration: { types, value: {} } }, []],
  ];
  for (const [label, options, expected] of cases) {
    await inCheckout({ declaration, ...options }, (dir) => assert.deepEqual(lines(findViolations(dir, {})), expected, label));
  }
});

test("a field the declaration leaves out is refused on each path that binds it, unless its type admits leaving it out", async () => {
  // canonical-hours' backend named no service binding, so under workerd it
  // reached nothing, and no rail said so.
  const value = { backends: [{ binding: "NOTME", url: "LLO_MCP_URL" }] };
  await inCheckout({ wrangler: BACKENDS_WRANGLER, declaration: { types: BACKENDS_TYPES, value } }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      `gateway/gateway.json at backends[0].peer: gives Backend.peer no name, which workerd reads as a service: ${GATEWAY_CONFIG_FILE} can bind none, so its reader there reads nothing, and its type does not admit leaving it out (\`| ""\`)`,
    ]);
  });
});

test("a recipe's declaration is held on the workerd path its config gives, and on no other", async () => {
  // A recipe ships no wrangler.toml. One whose gateway runs in no bundle
  // renders no config, so nothing binds what it names.
  const cluster = await parseTomlToCluster(readFileSync(resolve(ROOT, "cluster.toml"), "utf8"));
  const ghost = { backends: [{ binding: "GHOST_SERVICE", url: "NOPE_URL", peer: "MACHE_MCP" }] };
  const config = renderGatewayConfig(readFileSync(resolve(ROOT, "config.capnp"), "utf8"), cluster, ghost);
  const files = {
    "recipes/served/cluster.toml": "",
    "recipes/served/gateway/gateway.json": JSON.stringify(ghost),
    "recipes/served/gateway/config.capnp": config,
    "recipes/unserved/cluster.toml": "",
    "recipes/unserved/gateway/gateway.json": JSON.stringify(ghost),
  };
  const value = { backends: [{ binding: "NOTME", url: "LLO_MCP_URL", peer: "MACHE_MCP" }] };
  await inCheckout({ wrangler: BACKENDS_WRANGLER, declaration: { types: BACKENDS_TYPES, value }, files }, (dir) => {
    assert.deepEqual(directoryPaths(dir).map((d) => [d.directory, d.paths.map((p) => p.file)]), [
      [".", [GATEWAY_CONFIG_FILE, "wrangler.toml"]],
      ["recipes/served", [`recipes/served/${GATEWAY_CONFIG_FILE}`]],
      ["recipes/unserved", []],
    ]);
    assert.deepEqual(lines(findViolations(dir, {})), [
      `recipes/served/gateway/gateway.json at backends[0].binding: names GHOST_SERVICE as Backend.binding, which workerd reads as a service, and recipes/served/${GATEWAY_CONFIG_FILE} declares no binding of that name`,
    ]);
  });
});

test("a field a declaration's type inherits is the declaration's too: a reader takes the name it gives, and each path is held to it", async () => {
  // Two kinds of backend that reach a peer one way share the fields that name
  // it, in an interface each extends.
  const types = [
    'import type { BindingName } from "../core-env.js";',
    'export interface Peer { binding: BindingName<"service">; url: BindingName<"text", "cloudflare"> }',
    "export interface Direct extends Peer { tool: string }",
    "export interface Socket extends Peer { path: string }",
    "export interface Gateway { backends: (Direct | Socket)[] }",
    "",
  ].join("\n");
  const code = [
    'import type { Env } from "./types.js";',
    'import { bindingNamed } from "./core-env.js";',
    'import type { Peer, Socket } from "./manifest/types.js";',
    "export const shared = (env: Env, peer: Peer) => bindingNamed(env, peer.binding);",
    "export const own = (env: Env, socket: Socket) => bindingNamed(env, socket.binding);",
    'export const made: Peer = { binding: "GHOST", url: "GHOST_URL" };',
    "",
  ].join("\n");
  const value = { backends: [{ binding: "GHOST_SERVICE", url: "LLO_MCP_URL", tool: "t" }, { binding: "NOTME", url: "NOPE_URL", path: "/s" }] };
  await inCheckout({ code, readerName: "BindingName | undefined", wrangler: BACKENDS_WRANGLER, declaration: { types, value } }, (dir) => {
    const only = "only the declaration the gateway reads gives one, so the rail can hold it to each path that binds it";
    assert.deepEqual(lines(findViolations(dir, {})), [
      `src/x.ts:6: \`binding: "GHOST"\` sets Peer.binding, a binding's name: ${only}`,
      `src/x.ts:6: \`url: "GHOST_URL"\` sets Peer.url, a binding's name: ${only}`,
      `gateway/gateway.json at backends[0].binding: names GHOST_SERVICE as Peer.binding, which workerd reads as a service, and ${GATEWAY_CONFIG_FILE} declares no binding of that name`,
      "gateway/gateway.json at backends[0].binding: names GHOST_SERVICE as Peer.binding, which cloudflare reads as a service, and wrangler.toml declares no binding of that name",
      "gateway/gateway.json at backends[1].url: names NOPE_URL as Peer.url, which cloudflare reads as a text, and wrangler.toml declares no binding of that name",
    ]);
  });
});

test("a binding's name reaches a reader only from the declaration", async () => {
  // To TypeScript a BindingName is a string, so the checker keeps no name
  // from anywhere; lint/lib/env-reads.mjs reads where each one comes from.
  // A readonly field its constructor sets once from a parameter is a
  // parameter property written out (Node strips no parameter property), so
  // it is read as that parameter: the callers of its constructor are read.
  const types = [
    'import type { BindingName } from "../core-env.js";',
    'export interface Backend { binding: BindingName<"service"> }',
    "export interface Gateway { backends: Backend[] }",
    "",
  ].join("\n");
  const code = [
    'import type { Env } from "./types.js";',
    'import type { BindingName, ConfiguredName } from "./core-env.js";',
    'import { bindingNamed } from "./core-env.js";',
    'import type { Backend } from "./manifest/types.js";',
    'export const literal = (env: Env) => bindingNamed(env, "GHOST");',
    'export function local(env: Env) { const name = "GHOST"; return bindingNamed(env, name); }',
    'export function parameter(env: Env, name: BindingName<"service">) { return bindingNamed(env, name); }',
    "export const arrow = (env: Env, name: BindingName) => bindingNamed(env, name);",
    "export function field(env: Env, backend: Backend) { return bindingNamed(env, backend.binding); }",
    'export function readText(env: Env, name: BindingName<"text">) { return bindingNamed(env, name); }',
    "export function wrongKind(env: Env, backend: Backend) { return readText(env, backend.binding); }",
    "export function configured(env: Env, name: ConfiguredName) { return bindingNamed(env, name); }",
    'export const made: Backend = { binding: "GHOST" };',
    'export function assign(backend: Backend) { backend.binding = "GHOST"; }',
    'export class Held { readonly name: BindingName<"service">; constructor(name: BindingName<"service">) { this.name = name; } read(env: Env) { return bindingNamed(env, this.name); } }',
    "export function holds(backend: Backend) { return new Held(backend.binding); }",
    'export const ghost = new Held("GHOST");',
    'export class Unheld { name: BindingName<"service">; constructor(name: BindingName<"service">) { this.name = name; } read(env: Env) { return bindingNamed(env, this.name); } }',
    'export class Fixed { readonly name: BindingName<"service">; constructor() { this.name = "GHOST"; } read(env: Env) { return bindingNamed(env, this.name); } }',
    "",
  ].join("\n");
  const vault = [
    'import type { Env } from "./types.js";',
    'import type { ConfiguredName } from "./core-env.js";',
    'import { bindingNamed } from "./core-env.js";',
    "export function kek(env: Env, name: ConfiguredName) { return bindingNamed(env, name); }",
    "",
  ].join("\n");
  const options = { code, readerName: "BindingName | undefined", declaration: { types, value: {} }, files: { "src/vault-store.ts": vault } };
  await inCheckout(options, (dir) => {
    const { names, configured } = envReads(dir);
    assert.deepEqual(names.map((n) => n.at), [
      "src/x.ts:5", "src/x.ts:6", "src/x.ts:8", "src/x.ts:11", "src/x.ts:12", "src/x.ts:13", "src/x.ts:14", "src/x.ts:17", "src/x.ts:18", "src/x.ts:19",
    ]);
    assert.deepEqual(configured, ["src/vault-store.ts:4"]);
    const problem = (at) => names.find((n) => n.at === at).problem;
    assert.match(problem("src/x.ts:5"), /^`"GHOST"`, given to `name`, is not a field of the declaration's types of type BindingName, a parameter of that type of a declared function, method or constructor, or a readonly field its constructor sets once from such a parameter, so no declaration gives the name it reads$/);
    assert.match(problem("src/x.ts:8"), /^`name`, given to `name`, is not a field/);
    assert.match(problem("src/x.ts:11"), /^`backend\.binding`, given to `name`, names a binding read as service, and is given to a parameter that reads text$/);
    assert.match(problem("src/x.ts:12"), /is a name a configuration value gives \(ConfiguredName\), read in a file CONFIGURED_READS does not list$/);
    assert.match(problem("src/x.ts:13"), /^`binding: "GHOST"` sets Backend\.binding, a binding's name: only the declaration the gateway reads gives one/);
    assert.match(problem("src/x.ts:14"), /^`backend\.binding = "GHOST"` sets Backend\.binding/);
    assert.match(problem("src/x.ts:17"), /^`"GHOST"`, given to `name`, is not a field/);
    assert.match(problem("src/x.ts:18"), /^`this\.name`, given to `name`, is not a field/);
    assert.match(problem("src/x.ts:19"), /^`this\.name`, given to `name`, is not a field/);
    assert.deepEqual(findViolations(dir, {}).map((v) => v.name), names.map((n) => n.at));
  });
});

test("the names the shipped tree reads and declares on neither path are dev mode's, and it reads some", () => {
  // The exception is not vacuous: src/ reads CLOISTER_MODE and the DEV_*
  // inputs, and no deployment path declares one.
  const cfg = bindingsOnWorkerd(ROOT);
  const wr = bindingsInWrangler(ROOT);
  const nowhere = [...envReads(ROOT).reads.keys()].filter((name) => !cfg.has(name) && !wr.has(name) && !(name in DECLARED_ASYMMETRY));
  assert.ok(nowhere.includes("CLOISTER_MODE"), `src/ reads CLOISTER_MODE and no path declares it; got ${nowhere.join(", ")}`);
  assert.ok(nowhere.some((name) => name.startsWith("DEV_")), `src/ reads a DEV_* input; got ${nowhere.join(", ")}`);
  assert.deepEqual(nowhere.filter((name) => !isDevModeName(name)), []);
});

// ── Each path is read from what it deploys ────────────────────────────────

test("the workerd path is the gateway's Worker's bindings, with their kinds, in the config the gateway's host serves", () => {
  // gateway/config.capnp, evaluated: the template's bindings, and those the
  // render writes from cluster.toml (ADR-0075 §14), which the template does
  // not declare.
  const cfg = bindingsOnWorkerd(ROOT);
  const template = readFileSync(resolve(ROOT, "config.capnp"), "utf8");
  assert.equal(cfg.get("BEAD_STORE"), "namespace");
  assert.equal(cfg.get("INTERLACE_ROOT_PUBKEY"), "text");
  assert.equal(cfg.get("KEK_HELPER"), "service");
  assert.equal(cfg.get(GATEWAY_BINDINGS.declaration), "json");
  for (const name of ["NOTME", "MACHE_MCP", "LSP_MCP"]) {
    assert.equal(cfg.get(name), "service", `${name}, which the render writes`);
    assert.ok(!template.includes(`"${name}"`), `the template names ${name}, which the render writes from cluster.toml`);
  }
  // A service's name, the gateway's Worker's or the external service a
  // binding reaches, is not a binding.
  for (const service of [GATEWAY_WORKER, "cloister.NOTME", "internet"]) assert.ok(!cfg.has(service), service);
});

test("the bindings the render writes onto the gateway's Worker count on the workerd path, and are declared workerd-only", () => {
  // src/gateway.ts reads them; only the workerd entry calls it (ADR-0090 §6).
  const { reads } = envReads(ROOT);
  const cfg = bindingsOnWorkerd(ROOT);
  const wr = bindingsInWrangler(ROOT);
  for (const name of Object.values(GATEWAY_BINDINGS)) {
    assert.ok(reads.has(name), `src/ no longer reads ${name}`);
    assert.ok(cfg.has(name), `${name} is not counted on the workerd path`);
    assert.ok(!wr.has(name), `${name} is declared in wrangler.toml`);
    assert.ok(name in DECLARED_ASYMMETRY, `${name} is not declared workerd-only`);
  }
});

test("wrangler.toml is parsed: INLINE durable-object tables, services and vars, each with its kind", () => {
  // The first implementation regexed line-anchored `name = "X"` and missed
  // every DO binding, because wrangler declares them as inline tables inside
  // a `bindings = [ ... ]` array. It reported four phantom violations. This
  // pins the parse that replaced it.
  const wr = bindingsInWrangler(ROOT);
  assert.equal(wr.get("BEAD_STORE"), "namespace", "inline DO binding must be seen");
  assert.equal(wr.get("TRUST_STORE"), "namespace");
  assert.equal(wr.get("NOTME"), "service");
  assert.equal(wr.get("INTERLACE_ROOT_PUBKEY"), "text", "[vars] entry must be seen");
});

test("a binding the template declares is on the workerd path once the render writes it, and not before", async () => {
  // Rendered from the template that declares it: on both paths.
  await inCheckout({ env: { GHOST_BINDING: "string" }, wrangler: vars("GHOST_BINDING"), template: declareGhost }, (dir) => {
    assert.equal(bindingsOnWorkerd(dir).get("GHOST_BINDING"), "text");
    assert.deepEqual(lines(findViolations(dir, {})), []);
  });
  // Rendered before the template declared it: the gateway's image serves the
  // file, so the binding is not there, whatever the template says.
  await inCheckout({ env: { GHOST_BINDING: "string" }, wrangler: vars("GHOST_BINDING"), template: declareGhost, renderFrom: (t) => t }, (dir) => {
    assert.deepEqual(findViolations(dir, {}).map((v) => v.name), ["GHOST_BINDING"]);
  });
});

test("a binding of another Worker in the config is not the gateway's", async () => {
  // The rendered config declares a Worker beside the gateway's; a binding on
  // it does not reach code the gateway runs. The pattern this rail matched
  // the template's text with, before it read the render, took every binding
  // in the file, whatever held it.
  const other = (text) => replaceOnce(text, "  services = [\n", `  services = [\n    ( name = "other", worker = ( compatibilityDate = "2025-01-01", modules = [], bindings = [ ( name = "GHOST_BINDING", text = "" ) ] ) ),\n`);
  await inCheckout({ env: { GHOST_BINDING: "string" }, wrangler: vars("GHOST_BINDING"), rendered: other }, (dir) => {
    assert.ok(!bindingsOnWorkerd(dir).has("GHOST_BINDING"));
    assert.deepEqual(findViolations(dir, {}).map((v) => v.name), ["GHOST_BINDING"]);
  });
});

test("without one gateway Worker in a rendered config, the rail does not guess", async () => {
  await inCheckout({ render: false }, (dir) => {
    assert.throws(() => bindingsOnWorkerd(dir), /gateway\/config\.capnp not found\. .*`cloister cluster generate` renders from cluster\.toml and config\.capnp/);
  });
  await inCheckout({ rendered: (text) => replaceOnce(text, `    ( name = "${GATEWAY_WORKER}",\n`, '    ( name = "router",\n') }, (dir) => {
    assert.throws(() => bindingsOnWorkerd(dir), new RegExp(`declares 0 Worker services named "${GATEWAY_WORKER}"`));
  });
});

// ── The converse: a binding nothing reads ─────────────────────────────────
//
// A binding no code reads by name, and no declaration names for its path, is
// one a value given to it changes nothing on: the actor's key was one under
// workerd, bound in the template under a name the declaration may not give.

test("each binding the shipped tree's paths declare is read by name, or named by its directory's declaration for that path", () => {
  const { reads, declaredNames } = envReads(ROOT);
  const { violations, held } = unreadBindingViolations(ROOT, directoryPaths(ROOT), reads, declaredNames);
  assert.deepEqual(lines(violations), []);
  assert.ok(held > 100, `only ${held} bindings held`);
});

test("a binding no code reads and no declaration names for its path is refused on that path", async () => {
  // The shipped code's reads and the shipped declaration, so that what a
  // checkout adds is all that is unread.
  const { reads, declaredNames } = envReads(ROOT);
  const declaration = { ...EMPTY_DECLARATION, value: JSON.parse(readFileSync(resolve(ROOT, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), "utf8")) };
  const wrangler = readFileSync(resolve(ROOT, "wrangler.toml"), "utf8");
  const unread = (dir) => lines(unreadBindingViolations(dir, directoryPaths(dir), reads, declaredNames).violations);
  const problem = (path) => `is a binding the ${path} path declares, which no code reads by name and gateway/gateway.json names in no field that path binds, ` +
    "so nothing reads it: a value given to it changes nothing. Remove it, or name it where its reader takes it";
  await inCheckout({ wrangler, declaration }, (dir) => {
    assert.deepEqual(unread(dir), []);
  });
  // A text nothing reads, on each path; and a backend's URL var, which the
  // declaration names for Cloudflare alone, declared under workerd too.
  const bindUrl = (text) => replaceOnce(text, '    ( name = "RECEIPT_EPOCH",', '    ( name = "LLO_MCP_URL",\n      text = "",\n    ),\n    ( name = "RECEIPT_EPOCH",');
  await inCheckout({
    wrangler: addingVars(wrangler, "GHOST_VAR"),
    template: (text) => bindUrl(declareGhost(text)),
    declaration,
  }, (dir) => {
    assert.deepEqual(unread(dir), [
      `GHOST_BINDING in ${GATEWAY_CONFIG_FILE}: ${problem("workerd")}`,
      `LLO_MCP_URL in ${GATEWAY_CONFIG_FILE}: ${problem("workerd")}`,
      `GHOST_VAR in wrangler.toml: ${problem("cloudflare")}`,
    ]);
  });
});

// ── The vault's key (ADR-0014; ADR-0090 §5, amended 2026-12-20) ────────────

test("the key source the render's rule reads is the one the code reads, as a text, and the key is read by the name it gives", () => {
  const { reads, configured } = envReads(ROOT);
  assert.equal(reads.get(KEY_SOURCE_BINDING)?.kind, "text");
  assert.ok(reads.get(KEY_SOURCE_BINDING).at.every((at) => at.startsWith("src/vault-store.ts:")), reads.get(KEY_SOURCE_BINDING).at.join(", "));
  assert.ok(configured.length > 0 && configured.every((at) => at.startsWith("src/vault-store.ts:")), configured.join(", "));
});

/** The root cluster.toml with its gateway host's key source naming VAULT_KEK, a secret of the host's. */
const withKey = (text) => editToml(text, (doc) => {
  bundleIn(doc, "cloister-router").external.env.push(
    { name: KEY_SOURCE_BINDING, value: "env://VAULT_KEK" },
    { name: "VAULT_KEK", secret: "cloister-kek" },
  );
});

test("the variable the gateway's key source names is held on the workerd path, which binds it, and on no other", async () => {
  const { reads, declaredNames } = envReads(ROOT);
  const declaration = { ...EMPTY_DECLARATION, value: JSON.parse(readFileSync(resolve(ROOT, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), "utf8")) };
  const wrangler = readFileSync(resolve(ROOT, "wrangler.toml"), "utf8");
  const cluster = withKey(readFileSync(resolve(ROOT, "cluster.toml"), "utf8"));
  const problem = (path) => `is a binding the ${path} path declares, which no code reads by name and gateway/gateway.json names in no field that path binds, ` +
    "so nothing reads it: a value given to it changes nothing. Remove it, or name it where its reader takes it";
  // The shipped tree's directories name no key variable.
  assert.deepEqual([...(await keyVariables(ROOT, directoryPaths(ROOT)))], []);
  await inCheckout({ wrangler, declaration, cluster }, async (dir) => {
    const directories = directoryPaths(dir);
    const keys = await keyVariables(dir, directories);
    assert.deepEqual([...keys], [[".", "VAULT_KEK"]]);
    // The render binds it on the workerd path, as a text taken from the environment.
    assert.equal(directories[0].paths.find((p) => p.path === "workerd").bindings.get("VAULT_KEK"), "text");
    // Held with the key variables, and refused without them: no code reads it by name.
    assert.deepEqual(lines(unreadBindingViolations(dir, directories, reads, declaredNames, keys).violations), []);
    assert.deepEqual(lines(unreadBindingViolations(dir, directories, reads, declaredNames).violations), [`VAULT_KEK in ${GATEWAY_CONFIG_FILE}: ${problem("workerd")}`]);
  });
  // wrangler.toml's [vars] are written in a committed file, so a key there is
  // still refused: on Cloudflare the key is a secret, which no file holds.
  await inCheckout({ wrangler: addingVars(wrangler, "VAULT_KEK"), declaration, cluster }, async (dir) => {
    const directories = directoryPaths(dir);
    assert.deepEqual(lines(unreadBindingViolations(dir, directories, reads, declaredNames, await keyVariables(dir, directories)).violations), [`VAULT_KEK in wrangler.toml: ${problem("cloudflare")}`]);
  });
  // A binding of the key's name the config writes as another kind than a text is not the key.
  await inCheckout({ wrangler, declaration, cluster, rendered: (t) => replaceOnce(t, '( name = "VAULT_KEK", fromEnvironment = "VAULT_KEK" )', '( name = "VAULT_KEK", json = "{}" )') }, async (dir) => {
    const directories = directoryPaths(dir);
    assert.deepEqual(lines(unreadBindingViolations(dir, directories, reads, declaredNames, await keyVariables(dir, directories)).violations), [`VAULT_KEK in ${GATEWAY_CONFIG_FILE}: ${problem("workerd")}`]);
  });
});

// ── A Durable Object binding binds one class (ADR-0090 §8, amended 2026-12-21, a second time) ──
//
// A binding names its class by the name the module its path runs exports it
// under, so the rail follows that name to the class's declaration: the type
// the code reads a namespace as may write its class, which types its stubs,
// and lint:vault-id-source reads a namespace of another class than the
// vault's as no way to the vault.

test("the shipped tree's Durable Object bindings each bind one class, the one the code's type writes where it writes one", () => {
  const { reads, exportedClass } = envReads(ROOT);
  // Two are typed by their class (src/types.ts), and two are not.
  assert.equal(reads.get("TRUST_STORE").class?.name, "TrustStore");
  assert.match(reads.get("TRUST_STORE").class.at, /^src\/trust-store\.ts:\d+$/);
  assert.equal(reads.get("VAULT_STORE").class?.name, "CredentialVault");
  assert.equal(reads.get("BEAD_STORE").class, null);
  assert.equal(reads.get("BLOB_STORE").class, null);
  const directories = directoryPaths(ROOT);
  const { violations, held } = namespaceClassViolations(directories, reads, exportedClass);
  assert.deepEqual(lines(violations), []);
  // The four on both of the root's paths, and the two typed ones on each recipe's workerd path.
  const recipes = directories.filter((d) => d.directory !== "." && d.paths.length > 0).length;
  assert.ok(recipes > 0);
  assert.equal(held, 8 + 2 * recipes);
  // Each path names a class by the module it runs.
  const [workerd, cloudflare] = directories[0].paths;
  assert.deepEqual(workerd.classes.get("TRUST_STORE"), [{ name: "TrustStore", entry: WORKER_ENTRY, noEntry: null, elsewhere: null, where: GATEWAY_CONFIG_FILE }]);
  assert.deepEqual(cloudflare.classes.get("TRUST_STORE"), [{ name: "TrustStore", entry: "src/cloudflare.ts", noEntry: null, elsewhere: null, where: "wrangler.toml" }]);
});

/** src/ghost.ts: two classes a namespace may bind. */
const GHOSTS = "export class Ghost { haunt(): void {} }\nexport class Shade { fade(): void {} }\n";

/** wrangler.toml whose `main` is src/main.ts, binding GHOST_BINDING to the class `className`. */
const ghostWrangler = (className = "Ghost") => `main = "src/main.ts"\n\n[[durable_objects.bindings]]\nname = "GHOST_BINDING"\nclass_name = "${className}"\n`;

/**
 * Runs `check` on a checkout whose code reads GHOST_BINDING as a namespace of
 * `written` (the bare type for null), with the classes of GHOSTS. src/index.ts,
 * WORKER_ENTRY, exports `workerdExports` and src/main.ts, wrangler.toml's
 * `main`, `cloudflareExports`. The template binds GHOST_BINDING to the class
 * `onWorkerd`, a designator as capnp writes it, and wrangler.toml is
 * `wrangler`. `reads: false` reads nothing.
 */
async function inGhostCheckout({
  written = "Ghost", onWorkerd = '"Ghost"', wrangler = ghostWrangler(), reads = true, rendered,
  workerdExports = 'export { Ghost, Shade } from "./ghost.js";\n', cloudflareExports = 'export { Ghost, Shade } from "./ghost.js";\n', files = {},
}, check) {
  const type = written === null ? "DurableObjectNamespace" : `DurableObjectNamespace<${written}>`;
  await inCheckout({
    env: reads ? { GHOST_BINDING: type } : {},
    wrangler,
    template: (text) => replaceOnce(text, '    ( name = "RECEIPT_EPOCH",', `    ( name = "GHOST_BINDING",\n      durableObjectNamespace = ${onWorkerd},\n    ),\n    ( name = "RECEIPT_EPOCH",`),
    ...(rendered ? { rendered } : {}),
    files: {
      "src/types.ts": [
        'import type { CoreEnv } from "./core-env.js";',
        'import type { Ghost, Shade } from "./ghost.js";',
        "export interface HttpEndpoint { fetch(request: unknown): Promise<unknown> }",
        "export interface DurableObjectNamespace<T = undefined> { idFromName(name: string): unknown; get(id: unknown): T }",
        `export interface Env extends CoreEnv { GHOST_BINDING?: ${type} }`,
        "",
      ].join("\n"),
      "src/ghost.ts": GHOSTS,
      [WORKER_ENTRY]: workerdExports,
      "src/main.ts": cloudflareExports,
      ...files,
    },
  }, check);
}

/** What the rail says of a path that binds the class `bound` where the code reads it as a namespace of Ghost. */
const notGhost = (where, bound) => `GHOST_BINDING in ${where}: binds ${bound}, and the code reads it as a namespace of the class Ghost (src/ghost.ts:1), read at src/x.ts:2`;

test("a Durable Object binding binds the class the code's type writes, on each path", async () => {
  await inGhostCheckout({}, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), []);
  });
  await inGhostCheckout({ onWorkerd: '"Shade"' }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [notGhost(GATEWAY_CONFIG_FILE, "the class Shade (src/ghost.ts:2)")]);
  });
  await inGhostCheckout({ wrangler: ghostWrangler("Shade") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [notGhost("wrangler.toml", "the class Shade (src/ghost.ts:2)")]);
  });
});

test("a class is the declaration its name reaches through the module the path runs, not a class of that name", async () => {
  // The workerd entry exports another class under the name the type writes.
  await inGhostCheckout({ workerdExports: 'export { Shade as Ghost } from "./ghost.js";\n' }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [notGhost(GATEWAY_CONFIG_FILE, `the class Shade (src/ghost.ts:2), which ${WORKER_ENTRY} exports as Ghost`)]);
  });
  // The class the type writes, under another name, through a module that re-exports it all.
  await inGhostCheckout({
    wrangler: ghostWrangler("Phantom"),
    cloudflareExports: 'export * from "./haunts.js";\n',
    files: { "src/haunts.ts": 'export { Ghost as Phantom } from "./ghost.js";\n' },
  }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), []);
  });
});

test("where the type writes no class, every path binds one class, whether or not the code reads the binding", async () => {
  const twoClasses = "GHOST_BINDING: binds the class Ghost (src/ghost.ts:1) in gateway/config.capnp, and the class Shade (src/ghost.ts:2) in wrangler.toml: a binding binds one class on every path";
  await inGhostCheckout({ written: null }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), []);
  });
  await inGhostCheckout({ written: null, wrangler: ghostWrangler("Shade") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [twoClasses]);
  });
  // A binding only a declaration names (a durableObject backend's) is one the code reads by no name.
  await inGhostCheckout({ reads: false, wrangler: ghostWrangler("Shade") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [twoClasses]);
  });
});

test("a type that writes no one class is refused", async () => {
  await inGhostCheckout({ written: "Ghost | Shade" }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [
      "GHOST_BINDING: read at src/x.ts:2 as a Durable Object namespace of `Ghost | Shade`, which is no class: a binding's type writes the class each path binds, or none",
    ]);
  });
});

test("a class the rail cannot follow to its declaration is refused", async () => {
  const refused = async (options, expected) => inGhostCheckout(options, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [expected]);
  });
  await refused({ wrangler: ghostWrangler("Wraith") }, "GHOST_BINDING in wrangler.toml: binds the class Wraith, and src/main.ts exports nothing named Wraith");
  await refused({ cloudflareExports: "export const Ghost = 1;\n" }, "GHOST_BINDING in wrangler.toml: binds the class Ghost, and src/main.ts exports Ghost, which is no class");
  await refused({ wrangler: ghostWrangler().replace('main = "src/main.ts"\n', () => "") }, "GHOST_BINDING in wrangler.toml: binds the class Ghost, and wrangler.toml names no `main`, the module that exports it");
  await refused(
    { wrangler: `${ghostWrangler()}script_name = "other"\n` },
    "GHOST_BINDING in wrangler.toml: binds the class Ghost of the Worker other, which the rail does not read: it follows a class through the module this Worker runs",
  );
  await refused(
    { onWorkerd: '(className = "Ghost", serviceName = "other")' },
    `GHOST_BINDING in ${GATEWAY_CONFIG_FILE}: binds the class Ghost of the Worker other, which the rail does not read: it follows a class through the module this Worker runs`,
  );
  // workerd's main module is a Worker's first, and the build bundles WORKER_ENTRY into "worker".
  await refused(
    { rendered: (text) => replaceOnce(text, "  modules = Code.modules,\n", '  modules = [ ( name = "other", esModule = "" ) ],\n') },
    `GHOST_BINDING in ${GATEWAY_CONFIG_FILE}: binds the class Ghost, and the gateway's Worker in ${GATEWAY_CONFIG_FILE} runs the module "other" first, ` +
      `not the ES module "worker", which the image's build bundles from ${WORKER_ENTRY}`,
  );
});

test("each [env.*] scope of wrangler.toml binds its class through its own main, or the top's", async () => {
  const staging = (main) => `${ghostWrangler()}\n[env.staging]\n${main}\n[[env.staging.durable_objects.bindings]]\nname = "GHOST_BINDING"\nclass_name = "Ghost"\n`;
  await inGhostCheckout({ wrangler: staging("") }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), []);
  });
  await inGhostCheckout({ wrangler: staging('main = "src/staging.ts"\n'), files: { "src/staging.ts": 'export { Shade as Ghost } from "./ghost.js";\n' } }, (dir) => {
    assert.deepEqual(lines(findViolations(dir, {})), [notGhost("wrangler.toml [env.staging]", "the class Shade (src/ghost.ts:2), which src/staging.ts exports as Ghost")]);
  });
});

test("every declared asymmetry states a reason", () => {
  // That each still holds is findViolations' to say, and the shipped tree's
  // test above runs it.
  for (const [name, reason] of Object.entries(DECLARED_ASYMMETRY)) {
    assert.equal(typeof reason, "string");
    assert.ok(reason.length > 20, `${name} needs a real reason, got ${JSON.stringify(reason)}`);
  }
});
