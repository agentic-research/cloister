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
// gen/emit-workerd-config.mjs replaces each marker, in the config the image
// ships (dist/config.capnp), with one binding per connection the bundle that
// is that Worker declares in cluster.toml, and one external service per
// connection to a peer outside the workerd (worker-connections.mjs says
// which). The rails read config.capnp with the same entries added
// (withConnectionBindings), so they check what the image runs.
//
// No address is the image's. Every external service's address in the config
// is UNWIRED_ADDRESS, and the placement gives the real one on workerd's
// command line, `--external-addr=<name>=<address>`, which workerd's
// ExternalServer documents for exactly this. Nothing can listen on port 0, so
// a connection no placement wired fails at the dial, and whatever shares the
// gateway's loopback cannot answer it.

import { workerConnections } from "./worker-connections.mjs";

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
    `${indent}( name = "${row.name}", external = ( address = "${UNWIRED_ADDRESS}", http = () ) ),`,
  ];
}

function bindingLines(row, indent) {
  return [
    `${indent}# Generated from cluster.toml (${CITE}): connection "${row.connection}".`,
    `${indent}( name = "${row.name}", service = "${row.service}" ),`,
  ];
}

/**
 * `template` (config.capnp's text) with each connection marker replaced by
 * the services and bindings of `cluster`'s Workers.
 *
 * Throws, by name: when the services marker is not there exactly once; when a
 * Worker with connections has no bindings marker, or has two; and when a
 * marker names a Worker no bundle is. The text is not parsed here (the image
 * is built with no capnp compiler): whether the template already declares a
 * name a connection is bound under is Inv 16 (a)'s to check, on the
 * evaluated config, and a test holds this text to withConnectionBindings.
 *
 * @param {string} template
 * @param {object} cluster a parsed cluster
 * @returns {string}
 */
export function emitConnectionBindings(template, cluster) {
  const rows = workerConnections(cluster);
  const lines = template.split("\n");
  const services = markerLines(lines, SERVICES_MARKER);
  if (services.length !== 1) {
    throw new Error(`config.capnp has ${services.length} "${SERVICES_MARKER}" line(s), and needs one, in its services list: the connections' external services go there (${CITE})`);
  }
  const bindings = markerLines(lines, BINDINGS_MARKER);
  const byWorker = new Map();
  for (const m of bindings) {
    if (m.rest === "") throw new Error(`config.capnp line ${m.index + 1}: "${BINDINGS_MARKER}" names no Worker; write the Worker's service name after it (${CITE})`);
    if (byWorker.has(m.rest)) throw new Error(`config.capnp marks the bindings of Worker "${m.rest}" twice, at lines ${byWorker.get(m.rest).index + 1} and ${m.index + 1} (${CITE})`);
    byWorker.set(m.rest, m);
  }
  const workers = new Set((cluster.bundles ?? []).map((b) => b.workerdServiceName ?? "").filter((w) => w !== ""));
  for (const worker of byWorker.keys()) {
    if (!workers.has(worker)) {
      throw new Error(`config.capnp marks the bindings of Worker "${worker}", and no bundle in cluster.toml has workerdServiceName "${worker}" (${CITE})`);
    }
  }
  for (const row of rows) {
    if (!byWorker.has(row.worker)) {
      throw new Error(
        `bundle "${row.bundle}" reads connection "${row.connection}" as "${row.name}" on Worker "${row.worker}", and config.capnp ` +
          `has no "${BINDINGS_MARKER} ${row.worker}" line in that Worker's bindings to write it at (${CITE})`,
      );
    }
  }
  const replacement = new Map();
  replacement.set(services[0].index, rows.filter((r) => r.external).flatMap((r) => serviceLines(r, services[0].indent)));
  for (const [worker, m] of byWorker) {
    replacement.set(m.index, rows.filter((r) => r.worker === worker).flatMap((r) => bindingLines(r, m.indent)));
  }
  return lines.flatMap((line, index) => replacement.get(index) ?? [line]).join("\n");
}

/**
 * `config` (config.capnp evaluated to JSON) with the connections' external
 * services and bindings added, as `emitConnectionBindings` writes them: the
 * config the image runs, for a rail to read. Does not change `config`.
 *
 * Throws when a connection's Worker, or the Worker a connection targets, is
 * not a Worker service in `config`.
 *
 * @param {{services?: Array<object>}} config
 * @param {object} cluster a parsed cluster
 */
export function withConnectionBindings(config, cluster) {
  const rows = workerConnections(cluster);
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
  const services = (config.services ?? []).map((s) => {
    const own = rows.filter((r) => r.worker === s.name);
    if (own.length === 0 || !s.worker) return s;
    // The shapes `capnp eval` prints for what emitConnectionBindings writes,
    // defaults included; a test holds the two equal.
    const added = own.map((r) => ({ name: r.name, service: { name: r.service, props: { empty: null } } }));
    return { ...s, worker: { ...s.worker, bindings: [...(s.worker.bindings ?? []), ...added] } };
  });
  const external = rows.filter((r) => r.external).map((r) => ({ name: r.name, external: { address: UNWIRED_ADDRESS, http: { style: "host" } } }));
  return { ...config, services: [...services, ...external] };
}
