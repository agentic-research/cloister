// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One graph (ADR-0075).
//
// cluster.toml states every edge as a `[[connections]]` row: this bundle may
// reach that port of that one, in an environment. The gateway's own edges
// were `[[wires]]` rows once, and are connections too (ADR-0075 §9): a wire
// is the role of a connection whose source sits above its target.
//
// This module reads them and gives every edge the same facts:
//
//   carrier    how the edge is carried where it runs
//   strength   what stops a bundle that is NOT the declared caller
//              (none < policy < capability, ADR-0070 §3)
//   why        the mechanism, or the absence of one, in a sentence
//   role       wire, peer or upward, from the tiers of its two ends
//              (ADR-0075 §9, §10); unplaced, to a Kubernetes Service
//              cloister does not place, which has no tier (ADR-0069 §1,
//              amendment of 2026-12-08)
//
// A strength here is never a hope. It is what the emitter for that placement
// writes today. Where nothing enforces an edge the answer is "none", with the
// reason, so the gap is stated by the tool and not found by a reader.
//
// An edge between two bundles of one host does not leave the process: it is
// a service binding in the host's workerd config, and no placement carries
// it (ADR-0089 §4). It is listed with the rest, as what it is. What holds it
// is read from the declaration (`insideHostHold`), because the config is not
// read here: it is the one `cloister cluster generate` renders for the
// gateway's host, a rail holds it to what that function says, and the reason
// printed names it. Nothing renders another host's config, so an edge inside
// one is "none" (ADR-0090 §8).
//
// It reads cluster.toml only. It writes nothing and starts nothing.

import {
  MANIFEST_KINDS,
  NO_SERVICE,
  STRENGTHS,
  bridgedWhy,
  checkableBundle,
  isBridged,
  isServiceTarget,
  joinable,
  normalizeConnections,
  placementFor,
  placementManifest,
  serviceHost,
  serviceLabel,
  serviceOf,
  serviceWhy,
  strengthsIn,
  toLabel,
} from "./connections.mjs";
import { connectionEdgeOf, networkExposure, networkPlan } from "./http-networks.mjs";
import { composeView } from "./compose-placement.mjs";
import { dialerOf, hostOf, insideHostHold, leavingHostHold } from "./hosts.mjs";
import { bundleServices, connectionSocketExposure, socketPlan } from "./socket-dirs.mjs";

const quoted = (names) => names.map((name) => `"${name}"`).join(" and ");

// The hypervisor tier sits above the cluster tier: it mediates what runs there
// (ADR-0011). A tier not ranked here is refused, never placed by a guess.
const TIER_RANK = new Map([["cluster", 0], ["hypervisor", 1]]);

/**
 * What an edge is, from the tiers of its two ends (ADR-0075 §9, §10). A wire
 * runs from the hypervisor tier down to the cluster tier, a peer joins two
 * bundles of one tier, and an upward edge runs from the cluster tier up to the
 * hypervisor tier.
 *
 * Nothing declares the role. Each end's `tier` is read as the parsed cluster
 * states it: the schema gives every bundle one, and the parser refuses an edge
 * that names a bundle it does not declare.
 */
export function edgeRole(from, to, declared) {
  const [source, target] = [from, to].map((name) => {
    const bundle = declared.get(name);
    if (!bundle) throw new Error(`graph: "${name}" is an end of an edge and not a declared bundle`);
    if (!TIER_RANK.has(bundle.tier)) {
      throw new Error(`graph: bundle "${name}" has tier ${JSON.stringify(bundle.tier)}, which is not one of ${[...TIER_RANK.keys()].join(", ")}`);
    }
    return TIER_RANK.get(bundle.tier);
  });
  return source > target ? "wire" : source === target ? "peer" : "upward";
}

/** The role, as the text output says it. */
const ROLE_PHRASE = {
  wire: "from the hypervisor tier to the cluster tier",
  peer: "both ends in one tier",
  upward: "from the cluster tier to the hypervisor tier",
  unplaced: "to a Service cloister does not place, which has no tier",
};


/**
 * What holds an edge to a socket that something binds: who mounts its
 * directory (ADR-0075 §5, §11). Every holder that binds the socket or is
 * handed it by a connection is declared; any other makes it `none`.
 */
function socketHeld({ dir, bound, callers, undeclared }) {
  if (undeclared.length) {
    return {
      strength: "none",
      why: `${quoted(undeclared)} also ${undeclared.length === 1 ? "mounts" : "mount"} ${dir} (for a socket of ${undeclared.length === 1 ? "its" : "their"} own there, or an edge to another bundle that binds there) with no connection to this socket, and can open it. A directory of its own would hold it`,
    };
  }
  return {
    strength: "capability",
    why: `${dir} is mounted only into ${quoted(bound)} and its declared ${callers.length === 1 ? "caller" : "callers"} ${quoted(callers)}: a bundle with no connection to the socket has no path to it. A caller that relays requests extends this to whoever can reach it, which is that caller's own edge`,
  };
}

/**
 * A connection between two compose bundles: what the plans the emitter writes
 * from say holds it. Its network (ADR-0075 §6, §7), the caller's own
 * namespace (§8), or, to a port served on a unix socket, who mounts the
 * socket's directory (§5, §11). Read from `socket-dirs.mjs` and
 * `http-networks.mjs`, the functions the emitter mounts volumes and attaches
 * networks from, so this cannot describe a compose file other than the one
 * written.
 *
 * The bundle-isolation rails (Inv 1, 4, 5) hold the WORKER's bindings to the
 * declared connections, which is a different thing: they bound what the
 * gateway's own code can name, not what a container beside it can dial.
 */
function composeConnection(c, nets, plan, services) {
  const edge = connectionEdgeOf(c.from, c.name, nets);
  if (!edge) return { strength: "none", why: `the compose file is written for env "${nets.env}", and this connection has no target there` };
  if (edge.kind === "socket") {
    const over = `socket ${edge.path}`;
    const reach = connectionSocketExposure(edge.from, edge.connection, plan);
    if (reach?.path !== edge.path) return { over, strength: "none", why: `compose mounts no directory for ${edge.path} into "${edge.dialer}"` };
    if (reach.bound.length === 0) return { over, strength: "none", why: `nothing binds ${edge.path}, so a dial there reaches no one` };
    return { over, ...socketHeld(reach) };
  }
  const over = edge.address || edge.hostPort || "";
  if (edge.kind === "namespace") {
    return { over, strength: "none", why: `"${edge.to}" runs inside "${edge.dialer}"'s network namespace. Who else reaches it depends on the address it listens on, and compose does not constrain that: on any address but loopback, every container on a network "${edge.dialer}" is on can` };
  }
  if (edge.kind !== "network") return { over, strength: "none", why: `${edge.reason}, so compose cannot carry it` };
  const { network, undeclared } = networkExposure(edge, nets, services);
  if (undeclared.length) {
    return { over, strength: "none", why: `${quoted(undeclared)} ${undeclared.length === 1 ? "shares" : "share"} the network namespace of an end of this connection, so ${undeclared.length === 1 ? "it is" : "they are"} on network ${network} too, with no connection to "${edge.to}"` };
  }
  return {
    over,
    strength: "capability",
    why: `only "${edge.dialer}" and "${edge.to}" are on network ${network}, and no container is on a shared one, so a bundle with no connection has no route to the port. The network joins them both ways: "${edge.to}" can reach "${edge.dialer}"'s ports too`,
  };
}

/** Why a connection edge has the strength it has, from the kinds of its ends. */
function connectionWhy(ends, fromKind, toKind, strength, unwritten) {
  if (fromKind === null || toKind === null) {
    const unplaced = ends.filter(([, kind]) => kind === null).map(([name]) => `"${name}"`);
    return `${unplaced.join(" and ")} ${unplaced.length === 1 ? "has" : "have"} no placement in this environment, so nothing lowers the edge`;
  }
  if (unwritten.length) {
    return `${unwritten.map((name) => `"${name}"`).join(" and ")} ${unwritten.length === 1 ? "names" : "name"} no manifest here, so cloister writes no policy for it: what holds this edge is whatever its plan applies`;
  }
  if (!joinable(fromKind, toKind)) {
    return `no emitter joins a ${fromKind} bundle to a ${toKind} one: that needs a broker`;
  }
  if (strength === "capability") return "the host runtime hands the socket to the declared caller and to no one else";
  if (strength === "policy") return "a NetworkPolicy on the target admits the declared callers and refuses the rest";
  if (toKind === "knative") return "requests arrive through Knative's ingress, which does not tell callers apart";
  return `nothing cloister writes for a ${toKind} placement refuses an undeclared caller`;
}

/**
 * An edge inside one host (ADR-0089 §4): how it is carried, and what holds
 * it. The binding is in the host's workerd config, so it is the same wherever the
 * host is placed, and it exists where the host does.
 */
function insideHostEdge(host, hostKind, target) {
  const carrier = `inside "${host.name}"'s workerd (${hostKind ?? "unplaced"}), a service binding to the Worker "${target.workerdServiceName ?? ""}"`;
  if (hostKind === null) {
    return { carrier, strength: "none", why: `"${host.name}" has no placement in this environment, so the workerd the edge is inside does not run here` };
  }
  return { carrier, ...insideHostHold(host, target) };
}

/**
 * Every edge cluster.toml declares, for one environment.
 *
 * @param {object} cluster a parsed cluster (the zod shape)
 * @param {string} env the environment connections are read for
 * @returns {{env: string, edges: Array, elsewhere: Array, counts: Record<string, number>}}
 *   `elsewhere` lists connections with no target in `env`, so none is dropped
 *   without a word.
 */
export function clusterGraph(cluster, env) {
  const declared = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const bundles = new Map((cluster.bundles ?? []).map((b) => [b.name, checkableBundle(b)]));
  // Edges of the compose cluster are read against what compose runs.
  const view = composeView(cluster);
  const plan = socketPlan(view.cluster, view.env);
  const nets = networkPlan(view.cluster, view.env);
  const services = bundleServices(view.cluster, view.env);
  const edges = [];
  const elsewhere = [];
  const connections = normalizeConnections(cluster.connections ?? []);
  // What holds an edge between two placed bundles: the same function the
  // minStrength rail reads.
  const strengthIn = strengthsIn([...bundles.values()], connections, env);

  for (const c of connections) {
    const target = c.targets.find((t) => t.env === env);
    if (!target) {
      elsewhere.push({ from: c.from, name: c.name, envs: c.targets.map((t) => t.env) });
      continue;
    }
    // A Worker inside a host dials through its host's process, so the edge is
    // the host's (`dialerOf`, ADR-0089 §4), and its source is still named.
    const dialer = dialerOf(c, declared);
    const through = dialer === c.from ? "" : ` (through "${dialer}")`;
    // A Service cloister does not place. The parser lets only a bundle placed
    // kubernetes or knative name one, and nothing cloister writes holds the
    // edge (ADR-0069 §1, ADR-0070 §3, amendments of 2026-12-08).
    if (isServiceTarget(target)) {
      const s = target.kubernetesService;
      const fromKind = placementFor(bundles.get(dialer), env);
      edges.push({
        from: c.from,
        to: "",
        declaredAs: "connection",
        name: c.name,
        carrier: `${fromKind ?? "unplaced"}${through} → ${serviceLabel(s)}, port ${s.port}, at its cluster DNS name ${serviceHost(s)}`,
        strength: "none",
        minStrength: c.minStrength || "none",
        meetsMinimum: STRENGTHS.indexOf("none") >= STRENGTHS.indexOf(c.minStrength || "none"),
        why: serviceWhy(s),
        role: "unplaced",
        service: serviceOf(target),
      });
      continue;
    }
    // Two bundles of one host: a binding inside that host's workerd.
    const host = hostOf(declared.get(c.from), declared);
    if (host !== null && host.name === hostOf(declared.get(target.bundle), declared)?.name) {
      const inside = insideHostEdge(host, placementFor(bundles.get(host.name), env), declared.get(target.bundle));
      edges.push({
        from: c.from,
        to: target.bundle,
        declaredAs: "connection",
        name: c.name,
        carrier: inside.carrier,
        strength: inside.strength,
        minStrength: c.minStrength || "none",
        meetsMinimum: STRENGTHS.indexOf(inside.strength) >= STRENGTHS.indexOf(c.minStrength || "none"),
        why: inside.why,
        role: edgeRole(c.from, target.bundle, declared),
        service: NO_SERVICE,
      });
      continue;
    }
    const fromKind = placementFor(bundles.get(dialer), env);
    const toKind = placementFor(bundles.get(target.bundle), env);
    // An end whose placement reads a manifest, and names none, is described
    // somewhere else (a plan). cloister writes nothing for it.
    const unwritten = [[dialer, fromKind], [target.bundle, toKind]]
      .filter(([name, kind]) => MANIFEST_KINDS.includes(kind) && placementManifest(bundles.get(name), env) === "")
      .map(([name]) => name);
    // A bridged edge is lowered on both sides: `runtime plan` writes the
    // guest's half, and `cluster k8s` the cluster's (ADR-0072 §4).
    const bridged = isBridged(fromKind, toKind);
    const lowered = fromKind !== null && toKind !== null && (joinable(fromKind, toKind) || bridged) && unwritten.length === 0;
    // Between two compose bundles the strength is a fact about this edge,
    // read from the network plan the emitter attaches services from.
    const composed = fromKind === "compose" && toKind === "compose" ? composeConnection(c, nets, plan, services) : null;
    const held = !composed && lowered ? strengthIn(fromKind, toKind, target.bundle) : null;
    const placed = composed ? composed.strength : held ? held.strength : "none";
    // The process that dials, when it is a host's workerd, dials for each of
    // its Workers: what holds the address to the declaring one is read too,
    // and caps the edge when it does not hold (ADR-0089 §4).
    const leaving = leavingHostHold(c.from, declared);
    const strength = leaving?.capped ? "none" : placed;
    const over = composed?.over ? `, ${composed.over}` : bridged ? ", from the host to the target Service's node port, through LLO's broker" : "";
    edges.push({
      from: c.from,
      to: target.bundle,
      declaredAs: "connection",
      name: c.name,
      carrier: `${fromKind ?? "unplaced"}${through} → ${toKind ?? "unplaced"}, port "${target.port}"${over}`,
      strength,
      // "none" when cluster.toml asks for no minimum: every edge meets it.
      minStrength: c.minStrength || "none",
      meetsMinimum: STRENGTHS.indexOf(strength) >= STRENGTHS.indexOf(c.minStrength || "none"),
      why: [
        composed
          ? composed.why
          : held?.bridges.length
            ? bridgedWhy(target.bundle, target.port, held.bridges)
            : connectionWhy([[dialer, fromKind], [target.bundle, toKind]], fromKind, toKind, placed, unwritten),
        leaving?.why,
      ].filter(Boolean).join(". "),
      role: edgeRole(c.from, target.bundle, declared),
      service: NO_SERVICE,
    });
  }

  const counts = Object.fromEntries(STRENGTHS.map((s) => [s, edges.filter((e) => e.strength === s).length]));
  return { env, edges, elsewhere, counts };
}

/** The graph as lines for a person: one edge, then what holds it. */
export function renderGraph(graph) {
  const lines = [];
  const total = graph.edges.length;
  lines.push(`${total} ${total === 1 ? "edge" : "edges"} for env "${graph.env}": ` + [...STRENGTHS].reverse().map((s) => `${graph.counts[s]} ${s}`).join(", "));
  for (const e of graph.edges) {
    lines.push("");
    lines.push(`${e.from} → ${toLabel(e)}   [${e.strength}]   ${e.declaredAs} "${e.name}"`);
    lines.push(`  role:    ${e.role}, ${ROLE_PHRASE[e.role]}`);
    lines.push(`  carried: ${e.carrier}`);
    lines.push(`  held by: ${e.why}`);
    if (!e.meetsMinimum) lines.push(`  BELOW its minStrength "${e.minStrength}"`);
  }
  if (graph.elsewhere.length) {
    lines.push("");
    lines.push(`Not in env "${graph.env}":`);
    for (const c of graph.elsewhere) {
      lines.push(`  ${c.from} → connection "${c.name}" has targets only for ${c.envs.length ? c.envs.map((x) => `"${x}"`).join(", ") : "no environment"}`);
    }
  }
  return lines.join("\n");
}
