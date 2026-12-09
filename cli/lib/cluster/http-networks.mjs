// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which compose container is on which network (ADR-0075 §6, §7).
//
// A connection between two compose bundles, to a port served on a number, is
// carried to the target's service name. Under compose that name resolves, and
// the port answers, for any container on a network the target is on. So the
// network is the grant: `emit-compose` gives each pair of ends a network of
// its own, attaches the two, and attaches nothing else. No container is left
// on compose's `default` network, which every service otherwise shares. A
// port served on a unix socket is carried by its directory instead
// (`socket-dirs.mjs`, ADR-0075 §11).
//
// `graph.mjs` reads the same plan to say what holds each connection, so the
// emitter and the graph cannot describe different files.
//
// What this does NOT settle, and the graph says so:
//
//   - A network joins its two ends BOTH ways. The target can reach its
//     caller's ports as well.
//   - A container that shares another's network namespace is on every
//     network that one is on. It can reach what its host can.
//   - A target inside its caller's namespace is reached at 127.0.0.1. Who
//     else reaches it depends on the address it listens on, which compose
//     does not constrain.
//
// Published ports are the other half. A port published on every interface is
// reachable from every container through the host's address, whatever
// network it is on, so the emitter publishes on 127.0.0.1 only.

import { COMPOSE_ENV, URL_SCHEMES, checkableBundle, isServiceTarget, normalizeConnections, portsFor } from "./connections.mjs";
import { namespaceHosts } from "./compose-placement.mjs";
import { bundleServices, connectionDial } from "./socket-dirs.mjs";
import { dialerOf } from "./hosts.mjs";

/** The host address every published port is bound to. */
export const PUBLISH_ADDRESS = "127.0.0.1";

/**
 * One entry of a compose `ports:` list: a container port published on the
 * host's loopback, at a host port that is the container port's own unless the
 * placement's ports row names another (ADR-0069 §2, amendment 2026-12-09).
 */
export function publishedPort(hostPort, containerPort) {
  return `"${PUBLISH_ADDRESS}:${hostPort}:${containerPort}"`;
}

/**
 * The ports of a bundle that are published on the host in `env`: those it
 * declares with `expose = "edge"`, the one value that means "also from
 * outside" (ADR-0069 §2), where its placement there publishes on the host.
 * `port` is the number the bundle listens on, and `hostPort` the one it is
 * published on (`portsFor`). `httpPort` alone publishes nothing: it says where
 * the bundle listens, and nothing about the host.
 *
 * @param {object} bundle a bundle as the parser returns it
 * @param {string} env
 */
export function edgePortsOf(bundle, env) {
  return portsFor(checkableBundle(bundle), env).filter((p) => p.hostPort !== 0).map((p) => ({ name: p.name, port: p.listen, hostPort: p.hostPort }));
}

/**
 * How a `[[connections]]` row is carried between two compose bundles
 * (ADR-0075 §7): a network of the two ends, to the target's service name and
 * the number of the port the connection names. A port served on a unix
 * socket is reached through its directory instead, which the socket plan
 * mounts into the caller (ADR-0075 §11).
 *
 *   network      its own network, joining the two ends
 *   namespace    the target is inside its caller's network namespace, and is
 *                reached at 127.0.0.1 (ADR-0075 §8)
 *   socket       the port's socket path, in a directory the caller mounts
 *   unjoined     an end is not a compose service, so there is nothing to join
 *   unaddressed  the target has no name of its own on any network, or it runs
 *                one container per tenant and the connection reaches no one
 *                of them
 *
 * Null when the connection has no target in the compose env, or its target
 * there is a Service cloister does not place: it is another placement's to
 * lower. Only a bundle placed kubernetes or knative may dial one, which the
 * parser holds (ADR-0069 §1, amendment of 2026-12-08).
 *
 * The edge is named by the bundle that declares the connection (`from`) and
 * carried for the process that dials it (`dialer`): that bundle, or its host
 * when it is a Worker inside one (`dialerOf`, ADR-0089 §4).
 */
function connectionEdge(c, env, cluster, bundles, services, hosts) {
  const target = c.targets.find((t) => t.env === env);
  if (!target || isServiceTarget(target)) return null;
  const dialer = dialerOf(c, bundles);
  const base = { from: c.from, dialer, to: target.bundle, connection: c.name, appProtocol: c.appProtocol, minStrength: c.minStrength, portName: target.port };
  const missing = [dialer, target.bundle].find((name) => !services.has(name));
  if (missing) return { ...base, kind: "unjoined", missing, reason: `"${missing}" is not a compose service` };
  // A socket is reached through the filesystem, so sharing a network
  // namespace has no bearing on it. A per-tenant target is reached at the
  // one tenant the connection names, or at no one.
  const dial = connectionDial(c, env, cluster, bundles);
  if (dial) {
    const edge = { ...base, path: dial.path, address: dial.path, tenant: dial.tenant ?? "" };
    return dial.unaddressed ? { ...edge, kind: "unaddressed", reason: dial.unaddressed } : { ...edge, kind: "socket" };
  }
  const port = portsFor(checkableBundle(bundles.get(target.bundle)), env).find((p) => p.name === target.port)?.port;
  const scheme = URL_SCHEMES[c.appProtocol] ?? "";
  if ((hosts.get(target.bundle) ?? "") === dialer) {
    return { ...base, kind: "namespace", port, hostPort: `127.0.0.1:${port}`, address: scheme ? `${scheme}://127.0.0.1:${port}` : "" };
  }
  const edge = { ...base, port, hostPort: `${target.bundle}:${port}`, address: scheme ? `${scheme}://${target.bundle}:${port}` : "" };
  if (hosts.has(target.bundle)) {
    return { ...edge, kind: "unaddressed", reason: `"${target.bundle}" runs inside "${hosts.get(target.bundle)}"'s network namespace and has no name of its own on any network` };
  }
  if (services.get(target.bundle).length !== 1 || services.get(target.bundle)[0] !== target.bundle) {
    return { ...edge, kind: "unaddressed", reason: `"${target.bundle}" runs as one container per tenant, and none of them answers to the bundle's name` };
  }
  return { ...edge, kind: "network" };
}

/**
 * Every network a compose cluster needs, and who is on each.
 *
 * @param {object} cluster a parsed cluster
 * @returns {{
 *   networks: Array<{name: string, members: string[], for: string}>,
 *   edges: Array<object>,
 *   sharing: Map<string, string>,
 * }}
 *   `networks` is in name order. `sharing` maps a service to the service
 *   whose namespace it joins. A service that shares a namespace is a member
 *   of no network: it is on its host's.
 */
export function networkPlan(cluster, env = COMPOSE_ENV) {
  const bundles = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const services = bundleServices(cluster, env);
  // Which bundle's namespace each bundle joins: declared on its compose
  // placement (ADR-0075 section 8). A name that is not a service here joins
  // nothing: `assertNamespaces` refuses that cluster before it gets this far.
  const hosts = new Map([...namespaceHosts(cluster, env)].filter(([name, host]) => services.has(name) && services.has(host)));
  const sharing = new Map();
  for (const [name, host] of hosts) {
    for (const service of services.get(name)) sharing.set(service, host);
  }
  // The services whose namespace a bundle's containers are really in.
  const attachPoints = (name) => [...new Set(services.get(name).map((service) => sharing.get(service) ?? service))];

  const edges = [];
  const pairs = new Map();
  for (const c of normalizeConnections(cluster.connections ?? [])) {
    const edge = connectionEdge(c, env, cluster, bundles, services, hosts);
    if (!edge) continue;
    edges.push(edge);
    if (edge.kind !== "network") continue;
    // Two connections between one pair of processes share the one network.
    const key = JSON.stringify([edge.dialer, edge.to]);
    if (!pairs.has(key)) pairs.set(key, { from: edge.dialer, to: edge.to, members: [...new Set([...attachPoints(edge.dialer), edge.to])] });
  }

  // Readable names, unique per pair: "a-b" + "c" and "a" + "b-c" would
  // otherwise both be "edge-a-b-c".
  const taken = new Map();
  const networks = [];
  for (const key of [...pairs.keys()].sort()) {
    const pair = pairs.get(key);
    const base = `edge-${pair.from}-${pair.to}`;
    const n = (taken.get(base) ?? 0) + 1;
    taken.set(base, n);
    pair.name = n === 1 ? base : `${base}-${n}`;
    networks.push({ name: pair.name, members: pair.members, for: `${pair.from} → ${pair.to}` });
  }
  for (const edge of edges) {
    if (edge.kind === "network") edge.network = pairs.get(JSON.stringify([edge.dialer, edge.to])).name;
  }

  // A service on no connection's network still needs one, or compose puts it
  // on `default` with every other such service.
  const attached = new Set(networks.flatMap((n) => n.members));
  for (const own of services.values()) {
    for (const service of own) {
      if (sharing.has(service) || attached.has(service)) continue;
      networks.push({ name: `solo-${service}`, members: [service], for: `${service} alone` });
    }
  }
  networks.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { env, networks, edges, sharing, hosts };
}

/** The networks one service is attached to, in name order. */
export function networksFor(service, plan) {
  return plan.networks.filter((n) => n.members.includes(service)).map((n) => n.name);
}

/**
 * How a bundle's connection is carried in the compose env, or null when it
 * has no target there. Its `address` is what the source is handed: a URL, or
 * a socket's path.
 */
export function connectionEdgeOf(from, name, plan) {
  return plan.edges.find((e) => e.from === from && e.connection === name) ?? null;
}

/**
 * Who is on a connection's network besides its two ends: every service that
 * shares the namespace of a member and is not itself an end.
 */
export function networkExposure(edge, plan, services) {
  const network = plan.networks.find((n) => n.name === edge.network);
  const ends = new Set([...(services.get(edge.dialer) ?? []), ...(services.get(edge.to) ?? [])]);
  const undeclared = [...plan.sharing].filter(([service, host]) => network.members.includes(host) && !ends.has(service)).map(([service]) => service);
  return { network: network.name, members: network.members, undeclared };
}
