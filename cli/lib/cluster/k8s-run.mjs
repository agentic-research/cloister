// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/k8s-run.mjs — how the output of `cluster k8s` is run,
// written beside it (ADR-0070 §4, amendment of 2026-12-08).
//
// `cluster k8s` writes a directory for each bundle, and knows three things about
// running them: the namespace each directory is applied in, which bundles have
// one, and the node ports a cluster must publish on this host. Each is a file
// that a tool reads, so none is typed again by hand:
//
//   apply.sh       every `kubectl apply`, one directory at a time
//   leftovers.sh   what is left on the cluster of a bundle that has no directory
//                  any more, which applying the others does not remove (ADR-0071)
//   kind.conf      a kind cluster that the directories can be applied to
//
// Cloister runs none of them. Forwarded means forwarded (ADR-0070, Out of scope).
// What is here is exact or absent: the Kubernetes cluster's name, its images,
// Knative and the Secrets a manifest refers to are not known to this command, so
// none of them is written.
//
// No file here has a name that a reader of manifests takes: kubectl reads a
// directory's `.json`, `.yaml` and `.yml` files (`KUBECTL_READS`), and so does
// a tool that syncs a directory to a cluster. A kind config is YAML with a
// `kind` and an `apiVersion`, so under a `.yaml` name one of those would try
// to apply it. Under `--out`, a file with one of those names is a manifest
// for the cluster, and nothing else is.

import { asciiText, shellWord } from "../printed-text.mjs";
import { yamlStreamText } from "../yaml-text.mjs";
import { WRITTEN_FOR } from "./k8s-policies.mjs";

/** The script that applies every directory, at the root of `--out`. */
export const APPLY_SCRIPT = "apply.sh";
/** The script that lists each bundle left on the cluster, at the root of `--out`. */
export const LEFTOVERS_SCRIPT = "leftovers.sh";
/** The kind cluster config, at the root of `--out`. kind reads the path it is given, whatever its name. */
export const KIND_CONFIG = "kind.conf";

/**
 * The name the commands shown here give a kind cluster, and the kubectl
 * context kind writes for a cluster of a name (`KubeConfigContext` in
 * sigs.k8s.io/kind, read at v0.33.0).
 *
 * The name is given with `--name` because nothing overrides that. A command
 * that named no cluster would make the one `KIND_CLUSTER_NAME` names wherever
 * that variable is set (`OverrideDefaultName`; kind takes it over a config's
 * `name` too), and the command after it would address another. The config
 * written here names none.
 */
export const KIND_CLUSTER = "cloister";
export const kindContext = (cluster) => `kind-${cluster}`;

/**
 * `value` as JSON text that is printable ASCII and nothing else. JSON escapes
 * every control character, and each UTF-16 unit outside ASCII is written as a
 * `\u` escape too, so no character of a name can end the comment line it is
 * written in. A line feed or a carriage return ends a line in any YAML, and
 * JSON escapes both. NEL, LS and PS end one for kind as well, and JSON leaves
 * them as they are: kind decodes its config with go.yaml.in/yaml/v3, a port of
 * libyaml, which ends a comment at any of the five (`is_break`, read at
 * v3.0.4, the version kind v0.33.0 requires).
 *
 * @param {string} value
 */
export const commentValue = (value) => asciiText(JSON.stringify(value));

/**
 * One `kubectl apply` of a directory. `lead` comes first, then the namespace
 * the directory is applied in, when it has one, then the directory.
 *
 * The script and what `cluster k8s` prints are both written by this, so the
 * two cannot say different things about a directory.
 *
 * @param {string} namespace "" for a directory applied in the namespace kubectl is using
 * @param {string} directory already a shell word
 * @param {string[]} [lead] already shell words
 */
const applyCommand = (namespace, directory, lead = []) =>
  ["kubectl", "apply", ...lead, ...(namespace === "" ? [] : ["-n", shellWord(namespace)]), "-f", directory].join(" ");

/**
 * The script that applies what `cluster k8s` wrote: one `kubectl apply` for
 * each directory, in the namespace that directory is applied in, in the order
 * of `applies`.
 *
 * It is POSIX sh, and uses nothing but the shell and kubectl. Each directory
 * is found beside the script, from the path the script was started by, so it
 * runs from any working directory. `set -e` stops it at the first apply that
 * fails. The caller's arguments are given to every `kubectl apply` ahead of
 * the namespace: kubectl takes the last `-n` it is given, so a namespace
 * written here stands whatever the caller passes.
 *
 * @param {Array<{bundle: string, namespace: string}>} applies from `lowerK8s`;
 *   `namespace` is "" for a directory applied in the namespace kubectl is using
 */
export function applyScript(applies) {
  return [
    "#!/bin/sh",
    "# Written by `cloister cluster k8s`. The next run writes it again.",
    "#",
    "# Applies each directory beside this file to the cluster kubectl is pointed",
    "# at, each in the namespace on its line. Arguments are given to every",
    "# `kubectl apply`:",
    "#",
    `#   sh ${APPLY_SCRIPT} --context ${kindContext(KIND_CLUSTER)}`,
    "#",
    "# They come before the namespace on a line, and kubectl takes the last one",
    "# it is given, so a namespace written here stands.",
    ...(applies.some((a) => a.namespace === "")
      ? ["# A line with none applies its directory in the namespace kubectl is using."]
      : []),
    "set -e",
    "case $0 in",
    "  */*) here=${0%/*} ;;",
    "  *) here=. ;;",
    "esac",
    ...applies.map((a) => applyCommand(a.namespace, `"$here"/${shellWord(a.bundle)}`, ['"$@"'])),
    "",
  ].join("\n");
}

/**
 * The script that lists each bundle left on the cluster: one that a directory of
 * this cluster and env was applied for, and that `applies` holds no more, or
 * holds in another namespace. Applying a directory removes nothing another left,
 * so such a bundle runs until somebody deletes it (ADR-0071). The script deletes
 * nothing: a namespace goes with all it holds, a volume it claims among it, so
 * that is the operator's to do.
 *
 * It asks for NetworkPolicies by their labels, since every bundle has at least
 * one, and is POSIX sh that uses nothing but the shell and kubectl, as
 * `applyScript`'s is. The caller's arguments come before its own: kubectl takes
 * the last `-o` it is given. Where it finds no policy at all it fails, since the
 * directories have not been applied to that cluster.
 *
 * A label's value and a namespace hold no space, and nothing the shell reads as
 * a pattern, so what kubectl prints is split into words as it is.
 *
 * @param {{cluster: string, env: string, applies: Array<{bundle: string, namespace: string}>}} written
 */
export function leftoversScript({ cluster, env, applies }) {
  // One applied in the namespace kubectl is using may be in any.
  const here = applies.map(({ bundle, namespace }) => `${shellWord(bundle)}/${namespace === "" ? "*" : shellWord(namespace)}`);
  const whose = `cluster ${JSON.stringify(cluster)}, env ${JSON.stringify(env)}`;
  const nothing = `${LEFTOVERS_SCRIPT}: kubectl found no NetworkPolicy of ${whose}. Apply the directories beside this file, or point kubectl at the cluster they are applied to`;
  return [
    "#!/bin/sh",
    "# Written by `cloister cluster k8s`. The next run writes it again.",
    "#",
    "# Lists the bundles left on the cluster kubectl is pointed at. One is left when",
    "# it was applied there for this cluster.toml and env, and has no directory",
    "# beside this file any more, or has one that is applied in another namespace:",
    "#",
    `#   ${whose}`,
    "#",
    "# It deletes nothing. Arguments are given to `kubectl get`:",
    "#",
    `#   sh ${LEFTOVERS_SCRIPT} --context ${kindContext(KIND_CLUSTER)}`,
    "set -e",
    'found=$(kubectl get networkpolicies "$@" --all-namespaces \\',
    `  -l ${shellWord(`${WRITTEN_FOR.cluster}=${cluster},${WRITTEN_FOR.env}=${env}`)} \\`,
    `  -o ${shellWord(`jsonpath={range .items[*]}{.metadata.labels.${WRITTEN_FOR.bundle.replaceAll(".", "\\.")}}{"/"}{.metadata.namespace}{"\\n"}{end}`)})`,
    'if [ -z "$found" ]; then',
    `  echo ${shellWord(nothing)} >&2`,
    "  exit 1",
    "fi",
    "listed=' '",
    "for at in $found; do",
    "  case $at in",
    `    ${here.join(" | ")}) continue ;;`,
    "  esac",
    '  case $listed in *" $at "*) continue ;; esac',
    '  listed="$listed$at "',
    '  echo "bundle \\"${at%%/*}\\" in namespace \\"${at#*/}\\""',
    "done",
    "",
  ].join("\n");
}

/**
 * A kind cluster that the output of `cluster k8s` can be applied to, as a
 * kind config (`kind create cluster --config`).
 *
 * It holds what a kind cluster is given when it is created and cannot be
 * given afterwards: the node ports published on this host. Each is one a
 * microvm bundle dials through LLO's broker (`bridgedEdges`), or one the
 * Service of a port with `expose = "edge"` states (ADR-0069 §2), published on
 * loopback. The address is always written: kind publishes a mapping that
 * states none on every interface of the host (`validatePortMappings` reads an
 * empty `listenAddress` as 0.0.0.0).
 *
 * The fields are kind's own, read from `pkg/apis/config/v1alpha4/types.go` at
 * v0.33.0. kind decodes a config strictly, so a field it does not define is
 * refused when the cluster is created. One node is written: it is kind's
 * default, and the node a mapping belongs to. Two connections may reach one
 * port, and kind refuses two mappings of the same address, port and protocol,
 * so a port is mapped once. The protocol is TCP because every policy lowered
 * for a connection admits TCP and nothing else.
 *
 * @param {object} open
 * @param {Array<{connection: string, from: string, to: string, port: string, hostPort: number}>} open.bridged
 * @param {Array<{bundle: string, port: string, hostPort: number}>} open.published
 */
export function kindConfig({ bridged, published }) {
  const reasons = [
    ...bridged.map((e) => [e.hostPort, `connection ${commentValue(e.connection)}: ${commentValue(e.from)} to ${commentValue(e.to)} port ${commentValue(e.port)}`]),
    ...published.map((p) => [p.hostPort, `port ${commentValue(p.port)} of ${commentValue(p.bundle)}, which has expose = "edge"`]),
  ];
  const ports = [...new Set(reasons.map(([port]) => port))].sort((a, b) => a - b);
  const node = {
    role: "control-plane",
    ...(ports.length === 0 ? {} : {
      extraPortMappings: ports.map((port) => ({ containerPort: port, hostPort: port, listenAddress: "127.0.0.1", protocol: "TCP" })),
    }),
  };
  const listed = ports.length === 0
    ? [
      "None here: no microvm bundle dials a bundle placed in the cluster, and no",
      'Service states a node port for a port with expose = "edge".',
    ]
    : [
      "Each is published on loopback only. Any user or process on this host can",
      "reach it there:",
      "",
      ...ports.flatMap((port) => reasons.filter(([at]) => at === port).map(([, why]) => `  ${port}  ${why}`)),
    ];
  return yamlStreamText([
    "Written by `cloister cluster k8s`. The next run writes it again.",
    "",
    "A kind cluster that the directories beside this file can be applied to:",
    "",
    `  kind create cluster --name ${KIND_CLUSTER} --config ${KIND_CONFIG}`,
    `  sh ${APPLY_SCRIPT} --context ${kindContext(KIND_CLUSTER)}`,
    "",
    "It is YAML, and is not named .yaml: nothing that reads manifests from this",
    "directory should take it for one.",
    "",
    "It holds what a kind cluster is given when it is created and cannot be",
    "given afterwards: the node ports published on this host.",
    ...listed,
    "",
    "A NetworkPolicy is enforced by the network plugin in kind's node image,",
    "from kind 0.32. That of kind 0.24 to 0.31 lets a pod call the node it runs",
    "on all the same, where this cluster's API server is. An older kind, or an",
    "older image given with --image, accepts a policy and enforces nothing.",
  ], [{ kind: "Cluster", apiVersion: "kind.x-k8s.io/v1alpha4", nodes: [node] }], KIND_CONFIG);
}

/**
 * The files, as `cluster k8s` writes them at the root of `--out`. A script is
 * created executable for whoever the process's umask lets read it.
 *
 * @param {{cluster: string, env: string, applies: Parameters<typeof applyScript>[0]} & Parameters<typeof kindConfig>[0]} lowered
 * @returns {Array<{path: string, content: string, mode?: number}>}
 */
export function runFiles({ cluster, env, applies, bridged, published }) {
  return [
    { path: APPLY_SCRIPT, content: applyScript(applies), mode: 0o777 },
    { path: LEFTOVERS_SCRIPT, content: leftoversScript({ cluster, env, applies }), mode: 0o777 },
    { path: KIND_CONFIG, content: kindConfig({ bridged, published }) },
  ];
}

/**
 * What `cluster k8s` prints about running its output: each directory's apply,
 * the script that is all of them, the one that lists what is left, and the two
 * commands that start it on a new kind cluster. Each path is written as a shell
 * word, so a line can be pasted as it is.
 *
 * A bundle placed "knative" is a Knative Service, which a cluster accepts only
 * once Knative Serving is installed. Which release, and which ingress, is the
 * operator's choice, so it is named between the two commands and not written
 * as one.
 *
 * @param {object} run
 * @param {Array<{bundle: string, namespace: string}>} run.applies from `lowerK8s`
 * @param {(file: string) => string} run.pathOf a file or directory of `--out`, as the caller named `--out`
 * @param {string[]} run.knative the bundles placed "knative"
 */
export function runLines({ applies, pathOf, knative }) {
  const script = `sh ${shellWord(pathOf(APPLY_SCRIPT))}`;
  return [
    ...applies.map((a) => `  ${applyCommand(a.namespace, shellWord(pathOf(a.bundle)))}`),
    `  all of them, in that order: ${script} [arguments for each kubectl apply]`,
    `  the bundles left on the cluster that have no directory here: sh ${shellWord(pathOf(LEFTOVERS_SCRIPT))} [arguments for kubectl get]`,
    "  on a new kind cluster (kind 0.32 or newer, with its own node image, enforces the NetworkPolicies):",
    `    kind create cluster --name ${KIND_CLUSTER} --config ${shellWord(pathOf(KIND_CONFIG))}`,
    ...(knative.length === 0 ? [] : [
      `    (install Knative Serving now: ${knative.map((name) => JSON.stringify(name)).join(", ")} ${knative.length === 1 ? "is a Knative Service" : "are Knative Services"})`,
    ]),
    `    ${script} --context ${kindContext(KIND_CLUSTER)}`,
  ];
}
