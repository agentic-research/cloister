// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/knative-routes.mjs — what brings callers from outside the cluster to
// a Knative bundle (ADR-0070 §2).
//
// Knative gives each Service a route, which answers outside the cluster unless the
// Service says by a label that it is the cluster's alone. `expose` on the bundle's port
// says which is meant, and `cloister cluster k8s` holds the label to it
// (`inspectKnative`, emit-k8s.mjs). No NetworkPolicy says who may call a Knative
// bundle, as one does for a kubernetes bundle. So any other object that leads callers
// to its Service or its pods lets them in, whatever the port says. A Knative bundle's
// manifest holds none but a route of Knative's to a Service whose port says so
// (`holdManifests`, k8s-privileges.mjs).
//
// What each of them does was tried on kind 0.33.0 with Knative Serving 1.24.0. Of the
// Gateway API that was an HTTPRoute and a ReferenceGrant, with Envoy Gateway 1.10.1.

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { isObject } from "./manifest-objects.mjs";
import { SERVICE, isOnNodes } from "./manifest-services.mjs";

const ofKnative = (kind) => Object.freeze({ group: "serving.knative.dev", kind });
export const KNATIVE_SERVICE = ofKnative("Service");
const ROUTE = ofKnative("Route");
const CONFIGURATION = ofKnative("Configuration");
/** What Knative runs pods of: a Service has it make a Configuration, and that a Revision. */
export const KNATIVE_WORKLOADS = Object.freeze([KNATIVE_SERVICE, CONFIGURATION, ofKnative("Revision")]);

/** The label, and its value, by which a Knative Service, or a Route, answers inside the cluster alone. */
export const KNATIVE_VISIBILITY_LABEL = "networking.knative.dev/visibility";
export const KNATIVE_CLUSTER_LOCAL = "cluster-local";
export const isClusterLocal = (obj) => ownMember(obj.metadata?.labels, KNATIVE_VISIBILITY_LABEL) === KNATIVE_CLUSTER_LOCAL;

const list = (v) => (Array.isArray(v) ? v : []);

/** What to do about each kind of them. */
const BY_NAME = 'Where a bundle\'s port has expose = "edge", a DomainMapping may name its Knative Service (spec.ref), and a Route its Configuration ' +
  `(configurationName), which has that Service's name. A Route with the label ${KNATIVE_VISIBILITY_LABEL}: ${KNATIVE_CLUSTER_LOCAL} leads nobody in from outside.`;
const MADE = "Knative makes an Ingress of its own (networking.internal.knative.dev) of each Route.";
const IN_FRONT = "Knative's own ingress is what answers for a Knative Service. Whoever runs the cluster may put another in front of that, apart from these manifests.";

/** What an object of Knative's names, as a reference to an object: a `Route` in its `traffic`, and a DomainMapping by its `ref`. */
const splitBetween = ({ traffic }) => list(traffic).filter(isRecord).map(({ configurationName, revisionName }) =>
  ({ apiVersion: "serving.knative.dev/v1", ...(configurationName ? { kind: "Configuration", name: configurationName } : { kind: "Revision", name: revisionName }) }));
const namedBy = ({ ref }) => [ref].filter(isRecord);

/**
 * Each kind of object that leads callers from outside the cluster to a Service of its
 * namespace, or to that Service's pods: the `resource` it is at the API server, `when`
 * one does, and what it leads `to` by name, where that may be a Knative Service.
 *
 * An Ingress, and each kind of the Gateway API's routes, leads to a core Service, and
 * that to whichever pods and port it says. For a Knative bundle nothing holds that.
 */
export const WAYS_IN = Object.freeze([
  { ...ROUTE, resource: "routes", when: (o) => !isClusterLocal(o), to: splitBetween, instead: BY_NAME },
  { ...ofKnative("DomainMapping"), resource: "domainmappings", to: namedBy, instead: BY_NAME },
  { group: "networking.internal.knative.dev", kind: "Ingress", resource: "ingresses", instead: MADE },
  { group: "networking.k8s.io", kind: "Ingress", resource: "ingresses", instead: IN_FRONT },
  ...["HTTPRoute", "GRPCRoute", "TLSRoute", "TCPRoute", "UDPRoute"].map((kind) => ({ group: "gateway.networking.k8s.io", kind, resource: `${kind.toLowerCase()}s`, instead: IN_FRONT })),
  // Lets a route of another namespace lead to a Service here.
  {
    group: "gateway.networking.k8s.io", kind: "ReferenceGrant", resource: "referencegrants",
    when: ({ spec }) => list(ownMember(spec, "to")).some((to) => ownMember(to, "kind") === "Service"), instead: IN_FRONT,
  },
  { ...SERVICE, resource: "services", when: ({ spec }) => isOnNodes({ type: ownMember(spec, "type") }), instead: IN_FRONT },
].map(Object.freeze));

/** What Knative gives the name of the Service that it makes it of. A Revision has another. */
const NAMED_AFTER_IT = Object.freeze([KNATIVE_SERVICE, ROUTE, CONFIGURATION]);

/**
 * Which of `objects`, those of a Knative bundle's manifest, lead callers from outside
 * the cluster to a Service or to pods, but for a Route or a DomainMapping of Knative
 * Services that answer there.
 *
 * @param {Array<object>} objects
 * @param {(object: object) => string[]} publishedBeside the names of the Knative
 *   Services in an object's namespace whose bundles' ports have expose = "edge"
 * @returns {Array<{said: string, instead: string}>} each such object, or each thing it
 *   leads to, and what to do in its place
 */
export const otherWaysIn = (objects, publishedBeside) => objects.flatMap((o) => {
  const way = WAYS_IN.find((id) => isObject(o, id));
  if (way === undefined || way.when?.(o) === false) return [];
  const named = `${o.kind} ${JSON.stringify(o.metadata?.name ?? "<unnamed>")}`;
  if (way.to === undefined) return [{ said: `${named}${isObject(o, SERVICE) ? `, of type ${o.spec.type}` : ""}`, instead: way.instead }];
  return way.to(isRecord(o.spec) ? o.spec : {}).map(({ apiVersion, ...to }) => ({ ...to, apiVersion: `${apiVersion ?? ""}` }))
    .map((to) => ({ ...to, isKnatives: NAMED_AFTER_IT.some((id) => isObject(to, id)) }))
    .filter(({ isKnatives, name }) => !(isKnatives && publishedBeside(o).includes(name)))
    .map(({ apiVersion, kind, name }) => ({ said: `${named}, which leads to ${kind} ${JSON.stringify(name ?? "<unnamed>")} (${apiVersion || "no apiVersion"})`, instead: way.instead }));
});
