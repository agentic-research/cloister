// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-addresses.mjs — the in-cluster addresses a
// forwarded manifest's containers are told to dial (ADR-0070 §2, issue #311).
//
// A workload learns where its peers are from strings the operator wrote: an
// env var, a command-line argument. Those strings are the manifest's own claim
// about the graph, and `cluster.toml` is the declared one. This module finds
// the addresses; emit-k8s.mjs holds them to the declarations.
//
// It reads addresses, not URLs. `http://orders.shop.svc`, a bare
// `dolt.dolt.svc.cluster.local:3306` and a DSN such as
// `root@tcp(dolt.dolt.svc:3306)/shop` all name a host, and the scheme is not
// what makes an edge. A value is never printed: it may hold a password, and a
// Secret in the manifest is read here for the address in it. Only the host and
// port that were recognised reach a message.

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { kubeletExpand } from "./kubelet-values.mjs";

/**
 * A Kubernetes object is identified by its API GROUP and kind, never by kind
 * alone: `Service` is a core object and also a Knative one, and the two share
 * nothing but the word. The version is not part of identity.
 */
export const groupOf = (apiVersion) => {
  const slash = apiVersion.lastIndexOf("/");
  return slash === -1 ? "" : apiVersion.slice(0, slash);
};
export const isObject = (obj, id) => obj.kind === id.kind && groupOf(obj.apiVersion) === id.group;

const POD_TEMPLATE = Object.freeze(["spec", "template", "spec"]);

/**
 * The objects that carry a pod spec, and where it is. Data, so a workload
 * kind this does not know is an entry to add, and an unknown one is simply
 * not read: its addresses are not checked, and nothing is assumed about them.
 */
export const WORKLOADS = Object.freeze([
  { group: "", kind: "Pod", path: ["spec"] },
  { group: "apps", kind: "Deployment", path: POD_TEMPLATE },
  { group: "apps", kind: "StatefulSet", path: POD_TEMPLATE },
  { group: "apps", kind: "DaemonSet", path: POD_TEMPLATE },
  { group: "apps", kind: "ReplicaSet", path: POD_TEMPLATE },
  { group: "", kind: "ReplicationController", path: POD_TEMPLATE },
  { group: "batch", kind: "Job", path: POD_TEMPLATE },
  { group: "batch", kind: "CronJob", path: ["spec", "jobTemplate", "spec", "template", "spec"] },
  { group: "serving.knative.dev", kind: "Service", path: POD_TEMPLATE },
  { group: "serving.knative.dev", kind: "Configuration", path: POD_TEMPLATE },
  { group: "serving.knative.dev", kind: "Revision", path: ["spec"] },
]);

const at = (obj, path) => path.reduce((o, key) => (o && typeof o === "object" ? o[key] : undefined), obj);
const list = (v) => (Array.isArray(v) ? v : []);

/**
 * Every image a manifest's workloads run: each init and app container's, by
 * workload and container name (ADR-0083 §5).
 *
 * @returns {Array<{workload: string, container: string, image: string}>}
 */
export function containerImages(objects) {
  const images = [];
  for (const obj of objects) {
    const workload = WORKLOADS.find((id) => isObject(obj, id));
    if (!workload) continue;
    const pod = at(obj, workload.path);
    const name = `${obj.kind} "${obj.metadata?.name ?? "<unnamed>"}"`;
    for (const c of [...list(pod?.initContainers), ...list(pod?.containers)]) {
      if (!isRecord(c)) continue;
      images.push({ workload: name, container: typeof c.name === "string" ? c.name : "", image: typeof c.image === "string" ? c.image : "" });
    }
  }
  return images;
}

/**
 * Each pod a manifest's workloads run, by the labels its template gives it, and
 * the names its init and app containers give their TCP ports. A container need
 * not list a port it listens on, so this says which number a name is, and not
 * what a pod answers at. An unknown workload kind is not read, as everywhere in
 * this module.
 *
 * @returns {Array<{labels: object, ports: Array<{name: string, number: number}>}>}
 */
export function podTemplates(objects) {
  const pods = [];
  for (const obj of objects) {
    const workload = WORKLOADS.find((id) => isObject(obj, id));
    const pod = workload && at(obj, workload.path);
    if (!isRecord(pod)) continue;
    const labels = at(obj, [...workload.path.slice(0, -1), "metadata", "labels"]);
    const listed = [...list(pod.initContainers), ...list(pod.containers)].flatMap((c) => list(c?.ports));
    pods.push({
      labels: isRecord(labels) ? labels : {},
      ports: listed
        .filter((p) => typeof p?.name === "string" && typeof p.containerPort === "number" && (p.protocol ?? "TCP") === "TCP")
        .map((p) => ({ name: p.name, number: p.containerPort })),
    });
  }
  return pods;
}

/** The pods of a manifest that a Service selects by `selector`. */
export const servicePods = (objects, selector) =>
  podTemplates(objects).filter(({ labels }) => Object.entries(selector).every(([key, value]) => ownMember(labels, key) === value));

/**
 * What `port` is in `pods`: its number, or for a name each number their
 * containers give it. A name that none of them states stands for itself.
 *
 * @param {number | string} port
 * @param {ReturnType<typeof podTemplates>} pods
 * @returns {Array<number | string>}
 */
export function portNumbers(port, pods) {
  const stated = new Set(pods.flatMap(({ ports }) => ports.filter((p) => p.name === port).map((p) => p.number)));
  return stated.size === 0 ? [port] : [...stated];
}

/**
 * What a manifest's workloads open on their node's network, from the pod spec
 * (`PodSpec` and `ContainerPort`, `core/v1` in `k8s.io/api`, read at
 * v0.37.3): a pod that uses "the host's network namespace" (`hostNetwork`),
 * and a container port "to expose on the host" (`hostPort`), of an init or
 * app container.
 *
 * A field is reported when it is present and is not the API's "not set":
 * `false` for hostNetwork, `0` for hostPort, or null. So a value the API
 * would refuse is reported, never read as unset. An unknown workload kind is
 * not read, as everywhere in this module.
 *
 * @returns {Array<{workload: string, field: "hostNetwork" | "hostPort", container?: string, port?: unknown, protocol?: unknown, value: unknown}>}
 *   `port` and `protocol` are those of the container's port that a `hostPort` exposes
 */
export function nodeNetworking(objects) {
  const found = [];
  const set = (value, unset) => value !== undefined && value !== null && value !== unset;
  for (const obj of objects) {
    const workload = WORKLOADS.find((id) => isObject(obj, id));
    if (!workload) continue;
    const pod = at(obj, workload.path);
    if (!isRecord(pod)) continue;
    const name = `${obj.kind} "${obj.metadata?.name ?? "<unnamed>"}"`;
    if (set(pod.hostNetwork, false)) found.push({ workload: name, field: "hostNetwork", value: pod.hostNetwork });
    for (const c of [...list(pod.initContainers), ...list(pod.containers)]) {
      if (!isRecord(c)) continue;
      for (const p of list(c.ports)) {
        if (isRecord(p) && set(p.hostPort, 0)) {
          found.push({ workload: name, field: "hostPort", container: typeof c.name === "string" ? c.name : "", port: p.containerPort, protocol: p.protocol ?? "TCP", value: p.hostPort });
        }
      }
    }
  }
  return found;
}

const CONFIG_MAP = Object.freeze({ group: "", kind: "ConfigMap" });
const SECRET = Object.freeze({ group: "", kind: "Secret" });

/**
 * The ConfigMaps and Secrets among `objects`, each with the namespace it is
 * applied in and the manifest it came from.
 *
 * `namespace` is where an object that states none ends up: the namespace its
 * manifest is applied in. A string when that is known. Anything else stands
 * for a namespace that is not known, and equals only itself, so two objects
 * applied together still match each other and nothing else matches them.
 *
 * @returns {Array<{object: object, namespace: unknown, path: string | undefined}>}
 */
export const configSources = (objects, namespace, path) =>
  objects
    .filter((o) => isObject(o, CONFIG_MAP) || isObject(o, SECRET))
    .map((object) => ({ object, namespace: object.metadata?.namespace ?? namespace, path }));

/** The string entries of a ConfigMap or Secret. A Secret's `stringData` wins over its base64 `data`, as it does in the API. */
function entriesOf(obj) {
  const out = new Map();
  const put = (table, decode) => {
    for (const [key, value] of Object.entries(isRecord(table) ? table : {})) {
      if (typeof value === "string") out.set(key, decode(value));
    }
  };
  if (isObject(obj, SECRET)) {
    put(obj.data, (v) => Buffer.from(v, "base64").toString("utf8"));
    put(obj.stringData, (v) => v);
  } else {
    put(obj.data, (v) => v);
  }
  return out;
}

/** `text` as kubelet expands it, from the variables defined so far (`kubeletExpand`). */
function expand(text, env) {
  return kubeletExpand(text, (name) => env.get(name)?.value);
}

/**
 * The strings a container actually starts with, resolved the way Kubernetes
 * resolves them. Only the value that wins is one the container can dial, so
 * the order matters:
 *
 *   1. `envFrom`: every key of each ConfigMap or Secret, in order, a later
 *      source overriding an earlier one.
 *   2. `env`: each entry overrides anything before it of the same name. An
 *      entry is a literal `value`, or a `valueFrom` reference to one key of a
 *      ConfigMap or Secret.
 *   3. A variable reference in an env value expands from the variables
 *      defined before it; in `args` and `command` it expands from the whole
 *      result.
 *
 * A reference is resolved the way the cluster resolves it: to the ConfigMap or
 * Secret of that name in the pod's own namespace. `sources` is where it is
 * looked for, and by default that is `objects` themselves. A caller that reads
 * several manifests passes the ConfigMaps and Secrets of all of them, so one
 * that another manifest applies into the same namespace is found.
 *
 * A reference that resolves to nothing there is returned in `unread`. So is
 * one that resolves to several objects whose entries differ: which of them a
 * pod reads depends on the order they are applied in, so none is taken
 * (`definedIn` names their manifests). Either way the reference still
 * overrides: an earlier value of that name is dropped, never reported as the
 * one in effect. A `valueFrom` that is not a ConfigMap or Secret key (a
 * field, a resource) holds no address.
 *
 * @param {Array<object>} objects the workloads whose containers are read
 * @param {object} [scope]
 * @param {unknown} [scope.namespace] the namespace `objects` are applied in
 *   (see `configSources`)
 * @param {ReturnType<typeof configSources>} [scope.sources]
 * @returns {{strings: Array<{container: string, where: string, value: string}>,
 *            unread: Array<{container: string, where: string, kind: string, name: string,
 *                           variable?: string, key?: string, namespace?: string, definedIn?: string[]}>}}
 *   `variable` and `key` are set for a `valueFrom` reference: the one
 *   variable it fills, and the key it reads. `namespace` is the pod's, when
 *   it is known.
 */
export function containerStrings(objects, { namespace, sources = configSources(objects, namespace) } = {}) {
  const strings = [];
  const unread = [];

  for (const obj of objects) {
    const workload = WORKLOADS.find((id) => isObject(obj, id));
    if (!workload) continue;
    const pod = at(obj, workload.path);
    for (const c of [...list(pod?.initContainers), ...list(pod?.containers)]) {
      if (!isRecord(c)) continue;
      const container = typeof c.name === "string" ? c.name : "";
      const env = new Map();
      const source = (ref, where, variable) => {
        const id = ref.kind === "Secret" ? SECRET : CONFIG_MAP;
        const found = typeof ref.name === "string"
          ? sources.filter((s) => isObject(s.object, id) && s.object.metadata?.name === ref.name && s.namespace === namespace)
          : [];
        const entries = found.map((s) => entriesOf(s.object));
        // The same object read twice (one file shared by two bundles) is one answer.
        const answers = new Set(entries.map((e) => JSON.stringify([...e].sort())));
        if (answers.size === 1) return entries[0];
        unread.push({
          container,
          where,
          kind: ref.kind,
          name: String(ref.name ?? ""),
          ...(variable === undefined ? {} : { variable, key: String(ref.key ?? "") }),
          ...(typeof namespace === "string" ? { namespace } : {}),
          ...(answers.size > 1 ? { definedIn: [...new Set(found.map((s) => s.path ?? ""))] } : {}),
        });
        return null;
      };

      for (const from of list(c.envFrom)) {
        const ref = isRecord(from?.secretRef) ? { kind: "Secret", name: from.secretRef.name }
          : isRecord(from?.configMapRef) ? { kind: "ConfigMap", name: from.configMapRef.name } : null;
        if (!ref) continue;
        const prefix = typeof from.prefix === "string" ? from.prefix : "";
        for (const [key, value] of source(ref, "envFrom") ?? []) {
          env.set(prefix + key, { value, where: `env ${prefix + key} (${ref.kind} ${JSON.stringify(ref.name)})` });
        }
      }
      for (const e of list(c.env)) {
        if (!isRecord(e) || typeof e.name !== "string") continue;
        // Whatever this entry turns out to be, it replaces an earlier one.
        env.delete(e.name);
        if (typeof e.value === "string") {
          env.set(e.name, { value: expand(e.value, env), where: `env ${e.name}` });
          continue;
        }
        const keyRef = isRecord(e.valueFrom?.secretKeyRef) ? { ...e.valueFrom.secretKeyRef, kind: "Secret" }
          : isRecord(e.valueFrom?.configMapKeyRef) ? { ...e.valueFrom.configMapKeyRef, kind: "ConfigMap" } : null;
        if (!keyRef) continue;
        const value = source(keyRef, `env ${e.name}`, e.name)?.get(keyRef.key);
        if (typeof value === "string") {
          env.set(e.name, { value, where: `env ${e.name} (${keyRef.kind} ${JSON.stringify(keyRef.name)} key ${JSON.stringify(keyRef.key)})` });
        }
      }

      for (const { value, where } of env.values()) strings.push({ container, where, value });
      for (const key of ["command", "args"]) {
        for (const value of list(c[key])) if (typeof value === "string") strings.push({ container, where: key, value: expand(value, env) });
      }
    }
  }
  return { strings, unread };
}

/** The port a scheme means when the address states none. Others have no default here. */
const SCHEME_PORTS = Object.freeze({ http: 80, ws: 80, https: 443, wss: 443 });

/** The port `scheme` means when an address states none, or null. */
export const schemePort = (scheme) => (Object.hasOwn(SCHEME_PORTS, scheme) ? SCHEME_PORTS[scheme] : null);

const HOST = /[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?/g;
const PORT_AFTER = /^:(\d{1,5})(?![\d@])/;
const USERINFO_AFTER = /^(?::[^/\s@]*)?@/;
const SCHEME_BEFORE = /([a-z][a-z0-9+.-]*):\/\/(?:[^/\s@]*@)?$/;

/**
 * Every host-shaped token in `value`, with the port it is given.
 *
 * `hostPosition` is true when the text around the token says it is a host: a
 * scheme before it (`scheme://`, with or without userinfo), an `@` before it
 * (unless a `(` follows, as in a `user@tcp(host)` DSN), or a `:port` after it. A short name such as `orders` is only treated as an
 * address in host position, because the same word may be a database or a user.
 * A token followed by `@`, with or without a `:password`, is a user and is
 * skipped.
 *
 * `scheme` is the URL scheme written before the host, when there is one. It
 * says how the caller means to speak, which a port number alone does not.
 *
 * `port` is the one the text states, else the one its scheme implies, else
 * null. A port the text gives through an expansion it does not show
 * (`host:$(PORT)`, a reference kubelet leaves as written, or a shell's,
 * `host:$PORT` or `host:${PORT}`) is not the scheme's, and which one it is is
 * not known: it is null. The expansion does not put the token in host
 * position by itself, since a path list has the same shape
 * (`/usr/local/bin:$PATH`).
 *
 * @returns {Array<{host: string, port: number | null, scheme: string | null, hostPosition: boolean}>}
 */
export function addressesIn(value) {
  const text = value.toLowerCase();
  const out = [];
  for (const match of text.matchAll(HOST)) {
    const host = match[0];
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + host.length);
    // `user@host` or `user:password@host`: this token is the user.
    if (USERINFO_AFTER.test(after)) continue;
    const stated = PORT_AFTER.exec(after);
    const expanded = !stated && after.startsWith(":$");
    const scheme = SCHEME_BEFORE.exec(before);
    const implied = scheme && !expanded ? schemePort(scheme[1]) : null;
    out.push({
      host,
      port: stated ? Number(stated[1]) : implied,
      scheme: scheme ? scheme[1] : null,
      // `user@tcp(host:3306)`: the word before "(" is a transport, not a host.
      hostPosition: Boolean(stated || scheme || (before.endsWith("@") && !after.startsWith("("))),
    });
  }
  return out;
}

const CLUSTER_SUFFIXES = Object.freeze([".svc.cluster.local", ".svc"]);

/**
 * `{service, namespace}` when `host` is a cluster DNS name under a Service
 * (`[...]<service>.<namespace>.svc[.cluster.local]`), else null.
 *
 * Every name the specification of the cluster's DNS defines under `svc` has
 * the Service and its namespace as the two labels before it. The Service's
 * own name is those two. A pod of a headless Service is
 * `<hostname>.<service>.<namespace>.svc`, and a port's SRV record is
 * `_<port>._<proto>.<service>.<namespace>.svc`. So whatever stands in front
 * of the two labels names something of that Service, and the Service dialled
 * is the same (Kubernetes DNS-Based Service Discovery, version 1.1.0,
 * sections 2.3 to 2.5).
 */
export function clusterService(host) {
  const suffix = CLUSTER_SUFFIXES.find((s) => host.endsWith(s));
  if (!suffix) return null;
  const labels = host.slice(0, -suffix.length).split(".");
  if (labels.length < 2 || labels.some((l) => l === "")) return null;
  return { service: labels.at(-2), namespace: labels.at(-1) };
}
