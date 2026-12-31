# Running a harness against cloister (credential proxy + bundled tooling)

How an agent harness — **Claude Code**, **Codex** — runs so that its LLM
credential is held in cloister's vault (never in the harness's
environment) and its tools arrive over the same cloister endpoint. Decided
in [ADR-0040](../adr/0040-harness-in-cloister.md) (the control + credential
+ audit plane) on top of the vault proxy of
[ADR-0013](../adr/0013-slice-grant-enforcement.md) /
[ADR-0024](../adr/0024-credential-isolation-capability.md). This doc is the
operational shape.

## TL;DR

- **Two things move into cloister, one thing stays out.** The LLM
  **credential** (into the vault) and the **audit record** (a receipt per
  call) move in; the **agent process + harness CLI** stay host-side —
  workerd can't contain compute, and cloister doesn't pretend to
  (ADR-0040 "Boundary").
- **Credentials** — the harness points its API base at cloister; the
  key is read and injected inside the `CredentialVault` DO and never
  crosses back. Two services ship today:

  | Harness | Base-URL env | cloister route | Injection |
  |---|---|---|---|
  | Claude Code | `ANTHROPIC_BASE_URL` | `/vault/proxy/anthropic` | `x-api-key: <key>` |
  | Codex | `OPENAI_BASE_URL` | `/vault/proxy/openai` | `Authorization: Bearer <key>` |

- **Tooling** — the harness's MCP tools (`bead_*`, `rsry_*`, `mache_*`,
  `lsp_*`, …) arrive over the same cloister host at `/mcp`, from the
  gateway's own store and the MCP servers it declares. One
  endpoint, credentials + tools together. An MCP server that asks for a token
  is one of those servers too: its backend, or the input that brings it, names
  a vault service, and the harness never holds the token
  ([GETTING-STARTED §12](../../GETTING-STARTED.md#12-reference--adding-a-new-mcp-fronted-service)).
- **Adding a provider is a manifest entry, not code.** The five injection
  strategies in `vault/src/inject.ts` are exhaustiveness-checked;
  Gemini or a Bedrock/Vertex edge is another `[[gateway.vaultProxyServices]]`
  row.

## Credential wiring

The harness needs two things: its base URL pointed at cloister, and a
lease on the request (the `/vault/proxy` route is lease-gated — see the
caveat below).

```sh
# Claude Code
export ANTHROPIC_BASE_URL="https://<cloister-host>/vault/proxy/anthropic"

# Codex
export OPENAI_BASE_URL="https://<cloister-host>/vault/proxy/openai"
```

The host is one the gateway answers to: `localhost`, an IP address, or a name
`ALLOWED_HOSTS` holds
([GETTING-STARTED §10](../../GETTING-STARTED.md#10-hardening-for-prod)).

The API key itself is **not** an env var on the harness. The deployment gives
it to the gateway as a secret, under the binding the service names
(`credentialBinding`,
[GETTING-STARTED §10](../../GETTING-STARTED.md#10-hardening-for-prod)), and a
`cloister run` in custody gives the one it was started with. On each call the
vault (`cloister/credential-isolation/v1`) reads it inside the DO, injects it
into the upstream request per the table above, and streams the response back as
it arrives, an
event stream included. It then writes a receipt: the service, the path asked
and the upstream's status, how many bytes went each way, when, and the peer
whose lease it was.

## The lease adapter (why a bare base-URL isn't enough — and what closes it)

`/vault/proxy/<name>` is **lease-gated** and **safe-closed**: an empty
`defaultAllowedSubs` denies all callers until an operator opts a peer
fingerprint in, and every request must carry an Interlace lease header
(`Authorization: Signet <cert>` + `X-Signet-Sig` + `X-Signet-Ts` +
`X-Signet-Nonce`), verified by `verifyAndUpsertLease` — a real Ed25519
signature check over the canonical request bytes, not a bearer compare.
Stock Claude Code / Codex set a base URL but **do not mint Interlace
leases themselves**, so their bare requests bounce `401`. A deployable
setup therefore needs one of the three shapes in ADR-0040's
"Implementation note":

1. a **lease-aware local shim** in front of the harness that signs each
   outbound call — **shipped**: [`src/harness-shim/`](../../src/harness-shim/README.md)
   (`cloister-caab2d`). The harness points its base URL at the shim; the
   shim attaches the lease and forwards to cloister;
2. an **mTLS edge** that terminates the harness's channel identity and
   mints/attaches the lease on its behalf (shared/hosted deployments); or
3. an **enterprise gateway** that already terminates that identity.

The proxy is not a bare bearer relay (a leaked bearer is just a bearer);
the shim holds the signing key so the harness process never does. The
signer↔gate contract is proven end-to-end in
`test/routes/vault-proxy-lease-gate.test.ts` (shim-signed → `200` +
vaulted key injected; tampered sig → `401`; bare request → `401`).

## Claude Code **Max** (OAuth subscription) — audit mode

A Max/Pro subscription has **no API key to vault** — it authenticates via OAuth.
So the custody path above doesn't apply; the **audit** path does (ADR-0040
amendment). Per the [Claude Code docs](https://code.claude.com/docs/en/llm-gateway),
a subscription routes through a proxy with **`ANTHROPIC_BASE_URL` alone**:

```sh
# Unconfined: a confined harness cannot reach the Keychain a subscription
# signs in through (docs/RUNNING.md, Prerequisites).
cloister run --harness claude-code --repo /abs/path/to/repo --audit --no-sandbox
# then, in your harness shell:
export ANTHROPIC_BASE_URL="http://127.0.0.1:8799/vault/proxy/anthropic"
claude
```

- **Do NOT set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`** — either one
  *leaves* the Max subscription and shifts billing off it. Base-URL-only keeps
  the subscription.
- In an audit run cloister passes the `anthropic` service through: it forwards
  Claude Code's **own** OAuth-authenticated request and emits a receipt,
  injecting nothing. The lease headers (`Authorization: Signet`, `x-signet-*`)
  are stripped so they never reach Anthropic; the harness's own auth is
  side-channeled through `X-Harness-Authorization` and restored upstream.
- You get **audit** (every call receipted), not **custody** (there's no key to
  hold). That's the honest ceiling for a subscription.

## What the claim is (and isn't)

Per ADR-0040 "Scope of the credential claim":

- **API-key / enterprise-gateway shapes:** the key is vaulted, and the lease's
  signing key is the shim's; the harness holds neither. Custody claim holds.
- **Max / Pro OAuth subscription:** the OAuth token lives in the client's
  keychain by design — cloister cannot hold what the client mints. That
  shape gets **audit** (receipts), not **custody**.

The receipt claim ("everything's on the record") holds for every shape;
the custody claim ("tools never see the key") holds only where cloister
issues or holds the credential.

## See also

- [ADR-0040](../adr/0040-harness-in-cloister.md) — the three-layer model
  (L0 orchestration mediation, L1 credential proxy, host-side boundary).
- [`docs/reference/backend-kinds.md`](../reference/backend-kinds.md) — how
  the `/mcp` tooling backends are declared.
- [ADR-0058](../adr/0058-vault-credential-source.md) — where a service's
  key comes from.
- [ADR-0039](../adr/0039-local-do-sqlite-security.md) — securing what the
  gateway's Durable Objects store at rest for a local deployment.
