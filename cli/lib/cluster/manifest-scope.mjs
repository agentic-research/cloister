// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-scope.mjs — which objects of a bundle's manifest are the
// whole cluster's, and in no namespace (ADR-0078 §15).
//
// A bundle has a namespace, and an object there is the bundle's alone. One that is
// in none holds for every bundle on the cluster: a ClusterRoleBinding gives an
// account its rights in each namespace, and a webhook may change what any bundle
// applies. So a manifest holds none of those, but for the bundle's own Namespace,
// and whoever runs the cluster applies what a bundle needs of them. `cloister
// cluster k8s` holds each manifest to that (`holdManifests`, k8s-privileges.mjs).

import { isObject } from "./manifest-objects.mjs";

/**
 * Kubernetes' own kinds whose objects are in no namespace, by their API group and
 * whatever the version: each that the API server of kind 0.33.0, which is release
 * 1.37.0, has with all of its APIs turned on. An object of one that states a
 * namespace is taken all the same, and is in none. CI asks the server it runs again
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
  "networking.k8s.io": ["IPAddress", "IngressClass", "ServiceCIDR"],
  "node.k8s.io": ["RuntimeClass"],
  "rbac.authorization.k8s.io": ["ClusterRole", "ClusterRoleBinding"],
  "resource.k8s.io": ["DeviceClass", "DeviceTaintRule", "ResourcePoolStatusRequest", "ResourceSlice"],
  "scheduling.k8s.io": ["PriorityClass"],
  "storage.k8s.io": ["CSIDriver", "CSINode", "StorageClass", "VolumeAttachment", "VolumeAttributesClass"],
  "storagemigration.k8s.io": ["StorageVersionMigration"],
}).flatMap(([group, kinds]) => kinds.map((kind) => Object.freeze({ group, kind }))));

const RIGHTS = "What a bundle's account may do in the bundle's own namespace is for a Role and a RoleBinding, which its manifest may hold.";
const CONTROLLER = "What answers for the whole cluster, such as a controller with kinds of its own, is no bundle: apply all of it apart, and name " +
  "its Service where a bundle calls it (kubernetesService, ADR-0069 §1).";
/** What else is to be done where a manifest holds an object of one of these kinds. */
const INSTEAD = Object.freeze({
  Namespace: "A Knative bundle's manifest may declare the Namespace that its Service states (metadata.namespace), and no other.",
  PersistentVolume: "A pod takes a PersistentVolume by a claim (persistentVolumeClaim), which its manifest may hold.",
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

/**
 * Each of `objects` that is the whole cluster's, but for the Namespace of the
 * bundle they are of.
 *
 * @param {Array<object>} objects
 * @param {string} namespace the bundle's, or "" where its Knative Service states none
 * @returns {Array<{said: string, instead?: string}>}
 */
export const clusterWide = (objects, namespace) => objects
  .filter((o) => isOfTheCluster(o) && !(o.kind === "Namespace" && namespace !== "" && o.metadata?.name === namespace))
  .map((o) => ({ said: `${o.kind} ${JSON.stringify(o.metadata?.name ?? "<unnamed>")}`, instead: INSTEAD[o.kind] }));
