// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/k8s-privileges.mjs — what a bundle's pods keep of root's
// rights on Kubernetes, and what its manifest asks for of the node they run on, of
// their cluster's API server and of the cluster (ADR-0078 §11, §12, §14 and §15).
//
// A runtime gives each container some of root's rights, unless its manifest takes
// them away. A manifest that `cloister cluster lower` writes takes away each that
// its bundle does not declare (`securityContext`). One that an operator wrote is
// copied unchanged by `cloister cluster k8s`, which holds it to the same
// (`holdManifests`): a container keeps what its bundle declares, and no pod asks
// for what is its node's. The node is the platform's, and every bundle is a guest
// there (ADR-0080). A pod holds a token for the API server where its bundle
// declares that it calls that server, and nowhere else (manifest-tokens.mjs). A
// manifest holds no object that is the whole cluster's (manifest-scope.mjs), and lets
// no program undo what holds it (manifest-rights.mjs). What it starts its bundle with
// (manifest-starts.mjs), the state it gives that (manifest-state.mjs) and what the
// gateway serves (manifest-gateway.mjs) are the bundle's, and `holdManifests` refuses
// each of them with the rest, all at once.
//
// A bundle may have pods that no manifest shows: a controller makes them, or its
// own program does. So the Namespace that `cluster k8s` writes has the API server
// refuse each that asks for what is its node's (`GUESTS_ONLY`), by Kubernetes' own
// rules for that. What those refuse is refused here too, or, of a port that is
// opened on the node, where cluster.toml does not declare it (emit-k8s.mjs). A
// table of pods holds it to that, each with what an API server answered of it
// (cli/test/fixtures/pod-levels.mjs), and CI asks one again (dev/pod-levels.mjs).

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { documentText, yamlNode } from "../yaml-text.mjs";
import { GATEWAY_MOUNT } from "./gateway-host.mjs";
import { metadataOf } from "./k8s-policies.mjs";
import { otherWaysIn } from "./knative-routes.mjs";
import { podsIn } from "./manifest-pods.mjs";
import { rightsIn } from "./manifest-rights.mjs";
import { clusterWide } from "./manifest-scope.mjs";
import { tokensIn } from "./manifest-tokens.mjs";
import { FIRST_OPEN_PORT, LOW_PORTS, rightsKept } from "./privileges.mjs";
import { STATE_PATH } from "./state.mjs";

const list = (v) => (Array.isArray(v) ? v : []);
const quoted = (value) => JSON.stringify(value);
/** "a", "a and b", "a, b and c". */
const all = (items) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

// ── What a container keeps ────────────────────────────────────────────────

/**
 * The rights a container runtime gives a container whose manifest names none,
 * by the names Linux gives them: containerd's, as kind 0.33.0 gives them.
 */
const RUNTIME_RIGHTS = Object.freeze([
  "AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD",
  "NET_BIND_SERVICE", "NET_RAW", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT",
]);

/** The profiles that hold a container: its runtime's, and one that whoever runs the node keeps there. */
const HOLDING = Object.freeze(["RuntimeDefault", "Localhost"]);

/**
 * A container's `securityContext`: the rights its program keeps (ADR-0078 §11),
 * no way to gain another, and the filter on system calls that a runtime applies
 * to a container unless Kubernetes tells it not to, which is its default. A
 * bundle that needs root is started as user 0, whatever user its image names.
 *
 * Kubernetes takes every right from a container and gives back those it keeps.
 * Knative 1.24.0 refuses a Service that gives its container a right, so one
 * that keeps any has the runtime's others taken from it by name.
 *
 * @param {{root: boolean, rights: string[]}} declared whether the bundle needs
 *   root, and the rights its program keeps (`rightsKept`, privileges.mjs)
 * @param {"kubernetes" | "knative"} kind
 */
export function securityContext({ root, rights }, kind) {
  const capabilities = kind === "knative" && rights.length > 0
    ? { drop: RUNTIME_RIGHTS.filter((right) => !rights.includes(right)) }
    : { ...(rights.length > 0 ? { add: rights } : {}), drop: ["ALL"] };
  return {
    ...(root ? { runAsUser: 0 } : {}),
    allowPrivilegeEscalation: false,
    capabilities,
    seccompProfile: { type: "RuntimeDefault" },
  };
}

/** The rights a container's `securityContext` gives its program, and those it takes. */
const rightsStated = (spec) => ["add", "drop"].map((key) => list(ownMember(ownMember(ownMember(spec, "securityContext"), "capabilities"), key)));

/**
 * What the manifest of a program that needs root (`needsRoot`, ADR-0078 §11) does
 * not give it, in words: to start as user 0, and each of root's rights over files
 * and users. Which user an image names is not shown, so one that states no user is
 * said too.
 *
 * @param {ReturnType<typeof podsIn>[number]} pod
 * @param {{spec: object}} container the one of its containers that runs the program
 * @returns {string[]}
 */
export function withheldFromRoot({ spec: pod }, { spec }) {
  const [added, dropped] = rightsStated(spec);
  const lost = rightsKept({ root: true, ports: [] }).filter((right) => !added.includes(right) && (dropped.includes("ALL") || dropped.includes(right)));
  const user = ownMember(ownMember(spec, "securityContext"), "runAsUser") ?? ownMember(ownMember(pod, "securityContext"), "runAsUser");
  return [
    ...(user === 0 ? [] : ["does not say that it starts as user 0 (runAsUser)"]),
    ...(lost.length === 0 ? [] : [`drops ${lost.join(", ")} (capabilities)`]),
  ];
}

/**
 * Each container of `objects` that keeps a right which is none of `rights`, may
 * gain one, or has nothing that filters its system calls.
 *
 * A right is read as the API writes its name. A runtime may take `all` for `ALL`
 * and passes over `CAP_ALL` (tried on kind 0.33.0), so another spelling is read as
 * dropping nothing.
 */
const keptUndeclared = (objects, { rights }) => podsIn(objects).flatMap(({ workload, spec: pod, containers }) => containers.flatMap(({ name, spec }) => {
  const own = ownMember(spec, "securityContext");
  const [added, dropped] = rightsStated(spec);
  const undeclared = (those) => those.filter((right) => !rights.includes(right));
  const left = dropped.includes("ALL") ? [] : undeclared(RUNTIME_RIGHTS).filter((right) => !dropped.includes(right));
  const more = undeclared(added);
  const profile = ownMember(own, "seccompProfile") ?? ownMember(ownMember(pod, "securityContext"), "seccompProfile");
  const said = [
    ...(left.length === 0 ? [] : [`${dropped.length === 0 ? "drops none of the rights its runtime gives" : `does not drop ${left.join(", ")}`} (capabilities.drop)`]),
    ...(more.length === 0 ? [] : [`adds ${more.join(", ")} (capabilities.add)`]),
    ...(ownMember(own, "allowPrivilegeEscalation") === false ? [] : ["may gain rights (allowPrivilegeEscalation)"]),
    ...(HOLDING.includes(ownMember(profile, "type")) ? [] : ["has no filter on its system calls (seccompProfile)"]),
  ];
  const instead = more.includes(LOW_PORTS)
    ? `${LOW_PORTS} is for a container that answers a port below ${FIRST_OPEN_PORT}, and its bundle declares that port ([[bundles.ports]]).`
    : undefined;
  return said.length === 0 ? [] : [{ said: `${workload} container ${quoted(name)} ${all(said)}`, instead }];
}));

// ── What a pod asks for ───────────────────────────────────────────────────

/** `rules`, for the fields under `path`. */
const under = (path, rules) => rules.map(([field, ...rule]) => [`${path}.${field}`, ...rule]);

/** Of what Kubernetes gives a list of, one that is not on it. */
const offTheList = (thing, level = "baseline") => ({ what: `${thing} that Kubernetes' level "${level}" admits for no pod` });

/**
 * What a security context may say of each field that decides what holds a
 * container on its node, a pod's and a container's alike, and what any other
 * value asks for. A field that is left out or null asks for nothing.
 */
const CONTEXT = under("securityContext", [
  ["seccompProfile.type", HOLDING, { what: "system calls that nothing filters" }],
  ["appArmorProfile.type", HOLDING, { what: "no AppArmor profile" }],
  ["seLinuxOptions.type", ["", "container_t", "container_init_t", "container_kvm_t", "container_engine_t"], offTheList("an SELinux type")],
  ["seLinuxOptions.user", [""], { what: "an SELinux user of its own" }],
  ["seLinuxOptions.role", [""], { what: "an SELinux role of its own" }],
  ["windowsOptions.hostProcess", [false], { what: "a place among its node's processes" }],
]);

/** The same of a pod's fields. */
const POD = [
  ["hostNetwork", [false], { what: "its node's network" }],
  ["hostPID", [false], { what: "its node's processes" }],
  ["hostIPC", [false], { what: "its node's shared memory" }],
  ...CONTEXT,
];

/** What a probe or a hook with a host asks for: its node makes that call, where no policy on what the bundle calls holds it. */
const A_CALL = {
  what: "a call that its node makes",
  instead: "A probe or hook with no host asks the pod itself, and its httpHeaders may name a Host.",
};
/** The same of a container's fields. */
const CONTAINER = [
  ...CONTEXT,
  ...under("securityContext", [
    ["privileged", [false], { what: "every right of root's over its node" }],
    ["procMount", ["Default"], { what: "what its runtime masks in /proc" }],
  ]),
  ...["livenessProbe", "readinessProbe", "startupProbe", "lifecycle.postStart", "lifecycle.preStop"]
    .flatMap((asked) => under(asked, [["httpGet.host", [""], A_CALL], ["tcpSocket.host", [""], A_CALL]])),
];

/** What `record` asks for by `rules`, each with the field that asks. */
const asks = (record, rules) => rules.flatMap(([field, may, need]) => {
  const value = field.split(".").reduce((at, key) => ownMember(at, key), record);
  return value === undefined || value === null || may.includes(value) ? [] : [{ ...need, by: `${field} ${quoted(value)}` }];
});

/** The kernel settings that Kubernetes' level `baseline` lets a pod change, by its release 1.37. */
const SYSCTLS = Object.freeze([
  "kernel.shm_rmid_forced", "net.ipv4.ip_local_port_range", "net.ipv4.ip_local_reserved_ports", "net.ipv4.ip_unprivileged_port_start",
  "net.ipv4.ping_group_range", "net.ipv4.tcp_fin_timeout", "net.ipv4.tcp_keepalive_intvl", "net.ipv4.tcp_keepalive_probes",
  "net.ipv4.tcp_keepalive_time", "net.ipv4.tcp_notsent_lowat", "net.ipv4.tcp_rmem", "net.ipv4.tcp_slow_start_after_idle",
  "net.ipv4.tcp_syncookies", "net.ipv4.tcp_wmem",
]);

/** The annotation that names a container's AppArmor profile, before the container's name, and whether one holds it. */
const APP_ARMOR = "container.apparmor.security.beta.kubernetes.io/";
const holdsByAnnotation = (value) => ["", "runtime/default"].includes(value) || (typeof value === "string" && value.startsWith("localhost/"));

/**
 * The kinds of volume that a pod asks nothing of its node by: what its namespace
 * holds, a directory of the pod's own, a claim, an image, and what a driver of the
 * cluster's serves. They are those that Kubernetes' level `restricted` admits, by its
 * release 1.37. By any other the manifest names what the node gets for the pod, such
 * as a share on another machine, and no policy on the bundle's calls holds a node.
 */
const VOLUMES = Object.freeze(["configMap", "csi", "downwardAPI", "emptyDir", "ephemeral", "image", "persistentVolumeClaim", "projected", "secret"]);

/** What a manifest says in place of any other: a claim, which Knative takes where its cluster is told to. */
const A_CLAIM = "A directory of a node's, a share or a disk reaches a pod by a claim (persistentVolumeClaim), from a PersistentVolume that whoever runs the cluster applies.";
const KNATIVE_CLAIM = "Knative takes a claim where whoever runs the cluster enables it (kubernetes.podspec-persistent-volume-claim, in ConfigMap config-features).";

/** What a pod's volume asks for where it is of another kind, in a bundle placed `placed`. */
const askedByVolume = (placed) => (volume) => Object.entries(isRecord(volume) ? volume : {})
  .filter(([kind, given]) => ![...VOLUMES, "name"].includes(kind) && given !== null)
  .map(([kind, given]) => ({
    ...(kind === "hostPath" ? { what: "its node's files" } : offTheList("a volume", "restricted")),
    by: `volume ${quoted(volume.name)}, ${kind}${kind === "hostPath" ? ` ${quoted(ownMember(given, "path"))}` : ""}`,
    instead: placed === "knative" ? [A_CLAIM, KNATIVE_CLAIM] : [A_CLAIM],
  }));

/**
 * The classes of priority that a cluster has of its own, by Kubernetes' release 1.37.
 * Where a node has no room for a pod of either, pods of a lower priority are put off
 * it, whoever's they are. Kubernetes keeps the names that begin with "system-", so
 * nobody can apply another such class.
 */
export const CLUSTER_PRIORITIES = Object.freeze(["system-cluster-critical", "system-node-critical"]);

/** What a pod that names one asks for. */
const A_PRIORITY = {
  what: "a place that the cluster keeps for its own pods",
  instead: "Where a bundle's pods are to go before others', priorityClassName names a PriorityClass that whoever runs the cluster applies.",
};

/** What a pod asks for of its node, or of what holds it there, its containers apart. */
const podAsks = ({ metadata, spec }, placed) => [
  ...asks(spec, POD),
  ...CLUSTER_PRIORITIES.filter((name) => name === spec.priorityClassName).map((name) => ({ ...A_PRIORITY, by: `priorityClassName ${quoted(name)}` })),
  ...list(spec.volumes).flatMap(askedByVolume(placed)),
  ...list(ownMember(spec.securityContext, "sysctls")).map((sysctl) => ownMember(sysctl, "name"))
    .filter((name) => !SYSCTLS.includes(name))
    .map((name) => ({ ...offTheList("a kernel setting"), by: `sysctl ${quoted(name)}` })),
  ...Object.entries(isRecord(metadata.annotations) ? metadata.annotations : {})
    .filter(([key, value]) => key.startsWith(APP_ARMOR) && !holdsByAnnotation(value))
    .map(([key, value]) => ({ what: "no AppArmor profile", by: `annotation ${key} ${quoted(value)}` })),
];

/** What the pods of `objects` ask for so, and their containers. */
const askedOfNode = (objects, { kind }) => podsIn(objects).flatMap((pod) => [
  ...podAsks(pod, kind).map((need) => ({ ...need, who: pod.workload })),
  ...pod.containers.flatMap(({ name, spec }) => asks(spec, CONTAINER).map((need) => ({ ...need, who: `${pod.workload} container ${quoted(name)}` }))),
]).map(({ who, what, by, instead }) => ({ said: `${who} asks for ${what} (${by})`, instead }));

// ── All of it, held ───────────────────────────────────────────────────────

/** What is said where a manifest lacks what its bundle has come to declare. */
const ANEW = "A manifest that `cloister cluster lower` wrote is written anew once it is removed.";

/**
 * Refuse the manifests that hold what is the whole cluster's, or let a program undo
 * what holds it (ADR-0078 §15), those by which callers from outside reach a Knative
 * bundle otherwise than its port says (ADR-0070 §2), and those whose pods ask for
 * what is their node's, keep a right of root's that their bundle does not declare
 * (§12), or hold a token for the API server that it does not say it calls (§14), and
 * those that start their bundle with something else than it declares (ADR-0074 §4),
 * or do not give it its state as it declares that (ADR-0078 §4), or, where it is the
 * gateway's, what that serves (ADR-0090 §4). Each object, pod and container is named at
 * once, with what to write.
 *
 * @param {Array<{name: string, kind: "kubernetes" | "knative", runsGateway: boolean, namespace: string, publishes?: string, root: boolean, rights: string[], callsApi: boolean,
 *   differs: ReturnType<typeof import("./manifest-starts.mjs").heldStart>["differs"], unkept: ReturnType<typeof import("./manifest-state.mjs").heldState>["differs"],
 *   unserved: ReturnType<typeof import("./manifest-gateway.mjs").heldGateway>["differs"],
 *   files: Array<{label: string, objects: Array<object>}>}>} bundles `namespace`:
 *   the bundle's, or "" where its Knative Service states none. `publishes`: the name
 *   of that Service, where its port has expose = "edge". `callsApi`: whether a
 *   connection of the bundle's names the cluster's API server
 * @param {string} env the env whose placements these are
 */
export function holdManifests(bundles, env) {
  /**
   * What is said where `read` finds something in a manifest: the rule, each thing
   * found, and what to write instead, which `next` puts in order: it is given the
   * bundles it was found in, and what is said of each thing.
   */
  const problem = (rule, read, next) => {
    const found = bundles.flatMap((bundle) => bundle.files.flatMap(({ label, objects }) =>
      read(objects, bundle).map(({ said, instead }) => ({ bundle, said: `  ${label}: ${said}`, instead }))));
    if (found.length === 0) return [];
    const [those, instead] = [found.map(({ bundle }) => bundle), found.flatMap((one) => one.instead ?? [])].map((each) => [...new Set(each)]);
    return [rule, ...found.map(({ said }) => said), ...next(those, instead)];
  };
  const names = (those) => all(those.map(({ name }) => quoted(name)));
  const bundlesIn = (namespace) => bundles.filter((one) => one.namespace === namespace);
  const contextOf = ({ root, rights, kind }) => documentText([], yamlNode({ securityContext: securityContext({ root, rights }, kind) }));
  const problems = [
    ...problem(
      "a bundle's manifest holds what is in its own namespace, and nothing that is the whole cluster's (ADR-0078 §15). These are:",
      (objects, { namespace }) => clusterWide(objects, namespace),
      (_, instead) => ["Take each out of its manifest.", ...instead],
    ),
    ...problem(
      "a manifest gives rights at the cluster's API server to its bundle's own programs, over their own bundle, and none by which one could undo " +
        "what holds it (ADR-0078 §15). These go further:",
      (objects, bundle) => rightsIn(objects, { ...bundle, beside: bundlesIn(bundle.namespace).filter((other) => other !== bundle).map(({ name }) => name) }),
      (_, instead) => instead,
    ),
    ...problem(
      'callers from outside the cluster reach a Knative bundle by a route of Knative\'s, where its port has expose = "edge" (ADR-0070 §2). ' +
        "These would bring them in otherwise:",
      (objects, { kind, namespace }) => (kind === "knative" ? otherWaysIn(objects, (o) => bundlesIn(o.metadata?.namespace || namespace).flatMap(({ publishes }) => publishes ?? [])) : []),
      (_, instead) => ["Take each out of its manifest.", ...instead],
    ),
    ...problem(
      "a bundle is a guest of the node its pods run on (ADR-0078 §12), and these ask for what is the node's, or for less to hold them there:",
      askedOfNode,
      (_, instead) => [
        "Take each out of its manifest: cluster.toml has no field for such a need. What runs a node, such as a network plugin or a storage " +
          "driver, is the platform's: apply that apart from these manifests, and name its Service where a bundle calls it " +
          "(kubernetesService, ADR-0069 §1).",
        ...instead,
      ],
    ),
    ...problem(
      "each container's manifest says that it keeps none of root's rights but what its bundle declares, can gain none, and has its system " +
        "calls filtered (ADR-0078 §12). These do not:",
      keptUndeclared,
      (those, instead) => [
        ...[...Map.groupBy(those, contextOf)].map(([context, sharing]) =>
          `Write this in each of those containers of ${names(sharing)}:\n${context.trimEnd().replace(/^/gm, "  ")}`),
        ...(those.some(({ root }) => !root)
          ? ["Where a program needs root in its own container, declare that: needsRoot = true, in its bundle's [bundles.external] (ADR-0078 §11)."]
          : []),
        ...instead,
      ],
    ),
    ...problem(
      "a bundle's pods hold a token for their cluster's API server only where cluster.toml declares that the bundle calls that server " +
        "(ADR-0078 §14), and Kubernetes gives a pod its account's unless the pod opts out. These bundles declare no such call:",
      (objects, { callsApi }) => (callsApi ? [] : tokensIn(objects)),
      (_, instead) => [
        ...instead,
        `Where a bundle's program does call that server, declare it: a connection from the bundle, with a target for env "${env}" of ` +
          `kubernetesService = { name = "kubernetes", namespace = "default", port = 443 } (ADR-0069 §1), and outside = "any" in its ` +
          "[bundles.external] (ADR-0078 §10).",
      ],
    ),
    ...problem(
      "a workload is started with what its bundle declares, in every environment (ADR-0074 §4). These are not:",
      (objects, { differs }) => differs.filter((one) => one.objects === objects),
      (_, instead) => [
        `Write each in its manifest as cluster.toml has it, or correct cluster.toml, which says it for every environment. ${ANEW}`,
        ...(instead.length === 0 ? [] : [
          "What differs by environment has a name in cluster.toml: a secret, in a row of its bundle's placement (ADR-0074 §4), and an " +
            "address, by its connection (ADR-0078 §5). For these that is:",
        ]),
        ...instead,
      ],
    ),
    ...problem(
      `a bundle is given its state at ${STATE_PATH}, by a claim of that state's name, and one pod at a time has the claim (ADR-0078 §4). These say otherwise:`,
      (objects, { unkept }) => unkept.filter((one) => one.objects === objects),
      (_, instead) => [...instead, ANEW],
    ),
    ...problem(
      `the gateway has what it serves at ${GATEWAY_MOUNT}, which this command writes from cluster.toml, and its pod is made anew once that ` +
        "has changed (ADR-0090 §4). These say otherwise:",
      (objects, { unserved }) => unserved.filter((one) => one.objects === objects),
      (_, instead) => [...instead, ANEW],
    ),
  ];
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

// ── What a driver of the cluster's gets for a pod ─────────────────────────

/**
 * The volumes that a driver of the cluster's makes of what the manifest says to it
 * (`csi`, by its `volumeAttributes`). Those are words of the driver's own, and they may
 * name a server. One that says nothing to its driver is what whoever runs the cluster
 * has the driver give to any pod.
 *
 * @param {Array<object>} objects
 * @returns {Array<{workload: string, volume: string, driver: string}>}
 */
export const driverVolumes = (objects) => podsIn(objects).flatMap(({ workload, spec }) => list(spec.volumes).flatMap((volume) => {
  const { driver, volumeAttributes: said } = ownMember(volume, "csi") ?? {};
  return isRecord(said) && Object.keys(said).length > 0 ? [{ workload, volume: volume.name, driver }] : [];
}));

/** What is said of each: a note of the kind `addressNotes` gives (emit-k8s.mjs). */
export const driverNotes = (volumes) => volumes.map(({ bundle, workload, volume, driver }) => ({
  kind: "unknown",
  text: `${quoted(bundle)} ${workload} volume ${quoted(volume)} is what the cluster's driver ${quoted(driver)} makes of its volumeAttributes, which may name ` +
    "a server that no connection declares; not read (ADR-0078 §12)",
  more: "where that driver serves a claim, claim it (persistentVolumeClaim), from a PersistentVolume that whoever runs the cluster applies",
}));

// ── The pods that no manifest shows ───────────────────────────────────────

const LEVEL = "pod-security.kubernetes.io/enforce";
/**
 * What the Namespace of a bundle asks of the API server: to refuse each pod there
 * that asks for what is its node's, whoever makes it. `baseline` is Kubernetes'
 * level for that. Its rules change from one release to the next, so the release
 * whose rules are read here is named: a later server keeps them, and one that does
 * not know the release applies the newest it has (tried on 1.37).
 */
export const GUESTS_ONLY = Object.freeze({ [LEVEL]: "baseline", [`${LEVEL}-version`]: "v1.37" });

/** The file of a bundle's directory that holds its quota, applied after its manifest. */
export const QUOTA_FILE = "20-resourcequota.yaml";

/** Its name, which the API server says where it refuses a pod by it. */
export const PRIORITY_QUOTA = "cloister-cluster-priorities";

/**
 * A quota of no pod of the cluster's own priorities, for a bundle's namespace. The
 * level says nothing of a pod's priority, and a cluster takes a pod of either class
 * in any namespace where no quota keeps it out. It counts no other pod, and a quota
 * of the operator's own holds beside it.
 *
 * @param {import("./k8s-policies.mjs").WrittenFor} whose
 */
export const noClusterPriority = (whose) => ({
  apiVersion: "v1",
  kind: "ResourceQuota",
  metadata: metadataOf(whose, PRIORITY_QUOTA, whose.bundle),
  spec: {
    hard: { pods: "0" },
    scopeSelector: { matchExpressions: [{ scopeName: "PriorityClass", operator: "In", values: [...CLUSTER_PRIORITIES] }] },
  },
});

/** The level a Namespace asks for, or null for none. */
export const levelOf = (namespace) => ownMember(ownMember(ownMember(namespace, "metadata"), "labels"), LEVEL) ?? null;

/**
 * What is said of each bundle whose Namespace does not have the cluster hold its
 * pods so. Its manifest declares the Namespace, which is its operator's to write,
 * or opens a port on the node, as cluster.toml says, which `baseline` refuses of
 * any pod.
 *
 * @param {Array<{bundle: string, level: string | null, declared: boolean}>} levels
 *   `declared`: whether the bundle's manifest declares the Namespace
 * @returns {Array<{kind: "evidenced" | "unknown", text: string, more?: string}>}
 */
export const levelNotes = (levels) => levels.filter(({ level }) => !["baseline", "restricted"].includes(level)).map(({ bundle, level, declared }) => {
  const text = `${quoted(bundle)} Namespace asks for ${level === null ? "no level" : `the level ${quoted(level)}`} (${LEVEL})` +
    `${declared ? "" : `, since "baseline" refuses a pod with a hostPort`}: a pod there that no manifest shows may ask for what is its node's (ADR-0078 §12)`;
  if (level === "privileged") return { kind: "evidenced", text };
  return {
    kind: "unknown",
    text,
    more: declared
      ? `label it "baseline", as the Namespace of a bundle whose manifest declares none is, or "privileged" to say that this is meant`
      : `declare the Namespace in its manifest, labelled "privileged", to say that this is meant`,
  };
});
