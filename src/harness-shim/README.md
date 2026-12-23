# harness-shim — run a stock agent harness against cloister's credential vault

A tiny host-side proxy that lets an **unmodified** agent harness (Claude Code,
Codex) reach cloister's `/vault/proxy/<name>` route. The harness points its
provider base URL at the shim; the shim attaches a valid Interlace lease to
each request and forwards to cloister, streaming the response back. An MCP
client that cannot sign reaches the gateway's `/mcp` through it the same way
([what it forwards](#what-it-forwards)).

The harness ends up holding a **localhost URL only** — not the LLM API key
(vaulted in cloister, injected inside the `CredentialVault` DO) and not the
lease signing key (held here in the shim). That is the credential isolation
[ADR-0040](../../docs/adr/0040-harness-in-cloister.md) asks for.

```
harness ──▶ shim (127.0.0.1) ──▶ cloister /vault/proxy/<name> ──▶ provider
            signs each request      verifies lease, injects       (SSE streamed
            with an Interlace        the vaulted key                back through)
            lease
```

## Why a shim exists

`/vault/proxy/<name>` is **lease-gated and safe-closed**: every request must
carry `Authorization: Signet <cert>` + `X-Signet-Sig` (Ed25519 over the
canonical request bytes) + `X-Signet-Ts` + `X-Signet-Nonce`, verified by
cloister's `verifyAndUpsertLease`. Stock harnesses set a base URL but never
mint a lease, so their bare requests bounce `401`. The shim is the adapter that
signs on the harness's behalf. (This is shape 1 of the three in ADR-0040's
"Implementation note"; the mTLS-edge and enterprise-gateway shapes are for
shared/hosted deployments.)

The per-request signature is **raw Ed25519 over canonical bytes** — see
`lease-signer.ts`. It is *not* `ley-line-sign`'s CMS envelope; `ley-line-sign`
is what cloister uses to verify the *cert chain*, a different operation.

## Run it

`cloister run` starts a shim for each run and gives it the run's certificates
([below](#where-its-certificates-come-from)). Started by hand, the shim reads
its settings from the environment (`settings.ts`):

| Env | Meaning |
|---|---|
| `CLOISTER_BASE_URL` | the gateway's origin, e.g. `https://cloister.example`: a scheme, a host and a port, with no path, query, fragment, username or password (the shim refuses one written otherwise, naming the setting and not its value) |
| `HARNESS_SHIM_PORT` | local listen port, 1 to 65535 in decimal digits with no leading zero (`8799` when unset or empty; the shim refuses any other text at start) |
| `HARNESS_SHIM_CERTIFICATE_COMMAND` | the absolute path of a program the shim runs, with no arguments, each time it needs a certificate |
| `HARNESS_SHIM_PRESERVE_AUTH` | set to any text to carry the harness's own `Authorization` on, as an audit run does |

The program prints one JSON object of three texts, each base64url without
padding: the certificate's DER, the 32-byte Ed25519 seed of the key it names,
and that key's 32-byte public key.

```json
{"certB64": "MIIB…", "privSeedB64": "…", "pubKeyB64": "…"}
```

It is asked as AWS's `credential_process` and kubectl's exec credential
plugins are: the shim holds a certificate while it is valid now and for the
60 seconds a signed request may take to reach the gateway, and runs the
program again when it is not, so a certificate the program prints is valid
for longer than that. The gateway publishes the longest lifetime it admits,
`[gateway.policy].maxCertLifetimeSeconds`. The shim refuses an identity that
is not those three texts, a certificate that is not X.509 or names another
key, and a seed that is not that key's, and it repeats nothing the program
printed.

```sh
export CLOISTER_BASE_URL="https://cloister.example"
export HARNESS_SHIM_CERTIFICATE_COMMAND=/usr/local/bin/print-lease-certificate
node src/harness-shim/main.ts
```

Then point the harness at the shim (the path segment selects the cloister
`vaultProxyService`):

```sh
# Codex
export OPENAI_BASE_URL="http://127.0.0.1:8799/vault/proxy/openai"
# Claude Code
export ANTHROPIC_BASE_URL="http://127.0.0.1:8799/vault/proxy/anthropic"
```

The harness sets **no API key** — the key lives in the vault, keyed by the
service name, and is injected inside cloister.

## What it forwards

The shim forwards a request to two of the gateway's surfaces alone, the paths
[`src/manifest/route-paths.ts`](../manifest/route-paths.ts) writes and the
gateway's routes read: the MCP edge, `/mcp`, and the vault proxy, every path
beneath `/vault/proxy/`. It reads a request's target onto the gateway's origin
with the URL parser, so a path's dot segments are resolved as the gateway
resolves them, and answers any other request itself, before it asks for a
certificate:

| Request | Answer |
|---|---|
| a path on neither surface | `404 {"error":"shim_not_a_surface","surfaces":["/mcp","/vault/proxy/"]}` |
| a target that is not a path (absolute-form, `*`) | `400 {"error":"shim_not_a_path"}` |

It signs the URL it sends: the gateway's origin, then the path and the query
as the parser writes them, which is what Node's fetch writes on the request
line, so neither a fragment nor a `?` with no query after it is sent or
signed.

It follows no redirect. A 3xx the gateway answers with, an upstream's that the
vault relays among them, is the answer the shim relays, with its `Location` as
written, and the harness's client may follow it itself, as it would with no
shim. So the request, its lease and, in audit mode, the harness's own
`Authorization` go to the gateway alone (ADR-0040, amended 2026-12-23).

## Where its certificates come from

A shim has one source (`certificate-source.ts`), and signs the same way
whichever it is:

- **The run that started it.** `cloister run` makes an authority for each run
  (`cli/lib/harness/dev-authority.mjs`, ADR-0042), held in memory, and starts
  the shim with a Node IPC channel. The shim asks over it when a request needs
  a certificate, and the run answers each request with one its authority
  issues, valid from that second for the gateway's declared maximum, or with
  the reason it issued none (`certificate-protocol.ts`). The shim ends when
  the channel closes, which Node does when the run ends, however it ends.
- **A program.** A shim no run started runs `HARNESS_SHIM_CERTIFICATE_COMMAND`
  ([above](#run-it)).

A shim a run started that also names a program is refused, and so is one
with neither.

## Custody vs. audit (be precise)

Per ADR-0040 "Scope of the credential claim":

- **API-key providers:** the key is vaulted; the harness never holds it. Custody
  claim holds.
- **OAuth Max/Pro subscriptions:** the OAuth token is minted into the client's
  keychain by design — cloister can't hold what the client mints. That shape
  gets **audit** (receipts), not **custody**.

The shim doesn't change that boundary; it only carries the lease.

## What's proven

- `lease-signer.ts` — pure Web Crypto signer, unit-tested
  (`test/harness-shim/lease-signer.test.ts`): the signature verifies over
  the canonical bytes and binds the body.
- **The signer against the real gate** —
  `test/routes/vault-proxy-lease-gate.test.ts` drives the *un-stubbed*
  `verifyAndUpsertLease` through `VaultProxyRoute`: a shim-signed request passes
  (200, vaulted key injected upstream), a tampered signature is rejected (401),
  a bare stock-harness request is rejected (401).
- **The Node forwarder** — the request path forwards verbatim, the harness's
  bare `Authorization` is stripped, all four Signet headers are attached, and
  the SSE response streams back with `content-type` preserved (unbuffered).
- **What it forwards** — `lint/test/harness-shim-surfaces.test.mjs` sends the
  shim other routes the gateway serves, and targets that are not paths, and
  watches it answer each itself, asking for no certificate and sending
  nothing; a request on a surface reaches the gateway at the URL it was
  signed over; and a redirect the gateway answers with reaches the client as
  the gateway wrote it, while the place it names receives nothing.
- **Its certificates** — `lint/test/harness-shim-cert-source.test.mjs` holds
  the identity checks, the renewal, the run's channel and the program, with
  certificates a run's authority issued; `lint/test/harness-shim-lifeline.test.mjs`
  starts the shim as a run does, and watches it ask over its channel, sign with
  what it is given, and end when the channel closes.

## Type-checking

The shim is a Node program, outside the workers tsconfig. It type-checks under
its own `tsconfig.json` (`lib: DOM` + `node-shims.d.ts`) via `task lint:shim`,
which `task lint` runs.
