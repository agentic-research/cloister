#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:binding-parity — a binding the gateway's code reads is declared on BOTH
// deployment paths, as the kind the code reads it as (cloister-9aeb3f).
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
// What the code reads is read by TypeScript's checker (lint/lib/env-reads.mjs,
// ADR-0090 §8, amended 2026-12-09): every read, in src/ and vault/src/, of a
// property `CoreEnv` or `Env` declares, with the kind of value the property's
// type is (a text, a Durable Object namespace, a service). It took the names
// from the text by a pattern until then, which counted a name written in a
// comment and missed every read through a value that had lost those types.
// Such a value is refused, except in `bindingNamed` (src/core-env.ts), the one
// reader of a binding whose name the code computes.
//
// Every name read must be declared on both paths, as the kind it is read as,
// or carry a declared asymmetry, which holds only while the code reads the
// name and one path declares it, as that kind. A name declared on neither is
// refused too: no deployment can set it, and code reading it reads nothing
// wherever it runs. The names of dev mode are the exception, and the only one:
// no shipped configuration declares them, and only a dev run supplies them
// (`isDevModeName`). Each path is read from what it deploys, by its parser:
//
//   - workerd: the config the gateway's host serves, gateway/config.capnp,
//     which `cloister cluster generate` renders from config.capnp, the
//     template, and cluster.toml (ADR-0090 §2), evaluated by capnp with the
//     code a build of this checkout writes (`evalGatewayConfig`, ADR-0090
//     §8). The bindings are the gateway's Worker's: those the template
//     declares, one for each connection and input (ADR-0075 §14), and the
//     three the render writes (ADR-0090 §6). It reads the file as committed,
//     which is what the image serves (`cluster:emit:check-drift` holds it to
//     what cluster.toml renders).
//   - Cloudflare: wrangler.toml, parsed: its [vars], [durable_objects] and
//     [[services]], at the top and in each [env.*].
//
// A name the code computes (a backend's binding or URL var, the actor's public
// key, a tenant's binding) is read through
// `bindingNamed`, so it is not one of these reads. The declaration gives those
// names, and holding each to the paths that read it, as the kind its reader
// takes, is not built yet: ADR-0090 §8, amended 2026-12-09, "Still open",
// names it as this rail's next change.
//
// Exit 0 clean, 1 on violations, 2 when a path or the code cannot be read.

import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { GATEWAY_BINDINGS, GATEWAY_CONFIG_FILE } from "../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_WORKER } from "../cli/lib/cluster/gateway-host.mjs";
import { COMPUTED_READER, envReads } from "./lib/env-reads.mjs";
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
 * same peer over HTTP via a `*_URL` var. They are declared rather than
 * suppressed — the exemption is explicit, reasoned, and greppable, matching
 * the `lint-allow-*` convention used elsewhere in this tree. Each holds only
 * while the code reads the name, one path declares it, and, where the code's
 * type names a kind, declares it as that kind: an entry that stops holding is
 * refused, so the list carries none that is stale.
 */
export const DECLARED_ASYMMETRY = {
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
  // Inverse direction from those above: CF-only, not workerd-only.
  NOTME_RECEIPTS: "wrangler-path-only: an RPC entrypoint binding (notme's ReceiptSigner, ADR-014). Same mechanism as NOTME_JWT below. `task dev` reaches it; `task serve:local` (raw workerd) falls back to RECEIPT_SIGNING_KEY, the Phase-1 env path",
  NOTME_JWT:     "wrangler-path-only: an RPC entrypoint binding (notme's JwtSigner, ADR-015). Under workerd, NOTME is a binding to an external service, the gateway's connection to notme over HTTP (ADR-0075 §14), and an RPC entrypoint binds only to a Worker in the same process, so `task serve:local` has no delegated signing. `task dev` DOES — wrangler's dev registry wires named entrypoints between separately-running `wrangler dev` sessions. VERIFIED, after this comment first claimed CF-only and was wrong: with notme's worker running, cloister's dev session prints `env.NOTME_JWT (notme-bot#JwtSigner) Worker local [connected]`",
};

/** The kind of value each member of workerd's `Worker.Binding` this rail reads gives the code. */
const WORKERD_KINDS = Object.freeze({
  text: "text",
  fromEnvironment: "text",
  json: "json",
  durableObjectNamespace: "namespace",
  service: "service",
});

/**
 * Every binding on the workerd path, with its kind: the bindings of the
 * gateway's Worker in the config the gateway's host serves,
 * gateway/config.capnp, evaluated (ADR-0090 §2, §8). That is the template's,
 * one for each connection a Worker of the config reads and each input that
 * runs in no bundle (ADR-0075 §14), and the three the render writes onto the
 * gateway's Worker (GATEWAY_BINDINGS).
 *
 * A binding's kind is the member of workerd's `Worker.Binding` it sets, read
 * through WORKERD_KINDS; a member the rail does not read keeps its own name,
 * which no read's kind is, so the rail refuses a read of it rather than guess.
 *
 * The file is read as committed, which is what the gateway's image serves.
 * `cluster:emit:check-drift` holds it to what cluster.toml renders, so a
 * binding the template declares and this file lacks is one the gateway does
 * not have until `cloister cluster generate` writes the file again.
 *
 * Throws when the file is missing, and when it declares no Worker of the
 * gateway's name, or two: without the one, the workerd path's bindings are
 * not known, and parity would be checked against a guess.
 *
 * @returns {Map<string, string>} each binding's name, and its kind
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
  const bindings = new Map();
  for (const binding of gateway[0].worker.bindings ?? []) {
    const member = Object.keys(binding).find((key) => key !== "name") ?? "nothing";
    bindings.set(binding.name, Object.hasOwn(WORKERD_KINDS, member) ? WORKERD_KINDS[member] : member);
  }
  return bindings;
}

/**
 * Every binding on the Cloudflare path, with its kind: what wrangler.toml
 * declares in [vars] (a string is a text, any other value json), in
 * [durable_objects] (a namespace) and in [[services]] (a service), at the top
 * and in each [env.*].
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
 *
 * A binding wrangler.toml declares anywhere else is not read, so a read of one
 * is reported missing from this path, never matched by a guess. Throws when
 * two of the scopes declare one name as two kinds.
 *
 * @returns {Map<string, string>} each binding's name, and its kind
 */
export function bindingsInWrangler(root = ROOT) {
  const doc = parseToml(readFileSync(resolve(root, "wrangler.toml"), "utf8"));
  const bindings = new Map();
  const add = (name, kind) => {
    if (typeof name !== "string") return;
    const before = bindings.get(name);
    if (before !== undefined && before !== kind) throw new Error(`lint-binding-parity: wrangler.toml declares ${name} as ${before} and as ${kind}`);
    bindings.set(name, kind);
  };
  const addFrom = (scope) => {
    if (!scope || typeof scope !== "object") return;
    for (const [name, value] of Object.entries(scope.vars ?? {})) add(name, typeof value === "string" ? "text" : "json");
    for (const row of scope.durable_objects?.bindings ?? []) add(row?.name, "namespace");
    for (const row of scope.services ?? []) add(row?.binding, "service");
  };
  addFrom(doc);
  for (const envScope of Object.values(doc.env ?? {})) addFrom(envScope);
  return bindings;
}

/**
 * Every violation in the checkout at `root`, whose one-sided bindings are
 * `asymmetry`'s keys.
 *
 * @returns {{ name: string, problem: string }[]} `name` is a binding's name, or,
 *   for a value of the environment's types that loses them, its `file:line`
 */
export function findViolations(root = ROOT, asymmetry = DECLARED_ASYMMETRY) {
  const { reads, erasures } = envReads(root);
  const paths = [
    { file: "wrangler.toml", bindings: bindingsInWrangler(root) },
    { file: GATEWAY_CONFIG_FILE, bindings: bindingsOnWorkerd(root) },
  ];
  const out = [];
  for (const erasure of erasures) {
    if (erasure.allowed) continue;
    out.push({
      name: erasure.at,
      problem: `\`${erasure.text}\` gives a value of CoreEnv or Env to the type ${erasure.to}, which loses their properties: ` +
        `a read past it names no binding this rail can hold to a path. Read a binding by its name, or, when the code computes the name, through ${COMPUTED_READER.name} (${COMPUTED_READER.file})`,
    });
  }
  for (const [name, { kind, at }] of [...reads].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const where = `read at ${at[0]}${at.length > 1 ? ` and ${at.length - 1} more` : ""}`;
    const declared = paths.filter(({ bindings }) => bindings.has(name));
    const as = (path) => `declared as ${path.bindings.get(name)} in ${path.file}`;
    if (Object.hasOwn(asymmetry, name)) {
      if (declared.length !== 1) {
        out.push({ name, problem: `${where}, carries a declared asymmetry, and is declared on ${declared.length === 0 ? "neither path" : "both paths: delete the entry"}` });
      } else if (kind !== null && declared[0].bindings.get(name) !== kind) {
        out.push({ name, problem: `${where} as ${kind}, and ${as(declared[0])}` });
      }
      continue;
    }
    if (declared.length === 0) {
      if (!isDevModeName(name)) out.push({ name, problem: `${where}, and declared on neither path, so no deployment can set it` });
      continue;
    }
    if (declared.length === 1) {
      const missing = paths.find((path) => !path.bindings.has(name));
      out.push({ name, problem: `${where}, ${as(declared[0])}, and missing from ${missing.file}` });
      continue;
    }
    if (kind === null) {
      out.push({ name, problem: `${where} as a type that is no kind this rail reads (a text, a Durable Object namespace, a service), so it cannot hold the two paths to it` });
      continue;
    }
    for (const path of declared) {
      if (path.bindings.get(name) !== kind) out.push({ name, problem: `${where} as ${kind}, and ${as(path)}` });
    }
  }
  for (const name of Object.keys(asymmetry).sort()) {
    if (!reads.has(name)) out.push({ name, problem: "carries a declared asymmetry, and the code reads no binding of that name: delete the entry" });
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
    const { reads, erasures } = envReads(ROOT);
    const devMode = [...reads.keys()].filter(isDevModeName);
    console.log("lint-binding-parity: clean ✓");
    console.log(`  ${reads.size - devMode.length} binding(s) the code reads by name resolve on both deployment paths, as the kind they are read as, or carry a declared asymmetry`);
    console.log(`  ${Object.keys(DECLARED_ASYMMETRY).length} declared asymmetr(ies), each read and declared on one path`);
    console.log(`  ${devMode.length} name(s) of dev mode read and declared on neither path, which only a dev run supplies`);
    console.log(`  ${erasures.length} place(s) a value of CoreEnv or Env loses their properties, each in ${COMPUTED_READER.name}`);
    return 0;
  }
  console.error(`lint-binding-parity: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  ${v.name}`);
    console.error(`    ${v.problem}`);
  }
  console.error(`\n  A binding absent from a path means code reading it gets a value in`);
  console.error(`  one deployment and undefined in the other, or, absent from both, in`);
  console.error(`  none: no deployment can set it. Declare it on both, as the kind the code`);
  console.error(`  reads: in wrangler.toml, and on the workerd path in config.capnp (a value`);
  console.error(`  of one deployment is taken fromEnvironment, ADR-0090 §5) or as a`);
  console.error(`  connection in cluster.toml, then run \`cloister cluster generate\`, which`);
  console.error(`  renders ${GATEWAY_CONFIG_FILE}. Or add it to DECLARED_ASYMMETRY with the`);
  console.error(`  reason it is legitimately one-sided.`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main());
}
