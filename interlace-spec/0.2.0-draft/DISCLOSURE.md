# interlace-spec 0.2.0 amendment: a disclosure page a verifier can check (amends 0.1.0 §4.2, §5.1, §5.2 and §6)

> **Status**: Draft, 2026-12-24; §2.1, §4.1 and §5's step 6 added
> 2026-12-27.
> **Target version**: interlace-spec 0.2.0. Each change here but §4.1's is
> one [0.1.0](../0.1.0/README.md) §7 admits in v0.1.x: a record type added
> to the stream, and fields added to a record, which a reader of 0.1.0
> passes over. §4.1 changes the bytes of a cursor, which its actor alone
> reads, so a peer of 0.1.0 returns one as it did. The header's `version`
> stays `"v1"`.
> **Tracking bead**: `cloister-ca2582`.
> **Amends**: 0.1.0 §4.2 (the attestation row), §5.1 and
> [`wire/disclosure-jsonl.md`](../0.1.0/wire/disclosure-jsonl.md) (the
> records), §5.2 (the cursor's form), and §6 (what the endpoint surfaces).
> **Vectors**: [`test-vectors/disclosure.json`](test-vectors/disclosure.json) (§6).

## 1. Background

A disclosure page lets a peer, or an auditor who holds the actor's master
public key, check the actor's record of the peer without asking the actor
to be believed (0.1.0 §5). This amendment adds what that check needs.

An attestation record carries `cert_b64` and `sig_b64`. The signature is
the one the actor verified when it admitted the request that made the
write: the peer's signature over that request's canonical bytes (0.1.0
§3.2; README erratum 6). To check it a verifier needs those bytes, and
the record did not carry them.

0.1.0 §6 rests its claim on the lease counter chain and has the endpoint
surface it. No record carried the counter.

§2 adds the request to each attestation record and says which rows a call
makes that its actor attests, §3 adds the counter to each page, and §4 a
bound on a page's size. §4.1 leaves a cursor's form to its actor. §5 says how a
verifier checks a record.

## 2. The request a row's signature covers

An attestation row keeps the canonical request bytes (0.1.0 §3.2) the actor
verified when it admitted the request that made the write. They are the
bytes `sig` signs. The actor stores them under their SHA-256 and the row
names them:

```
peer_attestations {
  ...                            -- as 0.1.0 §4.2
  sig:           blob NOT NULL,  -- the lease's signature (§3.2) over the request's canonical bytes
  request_hash:  text NULL,      -- sha256_hex of those bytes; NULL on a row that kept none
}
```

An attestation record carries two more fields, after `created_at`:

```json
"request_hash": "<sha256 hex>" | null,
"request_b64":  "<b64-standard canonical request bytes>" | null
```

- `request_hash` is the lowercase hex SHA-256 of the canonical request
  bytes. An Interlace receipt for that request commits to the same digest
  ([RECEIPTS.md](RECEIPTS.md) §2.1 `request_hash`, §5), so a peer that kept
  the receipt it was returned for the write matches the row to it.
- `request_b64` is those bytes, base64-standard with padding, as
  `cert_b64` and `sig_b64` are written.
- A row written before its actor kept requests carries `null` for both.
- A row whose request the actor's store does not hold carries its
  `request_hash` and a `null` `request_b64`.

A pending record (0.1.0 §4.3, §5.1) carries `request_hash` too, after
`last_attempt_at`: the request the row its retry writes will name, or
`null` for one enqueued before its actor kept requests.

### 2.1 The rows of a call its actor attests

A row names a state write by the digest of what was written. An actor may
also carry out a call by asking another server, or by a tool of its own
whose write it names by no digest. It can attest the call instead: what it
was asked, and what it answered. That is two rows of the one request, told
apart by their `content_type`:

| `content_type` | `content_hash` is the SHA-256 of | The actor writes the row |
|---|---|---|
| `request/v1` | the request's canonical bytes, so it equals `request_hash` | before it asks anything to carry the call out |
| `answer/v1` | the body of its answer | before it sends the answer |

They are the two digests a receipt for the answer commits to
([RECEIPTS.md](RECEIPTS.md) §2.1, `request_hash` and `body_hash`), so a
peer that kept the receipt it was returned matches both rows to it.

The answer is attested whatever it says, a refusal as well as a result. An
actor that can record neither the first row nor its pending write (0.1.0
§4.3) answers with an error and does not have the call carried out. One
that can record neither of the second answers with an error that says the
call was given out.

So a `request/v1` record whose request has no `answer/v1` record says that
the actor recorded no answer yet, and nothing of what became of the call.
The call may be in progress, or its actor may have ended before the answer.
A row that waited lands after rows written since, so the two may stand in
either order, with other rows between them, and one of them may be a
pending record.

## 3. The lease counter on each page

A page carries the peer's `peer_lease_counters` row (0.1.0 §4.1) as it
stands when the page is made, in one record after the header and before
the attestation records:

```json
{"type":"lease_counter","seq":<int ≥ 1>,"last_chain_hash":"<sha256 hex>","last_cert_fp":"<sha256 hex>","updated_at":<unix-ms>}
```

The row is the chain's head. `last_chain_hash` folds every step before it
(§4.1), so a peer that kept the certificate fingerprint, nonce and
timestamp of each request it made recomputes the chain from genesis and
compares its count and its hash with `seq` and `last_chain_hash`. A peer
with no counter row has no `lease_counter` record.

A page asked for under the peer's own lease is made after that request's
own step (0.1.0 §3.4 step 10), so the record counts the request that
asked for it.

The line order of a page is: the header, the `lease_counter` record when
the peer has a counter row, the attestation records by ascending `seq`,
then the pending records.

The endpoint answers a peer that has an attestation row, a pending row or
a counter row. A peer that has none is answered the constant-time 404
(0.1.0 §5.3).

## 4. A page's size

An attestation record joins a page, in `seq` order, while the request bytes
the page then carries are at most 4 MiB (4 194 304 bytes), counted as the
bytes themselves and not their base64. A record with no request adds none.
A page's first attestation record joins whatever its size, so every page
advances. The first record that does not join starts the next page, and
`next_cursor` (0.1.0 §5.2) names it.

An implementation may bound a page by its count of attestation records as
well. cloister's page holds at most 100.

### 4.1 A cursor's form is its actor's

0.1.0 §5.2 fixes how a cursor is made: its parts, what its MAC is over, and a
key every replica of the actor shares. An actor alone makes a cursor and checks
it, so this section asks for less:

- A peer takes `next_cursor` as a text. It returns the text whole, in the
  `since` of a request for the same peer's page, and reads nothing from it.
- An actor refuses, with the constant-time error response (0.1.0 §5.3), a
  cursor it did not give, one it gave with another peer's page, and one that is
  changed in any part.

0.1.0 §5.2's form is one that does this. cloister's is `<seal>.<seq>`: the
`seq` the next page starts at, behind an HMAC-SHA-256 over what the text is,
the peer's fingerprint and that `seq`. The key is one its store makes and gives
no one.

## 5. Checking an attestation record

A verifier holds the master public key of the actor's cluster (0.1.0 §1.1)
before it reads a page, obtained apart from the page. After a rotation
(0.1.0 §1.2) it holds each master whose certificates the page's rows may
carry. A page's header names the master its actor holds when the page is
made (`master_public_key`). That says which cluster the page is of. It is
no evidence of the key, so a verifier compares it with the keys it holds
and takes no key from it. 0.1.0's `wire/disclosure-jsonl.md` has an
auditor verify a certificate with the header's key; this amendment has it
verify with a key it holds. Keys are compared as their 32 bytes.

Given the keys the verifier holds and a page's header H:

1. Refuse the page unless `H.master_public_key` is one of them.

Then, for each attestation record R of the page whose `request_b64` is
not `null`:

2. Decode `R.request_b64` to `bytes`. Refuse the record unless
   `sha256_hex(bytes)` equals `R.request_hash`.
3. Verify the certificate `R.cert_b64` under the keys the verifier holds
   (0.1.0 §2, with [REPLAY.md](REPLAY.md) §3's steps), and read its claims.
   Refuse the record when it verifies under none of them.
4. Verify `R.sig_b64` as an Ed25519 signature over `bytes` under the
   certificate's `ephemeral_pubkey` (0.1.0 §3.2). Refuse the record when
   it does not verify.
5. Read `bytes` as §3.2 writes them: method, URL, timestamp and nonce,
   each ended by LF, then the body. Refuse the record when they do not
   read so. Refuse it too when the timestamp `ts` is not one the pipeline
   admits under the certificate: the actor's clock lies within 60 000 ms
   of a timestamp it admits (0.1.0 §3.4 step 2) and in the certificate's
   validity window (step 6), so

   ```
   not_before × 1000 − 60 000  ≤  ts  ≤  not_after × 1000 + 999 + 60 000
   ```

   The body is the call that made the write.
6. When `R.content_type` is `request/v1`, refuse the record unless
   `R.content_hash` equals `R.request_hash` (§2.1).

A record whose `request_b64` is `null` cannot be checked from the page,
whether its `request_hash` is `null` or names a request the actor's store
does not hold. Nor can a record with no `request_b64`, as a 0.1.0 actor
writes it. A verifier reports each so and never as passing. A page step 1
refuses has no record to report.

Steps 2 to 5 hold the row to a request its peer signed, and step 6 the
content of a `request/v1` row to that request. No step derives the
`content_hash` of any other row. It is the digest of the state write the
actor made for the call, whose bytes may hold values the actor chose
(cloister's bead holds an id and a creation time the gateway writes), and a
verifier holds that content to the call through the store that keeps it. Or
it is the digest of the answer the actor gave (`answer/v1`), which the
receipt the peer was returned commits to.

A page admitted under a lease carries its receipt (RECEIPTS.md §2.6),
whose signature is over the page's bytes: the counter record and every
row among them.

## 6. Vectors

[`test-vectors/disclosure.json`](test-vectors/disclosure.json) is a page for
one peer, built from 0.1.0's vectors, which share one request:
`lease-envelope.json`'s `sample_envelope` is signed by the key
`cert-vectors.json`'s `cert_full` binds, and `lease-counter.json`'s genesis
step is that request's. Its row is the first attestation of 0.1.0's
`disclosure.json`, now carrying the request its signature covers. The file
records where each value comes from (`sources`), the page's lines
(`body_lines`), and what §5's steps read from the attestation record
(`verification`). Three lists follow. Each entry holds the keys its
verifier holds (`held_master_public_keys`), a header's `master_public_key`
and a whole record: pages and records every step passes, at each end of
step 5's bound, after a rotation, and as the two rows of a call its actor
attests (`accepted`); ones a verifier refuses, each with the step that
refuses it (`rejections`); and records it cannot check (`not_checkable`).
The records whose request is not the shared one are signed by the key the
certificate binds. The `answer/v1` record's entry holds the answer its
`content_hash` is the digest of (`answer_body`).
