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
  findViolations,
  DECLARED_ASYMMETRY,
  isDevModeName,
} from "../binding-parity.mjs";
import { COMPUTED_READER, envReads } from "../lib/env-reads.mjs";
import { GATEWAY_BINDINGS, GATEWAY_CONFIG_FILE, renderGatewayConfig } from "../../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_FILES, GATEWAY_WORKER } from "../../cli/lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** `text` with `from`, which it holds once, replaced by `to`. */
function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `the text holds ${JSON.stringify(from)} once`);
  return text.replace(from, () => to);
}

/** wrangler.toml declaring each of `names` in [vars], as text. */
const vars = (...names) => `[vars]\n${names.map((name) => `${name} = ""\n`).join("")}`;

/**
 * A checkout in a scratch directory. src/types.ts declares `Env`, with a
 * property of each name in `env`, typed as its value; it extends `CoreEnv`,
 * which src/core-env.ts declares beside `bindingNamed`. src/x.ts is `code`,
 * which by default reads each name in `env`. wrangler.toml is `wrangler`.
 * config.capnp is this repository's template after `template`, and
 * gateway/config.capnp is what `cloister cluster generate` renders
 * (renderGatewayConfig) from the template after `renderFrom` (by default the
 * one written), then `rendered`. `render: false` writes no gateway/, and
 * `reader: false` no `bindingNamed`. Its node_modules is this repository's,
 * for TypeScript and workerd's schema. The caller removes the directory.
 */
async function checkout({
  env = {}, code, wrangler = "", template = (t) => t, renderFrom = template, rendered = (t) => t, render = true, reader = true,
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
      "export function bindingNamed(env: CoreEnv, name: string): unknown {",
      "  return (env as unknown as Readonly<Record<string, unknown>>)[name];",
      "}",
    ] : []),
    "",
  ].join("\n"));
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
    const cluster = await parseTomlToCluster(readFileSync(resolve(ROOT, "cluster.toml"), "utf8"));
    mkdirSync(resolve(dir, GATEWAY_DIRECTORY));
    writeFileSync(resolve(dir, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), "{}\n");
    writeFileSync(resolve(dir, GATEWAY_CONFIG_FILE), rendered(renderGatewayConfig(renderFrom(original), cluster)));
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

test("every declared asymmetry states a reason", () => {
  // That each still holds is findViolations' to say, and the shipped tree's
  // test above runs it.
  for (const [name, reason] of Object.entries(DECLARED_ASYMMETRY)) {
    assert.equal(typeof reason, "string");
    assert.ok(reason.length > 20, `${name} needs a real reason, got ${JSON.stringify(reason)}`);
  }
});
