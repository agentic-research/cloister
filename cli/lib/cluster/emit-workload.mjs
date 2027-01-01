// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lower a bundle to the workload of one placement (ADR-0074 §7).
//
// cluster.toml is the one description: a bundle's arguments, run mode and
// environment are declared there, whoever wrote it, and its image is decided
// from it and its lock, as every placement decides it (`decidedImage`,
// ADR-0083 §1). This module turns that into the object a placement runs. It
// reads nothing else: not a plan, not a manifest. A second placement is a
// second function here, over the same bundle.
//
// Most of a bundle is the same in every placement. One thing is not: the
// address of each bundle it calls. That is why an env row may be a BINDING to
// a connection and not text. The address is written here, per placement:
//
//   kubernetes   <scheme>://<bundle>.<bundle>.svc.cluster.local:<port>
//   knative      <scheme>://<bundle>.<bundle>.svc.cluster.local   (port 80)
//   a Service cloister does not place (ADR-0069 §1, amendment of 2026-12-08)
//                <scheme>://<name>.<namespace>.svc.cluster.local:<port>
//
// One namespace per bundle, named after it. `cluster k8s` reads the same form
// back and holds it to the connection. The port is the one DIALLED in the
// placement (`portsFor`), which a placement row may set apart from the number
// the workload listens on: a Knative Service is dialled on 80 whatever its
// container binds.
//
// A bundle that names a Worker writes no variable for a service binding: each
// of its env rows bound to a connection is one, in its host's workerd config.
// The gateway's host writes its configuration values, which its config takes
// from its environment (ADR-0090 §5), as any bundle writes its variables.
// A binding whose connection stays inside the bundle's workerd has no address, and
// the header says so (ADR-0089 §4). One that leaves it is given its address
// on workerd's command line, after the bundle's args, as
// `--external-addr=<service>=<host>:<port>`: the same host and port as above,
// with no scheme, since workerd's external service speaks HTTP to it
// (`hostStart`, ADR-0075 §14). The gateway's host is given two variables too:
// CLOISTER_AUTHORITIES, the authority of each of those addresses, which its
// requests name, and CLOISTER_NAMES, its Service's DNS name, which it answers
// to (ADR-0075 §18).
//
// Each value reaches the container as cluster.toml declares it. kubelet
// expands `$(NAME)` in a container's command, args and env values, so each is
// written through `kubeletLiteral` (kubelet-values.mjs), and the file is
// written so that a YAML 1.1 reader, as kubectl's is, reads every string as a
// string (`yamlStreamText`, yaml-text.mjs).
//
// State that a bundle keeps across runs is written as a claim, and what mounts it
// (`loweredState`, manifest-state.mjs).
//
// The output is a file for the operator to read and apply. Nothing is applied.

import { yamlStreamText } from "../yaml-text.mjs";
import { kubeletLiteral } from "./kubelet-values.mjs";
import { URL_SCHEMES, bridgedConnections, connectionsNamedIn, envSource, isExposed, isServiceTarget, joinable, listenAddresses, placementFor, portsFor, rowValue, secretIn, serviceHost, startOf, urlOf } from "./connections.mjs";
import { serviceNameProblem } from "./names.mjs";
import { KNATIVE_WIRES } from "./emit-k8s.mjs";
import { KNATIVE_CLUSTER_LOCAL, KNATIVE_VISIBILITY_LABEL } from "./knative-routes.mjs";
import { decidedImage, parseImageRef } from "../oci-artifact.mjs";
import { bundleLimits } from "./limits.mjs";
import { dialerOf, placedConnections, placedEnvRows } from "./hosts.mjs";
import { securityContext } from "./k8s-privileges.mjs";
import { loweredGateway } from "./manifest-gateway.mjs";
import { loweredState } from "./manifest-state.mjs";
import { isApiServer } from "./outside.mjs";
import { needsRoot, rightsOf } from "./privileges.mjs";
import { hostStart, workerConnections } from "./worker-connections.mjs";


/** A Kubernetes Secret name is a DNS subdomain; a key is a short identifier. */
const isSecretName = (name) => name.length <= 253 && /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(name);
const isSecretKey = (key) => /^[-._a-zA-Z0-9]+$/.test(key);

const LABEL = "app.kubernetes.io/name";

/** The placement kinds this module writes a workload for. */
export const LOWERED_KINDS = Object.freeze(["kubernetes", "knative"]);

/** The port a URL scheme implies, so it is left out of the address. */
const IMPLIED = Object.freeze({ http: 80 });

/**
 * Throws by name when a Service named after bundle `name` is one Kubernetes
 * refuses to create (`serviceNameProblem`). `what` says how the bundle comes
 * to be a Service's name.
 */
function assertServiceName(name, what) {
  const problem = serviceNameProblem(name);
  if (problem) {
    throw new Error(
      `bundle "${name}" ${what}, and Kubernetes creates a Service only under a DNS-1035 label (a-z, 0-9 and ` +
        `hyphen, starting with a letter; ValidateServiceName in Kubernetes 1.37), but "${name}" ${problem}. ` +
        `Rename the bundle`,
    );
  }
}

/**
 * Where connection `c` is reached in `env`, from a bundle placed
 * `fromKind`: the DNS name of the Service in front of its target, and the
 * port a peer dials there. The target must be on the same cluster network: a
 * bundle placed kubernetes or knative, or a Service cloister does not place,
 * which the parser lets only such a bundle name. An address into any other
 * placement is not one an emitter here can write. Throws by name.
 *
 * @returns {{host: string, port: number}}
 */
function clusterEndpoint(c, env, byName, fromKind, where) {
  const target = c.targets.find((t) => t.env === env);
  if (!target) throw new Error(`${where}: connection "${c.name}" has no target for env "${env}"`);
  if (isServiceTarget(target)) {
    const s = target.kubernetesService;
    return { host: serviceHost(s), port: s.port };
  }
  const bundle = byName.get(target.bundle);
  const kind = placementFor(bundle, env);
  // kubernetes and knative share a cluster network and one address form.
  if (!LOWERED_KINDS.includes(kind) || !joinable(fromKind, kind)) {
    throw new Error(
      `${where}: connection "${c.name}" reaches "${target.bundle}", which is placed "${kind}" for env "${env}". ` +
        `An address across placements needs LLO's broker, which nothing lowers yet`,
    );
  }
  const port = portsFor(bundle, env).find((p) => p.name === target.port);
  return { host: serviceHost({ name: target.bundle, namespace: target.bundle }), port: port.port };
}

/**
 * Where a pod of `bundle`, placed `kind` in `env`, finds the addresses its args
 * and env rows name (ADR-0078 §5): where each of its own ports listens
 * (`listenAddresses`), and where it dials each of its connections
 * (`clusterEndpoint`), whose URL leaves out the port its scheme implies.
 *
 * @returns {import("./connections.mjs").Addresses}
 */
function podAddresses(bundle, { byName, connections, env, kind }) {
  return {
    ...listenAddresses(bundle, env),
    dialled: (name, what) => {
      const c = connections.find((x) => x.from === bundle.name && x.name === name);
      const { host, port } = clusterEndpoint(c, env, byName, kind, `bundle "${bundle.name}" ${what}`);
      return { host, number: port, bound: urlOf(c.appProtocol, IMPLIED[URL_SCHEMES[c.appProtocol]] === port ? host : `${host}:${port}`) };
    },
  };
}

/** The addresses a text names (`connectionsNamedIn`), in words. */
const addressesOf = (names) => (names.length === 1 ? `the address of connection "${names[0]}"` : `the addresses of connections ${names.map((name) => `"${name}"`).join(" and ")}`);

/**
 * A bundle's env rows as Kubernetes `env` entries, with what each one is, and
 * how its workerd is started when it names a Worker (`hostStart`): the flags,
 * and for the gateway's host the variables that carry each address's
 * authority and the host's own name (ADR-0075 §18), which go first among the
 * entries. Shared by every emitter that writes a pod spec.
 *
 * `declared` is the cluster as declared: a Worker's bindings are read from the
 * env rows of every bundle in its host, which the checkable bundles do not carry.
 */
function podEnv(bundle, { byName, connections, env, kind, declared }) {
  const name = bundle.name;
  const where = `bundle "${name}"`;
  const addresses = podAddresses(bundle, { byName, connections, env, kind });
  const rows = [];
  const literal = [];
  const bound = (bundle.kind.external.args ?? []).flatMap((arg, i) => {
    const named = connectionsNamedIn(arg);
    return named.length > 0 ? [`args[${i}]: ${addressesOf(named)}, in the text cluster.toml gives`] : [];
  });
  const secrets = [];
  const worker = typeof bundle.workerdServiceName === "string" && bundle.workerdServiceName !== "";
  if (worker && !declared) {
    throw new Error(`${where} names the Worker "${bundle.workerdServiceName}", and lowering it needs the cluster as declared: its bindings are read from the env rows of every bundle in its workerd`);
  }
  // What a placement gives no value to: a binding inside the bundle's workerd.
  const inside = worker
    ? workerConnections(declared, (b) => b.name === name).filter((r) => !r.external)
      .map((r) => `binding ${r.name}: connection "${r.connection}" stays inside this bundle's workerd, so it is a service binding in its workerd config`)
    : [];
  // A binding that leaves it: its address, on workerd's command line, and,
  // for the gateway's host, its authority, in the host's environment.
  const { flags, environment } = worker
    ? hostStart(declared, bundle, (r) => {
      const c = connections.find((x) => x.from === r.bundle && x.name === r.connection);
      const { host, port } = clusterEndpoint(c, env, byName, kind, `${where} binding "${r.name}"`);
      bound.push(`binding ${r.name}: the address of connection "${r.connection}", on workerd's command line after the args (--external-addr=${r.service}=…)`);
      return `${host}:${port}`;
    }, serviceHost({ name, namespace: name }))
    : { flags: [], environment: {} };
  for (const [variable, value] of Object.entries(environment)) {
    rows.push({ name: variable, value: kubeletLiteral(value) });
    bound.push(`env ${variable}: what the gateway's host is told of the addresses it dials and of its own name (ADR-0075 §18)`);
  }
  for (const row of placedEnvRows(bundle)) {
    const source = envSource(row, bundle, env);
    const named = connectionsNamedIn(row.value ?? "");
    if (source === "secret") {
      // The secret as this environment calls it (ADR-0074 §4).
      const { secret, key, placed } = secretIn(row, bundle, env);
      if (!isSecretName(secret) || !isSecretKey(key)) {
        throw new Error(
          `${where} env "${row.name}": secret "${secret}" key "${key}" cannot name a Kubernetes Secret and key` +
            (placed.secret && placed.key ? "" : `. If it goes by another name or key in env "${env}", a [[bundles.placements.secrets]] row says so`),
        );
      }
      rows.push({ name: row.name, valueFrom: { secretKeyRef: { name: secret, key } } });
      // A Secret that holds an address is one `cluster k8s` can hold to the
      // connection, when it is in a file the placement row lists (ADR-0070 §2,
      // amendment of 2026-12-08). The header says so where the operator is
      // told to create it. A secret that holds anything else has no such line.
      secrets.push(
        `env ${row.name}: create Secret "${secret}" with key "${key}" in namespace "${name}". Its value is not in cluster.toml` +
          (row.connection || named.length > 0
            ? `. cluster.toml says ${row.connection ? `it holds the address of connection "${row.connection}"${row.path ? `, with "${row.path}" appended` : ""}` : `its text names ${addressesOf(named)}`}: ` +
              "write the address for this placement into it. " +
              "If you keep that Secret in a file, list the file in this placement row's extraManifests: " +
              "`cloister cluster k8s` then reads the address and holds it to the connection"
            : ""),
      );
    } else {
      rows.push({ name: row.name, value: kubeletLiteral(rowValue(row, addresses)) });
      if (source === "connection") bound.push(`env ${row.name}: the address of connection "${row.connection}"${row.path ? `, with "${row.path}" appended` : ""}`);
      else if (named.length > 0) bound.push(`env ${row.name}: ${addressesOf(named)}, in the text cluster.toml gives`);
      else literal.push(`env ${row.name}`);
    }
  }
  return { rows, literal, bound, secrets, inside, flags, addresses };
}

/** The header every lowered manifest starts with, a comment line each: where each part came from. */
function headerOf({ name, env, what, external, source, literal, bound, secrets, inside, tail, pinnedBy, resources = {} }) {
  const section = (title, items) => (items.length ? [title, ...items.map((i) => `  - ${i}`)] : []);
  // An image an input names is not declared in cluster.toml, so a bundle may
  // have nothing in these.
  const sections = [
    ...section("As cluster.toml declares it:", [
      ...(source.by === "operator" ? ["image"] : []), ...(external.entryPoint ? ["command"] : []), ...(external.args?.length ? ["args"] : []), ...literal,
      ...Object.keys(resources.limits ?? {}).map((field) => `its ${field} limit, which its request defaults to`),
    ]),
    ...section("Written for this placement:", bound),
    ...section("Nothing written here:", inside),
    ...section("For you to provide:", secrets),
  ];
  return [
    `LOWERED. Written by \`cloister cluster lower\` from cluster.toml, for env "${env}".`,
    `"${name}" as ${what}. Read it before you apply it.`,
    "",
    ...imageLines(source, pinnedBy),
    "",
    ...(sections.length ? [...sections, ""] : []),
    ...tail,
  ];
}

/**
 * What the header says of the image: where it is named when cluster.toml does
 * not name it (ADR-0038), and which file pins its digest (ADR-0083).
 */
function imageLines(source, pinnedBy) {
  const named = {
    operator: [],
    producer: [
      `Its image is the one input "${source.input}" publishes for it: cluster.lock.toml records`,
      `it at [[inputs.${source.input}.ociBundles]] (ADR-0038).`,
    ],
    input: [
      "Its image is the one the inputs that run in it name: cluster.lock.toml records it",
      `at [inputs.${source.input}.oci] (ADR-0038, ADR-0089 §5).`,
    ],
  }[source.by];
  return [
    ...named,
    ...(pinnedBy
      ? [`Its image runs by the digest ${pinnedBy} (ADR-0083).`]
      : [
        `Its image ${source.ref} is not pinned by digest: it runs whatever its tag names`,
        "when the pod starts. `cloister cluster resolve` pins one that names a registry (ADR-0083).",
      ]),
  ];
}

/**
 * A bundle's workload and the image it runs, which every placement runs
 * (`decidedImage`, ADR-0083 §1): refused when the bundle is not external, or
 * nothing decides its image.
 */
function requireWorkload(bundle, lock, declared) {
  const external = bundle.kind?.external;
  if (!external) throw new Error(`bundle "${bundle.name}" is not an external bundle; only an external bundle has a workload to write`);
  const { source, why } = decidedImage(lock, bundle.name, declared);
  if (source === null) throw new Error(why);
  return { external, source };
}

/**
 * The image a workload runs (ADR-0083 §1), and which file pins its digest:
 * cluster.toml when the operator's image writes it, otherwise the lock.
 */
function workloadImage(source) {
  if (!parseImageRef(source.ref).digest) return { image: source.ref, pinnedBy: null };
  const written = source.by === "operator" && parseImageRef(source.declared).digest;
  return { image: source.ref, pinnedBy: written ? "cluster.toml writes" : "cluster.lock.toml pins" };
}

/**
 * A container's `resources`: the limits the bundle declares, as declared, and
 * no requests, which Kubernetes defaults to the limits (ADR-0088 §3). Empty
 * when the bundle declares none.
 */
function resourcesOf(bundle) {
  const { cpu, memory } = bundleLimits(bundle);
  const limits = { ...(cpu ? { cpu: cpu.text } : {}), ...(memory ? { memory: memory.text } : {}) };
  return Object.keys(limits).length ? { limits } : {};
}

/** What a lowered manifest's header says of the rights its program keeps. */
const rightsLines = (bundle) => needsRoot(bundle)
  ? [
    "Its program starts as root, with none of root's rights that cluster.toml does not ask for",
    "(needsRoot, ADR-0078 §11).",
  ]
  : [
    "Its program has none of root's rights that cluster.toml does not ask for (ADR-0078 §11). One",
    "that changes a file's owner, or goes on as another user, needs needsRoot = true there.",
  ];

/**
 * The names of the connections by which bundle `name`'s pods call their cluster's
 * API server in `env`, a Worker's inside it among them.
 */
const apiCalls = (name, { byName, connections, env }) => connections
  .filter((c) => dialerOf(c, byName) === name && c.targets.some((t) => t.env === env && isApiServer(t.kubernetesService)))
  .map((c) => c.name);

/** What the header says of whether the pod holds a token for that server, by those connections. */
const tokenLines = (calls, kind) => calls.length === 0
  ? [
    "Its pod holds no token for the cluster's API server, since cluster.toml does not declare that",
    "this bundle calls it (ADR-0078 §14).",
  ]
  : [
    `Its pod holds its account's token for the cluster's API server, for ${calls.map((c) => `connection "${c}"`).join(" and ")}`,
    "(ADR-0078 §14). What that account may do there is for a Role bound to it to say, in a file of",
    "yours that this placement row's extraManifests lists.",
    // Knative v1.24.0 takes a Service that says `false`, and refuses one that says `true`.
    ...(kind === "knative" ? ["Nothing below asks for it: Kubernetes gives it unasked, and Knative refuses a Service that asks."] : []),
  ];

/**
 * A container's `command` and `args`, from the bundle's start (`startOf`),
 * each only when it has one, and each item as kubelet passes it on
 * (`kubeletLiteral`). An address token in args becomes what the pod is given
 * (`podAddresses`): of a port of its own, every address where a peer reaches
 * it over the cluster's network, and the loopback where nothing may. `flags`
 * follow the bundle's args: the addresses of a Worker host's bindings
 * (`hostStart`), which refuses a host that has flags and no args.
 */
function started(external, addresses, flags = []) {
  const start = startOf(external, addresses);
  const command = start.command.map(kubeletLiteral);
  const args = [...start.args, ...flags].map(kubeletLiteral);
  return { ...(command.length ? { command } : {}), ...(args.length ? { args } : {}) };
}

/** The names in `items`, each quoted. */
const quoted = (items) => items.map((x) => `"${x}"`).join(", ");
/** `port` or `ports`, and the names of `ports`. */
const portNames = (ports) => `${ports.length === 1 ? "port" : "ports"} ${quoted(ports)}`;

/**
 * What a kubernetes bundle's manifest says of its ports that are reached from
 * outside the declared connections (`expose = "edge"`), for its header. The
 * NetworkPolicy lowered with it admits every source there, so the port is open
 * from the start and the operator narrows it: policies add up, so nothing could
 * narrow one of cloister's (ADR-0070 §3, amendment of 2026-12-30).
 *
 * @param {string} policy the policy's name
 * @param {string[]} edge those ports
 * @param {string[]} kept the ports that keep the bundle's Service inside the
 *   cluster's network, since a Service publishes each of its ports or none
 */
const opened = (policy, edge, kept) => [
  `cluster.toml lets callers of any kind reach ${portNames(edge)} (expose = "edge"), so NetworkPolicy`,
  `"${policy}" here admits every source there. Narrow it to the callers you have.`,
  "",
  "What brings a caller there from outside the cluster is yours to add: an Ingress or an",
  ...(kept.length === 0
    ? ["HTTPRoute, or the type NodePort or LoadBalancer on the Service."]
    : [
      `HTTPRoute, or a second Service of type NodePort or LoadBalancer, for ${portNames(edge)} alone.`,
      `The one here stays ClusterIP: it has ${portNames(kept)} too, which cluster.toml does not let`,
      "callers of any kind reach.",
    ]),
];

/**
 * What `cluster k8s` admits to a kubernetes bundle, for its manifest's header.
 * A port a microvm bundle dials is reached through a node port, so every source
 * is admitted there, and an edge into it is "none" (ADR-0070 §3, amendment of
 * 2026-12-08). Which node port is the operator's to write in the manifest
 * (ADR-0070 §2), and this says so.
 *
 * @param {string[]} callers every bundle whose pods dial this one, for a
 *   connection into it
 * @param {Array<{dialer: string, port: string}>} bridges the bridged edges into it (`bridgedConnections`)
 * @param {string[]} kept the ports that keep the bundle's Service inside the
 *   cluster's network, as `opened` has them
 * @returns {string[]} the header's last lines
 */
function admitted(callers, bridges, kept) {
  if (bridges.length === 0) return [`\`cloister cluster k8s\` admits only its declared callers: ${callers.length ? callers.join(", ") : "none"}.`];
  const ports = [...new Set(bridges.map((e) => e.port))];
  const port = portNames(ports);
  const sources = [...new Set(bridges.map((e) => e.dialer))];
  return [
    `\`cloister cluster k8s\` admits its declared callers: ${callers.join(", ")}, and on ${port} every source.`,
    `${quoted(sources)} dial${sources.length === 1 ? "s" : ""} it from the host, through a node port that a Service states, and a caller`,
    `through a node port has no pod to select. So an edge into ${port} is "none" (ADR-0070 §3).`,
    "",
    ...(kept.length === 0
      ? [
        "The node port is yours to choose, in this file (ADR-0070 §2): give the Service `type: NodePort`",
        `and a \`nodePort\` on ${port}. \`cloister cluster k8s\` reads it here, and refuses the Service`,
        "until it has one.",
      ]
      : [
        "The node port is yours to choose, in this file (ADR-0070 §2): add a second Service, of",
        `\`type: NodePort\`, for ${port} alone, with a \`nodePort\`. \`cloister cluster k8s\` reads it here,`,
        `and refuses the manifest until it has one. The Service here stays ClusterIP: it has ${portNames(kept)}`,
        "too, which cluster.toml lets nobody outside the cluster reach.",
      ]),
  ];
}

/**
 * One kubernetes-placed bundle as a manifest: a Deployment and a Service, or
 * a Job when the bundle runs to completion, the claim that holds the state it
 * declares, and a NetworkPolicy that opens its ports with `expose = "edge"`.
 * The gateway's has what the gateway serves, by a ConfigMap that `cluster k8s`
 * writes.
 *
 * @param {object} bundle a validated bundle (the zod shape)
 * @param {{bundles: Array, connections: Array, env: string, lock?: object, declared: object}} cluster the
 *   checkable bundles (see `checkableBundle`), normalized connections, the
 *   parsed cluster.lock.toml ({} when there is none), and the cluster as
 *   declared: the image is decided from the last two (`decidedImage`)
 * @returns {string} YAML, with a header saying where each part came from
 */
export function kubernetesWorkload(bundle, { bundles, connections, env, lock = {}, declared }) {
  const { external, source } = requireWorkload(bundle, lock, declared);
  const { image, pinnedBy } = workloadImage(source);
  const name = bundle.name;
  const byName = new Map(bundles.map((b) => [b.name, b]));
  const ports = portsFor(byName.get(name), env).filter(isExposed);
  if (ports.length) assertServiceName(name, "exposes a port, so it is lowered with a Service named after it, which a peer dials");
  const job = external.runs === "job";
  const { rows, literal, bound, secrets, inside, flags, addresses } = podEnv(bundle, { byName, connections, env, kind: "kubernetes", declared });
  const resources = resourcesOf(bundle);
  const labels = () => ({ [LABEL]: name });
  const metadata = () => ({ name, namespace: name, labels: labels() });
  const state = loweredState(bundle, { namespace: name, labels: labels() });
  const gateway = loweredGateway(bundle);
  const volumeMounts = [state, gateway].flatMap(({ container: given }) => given.volumeMounts ?? []);
  const volumes = [state, gateway].flatMap(({ pod: given }) => given.volumes ?? []);

  const container = {
    name,
    image,
    ...started(external, addresses, flags),
    ...(ports.length ? { ports: ports.map((p) => ({ name: p.name, containerPort: p.listen })) } : {}),
    ...(rows.length ? { env: rows } : {}),
    ...(resources.limits ? { resources } : {}),
    ...(volumeMounts.length ? { volumeMounts } : {}),
    securityContext: securityContext({ root: needsRoot(bundle), rights: rightsOf(bundle, env) }, "kubernetes"),
  };
  const calls = apiCalls(name, { byName, connections, env });
  const pod = { automountServiceAccountToken: calls.length > 0, containers: [container], ...state.pod, ...(volumes.length ? { volumes } : {}) };
  const objects = [...state.objects];
  if (job) {
    objects.push({
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: metadata(),
      spec: { template: { metadata: { labels: labels() }, spec: { ...pod, restartPolicy: "Never" } } },
    });
  } else {
    objects.push({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: metadata(),
      spec: { replicas: 1, ...state.deployment, selector: { matchLabels: labels() }, template: { metadata: { labels: labels() }, spec: pod } },
    });
  }
  if (ports.length) {
    objects.push({
      apiVersion: "v1",
      kind: "Service",
      metadata: metadata(),
      // `port` is what a peer dials; `targetPort` is what the workload binds.
      spec: { selector: labels(), ports: ports.map((p) => ({ name: p.name, port: p.port, targetPort: p.listen, appProtocol: p.appProtocol })) },
    });
  }

  // A port a microvm bundle dials needs no policy here: `cluster k8s` admits
  // every source to it.
  const bridges = bridgedConnections(bundles, connections, env).filter((e) => e.to === name);
  const edge = ports.filter((p) => p.expose === "edge" && !bridges.some((e) => e.port === p.name));
  const policy = `${name}-edge`;
  const kept = ports.filter((p) => p.expose !== "edge" && !bridges.some((e) => e.port === p.name)).map((p) => p.name);
  if (edge.length) {
    objects.push({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { ...metadata(), name: policy },
      spec: { podSelector: { matchLabels: labels() }, policyTypes: ["Ingress"], ingress: [{ ports: edge.map((p) => ({ protocol: "TCP", port: p.listen })) }] },
    });
  }

  // A Worker inside this bundle's workerd is in its pod: no policy admits it.
  // A Worker inside another bundle's dials from that bundle's pods, which are
  // the ones admitted (ADR-0089 §4).
  const callers = [...new Set(
    placedConnections({ bundles, connections }).filter((c) => c.targets.some((t) => t.env === env && t.bundle === name)).map((c) => {
      const dialer = dialerOf(c, byName);
      return dialer === c.from ? dialer : `${dialer} (for ${c.from}, a Worker inside it)`;
    }),
  )];
  const header = headerOf({
    name, env, external, source, literal, bound, secrets, inside, pinnedBy, resources,
    what: [...new Set(objects.map(({ kind }) => `a ${kind}`))].join(", ").replace(/, (?=[^,]*$)/, () => " and "),
    tail: [
      ...state.lines, ...gateway.lines, ...rightsLines(bundle), "", ...tokenLines(calls, "kubernetes"), "",
      ...admitted(callers, bridges, kept), ...(edge.length ? ["", ...opened(policy, edge.map((p) => p.name), kept)] : []),
    ],
  });
  return yamlStreamText(header, objects, `the manifest lowered for "${name}"`);
}

/**
 * One knative-placed bundle as a Knative Service.
 *
 * Knative serves one HTTP port per Service and dials it on 80, so the bundle
 * must expose exactly one port, dialled on 80 in this placement, speaking a
 * protocol Knative has a wire for. A job is not a Knative Service: it has no
 * requests to scale on. Its options are `kubernetesWorkload`'s.
 */
export function knativeWorkload(bundle, { bundles, connections, env, lock = {}, declared }) {
  const { external, source } = requireWorkload(bundle, lock, declared);
  const { image, pinnedBy } = workloadImage(source);
  const name = bundle.name;
  const where = `bundle "${name}"`;
  if (external.runs === "job") {
    throw new Error(`${where} runs = "job", and a Knative Service runs to serve requests. Place it kind = "kubernetes": it is lowered to a Job there`);
  }
  assertServiceName(name, "is lowered to a Knative Service named after it, which Knative serves at a Kubernetes Service of that name, where a peer dials it");
  const byName = new Map(bundles.map((b) => [b.name, b]));
  const ports = portsFor(byName.get(name), env).filter(isExposed);
  if (ports.length !== 1) {
    throw new Error(`${where} exposes ${ports.length} ports; a Knative Service serves exactly one`);
  }
  const [port] = ports;
  const wires = Object.hasOwn(KNATIVE_WIRES, port.appProtocol) ? KNATIVE_WIRES[port.appProtocol] : [];
  if (wires.length === 0) {
    throw new Error(`${where} port "${port.name}" speaks "${port.appProtocol}", which Knative has no wire for; a Knative Service serves HTTP only`);
  }
  const { rows, literal, bound, secrets, inside, flags, addresses } = podEnv(bundle, { byName, connections, env, kind: "knative", declared });
  const resources = resourcesOf(bundle);
  const container = {
    name,
    image,
    ...started(external, addresses, flags),
    // Knative reads the wire from the port's name, and routes to this number.
    ports: [{ name: wires[0], containerPort: port.listen }],
    ...(rows.length ? { env: rows } : {}),
    ...(resources.limits ? { resources } : {}),
    securityContext: securityContext({ root: needsRoot(bundle), rights: rightsOf(bundle, env) }, "knative"),
  };
  const calls = apiCalls(name, { byName, connections, env });
  const service = {
    apiVersion: "serving.knative.dev/v1",
    kind: "Service",
    // expose = "cluster" means no route from outside: Knative's own label for it.
    metadata: { name, namespace: name, labels: { [LABEL]: name, ...(port.expose === "edge" ? {} : { [KNATIVE_VISIBILITY_LABEL]: KNATIVE_CLUSTER_LOCAL }) } },
    spec: { template: { metadata: { labels: { [LABEL]: name } }, spec: { ...(calls.length > 0 ? {} : { automountServiceAccountToken: false }), containers: [container] } } },
  };
  const header = headerOf({
    name, env, external, source, literal, bound, secrets, inside, pinnedBy, resources,
    what: "a Knative Service",
    tail: [
      ...rightsLines(bundle),
      "",
      ...tokenLines(calls, "knative"),
      "",
      `Peers dial it on port ${port.port}; its container listens on ${port.listen}.`,
      port.expose === "edge"
        ? "It has a route from outside the cluster (expose = \"edge\")."
        : `It has no route from outside the cluster (${KNATIVE_VISIBILITY_LABEL}: ${KNATIVE_CLUSTER_LOCAL}).`,
      "Inside the cluster nothing enforces which caller may reach it: that needs a mesh.",
    ],
  });
  return yamlStreamText(header, [service], `the manifest lowered for "${name}"`);
}
