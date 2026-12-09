// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/workerd-bindings.mjs — a Worker's connections, written into
// its workerd config (ADR-0070 §4, ADR-0075 §14).
//
// config.capnp declares no binding to a connection. It marks where they go:
//
//   services = [ ...,  # @cloister:connection-services  ]
//   bindings = [ ...,  # @cloister:connection-bindings cloister  ]
//
// `cloister cluster generate` replaces each marker, in the config it renders
// for the gateway's host (gateway/config.capnp, gateway-config.mjs, ADR-0090
// §2), with one binding per connection the bundle that is that Worker
// declares in cluster.toml, and one external service per
// connection to a peer outside the workerd, named `<worker>.<binding>` so
// that two Workers of one config can read bindings of one name
// (worker-connections.mjs says which, and names them). The rails read
// config.capnp with the same entries added (withConnectionBindings), so they
// check what the host runs.
//
// A peer that is not a bundle is written there too: an input that runs in no
// bundle (the LLO daemon, a host process) and declares the `serviceBinding`
// its backend reads (`inputBindings`). It gets an external service named the
// same way, on the host's own Worker, which serves the gateway's routes. So
// config.capnp declares no binding that a cluster.toml declares: what every
// cluster's gateway reads stays in it, and what one cluster declares is
// written from that cluster's file.
//
// One config is one process, so it carries the Workers of one host: that
// bundle's own Worker and the Workers it hosts (ADR-0089). `configHost` says
// which host a config is for, from the Workers it names.
//
// No address is the image's. Every external service's address in the config
// is UNWIRED_ADDRESS, and the placement gives the real one on workerd's
// command line, `--external-addr=<service>=<address>` (`hostFlags`), which
// workerd's ExternalServer documents for exactly this. Nothing can listen on port 0, so
// a connection no placement wired fails at the dial, and whatever shares the
// gateway's loopback cannot answer it.
//
// One more service is written at the services marker, into every config: the
// no-network Worker (workerd-no-network.mjs), which a cluster-tier Worker
// names as its global outbound (ADR-0013). It is written whether or not a
// Worker names it. The text is not parsed here, so which Workers a config has
// is not known to this module, and a condition on them is one the emitter and
// the rails could read differently. On the pinned workerd a Worker nothing
// names costs about 1.5 MB of memory and no measurable start time.

import { hostNameIn, inputHosts } from "./hosts.mjs";
import { bindingNameProblem, externalServiceName, workerConnections } from "./worker-connections.mjs";
import { NO_NETWORK_SERVICE, noNetworkServiceLines } from "./workerd-no-network.mjs";

/** The address of an external service no placement has wired. */
export const UNWIRED_ADDRESS = "127.0.0.1:0";

export const SERVICES_MARKER = "# @cloister:connection-services";
export const BINDINGS_MARKER = "# @cloister:connection-bindings";

const CITE = "ADR-0075 §14";

/** The marker lines of `template`, as `{index, indent, rest}`. */
function markerLines(lines, marker) {
  const out = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed !== marker && !trimmed.startsWith(`${marker} `)) return;
    out.push({ index, indent: line.slice(0, line.length - line.trimStart().length), rest: trimmed.slice(marker.length).trim() });
  });
  return out;
}

function serviceLines(row, indent) {
  return [
    `${indent}# Generated from cluster.toml (${CITE}): bundle "${row.bundle}", connection "${row.connection}".`,
    `${indent}( name = "${row.service}", external = ( address = "${UNWIRED_ADDRESS}", http = () ) ),`,
  ];
}

function bindingLines(row, indent) {
  return [
    `${indent}# Generated from cluster.toml (${CITE}): connection "${row.connection}".`,
    `${indent}( name = "${row.name}", service = "${row.service}" ),`,
  ];
}

/** Which inputs declare an input row's binding, as a generated line says it. */
const inputsSaid = (row) => `${row.inputs.length === 1 ? "input" : "inputs"} ${row.inputs.map((i) => `"${i}"`).join(", ")}`;

function inputServiceLines(row, indent) {
  return [
    `${indent}# Generated from cluster.toml (${CITE}): ${inputsSaid(row)}, serviceBinding "${row.name}".`,
    `${indent}( name = "${row.service}", external = ( address = "${UNWIRED_ADDRESS}", http = () ) ),`,
  ];
}

function inputBindingLines(row, indent) {
  return [
    `${indent}# Generated from cluster.toml (${CITE}): ${inputsSaid(row)}, serviceBinding "${row.name}".`,
    `${indent}( name = "${row.name}", service = "${row.service}" ),`,
  ];
}

/**
 * The host whose workerd config declares the Workers `names`, or null when
 * no bundle claims one of them (ADR-0089, Rails). The Workers a cluster
 * claims in one config belong to one host, as its own Worker or as Workers it
 * hosts.
 *
 * A Worker's name is private to its host, so a bundle of another host may
 * name a Worker the same. Then nothing says which host this config is for,
 * and that is refused, naming each claim.
 *
 * @param {object} cluster a parsed cluster
 * @param {string[]} names the Workers one config declares
 * @returns {string | null} the host bundle's name
 */
export function configHost(cluster, names) {
  const byName = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const claims = new Map();
  for (const b of cluster.bundles ?? []) {
    const worker = b.workerdServiceName ?? "";
    if (worker === "" || !names.includes(worker)) continue;
    const host = hostNameIn(b, byName);
    claims.set(host, [...(claims.get(host) ?? []), `"${worker}" (bundle "${b.name}")`]);
  }
  if (claims.size > 1) {
    throw new Error(
      `config.capnp's Workers are claimed in ${claims.size} hosts: ` +
        [...claims].map(([host, workers]) => `"${host}" claims ${workers.join(", ")}`).join("; ") +
        `. One config is one process, so the Workers a cluster claims in it belong to one host, and nothing declares ` +
        `which host a config is for when two claim its names. Give each host's Workers names the other does not use ` +
        `(ADR-0089, "Not decided here")`,
    );
  }
  return claims.size === 1 ? [...claims.keys()][0] : null;
}

/**
 * The connection rows of the config that declares the Workers `names`: those
 * of its host. When no bundle claims a Worker of it, every row, so each is
 * held to this config and refused by name where it is not its own.
 */
export function configConnections(cluster, names) {
  const rows = workerConnections(cluster);
  const host = configHost(cluster, names);
  return host === null ? rows : rows.filter((r) => r.host === host);
}

/**
 * The bindings the host of the config that declares the Workers `names` gives
 * its own Worker for the inputs that run in no bundle (ADR-0075 §17), one per
 * binding name, in input order.
 *
 * An input's `serviceBinding` names the binding its backend reads, in the
 * routes the host's own Worker serves. An input that runs in a bundle
 * (`inputHosts`, ADR-0089 §5) is reached through a connection to that bundle,
 * and the connection's env row of that name is the binding: nothing is
 * written for it here, and Inv 16 refuses its name when no connection binds
 * it. An input that runs in no bundle is a peer that is not one, such as the
 * LLO daemon, a host process (ADR-0002). Its binding is to an external service
 * named for the Worker and the binding (`externalServiceName`), at the
 * unwired address. No placement knows where such a peer listens, so none
 * writes its address; `task serve:local` gives the host's.
 *
 * Empty when no bundle claims a Worker of the config: no Worker of it serves
 * the routes then, and Inv 16 refuses each input's name, which nothing binds.
 *
 * Throws, by input, for a name a binding cannot have, and for one whose
 * external service's name is a Worker's in the same workerd.
 *
 * @param {object} cluster a parsed cluster
 * @param {string[]} names the Workers one config declares
 * @returns {Array<{inputs: string[], worker: string, host: string, name: string, service: string}>}
 */
export function inputBindings(cluster, names) {
  const inputs = (cluster.inputs ?? []).filter((i) => typeof i.serviceBinding === "string" && i.serviceBinding !== "");
  const host = configHost(cluster, names);
  if (inputs.length === 0 || host === null) return [];
  const bundles = cluster.bundles ?? [];
  const byName = new Map(bundles.map((b) => [b.name, b]));
  const worker = byName.get(host)?.workerdServiceName ?? "";
  if (worker === "") return [];
  const connected = new Set(configConnections(cluster, names).filter((r) => r.worker === worker).map((r) => r.name));
  const { hosts } = inputHosts(cluster.inputs ?? [], bundles);
  const rows = new Map();
  for (const input of inputs) {
    const name = input.serviceBinding;
    if (connected.has(name) || hosts.has(input.name)) continue;
    const where = `input "${input.name}" declares serviceBinding "${name}", which runs in no bundle and so is written onto Worker "${worker}" in "${host}"'s workerd`;
    const problem = bindingNameProblem(name);
    if (problem) throw new Error(`${where}: a binding is read as env.<name>, and ${problem} (${CITE})`);
    if (rows.has(name)) {
      rows.get(name).inputs.push(input.name);
      continue;
    }
    const service = externalServiceName(worker, name);
    const taken = bundles.find((b) => b.workerdServiceName === service && hostNameIn(b, byName) === host);
    if (taken) {
      throw new Error(
        `${where}, through an external service named "${service}", and bundle "${taken.name}" is the Worker of that name ` +
          `in the same workerd. A config names each service once: rename the Worker (${CITE})`,
      );
    }
    rows.set(name, { inputs: [input.name], worker, host, name, service });
  }
  return [...rows.values()];
}

/**
 * The Workers a config's text marks bindings for, as `name → marker line`.
 * The text is not parsed (the image is built with no capnp compiler), so the
 * markers are the one place it names its Workers.
 */
function markedWorkers(lines) {
  const byWorker = new Map();
  for (const m of markerLines(lines, BINDINGS_MARKER)) {
    if (m.rest === "") throw new Error(`config.capnp line ${m.index + 1}: "${BINDINGS_MARKER}" names no Worker; write the Worker's service name after it (${CITE})`);
    if (byWorker.has(m.rest)) throw new Error(`config.capnp marks the bindings of Worker "${m.rest}" twice, at lines ${byWorker.get(m.rest).index + 1} and ${m.index + 1} (${CITE})`);
    byWorker.set(m.rest, m);
  }
  return byWorker;
}

/** The names of the Workers `template` (config.capnp's text) marks bindings for. */
export function templateWorkers(template) {
  return [...markedWorkers(template.split("\n")).keys()];
}

/**
 * `template` (config.capnp's text) with each connection marker replaced by
 * the services and bindings of the Workers of the config's host, the
 * connections' and then the inputs' (`inputBindings`), and with the
 * no-network Worker written after the services.
 *
 * Throws, by name: when the services marker is not there exactly once; when a
 * Worker with connections has no bindings marker, or has two; when a marker
 * names a Worker no bundle is; and when the marked Workers are claimed in two
 * hosts. The text is not parsed here (the image
 * is built with no capnp compiler): whether the template already declares a
 * name a connection is bound under is Inv 16 (a)'s to check, on the
 * evaluated config, and a test holds this text to withConnectionBindings.
 *
 * @param {string} template
 * @param {object} cluster a parsed cluster
 * @returns {string}
 */
export function emitConnectionBindings(template, cluster) {
  const lines = template.split("\n");
  const services = markerLines(lines, SERVICES_MARKER);
  if (services.length !== 1) {
    throw new Error(`config.capnp has ${services.length} "${SERVICES_MARKER}" line(s), and needs one, in its services list: the connections' external services go there (${CITE})`);
  }
  const byWorker = markedWorkers(lines);
  const workers = new Set((cluster.bundles ?? []).map((b) => b.workerdServiceName ?? "").filter((w) => w !== ""));
  for (const worker of byWorker.keys()) {
    if (!workers.has(worker)) {
      throw new Error(`config.capnp marks the bindings of Worker "${worker}", and no bundle in cluster.toml has workerdServiceName "${worker}" (${CITE})`);
    }
  }
  // The text names its Workers only where it marks one, so the markers say
  // whose config this is. A row of that host with no marker is refused below.
  const rows = configConnections(cluster, [...byWorker.keys()]);
  for (const row of rows) {
    if (!byWorker.has(row.worker)) {
      throw new Error(
        `bundle "${row.bundle}" reads connection "${row.connection}" as "${row.name}" on Worker "${row.worker}", and config.capnp ` +
          `has no "${BINDINGS_MARKER} ${row.worker}" line in that Worker's bindings to write it at (${CITE})`,
      );
    }
  }
  const inputs = inputBindings(cluster, [...byWorker.keys()]);
  for (const row of inputs) {
    if (!byWorker.has(row.worker)) {
      throw new Error(
        `${inputsSaid(row)} declare${row.inputs.length === 1 ? "s" : ""} serviceBinding "${row.name}", which is written onto Worker ` +
          `"${row.worker}", and config.capnp has no "${BINDINGS_MARKER} ${row.worker}" line in that Worker's bindings to write it at (${CITE})`,
      );
    }
  }
  const replacement = new Map();
  replacement.set(services[0].index, [
    ...rows.filter((r) => r.external).flatMap((r) => serviceLines(r, services[0].indent)),
    ...inputs.flatMap((r) => inputServiceLines(r, services[0].indent)),
    ...noNetworkServiceLines(services[0].indent),
  ]);
  for (const [worker, m] of byWorker) {
    replacement.set(m.index, [
      ...rows.filter((r) => r.worker === worker).flatMap((r) => bindingLines(r, m.indent)),
      ...inputs.filter((r) => r.worker === worker).flatMap((r) => inputBindingLines(r, m.indent)),
    ]);
  }
  return lines.flatMap((line, index) => replacement.get(index) ?? [line]).join("\n");
}

/**
 * `config` (config.capnp evaluated to JSON) with the connections' and the
 * inputs' external services and bindings and the no-network Worker added, as
 * `emitConnectionBindings` writes them: the config the gateway's host runs,
 * less what the render writes beside them (GATEWAY_BINDINGS,
 * gateway-config.mjs), for a rail to read. Does not change `config`.
 *
 * The no-network Worker is given evaluated, by the caller: what `capnp eval`
 * prints for `noNetworkServiceValue()`. This module runs no capnp, and a copy
 * of that written by hand here would be one more thing to hold equal.
 *
 * Throws when a connection's Worker, or the Worker a connection targets, is
 * not a Worker service in `config`, when `config`'s Workers are claimed in
 * two hosts, and when `noNetwork` is not a service of the no-network Worker's
 * name.
 *
 * @param {{services?: Array<object>}} config
 * @param {object} cluster a parsed cluster
 * @param {{name: string, worker: object}} noNetwork the no-network Worker's service entry, evaluated
 */
export function withConnectionBindings(config, cluster, noNetwork) {
  if (noNetwork?.name !== NO_NETWORK_SERVICE || !noNetwork.worker) {
    throw new Error(
      `withConnectionBindings needs the no-network Worker's service entry, evaluated, and was given ${JSON.stringify(noNetwork?.name)}. ` +
        `The emitter writes that entry into every config, so the config a rail reads has it too (ADR-0013)`,
    );
  }
  const rows = configConnections(cluster, (config.services ?? []).filter((s) => s.worker).map((s) => s.name));
  const isWorker = (name) => (config.services ?? []).some((s) => s.name === name && s.worker);
  for (const r of rows) {
    if (!isWorker(r.worker)) {
      throw new Error(`bundle "${r.bundle}" names workerdServiceName "${r.worker}", and config.capnp declares no Worker service of that name (${CITE})`);
    }
    if (!r.external && !isWorker(r.service)) {
      throw new Error(
        `bundle "${r.bundle}" reads connection "${r.connection}" as "${r.name}", whose target runs inside the workerd as ` +
          `Worker "${r.service}", and config.capnp declares no Worker service of that name (${CITE})`,
      );
    }
  }
  const inputs = inputBindings(cluster, (config.services ?? []).filter((s) => s.worker).map((s) => s.name));
  for (const r of inputs) {
    if (!isWorker(r.worker)) {
      throw new Error(`bundle "${r.host}" names workerdServiceName "${r.worker}", and config.capnp declares no Worker service of that name (${CITE})`);
    }
  }
  // The shapes `capnp eval` prints for what emitConnectionBindings writes,
  // defaults included; a test holds the two equal.
  const binding = (r) => ({ name: r.name, service: { name: r.service, props: { empty: null } } });
  const external = (r) => ({ name: r.service, external: { address: UNWIRED_ADDRESS, http: { style: "host" } } });
  const services = (config.services ?? []).map((s) => {
    const own = [...rows.filter((r) => r.worker === s.name), ...inputs.filter((r) => r.worker === s.name)];
    if (own.length === 0 || !s.worker) return s;
    return { ...s, worker: { ...s.worker, bindings: [...(s.worker.bindings ?? []), ...own.map(binding)] } };
  });
  return { ...config, services: [...services, ...rows.filter((r) => r.external).map(external), ...inputs.map(external), noNetwork] };
}
