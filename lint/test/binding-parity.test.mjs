// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint:binding-parity (cloister-9aeb3f).
//
// The rail asserts that a binding read in src/ resolves on BOTH deployment
// paths. These tests assert the rail itself: that it holds against the
// SHIPPED tree, that its extractors actually extract, and that it would catch
// the drift it was written for rather than passing vacuously.

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";

import {
  bindingsReadInSrc,
  bindingsOnWorkerd,
  bindingsInWrangler,
  findViolations,
  DECLARED_ASYMMETRY,
  isDevModeName,
} from "../binding-parity.mjs";
import { GATEWAY_BINDINGS, GATEWAY_CONFIG_FILE, renderGatewayConfig } from "../../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_FILES, GATEWAY_WORKER } from "../../cli/lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** `text` with `from`, which it holds once, replaced by `to`. */
function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `the text holds ${JSON.stringify(from)} once`);
  return text.replace(from, () => to);
}

/**
 * A checkout in a scratch directory, from this repository's template and
 * cluster.toml: src/ reads `reads`, wrangler.toml's [vars] declares
 * `wrangler`, config.capnp is the template after `template`, and
 * gateway/config.capnp is what `cloister cluster generate` renders
 * (renderGatewayConfig) from the template after `renderFrom` (by default the
 * one written), then `rendered`. `render: false` writes no gateway/. Its
 * node_modules is this repository's, for workerd's schema. The caller removes
 * the directory.
 */
async function checkout({ reads = [], wrangler = [], template = (t) => t, renderFrom = template, rendered = (t) => t, render = true } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "binding-parity-"));
  symlinkSync(resolve(ROOT, "node_modules"), resolve(dir, "node_modules"));
  mkdirSync(resolve(dir, "src"));
  writeFileSync(resolve(dir, "src/x.ts"), reads.map((name) => `export const ${name.toLowerCase()} = env.${name};\n`).join(""));
  writeFileSync(resolve(dir, "wrangler.toml"), `[vars]\n${wrangler.map((name) => `${name} = ""\n`).join("")}`);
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

/** A template edit: GHOST_BINDING declared on the gateway's Worker, as empty text. */
const declareGhost = (text) => replaceOnce(text, '    ( name = "RECEIPT_EPOCH",', '    ( name = "GHOST_BINDING",\n      text = "",\n    ),\n    ( name = "RECEIPT_EPOCH",');

// ── The rail holds against the real tree ──────────────────────────────────

test("the shipped tree has binding parity", () => {
  assert.deepEqual(
    findViolations(ROOT).map((v) => `${v.name} missing from ${v.missingFrom}`),
    [],
  );
});

// ── Each extractor actually extracts ──────────────────────────────────────
//
// Guards the vacuous pass three ways: a rail comparing two empty sets reports
// clean forever, and that is precisely the failure this rail exists to catch
// one layer down.

test("src/ extraction finds the bindings the code actually reads", () => {
  const read = bindingsReadInSrc(ROOT);
  assert.ok(read.size > 15, `expected many bindings read, got ${read.size}`);
  // Spot-check the trust-surface one this rail was written for.
  assert.ok(read.has("INTERLACE_ROOT_PUBKEY"));
});

test("the workerd path is the gateway's Worker's bindings, in the config the gateway's host serves", () => {
  // gateway/config.capnp, evaluated: the template's bindings, and those the
  // render writes from cluster.toml (ADR-0075 §14), which the template does
  // not declare.
  const cfg = bindingsOnWorkerd(ROOT);
  const template = readFileSync(resolve(ROOT, "config.capnp"), "utf8");
  for (const name of ["BEAD_STORE", "INTERLACE_ROOT_PUBKEY"]) {
    assert.ok(cfg.has(name), `${name}, which the template declares`);
  }
  for (const name of ["NOTME", "MACHE_MCP", "LSP_MCP"]) {
    assert.ok(cfg.has(name), `${name}, which the render writes`);
    assert.ok(!template.includes(`"${name}"`), `the template names ${name}, which the render writes from cluster.toml`);
  }
  // A service's name, the gateway's Worker's or the external service a
  // binding reaches, is not a binding.
  for (const service of [GATEWAY_WORKER, "cloister.NOTME", "internet"]) assert.ok(!cfg.has(service), service);
});

test("the bindings the render writes onto the gateway's Worker count on the workerd path, and are declared workerd-only", () => {
  // src/gateway.ts reads them; only the workerd entry calls it (ADR-0090 §6).
  const read = bindingsReadInSrc(ROOT);
  const cfg = bindingsOnWorkerd(ROOT);
  const wr = bindingsInWrangler(ROOT);
  for (const name of Object.values(GATEWAY_BINDINGS)) {
    assert.ok(read.has(name), `src/ no longer reads ${name}`);
    assert.ok(cfg.has(name), `${name} is not counted on the workerd path`);
    assert.ok(!wr.has(name), `${name} is declared in wrangler.toml`);
    assert.ok(name in DECLARED_ASYMMETRY, `${name} is not declared workerd-only`);
  }
});

test("wrangler.toml extraction reads INLINE durable-object tables", () => {
  // The first implementation regexed line-anchored `name = "X"` and missed
  // every DO binding, because wrangler declares them as inline tables inside
  // a `bindings = [ ... ]` array. It reported four phantom violations. This
  // pins the parse that replaced it.
  const wr = bindingsInWrangler(ROOT);
  assert.ok(wr.has("BEAD_STORE"), "inline DO binding must be seen");
  assert.ok(wr.has("TRUST_STORE"));
  assert.ok(wr.has("INTERLACE_ROOT_PUBKEY"), "[vars] entry must be seen");
});

// ── The rail would catch real drift ───────────────────────────────────────

test("a binding read in src/ but present on only one path is a violation", async () => {
  // src reads GHOST_BINDING and wrangler declares it; the workerd path does
  // not. That is exactly the shape of the drift this rail was written for
  // (six trust-surface vars, CF-only).
  const dir = await checkout({ reads: ["GHOST_BINDING"], wrangler: ["GHOST_BINDING"] });
  try {
    assert.deepEqual(findViolations(dir), [{ name: "GHOST_BINDING", missingFrom: GATEWAY_CONFIG_FILE }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a binding read in src/ and declared on neither path is a violation, unless it is one of dev mode's names", async () => {
  // Four values were read and declared nowhere, while the rail skipped such a
  // name: no deployment could set them. DEVICE_ID is not one of dev mode's
  // names, though it starts like one: lint:no-dev-mode reads DEV_*.
  const dir = await checkout({ reads: ["GHOST_BINDING", "CLOISTER_MODE", "DEV_GHOST", "DEVICE_ID"] });
  try {
    assert.deepEqual(findViolations(dir), [
      { name: "DEVICE_ID", missingFrom: `wrangler.toml and ${GATEWAY_CONFIG_FILE}` },
      { name: "GHOST_BINDING", missingFrom: `wrangler.toml and ${GATEWAY_CONFIG_FILE}` },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the names the shipped tree reads and declares on neither path are dev mode's, and it reads some", () => {
  // The exception is not vacuous: src/ reads CLOISTER_MODE and the DEV_*
  // inputs, and no deployment path declares one.
  const cfg = bindingsOnWorkerd(ROOT);
  const wr = bindingsInWrangler(ROOT);
  const nowhere = [...bindingsReadInSrc(ROOT)].filter((name) => !cfg.has(name) && !wr.has(name) && !(name in DECLARED_ASYMMETRY));
  assert.ok(nowhere.includes("CLOISTER_MODE"), `src/ reads CLOISTER_MODE and no path declares it; got ${nowhere.join(", ")}`);
  assert.ok(nowhere.some((name) => name.startsWith("DEV_")), `src/ reads a DEV_* input; got ${nowhere.join(", ")}`);
  assert.deepEqual(nowhere.filter((name) => !isDevModeName(name)), []);
});

test("a binding the template declares is on the workerd path once the render writes it, and not before", async () => {
  // Rendered from the template that declares it: on both paths.
  const both = await checkout({ reads: ["GHOST_BINDING"], wrangler: ["GHOST_BINDING"], template: declareGhost });
  try {
    assert.ok(bindingsOnWorkerd(both).has("GHOST_BINDING"));
    assert.deepEqual(findViolations(both), []);
  } finally {
    rmSync(both, { recursive: true, force: true });
  }
  // Rendered before the template declared it: the gateway's image serves the
  // file, so the binding is not there, whatever the template says.
  const stale = await checkout({ reads: ["GHOST_BINDING"], wrangler: ["GHOST_BINDING"], template: declareGhost, renderFrom: (t) => t });
  try {
    assert.deepEqual(findViolations(stale), [{ name: "GHOST_BINDING", missingFrom: GATEWAY_CONFIG_FILE }]);
  } finally {
    rmSync(stale, { recursive: true, force: true });
  }
});

test("a binding of another Worker in the config is not the gateway's", async () => {
  // The rendered config declares a Worker beside the gateway's; a binding on
  // it does not reach code the gateway runs. The pattern this rail matched
  // the template's text with, before it read the render, took every binding
  // in the file, whatever held it.
  const other = (text) => replaceOnce(text, "  services = [\n", `  services = [\n    ( name = "other", worker = ( compatibilityDate = "2025-01-01", modules = [], bindings = [ ( name = "GHOST_BINDING", text = "" ) ] ) ),\n`);
  const dir = await checkout({ reads: ["GHOST_BINDING"], wrangler: ["GHOST_BINDING"], rendered: other });
  try {
    assert.deepEqual(findViolations(dir), [{ name: "GHOST_BINDING", missingFrom: GATEWAY_CONFIG_FILE }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without one gateway Worker in a rendered config, the rail does not guess", async () => {
  const missing = await checkout({ render: false });
  try {
    assert.throws(() => bindingsOnWorkerd(missing), /gateway\/config\.capnp not found\. .*`cloister cluster generate` renders from cluster\.toml and config\.capnp/);
  } finally {
    rmSync(missing, { recursive: true, force: true });
  }
  const renamed = await checkout({ rendered: (text) => replaceOnce(text, `    ( name = "${GATEWAY_WORKER}",\n`, '    ( name = "router",\n') });
  try {
    assert.throws(() => bindingsOnWorkerd(renamed), new RegExp(`declares 0 Worker services named "${GATEWAY_WORKER}"`));
  } finally {
    rmSync(renamed, { recursive: true, force: true });
  }
});

test("a declared asymmetry is skipped, and every entry states a reason", () => {
  for (const [name, reason] of Object.entries(DECLARED_ASYMMETRY)) {
    assert.equal(typeof reason, "string");
    assert.ok(reason.length > 20, `${name} needs a real reason, got ${JSON.stringify(reason)}`);
  }
  // And they are genuinely one-sided in the tree — an entry that is actually
  // present on both paths is stale and should be deleted, not carried.
  const cfg = bindingsOnWorkerd(ROOT);
  const wr = bindingsInWrangler(ROOT);
  for (const name of Object.keys(DECLARED_ASYMMETRY)) {
    assert.ok(
      !(cfg.has(name) && wr.has(name)),
      `${name} is declared asymmetric but exists on both paths — delete the entry`,
    );
  }
});
