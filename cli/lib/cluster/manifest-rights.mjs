// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-rights.mjs — what a bundle's manifest lets programs do at
// their cluster's API server (ADR-0078 §15).
//
// A Role and a RoleBinding give whom they name rights over what is in their own
// namespace. What holds a bundle is there too: its Namespace, by which the API
// server refuses a pod that asks for what is its node's, and the NetworkPolicies
// that say who calls whom. So a manifest gives a program no right to change those,
// none that reaches past its bundle, and none by which it could give itself one. And
// it gives rights to its bundle's own programs alone, in a namespace that no other
// bundle is in. `cloister cluster k8s` holds each manifest to that (`holdManifests`,
// k8s-privileges.mjs).
//
// What each rule and each name gives a program was tried on kind 0.33.0, which is
// release 1.37.0, with Knative Serving 1.24.0, and where that release refuses it, on
// an older one.

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { KNATIVE_SERVICE, WAYS_IN } from "./knative-routes.mjs";
import { isObject } from "./manifest-objects.mjs";
import { WORKLOADS } from "./manifest-pods.mjs";

const RBAC = "rbac.authorization.k8s.io";
const ROLE = Object.freeze({ group: RBAC, kind: "Role" });
const ROLE_BINDING = Object.freeze({ group: RBAC, kind: "RoleBinding" });

const list = (v) => (Array.isArray(v) ? v : []);
const quoted = (value) => JSON.stringify(value);
const named = (obj) => `${obj.kind} ${quoted(obj.metadata?.name ?? "<unnamed>")}`;

// ── What a rule gives ─────────────────────────────────────────────────────

const EDIT = Object.freeze(["update", "patch"]);
const WRITE = Object.freeze(["create", ...EDIT]);
const REMOVE = Object.freeze(["delete", "deletecollection"]);
/** The right to write each of these kinds, as the table below has one: its `resource`, by its API group. */
const writing = (kinds) => kinds.reduce((all, { group, resource }) => ({ ...all, [group]: { ...all[group], [resource]: WRITE } }), {});
/** What to do for a program that is to run pods, beside taking the right out. */
const PLACED_KUBERNETES = "Or, where the program is to run pods, place its bundle kubernetes: the policies and the Namespace of such a bundle hold every pod there.";
/**
 * The rights by which a program could undo what holds it, or reach past its bundle:
 * what it could do, and the verbs that do it, on each resource by its API group. A
 * row with `placed` is about a bundle placed so alone, one with `gateway` about the
 * bundle that runs the gateway alone, and one with `instead` has more to say of what to
 * do.
 *
 * A Namespace's labels change through its status and its finalizers too, and its
 * policies are deleted with it. Whoever runs the cluster may hold how much it takes by
 * a quota and a limit, and have a pod of some priority admitted only where a quota
 * says so. The cluster's network knows a pod by the address that its status states,
 * so no policy holds one that states another. A Service answers at each address that
 * it says is its own, as one of `externalIPs` or by its status, though another
 * bundle's pod has it. It sends its callers to each that an EndpointSlice lists for
 * it, and, where it selects no pod, as a Knative revision's doesn't, to each of its
 * Endpoints. A kubernetes bundle's policies say who calls its pods, but for one that
 * Knative runs: that one was answered from outside the cluster in spite of them. No
 * policy says who calls a Knative bundle, so whatever leads callers there from outside
 * lets them in (knative-routes.mjs). Its namespace may hold what is no bundle's, so its
 * policy selects its Service's pods alone, by the label that Knative gives them, and its
 * Namespace asks for no level. No policy held a pod that its program made there, or
 * whose label the program took off, and a privileged one ran. The scheduler goes by what
 * an object in any namespace says of a storage driver's room. A claim has the device that
 * its status names, though another's has it (release 1.34.0; 1.37.0 asks for a right that
 * no Role gives). An account may write a Role and a binding that give no more than it has,
 * unless it may `escalate` the one or `bind` in the other.
 *
 * Of what Kubernetes itself has there, the cluster's own role `admin` writes none of
 * these but a NetworkPolicy, a Service and, in a Knative bundle's, what runs pods.
 */
const TOO_MUCH = Object.freeze([
  {
    what: "change its Namespace",
    on: { "": { namespaces: [...EDIT, "delete"], "namespaces/status": EDIT, "namespaces/finalize": ["update"], "*/status": EDIT, "*/finalize": ["update"] } },
  },
  { what: "change the NetworkPolicies there", on: { "networking.k8s.io": { networkpolicies: [...WRITE, ...REMOVE] } } },
  {
    what: "change the ResourceQuotas and LimitRanges there",
    on: { "": { resourcequotas: [...WRITE, ...REMOVE], "resourcequotas/status": EDIT, limitranges: [...EDIT, ...REMOVE], "*/status": EDIT } },
  },
  { what: "change what the gateway serves", gateway: true, on: { "": { configmaps: [...EDIT, ...REMOVE] } } },
  { what: "change the address that its pods are known by", on: { "": { "pods/status": EDIT, "*/status": EDIT } } },
  { what: "take an address that is not its bundle's", on: { "": { services: WRITE, "services/status": EDIT, "*/status": EDIT } } },
  { what: "send its callers to an address that is not its bundle's", on: { "": { endpoints: WRITE }, "discovery.k8s.io": { endpointslices: WRITE } } },
  { what: "have Knative run pods there", placed: "kubernetes", on: { "serving.knative.dev": { services: WRITE, configurations: WRITE, revisions: WRITE } } },
  { what: "run pods there that are not held as its bundle's are", placed: "knative", on: writing(WORKLOADS), instead: PLACED_KUBERNETES },
  {
    what: "add a container there that asks for what is its node's", placed: "knative", instead: PLACED_KUBERNETES,
    on: { "": { "pods/ephemeralcontainers": EDIT, "*/ephemeralcontainers": EDIT } },
  },
  { what: "publish its bundle outside the cluster", placed: "knative", on: writing([{ ...KNATIVE_SERVICE, resource: "services" }, ...WAYS_IN]) },
  { what: "say what room the cluster's storage has", on: { "storage.k8s.io": { csistoragecapacities: WRITE } } },
  { what: "take a device that another bundle holds", on: { "resource.k8s.io": { "resourceclaims/status": EDIT, "*/status": EDIT } } },
  { what: "take rights that it was not given", on: { [RBAC]: { roles: ["escalate", "bind"], clusterroles: ["bind"] } } },
]);

/**
 * Each such right that a Role's `rules` give a program of a bundle placed `kind`, which
 * runs the gateway or not, in words, those together that one part of a rule gives, and
 * what to do. A "*" is every group, resource or verb, and a group that is null the core
 * one.
 */
const tooMuchIn = (rules, { kind, runsGateway }) => list(rules).flatMap((rule, i) => {
  const [groups, resources, verbs] = ["apiGroups", "resources", "verbs"].map((field) => list(ownMember(rule, field)));
  const found = TOO_MUCH.filter(({ placed = kind, gateway = false }) => placed === kind && (runsGateway || !gateway)).flatMap(({ what, on, instead }) => {
    const there = Object.entries(on).filter(([group]) => groups.some((given) => given === "*" || (given ?? "") === group)).flatMap(([, of]) => Object.entries(of));
    const by = resources.flatMap((resource) => {
      const those = there.filter(([name]) => resource === "*" || resource === name).flatMap(([, doing]) => doing);
      const may = verbs.filter((verb) => (verb === "*" ? those.length > 0 : those.includes(verb)));
      return may.length === 0 ? [] : [`${may.map(quoted).join(", ")} on ${quoted(resource)}`];
    });
    return by.length === 0 ? [] : [{ what, by: by.join("; "), instead }];
  });
  return [...Map.groupBy(found, ({ by }) => by)].map(([by, those]) => ({
    said: `${those.map(({ what }) => what).join(", ")} (rules[${i}]: ${by})`, instead: [INSTEAD.rule, ...those.flatMap(({ instead }) => instead ?? [])],
  }));
});

// ── Whom a binding names ──────────────────────────────────────────────────

/** The names by which the API server knows every program that shows it a token, or every one that shows none. */
const EVERYBODY = Object.freeze(["Group system:serviceaccounts", "Group system:authenticated", "Group system:unauthenticated", "User system:anonymous"]);
/** And the ones by which it knows an account, and all of a namespace's. */
const ACCOUNTS = Object.freeze([/^User system:serviceaccount:([^:]+):[^:]+$/, /^Group system:serviceaccounts:([^:]+)$/]);

/**
 * Whose programs a binding's `subject` takes in: a namespace's, by its name, or
 * everybody's, which is `null`. It is undefined where the subject is a person, or a
 * group of people.
 *
 * @param {{kind?: string, name?: string, namespace?: string}} subject
 * @param {string} own the namespace of the binding, whose account is meant where none is stated
 */
function programsOf({ kind, name, namespace }, own) {
  if (kind === "ServiceAccount") return namespace || own;
  const known = `${kind} ${name}`;
  return EVERYBODY.includes(known) ? null : ACCOUNTS.map((shape) => shape.exec(known)?.[1]).find((of) => of !== undefined);
}

// ── A manifest, read ──────────────────────────────────────────────────────

/** What to do about each kind of thing found. */
const INSTEAD = Object.freeze({
  rule: 'Take each of those rights out of its Role. A "*" gives them too: name each resource and verb that the program needs. What is beyond its bundle is for ' +
    "whoever runs the cluster to give it, apart from these manifests.",
  role: "Write what the program may do as a Role in the bundle's manifest, and bind that.",
  others: "Name the bundle's own accounts in the binding, or a person. Whoever runs the cluster gives another program rights there, apart from these manifests.",
  shared: "A Role is over everything in its namespace. Give the bundle a namespace of its own: metadata.namespace, in each object of its manifest.",
});

/**
 * Where `objects`, those of one file of a bundle's manifest, give a program more
 * than rights over its own bundle: a Role by which a program that it is bound to
 * could undo what holds it or reach further, and a binding that takes in another
 * bundle's programs, is in a namespace with another bundle, or binds a Role that the
 * manifest does not hold. What is bound to people alone may say anything.
 *
 * @param {Array<object>} objects
 * @param {{kind: string, runsGateway: boolean, namespace: string, beside: string[], files: Array<{objects: Array<object>}>}} bundle
 *   how it is placed, whether it runs the gateway, its namespace, or "" where its
 *   Knative Service states none, the names of the other bundles there, and its whole
 *   manifest
 * @returns {Array<{said: string, instead: string | string[]}>}
 */
export function rightsIn(objects, { kind, runsGateway, namespace, beside, files }) {
  const whole = files.flatMap((f) => f.objects);
  const where = (obj) => obj.metadata?.namespace || namespace;
  const programs = (binding) => list(binding.subjects).filter(isRecord).map((subject) => ({ subject, of: programsOf(subject, where(binding)) })).filter(({ of }) => of !== undefined);
  const bindings = whole.filter((o) => isObject(o, ROLE_BINDING) && programs(o).length > 0);
  const binds = (binding, o) => isObject(o, ROLE) && ownMember(binding.roleRef, "kind") === "Role" && binding.roleRef.name === o.metadata?.name && where(binding) === where(o);
  return objects.flatMap((o) => {
    if (bindings.some((binding) => binds(binding, o))) return tooMuchIn(o.rules, { kind, runsGateway }).map(({ said, instead }) => ({ said: `${named(o)} lets a program ${said}`, instead }));
    if (!bindings.includes(o)) return [];
    return [
      ...programs(o).filter(({ of }) => of !== namespace).map(({ subject }) => ({
        said: `${named(o)} takes in ${subject.kind} ${quoted(subject.name)}${subject.namespace ? ` of namespace ${quoted(subject.namespace)}` : ""}`, instead: INSTEAD.others,
      })),
      ...(beside.length === 0 ? [] : [{
        said: `${named(o)} gives rights over what else its namespace holds: ${beside.map((name) => `bundle ${quoted(name)}`).join(", ")}`, instead: INSTEAD.shared,
      }]),
      ...(whole.some((role) => binds(o, role)) ? [] : [{
        said: `${named(o)} binds ${ownMember(o.roleRef, "kind")} ${quoted(ownMember(o.roleRef, "name"))}, which is no Role of the bundle's manifest`, instead: INSTEAD.role,
      }]),
    ];
  });
}
