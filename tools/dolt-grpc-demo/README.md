# dolt-grpc-demo

The gRPC half of the two-microVM demo (`cloister-991e65`, ADR-0069 / ADR-0070):

```
host ── grpcurl ──▶ [microVM B: Orders gRPC] ── MySQL wire ──▶ [microVM A: dolt sql-server]
        B's socket       bind grant, guestPort 50051     A's socket      bind grant, guestPort 3306
                         connect grant on A's socket, guestPort 3306
```

The service only knows two loopback addresses: it dials `-db 127.0.0.1:3306`
and serves on `-listen 127.0.0.1:50051`. Inside a cloister microVM, both are
guest loopback ports that the confinement document presents (confinement/v1 §6
`guestPort`). What answers on `127.0.0.1:3306` is decided by the document the
host runtime carries, not by the service. With no grant, nothing answers.

On startup the service seeds `orders.orders` with one row, then serves
`cloister.demo.v1.Orders/Get`. Each reply includes the database's
`active_branch()`, so you can see the row came from Dolt. Server reflection is
on, so `grpcurl` needs no proto file.

## Build

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags='-s -w' -o out/orders .
```

To regenerate `ordersv1/` after editing `orders.proto`, run `protoc` with the
`protoc-gen-go` and `protoc-gen-go-grpc` plugins (`paths=source_relative`).

## Run it

**Use [`microvm/`](microvm/README.md) instead:** `build.sh` then `cloister
cluster up` does all of this from `cluster.toml`, with no hand-written plans.
What follows is the original by-hand walkthrough, kept as a record of what the
emitter now derives. It writes the two launch
plans by hand and put each rootfs into the CAS
yourself. A rootfs is a directory in `$CLOISTER_CAS_ROOT` named by the BLAKE3
of its `rootfs.manifest.json`. The manifest lists each file's path, mode and
BLAKE3. (When this was run, on LLO v0.28.0, the guest had no `/tmp` unless the
rootfs shipped one, so it included `tmp/.keep`. Since v0.29.0 every guest has a
tmpfs `/tmp`.)

VM A runs `dolt sql-server --host 127.0.0.1 --port 3306 --data-dir /data` with:

```json
"confinement": { "unixSocket": { "allow": [
  { "path": "<run dir>/dolt.sock", "mode": "bind", "guestPort": 3306 }
] } }
```

VM B runs `/bin/orders -db 127.0.0.1:3306 -listen 127.0.0.1:50051` with:

```json
"confinement": { "unixSocket": { "allow": [
  { "path": "<run dir>/dolt.sock",   "guestPort": 3306 },
  { "path": "<run dir>/orders.sock", "mode": "bind", "guestPort": 50051 }
] } }
```

Start A and wait for its socket. B's connect grant needs A's socket to exist
already. Then start B and call it:

```sh
grpcurl -plaintext -d '{"id":1}' unix://<run dir>/orders.sock cloister.demo.v1.Orders/Get
```

grpcurl 1.9 needs the `unix://` scheme. With `-unix`, it still dials TCP.

## What was observed

Checked on darwin-arm64 with LLO v0.28.0 and socket hijacking off (main fd3e96c):

- `Get {"id":1}` returned the seeded row with `"branch":"main"`
  on the first attempt. `Get {"id":9}` returned `NotFound`.
- With B's connect grant on A's socket removed (bind grant kept), B exited 2,
  the service's "database did not answer" branch, and the host got no reply.
  This is the `capability` strength from ADR-0070 §3: with no declared edge, B
  has nothing to dial.
- Undeclared destinations from a guest, checked by `tools/edge-probe`: other
  loopback ports get "Connection refused", external addresses get "Network
  unreachable", and UDP gets "Permission denied".

Re-checked with LLO v0.29.0 through `cloister cluster up`
([`microvm/`](microvm/README.md)), which now shows the guest's own output.
With the connection removed, `up` printed the orders service's stderr. The
guest has no channel to `127.0.0.1:3306`, so the dial is refused, not held:

```
[orders] cloister-host-runtime: guest output (untrusted; shown as printed, not interpreted):
[orders] cloister-host-runtime:   guest stdout: (empty)
[orders] cloister-host-runtime:   guest stderr, with the worker's diagnostics (all of it):
[orders] cloister-host-runtime:   | 2026/11/11 04:25:16 seed: database did not answer within 30s: dial tcp 127.0.0.1:3306: connect: connection refused
[orders] cloister-host-runtime: the workload ran and failed: BackendFailed: libkrun worker exited with exit status: 2
```

## Run it on kind (the `policy` tier)

The same two services, forwarded to Kubernetes instead of constructed as
microVMs (ADR-0070 §2). [`k8s/cluster.toml`](k8s/cluster.toml) places both
bundles `kubernetes` for env `local` and declares the `orders-db` connection
with `minStrength = "policy"`. [`k8s/dolt.yaml`](k8s/dolt.yaml) and
[`k8s/orders.yaml`](k8s/orders.yaml) are the operator's rendered manifests.
`cloister cluster k8s` checks each manifest's Service against the declared
ports, and what each container says that it keeps of root's rights, which is
none: neither bundle declares that it needs root, and Dolt runs without, though
its image starts it as root
([ADR-0078](../../docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§12). Neither declares that it calls the cluster's API server, so each manifest
says that its pod holds no token for it (§14). The command copies the manifests
unchanged, and adds a namespace for each bundle, which has the cluster refuse a
pod that asks for what is its node's. In it are a quota, which has the cluster
refuse a pod of its own priorities, and three NetworkPolicies. One
refuses every caller but the bundle's own pods. One admits the declared ones:
`orders` pods to `dolt` pods on 3306, and nobody to `orders`. One says what the
bundle's pods may call: `orders` calls `dolt`, and `dolt` calls no other bundle.

The service's address for Dolt (`dolt.dolt.svc.cluster.local:3306`) is written
in `orders.yaml`. [`k8s/cluster.toml`](k8s/cluster.toml) names it by its
connection, in the argument that the service takes it in, and `cluster k8s`
holds the one that the manifest carries to that.

NetworkPolicy is only enforced when the CNI enforces it. kind's default CNI
does from v0.24, and keeps a pod from its own node too from v0.32.

**Demo only:** `dolt.yaml` gives Dolt a passwordless `root@'%'`, so the
NetworkPolicies are the only thing keeping other pods out. That is the claim
the negative check tests. Don't reuse this manifest anywhere that a CNI might
not enforce NetworkPolicy, or for real data. Real credentials belong in a vault
slice (ADR-0069 §2).

From the repository root:

```sh
rm -rf /tmp/cloister-k8s-out    # --out refuses files this run would not write
cloister cluster k8s --dir tools/dolt-grpc-demo/k8s --env local --out /tmp/cloister-k8s-out

kind create cluster --name cloister --config /tmp/cloister-k8s-out/kind.conf   # kind >= v0.32
docker build -t dolt-grpc-demo:dev tools/dolt-grpc-demo
kind load docker-image dolt-grpc-demo:dev --name cloister

sh /tmp/cloister-k8s-out/apply.sh --context kind-cloister
kubectl -n dolt   rollout status deploy/dolt   --timeout=180s
kubectl -n orders rollout status deploy/orders --timeout=180s
```

`cluster k8s` writes `kind.conf` and `apply.sh` beside the two directories,
and prints the `kind create cluster` and `sh` lines above. It runs neither
(ADR-0070 §4, amendment of 2026-12-08). The script applies each directory with
`-n <bundle>`, because the operator's objects declare no namespace and
cloister does not edit them to add one. Its arguments go to every
`kubectl apply`.

Loading the image is yours. `orders` runs a local build, which kind must be
given, and `dolt` runs an image Docker Hub serves. Neither name says which it
is, so cloister does not guess.

Positive check: the declared edge works. `orders` seeded its row through it.

```sh
kubectl -n orders port-forward svc/orders 50051:50051 &
grpcurl -plaintext -d '{"id":1}' 127.0.0.1:50051 cloister.demo.v1.Orders/Get
# expect {"id":1,"msg":"…","branch":"main"}
```

Negative check: a pod outside the edge cannot reach Dolt. This must FAIL,
with nc exiting non-zero after the 3 s timeout:

```sh
kubectl create namespace intruder
kubectl run probe -n intruder --rm -i --restart=Never --image=busybox:1.36.1 -- \
  nc -z -w3 dolt.dolt.svc.cluster.local 3306
```

Control (optional): the same probe succeeds in the `orders` namespace, since
every pod there is the `orders` bundle's. That shows the NetworkPolicy is what
refused the intruder, not DNS or Dolt.

```sh
kubectl run probe -n orders --rm -i --restart=Never --image=busybox:1.36.1 -- \
  nc -z -w3 dolt.dolt.svc.cluster.local 3306
```

Clean up with `kind delete cluster --name cloister`.

### What was observed on kind

Checked on darwin-arm64 with kind v0.33.0 (OrbStack Docker) and the manifests
emitted by `cloister cluster k8s`:

- Positive: `grpcurl` through `port-forward svc/orders` returned the seeded
  row with `"branch":"main"`. The orders pod reached Dolt across namespaces on
  the one allowed edge.
- Negative: a busybox `nc -z -w3 dolt.dolt.svc.cluster.local 3306` from a
  pod in the `intruder` namespace failed.
- Control: the same probe from the `orders` namespace succeeded. So the negative
  failure is the policy, not DNS or reachability.

Checked again on 2026-12-31 on GitHub's Linux runner, with kind v0.33.0, when
each container's manifest had come to say what it keeps of root's rights: the
three answers were the same, and the kernel said that Dolt's program had none.
