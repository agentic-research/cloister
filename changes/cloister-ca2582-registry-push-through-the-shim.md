### 2026-12 — An OCI client pushes an image through the harness shim

- The gateway's registry takes a push from a client a lease admits, and no
  stock OCI client signs one. The harness shim now forwards to the registry
  too, where `HARNESS_SHIM_SURFACES` names it (`mcp`, `vault` and `oci`, with
  a comma between two; the first two when it is unset). It signs each request
  of a push, relays the answer once its receipt verifies, and sends any other
  request with no lease.
- So `docker buildx imagetools create --tag 127.0.0.1:8799/<name>:<tag> …`
  pushes an image, which keeps its digest. The
  [pod guide](docs/deployment/cluster-in-a-pod.md#push-an-image) says how, and
  what the gateway needs for it, and
  [GETTING-STARTED](GETTING-STARTED.md#10-hardening-for-prod) how to make the
  key it signs receipts with.
- `task registry:import` and its script are gone. The script read an archive,
  printed a plan and sent nothing.
- In audit mode the shim sends the harness's own `Authorization` to the vault
  proxy alone. It sent it to `/mcp` too, where nothing reads it.
- The shim asks for a certificate once a request is whole, where it asked before
  it read the request's content.

  ([ADR-0040](docs/adr/0040-harness-in-cloister.md), amended three times
  2026-12-26; [ADR-0029](docs/adr/0029-oci-per-repo-membership-boundary.md),
  amended 2026-12-26.)
