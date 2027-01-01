// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-pods.mjs — the pods a manifest's objects run
// (ADR-0070 §2).
//
// `cluster k8s` copies an operator's manifest unchanged, and checks what it says
// of its pods: the images they run or have as volumes (ADR-0083 §5), the addresses
// they are told (manifest-addresses.mjs), what they call and who calls them
// (manifest-policies.mjs), and what they keep and ask for (k8s-privileges.mjs).
// Each check reads the pods here, so none passes over one that another reads.

import { posix } from "node:path";

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { isObject } from "./manifest-objects.mjs";

const POD_TEMPLATE = Object.freeze(["spec", "template", "spec"]);

/**
 * The objects that carry a pod spec, where it is, and the `resource` that each
 * is at the API server. Data, so a workload kind this does not know is an entry
 * to add, and an unknown one is simply not read: nothing is checked of its pods,
 * and nothing is assumed about them. One that `renewsPods` makes its pods anew once
 * its template has changed, where its operator has not told it to wait.
 */
export const WORKLOADS = Object.freeze([
  { group: "", kind: "Pod", resource: "pods", path: ["spec"] },
  { group: "apps", kind: "Deployment", resource: "deployments", path: POD_TEMPLATE, renewsPods: true },
  { group: "apps", kind: "StatefulSet", resource: "statefulsets", path: POD_TEMPLATE, renewsPods: true },
  { group: "apps", kind: "DaemonSet", resource: "daemonsets", path: POD_TEMPLATE, renewsPods: true },
  { group: "apps", kind: "ReplicaSet", resource: "replicasets", path: POD_TEMPLATE },
  { group: "", kind: "ReplicationController", resource: "replicationcontrollers", path: POD_TEMPLATE },
  { group: "batch", kind: "Job", resource: "jobs", path: POD_TEMPLATE },
  { group: "batch", kind: "CronJob", resource: "cronjobs", path: ["spec", "jobTemplate", "spec", "template", "spec"] },
  { group: "serving.knative.dev", kind: "Service", resource: "services", path: POD_TEMPLATE },
  { group: "serving.knative.dev", kind: "Configuration", resource: "configurations", path: POD_TEMPLATE },
  { group: "serving.knative.dev", kind: "Revision", resource: "revisions", path: ["spec"] },
]);

const at = (obj, path) => path.reduce((value, key) => ownMember(value, key), obj);
const list = (v) => (Array.isArray(v) ? v : []);

/** The containers of one of a pod's lists, each with the name it gives itself. */
const containersOf = (given) => list(given).filter(isRecord).map((spec) => ({ name: typeof spec.name === "string" ? spec.name : "", spec }));

/**
 * Each pod a manifest's workloads run: its workload, and what a message calls
 * that, the metadata its template gives it, its spec, and its containers, those
 * that `init` marks first. The API takes no other container in a template.
 *
 * @param {Array<object>} objects
 * @returns {Array<{object: object, workload: string, metadata: object, spec: object, containers: Array<{name: string, spec: object, init?: true}>}>}
 */
export function podsIn(objects) {
  const pods = [];
  for (const obj of objects) {
    const kind = WORKLOADS.find((id) => isObject(obj, id));
    const spec = kind && at(obj, kind.path);
    if (!isRecord(spec)) continue;
    const metadata = at(obj, [...kind.path.slice(0, -1), "metadata"]);
    pods.push({
      object: obj,
      workload: `${obj.kind} "${obj.metadata?.name ?? "<unnamed>"}"`,
      metadata: isRecord(metadata) ? metadata : {},
      spec,
      containers: [...containersOf(spec.initContainers).map((one) => ({ ...one, init: true })), ...containersOf(spec.containers)],
    });
  }
  return pods;
}

/**
 * What `container` of a pod that `podsIn` gives has at `path`: the mount, and the
 * volume it is of, by its `name`. Undefined where nothing is there. A path may end in a
 * slash. A StatefulSet's pod is given the set's own claim (`claimed`) before a volume of
 * the same name.
 */
export function mountedAt({ object, spec }, container, path) {
  const mount = list(container.spec.volumeMounts).find((one) => posix.resolve("/", String(ownMember(one, "mountPath"))) === path);
  if (mount === undefined) return undefined;
  const name = ownMember(mount, "name");
  const claimed = list(ownMember(object.spec, "volumeClaimTemplates")).some((one) => ownMember(ownMember(one, "metadata"), "name") === name);
  return { mount, name, claimed, volume: claimed ? undefined : list(spec.volumes).find((one) => ownMember(one, "name") === name) };
}

/**
 * Every image a manifest's workloads run: each container's, and each that a pod has
 * as a volume, whose files its containers may run (ADR-0083 §5).
 *
 * @returns {Array<{where: string, image: string}>} `where`: the workload, and which
 *   container of it runs the image, or which volume of it holds that
 */
export const podImages = (objects) => podsIn(objects).flatMap(({ workload, containers, spec: { volumes } }) => [
  ...containers.map(({ name, spec: { image } }) => ({ where: `container ${JSON.stringify(name)} runs`, image })),
  ...list(volumes).filter((volume) => isRecord(ownMember(volume, "image")))
    .map((volume) => ({ where: `volume ${JSON.stringify(volume.name)} holds`, image: ownMember(volume.image, "reference") })),
].map(({ where, image }) => ({ where: `${workload} ${where}`, image: typeof image === "string" ? image : "" })));

/** The labels a pod's template gives it, and the names its containers give their TCP ports. */
const templateOf = ({ metadata, containers }) => ({
  labels: isRecord(metadata.labels) ? metadata.labels : {},
  ports: containers
    .flatMap(({ spec }) => list(spec.ports))
    .filter((p) => typeof p?.name === "string" && typeof p.containerPort === "number" && (p.protocol || "TCP") === "TCP")
    .map((p) => ({ name: p.name, number: p.containerPort })),
});

/**
 * Each pod a manifest's workloads run, by the labels its template gives it, and
 * the names its containers give their TCP ports. A container need not list a
 * port it listens on, so this says which number a name is, and not what a pod
 * answers at.
 *
 * @returns {Array<{labels: object, ports: Array<{name: string, number: number}>}>}
 */
export const podTemplates = (objects) => podsIn(objects).map(templateOf);

/**
 * `pods`, or where a manifest shows none, one that stands for them: a controller
 * may make them from an object of its own. It has `labels`, and what it calls its
 * ports is not known.
 */
export const orUnseen = (pods, labels) => (pods.length > 0 ? pods : [{ labels, ports: [], unseen: true }]);

/**
 * What a NetworkPolicy's rule for `port` opens in `pod`: its number, or for a name
 * each number that the pod's own containers give it, and so none where none does.
 */
export const opensAt = (port, pod) =>
  (typeof port === "number" || pod.unseen ? [port] : pod.ports.filter(({ name }) => name === port).map(({ number }) => number));

/** Whether what has labels has each of `selector`, as a Service selects the pods it sends to. */
export const isSelected = (selector) => ({ labels }) => Object.entries(selector).every(([key, value]) => ownMember(labels, key) === value);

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
 * Each port of its own that a container has "to expose on the host" (`hostPort`
 * of `ContainerPort`, `core/v1` in `k8s.io/api`, read at v0.37.3).
 *
 * One is reported where it is present and is not `0` or null, which the API
 * reads as not set. So a value the API would refuse is reported too.
 *
 * @returns {Array<{workload: string, pod: ReturnType<typeof podTemplates>[number], container: string, port: unknown, protocol: unknown, value: unknown}>}
 *   `port` and `protocol` are those of the container's port, and `value` the host's
 */
export const hostPorts = (objects) =>
  podsIn(objects).flatMap((pod) =>
    pod.containers.flatMap(({ name, spec }) =>
      list(spec.ports)
        .filter((p) => isRecord(p) && ![undefined, null, 0].includes(p.hostPort))
        .map((p) => ({ workload: pod.workload, pod: templateOf(pod), container: name, port: p.containerPort, protocol: p.protocol || "TCP", value: p.hostPort }))));
