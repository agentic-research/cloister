// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-services.mjs — the Services of a kubernetes bundle's
// manifest: which of them present the ports cluster.toml declares, which pods
// answer there, and what the manifest publishes outside the cluster's network
// (ADR-0070 §2 and §3, amendments of 2026-12-31).
//
// A manifest may hold several: a headless one beside one with an address, one that
// is published beside one that is not, one for a port the bundle keeps to itself.
// What each is for is read of its ports, never of its name. A Service presents a
// declared port when it has a port of that name, number and appProtocol, so the
// operator says by `appProtocol` where peers dial the bundle. Each port that peers
// may reach is presented by one Service at least. One that presents none is for the
// bundle's own pods: the NetworkPolicies `cluster k8s` writes admit nobody else.
//
// One policy says who may call a bundle (`admits`, k8s-policies.mjs). It has one
// selector, and each of its rules holds for every pod that selects. So one selector
// names the pods behind the Services that present declared ports, and no rule opens
// a port of one of them that no Service sends its callers to, or the manifest is
// refused.

import { isDeepStrictEqual } from "node:util";

import { isRecord } from "../../../src/wire/json-object.ts";
import { isExposed } from "./connections.mjs";
import { isObject } from "./manifest-objects.mjs";
import { hostPorts, isSelected, opensAt, orUnseen, podTemplates, portNumbers } from "./manifest-pods.mjs";

export const SERVICE = Object.freeze({ group: "", kind: "Service" });

/**
 * The Service types the API defines (`ServiceType`, `core/v1` in
 * `k8s.io/api`, read at v0.37.3). One that is absent or empty is "ClusterIP".
 */
const SERVICE_TYPES = Object.freeze(["ClusterIP", "NodePort", "LoadBalancer", "ExternalName"]);

/** A bundle's manifest as a message names it when it is about all of its files. */
export const wholeLabel = (bundleName, files) => `bundle "${bundleName}" manifest ${files.map((f) => f.path).join(", ")}`;

const isLabelMap = (v) => isRecord(v) && Object.keys(v).length > 0 && Object.values(v).every((x) => typeof x === "string");

/**
 * Each Service of a bundle's manifest. One that selects no pod is refused by name,
 * whatever it is for: its name is in the bundle's namespace, where a name is read
 * as the bundle's own pods (`checkAddresses`, emit-k8s.mjs), and what answers there
 * is something else.
 *
 * @param {string} ns the bundle's name, which is its namespace
 * @param {Array<{path: string, label: string, objects: object[]}>} files the manifest, every file of it
 * @returns {Array<{name: string, path: string, where: string, type: string, labels: object, headless: boolean, externalIPs: unknown, ports: object[]}>}
 *   `where` names it in a message, and `labels` are what it selects pods by
 */
function servicesIn(ns, files) {
  const services = [];
  for (const { path, label, objects } of files) for (const obj of objects) {
    if (!isObject(obj, SERVICE)) continue;
    const name = obj.metadata?.name ?? "<unnamed>";
    const where = `${label}: Service "${name}"`;
    const { type: stated, selector, clusterIP, externalIPs, ports } = isRecord(obj.spec) ? obj.spec : {};
    const type = stated || "ClusterIP";
    if (!SERVICE_TYPES.includes(type)) {
      throw new Error(
        `${where} has type ${JSON.stringify(type)}, which is not a type the API defines ` +
          `(${SERVICE_TYPES.join(", ")}: ServiceType, core/v1)`,
      );
    }
    if (type === "ExternalName") {
      throw new Error(
        `${where} has type "ExternalName", which "consists of only a reference to an external name" with "no exposing or ` +
          `proxying of any pods involved" (ServiceType, core/v1), so a caller that dials it does not reach bundle "${ns}"'s ` +
          `pods. Give it a selector in place of the type, or take it out and give the containers that dial it the name it stands for`,
      );
    }
    if (!isLabelMap(selector)) {
      throw new Error(
        `${where} has no spec.selector, so "the service is assumed to have an external process managing its endpoints" ` +
          `(ServiceSpec.selector, core/v1), and nothing says that bundle "${ns}"'s pods answer there. Give it the labels of the pods that do`,
      );
    }
    // kubectl applies both, and the later one takes the place of the other.
    const twin = services.find((s) => s.name === name);
    if (twin) throw new Error(`${where} is defined twice${twin.path === path ? "" : `, in ${twin.path} too`}, and the one applied last replaces the other. Leave one`);
    services.push({ name, path, where, type, labels: selector, headless: clusterIP === "None", externalIPs, ports: (Array.isArray(ports) ? ports : []).filter(isRecord) });
  }
  return services;
}

/** Which port of its pods a Service's port `sp` goes to, a number or the name a container gives one: its own, where `targetPort` is absent, 0 or empty. */
const podSide = (sp) => sp.targetPort || sp.port;

/** A Service port's protocol, which is TCP where it is absent or empty. */
const isTcp = (sp) => (sp.protocol || "TCP") === "TCP";

/** The port of a Service that has the name of the declared port `p`. */
const portNamed = (service, p) => service.ports.find((sp) => sp.name === p.name);

/** The pods a Service selects by `labels`, as `podTemplates` gives them, or one that stands for those the manifest does not show. */
const podsBehind = (templates, labels) => orUnseen(templates.filter(isSelected(labels)), labels);

/** What the API says of the `targetPort` of a headless Service's port. */
const IGNORED = `"is ignored for services with clusterIP=None, and should be omitted or set equal to the 'port' field" (ServicePort.targetPort, core/v1)`;

/**
 * Why a Service does not present the declared port `p`, in words that follow its
 * name, or null where it does: a caller that dials the declared number there
 * reaches the bundle's pods, by the declared protocol.
 *
 * A declared port is a TCP number (ADR-0075 §9). A headless Service has no address
 * of its own, and its name gives those of its pods. So a caller arrives at a pod at
 * the number it dials, and the API ignores what `targetPort` says.
 */
function lackOf(service, p, templates) {
  const sp = portNamed(service, p);
  if (!sp) return `has no port "${p.name}"`;
  const goesTo = portNumbers(podSide(sp), podsBehind(templates, service.labels));
  const differs = [
    ...(sp.port === p.port ? [] : [`has port ${JSON.stringify(sp.port ?? null)}`]),
    ...(sp.appProtocol === p.appProtocol ? [] : [`has appProtocol ${JSON.stringify(sp.appProtocol ?? null)}`]),
    ...(isTcp(sp) ? [] : [`has protocol ${JSON.stringify(sp.protocol)}`]),
    ...(!service.headless || goesTo.every((n) => n === sp.port) ? [] : [`has targetPort ${JSON.stringify(sp.targetPort)}, which ${IGNORED}`]),
  ];
  return differs.length === 0 ? null : `port "${p.name}" ${differs.join(" and ")}`;
}

/** Each Service port that presents the declared port `p`, or a refusal that says what every Service lacks. */
function presenting(bundle, files, services, p, templates) {
  const presented = services.filter((service) => lackOf(service, p, templates) === null).map((service) => ({ service, port: p, sp: portNamed(service, p) }));
  if (presented.length > 0) return presented;
  const near = services.filter((service) => portNamed(service, p));
  const found = (near.length > 0 ? near : services)
    .map((service) => `Service "${service.name}"${files.length === 1 ? "" : ` (${service.path})`} ${lackOf(service, p, templates)}`);
  throw new Error(
    `${wholeLabel(bundle.name, files)}: no Service presents port "${p.name}" of bundle "${bundle.name}", which cluster.toml declares with ` +
      `expose "${p.expose}". ${found.length > 0 ? found.join(", and ") : "The manifest holds no core v1 Service"}. ` +
      `A Service presents it with a TCP port that has name "${p.name}", port ${p.port} and appProtocol "${p.appProtocol}"`,
  );
}

/**
 * One LabelSelector of exactly the pods that the Services of `presented` select, or
 * a refusal by name. One that selects some of another's pods, by more labels, adds
 * none to it. Of the rest there is one selector where their labels differ in the
 * value of one alone.
 */
function selectorOf(bundle, files, presented) {
  const services = [...new Set(presented.map((row) => row.service))];
  const sets = services.map((service) => service.labels).filter((labels, i, all) => all.findIndex((other) => isDeepStrictEqual(other, labels)) === i);
  const [first, ...others] = sets.filter((labels) => !sets.some((other) => other !== labels && isSelected(other)({ labels })));
  if (others.length === 0) return { matchLabels: { ...first } };
  const key = Object.keys(first).find((k) => others.every((labels) => isDeepStrictEqual({ ...labels, [k]: first[k] }, { ...first })));
  if (key === undefined) {
    throw new Error(
      `${wholeLabel(bundle.name, files)}: one NetworkPolicy says who may call bundle "${bundle.name}", and no one selector names the pods ` +
        `that answer for it: ${services.map(({ name, labels }) => `Service "${name}" selects ${JSON.stringify(labels)}`).join(", and ")}. One does where the ` +
        `Services that present its declared ports select by the same labels, but for the value of one. Or make what one of them selects ` +
        `a bundle of its own`,
    );
  }
  const { [key]: _, ...matchLabels } = first;
  return {
    ...(Object.keys(matchLabels).length === 0 ? {} : { matchLabels }),
    matchExpressions: [{ key, operator: "In", values: [first, ...others].map((labels) => labels[key]).sort() }],
  };
}

/**
 * Refuse a manifest where the rule for a declared port would open a port of some
 * pod that no Service sends that port's callers to: each rule of a policy holds for
 * every pod the policy selects.
 *
 * @param {Map<string, Array<number | string>>} podPorts which ports of the pods each declared port is
 */
function holdRules(bundle, files, presented, podPorts, templates) {
  for (const { service } of presented) for (const pod of podsBehind(templates, service.labels)) for (const [name, ports] of podPorts) {
    const sent = presented.filter((row) => row.port.name === name && isSelected(row.service.labels)(pod)).flatMap((row) => opensAt(podSide(row.sp), pod));
    const more = ports.find((port) => opensAt(port, pod).some((n) => !sent.includes(n)));
    if (more === undefined) continue;
    const other = presented.find((row) => row.port.name === name && podSide(row.sp) === more).service;
    throw new Error(
      `${wholeLabel(bundle.name, files)}: one NetworkPolicy says who may call bundle "${bundle.name}", and each of its rules holds for every pod it ` +
        `selects. So the callers of port "${name}" would reach port ${JSON.stringify(more)} of the pods that Service "${service.name}" selects, where no ` +
        `Service sends them: Service "${other.name}" sends "${name}" to that port of its own. Name the port in the containers that answer it, ` +
        `and give that name as the targetPort of each Service that presents "${name}", so that the rule opens the port of that name alone. ` +
        `Or make what one of the two selects a bundle of its own`,
    );
  }
}

/** Whether a Service has a port on every node for each of its own. */
const isOnNodes = ({ type }) => type === "NodePort" || type === "LoadBalancer";

/**
 * How a Service publishes its ports outside the cluster's network, in words, with
 * what keeps it from that, or null for one that does not.
 */
function publishing({ type, externalIPs }) {
  if (isOnNodes({ type })) {
    const how = type === "NodePort" ? '"exposed on one port of every node" (ServiceType, core/v1)' : 'which "builds on NodePort" (ServiceSpec.type, core/v1)';
    return { how: `has type "${type}", ${how}`, fix: "Remove `type` and any `nodePort`, so the Service is ClusterIP" };
  }
  if (externalIPs === undefined || externalIPs === null || (Array.isArray(externalIPs) && externalIPs.length === 0)) return null;
  return {
    how: `lists externalIPs, addresses "for which nodes in the cluster will also accept traffic for this service" (ServiceSpec.externalIPs, core/v1)`,
    fix: "Remove externalIPs",
  };
}

/** Ports of a Service as a message names them. */
const portWords = (ports, word) => ports.map((sp) => JSON.stringify(sp.name ?? sp.port ?? null)).join(` ${word} `);

/** Where the open ports are in the pods, in words that follow what is said of an edge into one: each place once, with the Services that send there. */
const whereOpen = (opened) =>
  [...Map.groupBy(opened, ({ port, sp }) => `one into port "${port.name}" is, at port ${JSON.stringify(podSide(sp))} of the pods`)]
    .map(([place, rows]) => `${place} of ${rows.map(({ service }) => `Service "${service.name}"`).join(" and ")}`).join(", and ");

/**
 * Why a kubernetes bundle publishes no port outside the cluster's network that
 * cluster.toml does not say is reached from there, and the ways out: `fix`, or
 * saying so of `which` port. `opened` is what presents a port it says so of.
 *
 * An edge into such a port is "policy" (`strengthsIn`, connections.mjs): the
 * bundle's NetworkPolicies refuse a caller that no declared edge names. That holds
 * for a caller inside the cluster's network. NetworkPolicy always admits traffic
 * from "the pod's local node" (`NetworkPolicySpec.ingress`, `networking/v1`), and a
 * caller through a node port or an external IP may arrive as that node: the API
 * promises the caller its own address only under `externalTrafficPolicy: Local`
 * (`ServiceSpec`, `core/v1`).
 */
const publishedWhy = (ns, opened, fix, which) =>
  `A caller from outside may reach the pod as its node, which NetworkPolicy always admits ("the pod's local node": ` +
  `NetworkPolicySpec.ingress, networking/v1). An edge into such a port of "${ns}" would then not be held at "policy" ` +
  `(ADR-0070 §3). ${fix}. Or, if ${which} is to be reached from outside the cluster, say so in cluster.toml: by expose = "edge", ` +
  `or by the connection of the microvm bundle that dials it through a node port. An edge into it is then ` +
  `"none"${opened.length === 0 ? "" : ` (${whereOpen(opened)})`}`;

/** Whether cluster.toml says that a declared port is reached from outside the cluster: `dialled` has the names of those that microvm bundles dial. */
const isOpen = (port, dialled) => port.expose === "edge" || dialled.has(port.name);

/** The declared port of `opened` that a caller of a Service's port `sp` reaches, whichever pod answers it, or undefined. */
function openedBy(service, sp, opened, templates) {
  const pods = podsBehind(templates, service.labels);
  const reached = (row) => pods.every((pod) => {
    const open = portNumbers(podSide(row.sp), [pod]);
    return portNumbers(podSide(sp), [pod]).every((n) => open.includes(n));
  });
  return isTcp(sp) ? opened.find((row) => isSelected(row.service.labels)(service) && reached(row))?.port : undefined;
}

/**
 * Refuse a manifest that publishes a port outside the cluster's network that
 * cluster.toml does not say is reached from there: `opened` is what presents one
 * that it says so of, and `presented` is what presents any.
 */
function holdInside(ns, files, services, presented, opened, templates) {
  // One port of the pods is open, or it is not.
  for (const { service, port, sp } of presented.filter((row) => !opened.includes(row))) for (const pod of podsBehind(templates, service.labels)) {
    const numbers = portNumbers(podSide(sp), [pod]);
    const both = (row) => portNumbers(podSide(row.sp), [pod]).filter((n) => numbers.includes(n));
    const same = opened.find((row) => isSelected(row.service.labels)(pod) && both(row).length > 0);
    if (!same) continue;
    throw new Error(
      `${service.where} port "${port.name}" goes to the port of its pods that port "${same.port.name}" ` +
        `${same.service === service ? "" : `of Service "${same.service.name}" `}goes to (${both(same).map((n) => JSON.stringify(n)).join(" and ")}), and ` +
        `${same.port.expose === "edge" ? 'cluster.toml gives the second alone expose = "edge"' : "a microvm bundle dials the second alone, through a node port"}. ` +
        `Whoever reaches the second reaches the first, so an edge into "${port.name}" would not be held at "policy" (ADR-0070 §3). ` +
        `Give each a port of its own, or give "${port.name}" expose = "edge" too`,
    );
  }
  for (const service of services) {
    const published = publishing(service);
    const inside = published === null ? [] : service.ports.filter((sp) => openedBy(service, sp, opened, templates) === undefined);
    if (inside.length === 0) continue;
    const open = service.ports.filter((sp) => !inside.includes(sp));
    // After this one: kubectl applies a manifest's objects in order, and the API refuses a node port that another Service still has.
    const second = open.length === 0 ? "" : `, and publish ${portWords(open, "and")} by a second Service after it, for ${open.length === 1 ? "that port" : "those ports"} alone`;
    throw new Error(
      `${service.where} ${published.how}, so it publishes its ports outside the cluster's network, ${portWords(inside, "and")} among them. ` +
        publishedWhy(ns, opened, `${published.fix}${second}`, portWords(inside, "or")),
    );
  }
  // A container's port "to expose on the host" is held as a node port is.
  // Knative refuses one itself (`ContainerPortMask` in knative/serving's
  // `pkg/apis/serving/fieldmask.go`, read at knative-v1.24.0), so a knative
  // bundle's is left to Knative.
  for (const { label, objects } of files) for (const p of hostPorts(objects)) {
    if (p.protocol === "TCP" && opened.some((row) => isSelected(row.service.labels)(p.pod) && portNumbers(podSide(row.sp), [p.pod]).includes(p.port))) continue;
    throw new Error(
      `${label}: ${p.workload} container "${p.container}" sets hostPort ${JSON.stringify(p.value)}, a port "to expose on ` +
        `the host" (ContainerPort, core/v1), so it publishes its port ${JSON.stringify(p.port ?? null)} outside the cluster's network. ` +
        publishedWhy(ns, opened, "Remove hostPort", `port ${JSON.stringify(p.port ?? null)}`),
    );
  }
}

/** The node port a Service states for its port `sp`, or undefined where the cluster is to choose one. */
function statedNodePort({ where }, sp) {
  const np = sp.nodePort ?? undefined;
  if (np !== undefined && (!Number.isInteger(np) || np < 1 || np > 65535)) {
    throw new Error(`${where} port ${JSON.stringify(sp.name ?? sp.port ?? null)} has nodePort ${JSON.stringify(np)}, which is not an integer 1-65535`);
  }
  return np;
}

/**
 * What a kubernetes bundle's manifest says of the ports cluster.toml declares.
 *
 * @param {object} bundle with each port as a peer dials it in this env (`portsFor`)
 * @param {Array<{path: string, label: string, objects: object[]}>} files the manifest, every file of it
 * @param {{dialled: Set<string>}} reach `dialled`: the ports that microvm bundles dial, through a node port each, by name
 * @returns {{
 *   services: Array<{name: string, lacks: Map<string, string>}>, pods: object, podPorts: Map<string, Array<number | string>>,
 *   numbersIn: (name: string, pod?: ReturnType<typeof podTemplates>[number]) => Array<number | string>,
 *   nodePorts: Array<{port: string, hostPort: number}>,
 * }}
 *   `services` is each Service with the declared ports it does not present, and why. `pods` is a LabelSelector of the
 *   pods that answer at those ports, and `podPorts` which ports of theirs each is, as the Services write them, and
 *   `numbersIn` in one pod. `nodePorts` is each node port the manifest states for a port with `expose = "edge"`
 */
export function servicesOf(bundle, files, { dialled }) {
  const templates = podTemplates(files.flatMap((f) => f.objects));
  const services = servicesIn(bundle.name, files);
  const exposed = bundle.ports.filter(isExposed);
  const presented = exposed.flatMap((p) => presenting(bundle, files, services, p, templates));
  // A bundle that exposes no port (a job, a worker that only calls out) is
  // reached by nothing, and its pods are every pod in its namespace.
  const pods = presented.length === 0 ? {} : selectorOf(bundle, files, presented);
  const podPorts = new Map(exposed.map((p) => [p.name, [...new Set(presented.filter(({ port }) => port === p).map(({ sp }) => podSide(sp)))]]));
  holdRules(bundle, files, presented, podPorts, templates);
  // An edge into one of these is "none" (`strengthsIn`), and into any other port of
  // the bundle "policy", so nothing publishes that one.
  const opened = presented.filter(({ port }) => isOpen(port, dialled));
  holdInside(bundle.name, files, services, presented, opened, templates);
  const edge = presented.filter(({ port }) => port.expose === "edge");

  /**
   * Which numbers the declared port `name` is in `pod`: where the Services that
   * present it send to there. A pod that none of them selects, such as a worker
   * beside a web server, and none given, stand for the bundle: each number it is
   * in the pods that answer.
   */
  const numbersIn = (name, pod) => {
    const rows = presented.filter(({ port }) => port.name === name);
    const here = pod === undefined ? [] : rows.filter(({ service }) => isSelected(service.labels)(pod));
    const at = here.length > 0
      ? here.flatMap(({ sp }) => portNumbers(podSide(sp), [pod]))
      : rows.flatMap(({ service, sp }) => portNumbers(podSide(sp), podsBehind(templates, service.labels)));
    return [...new Set(at)];
  };

  return {
    services: services.map((service) => ({
      name: service.name,
      lacks: new Map(exposed.map((p) => [p.name, lackOf(service, p, templates)]).filter(([, lack]) => lack !== null)),
    })),
    pods,
    podPorts,
    numbersIn,
    nodePorts: services.filter(isOnNodes).flatMap((service) => service.ports.flatMap((sp) => {
      const port = openedBy(service, sp, edge, templates);
      const hostPort = port && statedNodePort(service, sp);
      return hostPort === undefined ? [] : [{ port: port.name, hostPort }];
    })),
  };
}

/**
 * The host port a microvm → kubernetes edge dials: the node port that one Service
 * of the bundle's states for its port `portName`. Cloister reads it from the
 * operator's manifest; it does not choose it, nor which of several it would be.
 *
 * @param {object} bundle with each port as a peer dials it in this env (`portsFor`)
 * @param {Array<{path: string, label: string, objects: object[]}>} files the manifest, every file of it
 * @param {string} portName
 * @param {Set<string>} dialled the ports that microvm bundles dial, this one among them, by name
 */
export function publishedHostPort(bundle, files, portName, dialled) {
  const templates = podTemplates(files.flatMap((f) => f.objects));
  const services = servicesIn(bundle.name, files);
  const presentedAt = (port) => presenting(bundle, files, services, port, templates);
  const presented = presentedAt(bundle.ports.find((p) => p.name === portName));
  const stated = presented
    .filter(({ service }) => isOnNodes(service))
    .map(({ service, sp }) => ({ service, hostPort: statedNodePort(service, sp) }))
    .filter(({ hostPort }) => hostPort !== undefined);
  if (stated.length === 1) return stated[0].hostPort;
  const where = `${wholeLabel(bundle.name, files)}: a microvm bundle dials port "${portName}" of bundle "${bundle.name}" at a node port on this host`;
  if (stated.length > 1) {
    throw new Error(
      `${where}, and more than one Service states one for it: ${stated.map(({ service, hostPort }) => `"${service.name}" (${hostPort})`).join(" and ")}. ` +
        `Cloister does not choose between them. Leave one`,
    );
  }
  // A Service publishes every port it has. So one may state the node port where each
  // of its ports is open, and where it has an address of its own.
  const opened = bundle.ports.filter((p) => isOpen(p, dialled)).flatMap(presentedAt);
  const whole = presented.map(({ service }) => service)
    .filter((service) => !service.headless && service.ports.every((sp) => openedBy(service, sp, opened, templates)));
  const one = whole.find(isOnNodes) ?? whole[0];
  throw new Error(
    `${where}, and no Service states one for it: ` +
      presented.map(({ service }) => `Service "${service.name}" ${isOnNodes(service) ? `states no nodePort for port "${portName}"` : 'has type "ClusterIP"'}`).join(" and ") +
      `. Cloister reads the port from the operator's manifest and does not choose it: ` +
      (one
        ? `state a \`nodePort\` on that port of Service "${one.name}"${isOnNodes(one) ? "" : ", with `type: NodePort`"}`
        : `add a Service of \`type: NodePort\` for port "${portName}" alone, with a \`nodePort\``),
  );
}
