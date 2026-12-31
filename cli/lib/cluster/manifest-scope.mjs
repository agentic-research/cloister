// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-scope.mjs — what a bundle's manifest holds that is the
// whole cluster's (ADR-0078 §15).
//
// A bundle has a namespace, and an object there is the bundle's alone. One that is
// in none holds for every bundle on the cluster: a ClusterRoleBinding gives an
// account its rights in each namespace, and a webhook may change what any bundle
// applies. So a manifest holds none of those, but for the bundle's own Namespace,
// and whoever runs the cluster applies what a bundle needs of them. The addresses of
// the cluster's network are no namespace's either. A Service answers at each that it
// lists in `externalIPs`, though another bundle's pod has it, and sends its callers to
// each that an EndpointSlice lists for it (both tried on kind 0.33.0), so a manifest
// lists none. Nor does it say what room a storage driver has, by which the scheduler
// places any bundle's pod. `cloister cluster k8s` holds each manifest to that
// (`holdManifests`, k8s-privileges.mjs).

import { ownMember } from "../../../src/wire/json-object.ts";
import { isObject } from "./manifest-objects.mjs";
import { SERVICE } from "./manifest-services.mjs";

/**
 * The kinds of Kubernetes' own, and of Knative's, whose objects are in no namespace,
 * by their API group and whatever the version: each that the API server of kind
 * 0.33.0, which is release 1.37.0, has with all of its APIs turned on, and the one
 * that Knative Serving 1.24.0 adds. An object of one that states a namespace is taken
 * all the same, and is in none. CI asks the servers it runs again
 * (dev/cluster-kinds.mjs).
 */
export const OF_THE_CLUSTER = Object.freeze(Object.entries({
  "": ["ComponentStatus", "Namespace", "Node", "PersistentVolume"],
  "admissionregistration.k8s.io": [
    "MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding", "MutatingWebhookConfiguration",
    "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding", "ValidatingWebhookConfiguration",
  ],
  "apiextensions.k8s.io": ["CustomResourceDefinition"],
  "apiregistration.k8s.io": ["APIService"],
  "authentication.k8s.io": ["SelfSubjectReview", "TokenReview"],
  "authorization.k8s.io": ["SelfSubjectAccessReview", "SelfSubjectRulesReview", "SubjectAccessReview"],
  "certificates.k8s.io": ["CertificateSigningRequest", "ClusterTrustBundle"],
  "flowcontrol.apiserver.k8s.io": ["FlowSchema", "PriorityLevelConfiguration"],
  "internal.apiserver.k8s.io": ["StorageVersion"],
  "networking.internal.knative.dev": ["ClusterDomainClaim"],
  "networking.k8s.io": ["IPAddress", "IngressClass", "ServiceCIDR"],
  "node.k8s.io": ["RuntimeClass"],
  "rbac.authorization.k8s.io": ["ClusterRole", "ClusterRoleBinding"],
  "resource.k8s.io": ["DeviceClass", "DeviceTaintRule", "ResourcePoolStatusRequest", "ResourceSlice"],
  "scheduling.k8s.io": ["PriorityClass"],
  "storage.k8s.io": ["CSIDriver", "CSINode", "StorageClass", "VolumeAttachment", "VolumeAttributesClass"],
  "storagemigration.k8s.io": ["StorageVersionMigration"],
}).flatMap(([group, kinds]) => kinds.map((kind) => Object.freeze({ group, kind }))));

const APART = "An object that is in no namespace is for whoever runs the cluster to apply, before these manifests and apart from them.";
const ADDRESSES = "The cluster gives a Service its addresses. Where callers outside it reach a port (expose = \"edge\") of a bundle placed kubernetes, give that port's Service " +
  "type LoadBalancer, or NodePort for a port of each node. One placed knative needs none for it, since Knative gives it a route. Whoever runs the cluster may apply a Service that lists " +
  "an address, apart from these manifests.";
const ENDS = "The cluster writes by itself which pods answer for a Service, from its selector. A program that calls a host outside the cluster is given that host's address, and needs no Service for it.";
const RIGHTS = "What a bundle's account may do in the bundle's own namespace is for a Role and a RoleBinding, which its manifest may hold.";
const CONTROLLER = "What answers for the whole cluster, such as a controller with kinds of its own, is no bundle: apply all of it apart, and name " +
  "its Service where a bundle calls it (kubernetesService, ADR-0069 §1).";
/** What else is to be done where a manifest holds an object of one of these kinds. */
const INSTEAD = Object.freeze({
  Namespace: "A Knative bundle's manifest may declare the Namespace that its Service states (metadata.namespace), and no other.",
  PersistentVolume: "A pod takes a PersistentVolume by a claim (persistentVolumeClaim), which its manifest may hold. " +
    "The volume is to name that claim (claimRef), since the first that fits takes one that names none, another bundle's too.",
  ClusterDomainClaim: "A bundle's manifest asks for a name outside the cluster by a DomainMapping. Whoever runs the cluster gives the bundle's namespace that " +
    "name, or lets each namespace take one (autocreate-cluster-domain-claims, in Knative's config-network).",
  ClusterRole: RIGHTS,
  ClusterRoleBinding: RIGHTS,
  APIService: CONTROLLER,
  CustomResourceDefinition: CONTROLLER,
  MutatingWebhookConfiguration: CONTROLLER,
  ValidatingWebhookConfiguration: CONTROLLER,
});

const isOfTheCluster = (obj) => OF_THE_CLUSTER.some((id) => isObject(obj, id));

/** The namespace that `obj` states and is in, or undefined where it states none or is of a kind that is in none. */
export const statedNamespace = (obj) => (isOfTheCluster(obj) ? undefined : obj.metadata?.namespace);

/** What an object of these kinds says is the cluster's to say, though it is in a namespace. */
const SAYS = Object.freeze([
  { group: "", kind: "Endpoints", what: "the addresses that", instead: ENDS },
  { group: "discovery.k8s.io", kind: "EndpointSlice", what: "the addresses that", instead: ENDS },
  { group: "storage.k8s.io", kind: "CSIStorageCapacity", what: "the room for storage that", instead: CONTROLLER },
].map(Object.freeze));
/** Whether `obj` is a Service that lists addresses for itself. The API takes none, `null` and an empty list as no address. */
const takesAddresses = (obj) => isObject(obj, SERVICE) && [ownMember(obj.spec, "externalIPs") ?? []].flat().length > 0;

/**
 * What of `objects` is the whole cluster's: each that is in no namespace, but for
 * the Namespace of the bundle they are of, and what one in a namespace says for the
 * cluster.
 *
 * @param {Array<object>} objects
 * @param {string} namespace the bundle's, or "" where its Knative Service states none
 * @returns {Array<{said: string, instead: string[]}>} what it is, and what to do in its place
 */
export const clusterWide = (objects, namespace) => objects.flatMap((o) => {
  const named = `${o.kind} ${JSON.stringify(o.metadata?.name ?? "<unnamed>")}`;
  if (takesAddresses(o)) return [{ said: `the addresses that ${named} lists (externalIPs)`, instead: [ADDRESSES] }];
  const says = SAYS.find((id) => isObject(o, id));
  if (says !== undefined) return [{ said: `${says.what} ${named} lists`, instead: [says.instead] }];
  if (!isOfTheCluster(o) || (o.kind === "Namespace" && namespace !== "" && o.metadata?.name === namespace)) return [];
  return [{ said: named, instead: [APART, INSTEAD[o.kind] ?? []].flat() }];
});
