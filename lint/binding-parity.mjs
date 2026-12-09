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
// paths, or carry a declared asymmetry with a reason. On the workerd path a
// binding is declared in config.capnp or generated from the gateway's
// connections in cluster.toml (ADR-0075 §14), so both count; on the
// Cloudflare path, wrangler.toml declares it. Reading src/ rather than
// diffing the files is deliberate — an unread binding in one file is
// housekeeping, but an unread-nowhere binding difference is noise, and a READ
// binding missing on a path is a real hole.
//
// Exit 0 clean, 1 on violations.

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { GATEWAY_BINDINGS } from "../cli/lib/cluster/gateway-config.mjs";
import { gatewayHost } from "../cli/lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { configConnections, inputBindings, templateWorkers } from "../cli/lib/cluster/workerd-bindings.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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
 * Binding names declared in config.capnp by hand (the workerd path; the
 * gateway's connections are generated, `bindingsGenerated`).
 *
 * Still pattern-matched, because config.capnp is capnp text and parsing it
 * properly needs `capnp eval` — a toolchain dependency this rail should not
 * carry. The assumption is therefore stated rather than implied: in a workerd
 * config, `name = "..."` appears on BINDINGS (SCREAMING_SNAKE) and on
 * services/sockets. A service is lower-kebab ("cloister", "internet",
 * "do-storage"), except an external service a binding of the same name
 * reaches ("KEK_HELPER", ADR-0075 §14), which is that binding's name again,
 * so the set of names is the same either way.
 *
 * MIN_EXPECTED_BINDINGS guards the direction that matters. A pattern that
 * silently under-matches reports CLEAN — worse than false positives, because
 * a phantom finding gets investigated while a phantom pass gets trusted. If
 * the file's shape changes enough to break extraction, this fails loudly
 * instead of quietly certifying parity it never checked.
 */
const MIN_EXPECTED_BINDINGS = 15;

export function bindingsInConfigCapnp(root = ROOT) {
  const text = readFileSync(resolve(root, "config.capnp"), "utf8");
  const names = new Set([...text.matchAll(/name = "([A-Z][A-Z0-9_]{2,})"/g)].map((m) => m[1]));
  if (names.size < MIN_EXPECTED_BINDINGS) {
    throw new Error(
      `lint-binding-parity: extracted only ${names.size} binding(s) from config.capnp, ` +
      `expected at least ${MIN_EXPECTED_BINDINGS}. The file's shape likely changed and this ` +
      `rail can no longer read it — fix the extraction rather than lowering the floor, or ` +
      `the rail reports parity it never verified.`,
    );
  }
  return names;
}

/**
 * Binding names `cloister cluster generate` writes into the config it renders
 * for the gateway's host, gateway/config.capnp (ADR-0090 §2): one per
 * connection a Worker of this config reads, and one per input that runs in no
 * bundle and declares a serviceBinding (ADR-0075 §14), by the same rules, for
 * the Workers config.capnp marks; and, when a bundle hosts the gateway's
 * Worker, the three the render writes onto it (GATEWAY_BINDINGS). A Worker in
 * another bundle's workerd is in that bundle's config, and its names are not
 * this path's (ADR-0089). Throws when cluster.toml is missing, as the render
 * does: without it the workerd path's bindings are not known, and parity
 * would be checked against a guess.
 */
export async function bindingsGenerated(root = ROOT) {
  const file = resolve(root, "cluster.toml");
  if (!existsSync(file)) {
    throw new Error(`lint-binding-parity: ${file} not found; the workerd path's connection bindings are generated from it (ADR-0075 §14)`);
  }
  const cluster = await parseTomlToCluster(readFileSync(file, "utf8"));
  const workers = templateWorkers(readFileSync(resolve(root, "config.capnp"), "utf8"));
  const rendered = gatewayHost(cluster) === null ? [] : Object.values(GATEWAY_BINDINGS);
  return new Set([...[...configConnections(cluster, workers), ...inputBindings(cluster, workers)].map((r) => r.name), ...rendered]);
}

/** Every binding on the workerd path: declared in config.capnp, or generated. */
export async function bindingsOnWorkerd(root = ROOT) {
  return new Set([...bindingsInConfigCapnp(root), ...(await bindingsGenerated(root))]);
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

export async function findViolations(root = ROOT) {
  const read = bindingsReadInSrc(root);
  const cfg = await bindingsOnWorkerd(root);
  const wr = bindingsInWrangler(root);
  const out = [];
  for (const name of [...read].sort()) {
    if (name in DECLARED_ASYMMETRY) continue;
    const inCfg = cfg.has(name);
    const inWr = wr.has(name);
    if (inCfg && inWr) continue;
    if (!inCfg && !inWr) continue; // declared nowhere — a different problem
    out.push({ name, missingFrom: inCfg ? "wrangler.toml" : "config.capnp (declared or generated)" });
  }
  return out;
}

async function main() {
  const violations = await findViolations();
  if (violations.length === 0) {
    const n = bindingsReadInSrc().size;
    console.log("lint-binding-parity: clean ✓");
    console.log(`  ${n} binding(s) read in src/ resolve on both deployment paths`);
    console.log(`  ${Object.keys(DECLARED_ASYMMETRY).length} declared asymmetr(ies) skipped`);
    return 0;
  }
  console.error(`lint-binding-parity: ${violations.length} binding(s) exist on one path only\n`);
  for (const v of violations) {
    console.error(`  ${v.name}`);
    console.error(`    read in src/, missing from ${v.missingFrom}`);
  }
  console.error(`\n  A binding present on one path and absent on the other means code`);
  console.error(`  reading it gets a value in one deployment and undefined in the other.`);
  console.error(`  Declare it on both (empty text is fine — it declares the binding`);
  console.error(`  without committing a value), or add it to DECLARED_ASYMMETRY with the`);
  console.error(`  reason it is legitimately one-sided.`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(await main());
}
