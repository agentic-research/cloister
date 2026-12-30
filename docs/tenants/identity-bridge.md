# identity-bridge

The identity bridge is cloister's **first non-MCP tenant**. It surfaces
the cluster's native Interlace identity (the gateway's actor: its master
public key and that key's fingerprint) under the well-known paths every
off-the-shelf identity client already knows how to read — OIDC discovery,
JWKS, WebFinger, Nostr NIP-05 — plus a minimal `client_credentials` OAuth2
token endpoint.

One Route declaration covers **five concrete paths** because they all
project the same identity surface (`manifest.actor` + master pubkey at
`env[actor.pubkeyBinding]`). The handler in
[`src/routes/well-known-identity.ts`](../../src/routes/well-known-identity.ts)
inspects the URL pathname and dispatches internally. It reads the actor once,
with the function the discovery index reads it with (`declaredActor`,
[`src/routes/published-actor.ts`](../../src/routes/published-actor.ts)).

Tracked in bead `cloister-c9922f`.

## Declaration (see [`cluster.toml`](../../cluster.toml) for source of truth)

```toml
[[routes]]
kind = "wellKnownIdentityBridge"
path = "/"
```

The route is mounted at `/`, which holds each path it serves, and the
gateway refuses it declared at any other path (ADR-0002, amended
2026-12-24). It answers these requests alone, so a route declared after it
at `/` still serves every other path:

| Path | What it serves |
|---|---|
| `GET /.well-known/openid-configuration` | OIDC discovery document |
| `GET /.well-known/jwks.json` | JWK Set (Ed25519 / EdDSA): the key tokens are signed with, asked of the signer bound as `NOTME_JWT`, or the actor's master public key where none is bound. Its `kid` is the actor's fingerprint |
| `GET /.well-known/webfinger` | JRD; query `?resource=acct:cluster@host` |
| `GET /.well-known/nostr.json` | NIP-05 names + relays: `cluster` is the actor's master public key, in hex |
| `POST /oauth/token` | `client_credentials` grant: a lease holder gets a token in its own name, for one scope its lease covers ([ADR-0086](../adr/0086-a-token-is-minted-only-for-a-lease-holder.md)) |

The upstream identity authority that **mints** the master key
(`SigningAuthority` DO) is `notme-bot` — reachable through the
`/identity/*` `serviceBindingProxy` route, which is a substrate seam,
not a tenant. The bridge is read-only over that material.

## Required bindings

Identity material is sourced from the gateway's `actor` block in the
manifest, not from worker bindings directly:

| Binding | Where declared | Purpose |
|---|---|---|
| `INTERLACE_ACTOR_FP` | env var, read where [`cluster.toml`](../../cluster.toml)'s `[gateway.actor]` leaves `fingerprint` empty | the actor's fingerprint: `sha256:` and the SHA-256 of its master public key, in lowercase hex. With neither, the gateway publishes no actor, and every path here answers 404 (per ADR-0007). |
| `INTERLACE_MASTER_PUBKEY` | env var, referenced by `actor.pubkeyBinding` in [`cluster.toml`](../../cluster.toml)'s `[gateway.actor]` | the actor's master public key, the one the fingerprint names: its 32 bytes, in base64 or base64url. Empty, `nostr.json` answers 503, and so does `jwks.json` where no signer is bound. |
| `INTERLACE_ROOT_PUBKEY` | env var | the lease gate's trust anchor (ADR-0053). `/oauth/token` needs a lease whatever it holds: in dev mode with no authority at all the gate is off, and this endpoint still refuses. |
| `NOTME` | the env row `NOTME` on `cloister-router` in [`cluster.toml`](../../cluster.toml), bound to its `notme` connection; under workerd `cloister cluster generate` writes the binding into `gateway/config.capnp` ([ADR-0075 §14](../adr/0075-one-graph.md)), and on Cloudflare it is `wrangler.toml`'s service binding | the upstream Signet master CA that **mints** the material the bridge **publishes**. Reachable via `/identity/*`. |
| `NOTME_JWT` | `wrangler.toml`'s service binding to notme's `JwtSigner` entrypoint; `gateway/config.capnp` has none, since an RPC entrypoint binds only to a Worker in the same process | signs the tokens `/oauth/token` issues, with a key delegated for it, and serves that key's public half. With none bound, `/oauth/token` answers `503 temporarily_unavailable`. |

While these settings name no one actor, every path here answers 503 and the
log says which setting is wrong: a fingerprint of another form, a text that is
no Ed25519 key, or a key whose SHA-256 is not the fingerprint. The body is
`{"error": "actor_misconfigured"}`, and OAuth's `temporarily_unavailable` at
`/oauth/token` ([ADR-0007](../adr/0007-interlace-substrate.md), amended
2026-12-24).

The bridge asks the vault for nothing: what it publishes is a public key, whose
binding the declaration names (`actor.pubkeyBinding`).

## Version pin

Not applicable — the bridge is in-process inside cloister-router and
ships with the gateway's image. The `notme-identity` bundle runs the image
notme's `server.json` names, pinned by digest in
[`cluster.lock.toml`](../../cluster.lock.toml)
([ADR-0083](../adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md)).

## Upstream project

In-tree handler:
[`src/routes/well-known-identity.ts`](../../src/routes/well-known-identity.ts).
Identity material originates in `notme-bot` (cluster bundle
`notme-identity`).

## Auth

- The well-known **read** paths (`openid-configuration`, `jwks.json`,
  `webfinger`, `nostr.json`) are unauthenticated. They publish only
  what the manifest declares public.
- `POST /oauth/token` requires a lease, always, including in dev mode with
  the gate off (ADR-0086). The lease is the client's authentication
  (RFC 6749 §4.4). The request names exactly one scope; the gate checks the
  lease covers it, and the token carries that scope only. The token's
  subject is the caller's lease fingerprint, never the cluster's. Refusals
  are `401 invalid_client`, or `503 temporarily_unavailable` when the CA
  bundle or the token signer is unavailable.

## Cross-references

- [ADR-0007](../adr/0007-interlace-substrate.md) — Interlace identity + attestation + discovery; the bridge is the OIDC/WebFinger/Nostr face on this
- [ADR-0011](../adr/0011-hypervisor-bundle-boundary.md) — the bridge is hypervisor-tier (singleton, mediates trust)
- [ADR-0013](../adr/0013-slice-grant-enforcement.md) — a Worker reaches a peer by a binding alone, as the gateway reaches notme by `NOTME`
- Tracking bead `cloister-c9922f` — implementation
- Companion: `/.well-known/interlace/index.json` (substrate, not a tenant) publishes the gateway's `actor` + `policy` + aggregated MCP capabilities; see [`src/routes/well-known.ts`](../../src/routes/well-known.ts)
