// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/gateway-host.mjs — the bundle that runs the gateway, and
// what every placement gives it (ADR-0090 §1, §4).
//
// The gateway image carries code and nothing a cluster declares: the modules
// wrangler built and one capnp file, /usr/share/cloister/code.capnp, which
// exports the code's fields of the gateway's Worker. Its command serves
// /etc/cloister/config.capnp, with /usr/share on workerd's import path, so
// `using Code = import "/cloister/code.capnp"` finds the image's code there.
// `cloister cluster generate` renders that config into the cluster
// directory's gateway/, beside gateway/gateway.json, and a placement gives the
// directory to the host, read-only, at /etc/cloister.
//
// The host is the bundle that hosts the gateway's Worker (ADR-0089 §2): the
// one whose own Worker is named GATEWAY_WORKER, the Worker config.capnp, the
// template, runs the built code as. `runsGateway` (hosts.mjs) says which, for
// the graph too: its config is the one the rails read. The parser holds it to
// what that needs (`assertGatewayHost`). The compose placement mounts the
// directory (emit-compose.mjs), and the Kubernetes one a ConfigMap of its two
// files (manifest-gateway.mjs). This module reads only cluster.toml: the
// template is the workerd driver's (gateway-config.mjs), and the render
// refuses a template whose built Worker has another name, so the two cannot
// drift apart.

import { checkableBundle, placementFor } from "./connections.mjs";
import { GATEWAY_WORKER, argsOf, importPathOf, runsGateway } from "./hosts.mjs";
import { STATE_PATH, stateName } from "./state.mjs";

export { GATEWAY_WORKER };

/** The directory of a cluster directory that `cloister cluster generate` writes what the gateway reads into. */
export const GATEWAY_DIRECTORY = "gateway";

/** Where every placement gives the gateway's host that directory, read-only. */
export const GATEWAY_MOUNT = "/etc/cloister";

/** The files of that directory: the gateway's declaration (ADR-0090 §2), and its host's workerd config, which embeds it. */
export const GATEWAY_FILES = Object.freeze({ declaration: "gateway.json", config: "config.capnp" });

/** The config the image's command serves: the one `cloister cluster generate` renders, as the host sees it. */
export const GATEWAY_CONFIG = `${GATEWAY_MOUNT}/${GATEWAY_FILES.config}`;

/** The directory the image keeps its code in, and the one workerd's import path names: `/cloister/code.capnp` is found under it. */
export const GATEWAY_IMPORT_PATH = "/usr/share";

/** The command the gateway's image starts workerd with (apko.yaml's `cmd`), and the args a host that declares them writes. */
export const GATEWAY_ARGS = Object.freeze(["serve", "--experimental", `-I${GATEWAY_IMPORT_PATH}`, GATEWAY_CONFIG]);

/**
 * The bindings the render writes onto the gateway's Worker. The workerd entry
 * reads four when it starts (src/gateway.ts): the declaration and the digests
 * of the two templates, written into the config (ADR-0090 §2, §6), and the
 * authority the host dials each binding at. The fifth, the name the host has
 * on its placement's network, is one the gateway answers to
 * (src/routes/gateway-names.ts). The config takes those last two from the
 * host's environment, where every placement sets them (`hostStart`, ADR-0075
 * §18). The host declares no env row of any of these names
 * (`workerConnections`).
 */
export const GATEWAY_BINDINGS = Object.freeze({
  declaration: "CLOISTER_GATEWAY",
  rendered: "CLOISTER_TEMPLATE_RENDERED",
  built: "CLOISTER_TEMPLATE_BUILT",
  authorities: "CLOISTER_AUTHORITIES",
  names: "CLOISTER_NAMES",
});

/**
 * The placements that give the gateway's host its directory at GATEWAY_MOUNT.
 * A microVM guest's root file system will carry it when the gateway runs as
 * one, and Knative is not given the state that the gateway keeps (ADR-0090 §4).
 */
export const GATEWAY_PLACEMENTS = Object.freeze(["compose", "kubernetes"]);

const CITE = "ADR-0090 §4";

/**
 * The bundle that runs the gateway: the host whose own Worker is the
 * gateway's, or null when no bundle declares one. A Worker's name is private
 * to its host (ADR-0089 §2), so two hosts may each name one GATEWAY_WORKER.
 * Then nothing says which runs the gateway, and that is refused, by name: one
 * host runs the gateway's Worker (ADR-0090, "Not decided here").
 *
 * @param {{bundles?: Array<object>}} cluster a parsed cluster
 * @returns {object | null}
 */
export function gatewayHost(cluster) {
  const hosts = (cluster?.bundles ?? []).filter(runsGateway);
  if (hosts.length > 1) {
    throw new Error(
      `bundles ${hosts.map((b) => `"${b.name}"`).join(" and ")} each name their own Worker "${GATEWAY_WORKER}", the ` +
        `gateway's, so nothing says which of them runs the gateway. One host runs the gateway's Worker: give the other's ` +
        `Worker another name (ADR-0090, "Not decided here")`,
    );
  }
  return hosts[0] ?? null;
}

/**
 * Why `args` do not start the gateway's image as it is built, or null when
 * they do: `serve`, the config every placement gives the host, and the import
 * path the image keeps its code under. An option beside those is
 * `hostStartProblem`'s to read (hosts.mjs).
 *
 * @param {string[]} args
 * @returns {string | null}
 */
function gatewayArgsProblem(args) {
  const configs = args.slice(1).filter((a) => !a.startsWith("-"));
  if (args[0] !== "serve" || configs.length !== 1 || configs[0] !== GATEWAY_CONFIG) {
    return `serve ${configs.length === 0 ? "no config file" : configs.map((c) => JSON.stringify(c)).join(", ")}, and the config every placement gives it is ${GATEWAY_CONFIG}, which \`cloister cluster generate\` renders`;
  }
  if (!args.some((a) => importPathOf(a) === GATEWAY_IMPORT_PATH)) {
    return `give workerd no import path ${GATEWAY_IMPORT_PATH}, under which the image keeps its code (/cloister/code.capnp, which the config imports)`;
  }
  return null;
}

/**
 * What the parser holds the gateway's host to (ADR-0090 §4): it starts the
 * image's workerd on the config a placement gives it, it declares the state
 * the gateway keeps its Durable Objects in (ADR-0078 §4), and every placement
 * of it gives it its gateway/ directory. A cluster that declares no gateway
 * host passes: it runs no gateway.
 *
 * Throws, by bundle, for each.
 *
 * @param {{bundles?: Array<object>}} cluster validated (the parseTomlToCluster shape)
 */
export function assertGatewayHost(cluster) {
  const host = gatewayHost(cluster);
  if (host === null) return;
  const name = `bundle "${host.name}"`;
  const args = argsOf(host);
  // No args: the image's own command runs, which is GATEWAY_ARGS.
  const problem = args.length === 0 ? null : gatewayArgsProblem(args);
  if (problem !== null) {
    throw new Error(
      `${name} runs the gateway's Worker, and its args ${JSON.stringify(args)} ${problem}. Declare ` +
        `args = ${JSON.stringify(GATEWAY_ARGS)}, or none, and the image's command runs (${CITE})`,
    );
  }
  if (stateName(host) === "") {
    throw new Error(
      `${name} runs the gateway's Worker, which keeps its Durable Objects at ${STATE_PATH}, and declares no state: ` +
        `each run would start them empty. Declare the state it keeps, as state = "<name>" in its [bundles.external] ` +
        `table (ADR-0078 §4)`,
    );
  }
  const rows = host.placements ?? [];
  // A bundle with no placement rows is placed as placementFor reads it, the
  // same in every environment.
  const placed = rows.length > 0
    ? rows.map((p) => ({ kind: p.kind, says: `its placement for env ${JSON.stringify(p.env)} places it on ${JSON.stringify(p.kind)}` }))
    : [placementFor(checkableBundle(host), null)].map((kind) => ({
      kind,
      says: `with no placement rows, its executionMode places it on ${JSON.stringify(kind)} in every environment`,
    }));
  for (const { kind, says } of placed) {
    if (GATEWAY_PLACEMENTS.includes(kind)) continue;
    throw new Error(
      `${name} runs the gateway's Worker, and ${says}, which does not give it its gateway/ directory at ` +
        `${GATEWAY_MOUNT}: only ${GATEWAY_PLACEMENTS.map((k) => `"${k}"`).join(" and ")} do, and its workerd ` +
        `would stop at start, with no config to serve (${CITE})`,
    );
  }
}
