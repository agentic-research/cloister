// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/k8s-run.mjs — how the output of `cluster k8s` is run,
// written beside it (ADR-0070 §4, amendment of 2026-12-08).
//
// `cluster k8s` writes a directory for each bundle, and knows two things about
// running them that it said only in words: the namespace each directory is
// applied in, and the node ports a cluster must publish on this host. Each is
// now a file that a tool reads, so neither is typed again by hand:
//
//   apply.sh    every `kubectl apply`, one directory at a time
//   kind.conf   a kind cluster that the directories can be applied to
//
// Cloister runs neither. Forwarded means forwarded (ADR-0070, Out of scope).
// What is here is exact or absent: a cluster's name, its images, Knative and
// the Secrets a manifest refers to are not known to this command, so none of
// them is written.
//
// Neither file has a name that a reader of manifests takes: kubectl reads a
// directory's `.json`, `.yaml` and `.yml` files (`KUBECTL_READS`), and so does
// a tool that syncs a directory to a cluster. A kind config is YAML with a
// `kind` and an `apiVersion`, so under a `.yaml` name one of those would try
// to apply it. Under `--out`, a file with one of those names is a manifest
// for the cluster, and nothing else is.

import { stringify } from "yaml";

/** The script that applies every directory, at the root of `--out`. */
export const APPLY_SCRIPT = "apply.sh";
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
 * `name` too), and the command after it would address another. Neither file
 * written here names a cluster.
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
export const commentValue = (value) =>
  JSON.stringify(value).replace(/[^\x20-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** What a shell word may hold with no quoting: the characters `shlex.quote` leaves alone. */
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * `value` as one word of a POSIX shell command, whatever it holds. A word of
 * plain characters is written as it is. Anything else goes in single quotes,
 * which take every character as itself, and a single quote is written by
 * closing them around an escaped one. This is the rule of Python's
 * `shlex.quote`.
 *
 * A NUL is refused: no argument of any command can hold one.
 *
 * @param {string} value
 */
export function shellWord(value) {
  if (typeof value !== "string") throw new TypeError(`a shell word is a string, not ${typeof value}`);
  if (value.includes("\0")) throw new Error(`${JSON.stringify(value)} holds a NUL character, which no command argument can`);
  if (PLAIN_WORD.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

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
 * A kind cluster that the output of `cluster k8s` can be applied to, as a
 * kind config (`kind create cluster --config`).
 *
 * It holds what a kind cluster is given when it is created and cannot be
 * given afterwards: the node ports published on this host. Each is one a
 * microvm bundle dials through LLO's broker (`bridgedEdges`), published on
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
 * @param {Array<{connection: string, from: string, to: string, port: string, hostPort: number}>} bridged
 */
export function kindConfig(bridged) {
  const ports = [...new Set(bridged.map((edge) => edge.hostPort))].sort((a, b) => a - b);
  const node = {
    role: "control-plane",
    ...(ports.length === 0 ? {} : {
      extraPortMappings: ports.map((port) => ({ containerPort: port, hostPort: port, listenAddress: "127.0.0.1", protocol: "TCP" })),
    }),
  };
  const published = ports.length === 0
    ? ["# None here: no microvm bundle dials a bundle placed in the cluster."]
    : [
      "# Each is one a microvm bundle dials, published on loopback only. Any user or",
      "# process on this host can reach it there:",
      "#",
      ...ports.flatMap((port) => bridged.filter((edge) => edge.hostPort === port).map((edge) =>
        `#   ${port}  connection ${commentValue(edge.connection)}: ${commentValue(edge.from)} to ${commentValue(edge.to)} port ${commentValue(edge.port)}`)),
    ];
  return [
    "# Written by `cloister cluster k8s`. The next run writes it again.",
    "#",
    "# A kind cluster that the directories beside this file can be applied to:",
    "#",
    `#   kind create cluster --name ${KIND_CLUSTER} --config ${KIND_CONFIG}`,
    `#   sh ${APPLY_SCRIPT} --context ${kindContext(KIND_CLUSTER)}`,
    "#",
    "# It is YAML, and is not named .yaml: nothing that reads manifests from this",
    "# directory should take it for one.",
    "#",
    "# It holds what a kind cluster is given when it is created and cannot be",
    "# given afterwards: the node ports published on this host.",
    ...published,
    "#",
    "# A NetworkPolicy is enforced by the network plugin in kind's node image,",
    "# from kind 0.24. An older kind, or an older image given with --image,",
    "# accepts one and enforces nothing.",
    stringify({ kind: "Cluster", apiVersion: "kind.x-k8s.io/v1alpha4", nodes: [node] }, { lineWidth: 0 }),
  ].join("\n");
}

/**
 * The two files, as `cluster k8s` writes them at the root of `--out`. The
 * script is created executable for whoever the process's umask lets read it.
 *
 * @param {{applies: Parameters<typeof applyScript>[0], bridged: Parameters<typeof kindConfig>[0]}} lowered
 * @returns {Array<{path: string, content: string, mode?: number}>}
 */
export function runFiles({ applies, bridged }) {
  return [
    { path: APPLY_SCRIPT, content: applyScript(applies), mode: 0o777 },
    { path: KIND_CONFIG, content: kindConfig(bridged) },
  ];
}

/**
 * What `cluster k8s` prints about running its output: each directory's apply,
 * the script that is all of them, and the two commands that start it on a new
 * kind cluster. Each path is written as a shell word, so a line can be pasted
 * as it is.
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
  // A bundle placed kubernetes is written a default-deny NetworkPolicy, and
  // one placed knative is written none (`lowerK8s`).
  const policies = applies.some((a) => !knative.includes(a.bundle));
  return [
    ...applies.map((a) => `  ${applyCommand(a.namespace, shellWord(pathOf(a.bundle)))}`),
    `  all of them, in that order: ${script} [arguments for each kubectl apply]`,
    `  on a new kind cluster${policies ? " (kind 0.24 or newer, with its own node image, enforces the NetworkPolicies)" : ""}:`,
    `    kind create cluster --name ${KIND_CLUSTER} --config ${shellWord(pathOf(KIND_CONFIG))}`,
    ...(knative.length === 0 ? [] : [
      `    (install Knative Serving now: ${knative.map((name) => JSON.stringify(name)).join(", ")} ${knative.length === 1 ? "is a Knative Service" : "are Knative Services"})`,
    ]),
    `    ${script} --context ${kindContext(KIND_CLUSTER)}`,
  ];
}
