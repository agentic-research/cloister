// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/worker-connections.mjs — the connections a Worker reads, as
// service bindings (ADR-0070 §4, ADR-0075 §14).
//
// A bundle that is a Worker names it in `workerdServiceName`: a host's own
// Worker, or a Worker the host runs for another bundle (ADR-0089 §2, §3). It
// reads each connection through a service binding, not an environment
// variable: workerd hands a Worker only the bindings its config declares. So
// each env row of that bundle bound to a connection IS a binding, of the row's
// name. ADR-0070 §4 lowers an edge under workerd to a service binding, and
// what the binding targets is read through the hosts of the two ends
// (`hostOf`, ADR-0089 §4):
//
//   - a bundle with the same host runs in the same workerd, and is reached
//     through its Worker, in the process, with no address;
//   - any other bundle is reached through an external service named as the
//     row, whose address is the placement's to give, on workerd's command line
//     (`--external-addr=<name>=<address>`). A bundle that names a Worker and
//     runs an image of its own is one of these: it is another workerd.
//
// This module says which rows those are, and refuses the ones a service
// binding cannot carry. The workerd driver writes them into the emitted
// config (cli/lib/cluster/workerd-bindings.mjs, through
// gen/emit-workerd-config.mjs); compose writes the external ones' addresses;
// the rails read the config with them added. All three take the rows from
// here.
//
// The parser holds a hosted Worker's rows to the same refusals, when the
// file is read: a Worker inside another bundle's workerd is no process, so a
// row of it that is not a binding is read by nothing in any placement
// (ADR-0089 §3). A host's own rows are held where its config is written.

import { BINDING_PROTOCOLS, envRowsOf, hostNameIn, hostOf } from "./hosts.mjs";
import { isServiceTarget, targetLabel } from "./connections.mjs";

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
 * on one Worker, a connection that targets a bundle in the same workerd
 * together with any other bundle (the image's config is one for every env, so
 * the binding has one target), and a connection from a hosted Worker out of
 * its host (no placement gives that binding an address yet).
 *
 * `host` is the bundle whose workerd the Worker runs in. `service` is the
 * config service the binding targets: the target's Worker, or, when
 * `external`, the external service of the row's name that the generated
 * config declares.
 *
 * @param {{bundles?: Array<object>, connections?: Array<object>}} cluster
 * @param {(bundle: object) => boolean} [of] which of the bundles that name a
 *   Worker to read; every one when omitted
 * @returns {Array<{worker: string, bundle: string, host: string, name: string, connection: string, appProtocol: string, service: string, external: boolean}>}
 */
export function workerConnections(cluster, of = () => true) {
  const out = [];
  const seen = new Map();
  const byName = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  for (const b of cluster.bundles ?? []) {
    const worker = text(b.workerdServiceName);
    if (worker === "" || !of(b)) continue;
    // Throws for a host that is not declared: a Worker in no config has no
    // binding to write, and saying nothing would hide its rows.
    const host = hostNameIn(b, byName);
    // A Worker's name is its own only within its host, so both are said.
    const who = `bundle "${b.name}" (the Worker "${worker}" in "${host}"'s workerd)`;
    for (const row of envRowsOf(b)) {
      const connection = text(row.connection);
      if (connection === "") {
        throw new Error(
          `${who} declares env row "${row.name}" bound to no connection. A Worker has no environment: it reads the ` +
            `bindings its workerd config declares, and the one a row writes there is a service binding to a ` +
            `connection, so nothing would read this row. Bind it to a connection, or remove it (ADR-0075 §14)`,
        );
      }
      const where = `${who} reads connection "${connection}" as "${row.name}"`;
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
      if (!BINDING_PROTOCOLS.includes(c.appProtocol)) {
        throw new Error(
          `${where}, which speaks "${c.appProtocol}". A service binding carries HTTP/1.1 requests ` +
            `(${BINDING_PROTOCOLS.join(", ")}): workerd's external service speaks nothing else (ADR-0075 §14)`,
        );
      }
      const key = `${host}\u0000${worker}\u0000${row.name}`;
      if (seen.has(key)) {
        throw new Error(`${where}, and bundle "${seen.get(key)}" reads "${row.name}" on the same Worker: a binding has one name (ADR-0075 §13)`);
      }
      seen.set(key, b.name);
      // Inside is the same host, and never a Worker's name alone: a bundle
      // that names a Worker and runs its own image is another workerd.
      // A Service cloister does not place is no bundle, and so is in no host.
      const targets = [...new Set((c.targets ?? []).map(targetLabel))];
      const bundles = [...new Set((c.targets ?? []).filter((t) => !isServiceTarget(t)).map((t) => t.bundle))];
      const inside = bundles.filter((t) => hostOf(byName.get(t), byName)?.name === host);
      if (inside.length > 0 && targets.length > 1) {
        throw new Error(
          `${where}, which targets ${targets.join(", ")}; ${inside.map((t) => `"${t}"`).join(", ")} ` +
            `runs in the same workerd, "${host}"'s. The image's config is one for every env, so its binding has one target: ` +
            `a connection inside a host targets that bundle alone (ADR-0089 §4)`,
        );
      }
      if (inside.length === 0 && host !== b.name) {
        throw new Error(
          `${where}, which leaves its host "${host}". The host's process would dial that address, and no placement ` +
            `gives a hosted Worker's binding one yet (ADR-0089, "Built": a hosted Worker's connection out of its host)`,
        );
      }
      const service = inside.length > 0 ? text(byName.get(inside[0]).workerdServiceName) : row.name;
      out.push({ worker, bundle: b.name, host, name: row.name, connection: c.name, appProtocol: c.appProtocol, service, external: inside.length === 0 });
    }
  }
  return out;
}
