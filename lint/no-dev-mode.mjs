#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:no-dev-mode — ADR-0042's safety rail: no configuration this repository
// ships for a deployment turns dev mode on.
//
// Every dev relaxation (the static CA bundle, the authz and passthrough
// overlays, and the lease gate's one "off", ADR-0053 rule 3) is read only when
// a Worker's `env.CLOISTER_MODE` is "dev". ADR-0042 states
// the rail: CLOISTER_MODE is unset or "prod" in every committed config, and
// the dev seams' inputs appear in no bundle. Those inputs are the keys named
// DEV_* (src/core-env.ts, src/types.ts). A dev input named otherwise is not
// read here, and is inert all the same while CLOISTER_MODE is not "dev".
//
// Each configuration is read by its parser, never as text:
//
//   - the workerd config the gateway's host serves, in each cluster directory
//     this repository ships (its own and each recipe's, as `cloister init`
//     lists them) where cluster.toml renders one: `gateway/config.capnp`,
//     which `cloister cluster generate` renders from config.capnp, the
//     template (ADR-0090 §2), evaluated with the image's code as `capnp eval`
//     gives it (lint/lib/workerd-config.mjs). A Worker sees a variable only
//     through a binding, so this is all that any placement can set for the
//     gateway: the environment a placement gives the gateway's process
//     reaches the Worker through no binding this admits;
//   - wrangler.toml, which `wrangler deploy` deploys to Cloudflare: its
//     `vars`, at the top and in each environment;
//   - the environment of every bundle in each cluster this repository ships:
//     its own cluster.toml, whose projections cluster:toml:check-drift holds to
//     it, and each recipe's, as `cloister init` lists them.
//
// It refuses:
//   - a CLOISTER_MODE that is not the literal "prod": a binding that is not
//     the text "prod" (one that takes its value from the process environment,
//     `fromEnvironment`, among them), a var that is not that string, and an
//     env row bound to a connection or read from a secret. A value the rail
//     cannot read is one it cannot show is not "dev";
//   - a DEV_* key, with any value: only a dev run supplies one;
//   - `keep_vars = true` in wrangler.toml, which keeps the vars set in
//     Cloudflare's dashboard on each deploy, CLOISTER_MODE among them
//     (wrangler's config schema, `keep_vars`).
//
// It cannot read a Cloudflare secret, which `wrangler secret put` keeps
// outside the repository. A secret named CLOISTER_MODE reaches the Worker as a
// var does.
//
// It no longer reads cluster.lock.toml or src/generated/: the lock declares no
// environment, cluster.ts is cluster.toml's projection, and the manifest names
// bindings, never their values. It used to match each file's text against
// /CLOISTER_MODE[^\n]*\bdev\b/i, which a binding written over two lines passed
// and a comment failed.
//
// Exit 0 clean, 1 on problems, 2 when a configuration cannot be read.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { isTable } from "../cli/lib/cluster/toml-shape.mjs";
import { GATEWAY_CONFIG_FILE } from "../cli/lib/cluster/gateway-config.mjs";
import { envSource } from "../cli/lib/cluster/connections.mjs";
import { envRowsOf } from "../cli/lib/cluster/hosts.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { clusterDirectories } from "./lib/clusters.mjs";
import { evalGatewayConfig } from "./lib/workerd-config.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The one dev signal (ADR-0053), and the value a deployment may give it. */
export const MODE = "CLOISTER_MODE";
export const PROD = "prod";

/** Whether `name` is a dev seam's input. */
export const isDevInput = (name) => typeof name === "string" && name.startsWith("DEV_");

/** What kind of workerd binding `binding` is: its members other than its name. */
const kindOf = (binding) => Object.keys(binding).filter((key) => key !== "name").join(", ") || "nothing";

const DEV_INPUT = "a dev seam's input, which only a dev run supplies";

/**
 * Problems in an evaluated workerd config: a Worker that binds CLOISTER_MODE
 * to anything but the text "prod", or binds a dev input at all.
 *
 * @param {{services?: Array<object>}} config as `capnp eval` gives it
 * @param {string} file what a problem calls the config
 * @returns {string[]}
 */
export function workerdProblems(config, file) {
  const problems = [];
  for (const service of config.services ?? []) {
    for (const binding of service.worker?.bindings ?? []) {
      const where = `${file}: Worker "${service.name}"`;
      if (binding.name === MODE && binding.text !== PROD) {
        const how = "text" in binding ? `to text other than "${PROD}"` : `as ${kindOf(binding)}`;
        problems.push(`${where} binds ${MODE} ${how}; a deployment leaves it unbound or binds the text "${PROD}"`);
      }
      if (isDevInput(binding.name)) problems.push(`${where} binds ${binding.name}, ${DEV_INPUT}`);
    }
  }
  return problems;
}

/** Each environment of a parsed wrangler.toml, the top level first, as `[prefix, table]`. */
function wranglerScopes(doc) {
  if (doc.env === undefined) return [["", doc]];
  if (!isTable(doc.env)) return [["", doc], ["[env] ", null]];
  return [["", doc], ...Object.entries(doc.env).map(([name, scope]) => [`[env.${name}] `, scope])];
}

/**
 * Problems in a parsed wrangler.toml: in each of its environments, the top
 * level included, keep_vars = true, a CLOISTER_MODE var that is not the string
 * "prod", and a dev input's var.
 *
 * @param {Record<string, any>} doc wrangler.toml, parsed
 * @param {string} file what a problem calls it
 * @returns {string[]}
 */
export function wranglerProblems(doc, file) {
  const problems = [];
  for (const [where, scope] of wranglerScopes(doc)) {
    if (!isTable(scope)) {
      problems.push(`${file}: ${where}is not a table, so its vars cannot be read`);
      continue;
    }
    if (scope.keep_vars === true) {
      problems.push(`${file}: ${where}keep_vars = true keeps the vars set in Cloudflare's dashboard on each deploy, ${MODE} among them`);
    }
    if (scope.vars === undefined) continue;
    if (!isTable(scope.vars)) {
      problems.push(`${file}: ${where}vars is not a table, so its vars cannot be read`);
      continue;
    }
    for (const [name, value] of Object.entries(scope.vars)) {
      if (name === MODE && value !== PROD) problems.push(`${file}: ${where}vars sets ${MODE} to something other than the string "${PROD}"`);
      if (isDevInput(name)) problems.push(`${file}: ${where}vars sets ${name}, ${DEV_INPUT}`);
    }
  }
  return problems;
}

/**
 * Problems in a parsed cluster: an env row of a bundle that sets CLOISTER_MODE
 * to anything but the literal "prod", or sets a dev input at all. The parser
 * admits exactly one of a row's value, connection and secret, so a row whose
 * value is "prod" takes it from nothing else, but where a placement reads the
 * variable from a secret, which is asked of each.
 *
 * @param {{bundles?: Array<object>}} cluster as parseTomlToCluster gives it
 * @param {string} file what a problem calls it
 * @returns {string[]}
 */
export function clusterProblems(cluster, file) {
  const problems = [];
  for (const bundle of cluster.bundles ?? []) {
    const environments = [undefined, ...(bundle.placements ?? []).map((p) => p.env)];
    for (const row of envRowsOf(bundle)) {
      const where = `${file}: bundle "${bundle.name}"`;
      const inSecret = environments.some((env) => envSource(row, bundle, env) === "secret");
      if (row.name === MODE && (inSecret || row.value !== PROD)) {
        const how = inSecret ? "from a secret" : row.connection ? "to a connection's address" : `to something other than "${PROD}"`;
        problems.push(`${where} sets ${MODE} ${how}; a deployment leaves it unset or sets the literal "${PROD}"`);
      }
      if (isDevInput(row.name)) problems.push(`${where} sets ${row.name}, ${DEV_INPUT}`);
    }
  }
  return problems;
}

/**
 * The problems in every configuration this repository ships, and what was
 * read in each. Throws when one cannot be read: the rail cannot then say that
 * none turns dev mode on.
 *
 * @param {string} [root] the repository root
 * @returns {Promise<{problems: string[], read: Array<{file: string, entries: number, of: string}>}>}
 */
export async function noDevModeProblems(root = ROOT) {
  const problems = [];
  const read = [];

  const directories = clusterDirectories(root);
  for (const directory of directories) {
    const file = posix.join(directory, "cluster.toml");
    const cluster = await parseTomlToCluster(readFileSync(join(root, file), "utf8"));
    problems.push(...clusterProblems(cluster, file));
    read.push({ file, entries: (cluster.bundles ?? []).reduce((n, b) => n + envRowsOf(b).length, 0), of: "env row(s)" });
  }

  // The config each directory's gateway host serves, where its cluster.toml
  // renders one: a directory whose cluster runs no gateway has none.
  for (const directory of directories) {
    const file = posix.join(directory, GATEWAY_CONFIG_FILE);
    if (!existsSync(join(root, file))) continue;
    const config = evalGatewayConfig(join(root, file), root);
    problems.push(...workerdProblems(config, file));
    const bindings = (config.services ?? []).reduce((n, s) => n + (s.worker?.bindings?.length ?? 0), 0);
    read.push({ file, entries: bindings, of: "binding(s)" });
  }

  const wrangler = parseToml(readFileSync(join(root, "wrangler.toml"), "utf8"));
  problems.push(...wranglerProblems(wrangler, "wrangler.toml"));
  const vars = wranglerScopes(wrangler).reduce((n, [, scope]) => n + (isTable(scope?.vars) ? Object.keys(scope.vars).length : 0), 0);
  read.push({ file: "wrangler.toml", entries: vars, of: "var(s)" });

  return { problems, read };
}

async function main() {
  let result;
  try {
    result = await noDevModeProblems();
  } catch (e) {
    console.error(`lint-no-dev-mode: a configuration could not be read, so the rail cannot say none turns dev mode on: ${e.message}`);
    process.exit(2);
  }
  if (result.problems.length > 0) {
    console.error("lint-no-dev-mode: FAIL — a configuration this repository ships turns dev mode on (ADR-0042):");
    for (const problem of result.problems) console.error(`  ✘ ${problem}`);
    console.error("\n  A dev run supplies CLOISTER_MODE=dev and the DEV_* inputs at runtime: `cloister run` names `wrangler dev` a file of the run's own.");
    process.exit(1);
  }
  console.log(`lint-no-dev-mode: OK — no dev mode in ${result.read.map((r) => `${r.file} (${r.entries} ${r.of})`).join(", ")}`);
}

if (startedAsScript(import.meta)) await main();
