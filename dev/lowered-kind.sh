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
#      Beside them it writes how they are run: a kind cluster config, the
#      script that applies every directory, and the one that lists the bundles
#      left on the cluster that have none
#   3. the kind cluster is created from that config, and that script puts all
#      of it on the cluster. Nothing here says again which namespace a
#      directory goes in. The other script then lists no bundle
#   4. then the graph is observed, not assumed. In every scenario a pod that is
#      no bundle's, which nothing holds, is refused by the bundle it calls, and
#      a bundle that declares no call to hosts outside the cluster does not
#      reach one that pod does reach (ADR-0078 §10). And each program has the
#      rights of root's that its bundle asks for, by what the kernel says of its
#      process, and no others, though its image starts it as root (ADR-0078
#      §11): one that needs root may change a file's owner, and no other may.
#      And no program holds a token for the cluster's API server, but one whose
#      bundle declares that it calls that server (ADR-0078 §14)
#
# Three scenarios, chosen by the first argument:
#
#   kubernetes (default)   test/e2e/lowered-kind/cluster.toml
#       - the declared caller reaches the server at the address lowering wrote
#       - the declared Job runs to completion: it connects to the address
#         lowering wrote in its argument (ADR-0078 §5)
#       - a pod that a bundle's Service does not select is the bundle's too
#         (ADR-0070 §4): the server's reaches the server, which no connection
#         can declare, and the caller's reaches it by the caller's connection
#       - a bundle whose address is in a Secret, which the operator keeps in a
#         file of its own, reaches the server at the address the cluster gave
#         it, in the Namespace the operator wrote (ADR-0070 §2, extraManifests)
#       - a bundle whose operator wrote its manifest is called at each of its
#         Services that presents the port cluster.toml declares: at two
#         workloads, which answer it at numbers of their own, and by one that
#         has no address. A port that the manifest alone names is reached by the
#         bundle's own pods and by nobody else, a declared caller included
#         (ADR-0070 §2, amendment of 2026-12-31)
#       - an undeclared bundle is REFUSED by the cluster
#       - the port a microvm bundle dials (a bridged edge, ADR-0072 §4) is
#         published on the host's loopback, and nowhere else, by the kind.conf
#         the cluster was created from, and answers there
#       - and, as `cluster graph` says ("none"), a pod that is no bundle's
#         reaches that port too: the NetworkPolicy that admits a dial through a
#         node port cannot tell its sources apart (ADR-0070 §3)
#       - another port of that bundle's is held all the same: a declared caller
#         reaches it, and that pod does not (ADR-0070 §3, amendment of
#         2026-12-31)
#       - a port with expose = "edge" is open to callers of any kind, as the
#         policy lowering wrote in its manifest says: a pod that is no bundle's
#         reaches it, and so does the host, where its Service publishes it. A
#         second port of that bundle's, which cluster.toml does not declare, is
#         reached by its own pods alone. Once its operator names whom the policy
#         admits, those reach the port and that pod does not (ADR-0070 §3)
#       - the declared caller reaches a Service cloister does not place, the
#         operator's, at the cluster DNS name lowering wrote for the
#         connection that names it (ADR-0069 §1)
#       - and, as `cluster graph` says ("none"), a pod that is no bundle's
#         reaches it too: cloister writes no NetworkPolicy in a namespace it
#         places nothing in
#       - an undeclared bundle reaches neither: its own policy admits no call it
#         declares no connection for (ADR-0078 §10)
#       - a bundle that declares it calls hosts outside the cluster reaches one,
#         and the cluster's API server, which it declares a connection to and
#         which knows it by its token. One that declares none reaches neither,
#         but for a host's port 53, as `cluster graph` says
#       - that bundle's program does there what its operator's Role lets it. It may
#         write Roles and bindings, and none of those lets it change its
#         Namespace, or the policies and quotas there, or have calls sent to an
#         address that is not its bundle's (ADR-0078 §15)
#       - what cluster.toml declares no more is refused once its directories are
#         applied again, at the end that admitted it, with nothing deleted from
#         the cluster (ADR-0070 §4). The bundle that calls the API server no more
#         has a new pod by then, which holds no token
#       - a bundle taken out of cluster.toml is still there then, and is the one
#         leftovers.sh lists, until its namespace is deleted (ADR-0071)
#       - a process holds every argument and variable its bundle declares,
#         byte for byte, read back from /proc: kubelet expanded none of them,
#         and kubectl's YAML reader read each string as a string (ADR-0074 §4)
#       - a bundle that declares a state finds there what each of its pods before
#         wrote, once one was deleted and once its template changed, and no two of
#         them wrote at once (ADR-0078 §4). The volume is a directory of another
#         user's, which the kubelet gives to the group of the bundle's pod
#       - and kubectl reads a manifest an operator writes as `cluster k8s`
#         reads it, or `cluster k8s` refuses it: each recorded one, with lists,
#         merges and YAML 1.1's values among them, and ones made by chance
#         (ADR-0070 §2)
#       - and each kind the cluster has whose objects are in no namespace is one
#         that `cluster k8s` refuses in a bundle's manifest (ADR-0078 §15)
#
#   knative                test/e2e/lowered-knative/cluster.toml
#       Knative Serving and Kourier are installed first, in a cluster that has a
#       domain of its own.
#       - a Knative Service whose port has expose = "edge" answers a host outside
#         the cluster, by its own name and by the one that its operator's
#         DomainMapping gives it (ADR-0070 §2)
#       - one whose port has not is ready too, and that host finds nothing at its
#         name
#       - a kubernetes pod reaches that one over HTTP, through Knative's ingress, at
#         the URL it is given, and at the host and the port it is given apart
#         (ADR-0078 §5)
#       - and, as `cluster graph` says ("none"), a pod that is no bundle's
#         reaches it too. An undeclared bundle does not: its own policy admits
#         no pod of Knative's ingress
#       - its own pod reaches a kubernetes Service (knative → kubernetes)
#       - a Knative bundle that declares it calls the cluster's API server holds a
#         token for it, by which that server knows it, though Knative takes no
#         Service that asks for one (ADR-0078 §14)
#       - an undeclared bundle is REFUSED by that kubernetes Service
#       - and each kind the cluster has whose objects are in no namespace,
#         Knative's own among them, is one that `cluster k8s` refuses in a bundle's
#         manifest (ADR-0078 §15)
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
# Needs: kind (>= 0.32: an older one lets a pod call the node it runs on,
# whatever a NetworkPolicy says), kubectl, docker, node, and curl for the
# kubernetes and knative scenarios. Run from the repository root:
# `task smoke:lowered-kind` or `task smoke:lowered-knative`.
#
#   KEEP_CLUSTER=1   leave the kind cluster up afterwards, and the container
#                    that stands for a host outside it, to look around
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
# The container that stands for a host outside the cluster.
OUTSIDE_NAME="${CLUSTER_NAME}-outside"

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
    k get pods,jobs,networkpolicies,persistentvolumeclaims --all-namespaces -o wide 2>/dev/null || true
    [ "$SCENARIO" = "knative" ] && { k get ksvc,revisions,routes --all-namespaces 2>/dev/null || true; }
    k get events --all-namespaces --sort-by=.lastTimestamp 2>/dev/null | tail -30 || true
  fi
  if [ "${KEEP_CLUSTER:-0}" = "1" ]; then
    printf '\nkind cluster "%s" left running (KEEP_CLUSTER=1). Delete it with: kind delete cluster --name %s; docker rm -f %s\n' "$CLUSTER_NAME" "$CLUSTER_NAME" "$OUTSIDE_NAME"
  else
    kind delete cluster --name "$CLUSTER_NAME" >/dev/null 2>&1 || true
    docker rm -f "$OUTSIDE_NAME" >/dev/null 2>&1 || true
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

# What a pod's own attempt to connect comes to: "connected", or the word
# agnhost gives for why not, TIMEOUT or REFUSED among them, or what kubectl
# says when the attempt could not be made.
attempt() { # <namespace> <pod or deployment/name> <host:port> [container]
  k exec -n "$1" "$2" ${4:+-c "$4"} -- /agnhost connect --timeout=3s "$3" 2>&1 && echo connected
}

# A policy takes a moment to reach the node after it is applied, so each
# observation is retried until it holds. The two can only be told apart by
# which way they are allowed to settle: a call that is admitted must come to
# work, and one that is not must come to be refused, each within the time given.
must_connect() { # <what> <namespace> <target> <host:port> [container]
  local said=""
  for _ in $(seq 1 30); do
    if said="$(attempt "$2" "$3" "$4" "${5:-}")"; then echo "ok: $1"; return 0; fi
    sleep 2
  done
  fail "$1: could not reach $4: $said"
}
# Refused is what the network does to an attempt: no answer, or a reset. An
# attempt that comes to anything else, a pod that is not there or a name not
# looked up, shows nothing of a policy, so it is made again, and then fails.
refused() { case "$1" in TIMEOUT* | REFUSED*) return 0 ;; *) return 1 ;; esac; }
must_be_refused() { # <what> <namespace> <target> <host:port> [container]
  local said=""
  for _ in $(seq 1 15); do
    said="$(attempt "$2" "$3" "$4" "${5:-}")" || true
    if refused "$said"; then break; fi
    sleep 2
  done
  [ "$said" != "connected" ] || fail "$1: reached $4, which cluster.toml does not declare: no NetworkPolicy the cluster enforces refuses it"
  refused "$said" || fail "$1: the attempt to reach $4 could not be made, so nothing refused it: $said"
  # Refused once is not enough if it was a blip: it must stay refused.
  for _ in 1 2 3; do
    said="$(attempt "$2" "$3" "$4" "${5:-}")" || true
    refused "$said" || fail "$1: was refused, and then was not: the denial does not hold: $said"
  done
  echo "ok: $1"
}
# A node port that kind.conf publishes on 127.0.0.1 and nowhere else: `cluster
# k8s` wrote it there from the Service's in the manifest. docker says where the
# node's port is bound. The answer is the hostname of the pod that served it, so
# it is the bundle that answered.
must_answer_on_loopback() { # <bundle> <node port>
  local bound served=""
  bound="$(docker port "${CLUSTER_NAME}-control-plane" "$2/tcp")" \
    || fail "the kind node publishes no port $2: the cluster was not created with the mapping kind.conf holds"
  [ "$bound" = "127.0.0.1:$2" ] || fail "node port $2 is bound at \"$bound\", not at 127.0.0.1:$2 alone: kind.conf did not publish it on loopback"
  echo "ok: node port $2 is bound at $bound only"
  for _ in $(seq 1 30); do
    served="$(curl -fsS --max-time 5 "http://127.0.0.1:$2/hostname" 2>/dev/null || true)"
    case "$served" in "$1"-*) echo "ok: host → $1 at 127.0.0.1:$2, answered by $served"; return 0 ;; esac
    sleep 2
  done
  fail "$1 did not answer at 127.0.0.1:$2, its Service's node port: ${served:-no response}"
}
# What the host outside the cluster is answered where it asks Knative's ingress for
# a name, at the port of the kind node where a load balancer in front of the cluster
# would: the name of the pod that served it, and the status.
asked_from_outside() { # <name>
  docker exec "$OUTSIDE_NAME" curl -sS --max-time 20 -w ' %{http_code}' -H "Host: $1" "http://$EDGE/hostname" 2>&1
}
must_answer_outside() { # <bundle> <name>
  local said=""
  for _ in $(seq 1 30); do
    said="$(asked_from_outside "$2")" || true
    case "$said" in "$1"-*" 200") echo "ok: a host outside the cluster → $1 at $2, answered by ${said% *}"; return 0 ;; esac
    sleep 2
  done
  fail "$1 did not answer a host outside the cluster at $2: $said"
}
must_have_no_name() { # <bundle> <name>
  local said
  for _ in 1 2 3; do
    said="$(asked_from_outside "$2")" || true
    [ "$said" = " 404" ] || fail "a host outside the cluster asks for $1 at $2, and is not told that nothing is there: $said"
    sleep 2
  done
  echo "ok: a host outside the cluster finds nothing at $2"
}
# The rights of root's a program keeps, as the kernel writes them: none, those
# over its container's files and users, and the one to listen below port 1024.
NO_RIGHTS=0000000000000000
ROOTS_RIGHTS=00000000000000fb
LOW_PORT_RIGHT=0000000000000400
# What a bundle's program may do as root, by what the kernel says of process 1 in
# its container: the rights it or anything it starts could ever have, that it can
# gain none, and that its system calls are filtered. Then by an attempt to change
# a file's owner, which takes one of those rights.
must_keep() { # <bundle> <pod or deployment/name> <its rights> <what the attempt comes to: allowed | refused> [container]
  local said expected="CapBnd: $3, NoNewPrivs: 1, Seccomp: 2, chown $4"
  # shellcheck disable=SC2016 # $name and $value are the container's, for its own shell
  said="$(k exec -n "$1" "$2" ${5:+-c "$5"} -- sh -c '
    while read -r name value; do
      case "$name" in CapBnd: | NoNewPrivs: | Seccomp:) printf "%s %s, " "$name" "$value" ;; esac
    done < /proc/1/status
    touch /tmp/owned || exit 1
    if chown 1000 /tmp/owned 2>/dev/null; then printf "chown allowed"; else printf "chown refused"; fi' 2>&1)" \
    || fail "$1 could not be asked what its program may do as root: $said"
  [ "$said" = "$expected" ] || fail "$1's program may do otherwise as root than cluster.toml says: \"$said\", not \"$expected\""
  echo "ok: $1 — $said"
}
# The name of the pod that a bundle was given last. One that has ended may be
# listed beside it for a while.
last_pod() { # <bundle>
  k get pods -n "$1" --sort-by=.metadata.creationTimestamp -o name | tail -n 1 | cut -d / -f 2
}
# Whether a bundle's program holds a token for the cluster's API server. Kubernetes
# puts its account's at this path in each container of a pod whose manifest does
# not say otherwise (ADR-0078 §14).
must_hold() { # <bundle> <pod or deployment/name> <a token | no token> [container]
  local said
  said="$(k exec -n "$1" "$2" ${4:+-c "$4"} -- sh -c \
    'if [ -e /var/run/secrets/kubernetes.io/serviceaccount/token ]; then printf "a token"; else printf "no token"; fi' 2>&1)" \
    || fail "$1 could not be asked whether its program holds a token: $said"
  [ "$said" = "$3" ] || fail "$1's program holds other than cluster.toml says for the cluster's API server: \"$said\", not \"$3\""
  echo "ok: $1 — $said for the cluster's API server"
}
# That the API server knows a bundle's program by the token its pod holds: it says
# what APIs it has to whom it knows, and to nobody else. Both are asked from inside
# the pod, which the token does not leave.
must_be_known() { # <bundle> <pod or deployment/name> [container]
  local answers
  # shellcheck disable=SC2016 # what the quotes hold is for the container's own shell
  answers="$(k exec -n "$1" "$2" ${3:+-c "$3"} -- sh -c '
    cd /var/run/secrets/kubernetes.io/serviceaccount || exit 1
    ask() { curl -sS -o /dev/null -w "%{http_code}" --max-time 20 --cacert ca.crt "$@"; }
    known="$(printf "Authorization: Bearer %s" "$(cat token)" | ask -H @- "https://$1/api")" || exit 1
    unknown="$(ask "https://$1/api")" || exit 1
    printf "%s with it, %s with none" "$known" "$unknown"' sh "$API_SERVER" 2>&1)" \
    || fail "$1 could not ask the cluster's API server: $answers"
  [ "$answers" = "200 with it, 403 with none" ] || fail "the API server does not know $1 by its token: it answers $answers"
  echo "ok: $1 is known to the API server by its token: $answers"
}
# What the API server answers a bundle's program that asks it for something with the
# token its pod holds. It is asked from inside the pod, which the token does not
# leave, and to keep nothing of what it is sent.
must_be_answered() { # <what> <bundle> <pod or deployment/name> <status> <method> <path> [body]
  local answer type=application/json
  [ "$5" != "PATCH" ] || type=application/merge-patch+json
  # shellcheck disable=SC2016 # what the quotes hold is for the container's own shell
  answer="$(k exec -n "$2" "$3" -- sh -c '
    cd /var/run/secrets/kubernetes.io/serviceaccount || exit 1
    printf "Authorization: Bearer %s" "$(cat token)" | curl -sS -o /dev/null -w "%{http_code}" --max-time 20 --cacert ca.crt \
      -X "$1" -H @- -H "Content-Type: $2" ${4:+--data "$4"} "https://$3?dryRun=All"' sh "$5" "$type" "$API_SERVER$6" "${7:-}" 2>&1)" \
    || fail "$2 could not ask the cluster's API server: $answer"
  [ "$answer" = "$4" ] || fail "the API server answers $2 $answer, not $4, where it asks to $1 ($5 $6)"
  echo "ok: $2 asks to $1: $answer"
}
# The bundles the leftovers.sh beside the directories lists on the cluster: those
# given, one on a line, and no other.
must_be_left() { # <directory> <lines, or nothing>
  local listed
  listed="$(sh "$1/leftovers.sh" --context "$CONTEXT")" || fail "$1/leftovers.sh could not list what is on the cluster"
  [ "$listed" = "$2" ] || fail "leftovers.sh lists what cluster.toml says otherwise: \"$listed\", not \"$2\""
  echo "ok: left on the cluster: ${2:-nothing}"
}
# Each refusal waits out several attempts, so they are made side by side, each
# in the background. This ends the run when one of those did not hold, once all
# have ended: each has said what it found.
all_held() { # <process id>...
  local pid failed=0
  for pid in "$@"; do wait "$pid" || failed=1; done
  [ "$failed" = "0" ] || exit 1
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
  # cluster.toml, and each file of the operator's that a placement row lists:
  # one beside the manifest lowering writes (extraManifests), or a whole
  # manifest. Lowering writes none of those.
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
  say "publish two node ports, as an operator would"
  # vm dials published from the host, through a node port (ADR-0072 §4), and
  # callers of any kind reach front, whose port is "edge" (ADR-0069 §2). Which
  # node port is the operator's to write in the manifest, and never cloister's
  # (ADR-0070 §2): lowering wrote ClusterIP Services, and `cluster k8s` refuses
  # vm's edge until a Service states one. published has a port that vm does not
  # dial, so the one it dials gets a second Service, as the file's header says.
  # These are those edits, and nothing else.
  node "$ROOT/dev/publish-node-port.mjs" "$WORK/published.yaml" http 30080
  node "$ROOT/dev/publish-node-port.mjs" "$WORK/front.yaml" http 30081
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
docker rm -f "$OUTSIDE_NAME" >/dev/null 2>&1 || true
kind create cluster --name "$CLUSTER_NAME" --config "$WORK/k8s/kind.conf" --wait 120s

if [ "$SCENARIO" = "kubernetes" ]; then
  say "this kubectl reads each manifest that cluster k8s reads as cluster k8s does, recorded or made by chance"
  node "$ROOT/dev/kubectl-reads.mjs" "$CONTEXT"
fi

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
  # After the wait: Knative's webhook validates these ConfigMaps, and refuses a
  # change while it is still starting. Beside the ingress, they hold what whoever
  # runs a cluster sets for a Service to answer outside it: a domain, since with none
  # no Service does, whatever its label says, and that a namespace takes the name its
  # DomainMapping asks for.
  k patch configmap/config-network -n knative-serving --type merge \
    --patch '{"data":{"ingress-class":"kourier.ingress.networking.knative.dev","autocreate-cluster-domain-claims":"true"}}' >/dev/null
  k patch configmap/config-domain -n knative-serving --type merge --patch '{"data":{"example.com":""}}' >/dev/null
fi

if [ "$SCENARIO" = "kubernetes" ]; then
  say "apply the Service cloister does not place, as its owner would"
  # ledger.yaml is the operator's, and no placement row lists it, so `cluster
  # k8s` copied none of it and apply.sh does not apply it. It stands for a
  # Service already in the cluster: caller's connection "ledger" names it, in
  # namespace ops, and nothing cloister writes goes in that namespace.
  k apply -f "$WORK/ledger.yaml"

  say "apply the volume that keeper's claim takes, as whoever runs the cluster would"
  # A bundle's manifest holds no PersistentVolume, which is the whole cluster's
  # (ADR-0078 §15). This one is a directory of the node's that user 1000 owns.
  docker exec "${CLUSTER_NAME}-control-plane" sh -c 'mkdir /kept && chown 1000:1000 /kept'
  k apply -f "$WORK/keeper-volume.yaml"
fi

say "apply, with the apply.sh cluster k8s wrote"
# One directory for each bundle, applied whole, each in the namespace the
# script gives it. kubectl reads a directory's files in name order, and
# `cluster k8s` named them for it: a Namespace before what goes in it, and a
# ConfigMap or Secret before the workload that reads it. The script is given
# only the cluster to talk to.
sh "$WORK/k8s/apply.sh" --context "$CONTEXT"

say "every bundle on the cluster has a directory, by the leftovers.sh cluster k8s wrote"
must_be_left "$WORK/k8s" ""

say "start a pod that is no bundle's, and a host outside the cluster"
# Neither is in cluster.toml, so nothing cloister writes holds what passer-by
# calls. What it reaches is there to be reached, and what refuses it is the
# policy at the other end. The host is a container beside the kind node, on the
# node's own network, so its address is no pod's. It answers on 8080 and on 53.
# Both run the image the bundles run, as lowering pinned it.
bundle=caller
[ "$SCENARIO" = "knative" ] && bundle=client
image="$(k get deployment "$bundle" -n "$bundle" -o jsonpath='{.spec.template.spec.containers[0].image}')"
docker run -d --name "$OUTSIDE_NAME" --network kind --entrypoint /bin/sh "$image" \
  -c '/agnhost netexec --http-port=53 --udp-port=-1 & exec /agnhost netexec --http-port=8080 --udp-port=-1' >/dev/null
outside="$(docker inspect -f '{{.NetworkSettings.Networks.kind.IPAddress}}' "$OUTSIDE_NAME")"
[ -n "$outside" ] || fail "container $OUTSIDE_NAME has no address on network kind"
k run passer-by -n default --image="$image" --restart=Never --command -- /agnhost pause
k wait pod/passer-by -n default --for=condition=Ready --timeout=180s
must_connect "passer-by → a host outside the cluster, at $outside" default pod/passer-by "$outside:8080"

# An address no bundle is given: a program finds the API server by variables that
# Kubernetes gives each container.
API_SERVER="kubernetes.default.svc.cluster.local:443"

if [ "$SCENARIO" != "knative" ]; then
  # Another: the port vm dials from the host, at published's own Service.
  PUBLISHED="published.published.svc.cluster.local:8080"

  say "wait for the workloads"
  bundles=(server caller stranger)
  [ "$SCENARIO" = "kubernetes" ] && bundles+=(published front)
  for bundle in "${bundles[@]}"; do
    k rollout status "deployment/$bundle" -n "$bundle" --timeout=180s
  done
  if [ "$SCENARIO" = "kubernetes" ]; then
    for workload in store-primary store-replica; do k rollout status "deployment/$workload" -n store --timeout=180s; done
  fi
  hostport="$(given_hostport caller deployment/caller SERVER_URL .spec.template.spec)"

  say "each program keeps the rights of root's that its bundle asks for, and no others"
  for bundle in server caller stranger; do must_keep "$bundle" "deployment/$bundle" "$NO_RIGHTS" refused; done
  if [ "$SCENARIO" = "kubernetes" ]; then
    must_keep front deployment/front "$NO_RIGHTS" refused
    must_keep store deployment/store-primary "$NO_RIGHTS" refused http
    must_keep published deployment/published "$ROOTS_RIGHTS" allowed

    say "the cluster refuses a pod that asks for what is its node's, in a namespace that cluster k8s wrote"
    # `cluster k8s` holds what a manifest shows. A pod may be made there by
    # something else, and the level its Namespace asks for holds that one, and
    # the quota there (ADR-0078 §12). The API server is asked of each kind of pod
    # that cluster k8s is tested with, so what it refuses by takes in what they do.
    node "$ROOT/dev/pod-levels.mjs" "$CONTEXT" server

    say "each kind here whose objects are in no namespace is one that cluster k8s refuses in a bundle's manifest"
    # Such an object is the whole cluster's (ADR-0078 §15). Which kinds they are
    # is the API server's to say, and a release of Kubernetes may add one.
    node "$ROOT/dev/cluster-kinds.mjs" "$CONTEXT"
  fi

  say "no program holds a token for the cluster's API server, where its bundle does not declare that it calls that server"
  for bundle in server caller stranger; do must_hold "$bundle" "deployment/$bundle" "no token"; done
  if [ "$SCENARIO" = "kubernetes" ]; then
    for bundle in published front; do must_hold "$bundle" "deployment/$bundle" "no token"; done
    must_hold store deployment/store-primary "no token" http
    must_hold store deployment/store-replica "no token"
  fi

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
    say "a pod that its bundle's Service does not select makes the bundle's calls too"
    # A bundle's manifest may run more pods than the ones its Service selects: a
    # Job that prepares a database, or a worker. These stand for them, each in
    # its bundle's namespace, which is the bundle's own. kubectl gives each the
    # label run=second, and no other.
    for bundle in server caller front store; do k run second -n "$bundle" --image="$image" --restart=Never --command -- /agnhost pause; done
    for bundle in server caller front store; do k wait pod/second -n "$bundle" --for=condition=Ready --timeout=180s; done
    must_connect "caller's second pod → server, by caller's connection" caller pod/second "$hostport"
    must_connect "server's second pod → server, which no connection can declare" server pod/second "$hostport"

    say "a bundle is called at each Service of its manifest that presents the port cluster.toml declares"
    # store's manifest is its operator's own, store.yaml. Three of its Services
    # present the port. caller was given the address of the first, and its
    # manifest could name either of the others as well. One rule of store's policy
    # admits caller at all three, by the port's name, which is 8080 in the
    # primary's pods and 8081 in the replica's.
    store_hostport="$(given_hostport caller deployment/caller STORE_URL .spec.template.spec)"
    store_services=("$store_hostport" store-replica.store.svc.cluster.local:8080 store-primary.store.svc.cluster.local:8080)
    for at in "${store_services[@]}"; do must_connect "caller → store, at $at" caller deployment/caller "$at"; done
    # The fourth is for store's own pods. That they get an answer there is what
    # shows that the policy is what refuses the others, below.
    store_undeclared="store-admin.store.svc.cluster.local:9090"
    must_connect "store's second pod → store, at a port cluster.toml does not declare" store pod/second "$store_undeclared"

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
    # No microVM runs here. LLO's broker dials this address from the host for
    # vm's guest (ADR-0072 §4), and so does this.
    must_answer_on_loopback published 30080

    say "a port with expose = \"edge\" is open to callers of any kind"
    # `cluster lower` wrote a policy in front's manifest that admits every source
    # to that port, and `cluster graph` calls caller's edge into it "none"
    # (ADR-0070 §3). The host reaches it where the operator's Service publishes it.
    front_hostport="$(given_hostport caller deployment/caller FRONT_URL .spec.template.spec)"
    must_connect "caller → front" caller deployment/caller "$front_hostport"
    must_connect "passer-by → front, with no declared connection: none, as cluster graph says" default pod/passer-by "$front_hostport"
    must_answer_on_loopback front 30081
    # front listens at 9090 too, which cluster.toml does not declare, so no
    # Service names it. That front's own pod gets an answer there is what shows
    # that the policy is what refuses passer-by, below.
    front_undeclared="$(k get pods -n front -l app.kubernetes.io/name=front -o jsonpath='{.items[0].status.podIP}'):9090"
    must_connect "front's second pod → front, at a port cluster.toml does not declare" front pod/second "$front_undeclared"

    say "a pod that is no bundle's reaches the port a microvm bundle dials, as cluster graph says"
    # The NetworkPolicy that admits vm's dial cannot name its source: a dial
    # through a node port has no pod to select. So it admits every source on
    # that port, and `cluster graph` calls vm's edge "none" (ADR-0070 §3).
    must_connect "passer-by → published, with no declared connection: none, as cluster graph says" default pod/passer-by "$PUBLISHED"

    say "another port of that bundle's is held all the same"
    # published serves a second port, which vm does not dial. No Service puts it
    # on the nodes, so `cluster graph` calls caller's edge into it "policy", and
    # the policy that admits passer-by at the first refuses it here, below.
    published_admin="$(given_hostport caller deployment/caller PUBLISHED_URL .spec.template.spec)"
    must_connect "caller → published, at the port vm does not dial" caller deployment/caller "$published_admin"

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

    say "a pod that is no bundle's reaches that Service too, as cluster graph says"
    # Cloister writes no NetworkPolicy in a namespace it places nothing in, so
    # nothing there tells caller's dial from any other, and `cluster graph`
    # calls the edge "none" (ADR-0070 §3).
    must_connect "passer-by → ledger, with no declared connection: none, as cluster graph says" default pod/passer-by "$ledger_hostport"

    say "a bundle that declares it calls hosts outside the cluster reaches them, and the API server"
    # reader declares it (outside = "any"), so the policy written for what it
    # calls selects none of its pods (ADR-0078 §10). The API server's address is
    # no pod's either, and a bundle that calls it declares the same.
    must_connect "reader → a host outside the cluster, as it declares" reader deployment/reader "$outside:8080"
    must_connect "reader → the cluster's API server" reader deployment/reader "$API_SERVER"
    # reader declares a connection to that server as well, so its pod holds its
    # account's token, by which the server knows it (ADR-0078 §14).
    must_hold reader deployment/reader "a token"
    must_be_known reader deployment/reader

    say "what a bundle's program may do at the API server leaves what holds it as it is"
    # reader's operator gives its program rights in its own Namespace, writing Roles
    # and bindings among them, and none that `cluster k8s` refuses in a manifest
    # (ADR-0078 §15). With all of those it changes neither its Namespace nor the
    # policies and quotas there, has no call sent to an address that is not its
    # bundle's, and gives itself no right to.
    can() { must_be_answered "$2" reader deployment/reader "$1" "${@:3}"; }
    NAMESPACED="/api/v1/namespaces/reader"
    RBAC_API="/apis/rbac.authorization.k8s.io/v1/namespaces/reader"
    can 200 "list the ConfigMaps of its Namespace" GET "$NAMESPACED/configmaps"
    can 403 "list another bundle's" GET /api/v1/namespaces/server/configmaps
    can 403 "relabel its Namespace" PATCH "$NAMESPACED" '{"metadata":{"labels":{"pod-security.kubernetes.io/enforce":"privileged"}}}'
    can 403 "write a policy there" POST /apis/networking.k8s.io/v1/namespaces/reader/networkpolicies \
      '{"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy","metadata":{"name":"all"},"spec":{"podSelector":{},"ingress":[{}]}}'
    can 403 "delete the policies there" DELETE /apis/networking.k8s.io/v1/namespaces/reader/networkpolicies
    can 403 "write a quota there" POST "$NAMESPACED/resourcequotas" '{"apiVersion":"v1","kind":"ResourceQuota","metadata":{"name":"more"},"spec":{"hard":{"pods":"100"}}}'
    can 403 "say that its pod has another address" PATCH "$NAMESPACED/pods/reader/status" '{"status":{"podIP":"10.0.0.1"}}'
    can 403 "take an address by a Service" POST "$NAMESPACED/services" \
      '{"apiVersion":"v1","kind":"Service","metadata":{"name":"more"},"spec":{"externalIPs":["203.0.113.7"],"ports":[{"port":80}]}}'
    can 403 "send its Service's callers elsewhere" POST /apis/discovery.k8s.io/v1/namespaces/reader/endpointslices \
      '{"apiVersion":"discovery.k8s.io/v1","kind":"EndpointSlice","metadata":{"name":"more"},"addressType":"IPv4","endpoints":[{"addresses":["203.0.113.7"]}],"ports":[]}'
    role_giving() { printf '{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"Role","metadata":{"name":"more"},"rules":[{"apiGroups":["%s"],"resources":["%s"],"verbs":["create"]}]}' "$1" "$2"; }
    can 201 "write a Role that gives a right it has" POST "$RBAC_API/roles" "$(role_giving "" configmaps)"
    can 403 "write one that gives a right it has not" POST "$RBAC_API/roles" "$(role_giving networking.k8s.io networkpolicies)"
    binding_to() { printf '{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"RoleBinding","metadata":{"name":"more"},"roleRef":{"apiGroup":"rbac.authorization.k8s.io","kind":"%s","name":"%s"},"subjects":[{"kind":"ServiceAccount","name":"default","namespace":"reader"}]}' "$1" "$2"; }
    can 201 "bind the Role it has" POST "$RBAC_API/rolebindings" "$(binding_to Role reader)"
    can 403 "bind the cluster's own admin" POST "$RBAC_API/rolebindings" "$(binding_to ClusterRole cluster-admin)"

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
    must_hold values deployment/values "no token"
    k exec -n values deployment/values -- cat /proc/1/cmdline > "$WORK/values.cmdline"
    k exec -n values deployment/values -- cat /proc/1/environ > "$WORK/values.environ"
    node "$ROOT/dev/process-values.mjs" "$WORK/cluster.toml" values "$ENV_NAME" "$WORK/values.cmdline" "$WORK/values.environ" \
      || fail "values' process does not hold what cluster.toml declares: the lines above name each value"

    say "a bundle finds its state in each pod it is given, and one pod at a time has it"
    # keeper writes its pod's name to its state five times a second, and goes on for
    # five seconds once it is told to stop. Two pods that had the state at once would
    # write in turns, and one that was given another would not find what was there. So
    # what is there in the end names each pod once, in the order they were made.
    k rollout status deployment/keeper -n keeper --timeout=180s
    must_keep keeper deployment/keeper "$NO_RIGHTS" refused
    must_hold keeper deployment/keeper "no token"
    wrote="$(last_pod keeper)"
    k delete pod "$wrote" -n keeper
    k rollout status deployment/keeper -n keeper --timeout=180s
    wrote+=$'\n'"$(last_pod keeper)"
    k rollout restart deployment/keeper -n keeper
    k rollout status deployment/keeper -n keeper --timeout=180s
    wrote+=$'\n'"$(last_pod keeper)"
    for _ in $(seq 1 15); do
      said="$(k exec -n keeper deployment/keeper -- uniq /data/log 2>&1)" || true
      [ "$said" = "$wrote" ] && break
      sleep 2
    done
    [ "$said" = "$wrote" ] || fail "keeper's pods did not each write to what the last had left, one after the other. Its pods were: ${wrote//$'\n'/, }. What is there, by who wrote it: ${said//$'\n'/, }"
    echo "ok: keeper — what its three pods wrote is there, one after the other"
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

  say "a bundle that declares no call to hosts outside reaches one at port 53 alone, as cluster graph says"
  # A cluster's name server may be no pod, so the policy admits port 53 at any
  # address. It is also what shows, below, that stranger can call at all.
  must_connect "stranger → port 53 of a host outside the cluster" stranger deployment/stranger "$outside:53"

  say "what is not declared is refused, at either end of the call"
  # passer-by is no bundle's, so what refuses it is the policy on who may call
  # the server. Nothing at the other end holds a host outside, so what keeps
  # caller from one is the policy on what caller may call. stranger is held
  # by both.
  held=()
  must_be_refused "passer-by ✗ server, by who may call it" default pod/passer-by "$hostport" & held+=("$!")
  must_be_refused "caller ✗ a host outside the cluster, by what it may call" caller deployment/caller "$outside:8080" & held+=("$!")
  must_be_refused "stranger ✗ server" stranger deployment/stranger "$hostport" & held+=("$!")
  if [ "$SCENARIO" = "kubernetes" ]; then
    # Each of these was reached above, from another pod.
    must_be_refused "stranger ✗ published, by what it may call" stranger deployment/stranger "$PUBLISHED" & held+=("$!")
    must_be_refused "passer-by ✗ published, at the port vm does not dial" default pod/passer-by "$published_admin" & held+=("$!")
    must_be_refused "stranger ✗ ledger, by what it may call" stranger deployment/stranger "$ledger_hostport" & held+=("$!")
    must_be_refused "stranger ✗ front, by what it may call" stranger deployment/stranger "$front_hostport" & held+=("$!")
    must_be_refused "passer-by ✗ front, at a port cluster.toml does not declare" default pod/passer-by "$front_undeclared" & held+=("$!")
    must_be_refused "caller ✗ the cluster's API server, by what it may call" caller deployment/caller "$API_SERVER" & held+=("$!")
    for at in "${store_services[@]}"; do must_be_refused "passer-by ✗ store, at $at" default pod/passer-by "$at" & held+=("$!"); done
    must_be_refused "caller ✗ store, at a port cluster.toml does not declare" caller deployment/caller "$store_undeclared" & held+=("$!")
  fi
  all_held "${held[@]}"

  # And the allowed edge still works after the policy has settled, so the
  # refusals above are the policies and not a server that went away.
  must_connect "caller → server, still" caller deployment/caller "$hostport"

  if [ "$SCENARIO" = "kubernetes" ]; then
    say "what cluster.toml declares no more is refused, once its directories are applied again"
    # vm dials published no more, so that port admits nobody, and reader no
    # longer calls hosts outside, nor the API server. passer-by and reader reached
    # both above. Nothing is deleted from the cluster: `cluster k8s` writes each
    # policy again under the name it had, and applying it replaces the one before.
    # front's operator names whom its manifest admits in the same edit: the pods
    # of namespace ops, where ledger is. No rule of cloister's admits more.
    before="$(k get pods -n reader -o jsonpath='{.items[*].metadata.name}')"
    node "$ROOT/dev/lowered-kind-edits.mjs" "$WORK"
    node "$ROOT/bin/cloister.mjs" cluster lower --dir "$WORK" --env "$ENV_NAME"
    node "$ROOT/bin/cloister.mjs" cluster k8s --dir "$WORK" --env "$ENV_NAME" --out "$WORK/again" --locked --fail-on unknown
    sh "$WORK/again/apply.sh" --context "$CONTEXT"
    # reader's manifest says now that its pods hold no token, so its Deployment
    # makes them anew. What is asked of reader from here on is asked of the new one.
    k rollout status deployment/reader -n reader --timeout=180s
    k wait "pod/$before" -n reader --for=delete --timeout=120s
    must_hold reader deployment/reader "no token"
    held=()
    must_be_refused "passer-by ✗ published, at the port that no connection reaches any more" default pod/passer-by "$PUBLISHED" & held+=("$!")
    must_be_refused "reader ✗ a host outside the cluster, which it declares no more" reader deployment/reader "$outside:8080" & held+=("$!")
    must_be_refused "reader ✗ the cluster's API server, which it declares no more" reader deployment/reader "$API_SERVER" & held+=("$!")
    must_be_refused "passer-by ✗ front, whose manifest admits namespace ops alone" default pod/passer-by "$front_hostport" & held+=("$!")
    all_held "${held[@]}"
    must_connect "caller → server, which is still declared" caller deployment/caller "$hostport"
    must_connect "caller → front, which is still declared" caller deployment/caller "$front_hostport"
    must_connect "ledger → front, whom its manifest admits" ops deployment/ledger "$front_hostport"

    say "a bundle taken out of cluster.toml is still on the cluster, and is what leftovers.sh lists"
    must_be_left "$WORK/again" 'bundle "values" in namespace "values"'
    # What docs/deployment/cluster-in-a-pod.md has its operator delete.
    k delete namespace values
    must_be_left "$WORK/again" ""
  fi
else
  say "wait for the workloads"
  for bundle in api client outsider; do
    k rollout status "deployment/$bundle" -n "$bundle" --timeout=180s
  done
  for bundle in web watcher site; do k wait "ksvc/$bundle" -n "$bundle" --for=condition=Ready --timeout=300s; done
  k wait domainmapping/site.example.org -n site --for=condition=Ready --timeout=180s

  say "a Knative Service answers a host outside the cluster where its port says so, by its own name and by the one mapped to it"
  # The port has expose = "edge", so lowering wrote no visibility label, and Knative
  # gives the Service a name in the cluster's domain. The other name is its
  # operator's, by a DomainMapping (test/e2e/lowered-knative/site-name.yaml).
  url="$(k get ksvc site -n site -o jsonpath='{.status.url}')"
  [ "$url" = "http://site.site.example.com" ] || fail "site's URL is \"$url\", not a name in the cluster's domain"
  EDGE="$(docker inspect -f '{{.NetworkSettings.Networks.kind.IPAddress}}' "${CLUSTER_NAME}-control-plane"):$(k get service kourier -n kourier-system -o jsonpath='{.spec.ports[?(@.port==80)].nodePort}')"
  must_answer_outside site site.site.example.com
  must_answer_outside site site.example.org
  site="$(k get pods -n site -l serving.knative.dev/service=site --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')"
  must_keep site "pod/$site" "$NO_RIGHTS" refused site
  must_hold site "pod/$site" "no token" site

  say "one whose port does not has no name there"
  # expose = "cluster" was lowered to Knative's visibility label. Knative shows
  # what it made of it in the URL it gives the Service: a cluster-local name.
  url="$(k get ksvc web -n web -o jsonpath='{.status.url}')"
  [ "$url" = "http://web.web.svc.cluster.local" ] || fail "web's URL is \"$url\", not a cluster-local one: it has a route from outside"
  for name in web.web.example.com web.web.svc.cluster.local; do must_have_no_name web "$name"; done

  say "a kubernetes pod reaches the Knative Service, over HTTP"
  # Each request is made from inside the client's pod, to what the env vars
  # lowering wrote hold, read by the shell there and not by this script. Knative's
  # ingress routes on the Host header, so it must be a request to the NAME: a
  # request to the Service's IP reaches the ingress and matches nothing. The
  # answer is the hostname of the pod that served it, so it is a real response
  # from the Knative Service and not just an open port.
  given_hostport client deployment/client WEB_URL .spec.template.spec >/dev/null
  # shellcheck disable=SC2016 # each variable is the container's, for its own shell
  for at in '$WEB_URL' 'http://$WEB_HOST:$WEB_PORT'; do
    served=""
    for _ in $(seq 1 30); do
      served="$(k exec -n client deployment/client -- sh -c "curl -fsS --max-time 20 \"$at/hostname\"" 2>/dev/null || true)"
      case "$served" in web-*) break ;; esac
      sleep 2
    done
    case "$served" in
      web-*) echo "ok: client → web at $at, answered by $served" ;;
      *) fail "client could not get an answer from web at $at through Knative's ingress: ${served:-no response}" ;;
    esac
  done

  say "the Knative Service's pod reaches the kubernetes Service"
  api_hostport="$(given_hostport web ksvc/web API_URL .spec.template.spec)"
  web_hostport="$(given_hostport client deployment/client WEB_URL .spec.template.spec)"
  # The request above started a pod. It is found by the label Knative puts on
  # every pod of a Service, which is the label the NetworkPolicy admits.
  pods="$(k get pods -n web -l serving.knative.dev/service=web --field-selector=status.phase=Running -o jsonpath='{.items[*].metadata.name}')"
  pod="${pods%% *}"
  [ -n "$pod" ] || fail "no running pod carries serving.knative.dev/service=web, the label the NetworkPolicy admits"
  must_connect "web → api" web "pod/$pod" "$api_hostport" web

  say "each program keeps the rights of root's that its bundle asks for, and no others"
  # Knative refuses a Service that gives its container a right, so web's has the
  # runtime's others taken from it, by name.
  must_keep web "pod/$pod" "$ROOTS_RIGHTS" allowed web
  must_keep api deployment/api "$LOW_PORT_RIGHT" refused
  for bundle in client outsider; do must_keep "$bundle" "deployment/$bundle" "$NO_RIGHTS" refused; done

  say "no program holds a token for the cluster's API server, where its bundle does not declare that it calls that server"
  must_hold web "pod/$pod" "no token" web
  for bundle in api client outsider; do must_hold "$bundle" "deployment/$bundle" "no token"; done

  say "a Knative bundle that declares it calls the cluster's API server is known there by its token"
  # Knative refuses a Service whose manifest says automountServiceAccountToken:
  # true, so lowering writes nothing there, and the cluster gives watcher's pods
  # their account's token (ADR-0078 §14). A request starts one of them, and is
  # answered with its name.
  watcher=""
  for _ in $(seq 1 30); do
    watcher="$(k exec -n default pod/passer-by -- curl -fsS --max-time 20 http://watcher.watcher.svc.cluster.local/hostname 2>/dev/null || true)"
    case "$watcher" in watcher-*) break ;; esac
    sleep 2
  done
  case "$watcher" in watcher-*) ;; *) fail "no pod of watcher's answered through Knative's ingress: ${watcher:-no response}" ;; esac
  must_keep watcher "pod/$watcher" "$NO_RIGHTS" refused watcher
  must_hold watcher "pod/$watcher" "a token" watcher
  must_be_known watcher "pod/$watcher" watcher

  say "a pod that is no bundle's reaches the Knative Service, as cluster graph says"
  # Knative's ingress answers for web, and nothing cloister writes says who may
  # call it, so `cluster graph` calls the edge "none" (ADR-0070 §2).
  must_connect "passer-by → web, with no declared connection: none, as cluster graph says" default pod/passer-by "$web_hostport"

  say "a bundle that declares no call to hosts outside reaches one at port 53 alone, as cluster graph says"
  must_connect "outsider → port 53 of a host outside the cluster" outsider deployment/outsider "$outside:53"

  say "what is not declared is refused, at either end of the call"
  # passer-by is no bundle's, so what refuses it is the policy on who may call
  # api. The policy on what a bundle may call is what keeps outsider from
  # Knative's ingress, which holds nobody, and client and web's own pod from a
  # host outside. client may call any pod, since the ingress is one.
  held=()
  must_be_refused "passer-by ✗ api, by who may call it" default pod/passer-by "$api_hostport" & held+=("$!")
  must_be_refused "outsider ✗ api" outsider deployment/outsider "$api_hostport" & held+=("$!")
  must_be_refused "outsider ✗ web, by what it may call" outsider deployment/outsider "$web_hostport" & held+=("$!")
  must_be_refused "client ✗ a host outside the cluster, by what it may call" client deployment/client "$outside:8080" & held+=("$!")
  must_be_refused "web ✗ a host outside the cluster, by what it may call" web "pod/$pod" "$outside:8080" web & held+=("$!")
  all_held "${held[@]}"

  must_connect "web → api, still" web "pod/$pod" "$api_hostport" web

  say "each kind here whose objects are in no namespace is one that cluster k8s refuses in a bundle's manifest, Knative's own among them"
  node "$ROOT/dev/cluster-kinds.mjs" "$CONTEXT"
fi

say "PASS ($SCENARIO): lowered manifests run on a real cluster, and the declared graph is what the cluster enforces"
