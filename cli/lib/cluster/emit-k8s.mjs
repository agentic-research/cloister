// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/emit-k8s.mjs — the forwarded `kubernetes` placement
// (ADR-0070 §2 + §4, cloister-991e65).
//
// Forwarded means forwarded. The operator's rendered manifest is the workload
// spec; cloister parses it ONLY to check the edges it declares (does a
// Service carry each declared port, by name, number and appProtocol?) and
// copies it byte-for-byte, but for one annotation in the gateway's
// (manifest-gateway.mjs). A manifest is one file or several: a placement
// row's `manifest` and the files its `extraManifests` lists are read as one,
// and each is copied (ADR-0070 §2, amendment of 2026-12-08). Everything else
// cloister adds is an overlay of its own objects, one namespace per bundle:
//
//   - the Namespace, unless the manifest declares it, which has the cluster
//     refuse a pod that asks for what is its node's (ADR-0078 §12);
//   - NetworkPolicies on what may call the bundle's pods: a default deny for
//     that namespace, which admits the bundle's own pods alone, and one that
//     admits each declared connection into it;
//   - a NetworkPolicy on what the bundle's pods may call: what its connections
//     name, unless it declares that it calls hosts outside the cluster
//     (ADR-0078 §10). k8s-policies.mjs holds what each one says;
//   - a ConfigMap of what the gateway serves, for the bundle that runs it
//     (ADR-0090 §4).
//
// Those on its callers are the `policy` strength of ADR-0070 §3: a reachable
// peer is refused unless an edge was declared. It holds only where the CNI
// enforces NetworkPolicy (kind >= v0.24 does), and only for a caller inside
// the cluster's network. So a bundle publishes a port outside it only where
// cluster.toml says it is reached from there (`servicesOf`,
// manifest-services.mjs), and no pod of one asks for what is its node's, its
// network among it (`holdManifests`, k8s-privileges.mjs, which holds what its
// containers keep of root's rights too, whether they hold a token for the
// cluster's API server, and what else a manifest holds, the rights that it gives a
// program there among it). It holds only while no other policy admits more, so the
// NetworkPolicies in the manifest are held to cluster.toml too, and so are those
// on what the pods may call (`holdCallers` and `holdCalls`,
// manifest-policies.mjs). Every edge into a port with
// `expose = "edge"`, or into one a microvm bundle dials, is "none"
// (`strengthsIn`, ADR-0070 §3, amendments of 2026-12-08, 2026-12-30 and
// 2026-12-31).
//
// No env vars are emitted here. The manifest carries each address itself,
// written by hand or by `cluster lower` (emit-workload.mjs), and the
// addresses it carries are held to the declared connections
// (checkAddresses): to a bundle, or to a Service cloister does not place
// (ADR-0069 §1, amendment of 2026-12-08). A cluster DNS name no connection
// declares fails the build. What the check could not read is reported as
// notes, each with a kind, and `--fail-on` refuses the kinds a caller names
// (addressNotes).
//
// A `knative` placement is CHECKED here (ADR-0070 §2–3, issue #311). Its
// strength is "none": the declared port and appProtocol are held to the
// Knative Service, and no policy is written on what may call it. Its manifest,
// which runs that Service and no other workload, is copied, the Namespace its
// Service names is written when the manifest does not declare it, and so is the
// policy on what its pods may call. So every bundle has a directory to apply.
//
// How the directories are run is written beside them, by k8s-run.mjs: the
// script that applies each one, the script that lists the bundles left on the
// cluster that have none, and a kind cluster they can be applied to.

import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { yamlStreamText } from "../yaml-text.mjs";

import { MANAGED_BY, POLICY_FILE, admits, assertLabelled, callsAny, defaultDeny, knativePods, mayCall } from "./k8s-policies.mjs";
import { driverVolumes, GUESTS_ONLY, holdManifests, levelOf, noClusterPriority, QUOTA_FILE } from "./k8s-privileges.mjs";
import { KNATIVE_CLUSTER_LOCAL, KNATIVE_SERVICE, KNATIVE_VISIBILITY_LABEL, KNATIVE_WORKLOADS, isClusterLocal } from "./knative-routes.mjs";
import { addressesIn, clusterService, configSources, startedPods, textsOf } from "./manifest-addresses.mjs";
import { GATEWAY_CONFIG_MAP_FILE, gatewayFiles, heldGateway } from "./manifest-gateway.mjs";
import { isObject, manifestObjects } from "./manifest-objects.mjs";
import { hostPorts, podImages, podTemplates } from "./manifest-pods.mjs";
import { holdCalls, holdCallers, namespacesCalled, refuseWritten } from "./manifest-policies.mjs";
import { statedNamespace } from "./manifest-scope.mjs";
import { SERVICE, publishedHostPort, servicesOf, wholeLabel } from "./manifest-services.mjs";
import { heldStart } from "./manifest-starts.mjs";
import { heldState } from "./manifest-state.mjs";
import { tokensIn } from "./manifest-tokens.mjs";
import { callsOutside, isApiServer } from "./outside.mjs";
import { needsRoot, rightsKept } from "./privileges.mjs";
import { imageRefProblem, parseImageRef } from "../oci-artifact.mjs";
import {
  bridgedConnections,
  checkableBundle,
  isBridged,
  isExposed,
  isServiceTarget,
  isSocketPort,
  placementFor,
  joinable,
  manifestFiles,
  normalizeConnections,
  placementManifests,
  placementName,
  portsFor,
  refuseCrossPlacement,
  serviceHost,
  serviceLabel,
} from "./connections.mjs";
import { dialerOf, placedConnections, runsGateway } from "./hosts.mjs";

const HEADER = Object.freeze(["Generated by `cloister cluster k8s` (ADR-0070 §4). Do not edit."]);

const NAMESPACE = Object.freeze({ group: "", kind: "Namespace" });

/** The port a Knative Service is reached on inside the cluster, whatever its container listens on. */
const KNATIVE_PORT = 80;
/** The port a Knative Service answers TLS on, where the cluster enables it. */
const KNATIVE_TLS_PORT = 443;
/** Schemes that mean the caller speaks TLS. */
const TLS_SCHEMES = Object.freeze(["https", "wss"]);

/**
 * Which Knative wire each blessed appProtocol label can run on. A Knative
 * Service serves HTTP on one port, and names that port `http1` (the default)
 * or `h2c`. A label mapped to `[]` is not HTTP and cannot be a Knative port at
 * all. A test holds this table to the blessed set, so a new label must be
 * placed here before it can be declared on a knative bundle. Vendor (`x-`)
 * labels are not in it: what they need is unknown, so they are not checked.
 */
export const KNATIVE_WIRES = Object.freeze({
  "art.http": ["http1"],
  "art.http2": ["h2c"],
  "art.grpc": ["h2c"],
  "art.mcp-jsonrpc": ["http1", "h2c"],
  "art.interlace-capnp": [],
  "art.capnp-uds": [],
  "art.tcp": [],
  "art.tls": [],
  "art.mysql": [],
  "art.postgres": [],
});

/**
 * Read and parse each file of a bundle's manifest, and return them in the
 * order they are applied.
 *
 * `kubectl apply -f <directory>` applies a directory file by file, in name
 * order, and refuses an object whose namespace does not exist yet. So a file
 * that declares a Namespace goes before the others. Apart from that the
 * order is the one `paths` has: the extra files as written, then `manifest`,
 * so what a workload reads is applied before the workload.
 *
 * A file that cannot be read is refused with the bundle that names it: with
 * several files to a bundle, a bare path does not say whose row to correct.
 *
 * @param {string} bundleName
 * @param {string[]} paths see `placementManifests`
 * @param {(path: string) => string} readManifest
 * @returns {Array<{path: string, label: string, text: string, objects: object[]}>}
 */
function readFiles(bundleName, paths, readManifest) {
  const files = paths.map((path) => {
    const label = `bundle "${bundleName}" manifest ${path}`;
    let text;
    try {
      text = readManifest(path);
    } catch (error) {
      throw new Error(`${label} cannot be read: ${error.message}`, { cause: error });
    }
    return { path, label, text, objects: manifestObjects(text, label) };
  });
  const declares = (file) => file.objects.some((obj) => isObject(obj, NAMESPACE));
  return [...files.filter(declares), ...files.filter((file) => !declares(file))];
}

/**
 * What `kubectl apply -f <directory>` reads in the directory: the files whose
 * names end in one of these, exactly, in name order. A file under any other
 * name is skipped, and nothing says so (`FileExtensions` and
 * `ExpandPathsToFileVisitors` in k8s.io/cli-runtime's `pkg/resource`, read at
 * v0.37.3; the order is Go's `filepath.Walk`). What is in the file is decoded
 * as YAML or JSON whichever its name says.
 */
export const KUBECTL_READS = Object.freeze([".json", ".yaml", ".yml"]);

/** `name`, or `name` with `.yaml` added when kubectl would skip a file called that in a directory. */
const readByKubectl = (name) => (KUBECTL_READS.some((suffix) => name.endsWith(suffix)) ? name : `${name}.yaml`);

/**
 * The name each file is copied under in its bundle's directory, in the order
 * given. One file keeps the name it always had. Several are numbered, so
 * that the order `kubectl apply` takes them in is the order they are in.
 *
 * The directory is cloister's, and it is written to be applied whole. So a
 * copy's name is one kubectl reads there: a file the operator calls
 * `rendered` or `web.yaml.out` is copied unchanged under a name that ends
 * `.yaml`, where its own name would have left it out of the apply.
 */
function copyNames(files) {
  if (files.length === 1) return [readByKubectl(`10-${basename(files[0].path)}`)];
  const width = String(files.length).length;
  return files.map((file, i) => readByKubectl(`10-${String(i + 1).padStart(width, "0")}-${basename(file.path)}`));
}

/** The ports of the kubernetes bundle `name` that microvm bundles dial, by name, of a cluster's bridged edges (`bridgedConnections`). */
const dialledPorts = (name, bridged) => new Set(bridged.filter((e) => e.to === name).map((e) => e.port));

/**
 * Check one kubernetes-placed bundle's manifest against its declarations, and
 * return what the overlay needs: whether it declares its own Namespace, and what
 * its Services say of the declared ports (`servicesOf`).
 *
 * @param {object} bundle
 * @param {ReturnType<typeof readFiles>} files the manifest, every file of it
 * @param {{dialled: Set<string>}} reach which of its ports microvm bundles dial, by name
 */
function inspectManifest(bundle, files, reach) {
  const ns = bundle.name;
  let declaresNamespace = false;
  for (const { label, objects } of files) for (const obj of objects) {
    const name = obj.metadata?.name ?? "<unnamed>";
    if (KNATIVE_WORKLOADS.some((id) => isObject(obj, id))) {
      // Never read as a core Service, and never fenced with policies written
      // for a different request path.
      throw new Error(
        `${label}: Knative ${obj.kind} "${name}" (${obj.apiVersion}) cannot be a "kubernetes" placement. ` +
          `Knative's own ingress and activator call its pods, so the NetworkPolicies this command writes ` +
          `would not say who does. Place bundle "${ns}" kind = "knative": its connections are checked ` +
          `and nothing is enforced (strength "none"). Or give it a Deployment and a core v1 Service.`,
      );
    }
    if (isObject(obj, NAMESPACE)) {
      if (name !== ns) {
        throw new Error(
          `${label}: declares Namespace "${name}", but bundle "${ns}" lives in namespace "${ns}" ` +
            `(one namespace per bundle, named after it)`,
        );
      }
      declaresNamespace = true;
      continue;
    }
    const objNs = statedNamespace(obj);
    if (objNs !== undefined && objNs !== ns) {
      throw new Error(
        `${label}: ${obj.kind} "${name}" is in namespace "${objNs}", but bundle "${ns}"'s ` +
          `objects must be in namespace "${ns}" or declare none`,
      );
    }
  }

  return { declaresNamespace, namespace: ns, ...servicesOf(bundle, files, reach) };
}

/**
 * Check one knative-placed bundle's manifest against its declarations. Nothing
 * is lowered for it: a knative placement has strength "none" (ADR-0070 §3), so
 * there is no policy to write and no namespace this command owns. Returns what
 * a peer dials, for the report, and the bundle's files with only its own
 * objects in them.
 *
 * @param {object} bundle
 * @param {ReturnType<typeof readFiles>} files the manifest, every file of it
 * @param {string} called what the bundle is called in this environment (`placementName`)
 */
export function inspectKnative(bundle, files, called) {
  const objects = files.flatMap((f) => f.objects);
  const label = wholeLabel(bundle.name, files);
  const all = objects.filter((obj) => isObject(obj, KNATIVE_SERVICE));
  // One Knative Service is the bundle's, whatever it is called. A file with
  // several is one export of a whole stack, shared by the bundles in it: the
  // bundle's Service is then the one called what the bundle is called in this
  // environment, and nothing is guessed.
  const services = all.length > 1 ? all.filter((obj) => obj.metadata?.name === called) : all;
  if (services.length !== 1) {
    const core = objects.some((obj) => isObject(obj, SERVICE));
    const names = all.map((obj) => JSON.stringify(obj.metadata?.name ?? "<unnamed>")).join(", ");
    throw new Error(
      `${label}: bundle "${bundle.name}" is placed "knative" and must declare exactly one Knative ` +
        `Service (serving.knative.dev; found ${all.length})` +
        (all.length === 0 && core ? `. It declares a core v1 Service: place it kind = "kubernetes"` : "") +
        (all.length > 1 ? `. With several in one manifest, the one named "${called}" is used, and ` +
          (services.length === 0 ? `none is (found: ${names}): say which is the bundle's in its placement, name = "<its name>"` : `more than one is (found: ${names})`) : ""),
    );
  }
  const svc = services[0];
  const name = svc.metadata?.name ?? "<unnamed>";
  const where = `${files.find((f) => f.objects.includes(svc)).label}: Knative Service "${name}"`;

  const containers = svc.spec?.template?.spec?.containers;
  const ports = (Array.isArray(containers) ? containers : []).flatMap((c) => (Array.isArray(c?.ports) ? c.ports : []));
  if (ports.length > 1) {
    throw new Error(`${where} declares ${ports.length} container ports; a Knative Service serves exactly one`);
  }
  const portName = ports[0]?.name ?? "";
  if (!["", "http1", "h2c"].includes(portName)) {
    throw new Error(`${where} names its container port ${JSON.stringify(portName)}; Knative reads only "http1" or "h2c" there`);
  }
  const wire = portName === "h2c" ? "h2c" : "http1";

  const exposed = bundle.ports.filter(isExposed);
  if (exposed.length > 1) {
    throw new Error(
      `${where}: bundle "${bundle.name}" declares ${exposed.length} exposed ports ` +
        `(${exposed.map((p) => p.name).join(", ")}); a Knative Service serves exactly one`,
    );
  }
  // Whether it can be reached from outside the cluster is Knative's own route
  // visibility, which the Service states with a label. `expose` says which is
  // meant, and the manifest must agree (ADR-0070 §2 amendment).
  const local = isClusterLocal(svc);
  if (exposed.length === 0 && !local) {
    throw new Error(
      `${where} is not labelled ${KNATIVE_VISIBILITY_LABEL}: ${KNATIVE_CLUSTER_LOCAL}, so Knative gives it a route from outside the cluster, ` +
        `and bundle "${bundle.name}" exposes no port. Add the label to its metadata.labels, or declare the port, with expose = "edge" if that is intended`,
    );
  }
  for (const p of exposed) {
    const port = `${where}: port "${p.name}"`;
    if (p.expose === "edge" && local) {
      throw new Error(
        `${port} has expose = "edge", but the Service is labelled ${KNATIVE_VISIBILITY_LABEL}: ${KNATIVE_CLUSTER_LOCAL}, ` +
          `so it has no route from outside the cluster. Remove the label, or use expose = "cluster"`,
      );
    }
    if (p.expose !== "edge" && !local) {
      throw new Error(
        `${port} has expose = "${p.expose}", but the Service is not labelled ` +
          `${KNATIVE_VISIBILITY_LABEL}: ${KNATIVE_CLUSTER_LOCAL}. Without it Knative gives the Service a route from ` +
          `outside the cluster. Add the label to its metadata.labels, or use expose = "edge" if that is intended`,
      );
    }
    if (p.port !== KNATIVE_PORT) {
      const container = typeof ports[0]?.containerPort === "number" ? ` (its container port ${ports[0].containerPort} is not what a peer dials)` : "";
      throw new Error(
        `${port} is dialled on ${p.port} in cluster.toml, but a Knative Service is reached on ` +
          `port ${KNATIVE_PORT} inside the cluster${container}. Add a [[bundles.placements.ports]] row ` +
          `to this placement with name = "${p.name}" and port = ${KNATIVE_PORT}: the bundle's port stays what the workload listens on`,
      );
    }
    // With the dialled number set apart, the bundle's own port is what the
    // container listens on, and the manifest must agree when it says.
    const listens = p.listen ?? p.port;
    if (listens !== p.port && typeof ports[0]?.containerPort === "number" && ports[0].containerPort !== listens) {
      throw new Error(
        `${port} listens on ${listens} in cluster.toml, but the Service's container port is ${ports[0].containerPort}`,
      );
    }
    if (Object.hasOwn(KNATIVE_WIRES, p.appProtocol)) {
      const wires = KNATIVE_WIRES[p.appProtocol];
      if (wires.length === 0) {
        throw new Error(`${port} has appProtocol "${p.appProtocol}", which is not HTTP; a Knative Service serves HTTP only`);
      }
      if (!wires.includes(wire)) {
        throw new Error(
          `${port} has appProtocol "${p.appProtocol}", which needs the container port named ` +
            `${wires.map((w) => `"${w}"`).join(" or ")}, but the Service serves ${wire}` +
            (portName === "" ? " (an unnamed container port is http1)" : ""),
        );
      }
    }
  }
  const namespace = typeof svc.metadata?.namespace === "string" ? svc.metadata.namespace : "";
  // The other Knative Services in a shared file are other bundles: their
  // containers are not this bundle's, so their strings are not read as its own.
  const own = files.map((f) => ({ ...f, objects: f.objects.filter((obj) => obj === svc || !isObject(obj, KNATIVE_SERVICE)) }));
  // The bundle is its Service's pods: its policy selects them alone, since their
  // namespace may hold what is no bundle's (`mayCall`, k8s-policies.mjs).
  for (const f of own) for (const obj of f.objects) {
    if (obj === svc || podTemplates([obj]).length === 0) continue;
    throw new Error(
      `${f.label}: ${obj.kind} ${JSON.stringify(obj.metadata?.name ?? "<unnamed>")} runs pods, and those of a bundle placed "knative" are its ` +
        `Knative Service's alone: no policy would hold what others call, and no bundle would admit them (ADR-0070 §4). Make it a bundle ` +
        `of its own, placed "kubernetes", in a manifest that the placement of "${bundle.name}" does not name, and declare what it calls`,
    );
  }
  return { service: name, namespace, wire, port: KNATIVE_PORT, files: own };
}

/**
 * The references one address makes (`reference` is all but the connections):
 * one for each bundle that declares a connection it reaches, in the order
 * they are declared. A connection is named by its bundle and its name, and a
 * host and a Worker inside it may each declare one of a name (ADR-0089 §4),
 * so a reference names the connections of one bundle: the source's own, or,
 * with `worker`, those of a Worker inside it.
 */
function referencesOf(reference, reached) {
  const by = new Map();
  for (const e of reached) by.set(e.from, [...(by.get(e.from) ?? []), e.name]);
  return [...by].map(([from, names]) => ({
    ...reference,
    connections: names,
    ...(from === reference.bundle ? {} : { worker: from }),
  }));
}

/**
 * Hold the addresses each handled bundle's containers are told to dial to the
 * declared connections (ADR-0070 §2, issue #311).
 *
 * An address is resolved to a bundle only by exact match on that bundle's
 * Service name and namespace: the cluster DNS name, with or without
 * `.cluster.local`, anywhere in a value, and a name under it (a pod of the
 * Service, a port's SRV record); `<service>.<namespace>` or the bare
 * `<service>` (same namespace only) where the value puts it in host position.
 *
 * - An address that resolves to another handled bundle needs a declared
 *   connection to it in this env, and its port, when stated, must be one a
 *   declared connection reaches. Otherwise the build fails by name: this is a
 *   manifest that dials something `cluster.toml` does not say it dials.
 * - An address of a kubernetes bundle names one of its Services, and that one
 *   presents the port of a declared connection. Otherwise the build fails: the
 *   bundle's policies admit the caller where another of its Services leads.
 * - A cluster DNS name in a kubernetes bundle's namespace that is no Service of
 *   that bundle's fails the build too. The namespace is the bundle's own, and
 *   its manifest, every file of it, holds each Service there, so no object this
 *   run applies answers at that name.
 * - A name that resolves to a Service cloister does not place, which a
 *   connection from the source declares (`kubernetesService`), names that
 *   connection, and its port, when stated, must be the declared one. A short
 *   name counts in host position, as it does for a bundle.
 * - Any other cluster DNS name fails the build. It is in the cluster by its
 *   form, and nothing declares it: a typo, or a Service the declaration
 *   leaves out, and the message says what to declare (ADR-0070, amendment of
 *   2026-12-08). A short name that matches nothing may be a public host, and
 *   is not read as anything.
 * - A declared connection no value names is reported, not refused: the
 *   address may come from a ConfigMap or Secret no manifest read here holds
 *   (those references are returned in `unread`) or from a file.
 *   `--fail-on unknown` refuses both.
 *
 * A ConfigMap or Secret reference is resolved among every file this run
 * reads, in the pod's own namespace, which is where the cluster looks. A
 * placement names the files of its manifest, so one kept in a file of its
 * own is read when the row lists that file (`extraManifests`).
 *
 * @param {Array<{name, services, namespace, files, ports, knative?}>} nodes
 *   `files` is the bundle's manifest, every file of it (`readFiles`), and
 *   `services` its Services, as `servicesOf` gives them
 * @param {Array<{name, from, dialer, to, port}>} edges this env's handled
 *   connections. `from` declares one, and `dialer` is the bundle whose
 *   containers dial it: `from`, or the host of a Worker inside one (`dialerOf`)
 * @param {Array<{name, from, dialer, service: {name, namespace, port}}>} serviceEdges
 *   this env's connections to a Service cloister does not place
 * @returns {{references: Array, unreferenced: Array, unread: Array, pods: Map<string, Array>,
 *            reaches: (bundle: string, address: object) => Array<{from: string, name: string}>,
 *            dialled: (from: string, name: string) => {host: string, number: number}}}
 *   `pods` is what each node's files run (`startedPods`), each with the objects of
 *   its file. `reaches` gives the declared connections that an address
 *   (`addressesIn`) reaches from a pod of `bundle`. `dialled` gives where
 *   connection `name` of bundle `from`, one of those, is dialled: the cluster DNS
 *   name of a Service that presents its port, and the number a peer dials there
 */
function checkAddresses(nodes, edges, serviceEdges, env) {
  const references = [];
  const unread = [];
  const seen = new Set();
  const pods = new Map(nodes.map(({ name }) => [name, []]));
  // Where each bundle's manifest is applied: a kubernetes bundle in the
  // namespace named after it, a knative one in the namespace its Service
  // states. With none stated it is kubectl's current namespace, which nothing
  // here knows: a symbol stands for it, and equals only itself.
  const appliedIn = new Map(nodes.map((n) => [n.name, n.namespace !== "" ? n.namespace : Symbol(n.name)]));
  const sources = nodes.flatMap((n) => n.files.flatMap((f) => configSources(f.objects, appliedIn.get(n.name), f.path)));
  const portOf = (edge) => nodes.find((n) => n.name === edge.to).ports.find((p) => p.name === edge.port)?.port;
  /**
   * What `address`, given to a pod of `source`, reaches: the declared
   * connections (`edges`), and what a reference says it is (`target`). Or why it
   * may not be given there (`problem`, which follows the address in a sentence).
   * Or null, where it is the source's own, or names nothing that is read as an
   * address of this cluster.
   */
  const reachedBy = (source, address) => {
    const named = clusterService(address.host);
    const wanted = named ?? (address.hostPosition ? shortName(source, address.host) : null);
    if (!wanted) return null;
    const targets = nodes.filter((n) => n.namespace === wanted.namespace && n.services.some((s) => s.name === wanted.service));
    if (targets.length > 1) {
      return { problem: `, which is the Service of more than one bundle (${targets.map((t) => `"${t.name}"`).join(", ")})` };
    }
    const target = targets[0];
    if (target?.name === source.name) return null;
    if (!target) {
      const owner = named ? nodes.find((n) => !n.knative && n.namespace === named.namespace) : undefined;
      if (owner) {
        const held = owner.services.map((s) => `"${s.name}"`);
        return {
          problem: `. Namespace "${named.namespace}" is bundle "${owner.name}"'s own, and ` +
            (held.length === 0
              ? `it holds no Service: "${owner.name}" exposes no port`
              : held.length === 1 ? `the one Service in it is ${held[0]}` : `the Services in it are ${held.join(" and ")}`) +
            `. A kubernetes bundle is reached only through a Service of its manifest (one namespace per bundle). ` +
            `Correct the name, or make what it names a bundle of its own`,
        };
      }
      // A Service cloister does not place, which a connection from this
      // source declares (ADR-0069 §1, amendment of 2026-12-08).
      const declared = serviceEdges.filter((e) => e.dialer === source.name && e.service.name === wanted.service && e.service.namespace === wanted.namespace);
      if (declared.length > 0) {
        const those = address.port === null ? declared : declared.filter((e) => e.service.port === address.port);
        if (those.length > 0) return { edges: those, target: { to: null, service: { name: wanted.service, namespace: wanted.namespace } } };
        return {
          problem: ` (${serviceLabel(declared[0].service)}), but the declared ` +
            `${declared.map((e) => `connection "${e.name}" reaches port ${e.service.port}`).join(" and ")}`,
        };
      }
      // A cluster DNS name is in the cluster by its form, and nothing
      // declares it. A short name that matches nothing may be a public
      // host, and is not read as anything.
      if (!named) return null;
      return {
        problem: `, which is no bundle placed here, and cluster.toml declares no connection from "${source.name}" ` +
          `to it for env "${env}". If it is a Service cloister does not place, declare one, with a target for env ` +
          `"${env}" of kubernetesService = { name = "${named.service}", namespace = "${named.namespace}", ` +
          `port = ${address.port ?? "<the port it dials>"} } (ADR-0069 §1, amendment of 2026-12-08)`,
      };
    }
    const declared = edges.filter((e) => e.dialer === source.name && e.to === target.name);
    if (declared.length === 0) {
      return {
        problem: ` (bundle "${target.name}"), but cluster.toml declares no connection from ` +
          `"${source.name}" to "${target.name}" for env "${env}"`,
      };
    }
    // Each Service of a bundle may present other ports of it than the next.
    const { name: service, lacks } = target.services.find((s) => s.name === wanted.service);
    const there = declared.filter((e) => !lacks.has(e.port));
    if (there.length === 0) {
      const elsewhere = (port) => target.services.filter((s) => !s.lacks.has(port)).map((s) => `"${s.name}"`).join(" or ");
      return {
        problem: `, which is Service "${service}" of bundle "${target.name}", and no declared connection reaches a port it presents: ` +
          declared.map((e) => `connection "${e.name}" reaches port "${e.port}", which Service ${elsewhere(e.port)} presents, and Service "${service}" ${lacks.get(e.port)}`).join("; "),
      };
    }
    const those = address.port === null ? there : there.filter((e) => portOf(e) === address.port);
    if (those.length > 0) return { edges: those, target: { to: target.name } };
    // A Knative Service is dialled on 80. It also answers on 443, over
    // TLS, where the cluster's Knative has internal encryption turned on.
    // So an https address to it names the same Service and the same
    // connection. Whether 443 answers is a setting of the cluster, which
    // no manifest shows: it is accepted, and said, never assumed to work.
    if (target.knative === true && TLS_SCHEMES.includes(address.scheme) && address.port === KNATIVE_TLS_PORT) {
      return { edges: there, target: { to: target.name, overTls: true } };
    }
    return {
      problem: ` (bundle "${target.name}"), but the declared ` +
        `${there.map((e) => `connection "${e.name}" reaches port ${portOf(e)}`).join(" and ")}`,
    };
  };
  // Each file is read by itself, so a message names the file a container is in.
  for (const { source, file } of nodes.flatMap((n) => n.files.map((f) => ({ source: n, file: f })))) {
    const run = startedPods(file.objects, { namespace: appliedIn.get(source.name), sources });
    pods.get(source.name).push(...run.map((pod) => ({ ...pod, objects: file.objects })));
    const containers = run.flatMap((pod) => pod.containers);
    unread.push(...containers.flatMap((c) => c.unread.map((u) => ({ bundle: source.name, ...u }))));
    for (const { container, text: { where, value } } of containers.flatMap((c) => textsOf(c).map((one) => ({ container: c.name, text: one })))) {
      for (const address of addressesIn(value)) {
        const found = reachedBy(source, address);
        if (found === null) continue;
        const shown = `${address.host}${address.port === null ? "" : `:${address.port}`}`;
        if (found.problem) throw new Error(`${file.label}: container ${JSON.stringify(container)} ${where} names ${shown}${found.problem}`);
        const key = [source.name, container, where, shown].join("\u0000");
        if (!seen.has(key)) references.push(...referencesOf({ bundle: source.name, container, where, address: shown, ...found.target }, found.edges));
        seen.add(key);
      }
    }
  }
  const named = new Set(references.flatMap((r) => r.connections.map((c) => `${r.worker ?? r.bundle}\u0000${c}`)));
  const unreferenced = [
    ...edges.filter((e) => !named.has(`${e.from}\u0000${e.name}`)).map((e) => ({ name: e.name, from: e.from, to: e.to })),
    ...serviceEdges.filter((e) => !named.has(`${e.from}\u0000${e.name}`)).map((e) => ({ name: e.name, from: e.from, to: null, service: e.service })),
  ];
  return {
    references, unreferenced, unread, pods,
    reaches: (bundle, address) => reachedBy(nodes.find((n) => n.name === bundle), address)?.edges ?? [],
    dialled: (from, name) => {
      const { service, to, port } = [...edges, ...serviceEdges].find((e) => e.from === from && e.name === name);
      if (service !== undefined) return { host: serviceHost(service), number: service.port };
      const { services, namespace } = nodes.find((n) => n.name === to);
      return { host: serviceHost({ name: services.find((s) => !s.lacks.has(port)).name, namespace }), number: portOf({ to, port }) };
    },
  };
}

/** `<service>.<namespace>`, or a bare `<service>` in the source's own namespace; else null. */
function shortName(source, host) {
  const labels = host.split(".");
  if (labels.length === 2) return { service: labels[0], namespace: labels[1] };
  if (labels.length === 1 && source.namespace !== "") return { service: host, namespace: source.namespace };
  return null;
}

function namespaceObject(ns, labels = {}) {
  return { apiVersion: "v1", kind: "Namespace", metadata: { name: ns, labels: { ...MANAGED_BY, ...labels } } };
}

/** The objects of one file this command writes, read back as written (`yamlStreamText`). */
function yamlDocs(objects) {
  return yamlStreamText(HEADER, objects, "a file `cloister cluster k8s` writes");
}

/** The placement kinds this command handles: one it lowers, one it checks. */
const HANDLED = Object.freeze(["kubernetes", "knative"]);

/**
 * Lower every kubernetes-placed bundle for `env`, and check every
 * knative-placed one.
 *
 * @param {object} opts
 * @param {object} opts.cluster the parsed cluster.toml, whose name is a label on each policy
 * @param {object} [opts.lock] the parsed cluster.lock.toml, which pins what a bundle runs
 * @param {string} opts.env
 * @param {(path: string) => string} opts.readManifest reads a cluster-dir-relative path
 * @param {{gateway: string, gatewayConfig: string, digest: string}} [opts.served] what the
 *   gateway serves, where its bundle is placed "kubernetes" in `env`: the texts of its two
 *   files and their digest (`servedGateway`, generate.mjs)
 * @returns {{files: Array<{path: string, content: string}>, applies: Array, checked: Array,
 *            references: Array, unreferenced: Array, unread: Array, startNotes: Array<{kind: "unknown" | "evidenced", text: string, more: string}>,
 *            edgePorts: Parameters<typeof import("./manifest-policies.mjs").edgeNotes>[0],
 *            published: Array<{bundle: string, port: string, hostPort: number}>, images: Array,
 *            drivers: Parameters<typeof import("./k8s-privileges.mjs").driverNotes>[0]}}
 *   `files` is deterministic: kubernetes bundles in declaration order, files
 *   `<bundle>/00-namespace.yaml` (when needed), `<bundle>/10-<manifest
 *   basename>`, `<bundle>/20-networkpolicy.yaml`,
 *   `<bundle>/20-resourcequota.yaml`. A bundle whose manifest is
 *   several files has each copied, numbered in the order they are applied,
 *   and every copy has a name kubectl reads in a directory (`copyNames`). A
 *   knative bundle gets the same files but the quota, and its policy is on what
 *   its pods may call alone. The gateway's bundle has what it serves too, in a
 *   file of its own before the copy of its workload, which says which that is
 *   (`heldGateway`, manifest-gateway.mjs).
 *   `applies` says which namespace each directory is applied in. `checked`
 *   lists each knative bundle with what a peer dials and the connections into
 *   and out of it. `references`, `unreferenced` and
 *   `unread` are what the containers' own strings say about the graph, and
 *   what of it could not be read (see checkAddresses; `addressNotes` turns
 *   them into the notes `cluster k8s` prints). `startNotes` says what of a
 *   manifest's start of its bundle, and of the state it gives it, could not be held
 *   to cluster.toml, and what it withholds (`heldStart`, manifest-starts.mjs, and
 *   `heldState`, manifest-state.mjs). `edgePorts` is each port
 *   with `expose = "edge"`, but for one a microvm bundle dials, with the callers
 *   its bundle's manifest admits to it (`edgeNotes`, manifest-policies.mjs), and
 *   `published` each node port that a Service states for such a port. `images`
 *   is every image a container runs or a pod has as a volume, for `--locked`.
 *   `drivers` is each volume that a driver of the cluster's makes of what the
 *   manifest says to it (`driverNotes`, k8s-privileges.mjs).
 */
export function lowerK8s({ cluster: parsed, lock = {}, env, readManifest, served }) {
  const cluster = parsed.metadata.name;
  assertLabelled({ cluster, env });
  const declared = parsed.bundles.map(checkableBundle);
  const all = normalizeConnections(parsed.connections ?? []);
  // An edge inside one host is a binding in that host's workerd config: it
  // has no address in a manifest, and no policy admits it (ADR-0089 §4).
  const connections = placedConnections({ bundles: declared, connections: all });
  // Every check below is about what a PEER dials. A port's number here is the
  // one dialled in this env, which a placement row may set apart from the
  // number the workload listens on (ADR-0074 §7); `listen` keeps the latter.
  const bundles = declared.map((b) => ({ ...b, ports: portsFor(b, env) }));
  const placed = bundles.filter((b) => placementFor(b, env) === "kubernetes");
  const knative = bundles.filter((b) => placementFor(b, env) === "knative");

  // Edges that touch a bundle this command handles: both ends must have the
  // same kind here. An edge into or out of another placement is legal in the
  // graph and refused by every emitter until something joins the two.
  const edges = [];
  // Edges from a microvm bundle, each through the node port of the kubernetes
  // bundle it reaches (cloister-55424e): no pod of the cluster dials one.
  const bridged = [];
  // Edges to a Service cloister does not place: nothing is written for them,
  // and what the caller's containers dial is held to them (checkAddresses).
  const serviceEdges = [];
  const byName = new Map(declared.map((b) => [b.name, b]));
  for (const c of connections) {
    // The bundle whose pods dial: the one that declares the connection, or
    // the host of a Worker inside one (ADR-0089 §4, "Ends in two hosts"). Its
    // placement is the edge's, its pods are the ones a policy admits, and its
    // containers name the address. What names the edge stays the
    // declaration's: `c.from` and `c.name`.
    const dialer = dialerOf(c, byName);
    const fromKind = placementFor(bundles.find((b) => b.name === dialer), env);
    const target = c.targets.find((t) => t.env === env);
    if (!target) {
      if (HANDLED.includes(fromKind)) {
        throw new Error(
          `connection "${c.name}" (from "${c.from}") declares no target for env "${env}" ` +
            `(declared: ${c.targets.map((t) => t.env).join(", ")})`,
        );
      }
      continue;
    }
    if (isServiceTarget(target)) {
      // The parser refuses this from any other placement; refused here too,
      // by what it names, rather than as an edge into a bundle called "".
      if (!HANDLED.includes(fromKind)) {
        throw new Error(
          `connection "${c.name}" (from "${c.from}") env "${env}" reaches ${serviceLabel(target.kubernetesService)}, which only ` +
            `a bundle placed ${HANDLED.join(" or ")} may dial (ADR-0069 §1, amendment of 2026-12-08)`,
        );
      }
      serviceEdges.push({ name: c.name, from: c.from, dialer, service: target.kubernetesService });
      continue;
    }
    const toKind = placementFor(bundles.find((b) => b.name === target.bundle), env);
    if (!HANDLED.includes(fromKind) && !HANDLED.includes(toKind)) continue;
    const edge = { name: c.name, from: c.from, dialer, to: target.bundle, port: target.port };
    if (isBridged(fromKind, toKind)) {
      bridged.push(edge);
      continue;
    }
    // kubernetes and knative share a cluster network, so an edge between
    // them is lowered here: a knative caller is admitted by the kubernetes
    // target's policy, and a kubernetes caller reaches a knative target that
    // has none (ADR-0070 §2 amendment).
    if (!joinable(fromKind, toKind)) refuseCrossPlacement(c, dialer, fromKind, target.bundle, toKind, env);
    edges.push(edge);
  }

  // Each bundle's manifest: every file its placement row names, read and
  // parsed once, in the order they are applied.
  const manifests = new Map();
  for (const b of [...placed, ...knative]) {
    manifests.set(b.name, readFiles(b.name, manifestFiles(b, env, "cloister cluster k8s"), readManifest));
  }

  const ownFiles = new Map();
  const checked = knative.map((b) => {
    const { files: own, ...found } = inspectKnative(b, manifests.get(b.name), placementName(b, env));
    ownFiles.set(b.name, own);
    return {
      bundle: b.name,
      ...found,
      connectionsIn: edges.filter((e) => e.to === b.name).map((e) => ({ name: e.name, from: e.from })),
      // A Worker inside this bundle dials from its pods, and is named as `worker`.
      connectionsOut: edges.filter((e) => e.dialer === b.name).map((e) => ({ name: e.name, to: e.to, ...(e.from === b.name ? {} : { worker: e.from }) })),
    };
  });

  // A knative bundle's Service is that bundle's: an edge to it is declared to
  // the bundle, which is what holds its port and protocol. The parser refuses
  // a kubernetes bundle's namespace; a knative one's is read from its manifest.
  for (const e of serviceEdges) {
    const owner = checked.find((k) => k.service === e.service.name && k.namespace === e.service.namespace);
    if (owner) {
      throw new Error(
        `connection "${e.name}" (from "${e.from}") env "${env}" reaches ${serviceLabel(e.service)}, which is the Knative ` +
          `Service of bundle "${owner.bundle}". Target bundle "${owner.bundle}" and its port`,
      );
    }
  }

  const inspected = new Map();
  for (const b of placed) {
    inspected.set(b.name, { name: b.name, ...inspectManifest(b, manifests.get(b.name), { dialled: dialledPorts(b.name, bridged) }) });
  }

  for (const b of placed) refuseWritten(manifests.get(b.name), { bundle: b.name, kind: "kubernetes" });
  for (const b of knative) refuseWritten(manifests.get(b.name), { bundle: b.name, kind: "knative" });

  // A kubernetes bundle's namespace is its own: `inspectManifest` keeps its
  // manifest inside it, and this keeps every other bundle's out. So what runs
  // in that namespace, what answers there and what its pods read there is
  // that one manifest, which the address check relies on (checkAddresses).
  // The policies written there are for that bundle's pods: the default-deny
  // one selects every pod in the namespace, so a Knative Service placed in it
  // would be cut off from Knative's ingress and activator, the path each
  // request to it takes.
  for (const b of knative) {
    for (const { label, objects } of manifests.get(b.name)) for (const obj of objects) {
      const declares = isObject(obj, NAMESPACE);
      const ns = declares ? obj.metadata?.name : statedNamespace(obj);
      if (typeof ns !== "string" || !inspected.has(ns)) continue;
      const own = `kubernetes bundle "${ns}"'s own (one namespace per bundle, named after it)`;
      if (declares) throw new Error(`${label}: declares Namespace "${ns}", which is ${own}. Only that bundle's manifest declares it`);
      const name = obj.metadata?.name ?? "<unnamed>";
      if (isObject(obj, KNATIVE_SERVICE)) {
        throw new Error(
          `${label}: Knative Service "${name}" is in namespace "${ns}", which is ${own}. The default-deny ` +
            `NetworkPolicy written there selects every pod in the namespace, and refuses Knative's ingress and ` +
            `activator, which call this Service's pods. Give the Service another namespace`,
        );
      }
      throw new Error(
        `${label}: ${obj.kind} "${name}" is in namespace "${ns}", which is ${own}. Only that bundle's manifest puts ` +
          `objects there: the policies written there are for its pods, and its pods read their ConfigMaps and ` +
          `Secrets there. Give the object another namespace, or move it to that bundle's manifest`,
      );
    }
  }

  // What a knative bundle's directory applies, and where. The directory is
  // applied in the namespace the bundle's Service states (`kubectl apply -n`),
  // or in none when it states none, and kubectl refuses a namespaced object
  // there that states another: "the namespace from the provided object ...
  // does not match" (`RequireNamespace`, k8s.io/cli-runtime pkg/resource, read
  // at v0.37.3). So each object of the bundle's states that namespace or none,
  // as each of a kubernetes bundle's states its own (`inspectManifest`). One
  // that is the whole cluster's is refused, whatever it states, but for the
  // Namespace that the Service states (`holdManifests`).
  //
  // A file several bundles name is copied into each of their directories, and
  // each directory is applied whole. So another Knative Service in a knative
  // bundle's files is created from its directory too. It must be the Service
  // of another knative bundle, exactly as that bundle's manifest defines it,
  // so that what is created is what that bundle's checks read. And it must
  // land where that bundle's directory puts it: a directory applied in a
  // namespace would put a Service that states none there, while the Service's
  // own directory, applied in none, puts it in kubectl's current namespace.
  const serviceOf = (bundle) => ownFiles.get(bundle).flatMap((f) => f.objects).find((obj) => isObject(obj, KNATIVE_SERVICE));
  for (const k of checked) {
    const own = new Set(ownFiles.get(k.bundle).flatMap((f) => f.objects));
    for (const { label, objects } of manifests.get(k.bundle)) for (const obj of objects) {
      const stated = statedNamespace(obj);
      const name = JSON.stringify(obj.metadata?.name ?? "<unnamed>");
      if (own.has(obj) || !isObject(obj, KNATIVE_SERVICE)) {
        if (k.namespace === "" || stated === undefined || stated === k.namespace) continue;
        throw new Error(
          `${label}: ${obj.kind} ${name} is in namespace ${JSON.stringify(stated)}, but bundle "${k.bundle}"'s directory ` +
            `is applied in namespace "${k.namespace}", the one its Knative Service states (kubectl apply -n ${k.namespace}), ` +
            `and kubectl refuses a namespaced object there that states another. Put it in namespace "${k.namespace}" or ` +
            `state none, or move it to a file this bundle's placement does not name`,
        );
      }
      const owner = checked.find((o) => o.bundle !== k.bundle && isDeepStrictEqual(serviceOf(o.bundle), obj));
      if (!owner) {
        throw new Error(
          `${label}: Knative Service ${name} is not bundle "${k.bundle}"'s, and it is no other bundle's placed "knative" ` +
            `in env "${env}" as that bundle's manifest defines it. Bundle "${k.bundle}"'s directory copies this file, so ` +
            `it would create a Service that nothing cloister checks describes. Name this file from the placement of the ` +
            `bundle whose Service it is, in place of any other definition of it, or remove the Service from the file`,
        );
      }
      if (k.namespace !== "" && stated !== k.namespace) {
        throw new Error(
          `${label}: Knative Service ${name} is bundle "${owner.bundle}"'s, and bundle "${k.bundle}"'s directory copies ` +
            `this file too. That directory is applied in namespace "${k.namespace}" (kubectl apply -n ${k.namespace}), ` +
            (stated === undefined
              ? `where it would create the Service, which states no namespace, as well as in kubectl's current namespace, ` +
                `where bundle "${owner.bundle}"'s directory puts it`
              : `and kubectl refuses an object there that states namespace ${JSON.stringify(stated)}`) +
            `. Give the two Services one namespace, or keep each in a file only its own bundle's placement names`,
        );
      }
    }
  }

  const node = (b, info) => ({
    name: b.name, services: info.services, namespace: info.namespace, ports: b.ports,
    files: ownFiles.get(b.name) ?? manifests.get(b.name),
  });
  const found = checkAddresses(
    [
      ...placed.map((b) => node(b, inspected.get(b.name))),
      ...knative.map((b) => {
        const { service, namespace } = checked.find((k) => k.bundle === b.name);
        return { ...node(b, { services: [{ name: service, lacks: new Map() }], namespace }), knative: true };
      }),
    ],
    edges,
    serviceEdges,
    env,
  );

  /**
   * The pods that dial edge `e`: every pod of a kubernetes bundle's namespace,
   * which is its own, whether or not a Service selects it, or a knative
   * bundle's by the label Knative puts on every pod of the Service, in the
   * namespace its manifest states. A Worker inside a host is dialled from by
   * its host's pods.
   */
  const podsDialling = (e) => {
    const own = inspected.get(e.dialer);
    if (own) return { namespace: own.name, labels: {} };
    const { service, namespace } = checked.find((k) => k.bundle === e.dialer);
    if (namespace === "") {
      throw new Error(
        `connection "${e.name}" (from "${e.from}") env "${env}": Knative Service "${service}" states no ` +
          `metadata.namespace, so no NetworkPolicy can name where its pods run. Set it, so "${e.to}" can admit them`,
      );
    }
    return { namespace, labels: knativePods(service) };
  };

  /** Each connection into kubernetes bundle `info.name`: the pods that dial it, or null for none, and the port it reaches, with which ports of the bundle's pods that is. */
  const callersOf = (info) => {
    const into = (list, source) => list.filter((e) => e.to === info.name)
      .map((e) => ({ name: e.name, from: e.from, source: source(e), port: e.port, ports: info.podPorts.get(e.port) }));
    return [...into(edges, podsDialling), ...into(bridged, () => null)];
  };

  // Who a kubernetes bundle's own manifest lets call it, held to what cluster.toml
  // declares: its connections, and its ports that are reached from outside them.
  // A port a microvm bundle dials admits every source (`admits`).
  const edgePorts = [];
  for (const b of placed) {
    const info = inspected.get(b.name);
    const dialled = dialledPorts(b.name, bridged);
    const open = b.ports.filter((p) => p.expose === "edge" || dialled.has(p.name)).map((p) => ({ name: p.name, at: info.podPorts.get(p.name) }));
    const admitted = holdCallers(manifests.get(b.name), { bundle: b.name, env, callers: callersOf(info), open, numbersIn: info.numbersIn });
    edgePorts.push(...open.filter((p) => !dialled.has(p.name)).map((p) => ({ bundle: b.name, port: p.name, admitted: admitted.filter((a) => a.port === p.name) })));
  }

  /** What the policies in bundle `b`'s directory are written for. */
  const writtenFor = (b) => ({ cluster, env, bundle: b.name });

  /** Which pods are a bundle's: `pods` selects them in `namespace`, and `labels` are what each has, none where it is every pod there. */
  const podsOf = (b) => {
    if (inspected.has(b.name)) return { namespace: b.name, pods: {}, labels: {} };
    const { service, namespace } = checked.find((k) => k.bundle === b.name);
    const pods = knativePods(service);
    return { namespace, pods, labels: { ...podTemplates([serviceOf(b.name)])[0]?.labels, ...pods } };
  };

  /**
   * The policy on what bundle `b`'s pods may call, once those of the manifests
   * applied in their namespace are held to the same. A kubernetes bundle's holds
   * its own alone, and a knative one's may hold another knative bundle's.
   */
  const callsOf = (b) => {
    const { labels, ...at } = podsOf(b);
    if (callsOutside(b)) return callsAny(writtenFor(b), at.namespace);
    const called = edges.filter((e) => e.dialer === b.name).map((e) => e.to);
    const services = serviceEdges.filter((e) => e.dialer === b.name).map((e) => e.service.namespace);
    const may = { ...at, reached: [...new Set([...called, ...services])].sort(), throughKnative: checked.some((k) => called.includes(k.bundle)) };
    for (const other of [b.name, ...checked.filter((k) => k.bundle !== b.name && k.namespace === at.namespace).map((k) => k.bundle)]) {
      holdCalls(manifests.get(other), b.name, labels, may);
    }
    return mayCall(writtenFor(b), may);
  };

  // A policy of a bundle's own manifest that lets its pods call a namespace by name
  // says that one of its connections is used, as a container's value does. It is
  // how a manifest says it of what the cluster adds to a pod, such as a sidecar.
  const named = [...placed, ...knative].flatMap((b) => {
    const { labels, namespace: own } = podsOf(b);
    const reaching = (namespace) => [
      ...edges.filter((e) => e.dialer === b.name && e.to === namespace && inspected.has(e.to)),
      ...serviceEdges.filter((e) => e.dialer === b.name && e.service.namespace === namespace),
    ];
    // So does a token for the cluster's API server that its manifest gives its
    // pods: a program finds that server by variables that every container is given.
    const tokens = (ownFiles.get(b.name) ?? manifests.get(b.name)).flatMap((f) => tokensIn(f.objects));
    return [
      ...namespacesCalled(manifests.get(b.name), labels, own)
        .flatMap(({ policy, namespace }) => referencesOf({ bundle: b.name, policy, namespace }, reaching(namespace))),
      ...tokens.flatMap(({ said }) => referencesOf({ bundle: b.name, token: said }, serviceEdges.filter((e) => e.dialer === b.name && isApiServer(e.service)))),
    ];
  });
  const isNamed = (c) => named.some((r) => (r.worker ?? r.bundle) === c.from && r.connections.includes(c.name));

  const files = [];
  const gateway = placed.find(runsGateway);
  const serving = gateway && heldGateway(gateway, { env, pods: found.pods.get(gateway.name), files: manifests.get(gateway.name), digest: served.digest });
  // Each file of a bundle's manifest, copied under a name that keeps the order
  // they are applied in, and unchanged, but for what the gateway's says it serves.
  // That is one file more, right before the one that has its workload.
  const copies = (b) => {
    const own = manifests.get(b.name).flatMap((file) => {
      const copy = serving?.copies.get(file);
      return copy === undefined ? [file] : [{ path: GATEWAY_CONFIG_MAP_FILE, text: yamlDocs([gatewayFiles(served, writtenFor(b))]) }, { ...file, text: copy }];
    });
    const names = copyNames(own);
    return own.map(({ text }, i) => ({ path: `${b.name}/${names[i]}`, content: text }));
  };
  const levels = [];
  for (const b of placed) {
    const info = inspected.get(b.name);
    const objects = manifests.get(b.name).flatMap((f) => f.objects);
    // `baseline` refuses every hostPort, and a manifest may expose one that is declared.
    const written = namespaceObject(b.name, hostPorts(objects).length > 0 ? {} : GUESTS_ONLY);
    levels.push({ bundle: b.name, level: levelOf(objects.findLast((obj) => isObject(obj, NAMESPACE)) ?? written), declared: info.declaresNamespace });
    if (!info.declaresNamespace) files.push({ path: `${b.name}/00-namespace.yaml`, content: yamlDocs([written]) });
    files.push(...copies(b), {
      path: `${b.name}/${POLICY_FILE}`,
      content: yamlDocs([defaultDeny(writtenFor(b)), admits(writtenFor(b), info.pods, callersOf(info)), callsOf(b)]),
    }, { path: `${b.name}/${QUOTA_FILE}`, content: yamlDocs([noClusterPriority(writtenFor(b))]) });
  }
  // A knative bundle gets the same directory: its manifest, copied unchanged,
  // the Namespace its Service names when the manifest does not declare it, and
  // the policy on what its pods may call. Nothing enforces who may call a
  // Knative Service (strength "none"), so no policy says it. The namespace may
  // hold what is no bundle's, so the policy selects the Service's pods alone. No
  // quota is written for it, and the Namespace asks for no level (`GUESTS_ONLY`):
  // each would hold every pod there.
  for (const b of knative) {
    const info = checked.find((k) => k.bundle === b.name);
    const declared = manifests.get(b.name).some((f) => f.objects.some((obj) => isObject(obj, NAMESPACE) && obj.metadata?.name === info.namespace));
    if (info.namespace !== "" && !declared) {
      files.push({ path: `${b.name}/00-namespace.yaml`, content: yamlDocs([namespaceObject(info.namespace)]) });
    }
    files.push(...copies(b), {
      path: `${b.name}/${POLICY_FILE}`,
      content: yamlDocs([callsOf(b)]),
    });
  }
  // What each bundle's manifest asks for, what its pods keep and hold, what it starts,
  // and the state, and what the gateway serves, that it gives that, held to what the
  // bundle declares. Its program answers
  // a port that a Service carries where that sends it, and any other at the number the
  // bundle gives it.
  const startNotes = [];
  holdManifests([...placed, ...knative].map((b) => {
    const info = inspected.get(b.name);
    const ports = b.ports.filter((p) => !isSocketPort(p)).flatMap((p) => (info?.podPorts.has(p.name) ? info.numbersIn(p.name) : [p.listen]));
    const { namespace = b.name, service } = checked.find((k) => k.bundle === b.name) ?? {};
    const needs = { root: needsRoot(b), rights: rightsKept({ root: needsRoot(b), ports }) };
    const [declared, pods, own] = [parsed.bundles.find(({ name }) => name === b.name), found.pods.get(b.name), ownFiles.get(b.name) ?? manifests.get(b.name)];
    const start = heldStart(declared, { cluster: parsed, lock, env, needs, pods, reaches: (address) => found.reaches(b.name, address), dialled: found.dialled });
    const state = heldState(declared, { env, pods, files: own });
    startNotes.push(...start.notes, ...state.notes);
    return {
      name: b.name, kind: placementFor(b, env), runsGateway: b === gateway, namespace, publishes: b.ports.some((p) => p.expose === "edge") ? service : undefined, ...needs,
      callsApi: serviceEdges.some((e) => e.dialer === b.name && isApiServer(e.service)), files: own, differs: start.differs, unkept: state.differs,
      unserved: b === gateway ? serving.differs : [],
    };
  }), env);
  // Where each written directory is applied: a kubernetes bundle in the
  // namespace named after it, a knative one in the namespace its Service
  // states ("" when it states none, and kubectl's current namespace is used).
  const applies = [
    ...placed.map((b) => ({ bundle: b.name, namespace: b.name })),
    ...knative.map((b) => ({ bundle: b.name, namespace: checked.find((k) => k.bundle === b.name).namespace })),
  ];
  // The images in each file, for `--locked` (ADR-0083 §5).
  const images = [...manifests].flatMap(([bundle, own]) => own.map((f) => ({ bundle, path: f.path, images: podImages(f.objects) })));
  const drivers = [...manifests].flatMap(([bundle, own]) => own.flatMap((f) => driverVolumes(f.objects).map((volume) => ({ bundle, ...volume }))));
  const published = placed.flatMap((b) => inspected.get(b.name).nodePorts.map((p) => ({ bundle: b.name, ...p })));
  return {
    files, applies, checked, references: [...found.references, ...named], unreferenced: found.unreferenced.filter((c) => !isNamed(c)),
    unread: found.unread, startNotes, edgePorts, levels, drivers, published, images,
  };
}

/**
 * The kinds of note `cluster k8s --fail-on` may name: `unknown`, `inspect`'s
 * word for the same thing. There is no `contradicted` here: what contradicts
 * a declaration (an undeclared edge between two placed bundles, a port no
 * connection reaches, a start that is not its bundle's) fails the build without
 * being asked.
 */
export const ADDRESS_FAIL_ON = Object.freeze(["unknown"]);

/**
 * Kinds `--fail-on` named once and no longer does, each with why. Named, it is
 * refused with that reason rather than as a word the command never had.
 */
export const ADDRESS_FAIL_ON_RETIRED = Object.freeze({
  undeclared:
    "a cluster DNS name no connection declares fails the build without being asked, since a connection can name a " +
    "Service cloister does not place (ADR-0070, amendment of 2026-12-08). Drop it from --fail-on",
});

/**
 * What the address check found (`checkAddresses`), one note each, in the
 * order `cluster k8s` prints them. A note's `kind` says what it is, and is
 * printed first:
 *
 *   evidenced   a value names a declared connection's target: a bundle, or a
 *               Service cloister does not place. Or a policy of the bundle's
 *               manifest names its namespace. Or that manifest gives its pods a
 *               token for the cluster's API server, which is the target
 *   unknown     what could not be read: a reference to a ConfigMap or Secret
 *               that resolved to nothing, or to definitions that differ, and
 *               a declared connection that nothing in the manifest names
 *   declared    a variable that reads the secret cluster.toml says it
 *               reads, which no manifest read here defines. A real secret is
 *               not kept in a file, so this is where such a reference ends,
 *               and the declaration accounts for it. A Secret that is in a
 *               file the placement row lists is read like any other value,
 *               and is not one of these
 *
 * `--fail-on` may name the kinds in `ADDRESS_FAIL_ON`. A value is never part
 * of a note: only the host and port that were recognised. A cluster DNS name
 * nothing declares is no note: it fails the build (`checkAddresses`).
 *
 * @param {object} found
 * @param {Array} found.references
 * @param {Array} found.unread each with `declared: true` where cluster.toml
 *   declares that variable reads that secret in this env, or `declaredAs`
 *   (`{secret, key}`) where it declares another one for the variable
 * @param {Array} found.unreferenced each with `declaredIn` where cluster.toml
 *   says a secret holds the connection's address
 * @returns {Array<{kind: "evidenced" | "unknown" | "declared", text: string, more?: string}>}
 */
export function addressNotes({ references, unread, unreferenced }) {
  const notes = [];
  for (const r of references) {
    const evidence = r.token ??
      (r.policy === undefined ? `container ${JSON.stringify(r.container)} ${r.where} names ${r.address}` : `NetworkPolicy ${r.policy} names namespace "${r.namespace}"`);
    notes.push({
      kind: "evidenced",
      text: `"${r.bundle}" ${evidence}: ${r.connections.map((c) => `connection "${c}"`).join(", ")}${r.worker ? `, which the Worker "${r.worker}" inside "${r.bundle}" declares` : ""}`,
      ...(r.overTls ? { more: "it is dialled over TLS on port 443. A Knative Service answers there only where the cluster's Knative has internal encryption turned on, which no manifest shows: check the cluster" } : {}),
    });
  }
  for (const u of unread) {
    // A `valueFrom` reference reads one key. `envFrom` takes every key.
    const read = `${u.variable === undefined ? "" : `key ${JSON.stringify(u.key)} of `}${u.kind} ${JSON.stringify(u.name)}`;
    const from = `"${u.bundle}" container ${JSON.stringify(u.container)} ${u.where} comes from ${read}`;
    if (u.declared) {
      notes.push({ kind: "declared", text: `${from}, as cluster.toml declares. No manifest read here defines it, so its value is not read` });
      continue;
    }
    const files = (u.definedIn ?? []).filter((f) => f !== "");
    const why = u.definedIn
      ? `which is defined more than once with different values${files.length ? ` (${files.join(", ")})` : ""}`
      : `which no manifest read here defines${u.namespace === undefined ? "" : ` in namespace "${u.namespace}"`}`;
    notes.push({
      kind: "unknown",
      text: `${from}, ${why}; not read`,
      ...(u.declaredAs ? { more: `cluster.toml declares key ${JSON.stringify(u.declaredAs.key)} of secret ${JSON.stringify(u.declaredAs.secret)} for ${u.variable}` } : {}),
    });
  }
  for (const c of unreferenced) {
    const edge = `connection "${c.name}" from "${c.from}" to ${c.service ? `${serviceLabel(c.service)}, port ${c.service.port}` : `"${c.to}"`}`;
    notes.push({
      kind: "unknown",
      text: c.declaredIn
        ? `${edge}: cluster.toml says its address is in secret "${c.declaredIn.secret}" (env ${c.declaredIn.env}), and no value read here names it, so this edge is declared, not observed`
        : `${edge}: no env, args or command value names it`,
      ...(isApiServer(c.service)
        ? { more: "nor does its manifest give a pod a token for that server. Take automountServiceAccountToken: false out of the spec of the pod that calls it (ADR-0078 §14)" }
        : {}),
    });
  }
  return notes;
}

/**
 * What `cluster k8s --locked` refuses (ADR-0083 §5), one sentence each: a
 * container or a volume whose image carries no digest, and one that has its
 * bundle's image by another digest. A lowered manifest is the operator's file, and
 * lowering never overwrites one, so a manifest lowered before its image was
 * pinned is caught here.
 *
 * @param {{manifests: Array<{bundle: string, path: string, images: ReturnType<typeof podImages>}>,
 *          decided: Map<string, string>}} input
 *   the manifests' images (from `lowerK8s`), and the image each of their
 *   bundles runs, as every placement decides it (`decidedImage`), or "" when
 *   nothing decides one
 * @returns {string[]}
 */
export function lockedManifestProblems({ manifests, decided }) {
  const problems = [];
  const repository = (ref) => `${ref.registry ?? ""}/${ref.repository}`;
  for (const { bundle, path, images } of manifests) {
    const pin = decided.get(bundle) ?? "";
    const decidedRef = pin === "" ? null : parseImageRef(pin);
    const pinned = decidedRef?.digest ? decidedRef : null;
    for (const { where, image } of images) {
      const has = `${path}: ${where}`;
      // A manifest is a file a person may edit: its image is read as Docker
      // reads it (ADR-0083 §2), and one cloister does not read is said.
      const unread = image === "" ? null : imageRefProblem(image);
      const ref = image === "" || unread !== null ? null : parseImageRef(image);
      if (unread !== null) {
        problems.push(
          `${has} ${JSON.stringify(image)}, which ${unread}. --locked applies only a digest cluster.toml ` +
          `writes or cluster.lock.toml pins (ADR-0083 §5)`,
        );
      } else if (!ref?.digest) {
        problems.push(
          `${has} ${image || "no image"}, which is not pinned by digest. --locked applies only a digest ` +
          `cluster.toml writes or cluster.lock.toml pins (ADR-0083 §5)`,
        );
      } else if (pinned && repository(ref) === repository(pinned) && ref.digest !== pinned.digest) {
        problems.push(
          `${has} ${image}, but bundle "${bundle}" runs ${pin} (ADR-0083 §1). Update the manifest, or ` +
          `remove it and lower it again (ADR-0083 §5)`,
        );
      }
    }
  }
  return problems;
}

/**
 * Where the host reaches a kubernetes-placed bundle's port: the node port that
 * one of its Services states, read from the placement's manifest (cloister-55424e).
 * The microVM driver needs it to lower a bridged edge and may not import this
 * driver (ADR-0081 §3), so a composition root hands it this reader.
 *
 * @returns {(target: string, port: string) => number}
 */
export function nodePortReader({ cluster, env, readManifest }) {
  const bundles = cluster.bundles.map(checkableBundle);
  const bridged = bridgedConnections(bundles, normalizeConnections(cluster.connections ?? []), env);
  return (targetName, portName) => {
    const target = bundles.find((b) => b.name === targetName);
    const paths = placementManifests(target, env);
    if (paths.length === 0) {
      throw new Error(
        `bundle "${targetName}" is placed "${placementFor(target, env)}" for env "${env}" and names no manifest, so the node port a ` +
          `microvm bundle dials it on cannot be read. Add \`manifest = "${targetName}.yaml"\` to that placement row`,
      );
    }
    const files = readFiles(targetName, paths, readManifest);
    return publishedHostPort({ ...target, ports: portsFor(target, env) }, files, portName, dialledPorts(targetName, bridged));
  };
}

/**
 * The bridged edges `lowerK8s` lowered (`bridgedConnections`), each with the
 * host port read from the target's manifest (cloister-55424e).
 *
 * @returns {Array<{connection: string, from: string, to: string, port: string, hostPort: number}>}
 */
export function bridgedEdges({ cluster, env, readManifest }) {
  const hostPort = nodePortReader({ cluster, env, readManifest });
  return bridgedConnections(cluster.bundles.map(checkableBundle), normalizeConnections(cluster.connections ?? []), env)
    .map((e) => ({ ...e, hostPort: hostPort(e.to, e.port) }));
}
