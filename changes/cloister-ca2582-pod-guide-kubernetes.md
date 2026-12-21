### 2026-12 — The pod guide names the commands that place a bundle on Kubernetes

- `docs/deployment/cluster-in-a-pod.md` said a Kubernetes emitter was
  deferred, to be added as a `scripts/emit-pod.mjs` that never existed.
  Kubernetes and Knative are placements
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md)): the guide
  now names `cloister cluster lower` and `cloister cluster k8s`, and what
  each writes.
