#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:binding-parity — a binding read in src/ must exist on BOTH deployment
// paths (cloister-9aeb3f).
//
// CLAUDE.md says config.capnp and wrangler.toml "must stay in sync"; ADR-0001
// recorded it as a known weakness ("kept in sync manually — two sources of
// truth for bindings"). Nothing enforced it, and it had drifted: six bindings
// existed in wrangler.toml, were READ in src/, and were absent from
// config.capnp — including INTERLACE_ROOT_PUBKEY, the lease-gate authority.
//
// The consequence was not an auth bypass (ADR-0053 fails closed on absent
// authority) but a testability hole: the lease gate, disclosure HMAC and
// receipt signing could not be exercised under workerd at all, so
// `task serve:local` and `task smoke` structurally could not cover the
// surface the threat model treats as the contract.
//
// ── What this checks ──────────────────────────────────────────────────────
//
// For every binding NAME read as `env.X` in src/: it must appear on both
// paths, or carry a declared asymmetry with a reason. A name declared on
// neither is refused too: no deployment can set it, and code reading it reads
// nothing wherever it runs. Four values were in that state, read and declared
// nowhere, while the rail skipped such a name as "a different problem". The
// names of dev mode are the exception, and the only one: no shipped
// configuration declares them, and only a dev run supplies them
// (`isDevModeName`). Each path is read from what it deploys, by its parser:
//
//   - workerd: the config the gateway's host serves, gateway/config.capnp,
//     which `cloister cluster generate` renders from config.capnp, the
//     template, and cluster.toml (ADR-0090 §2), evaluated by capnp with the
//     code a build of this checkout writes (`evalGatewayConfig`, ADR-0090
//     §8). The bindings are the gateway's Worker's: those the template
//     declares, one for each connection and input (ADR-0075 §14), and the
//     three the render writes (ADR-0090 §6).
//   - Cloudflare: wrangler.toml.
//
// Reading src/ rather than diffing the files is deliberate — an unread
// binding in one file is housekeeping, but an unread-nowhere binding
// difference is noise, and a READ binding missing on a path is a real hole.
//
// It used to match the template's text with a pattern, and add a model of
// what the render writes. It reads the file as committed, which is what the
// image serves (`cluster:emit:check-drift` holds it to what cluster.toml
// renders), so a binding the template gains reaches this rail when the
// render writes it.
//
// Exit 0 clean, 1 on violations, 2 when the workerd path cannot be read.

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { GATEWAY_BINDINGS, GATEWAY_CONFIG_FILE } from "../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_WORKER } from "../cli/lib/cluster/gateway-host.mjs";
import { evalGatewayConfig } from "./lib/workerd-config.mjs";
import { isDevInput, MODE } from "./no-dev-mode.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Whether `name` is one of dev mode's (ADR-0042, ADR-0053): CLOISTER_MODE,
 * which turns it on, or one of its inputs, DEV_*, as lint:no-dev-mode reads
 * them. The code reads them, and no deployment path declares them: a dev run
 * supplies them (`.dev.vars`, `task harness:dev`), and lint:no-dev-mode keeps
 * every configuration this repository ships from turning dev mode on. Unset,
 * they read as a deployment.
 */
export const isDevModeName = (name) => name === MODE || isDevInput(name);

/**
 * Bindings that legitimately exist on ONE path only, with the reason.
 *
 * These are differences in binding MECHANISM, not missing bindings: workerd
 * wires in-process peers as service bindings, while the CF path reaches the
 * same peer over HTTP via a `*_URL` var. A rail that flagged these would cry
 * wolf on five correct declarations, so they are declared rather than
 * suppressed — the exemption is explicit, reasoned, and greppable, matching
 * the `lint-allow-*` convention used elsewhere in this tree.
 */
export const DECLARED_ASYMMETRY = {
  MACHE_MCP:     "workerd service binding, generated from the gateway's connection (ADR-0075 §14); the CF path reaches mache via MACHE_MCP_URL over HTTP",
  LSP_MCP:       "workerd service binding, generated from the llo input's serviceBinding (ADR-0075 §14); the CF path reaches LLO's LSP via LLO_MCP_URL over HTTP",
  ROSARY_BUNDLE: "workerd service binding, generated from the gateway's connection (ADR-0075 §14); the CF path reaches rosary via ROSARY_MCP_URL over HTTP",
  COMPANION:     "workerd service binding, generated from the gateway's connection (ADR-0075 §14); the CF path reaches the companion via COMPANION_URL (or a leylineNet backend's companionUrlBinding) over HTTP",
  KEK_HELPER:    "workerd-only: the local sign-only KEK helper (ADR-0014 / ADR-0019) has no CF analogue; CF uses vault slices",
  // The three the render writes onto the gateway's Worker (ADR-0090 §2, §6).
  // Only the workerd entry, src/index.ts, reads them (renderedDeclaration,
  // src/gateway.ts). The Cloudflare entry, src/cloudflare.ts, builds
  // gateway/gateway.json into the Worker with its code, so a template's
  // digest has nothing to be compared with there.
  [GATEWAY_BINDINGS.declaration]: "workerd-only: the gateway's declaration, which `cloister cluster generate` embeds in the config it renders (ADR-0090 §2); the Cloudflare entry imports gateway/gateway.json instead",
  [GATEWAY_BINDINGS.rendered]: "workerd-only: the digest of the template the config was rendered from, which the workerd entry compares with its code's (ADR-0090 §6); the Cloudflare entry is built with its declaration, and compares nothing",
  [GATEWAY_BINDINGS.built]: "workerd-only: the digest of the template the image's code was built from, written by the render from code.capnp (ADR-0090 §6); the Cloudflare entry is built with its declaration, and compares nothing",
  // Inverse direction from the five above: CF-only, not workerd-only.
  NOTME_RECEIPTS: "wrangler-path-only: an RPC entrypoint binding (notme's ReceiptSigner, ADR-014). Same mechanism as NOTME_JWT below. `task dev` reaches it; `task serve:local` (raw workerd) falls back to RECEIPT_SIGNING_KEY, the Phase-1 env path",
  NOTME_JWT:     "wrangler-path-only: an RPC entrypoint binding (notme's JwtSigner, ADR-015). Under workerd, NOTME is a binding to an external service, the gateway's connection to notme over HTTP (ADR-0075 §14), and an RPC entrypoint binds only to a Worker in the same process, so `task serve:local` has no delegated signing. `task dev` DOES — wrangler's dev registry wires named entrypoints between separately-running `wrangler dev` sessions. VERIFIED, after this comment first claimed CF-only and was wrong: with notme's worker running, cloister's dev session prints `env.NOTME_JWT (notme-bot#JwtSigner) Worker local [connected]`",
};

const SKIP_DIR = new Set(["node_modules", "generated", ".git"]);

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIR.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.ts$/.test(entry)) out.push(full);
  }
  return out;
}

/** Binding names read as `env.X` / `env["X"]` anywhere in src/. */
export function bindingsReadInSrc(root = ROOT) {
  const names = new Set();
  for (const file of walk(resolve(root, "src"))) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\benv\.([A-Z][A-Z0-9_]{2,})\b/g)) names.add(m[1]);
    for (const m of text.matchAll(/\benv\[\s*["']([A-Z][A-Z0-9_]{2,})["']\s*\]/g)) names.add(m[1]);
  }
  return names;
}

/**
 * Every binding on the workerd path: the bindings of the gateway's Worker in
 * the config the gateway's host serves, gateway/config.capnp, evaluated
 * (ADR-0090 §2, §8). That is the template's, one for each connection a Worker
 * of the config reads and each input that runs in no bundle (ADR-0075 §14),
 * and the three the render writes onto the gateway's Worker
 * (GATEWAY_BINDINGS).
 *
 * The file is read as committed, which is what the gateway's image serves.
 * `cluster:emit:check-drift` holds it to what cluster.toml renders, so a
 * binding the template declares and this file lacks is one the gateway does
 * not have until `cloister cluster generate` writes the file again.
 *
 * Throws when the file is missing, and when it declares no Worker of the
 * gateway's name, or two: without the one, the workerd path's bindings are
 * not known, and parity would be checked against a guess.
 */
export function bindingsOnWorkerd(root = ROOT) {
  const file = resolve(root, GATEWAY_CONFIG_FILE);
  if (!existsSync(file)) {
    throw new Error(
      `lint-binding-parity: ${GATEWAY_CONFIG_FILE} not found. It is the workerd config the gateway's host serves, which ` +
      `\`cloister cluster generate\` renders from cluster.toml and config.capnp (ADR-0090 §2); without it the workerd path's bindings are not known`,
    );
  }
  const gateway = (evalGatewayConfig(file, root).services ?? []).filter((service) => service.name === GATEWAY_WORKER && service.worker);
  if (gateway.length !== 1) {
    throw new Error(`lint-binding-parity: ${GATEWAY_CONFIG_FILE} declares ${gateway.length} Worker services named "${GATEWAY_WORKER}", the gateway's, and the rail reads the bindings of one`);
  }
  return new Set((gateway[0].worker.bindings ?? []).map((binding) => binding.name));
}

/**
 * Binding names declared in wrangler.toml (the Cloudflare path).
 *
 * PARSED, not regexed. The first attempt matched `name = "X"` line-anchored
 * and silently missed every Durable Object binding, because wrangler declares
 * them as INLINE tables:
 *
 *   bindings = [ { name = "BEAD_STORE", class_name = "BeadStore" }, ... ]
 *
 * The rail then reported four false violations — a lint that invents findings
 * is worse than no lint, since the fix for a phantom is to weaken the rail.
 * TOML has a parser; use it.
 */
export function bindingsInWrangler(root = ROOT) {
  const doc = parseToml(readFileSync(resolve(root, "wrangler.toml"), "utf8"));
  const names = new Set();

  const addFrom = (scope) => {
    if (!scope || typeof scope !== "object") return;
    for (const key of Object.keys(scope.vars ?? {})) names.add(key);
    for (const section of ["durable_objects", "services", "kv_namespaces", "r2_buckets", "queues"]) {
      const s = scope[section];
      const rows = Array.isArray(s) ? s : Array.isArray(s?.bindings) ? s.bindings : [];
      for (const row of rows) {
        const n = row?.binding ?? row?.name;
        if (typeof n === "string") names.add(n);
      }
    }
  };

  addFrom(doc);
  for (const envScope of Object.values(doc.env ?? {})) addFrom(envScope);
  return names;
}

export function findViolations(root = ROOT) {
  const read = bindingsReadInSrc(root);
  const cfg = bindingsOnWorkerd(root);
  const wr = bindingsInWrangler(root);
  const out = [];
  for (const name of [...read].sort()) {
    if (name in DECLARED_ASYMMETRY) continue;
    const inCfg = cfg.has(name);
    const inWr = wr.has(name);
    if (inCfg && inWr) continue;
    if (!inCfg && !inWr && isDevModeName(name)) continue;
    const missing = [...(inWr ? [] : ["wrangler.toml"]), ...(inCfg ? [] : [GATEWAY_CONFIG_FILE])];
    out.push({ name, missingFrom: missing.join(" and ") });
  }
  return out;
}

function main() {
  let violations;
  try {
    violations = findViolations();
  } catch (e) {
    // A config capnp would not evaluate says why on its stderr.
    const stderr = e.stderr?.toString?.() ?? "";
    console.error(stderr === "" ? e.message : `${e.message}\n${stderr}`);
    return 2;
  }
  if (violations.length === 0) {
    const read = bindingsReadInSrc();
    const devMode = [...read].filter(isDevModeName);
    console.log("lint-binding-parity: clean ✓");
    console.log(`  ${read.size - devMode.length} binding(s) read in src/ resolve on both deployment paths, or carry a declared asymmetry`);
    console.log(`  ${Object.keys(DECLARED_ASYMMETRY).length} declared asymmetr(ies) skipped`);
    console.log(`  ${devMode.length} name(s) of dev mode read and declared on neither path, which only a dev run supplies`);
    return 0;
  }
  console.error(`lint-binding-parity: ${violations.length} binding(s) read in src/ not declared on both deployment paths\n`);
  for (const v of violations) {
    console.error(`  ${v.name}`);
    console.error(`    read in src/, missing from ${v.missingFrom}`);
  }
  console.error(`\n  A binding absent from a path means code reading it gets a value in`);
  console.error(`  one deployment and undefined in the other, or, absent from both, in`);
  console.error(`  none: no deployment can set it. Declare it on both: in wrangler.toml,`);
  console.error(`  and on the workerd path in config.capnp (a value of one deployment is`);
  console.error(`  taken fromEnvironment, ADR-0090 §5) or as a connection in cluster.toml,`);
  console.error(`  then run \`cloister cluster generate\`, which renders ${GATEWAY_CONFIG_FILE}.`);
  console.error(`  Or add it to DECLARED_ASYMMETRY with the reason it is legitimately`);
  console.error(`  one-sided.`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main());
}
