# URL canonicalization test vectors (interlace-spec 0.2.0 draft)

Test vectors for the URL canonicalization rule defined in
[`../../URL-CANONICALIZATION.md`](../../URL-CANONICALIZATION.md).

## Reading the vectors

Each file pins a single canonicalization scenario:

- **`p_signed_url`** — the URL Peer P emitted and signed.
- **`a_received_url`** — the URL Actor A's verifier sees after proxy
  rewriting (may equal `p_signed_url` for direct-deployment cases).
- **`prefix`** — A's published `url_canonicalization.prefix` from
  `.well-known/interlace/index.json`, which P takes off the URL it asks.
- **`mount`** — the prefix the requests that reach A carry, which A takes
  off. In `prefix-rotation.json`, **`previous_mount`** is the one before it.
- **`expected_path_suffix`** — the canonical path-suffix per
  `URL-CANONICALIZATION.md` §3.3 (`path-suffix` derivation).
- **`canonical_bytes_template`** — the canonical signing input string,
  shown with literal `\n` escapes for documentation.
- **`canonical_bytes_hex`** — the UTF-8 byte hex of the canonical
  signing input. Implementations MUST reach byte-equality with this
  field.
- **`canonical_bytes_sha256_hex`** — SHA-256 of the canonical bytes.
  Used by [`RECEIPTS.md`](../../RECEIPTS.md) §2.1 as the `request_hash`
  field; implementations MUST compute the same digest.
- **`verifier_outcome`** — `"accept"` if A derives P's path-suffix under
  its mount; `"accept_via_fallback"` if it does under the previous one
  alone (§3.3.8); `"reject"` with a reason code if the request's target has
  no path-suffix (§3.3.4).

`path-suffix.json` is a table of what one side derives: for a request
**`target`** and the side's **`prefix`**, the **`path_suffix`**, or `null` where
the target has none. Its **`prefixes`** are texts that a prefix may be, and
texts that it may not (§3.3.1).

[`test/spec/interlace-url-canonicalization.test.ts`](../../../../test/spec/interlace-url-canonicalization.test.ts)
runs them all.

## Fixed inputs across all vectors

| Field | Value |
|---|---|
| `ts_ms` | `1700000100000` (decimal) |
| `nonce_b64url_no_pad` | `oaKjpKWmp6ipqqusra6vsA` |

The vectors hold the bytes a lease signs, and no key or signature. How the
bytes are signed is 0.1.0's, and its
[`lease-envelope.json`](../../../0.1.0/test-vectors/lease-envelope.json)
holds it.

## File map

| File | Case |
|---|---|
| [`prefix-strip.json`](prefix-strip.json) | Primary canonicalizable case: Kong/Envoy/NGINX-style prefix stripping. |
| [`host-rewrite.json`](host-rewrite.json) | ALB-style host rewriting; path preserved. |
| [`trailing-slash.json`](trailing-slash.json) | Trailing slash normalized to no-trailing-slash. |
| [`query-reorder.json`](query-reorder.json) | Query parameters sorted bytewise lex by key. |
| [`percent-encoding-case.json`](percent-encoding-case.json) | `%2f` → `%2F` (uppercase hex). |
| [`unreserved-decoded.json`](unreserved-decoded.json) | `%41` → `A` (decode unreserved chars). |
| [`uncanonicalizable-reject.json`](uncanonicalizable-reject.json) | Path isn't beneath A's mount; verifier MUST reject. |
| [`empty-prefix.json`](empty-prefix.json) | `prefix = ""` (default, direct deployment). |
| [`root-of-route.json`](root-of-route.json) | Request path exactly equals prefix → path-suffix is `/`. |
| [`dot-segments.json`](dot-segments.json) | `./` and `../` segment resolution per RFC 3986 §5.2.4. |
| [`prefix-rotation.json`](prefix-rotation.json) | A's verifier accepts a request under its mount or the previous one during a rotation window. |
| [`prefix-replace.json`](prefix-replace.json) | The proxy writes another prefix in the published one's place. |
| [`path-suffix.json`](path-suffix.json) | What one side derives: each rule, and each target that has no path-suffix. |
