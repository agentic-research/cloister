// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bundle's manifest may let a program do at its cluster's API server
// (ADR-0078 §15): what it does with its own bundle, and nothing that undoes what
// holds it there.
//
//   node --test cli/test/cluster/manifest-rights.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { bundle, declared, gatewayBundle, lowered } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, objectIn, objectsIn } from "../fixtures/parsed.mjs";

/** What `cluster k8s` makes of `bundles`, from the manifests `cluster lower` writes, each changed by its `edit`, and of these `extra` files beside them. */
async function k8s(bundles, edit = {}, extra = {}) {
  const { cluster, manifests } = await declared(bundles);
  for (const [name, change] of Object.entries(edit)) manifests[name] = editYaml(manifests[name], change);
  return lowered({ cluster, manifests: { ...manifests, ...extra } });
}

/** What it says of the rights that manifests give, a line each, and nothing where it takes them. */
async function saidOf(...given) {
  try {
    await k8s(...given);
    return [];
  } catch (error) {
    assert.match(error.message, /^a manifest gives rights at the cluster's API server to its bundle's own programs, .* \(ADR-0078 §15\)/, "another check refuses it");
    return error.message.split("\n").filter((line) => line.startsWith('  bundle "')).map((line) => line.trimStart());
  }
}

const GROUP = "rbac.authorization.k8s.io";
const object = (kind, name, more, metadata = {}) => ({ apiVersion: `${GROUP}/v1`, kind, metadata: { name, ...metadata }, ...more });
const role = (...rules) => object("Role", "app", { rules });
const rule = (apiGroups, resources, verbs) => ({ apiGroups: [apiGroups].flat(), resources: [resources].flat(), verbs: [verbs].flat() });
/** A binding of `ref`, the Role `app` unless it is another, to `subjects`: the account that a pod has when its manifest names none, unless they are others. */
const binding = (subjects = [ACCOUNT], ref = {}) => object("RoleBinding", "app", { roleRef: { apiGroup: GROUP, kind: "Role", name: "app", ...ref }, subjects });
const ACCOUNT = Object.freeze({ kind: "ServiceAccount", name: "default" });
const user = (name) => ({ apiGroup: GROUP, kind: "User", name });
const group = (name) => ({ apiGroup: GROUP, kind: "Group", name });
const holding = (...objects) => (docs) => { docs.push(...structuredClone(objects)); };
/** What is said of the Role `app` whose rules these are, and which the bundle's program is bound to. */
const given = (rules, placed = "kubernetes") => saidOf([bundle("app", placed)], { app: holding(role(...rules), binding()) });
/** And how it is said: `[what, i, by]` is what the rule `i` lets the program do, one thing or several, by one part of it. */
const lets = (...those) => those.map(([what, i, by]) => `bundle "app" manifest app.yaml: Role "app" lets a program ${[what].flat().join(", ")} (rules[${i}]: ${by})`);

const READ = rule("*", "*", ["get", "list", "watch"]);
const [WRITE, CHANGES] = [["update", "patch"], ["create", "update", "patch", "delete", "deletecollection"]];
const [NAMESPACE, POLICIES, QUOTAS, ADDRESS, TAKEN, SENT, KNATIVES, PODS, ADDED, OUTSIDE, ROOM, DEVICE, MORE] = [
  "change its Namespace", "change the NetworkPolicies there", "change the ResourceQuotas and LimitRanges there", "change the address that its pods are known by",
  "take an address that is not its bundle's", "send its callers to an address that is not its bundle's",
  "have Knative run pods there", "run pods there that are not held as its bundle's are", "add a container there that asks for what is its node's", "publish its bundle outside the cluster",
  "say what room the cluster's storage has", "take a device that another bundle holds", "take rights that it was not given",
];
/** Those that a program is refused, by how its bundle is placed. */
const ALL = Object.fromEntries([["kubernetes", KNATIVES], ["knative", PODS, ADDED, OUTSIDE]].map(([placed, ...those]) => [placed, [NAMESPACE, POLICIES, QUOTAS, ADDRESS, TAKEN, SENT, ...those, ROOM, DEVICE, MORE]]));

test("a program is given rights in its bundle's namespace by a Role that the manifest holds, in a kubernetes bundle and in a Knative one", async () => {
  const rules = [
    READ, rule("", ["secrets", "configmaps", "events", "serviceaccounts", "pods/exec", "serviceaccounts/token"], "*"), rule("coordination.k8s.io", "leases", CHANGES),
    rule("", ["pods", "services", "services/proxy", "endpoints"], ["get", "delete", "deletecollection"]), rule("discovery.k8s.io", "endpointslices", ["get", "delete", "deletecollection"]),
    rule(["apps", "batch"], "*", ["get", "delete", "deletecollection"]), rule(["apps", "batch"], ["deployments/scale", "jobs/status"], "*"), rule("example.com", "*", "*"),
    rule("serving.knative.dev", ["services", "configurations", "revisions", "routes", "domainmappings"], ["get", "delete"]),
    rule("storage.k8s.io", "csistoragecapacities", ["get", "delete", "deletecollection"]), rule("resource.k8s.io", ["resourceclaims", "resourceclaimtemplates"], "*"),
    // A Role and a binding that it writes give no more than it has, and an account that it acts as is its bundle's.
    rule(GROUP, ["roles", "rolebindings"], ["get", ...CHANGES]), rule("", "serviceaccounts", "impersonate"),
  ];
  // Who calls a kubernetes bundle is its policies' to say, whatever leads callers
  // there, and they hold each pod that its program runs, as its Namespace does.
  const also = {
    kubernetes: [
      rule("", ["pods", "pods/ephemeralcontainers", "replicationcontrollers"], "*"), rule(["apps", "batch"], "*", "*"),
      rule("serving.knative.dev", ["routes", "domainmappings", "services/status"], "*"), rule(["networking.k8s.io", "networking.internal.knative.dev"], "ingresses", "*"), rule("gateway.networking.k8s.io", "*", "*"),
    ],
    knative: [rule("serving.knative.dev", ["services/status", "configurations/status"], "*"), rule("gateway.networking.k8s.io", ["gateways", "backendtlspolicies", "httproutes/status"], "*")],
  };
  const inApp = { ...ACCOUNT, namespace: "app" };
  for (const placed of ["kubernetes", "knative"]) {
    // A Knative bundle's namespace is the one that its Service states.
    const stated = (docs) => { if (placed === "knative") objectIn(docs, "Service", "app").metadata.namespace = "app"; };
    for (const subject of [ACCOUNT, inApp, { ...ACCOUNT, namespace: "" }, { ...ACCOUNT, namespace: null }, user("system:serviceaccount:app:default"), group("system:serviceaccounts:app")]) {
      const edit = (docs) => { stated(docs); holding(role(...rules, ...also[placed]), binding([subject]))(docs); };
      assert.deepEqual(await saidOf([bundle("app", placed)], { app: edit }), [], `${JSON.stringify(subject)}, ${placed}`);
    }
  }
});

test("no program is given a right by which it could change what holds it there, reach past its bundle, or give itself another", async () => {
  const writes = (group, resources, what) => resources.map((resource) => [group, resource, ["create", ...WRITE], what]);
  const both = [
    ["", "namespaces", [...WRITE, "delete"], [NAMESPACE]], ["", "namespaces/status", WRITE, [NAMESPACE]], ["", "namespaces/finalize", ["update"], [NAMESPACE]], ["", "*/finalize", ["update"], [NAMESPACE]],
    ["", "resourcequotas", CHANGES, [QUOTAS]], ["", "resourcequotas/status", WRITE, [QUOTAS]], ["", "limitranges", [...WRITE, "delete", "deletecollection"], [QUOTAS]],
    ["", "pods/status", WRITE, [ADDRESS]], ["", "services/status", WRITE, [TAKEN]], ["", "*/status", WRITE, [NAMESPACE, QUOTAS, ADDRESS, TAKEN]],
    ["", "endpoints", ["create", ...WRITE], [SENT]], ["discovery.k8s.io", "endpointslices", ["create", ...WRITE], [SENT]],
    ["storage.k8s.io", "csistoragecapacities", ["create", ...WRITE], [ROOM]], ["resource.k8s.io", "resourceclaims/status", WRITE, [DEVICE]], ["resource.k8s.io", "*/status", WRITE, [DEVICE]],
    ["networking.k8s.io", "networkpolicies", CHANGES, [POLICIES]], [GROUP, "roles", ["escalate", "bind"], [MORE]], [GROUP, "clusterroles", ["bind"], [MORE]],
  ];
  // What Knative runs in a kubernetes bundle's namespace is called whatever the
  // policies there say. What leads callers to a Knative bundle no policy holds, nor a
  // pod in its namespace that is not its Service's.
  const rightsOf = {
    kubernetes: [...both, ...writes("", ["services"], [TAKEN]), ...writes("serving.knative.dev", ["services", "configurations", "revisions"], [KNATIVES])],
    knative: [
      ...both, ...writes("", ["services"], [TAKEN, OUTSIDE]), ...writes("serving.knative.dev", ["routes", "domainmappings"], [OUTSIDE]),
      ...writes("serving.knative.dev", ["services"], [PODS, OUTSIDE]), ...writes("serving.knative.dev", ["configurations", "revisions"], [PODS]),
      ...writes("", ["pods", "replicationcontrollers"], [PODS]), ...writes("apps", ["deployments", "statefulsets", "daemonsets", "replicasets"], [PODS]), ...writes("batch", ["jobs", "cronjobs"], [PODS]),
      ...["pods/ephemeralcontainers", "*/ephemeralcontainers"].map((resource) => ["", resource, WRITE, [ADDED]]),
      ...["networking.k8s.io", "networking.internal.knative.dev"].flatMap((group) => writes(group, ["ingresses"], [OUTSIDE])),
      ...writes("gateway.networking.k8s.io", ["httproutes", "grpcroutes", "tlsroutes", "tcproutes", "udproutes", "referencegrants"], [OUTSIDE]),
    ],
  };
  // In every group, a name gives what it does in each.
  const inEvery = (placed, resource, verb) => ALL[placed].filter((one) => rightsOf[placed].some(([, name, verbs, what]) => name === resource && (verb === "*" || verbs.includes(verb)) && what.includes(one)));
  assert.deepEqual(["kubernetes", "knative"].map((placed) => inEvery(placed, "services", "create")), [[TAKEN, KNATIVES], [TAKEN, PODS, OUTSIDE]]);
  for (const placed of ["kubernetes", "knative"]) for (const [apiGroup, resource, verbs, what] of rightsOf[placed]) for (const verb of [...verbs, "*"]) {
    for (const [of, all] of [[apiGroup, what], ["*", inEvery(placed, resource, verb)]]) {
      assert.deepEqual(await given([READ, rule(of, resource, verb)], placed), lets([all, 1, `"${verb}" on "${resource}"`]), `${verb} on ${resource} of ${JSON.stringify(of)}, ${placed}`);
    }
  }
  // The core group is one that is null too.
  assert.deepEqual(await given([rule([null], "namespaces", "patch")]), lets([NAMESPACE, 0, '"patch" on "namespaces"']));
  // A star gives each of them. Each is told by its rule, and by every name that gives it there.
  for (const placed of ["kubernetes", "knative"]) assert.deepEqual(await given([rule("*", "*", "*")], placed), lets([ALL[placed], 0, '"*" on "*"']), placed);
  assert.deepEqual(await given([rule("", "*", ["get", "patch"])]), lets([[NAMESPACE, QUOTAS, ADDRESS, TAKEN, SENT], 0, '"patch" on "*"']));
  assert.deepEqual(await given([rule("", "*", ["get", "create"])]), lets([[QUOTAS, TAKEN, SENT], 0, '"create" on "*"']));
  assert.deepEqual(await given([READ, rule(["", "networking.k8s.io"], ["namespaces", "pods", "networkpolicies", "*/status"], ["get", "patch", "delete"]), rule(GROUP, ["roles", "clusterroles"], ["bind", "escalate"])]), lets(
    [NAMESPACE, 1, '"patch", "delete" on "namespaces"; "patch" on "*/status"'], [POLICIES, 1, '"patch", "delete" on "networkpolicies"'],
    [[QUOTAS, ADDRESS, TAKEN], 1, '"patch" on "*/status"'], [MORE, 2, '"bind", "escalate" on "roles"; "bind" on "clusterroles"'],
  ));
});

test("a program in the gateway's bundle is given no right to change what the gateway serves, and another bundle's may change its own ConfigMaps", async () => {
  const may = (rules, of) => saidOf([of], { app: holding(role(...rules), binding()) });
  const configMaps = (...verbs) => rule("", "configmaps", verbs);
  const SERVES = "change what the gateway serves";
  for (const verb of ["update", "patch", "delete", "deletecollection"]) {
    assert.deepEqual(await may([configMaps("get", verb)], gatewayBundle("app")), lets([SERVES, 0, `"${verb}" on "configmaps"`]), verb);
    assert.deepEqual(await may([configMaps("get", verb)], bundle("app")), [], verb);
  }
  assert.deepEqual(await may([configMaps("get", "list", "watch", "create")], gatewayBundle("app")), [], "what it makes beside that, and reads, is its own");
  assert.deepEqual(await may([rule("*", "configmaps", "*")], gatewayBundle("app")), lets([SERVES, 0, '"*" on "configmaps"']));
});

test("a rule gives what the API server takes it to give: an exact name, in lower case, or a star alone", async () => {
  const [policies, networking] = ["networkpolicies", "networking.k8s.io"];
  for (const one of [
    rule(networking, policies, ["Delete", "DELETE", "del*", "get"]), ...["NetworkPolicies", "networkpolicy", "netpol", "networkpolicies/*", "*/*", "network*"].map((resource) => rule(networking, resource, "delete")),
    ...["Networking.k8s.io", "networking.k8s.io/v1", "*.k8s.io", "extensions", ""].map((apiGroup) => rule(apiGroup, policies, "delete")),
    rule("example.com", ["namespaces", policies, "resourcequotas", "roles", "pods/status", "services", "endpoints", "endpointslices", "routes", "csistoragecapacities"], "*"), rule("", [policies, "endpointslices", "roles", "clusterroles"], "*"),
    rule([networking, "discovery.k8s.io", GROUP], ["namespaces", "resourcequotas", "limitranges", "pods/status", "services", "endpoints", "resourceclaims/status"], "*"),
    // A verb that the resource does not have, or that gives nothing there, is no right either.
    rule(GROUP, "clusterroles", "escalate"), rule("", ["namespaces", "namespaces/status", "namespaces/finalize", "pods/status"], ["create", "deletecollection"]), rule("", ["namespaces/finalize", "*/finalize"], "patch"),
    rule("", ["services/status", "resourcequotas/status", "limitranges"], "create"),
    { apiGroups: null, resources: null, verbs: ["*"] }, null,
  ]) assert.deepEqual(await given([one]), [], JSON.stringify(one));
  // What runs a pod does so in its own group alone.
  for (const one of [
    rule("", ["deployments", "jobs", "configurations", "ephemeralcontainers", "pods/exec"], "*"), rule("apps", ["pods", "jobs", "replicationcontrollers", "deployments/scale"], "*"), rule("batch", ["pods", "deployments"], "*"),
    rule(["extensions", "eventing.knative.dev"], "*", "*"), rule("", ["pods/ephemeralcontainers", "*/ephemeralcontainers"], ["get", "create", "delete"]),
  ]) assert.deepEqual(await given([one], "knative"), [], JSON.stringify(one));
  for (const rules of [undefined, null, []]) assert.deepEqual(await saidOf([bundle("app")], { app: holding(object("Role", "app", { rules }), binding()) }), []);
});

test("a Role that people alone are bound to may let them do anything, and one that is bound to a program with them may not", async () => {
  const everything = role(rule("*", "*", "*"));
  const people = [user("ada"), group("ops"), group("system:masters"), user("system:serviceaccount"), group("system:serviceaccounts:"), group("System:Authenticated"), user("system:authenticated"), group("system:anonymous")];
  for (const bindings of [[], [binding([])], [object("RoleBinding", "app", { roleRef: { kind: "Role", name: "app" } })], [binding(people)], [binding(people, { kind: "ClusterRole", name: "admin" })]]) {
    assert.deepEqual(await saidOf([bundle("app")], { app: holding(everything, ...bindings) }), [], JSON.stringify(bindings));
  }
  const told = lets([ALL.kubernetes, 0, '"*" on "*"']);
  assert.deepEqual(await saidOf([bundle("app")], { app: holding(everything, binding([...people, ACCOUNT])) }), told);
  // By any of its bindings.
  assert.deepEqual(await saidOf([bundle("app")], { app: holding(everything, binding(people), { ...binding(), metadata: { name: "too" } }) }), told);
  assert.deepEqual(await saidOf([bundle("app")], { app: holding(role(READ), { ...everything, metadata: { name: "all" } }, binding(), { ...binding(people, { name: "all" }), metadata: { name: "all" } }) }), []);
});

test("a binding takes in no program but its bundle's own, by whichever name", async () => {
  const others = [
    [{ ...ACCOUNT, namespace: "db" }, 'ServiceAccount "default" of namespace "db"'], [{ ...ACCOUNT, namespace: "monitoring" }, 'ServiceAccount "default" of namespace "monitoring"'],
    ...["system:serviceaccount:db:default", "system:anonymous"].map((name) => [user(name), `User "${name}"`]),
    ...["system:serviceaccounts", "system:serviceaccounts:db", "system:authenticated", "system:unauthenticated"].map((name) => [group(name), `Group "${name}"`]),
  ];
  for (const placed of ["kubernetes", "knative"]) for (const [subject, said] of others) {
    const told = [`bundle "app" manifest app.yaml: RoleBinding "app" takes in ${said}`];
    assert.deepEqual(await saidOf([bundle("app", placed), bundle("db")], { app: holding(role(READ), binding([group("ops"), ACCOUNT, subject])) }), told, `${said}, ${placed}`);
  }
  // A Knative bundle whose Service states no namespace is in no named one: neither is a program that a binding names by one.
  const [named, unnamed] = [(docs) => { for (const { metadata } of docs) metadata.namespace = "web"; }, (docs) => { for (const { metadata } of docs) delete metadata.namespace; }];
  const inWeb = [role(READ), binding([{ ...ACCOUNT, namespace: "web" }])];
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: (docs) => { holding(...inWeb)(docs); named(docs); } }), []);
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: (docs) => { holding(...inWeb)(docs); unnamed(docs); } }), ['bundle "app" manifest app.yaml: RoleBinding "app" takes in ServiceAccount "default" of namespace "web"']);
});

test("a program is bound to a Role of its bundle's manifest, in any file of it, and to nothing whose rules are elsewhere", async () => {
  const binds = (what) => [`bundle "app" manifest app.yaml: RoleBinding "app" binds ${what}, which is no Role of the bundle's manifest`];
  for (const [kind, name] of [["ClusterRole", "view"], ["ClusterRole", "app"], ["Role", "elsewhere"]]) {
    assert.deepEqual(await saidOf([bundle("app")], { app: holding(role(READ), binding(undefined, { kind, name })) }), binds(`${kind} "${name}"`));
  }
  // Another bundle's Role is not its own.
  assert.deepEqual(await saidOf([bundle("app"), bundle("db")], { app: holding(binding()), db: holding(role(READ)) }), binds('Role "app"'));
  // Nor is one of another namespace, as a Knative bundle whose Service states none may hold.
  const apart = (docs) => {
    holding({ ...role(rule("*", "*", "*")), metadata: { name: "app", namespace: "two" } }, { ...binding(), metadata: { name: "app", namespace: "one" } })(docs);
    delete objectIn(docs, "Service", "app").metadata.namespace;
  };
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: apart }), ['bundle "app" manifest app.yaml: RoleBinding "app" takes in ServiceAccount "default"', ...binds('Role "app"')]);
  const listing = (one, ...files) => ({ ...one, placements: one.placements.map((row) => ({ ...row, extraManifests: files })) });
  const rights = (...rules) => editYaml("", holding(role(...rules)));
  assert.deepEqual(await saidOf([listing(bundle("app"), "rights.yaml")], { app: holding(binding()) }, { rights: rights(READ) }), []);
  assert.deepEqual(await saidOf([listing(bundle("app"), "rights.yaml")], { app: holding(binding()) }, { rights: rights(rule("", "namespaces", "patch")) }), [
    `bundle "app" manifest rights.yaml: Role "app" lets a program ${NAMESPACE} (rules[0]: "patch" on "namespaces")`,
  ]);
});

test("a program is given no right in a namespace that another bundle is in", async () => {
  const fns = [bundle("app", "knative"), bundle("fn", "knative")];
  const inNamespace = (namespace, ...objects) => (docs) => {
    holding(...objects)(docs);
    for (const { metadata } of docs) if (namespace === undefined) delete metadata.namespace; else metadata.namespace = namespace;
  };
  const over = (...names) => [`bundle "app" manifest app.yaml: RoleBinding "app" gives rights over what else its namespace holds: ${names.map((name) => `bundle "${name}"`).join(", ")}`];
  const rights = [role(READ), binding()];
  for (const shared of ["stack", undefined]) assert.deepEqual(await saidOf(fns, { app: inNamespace(shared, ...rights), fn: inNamespace(shared) }), over("fn"), String(shared));
  assert.deepEqual(await saidOf([...fns, bundle("other", "knative")], { app: inNamespace("stack", ...rights), fn: inNamespace("stack"), other: inNamespace("stack") }), over("fn", "other"));
  assert.deepEqual(await saidOf(fns, { app: inNamespace("app", ...rights), fn: inNamespace("stack") }), []);
  // People may be given rights there, and so may nobody.
  assert.deepEqual(await saidOf(fns, { app: inNamespace("stack", role(READ), binding([group("ops")])), fn: inNamespace("stack") }), []);
  // One export of the whole stack is each bundle's manifest, and is told for each.
  const { manifests } = await declared(fns);
  const stack = (docs) => { docs.length = 0; docs.push(...objectsIn(manifests.app), ...objectsIn(manifests.fn)); inNamespace("stack", ...rights)(docs); };
  assert.deepEqual(await saidOf(fns, { app: stack, fn: stack }), [...over("fn"), 'bundle "fn" manifest fn.yaml: RoleBinding "app" gives rights over what else its namespace holds: bundle "app"']);
});

test("the refusal names each such right at once, with what to do, and a manifest that does it is taken", async () => {
  const wide = [role(rule(["", "networking.k8s.io"], "*", "*")), binding([ACCOUNT, group("system:authenticated")]), { ...binding(undefined, { kind: "ClusterRole", name: "view" }), metadata: { name: "views" } }];
  const RULE = "a manifest gives rights at the cluster's API server to its bundle's own programs, over their own bundle, and none by which one could undo what holds it (ADR-0078 §15). These go further:";
  const TAKE = `Take each of those rights out of its Role. A "*" gives them too: name each resource and verb that the program needs. What is beyond its bundle is for \
whoever runs the cluster to give it, apart from these manifests.`;
  await assert.rejects(k8s([bundle("app")], { app: holding(...wide) }), new Error(`\
${RULE}
  bundle "app" manifest app.yaml: Role "app" lets a program ${NAMESPACE}, ${POLICIES}, ${QUOTAS}, ${ADDRESS}, ${TAKEN}, ${SENT} (rules[0]: "*" on "*")
  bundle "app" manifest app.yaml: RoleBinding "app" takes in Group "system:authenticated"
  bundle "app" manifest app.yaml: RoleBinding "views" binds ClusterRole "view", which is no Role of the bundle's manifest
${TAKE}
Name the bundle's own accounts in the binding, or a person. Whoever runs the cluster gives another program rights there, apart from these manifests.
Write what the program may do as a Role in the bundle's manifest, and bind that.`));
  const narrow = [
    role(rule("", ["pods", "configmaps"], ["get", "list", "watch", "patch"])), binding(), { ...role(READ), metadata: { name: "views" } }, { ...binding(undefined, { name: "views" }), metadata: { name: "views" } },
  ];
  assert.deepEqual(await saidOf([bundle("app")], { app: holding(...narrow) }), []);
  // A program that is to run pods has another way: its bundle placed kubernetes, whose policies and Namespace hold them.
  const PLACE = "Or, where the program is to run pods, place its bundle kubernetes: the policies and the Namespace of such a bundle hold every pod there.";
  const [jobs, added] = [rule("batch", "jobs", "create"), rule("", "pods/ephemeralcontainers", "patch")];
  for (const [rules, ...those] of [
    [[jobs], [PODS, 0, '"create" on "jobs"']], [[rule("", "*", "create")], [[QUOTAS, TAKEN, SENT, PODS, OUTSIDE], 0, '"create" on "*"']],
    // And it is said once.
    [[added, jobs], [ADDED, 0, '"patch" on "pods/ephemeralcontainers"'], [PODS, 1, '"create" on "jobs"']], [[added], [ADDED, 0, '"patch" on "pods/ephemeralcontainers"']],
  ]) {
    const told = [RULE, ...lets(...those).map((line) => `  ${line}`), TAKE, PLACE].join("\n");
    await assert.rejects(k8s([bundle("app", "knative")], { app: holding(role(...rules), binding()) }), new Error(told));
  }
  assert.deepEqual(await saidOf([bundle("app")], { app: holding(role(jobs, added), binding()) }), []);
  // It is said after what is the whole cluster's, a ClusterRole that is bound in the same manifest among it.
  await assert.rejects(k8s([bundle("app")], { app: holding(object("ClusterRole", "app", { rules: [READ] }), binding(undefined, { kind: "ClusterRole" })) }), (error) => {
    const [first, second] = error.message.split(`\n${RULE}\n`);
    assert.match(first, /^a bundle's manifest holds what is in its own namespace, .*\n {2}bundle "app" manifest app\.yaml: ClusterRole "app"\n/);
    assert.equal(second, `  bundle "app" manifest app.yaml: RoleBinding "app" binds ClusterRole "app", which is no Role of the bundle's manifest
Write what the program may do as a Role in the bundle's manifest, and bind that.`);
    return true;
  });
});
