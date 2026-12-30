# `src/wire/`: the formats the gateway reads and writes

One file for each: the capnp messages to a companion, certificates, leases
and receipts, the header fields the gateway decides by, and the encodings they
are written in. The gateway, the harness shim and the CLI read a format with
the one file that holds it. The vault library has its own hex and base64,
since `vault/src/` imports nothing of `src/`.

What a format is, is written elsewhere, with vectors the tests run:

- [`wire/cloister.capnp`](../../wire/cloister.capnp), at the root, declares
  the capnp messages
  ([ADR-0005](../../docs/adr/0005-internal-wire-leyline-net.md)).
- [`interlace-spec/`](../../interlace-spec/) defines the lease, its
  certificate, the receipt and the origin set. "RECEIPTS.md" below is its
  [0.2.0 draft's](../../interlace-spec/0.2.0-draft/RECEIPTS.md).

[`docs/security/threat-model.md`](../../docs/security/threat-model.md) §6
says what the lease check takes for granted of this code.

## Files

### Messages to a companion

| File | Format | Holds |
|------|--------|-------|
| `codec.ts` | Cap'n Proto | The primitives: the segment table, structs, lists and pointers, text and data. One segment, unpacked. |
| `tool-call.ts` | `struct ToolCall` | A call: the upstream's id, the tool's name, and its arguments as JSON. |
| `tool-result.ts` | `struct ToolResult`, `Content`, `BinaryContent` | A result: its content, each piece text, binary or a resource, and whether it is an error. |
| `manifest.ts` | `struct Manifest` | leyline-net's header for a message: its sequence number, content hash, public key and signature. The tests hold it to ley-line-open's vectors, and the gateway writes none. |

### Certificates and leases

| File | Format | Holds |
|------|--------|-------|
| `certificate.ts` | X.509, in DER | A certificate signed with Ed25519, as bytes: the part its authority signs, and the signature. |
| `signet-verify.ts` | an Interlace certificate | `verifyCertChain`: the authority's signature over the certificate as it was sent, then ley-line-open's checks of it and its claims, in the wasm ley-line-open releases. It verifies and never signs. |
| `lease-envelope.ts` | interlace-spec 0.1.0 §3 | The bytes a lease signs, how a request's time and nonce are read, and how far that time may be from the gateway's. |
| `public-key.ts` | an Ed25519 public key as text | The one reader of a key a setting, a document or a flag gives. |

### Receipts and origins

| File | Format | Holds |
|------|--------|-------|
| `receipts.ts` | RECEIPTS.md §2.1 | A receipt: what it commits to, its signature, and the `Interlace-Receipt` header it is sent in. |
| `receipts-cbor.ts` | CBOR, RECEIPTS.md §3 | The canonical bytes a receipt is signed over, and those of what a CA bundle's signature covers. |
| `receipt-verify.ts` | RECEIPTS.md §2.2 | The checks of a receipt: by the peer it was sent to, and by an auditor at any later time. |
| `receipt-delegated-signer.ts` | notme's `ReceiptSigner` | A receipt notme signs, so that the gateway holds no signing key. |
| `compromise-notice.ts` | RECEIPTS.md §2.7 | The notice that a receipt key is no longer to be trusted, written and checked. |
| `origin.ts` | ORIGINS.md | Where what an answer holds came from: the origin set, its canonical text and its digest ([ADR-0065](../../docs/adr/0065-receipts-carry-an-origin-set.md)). |

### HTTP

| File | Format | Holds |
|------|--------|-------|
| `bounded-body.ts` | a request's body | Its bytes, read up to a bound, or read past and not held. |
| `body-text.ts` | a request's body | Its text, read from the bytes the lease was checked against. |
| `media-type.ts` | `Content-Type` | The media type a message says it holds, by the WHATWG's grammar. |
| `byte-range.ts` | `Range`, `If-Range` | Which bytes of a content a GET asks for. |
| `entity-tag.ts` | `ETag`, `If-None-Match` | The tag that names a content by its digest, and whether a request names it. |
| `url.ts` | a URL, by the WHATWG's parser | The URL a text is, or that it is none. |

### Encodings and digests

| File | Format | Holds |
|------|--------|-------|
| `base64.ts` | base64, RFC 4648 §4 and §5 | Bytes to text and back, in either alphabet. |
| `hex.ts` | base16, RFC 4648 §8 | Bytes to text and back. |
| `utf8.ts` | UTF-8 | The text bytes are, whole, or that they are none. |
| `bytes.ts` | byte strings | Several, one after the other, as one. |
| `decimal.ts` | an integer in decimal | The number a text's digits are, or that it is none. |
| `json-object.ts` | JSON | Whether a value read from it is an object, and what one holds by a name. |
| `json-pointer.ts` | RFC 6901 | The value a pointer names in a JSON document. |
| `cas-hash.ts` | BLAKE3-256 | The digest of bytes, by ley-line-open's code built for wasm (`rs/crates/cas`). |
| `cas-wasm.ts` | that wasm's exports | The calls `cas-hash.ts` makes of it. |
| `partition.ts` | ley-line-open's `PartitionSpec` | The address of a declared set of parts, by the same wasm. Only the tests call it. |

## How they compose

```mermaid
flowchart TB
    BE["the leylineNet and udsForward backends<br/>src/manifest/backends/companion.ts"]
    LM["the lease check<br/>src/routes/lease-middleware.ts"]
    subgraph wire ["src/wire/"]
        tc["tool-call.ts"]
        tr["tool-result.ts"]
        codec["codec.ts"]
        le["lease-envelope.ts"]
        sv["signet-verify.ts"]
        cert["certificate.ts"]
    end
    WASM[("leyline_sign.wasm<br/>ley-line-open's release")]

    BE --> tc --> codec
    BE --> tr --> codec
    LM --> le
    LM --> sv --> cert
    sv --> WASM
```

## Decisions

- **Why the capnp codec is written by hand**: the capnp code generators for
  JavaScript are not strong enough to be the source of truth
  ([ADR-0004](../../docs/adr/0004-capnp-manifest.md)). The schema is five
  structs, and the codec needs nothing a Worker does not have.
- **Why one segment, unpacked**: it holds every message sent here.
  `codec.ts` refuses a message of several segments by name.
- **Why a certificate is checked in wasm**: every consumer of a certificate
  then reads it with one implementation, ley-line-open's
  ([ADR-0035](../../docs/adr/0035-cloister-llo-boundary.md)), and workerd
  loads no native library.

## The capnp messages, checked from outside

- `test/wire/cross-check.test.ts`: our decoder reads what capnp writes.
- `dev/test/wire-roundtrip.test.mjs`: capnp reads what our encoder writes,
  and our decoder reads what capnp writes back from it. Both run over
  `wire/cross-check-fixtures.capnp`'s one list.
- [`clients/go/cloister-schema/`](../../clients/go/cloister-schema/) holds the
  Go types capnp generates from the same schema. CI generates them again when
  the schema changes, and compares.
