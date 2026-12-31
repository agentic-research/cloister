# The gateway's code: `src/`

What a change here needs, beside the root's [`CLAUDE.md`](../CLAUDE.md). The
routes have [a file of their own](routes/CLAUDE.md), and a declaration's types
are [`manifest/CLAUDE.md`](../manifest/CLAUDE.md)'s. [`README.md`](README.md)
says what each file is for, and
[`lint/README.md`](../lint/README.md#the-gateways-code) what the rails hold of
this code.

## Where it starts

`src/index.ts` is the composition root on workerd. It reads the declaration its
config gives it (`renderedDeclaration`, `src/gateway.ts`) and hands it to
`gatewayHandler`, which reads it with `readGatewayDeclaration`
(`src/manifest/declaration.ts`) and `instantiate()`s it. The CLI runs that same
function before it writes a declaration. `src/cloudflare.ts` is the Cloudflare
entry, which imports `gateway/gateway.json`. Don't add logic to either; add
routes and backends in their own files.

## Trust state lives in TrustStore

Per ADR-0012, the `peer_lease_counters`, `peer_attestations` and
`pending_attestations` tables are on a hypervisor-layer singleton Durable Object
(`env.TRUST_STORE`, `idFromName("cluster")`), separate from the per-repo
BeadStore. Writes across objects use ADR-0003's content-addressed handoff, so
ACID still holds in each object. Lease writes attest on every authenticated call
(§13.2).

An attestation's place in its peer's chain is the store's: `appendAttestation`
links a row to the peer's last one in the synchronous step that writes it, no
caller names that row, and the table refuses a row out of its place and a change
to one. `applyAttestation` takes a write whatever becomes of its row: one the
chain does not take, it keeps pending itself, known by its peer, its request and
its content (ADR-0012, amended 2026-12-27).

The store's one alarm sweeps the nonce ledger and lands the pending attestations
that are due, each in one transaction and tried until it lands, then sets itself
for whichever comes next, as every object's alarm does, a run that fails too
(`runAlarm`, `src/storage/alarm.ts`; ADR-0012, amended twice 2026-12-24 and
twice 2026-12-26).

## What several requests wait for is a `SharedAsk`

The runtime cancels what a request started once its client leaves, and a promise
of that then settles for nobody. So a promise the Worker keeps between requests
is a `SharedAsk`'s (`src/manifest/backends/shared-ask.ts`), which has the
runtime see it through and lets nobody wait for it without end (ADR-0006,
amended 2026-12-31). `lint/test/kept-promises.test.mjs` refuses one kept
anywhere else but in a Durable Object, whose work runs on when its caller goes.

## One call to a Durable Object carries at most 32 MiB

So the registry's blobs cross to and from the blob store in parts of at most 8
MiB (`BLOB_PART_SIZE`), and what has arrived of an upload is held in the store
(`src/storage/blob-uploads.ts`), never in an isolate's memory: a push's next
request may reach another one (ADR-0003 and ADR-0029, amended 2026-12-25). Send
a part as a copy (`slice`), not a view (`subarray`), which crosses as the whole
buffer it looks into.

## Two CAS hash algorithms, intentionally distinct

SHA-256 (`crypto.subtle.digest`) is the application-layer digest: bead
`content_hash`, attestation references, default BlobStore keying. BLAKE3-256
(wasm32 FFI to LLO `leyline-cas-ffi`, synchronous via `src/wire/cas-hash.ts`) is
the substrate digest: blob identity in build-cache/v1, arena roots.

The build-cache/v1 wire overloads the OCI `sha256:` prefix with BLAKE3 hex, so
`algorithmOf` (`src/storage/canonical.ts`) checks a digest a caller names
against both algorithms, for a `put` and for an upload's commit. See
`leyline-schema-spec/build-cache/v1/wire/digest-encoding.md` for the full
encoding rule.

## The wire is leyline-net at companion ↔ backend

That is signed capnp manifests with AEAD, and `src/wire/codec.ts` is the
cloister-side encoder and decoder. Per ADR-0005's amendment, cloister ↔
companion is plain capnp IPC, with no AEAD inside the trust boundary.

## zod is imported as a namespace

`import * as z from "zod"`, in every file the Worker is built of. Of `{ z }`
esbuild, which wrangler bundles the Worker with, keeps all of zod, its messages
in every language with it, which was a third of the gateway's code.
`gen/test/emit-workerd-code.test.mjs` holds what is built to one language, and
`gen/schema-bridge.mjs` writes the import so in the generated files.

## notme's DPoP verifier is a dependency

`@agentic-research/dpop` (notme's verifier SDK, ADR-0047) is published publicly
on npmjs and requires no registry authentication. It used to be vendored at
`src/vendor/notme-dpop.ts` (`notme-18450e` / `cloister-195e47`): don't re-vendor
it.
