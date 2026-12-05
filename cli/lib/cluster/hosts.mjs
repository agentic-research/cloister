// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/hosts.mjs — the host link (ADR-0089 §2 to §4).
//
// A bundle whose image runs workerd is a host: an external bundle that names
// its own Worker in `workerdServiceName`. A bundle of kind `workerd` is a
// Worker inside another bundle's workerd, and names that bundle in
// `[bundles.workerd] host`. That is the one place "inside" is written, and
// `hostOf` is the one function that reads it. Two bundles are in one workerd
// when they have the same host, never because each names a Worker.

import { declaredDimensions } from "./confinement.mjs";

const text = (v) => (typeof v === "string" ? v : "");

/**
 * The protocols a service binding carries: HTTP/1.1 requests, and MCP's
 * JSON-RPC over them. A Worker dials through a binding and, inside its host,
 * is reached through one. workerd's `http = ()` external service speaks
 * nothing else, so HTTP/2 (`art.http2`, `art.grpc`) is not among them, and
 * neither is a SQL wire (ADR-0069 §3).
 */
export const BINDING_PROTOCOLS = Object.freeze(["art.http", "art.mcp-jsonrpc"]);

/**
 * True for a bundle of kind `workerd`: a Worker inside another bundle's
 * workerd. Reads a validated bundle (`kind` is an object) or a checkable one
 * (`kind` is a string, with `host` beside it).
 */
export const isHosted = (bundle) => bundle?.kind === "workerd" || Boolean(bundle?.kind?.workerd);

/** The bundle a hosted Worker names as its host, or "" for any other bundle. */
export const hostNameOf = (bundle) => (isHosted(bundle) ? text(bundle.kind?.workerd ? bundle.kind.workerd.host : bundle.host) : "");

/**
 * The bundle whose process `bundle` runs in: itself, or the bundle it names
 * when it is a hosted Worker. Null when that bundle is not declared, which
 * includes a hosted Worker that names none.
 *
 * @param {Map<string, object>} byName the cluster's bundles, by name
 */
export function hostOf(bundle, byName) {
  if (!bundle) return null;
  return isHosted(bundle) ? byName.get(hostNameOf(bundle)) ?? null : bundle;
}

/**
 * The name of the bundle whose process `bundle` runs in. Throws when a hosted
 * Worker's host is not declared: the parser refuses that file (`assertHosts`,
 * which says what to write), and a reader handed one anyway stops here.
 */
export function hostNameIn(bundle, byName) {
  const host = hostOf(bundle, byName);
  if (host === null) throw new Error(`bundle "${bundle?.name}" names host "${hostNameOf(bundle)}", which is not a declared bundle (ADR-0089 §3)`);
  return host.name;
}

/** The env rows a bundle declares, wherever its kind keeps them. */
export const envRowsOf = (bundle) => bundle?.kind?.external?.env ?? bundle?.kind?.workerd?.env ?? [];

/**
 * True when connection `c` stays inside one host: its source and a target
 * run in one workerd. It is then a service binding in that host's config,
 * with no address, and no placement lowers it (ADR-0089 §4).
 */
export function insideHost(c, byName) {
  const from = hostOf(byName.get(c.from), byName)?.name;
  return from !== undefined && (c.targets ?? []).some((t) => hostOf(byName.get(t.bundle), byName)?.name === from);
}

/**
 * The connections that leave a process: the ones a placement lowers. Every
 * function that lowers connections for a placement reads them through here,
 * itself, so no caller can hand it an edge that is no placement's.
 *
 * @param {{bundles?: Array<object>, connections?: Array<object>}} cluster
 *   every bundle the cluster declares (validated or checkable), and its
 *   connections
 */
export function placedConnections(cluster) {
  const byName = new Map((cluster?.bundles ?? []).map((b) => [b.name, b]));
  return (cluster?.connections ?? []).filter((c) => !insideHost(c, byName));
}

/**
 * The env rows of `bundle` a placement gives a value to: all but the rows
 * bound to a connection that stays inside its host. Such a row is a service
 * binding in the image's config, so there is nothing for a placement to give
 * it (ADR-0089 §4).
 */
export function placedEnvRows(bundle, cluster) {
  const byName = new Map((cluster?.bundles ?? []).map((b) => [b.name, b]));
  const inside = new Set((cluster?.connections ?? []).filter((c) => c.from === bundle?.name && insideHost(c, byName)).map((c) => c.name));
  return envRowsOf(bundle).filter((row) => !inside.has(text(row?.connection)));
}

/**
 * Why a hosted Worker cannot declare port `p`, or null. It has no listener:
 * its one port is its default entrypoint, which a Worker of the same host
 * reaches through a binding (ADR-0089 §3).
 */
export function hostedPortProblem(b, p) {
  const inside = `"${b.name}" is a Worker inside "${hostNameOf(b)}"'s workerd and has no listener`;
  if ((p.port ?? 0) !== 0 || text(p.socket) !== "") {
    return `${inside}, so its port takes no number and no socket: it is the Worker's default entrypoint, reached through a service binding (ADR-0089 §3)`;
  }
  if ((b.ports ?? []).length > 1) return `${inside}. It has one default entrypoint, so it declares one port, and it declares ${b.ports.length} (ADR-0089 §3)`;
  if (p.expose === "edge") return `${inside}, so nothing publishes its port on the host's loopback. Expose it "cluster", and reach it from a Worker of the same host (ADR-0089 §3)`;
  if (!BINDING_PROTOCOLS.includes(p.appProtocol)) {
    return `${inside}, so its port is reached through a service binding, which carries ${BINDING_PROTOCOLS.join(" and ")}, not ${JSON.stringify(p.appProtocol)} (ADR-0089 §3)`;
  }
  return null;
}

/**
 * The host link holds, or the file is refused by name (ADR-0089 §3): every
 * hosted Worker names a declared host that runs workerd, a Worker's name is
 * one bundle's within its host, and a hosted Worker declares nothing that
 * only a process has.
 *
 * @param {Array<object>} bundles validated bundles (the zod shape)
 */
export function assertHosts(bundles) {
  const byName = new Map(bundles.map((b) => [b.name, b]));
  const claimed = new Map();
  for (const b of bundles) {
    const worker = text(b.workerdServiceName);
    const hosted = b.kind?.workerd;
    if (hosted) {
      const who = `bundle "${b.name}" has kind "workerd", a Worker inside another bundle's workerd,`;
      if (text(hosted.entryPoint) !== "") {
        throw new Error(`${who} and sets entryPoint, which is retired: nothing read it. A Worker's code is declared where workerd reads it, in its host's workerd config. Remove entryPoint (ADR-0089 §3)`);
      }
      const name = text(hosted.host);
      if (name === "") throw new Error(`${who} and names no host. Name the bundle whose workerd it runs in: [bundles.workerd] host = "<bundle>" (ADR-0089 §3)`);
      if (worker === "") throw new Error(`${who} and names no Worker. Set workerdServiceName to its service's name in the workerd config of "${name}" (ADR-0089 §3)`);
      const host = byName.get(name);
      const why = name === b.name ? "is the bundle itself"
        : !host ? `is not a declared bundle (declared: ${bundles.map((x) => x.name).join(", ")})`
        : host.kind?.workerd ? `is itself a Worker, inside "${text(host.kind.workerd.host)}". Name the bundle that runs the workerd`
        : text(host.workerdServiceName) === "" ? `names no Worker of its own, so nothing says its image runs workerd. Set workerdServiceName on "${name}"`
        : null;
      if (why) throw new Error(`${who} and its host "${name}" ${why} (ADR-0089 §3)`);
      // What only a process has.
      const facet = declaredDimensions(b.confinement).map((d) => `confinement.${d}`);
      const only = (b.placements ?? []).length > 0 ? "a placement row. It runs wherever its host is placed"
        : b.perTenant === true ? "perTenant. Its host is what runs once per tenant"
        : facet.length > 0 ? `${facet.join(" and ")}. A confinement facet confines a process`
        : null;
      if (only) throw new Error(`${who} and declares ${only}, and "${name}" is the process: declare it there (ADR-0089 §3)`);
    }
    if (worker === "") continue;
    // A Worker's name is private to its host, and one bundle's there.
    const process = hosted ? text(hosted.host) : b.name;
    const key = `${process}\u0000${worker}`;
    if (claimed.has(key)) {
      throw new Error(
        `bundles "${claimed.get(key)}" and "${b.name}" both name the Worker "${worker}" in the workerd of "${process}". ` +
          `A workerd config has one service of a name: give each bundle its own (ADR-0089 §2)`,
      );
    }
    claimed.set(key, b.name);
  }
}
