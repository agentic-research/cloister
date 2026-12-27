#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/serve-local.mjs — `task serve:local`: the gateway on this host, as its
// image runs it, with the address of each external service its config names
// (ADR-0075 §14, ADR-0090 §2).
//
// The image serves the config `cloister cluster generate` renders for its
// cluster, gateway/config.capnp, which takes the gateway's code from the
// image's code.capnp (ADR-0090 §1). This run serves the same file, from this
// checkout's gateway/, and gives workerd the code `task build:local` builds
// into dist/cloister/: `-Idist` is to this run what `-I/usr/share` is to the
// image (GATEWAY_ARGS, cli/lib/cluster/gateway-host.mjs). The gateway
// compares the template the config was rendered from with the one the code
// was built from when it starts (§6): after an edit to config.capnp, run
// `task cluster:toml` and `task build:local` both.
//
// What the config leaves to a placement, this run gives on workerd's command
// line.
//
// - The address of each external service. The config writes none: every
//   external service in it is at 127.0.0.1:0, where nothing can listen. A
//   placement gives each one as `--external-addr=<service>=<address>`, from
//   cluster.toml (cli/lib/cluster/worker-connections.mjs, `hostStart`), to
//   the service named for the Worker and the binding (`cloister.MACHE_MCP`).
//   This run gives each the address its peer listens at on this host
//   (`hostRunAddresses`). A peer that is a bundle reached at a TCP port,
//   mache and notme-identity, listens where a run on this host gives that
//   port: loopback, at the port's own number (`hostTarget`, ADR-0078 §5).
//   This run reads it from cluster.toml, so a port moved there moves here
//   too, and it is the address mache's args name, which the dev launcher
//   starts it with. Every other peer is in HAND_ADDRESSES, at the address
//   the command named beside it listens on: rosary and the companion, which
//   listen on unix sockets where a placement runs them; the LLO daemon and
//   canonical-hours, which run in no bundle, though their services are
//   written from their inputs the same way (`cloister.LSP_MCP`,
//   `cloister.CANONICAL_HOURS_MCP`); and the key helper, which config.capnp
//   declares (`KEK_HELPER`).
// - Where the Durable Objects are kept. The config keeps them at /data, the
//   state every placement gives the gateway (ADR-0078 §4). This run keeps
//   them in a directory of this host's: CLOISTER_DO_PATH, else /data/do,
//   where host runs have always kept them (ADR-0023), and the directory
//   `task do:harden` locks down. It is given as
//   `--directory-path=do-storage=<path>`, and must exist.
// - Where the gateway listens. The config writes a socket for each port its
//   host declares, at every address for a TCP one, as a container's network
//   reaches it there. This run is on the operator's machine, so it gives each
//   the address a run on this host gives a bundle's port
//   (`hostRunSockets`): loopback, at the port's own number (ADR-0078 §5,
//   amended 2026-12-26), as `--socket-addr=<port's name>=<address>`.
//
// And in workerd's environment, what a placement writes for the gateway's
// host, where this host keeps the certificates it trusts, and nothing else
// of this shell's (`serveEnvironment`):
//
// - The gateway's configuration values (ADR-0090 §5). The config takes each
//   one cloister-router declares in cluster.toml from the environment, and
//   binds every other to the empty text. A placement sets a declared literal,
//   and so does this run. A declared secret is the value of the variable
//   compose reads it from (`secretVariables`, ADR-0074 §4): the one the
//   secret names, in this shell. So one variable holds a secret however the
//   compose env is run, and this run stops, naming it, while it is unset or
//   empty, as compose does.
// - The authority of each address this run gives (ADR-0075 §18), which the
//   gateway names in every request through the binding that reaches it:
//   CLOISTER_AUTHORITIES, a JSON object from the binding's name to the
//   authority, as every placement sets it (`hostStart`). Each binding is read
//   from the config this run serves (`gatewayServiceBindings`), so the
//   template's `KEK_HELPER` and the inputs that run in no bundle are named
//   too. The gateway refuses to start without it. The other variable every
//   placement sets, CLOISTER_NAMES, is empty: this host's network gives the
//   gateway no name, and it is reached by an address or as localhost.
// - Where the certificates the gateway trusts are, when this host says so:
//   SSL_CERT_FILE and SSL_CERT_DIR, each as this shell holds it, when it is
//   set and not empty. The gateway asks for an https:// URL through
//   config.capnp's "internet", which checks the server's certificate against
//   the ones the place workerd runs in trusts (ADR-0013, amended
//   2026-12-20). workerd reads those from a file and a directory built into
//   it, or from the ones these two variables name (TRUSTED_CERTIFICATES,
//   cli/lib/cluster/trusted-certificates.mjs), and has no flag for either.
//   The image names its file by the first (apko.yaml). A host that keeps its
//   certificates elsewhere says so by the same two, to every program that
//   reads them, and this run hands that on.
//
// workerd reads other variables of its own, which no placement sets:
// WORKERD_ALL_AUTOGATES turns every autogate on for every Worker in the
// process (ADR-0013, Inv 21). So every other variable of this shell's is
// left out.
//
// dev/test/serve-local.test.mjs holds the names to the external services of
// the root's gateway/config.capnp, and runs workerd on a rendered config
// with these arguments. Both directions matter. workerd stops before it
// serves when a flag names a service its config does not define, and an
// external service with no flag stays at 127.0.0.1:0 and fails at its first
// dial.
//
// Arguments after `--` (`task serve:local -- …`) go to workerd after these,
// except an address workerd would read from them, which this run takes
// (`takeAddresses`): `task serve:local --
// --external-addr=cloister.MACHE_MCP=127.0.0.1:9000` moves one peer for that
// run, and the gateway names the moved address in its requests to it. Given
// to workerd past this run, the flag would move the peer and not the
// authority the gateway names. One that moves a socket of the gateway's own
// (`--socket-addr`) goes to workerd as it is: nothing else reads that
// address, and workerd takes the last it is given for a socket.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";

import { endWith, listenForStop, stopSignalHeard } from "../cli/lib/child-processes.mjs";
import { secretVariableLines, secretVariables } from "../cli/lib/cluster/compose-placement.mjs";
import { envSource, hostAddresses, hostTarget, rowValue } from "../cli/lib/cluster/connections.mjs";
import { GATEWAY_BINDINGS, GATEWAY_CONFIG_FILE, gatewayServiceBindings } from "../cli/lib/cluster/gateway-config.mjs";
import { gatewayHost } from "../cli/lib/cluster/gateway-host.mjs";
import { GATEWAY_TEMPLATE } from "../cli/lib/cluster/generate.mjs";
import { gatewayValueRows } from "../cli/lib/cluster/hosts.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { trustedCertificateVariables } from "../cli/lib/cluster/trusted-certificates.mjs";
import { addressFlags, authorityOf, hostBindings } from "../cli/lib/cluster/worker-connections.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { signalStatus } from "../cli/lib/stop-signals.mjs";

/**
 * Where each peer of the gateway that cluster.toml gives no TCP address on
 * this host listens when a contributor starts it here, by the external
 * service that reaches it.
 */
export const HAND_ADDRESSES = Object.freeze({
  // `rsry serve --transport http --port 8383`, rosary's MCP server. A
  // placement runs it on its unix socket, which a run on this host does not
  // make.
  "cloister.ROSARY_BUNDLE": "127.0.0.1:8383",
  // `task companion:stub` (dev/stub-companion.mjs). A placement runs the
  // companion on its unix socket too.
  "cloister.COMPANION": "127.0.0.1:8385",
  // `leyline daemon --mcp-port 8384`, the LLO daemon (GETTING-STARTED.md §6a).
  "cloister.LSP_MCP": "127.0.0.1:8384",
  // `task dev` (eve dev) in canonical-hours, at its default port
  // (docs/tenants/canonical-hours-mcp.md).
  "cloister.CANONICAL_HOURS_MCP": "127.0.0.1:2000",
  // `task helper:start`, the leyline-sign-helper (ADR-0019).
  KEK_HELPER: "127.0.0.1:8786",
});

/**
 * Where the gateway, run on this host, reaches each peer, by the external
 * service that reaches it. A peer that is a bundle reached at a TCP port is
 * where a run on this host gives that port, read from cluster.toml
 * (`hostTarget`, ADR-0078 §5); every other is HAND_ADDRESSES's. Throws for a
 * service both name: cluster.toml gives that one, and a hand entry would
 * repeat it.
 *
 * @param {object} cluster a parsed cluster
 * @returns {Record<string, string>}
 */
export function hostRunAddresses(cluster) {
  const host = gatewayHost(cluster);
  const declared = {};
  for (const row of host === null ? [] : hostBindings(cluster, host)) {
    const { address } = hostTarget(cluster, row.bundle, row.connection);
    if (!address) continue;
    const at = `${address.host}:${address.number}`;
    if (Object.hasOwn(HAND_ADDRESSES, row.service)) {
      throw new Error(`HAND_ADDRESSES gives ${row.service}, which cluster.toml gives this host as ${at}: remove it there`);
    }
    declared[row.service] = at;
  }
  return { ...declared, ...HAND_ADDRESSES };
}

/**
 * Where the gateway, run on this host, listens, by the socket of its config:
 * each TCP port of its host at the address a run on this host gives a
 * bundle's port (`hostAddresses`, ADR-0078 §5), this host's loopback at the
 * port's own number. The render names a socket for its port. A port served
 * on a unix socket is left at the path the config writes.
 *
 * @param {object} cluster a parsed cluster
 * @returns {Record<string, string>}
 */
export function hostRunSockets(cluster) {
  const { ports } = hostAddresses(gatewayHost(cluster));
  return Object.fromEntries([...ports].map(([name, at]) => [name, `${at.host}:${at.number}`]));
}

/**
 * The arguments given after `--`, as the addresses this run moves and what it
 * passes on to workerd. Each address workerd would read from them
 * (`addressFlags`, in any spelling workerd documents) gives its service that
 * address in place of the one this run would give it, and the last given for
 * a service wins, as in workerd. Every other argument goes to workerd as it
 * is: one workerd reads as no address, it refuses or reads as something else.
 *
 * @param {string[]} argv
 * @returns {{moved: Record<string, string>, rest: string[]}}
 */
export function takeAddresses(argv) {
  const flags = addressFlags(argv);
  const taken = new Set(flags.flatMap((f) => Array.from({ length: f.length }, (_, k) => f.at + k)));
  return {
    moved: Object.fromEntries(flags.map((f) => [f.service, f.address])),
    rest: argv.filter((_, i) => !taken.has(i)),
  };
}

/**
 * The authority the gateway names in a request through each of its
 * bindings, for a run that gives `addresses` (ADR-0075 §18): for each service
 * binding of its Worker (`gatewayServiceBindings`) whose service is given an
 * address, that address's (`authorityOf`). A binding whose service is given
 * none is left out, and the gateway names `localhost` through it.
 *
 * Throws for an address no authority can name (`authorityOf`).
 *
 * @param {Array<{name: string, service: string}>} bindings
 * @param {Readonly<Record<string, string>>} addresses service name → address
 * @returns {Record<string, string>}
 */
export function hostRunAuthorities(bindings, addresses) {
  const out = {};
  for (const { name, service } of bindings) {
    if (Object.hasOwn(addresses, service)) out[name] = authorityOf(addresses[service]);
  }
  return out;
}

/** The directory `task build:local` writes cloister/code.capnp under, as `-I/usr/share` holds it in the image. */
export const BUILD_IMPORT_PATH = "dist";

/** The disk service config.capnp keeps the Durable Objects in. */
export const STORE_SERVICE = "do-storage";

/** Where a run on this host keeps the Durable Objects when CLOISTER_DO_PATH names no directory. */
export const HOST_STORE = "/data/do";

/**
 * The directory this run keeps the Durable Objects in: CLOISTER_DO_PATH, or
 * HOST_STORE when it is unset or empty, as `task do:harden` reads it. Throws
 * for a path that is not absolute: workerd would resolve it against the
 * directory it was started in.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function hostStore(env = process.env) {
  const path = env.CLOISTER_DO_PATH || HOST_STORE;
  if (!isAbsolute(path)) {
    throw new Error(`CLOISTER_DO_PATH must be an absolute path, and is ${JSON.stringify(path)}: workerd would resolve it against the directory it was started in`);
  }
  return path;
}

/**
 * workerd's environment for a run on this host: what a placement writes for
 * the gateway's host, where the host keeps the certificates it trusts, and
 * nothing else of `env`. Each configuration value the
 * host declares as a literal is set to it, as a placement sets it
 * (ADR-0090 §5). One it declares as a secret is the value of the variable
 * compose reads it from (`secretVariables`, ADR-0074 §4): `env`'s variable of
 * the name the compose env gives the secret, whatever the row is called. And
 * the authority of each address the run gives (`hostRunAuthorities`) is
 * GATEWAY_BINDINGS.authorities, and GATEWAY_BINDINGS.names is empty: the
 * run's network gives the host no name (ADR-0075 §18). The file and the directory
 * workerd reads the certificates it trusts from are the host's to name: each
 * of TRUSTED_CERTIFICATES's two variables is passed as `env` holds it, when
 * it is set and not empty (ADR-0013, amended 2026-12-20). workerd reads other
 * variables of its own, which no placement sets, so the rest of `env` is
 * left out.
 *
 * Throws when `env` lacks a secret's variable, or holds it empty, naming each
 * one: compose refuses to start then, and a gateway started without a key it
 * declares is not the one declared. Throws for a secret row no variable can
 * be named for, as `cloister cluster generate` does (`secretVariables`).
 *
 * @param {object} cluster a parsed cluster
 * @param {Record<string, string | undefined>} env
 * @param {Readonly<Record<string, string>>} authorities binding name → authority
 * @returns {Record<string, string>}
 */
export function serveEnvironment(cluster, env = process.env, authorities = {}) {
  const host = gatewayHost(cluster);
  /** @type {Record<string, string>} */
  const out = {};
  // Where the host keeps its certificates, before what a placement writes:
  // a declared value of either name would be the placement's.
  Object.assign(out, trustedCertificateVariables(env));
  const secrets = secretVariables(host === null ? [] : [host]);
  const byRow = new Map([...secrets.values()].map((s) => [s.row, s]));
  const lacking = new Set();
  for (const row of host === null ? [] : gatewayValueRows(host)) {
    if (envSource(row) !== "secret") {
      out[row.name] = rowValue(row, hostAddresses(host));
      continue;
    }
    const secret = byRow.get(row.name);
    if (!secret) throw new Error(`bundle "${host.name}" env "${row.name}" takes its value from secret "${row.secret}", and no variable was named for it`);
    const value = env[secret.variable];
    if (value === undefined || value === "") lacking.add(secret.variable);
    else out[row.name] = value;
  }
  if (lacking.size > 0) {
    const lines = secretVariableLines(secrets).filter((l) => lacking.has(l.variable));
    const one = lines.length === 1;
    throw new Error(
      `${one ? "a secret" : `${lines.length} secrets`} the gateway's host reads ${one ? "has" : "have"} no value in this shell: ` +
        `${one ? "its variable is" : "their variables are"} unset or empty. A secret is read from the variable compose reads it from, ` +
        "and compose refuses to start without it too (ADR-0074 §4):\n" +
        lines.map((l) => `  ${l.text}`).join("\n"),
    );
  }
  out[GATEWAY_BINDINGS.authorities] = JSON.stringify(authorities);
  out[GATEWAY_BINDINGS.names] = "";
  return out;
}

/**
 * workerd's arguments for a run of a rendered gateway config: the image's
 * command (GATEWAY_ARGS) with this run's config and import path, then where
 * the store is kept, a flag per external service, one per socket, and what
 * follows `--`.
 *
 * @param {object} [run]
 * @param {string} [run.config] the rendered config to serve
 * @param {string} [run.importPath] the directory that holds cloister/code.capnp
 * @param {string | null} [run.store] the directory the Durable Objects are kept in, or null to leave the config's
 * @param {Readonly<Record<string, string>>} [run.addresses] service name → address (`hostRunAddresses`)
 * @param {Readonly<Record<string, string>>} [run.sockets] socket name → the address it listens at (`hostRunSockets`)
 * @param {string[]} [run.extra] arguments given after `--`, last
 * @returns {string[]}
 */
export function serveArgs({ config = GATEWAY_CONFIG_FILE, importPath = BUILD_IMPORT_PATH, store = HOST_STORE, addresses = {}, sockets = {}, extra = [] } = {}) {
  return [
    "serve",
    "--experimental",
    `-I${importPath}`,
    config,
    ...(store === null ? [] : [`--directory-path=${STORE_SERVICE}=${store}`]),
    ...Object.entries(addresses).map(([service, address]) => `--external-addr=${service}=${address}`),
    ...Object.entries(sockets).map(([socket, address]) => `--socket-addr=${socket}=${address}`),
    ...extra,
  ];
}

/**
 * The path of the workerd binary this repository depends on, for this
 * platform, as the workerd package exports it. The package is CommonJS and
 * the path is its exports' `default`; `import()` would yield the exports
 * object itself. Running the binary directly, not through a package
 * manager's wrapper, means a signal sent here reaches the process that serves.
 *
 * @returns {string}
 */
export function workerdBinary() {
  return createRequire(import.meta.url)("workerd").default;
}

async function main(argv) {
  const missing = [
    [GATEWAY_CONFIG_FILE, "run `task cluster:toml`, which renders it from cluster.toml"],
    [join(BUILD_IMPORT_PATH, "cloister", "code.capnp"), "run `task build:local`, which builds the gateway's code"],
  ].filter(([file]) => !existsSync(file));
  let store;
  try {
    store = hostStore();
  } catch (e) {
    missing.push([null, e.message]);
  }
  if (missing.length > 0) {
    for (const [file, fix] of missing) console.error(`serve:local: ${file === null ? fix : `${file} not found: ${fix}`}`);
    process.exit(1);
  }
  const cluster = await parseTomlToCluster(readFileSync("cluster.toml", "utf8"));
  let addresses, environment, extra;
  try {
    const { moved, rest } = takeAddresses(argv);
    addresses = { ...hostRunAddresses(cluster), ...moved };
    const authorities = hostRunAuthorities(gatewayServiceBindings(readFileSync(GATEWAY_TEMPLATE, "utf8"), cluster), addresses);
    environment = serveEnvironment(cluster, process.env, authorities);
    extra = rest;
  } catch (e) {
    console.error(`serve:local: ${e.message}`);
    process.exit(1);
  }
  const workerd = workerdBinary();
  const child = spawn(workerd, serveArgs({ store, addresses, sockets: hostRunSockets(cluster), extra }), { stdio: "inherit", env: environment });
  // Each signal that asks this to stop asks workerd to, and this ends when
  // workerd does: by the first of them (`endWith`), or with workerd's status
  // when none asked. One this did not hear (SIGQUIT, once) ended this and left
  // workerd serving.
  const askWorkerd = () => child.kill("SIGTERM");
  listenForStop({ streams: [], onStop: askWorkerd, onSignalAgain: askWorkerd });
  child.on("error", (e) => {
    console.error(`serve:local: could not start ${workerd}: ${e.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    const stopped = stopSignalHeard();
    endWith(stopped !== null ? signalStatus(stopped) : code ?? signalStatus(signal), { now: true });
  });
}

if (startedAsScript(import.meta)) await main(process.argv.slice(2));
