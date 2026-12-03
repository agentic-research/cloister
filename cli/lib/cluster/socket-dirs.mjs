// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which compose container holds which socket directory (ADR-0075 §4.1).
//
// A bundle binds a socket at its `ipcSocket` path, and at each port it serves
// on a unix socket (ADR-0075 §9). Under compose the socket is reachable by any
// container that mounts the directory it is in, and by no other. So the
// directory is the grant: `emit-compose` gives each socket directory its own
// volume and mounts it into
//
//   - every bundle that binds a socket in it, and
//   - every bundle with a wire to one of those bundles, or a connection to a
//     socket port in it (ADR-0075 §11).
//
// Nothing else gets the mount. `graph.mjs` reads the same answer to say what
// holds a wire, so the emitter and the graph cannot disagree: there is one
// function, and both call it.
//
// A `perTenant` bundle runs one container per tenant. Each binds its socket in
// a directory of that tenant's own, `<dir>/<tenant>/<file>`, so one tenant's
// instance holds no other tenant's socket.
//
// What this does NOT settle, and the graph says so:
//
//   - Two bundles that bind in the SAME directory each hold the other's
//     socket. A wire to either is held only if every other holder is one of
//     its declared callers. Give a bundle a directory of its own to hold it.
//   - A declared caller that relays requests (the companion opens sockets for
//     the gateway) extends its reach to whoever can reach IT. That is the
//     relay's own edge, and it has its own row in the graph.

import { posix } from "node:path";
import { COMPOSE_ENV, isSocketPort, normalizeConnections, socketPathProblem } from "./connections.mjs";

const external = (bundle) => (bundle?.kind && "external" in bundle.kind ? bundle.kind.external : null);

/** The socket a bundle's `ipcSocket` names, or "" when it names none. */
export function socketOf(bundle) {
  return external(bundle)?.ipcSocket || "";
}

/**
 * Every socket a bundle binds, each once: its `ipcSocket`, then each port it
 * serves on a unix socket (ADR-0075 §9). A port row that names the
 * `ipcSocket` path is that listener, not a second one.
 *
 * @returns {Array<{path: string, field: string}>} `field` says where the
 *   socket is declared, for an error to name.
 */
export function socketsOf(bundle) {
  if (!external(bundle)) return [];
  const declared = [
    { path: socketOf(bundle), field: "ipcSocket" },
    ...(bundle.ports ?? []).filter(isSocketPort).map((p) => ({ path: p.socket, field: `port "${p.name}" socket` })),
  ];
  const seen = new Set();
  return declared.filter(({ path }) => {
    if (path === "" || seen.has(posix.normalize(path))) return false;
    seen.add(posix.normalize(path));
    return true;
  });
}

/**
 * The directory a socket path lives in, by the rule `socketPathProblem`
 * states: refused, naming the bundle and the field, when it names no
 * directory compose can mount.
 */
export function socketDir(socketPath, bundleName, field = "ipcSocket") {
  const problem = socketPathProblem(socketPath);
  if (problem) throw new Error(`bundle "${bundleName}": ${field} "${socketPath}" ${problem}`);
  return posix.dirname(posix.normalize(socketPath));
}

/**
 * The unix socket a connection dials in `env`, or null when its target there
 * is not one. Every caller dials the port's own path: a placement row cannot
 * renumber a socket port (ADR-0075 §11).
 */
export function connectionSocket(c, env, bundles) {
  const target = c.targets.find((t) => t.env === env);
  const port = target ? (bundles.get(target.bundle)?.ports ?? []).find((p) => p.name === target.port) : null;
  if (!isSocketPort(port)) return null;
  return { to: target.bundle, port: port.name, path: posix.normalize(port.socket), field: `port "${port.name}" socket` };
}

/** A compose volume name for a directory: readable, and unique per directory. */
function volumeNames(dirs) {
  const names = new Map();
  const taken = new Map();
  for (const dir of [...dirs].sort()) {
    const base = `uds${dir.replace(/[^A-Za-z0-9]+/g, "-").replace(/-$/, "")}`;
    const n = (taken.get(base) ?? 0) + 1;
    taken.set(base, n);
    names.set(dir, n === 1 ? base : `${base}-${n}`);
  }
  return names;
}

/**
 * The tenant instances a `perTenant` bundle fans out to: every
 * `tenantDispatch` row whose binding is the binding of a wire to the bundle,
 * in dispatch-table order. Empty when no row matches, in which case the
 * bundle runs as one container (lint Inv 8 and Inv 9 refuse that cluster
 * before it gets here).
 *
 * One wire whose binding several rows share yields several tenants. So does
 * one wire and one row per tenant.
 */
export function tenantInstances(bundleName, cluster) {
  const incoming = new Set((cluster.wires ?? []).filter((w) => w.to === bundleName).map((w) => w.binding));
  if (incoming.size === 0) return [];
  const rows = [];
  for (const route of cluster.routes ?? []) {
    if (!("tenantDispatch" in route.kind)) continue;
    for (const row of route.kind.tenantDispatch.tenants) {
      if (incoming.has(row.binding)) rows.push(row);
    }
  }
  return rows;
}

/**
 * Where one tenant's instance binds: the bundle's socket file, in a directory
 * named for the tenant inside the bundle's socket directory.
 *
 *   /run/cloister-uds/app/app.sock + "alice" → /run/cloister-uds/app/alice/app.sock
 *
 * A directory per tenant, and not a file name per tenant in one directory,
 * because under compose the directory is what is mounted: tenants that share
 * one can open each other's sockets.
 */
export function tenantSocketPath(baseSocket, tenantName, bundleName, field = "ipcSocket") {
  const dir = socketDir(baseSocket, bundleName, field);
  if (!/^[A-Za-z0-9._-]+$/.test(tenantName) || tenantName === "." || tenantName === "..") {
    throw new Error(`bundle "${bundleName}": tenant "${tenantName}" cannot name a socket directory. Use letters, digits, ".", "_" and "-"`);
  }
  return posix.join(dir, tenantName, posix.basename(baseSocket));
}

/**
 * The one tenant a wire reaches, or null.
 *
 * A wire whose binding is the binding of exactly one dispatch row reaches
 * that tenant. A binding several rows share reaches no one tenant: the source
 * is handed the bundle's declared socket, and what answers there is the
 * operator's dispatch.
 */
function tenantOfWire(wire, cluster) {
  let matched = null;
  for (const route of cluster.routes ?? []) {
    if (!("tenantDispatch" in route.kind)) continue;
    for (const row of route.kind.tenantDispatch.tenants) {
      if (row.binding !== wire.binding) continue;
      if (matched) return null;
      matched = row;
    }
  }
  return matched;
}

/**
 * The compose services each bundle with a container runs as: one under its
 * own name, or, for a `perTenant` bundle with tenants, one per tenant named
 * `<bundle>-<tenant>`. A bundle with no container of its own is absent.
 */
export function bundleServices(cluster) {
  const services = new Map();
  for (const b of cluster.bundles ?? []) {
    if (!external(b)) continue;
    const tenants = b.perTenant === true ? tenantInstances(b.name, cluster) : [];
    services.set(b.name, tenants.length ? tenants.map((t) => `${b.name}-${t.name}`) : [b.name]);
  }
  return services;
}

/**
 * Everything compose needs to know about sockets, worked out once.
 *
 * Holders are compose SERVICES. A bundle is one service under its own name;
 * a `perTenant` bundle with tenants is one service per tenant, named
 * `<bundle>-<tenant>`.
 *
 * @param {object} cluster a parsed cluster
 * @param {string} env the environment connections are read for: the one the
 *   compose file is written for
 * @returns {{
 *   dirs: Array<{dir: string, volume: string, holders: string[]}>,
 *   binds: Array<{service: string, bundle: string, tenant: string, path: string, dir: string}>,
 *   dials: Array<{service: string, from: string, to: string, binding?: string, connection?: string, declaredAs?: "connection", path: string, dir: string}>,
 * }}
 *   `binds` is every socket a service binds. `dials` is every socket path a
 *   wire or a connection hands its source, one row per service of the
 *   source; a connection's row says `declaredAs: "connection"`. Every path
 *   is normalized. `dirs` is in directory order, holders in the order
 *   cluster.toml declares them, binders before callers.
 */
export function socketPlan(cluster, env = COMPOSE_ENV) {
  const bundles = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const tenantsOf = new Map();
  for (const b of cluster.bundles ?? []) {
    tenantsOf.set(b.name, external(b) && b.perTenant === true ? tenantInstances(b.name, cluster) : []);
  }
  const services = bundleServices(cluster);
  const servicesOf = (name) => services.get(name) ?? [name];

  const binds = [];
  for (const b of cluster.bundles ?? []) {
    const sockets = socketsOf(b);
    if (sockets.length === 0) continue;
    const tenants = tenantsOf.get(b.name);
    if (tenants.length === 0) {
      for (const { path, field } of sockets) {
        binds.push({ service: b.name, bundle: b.name, tenant: "", path: posix.normalize(path), dir: socketDir(path, b.name, field) });
      }
      continue;
    }
    // Each tenant's container is told where to bind by one variable,
    // TENANT_SOCKET, so it binds one socket.
    if (sockets.length > 1) {
      throw new Error(`bundle "${b.name}" runs one container per tenant and binds ${sockets.length} sockets (${sockets.map((s) => s.field).join(", ")}). Each tenant's container is handed one path to bind, TENANT_SOCKET, so a perTenant bundle binds one socket`);
    }
    const [{ path: socket, field }] = sockets;
    for (const t of tenants) {
      const path = tenantSocketPath(socket, t.name, b.name, field);
      binds.push({ service: `${b.name}-${t.name}`, bundle: b.name, tenant: t.name, path, dir: posix.dirname(path) });
    }
  }

  // One socket, one bundle. Two that bind one path each take it from the
  // other, and a caller reaches whichever bound last: a capability for
  // neither (ADR-0075 §5).
  const binder = new Map();
  for (const { bundle, path } of binds) {
    if (binder.has(path) && binder.get(path) !== bundle) {
      throw new Error(`bundles "${binder.get(path)}" and "${bundle}" both bind ${path}. A socket is bound by one bundle: give each its own path`);
    }
    binder.set(path, bundle);
  }

  const dials = [];
  for (const w of cluster.wires ?? []) {
    const target = bundles.get(w.to);
    const socket = socketOf(target);
    // A source with no container of its own runs inside the gateway's
    // process: there is nothing to mount a directory into.
    if (!socket || !external(bundles.get(w.from))) continue;
    const tenant = tenantsOf.get(w.to).length ? tenantOfWire(w, cluster) : null;
    const path = tenant ? tenantSocketPath(socket, tenant.name, w.to) : posix.normalize(socket);
    for (const service of servicesOf(w.from)) {
      dials.push({ service, from: w.from, to: w.to, binding: w.binding, path, dir: socketDir(path, w.to) });
    }
  }
  // A connection to a socket port hands its source the port's path. One to
  // a perTenant bundle names no tenant, so it dials nothing here: the network
  // plan calls it unaddressed, and emit-compose refuses it for that reason.
  for (const c of normalizeConnections(cluster.connections ?? [])) {
    const target = connectionSocket(c, env, bundles);
    if (!target || !external(bundles.get(c.from)) || !external(bundles.get(target.to)) || tenantsOf.get(target.to).length) continue;
    for (const service of servicesOf(c.from)) {
      dials.push({ service, from: c.from, to: target.to, connection: c.name, declaredAs: "connection", path: target.path, dir: socketDir(target.path, target.to, target.field) });
    }
  }

  const holders = new Map();
  for (const row of [...binds, ...dials]) {
    if (!holders.has(row.dir)) holders.set(row.dir, []);
    if (!holders.get(row.dir).includes(row.service)) holders.get(row.dir).push(row.service);
  }
  const volumes = volumeNames(holders.keys());
  const dirs = [...holders.keys()].sort().map((dir) => ({ dir, volume: volumes.get(dir), holders: holders.get(dir) }));
  return { dirs, binds, dials };
}

/** The socket directories one service's container mounts, in directory order. */
export function socketMountsFor(service, plan) {
  return plan.dirs.filter((d) => d.holders.includes(service));
}

/** The socket path a wire hands its source, or "" when the target binds none. */
export function dialPath(wire, plan) {
  return plan.dials.find((d) => d.declaredAs !== "connection" && d.from === wire.from && d.to === wire.to && d.binding === wire.binding)?.path ?? "";
}

/** The socket path a bundle's connection hands it, or "" when the connection dials no socket here. */
export function connectionDialPath(from, name, plan) {
  return plan.dials.find((d) => d.declaredAs === "connection" && d.from === from && d.connection === name)?.path ?? "";
}

/** Where a service binds its socket, or "" when it binds none. */
export function bindPath(service, plan) {
  return plan.binds.find((b) => b.service === service)?.path ?? "";
}

/**
 * Who can open a socket path.
 *
 * @returns {{path: string, dir: string, bound: string[], callers: string[], undeclared: string[]}}
 *   `bound` is the services that bind exactly this path (empty when nothing
 *   does). `callers` is the services a wire or a connection hands this path.
 *   `undeclared` is every other service that mounts the directory: it binds
 *   another socket there, or dials one.
 */
function pathExposure(path, plan) {
  const dir = posix.dirname(path);
  const bound = plan.binds.filter((b) => b.path === path).map((b) => b.service);
  const callers = [...new Set(plan.dials.filter((d) => d.path === path).map((d) => d.service))];
  const holding = plan.dirs.find((d) => d.dir === dir)?.holders ?? [];
  const undeclared = holding.filter((service) => !bound.includes(service) && !callers.includes(service));
  return { path, dir, bound, callers, undeclared };
}

/** Who can open the socket a wire dials (see `pathExposure`), or null when it dials none. */
export function socketExposure(wire, plan) {
  const path = dialPath(wire, plan);
  return path ? pathExposure(path, plan) : null;
}

/** Who can open the socket a bundle's connection dials (see `pathExposure`), or null when it dials none. */
export function connectionSocketExposure(from, name, plan) {
  const path = connectionDialPath(from, name, plan);
  return path ? pathExposure(path, plan) : null;
}
