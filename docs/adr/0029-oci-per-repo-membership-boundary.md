---
title: "ADR-0029: Per-repo membership boundary for the OCI registry surface"
status: Accepted (2026-12-30)
date: 2026-05-24
---

# ADR-0029 — Per-repo membership boundary for the OCI registry surface

- **Tracking bead:** `cloister-7c0a0b`
- **Surfaced by:** Adversarial review of cloister-667ea6 (enumeration-oracle-hunter + bundle-isolation-tester, PRs #83–#87).
- **Pairs with:** ADR-0003 (content-addressed storage — load-bearing constraint, see Context), ADR-0007 (Interlace lease auth — provides the `peerFp` attribution key), ADR-0024 (`cloister/credential-isolation/v1` capability — same threat-model precedent for constant-shape 404).

## Context

cloister's OCI registry route (`src/routes/oci-registry.ts`) implements OCI Distribution v1.1 pull + push against a singleton `BlobStore` Durable Object (`src/blob-store.ts:86`, addressed `idFromName("cluster")`). This singleton is **deliberate** per ADR-0003: it keeps the content-addressed property global so any blob put by any caller is reachable by digest from any other — a monoid axiom on the storage layer that other substrate components (BeadStore, TrustStore handoff, the four-step cross-DO orchestrator) depend on.

PR #84 wired cloister into the `build-cache/v1` capability — making cloister a multi-tenant build-cache provider for mache and future producers (me-bundle, agent-corpus). Adversarial review of that PR identified a fundamental gap:

> The pull paths (`HEAD`/`GET /v2/<name>/blobs/sha256:<hex>`, `HEAD`/`GET /v2/<name>/manifests/<reference>`) and the catalog/tags-list endpoints **ignore `<name>` for membership purposes** — `blob.has(d)` and `blob.get(d)` are global lookups against the singleton BlobStore. An unauthenticated caller probing `HEAD /v2/<anything>/blobs/sha256:<digest>` learns whether *any* tenant pushed that blob and can pull the bytes. `_catalog` enumerates every tenant repo; `tags/list` enumerates every tag.

For a build-cache substrate, this is more than confidentiality — cache artifacts encode source-code structure, dependency graphs, derived ASTs. Cross-tenant disclosure is a **reconstruction attack on a competitor's private codebase from the digest namespace alone**.

**The architectural constraint**: per `src/blob-store.ts:14-20`, partitioning BlobStore per-repo would break the ADR-0003 monoid axiom. The cross-DO handoff (BlobStore.put → BeadStore.writeBead → TrustStore.applyAttestation) relies on the global reachability property — every cluster participant must be able to fetch any committed blob by digest. Per-repo BlobStores would force per-repo cross-DO orchestrators and partition the substrate.

The fix must therefore be **orthogonal to storage**: a membership index that gates the OCI route's read surface without touching the BlobStore's global addressing.

## Decision

Add a `(repo, blob_digest)` **membership index** on the TrustStore (which already holds `registry_tags` for the same OCI surface). The OCI pull surface consults the index BEFORE serving bytes from BlobStore. The push surface writes the index as a side effect of every successful blob/manifest persist.

### Index shape

```sql
CREATE TABLE IF NOT EXISTS registry_blob_membership (
  repo        TEXT NOT NULL,
  digest      TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('blob', 'manifest')),
  written_at  INTEGER NOT NULL,
  written_by  TEXT,                -- nullable until lease attribution lands
  PRIMARY KEY (repo, digest, kind)
);
CREATE INDEX IF NOT EXISTS idx_membership_digest ON registry_blob_membership(digest);
```

Lives in TrustStore alongside `registry_tags`, NOT on BlobStore. Keeps BlobStore's monoid axiom intact.

### Pull-side change

Every pull path inserts a membership check BEFORE `blob.has(d)` / `blob.get(d)`:

```ts
// HEAD/GET /v2/<name>/blobs/<digest>
const trust = trustStoreStub(env);
const isMember = await trust.hasRegistryMembership(name, digest, 'blob');
if (!isMember) {
  // Constant-shape 404 — same body whether digest doesn't exist OR
  // exists but caller's repo has no membership. Matches the §9.4
  // "exists but not yours" precedent (threat-model.md, ADR-0024).
  return ociError(404, 'BLOB_UNKNOWN', `blob unknown: ${digest}`);
}
// Existing path: blob.has / blob.get against the global substrate.
```

Same pattern for manifests-by-digest. Tag pulls already go through `registry_tags`, which is per-repo — no change needed.

### Push-side change

Every successful blob/manifest persist writes the membership row:

```ts
await blob.put(body, asDigest(verified.key));
await trust.recordRegistryMembership(name, verified.key, 'blob', Date.now());
```

Per the ADR-0012 cross-DO discipline: BlobStore.put first (content-addressed, idempotent), THEN TrustStore membership write. Partial failure between the two is recoverable — re-push idempotently re-writes the membership row, and a membership row without a backing blob is a permanently-404 entry (caller sees `BLOB_UNKNOWN` on the consulting GET, just as if the index row didn't exist).

### Catalog/tags-list change

`GET /v2/_catalog` and `GET /v2/<name>/tags/list` must be auth-gated when `INTERLACE_ROOT_PUBKEY` is set:

- `_catalog`: return only repos the verified `peerFp`'s lease scope contains (e.g. `oci:read:<repo>` or `oci:read:*`).
- `tags/list`: 404 if the caller's lease doesn't carry `oci:read:<name>`.

When `INTERLACE_ROOT_PUBKEY` is unset (dev mode), both endpoints remain unrestricted — same dev-bypass discipline as the existing write gate.

## Trade-offs

| Aspect | Cost | Mitigation |
|---|---|---|
| Pull adds 1 RPC (TrustStore membership check) | Latency ~1ms per pull | Acceptable; the alternative — leaking cross-tenant — isn't a trade-off |
| Membership table grows with push volume | O(repos × blobs) rows | GC: when a tag/manifest unreferences a blob, GC sweeps memberships; orthogonal bead |
| Cross-tenant blob *dedup* loses visibility | Two tenants pushing the same bytes both pay storage in `BlobStore` once but get two membership rows | Acceptable; dedup at the addressable layer is preserved (one blob, two memberships) |
| Membership write is non-atomic with `BlobStore.put` | A push that succeeds at BlobStore but fails at TrustStore leaves the blob globally addressable but not pullable through OCI route | ADR-0012 discipline: re-push is idempotent; orphan blobs become reachable on retry. Same recovery shape as the four-step cross-DO orchestrator. |

## Open questions

1. **Pre-existing blobs**: cloister has been running multi-tenant since cloister-cabd57 (Phase 1 pull). Existing blobs have no membership rows. Do we backfill on first GET (lazy, by inferring membership from `registry_tags`)? Or refuse pulls until a backfill migration runs? **Tentative**: lazy backfill — if `registry_tags` for some repo points at the digest, infer membership and write it.

2. **Manifest layer reachability**: when a tenant pulls a manifest, the OCI client typically follows it to pull config + layer blobs. Each is a separate `GET .../blobs/<digest>` against the same tenant repo. The membership check at each is correct, but should manifest pull ALSO grant transitive membership to its referenced blobs? **Tentative**: yes — parse the manifest at push-time, write membership rows for `config.digest` and every `layers[].digest` under the same repo. Otherwise every cross-blob-but-same-manifest pull pays an unnecessary 404 and the consumer breaks. **Answered 2026-12-25** (amended below): no. The registry takes a manifest once its repository holds what it names, and naming a content does not make it the repository's.

3. **`peerFp` propagation**: today the OCI route's `gateWrite` verifies the lease but doesn't propagate the verified `peerFp` into the membership write. Lands as a separate bead (already noted on cloister-667ea6 — upload-session attribution gap).

4. **Bypass discipline**: when `INTERLACE_ROOT_PUBKEY` is unset, should pulls also be membership-checked? **Tentative**: yes — the dev-mode bypass is for AUTHN, not for the cross-tenant boundary. Even in dev, two repos shouldn't accidentally read each other's blobs.

## Pairs with

- ADR-0003 — the global content-addressed BlobStore is what this proposal explicitly DOES NOT change.
- ADR-0007 — Interlace lease provides the verified `peerFp` for attribution.
- ADR-0012 — the cross-DO BlobStore→TrustStore handoff discipline applies to the membership write.
- ADR-0024 — the constant-shape 404 precedent (`docs/security/threat-model.md` §9.4) is reused here.

## Implementation plan (separate beads)

1. **cloister-7c0a0b** (this ADR): schema + read-side membership check + write-side membership record.
2. **(follow-up)** lazy backfill for pre-existing blobs via `registry_tags`.
3. ~~**(follow-up)** manifest-walk membership grant at push time (open question 2).~~ Withdrawn 2026-12-25 with that question's answer.
4. **(follow-up)** `peerFp` propagation through `UploadSession` (closes a separate cloister-667ea6 finding).
5. **(follow-up)** auth-gate `_catalog` + `tags/list`.

Each follow-up is independently shippable; this ADR establishes the model that makes them coherent.

## Amendment — 2026-12-24, one read, however it is asked for (cloister-ca2582)

**One function answers every read of a manifest or a blob, and it asks the
repository's membership first** (`readContent`, `src/routes/oci-registry.ts`).
The pull side above puts the check before each path's lookup, so four branches
each made it: a manifest's and a blob's, by GET and by HEAD. The sketch's
`blob.has` is now `size` (ADR-0003, amended 2026-12-24).

A HEAD's answer is its GET's without the bytes (ADR-0002, amended 2026-12-24):
the manifest's own media type, and the content's length. A blob's bytes are
read from the store only to be sent. A manifest's are read however it is asked
for, since it names its own media type.

A client may name the content it holds by the tag every such answer carries
(`If-None-Match`, RFC 9110 §13.1.2), and is answered 304 when what it asked for
is still that. The membership comes before this too: a digest another
repository recorded and one no repository holds get the same 404, byte for
byte, whichever method asks and whatever condition it states, so a condition
learns nothing a plain read does not.

`test/routes/oci-registry.test.ts` holds each read to its GET, and
`test/routes/oci-cross-tenant-isolation.test.ts` holds a read of another
repository's content to a read of what none holds, for both methods, with and
without a condition.

## Amendment — 2026-12-24, a manifest is served as what it was pushed as (cloister-ca2582)

**A repository's row for a manifest holds the media type it was pushed as, and
every read of the manifest is served as that type** (`media_type`,
`src/storage/registry-membership.ts`). A manifest's bytes need not say what it
is: an image index may leave its `mediaType` out, and then only the push's
Content-Type tells it from an image manifest. The registry kept no record of
that header. It read the type from the bytes at each read, and served a
manifest that named none as an image manifest.

The type is the repository's, not the digest's. The blob store holds bytes by
their digest, whoever put them (ADR-0003), and two repositories may hold the
same bytes as different types. A push writes its repository's row again, so
the last push's type is the one served.

A push is read for the type it names (`pushedManifest`,
`src/routes/oci-manifest.ts`): the one in its Content-Type, or the
manifest's own `mediaType` when the push has no Content-Type. Both are read by
the gateway's one reader of a media type (`src/wire/media-type.ts`), as an
essence, without parameters. A push is refused with 400 and the OCI code
`MANIFEST_INVALID`, saying which of these it is, before any store is asked:

- The manifest is not a JSON object, written in UTF-8 with no byte order mark.
- The Content-Type, or the manifest's `mediaType`, names no media type.
- The two name different types.
- Neither names one. The registry does not guess what a manifest is.
- The type is not a JSON one: `application/json`, `text/json`, or a type that
  ends in `+json`. A manifest is a JSON document.

Any JSON type is taken. build-cache/v1's `MANIFEST_MEDIATYPE_REFUSED` answers a
type a provider does not recognise, and this registry has none.

A lease signs a push's method, URL and body, not its headers (ADR-0007). A
manifest that names its own type names it in what the lease signs, and the
Content-Type is held to it. For one that names none, the header's word is taken.

`getRegistryMembership` answers what the row holds, or null for a content the
repository does not hold, where the pull side above asks
`hasRegistryMembership`. A null is the same 404 as before. With the type in the
row, a manifest's bytes are read only to be sent, as a blob's are, and not for
a HEAD or a 304 as the amendment above has it.

A 304 names the type too. A push may change what a manifest is served as and
not its bytes, whose digest is the tag, and a cache's copy takes the type a 304
names (RFC 9111 §4.3.4).

A row written before has no type. Its manifest is read whoever asks, and served
as the JSON type it names itself, or as an image manifest when it names none.
No read writes the row: pushing the manifest again records its type.

`test/routes/oci-manifest.test.ts` holds the reading of a push to each
refusal, and `test/routes/oci-registry-push.test.ts` holds a push to what each
read of it is served as.

## Amendment — 2026-12-25, a push is done when its repository holds it (cloister-ca2582)

A blob is pushed over several requests, and the registry held what had arrived
in the memory of the isolate that took the first. It now holds it in the blob
store, as an upload (ADR-0003, amended 2026-12-25), so any isolate takes the
next request, and an upload outlasts the gateway's restart.

**An upload belongs to the repository it was opened for.** A request that
names it through another repository gets the 404 an unknown upload gets
(`BLOB_UPLOAD_UNKNOWN`), and leaves it as it was.

**A push ends in three steps, and each may be made again.** The blob store
commits the upload, the repository's row is written, and the upload is
dropped. A request that fails at any of them is sent again as it was, trailing
bytes included, and completes the push. After the first step alone, the blob
store holds a blob that no repository's row names, and no read answers for
one, since the row is asked first. A blob pushed in one request (`POST` with
`?digest=`) takes the same path, through an upload of its own.

**One request writes an upload at a time.** Where a second begins before the
first is done, the second has the upload, and the first is answered 409,
`BLOB_UPLOAD_INVALID`.

A manifest is stored in one call, and is at most 16 MiB, the size
build-cache/v1 asks a provider to support
(`leyline-schema-spec/build-cache/v1/wire/manifest-shape.md`). It is pushed in
the same order: its bytes, its repository's row, and then its tag.

What a push may not do yet: say where its chunk goes (`Content-Range`), ask
how much of an upload has arrived (`GET`), or cancel one (`DELETE`). The last
amendment of this date adds the three.

`test/routes/oci-registry-push.test.ts` pushes and pulls a blob larger than a
call carries, and `test/security/cross-do-recovery.test.ts` has each step of a
push fail and the same request complete it.

## Amendment — 2026-12-25, a manifest names what its repository holds (cloister-ca2582)

**The registry takes a manifest once its repository holds each content the
manifest names.** A client that pulls a manifest asks the same repository for
each of them, and the registry took a manifest whatever it named, so a push
could succeed and every pull of it fail. A push that names a content the
repository does not hold is now refused before anything is written, and the
same push is taken once the content is there. build-cache/v1 pushes in that
order already: a manifest's config and chunks, and then the manifest
(`leyline-schema-spec/build-cache/v1/wire/push-protocol.md`).

**Naming a content does not make it the repository's.** This answers open
question 2 the other way, and withdraws the plan's item 3. A row says that a
content was pushed to its repository, and a pull is answered by the row alone.
A manifest is read against the rows, and its push writes one: its own.

What a manifest names is said by the media type it is pushed as
(`pushedManifest`, `src/routes/oci-manifest.ts`):

| Pushed as | Its fields that name contents | Which are |
|---|---|---|
| `application/vnd.oci.image.manifest.v1+json`, `application/vnd.docker.distribution.manifest.v2+json`, `application/vnd.cloister.build-cache.v1.manifest+json` | `config`, `layers` | blobs |
| `application/vnd.oci.image.index.v1+json`, `application/vnd.docker.distribution.manifest.list.v2+json` | `manifests` | manifests |

A manifest of any other type names nothing the registry knows of. It is taken
as before: the registry takes every JSON type, and does not guess what another
means by a field of the same name. Two things in the types above are not asked
for. A manifest's `subject` is what the manifest is about, and a pull does not
need it. A descriptor that gives `urls` says where else its content is.

**A content is held as what its field and its own media type say.** A
descriptor names its content's media type, and that says what the content is
too: a manifest when it is one of the five types above, and a blob when it is
any other. Clients go by either. `docker buildx` copies an index by its
entries' media types (0.39.0): it pushes one of a layer's type as a blob, and
reads it as one. So an index may name blobs, and an image a layer that is a
manifest. Where the field and the media type agree, the repository holds the
content as that. Where they differ, holding it as either will do.

A field holds one descriptor or a list of them, and one that is absent, or
null, names nothing. A descriptor that is no JSON object, or whose digest is
not `sha256:` and 64 lowercase hex digits, the one form this registry names
content by, is refused with 400 and `MANIFEST_INVALID`.

**The refusal is 400, `MANIFEST_BLOB_UNKNOWN`, with one error for each content
the repository does not hold**, in the manifest's order, and its digest as the
error's `detail`. The first 100 are named, and each error says how many there
are. The rows asked are the repository's own, so the answer is the same
whether another repository holds the content or none does. The trust store is
asked about at most 1,000 contents in one call, each as a pull asks for it: a
16 MiB manifest can name about 200,000, and the store answers every lease
check too.

The rows are asked and the manifest is written in two steps. No row is ever
removed, so what was held when it was asked is held when the manifest is
written. Anything that removes rows will have to join the two.

**One failure has one code, whoever pushed.** OCI's clients and build-cache/v1's
producers push to one address. build-cache/v1 defines codes of its own for some
failures, and lets a provider answer with OCI's instead
(`leyline-schema-spec/build-cache/v1/wire/error-responses.md`). So the registry
answers with OCI's code where OCI has one, and with build-cache/v1's where only
that names the failure:

| Failure | Code | Not |
|---|---|---|
| A content the repository does not hold | `MANIFEST_BLOB_UNKNOWN`, 400 | `MANIFEST_CONFIG_MISSING`, `MANIFEST_LAYER_MISSING` |
| Bytes that do not have the digest they are pushed under | `DIGEST_INVALID`, 400 | `BLOB_DIGEST_MISMATCH`, whose detail names the digest the bytes do have |
| A blob, or a manifest, over the registry's bound (ADR-0053) | `BLOB_TOO_LARGE`, 413 | `SIZE_INVALID`, OCI's for content that is not the length its client said |

The third is a change: it was `SIZE_INVALID`. build-cache/v1 has a provider
that bounds a blob say so with `BLOB_TOO_LARGE`.

`test/routes/oci-manifest.test.ts` holds what a manifest of each type names,
`test/routes/oci-registry-push.test.ts` holds each refusal and that nothing is
written for one, `test/routes/oci-cross-tenant-isolation.test.ts` holds a
manifest that names another repository's content to one that names what none
holds, and `test/routes/oci-build-cache-conformance.test.ts` pushes
build-cache/v1's own vectors before and after their blobs.

## Amendment — 2026-12-25, an upload says how much of it has arrived (cloister-ca2582)

A client can now do the three things a push could not (the first amendment of
2026-12-25): say where in an upload a request's body goes, ask how much of the
upload has arrived, and end it.

**A request that says where its body goes is held to it.** A `PATCH` or a
`PUT` says so with `Content-Range: <first>-<last>`, the bytes of the upload
that its body is. This is the registry API's own form, not HTTP's
`bytes <first>-<last>/<size>`. The registry had appended each body whatever
the header said. So a chunk sent again, because the answer to it was lost, was
in the upload twice, and the push failed at its end. The blob store now
compares where the body begins with where the upload ends, in the step that
would write it:

| The request says | It is answered |
|---|---|
| Nothing | Its body goes after what has arrived, as before. `docker buildx` (0.39.0) and build-cache/v1 send a blob whole, in the `PUT`, and say nothing |
| Its body begins where the upload ends | The same |
| Its body begins anywhere else | 416, `BLOB_UPLOAD_INVALID`. The upload stays as it was, and the answer's `Range` and `Location` say where to go on from |
| A range that is not as long as its body | 400, `SIZE_INVALID` |
| Anything but `<first>-<last>` | 416, `BLOB_UPLOAD_INVALID` |

**An upload says how much of it has arrived.** A `GET` of it, or a `HEAD`, is
answered 204, with the headers a request that writes to it gets: `Location`,
`Docker-Upload-UUID`, and `Range: 0-<last>`. It counts what finished requests
brought, since one that is cut off leaves the upload as it was. So a client
whose connection broke asks, and sends the rest. An upload that holds nothing
answers `0-0`, as the 202 that opens it does, and so does one that holds a
single byte: the form has no way to say none. A refusal's message says the
number of bytes. Asking does not keep an upload longer, since the day it is
kept for runs from its last write.

**A client ends an upload it gives up**, with `DELETE`. The upload and its
bytes go in one step, the answer is 204, and every request finds it unknown
after. The docker CLI (29.9.3) ends one it will not use. One that nobody ends
is removed as before.

**Each of these is a request of the push**, so each needs the push's lease,
whose scope covers `oci:write:<name>`, and a 2xx carries its receipt. What has
arrived of an upload is nothing the repository holds yet, and the anonymous
reads are of what it holds. A request that asks after an upload, or ends it,
brings no content, and one that does is refused with 413 before the gate.
*Amended 2026-12-28:* a `DELETE` that does is refused with 413 once the gate
admits its certificate. A `GET` or a `HEAD` signs no content, and what one
brings is not read
([ADR-0053](0053-lease-gate-authority-resolution.md)).

A push still cannot take a blob from another repository (`?mount=`): the
registry opens an ordinary upload, and the client sends the bytes. The docker
CLI's `manifest push` sends none, so it fails for an image of another
repository. A row is written by a push of its own content and nothing else, so
a mount needs a decision of its own.

`test/storage/blob-uploads.test.ts` holds what the store takes and what it
says, and `test/routes/oci-registry-push.test.ts` holds each answer, and that a
refused request leaves the upload as it was. `gen/test/emit-workerd-code.test.mjs`
has the built gateway go on with a push that another run of it began.

## Amendment — 2026-12-26, a blob is read in part (cloister-ca2582)

A client whose read of a blob breaks off has the start of it, and asks for the
rest (`Range`, RFC 9110 §14.2). The registry did not read that, and sent the
whole blob each time, so a pull over a connection that breaks after so many
bytes got no further, however often it was tried.

**A `GET` of a blob is answered with the range of its bytes it asks for**
(`askedBytes`, `src/wire/byte-range.ts`):

| The request asks for | It is answered |
|---|---|
| `bytes=<first>-<last>`, `bytes=<first>-`, or `bytes=-<length>`, that many at the end | 206, with those bytes, as far as the blob goes. `Content-Range: bytes <first>-<last>/<size>` says which they are |
| One range that holds none of the blob's bytes, or that is not written as one (`bytes=5-4`) | 416, `UNSUPPORTED`, the registry API's code for an "invalid set of parameters", since it has none for a range. `Content-Range: bytes */<size>` says how long the blob is |
| A range of another content (`If-Range`) | 200, with the whole: what the client has is not the start of this blob |
| Several ranges, or a range in another unit | 200, with the whole, as a server may answer any |
| A range, by a client that holds the blob already (`If-None-Match`) | 304, as without one |

An empty blob has no part to send, so it is sent whole, as Go's `net/http`
sends it.

**A blob's 200 and 206 say it is served in part**, a `HEAD`'s 200 among them:
`Accept-Ranges: bytes`, which is how the registry API has a client find out. A
manifest is sent whole, whatever is asked for.

**The repository's membership is asked first here too.** A request with a range
of a digest the repository does not hold gets the 404 it gets without one, byte
for byte.

**The store reads the rows the range is in, and no others.**
`read(digest, at, end)` (ADR-0003, amended 2026-12-25) begins a part at any
byte of the blob and ends it at any other. One call reads eight rows at most,
from the one the part begins in, so each part after the first begins where a
row does, and each row is read once. A request with a range asks the store how
long the blob is before it reads. One with none costs what it did.

`docker buildx` (0.39.0), by hand, against the built gateway: a layer whose
answer was broken off twice was asked for from where each read had ended, and
each request was answered with the rest. With the range dropped on the way, as
by a registry that serves none, it was sent the whole layer each time.

`test/wire/byte-range.test.ts` holds how a range is read,
`test/storage/workerd.test.ts` what the store reads for one,
`test/routes/oci-registry.test.ts` each answer, and
`test/routes/oci-cross-tenant-isolation.test.ts` the 404.
`gen/test/emit-workerd-code.test.mjs` has the built gateway send the rest of a
blob that takes several parts.

## Amendment — 2026-12-26, a client that signs no lease pushes through the shim (cloister-ca2582)

The registry admits each request of a push by a lease, and no stock OCI client
signs one. The harness shim signs for a client that cannot, and may now be given
the registry (ADR-0040, amended three times 2026-12-26). What the registry
admits is as it was.

**Which requests take a lease is written once**, beside the registry's paths:
`OCI_PUSH_CLAIMS` (`src/manifest/route-claims.ts`), the `POST` that begins an
upload, each request of that upload, and the `PUT` of a manifest. The route's
claims are made of it and of the reads, and the shim signs by it.

`docker buildx` (0.39.0), by hand, through the shim against the built gateway:
`imagetools create` copied an index and its image, with a layer of 20 MiB, into
a repository the shim's certificate names, and out again, each under the digest
it was built with. To another repository its first `POST` was refused, 401.

`test/routes/oci-registry-push.test.ts` asks the route for each request its
claims take, and holds the ones it asks a lease of to the list.
`gen/test/emit-workerd-code.test.mjs` pushes an image through the shim into the
built gateway, and pulls it with no lease.
