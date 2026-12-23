# interlace-spec 0.2.0 amendment: the scope grammar (replaces 0.1.0 §3.3)

> **Status**: Draft, 2026-12-23.
> **Target version**: interlace-spec 0.2.0, a breaking change from 0.1.0,
> whose §7 lists a change to the scope grammar as one.
> **Tracking bead**: `cloister-ca2582`.
> **Replaces**: [0.1.0](../0.1.0/README.md) §3.3, and the scope §5.4 names
> for the disclosure endpoint.
> **Vectors**: [`test-vectors/scopes.json`](test-vectors/scopes.json) (§7).

## 1. Background

0.1.0 §3.3 writes a scope as text (`*`, `<tool>:<target>` or `tools:list`),
derives the text a request needs from its JSON-RPC method and arguments, and
grants a request when the certificate's scope is `*`, equals the request's,
or ends in `:*` and begins the request's. Text compared so has no structure a
recipient can read: where one part of a scope ends, and which surface it
names, depend on how its values are spelled.

This amendment gives a scope structure. A scope is a kind and a fixed number
of components, each written one way, and what a lease covers is read from its
components (§2, §3). It also says what each request needs of a lease: a
scope, or a valid lease alone (§4).

## 2. Grammar

A scope is UTF-8 text: the value of a certificate's `interlace-scope`
extension ([0.1.0](../0.1.0/README.md) §1.4), and of the `scope` an OAuth
token carries (§5). In ABNF (RFC 5234, with RFC 7405's case-sensitive
strings):

```abnf
scope       = "*" / kind 1*( ":" component )
kind        = %s"tool" / %s"disclosure" / %s"oci" / %s"vault"
component   = "*" / value
value       = 1*( unreserved / "/" / pct-encoded )
unreserved  = ALPHA / DIGIT / "-" / "." / "_" / "~"
pct-encoded = "%" UPHEXDIG UPHEXDIG
UPHEXDIG    = DIGIT / %x41-46
```

Each kind has a fixed number of components:

| Kind | Components | What they name |
|---|---|---|
| `tool` | 2 | the tool, and the target it is called for (§4.1) |
| `disclosure` | 1 | the peer whose chain is read (§4.2) |
| `oci` | 2 | the operation, and the repository (§4.3) |
| `vault` | 2 | the operation, and the service (§4.3) |

The scope `*` covers every scope (§3). The component `*` stands for every
value at its place.

**A value is written one way.** A value is a non-empty string of Unicode
scalar values, and its spelling is its UTF-8 encoding with each octet written
as itself when it is an `unreserved` character (RFC 3986 §2.3) or `/`, and as
`%` and two uppercase hex digits otherwise. So `:` is `%3A`, `%` is `%25`,
`*` is `%2A`, a space is `%20` and `é` is `%C3%A9`, while `A` is never `%41`
and `%3a` spells nothing. Each value has one spelling, so two components are
the same value exactly when their texts are equal, and two scopes are the
same scope exactly when their texts are equal. A recipient compares texts; it
never decodes a value to compare it.

The empty string has no spelling, and neither has a string that holds a lone
surrogate, which no UTF-8 encodes: neither is a value (§4).

### 2.1 Reading a scope

A recipient reads a text as a scope, or refuses it and names the rule it
breaks, in this order:

1. The text `*` is the scope `*`.
2. Split at each `:`, the first part is the kind. A text whose first part is
   none of the four kinds breaks `kind`.
3. The other parts are the components. A text with another number of them
   than its kind has breaks `arity`.
4. Each component, first to last, is `*` or a value's spelling:
   - an empty component breaks `empty`;
   - read left to right, a `%` that two uppercase hex digits do not follow
     breaks `percent`, a `%` and two digits that encode an octet written as
     itself breaks `itself`, and any other character that is not written as
     itself breaks `character`;
   - octets that are not well-formed UTF-8 (RFC 3629) break `utf8`.

A recipient names the first rule a text breaks in this order, and so do the
vectors (§7).

## 3. Coverage

A granted scope covers a needed scope when the granted scope is `*`, or when
the two have the same kind and, at each place, the granted scope's component
is `*` or is the needed scope's. Nothing else covers. So:

- `*` is covered by `*` alone.
- A scope of one kind covers no scope of another, `*` aside.
- No prefix of a scope's text is compared: `tool:bead_create:*` covers
  `tool:bead_create:/repos/foo`, and `tool:bead:*` does not cover
  `tool:bead_create:*`.
- A need whose component is `*` names every value at its place, so only a
  scope with `*` there covers it.

## 4. What a request needs

A request needs of its lease a scope, which the lease's scope must cover
(§3), or a valid lease alone, which every lease that passes verification
meets.

Verification ([0.1.0](../0.1.0/README.md) §3.4) reads the certificate's scope
by §2.1 at step 4, where it checks the claims: a scope that does not read is
refused as `unauthenticated`, whatever the request needs, since the lease
says nothing a request could be held to. Step 8 refuses a lease whose scope
does not cover the request's need as `scope_denied`.

### 4.1 MCP (JSON-RPC over HTTP POST)

- A request (a message with an `id`) whose method is `tools/call` needs
  `tool:<name>:<target>`. `<name>` is `params.name` and `<target>` is
  `params.arguments.repo`, each spelled by §2 when the message carries it as
  a value. Where it does not, its component is `*`: when `params`, `name`,
  `arguments` or `repo` is absent, when `params` or `arguments` is not an
  object, and when the member is not a string, is empty, or holds a lone
  surrogate.
- Every other request needs a valid lease alone: `initialize`, `ping`,
  `tools/list`, `server/discover`, and a method the recipient does not serve.
- A notification (a message with no `id`) needs a valid lease alone, whatever
  its method. A recipient answers it with no result, and calls no tool and
  reads no chain for it.

A recipient that serves another method that acts on something a scope names
states that method's need with a kind §2 defines.

### 4.2 Disclosure

`GET /interlace/peers/{fp}` ([0.1.0](../0.1.0/README.md) §5) needs
`disclosure:<fp>`, the fingerprint spelled by §2: the peer `sha256:9f86…`
needs `disclosure:sha256%3A9f86…`.

### 4.3 A recipient's own surfaces

A recipient that holds a surface of its own to a lease states the surface's
need with a kind §2 defines. cloister's (informational):

| Surface | Need |
|---|---|
| A push to the OCI repository `<repository>` | `oci:write:<repository>` |
| A call through the vault to the service `<service>` | `vault:proxy:<service>`, and `vault:proxy:*` for a path that names no service |

## 5. Scopes in OAuth tokens

A scope holds no space, `"` or `\`, so it is an RFC 6749 §3.3 `scope-token`.
A `scope` parameter or claim that lists scope-tokens, separated by spaces, is
read token by token by §2.1: a token that does not read grants nothing, and
the others are read as if it were absent. A token endpoint that issues one
scope per token, as cloister's does (ADR-0086), reads the requested `scope`
by §2.1 and refuses one that does not read, a list included, as
`invalid_scope`.

## 6. Compatibility with 0.1.0

`*` reads the same in both. No other 0.1.0 scope reads: `bead_create:/repos/foo`
and `tools:list` name no kind (`kind`), and `disclosure:sha256:9f86…` has two
components (`arity`). A recipient of 0.2.0 refuses a certificate that carries
one as `unauthenticated`, and its issuer mints the scope again:

| 0.1.0 | 0.2.0 |
|---|---|
| `<tool>:<target>` | `tool:<tool>:<target>`, each spelled by §2 |
| `<tool>:*` | `tool:<tool>:*` |
| `tools:list` | none: `tools/list` needs a valid lease alone |
| `disclosure:<fp>` | `disclosure:<fp>`, the fingerprint spelled by §2 |
| `*` | `*` |

## 7. Test vectors

[`test-vectors/scopes.json`](test-vectors/scopes.json) holds four lists:

- `read`: a text, and the scope it reads as (its kind, and its components as
  written) or the rule that refuses it (§2.1);
- `covers`: a granted scope, a needed one, and whether the first covers the
  second (§3);
- `values`: a value, and its spelling, or `null` for one that has none (§2);
- `needs`: a JSON-RPC message, and what it needs of a lease (§4.1): a scope's
  text, or `null` for a valid lease alone.

A conforming implementation reproduces every entry.

## 8. Security considerations

- Each kind is a space of names of its own: no need of one kind is covered by
  a scope of another, `*` aside, whatever its values are named.
- A value has one spelling, so comparing texts compares values, and nothing
  is decoded between the check and the use.
- No prefix of a scope's text is compared, and a value holds `:` only as
  `%3A`, so a separator inside a value does not widen a grant.
- A value a request does not carry needs `*` at its place, so a scope that
  names a value covers no request that names none.
- `*` covers everything, and SHOULD NOT be minted in production (0.1.0 §3.3).
- A scope that does not read admits nothing: a recipient that meets a kind it
  does not know, from a later revision, refuses the lease rather than read
  part of it.

## 9. Reference implementation (informational)

cloister reads, spells and compares scopes in
[`src/routes/lease-scope.ts`](../../src/routes/lease-scope.ts) (`readScope`,
`scopeOf`, `valueText`, `covers`, `meets`). Each surface states its need: the
MCP edge in [`src/routes/mcp.ts`](../../src/routes/mcp.ts) (`requestNeed`),
disclosure in [`src/routes/disclosure.ts`](../../src/routes/disclosure.ts),
the registry in [`src/routes/oci-registry.ts`](../../src/routes/oci-registry.ts),
the vault in [`src/routes/vault-proxy-route.ts`](../../src/routes/vault-proxy-route.ts)
(`vaultProxyNeed`), the token endpoint in
[`src/routes/well-known-identity.ts`](../../src/routes/well-known-identity.ts),
and a bundle token's scopes in
[`src/routes/bundle-token-verify.ts`](../../src/routes/bundle-token-verify.ts).
[`test/routes/lease-scope.test.ts`](../../test/routes/lease-scope.test.ts)
runs every vector, and each `needs` entry through the MCP edge too: a lease
whose scope is the need is admitted, and one whose scope covers no tool is
admitted where the need is a valid lease alone and refused `scope_denied`
where it is a scope.

## 10. Open questions

1. **One scope per certificate.** The `interlace-scope` extension holds one
   scope, so a workload whose requests need scopes of two kinds holds `*`, or
   two certificates. Whether the extension may hold a list, as an OAuth
   `scope` does (§5), is open.
2. **Kinds.** A kind is added by a revision of this document. Whether a
   recipient may define kinds of its own without one is open; a reader
   refuses a kind it does not know (`kind`).
