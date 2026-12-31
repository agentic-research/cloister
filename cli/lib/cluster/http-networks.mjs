// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which compose container is on which network (ADR-0075 §6, §7).
//
// A connection between two compose bundles, to a port served on a number, is
// carried to the target's service name: the bundle's, or, where the bundle
// runs once per tenant, its instance for the tenant the connection names
// (ADR-0075 §20). Under compose that name resolves, and the port answers, for
// any container on a network the target is on. So the network is the grant:
// `emit-compose` gives each pair of ends a network of its own, attaches the
// two, and attaches nothing else. No container is left on compose's `default`
// network, which every service otherwise shares. A port served on a unix
// socket is carried by its directory instead (`socket-dirs.mjs`, ADR-0075
// §11).
//
// `graph.mjs` reads the same plan to say what holds each connection, so the
// emitter and the graph cannot describe different files.
//
// What this does NOT settle, and the graph says so: a network joins its two
// ends BOTH ways, so the target can reach its caller's ports as well.
//
// Such a network is internal: the engine gives a container on it no route out
// of the cluster, and looks up no name outside for it (ADR-0078 §10). Nor does
// Docker give its own host an address there for one to dial (§13): the file asks
// for no IPv4 one, and for no IPv6 on the network, which an operator may have an
// engine give each. A bundle that declares it calls hosts outside is on one more
// network, its own, which has a way out. So is one whose port is published on
// the host, since Docker publishes no port from an internal network, and that
// one leaves by it undeclared: the graph says so.
//
// A network's settings go with the first word of its name: `inside`, `outside`
// or `published`. Compose finds a network by its name. Where its settings have
// changed, an older compose keeps the network as it was, and a newer one makes
// it again and leaves each container on it without its service's name there,
// so that no other finds it. Neither says so. So settings that change get a
// word of their own, and compose makes a new network (ADR-0078 §13).
//
// A bundle's container has a network namespace of its own, which no other
// bundle's is in. Where its program serves a port on loopback alone, the
// container that holds the namespace, and is on the networks, is a relay's,
// which presents the port to them, and the bundle's joins it (ADR-0091). So
// a program that ends and is started again keeps its networks.
//
// Published ports are the other half. A port published on every interface is
// reachable from every container through the host's address, whatever
// network it is on, so the emitter publishes on 127.0.0.1 only.

import {
  COMPOSE_ENV, URL_SCHEMES, checkableBundle, connectionTenant, isServiceTarget, normalizeConnections, portsFor, relayedPorts,
} from "./connections.mjs";
import { dnsLabelProblem } from "./names.mjs";
import { bundleServices, connectionDial } from "./socket-dirs.mjs";
import { dialerOf } from "./hosts.mjs";
import { callsOutside } from "./outside.mjs";

/** The host address every published port is bound to. */
export const PUBLISH_ADDRESS = "127.0.0.1";

/**
 * What an internal network asks of the engine's bridge: that the engine's host
 * has no IPv4 address on it (ADR-0078 §13). Docker holds it. Podman takes it,
 * and gives its host one all the same.
 */
export const NO_HOST_ADDRESS = "com.docker.network.bridge.inhibit_ipv4";

/**
 * One entry of a compose `ports:` list: a container port published on the
 * host's loopback, at a host port that is the container port's own unless the
 * placement's ports row names another (ADR-0069 §2, amendment 2026-12-09).
 */
export function publishedPort(hostPort, containerPort) {
  return `${PUBLISH_ADDRESS}:${hostPort}:${containerPort}`;
}

/**
 * The ports of a bundle that compose publishes on the host: those it declares
 * with `expose = "edge"`, the one value that means "also from outside"
 * (ADR-0069 §2). `port` is the number the bundle listens on, and `hostPort`
 * the one it is published on (`portsFor`).
 *
 * @param {object} bundle a bundle as the parser returns it
 */
export function edgePortsOf(bundle) {
  return portsFor(checkableBundle(bundle), COMPOSE_ENV).filter((p) => p.hostPort !== 0).map((p) => ({ name: p.name, port: p.listen, hostPort: p.hostPort }));
}

/**
 * How a `[[connections]]` row is carried between two compose bundles
 * (ADR-0075 §7): a network of the two ends, to the name of the service that
 * answers (`service`) and the number of the port the connection names. That is
 * the target, or its instance for the one tenant the connection names (§12).
 * `dialers` are the services that dial: the source, or each of its instances
 * where it runs once per tenant. A port served on a unix socket is reached
 * through its directory instead, which the socket plan mounts into the caller
 * (ADR-0075 §11).
 *
 *   network      its own network, joining the two ends
 *   socket       the port's socket path, in a directory the caller mounts
 *   unjoined     an end is not a compose service, so there is nothing to join
 *   unaddressed  the target runs one container per tenant, and the connection
 *                names no one of them, or one whose name is no host's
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
function connectionEdge(c, cluster, bundles, services) {
  const target = c.targets.find((t) => t.env === COMPOSE_ENV);
  if (!target || isServiceTarget(target)) return null;
  const dialer = dialerOf(c, bundles);
  const base = { from: c.from, dialer, dialers: services.get(dialer) ?? [], to: target.bundle, connection: c.name, appProtocol: c.appProtocol, minStrength: c.minStrength, portName: target.port };
  const missing = [dialer, target.bundle].find((name) => !services.has(name));
  if (missing) return { ...base, kind: "unjoined", missing, reason: `"${missing}" is not a compose service` };
  // A socket is reached through the filesystem. A per-tenant target is
  // reached at the one tenant the connection names, or at no one.
  const dial = connectionDial(c, cluster, bundles);
  if (dial) {
    const edge = { ...base, path: dial.path, address: dial.path, tenant: dial.tenant ?? "" };
    return dial.unaddressed ? { ...edge, kind: "unaddressed", reason: dial.unaddressed } : { ...edge, kind: "socket" };
  }
  const port = portsFor(checkableBundle(bundles.get(target.bundle)), COMPOSE_ENV).find((p) => p.name === target.port)?.port;
  const scheme = URL_SCHEMES[c.appProtocol] ?? "";
  const addressed = connectionTenant(c, cluster, bundles);
  if (addressed !== null && "unaddressed" in addressed) return { ...base, port, address: "", kind: "unaddressed", reason: addressed.unaddressed };
  const service = addressed === null ? target.bundle : `${target.bundle}-${addressed.tenant}`;
  // A bundle is named with a DNS label (`assertNames`), and an instance
  // dialled by its name is held to the same.
  const problem = dnsLabelProblem(service);
  if (problem !== null) {
    return {
      ...base, port, address: "", kind: "unaddressed",
      reason: `tenant "${addressed.tenant}"'s instance is reached by its name, and "${service}" ${problem}, so it names no host`,
    };
  }
  return { ...base, service, port, hostPort: `${service}:${port}`, address: scheme ? `${scheme}://${service}:${port}` : "", kind: "network" };
}

/**
 * Every network a compose cluster needs, and who is on each.
 *
 * @param {object} cluster a parsed cluster
 * @returns {{
 *   networks: Array<{name: string, internal: boolean, members: string[], for: string}>,
 *   edges: Array<object>,
 *   relays: Map<string, Array<{service: string, name: string, port: number, program: number}>>,
 * }}
 *   `networks` is in name order, and `members` are the services attached to
 *   each. One that is not `internal` has a way out of the cluster. `relays`
 *   maps a service to the relays that present its loopback-only
 *   ports (`relayedPorts`), each a service of its own named for the bundle's
 *   and the port, with a dot, which no bundle's name holds. The first holds
 *   the network namespace the others and the bundle's own container join, so
 *   it is the member of the bundle's networks (`attachedAs`).
 */
export function networkPlan(cluster) {
  const bundles = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const services = bundleServices(cluster);
  const relays = new Map();
  for (const [name, own] of services) {
    const ports = relayedPorts(checkableBundle(bundles.get(name)), COMPOSE_ENV);
    if (ports.length === 0) continue;
    for (const service of own) relays.set(service, ports.map((p) => ({ service: `${service}.${p.name}`, ...p })));
  }
  const attached = (service) => attachedAs(service, { relays });

  const edges = [];
  const pairs = new Map();
  const pairOf = (dialer, edge) => JSON.stringify([dialer, edge.service]);
  for (const c of normalizeConnections(cluster.connections ?? [])) {
    const edge = connectionEdge(c, cluster, bundles, services);
    if (!edge) continue;
    edges.push(edge);
    if (edge.kind !== "network") continue;
    // A pair is two processes, so each instance of a source that runs once
    // per tenant has a network of its own with the target. Two connections
    // between one pair share the one network.
    for (const dialer of edge.dialers) {
      if (!pairs.has(pairOf(dialer, edge))) pairs.set(pairOf(dialer, edge), { from: dialer, to: edge.service });
    }
  }

  // A pair's network is named by its two ends. No service a connection reaches
  // has a dot in its name (`connectionEdge`), so no two pairs have one name.
  const networks = [];
  for (const pair of pairs.values()) {
    pair.name = `inside.${pair.from}.${pair.to}`;
    networks.push({ name: pair.name, internal: true, members: [pair.from, pair.to].map(attached), for: `${pair.from} → ${pair.to}` });
  }
  for (const edge of edges) {
    if (edge.kind === "network") edge.networks = edge.dialers.map((dialer) => pairs.get(pairOf(dialer, edge)).name);
  }

  // A way out is a network of the service's own, so that two services that
  // have one do not reach each other by it.
  for (const [name, own] of services) {
    const bundle = bundles.get(name);
    const calls = callsOutside(bundle);
    if (!calls && edgePortsOf(bundle).length === 0) continue;
    for (const service of own) {
      networks.push({
        name: `${calls ? "outside" : "published"}.${service}`,
        internal: false,
        members: [attached(service)],
        for: calls ? `${service} → hosts outside the cluster` : `${service}'s port, published on the host`,
      });
    }
  }

  // A service on no network still needs one, or compose puts it on `default`
  // with every other such service.
  const members = new Set(networks.flatMap((n) => n.members));
  for (const service of [...services.values()].flat()) {
    if (members.has(attached(service))) continue;
    networks.push({ name: `inside.${service}`, internal: true, members: [attached(service)], for: `${service} alone` });
  }
  networks.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { networks, edges, relays };
}

/** The service that holds a service's network namespace, and is on its networks: its first relay, or itself (ADR-0091). */
export function attachedAs(service, plan) {
  return plan.relays.get(service)?.[0].service ?? service;
}

/** The networks one service is attached to, in name order. */
export function networksFor(service, plan) {
  return plan.networks.filter((n) => n.members.includes(service)).map((n) => n.name);
}

/** The network a service leaves the cluster by, or null where each it is on is internal (ADR-0078 §10). */
export function wayOutOf(service, plan) {
  return plan.networks.find((n) => !n.internal && n.members.includes(attachedAs(service, plan)))?.name ?? null;
}

/**
 * How a bundle's connection is carried in the compose env, or null when it
 * has no target there. Its `address` is what the source is handed: a URL, or
 * a socket's path.
 */
export function connectionEdgeOf(from, name, plan) {
  return plan.edges.find((e) => e.from === from && e.connection === name) ?? null;
}
