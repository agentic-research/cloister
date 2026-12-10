#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# dev/lowered-kind.sh — apply what cloister lowers to a real cluster, and see
# that it does what cluster.toml says (ADR-0074 §7, ADR-0070 §4).
#
# Every other test of lowering stops at the YAML. This one runs it:
#
#   1. `cluster resolve` pins each image by its registry digest, and
#      `cluster lower` writes the manifests from a hand-written cluster.toml
#   2. `cluster k8s --locked --fail-on unknown` checks them, with every file a
#      placement row lists beside its manifest, each image pinned by digest
#      and every address accounted for, and writes the NetworkPolicies and a
#      copy of each file, named in the order to apply it.
#      Beside them it writes how they are run: a kind cluster config and the
#      script that applies every directory
#   3. the kind cluster is created from that config, and that script puts all
#      of it on the cluster. Nothing here says again which namespace a
#      directory goes in
#   4. then the graph is observed, not assumed
#
# Three scenarios, chosen by the first argument:
#
#   kubernetes (default)   test/e2e/lowered-kind/cluster.toml
#       - the declared caller reaches the server at the address lowering wrote
#       - the declared Job runs to completion
#       - a bundle whose address is in a Secret, which the operator keeps in a
#         file of its own, reaches the server at the address the cluster gave
#         it, in the Namespace the operator wrote (ADR-0070 §2, extraManifests)
#       - an undeclared pod is REFUSED by the cluster
#       - the port a microvm bundle dials (a bridged edge, ADR-0072 §4) is
#         published on the host's loopback, and nowhere else, by the kind.conf
#         the cluster was created from, and answers there
#       - and, as `cluster graph` says ("none"), an undeclared pod reaches
#         that port too: the NetworkPolicy that admits a dial through a node
#         port cannot tell its sources apart (ADR-0070 §3)
#       - the declared caller reaches a Service cloister does not place, the
#         operator's, at the cluster DNS name lowering wrote for the
#         connection that names it (ADR-0069 §1)
#       - and, as `cluster graph` says ("none"), an undeclared pod reaches it
#         too: cloister writes no NetworkPolicy in a namespace it places
#         nothing in
#       - a process holds every argument and variable its bundle declares,
#         byte for byte, read back from /proc: kubelet expanded none of them,
#         and kubectl's YAML reader read each string as a string (ADR-0074 §4)
#
#   knative                test/e2e/lowered-knative/cluster.toml
#       Knative Serving and Kourier are installed first.
#       - the Knative Service becomes ready, and has no route from outside
#       - a kubernetes pod reaches it over HTTP, through Knative's ingress
#       - its own pod reaches a kubernetes Service (knative → kubernetes)
#       - an undeclared pod is REFUSED by that kubernetes Service
#
#   drafted                test/e2e/drafted-kind/plan.show.json
#       A system that lives in GCP, started here as well. Nobody wrote this
#       cluster.toml. `inspect --draft` writes it from the rendered Terraform
#       plan, and it is lowered as drafted, unedited. Before that, the plan
#       is checked against it and must hold nothing undeclared or
#       contradicted: each declared edge is evidenced in GCP by what its
#       source is started with and by the invoker grant to its source's own
#       service account, and what each workload runs is what its bundle
#       declares, field by field. Then
#       the same three observations as `kubernetes`. So one declaration is
#       held to both places, GCP by the check and the kind cluster by
#       observation, and the whole path from a plan to an enforcing cluster
#       is run, not only the last step of it. And:
#       - GCP calls four workloads something other than their bundles
#         (server-prod is server here). Each is drafted as its bundle with
#         `--bundle`, the check joins by GCP's names, and everything
#         lowered for kind is named after the bundle
#       - a job that runs two containers is drafted from the one
#         `--container` names, and that is the one that runs: its Job
#         completes, and what it printed is the server's answer
#       - the server runs with the CPU and memory the plan gives it in GCP:
#         the draft copies them to its bundle, and the kernel applies them
#         to its container here (ADR-0088)
#
# The refusals are the ones that matter. Without them this would pass on a
# cluster that enforces nothing, and "strength: policy" would be a word.
#
# Needs: kind (>= 0.24, whose network plugin enforces NetworkPolicy), kubectl,
# docker, node, and curl for the kubernetes and knative scenarios. Run from
# the repository root: `task smoke:lowered-kind` or `task smoke:lowered-knative`.
#
#   KEEP_CLUSTER=1   leave the kind cluster up afterwards, to look around
#   CLUSTER_NAME     kind cluster name (default: cloister-lowered-<scenario>)

set -euo pipefail

SCENARIO="${1:-kubernetes}"
case "$SCENARIO" in
  kubernetes) INPUT="test/e2e/lowered-kind/cluster.toml" ;;
  knative) INPUT="test/e2e/lowered-knative/cluster.toml" ;;
  drafted) INPUT="test/e2e/drafted-kind/plan.show.json" ;;
  *) printf 'usage: dev/lowered-kind.sh [kubernetes|knative|drafted]\n' >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLUSTER_NAME="${CLUSTER_NAME:-cloister-lowered-${SCENARIO}}"
CONTEXT="kind-${CLUSTER_NAME}"
ENV_NAME="local"
WORK="$(mktemp -d)"

# Knative Serving and its Kourier ingress, pinned by release and by digest:
# what is applied to the cluster is exactly what was reviewed.
KNATIVE_VERSION="knative-v1.24.0"
KNATIVE_MANIFESTS=(
  "https://github.com/knative/serving/releases/download/${KNATIVE_VERSION}/serving-crds.yaml 85dfaab78eb0032e920f754198ee9f2c7e94d1ae6d3583768b0ba910646f5f36"
  "https://github.com/knative/serving/releases/download/${KNATIVE_VERSION}/serving-core.yaml 04535dccf8f7bc615e7a21e9cbf73bb133daef3047e91488f203900ba81fb2c3"
  "https://github.com/knative-extensions/net-kourier/releases/download/${KNATIVE_VERSION}/kourier.yaml 60c7f7a1c1d503075f653e58e2a5b48d0417da5659f0d2be988b8fa1c2b165f8"
)

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\nFAIL: %s\n' "$*" >&2; exit 1; }
k() { kubectl --context "$CONTEXT" "$@"; }

TOOLS=(kind kubectl docker node)
[ "$SCENARIO" = "knative" ] && TOOLS+=(curl sha256sum) # to fetch and verify the Knative release
[ "$SCENARIO" = "kubernetes" ] && TOOLS+=(curl) # to dial a node port from the host
for tool in "${TOOLS[@]}"; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed; the $SCENARIO scenario needs: ${TOOLS[*]}"
done

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    # What a person would look at first, while the cluster still exists.
    say "state at failure"
    k get pods,jobs,networkpolicies --all-namespaces -o wide 2>/dev/null || true
    [ "$SCENARIO" = "knative" ] && { k get ksvc,revisions,routes --all-namespaces 2>/dev/null || true; }
    k get events --all-namespaces --sort-by=.lastTimestamp 2>/dev/null | tail -30 || true
  fi
  if [ "${KEEP_CLUSTER:-0}" = "1" ]; then
    printf '\nkind cluster "%s" left running (KEEP_CLUSTER=1). Delete it with: kind delete cluster --name %s\n' "$CLUSTER_NAME" "$CLUSTER_NAME"
  else
    kind delete cluster --name "$CLUSTER_NAME" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

# host:port of a URL. One with no port is dialled on its scheme's port.
hostport_of() { # <url>
  local hostport="${1#*://}"
  hostport="${hostport%%/*}"
  case "$hostport" in *:*) ;; *) hostport="${hostport}:80" ;; esac
  printf '%s' "$hostport"
}

# host:port of the address a bundle was GIVEN in an env var, read back from
# what was applied. Using it, and not a copy typed here, is what makes this a
# test of the lowering.
given_hostport() { # <namespace> <kind/name> <env var> <jsonpath to the pod spec>
  local url
  url="$(k get "$2" -n "$1" -o "jsonpath={$4.containers[0].env[?(@.name==\"$3\")].value}")"
  [ -n "$url" ] || fail "$2 has no $3: lowering did not write the connection's address"
  printf '%s was given %s=%s\n' "$2" "$3" "$url" >&2
  hostport_of "$url"
}

# A policy takes a moment to reach the node after it is applied, so each
# observation is retried until it holds. The two can only be told apart by
# which way they are allowed to settle: a declared edge must come to work, and
# an undeclared one must come to be refused, each within the time given.
connects() { # <namespace> <pod or deployment/name> <host:port> [container]
  k exec -n "$1" "$2" ${4:+-c "$4"} -- /agnhost connect --timeout=3s "$3" >/dev/null 2>&1
}
must_connect() { # <what> <namespace> <target> <host:port> [container]
  for _ in $(seq 1 30); do
    if connects "$2" "$3" "$4" "${5:-}"; then echo "ok: $1"; return 0; fi
    sleep 2
  done
  fail "$1: could not reach $4, though cluster.toml declares the connection"
}
must_be_refused() { # <what> <namespace> <target> <host:port>
  local refused=0
  for _ in $(seq 1 15); do
    if ! connects "$2" "$3" "$4"; then refused=1; break; fi
    sleep 2
  done
  [ "$refused" = "1" ] || fail "$1: reached $4 with no declared connection: the cluster is not enforcing the NetworkPolicy"
  # Refused once is not enough if it was a blip: it must stay refused.
  for _ in 1 2 3; do
    if connects "$2" "$3" "$4"; then fail "$1: was refused and then got through: the denial does not hold"; fi
  done
  echo "ok: $1"
}

if [ "$SCENARIO" = "drafted" ]; then
  say "draft cluster.toml from the rendered plan"
  # The env the plan describes is "prod"; "$ENV_NAME" is the second placement,
  # the one lowered here. The draft is used exactly as written.
  # `inspect` refuses a plan that git tracks, because a real rendered plan
  # prints secrets. This fixture is a trimmed plan of public test images with
  # none in it, so it is read from a copy outside the repository, which is
  # what the refusal tells an operator to do.
  # `batch-prod` runs two containers, and nothing in a Cloud Run job says
  # which is the job, so the operator names it (ADR-0074, amendment of
  # 2026-12-03). GCP calls server, caller, probe and batch by other names, and
  # the operator says which bundle each is (amendment of 2026-12-04): the draft
  # writes GCP's name on the bundle's prod row, and kind's from the bundle.
  cp "$ROOT/$INPUT" "$WORK/plan.json"
  node "$ROOT/bin/cloister.mjs" inspect --terraform "$WORK/plan.json" --draft --name drafted-kind \
    --env prod --local "$ENV_NAME" --container batch-prod=main \
    --bundle server-prod=server --bundle caller-prod=caller --bundle probe-prod=probe --bundle batch-prod=batch > "$WORK/cluster.toml"
  cat "$WORK/cluster.toml"

  say "check the plan against what was drafted: GCP holds the same graph"
  # The plan's own placement is only checked (ADR-0074 §6). Each workload runs
  # as its own service account, and nothing in the plan opens the server to
  # everyone, so Cloud Run lets a caller invoke it only with the invoker role.
  # Every declared edge must then be evidenced in the plan twice: by what its
  # source is started with, and by a grant to its source's own account. Each
  # resource joins its bundle by the name the bundle's prod row gives, and
  # what it runs is held to that bundle field by field. An undeclared or
  # contradicted finding stops the run before anything is lowered for kind: a
  # grant cluster.toml does not declare (as when batch is left undrafted), a
  # public grant, or a value the bundle does not hold. The plan knows each
  # SERVER_URL only after apply, so those are unknown, and are all it may
  # leave unknown: cli/test/cluster/lower.test.mjs pins every finding that is
  # not evidenced, in `task lint`.
  node "$ROOT/bin/cloister.mjs" inspect --terraform "$WORK/plan.json" --dir "$WORK" --env prod --fail-on undeclared,contradicted \
    || fail "the plan does not check clean against the drafted cluster.toml: the report above says why"
else
  # The scenario's directory is the cluster directory, copied whole:
  # cluster.toml, and each file of the operator's that a placement row lists
  # beside the manifest lowering writes (extraManifests). Lowering writes none
  # of those.
  cp -R "$(dirname "$ROOT/$INPUT")"/. "$WORK"/
fi

say "pin each image cluster.toml names by its registry digest"
# What an operator does before a locked apply (ADR-0083 §2, §5): the lock
# records each image's digest, the lowered manifests run it, and
# `cluster k8s --locked` refuses one that does not.
node "$ROOT/bin/cloister.mjs" cluster resolve --dir "$WORK"

say "lower cluster.toml to manifests ($SCENARIO)"
node "$ROOT/bin/cloister.mjs" cluster lower --dir "$WORK" --env "$ENV_NAME"

if [ "$SCENARIO" = "kubernetes" ]; then
  say "publish the node port the microvm bundle dials, as an operator would"
  # vm dials published from the host, through the node port its Service
  # publishes (ADR-0072 §4). Which port is the operator's to write in the
  # manifest, and never cloister's (ADR-0070 §2): lowering wrote a ClusterIP
  # Service and says so in the file's header, and `cluster k8s` refuses the
  # edge until the Service publishes one. This is that edit, and nothing else.
  node "$ROOT/dev/publish-node-port.mjs" "$WORK/published.yaml" http 30080
fi

say "check the manifests, every image pinned by digest, and write the NetworkPolicies"
# A value that names a cluster address no declared connection reaches is
# refused whatever the flags say (ADR-0070 §2, amendment of 2026-12-08), and
# `--fail-on unknown` refuses a connection or reference left unread as well.
# What lowering writes leaves neither, so a refusal here is a regression in
# lowering or in the check, and nothing is applied.
node "$ROOT/bin/cloister.mjs" cluster k8s --dir "$WORK" --env "$ENV_NAME" --out "$WORK/k8s" --locked --fail-on unknown

say "create kind cluster \"$CLUSTER_NAME\" from the kind.conf cluster k8s wrote"
# kind.conf is what a kind cluster must be given when it is created. kind
# decodes it strictly, so a field it does not define stops the run here.
kind delete cluster --name "$CLUSTER_NAME" >/dev/null 2>&1 || true
kind create cluster --name "$CLUSTER_NAME" --config "$WORK/k8s/kind.conf" --wait 120s

if [ "$SCENARIO" = "knative" ]; then
  say "install Knative Serving and Kourier ($KNATIVE_VERSION)"
  for entry in "${KNATIVE_MANIFESTS[@]}"; do
    url="${entry% *}"
    digest="${entry#* }"
    file="$WORK/$(basename "$url")"
    # Any failed answer is tried again, not only the statuses curl calls
    # transient: GitHub's release CDN has answered 618. The digest check
    # below decides what is accepted.
    curl -fsSL --retry 3 --retry-all-errors -o "$file" "$url"
    echo "$digest  $file" | sha256sum -c - >/dev/null || fail "$(basename "$url") does not match its pinned digest"
    k apply -f "$file" >/dev/null
    # The CRDs must be established before the objects that use them.
    case "$url" in *serving-crds.yaml) k wait --for=condition=Established crd --all --timeout=120s >/dev/null ;; esac
  done
  k wait --for=condition=Available deployment --all -n knative-serving --timeout=300s
  k wait --for=condition=Available deployment --all -n kourier-system --timeout=300s
  # After the wait: Knative's webhook validates this ConfigMap, and refuses the
  # change while it is still starting.
  k patch configmap/config-network -n knative-serving --type merge \
    --patch '{"data":{"ingress-class":"kourier.ingress.networking.knative.dev"}}' >/dev/null
fi

if [ "$SCENARIO" = "kubernetes" ]; then
  say "apply the Service cloister does not place, as its owner would"
  # ledger.yaml is the operator's, and no placement row lists it, so `cluster
  # k8s` copied none of it and apply.sh does not apply it. It stands for a
  # Service already in the cluster: caller's connection "ledger" names it, in
  # namespace ops, and nothing cloister writes goes in that namespace.
  k apply -f "$WORK/ledger.yaml"
fi

say "apply, with the apply.sh cluster k8s wrote"
# One directory for each bundle, applied whole, each in the namespace the
# script gives it. kubectl reads a directory's files in name order, and
# `cluster k8s` named them for it: a Namespace before what goes in it, and a
# ConfigMap or Secret before the workload that reads it. The script is given
# only the cluster to talk to.
sh "$WORK/k8s/apply.sh" --context "$CONTEXT"

if [ "$SCENARIO" != "knative" ]; then
  say "wait for the workloads"
  bundles=(server caller stranger)
  [ "$SCENARIO" = "kubernetes" ] && bundles+=(published)
  for bundle in "${bundles[@]}"; do
    k rollout status "deployment/$bundle" -n "$bundle" --timeout=180s
  done
  hostport="$(given_hostport caller deployment/caller SERVER_URL .spec.template.spec)"

  if [ "$SCENARIO" = "drafted" ]; then
    say "the server runs with the CPU and memory the plan gives it in GCP"
    # The plan gives server-prod one CPU and 512Mi. The draft copied both to
    # the server bundle, and lowering wrote them as its container's limits
    # (ADR-0088). What is read here is what the kernel applies, inside the
    # container (cgroup v2): 512Mi is 536870912 bytes, and one CPU is a quota
    # of 100000 µs in every 100000 µs period.
    memory="$(k exec -n server deployment/server -- cat /sys/fs/cgroup/memory.max)" \
      || fail "could not read the server's memory limit: the kind node needs cgroup v2"
    cpu="$(k exec -n server deployment/server -- cat /sys/fs/cgroup/cpu.max)" \
      || fail "could not read the server's CPU limit: the kind node needs cgroup v2"
    [ "$memory" = "536870912" ] || fail "the server's memory limit is \"$memory\", not 536870912 bytes (512Mi), the plan's"
    [ "$cpu" = "100000 100000" ] || fail "the server's CPU limit is \"$cpu\", not \"100000 100000\" (one CPU), the plan's"
    echo "ok: server runs with one CPU and 512Mi, as in GCP"
  fi

  say "the declared caller reaches the server"
  must_connect "caller → server" caller deployment/caller "$hostport"

  say "the declared Job runs to completion"
  k wait --for=condition=complete job/probe -n probe --timeout=180s || fail "the probe Job did not complete: it could not reach the server"
  echo "ok: probe → server, and the Job finished"

  if [ "$SCENARIO" = "kubernetes" ]; then
    say "a bundle given its address in a Secret, in a file of its own, reaches the server"
    # reader's manifest holds a reference to Secret "reader-env" and no
    # address. The Secret is the operator's, in reader-secret.yaml, and
    # reader's placement row lists that file. So `cluster k8s` read the address
    # in it, held it to the declared connection, and copied the file to be
    # applied before the workload that reads it. The address is read here from
    # inside the pod: it is what the cluster gave the container.
    k rollout status deployment/reader -n reader --timeout=180s
    # shellcheck disable=SC2016 # $SERVER_URL is the container's, for its own shell
    reader_url="$(k exec -n reader deployment/reader -- sh -c 'printf %s "$SERVER_URL"')"
    [ -n "$reader_url" ] || fail "reader's container has no SERVER_URL: the Secret its placement row lists did not reach it"
    printf 'deployment/reader was given SERVER_URL=%s, from Secret "reader-env"\n' "$reader_url"
    must_connect "reader → server" reader deployment/reader "$(hostport_of "$reader_url")"

    # The Namespace is the operator's as well, in reader-namespace.yaml, the
    # last file the row lists. It was applied first, or the Secret would have
    # been refused for want of it. Its label shows the Namespace on the cluster
    # is the operator's object, and not one cloister wrote in its place.
    purpose="$(k get namespace reader -o jsonpath='{.metadata.labels.purpose}')"
    [ "$purpose" = "lowered-kind-smoke" ] || fail "namespace reader carries purpose=\"$purpose\", not the label the operator's own Namespace gives it"
    echo "ok: reader runs in the Namespace its operator wrote"

    say "the port a microvm bundle dials is published on the host's loopback, and answers there"
    # kind.conf, which `cluster k8s` wrote from the node port in published's
    # manifest, publishes it on 127.0.0.1 and nowhere else. docker says where
    # the node's port is bound.
    bound="$(docker port "${CLUSTER_NAME}-control-plane" 30080/tcp)" \
      || fail "the kind node publishes no port 30080: the cluster was not created with the mapping kind.conf holds"
    [ "$bound" = "127.0.0.1:30080" ] || fail "node port 30080 is bound at \"$bound\", not at 127.0.0.1:30080 alone: kind.conf did not publish it on loopback"
    echo "ok: node port 30080 is bound at $bound only"
    # No microVM runs here. LLO's broker dials this address from the host for
    # vm's guest (ADR-0072 §4), and so does this. The answer is the hostname
    # of the pod that served it, so it is published that answered.
    served=""
    for _ in $(seq 1 30); do
      served="$(curl -fsS --max-time 5 http://127.0.0.1:30080/hostname 2>/dev/null || true)"
      case "$served" in published-*) break ;; esac
      sleep 2
    done
    case "$served" in
      published-*) echo "ok: host → published at 127.0.0.1:30080, answered by $served" ;;
      *) fail "nothing answered at 127.0.0.1:30080, the node port vm dials: ${served:-no response}" ;;
    esac

    say "an undeclared pod reaches the port a microvm bundle dials, as cluster graph says"
    # The NetworkPolicy that admits vm's dial cannot name its source: a dial
    # through a node port has no pod to select. So it admits every source on
    # that port, and `cluster graph` calls every edge into published "none"
    # (ADR-0070 §3). stranger declares no connection to published and gets
    # in, while the server's policy refuses it below: the difference is the
    # bridge, not a cluster that enforces nothing.
    reached=0
    for _ in $(seq 1 30); do
      if connects stranger deployment/stranger published.published.svc.cluster.local:8080; then reached=1; break; fi
      sleep 2
    done
    [ "$reached" = "1" ] || fail "stranger could not reach published, though cluster graph says every edge into it is \"none\": the NetworkPolicy that admits vm's dial admits every source on that port"
    echo "ok: stranger → published, with no declared connection: none, as cluster graph says"

    say "the declared caller reaches a Service cloister does not place"
    # caller's connection "ledger" names Service ledger in namespace ops, which
    # was applied above. Lowering wrote its cluster DNS name and the port the
    # connection declares, and `cluster k8s` held that address to the
    # connection. The address is read back from what was applied.
    k rollout status deployment/ledger -n ops --timeout=180s
    ledger_hostport="$(given_hostport caller deployment/caller LEDGER_URL .spec.template.spec)"
    [ "$ledger_hostport" = "ledger.ops.svc.cluster.local:8080" ] \
      || fail "caller was given LEDGER_URL at $ledger_hostport, not Service ledger's cluster DNS name at the port the connection declares"
    must_connect "caller → ledger" caller deployment/caller "$ledger_hostport"

    say "an undeclared pod reaches that Service too, as cluster graph says"
    # Cloister writes no NetworkPolicy in a namespace it places nothing in, so
    # nothing on the cluster tells caller's dial from any other, and `cluster
    # graph` calls the edge "none" (ADR-0070 §3). stranger declares no
    # connection to ledger and gets in, while the server's policy refuses it
    # below.
    reached=0
    for _ in $(seq 1 30); do
      if connects stranger deployment/stranger "$ledger_hostport"; then reached=1; break; fi
      sleep 2
    done
    [ "$reached" = "1" ] || fail "stranger could not reach ledger, though cluster graph says the edge into a Service cloister does not place is \"none\""
    echo "ok: stranger → ledger, with no declared connection: none, as cluster graph says"

    say "a process holds every value its bundle declares, as declared"
    # values declares arguments and variables that a reader would take for
    # something else. kubelet expands `$(NAME)` in a container's command, args
    # and env values from its environment, and kubectl reads a manifest with
    # Go's YAML 1.1 reader, which takes `no`, `~` or `0X1F` written plain for
    # a boolean, a null or a number. Lowering writes each value so that neither
    # happens (ADR-0074 §4). The shell values runs stays process 1, so what it
    # was started with is read from /proc, byte for byte, and held to
    # cluster.toml.
    k rollout status deployment/values -n values --timeout=180s
    k exec -n values deployment/values -- cat /proc/1/cmdline > "$WORK/values.cmdline"
    k exec -n values deployment/values -- cat /proc/1/environ > "$WORK/values.environ"
    node "$ROOT/dev/process-values.mjs" "$WORK/cluster.toml" values "$ENV_NAME" "$WORK/values.cmdline" "$WORK/values.environ" \
      || fail "values' process does not hold what cluster.toml declares: the lines above name each value"
  fi

  if [ "$SCENARIO" = "drafted" ]; then
    say "a job that runs two containers runs the one --container named"
    # In the plan, batch runs a sidecar first, which never exits, and then
    # main, which asks the server for its name. Drafted from main, the Job
    # completes and prints the server pod's name. Drafted from the sidecar, it
    # would not be given the server's address and would never complete. The
    # server's policy admits batch either way: what a workload dials is the
    # workload's, whichever of its containers dials it (ADR-0074), so it is
    # the Job that tells them apart. The log is read from the pod that
    # succeeded, not one that was retried.
    k wait --for=condition=complete job/batch -n batch --timeout=180s || fail "the batch Job did not complete: it was not drafted from main, or main could not reach the server"
    pods="$(k get pods -n batch -l job-name=batch --field-selector=status.phase=Succeeded -o jsonpath='{.items[*].metadata.name}')"
    pod="${pods%% *}"
    [ -n "$pod" ] || fail "the batch Job completed, but no pod of it succeeded"
    answer="$(k logs -n batch "pod/$pod")"
    case "$answer" in
      server-*) echo "ok: batch ran main, which reached the server: answered by $answer" ;;
      *) fail "batch's pod printed \"$answer\", not the name of a server pod" ;;
    esac
  fi

  say "an undeclared pod is refused"
  must_be_refused "stranger ✗ server" stranger deployment/stranger "$hostport"

  # And the allowed edge still works after the policy has settled, so the
  # refusal above is the policy and not a server that went away.
  connects caller deployment/caller "$hostport" || fail "caller lost its connection once the policy settled"
else
  say "wait for the workloads"
  for bundle in api client outsider; do
    k rollout status "deployment/$bundle" -n "$bundle" --timeout=180s
  done
  k wait ksvc/web -n web --for=condition=Ready --timeout=300s

  say "the Knative Service has no route from outside the cluster"
  # expose = "cluster" was lowered to Knative's visibility label. Knative shows
  # what it made of it in the URL it gives the Service: a cluster-local name.
  url="$(k get ksvc web -n web -o jsonpath='{.status.url}')"
  [ "$url" = "http://web.web.svc.cluster.local" ] || fail "web's URL is \"$url\", not a cluster-local one: it has a route from outside"
  echo "ok: web is reached at $url only"

  say "a kubernetes pod reaches the Knative Service, over HTTP"
  # The request is made from inside the client's pod, to the URL in the env var
  # lowering wrote, read by the shell there and not by this script. Knative's
  # ingress routes on the Host header, so it must be a request to the NAME: a
  # request to the Service's IP reaches the ingress and matches nothing. The
  # answer is the hostname of the pod that served it, so it is a real response
  # from the Knative Service and not just an open port.
  given_hostport client deployment/client WEB_URL .spec.template.spec >/dev/null
  served=""
  for _ in $(seq 1 30); do
    # shellcheck disable=SC2016 # $WEB_URL is the container's, for its own shell
    served="$(k exec -n client deployment/client -- sh -c 'curl -fsS --max-time 20 "$WEB_URL/hostname"' 2>/dev/null || true)"
    case "$served" in web-*) break ;; esac
    sleep 2
  done
  case "$served" in
    web-*) echo "ok: client → web, answered by $served" ;;
    *) fail "client could not get an answer from web through Knative's ingress: ${served:-no response}" ;;
  esac

  say "the Knative Service's pod reaches the kubernetes Service"
  api_hostport="$(given_hostport web ksvc/web API_URL .spec.template.spec)"
  # The request above started a pod. It is found by the label Knative puts on
  # every pod of a Service, which is the label the NetworkPolicy admits.
  pods="$(k get pods -n web -l serving.knative.dev/service=web --field-selector=status.phase=Running -o jsonpath='{.items[*].metadata.name}')"
  pod="${pods%% *}"
  [ -n "$pod" ] || fail "no running pod carries serving.knative.dev/service=web, the label the NetworkPolicy admits"
  must_connect "web → api" web "pod/$pod" "$api_hostport" web

  say "an undeclared pod is refused by the kubernetes Service"
  must_be_refused "outsider ✗ api" outsider deployment/outsider "$api_hostport"

  connects web "pod/$pod" "$api_hostport" web || fail "web lost its connection to api once the policy settled"
fi

say "PASS ($SCENARIO): lowered manifests run on a real cluster, and the declared graph is what the cluster enforces"
