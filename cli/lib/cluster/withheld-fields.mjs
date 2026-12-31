// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/withheld-fields.mjs — the fields manifest/cluster.capnp
// declares that a cluster.toml may not write.
//
// A field is in cluster.capnp for good once it has an ordinal (ADR-0004), and
// so in the schemas LLO's schema-bridge writes from it. Some are retired:
// nothing reads them any more, and capnp keeps them for their ordinals. Some
// are declared ahead of what will read them. A value written in either
// changes nothing, so a file that writes one says something cloister does not
// do. WITHHELD is the one statement of which fields a cluster.toml may not
// write, the decision that withholds each, and what to write instead. Two
// programs read it: gen/cluster-toml-schema.mjs leaves each one out of the
// published schema, and toml-to-cluster.mjs refuses each one a file writes.
// A field declared ahead of its reader leaves the table in the change that
// reads it.
//
// It is a module of its own because the generator reads it. The parser loads
// the published schema, which the generator writes, and a generator that
// imported the parser could not run without its own output; nothing this
// module imports loads it (gen/test/cluster-toml-schema.test.mjs).

import { posix } from "node:path";
import { RETIRED_TENANCY, retiredEntryPointRefusal } from "./hosts.mjs";
import { retiredStorageRefusal } from "./state.mjs";
import { isTable } from "./toml-shape.mjs";

/**
 * @typedef {object} WithheldField
 * @property {string} decision the decision that withholds it
 * @property {(key: import("./toml-schema.mjs").UndeclaredKey, raw: object) => string} refusal
 *   why the key is refused, and what to write instead
 */

/**
 * Fields cluster.capnp declares that a cluster.toml may not write, as
 * `<struct>.<field>`: the decision that withholds each, and its refusal, which
 * says what to write instead. The published schema does not offer them, so the
 * parser's key check finds each one where a file writes it, and refuses it
 * with this refusal, whatever its value.
 *
 * @type {Readonly<Record<string, WithheldField>>}
 */
export const WITHHELD = Object.freeze({
  // ── Retired: nothing reads it, and capnp keeps it for its ordinal ─────────
  // A wire is a connection, written as a [[connections]] row and an env row
  // bound to it.
  "Cluster.wires": { decision: "ADR-0075 §9", refusal: (_key, raw) => wiresRefusal(raw) },
  // An edge named two tenants and the label of what passes between them. A
  // connection names the port it reaches, which states the label.
  "Cluster.edges": {
    decision: "ADR-0069 §4",
    refusal: () =>
      `cluster.toml declares [[edges]], which are retired: nothing read an edge. What one bundle reaches of another is a ` +
      `[[connections]] row, to a [[bundles.ports]] row the other declares, and its appProtocol is that port's ` +
      `(ADR-0069 §4, amended 2026-12-26). Remove [[edges]]`,
  },
  // State kept across runs is a need the bundle that keeps it declares, as
  // `state` in its [bundles.external].
  "Cluster.storage": { decision: "ADR-0078 §4", refusal: (_key, raw) => retiredStorageRefusal(raw) },
  // A grant is one tier's word for what a bundle needs. A launch plan derives
  // the ones it gives from the ports and connections the bundle declares.
  "Bundle.confinement": {
    decision: "ADR-0078 §9",
    refusal: ({ row, value }) => retiredConfinementRefusal(isTable(row) ? row.name : undefined, value),
  },
  // Each said where a bundle listens, which its port row says with what is
  // spoken there and who may reach it.
  "ExternalBundle.ipcSocket": { decision: "ADR-0075 §22", refusal: (_key, raw) => listenersRefusal(raw) },
  "ExternalBundle.httpPort": { decision: "ADR-0075 §22", refusal: (_key, raw) => listenersRefusal(raw) },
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
  // It held an mcpProxy backend's protocol mode as text, and the proxy read
  // every text but "next" and "auto" as "current". The mode is protocolMode,
  // which holds the modes the proxy implements and no other; the gateway's
  // declaration reader refuses a value in gateway.json.
  "HttpForwardBackend.protocolModeRetired": {
    decision: "ADR-0015, amended 2026-12-23",
    refusal: ({ row }) =>
      `backend ${JSON.stringify(isTable(row) ? row.name : undefined)} sets protocolModeRetired, which is retired: ` +
      `the backend's mode is protocolMode, one of "current", "next" and "auto" (ADR-0015, amended 2026-12-23). ` +
      `Remove protocolModeRetired`,
  },
  // It put a bundle in another's network namespace, for a program that serves
  // on loopback alone. The port says so now, and its placement presents it.
  "PlacementSpec.sharesNetworkOf": {
    decision: "ADR-0091 §4",
    refusal: ({ row }, raw) => {
      const bundle = (Array.isArray(raw.bundles) ? raw.bundles : []).find((b) => isTable(b) && Array.isArray(b.placements) && b.placements.includes(row));
      return (
        `bundle ${JSON.stringify(bundle?.name)} placement env ${JSON.stringify(isTable(row) ? row.env : undefined)} sets ` +
        `sharesNetworkOf, which is retired: a bundle in another's network namespace reaches all that the other does, and ` +
        `each has a namespace of its own now. Where the bundle serves a port on loopback alone, write loopbackOnly = true ` +
        `on that [[bundles.ports]] row, and \${CLOISTER_ADDR_<port>} where its program is told to listen. Remove ` +
        `sharesNetworkOf (ADR-0091 §4)`
      );
    },
  },
  // A Worker's code is declared where workerd reads it, in its host's workerd
  // config. The parser refused only a path that was not empty.
  "WorkerdBundle.entryPoint": {
    decision: "ADR-0089 §3",
    refusal: ({ row }) => retiredEntryPointRefusal(isTable(row) ? row.name : undefined),
  },

  // ── Unread: declared ahead of what will read it ───────────────────────────
  // Where an input runs is `host`, and a bundle that runs once per tenant
  // says `perTenant`. Step 1 of ADR-0030 §A5, which would take a mode from
  // the input's server.json, is not built.
  "TenancySpec.mode": {
    decision: "ADR-0030 §A5",
    refusal: ({ table }) =>
      `[${table}] sets mode, which nothing reads: host names the bundle an input runs in, and with no host it runs in ` +
      `the bundle of its own name or outside the cluster; a bundle that runs once per tenant says perTenant = true ` +
      `(ADR-0030 §A5, amended 2026-12-21). Remove mode`,
  },
  // A credential reaches an input only through a transport that carries one.
  "Connection.vaultSlice": {
    decision: "ADR-0051 §5",
    refusal: ({ table }) =>
      `[${table}] sets vaultSlice, which nothing reads: no transport cloister dials carries a credential yet, ` +
      "and a uds connection needs none (ADR-0051 §5). Remove vaultSlice. An input whose server asks for a credential " +
      "names the vault service that sends it, as its vaultService (ADR-0092 §6)",
  },
});

// What a bundle declares in place of each grant of a confinement/v1 document,
// by the document's key.
const IN_PLACE_OF_A_GRANT = Object.freeze({
  fs: "set workspace, which is given at /work, or state, which is given at /data, in [bundles.external]",
  network:
    'write a [[connections]] row for each port it dials, and set outside = "any" in [bundles.external] if it calls hosts ' +
    "outside the cluster",
  port: "write a [[bundles.ports]] row for each port it listens on",
  credentialSource: "write an env row that names a secret",
  unixSocket:
    "write the [[bundles.ports]] and [[connections]] rows its sockets are for, which `cloister runtime plan` " +
    "derives each grant from",
});

/**
 * Why a bundle's `[bundles.confinement]` is refused, and what to write in
 * place of each grant it holds (ADR-0078 §9).
 */
function retiredConfinementRefusal(bundle, written) {
  const grants = Object.keys(IN_PLACE_OF_A_GRANT).filter((grant) => Object.hasOwn(written, grant));
  return (
    `bundle ${JSON.stringify(bundle)} declares [bundles.confinement], which is retired: no placement applied it. A ` +
    `bundle declares what it needs, and each placement gives it that or refuses it (ADR-0078 §9). ` +
    grants.map((grant) => `In place of ${grant}, ${IN_PLACE_OF_A_GRANT[grant]}. `).join("") +
    `Remove [bundles.confinement]`
  );
}

const text = (value) => (typeof value === "string" ? value : "");

/** A bundle's `[[bundles.ports]]` rows, as the file writes them. */
const portRows = (bundle) => (Array.isArray(bundle.ports) ? bundle.ports.filter(isTable) : []);

/**
 * Each of `ipcSocket` and `httpPort` a bundle writes, in that order: the
 * field as `written`, the `key` that states the same listener on a port row,
 * `""` where the field names none, and the `port` row that states it already,
 * if one does.
 */
function retiredListeners(bundle) {
  const external = isTable(bundle.external) ? bundle.external : {};
  const ports = portRows(bundle);
  const path = text(external.ipcSocket);
  const number = Number.isInteger(external.httpPort) ? external.httpPort : 0;
  return [
    {
      field: "ipcSocket",
      key: path === "" ? "" : `socket = ${JSON.stringify(path)}`,
      port: ports.find((p) => text(p.socket) !== "" && posix.normalize(p.socket) === posix.normalize(path)),
    },
    {
      field: "httpPort",
      key: number === 0 ? "" : `port = ${number}`,
      port: ports.find((p) => p.port === number),
    },
  ]
    .filter(({ field }) => Object.hasOwn(external, field))
    .map((listener) => ({ ...listener, written: `${listener.field} = ${JSON.stringify(external[listener.field])}` }));
}

/**
 * Why `ipcSocket` and `httpPort` are refused, and for each bundle that writes
 * one, what to do about it (ADR-0075 §22): the port row that states its
 * listener already, or the row to declare. A row also says what is spoken at
 * the listener and who may reach it, which the operator states.
 */
function listenersRefusal(raw) {
  const bundles = Array.isArray(raw.bundles) ? raw.bundles.filter(isTable) : [];
  const listeners = bundles.flatMap((bundle) => retiredListeners(bundle).map((listener) => ({ bundle: bundle.name, ...listener })));
  const fields = [...new Set(listeners.map(({ field }) => field))];
  return [
    `cluster.toml sets ${fields.join(" and ")}, which ${fields.length === 1 ? "is" : "are"} retired: a [[bundles.ports]] ` +
      `row says where a bundle listens (ADR-0075 §22).`,
    ...listeners.map(({ bundle, key, port, written }) =>
      `  bundle ${JSON.stringify(bundle)}: ` +
        (key === ""
          ? `remove ${written}`
          : port
            ? `remove ${written}, which its port ${JSON.stringify(port.name)} states`
            : `declare a [[bundles.ports]] row with ${key}, a name, the appProtocol spoken there and who may reach it ` +
              `(expose), and remove ${written}`)),
  ].join("\n");
}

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
 *     for the socket its `ipcSocket` names, or, with none, the number its
 *     `httpPort` does; where it writes neither, being retired (ADR-0075
 *     §22), its one port. A connection's appProtocol is its port's, so where
 *     the target declares no such row the refusal says to declare one. What
 *     the listener speaks is the operator's to state, not this parser's to
 *     guess.
 *
 * The connection is named after the binding, in lowercase with "-" for "_":
 * a binding was unique per source, and so is that name. Its one target is in
 * env "compose", where a wire was carried (`cloister cluster up`).
 */
function wiresRefusal(raw) {
  const wires = Array.isArray(raw.wires) ? raw.wires : [];
  const bundles = Array.isArray(raw.bundles) ? raw.bundles : [];
  const rows = wires.map((w, i) => {
    const binding = text(w?.binding);
    const from = text(w?.from);
    const to = text(w?.to);
    const name = binding.toLowerCase().replaceAll("_", "-") || `wire-${i}`;
    const head = `  [[wires]] row ${i} (${binding || "no binding"}: ${from || "?"} → ${to || "?"})`;
    const target = bundles.find((b) => b?.name === to);
    if (!target) return `${head} names "${to}", which is not a declared bundle. Remove it, or declare the bundle and write the connection below for it`;
    const ports = portRows(target);
    const listener = retiredListeners(target).find(({ key }) => key !== "");
    const port = listener ? listener.port : ports.length === 1 ? ports[0] : undefined;
    const missing = port
      ? ""
      : listener
        ? `\n      "${to}" declares no [[bundles.ports]] row for its ${listener.written}: declare one, with ${listener.key}, expose = "cluster" and the appProtocol it speaks`
        : `\n      "${to}" ${ports.length === 0 ? "declares no [[bundles.ports]] row: declare the one it serves" : "declares several ports: name the one the wire reached"}`;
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
