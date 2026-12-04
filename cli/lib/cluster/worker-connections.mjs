// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/worker-connections.mjs — the connections a Worker reads, as
// service bindings (ADR-0070 §4, ADR-0075 §14).
//
// A bundle that is a Worker in config.capnp names it in `workerdServiceName`.
// It reads each connection through a service binding, not an environment
// variable: workerd hands a Worker only the bindings its config declares. So
// each env row of that bundle bound to a connection IS a binding, of the row's
// name. ADR-0070 §4 lowers an edge under workerd to a service binding, and
// what the binding targets is the target bundle's to say:
//
//   - a bundle that runs inside the same workerd (it has a
//     `workerdServiceName` too) is reached through its Worker, in the process,
//     with no address;
//   - any other bundle is reached through an external service named as the
//     row, whose address is the placement's to give, on workerd's command line
//     (`--external-addr=<name>=<address>`).
//
// This module says which rows those are, and refuses the ones a service
// binding cannot carry. The workerd driver writes them into the emitted
// config (cli/lib/cluster/workerd-bindings.mjs, through
// gen/emit-workerd-config.mjs); compose writes the external ones' addresses;
// the rails read the config with them added. All three take the rows from
// here.

/**
 * The protocols workerd's `http = ()` external service carries: HTTP/1.1, and
 * MCP's JSON-RPC over it. HTTP/2 (`art.http2`, `art.grpc`) is not among them.
 */
export const WORKER_CONNECTION_PROTOCOLS = Object.freeze(["art.http", "art.mcp-jsonrpc"]);

const text = (v) => (typeof v === "string" ? v : "");

/** Letters, digits and underscores, not starting with a digit: `env.<NAME>` in the Worker. */
function bindingNameProblem(name) {
  if (name.length === 0) return "it is empty";
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
    const digit = c >= 48 && c <= 57;
    if (letter || (digit && i > 0)) continue;
    return `character ${JSON.stringify(name[i])} at ${i} is not a letter, digit or underscore${digit ? " (a name starts with a letter or underscore)" : ""}`;
  }
  return null;
}

/**
 * Every service binding a Worker gets from its bundle's connections, in
 * bundle order and then row order.
 *
 * Throws, naming the bundle, the row and the connection, for a row a service
 * binding cannot carry: one bound to no connection (a Worker reads no
 * environment variable), one whose connection speaks a protocol the binding
 * does not carry, one that appends a path (a binding's target is a Worker, or
 * an address that is a host and port or a socket; the Worker writes the
 * path), one whose address is kept in a secret (cloister never reads it, so no
 * placement can give it), a name that is not an identifier or is read twice
 * on one Worker, and a connection that targets a bundle inside the workerd
 * together with any other bundle (the image's config is one for every env, so
 * the binding has one target).
 *
 * `service` is the config service the binding targets: the target's Worker,
 * or, when `external`, the external service of the row's name that the
 * generated config declares.
 *
 * @param {{bundles?: Array<object>, connections?: Array<object>}} cluster
 * @returns {Array<{worker: string, bundle: string, name: string, connection: string, appProtocol: string, service: string, external: boolean}>}
 */
export function workerConnections(cluster) {
  const out = [];
  const seen = new Map();
  const byName = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  for (const b of cluster.bundles ?? []) {
    const worker = text(b.workerdServiceName);
    const ext = b.kind?.external;
    if (worker === "" || !ext) continue;
    for (const row of ext.env ?? []) {
      const connection = text(row.connection);
      if (connection === "") {
        throw new Error(
          `bundle "${b.name}" (the Worker "${worker}" in config.capnp) declares env row "${row.name}" bound to no ` +
            `connection. A Worker reads only the bindings its config declares, and the gateway's config binds ` +
            `no environment variable, so nothing would read it. Bind the row to a connection, or remove it ` +
            `(ADR-0075 §14)`,
        );
      }
      const where = `bundle "${b.name}" (the Worker "${worker}" in config.capnp) reads connection "${connection}" as "${row.name}"`;
      const c = (cluster.connections ?? []).find((x) => x.from === b.name && x.name === connection);
      if (!c) throw new Error(`${where}, and declares no connection of that name (ADR-0075 §14)`);
      const problem = bindingNameProblem(text(row.name));
      if (problem) throw new Error(`${where}: a binding is read as env.<name>, and ${problem} (ADR-0075 §14)`);
      if (text(row.secret) !== "") {
        throw new Error(
          `${where}, with its address kept in secret "${row.secret}". A Worker's binding takes its address from the placement ` +
            `that runs it, and cloister never reads a secret, so no placement can give it. Write the connection's address ` +
            `as the binding's, with no secret (ADR-0075 §14)`,
        );
      }
      if (text(row.path) !== "") {
        throw new Error(
          `${where} with path "${row.path}" appended. A binding reaches a Worker, or an address that is a host and port ` +
            `or a socket, with nowhere for a path: the Worker writes the path in the URL it fetches (ADR-0075 §14)`,
        );
      }
      if (!WORKER_CONNECTION_PROTOCOLS.includes(c.appProtocol)) {
        throw new Error(
          `${where}, which speaks "${c.appProtocol}". A service binding carries HTTP/1.1 requests ` +
            `(${WORKER_CONNECTION_PROTOCOLS.join(", ")}): workerd's external service speaks nothing else (ADR-0075 §14)`,
        );
      }
      const key = `${worker}\u0000${row.name}`;
      if (seen.has(key)) {
        throw new Error(`${where}, and bundle "${seen.get(key)}" reads "${row.name}" on the same Worker: a binding has one name (ADR-0075 §13)`);
      }
      seen.set(key, b.name);
      const targets = [...new Set((c.targets ?? []).map((t) => t.bundle))];
      const inside = targets.filter((t) => text(byName.get(t)?.workerdServiceName) !== "");
      if (inside.length > 0 && targets.length > 1) {
        throw new Error(
          `${where}, which targets ${targets.map((t) => `"${t}"`).join(", ")}; ${inside.map((t) => `"${t}"`).join(", ")} ` +
            `runs inside the gateway's workerd. The image's config is one for every env, so its binding has one target: ` +
            `a connection to a Worker targets that bundle alone (ADR-0075 §14)`,
        );
      }
      const service = inside.length > 0 ? text(byName.get(inside[0]).workerdServiceName) : row.name;
      out.push({ worker, bundle: b.name, name: row.name, connection: c.name, appProtocol: c.appProtocol, service, external: inside.length === 0 });
    }
  }
  return out;
}
