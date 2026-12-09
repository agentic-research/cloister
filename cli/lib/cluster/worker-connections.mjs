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
//   - any other bundle is reached through an external service, named
//     `<worker>.<row>` (`externalServiceName`), whose address the placement
//     gives on workerd's command line (`--external-addr=<service>=<address>`).
//     A bundle that names a Worker and runs an image of its own is one of
//     these: it is another workerd.
//
// This module says which rows those are, and refuses the ones a service
// binding cannot carry. The workerd driver writes them into the config it
// renders (cli/lib/cluster/workerd-bindings.mjs, through gateway-config.mjs,
// which `cloister cluster generate` runs); every placement that starts a host writes the
// external ones' addresses, through `hostFlags`; the rails read the config
// with them added. All of them take the rows from here.
//
// The parser holds every Worker's rows to these refusals when the file is
// read. A Worker reads a variable only through a binding its config takes
// from the environment, and the one config cloister renders is the gateway's
// (ADR-0090 §5). So a row of the gateway's host bound to no connection is a
// value of its configuration, which `renderGatewayConfig` holds to the
// template's bindings, and a row of any other Worker that is not a service
// binding is read by nothing in any placement (ADR-0075 §14, ADR-0089 §3).

import { BINDING_PROTOCOLS, argsOf, envRowsOf, hostNameIn, hostOf, isHosted, runsGateway } from "./hosts.mjs";
import { isServiceTarget, targetLabel } from "./connections.mjs";
import { GATEWAY_ARGS } from "./gateway-host.mjs";

const text = (v) => (typeof v === "string" ? v : "");

/**
 * The name of the external service that carries binding `binding` of Worker
 * `worker` out of its host. One config holds every Worker of its host
 * (ADR-0089 §3), and two of them may read bindings of one name, so the name
 * says whose it is. A binding is an identifier (`bindingNameProblem`), with
 * no "." in it, so the name splits back into the two at its last ".".
 */
export const externalServiceName = (worker, binding) => `${worker}.${binding}`;

/**
 * Why `name` cannot be a binding's name, or null when it can: letters, digits
 * and underscores, not starting with a digit, as `env.<NAME>` reads it in the
 * Worker.
 */
export function bindingNameProblem(name) {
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
 * bundle order and then row order. A row of the gateway's host bound to no
 * connection is a value of its configuration (ADR-0090 §5), not a service
 * binding, and is left out, its name held to an identifier.
 *
 * Throws, naming the bundle, the row and the connection, for a row a service
 * binding cannot carry: one of any other Worker bound to no connection (no
 * config cloister renders reads it), one whose connection speaks a protocol the binding
 * does not carry, one that appends a path (a binding's target is a Worker, or
 * an address that is a host and port or a socket; the Worker writes the
 * path), one whose address is kept in a secret (cloister never reads it, so no
 * placement can give it), a name that is not an identifier or is read twice
 * on one Worker, a connection that targets a bundle in the same workerd
 * together with any other bundle (the host's workerd config is one for every env, so
 * the binding has one target), a Worker whose binding leaves its host and
 * whose name holds "=" (workerd reads `--external-addr=<service>=<address>`
 * up to its first "="), and a binding whose external service's name is a
 * Worker's in the same workerd.
 *
 * A binding of a Worker inside a host leaves it as one of the host's own
 * does: through an external service, which the host's process dials
 * (`dialerOf`, ADR-0089 §4).
 *
 * `host` is the bundle whose workerd the Worker runs in. `service` is the
 * config service the binding targets: the target's Worker, or, when
 * `external`, the external service `externalServiceName` names, which the
 * generated config declares.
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
      if (connection === "" && runsGateway(b)) {
        // The template's binding of the row's name takes it from the host's
        // environment, and the render refuses a row no binding reads.
        const problem = bindingNameProblem(text(row.name));
        if (problem) throw new Error(`${who} declares env row "${row.name}", a value of the gateway's configuration, read through a binding of its name as env.<name>, and ${problem} (ADR-0090 §5)`);
        continue;
      }
      if (connection === "") {
        throw new Error(
          `${who} declares env row "${row.name}" bound to no connection. A Worker reads the bindings its workerd config ` +
            `declares, and the one a row writes there is a service binding to a connection. Only the gateway's config ` +
            `takes a value from its host's environment, the one cloister renders, so nothing would read this row. Bind ` +
            `it to a connection, or remove it (ADR-0075 §14, ADR-0090 §5)`,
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
            `runs in the same workerd, "${host}"'s. Its workerd config is one for every env, so its binding has one target: ` +
            `a connection inside a host targets that bundle alone (ADR-0089 §4)`,
        );
      }
      if (inside.length === 0 && worker.includes("=")) {
        throw new Error(
          `${where}, which leaves its host, so a placement gives its address as --external-addr=<service>=<address>, ` +
            `and workerd reads that up to its first "=". Name the Worker without one (ADR-0075 §14)`,
        );
      }
      const service = inside.length > 0 ? text(byName.get(inside[0]).workerdServiceName) : externalServiceName(worker, row.name);
      // A config names each service once. A generated external service's
      // name holds a "." and an identifier after it, so only a Worker of the
      // same workerd named that way can take it.
      const taken = inside.length > 0 ? undefined : (cluster.bundles ?? []).find((x) => text(x.workerdServiceName) === service && hostOf(x, byName)?.name === host);
      if (taken) {
        throw new Error(
          `${where}, which leaves its host, so its external service is named "${service}", and bundle "${taken.name}" is the ` +
            `Worker of that name in the same workerd. A config names each service once: rename the Worker (ADR-0075 §14)`,
        );
      }
      out.push({ worker, bundle: b.name, host, name: row.name, connection: c.name, appProtocol: c.appProtocol, service, external: inside.length === 0 });
    }
  }
  return out;
}

/**
 * Why host bundle `host` cannot be started with a flag for each of `rows`,
 * the bindings that leave its workerd, or null when it can: it has a flag to
 * write and declares no args. A placement's arguments replace the image's
 * command (compose's `command:`, a container's `args`, a microVM's argv),
 * so workerd would be started with the flags alone.
 */
function hostArgsProblem(host, rows) {
  if (rows.length === 0 || argsOf(host).length > 0) return null;
  // Named by service: a binding is the Worker's, and the host may run several.
  const which = rows.length === 1 ? `binding "${rows[0].service}" leaves` : `bindings ${rows.map((r) => `"${r.service}"`).join(", ")} leave`;
  return (
    `bundle "${host.name}" runs workerd, and ${which} it, so every placement ` +
    `gives the address on workerd's command line, after the bundle's args. A placement's arguments replace the image's ` +
    `command, so declare that command in args (for the gateway's image: ${GATEWAY_ARGS.join(" ")}) (ADR-0075 §14)`
  );
}

/**
 * What the parser holds every Worker to (ADR-0075 §14, ADR-0089 §3): each
 * env row of a bundle that names a Worker is a binding `workerConnections`
 * accepts, or a value of the gateway's configuration (ADR-0090 §5), and a
 * host with a binding that leaves its workerd declares the command its image
 * starts workerd with. A row a binding cannot carry is read by nothing in any
 * placement, and a host with no args would be started with no config. Both
 * are refused when the file is read, not by whichever placement lowers it
 * first.
 *
 * @param {{bundles?: Array<object>, connections?: Array<object>}} cluster
 */
export function assertWorkerHosts(cluster) {
  const rows = workerConnections(cluster);
  for (const host of cluster.bundles ?? []) {
    if (isHosted(host) || text(host.workerdServiceName) === "") continue;
    const problem = hostArgsProblem(host, rows.filter((r) => r.host === host.name && r.external));
    if (problem) throw new Error(problem);
  }
}

/**
 * The bindings of every Worker in host bundle `host`'s workerd whose
 * connection leaves it, in `workerConnections` order: the ones a placement
 * that starts the host gives an address (`hostFlags`), and `inspect` holds
 * a workload's command line to. Empty for a bundle that is no host: a hosted
 * Worker is started by its host, and a bundle that names no Worker runs no
 * workerd.
 *
 * @param {{bundles?: Array<object>, connections?: Array<object>}} cluster the cluster as declared
 * @param {object} host
 */
export function hostBindings(cluster, host) {
  if (isHosted(host) || text(host?.workerdServiceName) === "") return [];
  const byName = new Map((cluster?.bundles ?? []).map((b) => [b.name, b]));
  return workerConnections(cluster, (b) => hostOf(b, byName)?.name === host.name).filter((r) => r.external);
}

/**
 * The flags a placement appends to the arguments it starts host bundle
 * `host` with: one `--external-addr=<service>=<address>` for each of its
 * `hostBindings`. workerd then gives that external service the address, in
 * place of the `127.0.0.1:0` the generated config writes, which nothing can
 * answer (ADR-0075 §14). Every placement that starts a host writes them, and
 * none writes a variable for a service binding: the only variables a host's
 * Worker reads are the gateway's configuration values (`placedEnvRows`,
 * ADR-0090 §5).
 *
 * `addressOf(row)` is the placement's: where the row's connection is reached
 * from where it runs the host, as workerd reads an address (`<host>:<port>`,
 * or `unix:<path>`). It throws for a connection it has no address for.
 *
 * @param {{bundles?: Array<object>, connections?: Array<object>}} cluster the cluster as declared
 * @param {object} host the bundle the placement starts
 * @param {(row: {worker: string, bundle: string, host: string, name: string, connection: string, appProtocol: string, service: string}) => string} addressOf
 * @returns {Array<string>}
 */
export function hostFlags(cluster, host, addressOf) {
  const rows = hostBindings(cluster, host);
  const problem = hostArgsProblem(host, rows);
  if (problem) throw new Error(problem);
  return rows.map((r) => `--external-addr=${r.service}=${addressOf(r)}`);
}
