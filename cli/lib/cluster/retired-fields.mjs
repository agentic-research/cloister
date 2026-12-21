// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/retired-fields.mjs — the fields manifest/cluster.capnp keeps
// only for their ordinals, which a cluster.toml may no longer write.
//
// capnp keeps a field's ordinal for good (ADR-0004), so a retired field stays
// in cluster.capnp, and in the schemas LLO's schema-bridge writes from it.
// RETIRED is the one statement of which of them a cluster.toml may no longer
// write, what retired each, and what to write instead. Two programs read it:
// gen/cluster-toml-schema.mjs leaves each one out of the published schema, and
// toml-to-cluster.mjs refuses each one a file writes.
//
// It is a module of its own because the generator reads it. The parser loads
// the published schema, which the generator writes, and a generator that
// imported the parser could not run without its own output; nothing this
// module imports loads it (gen/test/cluster-toml-schema.test.mjs).

import { posix } from "node:path";
import { RETIRED_TENANCY } from "./hosts.mjs";
import { retiredStorageRefusal } from "./state.mjs";
import { isTable } from "./toml-shape.mjs";

/**
 * @typedef {object} KnownKey
 * @property {string} [decision] what retired it (RETIRED only)
 * @property {(key: import("./toml-schema.mjs").UndeclaredKey, raw: object) => string} refusal
 *   why the key is refused, and what to write instead
 */

/**
 * Fields capnp keeps for their ordinals (ADR-0004) that a cluster.toml may no
 * longer write, as `<struct>.<field>`: the decision that retired each, and its
 * refusal, which says what to write instead. The published schema does not
 * offer them, so the parser's key check finds each one where a file writes
 * it, and refuses it with this refusal, whatever its value.
 *
 * @type {Readonly<Record<string, KnownKey>>}
 */
export const RETIRED = Object.freeze({
  // A wire is a connection, written as a [[connections]] row and an env row
  // bound to it.
  "Cluster.wires": { decision: "ADR-0075 §9", refusal: (_key, raw) => wiresRefusal(raw) },
  // State kept across runs is a need the bundle that keeps it declares, as
  // `state` in its [bundles.external].
  "Cluster.storage": { decision: "ADR-0078 §4", refusal: (_key, raw) => retiredStorageRefusal(raw) },
  // Whether a server needs the MCP session handshake is derived from the
  // transport its server.json declares, and written on the generated backend
  // rows. The parser once overwrote a value with false without a word.
  "InputSpec.requiresSessionRetired": {
    decision: "cloister-553c39",
    refusal: ({ table }) =>
      `[${table}] sets requiresSessionRetired, which is retired: whether a server needs the MCP session ` +
      `handshake is derived from the transport its server.json declares (cloister-553c39). Remove it`,
  },
  // The bundle an input runs in need not run workerd.
  "TenancySpec.workerdId": { decision: "ADR-0089 §5", refusal: ({ table, value }) => RETIRED_TENANCY.workerdId(`[${table}]`, value) },
  "TenancySpec.sharesWorkerdWith": {
    decision: "ADR-0089 §5",
    refusal: ({ table, value }) => RETIRED_TENANCY.sharesWorkerdWith(`[${table}]`, value),
  },
  // It named the host of the upstream URL, which the route wrote as a
  // literal. A request through the binding names the authority the gateway's
  // host dials; the gateway's declaration reader refuses it in gateway.json.
  "ServiceBindingProxySpec.upstreamHost": {
    decision: "ADR-0075 §18",
    refusal: ({ row }) =>
      `route ${JSON.stringify(isTable(row) ? row.path : undefined)} sets upstreamHost, which is retired: nothing read it. ` +
      `A request through the binding names the authority the gateway's host dials. Remove upstreamHost (ADR-0075 §18)`,
  },
});

/**
 * Why `[[wires]]` is refused, naming the connection to write for each row
 * (ADR-0075 §9). A wire and a connection are one statement, and two
 * declarations of one edge are two places for it to drift.
 *
 * What a wire declared is a connection, exactly:
 *
 *   - its `binding` is an env row on the source, bound to the connection;
 *   - its `transport` has no row: a connection's carrier is derived from
 *     where its two ends run;
 *   - its target is a port: the `[[bundles.ports]]` row the target declares
 *     for its `ipcSocket` path or its `httpPort` number. A connection's
 *     appProtocol is its port's, so where the target declares no such row
 *     the refusal says to declare one. What the listener speaks is the
 *     operator's to state, not this parser's to guess.
 *
 * The connection is named after the binding, in lowercase with "-" for "_":
 * a binding was unique per source, and so is that name. Its one target is in
 * env "compose", where a wire was carried (`cloister cluster up`).
 */
function wiresRefusal(raw) {
  const wires = Array.isArray(raw.wires) ? raw.wires : [];
  const bundles = Array.isArray(raw.bundles) ? raw.bundles : [];
  const text = (v) => (typeof v === "string" ? v : "");
  const rows = wires.map((w, i) => {
    const binding = text(w?.binding);
    const from = text(w?.from);
    const to = text(w?.to);
    const name = binding.toLowerCase().replaceAll("_", "-") || `wire-${i}`;
    const head = `  [[wires]] row ${i} (${binding || "no binding"}: ${from || "?"} → ${to || "?"})`;
    const target = bundles.find((b) => b?.name === to);
    if (!target) return `${head} names "${to}", which is not a declared bundle. Remove it, or declare the bundle and write the connection below for it`;
    const ipcSocket = text(target.external?.ipcSocket);
    const httpPort = Number.isInteger(target.external?.httpPort) ? target.external.httpPort : 0;
    const ports = Array.isArray(target.ports) ? target.ports : [];
    const normal = (path) => posix.normalize(path);
    const port = ipcSocket !== ""
      ? ports.find((p) => text(p?.socket) !== "" && normal(p.socket) === normal(ipcSocket))
      : httpPort > 0 ? ports.find((p) => text(p?.socket) === "" && p?.port === httpPort) : undefined;
    const listener = ipcSocket !== "" ? `its ipcSocket ${JSON.stringify(ipcSocket)}` : httpPort > 0 ? `its httpPort ${httpPort}` : "";
    const missing = port
      ? ""
      : listener === ""
        ? `\n      "${to}" declares neither an ipcSocket nor an httpPort, so the wire named no listener: declare the [[bundles.ports]] row "${to}" serves`
        : `\n      "${to}" declares no [[bundles.ports]] row for ${listener}: declare one, with ${ipcSocket !== "" ? `socket = ${JSON.stringify(ipcSocket)}` : `port = ${httpPort}`}, expose = "cluster" and the appProtocol it speaks`;
    return [
      `${head} is written as:${missing}`,
      `      [[connections]]`,
      `      from = ${JSON.stringify(from)}`,
      `      name = ${JSON.stringify(name)}`,
      `      appProtocol = ${JSON.stringify(text(port?.appProtocol) || "<what the port speaks>")}`,
      `      [[connections.targets]]`,
      `      env = "compose"`,
      `      bundle = ${JSON.stringify(to)}`,
      `      port = ${JSON.stringify(text(port?.name) || "<the port's name>")}`,
      `    and, in bundle ${JSON.stringify(from)}'s [bundles.external]:`,
      `      [[bundles.external.env]]`,
      `      name = ${JSON.stringify(binding)}`,
      `      connection = ${JSON.stringify(name)}`,
    ].join("\n");
  });
  return (
    `cluster.toml declares [[wires]], which are retired: every edge is a [[connections]] row, ` +
    `and the name a wire's source read is an env row bound to it (ADR-0075 §9).` +
    (rows.length ? `\n${rows.join("\n")}` : ` Remove the empty \`wires\` key`)
  );
}
