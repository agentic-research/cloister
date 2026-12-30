// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/hosts.mjs — the host link (ADR-0089 §2 to §5).
//
// A bundle whose image runs workerd is a host: an external bundle that names
// its own Worker in `workerdServiceName`. A bundle of kind `workerd` is a
// Worker inside another bundle's workerd, and names that bundle in
// `[bundles.workerd] host`. That is the one place "inside" is written, and
// `hostOf` is the one function that reads it. Two bundles are in one workerd
// when they have the same host, never because each names a Worker.
//
// An input's host is written the same way (§5): `[inputs.X.tenancy] host`
// names the bundle the input runs in, and `inputHosts` is the one function
// that reads it.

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

/** The gateway's Worker's name in its host's config: the service config.capnp, the template, runs the built code as (ADR-0090 §1). */
export const GATEWAY_WORKER = "cloister";

/**
 * True for the bundle that runs the gateway: a host whose own Worker is the
 * gateway's. It is the one host whose workerd config `cloister cluster
 * generate` renders (`gateway/config.capnp`, ADR-0090 §2), so the one whose
 * config the rails read (§8). Reads either shape: `checkableBundle` carries
 * the Worker's name. `gatewayHost` refuses two (gateway-host.mjs).
 */
export const runsGateway = (bundle) => !isHosted(bundle) && text(bundle?.workerdServiceName) === GATEWAY_WORKER;

/** Why nothing holds what a host's config names: it is not the one `cloister cluster generate` renders. */
const unrendered = (host) =>
  `nothing renders "${host.name}"'s workerd config. \`cloister cluster generate\` renders one, for the host whose own Worker is ` +
  `the gateway's, "${GATEWAY_WORKER}" (ADR-0090 §2), and a second host's is not decided yet (ADR-0090, "Not decided here")`;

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
 * The name of the bundle whose process dials connection `c`: the host of the
 * bundle that declares it (ADR-0089 §4, "Ends in two hosts"). A Worker inside
 * a host has no process of its own, so its connection out of the host is
 * dialled by the host's, and a placement lowers it as an edge from the host:
 * its network, its policy, its grant, its start order. What names the edge
 * stays the declaration's, `c.from` and `c.name`, which its binding and its
 * address flag are named by.
 *
 * It is a name, the one the Worker gives its host, and a reader looks it up
 * as it would `c.from`. The parser holds that name to a declared bundle. A
 * view of the cluster that leaves the host out, as compose's does for a host
 * placed elsewhere, does not run the process that dials, and a reader of it
 * finds no such bundle there: nothing stands in for the host, and the
 * Worker's own name is never read as a process. `c.from` itself when it is
 * no bundle `byName` holds.
 *
 * @param {{from: string}} c a connection
 * @param {Map<string, object>} byName the bundles a reader holds, by name
 */
export function dialerOf(c, byName) {
  const from = byName.get(c.from);
  if (from === undefined) return c.from;
  return isHosted(from) ? hostNameOf(from) : from.name;
}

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
 * The configuration values the gateway's host declares (ADR-0090 §5): its
 * env rows bound to no connection, each a literal or a secret. Its other rows
 * are its Worker's service bindings. Empty for every other bundle.
 *
 * A Worker reads a variable only through a binding its workerd config takes
 * `fromEnvironment`. The one config cloister renders is the gateway's, and it
 * binds a value of the host's that way when the template, config.capnp,
 * writes a binding of its name so (`renderGatewayConfig`, which refuses a row
 * no binding reads).
 */
export function gatewayValueRows(bundle) {
  return runsGateway(bundle) ? envRowsOf(bundle).filter((row) => text(row?.connection) === "") : [];
}

/**
 * The env rows of `bundle` a placement writes as variables of the process it
 * starts: for a bundle that names a Worker, the gateway's host's
 * configuration values (`gatewayValueRows`) and nothing else, and every row
 * of any other bundle.
 *
 * Each other row of a bundle that names a Worker is a service binding in its
 * workerd config, and the parser refuses any other (`assertWorkerHosts`). A
 * binding to a Worker in the same host has no address, and one whose
 * connection leaves the host has its address on workerd's command line, which
 * the placement writes (`hostStart`) (ADR-0075 §14, ADR-0089 §4). Only a
 * bundle that names a Worker has a connection that stays inside a host: a
 * host names its own (`assertHosts`), and no connection targets its source.
 */
export function placedEnvRows(bundle) {
  return text(bundle?.workerdServiceName) !== "" ? gatewayValueRows(bundle) : envRowsOf(bundle);
}

/** The arguments a bundle starts with, on a validated bundle or a checkable one. */
export const argsOf = (bundle) => bundle?.kind?.external?.args ?? bundle?.args ?? [];

/** The directory a joined `-I<dir>` or `--import-path=<dir>` names, or "" for any other argument. */
export function importPathOf(arg) {
  if (arg.startsWith("--import-path=")) return arg.slice("--import-path=".length);
  return arg.startsWith("-I") ? arg.slice(2) : "";
}

/**
 * What in the command line `host` starts workerd with is not read, as a
 * clause about the host, or null when all of it is.
 *
 * A host's `args` are workerd's arguments: every placement starts the
 * process with them, and appends to them only the addresses of the bindings
 * that leave it (`hostStart`, ADR-0075 §14, §15). `workerd serve` takes options that open the process beside
 * its config: `--debug-port` "exposes a privileged interface that allows
 * access to all services in the process", and `--socket-addr` moves a
 * listener. Those are not listed here. One shape is read,
 *
 *   serve [--experimental] [-I<dir> | --import-path=<dir>]... <config-file>
 *
 * and anything else is named as not read. `--experimental` permits features
 * the config asks for and opens nothing itself. An import path names a
 * directory the config's imports are found under, and opens nothing either:
 * the gateway's image keeps its code's capnp under one (ADR-0090 §1). It is
 * read only joined to its directory, one argument, so that a directory given
 * as the next argument is not taken for the config file. A second argument
 * that is not an option would name a constant of the config file, and the
 * rails evaluate the one called `config`.
 */
export function hostStartProblem(host) {
  const args = argsOf(host);
  const who = `"${host?.name}"`;
  if (args.length === 0) return `${who} declares no args, so the command line its image starts workerd with is not declared`;
  if (args[0] !== "serve") return `${who} starts workerd with ${JSON.stringify(args[0])} first, and the command read here is "serve"`;
  const files = [];
  for (const arg of args.slice(1)) {
    if (arg === "--experimental" || importPathOf(text(arg)) !== "") continue;
    if (text(arg).startsWith("-")) return `${who} starts workerd with ${JSON.stringify(arg)}, an option not read here`;
    files.push(arg);
  }
  if (files.length !== 1) {
    return `${who} starts workerd with ${files.length} arguments that are not options${files.length === 0 ? "" : ` (${files.map((f) => JSON.stringify(f)).join(", ")})`}, and one is read: its config file`;
  }
  return null;
}

/**
 * What holds an edge inside one host, from the declaration: its strength,
 * and the mechanism in a sentence (ADR-0089 §4).
 *
 * The edge is a service binding in the host's workerd, which the workerd
 * driver writes from the connection. It is `capability` when nothing but
 * such a binding reaches the target Worker, and each part of that is held
 * where it can be read:
 *
 *   - the target has no listener: the parser (`hostedPortProblem`);
 *   - the process opens nothing beside its config: the host's command line,
 *     read here (`hostStartProblem`);
 *   - the host's config names the target nowhere but as its service, and
 *     every socket serves the host's own Worker: `lint:bundle-isolation`
 *     Inv 19, over the config `cloister cluster generate` renders. It
 *     renders one, the gateway's host's (`runsGateway`), and every placement
 *     of that host gives it to the host to serve (ADR-0090 §2, §4). An edge
 *     inside any other host is in a config nothing renders or reads, so it
 *     is `none`.
 *
 * The host's own Worker is what its sockets serve. An edge to it from a
 * Worker it hosts adds a caller and holds none back, so it is `none`.
 *
 * All of it is a statement about the config the cluster directory renders
 * for the host, read from the declaration that config is rendered from
 * (ADR-0089 §4, amended 2026-12-09).
 *
 * @param {object} host the bundle both ends run in (validated or checkable)
 * @param {object} target the bundle the edge reaches
 * @returns {{strength: "none" | "capability", why: string}}
 */
export function insideHostHold(host, target) {
  if (!isHosted(target)) {
    return {
      strength: "none",
      why: `"${host.name}"'s own Worker is the one its sockets serve, so whoever reaches a port of "${host.name}" reaches it: this binding adds a caller and holds none back`,
    };
  }
  const unread = hostStartProblem(host);
  if (unread !== null) {
    return {
      strength: "none",
      why: `${unread}. What the process opens beside its config is then not known (workerd's --debug-port, for one, reaches every service in it), so nothing shows the binding is the only way to "${target.name}"`,
    };
  }
  if (!runsGateway(host)) {
    return {
      strength: "none",
      why: `${unrendered(host)}. So no config cloister writes carries this binding, and no rail reads what names "${target.name}"'s Worker in the one "${host.name}" serves`,
    };
  }
  return {
    strength: "capability",
    why: `the workerd config \`cloister cluster generate\` renders for "${host.name}" from this declaration, which every placement of "${host.name}" gives it to serve, names "${target.name}"'s Worker only where a connection declared to it is bound, and no socket serves it (lint:bundle-isolation Inv 19 holds the rendered config). "${host.name}" starts workerd with nothing that opens another way in. So a Worker with no connection to "${target.name}" has no path to it. A caller that relays requests extends this to whoever can reach it, which is that caller's own edge`,
  };
}

/**
 * What the process that dials an edge adds to the edge's strength, when that
 * process is a host's workerd (ADR-0089 §4, "Ends in two hosts", amended
 * 2026-12-08). The placement gives the edge between the two processes its
 * strength, as it gives any edge. A host's process runs more than one Worker
 * and dials for each, so that strength is the declaring Worker's edge only
 * when nothing else in the process reaches the target through the address
 * it dials. Each part of that is held where it can be read:
 *
 *   - the external service the edge leaves through is bound under one name,
 *     the declaring Worker's binding: the workerd driver generates it from
 *     the connection, and `lint:bundle-isolation` Inv 16 holds the config;
 *   - every other Worker in the process has no way out of its isolate but its
 *     own bindings: a cluster-tier Worker, which Inv 1 and Inv 17 hold to
 *     that. No rail holds a Worker of another tier to it;
 *   - the process opens nothing beside its config: the host's command line,
 *     read here (`hostStartProblem`). workerd's --debug-port reaches every
 *     service in the process, the one the edge leaves through among them.
 *
 * The rails read one config, the one `cloister cluster generate` renders for
 * the gateway's host (`runsGateway`, ADR-0090 §8). In any other host they
 * hold nothing, so an edge out of one that runs another declared Worker is
 * `none` too.
 *
 * Null when the process runs no workerd, and when its command line is read
 * and the declaring Worker is the only one in the process: the placement's
 * reading is then the whole of it. Otherwise `capped` is true when the edge
 * is `none`, and `why` says, in sentences, what holds it or what does not.
 *
 * Like `insideHostHold`, a statement about the config the cluster directory
 * renders for the host, read from the declaration it is rendered from. The
 * graph and the parser's `minStrength` check read it.
 *
 * @param {string} from the bundle that declares the connection
 * @param {Map<string, object>} byName every bundle as declared (the zod shape: it reads `tier` and `workerdServiceName`), by name
 * @returns {null | {capped: boolean, why: string}}
 */
export function leavingHostHold(from, byName) {
  const host = hostOf(byName.get(from), byName);
  if (host === null || isHosted(host) || text(host.workerdServiceName) === "") return null;
  const dials = `"${host.name}"'s process dials it for ${from === host.name ? "its own Worker" : `the Worker "${from}"`}`;
  const alone = `so nothing shows the process carries the edge for "${from}" alone (ADR-0089 §4)`;
  const unread = hostStartProblem(host);
  if (unread !== null) {
    return {
      capped: true,
      why: `${dials}, and ${unread}. What the process opens beside its config is then not known (workerd's --debug-port, for one, reaches every service in it, the one this edge leaves through among them), ${alone}`,
    };
  }
  const said = (b) => (b === host ? `"${host.name}"'s own Worker` : `the Worker "${b.name}"`);
  const others = [...byName.values()].filter((b) => b.name !== from && hostOf(b, byName) === host);
  const open = others.filter((b) => b.tier !== "cluster");
  if (open.length > 0) {
    return {
      capped: true,
      why: `${dials}, and ${open.map((b) => `${said(b)} is ${b.tier}-tier`).join(", and ")}. No rail holds a Worker that is not ` +
        `cluster-tier to no way out of its isolate (Inv 1 and Inv 17 hold a cluster-tier Worker's): it can reach what the process reaches, ${alone}`,
    };
  }
  if (others.length === 0) return null;
  if (!runsGateway(host)) {
    return {
      capped: true,
      why: `${dials}, and runs ${others.map(said).join(" and ")} too, and ${unrendered(host)}. Inv 16, Inv 1 and Inv 17 read the ` +
        `gateway's host's config, and no rail reads what the Workers in "${host.name}" reach, ${alone}`,
    };
  }
  const one = others.length === 1;
  return {
    capped: false,
    why: `${dials}. In the config \`cloister cluster generate\` renders for "${host.name}", only "${from}"'s binding names the external service the edge leaves through (Inv 16), and ${others.map(said).join(" and ")}, ` +
      `in the same process, ${one ? "is" : "are"} cluster-tier, with no way out of ${one ? "its isolate" : "their isolates"} but ${one ? "its" : "their"} own ` +
      `bindings (Inv 1, Inv 17). So the process carries the edge for "${from}" alone (ADR-0089 §4)`,
  };
}

/**
 * Why nothing shows what the Workers of a host's process reach beside their
 * bindings, or null when it is read: the host starts workerd with nothing
 * that opens the process beside its config (`hostStartProblem`), and its
 * config is the one `cloister cluster generate` renders (`runsGateway`),
 * where `lint:bundle-isolation` holds what each Worker's requests go to when
 * they name no binding: a cluster-tier Worker's to no network (Inv 1), and
 * any other's to where the host may call (Inv 22, ADR-0078 §10).
 *
 * @param {object} host a bundle that names a Worker of its own (validated)
 * @returns {string | null}
 */
export function unreadOutbound(host) {
  const unread = hostStartProblem(host);
  if (unread !== null) return `${unread}. What the process opens beside its config is then not known`;
  return runsGateway(host) ? null : unrendered(host);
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
  if (p.loopbackOnly === true) return `${inside}, so it serves its port on no address, and loopbackOnly says nothing of it (ADR-0089 §3)`;
  if (p.expose === "edge") return `${inside}, so nothing publishes its port on the host's loopback. Expose it "cluster", and reach it from a Worker of the same host (ADR-0089 §3)`;
  if (!BINDING_PROTOCOLS.includes(p.appProtocol)) {
    return `${inside}, so its port is reached through a service binding, which carries ${BINDING_PROTOCOLS.join(" and ")}, not ${JSON.stringify(p.appProtocol)} (ADR-0089 §3)`;
  }
  return null;
}

/**
 * Why a Worker inside another bundle's workerd may not set entryPoint, which
 * ADR-0089 §3 retired. The parser refuses the key wherever a cluster.toml
 * writes it (WITHHELD, withheld-fields.mjs), and assertHosts a value of it in
 * a Cluster read from anywhere else.
 *
 * @param {unknown} name the bundle's name
 */
export function retiredEntryPointRefusal(name) {
  return (
    `bundle ${JSON.stringify(name)} has kind "workerd", a Worker inside another bundle's workerd, and sets entryPoint, ` +
    `which is retired: nothing read it. A Worker's code is declared where workerd reads it, in its host's workerd config. ` +
    `Remove entryPoint (ADR-0089 §3)`
  );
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
      if (text(hosted.entryPoint) !== "") throw new Error(retiredEntryPointRefusal(b.name));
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
      const only = (b.placements ?? []).length > 0 ? "a placement row. It runs wherever its host is placed"
        : b.perTenant === true ? "perTenant. Its host is what runs once per tenant"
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

const list = (v) => (Array.isArray(v) ? v : []);

/**
 * The refusal of each tenancy key ADR-0089 §5 retired, by key: what it said,
 * and what to write instead. The parser refuses either key where a
 * cluster.toml writes it (WITHHELD, withheld-fields.mjs), and inputHosts a
 * value of one in a Cluster read from anywhere else.
 *
 * @type {Readonly<Record<string, (table: string, value: unknown) => string>>}
 */
export const RETIRED_TENANCY = Object.freeze({
  workerdId: (table, value) =>
    `${table} sets workerdId, which is retired: it named the bundle the input runs in, and that bundle need not run workerd. Write host = ${JSON.stringify(text(value))} (ADR-0089 §5)`,
  sharesWorkerdWith: (table, value) =>
    `${table} sets sharesWorkerdWith, which is retired. Write sharesHostWith = ${JSON.stringify(list(value))} (ADR-0089 §5)`,
});

/**
 * The bundle each input runs in (ADR-0089 §5, amended 2026-12-08): the
 * bundle its `tenancy.host` names, or else the bundle that has the input's
 * own name. An input with neither runs outside the cluster, reached by a
 * connection or a URL, and has no host in it. Nothing is read from a
 * bundle's tier or from the order bundles are declared in.
 *
 * The one reading of an input's host, for the parser, the compose emitter
 * and lint Inv 7 and 10. `problems` says, by input and key, what a
 * declaration cannot mean, and the parser refuses it: a key §5 retired, a
 * host that is no bundle, inputs that say they share a host and do not run in
 * one, and an input that says it is of another tier than its host's
 * (ADR-0030 §A5).
 *
 * @param {Array<object>} inputs validated inputs (the zod shape)
 * @param {Array<object>} bundles validated bundles
 * @returns {{hosts: Map<string, string>, byHost: Map<string, string[]>, problems: string[]}}
 *   `hosts` maps each input that runs in a bundle of the cluster to that
 *   bundle, and `byHost` each such bundle to its inputs, in declared order
 */
export function inputHosts(inputs, bundles) {
  const declaredBundles = new Set(bundles.map((b) => b.name));
  const names = new Set(inputs.map((i) => i.name));
  const hosts = new Map();
  const unread = new Set();
  const problems = [];
  const at = (input) => `[inputs.${input.name}.tenancy]`;
  for (const input of inputs) {
    const t = input.tenancy ?? {};
    if (text(t.workerdId) !== "") problems.push(RETIRED_TENANCY.workerdId(at(input), t.workerdId));
    if (list(t.sharesWorkerdWith).length > 0) problems.push(RETIRED_TENANCY.sharesWorkerdWith(at(input), t.sharesWorkerdWith));
    const declared = text(t.host);
    if (declared === "") {
      if (declaredBundles.has(input.name)) hosts.set(input.name, input.name);
    } else if (declaredBundles.has(declared)) {
      hosts.set(input.name, declared);
    } else {
      unread.add(input.name);
      problems.push(
        `${at(input)} host = ${JSON.stringify(declared)}, which is not a declared bundle (declared: ${[...declaredBundles].join(", ") || "none"}). ` +
          `Name the bundle the input runs in, or remove host when it runs outside the cluster (ADR-0089 §5)`,
      );
    }
  }
  const runsIn = (name) => (hosts.has(name) ? `runs in "${hosts.get(name)}"` : "runs in no bundle of the cluster");
  for (const input of inputs) {
    for (const partner of list(input.tenancy?.sharesHostWith)) {
      if (partner === input.name) {
        problems.push(`${at(input)} sharesHostWith names the input itself (ADR-0089 §5)`);
      } else if (!names.has(partner)) {
        problems.push(`${at(input)} sharesHostWith names "${partner}", which is not an input (declared: ${[...names].join(", ")}) (ADR-0089 §5)`);
      } else if (unread.has(input.name) || unread.has(partner)) {
        continue; // its host is refused above, by name
      } else if (!hosts.has(input.name) || hosts.get(input.name) !== hosts.get(partner)) {
        problems.push(
          `${at(input)} sharesHostWith names "${partner}", but "${input.name}" ${runsIn(input.name)} and "${partner}" ${runsIn(partner)}. ` +
            `Inputs that share a host run in one bundle: give both the same host (ADR-0089 §5)`,
        );
      }
    }
  }
  // An input's tier is its host's: trustedTier is said of an input that runs
  // in a hypervisor-tier bundle, and of no other.
  const tiers = new Map(bundles.map((b) => [b.name, b.tier]));
  for (const input of inputs) {
    if (unread.has(input.name)) continue; // its host is refused above, by name
    const host = hosts.get(input.name);
    const trusted = input.tenancy?.trustedTier === true;
    if (trusted === (host !== undefined && tiers.get(host) === "hypervisor")) continue;
    problems.push(
      trusted
        ? `${at(input)} trustedTier = true, and "${input.name}" ${runsIn(input.name)}${host === undefined ? "" : ", which is of the cluster tier"}. ` +
            `An input's tier is its host's: name the hypervisor-tier bundle it runs in as its host, or remove trustedTier (ADR-0030 §A5)`
        : `"${input.name}" ${runsIn(input.name)}, which is of the hypervisor tier, and ${at(input)} does not say so. ` +
            `An input's tier is its host's: write trustedTier = true, or run the input in a cluster-tier bundle (ADR-0030 §A5)`,
    );
  }
  const byHost = new Map();
  for (const [input, host] of hosts) byHost.set(host, [...(byHost.get(host) ?? []), input]);
  return { hosts, byHost, problems };
}
