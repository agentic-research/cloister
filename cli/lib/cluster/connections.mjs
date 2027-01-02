// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/connections.mjs — declared ports + connections
// (ADR-0069 §1–2) and their microvm lowering (ADR-0070 §4), cloister-991e65.
//
// Two consumers, one rule set:
//   - toml-to-cluster runs `assertPortsAndConnections` as a build-time check,
//     so an unresolvable declaration fails `task cluster:toml` by name;
//   - `cloister runtime plan` validates cluster.toml through that same
//     pipeline (`parseTomlToCluster`), then `lowerChannels` turns the
//     declarations into confinement/v1 §6 `unixSocket.allow` grants with
//     `guestPort`. Its own refusals stay as defense in depth.
//
// The lowering is a pure function of (cluster.toml, env, channelDir): the
// socket a target bundle BINDS and the socket a dialling bundle CONNECTS are
// the same string, `<channelDir>/<bundle>.<port>.sock`, so two separately
// emitted plans join on the host with no broker.

import { posix } from "node:path";

import { BLESSED_LABELS, httpVersionsOf, validateAppProtocol } from "../app-protocol.mjs";
import {
  BINDING_PROTOCOLS,
  dialerOf,
  envRowsOf,
  hostNameIn,
  hostNameOf,
  hostOf,
  hostedPortProblem,
  insideHostHold,
  leavingHostHold,
  placedConnections,
  placedEnvRows,
} from "./hosts.mjs";
import { cloudRunNameProblem, dnsLabelProblem, instanceNameProblem, isProjectNumber, projectProblem, regionProblem } from "./names.mjs";

/** `expose` values. "" is accepted and means "none". */
export const EXPOSE_VALUES = Object.freeze(["none", "cluster", "edge"]);

/**
 * Longest UNIX socket path macOS's `sockaddr_un.sun_path` holds (104 bytes,
 * NUL included). Linux allows 107; the plan is refused at the narrower limit
 * so one plan is valid on both hosts. Mirrors MAX_UNIX_SOCKET_PATH in
 * rs/crates/host-runtime/src/lib.rs, which refuses the same plan at launch.
 */
export const MAX_UNIX_SOCKET_PATH = 103;

function text(v) {
  return typeof v === "string" ? v : "";
}

/** Normalize `[[connections]]` rows to the ConnectionSpec shape. */
export function normalizeConnections(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((c) => ({
    from: text(c?.from),
    name: text(c?.name),
    appProtocol: text(c?.appProtocol),
    minStrength: text(c?.minStrength),
    targets: (Array.isArray(c?.targets) ? c.targets : []).map((t) => ({
      env: text(t?.env),
      bundle: text(t?.bundle),
      port: text(t?.port),
      kubernetesService: {
        name: text(t?.kubernetesService?.name),
        namespace: text(t?.kubernetesService?.namespace),
        port: t?.kubernetesService?.port ?? 0,
      },
      cloudSql: {
        instance: text(t?.cloudSql?.instance),
        port: t?.cloudSql?.port ?? 0,
      },
      cloudRun: {
        name: text(t?.cloudRun?.name),
        region: text(t?.cloudRun?.region),
        project: text(t?.cloudRun?.project),
      },
    })),
  }));
}

/**
 * Why a unix socket path cannot be declared, or null (ADR-0075 §9).
 *
 * A socket is reached through the directory it is in: compose mounts that
 * directory into the bundles that may open it (§5). So the path must name
 * one: absolute (a relative path is relative to nothing two containers
 * share), not directly under `/` (the mount would cover the container's
 * root), and in letters, digits, ".", "_", "-" and "/" (the directory is
 * written into compose's `volume:path` mount line, where a colon, a space or
 * a `#` is syntax).
 */
export function socketPathProblem(path) {
  if (!posix.isAbsolute(path)) return "is not an absolute path, so there is no directory to mount for it";
  const dir = posix.dirname(posix.normalize(path));
  if (dir === "/") return "is directly under /, and a socket volume cannot be mounted over the container's root. Put it in a directory";
  if (!/^[A-Za-z0-9._/-]+$/.test(dir)) {
    return `is in a directory with a character a compose mount line cannot carry. Use letters, digits, ".", "_", "-" and "/"`;
  }
  return null;
}

/** True when a port row names a unix socket rather than a TCP number. */
export function isSocketPort(port) {
  return text(port?.socket) !== "";
}

// ── Placements and channel strength (ADR-0070 §2–3) ──────────────────────

/**
 * Constructed: cloister builds the node. Forwarded: a manifest or a plan that its
 * operator owns describes it, and cloister holds that to cluster.toml.
 * A placement is where a process runs, so `workerd` is not one: it is a
 * program a placed process runs (ADR-0089 §1).
 */
export const CONSTRUCTED_KINDS = Object.freeze(["microvm", "compose"]);

/**
 * The env `emit-compose` writes a compose file for. A bundle placed `compose`
 * in this env is a service in that file, and a placement row of that kind
 * names no other env (ADR-0070 §2, amendments of 2026-11-19 and 2026-12-31).
 */
export const COMPOSE_ENV = "compose";
export const FORWARDED_KINDS = Object.freeze(["kubernetes", "knative", "cloudRun"]);
export const PLACEMENT_KINDS = Object.freeze([...CONSTRUCTED_KINDS, ...FORWARDED_KINDS]);

/** Ordered weakest → strongest; the meet of two is the earlier one. */
export const STRENGTHS = Object.freeze(["none", "policy", "capability"]);

/**
 * The channel strength a placement kind delivers (ADR-0070 §3).
 *
 * microvm is `capability` unconditionally because socket hijacking is off by
 * construction: the host runtime hardcodes it and a launch plan cannot turn it
 * on. If that ever becomes a plan field, a hijacking microvm must map to
 * `policy` here. kubernetes is `policy` (NetworkPolicy, which the cluster's CNI
 * must enforce). Every other kind is `none` until it is lowered with a
 * mechanism that enforces anything — never an optimistic default.
 *
 * knative is `none` on purpose, and is its own kind for that reason. A Knative
 * Service runs on Kubernetes, but a request reaches it through Knative's
 * ingress and activator, not pod to pod, so the NetworkPolicies that make
 * `kubernetes` a `policy` placement do not describe its path, and cloister
 * writes none on who may call it. If it were a `kubernetes` placement, this
 * function would report `policy` for an edge nothing enforces.
 */
export function strengthOf(kind) {
  if (kind === "microvm") return "capability";
  if (kind === "kubernetes") return "policy";
  return "none";
}

/** The meet (weaker) of two strengths. */
export function meetStrength(a, b) {
  return STRENGTHS[Math.min(STRENGTHS.indexOf(a), STRENGTHS.indexOf(b))];
}

/**
 * The strength the kinds of an edge's two ends give it.
 *
 * It is the weaker end's, with one exception that is a fact about direction.
 * Strength is about the TARGET: can something that is not a declared caller
 * reach it? A knative bundle calling a kubernetes one is a direct pod-to-pod
 * request, so the target's NetworkPolicy admits exactly the caller's pods and
 * refuses the rest: `policy`. The other way round the request goes through
 * Knative's ingress and activator, the target has no policy, and the edge is
 * `none` like any into a knative bundle (ADR-0070 §3 amendment).
 *
 * Not exported. What reaches the target matters as well as the two kinds, so
 * an edge's strength is read from `strengthsIn`.
 */
function kindStrength(fromKind, toKind) {
  if (fromKind === "knative" && toKind === "kubernetes") return "policy";
  return meetStrength(strengthOf(fromKind), strengthOf(toKind));
}

/**
 * Whether an edge between two placements is bridged: a microvm bundle dialling
 * a kubernetes one. Of the edges across placements, it is the one carried
 * through the host. LLO's broker takes it from the guest's socket to the node
 * port the target's Service publishes (ADR-0072 §4, `cloister-55424e`). Every
 * lowering and every report asks this, so they agree on which edges are
 * bridged.
 */
export const isBridged = (fromKind, toKind) => fromKind === "microvm" && toKind === "kubernetes";

/**
 * The bridged edges in `env`, in the order cluster.toml declares them. An
 * edge is read through the hosts of its two ends, as the parser reads it
 * (ADR-0089 §4): `from` declares the connection, and `dialer` is the bundle
 * whose process dials it, `from` or the host of a Worker inside one.
 *
 * @param {Array<object>} bundles every bundle the cluster declares, checkable or validated
 * @param {Array<object>} connections normalized connections
 * @param {string} env
 * @returns {Array<{connection: string, from: string, dialer: string, to: string, port: string}>}
 */
export function bridgedConnections(bundles, connections, env) {
  const byName = new Map(bundles.map((b) => [b.name, b]));
  const kindOf = (name) => placementFor(hostOf(byName.get(name), byName), env);
  const out = [];
  for (const c of placedConnections({ bundles, connections })) {
    const t = c.targets.find((x) => x.env === env);
    if (t && isBridged(kindOf(c.from), kindOf(t.bundle))) {
      out.push({ connection: c.name, from: c.from, dialer: dialerOf(c, byName), to: t.bundle, port: t.port });
    }
  }
  return out;
}

/**
 * The strength of every edge between two placed bundles in `env`, from the
 * declaration (ADR-0070 §3). The minStrength rail and `cluster graph` both read
 * it, so they say the same of every edge.
 *
 * It is what the kinds of the edge's two ends give, except into a port of a
 * kubernetes bundle that is reached from outside its cluster's network. An edge
 * into one is "none", whatever its ends are (ADR-0070 §3):
 *
 * - One that a microvm bundle dials (amendment of 2026-12-08). The NetworkPolicy
 *   `cluster k8s` writes admits every source there. A caller through a node port
 *   has no pod to select, and an ingress rule with no `from` "matches all
 *   sources" (`NetworkPolicyIngressRule`, `networking/v1` in `k8s.io/api`, read
 *   at v0.37.3).
 * - One with `expose = "edge"` there (amendment of 2026-12-30). Callers of any
 *   kind reach it, and the NetworkPolicies in the bundle's manifest say which.
 *
 * The bundle's other ports are held as if it had no such port (amendment of
 * 2026-12-31): `cluster k8s` refuses a manifest that publishes one of them
 * (`servicesOf`, manifest-services.mjs).
 *
 * @param {Array<object>} bundles every bundle the cluster declares, checkable or validated
 * @param {Array<object>} connections normalized connections
 * @param {string} env
 * @returns {(fromKind: string, toKind: string, target: string, port: string) => {strength: string, why: string}}
 *   `why` is empty where the two kinds decide it, and one sentence where what
 *   else reaches the target makes the edge "none", so the build's refusal and
 *   `cluster graph` give the same reason
 */
export function strengthsIn(bundles, connections, env) {
  const bridged = bridgedConnections(bundles, connections, env);
  const byName = new Map(bundles.map((b) => [b.name, b]));
  return (fromKind, toKind, target, port) => {
    const bridges = bridged.filter((e) => e.to === target && e.port === port);
    const why = bridges.length > 0
      ? bridgedWhy(target, port, bridges)
      : toKind === "kubernetes" && portsFor(byName.get(target), env).some((p) => p.name === port && p.expose === "edge")
        ? edgeWhy(target, port, env)
        : "";
    return { strength: why === "" ? kindStrength(fromKind, toKind) : "none", why };
  };
}

/** Why an edge into a kubernetes bundle's port with `expose = "edge"` is "none" (`strengthsIn`). */
const edgeWhy = (target, port, env) =>
  `cluster.toml lets callers of any kind reach port "${port}" of "${target}" in env "${env}" (expose = "edge"), and leaves it to ` +
  `the manifest to say which`;

/** Why an edge into port `port` of `target`, which the bridged edges `bridges` reach, is "none" (`strengthsIn`). */
const bridgedWhy = (target, port, bridges) =>
  `port "${port}" of "${target}" is dialled from the host through its node port, for ` +
  `${bridges.map((b) => `"${b.from}"'s connection "${b.connection}"`).join(" and ")}. A caller through a node port has no pod to ` +
  `select, so the NetworkPolicy that lets it in admits every source on that port`;

/** The label Knative puts on every pod of a Service; its value is the Service's name. */
export const KNATIVE_POD_LABEL = "serving.knative.dev/service";

/** Kind pairs whose edge an emitter can lower although the two ends differ. */
const JOINABLE = Object.freeze([["kubernetes", "knative"], ["knative", "kubernetes"]]);
export const joinable = (fromKind, toKind) => fromKind === toKind || JOINABLE.some(([a, b]) => a === fromKind && b === toKind);

/**
 * A bundle's placement kind for `env`, or null when it has none.
 *
 * A bundle with NO placement rows and executionMode "microvm" is implicitly
 * "microvm" in every env — the behaviour before placements existed, kept so a
 * cluster.toml that only says `executionMode = "microvm"` still lowers. Any
 * declared row turns the implicit default off for that bundle entirely.
 *
 * The same holds for the other thing cloister ran before placements existed:
 * an external bundle with no rows that is NOT a microvm is implicitly
 * "compose" in every env, because compose is what runs it. A hosted Worker
 * has no placement: it runs where its host is placed (`hostOf`, ADR-0089 §4).
 */
export function placementFor(bundle, env) {
  const rows = bundle?.placements ?? [];
  if (rows.length === 0) {
    if (bundle?.executionMode === "microvm") return "microvm";
    return bundle?.kind === "external" ? "compose" : null;
  }
  return rows.find((p) => p.env === env)?.kind ?? null;
}

/**
 * What a bundle is called in `env`: its placement row's `name`, or its own
 * name (ADR-0074 §4). Null when the bundle is not placed there at all.
 */
export function placementName(bundle, env) {
  const rows = bundle?.placements ?? [];
  if (rows.length === 0) return bundle?.name ?? null;
  const row = rows.find((p) => p.env === env);
  return row ? (row.name || bundle.name) : null;
}

/**
 * Every environment cluster.toml names: in a bundle's placement rows, and in a
 * connection's target rows. There is no other list of them.
 */
export function environmentsOf(cluster) {
  const envs = new Set();
  for (const b of cluster?.bundles ?? []) for (const p of b.placements ?? []) if (p.env) envs.add(p.env);
  for (const c of cluster?.connections ?? []) for (const t of c.targets ?? []) if (t.env) envs.add(t.env);
  return envs;
}

/**
 * Within one environment a name means one bundle. Throws by name when two
 * bundles placed in the same environment go by the same name there, whether
 * by a placement row's `name` or by their own.
 */
function assertPlacementNames(bundles) {
  const envs = new Set(bundles.flatMap((b) => (b.placements ?? []).map((p) => p.env)));
  for (const env of envs) {
    const seen = new Map();
    for (const b of bundles) {
      const name = placementName(b, env);
      if (name === null) continue;
      if (seen.has(name)) {
        throw new Error(
          `bundles "${seen.get(name)}" and "${b.name}" are both called ${JSON.stringify(name)} in env "${env}". ` +
            `A name means one bundle there: change a placement row's \`name\``,
        );
      }
      seen.set(name, b.name);
    }
  }
}

/** The manifest path of a bundle's placement row for `env` ("" if none). */
export function placementManifest(bundle, env) {
  return (bundle?.placements ?? []).find((p) => p.env === env)?.manifest ?? "";
}

/** The kinds whose manifest `cluster k8s` reads, when the row names one: what it describes is pods. */
export const MANIFEST_KINDS = Object.freeze(["kubernetes", "knative"]);

/**
 * The manifest path of a bundle placed in `env`, for a command that must
 * read or write one. Throws by name when the row names none.
 */
export function requireManifest(bundle, env, command) {
  const path = placementManifest(bundle, env);
  if (path !== "") return path;
  throw new Error(
    `bundle "${bundle.name}" is placed "${placementFor(bundle, env)}" for env "${env}" and names no manifest. ` +
      `\`${command}\` works from a manifest: add \`manifest = "${bundle.name}.yaml"\` to that placement row. ` +
      `A placement described only by a plan is checked with \`cloister inspect\``,
  );
}

/**
 * Every file of the manifest of a bundle placed in `env`: the files its
 * placement row lists in `extraManifests`, in the order written, then
 * `manifest` (ADR-0070 §2, amendment of 2026-12-08). Together they are the
 * bundle's manifest, and a reader takes them as one. Empty when the row
 * names no manifest.
 *
 * @returns {string[]} cluster-dir-relative paths, no path twice
 */
export function placementManifests(bundle, env) {
  const row = (bundle?.placements ?? []).find((p) => p.env === env);
  const manifest = row?.manifest ?? "";
  return manifest === "" ? [] : [...(row.extraManifests ?? []), manifest];
}

/**
 * `placementManifests`, for a command that must read a manifest. Throws by
 * name when the row names none.
 */
export function manifestFiles(bundle, env, command) {
  requireManifest(bundle, env, command);
  return placementManifests(bundle, env);
}

/**
 * No bundle joins a network namespace by its name (ADR-0075 §16). The
 * emitter used to put a bundle named `mache` in `cloister-router`'s, in a
 * cluster where no bundle declares a placement row (§8, Compatibility). That
 * cluster is refused, not run another way: on a network of its own a mache that
 * serves on loopback alone is reached by nothing, unless its port says that it
 * does (ADR-0091), and what a program does is not read here. The condition is
 * the one the rule applied under, so no other cluster is refused.
 *
 * @param {Array} bundles checkable bundles (see `checkableBundle`)
 */
export function assertNoNamespaceByName(bundles) {
  if (bundles.some((b) => (b.placements ?? []).length > 0)) return;
  const external = new Map(bundles.filter((b) => b.kind === "external").map((b) => [b.name, b]));
  if (!external.has("mache") || !external.has("cloister-router")) return;
  if ((external.get("mache").ports ?? []).some((p) => p.loopbackOnly === true)) return;
  throw new Error(
    `bundle "mache" ran inside "cloister-router"'s network namespace because of its name, in a cluster where no ` +
      `bundle declares a placement row. Each bundle has a namespace of its own now (ADR-0075 §16, ADR-0091). Where mache ` +
      `serves on loopback alone, say so: loopbackOnly = true on its [[bundles.ports]] row, and \${CLOISTER_ADDR_<port>} in ` +
      `the args that tell it where to listen. Where it listens on every address, say where it runs: ` +
      `\`[[bundles.placements]] env = "compose", kind = "compose"\``,
  );
}

/** "a", "a or b", "a, b or c". */
const oneOf = (items) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`);

/** Cluster-dir-relative path: no leading "/", no "." / ".." / empty segment. */
function relativePathProblem(path) {
  if (path.startsWith("/")) return "is absolute";
  if (path.includes("\0") || path.includes("\\")) return "contains a NUL or backslash";
  for (const seg of path.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return `has a ${JSON.stringify(seg)} segment`;
  }
  return null;
}

function assertPlacements(b) {
  const envs = new Set();
  for (const p of b.placements ?? []) {
    const where = `bundle "${b.name}" placement env "${p.env}"`;
    if (p.env === "") throw new Error(`bundle "${b.name}": a placement has an empty env`);
    if (envs.has(p.env)) {
      throw new Error(`bundle "${b.name}" declares a placement for env "${p.env}" more than once`);
    }
    envs.add(p.env);
    if (p.kind === "workerd") {
      throw new Error(
        `${where}: "workerd" is not a placement. workerd is a program that a placed process runs, so place the bundle ` +
          `whose image runs it (${oneOf(PLACEMENT_KINDS)}), and name its Worker in workerdServiceName. A Worker inside ` +
          `another bundle's workerd is a bundle of kind "workerd" that names its host, and has no placement row (ADR-0089 §1)`,
      );
    }
    if (!PLACEMENT_KINDS.includes(p.kind)) {
      throw new Error(`${where}: kind ${JSON.stringify(p.kind)} is not one of ${PLACEMENT_KINDS.join(", ")}`);
    }
    if (p.kind === "microvm" && b.executionMode !== "microvm") {
      throw new Error(
        `${where}: kind "microvm" requires executionMode = "microvm" ` +
          `(the bundle declares ${JSON.stringify(b.executionMode)}) — the two must agree`,
      );
    }
    // One compose file is written, for one env. A row that placed a bundle
    // `compose` for another would say that it runs there, and nothing would
    // run it.
    if (p.kind === "compose" && p.env !== COMPOSE_ENV) {
      throw new Error(
        `${where}: kind "compose" runs a bundle from the compose file, which is written for env "${COMPOSE_ENV}" alone, so ` +
          `nothing would run it in env "${p.env}". Write env = "${COMPOSE_ENV}" in the row, or, where the bundle has a row for ` +
          `env "${COMPOSE_ENV}", take this one out (ADR-0070 §2)`,
      );
    }
    if (CONSTRUCTED_KINDS.includes(p.kind) && (p.name ?? "") !== "") {
      throw new Error(
        `${where}: kind "${p.kind}" is constructed by cloister and named after the bundle; it takes no \`name\` ` +
          `(name is for forwarded kinds: ${FORWARDED_KINDS.join(", ")})`,
      );
    }
    if (/[\u0000-\u001f\u007f]/.test(p.name ?? "")) {
      throw new Error(`${where}: name holds a control character`);
    }
    // Which container is the bundle is a question only where something other
    // than cloister builds the workload (ADR-0074 §4).
    if (CONSTRUCTED_KINDS.includes(p.kind) && (p.container ?? "") !== "") {
      throw new Error(
        `${where}: kind "${p.kind}" is constructed by cloister and runs the bundle as its only container; it takes no \`container\` ` +
          `(container is for forwarded kinds: ${FORWARDED_KINDS.join(", ")})`,
      );
    }
    if (/[\u0000-\u001f\u007f]/.test(p.container ?? "")) {
      throw new Error(`${where}: container holds a control character`);
    }
    // What a secret is called is a question only where a placement reads one.
    // A microVM gives a guest no secret: a launch plan carries none, and the
    // only credential path into one is the vault (confinement/v1 §5,
    // `lowerEnvironment`). Compose reads a secret of the gateway's host from a
    // variable of the environment it runs in, and a row names that variable;
    // a variable holds one value, with no key or version (ADR-0074 §4,
    // amendment of 2026-12-09). Which rows compose may lower is the emitter's
    // (emit-compose.mjs).
    if (p.kind === "microvm" && (p.secrets ?? []).length > 0) {
      throw new Error(
        `${where}: kind "microvm" gives a guest no secret: a launch plan carries none, and the only credential path ` +
          "into a microVM is the vault (confinement/v1 §5). It takes no `secrets`",
      );
    }
    if (p.kind === "compose") {
      for (const s of p.secrets ?? []) {
        if (text(s?.secretKey) === "") continue;
        throw new Error(
          `${where}: secrets row for variable ${JSON.stringify(s.variable)} sets secretKey, and compose reads a secret from a ` +
            "variable of the environment it runs in, which holds one value, with no key or version. Set `secret` to the variable's name",
        );
      }
    }
    if (CONSTRUCTED_KINDS.includes(p.kind) && p.manifest !== "") {
      throw new Error(
        `${where}: kind "${p.kind}" is constructed by cloister and takes no manifest ` +
          `(manifest is for forwarded kinds: ${FORWARDED_KINDS.join(", ")})`,
      );
    }
    // A manifest is not required here. A placement may be described by
    // something other than YAML (a Terraform plan that declares the
    // Deployment), and `inspect` reads that. The commands that READ a
    // manifest (`cluster k8s`, `cluster lower`) refuse a row without one, by
    // name, for the env they are run for (ADR-0070 §2 amendment 2026-11-19).
    if (p.manifest !== "") {
      const problem = relativePathProblem(p.manifest);
      if (problem) {
        throw new Error(`${where}: manifest ${JSON.stringify(p.manifest)} ${problem}; it must be relative to the cluster directory`);
      }
      if (p.kind === "cloudRun" && !p.manifest.endsWith(".tf")) {
        throw new Error(`${where}: manifest ${JSON.stringify(p.manifest)} does not end in ".tf". What \`cluster lower\` writes for a bundle placed on Cloud Run is Terraform (ADR-0070 §2)`);
      }
    }
    // More files of the same manifest (ADR-0070 §2, amendment of 2026-12-08).
    // They add to `manifest`, so a row names that first, and a file is named
    // once: the path check leaves one spelling of each path, so two entries
    // that are equal are the same file.
    const extras = p.extraManifests ?? [];
    if (!MANIFEST_KINDS.includes(p.kind) && extras.length > 0) {
      throw new Error(
        `${where}: kind "${p.kind}" takes no extraManifests. It lists files that \`cluster k8s\` reads beside the manifest, and is for the kinds it reads one of: ${MANIFEST_KINDS.join(", ")}`,
      );
    }
    if (extras.length > 0 && p.manifest === "") {
      throw new Error(
        `${where}: extraManifests lists files that are part of the placement's manifest, and the row names no \`manifest\`. ` +
          `Name one of them as \`manifest\`: it is the file \`cluster lower\` writes when it does not exist`,
      );
    }
    const named = new Set([p.manifest]);
    for (const path of extras) {
      const problem = relativePathProblem(path);
      if (problem) {
        throw new Error(`${where}: extraManifests entry ${JSON.stringify(path)} ${problem}; it must be relative to the cluster directory`);
      }
      if (named.has(path)) {
        throw new Error(`${where}: ${JSON.stringify(path)} is named more than once, in \`manifest\` and extraManifests together. A file is part of a placement's manifest once`);
      }
      named.add(path);
    }
    // What is different about a port here (ADR-0074 §7): on a forwarded kind,
    // the number it is dialled on and whether it can be reached from outside;
    // on a constructed kind, the host port an edge port is published on
    // (ADR-0069 §2, amendment 2026-12-09).
    const rows = new Set();
    for (const row of p.ports ?? []) {
      const declared = (b.ports ?? []).find((x) => x.name === row.name);
      if (!declared) {
        throw new Error(`${where}: ports row names "${row.name}", which is not a port of bundle "${b.name}" (it declares: ${(b.ports ?? []).map((x) => x.name).join(", ") || "none"})`);
      }
      if (rows.has(row.name)) throw new Error(`${where}: ports row for "${row.name}" appears more than once`);
      rows.add(row.name);
      const number = row.port ?? 0;
      const expose = text(row.expose);
      const hostPort = row.hostPort ?? 0;
      if (number === 0 && expose === "" && hostPort === 0) {
        throw new Error(`${where}: ports row for "${row.name}" sets none of port, expose and hostPort, so it says nothing`);
      }
      if (CONSTRUCTED_KINDS.includes(p.kind) && (number !== 0 || expose !== "")) {
        throw new Error(
          `${where}: kind "${p.kind}" is constructed by cloister, and nothing sits in front of the workload: a peer dials ` +
            `the number it listens on, and the port is reached as the bundle's port says. Its ports row sets only hostPort ` +
            `(port and expose are for forwarded kinds: ${FORWARDED_KINDS.join(", ")})`,
        );
      }
      if (FORWARDED_KINDS.includes(p.kind) && hostPort !== 0) {
        throw new Error(
          `${where}: kind "${p.kind}" publishes nothing on a host port, so it takes no hostPort. hostPort is the port on ` +
            `the host that compose, or \`cluster up\` for a microVM, publishes an edge port on (ADR-0069 §2)`,
        );
      }
      // On a constructed kind a socket port's row can only set hostPort, and a
      // socket is never an edge port, which the refusal below says.
      if (FORWARDED_KINDS.includes(p.kind) && isSocketPort(declared)) {
        throw new Error(`${where}: port "${row.name}" is a unix socket, which is not dialled on a number, and a "${p.kind}" placement does not carry one (ADR-0075 §11)`);
      }
      if (!Number.isInteger(number) || number < 0 || number > 65535) {
        throw new Error(`${where}: port "${row.name}" is dialled on ${JSON.stringify(row.port)}, which is not a port number (1-65535)`);
      }
      if (!Number.isInteger(hostPort) || hostPort < 0 || hostPort > 65535) {
        throw new Error(`${where}: port "${row.name}" is published on host port ${JSON.stringify(row.hostPort)}, which is not a port number (1-65535)`);
      }
      if (expose !== "" && !PLACEMENT_EXPOSE.includes(expose)) {
        throw new Error(`${where}: port "${row.name}" expose ${JSON.stringify(expose)} is not one of ${PLACEMENT_EXPOSE.join(", ")}`);
      }
      // Only a port that is reachable at all can be reachable differently here.
      if (expose !== "" && !isExposed(declared)) {
        throw new Error(`${where}: port "${row.name}" has expose = "${declared.expose || "none"}" on the bundle, so no placement can open it; set the bundle port's expose first`);
      }
      // Only an edge port is published on the host.
      if (hostPort !== 0 && declared.expose !== "edge") {
        throw new Error(`${where}: port "${row.name}" has expose = "${declared.expose || "none"}", so nothing publishes it on the host and a hostPort says nothing. Only an edge port is published (ADR-0069 §2)`);
      }
    }
    const numbers = new Map();
    for (const port of portsFor(b, p.env)) {
      if (isSocketPort(port)) continue;
      if (numbers.has(port.port)) {
        throw new Error(`${where}: ports "${numbers.get(port.port)}" and "${port.name}" are both dialled on ${port.port}`);
      }
      numbers.set(port.port, port.name);
    }
  }
}

/**
 * A bundle's ports as a peer in `env` sees them: `port` is the number that is
 * DIALLED there, `listen` is the number the workload binds, and `expose` is
 * whether it can be reached from outside there. They differ from the bundle's
 * own only where the env's placement row says so (ADR-0074 §7).
 *
 * `hostPort` is the port on the host it is published on there, and 0 when
 * nothing publishes it on a host: only an edge port of a bundle placed compose
 * or microvm is, at its row's hostPort or else its own number (ADR-0069 §2,
 * amendment 2026-12-09).
 */
export function portsFor(b, env) {
  const row = (b.placements ?? []).find((p) => p.env === env);
  const onHost = CONSTRUCTED_KINDS.includes(placementFor(b, env));
  return (b.ports ?? []).map((port) => {
    const override = (row?.ports ?? []).find((x) => x.name === port.name);
    // Whether it can be reached from outside in this placement.
    const expose = override?.expose ? override.expose : port.expose;
    return {
      ...port,
      listen: port.port,
      port: override?.port ? override.port : port.port,
      expose,
      hostPort: onHost && expose === "edge" && !isSocketPort(port) ? (override?.hostPort || port.port) : 0,
    };
  });
}

/**
 * The ports of a bundle that compose presents with a relay (ADR-0091): each
 * one its peers may reach that its program serves on loopback alone. The relay
 * listens at the port's own number on the bundle's networks. Linux gives one
 * of the two that number, so the program is told another: `program`, the next
 * one up that no port of the bundle has. Empty where the bundle is not placed
 * compose: a microVM's runner presents the guest's loopback itself.
 *
 * @param {object} b a checkable bundle
 * @param {string} env
 * @returns {Array<{name: string, port: number, program: number}>}
 */
export function relayedPorts(b, env) {
  if (placementFor(b, env) !== "compose") return [];
  const taken = new Set((b.ports ?? []).map((p) => p.port));
  return (b.ports ?? []).filter((p) => p.loopbackOnly === true && isExposed(p)).map(({ name, port }) => {
    let program = port;
    do program = program < 65535 ? program + 1 : 1024;
    while (taken.has(program));
    taken.add(program);
    return { name, port, program };
  });
}

/**
 * Every port published on the host in `env`, at its host port (`portsFor`).
 * A host port publishes one bundle port, so two on one are refused by name:
 * compose would start the first and fail on the second, and `cluster up`
 * could relay only one.
 *
 * @param {Array} bundles normalized bundles
 * @param {string} env
 * @returns {Array<{bundle: string, name: string, listen: number, hostPort: number, appProtocol: string}>}
 */
export function publishedPorts(bundles, env) {
  const published = [];
  const byHostPort = new Map();
  for (const b of bundles) {
    for (const p of portsFor(b, env)) {
      if (p.hostPort === 0) continue;
      const prior = byHostPort.get(p.hostPort);
      if (prior) {
        throw new Error(
          `env "${env}": host port 127.0.0.1:${p.hostPort} is wanted by both ${prior.bundle}.${prior.name} and ` +
            `${b.name}.${p.name} (expose = "edge"); one host port publishes one bundle port. Give one of them a ` +
            `hostPort in its placement's ports row (ADR-0069 §2)`,
        );
      }
      const entry = { bundle: b.name, name: p.name, listen: p.listen, hostPort: p.hostPort, appProtocol: p.appProtocol };
      byHostPort.set(p.hostPort, entry);
      published.push(entry);
    }
  }
  return published;
}

/** What a placement row may say a port's expose is there. */
export const PLACEMENT_EXPOSE = Object.freeze(["cluster", "edge"]);

/** True when a port is reachable by anything other than its own bundle. */
export function isExposed(port) {
  return port.expose !== "" && port.expose !== "none";
}

/**
 * A port name is an IANA service name, the rule Kubernetes holds a container
 * port's name to (`IsValidPortName`, k8s.io/apimachinery pkg/util/validation
 * at v0.37.3): at most 15 characters of a-z, 0-9 and hyphen, at least one of
 * them a letter, with no hyphen at either end and no two in a row. The
 * lowering writes it as the container port's name in a kubernetes placement
 * (`kubernetesWorkload`), so a name outside the rule is a pod the cluster
 * refuses. It is also part of the lowered socket path `<bundle>.<port>.sock`,
 * so a "." or "/" in it would let two different (bundle, port) pairs lower to
 * one path. Char scan, no regex (cloister-6f06cc).
 */
function portNameProblem(name) {
  if (name === "") return "is empty";
  if (name.length > 15) return `is ${name.length} characters (at most 15)`;
  let letter = false;
  for (const ch of name) {
    const lower = ch >= "a" && ch <= "z";
    const ok = lower || (ch >= "0" && ch <= "9") || ch === "-";
    if (!ok) return `contains ${JSON.stringify(ch)} (allowed: a-z, 0-9, hyphen)`;
    letter ||= lower;
  }
  if (name.startsWith("-") || name.endsWith("-")) return "starts or ends with a hyphen";
  if (name.includes("--")) return "has two hyphens in a row";
  if (!letter) return "has no letter";
  return null;
}

/**
 * Why bundle `b` cannot hold the end of a connection in `env`, or null if
 * it can.
 *
 * Every placement kind holds a channel end (ADR-0074 §6): `microvm` and
 * `compose` are lowered, and a forwarded end is checked against what the
 * operator rendered (a manifest for kubernetes and knative, a plan for
 * anything a provider mapping describes). Its strength is "none" unless an
 * emitter writes something that enforces it, as `cluster k8s` does for
 * kubernetes. So what is left to refuse is an end with no placement in the
 * env, and a compose end outside the one env compose is written for.
 *
 * A hosted Worker is never asked: it has no listener and dials nothing, so
 * its port and its connections are read through its host (ADR-0089 §4).
 */
function endpointProblem(b, env) {
  const kind = placementFor(b, env);
  if (kind === null) {
    return `has no placement for env "${env}" — declare a [[bundles.placements]] row ` +
      `(a bundle with no rows at all is placed implicitly: "microvm" if that is its executionMode, else "compose")`;
  }
  // One compose file is written, for one env. A bundle with no rows is placed
  // `compose` in every env, and a connection declared for any other between
  // two of them would be accepted here and then lowered by nothing.
  if (kind === "compose" && env !== COMPOSE_ENV) {
    return `is placed "compose" for env "${env}" (implicitly: it has executionMode ${JSON.stringify(b.executionMode)} and no placements), ` +
      `and compose lowers connections only for env "${COMPOSE_ENV}": give the connection a target row for env "${COMPOSE_ENV}", ` +
      `or place the bundle for "${env}" as something that is lowered there`;
  }
  return null;
}

/** Where a bundle is placed: each kind, and in words the row or the execution mode that says so. */
export function placedAt(b) {
  const rows = b.placements ?? [];
  if (rows.length > 0) return rows.map(({ env, kind }) => ({ kind, at: `is placed "${kind}" for env "${env}"` }));
  const kind = placementFor(b);
  return [{ kind, at: `is placed "${kind}" (implicitly: it has executionMode ${JSON.stringify(b.executionMode)} and no placements)` }];
}

/**
 * A port its program serves on loopback alone (ADR-0091) is a TCP port, and
 * where its peers reach it, its placement presents it to them: a microVM's
 * runner (confinement/v1 §6), or compose's relay, which carries what workerd
 * does. Nothing presents one on a platform cloister lowers a bundle to.
 */
function assertLoopbackOnly(b, p, where) {
  if (isSocketPort(p)) throw new Error(`${where} sets loopbackOnly, which says a program serves a TCP port on loopback alone, and it is a unix socket, which is on no network (ADR-0091)`);
  if (!isExposed(p)) return;
  for (const { kind, at } of placedAt(b)) {
    const says = `${where} is served on loopback alone (loopbackOnly), and "${b.name}" ${at}`;
    if (FORWARDED_KINDS.includes(kind)) {
      throw new Error(`${says}, where nothing presents such a port, so a peer would find no listener. Compose and a microVM present one (ADR-0091)`);
    }
    if (kind === "compose" && !BINDING_PROTOCOLS.includes(p.appProtocol)) {
      throw new Error(`${says}, where a relay presents such a port. It carries ${BINDING_PROTOCOLS.join(" and ")}, not ${JSON.stringify(p.appProtocol)} (ADR-0091)`);
    }
  }
}

/**
 * Only compose carries a socket port (ADR-0075 §11): it mounts the socket's
 * directory into the bundle and into each bundle with a connection to the
 * port, and into nothing else. So a bundle that exposes one is placed compose
 * wherever it runs.
 */
function assertSocketCarried(b, p) {
  for (const { kind, at } of placedAt(b)) {
    if (kind === "compose") continue;
    const why = kind === "microvm"
      ? "confinement/v1 §6 presents a guest's TCP port (guestPort), and has no grant for a socket inside the guest"
      : FORWARDED_KINDS.includes(kind)
        ? `a "${kind}" placement runs the bundle as a workload of its own, which shares no filesystem with its callers`
        : `nothing lowers a socket for a "${kind}" placement`;
    throw new Error(`bundle "${b.name}" exposes port "${p.name}", a unix socket, and ${at}. Only compose carries a socket: ${why} (ADR-0075 §11)`);
  }
}

/** Bundle `b` can hold the end of a connection in `env`, or the file is refused. */
function assertEndpoint(b, role, env) {
  const problem = endpointProblem(b, env);
  if (problem) throw new Error(`bundle "${b.name}" ${role} but ${problem}`);
}

/**
 * The bundle whose process dials connection `c` in `env`, held as an end
 * there: the bundle that declares it, or that bundle's host when it is a
 * Worker inside one (`dialerOf`, ADR-0089 §4). Throws by name.
 */
function assertDialer(c, byName, env) {
  const from = byName.get(c.from);
  const dialer = hostOf(from, byName);
  const role = `is the from of connection "${c.name}"`;
  assertEndpoint(dialer, dialer === from ? role : `runs the Worker "${c.from}", which ${role},`, env);
  return dialer;
}

const externalOf = (bundle) => (bundle?.kind && "external" in bundle.kind ? bundle.kind.external : null);

// ── A target that is no bundle (ADR-0069 §1, amendments of 2026-12-08, 2027-01-01 and 2027-01-02) ──

/**
 * True when target row `t` names a Kubernetes Service cloister does not
 * place, in place of a bundle's port. Any field of it set makes it one, so a
 * row that names a Service and leaves out its namespace is refused for the
 * namespace, not read as a bundle target with no bundle.
 */
export function isServiceTarget(t) {
  const s = t?.kubernetesService;
  return text(s?.name) !== "" || text(s?.namespace) !== "" || (s?.port ?? 0) !== 0;
}

/** True when target row `t` names a database that Cloud SQL runs, in place of a bundle's port, by the same rule. */
export function isCloudSqlTarget(t) {
  return text(t?.cloudSql?.instance) !== "" || (t?.cloudSql?.port ?? 0) !== 0;
}

/** True when target row `t` names a Cloud Run service cloister does not place, in place of a bundle's port, by the same rule. */
export const isCloudRunTarget = (t) => [t?.cloudRun?.name, t?.cloudRun?.region, t?.cloudRun?.project].some((part) => text(part) !== "");

/** True when target row `t` names a bundle, and nothing in place of one. */
export const isBundleTarget = (t) => !isServiceTarget(t) && !isCloudSqlTarget(t) && !isCloudRunTarget(t);

/**
 * The name a Service answers to inside its cluster, in the cluster's default
 * domain. `cluster lower` writes it, and `cluster k8s` reads it back with or
 * without `.cluster.local` (`clusterService`).
 */
export const serviceHost = (s) => `${s.name}.${s.namespace}.svc.cluster.local`;

/** How a message names a Service target. */
export const serviceLabel = (s) => `Service "${s.name}" in namespace "${s.namespace}"`;

/** How a message names a Cloud SQL instance, by its connection name. */
export const instanceLabel = (instance) => `Cloud SQL instance "${instance}"`;

/**
 * Where Cloud Run puts the sockets of the instances a workload is given: "All
 * instances defined in the Volume will be available as /cloudsql/[instance]"
 * (https://docs.cloud.google.com/run/docs/reference/rest/v2/Container). A
 * client that takes a directory of sockets as its host is given the one there
 * that has its instance's connection name.
 */
export const CLOUD_SQL_SOCKETS = "/cloudsql/";

/**
 * How a message names a service on Cloud Run: by its name, its region and its
 * project, which goes by its ID, or by its number where that alone is known.
 */
export const cloudRunLabel = ({ name, region, project, projectNumber }) => [
  "Cloud Run service",
  name && `"${name}"`,
  region && `in ${region}`,
  project ? `of project "${project}"` : projectNumber && `of the project whose number is ${projectNumber}`,
].filter(Boolean).join(" ");

/** The port a service on Cloud Run is called at, by https, whichever its container listens on. */
export const CLOUD_RUN_PORT = 443;

/** How a message names one target of a connection: a bundle, or what stands in place of one. */
export const targetLabel = (t) => unplacedTarget(t)?.label ?? `"${t.bundle}"`;

/**
 * What an output that can name a connection's target carries beside `to` for
 * each kind of target `to` does not name: every field of `ServiceRef`, of
 * `CloudSqlRef` and of `CloudRunRef` (manifest/cli.capnp) empty. The outputs are
 * strict, so each is always there.
 */
export const NO_SERVICE = Object.freeze({ name: "", namespace: "", port: 0 });
export const NO_CLOUD_SQL = Object.freeze({ instance: "", port: 0 });
export const NO_CLOUD_RUN = Object.freeze({ name: "", region: "", projectNumber: "", project: "" });

/** Target row `t`'s Service, as an output carries it, or NO_SERVICE when `t` names none. */
export const serviceOf = (t) => (isServiceTarget(t)
  ? { name: text(t.kubernetesService.name), namespace: text(t.kubernetesService.namespace), port: t.kubernetesService.port ?? 0 }
  : NO_SERVICE);

/** Target row `t`'s Cloud SQL instance, as an output carries it, or NO_CLOUD_SQL when `t` names none. */
export const cloudSqlOf = (t) => (isCloudSqlTarget(t) ? { instance: text(t.cloudSql.instance), port: t.cloudSql.port ?? 0 } : NO_CLOUD_SQL);

/** Target row `t`'s Cloud Run service, as an output carries it, or NO_CLOUD_RUN when `t` names none. */
export function cloudRunNamed(t) {
  if (!isCloudRunTarget(t)) return NO_CLOUD_RUN;
  const [name, region, project] = [t.cloudRun.name, t.cloudRun.region, t.cloudRun.project].map(text);
  return { name, region, ...(isProjectNumber(project) ? { projectNumber: project, project: "" } : { projectNumber: "", project }) };
}

/**
 * The far end of an output's edge, `{to, service, cloudSql, cloudRun}`, as a
 * line names it: the bundle, or what stands in place of one, with its port where
 * that is not the one every such target has.
 */
export function toLabel(e) {
  if (e.to === "" && e.cloudRun?.name) return cloudRunLabel(e.cloudRun);
  const [label, port] = e.service?.name ? [serviceLabel(e.service), e.service.port] : e.cloudSql?.instance ? [instanceLabel(e.cloudSql.instance), e.cloudSql.port] : [e.to, 0];
  return port ? `${label}, port ${port}` : label;
}

/**
 * What target row `t` names in place of a bundle, or null where it names one:
 *
 *   field    its table in cluster.toml, and `is` what such a target is
 *   label    how a message names it, and `port` the number a caller dials
 *   from     the placements whose bundles may name one, and `reached` why
 *            those alone, by the amendment of ADR-0069 §1 of the date `since`
 *   at       where a caller finds it
 *   why      why the edge is "none" (ADR-0070 §3). Strength is about the
 *            target: can something that is not a declared caller reach it? The
 *            policies cloister writes on callers are in the namespaces of its
 *            kubernetes bundles, and no such target is in one. One sentence, so
 *            the build's refusal and `cluster graph` give the same reason
 */
export function unplacedTarget(t) {
  if (isServiceTarget(t)) {
    const s = t.kubernetesService;
    return {
      field: "kubernetesService",
      is: "a Service cloister does not place",
      label: serviceLabel(s),
      port: s.port,
      from: MANIFEST_KINDS,
      reached: "is dialled at its cluster DNS name, which is answered inside the cluster",
      since: "2026-12-08",
      at: `at its cluster DNS name ${serviceHost(s)}`,
      why: `${serviceLabel(s)} is no bundle, so no NetworkPolicy cloister writes says who may reach it, which is up to policies cluster.toml does not state`,
    };
  }
  // The caller's Terraform says how it reaches what is in Google Cloud.
  const inGoogleCloud = (label) => ({
    label,
    from: ["cloudRun"],
    reached: "is reached as its caller's Terraform says",
    at: "at the address its caller's Terraform gives",
    why: `${label} is no bundle, so nothing cloister writes says who may reach it, which is up to settings in Google Cloud that cluster.toml does not state`,
  });
  if (isCloudSqlTarget(t)) {
    return { ...inGoogleCloud(instanceLabel(t.cloudSql.instance)), field: "cloudSql", is: "a database Cloud SQL runs", port: t.cloudSql.port, since: "2027-01-01" };
  }
  if (isCloudRunTarget(t)) {
    return { ...inGoogleCloud(cloudRunLabel(cloudRunNamed(t))), field: "cloudRun", is: "a Cloud Run service cloister does not place", port: CLOUD_RUN_PORT, since: "2027-01-02" };
  }
  return null;
}

/** What may stand in place of a bundle's port, each with its table in cluster.toml. */
const IN_PLACE_OF_A_BUNDLE =
  "a Service cloister does not place (kubernetesService), a database Cloud SQL runs (cloudSql) or a Cloud Run service cloister does not place (cloudRun)";

/** The blessed wires of the engines Cloud SQL runs. SQL Server's has none, and is a vendor's label (ADR-0030 §A4). */
const CLOUD_SQL_WIRES = Object.freeze(["art.postgres", "art.mysql"]);

/** The wires that HTTP carries, which is all that a service on Cloud Run serves. */
const HTTP_WIRES = Object.freeze(BLESSED_LABELS.filter((label) => httpVersionsOf(label).length > 0));

/** What each kind of target is held to of its own, by its table in cluster.toml. Each throws by name. */
const HELD = Object.freeze({
  kubernetesService({ tw }, { kubernetesService: { name, namespace } }) {
    for (const [part, value] of [["name", name], ["namespace", namespace]]) {
      const problem = dnsLabelProblem(value);
      if (problem) throw new Error(`${tw}: kubernetesService ${part} ${JSON.stringify(value)} ${problem}. A Service's ${part} is a DNS label`);
    }
  },
  cloudSql({ tw, appProtocol, label }, { cloudSql: { instance } }) {
    const problem = instanceNameProblem(instance);
    if (problem) throw new Error(`${tw}: cloudSql instance ${JSON.stringify(instance)} ${problem}. It is the instance's connection name, <project>:<region>:<instance>`);
    if (appProtocol.startsWith("art.") && !CLOUD_SQL_WIRES.includes(appProtocol)) {
      throw new Error(
        `${tw}: the connection speaks "${appProtocol}", and ${label} is a database. Cloud SQL runs MySQL (art.mysql), PostgreSQL (art.postgres) ` +
          `and SQL Server, whose wire has an x-<vendor>-<protocol> label (ADR-0030 §A4)`,
      );
    }
  },
  cloudRun({ tw, appProtocol, label }, { cloudRun: { name, region, project } }) {
    for (const [part, value, problem] of [["name", name, cloudRunNameProblem(name)], ["region", region, regionProblem(region)], ["project", project, projectProblem(project)]]) {
      if (problem) throw new Error(`${tw}: cloudRun ${part} ${JSON.stringify(value)} ${problem}. A service is named by its name, its region and its project's ID or number`);
    }
    if (!HTTP_WIRES.includes(appProtocol)) {
      throw new Error(`${tw}: the connection speaks "${appProtocol}", and ${label} serves HTTP alone, which carries ${HTTP_WIRES.join(", ")}`);
    }
  },
});

/**
 * A target that names no bundle (`unplacedTarget`): that it names one thing,
 * something a caller placed where its bundle is can reach, and no strength the
 * edge has not. Throws by name.
 *
 * A Service's name is held to a DNS-1123 label, not the DNS-1035 label the
 * API requires by default. The Service exists already, and a cluster with
 * KEP-5311's relaxed validation (`RelaxedServiceNameValidation`) gives a
 * Service any DNS-1123 label (`ValidateServiceCreate`, `pkg/apis/core/validation`
 * in kubernetes/kubernetes). What cloister does not create, it does not hold to
 * one cluster's settings. A namespace's name is a DNS-1123 label in every
 * cluster (`ValidateNamespaceName`).
 */
function assertUnplacedTarget(c, t, tw, bundles, byName) {
  const named = [
    ...(t.bundle !== "" || t.port !== "" ? [`bundle ${JSON.stringify(t.bundle)} and port ${JSON.stringify(t.port)}`] : []),
    ...(isServiceTarget(t) ? ["a kubernetesService"] : []),
    ...(isCloudSqlTarget(t) ? ["a cloudSql"] : []),
    ...(isCloudRunTarget(t) ? ["a cloudRun"] : []),
  ];
  if (named.length > 1) {
    throw new Error(`${tw}: the target names ${named.join(" as well as ")}. A target is a bundle's port, ${IN_PLACE_OF_A_BUNDLE}, and exactly one of them`);
  }
  const { field, is, label, port, from: kinds, reached, since, why } = unplacedTarget(t);
  HELD[field]({ tw, appProtocol: c.appProtocol, label }, t);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${tw}: ${field} port must be 1-65535, the port a caller dials (got ${port})`);
  }
  // A Worker inside a host dials through its host's process (ADR-0089 §4).
  const from = assertDialer(c, byName, t.env);
  const kind = placementFor(from, t.env);
  if (!kinds.includes(kind)) {
    throw new Error(
      `${tw}: ${label} ${reached}, and ` +
        `"${from.name}"${from.name === c.from ? "" : `, whose workerd "${c.from}" runs in,`} is placed "${kind}" for env "${t.env}". Only a bundle placed ${kinds.join(" or ")} may ` +
        `dial ${is} (ADR-0069 §1, amendment of ${since})`,
    );
  }
  // `cluster k8s` places a kubernetes bundle in a namespace named after it,
  // and only that bundle's manifest puts a Service there.
  const { namespace } = t.kubernetesService;
  const owner = bundles.find((b) => b.name === namespace && placementFor(b, t.env) === "kubernetes");
  if (owner) {
    throw new Error(
      `${tw}: namespace "${namespace}" is bundle "${owner.name}"'s own: \`cluster k8s\` places a kubernetes bundle in ` +
        `a namespace named after it, and each Service there is that bundle's. Target bundle "${owner.name}" and its port`,
    );
  }
  if (c.minStrength !== "" && c.minStrength !== "none") {
    throw new Error(`${tw}: minStrength "${c.minStrength}" is not met — the edge's strength is "none": ${why} (ADR-0070 §3)`);
  }
}

/**
 * The names a connection's source reads its address under: the env rows on
 * the source bound to it (ADR-0069 §1). A `tenantDispatch` row names one of
 * these as its binding.
 *
 * @param {object} c a normalized connection
 * @param {Map<string, object>} bundles validated bundles (the zod shape), by name
 */
export function boundRowNames(c, bundles) {
  return envRowsOf(bundles.get(c.from)).filter((row) => (row.connection ?? "") === c.name).map((row) => row.name);
}

/**
 * The placements that give each tenant of a `perTenant` bundle an instance of
 * its own (ADR-0078 §6): compose writes a service per tenant that reaches it
 * (`tenantInstances`). Every other placement runs a bundle once, and so does
 * a launch plan.
 */
export const TENANT_PLACEMENTS = Object.freeze(["compose"]);

/**
 * Why a `perTenant` bundle is refused where it would run once (ADR-0078 §6).
 * `runs` says what runs it once, as a clause: `its "kubernetes" placement
 * for env "prod" runs it once`.
 */
export function perTenantRefusal(name, runs) {
  return (
    `bundle ${JSON.stringify(name)} is perTenant, and ${runs}, so every tenant would reach one instance. ` +
    `Only ${TENANT_PLACEMENTS.map((k) => `"${k}"`).join(" and ")} runs a bundle once per tenant (ADR-0078 §6)`
  );
}

/**
 * A bundle that runs once per tenant is placed only where each tenant is
 * given an instance of its own (ADR-0078 §6). Any other placement starts one
 * instance, which every tenant reaches: the boundary the bundle declares
 * would be dropped, and nothing would say so. Such a placement is refused by
 * name; what ends the refusal is the placement running an instance per
 * tenant.
 *
 * The placement of every env is read, the implicit one included: with no
 * placement row, a bundle whose executionMode is "microvm" is placed
 * "microvm" in every env (`placementFor`).
 *
 * @param {Array} bundles checkable bundles, with `perTenant` (see `checkableBundle`)
 */
function assertTenantPlacements(bundles) {
  for (const b of bundles) {
    if (!b.perTenant) continue;
    const rows = b.placements ?? [];
    const implicit = rows.length === 0 ? placementFor(b, COMPOSE_ENV) : null;
    if (implicit !== null && !TENANT_PLACEMENTS.includes(implicit)) {
      throw new Error(perTenantRefusal(
        b.name,
        `executionMode = "${b.executionMode}" with no placement row places it "${implicit}" in every env, which runs it once`,
      ));
    }
    for (const p of rows) {
      if (TENANT_PLACEMENTS.includes(p.kind)) continue;
      throw new Error(perTenantRefusal(b.name, `its "${p.kind}" placement for env "${p.env}" runs it once`));
    }
  }
}

/** The names of the env rows bound to a connection that reaches the bundle in the compose env, as declared. */
function rowsReaching(bundleName, cluster) {
  const bundles = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const reaching = normalizeConnections(cluster.connections ?? []).filter((c) => c.targets.find((t) => t.env === COMPOSE_ENV)?.bundle === bundleName);
  return new Set(reaching.flatMap((c) => boundRowNames(c, bundles)));
}

/**
 * The tenant instances a `perTenant` bundle fans out to: every
 * `tenantDispatch` row whose binding is the name of an env row bound to a
 * connection that reaches the bundle in the compose env, the one it is placed
 * in (`assertTenantPlacements`), in dispatch-table order. Empty when no row
 * matches, which a bundle placed there is refused for (`placedTenants`).
 */
export function tenantInstances(bundleName, cluster) {
  const incoming = rowsReaching(bundleName, cluster);
  if (incoming.size === 0) return [];
  // One instance per tenant, named for it, carrying its row's mode and
  // matchValue. Two rows that name one tenant would be two containers of one
  // name, and choosing one row's settings would be a guess.
  const rows = [];
  const byName = new Map();
  for (const route of cluster.routes ?? []) {
    if (!("tenantDispatch" in route.kind)) continue;
    for (const row of route.kind.tenantDispatch.tenants) {
      if (!incoming.has(row.binding)) continue;
      const first = byName.get(row.name);
      if (first) {
        const describe = (r) => `binding "${r.binding}", ${r.mode} "${r.matchValue}"`;
        throw new Error(
          `bundle "${bundleName}" runs one instance per tenant, and two tenantDispatch rows name tenant "${row.name}" ` +
            `(${describe(first)}; ${describe(row)}). Its instance is one container, "${bundleName}-${row.name}", ` +
            `which carries one row's mode and matchValue: name each tenant once`,
        );
      }
      byName.set(row.name, row);
      rows.push(row);
    }
  }
  return rows;
}

/**
 * The tenants a `perTenant` bundle runs an instance for where it is placed,
 * in the compose env: one at least (ADR-0078 §6, amended 2026-12-28). A bundle
 * no tenant reaches would run once, under its own name, and whatever does
 * reach it would share that instance: the boundary the bundle declares would
 * be dropped, as it would by a placement that runs it once.
 */
export function placedTenants(bundleName, cluster) {
  const tenants = tenantInstances(bundleName, cluster);
  if (tenants.length > 0) return tenants;
  const reaching = [...rowsReaching(bundleName, cluster)];
  const dispatched = (cluster.routes ?? []).flatMap((r) => r.kind?.tenantDispatch?.tenants ?? []).map((row) => row.binding);
  throw new Error(
    `bundle ${JSON.stringify(bundleName)} is perTenant, and no tenant reaches it in env "${COMPOSE_ENV}", so it would run as one ` +
      `instance. A tenant reaches it when its tenantDispatch row's binding names an env row bound to a connection to the ` +
      `bundle: ${reaching.length === 0 ? "no such env row is declared" : `such env rows are ${reaching.join(", ")}`}, and ` +
      `${dispatched.length === 0 ? "there is no tenantDispatch row" : `the tenantDispatch rows name ${[...new Set(dispatched)].join(", ")}`}. ` +
      `Give the bundle a tenant, or remove perTenant (ADR-0078 §6)`,
  );
}

/**
 * Every bundle that runs once per tenant has a tenant where it runs: in the
 * compose env, once `assertTenantPlacements` has refused each placement that
 * runs it once.
 *
 * @param {object} cluster the validated cluster (the zod shape)
 */
export function assertTenants(cluster) {
  for (const b of cluster.bundles) {
    if (b.perTenant && placementFor(checkableBundle(b), COMPOSE_ENV) !== null) placedTenants(b.name, cluster);
  }
}

/**
 * The one tenant a connection reaches in the compose env (ADR-0075 §12).
 *
 * A `perTenant` bundle with tenants runs one instance per tenant. A
 * connection to it reaches the tenant its source names the way the gateway's
 * dispatch does, by binding: the one env row bound to the connection, which
 * exactly one `tenantDispatch` row names. Anything else names no one tenant,
 * and the result is `unaddressed`, with the reason.
 *
 * @param {object} c a normalized connection
 * @param {object} cluster the validated cluster (the zod shape)
 * @param {Map<string, object>} bundles its bundles, by name
 * @returns {null | {tenant: string} | {unaddressed: string}} null when the
 *   connection has no target there, or its target runs as one instance.
 */
export function connectionTenant(c, cluster, bundles) {
  const to = c.targets.find((t) => t.env === COMPOSE_ENV)?.bundle;
  if (to === undefined) return null;
  const target = bundles.get(to);
  const tenants = externalOf(target) && target.perTenant === true ? tenantInstances(to, cluster) : [];
  if (tenants.length === 0) return null;
  const rows = boundRowNames(c, bundles);
  const noOne = `"${to}" runs as one instance per tenant, and connection "${c.name}" names no one tenant`;
  if (rows.length !== 1) {
    return { unaddressed: `${noOne}: a tenant is named by the one env row bound to the connection, and ${rows.length === 0 ? "none is" : `${rows.length} are (${rows.join(", ")})`}. Declare a connection per tenant` };
  }
  const named = tenants.filter((t) => t.binding === rows[0]);
  if (named.length === 0) {
    return { unaddressed: `${noOne}: no tenantDispatch row names its env row "${rows[0]}" as a binding` };
  }
  if (named.length > 1) {
    return { unaddressed: `${noOne}: its env row "${rows[0]}" is the binding of ${named.length} tenantDispatch rows (${named.map((t) => t.name).join(", ")}). Give each tenant a binding of its own` };
  }
  return { tenant: named[0].name };
}

/**
 * Build-time checks capnp cannot express. Throws on the first violation,
 * naming the bundle / connection at fault.
 *
 * @param {Array<{name, kind, executionMode, ports}>} bundles see `checkableBundle`
 * @param {Array} connections normalized connections
 * @param {object} cluster the validated cluster: a connection to a `perTenant`
 *   bundle reaches the tenant its source's env row names (`connectionTenant`),
 *   read from the source's env rows and the `tenantDispatch` routes
 */
export function assertPortsAndConnections(bundles, connections, cluster) {
  const byName = new Map();
  for (const b of bundles) byName.set(b.name, b);

  for (const b of bundles) {
    // Every edge below is read through its ends' hosts, so an unresolved
    // one stops here.
    hostNameIn(b, byName);
    assertPlacements(b);
  }
  assertPlacementNames(bundles);
  assertTenantPlacements(bundles);
  for (const b of bundles) {
    const names = new Set();
    const numbers = new Map();
    const sockets = new Map();
    for (const p of b.ports ?? []) {
      const where = `bundle "${b.name}" port "${p.name}"`;
      const nameProblem = portNameProblem(p.name);
      if (nameProblem) {
        throw new Error(
          `bundle "${b.name}": a port name ${nameProblem} (got ${JSON.stringify(p.name)}). A port's name is its container ` +
            `port's name in a kubernetes placement, which Kubernetes holds to an IANA service name: at most 15 ` +
            `characters of a-z, 0-9 and hyphen, with a letter, and no hyphen at either end or two in a row`,
        );
      }
      if (names.has(p.name)) {
        throw new Error(`bundle "${b.name}" declares port name "${p.name}" more than once`);
      }
      names.add(p.name);
      const hosted = b.kind === "workerd";
      const hostedProblem = hosted ? hostedPortProblem(b, p) : null;
      if (hostedProblem) throw new Error(`${where}: ${hostedProblem}`);
      // A TCP number or a unix socket, exactly one of the two (ADR-0075 §9).
      if (hosted) {
        // Neither: checked above.
      } else if (isSocketPort(p)) {
        if (p.port !== 0) {
          throw new Error(`${where} sets both port ${p.port} and socket ${JSON.stringify(p.socket)}: a port is a TCP number or a unix socket, exactly one of the two`);
        }
        const pathProblem = socketPathProblem(p.socket);
        if (pathProblem) throw new Error(`${where}: socket ${JSON.stringify(p.socket)} ${pathProblem}`);
        const path = posix.normalize(p.socket);
        if (sockets.has(path)) {
          throw new Error(`bundle "${b.name}" declares socket ${JSON.stringify(path)} twice ("${sockets.get(path)}" and "${p.name}")`);
        }
        sockets.set(path, p.name);
      } else {
        if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) {
          throw new Error(`${where}: port must be 1-65535 (got ${p.port}), unless the port is a unix socket, named in socket`);
        }
        if (numbers.has(p.port)) {
          throw new Error(
            `bundle "${b.name}" declares port number ${p.port} twice ` +
              `("${numbers.get(p.port)}" and "${p.name}")`,
          );
        }
        numbers.set(p.port, p.name);
      }
      if (p.expose !== "" && !EXPOSE_VALUES.includes(p.expose)) {
        throw new Error(
          `${where}: expose ${JSON.stringify(p.expose)} is not one of ${EXPOSE_VALUES.join(", ")}`,
        );
      }
      if (isSocketPort(p) && p.expose === "edge") {
        throw new Error(`${where}: expose "edge" publishes a TCP number on the host's loopback, and a unix socket has none. Expose it "cluster" and reach it through a connection`);
      }
      const protoProblem = validateAppProtocol(p.appProtocol);
      if (protoProblem) throw new Error(`${where}: appProtocol ${protoProblem}`);
      if (p.loopbackOnly === true) assertLoopbackOnly(b, p, where);
      // expose = "none" is a declaration only — no channel — so it is allowed
      // on any bundle. An exposed port is a channel end, which every
      // placement kind lowers or checks. A hosted Worker's is reached through
      // a binding instead.
      if (isExposed(p) && !hosted && isSocketPort(p)) assertSocketCarried(b, p);
    }
  }
  // One host port publishes one bundle port, in each environment cluster.toml
  // names and in the one the compose file is written for.
  for (const env of new Set([COMPOSE_ENV, ...environmentsOf(cluster)])) publishedPorts(bundles, env);

  const seen = new Set();
  const edges = new Map();
  // Edges between two placed bundles, each held to its minStrength once every
  // connection is read: a bridged edge into a bundle decides what every other
  // edge into it is (`strengthsIn`).
  const floors = [];
  // What a host's process holds for the edges it dials is read from each
  // bundle as declared, which has its tier and its Worker's name
  // (`leavingHostHold`).
  const declared = new Map(cluster.bundles.map((b) => [b.name, b]));
  for (const c of connections) {
    const where = `connection "${c.name}" (from "${c.from}")`;
    if (c.name === "") throw new Error(`a connection from "${c.from}" has an empty name`);
    if (!byName.has(c.from)) {
      throw new Error(`${where}: from "${c.from}" is not a declared bundle`);
    }
    const key = `${c.from}\u0000${c.name}`;
    if (seen.has(key)) {
      throw new Error(`${where} is declared more than once — (from, name) must be unique`);
    }
    seen.add(key);
    const protoProblem = validateAppProtocol(c.appProtocol);
    if (protoProblem) throw new Error(`${where}: appProtocol ${protoProblem}`);
    if (c.minStrength !== "" && !STRENGTHS.includes(c.minStrength)) {
      throw new Error(
        `${where}: minStrength ${JSON.stringify(c.minStrength)} is not one of ${STRENGTHS.join(", ")}`,
      );
    }
    if (c.targets.length === 0) {
      throw new Error(`${where} declares no targets — add a [[connections.targets]] row per env`);
    }
    const envs = new Set();
    for (const t of c.targets) {
      if (t.env === "") throw new Error(`${where}: a target has an empty env`);
      if (envs.has(t.env)) {
        throw new Error(`${where} declares env "${t.env}" more than once`);
      }
      envs.add(t.env);
      const tw = `${where} env "${t.env}"`;
      if (!isBundleTarget(t)) {
        assertUnplacedTarget(c, t, tw, bundles, byName);
        const { label, port } = unplacedTarget(t);
        // A bundle target's key has a bundle name where this one has "".
        const edge = `${c.from}\u0000${t.env}\u0000\u0000${label}\u0000${port}`;
        if (edges.has(edge)) {
          throw new Error(
            `connections "${edges.get(edge)}" and "${c.name}" (from "${c.from}") both reach ${label}, port ${port}, ` +
              `in env "${t.env}" — a duplicate edge; declare it once`,
          );
        }
        edges.set(edge, c.name);
        continue;
      }
      if (t.bundle === "") {
        throw new Error(`${tw}: the target names no bundle. Name a bundle and its port, ${IN_PLACE_OF_A_BUNDLE}`);
      }
      const target = byName.get(t.bundle);
      if (!target) throw new Error(`${tw}: target bundle "${t.bundle}" is not declared`);
      if (t.bundle === c.from) {
        throw new Error(`${tw}: target bundle "${t.bundle}" is the connection's own from bundle`);
      }
      const port = (target.ports ?? []).find((p) => p.name === t.port);
      if (!port) {
        throw new Error(`${tw}: bundle "${t.bundle}" declares no port named "${t.port}"`);
      }
      if (!isExposed(port)) {
        throw new Error(
          `${tw}: port "${t.bundle}.${t.port}" has expose "none" and cannot be a connection target`,
        );
      }
      if (port.appProtocol !== c.appProtocol) {
        throw new Error(
          `${tw}: appProtocol "${c.appProtocol}" does not match port ` +
            `"${t.bundle}.${t.port}" appProtocol "${port.appProtocol}"`,
        );
      }
      // An edge is read through the hosts of its two ends (ADR-0089 §4).
      const from = byName.get(c.from);
      const fromHost = hostOf(from, byName);
      const toHost = hostOf(target, byName);
      const inside = fromHost.name === toHost.name;
      // A Worker dials through a service binding, and an edge inside a host
      // is one. A binding carries HTTP requests and nothing else. That is
      // also what keeps a SQL wire from a Worker, which ADR-0033 decided
      // against (ADR-0069 §3).
      if ((inside || from.kind === "workerd") && !BINDING_PROTOCOLS.includes(c.appProtocol)) {
        const why = inside
          ? `"${c.from}" and "${t.bundle}" run in one workerd, "${fromHost.name}"'s, so the edge is a service binding`
          : `"${c.from}" is a Worker inside "${fromHost.name}"'s workerd, and a Worker dials through a service binding`;
        throw new Error(
          `${tw}: ${why}, which carries ${BINDING_PROTOCOLS.join(" and ")}, not "${c.appProtocol}" ` +
            `(ADR-0075 §14, and ADR-0069 §3 for a SQL wire)`,
        );
      }
      if (!inside && target.kind === "workerd") {
        throw new Error(
          `${tw}: "${t.bundle}" is a Worker inside "${toHost.name}"'s workerd, and "${c.from}" runs ` +
            `${from.kind === "workerd" ? `inside "${fromHost.name}"'s` : "outside it"}. A hosted Worker has no listener, so it is ` +
            `reached only from inside its host: target "${toHost.name}", whose ports are what a caller outside dials (ADR-0089 §4)`,
        );
      }
      if (inside) {
        // The edge does not leave the process: it is a service binding in the
        // host's workerd config, the same in every environment, so no
        // placement lowers it and it has one target.
        const others = [...new Set(c.targets.filter((x) => x.bundle !== t.bundle).map(targetLabel))];
        if (others.length > 0) {
          throw new Error(
            `${where} targets "${t.bundle}", which runs in the same workerd as "${c.from}" (host "${fromHost.name}"), and also ` +
              `${others.join(", ")}. The binding is in the host's workerd config, which is one for every ` +
              `environment, so a connection inside a host targets one bundle (ADR-0089 §4)`,
          );
        }
        if (placementFor(fromHost, t.env) === null) {
          throw new Error(`${tw}: "${c.from}" and "${t.bundle}" run inside "${fromHost.name}", which has no placement for env "${t.env}", so the edge does not exist there`);
        }
        // What holds the edge is read from the declaration, and is the same
        // wherever the host is placed (`insideHostHold`).
        const hold = insideHostHold(fromHost, target);
        if (STRENGTHS.indexOf(hold.strength) < STRENGTHS.indexOf(c.minStrength || "none")) {
          throw new Error(
            `${tw}: minStrength "${c.minStrength}" is not met — "${c.from}" and "${t.bundle}" run in one workerd, ` +
              `"${fromHost.name}"'s, and the edge between them is "${hold.strength}": ${hold.why} (ADR-0089 §4)`,
          );
        }
      } else {
        // Both ends must be channel ends placed in this env (ADR-0070: every
        // bundle a connection touches resolves a placement for the env it names).
        // A Worker inside a host leaves it through its host's process, so the
        // edge is the host's (ADR-0089 §4, "Ends in two hosts").
        assertDialer(c, byName, t.env);
        assertEndpoint(target, `is the target of connection "${c.name}"`, t.env);
      }
      const fromKind = placementFor(fromHost, t.env);
      const toKind = placementFor(toHost, t.env);
      // A socket is reached through its directory, which compose mounts into
      // each declared caller (ADR-0075 §5, §11). The target is placed compose
      // wherever it runs (checked with its ports above), and so must the
      // caller be here.
      if (!inside && isSocketPort(port) && fromKind !== "compose") {
        const caller = fromHost.name === c.from ? `"${c.from}"` : `"${fromHost.name}", whose workerd "${c.from}" runs in,`;
        throw new Error(`${tw}: port "${t.bundle}.${t.port}" is a unix socket, which only compose carries, and ${caller} is placed "${fromKind}" for env "${t.env}" (ADR-0075 §11)`);
      }
      // ADR-0070 §3: the edge is held to its minStrength below, by
      // `strengthsIn`. Not an edge between two compose bundles: its strength
      // is a fact about THAT edge (who else is on its network), not about the
      // kind, so `emit-compose` holds it to its minStrength when it lowers it
      // (ADR-0075 §7).
      const composeEdge = fromKind === "compose" && toKind === "compose";
      if (c.minStrength !== "" && !composeEdge && !inside) floors.push({ tw, c, t, fromKind, toKind });
      // A host's workerd dials for each of its Workers, so an edge out of it
      // is held by what holds the address to the declaring one too. That is
      // a fact of the declaration, so it is read here for every placement,
      // compose included (`leavingHostHold`, ADR-0089 §4).
      if (!inside && STRENGTHS.indexOf(c.minStrength || "none") > 0) {
        const leaving = leavingHostHold(c.from, declared);
        if (leaving?.capped) throw new Error(`${tw}: minStrength "${c.minStrength}" is not met — the edge's strength is "none": ${leaving.why}`);
      }
      // Two connections from one bundle to the same port in one env are one
      // edge declared twice. Refused here, by name, rather than surfacing
      // later as a guestPort collision that names neither connection. A
      // bundle that runs one instance per tenant is a target per tenant, so
      // two connections to it are two edges when each names a tenant of its
      // own (ADR-0075 §12). Two that name one tenant cannot both be written:
      // each is bound to an env row of its own, and two dispatch rows naming
      // one tenant are refused (`tenantInstances`). Such a bundle is placed for
      // the compose env alone, so `t` is the connection's target there.
      const addressed = target.perTenant && !inside ? connectionTenant(c, cluster, declared) : null;
      const tenant = addressed !== null && "tenant" in addressed ? addressed.tenant : "";
      const edge = `${c.from}\u0000${t.env}\u0000${t.bundle}\u0000${t.port}\u0000${tenant}`;
      if (edges.has(edge)) {
        const both = `connections "${edges.get(edge)}" and "${c.name}" (from "${c.from}") both reach "${t.bundle}.${t.port}" in env "${t.env}"`;
        // Neither names a tenant, so they are the same edge only for want of
        // one: say that, not "declare it once", which would not be enough.
        throw new Error(addressed !== null && "unaddressed" in addressed
          ? `${both}, and neither names one tenant. ${addressed.unaddressed}`
          : `${both} — a duplicate edge; declare it once`);
      }
      edges.set(edge, c.name);
    }
  }

  const strengths = new Map();
  for (const { tw, c, t, fromKind, toKind } of floors) {
    if (!strengths.has(t.env)) strengths.set(t.env, strengthsIn(bundles, connections, t.env));
    const { strength, why } = strengths.get(t.env)(fromKind, toKind, t.bundle, t.port);
    if (STRENGTHS.indexOf(strength) >= STRENGTHS.indexOf(c.minStrength)) continue;
    if (why !== "") {
      throw new Error(`${tw}: minStrength "${c.minStrength}" is not met — the edge's strength is "none": ${why} (ADR-0070 §3)`);
    }
    const meet = meetStrength(strengthOf(fromKind), strengthOf(toKind));
    throw new Error(
      `${tw}: minStrength "${c.minStrength}" is not met — "${c.from}" is placed ` +
        `"${fromKind}" and "${t.bundle}" is placed "${toKind}", ` +
        `so the edge's strength is "${strength}" (${strength === meet
          ? `the meet of ${strengthOf(fromKind)} and ${strengthOf(toKind)}`
          : "a knative caller reaches the kubernetes pod directly, so the target's NetworkPolicy holds it"})`,
    );
  }
}

/**
 * The key or version a secret row reads when it names none: `latest`, the
 * word Cloud Run and Secret Manager use for a secret's newest version.
 */
export const DEFAULT_SECRET_KEY = "latest";

/**
 * The key or version a secret row reads. Every placement that lowers a secret
 * row reads it here, and so does `inspect`, which holds a workload's secret
 * to it (ADR-0074 §4), so an empty `secretKey` means one thing everywhere.
 */
export const secretKeyOf = (row) => (text(row?.secretKey) !== "" ? row.secretKey : DEFAULT_SECRET_KEY);

/**
 * The secret an env row is read from in environment `env`, and the key or
 * version read there (ADR-0074 §4, amendment of 2026-12-05). A platform names
 * secrets by its own rules, so one name may not hold in two: Cloud Run reads
 * a secret in another project as `projects/{project}/secrets/{secretName}`,
 * and a Secret Manager ID may hold uppercase letters and underscores, which
 * no Kubernetes Secret name may. The bundle's placement there may say, per
 * variable, what the secret is called and which key or version is read
 * (`[[bundles.placements.secrets]]`); what it leaves empty is the row's. With
 * no `env`, it is the row's. Every placement that lowers a secret row reads
 * it here, and so does `inspect`. A row that reads none there has no
 * `secret` (`envSource`).
 *
 * `placed` says which of the two the placement gave, so a report can say
 * where the name it holds a workload to came from.
 *
 * @returns {{ secret: string, key: string, placed: { secret: boolean, key: boolean } }}
 */
export function secretIn(row, bundle, env) {
  const placement = env === undefined ? undefined : (bundle?.placements ?? []).find((p) => p.env === env);
  const here = (placement?.secrets ?? []).find((s) => s.variable === row?.name);
  const placed = { secret: text(here?.secret) !== "", key: text(here?.secretKey) !== "" };
  return {
    secret: placed.secret ? here.secret : text(row?.secret),
    key: placed.key ? here.secretKey : secretKeyOf(row),
    placed,
  };
}

// ── A listener's address (ADR-0078 §5) ─────────────────────────────────────

/** Where a port listens when nothing outside its process's network namespace may reach it. */
export const LOOPBACK = "127.0.0.1";

/** Where a port listens when peers reach it over its placement's network: every IPv4 address. */
export const EVERY_ADDRESS = "0.0.0.0";

/** What begins an address token in `args` or an env row's value, and nothing else there (ADR-0078 §5). */
export const ADDRESS_TOKEN_PREFIX = "${CLOISTER_";

/** The forms of an address token, and what each gives of an address. Only a connection's has a URL, which is what a row bound to it holds. */
export const ADDRESS_FORMS = Object.freeze({
  URL: (a) => a.bound,
  ADDR: (a) => `${a.host}:${a.number}`,
  HOST: (a) => a.host,
  PORT: (a) => String(a.number),
});

/** The token that gives `form` of where connection `name` is dialled. */
export const connectionToken = (form, name) => `${ADDRESS_TOKEN_PREFIX}CONNECTION_${form}_${name}}`;

/**
 * The address tokens in one argument or value, in order. Each is `{at, end,
 * form}` with the name of what it gives the address of: `port`, one of the
 * bundle's own, where it listens (`${CLOISTER_ADDR_<port>}`), or `connection`,
 * one of its connections, where it is dialled
 * (`${CLOISTER_CONNECTION_ADDR_<connection>}`). `form` is ADDR, HOST or PORT,
 * or a connection's URL. `problem` is the index of the first `${CLOISTER_`
 * that begins no token, or null. Port names are IANA service names
 * (`portNameProblem`), so a token's port is lowercase letters, digits and
 * hyphens. A connection's name is any text, and a token gives it to its brace.
 *
 * @param {string} arg
 * @returns {{tokens: Array<{at: number, end: number, form: string, port?: string, connection?: string}>, problem: number | null}}
 */
export function addressTokens(arg) {
  const token = /\$\{CLOISTER_(?:(ADDR|HOST|PORT)_([a-z0-9-]+)|CONNECTION_(URL|ADDR|HOST|PORT)_([^{}]+))\}/y;
  const tokens = [];
  for (let at = arg.indexOf(ADDRESS_TOKEN_PREFIX); at !== -1; at = arg.indexOf(ADDRESS_TOKEN_PREFIX, token.lastIndex)) {
    token.lastIndex = at;
    const match = token.exec(arg);
    if (match === null) return { tokens, problem: at };
    const [, own, port, form, connection] = match;
    tokens.push({ at, end: token.lastIndex, ...(own ? { form: own, port } : { form, connection }) });
  }
  return { tokens, problem: null };
}

/** The connections whose address an argument or a value names, each once. */
export const connectionsNamedIn = (written) => [...new Set(addressTokens(written).tokens.flatMap((t) => t.connection ?? []))];

/**
 * Where each of a bundle's TCP ports listens in `env` (ADR-0078 §5): at the
 * port's own number, and at `127.0.0.1` where nothing outside the process's
 * network namespace may reach it. That is a port whose `expose` there is
 * "none", and every port of a microVM guest, whose runner presents it at the
 * guest's loopback (confinement/v1 §6). A peer reaches any other over its
 * placement's network: compose's own, or the platform's for kubernetes,
 * knative and cloudRun. It listens there at every address. A port its program
 * serves on loopback alone (`loopbackOnly`) listens at `127.0.0.1` wherever it
 * is, and at another number where a relay of compose's has the port's own
 * (`relayedPorts`, ADR-0091).
 *
 * `ports` is null where the bundle is not placed in `env`, and `where` names
 * the bundle and env for a refusal.
 *
 * @typedef {object} Addresses what a placement gives a bundle for the addresses
 *   its args and env rows name (`startOf`, `rowValue`)
 * @property {string} where the bundle and its placement, for a refusal
 * @property {Map<string, {host: string, number: number}> | null} ports where
 *   each of its own TCP ports listens
 * @property {(connection: string, what: string) => {host?: string, number?: number, bound: string}} [dialled]
 *   where it dials one of its connections: the host and number, and what a row
 *   bound to the connection holds (`bound`), which is the URL of the two, "" in
 *   a protocol that has none (`urlOf`), or the path of a port served on a unix
 *   socket, which has no host or number. It throws where the placement has none
 *   to give, naming `what`, the argument or the row that asks.
 *
 * @param {object} bundle a validated bundle (the zod shape)
 * @param {string} env
 * @returns {Addresses}
 */
export function listenAddresses(bundle, env) {
  const checkable = checkableBundle(bundle);
  const where = `bundle "${checkable.name}" in env "${env}"`;
  const kind = placementFor(checkable, env);
  if (kind === null) return { where: `${where}, where it is not placed`, ports: null };
  const network = kind === "compose" || FORWARDED_KINDS.includes(kind);
  const relayed = new Map(relayedPorts(checkable, env).map((p) => [p.name, p.program]));
  const ports = new Map();
  for (const port of portsFor(checkable, env)) {
    if (isSocketPort(port)) continue;
    const open = network && isExposed(port) && port.loopbackOnly !== true;
    ports.set(port.name, { host: open ? EVERY_ADDRESS : LOOPBACK, number: relayed.get(port.name) ?? port.listen });
  }
  return { where, ports };
}

/**
 * Where each of a bundle's TCP ports listens when the dev launcher runs it as
 * a process on this host: on its loopback, where the other processes reach
 * it, at the port's own number (ADR-0078 §5).
 *
 * @param {object} bundle a validated bundle (the zod shape)
 */
export function hostAddresses(bundle) {
  const ports = new Map();
  for (const port of bundle?.ports ?? []) {
    if (!isSocketPort(port)) ports.set(port.name, { host: LOOPBACK, number: port.port });
  }
  return { where: `bundle "${bundle?.name}" on this host`, ports };
}

/**
 * What connection `name` of bundle `from` reaches when the bundles run as
 * processes on this host, as the dev launcher runs them: its target in the
 * compose env, the env `task cluster:up` starts. `bundle` is the target
 * bundle's name, `port` is its port row there, and `address` is where a run on
 * this host gives a TCP port (`hostAddresses`): the address the target's own
 * args name, so whatever dials it reads the one rule (ADR-0078 §5). It is null
 * for a port served on a unix socket. `problem` says why there is no target,
 * completing "connection <name>, …": the connection has none in that env, or
 * it reaches a Service cloister does not place, whose name only a pod of its
 * cluster resolves (ADR-0069 §1, amendment of 2026-12-08).
 *
 * @param {{bundles?: Array<object>, connections?: Array<object>}} cluster a validated cluster
 * @param {string} from the bundle that declares the connection
 * @param {string} name the connection's name
 * @returns {{connection: object, bundle: string, port: object, address: {host: string, number: number} | null, problem: null} | {problem: string}}
 */
export function hostTarget(cluster, from, name) {
  const connection = normalizeConnections(cluster?.connections ?? []).find((c) => c.from === from && c.name === name);
  const target = connection?.targets.find((t) => t.env === COMPOSE_ENV);
  if (!target) return { problem: `which has no target for env "${COMPOSE_ENV}", the one a run on this host runs` };
  if (isServiceTarget(target)) {
    return { problem: `which reaches ${targetLabel(target)} in env "${COMPOSE_ENV}". Only a pod of that cluster resolves its name, and a run on this host runs bundles on this host` };
  }
  const bundle = (cluster?.bundles ?? []).find((b) => b.name === target.bundle);
  const port = portsFor(checkableBundle(bundle), COMPOSE_ENV).find((p) => p.name === target.port);
  const address = isSocketPort(port) ? null : hostAddresses(bundle).ports.get(target.port) ?? null;
  return { connection, bundle: target.bundle, port, address, problem: null };
}

/**
 * An argument or an env row's value in pieces, as a placement gives it: text,
 * an address of a connection as `{form, connection}`, text, and so on, with
 * text first and last. An address of one of the bundle's own ports is text
 * here, what `addresses` gives its port. The parser refuses a token no
 * placement can give (`assertEnvBindings`), so a refusal here is a reader that
 * passed no placement's addresses, or a bundle where it is not placed. `what`
 * names the argument or the row.
 *
 * @param {string} written
 * @param {string} what
 * @param {Addresses} [addresses]
 * @returns {Array<string | {form: string, connection: string}>}
 */
export function addressPieces(written, what, addresses) {
  const { tokens, problem } = addressTokens(written);
  if (problem !== null) {
    throw new Error(`${what} holds ${JSON.stringify(ADDRESS_TOKEN_PREFIX)} where no address token begins, which the parser refuses (ADR-0078 §5)`);
  }
  const pieces = [];
  let out = "";
  let last = 0;
  for (const token of tokens) {
    if (token.connection !== undefined) {
      pieces.push(out + written.slice(last, token.at), { form: token.form, connection: token.connection });
      out = "";
      last = token.end;
      continue;
    }
    const address = addresses?.ports?.get(token.port);
    if (address === undefined) {
      throw new Error(
        addresses === undefined
          ? `${what} names the address of port "${token.port}", which its placement gives, and no placement's addresses were given (ADR-0078 §5)`
          : `${addresses.where}: ${what} names the address of port "${token.port}", which ${addresses.ports === null ? "no placement gives here" : "is not one of its TCP ports"} (ADR-0078 §5)`,
      );
    }
    out += written.slice(last, token.at) + ADDRESS_FORMS[token.form](address);
    last = token.end;
  }
  return [...pieces, out + written.slice(last)];
}

/** Where `addresses` has the bundle dial connection `name`, for `what`: an argument or a row. */
function dialledFor(name, what, addresses) {
  if (addresses?.dialled === undefined) {
    throw new Error(`${what} names the address of connection "${name}", which its placement gives, and no placement's addresses were given (ADR-0078 §5)`);
  }
  return addresses.dialled(name, what);
}

/** `written`, an argument or an env row's value, with each address it names as `addresses` gives it (`addressPieces`). */
const withAddresses = (written, what, addresses) => addressPieces(written, what, addresses)
  .map((piece) => (typeof piece === "string" ? piece : ADDRESS_FORMS[piece.form](dialledFor(piece.connection, what, addresses))))
  .join("");

/**
 * Why no variable is bound to a connection whose protocol has no URL form
 * (`URL_SCHEMES`), and what to write instead.
 */
export const noUrlForm = ({ name, appProtocol }) =>
  `connection "${name}" speaks "${appProtocol}", which has no URL form. In place of \`connection\`, write the text its program takes as the row's ` +
  `\`value\`, with ${connectionToken("ADDR", name)} where its host and port stand, or ${connectionToken("HOST", name)} and ` +
  `${connectionToken("PORT", name)} (ADR-0078 §5)`;

/**
 * What a bundle starts with, as every placement lowers it. `command` (its
 * `entryPoint`) replaces the image's entrypoint, and the image's own
 * arguments are then not passed; `args` follow it. With no command, `args`
 * replace the image's own arguments, and with neither the image runs as it
 * is. Compose writes the two as `entrypoint` and `command`, Kubernetes and
 * Knative as `command` and `args`, and a microVM plan as its artifact's
 * `entrypoint` and `args`. `inspect` reads a bundle's start here too.
 *
 * An address token in `args` becomes what `addresses` gives (ADR-0078 §5): its
 * port's, from `listenAddresses` or, for the dev launcher, `hostAddresses`, or
 * its connection's, from the placement. Every other argument is passed as
 * written.
 *
 * @param {object | undefined} external the bundle's external facet
 * @param {Addresses} [addresses]
 */
export function startOf(external, addresses) {
  return {
    command: text(external?.entryPoint) !== "" ? [external.entryPoint] : [],
    args: (external?.args ?? []).map((arg, i) => withAddresses(text(arg), `args[${i}]`, addresses)),
  };
}

/**
 * What an env row sets its variable to, as every placement gives it. A row's
 * own value is as written, but for each address token in it, which becomes
 * what `addresses` gives, as in an argument (`startOf`; ADR-0078 §5, amended
 * 2026-12-27). A row bound to a connection holds that connection's URL, or the
 * path of the socket it reaches, and then the row's `path`.
 *
 * @param {{name: string, value: string, connection?: string, path?: string}} row
 *   a row that reads no secret (`envSource`)
 * @param {Addresses} [addresses]
 */
export function rowValue(row, addresses) {
  const what = `env ${JSON.stringify(row.name)}`;
  const connection = text(row.connection);
  if (connection === "") return withAddresses(text(row.value), what, addresses);
  const { host, number, bound } = dialledFor(connection, what, addresses);
  // The parser takes such a row where the connection reaches a socket in
  // another environment (`assertEnvBindings`).
  if (bound === "") {
    throw new Error(`${addresses.where}: ${what} is bound to connection "${connection}", which is dialled at ${host}:${number} there in a protocol with no URL form for a variable to hold (ADR-0078 §5)`);
  }
  return `${bound}${text(row.path)}`;
}

/**
 * Where an env row's value comes from: "value", "connection" or "secret". A
 * forwarded placement may read a variable from a secret that is text, or a
 * connection's address, elsewhere (ADR-0074 §4, amendment of 2026-12-31), so
 * a reader that has an environment gives it, with the bundle. With none, this
 * is what the row says. Compose and a microVM take no row that changes it
 * (`assertPlacementSecrets`).
 *
 * @param {object} row
 * @param {object} [bundle] the bundle whose row it is
 * @param {string} [env]
 */
export function envSource(row, bundle, env) {
  // A secret is where the value comes from, whatever else the row says about
  // what the value IS (see `secretBorne`).
  if (secretIn(row, bundle, env).secret !== "") return "secret";
  if (text(row?.connection) !== "") return "connection";
  return "value";
}

/**
 * The connections whose address a bundle keeps in a secret (ADR-0074 §7).
 *
 * A database URL usually holds a password, so it lives in a secret, and the
 * edge it carries is then in a value cloister never reads. A row that sets
 * `secret` AND `connection` says so: "this secret holds the address of that
 * connection". The value still comes from the secret. The edge is DECLARED,
 * not observed, and every report that shows it says which. A row bound to a
 * connection says it too, where a placement reads that variable from a secret,
 * and so does a row whose text names a connection's address.
 *
 * The secret is named as environment `env` calls it (`secretIn`), and as its
 * row does when no environment is given.
 *
 * @param {Array} bundles validated bundles (the zod shape)
 * @param {string} [env] the environment the names are wanted for
 * @returns {Map<string, {secret: string, env: string}>} keyed `from\0connection`
 */
export function secretBorne(bundles, env) {
  const out = new Map();
  for (const b of bundles ?? []) {
    for (const row of b?.kind?.external?.env ?? []) {
      if (envSource(row, b, env) !== "secret") continue;
      for (const connection of text(row.connection) !== "" ? [row.connection] : connectionsNamedIn(text(row.value))) {
        const key = `${b.name}\u0000${connection}`;
        if (!out.has(key)) out.set(key, { secret: secretIn(row, b, env).secret, env: row.name });
      }
    }
  }
  return out;
}

/**
 * The secret each env row that reads one reads in `env`, by the name and key
 * that environment's placement gives it (`secretIn`).
 *
 * @param {Array} bundles validated bundles (the zod shape)
 * @param {string} [env]
 * @returns {Map<string, {secret: string, key: string}>} keyed `bundle\0variable`
 */
export function secretReads(bundles, env) {
  const out = new Map();
  for (const b of bundles ?? []) {
    for (const row of b?.kind?.external?.env ?? []) {
      if (envSource(row, b, env) !== "secret") continue;
      const { secret, key } = secretIn(row, b, env);
      out.set(`${b.name}\u0000${row.name}`, { secret, key });
    }
  }
  return out;
}

export const RUNS = Object.freeze(["service", "job"]);

/**
 * Each `[[bundles.placements.secrets]]` row says which secret one of the
 * bundle's variables is read from in that placement, and at which key or
 * version (ADR-0074 §4). It names one of the bundle's env rows, once per
 * placement. Where that row reads a secret, it changes the name, the key or
 * version, or both. Where that row is text or a connection's address, the
 * variable is read from the secret there, so the row names one, and only a
 * forwarded placement may have it: compose gives a secret to the gateway's
 * host alone, whose env row says that it is one. Which placements may hold
 * the rows is `assertPlacements`'s.
 */
function assertPlacementSecrets(b) {
  const rows = envRowsOf(b);
  // A Worker's other rows are bindings of its config, which no variable sets.
  const variables = new Set(placedEnvRows(b));
  for (const p of b?.placements ?? []) {
    const seen = new Set();
    for (const s of p.secrets ?? []) {
      const variable = text(s?.variable);
      const at = `bundle "${b.name}" placement env "${p.env}"`;
      if (variable === "") throw new Error(`${at}: a secrets row names no variable`);
      const where = `${at}: secrets row for variable ${JSON.stringify(variable)}`;
      if (seen.has(variable)) throw new Error(`${where} is declared more than once: a variable reads one secret in a placement`);
      seen.add(variable);
      const row = rows.find((r) => r.name === variable);
      if (!row) {
        throw new Error(
          `${where}: bundle "${b.name}" declares no env row of that name` +
            (rows.length ? ` (it declares: ${rows.map((r) => r.name).join(", ")})` : " (it declares none)"),
        );
      }
      if (envSource(row) !== "secret") {
        const reads = `env ${variable} does not read a secret (${envSource(row) === "value" ? "it is text" : `it is bound to connection "${row.connection}"`})`;
        if (!FORWARDED_KINDS.includes(p.kind)) throw new Error(`${where}: ${reads}, so there is no secret to name here`);
        if (!variables.has(row)) {
          throw new Error(
            `${where}: env ${variable} is a binding of the Worker "${b.workerdServiceName}", which takes its address from the ` +
              "placement that runs it, so no secret can hold it (ADR-0075 §14)",
          );
        }
        if (text(s.secret) === "") throw new Error(`${where}: ${reads}, so write in \`secret\` the name of the one it is read from here`);
      }
      if (text(s.secret) === "" && text(s.secretKey) === "") {
        throw new Error(`${where} changes nothing: set secret, secretKey, or both`);
      }
      for (const [field, value] of Object.entries(s)) {
        if (typeof value === "string" && /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${where}: ${field} holds a control character`);
      }
    }
  }
}

/**
 * Checks on a bundle's env bindings and run mode that capnp cannot express
 * (ADR-0074 §7). An env row takes its value from exactly one place; a
 * connection binding names a connection this bundle declares; a job is not
 * something another bundle can reach. A placement's secrets rows each name
 * one of its rows (`assertPlacementSecrets`). Every string a
 * placement gives the process is one a process can be given: its entryPoint,
 * its args, and each row's name, value and path. A process takes each as a C
 * string, which a NUL ends, and a variable as NAME=VALUE, whose name ends at
 * its first "=". So the declaration refuses one, once, for every placement.
 *
 * @param {Array} bundles validated bundles (the zod shape)
 * @param {Array} connections normalized connections
 */
export function assertEnvBindings(bundles, connections) {
  for (const b of bundles) {
    assertPlacementSecrets(b);
    const external = b?.kind?.external;
    const runs = text(external?.runs);
    if (runs !== "" && !RUNS.includes(runs)) {
      throw new Error(`bundle "${b.name}": runs ${JSON.stringify(runs)} is not one of ${RUNS.join(", ")}`);
    }
    if (runs === "job") {
      const exposed = (b.ports ?? []).find(isExposed);
      if (exposed) {
        throw new Error(`bundle "${b.name}" runs = "job" but exposes port "${exposed.name}": a job runs to completion, so nothing can depend on reaching it`);
      }
    }
    const nul = (what) => new Error(`${what} holds a NUL character, which no placement can give: a process takes each argument and variable as a C string, which a NUL ends`);
    // An address token is read in args and in an env row's value (ADR-0078
    // §5), so its prefix anywhere else is text no placement would replace.
    const unread = (what) => new Error(`${what} holds ${JSON.stringify(ADDRESS_TOKEN_PREFIX)}, which is read only in args and in an env row's value, where it names an address the bundle's placement gives: where one of its ports listens, or where one of its connections is dialled (ADR-0078 §5)`);
    if (text(external?.entryPoint).includes("\u0000")) throw nul(`bundle "${b.name}" entryPoint`);
    if (text(external?.entryPoint).includes(ADDRESS_TOKEN_PREFIX)) throw unread(`bundle "${b.name}" entryPoint`);
    for (const [i, arg] of (external?.args ?? []).entries()) {
      if (text(arg).includes("\u0000")) throw nul(`bundle "${b.name}" args[${i}]`);
      assertAddressTokens(b, `bundle "${b.name}" args[${i}]`, text(arg), bundles, connections);
    }
    assertPresentedNumbers(b);
    const names = new Set();
    for (const [i, row] of envRowsOf(b).entries()) {
      const name = text(row?.name);
      if (name === "") throw new Error(`bundle "${b.name}" env row ${i} has no name: write name = "..." on it`);
      const where = `bundle "${b.name}" env ${JSON.stringify(name)}`;
      if (name.includes("=")) throw new Error(`${where}: a name cannot hold "=", since a process takes a variable as NAME=VALUE`);
      for (const field of ["name", "value", "path"]) {
        if (text(row?.[field]).includes("\u0000")) throw nul(`${where} ${field}`);
        if (field !== "value" && text(row?.[field]).includes(ADDRESS_TOKEN_PREFIX)) throw unread(`${where} ${field}`);
      }
      assertAddressTokens(b, `${where} value`, text(row?.value), bundles, connections);
      // A variable has one value. Two rows of one name would each be emitted,
      // and which one the bundle reads would be up to the placement.
      if (names.has(name)) {
        throw new Error(`${where} is declared more than once: a variable has one value, so declare it once`);
      }
      names.add(name);
      const set = [["value", row?.value], ["connection", row?.connection], ["secret", row?.secret]].filter(([, v]) => text(v) !== "").map(([k]) => k);
      // One source for the value. `secret` with `connection` is not two
      // sources: the value comes from the secret, and `connection` says what
      // that value is the address of.
      const inSecret = set.length === 2 && set.includes("secret") && set.includes("connection");
      if (set.length > 1 && !inSecret) {
        throw new Error(`${where} sets ${set.join(" and ")}: a variable's value comes from exactly one of value, connection or secret`);
      }
      const source = envSource(row);
      if (text(row?.path) !== "" && source !== "connection") {
        throw new Error(
          inSecret
            ? `${where} sets path with secret: the secret holds the whole address, so nothing is appended to it`
            : `${where} sets path without connection: path is appended to a connection's address`,
        );
      }
      if (text(row?.secretKey) !== "" && source !== "secret") {
        throw new Error(`${where} sets secretKey without secret`);
      }
      if (text(row?.connection) !== "" && !connections.some((c) => c.from === b.name && c.name === row.connection)) {
        const own = connections.filter((c) => c.from === b.name).map((c) => c.name);
        throw new Error(
          `${where} is bound to connection "${row.connection}", but bundle "${b.name}" declares no connection of that name` +
            (own.length ? ` (it declares: ${own.join(", ")})` : " (it declares none)"),
        );
      }
      if (source === "connection") {
        const c = connections.find((x) => x.from === b.name && x.name === row.connection);
        const socket = socketTarget(c, bundles);
        // A socket's address is its path, and there is no URL to append to.
        if (socket && text(row.path) !== "") {
          throw new Error(`${where} appends path ${JSON.stringify(row.path)} to connection "${row.connection}", whose target in env "${socket.env}" is the unix socket "${socket.bundle}.${socket.port}": a socket's address is its path, with nothing to append to`);
        }
        // Any other target's address is a URL, so its protocol has one. A row
        // read from a secret in every environment holds what its operator
        // wrote, and a Worker's row is a binding. Where the connection reaches
        // a socket in one environment and a number in another, the row is the
        // first one's, and a placement refuses it in the second (`rowValue`).
        if (!socket && urlOf(c.appProtocol, "") === "" && placedEnvRows(b).includes(row) && c.targets.some((t) => envSource(row, b, t.env) === "connection")) {
          throw new Error(`${where} is bound to a connection it cannot hold the address of: ${noUrlForm(c)}`);
        }
      }
    }
  }
}

/**
 * Compose tells the program of a port it presents another number than the
 * port's own (`relayedPorts`, ADR-0091), so the bundle's args or an env row's
 * value takes the number the placement gives. A program that is told nothing
 * would serve the relay's number, or one the relay does not dial.
 */
function assertPresentedNumbers(b) {
  const written = [...(b?.kind?.external?.args ?? []), ...envRowsOf(b).map((row) => row?.value)].map(text);
  const taken = new Set(written.flatMap((w) => addressTokens(w).tokens).filter((t) => t.form !== "HOST").map((t) => t.port));
  for (const { name, port, program } of relayedPorts(checkableBundle(b), COMPOSE_ENV)) {
    if (taken.has(name)) continue;
    throw new Error(
      `bundle "${b.name}" port "${name}" is served on loopback alone (loopbackOnly), so compose presents it on ${port} with ` +
        `a relay and tells the program ${program}, and neither args nor an env row's value takes the number it is told. Name ` +
        `\${CLOISTER_ADDR_${name}} or \${CLOISTER_PORT_${name}} where the program is told where to listen (ADR-0091)`,
    );
  }
}

/** The target of connection `c` that is a port served on a unix socket, in whichever env has one. */
const socketTarget = (c, bundles) => c.targets.find((t) => isSocketPort(bundles.find((x) => x.name === t.bundle)?.ports?.find((p) => p.name === t.port)));

/**
 * Refuse an argument, or an env row's value, that holds `${CLOISTER_` where no
 * address token begins, or a token that names what has no address to give in
 * every placement (ADR-0078 §5): a port the bundle does not declare or a
 * connection it does not, one served on a unix socket, which has no host or
 * number, or the URL of a protocol that has none. A Worker's connections are
 * bindings, so nothing it is given in text names one.
 */
function assertAddressTokens(b, where, written, bundles, connections) {
  const { tokens, problem } = addressTokens(written);
  if (problem !== null) {
    throw new Error(
      `${where} holds ${JSON.stringify(ADDRESS_TOKEN_PREFIX)} at character ${problem} where no address token begins. ` +
        `It begins \${CLOISTER_ADDR_<port>}, \${CLOISTER_HOST_<port>} or \${CLOISTER_PORT_<port>}, <port> being the name of one of ` +
        `the bundle's TCP ports, or ${connectionToken("URL", "<connection>")}, ${connectionToken("ADDR", "<connection>")}, ` +
        `${connectionToken("HOST", "<connection>")} or ${connectionToken("PORT", "<connection>")}, <connection> being the name of ` +
        "one of its connections, and nothing else (ADR-0078 §5)",
    );
  }
  for (const token of tokens) {
    const named = written.slice(token.at, token.end);
    if (token.connection !== undefined) {
      assertNamedConnection(b, `${where} names ${named}`, token, bundles, connections);
      continue;
    }
    const port = (b.ports ?? []).find((p) => p.name === token.port);
    if (!port) {
      const own = (b.ports ?? []).filter((p) => !isSocketPort(p)).map((p) => p.name);
      throw new Error(
        `${where} names ${named}, but bundle "${b.name}" declares no port "${token.port}"` +
          (own.length ? ` (its TCP ports: ${own.join(", ")})` : " (it declares no TCP port)") +
          `. Declare it in [[bundles.ports]] (ADR-0078 §5)`,
      );
    }
    if (isSocketPort(port)) {
      throw new Error(`${where} names ${named}, but port "${token.port}" is the unix socket ${JSON.stringify(port.socket)}, which has no host or number: name its path (ADR-0078 §5)`);
    }
  }
}

/** What `assertAddressTokens` asks of a token that names a connection. */
function assertNamedConnection(b, names, { form, connection }, bundles, connections) {
  if (text(b.workerdServiceName) !== "") {
    throw new Error(`${names}, but the bundle is the Worker "${b.workerdServiceName}", which reaches a connection through its binding: an env row with \`connection\` (ADR-0075 §14)`);
  }
  const own = connections.filter((c) => c.from === b.name);
  const c = own.find((x) => x.name === connection);
  if (!c) {
    throw new Error(
      `${names}, but bundle "${b.name}" declares no connection "${connection}"` +
        (own.length ? ` (it declares: ${own.map((x) => x.name).join(", ")})` : " (it declares none)") +
        ". Declare it in [[connections]] (ADR-0078 §5)",
    );
  }
  const socket = socketTarget(c, bundles);
  if (socket) {
    throw new Error(
      `${names}, but connection "${connection}" reaches the unix socket "${socket.bundle}.${socket.port}" in env "${socket.env}", which has no host or number. ` +
        "An env row with `connection` holds the socket's path (ADR-0078 §5)",
    );
  }
  if (form === "URL" && urlOf(c.appProtocol, "") === "") {
    throw new Error(
      `${names}, but connection "${connection}" speaks "${c.appProtocol}", which has no URL form. Write the text its program takes, with ` +
        `${connectionToken("ADDR", connection)} where its host and port stand (ADR-0078 §5)`,
    );
  }
}

/**
 * The fields the checks above read, from a validated Bundle (the zod shape:
 * `kind` is `{ external: {...} }` or `{ workerd: {...} }`).
 */
export function checkableBundle(b) {
  const kind = b?.kind && typeof b.kind === "object" ? Object.keys(b.kind)[0] ?? "" : "";
  return {
    name: b?.name,
    kind,
    executionMode: b?.kind?.external?.executionMode ?? "",
    host: hostNameOf(b),
    // The Worker it names: a host's own, which says whether its config is
    // the one rendered (`runsGateway`), or one inside a host.
    workerdServiceName: b?.workerdServiceName ?? "",
    args: b?.kind?.external?.args ?? [],
    ports: b?.ports ?? [],
    placements: b?.placements ?? [],
    perTenant: b?.perTenant === true,
    outside: b?.kind?.external?.outside ?? "",
    needsRoot: b?.kind?.external?.needsRoot === true,
  };
}

/** Refuse a bundle this emitter does not lower, naming why. */
export function refuseNonMicrovm(label, kind, env) {
  if (kind === "kubernetes") {
    throw new Error(`${label} is placed "kubernetes" for env "${env}"; lower it with \`cloister cluster k8s\`, not \`runtime plan\``);
  }
  if (kind === "knative") {
    throw new Error(`${label} is placed "knative" for env "${env}"; check it with \`cloister cluster k8s\`. A knative placement is checked, never lowered or started`);
  }
  if (kind === "compose") {
    throw new Error(`${label} is placed "compose" for env "${env}"; it is a service in the compose file \`cloister cluster generate\` writes, not something \`runtime plan\` lowers. A launch plan is for a bundle placed "microvm"`);
  }
  throw new Error(`${label} is placed "${kind}" for env "${env}"; lower it with \`cloister cluster lower\`, not \`runtime plan\``);
}

/**
 * Refuse an edge whose two placements no lowering joins. Two cross-placement
 * edges are lowered: a microvm bundle dialling a kubernetes bundle, through
 * LLO's broker at the target Service's node port (a bridged edge,
 * cloister-55424e), and kubernetes with knative, which share a cluster network
 * (ADR-0070 §2 amendment). Everything else is refused here, by name: an edge
 * into a microvm bundle from another placement, and one between a `cloudRun`
 * bundle and any other placement.
 *
 * `dialer` is the bundle whose process dials `c` (`dialerOf`): the edge
 * joins its placement, and the message names the connection by the bundle
 * that declares it.
 */
export function refuseCrossPlacement(c, dialer, fromKind, toName, toKind, env) {
  throw new Error(
    `${connectionLabel(c, dialer)} env "${env}" joins "${dialer}" ` +
      `(${fromKind}) to "${toName}" (${toKind}), and no lowering joins those two placements. ` +
      `Across placements, a microvm bundle may dial a kubernetes one, through LLO's broker (cloister-55424e)`,
  );
}

/**
 * How a message names connection `c`, which bundle `dialer`'s process
 * dials: by the bundle that declares it, and by `dialer` too when that is a
 * Worker's host, since a host and a Worker inside it may each declare a
 * connection of one name (ADR-0089 §4).
 */
export function connectionLabel(c, dialer) {
  const from = c.from === dialer ? `"${c.from}"` : `"${c.from}", a Worker inside "${dialer}"`;
  return `connection "${c.name}" (from ${from})`;
}

/**
 * The key a connection is found by in a map of them: the bundle that declares
 * it and its name, which the parser holds unique together. A name alone is
 * not: a host and a Worker inside it may each declare one, and the host's
 * process dials both (ADR-0089 §4).
 */
export const connectionKey = (from, name) => `${from}\u0000${name}`;

/**
 * The one socket path a (bundle, port) pair has in the directory a run keeps
 * its sockets in. Whatever serves it and whatever dials it use it. No two
 * pairs share one: a port's name holds no dot, so the last one ends the
 * bundle's.
 */
export function channelSocketPath(channelDir, bundle, portName) {
  if (typeof bundle !== "string" || bundle === "" || bundle.includes("/") || bundle.includes("\0")) {
    throw new Error(`bundle name ${JSON.stringify(bundle)} cannot name a channel socket`);
  }
  return `${channelDir}/${bundle}.${portName}.sock`;
}

/**
 * How an app_protocol label is dialled as a URL. A label not listed has no
 * URL form: a variable that needs its address says where in its text it
 * stands (`${CLOISTER_CONNECTION_ADDR_<connection>}`, ADR-0078 §5). One table,
 * so every placement writes an address for the same protocols.
 */
export const URL_SCHEMES = Object.freeze({ "art.http": "http", "art.http2": "http", "art.grpc": "http", "art.mcp-jsonrpc": "http" });

/** The URL of `authority`, a host and the port it is dialled on, for what speaks `appProtocol`, or "" where that has no URL form. */
export const urlOf = (appProtocol, authority) => (Object.hasOwn(URL_SCHEMES, appProtocol) ? `${URL_SCHEMES[appProtocol]}://${authority}` : "");

/**
 * Lower bundle `options.bundle`'s declared ports and outbound connections to
 * confinement/v1 §6 grants for the microvm placement (ADR-0070 §4), and with
 * them what each outbound connection is dialled at from inside the guest.
 *
 * Order is deterministic: the bundle's exposed ports (bind grants) in
 * declaration order, then its connections (connect grants) in declaration
 * order. `mode` is omitted on connect grants: the host-runtime plan parser
 * defaults it to "" (connect), which is the narrow grant.
 *
 * `dials` maps a connection (`connectionKey`) to the guest port its grant
 * presents (confinement/v1 §6: the workload connects to 127.0.0.1:<guestPort>)
 * and its app protocol. It is built in the same pass as the grants, from the
 * same number, so an address written into the workload's environment, or on
 * workerd's command line, cannot name a port no grant presents.
 *
 * The connections presented are the ones the bundle's process dials: its own,
 * and those of each Worker inside its workerd that leave it (`dialerOf`,
 * ADR-0089 §4). One process dials a port once, so when a host and a Worker
 * inside it both reach one, one grant presents it to both.
 *
 * Assumes `assertPortsAndConnections` has passed for the same inputs.
 *
 * @param {Array<{name, ports, executionMode}>} bundles normalized bundles
 * @param {Array} connections normalized connections
 * @param {{bundle: string, env: string, channelDir: string}} options
 * @returns {{grants: Array<{path: string, mode?: string, guestPort: number}>, dials: Map<string, {port: number, appProtocol: string}>}}
 */
export function lowerChannels(bundles, connections, options) {
  const dials = new Map();
  const grants = lowerGrants(bundles, connections, options, dials);
  return { grants, dials };
}

function lowerGrants(bundles, connections, options, dials) {
  const { bundle: name, env, channelDir } = options;
  const self = bundles.find((b) => b.name === name);
  const byName = new Map(bundles.map((b) => [b.name, b]));
  // An edge to a Worker inside this bundle's workerd is no channel: it is a
  // binding in its workerd config, and no grant presents it. An edge out of
  // it from a Worker inside is this bundle's process's (ADR-0089 §4).
  const outbound = placedConnections({ bundles, connections }).filter((c) => dialerOf(c, byName) === name);
  const ports = self?.ports ?? [];
  const exposed = ports.filter(isExposed);
  if (ports.length === 0 && outbound.length === 0) return [];

  const selfKind = placementFor(self, env);
  if (selfKind !== "microvm") {
    if (selfKind !== null) refuseNonMicrovm(`bundle "${name}"`, selfKind, env);
    throw new Error(
      `bundle "${name}" declares ports or connections but its executionMode is ` +
        `"${self.executionMode}": confinement/v1 §6 guestPort presentation is ` +
        `microVM-only (LLO), so a "process" bundle has no way to be handed the ` +
        `channel. Run it as "microvm" or remove the declarations.`,
    );
  }

  // A socket port has no guestPort to present. toml-to-cluster refuses a
  // microvm bundle that exposes one, and a connection from a microvm bundle
  // to one (ADR-0075 §11); the two refusals below stay as defense in depth,
  // so a plan never presents port 0.
  const grants = [];
  for (const p of exposed) {
    if (isSocketPort(p)) {
      throw new Error(`bundle "${name}" port "${p.name}" is a unix socket: confinement/v1 §6 presents a guest's TCP port, and has no grant for a socket inside the guest (ADR-0075 §11)`);
    }
    grants.push({ path: channelSocketPath(channelDir, name, p.name), mode: "bind", guestPort: p.port });
  }
  for (const c of outbound) {
    const where = connectionLabel(c, name);
    const target = c.targets.find((t) => t.env === env);
    if (!target) {
      throw new Error(
        `${where} declares no target for env "${env}" ` +
          `(declared: ${c.targets.map((t) => t.env).join(", ")})`,
      );
    }
    // The parser refuses this edge. Refused here too, by what it names,
    // rather than as an edge into a bundle called "".
    if (isServiceTarget(target)) {
      throw new Error(
        `${where} reaches ${serviceLabel(target.kubernetesService)}, which only a bundle ` +
          `placed ${MANIFEST_KINDS.join(" or ")} may dial (ADR-0069 §1, amendment of 2026-12-08)`,
      );
    }
    const tb = bundles.find((b) => b.name === target.bundle);
    const targetKind = placementFor(tb, env);
    if (targetKind !== "microvm" && !isBridged(selfKind, targetKind)) {
      // The other end would never bind the socket: any other placement is not
      // joined by this lowering (ADR-0070 §4).
      refuseCrossPlacement(c, name, "microvm", target.bundle, targetKind, env);
    }
    // A kubernetes target's socket is served by LLO's broker from the bundle's
    // connections document (cloister-55424e), so the grant is the same
    // connect grant a microvm peer gets.
    const port = tb.ports.find((p) => p.name === target.port);
    if (isSocketPort(port)) {
      throw new Error(`${where} reaches "${target.bundle}.${port.name}", a unix socket, which only compose carries (ADR-0075 §11)`);
    }
    // A grant is a function of the port it reaches, so a second connection
    // to that port, from a Worker inside this bundle's workerd, is presented
    // by the grant already written. The parser refuses two from one bundle.
    const path = channelSocketPath(channelDir, target.bundle, port.name);
    if (!grants.some((g) => g.path === path)) grants.push({ path, guestPort: port.port });
    dials.set(connectionKey(c.from, c.name), { guestPort: port.port, appProtocol: c.appProtocol, to: target.bundle });
  }

  // No auto-shift on a collision. An env row bound to the connection would be
  // told a moved port, but a workload may hold the declared number anywhere
  // else (an argument, a config file), and would dial the wrong channel.
  const byPort = new Map();
  for (const g of grants) {
    if (byPort.has(g.guestPort)) {
      throw new Error(
        `bundle "${name}": guestPort ${g.guestPort} is presented by two grants ` +
          `(${byPort.get(g.guestPort)} and ${g.path}). Ports are not shifted ` +
          `automatically: a workload may hold the declared number where no ` +
          `workload env reaches it, so a moved port would be dialled wrongly.`,
      );
    }
    byPort.set(g.guestPort, g.path);
  }
  for (const g of grants) {
    if (Buffer.byteLength(g.path) > MAX_UNIX_SOCKET_PATH) {
      throw new Error(
        `channel socket path is ${Buffer.byteLength(g.path)} bytes, over the ` +
          `${MAX_UNIX_SOCKET_PATH}-byte macOS sun_path limit: ${g.path} — use a shorter --channel-dir`,
      );
    }
  }
  return grants;
}

/** Printable ASCII with no `"` or `\`: the connections/v1 string alphabet. */
function connectionsStringProblem(v) {
  for (const ch of v) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code > 0x7e) return `contains a character outside printable ASCII (${JSON.stringify(ch)})`;
    if (ch === '"' || ch === "\\") return `contains ${JSON.stringify(ch)}`;
  }
  return null;
}

/**
 * Lower bundle `options.bundle`'s outbound connections to kubernetes-placed
 * bundles into `cloister/connections/v1` entries (cloister-55424e), the input
 * of LLO's connection broker. The broker listens on each entry's unix socket
 * and dials `127.0.0.1:<hostPort>`; `appProtocol` is always `art.tcp` because
 * it copies bytes and delivers no protocol.
 *
 * `options.hostPort(targetBundle, portName)` supplies the published host port
 * and is not called when there is no bridged connection.
 *
 * The connections are the ones the bundle's process dials: its own, and those
 * of each Worker inside its workerd that leave it (`dialerOf`, ADR-0089 §4).
 * An entry is named after its connection, and the broker listens on each
 * endpoint once, so two connections the process dials may share neither.
 *
 * @param {Array} bundles normalized bundles
 * @param {Array} connections normalized connections
 * @param {{bundle: string, env: string, channelDir: string, hostPort: Function}} options
 */
export function lowerBridgedConnections(bundles, connections, options) {
  const { bundle: name, env, channelDir, hostPort } = options;
  const self = bundles.find((b) => b.name === name);
  if (placementFor(self, env) !== "microvm") return [];
  const byName = new Map(bundles.map((b) => [b.name, b]));
  const entries = [];
  const names = new Map();
  const paths = new Map();
  for (const c of placedConnections({ bundles, connections }).filter((x) => dialerOf(x, byName) === name)) {
    const target = c.targets.find((t) => t.env === env);
    if (!target) continue;
    const tb = bundles.find((b) => b.name === target.bundle);
    if (!isBridged("microvm", placementFor(tb, env))) continue;
    const where = connectionLabel(c, name);
    const nameProblem = dnsLabelProblem(c.name);
    if (nameProblem) {
      throw new Error(`${where}: a bridged connection's name must be a DNS label (it names a broker entry) but it ${nameProblem}`);
    }
    const port = (tb.ports ?? []).find((p) => p.name === target.port);
    if (!port) throw new Error(`${where}: bundle "${target.bundle}" declares no port named "${target.port}"`);
    const path = channelSocketPath(channelDir, target.bundle, port.name);
    if (Buffer.byteLength(path) > MAX_UNIX_SOCKET_PATH) {
      throw new Error(
        `${where}: endpoint path is ${Buffer.byteLength(path)} bytes, over the ` +
          `${MAX_UNIX_SOCKET_PATH}-byte limit: ${path} — use a shorter --channel-dir`,
      );
    }
    const pathProblem = connectionsStringProblem(path);
    if (pathProblem) throw new Error(`${where}: endpoint path ${pathProblem}: ${JSON.stringify(path)}`);
    // The parser holds one bundle's connection names unique, and its edges.
    // Two bundles' meet here when they are a host and a Worker inside it,
    // whose process dials both.
    const broker = `"${name}"'s process dials both, and LLO's broker`;
    const named = names.get(c.name);
    if (named) {
      throw new Error(named.from === c.from
        ? `${where}: two bridged connections from "${c.from}" are named "${c.name}"`
        : `${where} and ${named.where} are both bridged: ${broker} names each entry once, after its connection. Rename one of them`);
    }
    const shared = paths.get(path);
    if (shared) {
      throw new Error(shared.from === c.from
        ? `${where}: two bridged connections from "${c.from}" share the endpoint path ${path}`
        : `${where} and ${shared.where} both reach "${target.bundle}.${port.name}" bridged: ${broker} listens on each ` +
          `endpoint once (${path}), and an entry is named after one connection. One connection of the process may reach it`);
    }
    const hp = hostPort(target.bundle, port.name);
    if (!Number.isInteger(hp) || hp < 1 || hp > 65535) {
      throw new Error(`${where}: host port for "${target.bundle}.${port.name}" must be an integer 1-65535 (got ${JSON.stringify(hp)})`);
    }
    names.set(c.name, { from: c.from, where });
    paths.set(path, { from: c.from, where });
    entries.push({
      name: c.name,
      appProtocol: "art.tcp",
      endpoint: { unix: path },
      target: { tcp: { host: "127.0.0.1", port: hp } },
    });
  }
  return entries;
}
