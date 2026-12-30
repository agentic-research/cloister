# `vault/` — sealed credential vault library

The vault library that backs cloister's `CredentialVault` Durable
Object, which proxies outbound requests with identity-scoped access
checks, presents third-party API keys to their upstreams, and never lets
plaintext credentials surface in pipelines or prompts. A key is the secret
the deployment gives under the binding its service names
([ADR-0058](../docs/adr/0058-vault-credential-source.md)), or one stored for
one caller, encrypted with AES-GCM envelope encryption. The library keeps
nothing: its functions work on what they are given, and the Durable Object
(`src/vault-store.ts`) keeps the rows in its SQLite and calls them.

This directory was lifted from
[`notme`](https://github.com/agentic-research/notme) on **2026-05-09**
under the original Apache-2.0 license, then re-licensed AGPL-3.0-or-later
to match the rest of cloister. See [NOTICE](NOTICE) for the attribution
required by Apache 2.0 §4(c). notme has since deleted its copy, so this is
the library's one home (`cloister-9ad9eb` / `notme-9af5dd`).

## Files

| File | Responsibility |
|------|----------------|
| [`CLAUDE.md`](CLAUDE.md) | What a change to the vault needs to know: Claude Code loads it once a session works here. |
| `NOTICE` | Apache 2.0 §4(c) attribution + lift provenance + the AGPL re-licensing decision. |
| `src/vault.ts` | What a service may be named (`serviceNameRefusal`), the stored record and the checks a credential passes before it is stored (`validateCredentialPayload`), the `allowedSubs` matcher (`checkAccess`), and what a refusal says. |
| `src/inject.ts` | The one credential injection ([ADR-0082](../docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md)): the upstream request, computed from the declared strategy, the secret and the caller's request, with no platform types and no I/O. Also what an upstream base is (`upstreamBaseRefusal`), the one function that writes an upstream's URL (`upstreamUrl`), and what of an answer returns, an upstream's or a relay's peer's (`returnedResponse`). |
| `src/relayed-fields.ts` | Which header fields of a message a relay hands on: each but the ones of the connection it came on (RFC 9110 §7.6.1). Every relay reads each message's fields by it: the vault, the gateway's own ([`src/routes/relay.ts`](../src/routes/README.md)) and the harness shim ([`src/harness-shim`](../src/harness-shim/README.md)). |
| `src/crypto.ts` | AES-256-GCM envelope encryption. KEK (key-encryption-key) wraps a per-credential DEK (data-encryption-key). Pure Web Crypto — no npm deps. |
| `src/handler.ts` | The denial audit: the structured record logged when the vault refuses a call. The request handler that came with the library went with ADR-0082. |
| `src/kek-source.ts` | Pluggable KEK resolution. Accepts URL-driven sources: `env://NAME`, `http(s)://helper/...`, `keychain://`, `apple-password://`, `keyring://`, `op://`, `secret-tool://`. See ADR-0014; the helper-backed schemes resolve via the `leyline-sign-helper` Rust binary (ADR-0019). |
| `src/kek-scope.ts` | Whose KEK a credential is sealed under: one derived per tenant from the cluster's, one a service declares, or one per peer (ADR-0030 §A3). |
| `src/rate-bucket.ts` | The token bucket behind the Durable Object's rate budget, as pure functions over a state the Durable Object stores. |
| `src/__tests__/` | Vitest suites — vault.test (access, what a request to an upstream carries), relayed-fields.test, encryption.test (crypto primitives), vault-security.test (privilege boundary, a service's name, the upstream rule), vault-adversarial.test (active-attack scenarios), kek-source.test (URL dispatch), kek-scope.test, rate-bucket.test, denial-audit.test. |

## How it's wired in

```mermaid
flowchart LR
    RT["vault proxy route<br/>(src/routes/vault-proxy-route.ts)"]
    DO["CredentialVault DO<br/>(src/vault-store.ts)"]
    VLT["vault/src/vault.ts<br/>(names, payload checks, allowedSubs)"]
    INJ["vault/src/inject.ts<br/>(the one injection)"]
    CRY["vault/src/crypto.ts<br/>(seal / unseal)"]
    KEK["vault/src/kek-source.ts<br/>(KEK URL → bytes)"]
    BND["the binding the service names<br/>(the deployment's secret)"]
    SQL[("DO SQLite<br/>(the sealed rows)")]
    UP[("upstream API")]

    RT -->|"the declared service,<br/>the caller's request"| DO
    DO --> VLT
    DO --> BND
    DO --> KEK
    DO --> CRY
    DO --> SQL
    DO --> INJ
    DO -->|"fetch"| UP
```

The route passes the Durable Object what the declaration says of the
service (its injection, its upstream base, the callers it admits and the
binding that holds its credential) and the path it parsed. The Durable Object
checks the caller, reads that binding, and applies the injection. For a
service that names none, it unseals the credential stored for the caller, and
sends it only to the upstream it was stored for (ADR-0082 §2). Nothing in the
gateway stores one yet.

The library never opens its own network sockets or files. The DO
provides storage and makes the request; the `leyline-sign-helper` Rust
binary (LLO's `rs/ll-open/sign/`, ADR-0019) or an env binding provides the
KEK material.

## Decisions

- **Why the vault library is its own dir, not under `src/`** — lifted
  from notme as a unit, it retains its own NOTICE + license boundary:
  contributions to it are offered under both licenses. See `NOTICE`.
- **Why pluggable KEK source** —
  [ADR-0014](../docs/adr/0014-pluggable-kek-source.md). The plaintext
  `VAULT_KEK_SECRET` binding was a footgun on macOS; the URL indirection
  lets operators wire OS keystores without forking the DO.
- **Why the vault is a bundle, not a flat env binding** —
  [ADR-0010](../docs/adr/0010-vault-and-bundle-clusters.md) (manifest
  side, Proposed) and
  [ADR-0013](../docs/adr/0013-slice-grant-enforcement.md) (enforcement,
  Accepted). The vault is the canonical demonstration of slice-grant
  enforcement at the V8-isolate boundary.
- **Threat boundary** — credential exfiltration scenarios are catalogued
  in [`docs/security/threat-model.md`](../docs/security/threat-model.md)
  (§11's rows V and W, §13.6, §16.1). Multi-bundle isolation
  invariants are exercised by `test/vault/multi-tenant-isolation.test.ts`.
