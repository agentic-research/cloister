# The credential vault: `vault/`

What a change to the vault needs, beside the root's [`CLAUDE.md`](../CLAUDE.md).
[`README.md`](README.md) says what each file is for. The Durable Object that
uses this library is `src/vault-store.ts`. Two things ask it: the vault's route,
`src/routes/vault-proxy-route.ts`, and an `mcpProxy` backend that names a vault
service, `src/manifest/backends/vaulted-upstream.ts` (ADR-0092).

## Credential injection happens in one place: `vault/src/inject.ts`

The vault's Durable Object applies the service's declared strategy to the
credential, with the declared base and the route-parsed path (ADR-0082). The
credential is the secret in the binding the service names (`credentialBinding`),
read at each call, or else one stored for the caller, which is only sent to the
upstream it was stored for (ADR-0058, amended 2026-12-29). LLO's injection
vectors run through the Durable Object in
`test/routes/credential-isolation-conformance.test.ts`. Don't add a second
injection path; the egress boundary that will share this one is the north star
ADR-0082 names.

**What an upstream base is, is one rule in that file** (`upstreamBaseRefusal`:
https, no username or password, no query or fragment, written as a URL parser
writes it), held where a base is declared and where a credential is stored, and
one function there writes every URL a request to an upstream is made with
(`upstreamUrl`). Neither reads an address: where a request may go is the
gateway's way out, which Inv 22 of `lint:bundle-isolation` holds and
`lint/test/workerd-outbound-addresses.test.mjs` watches. A gateway has one where
its bundle declares `outside = "any"`, as one whose vault has a service must
(ADR-0078 §10).

**Every request to an upstream is computed in that file**, the audit
passthrough's too: `forwardedHeaders` says which of the caller's headers it
carries, and `outboundRequest` makes it, following no redirect (ADR-0082,
amended 2026-12-21).

**What of the answer returns is said there too** (`returnedResponse`: every
header but its connection's own and the cookies an upstream sets for the vault's
credential), and `wireResponse` (`src/routes/vault-proxy.ts`) writes what
happened to a call (`VaultOutcome`): a refusal in the constant shape of its
class, the upstream's answer as it was written, but for the two headers the
capability keeps for the proxy (`RESERVED_RESPONSE_HEADERS`).

A connection's `vaultSlice` is withheld until a transport carries a credential
(ADR-0051 §5).
