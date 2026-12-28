# interlace-spec 0.2.0 amendment: Signed Receipts (closes §13.2 non-repudiation gap)

> **Status**: Draft, revised per math-friend review 2026-05-11
> (see bead `cloister-ae713f` for the full adversarial analysis).
> **Target version**: interlace-spec 0.2.0 (breaking change from 0.1.0).
> **Tracking bead**: `cloister-ae713f`.

## 1. Background

interlace-spec/0.1.0 §13.2 claims:

> If peer P interacted with actor A and P's request was admitted (any
> HTTP 2xx from A), then P's chain MUST contain an entry. If P later
> queries and finds no such entry, that absence is cryptographic proof
> A admitted the request off-record.

This claim does not hold under standard TLS, because TLS provides no
post-session non-repudiation on application records — the symmetric
AEAD keys derived from the handshake are held by both endpoints, so
either side can synthesize transcripts post-session.

Note an asymmetry the original §13.2 framing obscured: in 0.1.0, the
**request side** is already non-repudiable. Per
[`wire/lease-envelope.md`](../0.1.0/wire/lease-envelope.md), P signs
`(method, url, ts, nonce, body)` under Ed25519 with its lease cert
(Signet-issued, chain-resolvable). Actor A can therefore prove to V
that P sent the request. The gap is purely the **response side**:
nothing in 0.1.0 binds A's response bytes to A's long-term key, so P
cannot prove to V that A returned 2xx. This amendment closes the
response-side gap so the full bidirectional §13.2 claim becomes
mathematically defensible.

The detailed adversarial argument is in
[`PROBLEM-STATEMENT-NON-REPUDIATION.md`](PROBLEM-STATEMENT-NON-REPUDIATION.md).

## 2. Specification (proposed normative text for §13.6)

(Math-friend N3 second-pass review: an earlier draft labeled this §13.5
but threat-model §13.5 is already occupied by the MCP sessionless
protocol notes from SEP-2575. Relabeled to §13.6 to avoid collision.)

### 2.1 Receipt construction

When Actor A returns an HTTP 2xx status code to Peer P in response to
an authenticated interlace request, A **MUST** include an
`Interlace-Receipt` header in the response. (Header name follows
RFC 6648; the `X-` prefix has been deprecated for over a decade and
we don't reintroduce it.)

The receipt commits to the *full* request and the consumer-visible
response surface — not just the body. Math-friend review identified
that committing to body alone leaves `content-type`, `content-encoding`,
`location`, etc. unattested, which retains repudiation latitude on
parts of the response that materially change consumer behavior.

```
# Inputs available at receipt-emission time
request_canon       := canonical bytes per wire/lease-envelope.md §3.2
                       (method LF url LF ts LF nonce_b64 LF body)
response_body_bytes := the bytes A returns as response body (empty for 204)
response_headers    := A's response header map

# Allowlisted response headers committed by the receipt (lowercase names,
# sorted bytewise lexicographic, length-prefixed canonical encoding).
# Headers not in this list are NOT attested; A can rewrite them at will.
HEADER_ALLOWLIST := [
  # Content shape
  "content-type",
  "content-encoding",
  "content-language",
  "content-length",          # tightens parser-confusion vectors
  # Caching / freshness
  "cache-control",
  "etag",                    # cache validators
  "last-modified",           # cache validators
  # Redirects + relationships
  "location",
  "link",
  # Auth-shape
  "www-authenticate",
  "retry-after",
  # CORS — affects whether a browser consumes the response at all
  "access-control-allow-origin",
  "access-control-allow-credentials",
  # OCI registry — included for the OCI tenant under cloister
  "docker-distribution-api-version",
  "docker-content-digest",
  # MCP protocol negotiation — load-bearing for MCP sessions and SEP-2575
  # version handshake. Without these, A could downgrade P from sessionless
  # to legacy or rebind a session context without the receipt detecting.
  # Per math-friend round-3 review R3-1 (HIGH).
  "mcp-session-id",
  "mcp-protocol-version",
  # CORS expose — operational, lets browser P actually read Interlace-Receipt
  "access-control-expose-headers",
]

# This list is a defined-by-the-spec set. Future extensions MUST
# extend by SEP amendment, not at deploy time. Adding a header
# at deploy time would silently change canonical receipt bytes
# across the ecosystem.

headers_canon := canonical_cbor(map_sorted({
  h: <bytes; the value of header `h` in A's response>
  for h in HEADER_ALLOWLIST
  if h in response_headers
}))

# Commitment CBOR
commitment_cbor = canonical_cbor({
  "nonce":         <bytes-16+; request nonce from P's lease envelope>,
  "request_hash":  <bytes-32; SHA-256(request_canon)>,
  "status":        <uint; HTTP status code, 200..299>,
  "body_hash":     <bytes-32; SHA-256(response_body_bytes), SHA-256("") if empty>,
  "headers_hash":  <bytes-32; SHA-256(headers_canon)>,
  "timestamp_ms":  <uint; unix milliseconds at which A signs this commitment, on A's clock>,
  "actor_fp":      <bytes-32; SHA-256 of A's master pubkey>,
  "epoch":         <uint; A's current key epoch from .well-known/interlace/index.json>,

  # Optional keys. Each appears only as stated, and no other key may appear.
  "origins_hash":  <bytes-32; SHA-256 of the canonical text of the origin set the
                    answer's content derives from (ORIGINS.md §4); present only
                    when that set is not empty>,
  "delegation":    <bytes; the UTF-8 text, never empty, of the delegation the answer
                    was made under, as the holder of A's key derived it from the
                    credential presented to it; present only when that holder derived
                    one>,
})

signature = Ed25519_Sign(A.master_sk, commitment_cbor)

receipt_envelope = canonical_cbor({
  "commitment": commitment_cbor,
  "signature":  signature,
})

Interlace-Receipt: <base64url(receipt_envelope)>
```

Where `canonical_cbor()` follows RFC 8949 §4.2 Core Deterministic
Encoding (definite-length maps + arrays, keys sorted by bytewise
lexicographic order over the serialized key, shortest length form for
integers, no NaN, no -0.0, no indefinite-length). See §3.1 for
canonicalization landmines that implementations must avoid.

Each integer a commitment of this document holds is at most 2^53 − 1. A
**MUST NOT** sign a larger one, and a verifier **MUST** reject a
commitment that holds one. CBOR writes integers up to 2^64 − 1, and past
2^53 − 1 a reader whose numbers are binary64, as JSON's commonly are
(RFC 7493 §2.2), reads two of them as one, so two verifiers could read
one receipt as signed at two times.

> **Amended 2026-12-26 (`cloister-ca2582`).** The paragraph above is new.
> The draft gave the integers no upper bound. Cloister's verifier refused
> a larger `epoch` and rounded a larger `timestamp_ms`.

The header map is the one A's response is sent with. A response §2.1
signs has a body A holds whole, and a server that sends a body of known
length writes its `Content-Length` where A has not, so A **MUST** write
it before it signs: the decimal length of `response_body_bytes`, on
every response but a 204, which carries none (RFC 9110 §8.6). A content
coding applied after A signs, by the server that sends the response or
by an intermediary, for a peer that accepts one, changes
`content-encoding`, `content-length` and the body, so a receipt is
verified over a response sent with the identity coding (§2.2.1).

> **Amended 2026-12-23 (`cloister-ca2582`).** §2.1 committed to "A's
> response header map" without saying whether it holds the length the
> response is sent with, which the server that sends it writes for a
> body of known length. A map without it is not the map P receives, so
> A now writes the length into the map it signs, and P asks for the
> identity coding (§2.2.1).

The `request_hash` makes the receipt-to-request binding cryptographic
rather than implicit. V verifying a receipt presented by P
**MUST** independently compute SHA-256(P's request_canon) and compare;
a receipt whose `request_hash` does not match the request P claims it
covers is invalid and **MUST** be rejected.

The `actor_fp` field is intentionally redundant with the
epoch-resolved pubkey verification in §2.2. It provides cross-actor
disambiguation when V holds receipts from multiple actors and bounds
the receipt's claim to a specific master identity even before pubkey
resolution.

An actor that publishes `.well-known/interlace/index.json` names itself
there by the same fingerprint: `actor.fingerprint` is `sha256:` and the
64 lowercase hexadecimal digits of these 32 bytes. A **MUST NOT** sign a
commitment that names another, so a peer that pins the fingerprint it
reads there finds it in each of A's receipts (§2.2.1 step 6). The
fingerprint names A across its key epochs (§2.7, `rotation_actor_fp`),
and the key that signs is the one A publishes for the receipt's `epoch`
(§2.3).

> **Amended 2026-12-24 (`cloister-ca2582`).** The paragraph above is new.
> §2.2.1 step 6 holds `actor_fp` to a fingerprint P pinned, and the
> draft did not say where P learns it, or that the one A's index
> publishes is the one A's receipts name.

The `timestamp_ms` field is when A signs the commitment, read from A's
clock as it signs. The request's own time is its `ts` (0.1.0 §3.1),
which `request_canon` holds and `request_hash` commits to, so a receipt
says both when P asked and when A answered. It is a signed statement's
issuance time, as JWT's `iat` is (RFC 7519 §4.1.6, "the time at which
the JWT was issued") and HTTP Message Signatures' `created` is (RFC
9421 §2.3), and it is the time §2.7 reads as when a receipt was signed.

> **Amended 2026-12-23 (`cloister-ca2582`).** `timestamp_ms` was "unix
> milliseconds at admission", and §2.2.1 step 12 held it within ±300 s
> of P's clock as the response arrived, citing a section 0.1.0 does not
> have. So a receipt for an answer that took longer than that failed
> P's check, a signer that holds a commitment's time to its own clock
> refused to sign one, and §2.1 and §2.7 disagreed on what the time
> was. It is now the time A signs, and step 12 holds it to the
> request's `ts` and to P's clock by the lease's own bound (0.1.0 §3.4
> step 2), however long the answer took.

The two optional keys are the only keys a commitment holds beyond the
eight, so it holds eight, nine or ten. `origins_hash` commits to where the
answer's content came from, by the digest of the set [ORIGINS.md](ORIGINS.md)
defines. The set itself is never in a response header, and this version
defines no surface that gives it (ORIGINS.md §9). `delegation` says on whose
behalf A answered. It is the statement of whoever holds A's key, as every key
is: notme, which holds the key for a gateway it signs for, signs a commitment
only when its `delegation` is the one notme derived from the credential
presented to it (notme-9f84e6). A verifier admits each optional key in the
form above,
and **MUST** reject a commitment that holds any other key, or either
optional key in another form. In canonical order `delegation` follows
`body_hash`, and `origins_hash` follows `headers_hash`.

> **Amended 2026-12-23 (`cloister-ca2582`).** §2.1 named the eight keys
> alone, and two implementations each admitted a ninth that the other
> refused: cloister's gateway wrote `origins_hash` and its verifier refused
> `delegation`, and notme's signer admitted `delegation` and refused
> `origins_hash`. Both are now named here, with the rule that admits no
> other.

> **Amended 2026-12-26 (`cloister-ca2582`).** The set was cloister's, defined
> by its ADR-0065, and the text above had it "disclosed under scope", which no
> surface does. ORIGINS.md now defines the set, its text and its digest.

### 2.2 Receipt verification — split by audience

The verification procedure differs for live verification (P at receive
time) and historical audit (V at audit time). Both procedures use the
same primitive cryptography but differ in their tolerance for key
rotation.

#### 2.2.1 P live verification (at response receipt)

Peer P **MUST** verify each received receipt before treating the
response as admitted:

1. Decode the base64url header value into bytes.
2. Parse as CBOR; reject if not a valid map with exactly the keys
   `{"commitment", "signature"}`.
3. Parse `commitment` as CBOR with the keys named in §2.1: the eight it
   requires, and any of its optional keys, each in the form §2.1 gives.
   Any other key ⇒ reject.
4. Verify `nonce` matches the nonce P sent in the request's lease
   envelope. (Mismatch ⇒ reject.)
5. Verify `request_hash` matches SHA-256(P's outgoing request_canon).
   (Mismatch ⇒ reject; this also catches URL-canonicalization drift —
   see §5.)
6. Verify `actor_fp` matches the fingerprint P pinned for A.
7. Verify `epoch` matches the current epoch in A's
   `.well-known/interlace/index.json` **or** the immediately previous
   epoch (tolerance window for in-flight rotation).
8. Fetch A's pubkey for the named epoch from the current CA bundle.
9. Verify `Ed25519_Verify(pubkey, commitment_cbor, signature)`.
10. Verify `body_hash` matches `SHA-256(observed_response_body_bytes)`.
11. Verify `headers_hash` matches `SHA-256(canonical headers from
    A's actual response, restricted to HEADER_ALLOWLIST)`.
12. Verify `ts − L ≤ timestamp_ms ≤ now_P + L`, where `ts` is the
    `<ts>` field of P's request_canon (0.1.0 §3.2), `now_P` is P's
    clock as the response arrives, and `L` is the lease's clock-skew
    bound, 60 000 ms (0.1.0 §3.4 step 2). A admits the request only
    with its clock within `L` of `ts`, and signs after it admits, so A
    signed no earlier than `ts − L`. That check also holds A's clock
    no more than `L` ahead of P's, and A signed before the response
    arrived, so no later than `now_P + L`. How long A took to answer
    bounds neither.
13. Verify `status` is the status code of A's response as P received
    it.

A receipt that fails any step **MUST** be rejected; P **MUST** treat
the response as if A returned 5xx (because A did not provide
non-repudiable admission).

> **Amended 2026-12-23 (`cloister-ca2582`).** Step 13 is new. A
> commitment carries the status A answered with (§2.1), and steps 1 to
> 12 compared it with nothing P received: they hold the body (step 10)
> and the allowlisted headers (step 11), and the status line is
> neither. So a receipt verified for any answer whose body and
> allowlisted headers were those A signed, whatever its status.

P **MUST** send `Accept-Encoding: identity` on each request whose
answer it verifies (RFC 9110 §12.5.3), so the response is sent as A
signed it, and reads its status, headers and body as received: a
content coding applied after A signs changes the headers and the body
that steps 10 and 11 compare.

> **Amended 2026-12-23 (`cloister-ca2582`).** The paragraph above is
> new. A peer whose client accepts a content coding by default, as
> HTTP clients commonly do, can be sent a response coded after A
> signed it, whose `content-encoding`, `content-length` and body are
> not the ones A committed to.

#### 2.2.2 V historical audit (at arbitrary later time T)

Auditor V receiving a receipt + claimed request at time T:

1. Steps 1–6 and 9–13 of §2.2.1 (skip step 7 — the current/previous
   epoch tolerance does not apply at audit time), each reading the
   claimed request where §2.2.1 reads P's: its canonical bytes for
   step 5, and their nonce and `ts` fields for steps 4 and 12; and the
   claimed response where §2.2.1 reads the one P received: its body,
   allowlisted headers and status for steps 10, 11 and 13.
   **Step 12 (audit form)** checks `ts − L ≤ timestamp_ms` alone: V
   holds no clock that saw the response arrive.
2. **Step 7 (audit form)**: resolve the pubkey for the receipt's
   `epoch` from the **archival** CA bundle (see §2.3). Audit may
   succeed against a long-retired epoch as long as the bundle still
   serves the historical pubkey.
3. Fetch A's disclosure chain $D_A$ at time T.
4. Search $D_A$ for an entry with the receipt's `nonce`.
5. If no entry is found *and* all preceding checks passed, the receipt
   is proof of off-record admission per §2.5.

Step 2 is the key change from P's procedure. It requires the CA bundle
to remain resolvable for past epochs indefinitely (§2.3); without
that, A can defeat audits by aggressive key rotation.

> **Status (2026-12-26):** cloister's command line makes steps 1 and 2
> over the log its harness shim keeps (§2.6): `cloister receipts verify`
> resolves each receipt's epoch from a saved copy of A's `index.json`,
> or takes the one key its caller names, and never the key the log holds
> (cloister ADR-0040, amended 2026-12-26). It does not fetch A's chain
> (steps 3 to 5).

### 2.3 Archival CA bundle requirement

Actor A's `.well-known/interlace/index.json` **MUST** retain entries
for all retired epochs, each marked with `status: "retired"` and the
retirement timestamp. The current-epoch entry is marked
`status: "active"`. Historical pubkeys remain resolvable by epoch
number until A's CA bundle is decommissioned entirely.

A **MAY** archive retired entries to a separate
`.well-known/interlace/archive.json` for size management, provided
`index.json` continues to enumerate at least the active and
immediately-previous epochs and the archive endpoint is referenced
from `index.json`.

A **MUST** retain retired CA-bundle entries until the operator's
published decommission timeline (declared in `index.json` under
`ca_decommission_after`) elapses; absent a published timeline, A
**MUST** retain entries indefinitely. The previous draft's "SHOULD
retain for 7 years" was per-RFC-2119 permissibly waivable, which
made retention operator-discretionary — incompatible with §13.2 being
a load-bearing soundness property (math-friend second-pass review).
Operators wanting a shorter retention horizon publish their
`ca_decommission_after` so V can plan its receipt-retention policy
accordingly.

**Lost-bundle recovery defense.** If A's CA bundle is lost (operator
data-loss event), receipts signed under retired epochs become
unverifiable through A's authoritative bundle. To preserve audit
soundness against this:

1. A **SHOULD** publish each per-epoch master pubkey to an
   independent anchor at minting time — Sigstore root, Certificate
   Transparency log, IPFS, or any append-only registry V can
   independently resolve. The anchor reference goes into the
   CA bundle entry as `external_anchor_uri`.
2. V **SHOULD** archive snapshots of A's CA bundle at receipt-witness
   time, so V can verify receipts against its own snapshot even if
   A's bundle is later lost.

These defenses are SHOULDs (not MUSTs) because the spec cannot
mandate behavior of independent anchors or V-side storage. But
operators planning long-horizon audit should treat them as
deployment requirements.

### 2.4 Streaming / SSE responses

> **Status (2026-12-23):** no actor implements this subsection.
> Cloister's edge answers each request with one body, which §2.1 signs
> whole, and writes no stream (cloister ADR-0015, amended 2026-12-23).
> An actor that streams implements it with its stream, and two points
> are open before one does: which bytes of an event are its
> `event_data` (its data lines, as HTML's "Interpreting an event
> stream" reads them, is the reading "Only event-block data lines are
> chained" points to), and a `close_status` for a stream whose source
> failed before it ended, which none of the three values below names.

Cloister's MCP face uses Streamable HTTP (`text/event-stream`)
responses. Math-friend review identified that deferring SSE receipt
construction means the receipt mechanism does not cover the substrate's
primary surface. This subsection makes SSE handling normative.

For a streaming response, A constructs a **stream commitment chain**:

```
# At stream open: A signs an initial commitment to the stream identity.
stream_open_commitment = canonical_cbor({
  "nonce":         <bytes; from request envelope>,
  "request_hash":  <bytes-32; SHA-256(request_canon)>,
  "status":        200,
  "stream_mode":   "sse" | "ndjson",
  "stream_id":     <bytes-16; A's per-stream random identifier>,
  "timestamp_ms":  <uint; unix milliseconds at which A signs this commitment>,
  "actor_fp":      <bytes-32>,
  "epoch":         <uint>,
})

stream_open_sig = Ed25519_Sign(A.master_sk, stream_open_commitment)

Interlace-Receipt: <base64url(canonical_cbor({
  "kind":       "stream-open",
  "commitment": stream_open_commitment,
  "signature":  stream_open_sig,
}))>

# For each SSE event A emits, A also emits an event hash anchored to the
# previous link.
#
# SSE comments (lines starting with `:` per the SSE spec — used for
# keepalives) are NOT events and MUST NOT be included in the hash chain.
# Only event-block data lines are chained.
event_hash[n] = SHA-256(canonical_cbor({
  "prev":       <bytes-32; event_hash[n-1], or open_commitment_hash if n=0>,
  "event_data": <bytes; the event payload bytes>,
  "seq":        <uint; n>,
}))

# Where open_commitment_hash is the SHA-256 of the canonical CBOR
# encoding of the open commitment. Math-friend round-3 review R3-2
# (MEDIUM): the hash input is the canonical-CBOR bytes of the
# commitment object, NOT the signed envelope and NOT the signature.
# Implementations MUST hash the same bytes that go through
# Ed25519_Sign in `stream_open_sig`. Test vectors (§7) exercise
# this distinction.
open_commitment_hash = SHA-256(canonical_cbor(stream_open_commitment))

# At stream close, A signs the final commitment, cryptographically
# pairing close to open via `open_commitment_hash`. This closes
# math-friend N1 (HIGH, second-pass review): without binding the close
# to the open by hash, an actor who signs both can swap close
# commitments between streams that share a stream_id — A retains
# repudiation latitude over which open a given close belongs to.
stream_close_commitment = canonical_cbor({
  "stream_id":            <bytes-16; matches stream_open>,
  "open_commitment_hash": <bytes-32; SHA-256(stream_open_commitment)>,
  "tip_hash":             <bytes-32; event_hash[last], or open_commitment_hash if event_count=0>,
  "event_count":          <uint; n+1>,
  "close_status":         "ok" | "client-disconnect" | "server-shutdown",
  "timestamp_ms":         <uint; unix milliseconds at which A signs this commitment>,
})

# Empty-stream edge case: when event_count = 0 (stream opened and
# immediately closed with no events), tip_hash equals open_commitment_hash
# by definition. The chain has a single node (the open) and the close
# closes over it.
#
# `seq` in event_hash is not strictly security-load-bearing — `prev`
# already forces ordering under SHA-256 collision-resistance — but is
# useful for sparse-archive chain reconstruction and is normatively
# required for unambiguous reproduction across implementations.

stream_close_sig = Ed25519_Sign(A.master_sk, stream_close_commitment)

# A emits this as a final SSE event before stream close:
event: interlace-stream-close
data: <base64url(canonical_cbor({
  "commitment": stream_close_commitment,
  "signature":  stream_close_sig,
}))>
```

P verifying a stream **MUST** maintain a rolling event_hash as events
arrive, and **MUST** verify the close commitment's `tip_hash` matches
its own computed rolling hash before treating the stream as
non-repudiably admitted. A mid-stream tip-hash mismatch (P's rolling
hash diverges from what A would later sign) indicates A dropped or
tampered with events; P **MUST** treat this as a chain break.

V auditing a stream **MUST** be presented with the stream-open
commitment, the stream-close commitment, and the full event chain. V
verifies both signatures, walks the event chain from `prev` of the
first event to `tip_hash` of the close, and confirms the chain
matches.

The open + close pair is mandatory; per-event signatures are NOT
required (each event's place in the chain is established by the
cryptographic linkage, not by a per-event signature). This keeps the
per-event overhead at one SHA-256 hash chain step rather than a full
Ed25519 sign.

### 2.5 Audit invariant (revised §13.2)

> If peer P holds a valid receipt `receipt(r, resp)` — i.e., a
> signature under A's master key over the canonical commitment to
> request r and the response P observed, satisfying all checks in
> §2.2.1 (P live) or §2.2.2 (V audit) — and A's disclosure chain $D_A$
> at any subsequent time T contains no entry for `nonce(r)`, then with
> overwhelming probability (under EUF-CMA security of Ed25519) A
> admitted r off-record.
>
> For streaming responses, the streams's open commitment is the
> non-repudiable admission; the close commitment plus event chain
> establishes the response content.
>
> A stream that ends WITHOUT a close commitment (e.g., TCP RST,
> server crash, transport drop) does NOT establish non-repudiable
> end-of-stream. P holding only an open commitment cannot file a
> chain-absence complaint about events that were never sealed.
> The absence of a close commitment is itself the signal that
> admission was not completed; this is distinct from a §13.2
> "silence is evidence" claim.
>
> A close commitment with `close_status = "client-disconnect"` is
> semantically downgraded: A's word about why the stream ended is
> not non-repudiable (P signing a matching close-ack would close
> this, see §11.4). For audit purposes, `client-disconnect` chains
> are evidence A processed up through `tip_hash`, but not evidence
> A would have stopped there absent the disconnect claim.

### 2.6 Mandatory emission

> **Status (2026-12-26):** cloister signs each 2xx answer of every route
> that admits a request by a lease, when a signer is configured: `/mcp`,
> the disclosure endpoint's pages, the OCI registry's writes, and the
> tokens its identity bridge issues (`POST /oauth/token`) (cloister
> ADR-0007, amended 2026-12-23). It signs no other answer, no answer to a
> request it admits with the lease gate off, and no constant-time 404.
> Its credential-isolation proxy verifies a lease and signs none of its
> answers yet: it streams the upstream's answer back as it arrives
> (credential-isolation/v1, `proxy-envelope.md`), which a receipt over
> the body (§2.1) cannot ride in its headers, and credential-isolation/v1
> names the same header as the audit receipt of its own committed fields
> (`receipt-commitment.md`), leaving its encoding and signature
> unspecified. No actor publishes the read-receipt log below yet: what
> it holds is open (§11, question 8). Cloister's harness shim, a peer of
> its gateway for the client behind it, treats a 2xx answer on `/mcp`, or
> to a write to the OCI registry, without a valid receipt as failed
> (§8.3), keeps each valid one, in the file it is named, with what V's
> audit checks it against before it relays the answer, and relays the
> credential-isolation proxy's answers unchecked (cloister ADR-0040,
> amended 2026-12-23, 2026-12-24 and 2026-12-26). `cloister receipts
> verify` checks that file (§2.2.2).

A's implementation **MUST** emit a valid receipt on every 2xx
authenticated response. Failure to emit (no header, malformed header,
invalid signature, missing required commitment fields, ...) is itself
a spec violation and P **MUST** treat the response as failed.

A **MAY** omit receipts on 4xx/5xx responses (admission did not occur,
nothing to commit to).

A **MAY** omit receipts on unauthenticated endpoints (e.g., `/health`,
`/.well-known/interlace/index.json`, `/.well-known/mcp-registry/*`) —
those operations are public and non-stateful; the §13.2 invariant does
not apply.

A **MUST NOT** owe a receipt for a constant-time 404 emitted under
§9.4 (disclosure-endpoint error-collapse pattern). The 404 is not an
admission; P expecting 2xx and receiving 404 has no §13.2 grievance
against the actor — only an out-of-band debugging concern. This
closes math-friend N5 (LOW, second-pass review).

Authenticated reads (e.g., authenticated `GET /interlace/peers/<fp>`)
**MUST** still emit receipts — V auditing such reads relies on the
same chain-completeness property.

**Authenticated-read chain-recursion carve-out.** Per ADR-0012, $D_A$
chain entries are written only for state-boundary writes (the §13.4
audit pattern). An authenticated *read* emits a receipt but does
NOT advance the chain. V auditing therefore evaluates read-receipts
against the read-receipt log (a parallel structure), not against
the state-write chain. This prevents the audit-of-audit recursion
math-friend N2 (MEDIUM, second-pass review) flagged: V reading the
disclosure endpoint receives a receipt and no chain entry is owed,
so no second-order chain expansion occurs.

The read-receipt log is published alongside the state-write chain
in `.well-known/interlace/read-receipts/` (separate namespace; same
batch / per-request mode capability as the main chain). This draft
names the log's place and no more: what an entry holds, which of A's
answers are reads, how the log is paged, and who may read which entries
are open (§11, question 8). A read's receipt is kept, as any receipt
is, by the peer it is sent to (§2.5).

**V's audit of the read-receipt log itself terminates at V's discretion.**
Math-friend round-3 review correctly observed that V fetching
`/.well-known/interlace/read-receipts/` is itself an authenticated read,
which produces a receipt, which lands in the read-receipt log, which V
could re-audit — bounded only by V's audit-depth policy. Chain-
completeness invariants apply to **state-write chains only** (the
§13.6 audit pattern). Read-receipt logs serve V's transparency
needs; their auditing is not part of §13.2's soundness claim. V
SHOULD audit the read-receipt log to depth 1 (verify receipts for
its own state-write-chain reads); deeper audit is operator-discretionary.

### 2.7 Master-key live-compromise notice

If A's master signing key for an epoch leaks while still active, every
receipt under that epoch becomes retroactively forgeable by anyone
holding the leaked key. Soundness of §13.2 then collapses for the
affected epoch's receipts unless V can distinguish pre-leak from
post-leak signatures.

A **MUST** publish a `compromise_notice` for each affected epoch, in the
epoch's own entry of `.well-known/interlace/index.json`, immediately upon
discovery, signed by the **next-epoch** master key (rotation precedes
notice — see "bootstrap" below). Every entry holds the field, `null`
where the epoch has no notice, so an index that says nothing of an
epoch's key is not read as one that says the key is sound:

```
compromise_notice_cbor = canonical_cbor({
  "compromised_epoch":  <uint N; the leaked epoch>,
  "compromised_at_ms":  <uint T; earliest known compromise timestamp>,
  "prev_pubkey_fp":     <bytes-32; SHA-256 of sk_N's pubkey>,
  "rotation_actor_fp":  <bytes-32; A's stable cross-rotation master fp>,
  "notice_at_ms":       <uint; when this notice was published>,
})

compromise_notice_sig = Ed25519_Sign(sk_{N+1}, compromise_notice_cbor)

# Published in epoch N's entry of index.json:
{
  ...existing fields...
  "epochs": [
    {
      "epoch": N,
      ...the entry's other fields...
      "compromise_notice": base64url(canonical_cbor({
        "commitment": <the map whose encoding compromise_notice_cbor is>,
        "signature":  compromise_notice_sig,
      }))
    },
    ...
  ]
}
```

> **Amended 2026-12-26 (`cloister-ca2582`).** The notice was published in
> an array of its own, `compromise_notices`, which no implementation
> wrote: cloister's index has the field above in each epoch's entry. The
> check below was placed in a step 9 that §2.2.2 does not have.

**Bootstrap.** A discovering compromise of `sk_N` MUST rotate keys
FIRST (mint `sk_{N+1}`), THEN sign the notice with `sk_{N+1}`. The
adversary holding compromised `sk_N` cannot suppress the notice because
`sk_{N+1}` is fresh post-rotation and the adversary doesn't have it.

**Cascade.** If `sk_{N+1}` is also leaked, sign with `sk_{N+2}`, and
so on. In the limit, this requires at least one uncompromised key
in the rotation chain — the standard PKI key-compromise recovery story
(CRL signed by the current CA).

**Cross-anchoring.** A SHOULD also publish the compromise notice to
its external anchor (per §2.3 lost-bundle recovery), so an adversary
controlling A's bundle cannot suppress it by taking down `index.json`.

**V semantics.** V verifying a receipt under epoch N **MUST** check
for a compromise notice for that epoch, as it resolves the epoch's key
(§2.2.2 step 2):

- No notice exists → receipt remains trusted (EUF-CMA holds for all
  signatures under sk_N).
- Notice exists AND `commitment.timestamp_ms < compromised_at_ms` →
  receipt remains trusted (signed before the leak; adversary couldn't
  have forged it pre-leak).
- Notice exists AND `commitment.timestamp_ms >= compromised_at_ms` →
  receipt is **untrustworthy**; V MUST NOT use it as proof of
  admission or proof of off-record admission. The chain-completeness
  property is undefined for the affected window.

**Trust shift.** V's notion of "valid receipt" becomes:
```
valid signature
  AND epoch resolvable in archival bundle
  AND (no compromise notice for epoch)
       OR (commitment.timestamp_ms < compromise_notice.compromised_at_ms)
```

(Per math-friend round-3 review, deferred from round-2 §11 Q4 to this
normative section.)

> **Status (2026-12-26):** `cloister receipts verify` (§2.2.2) vouches for
> no receipt under an epoch whose entry holds a notice, whenever it was
> signed, and refuses an index whose entry does not hold the field. It
> does not verify the notice.

## 3. Receipt format details

### 3.1 CBOR canonicalization landmines

RFC 8949 §4.2 Core Deterministic Encoding gives byte-stable encoding
**only if** implementations are strict. The following edge cases are
known to break signature-stable encoding across conformant encoders;
test vectors (§7) **MUST** exercise each:

- **Integer key vs text key ordering**. RFC 8949 says sort by bytewise
  lexicographic over the serialized key. `5` (uint, 1 byte) sorts
  before `"5"` (text, 2 bytes), which differs from JSON-style
  alphabetic-then-numeric ordering. Schemas in this spec use only
  text keys to avoid this; future extensions adding integer keys
  must take care.

- **Byte-string vs text-string of the same content**. Major type 2
  (bytes) vs major type 3 (text) are distinct CBOR types. A JSON-style
  encoder that confuses them produces different bytes. All
  hash/signature/nonce fields in this spec are byte strings; all enum
  labels and field names are text strings. Implementations **MUST**
  use the correct major type.

- **Integer canonicalization at boundaries**. uint 0 must be encoded
  as a single 0-byte major-type-0 (1-byte total); 1-byte
  representations of larger values must use the shortest form. RFC
  8949 §4.2.1 is the authoritative reference.

- **Empty container encoding**. Definite-length empty maps and arrays
  have a canonical 1-byte encoding (`0xA0` or `0x80`); indefinite-length
  forms are forbidden under §4.2.

- **Definite-length forms only**. Restated normatively here (the rule
  appears in §2.1 too but belongs in the landmines list): indefinite-
  length encoding for any map, array, byte string, or text string
  **MUST NOT** appear in canonical receipt bytes. CBOR allows
  indefinite-length encodings; canonical form forbids them.

- **Map keys MUST be text strings only**. All schemas in this spec
  use text-string keys. Integer-keyed maps are forbidden in canonical
  receipt bytes even though RFC 8949 allows them — they introduce
  sort-order ambiguity (text "5" vs uint 5) and decoder-confusion
  surface. Implementations using integer keys for "efficiency" would
  break cross-implementation byte-equality.

- **Floats and NaN are forbidden**. RFC 8949 §4.2.2 specifies that
  canonical encoders MUST emit floats in the shortest form, but
  canonical receipt schemas in this spec contain **no float fields**
  at all. An implementer adding floats (e.g., a future latency
  field) would hit this landmine; the recommended approach is to
  always use uint milliseconds rather than float seconds.

- **CBOR tags are forbidden**. RFC 8949 §3.4 (major type 6) provides
  semantic tagging — none used in this spec. Implementations
  **MUST NOT** emit tagged values; decoders **MUST** reject them.

- **Byte-string values for header values**. §2.1 `headers_hash`
  encodes header values as byte strings (CBOR major type 2), not
  text strings (major type 3). This is the canonical choice because
  HTTP header values are byte sequences per RFC 9110 §5.5 (not
  guaranteed UTF-8); some headers (e.g., `WWW-Authenticate` with
  binary parameters) require byte semantics. Implementations
  **MUST** encode header values as major type 2.

- **No NFC normalization**. Field names and enum labels are ASCII-
  only. Strings within values are passed through unchanged (no
  Unicode normalization, no case folding). An implementer applying
  NFC to receipt content would break byte-equality.

### 3.2 Header naming

The receipt rides on the `Interlace-Receipt` HTTP header. No `X-`
prefix per RFC 6648.

### 3.3 Size cost

Receipt envelope is ~200 bytes raw with the expanded schema; ~270
bytes base64url. Acceptable header overhead. For streaming responses,
the close commitment is ~150 bytes; per-event chain steps are 32
bytes inline.

## 4. Performance

Per-request signing cost: Ed25519 sign is ~50µs on M1. At 1000 QPS
that's 5% of one CPU; at 10000 QPS, 50%. For deployments where
per-request signing is too expensive, see §6 (Merkle-batched receipts)
as a normative-optional alternative.

Verification cost: Ed25519 verify is ~100µs. Hash chain walk for SSE
is O(events) but each step is sub-microsecond.

## 5. Interaction with URL canonicalization (`cloister-aecd26`)

The `request_hash` field is computed by P over P's outgoing
`request_canon`. The byte source for `request_canon` is the canonical
signing input defined in
[`URL-CANONICALIZATION.md`](URL-CANONICALIZATION.md) §3.2 — the
**normative source** for this spec. Receipts do not redefine the
canonical bytes; they consume URL-CANONICALIZATION.md's definition
verbatim:

```
request_canon  := UTF-8(method LF path-suffix LF ts LF nonce_b64 LF body)
                  per URL-CANONICALIZATION.md §3.2
request_hash   := SHA-256(request_canon)
```

The earlier draft of this section referenced "the URL P signed
(pre-rewrite)" plus an `X-Forwarded-Uri`-style reconstruction at A's
side. That framing is **superseded** by Option 5 in
URL-CANONICALIZATION.md: host, scheme, and the operator-declared
prefix are never part of the signature in the first place, so there
is no "original URL" to reconstruct. The path-suffix is signed; P
derives it from the request target it sends and A from the one it
receives, each beneath its own prefix (URL-CANONICALIZATION.md §3.3).

**Un-canonicalizable-reject contract.** When an incoming request has
no path-suffix (its path is not beneath A's mount, or its request target
is not one RFC 3986 admits — see URL-CANONICALIZATION.md §3.3.2 and
§3.3.4), A **MUST** reject at the lease layer with `bad_request_sig`.
**No receipt is emitted** — admission did not occur, so there is nothing
to commit to. Per §2.6 (receipts are owed only on 2xx authenticated responses)
and §13.2 (chain entries are owed only on admitted requests), P
holding no receipt for an un-canonicalizable request has no §13.2
grievance against A.

**Cross-spec invariant.** Receipts inherit URL-CANONICALIZATION.md's
canonicalization invariants: P and A reach byte-identical
`request_canon` (and therefore byte-identical `request_hash`) for any
canonicalizable request, under Option 5's path-suffix derivation. V
recomputing `request_hash` at audit time (§2.2.2 step 5) uses the
same canonical bytes that verified P's lease signature; a divergence
between the two specs' definitions would render the 0.2.0 spec
internally inconsistent. URL-CANONICALIZATION.md §6 locks this
invariant: any future amendment that changes the canonical bytes
MUST update both documents in the same SEP.

**Conformance check.** Test vectors in
[`test-vectors/url-canonicalization/`](test-vectors/url-canonicalization/)
pin `receipts_request_hash_hex == canonical_bytes_sha256_hex` as a
cross-spec conformance assertion — a conforming receipts
implementation that consumes the canonical bytes from a conforming
URL-canonicalization implementation MUST reach the same
`request_hash` value byte-for-byte.

## 6. Merkle-batched receipts (normative-optional)

Per-request signing scales to ~10k QPS per worker. For deployments
operating above that — and for audit-time consistency guarantees
beyond per-receipt — Merkle-batched receipts are an
**optional-but-normative** alternative. Math-friend review identified
that per-request and batched modes are not strictly comparable; they
trade detection latency for cross-receipt consistency. Both ship.

| Axis | Per-request (§2) | Merkle-batched (§6) |
|---|---|---|
| Detection latency | immediate | up to Δ (batch interval) |
| Audit cost per receipt | 1 Ed25519 verify | 1 verify + log(N) Merkle steps |
| Cross-receipt consistency | none | Merkle-consistency proofs (CT-style log integrity) |
| Schema complexity | smaller | larger (Merkle proof envelope) |
| Signing rate cost | N × 0.05ms | 1 × 0.05ms + tree ops |
| Failure mode if A drops | P sees missing receipt | P sees missing inclusion proof at batch close |

### 6.1 Construction

A maintains an in-memory Merkle tree of unsigned commitments. Every
Δ seconds (operator-configurable; default 60s), A signs the root:

```
root_commitment = canonical_cbor({
  "merkle_root":  <bytes-32; root hash>,
  "epoch":        <uint>,
  "actor_fp":     <bytes-32>,
  "batch_id":     <bytes-16; A's per-batch identifier>,
  "leaf_count":   <uint>,
  "timestamp_ms": <uint>,
  "prev_batch":   <bytes-32; SHA-256(canonical_cbor({"commitment": prev_root_commitment, "signature": prev_root_sig}))>,
})

# For the very first batch in a deployment (no predecessor):
prev_batch (genesis) = SHA-256("interlace-spec/0.2.0 genesis batch")
                     = 32 specific bytes pinned in test vectors
```

(Math-friend N4 second-pass review: an earlier draft of this field
specified Ed25519 *signature* bytes (64 bytes) but typed them as
`bytes-32`. Corrected to SHA-256 of the canonical CBOR encoding of
the full signed envelope `{commitment, signature}`, matching CT-style
log integrity convention.

Math-friend R3-2 + R3-3 round-three review: byte-source disambiguation
made explicit — hash input is the canonical CBOR of the
`{commitment, signature}` envelope, not just the signature or just
the commitment alone. Genesis-batch sentinel pinned via test vector.)

The `prev_batch` field chains batches together, providing CT-style log
consistency: V can verify A maintains a single consistent view of the
log across time, not divergent views to different verifiers.

Each receipt arrives as an **inclusion proof** rather than a full
signature:

```
Interlace-Receipt-Inclusion: <base64url(canonical_cbor({
  "kind":       "inclusion",
  "leaf":       <commitment_cbor per §2.1>,
  "path":       <array of sibling hashes from leaf to root>,
  "batch_id":   <bytes-16; matches root>,
  "leaf_index": <uint>,
}))>
```

P retains the inclusion proof plus the root commitment for the batch
that includes the leaf.

### 6.2 Batch publication

A **MUST** publish each signed `root_commitment` to its disclosure
endpoint within Δ + 1 second of batch close. V can fetch the full
sequence of batch roots from the disclosure endpoint and verify
consistency.

### 6.3 Capability negotiation

P and A negotiate receipt mode during connection. A's
`.well-known/interlace/index.json` declares supported modes:

```jsonc
{
  "receipt_modes": ["per-request", "merkle-batched"],
  "merkle_batch_interval_ms": 60000  // only if "merkle-batched" supported
}
```

P chooses based on its requirements (per-request for low-detection-
latency, batched for high-throughput-with-consistency).

## 7. Test vectors

The following test vectors are required in
`interlace-spec/0.2.0-draft/test-vectors/`. Each implementation **MUST**
reproduce them byte-equal.

> **Path corrected 2026-08-03 (`cloister-9d0960`).** This clause previously
> named `interlace-spec/0.2.0/`, a directory that does not exist — the draft
> lives at `0.2.0-draft/`. A normative MUST pointing at a nonexistent path is
> a requirement no implementation can satisfy or verify, and nothing caught it
> because `lint:spec-citation` polices cloister's citations INTO
> ley-line-open's specs, not citations into the spec cloister itself
> publishes.

1. `receipt-canonical-bytes.json` — given fixed inputs (nonce, request_hash,
   status, body_hash, headers_hash, timestamp_ms, actor_fp, epoch, and
   §2.1's optional keys, each alone and both together), assert the
   canonical CBOR bytes are exactly the expected sequence. Includes the
   CBOR-canonicalization landmines from §3.1:
   - `timestamp_ms` near uint8/uint16/uint32 boundaries.
   - body_hash with high-bit-set first byte (tests byte-string encoding).
   - empty headers_hash (tests empty-map encoding).
   - the optional keys where canonical order puts them, each left out
     when absent.
2. `receipt-signature.json` — given a fixed test keypair, assert the
   Ed25519 signature over the canonical bytes is exactly the expected
   value.
3. `receipt-base64url-header.json` — base64url round-trip stability.
4. `receipt-rejection-cases.json` — receipts that **MUST** be rejected,
   each with an expected rejection reason: wrong actor_fp, wrong epoch
   (live vs audit modes), expired timestamp, wrong nonce, wrong
   request_hash, wrong body_hash, wrong headers_hash, invalid signature.
5. `receipt-streaming-chain.json` — a synthetic SSE stream with N events,
   the rolling event_hash sequence, the stream-open and stream-close
   commitments, both signatures. Implementations must reach byte-equal
   chain state.
6. `receipt-merkle-inclusion.json` — a synthetic batch with N leaves,
   sample inclusion proofs for leaves at positions 0, N/2, N-1.
7. `receipt-archive-resolution.json` — sample CA bundle with retired
   epochs; verification against a retired epoch must succeed.

## 8. Migration from 0.1.0

This is a **breaking change** in mandatory receipt emission. The
honest framing of the migration: until peers enforce receipts (Phase 2
below), the §13.2 property does not hold — emission alone is not
enough.

### 8.1 Phase 0 — 0.1.0 (current state)

No receipts. §13.2 holds only under honest-actor-at-admission
assumption. README.md load-bearing claims table reflects this honestly.

### 8.2 Phase 1 — 0.2.0 emit-but-don't-enforce

All actors emit receipts. Peers may ignore the header or verify
opportunistically. **The §13.2 property is NOT load-bearing in this
phase** — an actor that selectively drops receipts on some requests
can still admit off-record without P noticing.

This phase exists only to allow operators to deploy actor updates
ahead of peer updates. Operators that control both sides of every
deployment SHOULD skip this phase entirely and go directly to Phase 2.

### 8.3 Phase 2 — 0.2.0 enforce-on-peer

Peers reject any 2xx without a valid receipt as a failed request. The
§13.2 property becomes load-bearing because selective drop becomes a
detected failure rather than a silent admission.

Each cluster operator chooses when to flip its peers from Phase 1 to
Phase 2 based on its actor-update completion. The spec does not
mandate a global cutover date.

## 9. Cloister-side implementation plan

(Informative — for tracking, not normative.)

1. Each authenticated call advances the peer's lease-counter chain
   (`TrustStore.verifyLeaseAndAdvanceChain`), and a `bead_create`
   records its attestation (`TrustStore.applyAttestation`). A route
   that signs its answers (§2.6's status says which) answers through
   `receiptedAnswer` (`src/routes/receipt-emitter.ts`), which signs each
   2xx answer a lease admitted.
2. The receipt signature uses the same master-key-via-NOTME-binding
   that already mints leases. No new key infrastructure. A gateway
   that signs with a key of its own records the key at the receipt's
   epoch before it signs, once, in TrustStore, and the discovery index
   and `GET /interlace/ca-bundle[/<epoch>]` serve it there (§2.2.1
   steps 7–8, §2.3; cloister ADR-0007, amended 2026-12-24).
3. A receipt is kept by the peer it is sent to (§2.5). Cloister's
   gateway signs receipts and is sent none: its requests to an
   upstream carry no lease. The `peer_receipts` table planned here is
   retired: TrustStore drops it when it holds no row and keeps one
   that holds a row (cloister ADR-0007, amended 2026-12-23). The
   harness shim, which signs a harness's requests, is sent the
   gateway's receipts on `/mcp`: it verifies each (§2.2.1) against
   the key, epoch and fingerprint it is given, refuses a 2xx without a
   valid one (§8.3), keeps each valid one, in the file it is named, with
   the request's canonical bytes and the answer's status, committed
   headers and body, which V's audit takes (§2.2.2), and then relays a
   verified answer with its receipt (cloister ADR-0040, amended
   2026-12-23 and 2026-12-24). `cloister receipts verify` makes the
   audit's steps 1 and 2 over that file (amended 2026-12-26).
4. Stream commitments are not implemented: the edge answers each
   request with one body and writes no stream (§2.4's status; cloister
   ADR-0015, amended 2026-12-23).
5. Disclosure endpoint extends to expose published receipt-batch
   roots (for §6) and the archival CA-bundle entries (for §2.3).
6. README load-bearing claims table is updated when Phase 2 cutover
   completes for the deployment.

Filed as follow-up bead to `cloister-ae713f` after this spec text is
ratified.

## 10. Resolved questions (from math-friend review)

The following questions raised during review have been resolved in
this revision:

- **Should response headers be in the commitment?** Yes — `headers_hash`
  over a defined allowlist (§2.1). Listed in critical 1 of the review.
- **Receipt-to-request binding cryptographic, not implicit.** Yes —
  `request_hash` over the existing lease-envelope canonical bytes (§2.1).
  Listed in critical 2.
- **SSE / streaming response semantics.** Resolved normatively as
  open + chain + close construction (§2.4). Listed in critical 3.
- **Key rotation for historical audit.** Archival CA bundle requirement
  (§2.3). Listed in critical 4.
- **CBOR canonicalization edge cases.** Test vectors required to
  exercise them (§3.1, §7). Listed in important 5.
- **Per-request vs Merkle-batched.** Both normative; §2 mandatory,
  §6 optional (§6). Listed in important 6.
- **Phase 1 migration semantics.** §13.2 not load-bearing in Phase 1
  (§8.2). Listed in important 7.
- **Header naming.** `Interlace-Receipt`, no `X-` prefix (§3.2). From
  the review's minor items.
- **Receipt-replay clarification.** Not a capability (§2.5 footnote).
  From the review's minor items.

**Resolved in second-pass review (math-friend 2026-05-11 round 2):**

- **N1 (HIGH) — `stream_close` not bound to `stream_open`.** Added
  `open_commitment_hash` to the close commitment (§2.4). Close is
  now cryptographically paired to open.
- **N2 (MEDIUM) — Authenticated-read chain recursion.** Added carve-
  out (§2.6): authenticated reads emit receipts but do NOT advance
  the state-write chain; read-receipts live in a parallel log.
- **N3 (MEDIUM) — Threat-model section collision.** Relabeled the
  receipt section to threat-model §13.6 (§13.5 is MCP-sessionless
  from SEP-2575).
- **N4 (MEDIUM) — `prev_batch` field type.** Corrected from
  `<bytes-32; signature ...>` (impossible — Ed25519 sigs are 64 B)
  to `<bytes-32; SHA-256 of the previous signed envelope>` (§6.1).
  Hash-chain-over-signed-material matches CT-style log integrity.
- **N5 (LOW) — Receipt obligation on constant-time 404.** Added §2.6
  carve-out: no receipt owed on §9.4 constant-time 404s; P expecting
  2xx and receiving 404 has no §13.2 grievance.
- **Empty-stream `tip_hash` base case.** Defined explicitly (§2.4):
  when `event_count = 0`, `tip_hash = open_commitment_hash`.
- **TCP-RST mid-stream semantics.** Documented (§2.5): absence of
  close commitment is NOT a §13.2 chain-absence claim; the open
  alone does not establish non-repudiable end-of-stream.
- **`close_status = "client-disconnect"` downgrade.** Documented
  (§2.5): A's word about why the stream ended is not non-repudiable
  end-of-stream; P-side close-ack (deferred §11.4 below) would
  close this gap.
- **Header allowlist expansion.** Added etag, last-modified,
  content-length, access-control-* (CORS), docker-distribution-api-
  version, docker-content-digest (OCI). List is now defined-by-spec;
  extensions require SEP amendment, not deploy-time changes (§2.1).
- **CBOR landmines completeness.** Added: definite-length restatement,
  map-keys-must-be-text-only, no-floats-no-NaN, no-tags, header-value
  major-type-2 (bytes), no-NFC (§3.1).
- **Retention SHOULD → MUST.** Tightened §2.3: retention is now MUST
  until published `ca_decommission_after`; SHOULD was too weak for a
  soundness property.
- **Lost-bundle recovery defenses.** Added §2.3 paragraph on external
  anchors + V-side bundle snapshotting (both SHOULDs — spec can't
  mandate independent-anchor behavior).
- **`seq` field rationale.** Documented (§2.4): not security-load-
  bearing under `prev` collision-resistance; required for sparse-
  archive chain reconstruction.

**Resolved in third-pass review (math-friend 2026-05-11 round 3):**

- **R3-1 (HIGH) — MCP-protocol header coverage gap.** Added
  `mcp-session-id`, `mcp-protocol-version`, `access-control-expose-headers`
  to HEADER_ALLOWLIST (§2.1). Without these, A could rebind sessions or
  downgrade the SEP-2575 protocol version without the receipt detecting.
- **R3-2 (MEDIUM) — Hash-input byte-source ambiguity.** Both
  `open_commitment_hash` (§2.4) and `prev_batch` (§6.1) now explicitly
  hash `canonical_cbor(...)` of named structures. Distinguishes commitment
  vs envelope vs signature unambiguously.
- **R3-3 (LOW) — Genesis-batch `prev_batch` undefined.** Defined as
  `SHA-256("interlace-spec/0.2.0 genesis batch")`; specific 32 bytes
  pinned in test vectors (§7).
- **N2 caveat (round-2 closure refinement) — Read-receipt-log audit
  recursion.** Added normative termination clause (§2.6): V audits
  to depth 1 by default; deeper audit is operator-discretionary;
  chain-completeness applies to state-write chains only.
- **Q4 (round-2 deferred) — Master-key live-compromise notice.** Full
  design landed as §2.7. Next-epoch key signs a `compromise_notice`;
  V's verification procedure adds a timestamp check against
  `compromised_at_ms` before trusting receipts.
- **URL-canonicalization cross-spec invariant (round-2/round-3
  follow-up).** §5 now defers to `URL-CANONICALIZATION.md` §3.2 as
  the normative source for `request_canon`'s bytes; the
  `X-Forwarded-Uri`-style reconstruction framing is dropped. Test
  vectors in `test-vectors/url-canonicalization/` pin
  `receipts_request_hash_hex == canonical_bytes_sha256_hex` as the
  cross-spec conformance check, ensuring P, A, and V compute
  byte-identical `request_hash` values under Option 5's path-suffix
  canonicalization. Tracking bead `cloister-770464`.

## 11. Open questions for further review

Math-friend's first-pass review surfaced these, still open:

1. **`actor_fp` redundancy** — kept in the commitment as cross-actor
   disambiguator. Drop to save 32 bytes per receipt? Trade-off
   undecided.
2. **COSE_Sign1 envelope vs custom envelope** — RFC 9052 provides a
   standardized CBOR signature envelope with off-the-shelf library
   support. Considered, rejected as more bytes for less benefit in
   this draft. Worth revisiting if implementations push back.
3. **P-signed close-ack for `client-disconnect`** — currently P
   acceptance of the close is implicit. A mutual-signed close (P
   counter-signs A's close commitment) would make
   `close_status = "client-disconnect"` non-repudiable end-of-stream
   from A's side. Deferred to a future 0.3.0 amendment unless math-
   friend pushes it earlier.

**Open after round 3 (these are minor; not soundness-blocking):**

4. **SSE keepalive comments.** §2.4 says SSE comments are NOT events
   and MUST NOT be in the hash chain. Implementers should confirm
   their SSE library can distinguish data-line emission from comment
   emission for the chain-step hook. Cloister's edge writes no stream
   (§2.4's status), so it emits no comment either.

5. **V-side bundle snapshotting MUST vs SHOULD** (§2.3) — currently
   SHOULD. Math-friend round-3 noted V is the §13.2 beneficiary and
   the spec could conceivably bind V. Counter-argument: V's behavior
   is operator-discretionary in many deployments. Worth a round-4
   look if any deployment pushes back.

6. **CBOR simple-value type 7 enumeration** (§3.1) — minor gap;
   true/false/null are allowed and ASCII-canonical, but the spec
   doesn't restate this. Minor.

7. **Bignum tag prohibition** (§3.1) — should be more explicit; tags
   are forbidden generally, but bignum tags (RFC 8949 §3.4.3) are
   the most likely accidental emission from naive encoders.

8. **The read-receipt log** (§2.6) — the draft names its place and no
   more. Open: what an entry holds (the receipt whole, or a digest of
   it); which of an actor's answers are reads, when the actor is a
   gateway that answers for other servers; how the log is paged; and
   who may read which entries, since a read discloses what a peer
   looked at. Auditing the log is outside §13.2's soundness claim
   (§2.6), so no soundness property waits on the answer.

## 12. Comparison to literature

- **ISO/IEC 13888-3:2009** — *Non-repudiation, Part 3: Mechanisms
  using asymmetric techniques.* The receipt is exactly **NRO of
  response** in this framework. We're not in the fair-exchange
  category; reference for taxonomy.
- **RFC 6962 (Certificate Transparency)** — SCT is the closest
  deployed analog. CT shipped per-cert SCTs first, added STH +
  Merkle-consistency proofs for log integrity. Our §6 follows the
  same evolution.
- **RFC 9052 (COSE)** — CBOR signature envelope, evaluated and not
  used (§11.3 open).
- **TLSNotary / DECO (Zhang et al., CCS 2020)** — third-party-witnessed
  TLS transcripts via MPC/ZKP. Massively overkill when A cooperates
  by signing; flagged for completeness.
- **RFC 8446 §7.1 + §4.4.3** — TLS 1.3 handshake-key derivation
  (symmetric AEAD over application records) and the
  `CertificateVerify` message (signs handshake transcript, not
  application data). Establishes why the gap exists.
