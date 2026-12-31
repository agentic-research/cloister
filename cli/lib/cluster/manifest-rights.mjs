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
// release 1.37.0.

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { isObject } from "./manifest-objects.mjs";

const RBAC = "rbac.authorization.k8s.io";
const ROLE = Object.freeze({ group: RBAC, kind: "Role" });
const ROLE_BINDING = Object.freeze({ group: RBAC, kind: "RoleBinding" });

const list = (v) => (Array.isArray(v) ? v : []);
const quoted = (value) => JSON.stringify(value);
const named = (obj) => `${obj.kind} ${quoted(obj.metadata?.name ?? "<unnamed>")}`;

// ── What a rule gives ─────────────────────────────────────────────────────

const WRITE = Object.freeze(["update", "patch"]);
/**
 * The rights by which a program could undo what holds it, or reach past its bundle:
 * what it could do, the API group of the resources by which it could, and the verbs
 * that do it on each.
 *
 * A Namespace's labels change through its status and its finalizers too, and its
 * policies are deleted with it. The cluster's network knows a pod by the address
 * that its status states, so no policy holds one that states another. A Service
 * answers at each address that it says is its own, as one of `externalIPs` or by its
 * status, though another bundle's pod has it, or a host outside. An account may
 * write a Role and a binding that give no more than it has, unless it may `escalate`
 * the one or `bind` in the other.
 */
const TOO_MUCH = Object.freeze([
  {
    what: "change its Namespace", group: "",
    on: { namespaces: [...WRITE, "delete"], "namespaces/status": WRITE, "namespaces/finalize": ["update"], "*/status": WRITE, "*/finalize": ["update"] },
  },
  { what: "change the NetworkPolicies there", group: "networking.k8s.io", on: { networkpolicies: ["create", ...WRITE, "delete", "deletecollection"] } },
  { what: "change the address that its pods are known by", group: "", on: { "pods/status": WRITE, "*/status": WRITE } },
  { what: "take an address that is not its bundle's", group: "", on: { services: ["create", ...WRITE], "services/status": WRITE, "*/status": WRITE } },
  { what: "take rights that it was not given", group: RBAC, on: { roles: ["escalate", "bind"], clusterroles: ["bind"] } },
]);

/** Each such right that a Role's `rules` give, in words. A "*" is every group, resource or verb, and a group that is null the core one. */
const tooMuchIn = (rules) => list(rules).flatMap((rule, i) => {
  const [groups, resources, verbs] = ["apiGroups", "resources", "verbs"].map((field) => list(ownMember(rule, field)));
  return TOO_MUCH.filter(({ group }) => groups.some((given) => given === "*" || (given ?? "") === group)).flatMap(({ what, on }) => {
    const found = resources.flatMap((resource) => {
      const those = resource === "*" ? Object.values(on).flat() : ownMember(on, resource);
      const may = those === undefined ? [] : verbs.filter((verb) => verb === "*" || those.includes(verb));
      return may.length === 0 ? [] : [`${may.map(quoted).join(", ")} on ${quoted(resource)}`];
    });
    return found.length === 0 ? [] : [`${what} (rules[${i}]: ${found.join("; ")})`];
  });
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
 * @param {{namespace: string, beside: string[], files: Array<{objects: Array<object>}>}} bundle
 *   its namespace, or "" where its Knative Service states none, the names of the
 *   other bundles there, and its whole manifest
 * @returns {Array<{said: string, instead: string}>}
 */
export function rightsIn(objects, { namespace, beside, files }) {
  const whole = files.flatMap((f) => f.objects);
  const where = (obj) => obj.metadata?.namespace || namespace;
  const programs = (binding) => list(binding.subjects).filter(isRecord).map((subject) => ({ subject, of: programsOf(subject, where(binding)) })).filter(({ of }) => of !== undefined);
  const bindings = whole.filter((o) => isObject(o, ROLE_BINDING) && programs(o).length > 0);
  const binds = (binding, o) => isObject(o, ROLE) && ownMember(binding.roleRef, "kind") === "Role" && binding.roleRef.name === o.metadata?.name && where(binding) === where(o);
  return objects.flatMap((o) => {
    if (bindings.some((binding) => binds(binding, o))) return tooMuchIn(o.rules).map((what) => ({ said: `${named(o)} lets a program ${what}`, instead: INSTEAD.rule }));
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
